import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { toast } from 'sonner'
import { t, type MessageKey } from '@renderer/i18n'
import { confirmDialog } from '@renderer/stores/useConfirmStore'
import { useLayoutStore } from '@renderer/stores/useLayoutStore'
import type { IpcResult } from '@shared/types/ipc'
import type {
  AgentChatState,
  AgentLoginOutput,
  AgentLoginResult,
  AgentProvider,
  AgentRunnerEvent,
  AgentSendResult,
  AgentStartResult,
  AgentStatus,
  AllowedFolders,
  Answer,
  ApprovalRequest,
  GateEvent,
  LoginState,
  Policy,
  Preset,
  Risk,
  SessionGrant
} from '@shared/types/agent'

export type AgentMessage =
  | { id: number; kind: 'user' | 'agent' | 'note' | 'rejected'; text: string }
  | { id: number; kind: 'tool'; toolId: string; title: string; status: string }

export interface LoginProgress {
  provider: AgentProvider
  busy: boolean
  /** CLI가 출력한 줄(주소, 기기 코드). 끝나면 비운다. */
  lines: string[]
  result: LoginState | 'cancelled' | 'error' | null
}

/** 플로팅 패널의 위치와 크기(px) */
export interface FloatRect {
  x: number
  y: number
  w: number
  h: number
}

export const MAX_LOGIN_LINES = 20
/** 긴 대화에서 화면이 느려지지 않게: 남기는 메시지 수와 한 메시지의 글자 수 */
export const MAX_MESSAGES = 2000
export const MAX_MESSAGE_CHARS = 200_000
/** main이 받는 메시지의 상한(`agent:send`). 넘으면 보내기 전에 거절한다. */
export const MAX_SEND_CHARS = 100_000
const DEFAULT_POLICY: Policy = { preset: 'all', overrides: {} }
const IDLE: AgentChatState = { provider: null, state: null, running: false }

interface AgentStore {
  /** 화면에서 고른 제공자. 대화가 열려 있으면 그 제공자와 같다. */
  provider: AgentProvider
  status: Partial<Record<AgentProvider, AgentStatus>>
  login: LoginProgress | null
  chat: AgentChatState
  messages: AgentMessage[]
  draft: string
  approvals: ApprovalRequest[]
  grants: SessionGrant[]
  policy: Policy
  folders: AllowedFolders | null
  /** 오른쪽 레일에서 보이는 탭 */
  railTab: 'info' | 'agent'
  floating: boolean
  rect: FloatRect | null

  setDraft: (draft: string) => void
  setRailTab: (tab: 'info' | 'agent') => void
  setFloating: (floating: boolean) => void
  setRect: (rect: FloatRect) => void
  refreshStatus: (provider?: AgentProvider) => Promise<void>
  signIn: (provider: AgentProvider, deviceAuth?: boolean) => Promise<void>
  cancelSignIn: () => Promise<void>
  signOut: (provider: AgentProvider) => Promise<void>
  chooseProvider: (provider: AgentProvider) => Promise<void>
  send: (text: string) => Promise<void>
  cancel: () => Promise<void>
  newConversation: () => Promise<void>
  /** 답을 main에 전했는가 */
  respond: (id: string, answer: Answer) => Promise<boolean>
  revokeGrant: (id: string) => Promise<void>
  changePreset: (preset: Preset) => Promise<void>
  changeOverride: (risk: Risk, auto: boolean | null) => Promise<void>
  /** "모두 확인으로 돌아가기": 자동 프리셋과 켜 둔 단계별 자동 승인 전부를 푼다(B10) */
  restoreAskAll: () => Promise<void>
  loadFolders: () => Promise<void>
  saveFolders: (paths: string[]) => Promise<AllowedFolders | null>
}

let seq = 0
/** 정책을 바꾼 횟수: 다시 읽은 정책이 그 사이 사용자가 바꾼 정책을 덮지 않게 한다 */
let policyEpoch = 0
const append = (list: AgentMessage[], m: AgentMessage): AgentMessage[] =>
  [...list, m].slice(-MAX_MESSAGES)
const note = (kind: 'note' | 'rejected', text: string): AgentMessage => ({
  id: ++seq,
  kind,
  text
})

/** 오류 코드를 사용자 문장으로. 모르는 코드는 일반 문장에 main의 설명을 붙인다. */
export function errorText(code: string, message?: string): string {
  const key = `agent.error.${code}` as MessageKey
  const text = t(key)
  return text === key ? t('agent.error.generic', { message: message ?? code }) : text
}

type Called<T> = { ok: true; data: T } | { ok: false; error: string }

async function call<T>(
  channel: Parameters<typeof window.api.invoke>[0],
  ...args: unknown[]
): Promise<Called<T>> {
  try {
    const result = await window.api.invoke<IpcResult<T>>(channel, ...args)
    return result.success ? { ok: true, data: result.data } : { ok: false, error: result.error }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** 에이전트 패널을 보이게 한다: 떼어 낸 패널은 그대로 두고, 아니면 레일을 펴서 에이전트 탭을 고른다. */
export function revealAgent(): void {
  const { floating, setRailTab } = useAgentStore.getState()
  if (floating) return
  setRailTab('agent')
  if (useLayoutStore.getState().right.collapsed)
    useLayoutStore.getState().commit('right', { collapsed: false })
}

/** 단축키: 보이면 숨기고(떼어 낸 패널은 레일로 되돌리고 레일의 탭은 접는다) 숨겨져 있으면 보인다. */
export function toggleAgent(): void {
  const { floating, railTab, setFloating } = useAgentStore.getState()
  const layout = useLayoutStore.getState()
  if (floating) setFloating(false)
  else if (railTab === 'agent' && !layout.right.collapsed) layout.toggle('right')
  else revealAgent()
}

/** 확인 대화상자 문구: 위험을 그대로 알린다(B10). */
const DANGER: Record<string, { title: MessageKey; message: MessageKey }> = {
  auto: { title: 'agent.confirm.autoTitle', message: 'agent.confirm.autoMessage' },
  overwrite: {
    title: 'agent.confirm.overwriteTitle',
    message: 'agent.confirm.overwriteMessage'
  },
  delete: { title: 'agent.confirm.deleteTitle', message: 'agent.confirm.deleteMessage' }
}

const askDanger = (kind: keyof typeof DANGER): Promise<boolean> =>
  confirmDialog({
    title: t(DANGER[kind].title),
    message: t(DANGER[kind].message),
    confirmLabel: t('agent.confirm.proceed'),
    destructive: true,
    focusCancel: true
  })

export const useAgentStore = create<AgentStore>()(
  persist(
    (set, get) => {
      const push = (m: AgentMessage): void => {
        set((s) => ({ messages: append(s.messages, m) }))
      }
      const fail = (code: string, message?: string): void =>
        push(note('note', errorText(code, message)))
      const syncState = async (): Promise<void> => {
        const r = await call<AgentChatState>('agent:state')
        if (r.ok) set({ chat: r.data })
      }
      const applyPolicy = async (
        channel: 'agent:set-preset' | 'agent:set-override',
        ...args: unknown[]
      ): Promise<void> => {
        policyEpoch++
        const r = await call<Policy>(channel, ...args)
        if (r.ok) set({ policy: r.data })
        else toast.error(t('agent.error.policy'), { description: r.error })
      }

      return {
        provider: 'claude',
        status: {},
        login: null,
        chat: IDLE,
        messages: [],
        draft: '',
        approvals: [],
        grants: [],
        policy: DEFAULT_POLICY,
        folders: null,
        railTab: 'info',
        floating: false,
        rect: null,

        setDraft: (draft) => set({ draft }),
        setRailTab: (railTab) => set({ railTab }),
        setFloating: (floating) => set({ floating }),
        setRect: (rect) => set({ rect }),

        refreshStatus: async (provider = get().provider) => {
          const r = await call<AgentStatus>('agent:status', provider)
          if (r.ok) set((s) => ({ status: { ...s.status, [provider]: r.data } }))
        },

        signIn: async (provider, deviceAuth = false) => {
          if (get().login?.busy) return
          set({ login: { provider, busy: true, lines: [], result: null } })
          const r = await call<AgentLoginResult>('agent:login', provider, { deviceAuth })
          set({
            login: {
              provider,
              busy: false,
              lines: [],
              result: !r.ok ? 'error' : r.data.cancelled ? 'cancelled' : r.data.login
            }
          })
          await get().refreshStatus(provider)
        },
        cancelSignIn: async () => {
          await call('agent:login-cancel')
        },

        signOut: async (provider) => {
          const ok = await confirmDialog({
            title: t('agent.login.logoutTitle', { provider: t(`agent.provider.${provider}`) }),
            // Claude의 로그아웃은 앱 전용 홈 없이 이 컴퓨터의 기본 로그인을 지운다(Codex는 앱 전용 홈이라 해당 없음)
            message:
              provider === 'claude'
                ? `${t('agent.login.logoutMessage')} ${t('agent.login.logoutClaudeCode')}`
                : t('agent.login.logoutMessage'),
            confirmLabel: t('agent.login.logout'),
            destructive: true
          })
          if (!ok) return
          const r = await call<LoginState>('agent:logout', provider)
          // 로그아웃 뒤에도 로그아웃으로 읽히지 않으면(unknown 포함) 끝난 것으로 알리지 않는다
          if (!r.ok || r.data !== 'logged-out')
            toast.error(t('agent.login.logoutFailed'), { description: r.ok ? undefined : r.error })
          // main이 그 제공자의 대화를 끝냈다
          if (get().chat.provider === provider) set({ messages: [], chat: IDLE })
          await get().refreshStatus(provider)
        },

        chooseProvider: async (provider) => {
          // 대화를 여는 중에는 제공자를 바꾸지 못한다: 선택과 전송 대상이 어긋난다
          if (provider === get().provider || get().chat.state === 'starting') return
          // 두 제공자는 동시에 대화하지 않는다: 열린 대화는 끝내야 한다
          if (get().chat.provider) {
            const ok = await confirmDialog({
              title: t('agent.switch.title', { provider: t(`agent.provider.${provider}`) }),
              message: t('agent.switch.message'),
              confirmLabel: t('agent.switch.confirm')
            })
            if (!ok) return
            await get().newConversation()
          }
          set({ provider })
          await get().refreshStatus(provider)
        },

        send: async (text) => {
          const { provider, chat } = get()
          const body = text.trim()
          if (!body || chat.running || chat.state === 'starting') return
          // 보낼 수 없는 긴 글은 목록에 올리지 않고 입력칸에 그대로 둔다
          if (body.length > MAX_SEND_CHARS) return fail('TOO_LONG')
          set({ draft: '' })
          push({ id: ++seq, kind: 'user', text: body })
          if (
            chat.provider !== provider ||
            !chat.state ||
            chat.state === 'stopped' ||
            chat.state === 'login-required'
          ) {
            // 여는 동안 제공자를 고정한다: 그 사이 선택이 바뀌어도 시작과 전송이 같은 제공자를 향한다
            set({ chat: { provider, state: 'starting', running: false } })
            const start = await call<AgentStartResult>('agent:start', provider)
            if (!start.ok) {
              set({ chat: IDLE })
              return fail('ERROR', start.error)
            }
            if (!start.data.ok) {
              set({ chat: IDLE })
              fail(start.data.code, start.data.message)
              return syncState()
            }
            await syncState()
          }
          set((s) => ({ chat: { ...s.chat, state: 'running', running: true } }))
          const r = await call<AgentSendResult>('agent:send', body)
          if (!r.ok) fail('ERROR', r.error)
          else if (!r.data.ok) fail(r.data.code, r.data.message)
          if (!r.ok || !r.data.ok) await syncState()
        },
        cancel: async () => {
          await call('agent:cancel')
        },
        newConversation: async () => {
          await call('agent:end')
          set({ messages: [], chat: IDLE })
        },

        respond: async (id, answer) => {
          const r = await call<boolean>('agent:approval-respond', id, answer)
          // 이미 닫힌 카드(false)나 실패한 응답도 목록에서 맞춰 둔다: 닫힘 이벤트가 오지 않을 수 있다
          if (r.ok && !r.data) set((s) => ({ approvals: s.approvals.filter((a) => a.id !== id) }))
          if (!r.ok) toast.error(t('agent.error.respond'), { description: r.error })
          return r.ok
        },
        revokeGrant: async (id) => {
          await call('agent:revoke-grant', id)
          const r = await call<SessionGrant[]>('agent:grants')
          if (r.ok && Array.isArray(r.data)) set({ grants: r.data })
        },

        changePreset: async (preset) => {
          if (preset === get().policy.preset) return
          if (preset === 'auto') {
            if (!(await askDanger('auto'))) return
            return applyPolicy('agent:set-preset', preset, true)
          }
          return applyPolicy('agent:set-preset', preset)
        },
        changeOverride: async (risk, auto) => {
          // 덮어쓰기·삭제의 확인을 끄는 것만 한 번 더 묻는다(B10)
          if (auto === true && (risk === 'overwrite' || risk === 'delete')) {
            if (!(await askDanger(risk))) return
            return applyPolicy('agent:set-override', risk, auto, true)
          }
          return applyPolicy('agent:set-override', risk, auto)
        },

        restoreAskAll: async () => {
          const { preset, overrides } = get().policy
          if (preset !== 'all') await get().changePreset('all')
          // 사용자가 켠 단계별 자동 승인은 모두 푼다: 파일 내용을 모델에 보내는 업로드 단계(`local_read_text_file`)도 포함한다
          for (const risk of Object.keys(overrides) as Risk[])
            if (overrides[risk] === true) await get().changeOverride(risk, null)
        },

        loadFolders: async () => {
          const r = await call<AllowedFolders>('agent:allowed-folders')
          if (r.ok) set({ folders: r.data })
        },
        saveFolders: async (paths) => {
          const r = await call<AllowedFolders>('agent:set-allowed-folders', paths)
          if (r.ok) set({ folders: r.data })
          return r.ok ? r.data : null
        }
      }
    },
    {
      name: 'ftp-browser-agent',
      version: 1,
      partialize: (s) => ({
        provider: s.provider,
        railTab: s.railTab,
        floating: s.floating,
        rect: s.rect
      })
    }
  )
)

/**
 * main이 보내는 이벤트를 스토어에 잇고, 새로 고친 창은 지금 상태를 다시 읽는다(B20). 새로 고침은 대화를
 * 끝내지 않으므로 대화 상태와 기다리는 카드, 세션 허용을 main에서 복원한다. 돌려주는 함수가 구독을 푼다.
 */
export function connectAgentBridge(): () => void {
  const set = useAgentStore.setState
  const get = useAgentStore.getState
  const refreshGrants = async (): Promise<void> => {
    const r = await call<SessionGrant[]>('agent:grants')
    if (r.ok && Array.isArray(r.data)) set({ grants: r.data })
  }

  // 대기 목록을 읽기 전에 닫힌 카드만 기억한다: 읽은 뒤에는 되살릴 스냅샷이 없다
  const closed = new Set<string>()
  let restored = false
  const epoch = policyEpoch
  let stateSeen = false
  const offs = [
    window.api.on('agent:runner-event', (...args) => {
      const { event } = args[0] as AgentRunnerEvent
      if (event.type === 'state') stateSeen = true
      set((s) => {
        if (event.type === 'state') {
          const messages =
            event.state === 'login-required'
              ? append(s.messages, note('note', errorText('LOGIN_REQUIRED')))
              : s.messages
          return {
            messages,
            chat: { ...s.chat, state: event.state, running: event.state === 'running' }
          }
        }
        if (event.type === 'text') {
          const last = s.messages[s.messages.length - 1]
          if (last?.kind === 'agent')
            return {
              messages: [
                ...s.messages.slice(0, -1),
                { ...last, text: (last.text + event.text).slice(0, MAX_MESSAGE_CHARS) }
              ]
            }
          return {
            messages: append(s.messages, {
              id: ++seq,
              kind: 'agent',
              text: event.text.slice(0, MAX_MESSAGE_CHARS)
            })
          }
        }
        if (event.type === 'tool') {
          const at = s.messages.findIndex((m) => m.kind === 'tool' && m.toolId === event.id)
          const prev = at >= 0 ? (s.messages[at] as Extract<AgentMessage, { kind: 'tool' }>) : null
          const next: AgentMessage = {
            id: prev?.id ?? ++seq,
            kind: 'tool',
            toolId: event.id,
            title: event.title ?? prev?.title ?? event.id,
            status: event.status ?? prev?.status ?? 'pending'
          }
          return {
            messages:
              at >= 0 ? s.messages.map((m, i) => (i === at ? next : m)) : append(s.messages, next)
          }
        }
        return { messages: append(s.messages, note('rejected', event.title)) }
      })
    }),
    window.api.on('agent:login-output', (...args) => {
      const { provider, line } = args[0] as AgentLoginOutput
      set((s) =>
        s.login?.busy && s.login.provider === provider
          ? { login: { ...s.login, lines: [...s.login.lines, line].slice(-MAX_LOGIN_LINES) } }
          : {}
      )
    }),
    window.api.on('agent:approval', (...args) => {
      const event = args[0] as GateEvent
      if (event.type === 'grants') void refreshGrants()
      else if (event.type === 'request') {
        set((s) =>
          s.approvals.some((a) => a.id === event.request.id)
            ? {}
            : { approvals: [...s.approvals, event.request] }
        )
        // 가려진 패널 뒤에서 승인을 기다리며 멈추지 않도록 카드가 오면 패널을 보인다
        revealAgent()
      } else {
        if (!restored) closed.add(event.id)
        set((s) => ({ approvals: s.approvals.filter((a) => a.id !== event.id) }))
      }
    })
  ]

  // 이벤트는 위에서 이미 걸었다. 스냅샷은 도착하는 대로 따로 적용하고, 그 뒤에 도착한 이벤트가 이기게 합친다:
  // 그사이 닫힌 카드는 되살리지 않고, 그사이 받은 카드와 바꾼 정책과 받은 대화 상태는 덮어쓰지 않는다.
  const restore = <T>(
    channel: Parameters<typeof window.api.invoke>[0],
    apply: (data: T) => void
  ): void => void call<T>(channel).then((r) => r.ok && r.data && apply(r.data))
  restore<AgentChatState>('agent:state', (chat) => {
    // 이 창이 이미 대화를 열고 있으면(`starting`) 낡은 조회 결과로 덮지 않는다
    if (stateSeen || get().chat.state) return
    set((s) => ({
      chat,
      provider: chat.provider ?? s.provider,
      // 열려 있던 대화의 기록은 새로 고침으로 사라졌다
      messages:
        chat.provider && s.messages.length === 0 ? [note('note', t('agent.restored'))] : s.messages
    }))
  })
  restore<ApprovalRequest[]>('agent:approval-pending', (pending) => {
    if (!Array.isArray(pending)) return
    set((s) => ({
      approvals: [
        ...pending.filter((p) => !closed.has(p.id)),
        ...s.approvals.filter((a) => !pending.some((p) => p.id === a.id))
      ]
    }))
    restored = true
    closed.clear()
    // 새로 고친 뒤에도 답을 기다리는 카드가 있으면 가려진 탭 뒤에 숨지 않게 연다
    if (get().approvals.length > 0) revealAgent()
  })
  restore<Policy>('agent:policy', (policy) => {
    if (policyEpoch === epoch) set({ policy })
  })
  void refreshGrants()
  void get().refreshStatus()

  return () => offs.forEach((off) => off())
}
