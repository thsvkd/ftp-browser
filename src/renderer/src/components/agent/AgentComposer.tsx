import { useEffect, useRef } from 'react'
import { ArrowUp, Folder, Square } from 'lucide-react'
import { useT, type MessageKey } from '@renderer/i18n'
import { cn } from '@renderer/lib/utils'
import { btn } from '@renderer/components/server/styles'
import { MAX_SEND_CHARS, useAgentStore } from '@renderer/stores/useAgentStore'
import { useActiveTab } from '@renderer/stores/useTabsStore'
import { escapeUnsafe } from '@shared/escapeUnsafe'
import type { AgentOption } from '@shared/types/agent'

/** 내용에 맞는 너비의 조용한 선택 상자. 머리글의 제공자와 입력창의 모델·깊이가 함께 쓴다. */
export const quietSelect =
  'h-7 min-w-0 max-w-full cursor-pointer truncate rounded-md border-0 bg-transparent px-1.5 text-[12px] text-[var(--mu)] [field-sizing:content] hover:bg-[var(--hv)] hover:text-[var(--tx)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ac)] disabled:cursor-default disabled:opacity-60'

function OptionSelect({ option }: { option: AgentOption }): React.JSX.Element {
  const t = useT()
  const running = useAgentStore((s) => s.chat.running)
  const change = useAgentStore.getState().changeOption
  const effort = option.kind === 'effort'
  /** 깊이의 이름은 번역하고, 모델의 이름과 모르는 값은 에이전트가 준 대로 쓴다 */
  const nameOf = (value: string, name: string): string => {
    const key = `agent.effort.${value}`
    const named = effort ? t(key as MessageKey) : key
    return named === key ? escapeUnsafe(name) : named
  }
  const label = t(effort ? 'agent.effortLabel' : 'agent.modelLabel')
  return (
    <select
      value={option.value}
      disabled={running}
      aria-label={label}
      title={label}
      onChange={(e) => void change(option.kind, e.target.value)}
      className={cn(quietSelect, effort && 'shrink-0')}
    >
      {option.choices.map((c) => (
        <option key={c.value} value={c.value}>
          {nameOf(c.value, c.name)}
        </option>
      ))}
    </select>
  )
}

export function AgentComposer(): React.JSX.Element {
  const t = useT()
  const draft = useAgentStore((s) => s.draft)
  const chat = useAgentStore((s) => s.chat)
  const { setDraft, send, cancel, warmUp } = useAgentStore.getState()
  const tab = useActiveTab()
  const area = useRef<HTMLTextAreaElement>(null)
  const waiting = useAgentStore((s) => s.approvals.length)
  const empty = useAgentStore((s) => s.messages.length === 0)
  const before = useRef({ cards: waiting > 0, empty })
  // 마지막 카드가 닫히거나 예시 질문을 눌러 그 단추가 사라지면 포커스가 갈 곳을 잃는다: 다른 곳에 있던 포커스는
  // 두고 입력창으로 돌려준다
  useEffect(() => {
    const lost = !document.activeElement || document.activeElement === document.body
    const gone = (before.current.cards && waiting === 0) || (before.current.empty && !empty)
    if (gone && lost) area.current?.focus()
    before.current = { cards: waiting > 0, empty }
  }, [waiting, empty])
  const submit = (): void => {
    if (draft.trim()) void send(draft)
  }
  const path = tab && escapeUnsafe(tab.loc.path)
  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submit()
    } else if (e.key === 'Escape' && waiting) {
      // 쓰는 중인 입력칸의 포커스를 카드가 빼앗지 않는 대신, Esc로 "거부"에 갈 수 있게 한다(포커스만 옮긴다)
      e.preventDefault()
      document.querySelector<HTMLElement>('[data-approval-deny]:not(:disabled)')?.focus()
    } else if (e.key === 'Escape' && chat.running) {
      e.preventDefault()
      void cancel()
    } else if (e.key === 'ArrowUp' && !draft) {
      // 빈 입력창에서 ↑: 마지막으로 보낸 말을 다시 고쳐 쓴다
      const last = useAgentStore.getState().messages.findLast((m) => m.kind === 'user')
      if (last?.kind !== 'user') return
      e.preventDefault()
      setDraft(last.text)
    }
  }
  return (
    <div className="shrink-0 px-2.5 pb-2.5 pt-1">
      <div className="rounded-xl border border-[var(--bd2)] bg-[var(--sf)] shadow-sm transition-colors focus-within:border-[var(--ac)] focus-within:ring-2 focus-within:ring-[var(--acw)]">
        {tab && (
          <p
            title={t('agent.context', { path: path ?? '' })}
            className="flex items-center gap-1.5 px-3 pt-2 text-[11.5px] text-[var(--mu)]"
          >
            <Folder className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="sr-only">{t('agent.context', { path: path ?? '' })}</span>
            <span aria-hidden className="min-w-0 truncate">
              {path?.split('/').filter(Boolean).at(-1) ?? path}
            </span>
            {tab.sel.length > 0 && (
              <span className="tnum shrink-0">
                · {t('agent.selected', { count: tab.sel.length })}
              </span>
            )}
          </p>
        )}
        <textarea
          ref={area}
          value={draft}
          rows={1}
          maxLength={MAX_SEND_CHARS}
          aria-label={t('agent.input')}
          aria-describedby={waiting ? 'agent-approval-hint' : undefined}
          placeholder={t(chat.running ? 'agent.steerPlaceholder' : 'agent.placeholder')}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          // 창을 닫았다 열었거나 에이전트가 멈춘 뒤에도 쓰는 동안 미리 연다
          onFocus={() => void warmUp()}
          className="scroll block max-h-40 min-h-[52px] w-full resize-none bg-transparent px-3 py-2 text-[13px] leading-relaxed [field-sizing:content] placeholder:text-[var(--mu)] focus:outline-none"
        />
        <div className="flex items-center gap-0.5 px-1.5 pb-1.5">
          {chat.options?.map((o) => (
            <OptionSelect key={o.kind} option={o} />
          ))}
          <span className="flex-1" />
          {chat.running && (
            <button
              type="button"
              aria-label={t('agent.stopTurn')}
              title={t('agent.stopTurn')}
              onClick={() => {
                void cancel()
                area.current?.focus()
              }}
              className={btn('secondary', 'icon', 'h-8 w-8 rounded-full')}
            >
              <Square className="h-3 w-3 fill-current" aria-hidden />
            </button>
          )}
          {(!chat.running || draft.trim()) && (
            <button
              type="button"
              aria-label={t(chat.running ? 'agent.steer' : 'agent.send')}
              title={t(chat.running ? 'agent.steer' : 'agent.send')}
              disabled={!draft.trim()}
              onClick={() => {
                submit()
                area.current?.focus()
              }}
              className={btn('primary', 'icon', 'ml-1 h-8 w-8 rounded-full')}
            >
              <ArrowUp className="h-4 w-4" aria-hidden />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
