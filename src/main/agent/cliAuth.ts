import { spawn } from 'child_process'

export interface RunResult {
  code: number | null
  stdout: string
}
export type Run = (
  file: string,
  args: string[],
  opts?: { env?: Record<string, string>; timeoutMs?: number }
) => Promise<RunResult>
export type LoginState = 'logged-in' | 'logged-out' | 'unknown'

const STATUS_TIMEOUT_MS = 15_000
// 브라우저에서 로그인을 끝낼 시간을 준다
const LOGIN_TIMEOUT_MS = 5 * 60_000

/** 자식 프로세스를 돌려 종료 코드와 stdout(64KB까지)만 돌려준다. 시간이 넘으면 죽인다. */
export const spawnRun: Run = (file, args, opts) =>
  new Promise((resolve) => {
    let stdout = ''
    const child = spawn(file, args, {
      env: { ...process.env, ...opts?.env },
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    })
    const timer = setTimeout(() => child.kill(), opts?.timeoutMs ?? STATUS_TIMEOUT_MS)
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < 65_536) stdout += d.toString('utf-8')
    })
    const done = (code: number | null): void => {
      clearTimeout(timer)
      resolve({ code, stdout })
    }
    child.on('error', () => done(null))
    child.on('close', done)
  })

/**
 * 구독 로그인(B4, B18). 로그인은 각 CLI가 하고 앱은 CLI가 알려 주는 로그인 여부만 읽는다.
 * 토큰·이메일·`auth.json`은 읽지도 저장하지도 않으므로 반환값은 상태 하나뿐이다.
 */
export function createCliAuth(run: Run = spawnRun): {
  claudeStatus(claude: string): Promise<LoginState>
  claudeLogin(claude: string): Promise<LoginState>
  codexStatus(codex: string, codexHome: string): Promise<LoginState>
  codexLogin(codex: string, codexHome: string, opts?: { deviceAuth?: boolean }): Promise<LoginState>
} {
  const claudeStatus = async (claude: string): Promise<LoginState> => {
    const { stdout } = await run(claude, ['auth', 'status'])
    try {
      const loggedIn = (JSON.parse(stdout) as { loggedIn?: unknown }).loggedIn
      return typeof loggedIn === 'boolean' ? (loggedIn ? 'logged-in' : 'logged-out') : 'unknown'
    } catch {
      return 'unknown'
    }
  }
  const codexStatus = async (codex: string, codexHome: string): Promise<LoginState> => {
    const { code, stdout } = await run(codex, ['login', 'status'], {
      env: { CODEX_HOME: codexHome }
    })
    if (/not logged in/i.test(stdout)) return 'logged-out'
    return code === 0 && /logged in/i.test(stdout) ? 'logged-in' : 'unknown'
  }
  return {
    claudeStatus,
    async claudeLogin(claude) {
      await run(claude, ['auth', 'login'], { timeoutMs: LOGIN_TIMEOUT_MS })
      return claudeStatus(claude)
    },
    codexStatus,
    async codexLogin(codex, codexHome, opts) {
      const args = opts?.deviceAuth ? ['login', '--device-auth'] : ['login']
      await run(codex, args, { env: { CODEX_HOME: codexHome }, timeoutMs: LOGIN_TIMEOUT_MS })
      return codexStatus(codex, codexHome)
    }
  }
}
