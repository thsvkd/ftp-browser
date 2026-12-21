import { useEffect } from 'react'
import { CircleCheck, CircleHelp, CircleX, ExternalLink, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { useT, type MessageKey } from '@renderer/i18n'
import { codeOf, urlOf } from '@renderer/lib/agentText'
import { btn } from '@renderer/components/server/styles'
import { useAgentStore } from '@renderer/stores/useAgentStore'
import type { AgentProvider } from '@shared/types/agent'

const LOGIN_ICON = { 'logged-in': CircleCheck, 'logged-out': CircleX, unknown: CircleHelp }

/** 구독 로그인은 CLI가 한다. 앱은 CLI가 출력한 주소와 기기 코드를 보여 주기만 하고 토큰을 만지지 않는다(B4). */
export function AgentAccount({ provider }: { provider: AgentProvider }): React.JSX.Element {
  const t = useT()
  const status = useAgentStore((s) => s.status[provider])
  const login = useAgentStore((s) => (s.login?.provider === provider ? s.login : null))
  const { refreshStatus, signIn, cancelSignIn, signOut } = useAgentStore.getState()
  useEffect(() => {
    void refreshStatus(provider)
  }, [provider, refreshStatus])

  const name = t(`agent.provider.${provider}` as MessageKey)
  if (!status) return <p className="text-[12.5px] text-[var(--mu)]">{t('common.loading')}</p>
  if (!status.installed)
    return (
      <div className="space-y-2 text-[12.5px]">
        <p className="font-semibold">{t('agent.notInstalled', { provider: name })}</p>
        <p className="mono break-words text-[var(--mu)]">
          {t(`agent.installHint.${provider}` as MessageKey)}
        </p>
        <button
          type="button"
          className={btn('secondary', 'md')}
          onClick={() => void refreshStatus(provider)}
        >
          {t('agent.recheck')}
        </button>
      </div>
    )

  const Icon = LOGIN_ICON[status.login]
  const lines = login?.lines ?? []
  const url = lines.map(urlOf).find(Boolean)
  const code = lines.map(codeOf).find(Boolean)
  const copyCode = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(code!)
      toast.success(t('agent.login.codeCopied'))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="space-y-2 text-[12.5px]">
      <p className="flex items-center gap-1.5 font-semibold">
        <Icon className="h-4 w-4 shrink-0" aria-hidden />
        {t(`agent.login.status.${status.login}` as MessageKey)}
      </p>
      {login?.busy ? (
        <div className="space-y-2 rounded-md border border-[var(--bd2)] p-2.5">
          <p className="flex items-center gap-1.5">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
            {t('agent.login.waiting')}
          </p>
          {/* 기기 코드를 눈에 띄게 위에 크게, 주소는 그 아래에 둔다. 둘 다 못 찾았을 때만 CLI가 낸 줄을 그대로 보인다 */}
          {code && (
            <p
              data-testid="login-code"
              className="mono select-all rounded-md bg-[var(--bg)] py-2 text-center text-2xl font-bold tracking-widest"
            >
              {code}
            </p>
          )}
          {url && <p className="mono break-all text-[11.5px] text-[var(--mu)]">{url}</p>}
          {lines.length > 0 && !code && !url && (
            <pre className="mono max-h-24 overflow-auto whitespace-pre-wrap break-all text-[11.5px] text-[var(--mu)]">
              {lines.join('\n')}
            </pre>
          )}
          <div className="flex flex-wrap gap-1.5">
            {url && (
              <button
                type="button"
                className={btn('primary', 'md')}
                onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                {t('agent.login.openBrowser')}
              </button>
            )}
            {code && (
              <button
                type="button"
                className={btn('secondary', 'md')}
                onClick={() => void copyCode()}
              >
                {t('agent.login.copyCode')}
              </button>
            )}
            <button
              type="button"
              className={btn('secondary', 'md')}
              onClick={() => void cancelSignIn()}
            >
              {t('agent.login.cancel')}
            </button>
          </div>
          {code && <p className="text-[var(--mu)]">{t('agent.login.codeExpires')}</p>}
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            className={btn(status.login === 'logged-in' ? 'secondary' : 'primary', 'md')}
            onClick={() => void signIn(provider)}
          >
            {t(
              status.login === 'logged-in'
                ? 'agent.login.again'
                : (`agent.login.${provider}` as MessageKey)
            )}
          </button>
          {status.login === 'logged-in' && (
            <button
              type="button"
              className={btn('secondary', 'md')}
              onClick={() => void signOut(provider)}
            >
              {t('agent.login.logout')}
            </button>
          )}
          {provider === 'codex' && (
            <button
              type="button"
              className={btn('secondary', 'md')}
              onClick={() => void signIn(provider, true)}
            >
              {t('agent.login.device')}
            </button>
          )}
        </div>
      )}
      {login && !login.busy && login.result && (
        <p role="status" className="font-medium">
          {t(`agent.login.result.${login.result}` as MessageKey)}
        </p>
      )}
      <p className="text-[var(--mu)]">{t('agent.login.noApiKey')}</p>
    </div>
  )
}
