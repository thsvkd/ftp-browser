import type { AgentRunnerEvent, AgentUiContext } from '@shared/types/agent'

/**
 * 답하는 중에 보낸 메시지가 아직 모델에 닿지 않은 까닭(agent-experience E7).
 * - `queued`: 턴이 받지 못해 턴이 끝나면 보낸다
 * - `text`·`tool`: 턴에 끼워 넣었다. 그때 글이 흐르고 있었는가(`text`), 아닌가(`tool`)
 * - `ready`: 그 뒤 도구 하나가 끝났다. 이어지는 글이나 도구는 이 메시지를 읽고 만든 것이다
 */
export type Pending = 'queued' | 'text' | 'tool' | 'ready'

export type AgentMessage =
  | {
      id: number
      kind: 'user'
      text: string
      pending?: Pending
      /** 이 말을 쓴 때 보고 있던 화면. 나중에 전해져도 "이 폴더"는 그때의 폴더다 */
      context?: AgentUiContext | null
    }
  | { id: number; kind: 'agent'; text: string; messageId?: string }
  | { id: number; kind: 'note' | 'rejected'; text: string }
  | {
      id: number
      kind: 'tool'
      toolId: string
      title: string
      status: string
      tool?: string
      target?: string
      startedAt?: number
      endedAt?: number
    }
export type ToolMessage = Extract<AgentMessage, { kind: 'tool' }>
export type UserMessage = Extract<AgentMessage, { kind: 'user' }>

/** 긴 대화에서 화면이 느려지지 않게: 남기는 메시지 수와 한 메시지의 글자 수 */
export const MAX_MESSAGES = 2000
export const MAX_MESSAGE_CHARS = 200_000

let seq = 0
export const nextId = (): number => ++seq

export const isPending = (m: AgentMessage): m is UserMessage => m.kind === 'user' && !!m.pending
const steered = (m: AgentMessage): m is UserMessage => isPending(m) && m.pending !== 'queued'
const settle = (m: AgentMessage): AgentMessage =>
  steered(m) ? { id: m.id, kind: 'user', text: m.text } : m
const isOver = (status: string): boolean => status === 'completed' || status === 'failed'

/** 기다리는 메시지는 늘 목록의 끝에 모여 있다. 새 항목은 그 앞, 모델이 읽은 메시지의 뒤에 놓인다. */
function insert(
  list: AgentMessage[],
  item: AgentMessage,
  delivered: (m: UserMessage) => boolean = () => false,
  rest: (m: AgentMessage) => AgentMessage = (m) => m
): AgentMessage[] {
  const waiting = list.filter(isPending)
  return [
    ...list.filter((m) => !isPending(m)),
    ...waiting.filter(delivered).map(settle),
    item,
    ...waiting.filter((m) => !delivered(m)).map(rest)
  ].slice(-MAX_MESSAGES)
}

export const appendMessage = (list: AgentMessage[], item: AgentMessage): AgentMessage[] =>
  isPending(item) ? [...list, item].slice(-MAX_MESSAGES) : insert(list, item)

/** 지금 끼워 넣는 메시지의 상태: 글이 흐르는 중이면 다음 새 글이 곧 그 답이다 */
export const steerState = (list: AgentMessage[]): Pending =>
  list.filter((m) => !isPending(m)).at(-1)?.kind === 'agent' ? 'text' : 'tool'

/** 사용자가 멈춘 도구. 뒤늦게 오는 "실패"가 이 상태를 바꾸지 않는다: 도구가 잘못된 것이 아니다. */
export const cancelTools = (list: AgentMessage[], now: number): AgentMessage[] =>
  list.map((m) =>
    m.kind === 'tool' && m.endedAt === undefined ? { ...m, status: 'cancelled', endedAt: now } : m
  )
/** 사용자가 거부한 도구. 카드에는 호출의 id가 없어, 같은 도구 중 먼저 시작한 것으로 본다. */
export function denyTool(list: AgentMessage[], tool: string, now: number): AgentMessage[] {
  const at = list.findIndex((m) => m.kind === 'tool' && m.endedAt === undefined && m.tool === tool)
  return list.map((m, i) =>
    i === at ? ({ ...m, status: 'denied', endedAt: now } as ToolMessage) : m
  )
}

/** 구동기 이벤트 하나를 대화 기록에 더한다. 바뀌지 않은 메시지는 같은 객체로 남는다(다시 그리지 않는다). */
export function reduceTranscript(
  list: AgentMessage[],
  event: AgentRunnerEvent['event'],
  now: number
): AgentMessage[] {
  switch (event.type) {
    case 'state':
      if (event.state === 'running' || event.state === 'starting') return list
      // 끝을 알리지 않은 도구는 멈춘 것이다. 턴이 제대로 끝났으면 끼워 넣은 메시지는 전해졌고, 에이전트가
      // 멈췄으면 읽었는지 알 수 없으므로 보내지 않은 것으로 돌린다
      return cancelTools(list, now).map((m) =>
        event.state === 'ready' ? settle(m) : steered(m) ? { ...m, pending: 'queued' } : m
      )
    case 'text': {
      const last = list.filter((m) => !isPending(m)).at(-1)
      if (last?.kind === 'agent' && last.messageId === event.messageId)
        return list.map((m) =>
          m === last ? { ...last, text: (last.text + event.text).slice(0, MAX_MESSAGE_CHARS) } : m
        )
      return insert(
        list,
        {
          id: nextId(),
          kind: 'agent',
          text: event.text.slice(0, MAX_MESSAGE_CHARS),
          ...(event.messageId ? { messageId: event.messageId } : {})
        },
        (m) => m.pending === 'text' || m.pending === 'ready',
        // 끼워 넣기 전에 이미 만들던 글이다: 그다음 새 글이 이 메시지의 답이다
        (m) => (steered(m) ? { ...m, pending: 'text' } : m)
      )
    }
    case 'tool': {
      const at = list.findIndex((m) => m.kind === 'tool' && m.toolId === event.id)
      const prev = at >= 0 ? (list[at] as ToolMessage) : null
      const status =
        (prev?.endedAt !== undefined ? prev.status : event.status) ?? prev?.status ?? 'pending'
      const next: ToolMessage = {
        id: prev?.id ?? nextId(),
        kind: 'tool',
        toolId: event.id,
        title: event.title ?? prev?.title ?? event.id,
        status,
        tool: event.tool ?? prev?.tool,
        target: event.target ?? prev?.target,
        startedAt: prev?.startedAt ?? now,
        endedAt: prev?.endedAt ?? (isOver(status) ? now : undefined)
      }
      const listed = prev
        ? list.map((m, i) => (i === at ? next : m))
        : insert(list, next, (m) => m.pending === 'ready')
      return isOver(status) && prev?.endedAt === undefined
        ? listed.map((m) => (steered(m) ? { ...m, pending: 'ready' } : m))
        : listed
    }
    case 'rejected':
      return insert(list, { id: nextId(), kind: 'rejected', text: event.title })
    case 'options':
      return list
  }
}

/** 화면의 한 덩이: 이어진 도구 호출은 한 묶음이다(E10) */
export type TranscriptItem =
  | Exclude<AgentMessage, { kind: 'tool' }>
  | { id: number; kind: 'steps'; steps: ToolMessage[] }
export function groupSteps(list: AgentMessage[]): TranscriptItem[] {
  const items: TranscriptItem[] = []
  for (const m of list) {
    const last = items.at(-1)
    if (m.kind !== 'tool') items.push(m)
    else if (last?.kind === 'steps') last.steps.push(m)
    else items.push({ id: m.id, kind: 'steps', steps: [m] })
  }
  return items
}
