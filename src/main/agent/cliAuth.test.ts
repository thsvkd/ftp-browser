import { EventEmitter } from 'events'
import { spawn, type ChildProcess } from 'child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCliAuth, spawnRun, type RunResult } from './cliAuth'

vi.mock('child_process', async (orig) => {
  const m = await orig<typeof import('child_process')>()
  return { ...m, spawn: vi.fn(m.spawn) }
})

type Call = {
  file: string
  args: string[]
  env?: Record<string, string>
  onLine?: (line: string) => void
}

function harness(replies: RunResult[]): { auth: ReturnType<typeof createCliAuth>; calls: Call[] } {
  const calls: Call[] = []
  const auth = createCliAuth(async (file, args, opts) => {
    calls.push({ file, args, env: opts?.env, onLine: opts?.onLine })
    return replies.shift() ?? { code: 1, stdout: '' }
  })
  return { auth, calls }
}
const json = (o: object): RunResult => ({ code: 0, stdout: JSON.stringify(o) })

describe('sign-out', () => {
  // covers: Test-1586
  it('runs the CLI sign-out (Codex in the app-private home), then re-reads the state', async () => {
    const { auth, calls } = harness([
      { code: 0, stdout: '' },
      json({ loggedIn: false }),
      { code: 0, stdout: '' },
      { code: 0, stdout: '', stderr: 'Not logged in' }
    ])
    expect(await auth.claudeLogout('/bin/claude')).toBe('logged-out')
    expect(await auth.codexLogout('/bin/codex', '/h')).toBe('logged-out')
    expect(calls.map((c) => [c.file, ...c.args])).toEqual([
      ['/bin/claude', 'auth', 'logout'],
      ['/bin/claude', 'auth', 'status'],
      ['/bin/codex', 'logout'],
      ['/bin/codex', 'login', 'status']
    ])
    expect(calls[2].env).toEqual({ CODEX_HOME: '/h' })
  })
})

describe('Claude login state', () => {
  // covers: Test-1421
  it('reads `claude auth status` and nothing else decides', async () => {
    const { auth, calls } = harness([
      json({ loggedIn: true, authMethod: 'claude.ai', email: 'x@y.z' }),
      json({ loggedIn: false })
    ])
    expect(await auth.claudeStatus('/bin/claude')).toBe('logged-in')
    expect(await auth.claudeStatus('/bin/claude')).toBe('logged-out')
    expect(calls.map((c) => [c.file, ...c.args])).toEqual([
      ['/bin/claude', 'auth', 'status'],
      ['/bin/claude', 'auth', 'status']
    ])
  })

  it('answers "unknown" for output it cannot parse', async () => {
    const { auth } = harness([
      { code: 0, stdout: 'not json' },
      { code: 1, stdout: '' }
    ])
    expect(await auth.claudeStatus('/bin/claude')).toBe('unknown')
    expect(await auth.claudeStatus('/bin/claude')).toBe('unknown')
  })

  // covers: Test-1565
  it('answers "unknown" when it is logged in with an auth method it does not know as a subscription', async () => {
    const { auth } = harness([
      json({ loggedIn: true }),
      json({ loggedIn: true, authMethod: 'something_new' })
    ])
    expect(await auth.claudeStatus('/bin/claude')).toBe('unknown')
    expect(await auth.claudeStatus('/bin/claude')).toBe('unknown')
  })

  // covers: Test-1422
  it('logs in by running `claude auth login`, then re-reads the status and returns only the state', async () => {
    const { auth, calls } = harness([
      { code: 0, stdout: 'secret-token-abc' },
      json({ loggedIn: true, authMethod: 'claude.ai', email: 'x@y.z', orgName: 'Org' })
    ])
    const result = await auth.claudeLogin('/bin/claude')
    expect(result).toBe('logged-in')
    expect(calls.map((c) => c.args)).toEqual([
      ['auth', 'login'],
      ['auth', 'status']
    ])
    expect(JSON.stringify(result)).not.toMatch(/secret|x@y\.z|Org/)
  })
})

describe('Codex login state', () => {
  const HOME = '/data/agent/codex'

  // covers: Test-1434
  it('reads `codex login status` with the dedicated CODEX_HOME only', async () => {
    const { auth, calls } = harness([
      { code: 0, stdout: 'Logged in using ChatGPT' },
      { code: 1, stdout: 'Not logged in' },
      { code: 0, stdout: 'Not logged in' }
    ])
    expect(await auth.codexStatus('/bin/codex', HOME)).toBe('logged-in')
    expect(await auth.codexStatus('/bin/codex', HOME)).toBe('logged-out')
    expect(await auth.codexStatus('/bin/codex', HOME)).toBe('logged-out')
    for (const c of calls) {
      expect(c.args).toEqual(['login', 'status'])
      expect(c.env).toEqual({ CODEX_HOME: HOME })
    }
  })

  // covers: Test-1434
  it('logs in inside the dedicated home, with the device flow when asked, and re-reads the status', async () => {
    const { auth, calls } = harness([
      { code: 0, stdout: '' },
      { code: 0, stdout: 'Logged in using ChatGPT' }
    ])
    expect(await auth.codexLogin('/bin/codex', HOME, { deviceAuth: true })).toBe('logged-in')
    expect(calls[0].args).toEqual(['login', '--device-auth'])
    expect(calls[0].env).toEqual({ CODEX_HOME: HOME })
    expect(calls[1].args).toEqual(['login', 'status'])
  })
})

describe('login state as the real CLIs print it', () => {
  const HOME = '/data/agent/codex'

  // covers: Test-1531
  it('reads the Codex state from stderr, where `codex login status` writes it', async () => {
    const { auth } = harness([
      { code: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' },
      { code: 1, stdout: '', stderr: 'Not logged in\n' }
    ])
    expect(await auth.codexStatus('/bin/codex', HOME)).toBe('logged-in')
    expect(await auth.codexStatus('/bin/codex', HOME)).toBe('logged-out')
  })

  // covers: Test-1532
  it('does not count an API key as a subscription login', async () => {
    const { auth } = harness([
      { code: 0, stdout: '', stderr: 'API key configured - sk-...abcd\n' },
      json({ loggedIn: true, authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' }),
      json({ loggedIn: true, authMethod: 'claude.ai' })
    ])
    expect(await auth.codexStatus('/bin/codex', HOME)).toBe('logged-out')
    expect(await auth.claudeStatus('/bin/claude')).toBe('logged-out')
    expect(await auth.claudeStatus('/bin/claude')).toBe('logged-in')
  })
})

describe('spawnRun', () => {
  afterEach(() => vi.unstubAllEnvs())

  // covers: Test-1547
  it('runs the CLI with the allow-listed environment plus what the caller adds', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'k')
    vi.stubEnv('OPENAI_API_KEY', 'k')
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/c')
    vi.stubEnv('NODE_OPTIONS', '--require x')
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn()
    })
    vi.mocked(spawn).mockImplementationOnce(() => child as unknown as ChildProcess)
    const done = spawnRun('/bin/codex', ['login', 'status'], { env: { CODEX_HOME: '/app/codex' } })
    child.emit('close', 0)
    await done
    const env = vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env as Record<string, string>
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CLAUDE_CONFIG_DIR', 'NODE_OPTIONS'])
      expect(env[k]).toBeUndefined()
    expect(env.PATH).toBe(process.env.PATH)
    expect(env.HOME).toBe(process.env.HOME)
    expect(env.CODEX_HOME).toBe('/app/codex')
  })
})

describe('login cancel', () => {
  const fakeChild = (): ReturnType<typeof Object.assign> & { kill: ReturnType<typeof vi.fn> } =>
    Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn()
    })

  // covers: Test-1581
  it('kills the CLI when the signal aborts, and at once when it was already aborted', async () => {
    const child = fakeChild()
    vi.mocked(spawn).mockImplementationOnce(() => child as unknown as ChildProcess)
    const abort = new AbortController()
    const done = spawnRun('/bin/claude', ['auth', 'login'], { signal: abort.signal })
    expect(child.kill).not.toHaveBeenCalled()
    abort.abort()
    expect(child.kill).toHaveBeenCalledTimes(1)
    child.emit('close', null)
    expect((await done).code).toBeNull()

    const late = fakeChild()
    vi.mocked(spawn).mockImplementationOnce(() => late as unknown as ChildProcess)
    const finished = spawnRun('/bin/claude', ['auth', 'login'], { signal: abort.signal })
    expect(late.kill).toHaveBeenCalledTimes(1)
    late.emit('close', null)
    await finished
  })

  // covers: Test-1581
  it('hands the signal of both logins to the CLI run', async () => {
    const signals: Array<AbortSignal | undefined> = []
    const auth = createCliAuth(async (_file, args, opts) => {
      if (!args.includes('status')) signals.push(opts?.signal)
      return { code: 1, stdout: '', stderr: 'Not logged in' }
    })
    const abort = new AbortController()
    await auth.claudeLogin('/bin/claude', undefined, abort.signal)
    await auth.codexLogin('/bin/codex', '/home', { signal: abort.signal })
    expect(signals).toEqual([abort.signal, abort.signal])
  })
})

describe('a cancelled sign-in', () => {
  const calls = (run: ReturnType<typeof vi.fn>): string[][] => run.mock.calls.map((c) => c[1])
  const statusCalls = (run: ReturnType<typeof vi.fn>): string[][] =>
    calls(run).filter((args) => args.includes('status'))

  // covers: Test-1611
  it('does not run the status CLI after a cancel, so a retry is not held up', async () => {
    const abort = new AbortController()
    const again = new AbortController()
    const run = vi.fn(async (_file: string, args: string[]) => {
      if (!args.includes('status')) {
        abort.abort()
        again.abort()
      }
      return { code: null, stdout: '', stderr: '' }
    })
    const auth = createCliAuth(run)
    expect(await auth.claudeLogin('/bin/claude', undefined, abort.signal)).toBe('unknown')
    expect(statusCalls(run)).toEqual([])

    expect(await auth.codexLogin('/bin/codex', '/home', { signal: again.signal })).toBe('unknown')
    expect(statusCalls(run)).toEqual([])
  })

  // covers: Test-1611
  it('hands the signal to the status CLI too, so a cancel during the check stops it', async () => {
    const abort = new AbortController()
    const seen: Array<AbortSignal | undefined> = []
    const run = vi.fn(async (_file: string, args: string[], opts?: { signal?: AbortSignal }) => {
      if (args.includes('status')) seen.push(opts?.signal)
      return { code: 1, stdout: '', stderr: 'Not logged in' }
    })
    const auth = createCliAuth(run)
    await auth.claudeLogin('/bin/claude', undefined, abort.signal)
    await auth.codexLogin('/bin/codex', '/home', { signal: abort.signal })
    expect(seen).toEqual([abort.signal, abort.signal])
  })
})

describe('login output lines', () => {
  // covers: Test-1553
  it('splits the CLI output into plain lines and skips empty ones', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn()
    })
    vi.mocked(spawn).mockImplementationOnce(() => child as unknown as ChildProcess)
    const lines: string[] = []
    const done = spawnRun('/bin/codex', ['login', '--device-auth'], {
      onLine: (l) => lines.push(l)
    })
    child.stdout.emit('data', Buffer.from('Open https://auth.example/device\n\n'))
    child.stderr.emit('data', Buffer.from('\u001b[94mCode: AB-12\u001b[0m\r\n'))
    child.emit('close', 0)
    await done
    expect(lines).toEqual(['Open https://auth.example/device', 'Code: AB-12'])
  })

  const run = async (
    feed: (child: {
      stdout: EventEmitter
      stderr: EventEmitter
      emit: EventEmitter['emit']
    }) => void,
    onLine: (l: string) => void
  ): Promise<RunResult> => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn()
    })
    vi.mocked(spawn).mockImplementationOnce(() => child as unknown as ChildProcess)
    const done = spawnRun('/bin/codex', ['login'], { onLine })
    feed(child)
    child.emit('close', 0)
    return done
  }

  // covers: Test-1557
  it('joins a URL or multibyte character split across chunks and flushes the last line on exit', async () => {
    const lines: string[] = []
    const bytes = Buffer.from('인증 https://auth.example/device?code=AB-12\n끝')
    const cut = bytes.indexOf('https') - 2 // 한글 한 글자의 중간
    const res = await run(
      (c) => {
        c.stdout.emit('data', bytes.subarray(0, cut))
        c.stdout.emit('data', bytes.subarray(cut, cut + 20))
        c.stdout.emit('data', bytes.subarray(cut + 20))
      },
      (l) => lines.push(l)
    )
    expect(lines).toEqual(['인증 https://auth.example/device?code=AB-12', '끝'])
    expect(res.stdout).toBe('인증 https://auth.example/device?code=AB-12\n끝')
  })

  // covers: Test-1558
  it('keeps a throwing subscriber from crashing the app', async () => {
    const lines: string[] = []
    const res = await run(
      (c) => c.stdout.emit('data', Buffer.from('a\nb\n')),
      (l) => {
        lines.push(l)
        throw new Error('window gone')
      }
    )
    expect(lines).toEqual(['a', 'b'])
    expect(res.code).toBe(0)
  })

  // covers: Test-1559
  it('caps the line length, the line count and the captured output', async () => {
    const lines: string[] = []
    const res = await run(
      (c) => {
        c.stdout.emit('data', Buffer.from('x'.repeat(2000) + '\n'))
        for (let i = 0; i < 300; i++) c.stderr.emit('data', Buffer.from(`l${i}\n`))
        c.stdout.emit('data', Buffer.alloc(100_000, 'y'))
        c.stdout.emit('data', Buffer.alloc(100_000, 'z'))
      },
      (l) => lines.push(l)
    )
    expect(lines[0]).toHaveLength(500)
    expect(lines).toHaveLength(200)
    expect(res.stdout.length).toBe(65_536)
    expect(res.stderr?.length).toBeLessThanOrEqual(65_536)
  })

  // covers: Test-1560
  it('drops every escape sequence and carriage return from a line', async () => {
    const lines: string[] = []
    await run(
      (c) =>
        c.stdout.emit(
          'data',
          Buffer.from(
            '\u001b[2K\u001b]8;;https://x.example\u001b\\Open\u001b]8;;\u001b\\ \u001b[1;94mn\row\u001b[0m\r\n'
          )
        ),
      (l) => lines.push(l)
    )
    expect(lines).toEqual(['Open now'])
  })

  // covers: Test-1553
  it('hands the line callback to the login run of both CLIs', async () => {
    const { auth, calls } = harness([])
    const onLine = (): void => undefined
    await auth.claudeLogin('/bin/claude', onLine)
    await auth.codexLogin('/bin/codex', '/h', { deviceAuth: true, onLine })
    expect([calls[0].args, calls[2].args]).toEqual([
      ['auth', 'login'],
      ['login', '--device-auth']
    ])
    expect(calls[0].onLine).toBe(onLine)
    expect(calls[2].onLine).toBe(onLine)
  })
})
