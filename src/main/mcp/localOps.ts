import type { Stats } from 'fs'
import { cp, lstat, mkdir, open, readdir, rename, rm } from 'fs/promises'
import { homedir } from 'os'
import path from 'path'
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

export async function listLocal(
  dir: string,
  nameContains: string,
  limit: number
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
  if (st && !st.isDirectory()) {
    throw new AgentError('TARGET_EXISTS', `${dir} already exists as a file.`)
  }
  await mkdir(dir, { recursive: true })
}

/**
 * 이름 변경·이동. 대상이 있으면 TARGET_EXISTS다. shortcut: 확인과 rename 사이에 생긴 파일은 막지 못하고 다른
 * 드라이브로의 이동(EXDEV)은 지원하지 않는다. 필요해지면 복사 후 삭제로 바꾼다.
 */
export async function renameLocal(from: string, to: string): Promise<void> {
  await mustExist(from)
  await mustBeFree(to, 'rename')
  await rename(from, to)
}

/** 파일·폴더(재귀) 복사. 대상이 있으면 TARGET_EXISTS이고, 덮어쓰지도 합치지도 않는다. */
export async function copyLocal(from: string, to: string): Promise<void> {
  await mustExist(from)
  await mustBeFree(to, 'copy')
  await cp(from, to, { recursive: true, errorOnExist: true, force: false })
}

/**
 * 영구 삭제. 모든 경로가 있는지 먼저 확인하고 하나라도 없으면 아무것도 지우지 않는다. 드라이브 루트와 홈 폴더는
 * 설정과 무관하게 거절한다. 중지된 호출은 다음 항목을 지우지 않는다.
 */
export async function deleteLocal(paths: string[], stopped?: () => boolean): Promise<number> {
  const home = path.resolve(homedir())
  const refused = paths.find((p) => {
    const full = path.resolve(p)
    return full === path.parse(full).root || full === home
  })
  if (refused) {
    throw new AgentError(
      'INVALID_PATH',
      `Refusing to delete ${refused}: it is a drive root or the home folder.`
    )
  }
  for (const p of paths) await mustExist(p)
  let deleted = 0
  for (const p of paths) {
    if (stopped?.()) throw new AgentError('STOPPED_BY_USER', 'The user stopped this call.')
    await rm(p, { recursive: true })
    deleted++
  }
  return deleted
}

export async function readLocalText(
  file: string
): Promise<{ text: string; size: number; truncated: boolean }> {
  const st = await mustExist(file)
  if (!st.isFile()) throw new AgentError('INVALID_PATH', `${file} is not a file.`)
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(Math.min(st.size, TEXT_READ_MAX_BYTES))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return decodeText(buffer.subarray(0, bytesRead), st.size)
  } finally {
    await handle.close()
  }
}
