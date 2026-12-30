import { lstat, readdir, realpath, stat } from 'fs/promises'
import { homedir, tmpdir } from 'os'
import path from 'path'
import { AgentError, foldName, type AgentDeps } from './agentOps'

/**
 * 내장 에이전트가 로컬 경로를 만지는 모든 도구의 기본 거부 정책(builtin-agent B12). 목록에 없는 위치를 허용하는
 * 방식이 아니라, 비밀이 있을 법한 위치를 한 곳에서 막는다: 도구마다 따로 막으면 다른 도구로 돌아가 읽게 된다.
 */

/**
 * `plain`: 구역만 본다(목록). `export`: 내용이 기기 밖으로 나갈 원본(비밀 이름과 링크 거절). `read`: 내용이 모델로
 * 나갈 파일과 복사 원본(`export`에 더해 허용 폴더 안에서만: 허용 폴더 밖 파일을 안으로 복사한 뒤 읽는 길을 막는다).
 * `source`: 옮기거나 지울 원본(홈과 그 위 폴더 거절, 허용 폴더
 * 안에서만). `dest`: 새로 쓸 곳(허용 폴더 안에서만, `.git`과 `foo.git` 안 거절).
 */
export type GuardMode = 'plain' | 'export' | 'read' | 'source' | 'dest'

export interface LocalGuard {
  /** 허용되면 정리한 경로(`full`)와 링크를 푼 실제 위치(`real`)를 돌려준다. 아니면 FORBIDDEN·INVALID_PATH를 던진다. */
  check(p: string, mode: GuardMode): Promise<{ full: string; real: string }>
  /** 링크를 푼 이 위치가 구역 안인가(홈 목록에서 항목을 가리는 데 쓴다) */
  zone(real: string): Promise<boolean>
  /** 폴더를 재귀로 다룰 때 건너뛸 항목이면 그 사유. 링크, 비밀 이름(`root` 아래 모든 구성요소), 구역이다. */
  skipReason(entry: string, root?: string): Promise<string | undefined>
  /** 이 경로에 쓰면 안 되는가: 구역이거나 저장소 폴더(`.git`, `foo.git`) 안이다(받을 파일마다 검사한다. 허용 폴더는 이미 확인된 상태다). */
  destZone(p: string): Promise<boolean>
}

const FOLD = process.platform === 'darwin' || process.platform === 'win32'

/** 비교용 표기: NFC로 맞추고, 대소문자를 가리지 않는 디스크(macOS·Windows 기본)면 `foldName`으로 접는다 */
const norm = (p: string): string => (FOLD ? foldName(p) : p.normalize('NFC'))

/** `child`가 `root`이거나 그 안인가. 둘 다 `norm`을 거친 값이다. */
const inside = (child: string, root: string): boolean =>
  child === root || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep)

/** 홈 바로 아래 첫 구성요소가 이 이름이면 구역이다(점으로 시작하는 것은 따로 본다) */
const HOME_TOP_ZONE =
  process.platform === 'darwin' ? 'library' : process.platform === 'win32' ? 'appdata' : ''

/** 다른 사용자의 홈과 백업 볼륨의 홈에도 같은 점 폴더 규칙을 적용한다 */
const OTHER_HOME =
  process.platform === 'win32'
    ? /^[a-z]:\\users\\[^\\]+\\(?:\.|appdata(?:\\|$))/i
    : process.platform === 'darwin'
      ? /^(?:\/volumes\/[^/]+)?\/users\/[^/]+\/(?:\.|library(?:\/|$))/i
      : /^\/home\/[^/]+\/\./

/** 루트 바로 아래의 점 이름(`/.nofollow`, `/.resolve`, `/.vol`)은 realpath가 그대로 두어 구역 비교를 피해 간다 */
const ROOT_DOT = /^(?:[a-z]:)?[\\/]\./i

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
        '/sys',
        '/boot',
        '/lib',
        '/lib64',
        '/var',
        '/private/var',
        // macOS의 /tmp는 /private/tmp로 풀린다: 다른 프로그램이 두는 파일이 있다
        ...(process.platform === 'darwin' ? ['/tmp', '/private/tmp'] : [])
      ]
)
  .filter((p): p is string => !!p)
  .map((p) => norm(path.resolve(p)))

/** 이름만으로 비밀로 보는 파일(소문자로 비교): 환경 파일, 자격 증명 설정, 셸 기록, 개인 키·인증서·금고·상태 파일 */
const SECRET_NAME =
  /^\.env|^\.(?:npmrc|netrc|pypirc|pgpass|git-credentials|htpasswd|vault-token|dockercfg|s3cfg|boto|yarnrc\.yml|terraformrc|lfsconfig)$|^_netrc$|^\.?hgrc$|^(?:credentials\.(?:json|toml)|wp-config\.php|application_default_credentials\.json)$|_history$|^id_|\.(?:pem|key|p12|pfx|ppk|kdbx|jks|p8|gpg|keystore|tfvars|env|tfstate(?:\.backup)?)$/

/** 이 폴더 아래는 무엇이든 비밀이다: 이름을 하나씩 나열하면 형제 파일(`.aws/config`, `.kube/cache/*`)이 틈이 된다 */
const SECRET_DIR = /^\.(?:ssh|aws|kube|docker|azure|gnupg)$/

/** 저장소 폴더(`.git`, 베어 저장소 `foo.git`): 안의 이 설정 파일에는 원격 URL로 토큰이 들어간다(`.github`는 아니다) */
const GIT_DIR = /\.git$/
const GIT_SECRET = /^(?:config|config\.worktree|credentials)$/

/** 경로에 저장소 폴더(`.git`, `foo.git`) 구성요소가 있는가: 안에 쓰면 훅과 설정으로 코드가 실행된다 */
const inGitDir = (p: string): boolean => p.split(/[\\/]/).some((s) => GIT_DIR.test(foldName(s)))

/** `HEAD`와 `objects`가 옆에 있는 `config`는 `.git` 접미사가 없는 베어 저장소의 설정이다 */
const isBareConfig = async (p: string): Promise<boolean> =>
  GIT_SECRET.test(foldName(path.basename(p))) &&
  (
    await Promise.all(
      ['HEAD', 'objects'].map((n) =>
        stat(path.join(path.dirname(p), n)).then(
          () => true,
          () => false
        )
      )
    )
  ).every(Boolean)

/** 이 폴더를 이름만 바꾸면 안의 비밀이 규칙을 벗어나므로 폴더째 옮기거나 지우지 못한다 */
const isSecretFolder = (p: string): boolean => {
  const name = foldName(path.basename(p))
  return SECRET_DIR.test(name) || GIT_DIR.test(name)
}

/** Time Machine 백업 폴더: 다른 사용자의 파일이 그대로 들어 있다 */
const BACKUP = /(?:^|[\\/])(?:backups\.backupdb|\.timemachine|\.mobilebackups)(?:[\\/]|$)/

/**
 * 경로의 구성요소 중 비밀로 보는 것이 있는가. 켈빈 기호(U+212A)와 긴 s(`ſ`)처럼 접으면 ASCII가 되는 철자까지 잡도록
 * `foldName`으로 맞춰 본다. 폴더 이름이 비밀이면 그 아래 이름이 평범해도 비밀이다.
 */
const secretIn = (p: string): boolean => {
  const parts = foldName(p).split(/[\\/]/).filter(Boolean)
  const last = parts.length - 1
  return parts.some(
    (s, i) =>
      SECRET_NAME.test(s) ||
      SECRET_DIR.test(s) ||
      (i < last && GIT_DIR.test(s) && GIT_SECRET.test(parts[last])) ||
      (s === 'gh' && parts[i + 1] === 'hosts.yml' && i + 1 === last)
  )
}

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

const realNorm = async (p: string): Promise<string> =>
  norm(await realpath(p).catch(() => path.resolve(p)))

interface Context {
  /** 홈의 모든 표기: 링크를 푼 것, 그대로의 것, macOS의 Data 볼륨 표기 */
  homes: string[]
  /** 홈과 그 모든 상위 폴더의 파일 id(`dev:ino`): 별칭과 링크로 돌아간 표기를 같은 폴더로 본다 */
  ids: Set<string>
  /** 앱 데이터 폴더처럼 호출자가 정한 구역 */
  extras: string[]
  /** 홈의 구역 항목(점 이름, Library)과 앱 데이터 폴더의 파일 id: 별칭·firmlink로 돌아간 표기를 같은 곳으로 본다 */
  zoneIds: Set<string>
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
  const zoneIds = new Set<string>()
  const addId = async (p: string): Promise<void> => {
    const st = await stat(p, { bigint: true }).catch(() => undefined)
    if (st) zoneIds.add(`${st.dev}:${st.ino}`)
  }
  for (const home of starts) {
    for (const name of await readdir(home).catch(() => [] as string[])) {
      if (name.startsWith('.') || (HOME_TOP_ZONE !== '' && name.toLowerCase() === HOME_TOP_ZONE)) {
        await addId(path.join(home, name))
      }
    }
  }
  for (const e of extra) await addId(e)
  return {
    homes: [...starts].map(norm),
    ids,
    zoneIds,
    extras: await Promise.all(extra.map(realNorm)),
    tmp: await realNorm(tmpdir())
  }
}

/** 이 실제 위치(`norm` 거친 값)가 구역 안인가 */
function inZone(real: string, c: Context): boolean {
  if (ROOT_DOT.test(real) || OTHER_HOME.test(real) || BACKUP.test(real)) return true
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

/** 이 위치나 그 상위 폴더가 구역 항목과 같은 파일(`dev:ino`)인가: 이름이 달라도 같은 폴더면 구역이다 */
async function aliasesZone(real: string, c: Context): Promise<boolean> {
  for (let dir = real; ; dir = path.dirname(dir)) {
    const st = await stat(dir, { bigint: true }).catch(() => undefined)
    if (st && c.zoneIds.has(`${st.dev}:${st.ino}`)) return true
    if (path.dirname(dir) === dir) return false
  }
}

/** 이 위치가 홈, 그 상위 폴더, 앱 데이터 폴더의 상위 폴더, 드라이브 루트 중 하나이거나 그것을 품고 있는가 */
const holdsProtected = (real: string, c: Context): boolean =>
  path.dirname(real) === real ||
  c.homes.some((h) => inside(h, real)) ||
  c.extras.some((e) => inside(e, real))

/** 홈 아래이거나 외장 볼륨(macOS `/Volumes`, Linux `/mnt`·`/media`·`/run/media`)인가. Windows는 시스템 구역만 아니면 된다. */
const onUserVolume = (real: string, c: Context): boolean =>
  process.platform === 'win32' ||
  c.homes.some((h) => real !== h && inside(real, h)) ||
  ['/volumes/', '/mnt/', '/media/', '/run/media/'].some((v) => real.startsWith(v))

/**
 * `allowedRoots`는 에이전트가 바꿔도 되는 폴더(문서·다운로드 …, 사용자가 연 폴더)다. 쓰기 계열(`source`·`dest`)은 이
 * 안에서만 된다. 홈이거나 홈의 상위인 폴더, 구역 안의 폴더는 걸러 낸다. 읽기 계열은 구역 목록만 본다.
 */
export function localGuard(
  extra: string[] = [],
  allowedRoots?: () => string[],
  /** 사용자가 탭에서 연 로컬 폴더: 홈 아래나 외장 볼륨일 때만 허용 폴더가 된다(`/opt/homebrew`, `/Applications`는 아니다) */
  tabRoots?: () => string[],
  platform: string = process.platform
): LocalGuard {
  let loaded: Promise<Context> | undefined
  const context = (): Promise<Context> => (loaded ??= loadContext(extra))
  const roots = async (c: Context): Promise<string[]> => {
    const usable = (r: string): boolean => !holdsProtected(r, c) && !inZone(r, c)
    const fixed = (await Promise.all((allowedRoots?.() ?? []).map(realNorm))).filter(usable)
    const tabs = (await Promise.all((tabRoots?.() ?? []).map(realNorm))).filter(
      (r) => usable(r) && onUserVolume(r, c)
    )
    return [...fixed, ...tabs]
  }

  return {
    async check(p, mode) {
      // 어떤 파일 시스템 호출보다 먼저: Windows에서는 `\\host\share` 같은 경로를 realpath·stat하는 것만으로 SMB 접속과 NTLM 인증이 나간다
      if (platform === 'win32' && /^[\\/]{2}/.test(p)) {
        throw new AgentError('INVALID_PATH', `${p} is a network or device path. ${NEXT}`)
      }
      const c = await context()
      const full = path.resolve(p)
      // 루트 바로 아래의 점 이름(`/.nofollow`)은 realpath가 오류를 내거나 그대로 두므로 링크를 풀기 전에 거절한다
      if (ROOT_DOT.test(full)) {
        throw new AgentError('FORBIDDEN', `${p} is in a protected location. ${NEXT}`)
      }
      // 원본은 링크 자체를 본다: 링크를 옮기거나 지워도 가리키는 곳은 그대로다
      const real = await realOf(p, mode !== 'source').catch((err: unknown) => {
        // 구역 안의 링크 순환(ELOOP) 같은 오류가 그 존재를 알리지 않게, 적힌 그대로의 경로가 구역이면 먼저 거절한다
        if (inZone(norm(full), c)) {
          throw new AgentError('FORBIDDEN', `${p} is in a protected location. ${NEXT}`)
        }
        throw err
      })
      const key = norm(real)
      const out = mode === 'export' || mode === 'read'
      const st = await lstat(full, { bigint: true }).catch(() => undefined)
      if (
        (mode === 'source' || out) &&
        (holdsProtected(key, c) || (st && c.ids.has(`${st.dev}:${st.ino}`)))
      ) {
        throw new AgentError(
          'INVALID_PATH',
          `Refusing ${p}: it is a drive root, the home folder or a folder that contains it. ${NEXT}`
        )
      }
      const forbidden = (why: string): AgentError =>
        new AgentError('FORBIDDEN', `${p} ${why} ${NEXT}`)
      if (inZone(key, c) || (await aliasesZone(real, c))) {
        throw forbidden('is in a protected location that can hold secrets or system files.')
      }
      if (mode === 'source' && st?.isSymbolicLink() && inZone(norm(await realOf(p, true)), c)) {
        throw forbidden('is a link into a protected location.')
      }
      // 적은 경로와 디스크에 저장된 실제 경로 모두에서 모든 구성요소를 본다. 링크가 아닌 원본은 마지막 이름의 디스크
      // 철자도 본다(`source`의 `real`은 마지막 구성요소를 적은 그대로 둔다)
      const disk =
        mode === 'source' && st && !st.isSymbolicLink()
          ? await realpath(full).catch(() => real)
          : real
      if (
        (out || mode === 'source') &&
        (secretIn(full) || secretIn(disk) || (await isBareConfig(disk)))
      ) {
        throw forbidden('has a secret-looking name.')
      }
      if (mode === 'source' && (isSecretFolder(full) || isSecretFolder(disk))) {
        throw forbidden('is a folder that holds credentials: it cannot be renamed or deleted.')
      }
      // 링크 원본은 거절한다: 정책이 본 위치와 계획이 따라가는 위치가 달라진다
      if (out && st?.isSymbolicLink()) {
        throw new AgentError('INVALID_PATH', `${p} is a symbolic link: use the real path.`)
      }
      if (mode !== 'plain' && mode !== 'export') {
        if (mode !== 'read' && inGitDir(key)) {
          throw forbidden('is inside a git repository folder.')
        }
        // 원본은 허용 폴더 자체를 지우거나 옮기지 못하고 그 안의 것만 만진다
        const ok = (await roots(c)).some((r) => inside(key, r) && !(mode === 'source' && key === r))
        if (!ok) {
          throw new AgentError(
            'FORBIDDEN',
            `${p} is outside the folders you may ${mode === 'read' ? 'read' : 'change'}. Ask the user to open the folder in the app or add it in the settings.`
          )
        }
      }
      return { full, real }
    },
    async zone(real) {
      return inZone(norm(real), await context())
    },
    async skipReason(entry, root) {
      const st = await lstat(entry).catch(() => undefined)
      if (st?.isSymbolicLink()) return 'symlink'
      const rel = root ? path.relative(root, entry) : path.basename(entry)
      const real = await realOf(entry, false)
      if (secretIn(rel) || secretIn(real) || (await isBareConfig(real)))
        return 'protected: secret-looking name'
      return inZone(norm(real), await context()) ? 'protected location' : undefined
    },
    async destZone(p) {
      const key = norm(path.resolve(p))
      return inZone(key, await context()) || inGitDir(key)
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
        // 폴더 이름이 비밀 이름이면 그 아래 전부를 뺀다(`.env-backup/notes.txt`)
        const reason = await guard.skipReason(file.abs, dir)
        if (reason) skipped.push({ path: file.abs, reason })
        else keep.push(file)
      }
      return keep
    }
  }
}

/** 도구마다 로컬 경로를 받는 인자와 그것이 거치는 검사. 분류가 파일 시스템을 만지기 전에 같은 검사를 먼저 한다. */
const LOCAL_ARGS: Record<string, Array<[string, GuardMode]>> = {
  local_list_directory: [['path', 'plain']],
  local_directory_size: [['path', 'plain']],
  local_create_directory: [['path', 'dest']],
  local_rename: [
    ['from', 'source'],
    ['to', 'dest']
  ],
  local_copy: [
    ['from', 'read'],
    ['to', 'dest']
  ],
  local_delete: [['paths', 'source']],
  local_read_text_file: [['path', 'read']],
  upload: [['localPaths', 'export']],
  download: [['localDir', 'dest']]
}

/** 이 호출의 로컬 경로가 모두 정책을 통과하는지 본다. 걸리는 경로가 있으면 FORBIDDEN 등을 던진다(존재 여부는 새지 않는다). */
export async function guardLocalArgs(
  guard: LocalGuard,
  tool: string,
  args: Record<string, unknown>
): Promise<void> {
  for (const [key, mode] of LOCAL_ARGS[tool] ?? []) {
    const value = args[key]
    for (const p of Array.isArray(value) ? value : [value]) {
      if (typeof p === 'string') await guard.check(p, mode)
    }
  }
}
