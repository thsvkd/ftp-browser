import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowDownWideNarrow,
  Ban,
  Check,
  ChevronRight,
  CircleAlert,
  Clock,
  HardDrive,
  History,
  Loader2,
  MousePointer2,
  X
} from 'lucide-react'
import { useLocale, useT, type MessageKey } from '@renderer/i18n'
import { groupSteps, type ToolMessage, type TranscriptItem } from '@renderer/lib/agentTranscript'
import { safe } from '@renderer/lib/agentText'
import { cn, formatDuration } from '@renderer/lib/utils'
import { btn } from '@renderer/components/server/styles'
import { useAgentStore } from '@renderer/stores/useAgentStore'
import { useActiveTab } from '@renderer/stores/useTabsStore'
import { CopyButton, Markdown } from './AgentMarkdown'

const NEAR_BOTTOM = 48
/** 일하는 동안 펼치지 않은 묶음에서 보이는 최근 단계의 수 */
const LIVE_STEPS = 3
/** 생각하는 시간은 이만큼 지난 뒤부터 보인다(ms): 짧은 답에서 숫자가 깜빡이지 않게 */
const SHOW_ELAPSED_MS = 3000

const STATUS_ICON: Record<string, typeof Check> = {
  pending: Loader2,
  in_progress: Loader2,
  completed: Check,
  failed: X,
  cancelled: Ban,
  denied: Ban
}
const isLive = (s: ToolMessage): boolean => s.status === 'pending' || s.status === 'in_progress'

/** 긴 경로는 알아보는 데 필요한 끝의 두 마디만, 옮기거나 이름을 바꾸는 두 경로는 이름만 남긴다. 전체는 title로 보인다. */
const shortPath = (path: string): string => {
  if (path.includes(' → '))
    return path
      .split(' → ')
      .map((p) => p.split('/').filter(Boolean).at(-1) ?? p)
      .join(' → ')
  const parts = path.split('/')
  return parts.length > 3 ? `…/${parts.slice(-2).join('/')}` : path
}

function Step({ step }: { step: ToolMessage }): React.JSX.Element {
  const t = useT()
  const locale = useLocale()
  const Icon = STATUS_ICON[step.status] ?? Clock
  const status = t(`agent.tool.${step.status}` as MessageKey)
  const key = `agent.step.${step.tool}`
  const named = t(key as MessageKey)
  const target = step.target && safe(step.target)
  const failed = step.status === 'failed'
  return (
    <div
      data-status={step.status}
      className="flex min-h-6 items-center gap-1.5 text-[12px] text-[var(--mu)]"
    >
      <Icon
        className={cn(
          'h-3.5 w-3.5 shrink-0',
          isLive(step) && 'animate-spin text-[var(--ac)]',
          failed && 'text-[var(--dg)]'
        )}
        aria-hidden
      />
      <span className={cn('shrink-0', isLive(step) && 'text-[var(--tx)]')}>
        {named === key ? safe(step.title) : named}
      </span>
      {target && (
        <span className="mono min-w-0 truncate text-[11.5px]" title={target}>
          {shortPath(target)}
        </span>
      )}
      <span
        className={cn(
          failed && 'shrink-0 text-[var(--dg)]',
          !failed &&
            (step.status === 'cancelled' || step.status === 'denied' ? 'shrink-0' : 'sr-only')
        )}
      >
        {status.startsWith('agent.tool.') ? safe(step.status) : status}
      </span>
      {step.startedAt !== undefined && step.endedAt !== undefined && (
        <span className="tnum ml-auto shrink-0 pl-1 text-[11px]">
          {formatDuration(step.endedAt - step.startedAt, locale)}
        </span>
      )}
    </div>
  )
}

/** 이어진 도구 호출(E10). 일하는 동안은 최근 단계를 보이고, 끝나면 한 줄로 접는다. */
function Steps({ steps }: { steps: ToolMessage[] }): React.JSX.Element {
  const t = useT()
  const locale = useLocale()
  const [open, setOpen] = useState(false)
  if (steps.length === 1) return <Step step={steps[0]} />
  const live = steps.some(isLive)
  const failed = steps.filter((s) => s.status === 'failed').length
  const start = steps[0].startedAt
  const end = Math.max(...steps.map((s) => s.endedAt ?? 0))
  const shown = open ? steps : live ? steps.slice(-LIVE_STEPS) : []
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="-ml-1 flex min-h-6 max-w-full items-center gap-1.5 rounded-md px-1 text-[12px] text-[var(--mu)] hover:bg-[var(--hv)] hover:text-[var(--tx)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ac)]"
      >
        <ChevronRight
          className={cn('h-3.5 w-3.5 shrink-0 transition-transform', open && 'rotate-90')}
          aria-hidden
        />
        <span>{t('agent.steps', { count: steps.length })}</span>
        {!live && start !== undefined && end > 0 && (
          <span className="tnum">· {formatDuration(end - start, locale)}</span>
        )}
        {failed > 0 && (
          <span className="text-[var(--dg)]">· {t('agent.stepsFailed', { count: failed })}</span>
        )}
      </button>
      {shown.length > 0 && (
        <div className="pl-5">
          {shown.map((s) => (
            <Step key={s.id} step={s} />
          ))}
        </div>
      )}
    </div>
  )
}

// 메시지는 바뀐 것만 새 객체가 되므로, 스트리밍 중에 앞선 메시지를 다시 그리지 않는다
const Row = memo(function Row({
  m,
  last
}: {
  m: Exclude<TranscriptItem, { kind: 'steps' }>
  /** 턴의 마지막 답이라 복사 단추를 단다 */
  last: boolean
}): React.JSX.Element {
  const t = useT()
  if (m.kind === 'user')
    return (
      <li
        data-pending={m.pending}
        className="rise ml-8 flex flex-col items-end gap-1 self-end text-[13px] leading-relaxed"
      >
        <div
          className={cn(
            'max-w-full rounded-2xl rounded-br-md bg-[var(--acw)] px-3 py-1.5',
            m.pending && 'opacity-75'
          )}
        >
          <span className="sr-only">{t('agent.you')}: </span>
          <span className="whitespace-pre-wrap break-words">{safe(m.text)}</span>
        </div>
        {m.pending && (
          <span className="flex select-none items-center gap-1 text-[11.5px] text-[var(--mu)]">
            <Clock className="h-3 w-3" aria-hidden />
            {t(m.pending === 'queued' ? 'agent.queued' : 'agent.pending')}
          </span>
        )}
      </li>
    )
  if (m.kind === 'agent')
    return (
      <li className="fade text-[13px] leading-relaxed">
        <span className="sr-only">{t('agent.reply')}: </span>
        <Markdown text={m.text} />
        {last && (
          <div className="-ml-1 mt-1 select-none">
            <CopyButton text={safe(m.text)} label={t('agent.copyReply')} />
          </div>
        )}
      </li>
    )
  const Icon = m.kind === 'rejected' ? Ban : CircleAlert
  return (
    <li className="flex items-start gap-1.5 text-[12px] text-[var(--mu)]">
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        {m.kind === 'rejected' ? t('agent.rejected', { title: safe(m.text) }) : safe(m.text)}
      </span>
    </li>
  )
})

/** 글도 도구도 없는 동안 살아 있음을 알린다(E11) */
function Activity({ label, since }: { label: string; since: number | null }): React.JSX.Element {
  const locale = useLocale()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const elapsed = since === null ? 0 : now - since
  return (
    <p className="mt-3 flex select-none items-center gap-1.5 text-[12.5px]">
      <span role="status" className="agent-shimmer">
        {label}
      </span>
      {elapsed >= SHOW_ELAPSED_MS && (
        <span aria-hidden className="tnum text-[11.5px] text-[var(--mu)]">
          {formatDuration(Math.floor(elapsed / 1000) * 1000, locale)}
        </span>
      )}
    </p>
  )
}

type Suggestion = [MessageKey, typeof Check]
const SELECTION: Suggestion = ['agent.suggest.selection', MousePointer2]
const SUGGESTIONS: Suggestion[] = [
  ['agent.suggest.size', HardDrive],
  ['agent.suggest.largest', ArrowDownWideNarrow],
  ['agent.suggest.recent', History]
]

/** 빈 대화: 무엇을 물을 수 있는지 보이고, 조회만 하는 예시를 바로 보낸다(E14) */
function Empty(): React.JSX.Element {
  const t = useT()
  const tab = useActiveTab()
  const send = useAgentStore.getState().send
  // 선택한 것이 있으면 그것부터 묻는다
  const items = tab?.sel.length ? [SELECTION, ...SUGGESTIONS.slice(0, 2)] : SUGGESTIONS
  return (
    <div className="flex flex-col gap-4 px-1 pt-6">
      <div className="space-y-1.5">
        <h2 className="text-[15px] font-semibold">{t('agent.emptyTitle')}</h2>
        <p className="text-[12.5px] leading-relaxed text-[var(--mu)]">{t('agent.empty')}</p>
      </div>
      {tab && (
        <ul aria-label={t('agent.suggestions')} className="space-y-1.5">
          {items.map(([key, Icon]) => (
            <li key={key}>
              <button
                type="button"
                onClick={() => void send(t(key))}
                className={btn(
                  'secondary',
                  'md',
                  'h-auto min-h-9 w-full justify-start gap-2 whitespace-normal rounded-lg py-1.5 text-left text-[12.5px] font-normal'
                )}
              >
                <Icon className="h-4 w-4 shrink-0 text-[var(--mu)]" aria-hidden />
                {t(key)}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** 턴의 마지막 답인가: 그 뒤가 비었거나 사용자의 말이다 */
const endsTurn = (items: TranscriptItem[], i: number, running: boolean): boolean => {
  const next = items[i + 1]
  return next ? next.kind === 'user' && !next.pending : !running
}

/** 메시지 목록. 새 내용이 오면 맨 아래로 따라가고, 사용자가 위로 올려 두었으면 그대로 둔다. */
export function AgentMessages(): React.JSX.Element {
  const t = useT()
  const messages = useAgentStore((s) => s.messages)
  const chat = useAgentStore((s) => s.chat)
  const since = useAgentStore((s) => s.turnStartedAt)
  const waiting = useAgentStore((s) => s.approvals.length > 0)
  const box = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [away, setAway] = useState(false)
  const items = groupSteps(messages)
  const settled = messages.filter((m) => !(m.kind === 'user' && m.pending))
  const tail = settled.at(-1)
  const activity =
    chat.state === 'starting' && messages.length > 0
      ? t('agent.startingChat')
      : // 승인을 기다리는 동안은 카드가 그렇다고 알린다
        !chat.running || waiting
        ? null
        : tail?.kind === 'agent' || settled.some((m) => m.kind === 'tool' && isLive(m))
          ? null
          : t('agent.thinking')
  const lastUser = messages.findLast((m) => m.kind === 'user')?.id

  const follow = (): void => {
    const el = box.current
    if (el) el.scrollTop = el.scrollHeight
  }
  // 방금 보낸 메시지는 어디를 보고 있었든 보여 준다. 대화를 비워도 다시 따라간다.
  useLayoutEffect(() => {
    stick.current = true
  }, [lastUser])
  useLayoutEffect(() => {
    if (stick.current) follow()
  }, [messages, activity])

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={box}
        data-testid="agent-log"
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM
          setAway(!stick.current)
        }}
        className="scroll h-full overflow-y-auto px-3 py-3"
      >
        {messages.length ? (
          // 응답이 흐르는 동안은 바쁨으로 알려, 스크린 리더가 글 조각마다 읽지 않고 끝난 뒤에 알리게 한다
          <ul
            role="log"
            aria-busy={chat.running}
            aria-label={t('agent.messages')}
            className="flex cursor-text select-text flex-col gap-3"
          >
            {items.map((m, i) =>
              m.kind === 'steps' ? (
                <li key={m.id} className="cursor-default">
                  <Steps steps={m.steps} />
                </li>
              ) : (
                <Row key={m.id} m={m} last={endsTurn(items, i, chat.running)} />
              )
            )}
          </ul>
        ) : (
          <Empty />
        )}
        {activity && <Activity key={since} label={activity} since={since} />}
      </div>
      {away && messages.length > 0 && (
        <button
          type="button"
          aria-label={t('agent.toBottom')}
          title={t('agent.toBottom')}
          onClick={() => {
            stick.current = true
            setAway(false)
            follow()
          }}
          className={btn(
            'secondary',
            'icon',
            'fade absolute bottom-2 left-1/2 h-8 w-8 -translate-x-1/2 rounded-full shadow-[var(--shadow)]'
          )}
        >
          <ArrowDown className="h-4 w-4" aria-hidden />
        </button>
      )}
    </div>
  )
}
