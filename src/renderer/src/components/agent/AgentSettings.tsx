import { useEffect, useRef, useState } from 'react'
import { FolderPlus, Lock, X } from 'lucide-react'
import { useT, type MessageKey } from '@renderer/i18n'
import { btn } from '@renderer/components/server/styles'
import { useAgentStore } from '@renderer/stores/useAgentStore'
import { AgentAccount } from './AgentAccount'
import type { IpcResult } from '@shared/types/ipc'
import type { AgentProvider, RejectedFolder, Risk } from '@shared/types/agent'

const PROVIDERS: AgentProvider[] = ['claude', 'codex']
const RISKS: Risk[] = ['read', 'write', 'upload', 'overwrite', 'delete']
const GUIDE: MessageKey[] = [
  'agent.settings.guideCli',
  'agent.settings.guideApiKey',
  'agent.settings.guideRead',
  'agent.settings.guideFolders'
]
type Choice = 'follow' | 'ask' | 'auto'

/** 설정 대화상자의 에이전트 절: 사용 안내, 로그인, 단계별 승인, 허용 폴더. 승인 모드는 패널 머리글에서 고른다. */
export function AgentSettings(): React.JSX.Element {
  const t = useT()
  const overrides = useAgentStore((s) => s.policy.overrides)
  const folders = useAgentStore((s) => s.folders)
  const { loadFolders, saveFolders, changeOverride } = useAgentStore.getState()
  const [rejected, setRejected] = useState<RejectedFolder[]>([])

  useEffect(() => {
    void loadFolders()
  }, [loadFolders])

  const choose = (risk: Risk, choice: Choice): void =>
    void changeOverride(risk, choice === 'follow' ? null : choice === 'auto')
  // 저장은 한 줄로 직렬화하고 그때의 최신 목록에서 계산한다: 화면의 목록으로 계산하면 연달아 제거할 때 먼저 뺀 폴더가 되살아난다
  const queue = useRef<Promise<void>>(Promise.resolve())
  const save = (edit: (current: string[]) => string[]): Promise<void> =>
    (queue.current = queue.current.then(async () => {
      const current = useAgentStore.getState().folders?.folders ?? []
      setRejected((await saveFolders(edit(current)))?.rejected ?? [])
    }))
  const add = async (): Promise<void> => {
    const r = await window.api.invoke<IpcResult<string | null>>('local:selectDirectory')
    if (r.success && r.data) await save((current) => [...current, r.data as string])
  }

  return (
    <section>
      <h3 className="mb-3 text-xs font-semibold uppercase tracking-wide text-[var(--mu)]">
        {t('agent.settings.title')}
      </h3>
      <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-[var(--mu)]">
        {GUIDE.map((key) => (
          <li key={key}>{t(key)}</li>
        ))}
      </ul>
      {PROVIDERS.map((p) => (
        <div key={p} className="mt-4">
          <h4 className="mb-1.5 text-sm font-semibold">{t(`agent.provider.${p}` as MessageKey)}</h4>
          <AgentAccount provider={p} />
        </div>
      ))}

      <h4 className="mb-1 mt-5 text-sm font-semibold">{t('agent.settings.confirmations')}</h4>
      <p className="mb-2 text-xs text-[var(--mu)]">{t('agent.settings.confirmationsHint')}</p>
      <div className="space-y-1">
        {RISKS.map((risk) => {
          const value = overrides[risk]
          const choice: Choice = value === undefined ? 'follow' : value ? 'auto' : 'ask'
          const id = `agent-risk-${risk}`
          return (
            <div key={risk} className="flex items-center justify-between gap-4">
              <label htmlFor={id} className="text-sm">
                {t(`agent.risk.${risk}` as MessageKey)}
                {value !== undefined && (
                  <span className="ml-2 rounded-full border border-[var(--bd2)] px-1.5 text-[11px] text-[var(--mu)]">
                    {t('agent.settings.customized')}
                  </span>
                )}
              </label>
              <select
                id={id}
                value={choice}
                onChange={(e) => choose(risk, e.target.value as Choice)}
                className="w-44 rounded-md border border-[var(--bd2)] px-2 py-1 text-sm focus:border-[var(--ac)] focus:outline-none"
              >
                <option value="follow">{t('agent.settings.follow')}</option>
                <option value="ask">{t('agent.settings.ask')}</option>
                <option value="auto">{t('agent.settings.auto')}</option>
              </select>
            </div>
          )
        })}
      </div>

      <h4 className="mb-1 mt-5 text-sm font-semibold">{t('agent.folders.title')}</h4>
      <p className="mb-2 text-xs text-[var(--mu)]">{t('agent.folders.hint')}</p>
      <ul aria-label={t('agent.folders.title')} className="space-y-1 text-[12.5px]">
        {folders?.defaults.map((p) => (
          <li key={p} className="flex items-center gap-1.5 text-[var(--mu)]">
            <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="mono min-w-0 flex-1 break-all">{p}</span>
            <span className="shrink-0 text-[11px]">{t('agent.folders.builtin')}</span>
          </li>
        ))}
        {folders?.folders.map((p) => (
          <li key={p} className="flex items-center gap-1.5">
            <span className="mono min-w-0 flex-1 break-all">{p}</span>
            <button
              type="button"
              aria-label={t('agent.folders.remove', { path: p })}
              onClick={() => void save((current) => current.filter((f) => f !== p))}
              className={btn('ghost', 'iconSm')}
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </li>
        ))}
      </ul>
      {rejected.length > 0 && (
        <ul role="alert" className="mt-2 space-y-0.5 text-xs text-[var(--dg)]">
          {rejected.map((r) => (
            <li key={r.path} className="break-all">
              {t(`agent.folders.reject.${r.reason}` as MessageKey, { path: r.path })}
            </li>
          ))}
        </ul>
      )}
      <button type="button" onClick={() => void add()} className={btn('secondary', 'md', 'mt-2')}>
        <FolderPlus className="h-4 w-4" aria-hidden />
        {t('agent.folders.add')}
      </button>
    </section>
  )
}
