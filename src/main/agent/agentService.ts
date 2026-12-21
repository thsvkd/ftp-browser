import { createAcpRunner, ensureCodexHome, type AgentProvider, type RunnerEvent } from './AcpRunner'
import { createCliAuth, type LoginState } from './cliAuth'
import { locateCli, type CliName } from './cliLocator'

type Runner = ReturnType<typeof createAcpRunner>

export interface AgentServiceDeps {
  userDataDir: string
  acquireMcp: () => Promise<{ url: string; token: string }>
  activity: { stop(): void }
  gate: { cancelAll(): void }
  locate?: (name: CliName) => string | null
  auth?: ReturnType<typeof createCliAuth>
  onEvent: (provider: AgentProvider, event: RunnerEvent) => void
}

/** 내장 에이전트 두 종(Claude, Codex)의 구동기와 로그인을 한 곳에서 다룬다. IPC는 단계 4가 이 객체에 붙는다. */
export function createAgentService(deps: AgentServiceDeps): {
  runner(provider: AgentProvider): Runner
  status(provider: AgentProvider): Promise<LoginState>
  login(provider: AgentProvider, opts?: { deviceAuth?: boolean }): Promise<LoginState>
  stopApp(): void
  dispose(): void
} {
  const locate = deps.locate ?? ((name: CliName) => locateCli(name))
  const auth = deps.auth ?? createCliAuth()
  const statusOf = (provider: AgentProvider, cli: string): Promise<LoginState> =>
    provider === 'claude'
      ? auth.claudeStatus(cli)
      : auth.codexStatus(cli, ensureCodexHome(deps.userDataDir))
  const runners = new Map<AgentProvider, Runner>()

  const stopApp = (): void => {
    deps.activity.stop()
    deps.gate.cancelAll()
  }

  return {
    runner(provider) {
      let r = runners.get(provider)
      if (!r) {
        r = createAcpRunner({
          provider,
          userDataDir: deps.userDataDir,
          locate,
          status: (cli) => statusOf(provider, cli),
          mcp: deps.acquireMcp,
          onEvent: (e) => deps.onEvent(provider, e),
          onStop: stopApp
        })
        runners.set(provider, r)
      }
      return r
    },
    async status(provider) {
      const cli = locate(provider)
      return cli ? statusOf(provider, cli) : 'unknown'
    },
    async login(provider, opts) {
      const cli = locate(provider)
      if (!cli) return 'unknown'
      const onLine = (line: string): void => deps.onEvent(provider, { type: 'login-output', line })
      return provider === 'claude'
        ? auth.claudeLogin(cli, onLine)
        : auth.codexLogin(cli, ensureCodexHome(deps.userDataDir), { ...opts, onLine })
    },
    stopApp,
    dispose() {
      for (const r of runners.values()) r.dispose()
      runners.clear()
    }
  }
}
