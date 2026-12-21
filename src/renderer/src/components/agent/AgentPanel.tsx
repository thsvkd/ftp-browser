import { useEffect, useRef } from 'react'
import {
  Loader2,
  MessageSquarePlus,
  PanelRight,
  PictureInPicture2,
  SendHorizontal,
  Square,
  X
} from 'lucide-react'
import { useT, type MessageKey } from '@renderer/i18n'
import { cn } from '@renderer/lib/utils'
import { btn } from '@renderer/components/server/styles'
import { useAgentStore } from '@renderer/stores/useAgentStore'
import { useActiveTab } from '@renderer/stores/useTabsStore'
import { AgentAccount } from './AgentAccount'
import { AgentMessages } from './AgentMessages'
import { ApprovalCards } from './ApprovalCards'
import { escapeUnsafe } from '@shared/escapeUnsafe'
import type { AgentProvider, Preset } from '@shared/types/agent'

const PROVIDERS: AgentProvider[] = ['claude', 'codex']
const PRESETS: Preset[] = ['all', 'edit', 'auto']

/** 승인 모드 분할 선택(B9). 라디오 그룹처럼 탭 정지 하나에 화살표로 고른다. */
function ModeSelect(): React.JSX.Element {
  const t = useT()
  const preset = useAgentStore((s) => s.policy.preset)
  const change = useAgentStore.getState().changePreset
  return (
    <div>
      <div
        role="radiogroup"
        aria-label={t('agent.mode')}
        onKeyDown={(e) => {
          const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
          if (step === undefined) return
          e.preventDefault()
          const next = (PRESETS.indexOf(preset) + step + PRESETS.length) % PRESETS.length
          e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus()
          void change(PRESETS[next])
        }}
        className="flex rounded-md border border-[var(--bd2)] bg-[var(--bg)] p-0.5 text-[12px]"
      >
        {PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            role="radio"
            aria-checked={preset === p}
            tabIndex={preset === p ? 0 : -1}
            onClick={() => void change(p)}
            className={cn(
              'min-w-0 flex-1 truncate rounded px-2 py-1',
              preset === p
                ? p === 'auto'
                  ? 'bg-[var(--dg)] font-semibold text-[var(--dgx)]'
                  : 'bg-[var(--sf)] font-semibold shadow'
                : 'text-[var(--mu)] hover:text-[var(--tx)]'
            )}
          >
            {t(`agent.mode.${p}` as MessageKey)}
          </button>
        ))}
      </div>
      <p className="mt-1 text-[11.5px] leading-snug text-[var(--mu)]">
        {t(`agent.mode.${preset}.hint` as MessageKey)}
      </p>
    </div>
  )
}

function Grants(): React.JSX.Element | null {
  const t = useT()
  const grants = useAgentStore((s) => s.grants)
  const revoke = useAgentStore.getState().revokeGrant
  if (!grants.length) return null
  return (
    <ul aria-label={t('agent.grants')} className="flex flex-wrap gap-1 px-3 pb-1.5">
      {grants.map((g) => {
        // 경로는 눈속임 문자를 풀어 쓰고, 허용 키에 든 보내는 쪽(서버와 폴더)도 보인다
        const src = [g.source, g.srcDir].filter(Boolean).join(':')
        const label = escapeUnsafe(
          `${t(`agent.action.${g.tool}` as MessageKey)} · ${g.server}:${g.dir}${
            src ? ` · ${t('agent.approval.from', { server: src })}` : ''
          }`
        )
        return (
          <li
            key={g.id}
            className="flex max-w-full items-center gap-1 rounded-full border border-[var(--bd2)] bg-[var(--sf)] py-0.5 pl-2 pr-0.5 text-[11px]"
          >
            <span className="mono min-w-0 truncate" title={label}>
              {label}
            </span>
            <button
              type="button"
              aria-label={t('agent.grants.revoke', { label })}
              onClick={() => void revoke(g.id)}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--mu)] hover:bg-[var(--hv)]"
            >
              <X className="h-3 w-3" aria-hidden />
            </button>
          </li>
        )
      })}
    </ul>
  )
}

function Composer(): React.JSX.Element {
  const t = useT()
  const draft = useAgentStore((s) => s.draft)
  const chat = useAgentStore((s) => s.chat)
  const { setDraft, send, cancel } = useAgentStore.getState()
  const tab = useActiveTab()
  const area = useRef<HTMLTextAreaElement>(null)
  const waiting = useAgentStore((s) => s.approvals.length)
  const hadCards = useRef(waiting > 0)
  const busy = chat.running || chat.state === 'starting'
  // 마지막 카드가 닫혀 그 단추가 사라지면 포커스가 갈 곳을 잃는다: 다른 곳에 있던 포커스는 두고 입력창으로 돌려준다
  useEffect(() => {
    const lost = !document.activeElement || document.activeElement === document.body
    if (hadCards.current && waiting === 0 && lost) area.current?.focus()
    hadCards.current = waiting > 0
  }, [waiting])
  const submit = (): void => {
    if (!busy && draft.trim()) void send(draft)
  }
  return (
    <div className="shrink-0 border-t border-[var(--bd)] p-2.5">
      {tab && (
        <p className="mono mb-1.5 truncate text-[11px] text-[var(--mu)]" title={tab.loc.path}>
          {t('agent.context', { path: tab.loc.path })}
        </p>
      )}
      <div className="flex items-end gap-1.5">
        <textarea
          ref={area}
          value={draft}
          rows={2}
          maxLength={100_000}
          aria-label={t('agent.input')}
          aria-describedby={waiting ? 'agent-approval-hint' : undefined}
          placeholder={t('agent.placeholder')}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              submit()
            } else if (e.key === 'Escape' && waiting) {
              // 쓰는 중인 입력칸의 포커스를 카드가 빼앗지 않는 대신, Esc로 "거부"에 갈 수 있게 한다(포커스만 옮긴다)
              e.preventDefault()
              document.querySelector<HTMLElement>('[data-approval-deny]:not(:disabled)')?.focus()
            }
          }}
          className="max-h-32 min-h-[44px] min-w-0 flex-1 resize-none rounded-md border border-[var(--bd2)] bg-[var(--sf)] px-2.5 py-1.5 text-[13px] placeholder:text-[var(--mu)] focus:border-[var(--ac)] focus:outline-none focus:ring-2 focus:ring-[var(--acw)]"
        />
        {chat.running ? (
          <button
            type="button"
            aria-label={t('agent.stopTurn')}
            onClick={() => void cancel()}
            className={btn('secondary', 'icon', 'h-9 w-9')}
          >
            <Square className="h-4 w-4" aria-hidden />
          </button>
        ) : (
          <button
            type="button"
            aria-label={t('agent.send')}
            disabled={busy || !draft.trim()}
            onClick={submit}
            className={btn('primary', 'icon', 'h-9 w-9')}
          >
            {chat.state === 'starting' ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <SendHorizontal className="h-4 w-4" aria-hidden />
            )}
          </button>
        )}
      </div>
    </div>
  )
}

/** 오른쪽 레일 탭과 플로팅 패널이 함께 쓰는 에이전트 화면. 상태는 모두 `useAgentStore`에 있다. */
export function AgentPanel(): React.JSX.Element {
  const t = useT()
  const provider = useAgentStore((s) => s.provider)
  const status = useAgentStore((s) => s.status[provider])
  const chat = useAgentStore((s) => s.chat)
  const hasMessages = useAgentStore((s) => s.messages.length > 0)
  const floating = useAgentStore((s) => s.floating)
  const unsafe = useAgentStore(
    (s) =>
      s.policy.preset === 'auto' ||
      s.policy.overrides.overwrite === true ||
      s.policy.overrides.delete === true
  )
  const { chooseProvider, newConversation, setFloating, restoreAskAll } = useAgentStore.getState()
  const ready = status?.installed === true && status.login === 'logged-in'
  const setup = !ready && !chat.provider && !hasMessages

  return (
    <div
      data-testid="agent-panel"
      data-unsafe={unsafe}
      className={cn('flex h-full min-h-0 flex-col', unsafe && 'border-t-4 border-[var(--dg)]')}
    >
      <div className="shrink-0 space-y-2 border-b border-[var(--bd)] p-2.5">
        <div className="flex items-center gap-1.5">
          <select
            value={provider}
            disabled={chat.state === 'starting'}
            aria-label={t('agent.providerLabel')}
            onChange={(e) => void chooseProvider(e.target.value as AgentProvider)}
            className="h-7 min-w-0 flex-1 rounded-md border border-[var(--bd2)] bg-[var(--sf)] px-1.5 text-[12.5px] focus:border-[var(--ac)] focus:outline-none"
          >
            {PROVIDERS.map((p) => (
              <option key={p} value={p}>
                {t(`agent.provider.${p}` as MessageKey)}
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-label={t('agent.newChat')}
            title={t('agent.newChat')}
            disabled={!chat.provider && !hasMessages}
            onClick={() => void newConversation()}
            className={btn('ghost', 'icon')}
          >
            <MessageSquarePlus className="h-4 w-4" aria-hidden />
          </button>
          <button
            type="button"
            aria-label={t(floating ? 'agent.dock' : 'agent.float')}
            title={t(floating ? 'agent.dock' : 'agent.float')}
            onClick={() => setFloating(!floating)}
            className={btn('ghost', 'icon')}
          >
            {floating ? (
              <PanelRight className="h-4 w-4" aria-hidden />
            ) : (
              <PictureInPicture2 className="h-4 w-4" aria-hidden />
            )}
          </button>
        </div>
        <ModeSelect />
        {unsafe && (
          <div
            role="status"
            className="flex items-center justify-between gap-2 rounded-md bg-[var(--dgw)] px-2 py-1.5 text-[11.5px] font-semibold text-[var(--dg)]"
          >
            <span>{t('agent.unsafe')}</span>
            <button
              type="button"
              onClick={() => void restoreAskAll()}
              className={btn('secondary', 'sm')}
            >
              {t('agent.backToAsk')}
            </button>
          </div>
        )}
      </div>
      {setup ? (
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <AgentAccount provider={provider} />
        </div>
      ) : (
        <>
          <AgentMessages />
          <ApprovalCards />
          <Grants />
          <Composer />
        </>
      )}
      {setup && <ApprovalCards />}
    </div>
  )
}
