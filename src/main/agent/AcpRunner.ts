import { spawn, type ChildProcess } from 'child_process'
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { createRequire } from 'module'
import { dirname, join } from 'path'
import { Readable, Writable } from 'stream'
import type {
  ClientConnection,
  ContentBlock,
  SessionConfigOption,
  StopReason
} from '@agentclientprotocol/sdk'
import { summarizeTarget } from '../mcp/agentActivity'
import { CARD_EXPIRES_MS } from '../mcp/approvalGate'
import { decidePermission, SERVER_NAME, type AgentProvider } from './acpPolicy'
import { agentEnv } from './agentEnv'
import type { CliName } from './cliLocator'
import type { LoginState } from './cliAuth'
import type { AgentOption, AgentOptionKind, RunnerEvent } from '@shared/types/agent'

export type { AgentProvider, RunnerEvent }

/** 어댑터를 띄우는 방법. `env`는 앱이 덧붙이는 변수만 담는다(실제 spawn이 process.env 위에 얹는다). */
export interface AdapterLaunch {
  provider: AgentProvider
  env: Record<string, string>
  cwd: string
}

export type StartResult =
  | { ok: true }
  | { ok: false; code: 'NOT_INSTALLED' | 'LOGIN_REQUIRED' | 'START_FAILED'; message: string }
export type SendResult =
  | { ok: true; stopReason: StopReason }
  | { ok: false; code: 'NOT_RUNNING' | 'BUSY' | 'LOGIN_REQUIRED' | 'ERROR'; message: string }

export interface RunnerDeps {
  provider: AgentProvider
  userDataDir: string
  locate: (name: CliName) => string | null
  /** 이 에이전트의 CLI가 알려 주는 로그인 여부(`claude auth status`, `codex login status`) */
  status: (cliPath: string) => Promise<LoginState>
  /** 내장 에이전트가 쓸 MCP 서버 주소와 토큰 */
  mcp: () => Promise<{ url: string; token: string }>
  spawnAdapter?: (launch: AdapterLaunch) => ChildProcess
  loadSdk?: () => Promise<typeof import('@agentclientprotocol/sdk')>
  onEvent: (event: RunnerEvent) => void
  /** [중지]가 `session/cancel`과 함께 부르는 앱 쪽 중지(`agent:stop`과 승인 대기 취소) */
  onStop: () => void
  /** 어댑터가 턴 도중 끝났을 때 대기 중인 승인 카드만 닫는다(외부 에이전트의 작업은 멈추지 않는다) */
  onDead: () => void
  /** `initialize`와 `session/new`를 기다리는 시간(기본 60초) */
  startTimeoutMs?: number
  /** [중지] 뒤에 어댑터가 턴을 끝내길 기다리는 시간(기본 10초). 넘기면 어댑터를 끊는다. */
  cancelGraceMs?: number
  /** 어댑터가 SIGTERM을 받고도 살아 있을 때 SIGKILL을 보내기까지의 시간(기본 2초) */
  killGraceMs?: number
}

const AUTH_REQUIRED = -32000
const START_TIMEOUT_MS = 60_000
const CANCEL_GRACE_MS = 10_000
const KILL_GRACE_MS = 2_000
const OPTION_TIMEOUT_MS = 5_000

export type OptionPrefs = Partial<Record<AgentOptionKind, string>>
/**
 * 사용자가 고른 값이 없을 때의 모델과 깊이(agent-experience E4). 파일 관리는 가벼운 모델로 충분하고, 무거운 기본
 * 모델은 단순한 질문에도 첫 글자까지 두 배쯤 걸렸다.
 */
const DEFAULT_OPTIONS: Record<AgentProvider, OptionPrefs> = {
  claude: { model: 'sonnet', effort: 'medium' },
  codex: {}
}
/** 보이고 바꿀 수 있는 설정의 범주. 권한 방식(`mode`)은 여기에 없으므로 알리지도 바꾸지도 않는다. */
const OPTION_KIND: Record<string, AgentOptionKind> = { model: 'model', thought_level: 'effort' }

type KnownOption = AgentOption & { configId: string }
function readOptions(config: SessionConfigOption[] | null | undefined): KnownOption[] {
  const found: KnownOption[] = []
  for (const o of config ?? []) {
    const kind = Object.hasOwn(OPTION_KIND, o.category ?? '') ? OPTION_KIND[o.category!] : undefined
    if (!kind || o.type !== 'select' || found.some((f) => f.kind === kind)) continue
    const choices = o.options.flatMap((c) => ('options' in c ? c.options : [c]))
    found.push({
      kind,
      configId: o.id,
      value: o.currentValue,
      choices: choices.map(({ value, name, description }) => ({
        value,
        name,
        ...(description ? { description } : {})
      }))
    })
  }
  return found
}

/**
 * 우리 MCP 도구의 이름과 대상(agent-experience E10). Claude는 이름을 `mcp__서버__도구`로, Codex는 입력에 서버와
 * 도구로 알린다. 다른 도구의 입력은 읽지 않는다.
 */
function ownCall(u: { _meta?: unknown; rawInput?: unknown }): { tool?: string; target?: string } {
  const raw = (u.rawInput ?? {}) as Record<string, unknown>
  const meta = u._meta as { claudeCode?: { toolName?: unknown } } | null | undefined
  const name = (u as { name?: unknown }).name ?? meta?.claudeCode?.toolName
  const prefix = `mcp__${SERVER_NAME}__`
  if (typeof name === 'string')
    return name.startsWith(prefix)
      ? { tool: name.slice(prefix.length), target: summarizeTarget(raw) }
      : {}
  if (typeof raw.tool === 'string')
    return raw.server === SERVER_NAME
      ? { tool: raw.tool, target: summarizeTarget((raw.arguments ?? {}) as typeof raw) }
      : {}
  return {}
}

/** Claude는 B5의 `_meta` 3종이 없으면 기본이 모든 권한 허용이다. 항상 보낸다. */
const CLAUDE_META = {
  claudeCode: { options: { tools: [], settingSources: [], allowDangerouslySkipPermissions: false } }
}
/**
 * B17: 셸·플러그인·앱·브라우저·컴퓨터 사용·훅·이미지 읽기·하위 에이전트·웹 검색을 끈다. 한 곳에서 만들어
 * `CODEX_CONFIG`(세션 설정)와 `config.toml`(제목 생성 같은 세션 밖 스레드)이 같은 값을 쓴다.
 */
const CODEX_SETTINGS: Record<string, string | Record<string, boolean>> = {
  web_search: 'disabled',
  features: {
    shell_tool: false,
    plugins: false,
    apps: false,
    browser_use: false,
    computer_use: false,
    hooks: false,
    // 파일 읽기 정책(B19)을 거치지 않고 모델이 이미지를 읽거나 내보내는 도구
    view_image: false,
    multi_agent: false,
    goals: false,
    image_generation: false
  },
  // gpt-6.3-astra처럼 `multi_agent: false`가 듣지 않는 모델의 하위 에이전트 도구도 뺀다
  agents: { enabled: false }
}
const CODEX_CONFIG = JSON.stringify(CODEX_SETTINGS)

export function codexHome(userDataDir: string): string {
  return join(userDataDir, 'agent', 'codex')
}

/**
 * 전용 `CODEX_HOME`을 만들고(없으면 `codex login status`도 실패한다) 끄는 설정을 `config.toml`에 쓴다. 시작할 때마다
 * 덮어쓴다. 제목 생성기는 세션 설정 없이 스레드를 열어 `CODEX_CONFIG`가 닿지 않기 때문이다. 어댑터가 읽는 순간과
 * 겹쳐도 빈 파일이나 잘린 파일이 보이지 않게 같은 폴더의 임시 파일을 `rename`으로 바꿔 넣는다(`config.toml`이
 * 링크였으면 링크가 바뀌고 대상은 그대로다). 홈 폴더가 링크면 홈 밖에 쓰게 되므로 던진다.
 */
export function ensureCodexHome(userDataDir: string): string {
  const home = codexHome(userDataDir)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  if (lstatSync(home).isSymbolicLink()) throw new Error(`${home} is a symbolic link.`)
  const line = ([k, v]: [string, unknown]): string => `${k} = ${JSON.stringify(v)}`
  const entries = Object.entries(CODEX_SETTINGS)
  const tables = entries.filter(([, v]) => typeof v === 'object')
  const toml = [
    '# FTP Browser가 시작할 때마다 다시 쓴다. 고쳐도 덮어쓴다.',
    ...entries.filter(([, v]) => typeof v !== 'object').map(line),
    ...tables.flatMap(([k, v]) => [`[${k}]`, ...Object.entries(v).map(line)])
  ]
  const file = join(home, 'config.toml')
  const tmp = `${file}.${process.pid}.tmp`
  rmSync(tmp, { force: true })
  try {
    writeFileSync(tmp, toml.join('\n') + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
  return home
}

/**
 * Claude 전용 고정 환경(사용자 값보다 앞선다, 허용 목록에는 없다).
 * - `MCP_TOOL_TIMEOUT`: 승인 카드를 기다리는 동안 도구 호출이 끊기지 않게 카드 만료(30분)보다 길게 둔다. 설정이 없으면 60초에 끊긴다(실기 확인).
 * - `ENABLE_CLAUDEAI_MCP_SERVERS`: `tools: []`와 `settingSources: []`로는 막히지 않는 claude.ai 계정 커넥터를 끈다(B5, B6).
 */
const CLAUDE_FIXED_ENV = {
  MCP_TOOL_TIMEOUT: String(CARD_EXPIRES_MS + 5 * 60_000),
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false'
}

export function buildLaunch(
  provider: AgentProvider,
  cliPath: string,
  userDataDir: string
): AdapterLaunch {
  const cwd = join(userDataDir, 'agent', 'work')
  if (provider === 'claude')
    return { provider, cwd, env: { CLAUDE_CODE_EXECUTABLE: cliPath, ...CLAUDE_FIXED_ENV } }
  return {
    provider,
    cwd,
    env: {
      CODEX_PATH: cliPath,
      CODEX_HOME: codexHome(userDataDir),
      INITIAL_AGENT_MODE: 'read-only',
      CODEX_CONFIG
    }
  }
}

const ADAPTER_PACKAGE = {
  claude: '@agentclientprotocol/claude-agent-acp',
  codex: '@agentclientprotocol/codex-acp'
} as const

export const adapterEnv = (
  launch: AdapterLaunch,
  base: NodeJS.ProcessEnv = process.env
): Record<string, string> => agentEnv(base, { ...launch.env, ELECTRON_RUN_AS_NODE: '1' })

/** 어댑터를 Electron 자체(`ELECTRON_RUN_AS_NODE`)로 띄운다. 이 모드는 ASAR 안의 ESM과 의존 패키지를 그대로 읽는다. */
export function spawnAdapterProcess(launch: AdapterLaunch): ChildProcess {
  const pkgJson = createRequire(__filename).resolve(
    `${ADAPTER_PACKAGE[launch.provider]}/package.json`
  )
  const pkg = createRequire(pkgJson)(pkgJson) as { bin: string | Record<string, string> }
  const bin = typeof pkg.bin === 'string' ? pkg.bin : Object.values(pkg.bin)[0]
  const entry = join(dirname(pkgJson), bin)
  return spawn(process.execPath, [entry], {
    cwd: launch.cwd,
    env: adapterEnv(launch),
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true
  })
}

const errorCode = (e: unknown): number | undefined =>
  typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'number'
    ? (e as { code: number }).code
    : undefined
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export function createAcpRunner(deps: RunnerDeps): {
  /** `prefs`는 저장된 모델·깊이다. 없는 것은 앱의 처음 값, 어댑터가 모르는 값은 어댑터의 기본값이 된다. */
  start(prefs?: OptionPrefs): Promise<StartResult>
  /** `context`는 메시지 앞에 따로 붙는 화면 정보다(E3) */
  send(text: string, context?: string | null): Promise<SendResult>
  /** 도는 턴에 메시지를 끼워 넣는다. 턴이 받지 못했으면 false다(E6). */
  steer(text: string, context?: string | null): Promise<boolean>
  /** 알린 값 가운데 하나로 바꾸고 바뀐 목록을 돌려준다 */
  setOption(kind: AgentOptionKind, value: string): Promise<AgentOption[]>
  cancel(): Promise<void>
  dispose(): void
} {
  const { provider, onEvent } = deps
  const cliName: CliName = provider
  let child: ChildProcess | null = null
  let conn: ClientConnection | null = null
  let sessionId: string | null = null
  let running = false
  let starting: Promise<StartResult> | null = null
  let disposed = false
  // [중지] 뒤 다음 `send`까지 어댑터가 새로 요청하는 권한을 모두 거절한다
  let cancelled = false
  let abortTurn: ((e: Error) => void) | null = null
  let graceTimer: ReturnType<typeof setTimeout> | null = null
  let options: KnownOption[] = []
  let canSteer = false
  // 어댑터가 도구의 이름을 첫 이벤트에만 싣는다: 뒤따르는 갱신이 우리 도구의 것인지 기억한다
  const ownTools = new Set<string>()

  const publicOptions = (): AgentOption[] =>
    options.map(({ kind, value, choices }) => ({ kind, value, choices }))
  const setOptions = (config: SessionConfigOption[] | null | undefined): void => {
    options = readOptions(config)
    onEvent({ type: 'options', options: publicOptions() })
  }
  const applyOption = async (kind: AgentOptionKind, value: string): Promise<void> => {
    const option = options.find((o) => o.kind === kind)
    const connection = conn
    if (!connection || !sessionId || !option?.choices.some((c) => c.value === value))
      throw new Error('This setting is not offered by the agent.')
    const res = await withTimeout(
      connection.agent.request('session/set_config_option', {
        sessionId,
        configId: option.configId,
        value
      }),
      OPTION_TIMEOUT_MS
    )
    if (conn === connection) setOptions(res.configOptions)
  }
  const promptOf = (text: string, context?: string | null): ContentBlock[] =>
    [context, text].flatMap((t) => (t ? [{ type: 'text', text: t }] : []))

  /** `starting`을 알렸고 아직 `ready`나 `stopped`를 알리지 않았다 */
  let opening = false
  const teardown = (): void => {
    const c = conn
    const p = child
    sessionId = null
    conn = null
    child = null
    if (graceTimer) clearTimeout(graceTimer)
    graceTimer = null
    c?.close()
    p?.kill()
    // SIGTERM을 무시하는 프로세스가 남지 않게 한다
    // (이미 끝난 프로세스에는 Node가 신호를 보내지 않는다)
    if (p) setTimeout(() => p.kill('SIGKILL'), deps.killGraceMs ?? KILL_GRACE_MS).unref()
    const turnOpen = abortTurn !== null
    abortTurn?.(new Error('The agent stopped.'))
    // 끝난 턴의 승인 카드가 남지 않게 한다(어댑터가 남긴 자식이 연결을 붙들고 있을 수 있다)
    if (turnOpen) deps.onDead()
    // 프로세스를 띄우기 전에 실패해도 알린다: "여는 중"에 멈춰 있지 않게 한다
    if (p || opening) onEvent({ type: 'state', state: 'stopped' })
    opening = false
  }
  const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The agent did not answer in time.')), ms)
      work.then(resolve, reject).finally(() => clearTimeout(timer))
    })

  const startFailed = (): StartResult => {
    teardown()
    return { ok: false, code: 'START_FAILED', message: 'The agent was closed while starting.' }
  }

  async function doStart(prefs: OptionPrefs): Promise<StartResult> {
    const cli = deps.locate(cliName)
    if (!cli) {
      return {
        ok: false,
        code: 'NOT_INSTALLED',
        message: `The ${cliName} CLI was not found. Install it, sign in, and try again.`
      }
    }
    let loginState: LoginState
    try {
      loginState = await deps.status(cli)
    } catch (e) {
      return { ok: false, code: 'START_FAILED', message: messageOf(e) }
    }
    if (disposed) return startFailed()
    if (loginState === 'logged-out') {
      onEvent({ type: 'state', state: 'login-required' })
      return { ok: false, code: 'LOGIN_REQUIRED', message: `Sign in to ${cliName} first.` }
    }
    // 확인하지 못했다면 CLI에 저장된 다른 인증(API 키 등)으로 시작해 과금이 생길 수 있다
    if (loginState !== 'logged-in') {
      return { ok: false, code: 'START_FAILED', message: `Could not confirm the ${cliName} login.` }
    }
    opening = true
    onEvent({ type: 'state', state: 'starting' })
    try {
      const launch = buildLaunch(provider, cli, deps.userDataDir)
      // 로그인 정보가 들어가는 폴더라 다른 사용자가 읽지 못하게 한다
      mkdirSync(launch.cwd, { recursive: true, mode: 0o700 })
      if (provider === 'codex') ensureCodexHome(deps.userDataDir)
      const mcp = await deps.mcp()
      const sdk = await (deps.loadSdk ?? (() => import('@agentclientprotocol/sdk')))()
      if (disposed) return startFailed()
      const proc = (deps.spawnAdapter ?? spawnAdapterProcess)(launch)
      child = proc
      let spawnError: (e: Error) => void = () => undefined
      const spawnFailed = new Promise<never>((_, reject) => (spawnError = reject))
      spawnFailed.catch(() => undefined)
      // 이 프로세스가 지금 것일 때만 정리한다(옛 프로세스의 늦은 종료가 새 세션을 닫지 않게)
      proc.on('error', (e) => {
        spawnError(e)
        if (child === proc) teardown()
      })
      proc.on('exit', () => {
        if (child === proc) teardown()
      })
      const stream = sdk.ndJsonStream(
        Writable.toWeb(proc.stdin as Writable) as WritableStream<Uint8Array>,
        Readable.toWeb(proc.stdout as Readable) as ReadableStream<Uint8Array>
      )
      const app = sdk
        .client({ name: 'ftp-browser' })
        .onRequest('session/request_permission', ({ params }) => {
          if (cancelled || !running || conn !== connection || params.sessionId !== sessionId)
            return { outcome: { outcome: 'cancelled' } }
          const decision = decidePermission(provider, params)
          if (decision.allow)
            return { outcome: { outcome: 'selected', optionId: decision.optionId } }
          onEvent({ type: 'rejected', title: decision.title })
          return { outcome: { outcome: 'cancelled' } }
        })
        .onNotification('session/update', ({ params }) => {
          const u = params.update
          if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
            onEvent({
              type: 'text',
              text: u.content.text,
              ...(u.messageId ? { messageId: u.messageId } : {})
            })
          } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
            const { tool, target } = ownCall(u)
            if (tool) ownTools.add(u.toolCallId)
            onEvent({
              type: 'tool',
              id: u.toolCallId,
              title: u.title ?? undefined,
              status: u.status ?? undefined,
              tool,
              target:
                target ??
                (ownTools.has(u.toolCallId) && u.rawInput
                  ? summarizeTarget(u.rawInput as Record<string, unknown>)
                  : undefined)
            })
          } else if (u.sessionUpdate === 'config_option_update') {
            setOptions(u.configOptions)
          }
        })
      const connection = app.connect(stream)
      conn = connection
      void connection.closed.then(() => {
        if (conn === connection) teardown()
      })
      const session = await withTimeout(
        Promise.race([
          spawnFailed,
          (async () => {
            const init = await connection.agent.request('initialize', {
              protocolVersion: sdk.PROTOCOL_VERSION,
              clientCapabilities: {}
            })
            const steering = init._meta?.steering as { supported?: unknown } | undefined
            canSteer = steering?.supported === true
            // `sessionId`는 session/new가 답하기 전에도 세션이 권한을 물을 수 있어 먼저 받아 둔다
            return connection.agent.request('session/new', {
              cwd: launch.cwd,
              mcpServers: [
                {
                  type: 'http',
                  name: SERVER_NAME,
                  url: mcp.url,
                  headers: [{ name: 'Authorization', value: `Bearer ${mcp.token}` }]
                }
              ],
              ...(provider === 'claude' ? { _meta: CLAUDE_META } : {})
            })
          })()
        ]),
        deps.startTimeoutMs ?? START_TIMEOUT_MS
      )
      // `dispose()`와 어댑터 종료는 `teardown()`이 연결을 비운다. 응답과 맞붙으면 정리된 연결에 성공을 적을 수 있다.
      if (conn !== connection) return startFailed()
      sessionId = session.sessionId
      setOptions(session.configOptions)
      // 모델이 먼저다: 고를 수 있는 깊이는 모델마다 다르다
      for (const kind of ['model', 'effort'] as const) {
        const want = prefs[kind] ?? DEFAULT_OPTIONS[provider][kind]
        const option = options.find((o) => o.kind === kind)
        // 설정은 대화를 여는 데 꼭 필요하지 않다: 모르는 값과 실패는 어댑터의 기본값으로 둔다
        if (want && option?.value !== want && option?.choices.some((c) => c.value === want))
          await applyOption(kind, want).catch(() => undefined)
      }
      if (conn !== connection) return startFailed()
      opening = false
      onEvent({ type: 'state', state: 'ready' })
      return { ok: true }
    } catch (e) {
      teardown()
      if (errorCode(e) === AUTH_REQUIRED) {
        onEvent({ type: 'state', state: 'login-required' })
        return { ok: false, code: 'LOGIN_REQUIRED', message: messageOf(e) }
      }
      return { ok: false, code: 'START_FAILED', message: messageOf(e) }
    }
  }

  return {
    start(prefs = {}) {
      // 여는 중에는 세션 id가 있어도 설정을 적용하는 중일 수 있다
      if (starting) return starting
      if (sessionId) return Promise.resolve<StartResult>({ ok: true })
      starting = doStart(prefs).finally(() => (starting = null))
      return starting
    },

    async setOption(kind, value) {
      await applyOption(kind, value)
      return publicOptions()
    },

    async steer(text, context) {
      if (!conn || !sessionId || !running || cancelled || !canSteer) return false
      try {
        const res = (await conn.agent.request('_session/steering', {
          sessionId,
          prompt: promptOf(text, context),
          _meta: { steering: { idleBehavior: 'promptRequired' } }
        })) as { outcome?: unknown } | null
        return res?.outcome === 'injected'
      } catch {
        return false
      }
    },

    async send(text, context) {
      const agent = conn?.agent
      if (!agent || !sessionId)
        return { ok: false, code: 'NOT_RUNNING', message: 'The agent is not running.' }
      if (running)
        return { ok: false, code: 'BUSY', message: 'A message is already being answered.' }
      running = true
      cancelled = false
      onEvent({ type: 'state', state: 'running' })
      const ended = new Promise<never>((_, reject) => (abortTurn = reject))
      ended.catch(() => undefined)
      try {
        const res = await Promise.race([
          agent.request('session/prompt', { sessionId, prompt: promptOf(text, context) }),
          ended
        ])
        return { ok: true, stopReason: res.stopReason }
      } catch (e) {
        if (errorCode(e) === AUTH_REQUIRED) {
          onEvent({ type: 'state', state: 'login-required' })
          return { ok: false, code: 'LOGIN_REQUIRED', message: messageOf(e) }
        }
        return { ok: false, code: 'ERROR', message: messageOf(e) }
      } finally {
        running = false
        abortTurn = null
        if (graceTimer) clearTimeout(graceTimer)
        graceTimer = null
        if (sessionId) onEvent({ type: 'state', state: 'ready' })
      }
    },

    async cancel() {
      cancelled = true
      // 앱 쪽 작업과 승인 카드를 먼저 끝낸다. 어댑터가 느리거나 죽어도 도구 호출은 멈춘다.
      deps.onStop()
      const connection = conn
      if (!connection || !sessionId) return
      if (running) {
        graceTimer ??= setTimeout(() => {
          graceTimer = null
          teardown()
        }, deps.cancelGraceMs ?? CANCEL_GRACE_MS)
      }
      try {
        await connection.agent.notify('session/cancel', { sessionId })
      } catch {
        // 알림이 늦게 실패했을 때 그사이 시작된 새 세션을 닫지 않는다
        if (conn === connection) teardown()
      }
    },

    dispose() {
      disposed = true
      teardown()
    }
  }
}
