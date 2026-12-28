import { spawn } from 'child_process'
import { StringDecoder } from 'string_decoder'
import type { LoginState } from '@shared/types/agent'
import { agentEnv } from './agentEnv'

export interface RunResult {
  code: number | null
  stdout: string
  stderr?: string
}
export type Run = (
  file: string,
  args: string[],
  opts?: {
    env?: Record<string, string>
    timeoutMs?: number
    onLine?: (line: string) => void
    /** abort되면 자식을 죽인다(로그인 [취소]) */
    signal?: AbortSignal
  }
) => Promise<RunResult>
export type { LoginState }

const STATUS_TIMEOUT_MS = 15_000
// 브라우저에서 로그인을 끝낼 시간을 준다
const LOGIN_TIMEOUT_MS = 5 * 60_000

const MAX_CAPTURE = 65_536
// 로그인 안내(주소, 기기 코드)는 짧다. 넘치는 출력은 창에 보내지 않는다.
const MAX_LINE = 500
const MAX_LINES = 200
// CSI(색, `\x1b[2K` 등)와 OSC(하이퍼링크 `\x1b]8;;…`)는 통째로, `\r`도 지운다
// eslint-disable-next-line no-control-regex
const ESCAPES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))|\r/g

/** 한 스트림의 출력을 문자로 풀어(멀티바이트가 청크에 걸쳐도 안전) 64KB까지 모으고, 개행에서만 줄을 내보낸다. */
function lineSink(
  budget: { lines: number },
  onLine?: (line: string) => void
): { write(d: Buffer): void; end(): void; text(): string } {
  const decoder = new StringDecoder('utf8')
  let text = ''
  let partial = ''
  const emit = (raw: string): void => {
    const line = raw.replace(ESCAPES, '').trim().slice(0, MAX_LINE)
    if (!line || budget.lines >= MAX_LINES) return
    budget.lines++
    try {
      onLine?.(line)
    } catch {
      // 구독자의 오류가 앱을 죽이지 않게 한다
    }
  }
  const feed = (s: string): void => {
    text += s.slice(0, MAX_CAPTURE - text.length)
    const lines = (partial + s).split('\n')
    // 개행이 오지 않는 출력이 메모리를 채우지 않게 이스케이프가 들어갈 여유만 남기고 자른다
    partial = (lines.pop() ?? '').slice(0, 4 * MAX_LINE)
    lines.forEach(emit)
  }
  return {
    write: (d) => feed(decoder.write(d)),
    end() {
      feed(decoder.end())
      emit(partial)
      partial = ''
    },
    text: () => text
  }
}

/** 자식 프로세스를 돌려 종료 코드와 stdout, stderr(각 64KB까지)를 돌려준다. 시간이 넘으면 죽인다. */
export const spawnRun: Run = (file, args, opts) =>
  new Promise((resolve) => {
    const budget = { lines: 0 }
    const out = lineSink(budget, opts?.onLine)
    const err = lineSink(budget, opts?.onLine)
    const child = spawn(file, args, {
      env: agentEnv(process.env, opts?.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    const timer = setTimeout(() => child.kill(), opts?.timeoutMs ?? STATUS_TIMEOUT_MS)
    if (opts?.signal?.aborted) child.kill()
    else opts?.signal?.addEventListener('abort', () => child.kill(), { once: true })
    child.stdout.on('data', out.write)
    child.stderr.on('data', err.write)
    let finished = false
    const done = (code: number | null): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      out.end()
      err.end()
      resolve({ code, stdout: out.text(), stderr: err.text() })
    }
    child.on('error', () => done(null))
    child.on('close', done)
  })

/**
 * 구독 로그인(B4, B18). 로그인은 각 CLI가 하고 앱은 CLI가 알려 주는 로그인 여부만 읽는다.
 * 토큰·이메일·`auth.json`은 읽지도 저장하지도 않으므로 반환값은 상태 하나뿐이다.
 */
export function createCliAuth(run: Run = spawnRun): {
  claudeStatus(claude: string, signal?: AbortSignal): Promise<LoginState>
  claudeLogin(
    claude: string,
    onLine?: (line: string) => void,
    signal?: AbortSignal
  ): Promise<LoginState>
  codexStatus(codex: string, codexHome: string, signal?: AbortSignal): Promise<LoginState>
  /** 그 CLI의 로그인을 지운다(`claude auth logout`, `codex logout`). 끝난 뒤 상태를 다시 읽는다. */
  claudeLogout(claude: string): Promise<LoginState>
  codexLogout(codex: string, codexHome: string): Promise<LoginState>
  codexLogin(
    codex: string,
    codexHome: string,
    opts?: { deviceAuth?: boolean; onLine?: (line: string) => void; signal?: AbortSignal }
  ): Promise<LoginState>
} {
  const claudeStatus = async (claude: string, signal?: AbortSignal): Promise<LoginState> => {
    const { stdout } = await run(claude, ['auth', 'status'], { signal })
    try {
      const status = JSON.parse(stdout) as { loggedIn?: unknown; authMethod?: unknown }
      if (typeof status.loggedIn !== 'boolean') return 'unknown'
      // API 키 인증은 구독 로그인이 아니다(B18). 키로 쓰면 과금이 구독에서 API로 바뀐다.
      if (!status.loggedIn || status.authMethod === 'api_key') return 'logged-out'
      // 구독 로그인이 내는 값(`claude.ai`)만 믿고, 모르는 값은 시작하지 않게 알 수 없음으로 둔다
      return status.authMethod === 'claude.ai' ? 'logged-in' : 'unknown'
    } catch {
      return 'unknown'
    }
  }
  const codexStatus = async (
    codex: string,
    codexHome: string,
    signal?: AbortSignal
  ): Promise<LoginState> => {
    const { code, stdout, stderr } = await run(codex, ['login', 'status'], {
      env: { CODEX_HOME: codexHome },
      signal
    })
    // 실제 CLI는 상태 문구를 stderr에 쓴다
    const text = `${stdout}\n${stderr ?? ''}`
    if (/not logged in|api key/i.test(text)) return 'logged-out'
    return code === 0 && /logged in/i.test(text) ? 'logged-in' : 'unknown'
  }
  return {
    claudeStatus,
    async claudeLogin(claude, onLine, signal) {
      await run(claude, ['auth', 'login'], { timeoutMs: LOGIN_TIMEOUT_MS, onLine, signal })
      // 취소한 뒤에는 상태 확인 CLI를 새로 띄우지 않는다: 그동안 로그인이 진행 중으로 남아 다시 시도할 수 없다
      return signal?.aborted ? 'unknown' : claudeStatus(claude, signal)
    },
    codexStatus,
    async claudeLogout(claude) {
      await run(claude, ['auth', 'logout'])
      return claudeStatus(claude)
    },
    async codexLogout(codex, codexHome) {
      await run(codex, ['logout'], { env: { CODEX_HOME: codexHome } })
      return codexStatus(codex, codexHome)
    },
    async codexLogin(codex, codexHome, opts) {
      const args = opts?.deviceAuth ? ['login', '--device-auth'] : ['login']
      await run(codex, args, {
        env: { CODEX_HOME: codexHome },
        timeoutMs: LOGIN_TIMEOUT_MS,
        onLine: opts?.onLine,
        signal: opts?.signal
      })
      return opts?.signal?.aborted ? 'unknown' : codexStatus(codex, codexHome, opts?.signal)
    }
  }
}
