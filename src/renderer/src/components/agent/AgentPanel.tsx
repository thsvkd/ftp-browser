import { useEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  MessageSquarePlus,
  PanelRight,
  PictureInPicture2,
  ShieldAlert,
  ShieldCheck,
  X
} from 'lucide-react'
import { useT, type MessageKey } from '@renderer/i18n'
import { cn } from '@renderer/lib/utils'
import { btn } from '@renderer/components/server/styles'
import { useAgentStore } from '@renderer/stores/useAgentStore'
import { useLayoutStore } from '@renderer/stores/useLayoutStore'
import { ItemMenu } from '@renderer/components/explorer/ItemMenu'
import { AgentAccount } from './AgentAccount'
import { AgentComposer, quietSelect } from './AgentComposer'
import { AgentMessages } from './AgentMessages'
import { ApprovalCards } from './ApprovalCards'
import { escapeUnsafe } from '@shared/escapeUnsafe'
import type { AgentProvider, Preset } from '@shared/types/agent'

const PROVIDERS: AgentProvider[] = ['claude', 'codex']
const PRESETS: Preset[] = ['all', 'edit', 'auto']

/** 승인 모드(B9). 머리글의 단추가 지금 모드를 보이고, 메뉴에서 뜻과 함께 고른다(E12). */
function ModeMenu(): React.JSX.Element {
  const t = useT()
  const preset = useAgentStore((s) => s.policy.preset)
  const change = useAgentStore.getState().changePreset
  const button = useRef<HTMLButtonElement>(null)
  const [at, setAt] = useState<{ x: number; y: number; keyboard: boolean } | null>(null)
  const Icon = preset === 'auto' ? ShieldAlert : ShieldCheck
  const name = (p: Preset): string => t(`agent.mode.${p}` as MessageKey)
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="menu"
        aria-expanded={!!at}
        aria-label={`${t('agent.mode')}: ${name(preset)}`}
        title={t(`agent.mode.${preset}.hint` as MessageKey)}
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          // 오른쪽 끝의 패널에서도 단추 아래에 열리게 메뉴의 너비(360px까지)만큼 자리를 남긴다
          const x = Math.max(0, Math.min(rect.left, window.innerWidth - 368))
          // 키보드로 누른 단추의 click은 detail이 0이다
          setAt(at ? null : { x, y: rect.bottom + 4, keyboard: e.detail === 0 })
        }}
        className={btn(
          preset === 'auto' ? 'dangerGhost' : 'ghost',
          'sm',
          'min-w-0 shrink gap-0.5 px-1 font-normal'
        )}
      >
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="truncate">{name(preset)}</span>
        <ChevronDown className="h-3 w-3 shrink-0" aria-hidden />
      </button>
      {at && (
        <ItemMenu
          x={at.x}
          y={at.y}
          label={t('agent.mode')}
          focusFirst={at.keyboard}
          items={PRESETS.map((p) => ({
            label: name(p),
            hint: t(`agent.mode.${p}.hint` as MessageKey),
            checked: preset === p,
            danger: p === 'auto',
            onSelect: () => void change(p)
          }))}
          onClose={(reason) => {
            setAt(null)
            if (reason !== 'replaced') button.current?.focus()
          }}
        />
      )}
    </>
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
          `${t(`agent.step.${g.tool}` as MessageKey)} · ${g.server}:${g.dir}${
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
  const { chooseProvider, newConversation, setFloating, restoreAskAll, warmUp } =
    useAgentStore.getState()
  const ready = status?.installed === true && status.login === 'logged-in'
  // 미리 연 대화가 로그인 만료로 닫혀도 로그인 화면을 보인다
  const setup = !ready && !hasMessages
  // 화면에 보일 때만 미리 연다: 쓰지 않는 사람의 컴퓨터에서 에이전트를 띄워 두지 않는다(E5)
  const visible = useLayoutStore((s) => !s.right.collapsed) || floating
  const idle = !chat.provider && !chat.state
  useEffect(() => {
    if (visible && ready && idle) void warmUp()
  }, [visible, ready, idle, provider, warmUp])

  return (
    <div
      data-testid="agent-panel"
      data-unsafe={unsafe}
      // 한국어는 낱말 중간에서 줄을 바꾸지 않는다
      className={cn(
        'flex h-full min-h-0 flex-col [&:lang(ko)]:[word-break:keep-all]',
        unsafe && 'border-t-4 border-[var(--dg)]'
      )}
    >
      <div className="shrink-0 space-y-2 border-b border-[var(--bd)] p-1.5">
        <div className="flex items-center gap-0.5">
          <select
            value={provider}
            disabled={chat.state === 'starting'}
            aria-label={t('agent.providerLabel')}
            onChange={(e) => void chooseProvider(e.target.value as AgentProvider)}
            className={cn(quietSelect, 'shrink-0 px-1 text-[13px] font-semibold text-[var(--tx)]')}
          >
            {PROVIDERS.map((p) => (
              <option key={p} value={p}>
                {t(`agent.provider.${p}` as MessageKey)}
              </option>
            ))}
          </select>
          <ModeMenu />
          <span className="flex-1" />
          <button
            type="button"
            aria-label={t('agent.newChat')}
            title={t('agent.newChat')}
            disabled={!hasMessages && !chat.used}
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
          <AgentComposer />
        </>
      )}
      {setup && <ApprovalCards />}
    </div>
  )
}
