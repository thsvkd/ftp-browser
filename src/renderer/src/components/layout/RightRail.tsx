import { PanelRightClose } from 'lucide-react'
import { useT } from '@renderer/i18n'
import { cn } from '@renderer/lib/utils'
import { btn } from '@renderer/components/server/styles'
import { AgentPanel } from '@renderer/components/agent/AgentPanel'
import { InfoPanel } from '@renderer/components/shelf/InfoPanel'
import { useAgentStore } from '@renderer/stores/useAgentStore'

const TABS = ['info', 'agent'] as const

/**
 * 오른쪽 레일: 정보와 에이전트 탭(builtin-agent B1). 선반은 하단 도크(`ShelfDock`)로 옮겼고, 레일의
 * 켬/끊음 소스는 `useLayoutStore.right`다(F8, §9-1). 에이전트 탭을 플로팅으로 떼어 내면 탭에는 되돌리는 버튼만 남는다.
 */
export function RightRail(): React.JSX.Element {
  const t = useT()
  const tab = useAgentStore((s) => s.railTab)
  const floating = useAgentStore((s) => s.floating)
  const waiting = useAgentStore((s) => s.approvals.length)
  const { setRailTab, setFloating } = useAgentStore.getState()
  const label = (id: (typeof TABS)[number]): string =>
    t(id === 'info' ? 'rail.info' : 'agent.title')

  return (
    <aside
      role="region"
      aria-label={label(tab)}
      data-region="info"
      className="flex w-full shrink-0 flex-col border-l border-[var(--bd)] bg-[var(--sb)]"
    >
      <div
        role="tablist"
        aria-label={t('rail.label')}
        onKeyDown={(e) => {
          const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key]
          if (step === undefined) return
          e.preventDefault()
          const next = TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length]
          setRailTab(next)
          requestAnimationFrame(() => document.getElementById(`rail-tab-${next}`)?.focus())
        }}
        className="flex shrink-0 gap-1 border-b border-[var(--bd)] px-2 pt-1.5"
      >
        {TABS.map((id) => (
          <button
            key={id}
            id={`rail-tab-${id}`}
            type="button"
            role="tab"
            aria-selected={tab === id}
            aria-controls="rail-tabpanel"
            tabIndex={tab === id ? 0 : -1}
            onClick={() => setRailTab(id)}
            className={cn(
              '-mb-px flex items-center gap-1.5 rounded-t-md border-b-2 px-3 py-1.5 text-[12.5px] font-semibold',
              tab === id
                ? 'border-[var(--ac)] text-[var(--tx)]'
                : 'border-transparent text-[var(--mu)] hover:text-[var(--tx)]'
            )}
          >
            {label(id)}
            {id === 'agent' && waiting > 0 && (
              <span
                aria-label={t('agent.approval.waiting', { count: waiting })}
                className="mono rounded-full bg-[var(--dg)] px-1.5 text-[11px] text-[var(--dgx)]"
              >
                {waiting}
              </span>
            )}
          </button>
        ))}
      </div>
      <div
        id="rail-tabpanel"
        role="tabpanel"
        aria-labelledby={`rail-tab-${tab}`}
        className="slide flex min-h-0 flex-1 flex-col"
      >
        {tab === 'info' ? (
          <InfoPanel />
        ) : floating ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center text-[12.5px] text-[var(--mu)]">
            <p>{t('agent.floatingNote')}</p>
            <button
              type="button"
              onClick={() => setFloating(false)}
              className={btn('secondary', 'md')}
            >
              <PanelRightClose className="h-4 w-4" aria-hidden />
              {t('agent.dock')}
            </button>
          </div>
        ) : (
          <AgentPanel />
        )}
      </div>
    </aside>
  )
}
