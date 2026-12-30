import { stat } from 'fs/promises'
import path from 'path'
import { ipcMain } from 'electron'
import { z } from 'zod'
import type { IpcResult } from '@shared/types/ipc'
import type {
  AgentChatState,
  AllowedFolders,
  AgentLoginResult,
  AgentOption,
  AgentOptionKind,
  AgentProvider,
  AgentSendResult,
  AgentStartResult,
  AgentStatus,
  AgentSteerResult,
  LoginState,
  ApprovalRequest,
  Policy,
  Preset,
  RejectedFolder,
  Risk,
  RunnerEvent,
  SessionGrant
} from '@shared/types/agent'
import type { AgentService } from '../agent/agentService'
import { AgentError } from '../mcp/agentOps'
import type { ApprovalGate, SettingsStore } from '../mcp/approvalGate'
import { localGuard } from '../mcp/localPolicy'
import { uiContextBlock, type UiContextStore } from '../mcp/uiContext'
import { ipcError } from '../utils/errorClassifier'

export const ALLOWED_FOLDERS_KEY = 'agent.allowedFolders'
const MAX_FOLDERS = 50
/** 한 번에 보내는 메시지의 상한(글자). 넘는 입력은 에이전트에 닿기 전에 거절한다. */
const MAX_MESSAGE = 100_000
const PROVIDERS: readonly AgentProvider[] = ['claude', 'codex']
const PRESETS: readonly Preset[] = ['all', 'edit', 'auto']
/** 렌더러가 바꿀 수 있는 세션 설정. 권한 방식은 없다(agent-experience E4). */
const OPTION_KINDS: readonly AgentOptionKind[] = ['model', 'effort']
const optionKey = (provider: AgentProvider, kind: AgentOptionKind): string =>
  `agent.${provider}.${kind}`
const RISKS: readonly Risk[] = ['read', 'write', 'upload', 'overwrite', 'delete']

/**
 * CLI가 응답에 끼워 넣는 안내문 줄("Notice: Raised this conversation's auto-compact window ...")과 "Compact
 * conversation" 도구 이벤트를 렌더러에 주지 않는다(builtin-agent §4-17). 안내문은 줄 맨 앞의 `Notice:`로 시작해 그
 * 줄이 끝날 때까지이고, 줄이 청크에 걸쳐도 이어서 거른다. 턴이 시작될 때마다 상태를 지운다.
 * shortcut: `Notice:`라는 글자가 청크 경계에서 갈라지면 걸러 내지 못한다. 실기에서 본 적이 없어 두지 않았다.
 */
export function createEventFilter(): (event: RunnerEvent) => RunnerEvent | null {
  let atLineStart = true
  let inNotice = false
  const hidden = new Set<string>()
  return (event) => {
    if (event.type === 'state' && event.state === 'running') {
      atLineStart = true
      inNotice = false
      hidden.clear()
    }
    if (event.type === 'tool') {
      if (/^compact conversation/i.test(event.title?.trim() ?? '')) hidden.add(event.id)
      return hidden.has(event.id) ? null : event
    }
    if (event.type !== 'text') return event
    let kept = ''
    for (const line of event.text.split(/(?<=\n)/)) {
      if (atLineStart && line.startsWith('Notice:')) inNotice = true
      if (!inNotice) kept += line
      atLineStart = line.endsWith('\n')
      if (atLineStart) inNotice = false
    }
    return kept ? { ...event, text: kept } : null
  }
}

/** 로컬 경로는 절대 경로여야 하고 제어 문자(NUL 포함)가 없어야 한다: `.`은 main의 작업 폴더로 풀린다 */
const plainAbsolute = (p: string): boolean => path.isAbsolute(p) && !/\p{Cc}/u.test(p)

const tabSchema = z
  .object({
    kind: z.enum(['local', 'remote']),
    server: z.string().max(300).optional(),
    path: z.string().max(4096)
  })
  .refine((tab) => tab.kind === 'remote' || plainAbsolute(tab.path), {
    message: 'A local tab path must be absolute.'
  })
const uiContextSchema = z.object({
  active: tabSchema,
  selection: z.array(z.string().max(4096)).max(1000),
  tabs: z.array(tabSchema).max(50)
})

export interface AgentChatDeps {
  service: AgentService
  gate: ApprovalGate
  uiContext: UiContextStore
  settings: SettingsStore
  /** 앱이 고정으로 허용하는 폴더 */
  defaultFolders: () => string[]
  /** 접속 토큰이 든 앱 데이터 폴더 같은 보호 경로 */
  protectedPaths: string[]
  /** 열린 창 모두에 이벤트를 보낸다 */
  broadcast: (channel: string, payload: unknown) => void
}

export interface AgentChat {
  /** `createAgentService`의 `onEvent`에 잇는다 */
  onEvent(provider: AgentProvider, event: RunnerEvent): void
  /** 내장 에이전트가 바꿀 수 있는 폴더: 고정 폴더와 사용자가 더한 폴더. 탭 폴더는 `uiContext`가 따로 준다. */
  allowedRoots(): string[]
  /**
   * 창을 닫을 때: 로그인과 대화를 끝내고 기다리는 카드를 닫는다. macOS는 창을 숨길 뿐이라(`hideOnCloseOnMac`) 탭이
   * 그대로 남으므로, 렌더러가 보고한 탭 위치는 지우지 않는다(같은 값은 다시 보내지 않는다).
   */
  end(): void
  /** 앱이 끝날 때: `end`에 더해 게이트 구독을 푼다 */
  dispose(): void
}

const fail = (err: unknown): IpcResult<never> =>
  err instanceof AgentError ? { success: false, error: err.message } : ipcError(err)

/**
 * 사용자가 설정에 적은 폴더를 허용해도 되는지(B19). 탭에서 연 폴더와 같은 규칙이다: 홈 아래이거나 외장 볼륨이어야
 * 하고(`/Applications`, `/opt`, `/Users/Shared`, `/Volumes` 자체는 아니다), 구역·홈과 그 위·링크 너머의 구역은 거절한다.
 */
async function folderProblem(
  p: string,
  protectedPaths: string[]
): Promise<RejectedFolder['reason'] | null> {
  if (!plainAbsolute(p)) return 'NOT_ABSOLUTE'
  const full = path.resolve(p)
  try {
    // Windows의 UNC·장치 경로는 어떤 파일 시스템 호출보다 먼저 이 검사가 거절한다
    await localGuard(protectedPaths, undefined, () => [full]).check(full, 'dest')
  } catch {
    return 'FORBIDDEN'
  }
  try {
    return (await stat(full)).isDirectory() ? null : 'NOT_A_FOLDER'
  } catch {
    return 'NOT_FOUND'
  }
}

/**
 * 내장 에이전트의 IPC(builtin-agent B20): 로그인, 대화, 승인, 정책, 세션 허용, 허용 폴더, 탭 위치. 한 번에 하나의
 * 대화만 연다. 다른 제공자를 시작하면 열려 있던 대화를 끝낸다(게이트의 카드는 제공자별로 나뉘지 않는다, §4-15).
 */
export function registerAgentChatHandlers(deps: AgentChatDeps): AgentChat {
  const { service, gate, settings, broadcast } = deps
  let active: AgentProvider | null = null
  let lastState: AgentChatState['state'] = null
  let options: AgentOption[] = []
  let used = false
  let login: AbortController | null = null
  const filters = new Map<AgentProvider, ReturnType<typeof createEventFilter>>()

  const handle = <A extends unknown[], T>(
    channel: string,
    fn: (...args: A) => T | Promise<T>
  ): void =>
    ipcMain.handle(channel, async (_event, ...args): Promise<IpcResult<T>> => {
      try {
        return { success: true, data: await fn(...(args as A)) }
      } catch (err) {
        return fail(err)
      }
    })
  const oneOf = <T extends string>(list: readonly T[], value: unknown, what: string): T => {
    if (!list.includes(value as T)) throw new Error(`Invalid ${what}.`)
    return value as T
  }

  const endCurrent = (): void => {
    if (active) service.end(active)
    active = null
    lastState = null
    options = []
    used = false
  }
  const end = (): void => {
    login?.abort()
    endCurrent()
    gate.cancelAll()
  }
  const storedFolders = (): string[] => {
    try {
      const parsed: unknown = JSON.parse(settings.get(ALLOWED_FOLDERS_KEY) ?? '[]')
      return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : []
    } catch {
      return []
    }
  }
  const folderState = (rejected?: RejectedFolder[]): AllowedFolders => ({
    defaults: deps.defaultFolders(),
    folders: storedFolders(),
    ...(rejected && rejected.length > 0 ? { rejected } : {})
  })

  // 저장은 한 번에 하나씩: 먼저 시작한 저장이 늦게 끝나 나중 저장(폴더를 뺀 것)을 되돌리지 않게 한다
  let saving: Promise<unknown> = Promise.resolve()

  const unsubscribe = gate.subscribe((event) => deps.broadcast('agent:approval', event))

  handle('agent:status', async (provider: unknown): Promise<AgentStatus> => {
    const p = oneOf(PROVIDERS, provider, 'provider')
    const installed = service.installed(p)
    return { installed, login: installed ? await service.status(p) : 'unknown' }
  })
  handle(
    'agent:login',
    async (provider: unknown, opts?: { deviceAuth?: boolean }): Promise<AgentLoginResult> => {
      const p = oneOf(PROVIDERS, provider, 'provider')
      if (login) throw new Error('A sign-in is already in progress.')
      const abort = (login = new AbortController())
      try {
        const state = await service.login(p, {
          deviceAuth: opts?.deviceAuth === true,
          signal: abort.signal
        })
        return { login: state, cancelled: abort.signal.aborted }
      } finally {
        login = null
      }
    }
  )
  handle('agent:logout', async (provider: unknown): Promise<LoginState> => {
    const p = oneOf(PROVIDERS, provider, 'provider')
    if (active === p) endCurrent()
    return service.logout(p)
  })
  handle('agent:login-cancel', (): boolean => {
    login?.abort()
    return login !== null
  })

  handle('agent:start', async (provider: unknown): Promise<AgentStartResult> => {
    const p = oneOf(PROVIDERS, provider, 'provider')
    if (active && active !== p) endCurrent()
    active = p
    return service.runner(p).start({
      model: settings.get(optionKey(p, 'model')),
      effort: settings.get(optionKey(p, 'effort'))
    })
  })
  const message = (text: unknown): string => {
    if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_MESSAGE) {
      throw new Error('Send a message of 1 to 100,000 characters.')
    }
    return text
  }
  // 메시지마다 그것을 쓴 때의 화면을 붙인다: 모델이 "이 폴더"를 알려고 도구를 먼저 부르지 않는다(E3). 기다렸다가
  // 보내는 사이 사용자가 다른 폴더로 갔을 수 있어 렌더러가 함께 준다. 알림일 뿐이라 허용 폴더와는 상관이 없고,
  // 모양이 틀리면 메시지만 보낸다.
  const seen = (context: unknown): string | null =>
    uiContextBlock(uiContextSchema.safeParse(context).data)
  handle('agent:send', async (text: unknown, context: unknown): Promise<AgentSendResult> => {
    const body = message(text)
    if (!active) return { ok: false, code: 'NOT_RUNNING', message: 'No conversation is open.' }
    used = true
    return service.runner(active).send(body, seen(context))
  })
  handle('agent:steer', async (text: unknown, context: unknown): Promise<AgentSteerResult> => {
    const body = message(text)
    const taken = active !== null && (await service.runner(active).steer(body, seen(context)))
    return taken ? { ok: true } : { ok: false, code: 'NOT_DELIVERED' }
  })
  handle('agent:set-option', async (kind: unknown, value: unknown): Promise<AgentOption[]> => {
    const k = oneOf(OPTION_KINDS, kind, 'setting')
    const provider = active
    if (typeof value !== 'string' || !provider) throw new Error('Invalid setting.')
    // 구동기가 어댑터가 알린 값인지 확인한다: 받아들여진 값만 저장한다
    const changed = await service.runner(provider).setOption(k, value)
    settings.set(optionKey(provider, k), value)
    return changed
  })
  handle('agent:cancel', async (): Promise<void> => {
    if (active) await service.runner(active).cancel()
    else service.stopApp()
  })
  handle('agent:end', (): void => endCurrent())
  handle(
    'agent:state',
    (): AgentChatState => ({
      provider: active,
      state: lastState,
      running: lastState === 'running',
      ...(used ? { used } : {}),
      ...(options.length > 0 ? { options } : {})
    })
  )

  handle('agent:approval-respond', (id: unknown, answer: unknown): boolean => {
    if (typeof id !== 'string') throw new Error('Invalid approval id.')
    // 허용 두 값 말고는 게이트가 거부로 본다
    return gate.respond(id, answer)
  })
  handle('agent:approval-pending', (): ApprovalRequest[] => gate.pending())
  handle('agent:grants', (): SessionGrant[] => gate.grants())
  handle('agent:revoke-grant', (id: unknown): boolean => {
    if (typeof id !== 'string') throw new Error('Invalid grant id.')
    return gate.revokeGrant(id)
  })

  handle('agent:policy', (): Policy => gate.policy())
  handle('agent:set-preset', (preset: unknown, confirmed?: unknown): Policy => {
    gate.setPreset(oneOf(PRESETS, preset, 'preset'), { confirmed: confirmed === true })
    return gate.policy()
  })
  handle('agent:set-override', (risk: unknown, auto: unknown, confirmed?: unknown): Policy => {
    if (auto !== null && typeof auto !== 'boolean') throw new Error('Invalid setting.')
    gate.setOverride(oneOf(RISKS, risk, 'risk'), auto, { confirmed: confirmed === true })
    return gate.policy()
  })

  handle('agent:allowed-folders', (): AllowedFolders => folderState())
  handle('agent:set-allowed-folders', (paths: unknown): Promise<AllowedFolders> => {
    if (
      !Array.isArray(paths) ||
      paths.length > MAX_FOLDERS ||
      paths.some((p) => typeof p !== 'string')
    ) {
      throw new Error(`Send up to ${MAX_FOLDERS} folder paths.`)
    }
    const save = async (): Promise<AllowedFolders> => {
      const known = new Set(storedFolders())
      const kept: string[] = []
      const rejected: RejectedFolder[] = []
      for (const p of paths as string[]) {
        // 이미 저장된 폴더는 다시 따지지 않는다(연결이 끊긴 외장 드라이브의 항목을 지우지 않는다). 쓸 때마다 가드가 본다.
        const reason = known.has(p) ? null : await folderProblem(p, deps.protectedPaths)
        const folder = known.has(p) ? p : path.resolve(p)
        if (reason) rejected.push({ path: p, reason })
        else if (!kept.includes(folder)) kept.push(folder)
      }
      settings.set(ALLOWED_FOLDERS_KEY, JSON.stringify(kept))
      return folderState(rejected)
    }
    const run = saving.then(save)
    saving = run.catch(() => undefined)
    return run
  })

  handle('agent:ui-context', (context: unknown): void => {
    // 활성 탭이 없으면 렌더러가 null을 보낸다: 마지막으로 알린 탭을 잊는다
    if (context === null) return deps.uiContext.clear()
    const { active: tab, selection, tabs } = uiContextSchema.parse(context)
    deps.uiContext.set({ active: tab, selection, tabs })
  })

  return {
    onEvent(provider, event) {
      if (event.type === 'login-output') {
        broadcast('agent:login-output', { provider, line: event.line })
        return
      }
      // 끝난 대화의 늦은 이벤트는 버린다
      if (provider !== active) return
      let filter = filters.get(provider)
      if (!filter) filters.set(provider, (filter = createEventFilter()))
      const shown = filter(event)
      if (event.type === 'state') lastState = event.state
      if (event.type === 'options') options = event.options
      if (shown) broadcast('agent:runner-event', { provider, event: shown })
    },
    allowedRoots: () => [...deps.defaultFolders(), ...storedFolders()],
    end,
    dispose() {
      unsubscribe()
      end()
    }
  }
}
