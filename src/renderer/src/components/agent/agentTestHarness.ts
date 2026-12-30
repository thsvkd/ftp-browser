import { vi, type Mock } from 'vitest'
import { invokeCalls, makeApiMock } from '@renderer/test/rendererTestUtils'
import { useAgentStore } from '@renderer/stores/useAgentStore'
import type { ApprovalRequest } from '@shared/types/agent'

const initial = useAgentStore.getState()

/** 시험마다 에이전트 스토어를 처음 상태로 되돌린다. */
export function resetAgentStore(): void {
  useAgentStore.setState(initial, true)
}

export interface AgentApi {
  invoke: Mock
  /** main이 보내는 이벤트를 흉내 낸다 */
  emit: (channel: string, payload: unknown) => void
  /** 지금 구독 중인 이벤트 처리기의 수 */
  listening: () => number
  calls: (channel: string) => unknown[][]
  /** 보낸 메시지의 글만(`agent:send`, `agent:steer`는 쓴 때의 화면도 함께 보낸다) */
  texts: (channel: string) => unknown[][]
}

/**
 * `window.api`를 목으로 바꾼다. `replies`는 채널별 `data`(또는 인자를 받아 돌려주는 함수)이고, 없는 채널은
 * `undefined` 데이터로 성공한다. 이벤트는 `emit`으로 흘려 보낸다.
 */
export function stubAgentApi(replies: Record<string, unknown> = {}): AgentApi {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    const reply = replies[channel]
    const data =
      typeof reply === 'function' ? await (reply as (...a: unknown[]) => unknown)(...args) : reply
    return { success: true, data }
  })
  const api = makeApiMock(invoke)
  api.on.mockImplementation((channel: string, callback: (...args: unknown[]) => void) => {
    const set = listeners.get(channel) ?? new Set()
    set.add(callback)
    listeners.set(channel, set)
    return () => set.delete(callback)
  })
  vi.stubGlobal('api', api)
  return {
    invoke,
    emit: (channel, payload) => listeners.get(channel)?.forEach((cb) => cb(payload)),
    listening: () => [...listeners.values()].reduce((n, set) => n + set.size, 0),
    calls: (channel) => invokeCalls(invoke, channel),
    texts: (channel) => invokeCalls(invoke, channel).map(([text]) => [text])
  }
}

export function request(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'r1',
    tool: 'upload',
    risk: 'upload',
    scope: 'both',
    server: 'me@nas:21',
    paths: ['/photos', '/Users/me/a.jpg'],
    irreversible: false,
    canAllowSession: true,
    ...over
  }
}
