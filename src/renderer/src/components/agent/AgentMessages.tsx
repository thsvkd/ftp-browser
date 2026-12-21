import { memo, useEffect, useLayoutEffect, useRef } from 'react'
import { Ban, Check, CircleAlert, Clock, Loader2, X } from 'lucide-react'
import { useT, type MessageKey } from '@renderer/i18n'
import { parseBlocks, parseInline } from '@renderer/lib/agentText'
import { cn } from '@renderer/lib/utils'
import { useAgentStore, type AgentMessage } from '@renderer/stores/useAgentStore'
import { escapeUnsafe } from '@shared/escapeUnsafe'

const NEAR_BOTTOM = 48
const STATUS_ICON: Record<string, typeof Check> = {
  pending: Clock,
  in_progress: Loader2,
  completed: Check,
  failed: X
}

/** 줄바꿈과 탭은 글의 모양이라 남기고, 방향 바꿈 같은 눈속임 문자는 글자로 풀어 쓴다(카드의 경로와 같은 함수). */
const safe = (text: string): string => text.replace(/[^\n\r\t]+/g, escapeUnsafe)

/** 마크다운의 일부만 그린다. 모든 글자는 React 텍스트 노드라 HTML, 이미지, 스크립트는 만들어지지 않는다. */
function Markdown({ text }: { text: string }): React.JSX.Element {
  return (
    <>
      {parseBlocks(safe(text)).map((block, i) =>
        block.type === 'code' ? (
          <pre
            key={i}
            className="mono my-1.5 overflow-x-auto rounded-md bg-[var(--bg)] p-2 text-[11.5px]"
          >
            <code>{block.text}</code>
          </pre>
        ) : (
          <p key={i} className="my-1 whitespace-pre-wrap break-words">
            {parseInline(block.text).map((part, j) =>
              part.type === 'code' ? (
                <code key={j} className="mono rounded bg-[var(--bg)] px-1 text-[11.5px]">
                  {part.text}
                </code>
              ) : part.type === 'bold' ? (
                <strong key={j}>{part.text}</strong>
              ) : (
                part.text
              )
            )}
          </p>
        )
      )}
    </>
  )
}

// 메시지는 바뀐 것만 새 객체가 되므로, 스트리밍 중에 앞선 메시지를 다시 그리지 않는다
const Row = memo(function Row({ m }: { m: AgentMessage }): React.JSX.Element {
  const t = useT()
  if (m.kind === 'user')
    return (
      <li className="ml-6 self-end rounded-lg bg-[var(--acw)] px-2.5 py-1.5 text-[13px]">
        <span className="sr-only">{t('agent.you')}: </span>
        <span className="whitespace-pre-wrap break-words">{safe(m.text)}</span>
      </li>
    )
  if (m.kind === 'agent')
    return (
      <li className="mr-4 text-[13px] leading-relaxed">
        <span className="sr-only">{t('agent.reply')}: </span>
        <Markdown text={m.text} />
      </li>
    )
  if (m.kind === 'tool') {
    const Icon = STATUS_ICON[m.status] ?? Clock
    const label = t(`agent.tool.${m.status}` as MessageKey)
    return (
      <li
        data-status={m.status}
        className="mono flex items-center gap-1.5 text-[11.5px] text-[var(--mu)]"
      >
        <Icon
          className={cn('h-3.5 w-3.5 shrink-0', m.status === 'in_progress' && 'animate-spin')}
          aria-hidden
        />
        <span className="min-w-0 truncate">{safe(m.title)}</span>
        <span className="shrink-0">
          · {label.startsWith('agent.tool.') ? safe(m.status) : label}
        </span>
      </li>
    )
  }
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

/** 메시지 목록. 새 내용이 오면 맨 아래로 따라가고, 사용자가 위로 올려 두었으면 그대로 둔다. */
export function AgentMessages(): React.JSX.Element {
  const t = useT()
  const messages = useAgentStore((s) => s.messages)
  const running = useAgentStore((s) => s.chat.running)
  const box = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const tail = messages[messages.length - 1]
  const tailKey = tail && `${tail.id}:${'text' in tail ? tail.text.length : tail.status}`

  useLayoutEffect(() => {
    const el = box.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [messages.length, tailKey])
  useEffect(() => {
    // 대화를 비우면 다시 따라간다
    if (!messages.length) stick.current = true
  }, [messages.length])

  return (
    <div
      ref={box}
      onScroll={(e) => {
        const el = e.currentTarget
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM
      }}
      className="min-h-0 flex-1 overflow-y-auto px-3 py-2"
    >
      {messages.length ? (
        // 응답이 흐르는 동안은 바쁨으로 알려, 스크린 리더가 글 조각마다 읽지 않고 끝난 뒤에 알리게 한다
        <ul
          role="log"
          aria-busy={running}
          aria-label={t('agent.messages')}
          className="flex flex-col gap-2"
        >
          {messages.map((m) => (
            <Row key={m.id} m={m} />
          ))}
        </ul>
      ) : (
        <p className="py-6 text-center text-[12.5px] leading-relaxed text-[var(--mu)]">
          {t('agent.empty')}
        </p>
      )}
    </div>
  )
}
