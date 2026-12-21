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
  opts?: { env?: Record<string, string>; timeoutMs?: number; onLine?: (line: string) => void }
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
    // shortcut: 한 덩어리 안의 줄만 나눈다(줄이 두 덩어리에 걸치면 잘려 나간다). 로그인 안내는 짧아 한 번에 온다.
    const emit = (d: Buffer): void => {
      for (const line of d.toString('utf-8').split(/\r?\n/)) {
        // eslint-disable-next-line no-control-regex
        const plain = line.replace(/\u001b\[[0-9;]*m/g, '').trim()
        if (plain) opts?.onLine?.(plain)
      }
    }
    const child = spawn(file, args, {
      env: agentEnv(process.env, opts?.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    const timer = setTimeout(() => child.kill(), opts?.timeoutMs ?? STATUS_TIMEOUT_MS)
    child.stdout.on('data', (d: Buffer) => {
      emit(d)
      if (stdout.length < 65_536) stdout += d.toString('utf-8')
    })
    child.stderr.on('data', (d: Buffer) => {
      emit(d)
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
  claudeLogin(claude: string, onLine?: (line: string) => void): Promise<LoginState>
  codexStatus(codex: string, codexHome: string): Promise<LoginState>
  codexLogin(
    codex: string,
    codexHome: string,
    opts?: { deviceAuth?: boolean; onLine?: (line: string) => void }
  ): Promise<LoginState>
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
    async claudeLogin(claude, onLine) {
      await run(claude, ['auth', 'login'], { timeoutMs: LOGIN_TIMEOUT_MS, onLine })
      return claudeStatus(claude)
    },
    codexStatus,
    async codexLogin(codex, codexHome, opts) {
      const args = opts?.deviceAuth ? ['login', '--device-auth'] : ['login']
      await run(codex, args, {
        env: { CODEX_HOME: codexHome },
        timeoutMs: LOGIN_TIMEOUT_MS,
        onLine: opts?.onLine
      })
      return codexStatus(codex, codexHome)
    }
  }
}
