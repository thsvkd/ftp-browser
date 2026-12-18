import { lstat, realpath, stat } from 'fs/promises'
import { homedir, tmpdir } from 'os'
import path from 'path'
import { AgentError, type AgentDeps } from './agentOps'

/**
 * 내장 에이전트가 로컬 경로를 만지는 모든 도구의 기본 거부 정책(builtin-agent B12). 목록에 없는 위치를 허용하는
 * 방식이 아니라, 비밀이 있을 법한 위치를 한 곳에서 막는다: 도구마다 따로 막으면 다른 도구로 돌아가 읽게 된다.
 */

/** `plain`: 구역만 본다. `source`: 옮기거나 지울 원본(홈과 그 위 폴더 거절). `export`: 내용이 기기 밖으로 나갈 원본. */
export type GuardMode = 'plain' | 'source' | 'export'

export interface LocalGuard {
  /** 허용되면 정리한 경로(`full`)와 링크를 푼 실제 위치(`real`)를 돌려준다. 아니면 FORBIDDEN·INVALID_PATH를 던진다. */
  check(p: string, mode: GuardMode): Promise<{ full: string; real: string }>
  /** 링크를 푼 이 위치가 구역 안인가(홈 목록에서 항목을 가리는 데 쓴다) */
  zone(real: string): Promise<boolean>
  /** 폴더를 재귀로 다룰 때 건너뛸 항목이면 그 사유. 구역 안이거나 비밀 이름이다. */
  skipReason(entry: string): Promise<string | undefined>
}

const FOLD = process.platform === 'darwin' || process.platform === 'win32'

/** 비교용 표기: NFC로 맞추고, 대소문자를 가리지 않는 디스크(macOS·Windows 기본)면 소문자로 바꾼다 */
const norm = (p: string): string => {
  const nfc = p.normalize('NFC')
  return FOLD ? nfc.toLowerCase() : nfc
}

/** `child`가 `root`이거나 그 안인가. 둘 다 `norm`을 거친 값이다. */
const inside = (child: string, root: string): boolean =>
  child === root || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep)

/** 홈 바로 아래 첫 구성요소가 이 이름이면 구역이다(점으로 시작하는 것은 따로 본다) */
const HOME_TOP_ZONE =
  process.platform === 'darwin' ? 'library' : process.platform === 'win32' ? 'appdata' : ''

const SYSTEM_ZONES = (
  process.platform === 'win32'
    ? [
        process.env.SystemRoot,
        process.env.ProgramFiles,
        process.env['ProgramFiles(x86)'],
        process.env.ProgramData
      ]
    : [
        '/etc',
        '/private/etc',
        '/dev',
        '/proc',
        '/System',
        '/Library',
        '/usr',
        '/bin',
        '/sbin',
        '/var',
        '/private/var'
      ]
)
  .filter((p): p is string => !!p)
  .map((p) => norm(path.resolve(p)))

/** 이름만으로 비밀로 보는 파일: 환경 파일, 셸 기록, 개인 키·인증서 */
const SECRET_NAME = /^\.env|_history$|^id_|\.(?:pem|key|p12)$/i

const NEXT = 'Ask the user to do this in the file manager.'

/** 링크를 푼 실제 경로. 없는 경로는 있는 가장 가까운 상위 폴더만 풀고 나머지 이름을 붙인다(만들 대상도 검사한다). */
async function realAncestor(p: string): Promise<string> {
  const rest: string[] = []
  for (let cur = p; ; cur = path.dirname(cur)) {
    try {
      return path.join(await realpath(cur), ...rest)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || path.dirname(cur) === cur) throw err
      rest.unshift(path.basename(cur))
    }
  }
}

/** `followLast`가 거짓이면 마지막 구성요소가 링크여도 따라가지 않는다(링크 자체를 옮기거나 지운다). */
async function realOf(p: string, followLast: boolean): Promise<string> {
  const full = path.resolve(p)
  return followLast
    ? realAncestor(full)
    : path.join(await realAncestor(path.dirname(full)), path.basename(full))
}

interface Context {
  /** 홈의 모든 표기: 링크를 푼 것, 그대로의 것, macOS의 Data 볼륨 표기 */
  homes: string[]
  /** 홈과 그 모든 상위 폴더의 파일 id(`dev:ino`): 별칭과 링크로 돌아간 표기를 같은 폴더로 본다 */
  ids: Set<string>
  /** 앱 데이터 폴더처럼 호출자가 정한 구역 */
  extras: string[]
  /** 임시 폴더: 시스템 구역(`/var` 아래) 안에 있어도 쓸 수 있다 */
  tmp: string
}

async function loadContext(extra: string[]): Promise<Context> {
  const raw = homedir()
  const realHome = await realpath(raw).catch(() => path.resolve(raw))
  const starts = new Set([realHome, path.resolve(raw)])
  if (process.platform === 'darwin') starts.add(path.join('/System/Volumes/Data', realHome))
  const ids = new Set<string>()
  for (const start of starts) {
    for (let dir = start; ; dir = path.dirname(dir)) {
      const st = await stat(dir, { bigint: true }).catch(() => undefined)
      if (st) ids.add(`${st.dev}:${st.ino}`)
      if (path.dirname(dir) === dir) break
    }
  }
  const real = async (p: string): Promise<string> =>
    norm(await realpath(p).catch(() => path.resolve(p)))
  return {
    homes: [...starts].map(norm),
    ids,
    extras: await Promise.all(extra.map(real)),
    tmp: await real(tmpdir())
  }
}

/** 이 실제 위치(`norm` 거친 값)가 구역 안인가 */
function inZone(real: string, c: Context): boolean {
  for (const home of c.homes) {
    if (real === home || !inside(real, home)) continue
    const first = real.slice(home.length).split(path.sep).find(Boolean) ?? ''
    if (first.startsWith('.') || (HOME_TOP_ZONE !== '' && first === HOME_TOP_ZONE)) return true
  }
  if (c.extras.some((e) => inside(real, e))) return true
  const parts = real.split(path.sep)
  if (parts.some((s, i) => s === '.git' && parts[i + 1] === 'hooks')) return true
  return !inside(real, c.tmp) && SYSTEM_ZONES.some((s) => inside(real, s))
}

/** 이 위치가 홈, 그 상위 폴더, 앱 데이터 폴더의 상위 폴더, 드라이브 루트 중 하나이거나 그것을 품고 있는가 */
const holdsProtected = (real: string, c: Context): boolean =>
  path.dirname(real) === real ||
  c.homes.some((h) => inside(h, real)) ||
  c.extras.some((e) => inside(e, real))

export function localGuard(extra: string[] = []): LocalGuard {
  let loaded: Promise<Context> | undefined
  const context = (): Promise<Context> => (loaded ??= loadContext(extra))

  return {
    async check(p, mode) {
      const c = await context()
      const full = path.resolve(p)
      // 원본은 링크 자체를 본다: 링크를 옮기거나 지워도 가리키는 곳은 그대로다
      const real = await realOf(p, mode === 'plain')
      const key = norm(real)
      if (mode !== 'plain') {
        const st = await lstat(full, { bigint: true }).catch(() => undefined)
        if (holdsProtected(key, c) || (st && c.ids.has(`${st.dev}:${st.ino}`))) {
          throw new AgentError(
            'INVALID_PATH',
            `Refusing ${p}: it is a drive root, the home folder or a folder that contains it. ${NEXT}`
          )
        }
      }
      if (inZone(key, c) || (mode === 'export' && SECRET_NAME.test(path.basename(full)))) {
        throw new AgentError(
          'FORBIDDEN',
          `${p} is in a protected location that can hold secrets or system files. ${NEXT}`
        )
      }
      return { full, real }
    },
    async zone(real) {
      return inZone(norm(real), await context())
    },
    async skipReason(entry) {
      if (SECRET_NAME.test(path.basename(entry))) return 'protected: secret-looking name'
      return inZone(norm(await realOf(entry, false)), await context())
        ? 'protected location'
        : undefined
    }
  }
}

/** 업로드가 펼친 파일 중 건너뛸 것을 빼는 `localFs` 감싸개. 건너뛴 항목은 `skipped`에 쌓는다. */
export function skippingFs(
  fs: AgentDeps['localFs'],
  guard: LocalGuard,
  skipped: Array<{ path: string; reason: string }>
): AgentDeps['localFs'] {
  return {
    collectFiles: async (dir) => {
      const keep: Awaited<ReturnType<AgentDeps['localFs']['collectFiles']>> = []
      for (const file of await fs.collectFiles(dir)) {
        const reason = await guard.skipReason(file.abs)
        if (reason) skipped.push({ path: file.abs, reason })
        else keep.push(file)
      }
      return keep
    }
  }
}
