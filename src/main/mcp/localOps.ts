import { constants, type Stats } from 'fs'
import { cp, lstat, mkdir, open, readdir, rename, rm, stat } from 'fs/promises'
import path from 'path'
import { outermost } from '../transfer/folderPlan'
import { AgentError, decodeText, TEXT_READ_MAX_BYTES } from './agentOps'
import type { LocalGuard } from './localPolicy'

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

const haltIfStopped = (stopped?: () => boolean): void => {
  if (stopped?.()) throw new AgentError('STOPPED_BY_USER', 'The user stopped this call.')
}

export async function listLocal(
  guard: LocalGuard,
  dir: string,
  nameContains: string,
  limit: number,
  stopped?: () => boolean
): Promise<{
  total: number
  entries: Array<{ name: string; type: string; size: number; modifiedAt: string }>
}> {
  const { full, real } = await guard.check(dir, 'plain')
  if (!(await mustExist(full)).isDirectory()) {
    throw new AgentError('INVALID_PATH', `${dir} is not a folder.`)
  }
  const needle = nameContains.toLowerCase()
  const rows: Array<{ name: string; type: string; size: number; modifiedAt: string }> = []
  for (const name of await readdir(full)) {
    haltIfStopped(stopped)
    if (!name.toLowerCase().includes(needle)) continue
    // 구역에 드는 항목은 이름도 알리지 않는다(홈을 나열해도 .ssh 같은 것은 보이지 않는다)
    if (await guard.zone(path.join(real, name))) continue
    // 읽을 수 없는 항목은 목록에서 뺀다(LocalFileSystem.list와 같다)
    const st = await lstat(path.join(full, name)).catch(() => undefined)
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

export async function createLocalDirectory(guard: LocalGuard, dir: string): Promise<void> {
  await guard.check(dir, 'dest')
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

/** 폴더를 옮길 때 훑을 항목 수의 상한: 넘으면 다 보지 못한 것이므로 거절한다 */
const SCAN_MAX = 5000

/**
 * 폴더를 옮기면 위 폴더 이름에 기대던 규칙(`repo.git/worktrees/wt/config.worktree`, `gh/hosts.yml`)이 풀려 비밀이
 * 드러난다. 안에 비밀이 있거나 다 훑지 못하면 거절한다. 링크는 따라가지 않는다.
 */
async function refuseIfHoldsSecret(guard: LocalGuard, from: string, root: string): Promise<void> {
  const pending = [root]
  let seen = 0
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const d of await readdir(dir, { withFileTypes: true })) {
      const entry = path.join(dir, d.name)
      const reason =
        ++seen > SCAN_MAX ? 'too many items to scan' : await guard.skipReason(entry, root)
      if (reason && reason !== 'symlink') {
        throw new AgentError(
          'FORBIDDEN',
          `${from} holds ${path.relative(root, entry) || d.name} (${reason}): it cannot be moved. Ask the user to do this in the file manager.`
        )
      }
      if (d.isDirectory()) pending.push(entry)
    }
  }
}

/**
 * 이름 변경·이동. 대상이 있으면 TARGET_EXISTS다. shortcut: 확인과 rename 사이에 생긴 파일은 막지 못하고 다른
 * 드라이브로의 이동(EXDEV)은 지원하지 않는다. 필요해지면 복사 후 삭제로 바꾼다.
 */
export async function renameLocal(guard: LocalGuard, from: string, to: string): Promise<void> {
  const source = (await guard.check(from, 'source')).full
  const target = (await guard.check(to, 'dest')).full
  const st = await mustExist(source)
  if (st.isSymbolicLink()) {
    throw new AgentError('INVALID_PATH', `${from} is a symbolic link: move the real file instead.`)
  }
  if (st.isDirectory()) await refuseIfHoldsSecret(guard, from, source)
  await mustBeFree(target, 'rename')
  await rename(source, target)
}

/**
 * 파일·폴더(재귀) 복사. 대상이 있으면 TARGET_EXISTS이고, 덮어쓰지도 합치지도 않는다. 폴더 안의 구역 항목, 링크,
 * 비밀 이름(폴더 이름 포함, `.env*`, `id_*` …)과 `.git` 안에 놓일 항목은 건너뛰고 `skipped`로 알린다. 이름을 직접
 * 가리킨 비밀 파일과 링크는 거절한다.
 */
export async function copyLocal(
  guard: LocalGuard,
  from: string,
  to: string,
  stopped?: () => boolean
): Promise<Array<{ path: string; reason: string }>> {
  const source = (await guard.check(from, 'read')).full
  const target = (await guard.check(to, 'dest')).full
  await mustExist(source)
  await mustBeFree(target, 'copy')
  const skipped: Array<{ path: string; reason: string }> = []
  await cp(source, target, {
    recursive: true,
    errorOnExist: true,
    force: false,
    // 중지된 호출은 다음 항목을 복사하지 않는다. 이미 복사한 항목은 남는다.
    filter: async (entry) => {
      haltIfStopped(stopped)
      if (entry === source) return true
      // 링크·비밀 이름·구역은 건너뛰고, 복사본이 놓일 자리가 `.git` 안이면 그것도 건너뛴다(훅·설정으로 코드가 실행된다)
      const reason =
        (await guard.skipReason(entry, source)) ??
        ((await guard.destZone(path.join(target, path.relative(source, entry))))
          ? 'protected: would land in a protected location'
          : undefined)
      if (reason) skipped.push({ path: entry, reason })
      return reason === undefined
    }
  })
  return skipped
}

/**
 * 영구 삭제. 모든 경로가 있는지 먼저 확인하고 하나라도 없으면 아무것도 지우지 않는다. 구역과 홈 폴더, 그 상위 폴더,
 * 드라이브 루트는 설정과 무관하게 거절한다. 다른 대상 안에 든 경로는 바깥 것만 지운다(원격 삭제와 같다).
 * 중지된 호출은 다음 항목을 지우지 않는다.
 */
export async function deleteLocal(
  guard: LocalGuard,
  paths: string[],
  stopped?: () => boolean
): Promise<number> {
  // 같은 위치를 다르게 쓴 두 경로(대소문자, 별칭)도 바깥 것 하나로 합친다: 링크는 따라가지 않고 상위 폴더만 푼다
  const byReal = new Map<string, string>()
  for (const p of paths) {
    const { full, real } = await guard.check(p, 'source')
    const key = process.platform === 'linux' ? real : real.normalize('NFC').toLowerCase()
    if (!byReal.has(key)) byReal.set(key, full)
  }
  const targets = outermost([...byReal.keys()], path.sep).map((key) => byReal.get(key)!)
  for (const p of targets) await mustExist(p)
  let deleted = 0
  for (const p of targets) {
    haltIfStopped(stopped)
    await rm(p, { recursive: true })
    deleted++
  }
  return deleted
}

export async function readLocalText(
  guard: LocalGuard,
  file: string
): Promise<{ text: string; size: number; truncated: boolean }> {
  // 읽은 내용은 모델로 나간다: 비밀 이름과 링크는 내보내는 원본과 같이 거절한다
  const { full } = await guard.check(file, 'read')
  await mustExist(full)
  // O_NONBLOCK: FIFO를 읽기로 여는 open은 쓰는 쪽이 올 때까지 영원히 막혀 스레드를 잡는다. 종류는 연 핸들로 확인한다.
  const handle = await open(full, constants.O_RDONLY | constants.O_NONBLOCK)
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

/** 분류용: 이 경로가 폴더인가(링크는 따라가지 않는다). 없으면 거짓. */
export const localIsDirectory = async (p: string): Promise<boolean> =>
  (await statOrUndefined(p))?.isDirectory() === true
