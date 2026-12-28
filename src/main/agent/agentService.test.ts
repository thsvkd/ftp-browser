import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createAgentService } from './agentService'
import { createCliAuth, type LoginState } from './cliAuth'

const tmpDirs: string[] = []
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ftpb-svc-'))
  tmpDirs.push(d)
  return d
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function make(userDataDir = tmp()): {
  service: ReturnType<typeof createAgentService>
  userDataDir: string
  calls: string[]
  auth: Parameters<typeof createAgentService>[0]['auth'] & object
} {
  const calls: string[] = []
  const auth = {
    claudeStatus: vi.fn(async (): Promise<LoginState> => 'logged-in'),
    claudeLogin: vi.fn(async (): Promise<LoginState> => 'logged-in'),
    codexStatus: vi.fn(async (): Promise<LoginState> => 'logged-in'),
    codexLogin: vi.fn(async (): Promise<LoginState> => 'logged-in'),
    claudeLogout: vi.fn(async (): Promise<LoginState> => 'logged-out'),
    codexLogout: vi.fn(async (): Promise<LoginState> => 'logged-out')
  }
  const service = createAgentService({
    userDataDir,
    acquireMcp: async () => ({ url: 'http://x/mcp', token: 't' }),
    activity: { stop: () => calls.push('activity.stop') },
    gate: { cancelAll: () => calls.push('gate.cancelAll') },
    locate: (name) => `/bin/${name}`,
    auth,
    onEvent: () => undefined
  })
  return { service, userDataDir, calls, auth }
}

describe('agentService', () => {
  // covers: Test-1424
  it('stop() ends the running tool calls and every waiting approval card', () => {
    const { service, calls } = make()
    service.stopApp()
    expect(calls.sort()).toEqual(['activity.stop', 'gate.cancelAll'])
  })

  // covers: Test-1586
  it('signs out through the CLI of the provider and closes its runner first', async () => {
    const { service, userDataDir, auth } = make()
    const runner = service.runner('claude')
    expect(await service.logout('claude')).toBe('logged-out')
    expect(auth.claudeLogout).toHaveBeenCalledWith('/bin/claude')
    expect(service.runner('claude')).not.toBe(runner)
    expect(await service.logout('codex')).toBe('logged-out')
    expect(auth.codexLogout).toHaveBeenCalledWith('/bin/codex', join(userDataDir, 'agent', 'codex'))
  })

  it('gives one runner per provider', () => {
    const { service } = make()
    expect(service.runner('claude')).toBe(service.runner('claude'))
    expect(service.runner('claude')).not.toBe(service.runner('codex'))
  })

  // covers: Test-1422, Test-1434
  it('logs in through the CLI of the provider, Codex in the app-private home', async () => {
    const { service, userDataDir, auth } = make()
    expect(await service.login('claude')).toBe('logged-in')
    expect(auth.claudeLogin).toHaveBeenCalledWith('/bin/claude', expect.any(Function), undefined)
    await service.login('codex', { deviceAuth: true })
    expect(auth.codexLogin).toHaveBeenCalledWith(
      '/bin/codex',
      join(userDataDir, 'agent', 'codex'),
      { deviceAuth: true, onLine: expect.any(Function) }
    )
  })

  it('answers "unknown" without a CLI instead of failing', async () => {
    const service = createAgentService({
      userDataDir: tmp(),
      acquireMcp: async () => ({ url: '', token: '' }),
      activity: { stop: () => undefined },
      gate: { cancelAll: () => undefined },
      locate: () => null,
      auth: {
        claudeStatus: vi.fn(),
        claudeLogin: vi.fn(),
        codexStatus: vi.fn(),
        codexLogin: vi.fn(),
        claudeLogout: vi.fn(),
        codexLogout: vi.fn()
      },
      onEvent: () => undefined
    })
    expect(await service.status('claude')).toBe('unknown')
    expect(await service.login('codex')).toBe('unknown')
  })
})

describe('agentService wiring', () => {
  // covers: Test-1541
  it('a runner [stop] ends the running tool calls and the waiting approval cards too', async () => {
    const { service, calls } = make()
    await service.runner('claude').cancel()
    expect(calls.sort()).toEqual(['activity.stop', 'gate.cancelAll'])
  })

  // covers: Test-1541
  it('dispose() drops every runner so the next call builds a fresh one', () => {
    const { service } = make()
    const before = service.runner('codex')
    service.dispose()
    expect(service.runner('codex')).not.toBe(before)
  })

  // covers: Test-1551
  it('dispose() closes every runner it handed out', () => {
    const { service } = make()
    const closes = (['claude', 'codex'] as const).map((p) => vi.spyOn(service.runner(p), 'dispose'))
    service.dispose()
    for (const close of closes) expect(close).toHaveBeenCalledTimes(1)
  })

  // covers: Test-1541
  it('main closes the agent service when the app quits', () => {
    const main = readFileSync(join(__dirname, '..', 'index.ts'), 'utf-8')
    expect(main).toMatch(/will-quit[\s\S]*agentService\.dispose\(\)/)
  })
})

describe('agentService Codex home', () => {
  // covers: Test-1545
  it('creates the private home and config.toml before status and login, so a fresh install reads logged-out', async () => {
    const userData = tmp()
    const home = join(userData, 'agent', 'codex')
    const seen: boolean[] = []
    // 실제 CLI는 CODEX_HOME 폴더가 없으면 로그인 문구 대신 이 오류로 실패한다
    const auth = createCliAuth(async (_file, args, opts) => {
      const exists = existsSync(join(opts?.env?.CODEX_HOME ?? '', 'config.toml'))
      if (args[1] !== 'status') seen.push(exists)
      return exists
        ? { code: 1, stdout: '', stderr: 'Not logged in\n' }
        : { code: 1, stdout: '', stderr: 'CODEX_HOME points to x, but that path does not exist' }
    })
    const service = createAgentService({
      userDataDir: userData,
      acquireMcp: async () => ({ url: '', token: '' }),
      activity: { stop: () => undefined },
      gate: { cancelAll: () => undefined },
      locate: (name) => `/bin/${name}`,
      auth,
      onEvent: () => undefined
    })
    expect(await service.status('codex')).toBe('logged-out')
    expect(existsSync(home)).toBe(true)
    rmSync(join(userData, 'agent'), { recursive: true })
    await service.login('codex')
    expect(seen).toEqual([true])
  })
})

describe('agentService Codex home failure', () => {
  // covers: Test-1556
  it('answers unknown for status and login instead of rejecting when the Codex home cannot be written', async () => {
    const { service, userDataDir, auth } = make()
    // config.toml 자리에 폴더가 있으면 파일을 놓을 수 없다
    mkdirSync(join(userDataDir, 'agent', 'codex', 'config.toml'), { recursive: true })
    expect(await service.status('codex')).toBe('unknown')
    expect(await service.login('codex')).toBe('unknown')
    expect(await service.runner('codex').start()).toMatchObject({ ok: false, code: 'START_FAILED' })
    expect(auth.codexStatus).not.toHaveBeenCalled()
    expect(auth.codexLogin).not.toHaveBeenCalled()
  })

  // covers: Test-1564
  it('dispose() also closes the waiting approval cards', () => {
    const { service, calls } = make()
    service.dispose()
    expect(calls).toContain('gate.cancelAll')
  })
})

describe('agentService login output', () => {
  // covers: Test-1553
  it('sends the lines the login CLI prints (the URL or device code) as events', async () => {
    const events: unknown[] = []
    const auth = {
      claudeStatus: vi.fn(async (): Promise<LoginState> => 'logged-in'),
      claudeLogin: vi.fn(
        async (_cli: string, onLine?: (l: string) => void): Promise<LoginState> => {
          onLine?.('Visit https://claude.example/login')
          return 'logged-in'
        }
      ),
      codexStatus: vi.fn(async (): Promise<LoginState> => 'logged-in'),
      codexLogin: vi.fn(
        async (
          _cli: string,
          _home: string,
          opts?: { onLine?: (l: string) => void }
        ): Promise<LoginState> => {
          opts?.onLine?.('Enter code AB-12')
          return 'logged-in'
        }
      ),
      claudeLogout: vi.fn(async (): Promise<LoginState> => 'logged-out'),
      codexLogout: vi.fn(async (): Promise<LoginState> => 'logged-out')
    }
    const service = createAgentService({
      userDataDir: tmp(),
      acquireMcp: async () => ({ url: '', token: '' }),
      activity: { stop: () => undefined },
      gate: { cancelAll: () => undefined },
      locate: (name) => `/bin/${name}`,
      auth,
      onEvent: (provider, e) => events.push([provider, e])
    })
    await service.login('claude')
    await service.login('codex', { deviceAuth: true })
    expect(events).toEqual([
      ['claude', { type: 'login-output', line: 'Visit https://claude.example/login' }],
      ['codex', { type: 'login-output', line: 'Enter code AB-12' }]
    ])
  })
})

describe('agentService conversation lifecycle', () => {
  // covers: Test-1584
  it('reports whether the CLI is installed and hands the cancel signal to the login', async () => {
    const { service, auth } = make()
    expect(service.installed('claude')).toBe(true)
    const abort = new AbortController()
    await service.login('claude', { signal: abort.signal })
    expect(auth.claudeLogin).toHaveBeenCalledWith('/bin/claude', expect.any(Function), abort.signal)
    await service.login('codex', { signal: abort.signal })
    expect(auth.codexLogin).toHaveBeenCalledWith(
      '/bin/codex',
      expect.any(String),
      expect.objectContaining({ signal: abort.signal })
    )
    const none = createAgentService({
      userDataDir: tmp(),
      acquireMcp: async () => ({ url: '', token: '' }),
      activity: { stop: () => undefined },
      gate: { cancelAll: () => undefined },
      locate: () => null,
      onEvent: () => undefined
    })
    expect(none.installed('codex')).toBe(false)
  })

  // covers: Test-1584
  it('end() closes the runner of that provider and the next runner() is a fresh one', () => {
    const { service } = make()
    const first = service.runner('claude')
    const other = service.runner('codex')
    service.end('claude')
    expect(service.runner('claude')).not.toBe(first)
    expect(service.runner('codex')).toBe(other)
    service.end('claude')
    service.end('claude')
  })

  // covers: Test-1608
  it('end() disposes the runner it drops, so the adapter process and the MCP session close', () => {
    const { service } = make()
    const claude = service.runner('claude')
    const codex = service.runner('codex')
    const disposeClaude = vi.spyOn(claude, 'dispose')
    const disposeCodex = vi.spyOn(codex, 'dispose')
    service.end('claude')
    expect(disposeClaude).toHaveBeenCalledTimes(1)
    expect(disposeCodex).not.toHaveBeenCalled()
  })
})
