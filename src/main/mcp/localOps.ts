import type { Stats } from 'fs'
import { cp, lstat, mkdir, open, readdir, realpath, rename, rm, stat } from 'fs/promises'
import { homedir } from 'os'
import path from 'path'
import { outermost } from '../transfer/folderPlan'
import { AgentError, decodeText, TEXT_READ_MAX_BYTES } from './agentOps'

// 이 파일의 경로는 도구 입력 검증(K4: OS 절대경로, `..`·제어문자 없음)을 거친 뒤에 들어온다.

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException)?.code === 'ENOENT'

/** 있으면 stat, 없으면 undefined. 심볼릭 링크는 따라가지 않는다. */
const statOrUndefined = (p: string): Promise<Stats | undefined> =>
  lstat(p).catch((err: unknown) => {
    if (isMissing(err)) return undefined
    throw err
  })

export const localExists = async (p: string): Promise<boolean> =>
  (await statOrUndefined(p)) !== undefined

async function mustExist(p: string): Promise<Stats> {
  const st = await statOrUndefined(p)
  if (!st) throw new AgentError('NOT_FOUND', `Not found: ${p}`)
  return st
}

async function mustBeFree(p: string, action: string): Promise<void> {
  if (await localExists(p)) {
    throw new AgentError('TARGET_EXISTS', `${p} already exists; ${action} never overwrites.`)
  }
}

/**
 * 지우거나 옮길 수 없는 위치의 파일 id(`dev:ino`): 홈 폴더와 그 모든 상위 폴더(드라이브 루트 포함). 문자열이 아닌
 * id로 비교해 대소문자, `/System/Volumes/Data` 같은 별칭, 심볼릭 링크로 돌아간 표기를 모두 같은 폴더로 본다.
 */
async function protectedIds(): Promise<Set<string>> {
  const ids = new Set<string>()
  const home = homedir()
  const starts = new Set([path.resolve(home), await realpath(home).catch(() => path.resolve(home))])
  for (const start of starts) {
    for (let dir = start; ; dir = path.dirname(dir)) {
      const st = await stat(dir, { bigint: true }).catch(() => undefined)
      if (st) ids.add(`${st.dev}:${st.ino}`)
      if (path.dirname(dir) === dir) break
    }
  }
  return ids
}

/**
 * 정규화한 경로를 돌려준다(끝 구분자가 없어 `rm`이 링크를 따라가지 않는다). 홈 폴더나 그 상위 폴더면 설정과
 * 무관하게 거절한다. 링크는 `lstat`으로 링크 자체를 본다: 링크를 지워도 가리키는 폴더는 남는다.
 */
async function refuseProtected(p: string, action: string): Promise<string> {
  const full = path.resolve(p)
  const st = await lstat(full, { bigint: true }).catch(() => undefined)
  if (full === path.parse(full).root || (st && (await protectedIds()).has(`${st.dev}:${st.ino}`))) {
    throw new AgentError(
      'INVALID_PATH',
      `Refusing to ${action} ${p}: it is a drive root, the home folder or a folder that contains it.`
    )
  }
  return full
}

const haltIfStopped = (stopped?: () => boolean): void => {
  if (stopped?.()) throw new AgentError('STOPPED_BY_USER', 'The user stopped this call.')
}

export async function listLocal(
  dir: string,
  nameContains: string,
  limit: number,
  stopped?: () => boolean
): Promise<{
  total: number
  entries: Array<{ name: string; type: string; size: number; modifiedAt: string }>
}> {
  if (!(await mustExist(dir)).isDirectory()) {
    throw new AgentError('INVALID_PATH', `${dir} is not a folder.`)
  }
  const needle = nameContains.toLowerCase()
  const rows: Array<{ name: string; type: string; size: number; modifiedAt: string }> = []
  for (const name of await readdir(dir)) {
    haltIfStopped(stopped)
    if (!name.toLowerCase().includes(needle)) continue
    // 읽을 수 없는 항목은 목록에서 뺀다(LocalFileSystem.list와 같다)
    const st = await lstat(path.join(dir, name)).catch(() => undefined)
    if (!st) continue
    const type = st.isDirectory() ? 'directory' : st.isSymbolicLink() ? 'symbolic-link' : 'file'
    rows.push({ name, type, size: st.size, modifiedAt: st.mtime.toISOString() })
  }
  rows.sort(
    (a, b) =>
      Number(b.type === 'directory') - Number(a.type === 'directory') ||
      a.name.localeCompare(b.name)
  )
  return { total: rows.length, entries: rows.slice(0, limit) }
}

export async function createLocalDirectory(dir: string): Promise<void> {
  const st = await statOrUndefined(dir)
  // 폴더를 가리키는 링크는 있는 폴더로 본다. 끊어진 링크와 파일은 이름이 이미 쓰이는 것이다.
  const isFolder = st?.isSymbolicLink()
    ? (await stat(dir).catch(() => undefined))?.isDirectory() === true
    : st?.isDirectory()
  if (st && !isFolder) {
    throw new AgentError('TARGET_EXISTS', `${dir} already exists and is not a folder.`)
  }
  await mkdir(dir, { recursive: true })
}

/**
 * 이름 변경·이동. 대상이 있으면 TARGET_EXISTS다. shortcut: 확인과 rename 사이에 생긴 파일은 막지 못하고 다른
 * 드라이브로의 이동(EXDEV)은 지원하지 않는다. 필요해지면 복사 후 삭제로 바꾼다.
 */
export async function renameLocal(from: string, to: string): Promise<void> {
  const source = await refuseProtected(from, 'move')
  await mustExist(source)
  await mustBeFree(to, 'rename')
  await rename(source, to)
}

/** 파일·폴더(재귀) 복사. 대상이 있으면 TARGET_EXISTS이고, 덮어쓰지도 합치지도 않는다. */
export async function copyLocal(from: string, to: string, stopped?: () => boolean): Promise<void> {
  await mustExist(from)
  await mustBeFree(to, 'copy')
  await cp(from, to, {
    recursive: true,
    errorOnExist: true,
    force: false,
    // 중지된 호출은 다음 항목을 복사하지 않는다. 이미 복사한 항목은 남는다.
    filter: () => {
      haltIfStopped(stopped)
      return true
    }
  })
}

/**
 * 영구 삭제. 모든 경로가 있는지 먼저 확인하고 하나라도 없으면 아무것도 지우지 않는다. 홈 폴더와 그 상위 폴더,
 * 드라이브 루트는 설정과 무관하게 거절한다. 다른 대상 안에 든 경로는 바깥 것만 지운다(원격 삭제와 같다).
 * 중지된 호출은 다음 항목을 지우지 않는다.
 */
export async function deleteLocal(paths: string[], stopped?: () => boolean): Promise<number> {
  const targets = outermost(
    await Promise.all(paths.map((p) => refuseProtected(p, 'delete'))),
    path.sep
  )
  for (const p of targets) await mustExist(p)
  let deleted = 0
  for (const p of targets) {
    haltIfStopped(stopped)
    await rm(p, { recursive: true })
    deleted++
  }
  return deleted
}

/**
 * 읽기를 거절하는 홈 아래 위치(소문자, `/` 구분). 비밀·토큰·세션이 든 곳이다. 첫 구성요소가 `.claude`로
 * 시작하는 것(`.claude`, `.claude.json`)도 거절한다.
 */
const SENSITIVE_UNDER_HOME = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.config',
  '.netrc',
  '.docker',
  '.codex',
  '.mozilla',
  'library/keychains',
  'library/cookies',
  'library/safari',
  'library/application support/google',
  'library/application support/bravesoftware',
  'library/application support/microsoft edge',
  'library/application support/firefox',
  'library/application support/arc',
  'appdata'
]

/** `child`가 `root`이거나 그 안인가(대소문자를 가리지 않는다: macOS·Windows 기본 디스크) */
const isInside = (child: string, root: string): boolean => {
  const c = child.toLowerCase()
  const r = root.toLowerCase()
  return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep)
}

/** 링크를 풀어 가리키는 실제 위치가 비밀이 든 곳이면 거절한다(`extra`: 앱 데이터 폴더 등 호출자가 정한 곳). */
async function refuseSensitiveRead(file: string, extra: string[]): Promise<void> {
  const real = await realpath(file)
  const home = await realpath(homedir()).catch(() => path.resolve(homedir()))
  const rel = path.relative(home, real).toLowerCase().split(path.sep).join('/')
  const insideHome = !rel.startsWith('..') && !path.isAbsolute(rel)
  const hit =
    (insideHome &&
      (rel.split('/')[0].startsWith('.claude') ||
        SENSITIVE_UNDER_HOME.some((s) => rel === s || rel.startsWith(`${s}/`)))) ||
    (await Promise.all(extra.map((e) => realpath(e).catch(() => path.resolve(e))))).some((e) =>
      isInside(real, e)
    )
  if (hit) {
    throw new AgentError(
      'FORBIDDEN',
      `${file} is in a protected location that can hold secrets; it is never read.`
    )
  }
}

export async function readLocalText(
  file: string,
  protectedPaths: string[] = []
): Promise<{ text: string; size: number; truncated: boolean }> {
  await mustExist(file)
  await refuseSensitiveRead(file, protectedPaths)
  // 먼저 열고 연 파일을 확인한다: 확인 뒤 FIFO로 바뀌면 open이 영원히 막힌다
  const handle = await open(file, 'r')
  try {
    const st = await handle.stat()
    if (!st.isFile()) throw new AgentError('INVALID_PATH', `${file} is not a file.`)
    const buffer = Buffer.alloc(Math.min(st.size, TEXT_READ_MAX_BYTES))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return decodeText(buffer.subarray(0, bytesRead), st.size)
  } finally {
    await handle.close()
  }
}
