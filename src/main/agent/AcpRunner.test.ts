import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { fileURLToPath } from 'url'
import {
  buildLaunch,
  createAcpRunner,
  type AdapterLaunch,
  type AgentProvider,
  type RunnerEvent
} from './AcpRunner'
import type { LoginState } from './cliAuth'

const MOCK = fileURLToPath(new URL('./__fixtures__/mockAcpAgent.mjs', import.meta.url))
const MCP = { url: 'http://127.0.0.1:47821/mcp', token: 'builtin-token-xyz' }

let dir: string
let log: string
let runners: Array<{ dispose(): void }>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ftpb-acp-'))
  log = join(dir, 'mock.log')
  runners = []
})
afterEach(() => {
  for (const r of runners) r.dispose()
  rmSync(dir, { recursive: true, force: true })
})

interface MockEntry {
  method: string
  params: {
    _meta?: unknown
    mcpServers?: unknown
    clientCapabilities?: unknown
    prompt?: unknown
    sessionId?: string
  }
  outcome?: unknown
}
const received = (): MockEntry[] =>
  existsSync(log)
    ? readFileSync(log, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : []
const first = (method: string): MockEntry | undefined => received().find((m) => m.method === method)

interface Made {
  runner: ReturnType<typeof createAcpRunner>
  events: RunnerEvent[]
  launches: AdapterLaunch[]
  spawnAdapter: ReturnType<typeof vi.fn>
  mcp: ReturnType<typeof vi.fn>
  status: ReturnType<typeof vi.fn>
}
interface Opts {
  provider?: AgentProvider
  scenario?: string
  installed?: boolean
  login?: LoginState
  onStop?: () => void
}

function make(o: Opts = {}): Made {
  const provider = o.provider ?? 'claude'
  const events: RunnerEvent[] = []
  const launches: AdapterLaunch[] = []
  const spawnAdapter = vi.fn((launch: AdapterLaunch) => {
    launches.push(launch)
    return spawn(process.execPath, [MOCK], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, MOCK_LOG: log, MOCK_SCENARIO: o.scenario ?? 'basic' }
    })
  })
  const mcp = vi.fn(async () => MCP)
  const status = vi.fn(async () => o.login ?? 'logged-in')
  const runner = createAcpRunner({
    provider,
    userDataDir: dir,
    locate: () => (o.installed === false ? null : `/bin/${provider}`),
    status,
    mcp,
    spawnAdapter,
    onEvent: (e) => events.push(e),
    onStop: o.onStop ?? (() => undefined)
  })
  runners.push(runner)
  return { runner, events, launches, spawnAdapter, mcp, status }
}

describe('AcpRunner start (Claude)', () => {
  // covers: Test-1417
  it('always sends the _meta triple that turns the built-in tools off', async () => {
    const { runner } = make()
    expect(await runner.start()).toEqual({ ok: true })
    expect(first('session/new')?.params._meta).toEqual({
      claudeCode: {
        options: { tools: [], settingSources: [], allowDangerouslySkipPermissions: false }
      }
    })
  })

  // covers: Test-1418
  it('hands the agent only our MCP server, with the Bearer token in a header', async () => {
    const { runner } = make()
    await runner.start()
    const params = first('session/new')?.params
    expect(params?.mcpServers).toEqual([
      {
        type: 'http',
        name: 'ftp-browser',
        url: MCP.url,
        headers: [{ name: 'Authorization', value: `Bearer ${MCP.token}` }]
      }
    ])
    // 파일·터미널 기능은 알리지 않는다(SDK가 빈 값을 false로 채운다)
    expect(first('initialize')?.params.clientCapabilities).toMatchObject({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false
    })
  })

  // covers: Test-1420
  it('reports NOT_INSTALLED without starting a process or opening the MCP server', async () => {
    const { runner, spawnAdapter, mcp } = make({ installed: false })
    const result = await runner.start()
    expect(result).toMatchObject({ ok: false, code: 'NOT_INSTALLED' })
    expect((result as { message: string }).message).toMatch(/claude/i)
    expect(spawnAdapter).not.toHaveBeenCalled()
    expect(mcp).not.toHaveBeenCalled()
  })

  // covers: Test-1421
  it('does not start when the CLI says the user is logged out', async () => {
    const { runner, spawnAdapter, status } = make({ login: 'logged-out' })
    expect(await runner.start()).toMatchObject({ ok: false, code: 'LOGIN_REQUIRED' })
    expect(status).toHaveBeenCalledWith('/bin/claude')
    expect(spawnAdapter).not.toHaveBeenCalled()
  })

  // covers: Test-1423
  it('turns "-32000 Authentication required" into the login-needed state', async () => {
    const { runner, events } = make({ scenario: 'auth' })
    await runner.start()
    expect(await runner.send('hi')).toMatchObject({ ok: false, code: 'LOGIN_REQUIRED' })
    expect(events).toContainEqual({ type: 'state', state: 'login-required' })
  })

  // covers: Test-1423
  it('also treats a -32000 answer to session/new as login needed', async () => {
    const { runner, events } = make({ scenario: 'auth-new' })
    expect(await runner.start()).toMatchObject({ ok: false, code: 'LOGIN_REQUIRED' })
    expect(events).toContainEqual({ type: 'state', state: 'login-required' })
  })

  it('streams the answer text and ends the turn', async () => {
    const { runner, events } = make()
    await runner.start()
    expect(await runner.send('hi')).toEqual({ ok: true, stopReason: 'end_turn' })
    expect(events).toContainEqual({ type: 'text', text: 'hello' })
    expect(first('session/prompt')?.params.prompt).toEqual([{ type: 'text', text: 'hi' }])
  })

  it('refuses a second message while one is running, and a message before start', async () => {
    const { runner } = make({ scenario: 'wait-cancel' })
    expect(await runner.send('x')).toMatchObject({ ok: false, code: 'NOT_RUNNING' })
    await runner.start()
    const turn = runner.send('one')
    expect(await runner.send('two')).toMatchObject({ ok: false, code: 'BUSY' })
    await runner.cancel()
    await turn
  })
})

describe('AcpRunner permission requests', () => {
  // covers: Test-1419
  it('lets our own Claude tool through once', async () => {
    const { runner } = make({ scenario: 'claude-ours' })
    await runner.start()
    expect(await runner.send('go')).toEqual({ ok: true, stopReason: 'end_turn' })
    expect(first('permission-outcome')?.outcome).toEqual({ outcome: 'selected', optionId: 'allow' })
  })

  // covers: Test-1419
  it.each(['claude-other', 'claude-spoof'])(
    'rejects the request of scenario %s',
    async (scenario) => {
      const { runner, events } = make({ scenario })
      await runner.start()
      const result = await runner.send('go')
      expect(first('permission-outcome')?.outcome).toEqual({ outcome: 'cancelled' })
      expect(result).toEqual({ ok: true, stopReason: 'cancelled' })
      expect(events.some((e) => e.type === 'rejected')).toBe(true)
    }
  )

  // covers: Test-1433
  it('shows why a rejected turn ended and still accepts the next message', async () => {
    const { runner, events } = make({ provider: 'codex', scenario: 'codex-edit' })
    await runner.start()
    const result = await runner.send('write a file')
    expect(result).toEqual({ ok: true, stopReason: 'cancelled' })
    expect(events).toContainEqual({ type: 'rejected', title: 'Apply patch' })
    expect(await runner.send('again')).toMatchObject({ ok: true })
  })
})

describe('AcpRunner stop', () => {
  // covers: Test-1424
  it('sends session/cancel to the agent and calls the app-wide stop', async () => {
    const onStop = vi.fn()
    const { runner } = make({ scenario: 'wait-cancel', onStop })
    await runner.start()
    const turn = runner.send('long job')
    await vi.waitFor(() => expect(first('session/prompt')).toBeDefined())
    await runner.cancel()
    expect(await turn).toEqual({ ok: true, stopReason: 'cancelled' })
    expect(first('session/cancel')?.params).toEqual({ sessionId: 's1' })
    expect(onStop).toHaveBeenCalledTimes(1)
  })

  it('dispose() ends the adapter process', async () => {
    const { runner, events } = make()
    await runner.start()
    runner.dispose()
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'state', state: 'stopped' }))
    expect(await runner.send('x')).toMatchObject({ ok: false, code: 'NOT_RUNNING' })
  })
})

describe('Codex launch', () => {
  // covers: Test-1431
  it('uses the app-private CODEX_HOME, read-only mode and the B17 feature switches', async () => {
    const { runner, launches } = make({ provider: 'codex' })
    await runner.start()
    const { env } = launches[0]
    expect(env.CODEX_HOME).toBe(join(dir, 'agent', 'codex'))
    expect(env.INITIAL_AGENT_MODE).toBe('read-only')
    expect(env.CODEX_PATH).toBe('/bin/codex')
    expect(JSON.parse(env.CODEX_CONFIG).features).toEqual({
      shell_tool: false,
      plugins: false,
      apps: false,
      browser_use: false,
      computer_use: false,
      hooks: false
    })
    expect(JSON.stringify(launches[0])).not.toContain('.codex')
    expect(first('session/new')?.params._meta).toBeUndefined()
  })

  it('keeps the Claude launch away from Codex variables', () => {
    const { env } = buildLaunch('claude', '/bin/claude', dir)
    expect(env.CLAUDE_CODE_EXECUTABLE).toBe('/bin/claude')
    expect(Object.keys(env).filter((k) => k.startsWith('CODEX'))).toEqual([])
  })
})
