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

describe('Claude login state', () => {
  // covers: Test-1421
  it('reads `claude auth status` and nothing else decides', async () => {
    const { auth, calls } = harness([
      json({ loggedIn: true, email: 'x@y.z' }),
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

  // covers: Test-1422
  it('logs in by running `claude auth login`, then re-reads the status and returns only the state', async () => {
    const { auth, calls } = harness([
      { code: 0, stdout: 'secret-token-abc' },
      json({ loggedIn: true, email: 'x@y.z', orgName: 'Org' })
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
