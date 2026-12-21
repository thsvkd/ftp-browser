import { spawn } from 'child_process'
import { agentEnv } from './agentEnv'

export interface RunResult {
  code: number | null
  stdout: string
  stderr?: string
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

/** 자식 프로세스를 돌려 종료 코드와 stdout, stderr(각 64KB까지)를 돌려준다. 시간이 넘으면 죽인다. */
export const spawnRun: Run = (file, args, opts) =>
  new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    const child = spawn(file, args, {
      env: agentEnv(process.env, opts?.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    const timer = setTimeout(() => child.kill(), opts?.timeoutMs ?? STATUS_TIMEOUT_MS)
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < 65_536) stdout += d.toString('utf-8')
    })
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 65_536) stderr += d.toString('utf-8')
    })
    const done = (code: number | null): void => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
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
      const status = JSON.parse(stdout) as { loggedIn?: unknown; authMethod?: unknown }
      if (typeof status.loggedIn !== 'boolean') return 'unknown'
      // API 키 인증은 구독 로그인이 아니다(B18). 키로 쓰면 과금이 구독에서 API로 바뀐다.
      return status.loggedIn && status.authMethod !== 'api_key' ? 'logged-in' : 'logged-out'
    } catch {
      return 'unknown'
    }
  }
  const codexStatus = async (codex: string, codexHome: string): Promise<LoginState> => {
    const { code, stdout, stderr } = await run(codex, ['login', 'status'], {
      env: { CODEX_HOME: codexHome }
    })
    // 실제 CLI는 상태 문구를 stderr에 쓴다
    const text = `${stdout}\n${stderr ?? ''}`
    if (/not logged in|api key/i.test(text)) return 'logged-out'
    return code === 0 && /logged in/i.test(text) ? 'logged-in' : 'unknown'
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
