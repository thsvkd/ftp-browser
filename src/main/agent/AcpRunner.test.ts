import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcess } from 'child_process'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { fileURLToPath } from 'url'
import {
  adapterEnv,
  buildLaunch,
  createAcpRunner,
  ensureCodexHome,
  spawnAdapterProcess,
  type AdapterLaunch,
  type AgentProvider,
  type RunnerDeps,
  type RunnerEvent
} from './AcpRunner'
import type { LoginState } from './cliAuth'
import { CARD_EXPIRES_MS } from '../mcp/approvalGate'

// 실제 spawn으로 흘려보내되 호출 인자를 볼 수 있게 한다
vi.mock('child_process', async (orig) => {
  const m = await orig<typeof import('child_process')>()
  return { ...m, spawn: vi.fn(m.spawn) }
})

// 쓰기 실패를 시험이 끼워 넣을 수 있게 한다(그 밖에는 실제 fs)
vi.mock('fs', async (orig) => {
  const m = await orig<typeof import('fs')>()
  return { ...m, writeFileSync: vi.fn(m.writeFileSync) }
})

/** 실제 하위 프로세스를 기다린다: 기본 1초는 느린 CI 러너(macOS Intel)가 프로세스를 띄우는 데 모자란다 */
const waitFor = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, 10_000)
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

/** config.toml의 최상위 값과 한 단계 표만 읽는다(값은 JSON 문법과 같다) */
function parseToml(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  let table = out
  for (const line of text.split('\n').filter((l) => l.trim() && !l.startsWith('#'))) {
    const head = /^\[(\w+)\]$/.exec(line)
    if (head) table = out[head[1]] = {}
    else {
      const [key, value] = line.split(' = ')
      table[key] = JSON.parse(value)
    }
  }
  return out
}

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
  procs: ChildProcess[]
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
  onDead?: () => void
  startTimeoutMs?: number
  cancelGraceMs?: number
  mcpDelayMs?: number
  statusDelayMs?: number
  killGraceMs?: number
  statusError?: boolean
  spawnAdapter?: (launch: AdapterLaunch) => ChildProcess
  loadSdk?: RunnerDeps['loadSdk']
}

function make(o: Opts = {}): Made {
  const provider = o.provider ?? 'claude'
  const events: RunnerEvent[] = []
  const launches: AdapterLaunch[] = []
  const procs: ChildProcess[] = []
  const spawnAdapter = vi.fn((launch: AdapterLaunch) => {
    launches.push(launch)
    if (o.spawnAdapter) return o.spawnAdapter(launch)
    const proc = spawn(process.execPath, [MOCK], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, MOCK_LOG: log, MOCK_SCENARIO: o.scenario ?? 'basic' }
    })
    procs.push(proc)
    return proc
  })
  const mcp = vi.fn(async () => {
    if (o.mcpDelayMs) await new Promise((r) => setTimeout(r, o.mcpDelayMs))
    return MCP
  })
  const status = vi.fn(async () => {
    if (o.statusError) throw new Error('status blew up')
    if (o.statusDelayMs) await new Promise((r) => setTimeout(r, o.statusDelayMs))
    return o.login ?? 'logged-in'
  })
  const runner = createAcpRunner({
    provider,
    userDataDir: dir,
    locate: () => (o.installed === false ? null : `/bin/${provider}`),
    status,
    mcp,
    spawnAdapter,
    onEvent: (e) => events.push(e),
    onStop: o.onStop ?? (() => undefined),
    onDead: o.onDead ?? (() => undefined),
    startTimeoutMs: o.startTimeoutMs,
    cancelGraceMs: o.cancelGraceMs,
    killGraceMs: o.killGraceMs,
    loadSdk: o.loadSdk
  })
  runners.push(runner)
  return { runner, events, launches, procs, spawnAdapter, mcp, status }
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

  // covers: Test-1565
  it('does not start when the login state cannot be confirmed', async () => {
    const { runner, spawnAdapter, mcp } = make({ login: 'unknown' })
    expect(await runner.start()).toMatchObject({ ok: false, code: 'START_FAILED' })
    expect(spawnAdapter).not.toHaveBeenCalled()
    expect(mcp).not.toHaveBeenCalled()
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

describe('AcpRunner options', () => {
  const sets = (): unknown[] =>
    received()
      .filter((m) => m.method === 'session/set_config_option')
      .map((m) => m.params)

  // covers: Test-1674
  it('offers only the model and the effort, and starts Claude with Sonnet at medium effort', async () => {
    const { runner, events } = make({ scenario: 'options' })
    expect(await runner.start()).toEqual({ ok: true })
    expect(sets()).toEqual([
      { sessionId: 's1', configId: 'model', value: 'sonnet' },
      { sessionId: 's1', configId: 'effort', value: 'medium' }
    ])
    const last = events.filter((e) => e.type === 'options').pop()
    expect(last).toMatchObject({
      options: [
        {
          kind: 'model',
          value: 'sonnet',
          choices: [{ value: 'default' }, { value: 'sonnet' }, {}]
        },
        { kind: 'effort', value: 'medium', choices: [{ value: 'low', name: 'LOW' }, {}] }
      ]
    })
    expect(JSON.stringify(events)).not.toContain('bypassPermissions')
  })

  // covers: Test-1674
  it('starts with the saved choice, never sends a value the agent does not know, and leaves Codex alone', async () => {
    const saved = make({ scenario: 'options' })
    await saved.runner.start({ model: 'haiku', effort: 'low' })
    // haiku는 깊이 `low`를 알리지 않는다
    expect(sets()).toEqual([{ sessionId: 's1', configId: 'model', value: 'haiku' }])
    rmSync(log)
    await make({ scenario: 'options' }).runner.start({ model: 'gone', effort: 'low' })
    expect(sets()).toEqual([])
    rmSync(log)
    await make({ scenario: 'options', provider: 'codex' }).runner.start()
    expect(sets()).toEqual([])
  })

  // covers: Test-1674
  it('opens the conversation even when a setting cannot be applied', async () => {
    const { runner } = make({ scenario: 'options-fail' })
    expect(await runner.start()).toEqual({ ok: true })
    expect(await runner.send('hi')).toMatchObject({ ok: true })
  })

  // covers: Test-1675
  it('changes an offered value, and refuses anything else', async () => {
    const { runner } = make({ scenario: 'options' })
    await runner.start()
    const changed = await runner.setOption('model', 'haiku')
    expect(changed.map((o) => [o.kind, o.value])).toEqual([
      ['model', 'haiku'],
      ['effort', 'medium']
    ])
    await expect(runner.setOption('model', 'nope')).rejects.toThrow(/not offered/)
    await expect(runner.setOption('mode' as never, 'bypassPermissions')).rejects.toThrow(
      /not offered/
    )
    expect(sets()).toHaveLength(3)
  })
})

describe('AcpRunner steering', () => {
  // covers: Test-1676
  it('hands a message to the running turn with what the user sees', async () => {
    const { runner, events } = make({ scenario: 'steer' })
    await runner.start()
    const turn = runner.send('long job')
    await waitFor(() => expect(first('session/prompt')).toBeDefined())
    expect(await runner.steer('only the images', '<ui-context>{}</ui-context>')).toBe(true)
    expect(first('_session/steering')?.params).toEqual({
      sessionId: 's1',
      prompt: [
        { type: 'text', text: '<ui-context>{}</ui-context>' },
        { type: 'text', text: 'only the images' }
      ],
      _meta: { steering: { idleBehavior: 'promptRequired' } }
    })
    await waitFor(() =>
      expect(events).toContainEqual({ type: 'text', text: 'steered', messageId: 'm2' })
    )
    await runner.cancel()
    await turn
  })

  // covers: Test-1676
  it.each(['steer-idle', 'steer-fail', 'wait-cancel'])(
    'reports a message the turn did not take (%s)',
    async (scenario) => {
      const { runner } = make({ scenario })
      await runner.start()
      expect(await runner.steer('no turn yet', null)).toBe(false)
      const turn = runner.send('long job')
      await waitFor(() => expect(first('session/prompt')).toBeDefined())
      expect(await runner.steer('more', null)).toBe(false)
      await runner.cancel()
      // 중지한 턴에는 끼워 넣지 않는다
      expect(await runner.steer('after stop', null)).toBe(false)
      await turn
      expect(received().filter((m) => m.method === '_session/steering')).toHaveLength(
        scenario === 'wait-cancel' ? 0 : 1
      )
    }
  )
})

describe('AcpRunner events', () => {
  // covers: Test-1677
  it.each([
    [
      'claude',
      'tools-claude',
      [
        { id: 'c1', tool: 'list_directory' },
        { id: 'c1', tool: undefined, target: '/photos' },
        { id: 'c1', status: 'completed' },
        { id: 'c2', title: 'other: read', tool: undefined, target: undefined }
      ]
    ],
    [
      'codex',
      'tools-codex',
      [
        { id: 'x1', tool: 'rename', target: '/a → /b' },
        { id: 'x2', title: 'other: read', tool: undefined, target: undefined }
      ]
    ]
  ] as const)(
    'names our own tool and what it acts on, and nothing for other tools (%s)',
    async (provider, scenario, expected) => {
      const { runner, events } = make({ provider, scenario })
      await runner.start()
      await runner.send('go')
      const tools = events.filter((e) => e.type === 'tool')
      expect(tools).toHaveLength(expected.length)
      expected.forEach((e, i) => expect(tools[i]).toMatchObject(e))
      expect(events).toContainEqual({ type: 'text', text: 'hello', messageId: 'm1' })
    }
  )
})

describe('AcpRunner stop', () => {
  // covers: Test-1424
  it('sends session/cancel to the agent and calls the app-wide stop', async () => {
    const onStop = vi.fn()
    const { runner } = make({ scenario: 'wait-cancel', onStop })
    await runner.start()
    const turn = runner.send('long job')
    await waitFor(() => expect(first('session/prompt')).toBeDefined())
    await runner.cancel()
    expect(await turn).toEqual({ ok: true, stopReason: 'cancelled' })
    expect(first('session/cancel')?.params).toEqual({ sessionId: 's1' })
    expect(onStop).toHaveBeenCalledTimes(1)
  })

  // covers: Test-1563
  it('ends the waiting approval cards when the adapter dies mid-turn, and only then', async () => {
    const onStop = vi.fn()
    const onDead = vi.fn()
    const { runner, procs } = make({ scenario: 'wait-cancel', onStop, onDead })
    await runner.start()
    const turn = runner.send('long job')
    await waitFor(() => expect(first('session/prompt')).toBeDefined())
    procs[0].kill()
    expect(await turn).toMatchObject({ ok: false, code: 'ERROR' })
    expect(onDead).toHaveBeenCalledTimes(1)
    // 외부 에이전트의 작업까지 멈추는 onStop은 부르지 않는다
    expect(onStop).not.toHaveBeenCalled()
    const idle = vi.fn()
    const second = make({ onDead: idle })
    await second.runner.start()
    second.runner.dispose()
    expect(idle).not.toHaveBeenCalled()
  })

  it('dispose() ends the adapter process', async () => {
    const { runner, events } = make()
    await runner.start()
    runner.dispose()
    await waitFor(() => expect(events).toContainEqual({ type: 'state', state: 'stopped' }))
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
    expect(JSON.parse(env.CODEX_CONFIG)).toEqual({
      // 모델이 쓸 수 있는 도구는 우리 MCP 도구, MCP 리소스 도구, 승인 요청으로 막히는 apply_patch뿐이다(B17).
      // 이미지 읽기, 웹 검색, 하위 에이전트도 끈다.
      features: {
        shell_tool: false,
        plugins: false,
        apps: false,
        browser_use: false,
        computer_use: false,
        hooks: false,
        view_image: false,
        multi_agent: false,
        goals: false,
        image_generation: false
      },
      web_search: 'disabled',
      agents: { enabled: false }
    })
    expect(JSON.stringify(launches[0])).not.toContain('.codex')
    expect(first('session/new')?.params._meta).toBeUndefined()
  })

  // covers: Test-1543
  it('writes the same switches to the private config.toml on every start', async () => {
    const file = join(dir, 'agent', 'codex', 'config.toml')
    mkdirSync(join(dir, 'agent', 'codex'), { recursive: true })
    writeFileSync(file, 'web_search = "live"\n')
    const { runner, launches } = make({ provider: 'codex' })
    await runner.start()
    // 제목 생성 스레드는 CODEX_CONFIG를 받지 못하므로 이 파일이 같은 값을 줘야 한다
    expect(parseToml(readFileSync(file, 'utf-8'))).toEqual(JSON.parse(launches[0].env.CODEX_CONFIG))
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o077).toBe(0)
  })

  // covers: Test-1561
  it('replaces config.toml by renaming a finished file, so a reader never sees a partial one', () => {
    const home = join(dir, 'agent', 'codex')
    const file = join(home, 'config.toml')
    mkdirSync(home, { recursive: true })
    const target = join(dir, 'elsewhere.toml')
    writeFileSync(target, 'keep = 1\n')
    symlinkSync(target, file)
    ensureCodexHome(dir)
    // 링크 대상은 그대로이고 링크가 일반 파일로 바뀐다
    expect(readFileSync(target, 'utf-8')).toBe('keep = 1\n')
    expect(statSync(file).isFile()).toBe(true)
    expect(parseToml(readFileSync(file, 'utf-8')).web_search).toBe('disabled')
    // Windows의 파일 번호는 2^53을 넘어, 수로 읽으면 다른 파일이 같은 번호로 보일 수 있다
    const inode = (): bigint => statSync(file, { bigint: true }).ino
    const before = inode()
    ensureCodexHome(dir)
    expect(inode()).not.toBe(before)
    expect(readdirSync(home)).toEqual(['config.toml'])
  })

  // covers: Test-1568
  it('leaves no temporary file behind when writing it fails', () => {
    vi.mocked(writeFileSync).mockImplementationOnce((path) => {
      writeFileSync(path, 'half')
      throw new Error('ENOSPC')
    })
    expect(() => ensureCodexHome(dir)).toThrow(/ENOSPC/)
    expect(readdirSync(join(dir, 'agent', 'codex'))).toEqual([])
  })

  // covers: Test-1562
  it('refuses a symlinked CODEX_HOME so nothing is written outside it', () => {
    const outside = join(dir, 'outside')
    mkdirSync(outside)
    mkdirSync(join(dir, 'agent'))
    symlinkSync(outside, join(dir, 'agent', 'codex'))
    expect(() => ensureCodexHome(dir)).toThrow(/symbolic link/)
    expect(readdirSync(outside)).toEqual([])
  })

  // covers: Test-1555
  it('answers START_FAILED instead of rejecting when the status check or the Codex home fails', async () => {
    expect(await make({ statusError: true }).runner.start()).toMatchObject({
      ok: false,
      code: 'START_FAILED'
    })
    mkdirSync(join(dir, 'agent', 'codex', 'config.toml'), { recursive: true })
    const { runner, spawnAdapter } = make({ provider: 'codex' })
    expect(await runner.start()).toMatchObject({ ok: false, code: 'START_FAILED' })
    expect(spawnAdapter).not.toHaveBeenCalled()
  })

  // covers: Test-1682
  it('takes back "starting" when the start fails before there is a process', async () => {
    const { runner, events, mcp, spawnAdapter } = make()
    mcp.mockRejectedValueOnce(new Error('The port is taken.'))
    expect(await runner.start()).toMatchObject({ ok: false, code: 'START_FAILED' })
    expect(spawnAdapter).not.toHaveBeenCalled()
    const states = (): unknown[] => events.flatMap((e) => (e.type === 'state' ? [e.state] : []))
    expect(states()).toEqual(['starting', 'stopped'])
    // 한 번만 알리고, 다시 시작할 수 있다
    runner.dispose()
    expect(states()).toEqual(['starting', 'stopped'])
  })

  it('keeps the Claude launch away from Codex variables', () => {
    const { env } = buildLaunch('claude', '/bin/claude', dir)
    expect(env.CLAUDE_CODE_EXECUTABLE).toBe('/bin/claude')
    expect(Object.keys(env).filter((k) => k.startsWith('CODEX'))).toEqual([])
  })
})

describe('AcpRunner late and foreign permission requests', () => {
  // covers: Test-1534
  it('rejects a permission request that arrives after the user stopped the turn', async () => {
    const { runner } = make({ scenario: 'late-perm' })
    await runner.start()
    const turn = runner.send('go')
    await waitFor(() => expect(first('session/prompt')).toBeDefined())
    await runner.cancel()
    await turn
    expect(first('permission-outcome')?.outcome).toEqual({ outcome: 'cancelled' })
  })

  // covers: Test-1534
  it('rejects a request that names another session id', async () => {
    const { runner } = make({ scenario: 'claude-ours-other-session' })
    await runner.start()
    await runner.send('go')
    expect(first('permission-outcome')?.outcome).toEqual({ outcome: 'cancelled' })
  })
})

describe('AcpRunner lifecycle limits', () => {
  // covers: Test-1535
  it('gives up on an adapter that never answers initialize', async () => {
    const { runner, events } = make({ scenario: 'hang-init', startTimeoutMs: 300 })
    expect(await runner.start()).toMatchObject({ ok: false, code: 'START_FAILED' })
    await waitFor(() => expect(events).toContainEqual({ type: 'state', state: 'stopped' }))
    expect(await runner.send('x')).toMatchObject({ ok: false, code: 'NOT_RUNNING' })
  })

  // covers: Test-1536
  it('ends a turn the adapter does not stop and frees the runner', async () => {
    const { runner } = make({ scenario: 'ignore-cancel', cancelGraceMs: 300 })
    await runner.start()
    const turn = runner.send('long')
    await waitFor(() => expect(first('session/prompt')).toBeDefined())
    await runner.cancel()
    expect(await turn).toMatchObject({ ok: false, code: 'ERROR' })
    expect(await runner.send('again')).toMatchObject({ ok: false, code: 'NOT_RUNNING' })
  })

  // covers: Test-1537
  it('does not spawn an adapter when dispose() comes while the MCP server is opening', async () => {
    const { runner, spawnAdapter } = make({ mcpDelayMs: 200 })
    const started = runner.start()
    await new Promise((r) => setTimeout(r, 50))
    runner.dispose()
    expect(await started).toMatchObject({ ok: false, code: 'START_FAILED' })
    expect(spawnAdapter).not.toHaveBeenCalled()
  })

  // covers: Test-1538
  it('reports START_FAILED when the adapter process cannot be spawned', async () => {
    const { runner } = make({
      spawnAdapter: () =>
        spawn(join(dir, 'no-such-binary'), [], { stdio: ['pipe', 'pipe', 'ignore'] })
    })
    expect(await runner.start()).toMatchObject({ ok: false, code: 'START_FAILED' })
  })

  // covers: Test-1539
  it('stops the app side before it waits for the adapter to take the cancel', async () => {
    const seen: boolean[] = []
    const { runner } = make({
      scenario: 'wait-cancel',
      onStop: () => seen.push(received().some((m) => m.method === 'session/cancel'))
    })
    await runner.start()
    const turn = runner.send('long')
    await waitFor(() => expect(first('session/prompt')).toBeDefined())
    await runner.cancel()
    await turn
    expect(seen).toEqual([false])
  })

  // covers: Test-1542
  it.skipIf(process.platform === 'win32')(
    'keeps the agent folder private to the user',
    async () => {
      const { runner } = make({ provider: 'codex' })
      await runner.start()
      for (const sub of ['agent', join('agent', 'codex'), join('agent', 'work')])
        expect(statSync(join(dir, sub)).mode & 0o077).toBe(0)
    }
  )
})

describe('AcpRunner stale events and races', () => {
  const stopped = (events: RunnerEvent[]): number =>
    events.filter((e) => e.type === 'state' && e.state === 'stopped').length

  // covers: Test-1548
  it('ignores the late exit of an earlier adapter process once a new one runs', async () => {
    const { runner, events, procs } = make()
    await runner.start()
    procs[0].kill()
    await waitFor(() => expect(stopped(events)).toBe(1))
    expect(await runner.start()).toEqual({ ok: true })
    procs[0].emit('exit', 0, null)
    expect(await runner.send('hi')).toEqual({ ok: true, stopReason: 'end_turn' })
    expect(stopped(events)).toBe(1)
  })

  // covers: Test-1549
  it('does not spawn an adapter when dispose() comes during the login check', async () => {
    const { runner, spawnAdapter, mcp, events } = make({ statusDelayMs: 200 })
    const started = runner.start()
    await new Promise((r) => setTimeout(r, 50))
    runner.dispose()
    expect(await started).toMatchObject({ ok: false, code: 'START_FAILED' })
    expect(spawnAdapter).not.toHaveBeenCalled()
    expect(mcp).not.toHaveBeenCalled()
    expect(events).toEqual([])
  })

  // covers: Test-1549
  it('closes the adapter when dispose() comes while session/new is pending', async () => {
    const { runner, events, procs } = make({ scenario: 'slow-new' })
    const started = runner.start()
    await waitFor(() => expect(first('session/new')).toBeDefined())
    runner.dispose()
    expect(await started).toMatchObject({ ok: false, code: 'START_FAILED' })
    await waitFor(() => expect(procs[0].exitCode ?? procs[0].signalCode).not.toBeNull())
    expect(stopped(events)).toBe(1)
    expect(await runner.send('x')).toMatchObject({ ok: false, code: 'NOT_RUNNING' })
  })

  // covers: Test-1548, Test-1549
  describe('with a scripted SDK', () => {
    /** 프로세스와 연결을 시험이 쥐는 가짜 어댑터. `onNew`가 `session/new` 응답 직전에 불린다. */
    function scripted(onNew: () => void = () => undefined): {
      proc: ChildProcess
      notify: { fn: () => Promise<void> }
      hold: { prompt: boolean }
      onRequest: (method: string, params: object) => unknown
      closeConnection: () => void
      spawnAdapter: () => ChildProcess
      loadSdk: () => Promise<typeof import('@agentclientprotocol/sdk')>
    } {
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        exitCode: null,
        signalCode: null,
        kill: vi.fn()
      }) as unknown as ChildProcess
      let closeConnection: () => void = () => undefined
      const handlers: Record<string, (c: { params: object }) => unknown> = {}
      const notify = { fn: async (): Promise<void> => undefined }
      const hold = { prompt: false }
      const connection = {
        agent: {
          request: async (method: string): Promise<object> => {
            if (method === 'session/prompt' && hold.prompt) return new Promise(() => undefined)
            if (method !== 'session/new') return {}
            onNew()
            return { sessionId: 's1' }
          },
          notify: () => notify.fn()
        },
        closed: new Promise<void>((resolve) => (closeConnection = resolve)),
        close: (): void => undefined
      }
      const builder = {
        onRequest: (method: string, h: (c: { params: object }) => unknown) => {
          handlers[method] = h
          return builder
        },
        onNotification: () => builder,
        connect: () => connection
      }
      return {
        proc,
        notify,
        hold,
        onRequest: (method, params) => handlers[method]({ params }),
        closeConnection: () => closeConnection(),
        spawnAdapter: () => proc,
        loadSdk: async () =>
          ({
            PROTOCOL_VERSION: 1,
            ndJsonStream: () => ({}),
            client: () => builder
          }) as unknown as typeof import('@agentclientprotocol/sdk')
      }
    }

    const ours = {
      sessionId: 's1',
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
      toolCall: {
        toolCallId: 't1',
        title: 'mcp__ftp-browser__x',
        _meta: { claudeCode: { toolName: 'mcp__ftp-browser__x' } }
      }
    }
    const restart = async (): Promise<{
      one: ReturnType<typeof scripted>
      two: ReturnType<typeof scripted>
      runner: ReturnType<typeof createAcpRunner>
    }> => {
      const one = scripted()
      const two = scripted()
      const queue = [one, two]
      const { runner } = make({
        spawnAdapter: () => queue[0].spawnAdapter(),
        loadSdk: () => queue[0].loadSdk()
      })
      await runner.start()
      one.proc.emit('exit', 0, null)
      queue.shift()
      expect(await runner.start()).toEqual({ ok: true })
      return { one, two, runner }
    }

    // covers: Test-1566
    it('does not close a newer session when an earlier session/cancel notice fails late', async () => {
      const one = scripted()
      let fail: (e: Error) => void = () => undefined
      one.notify.fn = () => new Promise((_, reject) => (fail = reject))
      const two = scripted()
      const queue = [one, two]
      const { runner } = make({
        spawnAdapter: () => queue[0].spawnAdapter(),
        loadSdk: () => queue[0].loadSdk()
      })
      await runner.start()
      const cancelled = runner.cancel()
      one.proc.emit('exit', 0, null)
      queue.shift()
      expect(await runner.start()).toEqual({ ok: true })
      fail(new Error('write after end'))
      await cancelled
      expect(await runner.send('x')).toMatchObject({ ok: true })
    })

    // covers: Test-1567
    it('rejects a permission request when no turn is running or it comes from an earlier connection', async () => {
      const { one, two, runner } = await restart()
      const cancelled = { outcome: { outcome: 'cancelled' } }
      // 턴이 없을 때(끝난 턴의 늦은 요청)
      expect(two.onRequest('session/request_permission', ours)).toEqual(cancelled)
      two.hold.prompt = true
      const turn = runner.send('go')
      // 턴이 도는 동안에도 이전 연결의 요청(같은 sessionId)은 거절한다
      expect(one.onRequest('session/request_permission', ours)).toEqual(cancelled)
      expect(two.onRequest('session/request_permission', ours)).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' }
      })
      runner.dispose()
      await turn
    })

    it('does not report a start whose adapter exited as session/new answered', async () => {
      const fake: ReturnType<typeof scripted> = scripted(() => fake.proc.emit('exit', 1, null))
      const { runner, events } = make(fake)
      expect(await runner.start()).toMatchObject({ ok: false, code: 'START_FAILED' })
      expect(events).not.toContainEqual({ type: 'state', state: 'ready' })
      expect(await runner.send('x')).toMatchObject({ ok: false, code: 'NOT_RUNNING' })
    })

    it('ignores the late connection close of an earlier adapter once a new one runs', async () => {
      const one = scripted()
      const two = scripted()
      const queue = [one, two]
      const { runner, events } = make({
        spawnAdapter: () => queue[0].spawnAdapter(),
        loadSdk: () => queue[0].loadSdk()
      })
      await runner.start()
      one.proc.emit('exit', 0, null)
      queue.shift()
      expect(await runner.start()).toEqual({ ok: true })
      one.closeConnection()
      await new Promise((r) => setTimeout(r, 20))
      expect(events.filter((e) => e.type === 'state' && e.state === 'stopped')).toHaveLength(1)
      expect(await runner.send('x')).toMatchObject({ ok: true })
    })
  })

  // covers: Test-1550
  it('drops the stop timer when the turn ends, so a later turn is not cut off', async () => {
    const { runner } = make({ scenario: 'cancel-then-slow', cancelGraceMs: 250 })
    await runner.start()
    const turn = runner.send('one')
    await waitFor(() => expect(first('session/prompt')).toBeDefined())
    await runner.cancel()
    expect(await turn).toEqual({ ok: true, stopReason: 'cancelled' })
    // 새 턴이 유예 시간보다 오래 걸려도 이전 중지의 타이머가 세션을 끊지 않는다
    expect(await runner.send('two')).toEqual({ ok: true, stopReason: 'end_turn' })
  })

  // covers: Test-1552 (Windows에는 무시할 수 있는 SIGTERM이 없다: kill()이 곧바로 프로세스를 끝낸다)
  it.skipIf(process.platform === 'win32')(
    'kills an adapter that ignores SIGTERM after a grace period',
    async () => {
      const { runner, procs } = make({ scenario: 'ignore-term', killGraceMs: 200 })
      await runner.start()
      const kill = vi.spyOn(procs[0], 'kill')
      runner.dispose()
      expect(kill.mock.calls).toEqual([[]])
      await new Promise((r) => setTimeout(r, 100))
      expect(kill.mock.calls).toEqual([[]]) // 유예 시간 안에는 SIGKILL을 보내지 않는다
      await vi.waitFor(() => expect(procs[0].signalCode).toBe('SIGKILL'), { timeout: 3000 })
      expect(kill.mock.calls).toEqual([[], ['SIGKILL']])
    }
  )
})

describe('adapter environment', () => {
  // covers: Test-1530
  it('does not pass API keys or Node options to the adapter, and runs it as plain Node', () => {
    const env = adapterEnv(buildLaunch('codex', '/bin/codex', dir), {
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'k',
      OPENAI_API_KEY: 'k',
      NODE_OPTIONS: '--require x',
      CODEX_HOME: '/user/.codex'
    })
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.CODEX_HOME).toBe(join(dir, 'agent', 'codex'))
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(env.PATH).toBe('/usr/bin')
  })
})

describe('adapter spawn wiring', () => {
  afterEach(() => vi.unstubAllEnvs())

  // covers: Test-1546
  it('spawns the adapter with the allow-listed environment, not process.env', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'k')
    vi.stubEnv('OPENAI_API_KEY', 'k')
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/c')
    vi.stubEnv('NODE_OPTIONS', '--require x')
    vi.mocked(spawn).mockImplementationOnce(() => ({}) as ChildProcess)
    spawnAdapterProcess(buildLaunch('claude', '/bin/claude', dir))
    const env = vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env as Record<string, string>
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CLAUDE_CONFIG_DIR', 'NODE_OPTIONS'])
      expect(env[k]).toBeUndefined()
    expect(env.PATH).toBe(process.env.PATH)
    expect(env.HOME).toBe(process.env.HOME)
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(env.CLAUDE_CODE_EXECUTABLE).toBe('/bin/claude')
  })

  // covers: Test-1569
  it('fixes the connector switch and a tool timeout longer than the approval card for Claude', () => {
    const { env } = buildLaunch('claude', '/bin/claude', dir)
    expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false')
    expect(Number(env.MCP_TOOL_TIMEOUT)).toBeGreaterThan(CARD_EXPIRES_MS)
  })

  // covers: Test-1570
  it('spawns with the app values even when the user environment sets the same names', () => {
    vi.stubEnv('ENABLE_CLAUDEAI_MCP_SERVERS', 'true')
    vi.stubEnv('MCP_TOOL_TIMEOUT', '1')
    vi.mocked(spawn).mockImplementationOnce(() => ({}) as ChildProcess)
    const launch = buildLaunch('claude', '/bin/claude', dir)
    spawnAdapterProcess(launch)
    const env = vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env as Record<string, string>
    expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false')
    expect(env.MCP_TOOL_TIMEOUT).toBe(launch.env.MCP_TOOL_TIMEOUT)
    // 허용 목록에는 없으므로 앱 값이 없을 때 사용자 값은 새지 않는다
    const bare = adapterEnv({ ...launch, env: {} })
    expect(bare.ENABLE_CLAUDEAI_MCP_SERVERS).toBeUndefined()
    expect(bare.MCP_TOOL_TIMEOUT).toBeUndefined()
  })

  // covers: Test-1571
  it('does not put the Claude-only variables into the Codex launch', () => {
    const { env } = buildLaunch('codex', '/bin/codex', dir)
    expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBeUndefined()
    expect(env.MCP_TOOL_TIMEOUT).toBeUndefined()
  })
})
