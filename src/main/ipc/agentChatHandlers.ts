import { stat } from 'fs/promises'
import path from 'path'
import { ipcMain } from 'electron'
import { z } from 'zod'
import type { IpcResult } from '@shared/types/ipc'
import type {
  AgentChatState,
  AllowedFolders,
  AgentLoginResult,
  AgentProvider,
  AgentSendResult,
  AgentStartResult,
  AgentStatus,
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
import type { UiContextStore } from '../mcp/uiContext'
import { ipcError } from '../utils/errorClassifier'

export const ALLOWED_FOLDERS_KEY = 'agent.allowedFolders'
const MAX_FOLDERS = 50
/** 한 번에 보내는 메시지의 상한(글자). 넘는 입력은 에이전트에 닿기 전에 거절한다. */
const MAX_MESSAGE = 100_000
const PROVIDERS: readonly AgentProvider[] = ['claude', 'codex']
const PRESETS: readonly Preset[] = ['all', 'edit', 'auto']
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
    return kept ? { type: 'text', text: kept } : null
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
  /** 창이 닫힐 때: 로그인과 대화를 끝내고 기다리는 카드를 닫는다. 이후 다시 만든 창도 같은 IPC를 쓴다. */
  end(): void
  /** 앱이 끝날 때: `end`에 더해 게이트 구독을 푼다 */
  dispose(): void
}

interface ClosableWindow {
  on(event: 'closed', listener: () => void): unknown
}

/**
 * 어느 창이든 닫히면 대화·로그인·기다리는 카드를 끝낸다(`end`). 이 앱은 창이 하나뿐이다(`window-open`은 막혀 있고
 * macOS의 `activate`는 창이 하나도 없을 때만 새로 만든다). 모든 창이 에이전트 패널과 탭 위치를 가지므로, 마지막
 * 창이나 패널을 가진 창을 따로 가리지 않고 닫히는 창마다 정리한다. 처음 창과 나중에 만든 창 모두에 붙는다.
 */
export function endChatWhenWindowCloses(
  app: {
    on(event: 'browser-window-created', listener: (e: unknown, w: ClosableWindow) => void): unknown
  },
  existing: ClosableWindow[],
  end: () => void
): void {
  for (const w of existing) w.on('closed', end)
  app.on('browser-window-created', (_e, w) => w.on('closed', end))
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
  }
  const end = (): void => {
    login?.abort()
    endCurrent()
    gate.cancelAll()
    // 닫힌 창의 탭이 다음 대화의 쓰기 허용 범위에 남지 않게 한다
    deps.uiContext.clear()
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
    return service.runner(p).start()
  })
  handle('agent:send', async (text: unknown): Promise<AgentSendResult> => {
    if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_MESSAGE) {
      throw new Error('Send a message of 1 to 100,000 characters.')
    }
    if (!active) return { ok: false, code: 'NOT_RUNNING', message: 'No conversation is open.' }
    return service.runner(active).send(text)
  })
  handle('agent:cancel', async (): Promise<void> => {
    if (active) await service.runner(active).cancel()
    else service.stopApp()
  })
  handle('agent:end', (): void => endCurrent())
  handle(
    'agent:state',
    (): AgentChatState => ({ provider: active, state: lastState, running: lastState === 'running' })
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
