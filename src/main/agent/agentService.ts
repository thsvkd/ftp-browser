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

export type AgentService = ReturnType<typeof createAgentService>

/** 내장 에이전트 두 종(Claude, Codex)의 구동기와 로그인을 한 곳에서 다룬다. IPC는 `agentChatHandlers.ts`가 붙는다. */
export function createAgentService(deps: AgentServiceDeps): {
  runner(provider: AgentProvider): Runner
  /** 그 제공자의 CLI(`claude`, `codex`)가 이 컴퓨터에 있는가 */
  installed(provider: AgentProvider): boolean
  status(provider: AgentProvider): Promise<LoginState>
  login(
    provider: AgentProvider,
    opts?: { deviceAuth?: boolean; signal?: AbortSignal }
  ): Promise<LoginState>
  /** 그 제공자의 대화를 끝내고 CLI의 로그인을 지운 뒤 상태를 돌려준다 */
  logout(provider: AgentProvider): Promise<LoginState>
  /** 그 제공자의 구동기를 닫고 잊는다. 다음 `runner()`는 새 대화를 연다 */
  end(provider: AgentProvider): void
  stopApp(): void
  dispose(): void
} {
  const locate = deps.locate ?? ((name: CliName) => locateCli(name))
  const auth = deps.auth ?? createCliAuth()
  // 홈 폴더를 만들지 못하는 경우(읽기 전용, 디스크 가득 참 등)에도 거절하지 않고 알 수 없음으로 답한다
  const statusOf = async (provider: AgentProvider, cli: string): Promise<LoginState> => {
    try {
      return provider === 'claude'
        ? await auth.claudeStatus(cli)
        : await auth.codexStatus(cli, ensureCodexHome(deps.userDataDir))
    } catch {
      return 'unknown'
    }
  }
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
          onStop: stopApp,
          onDead: () => deps.gate.cancelAll()
        })
        runners.set(provider, r)
      }
      return r
    },
    installed: (provider) => locate(provider) !== null,
    end(provider) {
      runners.get(provider)?.dispose()
      runners.delete(provider)
    },
    async logout(provider) {
      this.end(provider)
      const cli = locate(provider)
      if (!cli) return 'unknown'
      try {
        return provider === 'claude'
          ? await auth.claudeLogout(cli)
          : await auth.codexLogout(cli, ensureCodexHome(deps.userDataDir))
      } catch {
        return 'unknown'
      }
    },
    async status(provider) {
      const cli = locate(provider)
      return cli ? statusOf(provider, cli) : 'unknown'
    },
    async login(provider, opts) {
      const cli = locate(provider)
      if (!cli) return 'unknown'
      const onLine = (line: string): void => deps.onEvent(provider, { type: 'login-output', line })
      try {
        return provider === 'claude'
          ? await auth.claudeLogin(cli, onLine, opts?.signal)
          : await auth.codexLogin(cli, ensureCodexHome(deps.userDataDir), { ...opts, onLine })
      } catch {
        return 'unknown'
      }
    },
    stopApp,
    dispose() {
      for (const r of runners.values()) r.dispose()
      runners.clear()
      deps.gate.cancelAll()
    }
  }
}
