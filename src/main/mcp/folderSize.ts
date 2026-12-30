import { lstat, readdir } from 'fs/promises'
import path, { posix } from 'path'
import { AgentError, haltingLister, MAX_SEARCH_DIRS, type AgentDeps } from './agentOps'
import { targetSession } from './agentTarget'
import type { LocalGuard } from './localPolicy'

/** 폴더 크기 도구의 상한(agent-experience E1). 외부 에이전트의 60초 도구 제한보다 짧게 둔다. */
const MAX_LOCAL_DIRS = 20_000
const TIME_LIMIT_MS = 40_000
const TOP_CHILDREN = 20
const TOP_FILES = 10

interface Child {
  name: string
  type: string
  size: number
}

/** 화면(`formatBytes`)과 같은 1024 단위. 모델이 바이트를 직접 환산하다 틀리지 않게 함께 준다. */
export function humanSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let n = bytes
  for (; n >= 1024 && i < units.length - 1; i++) n /= 1024
  return `${Math.round(n * 10) / 10} ${units[i]}`
}

/**
 * 폴더 아래를 너비 우선으로 훑어 크기를 더한다. 링크는 따라가지 않는다(폴더로 알리지 않고 0바이트다). 시작 폴더를
 * 읽지 못하면 던지고, 안쪽 폴더를 읽지 못하면 센다.
 */
async function sumFolder(
  root: string,
  list: (dir: string) => Promise<Child[]>,
  join: (dir: string, name: string) => string,
  maxDirs: number,
  timeMs: number
): Promise<Record<string, unknown>> {
  const until = Date.now() + timeMs
  const children: Array<{ name: string; type: string; bytes: number }> = []
  let largest: Array<{ path: string; bytes: number }> = []
  // `top`은 이 폴더가 속한 바로 아래 항목이다(시작 폴더에는 없다)
  const dirs: Array<{ dir: string; top?: (typeof children)[number] }> = [{ dir: root }]
  let [totalBytes, files, folders, unreadable, at] = [0, 0, 0, 0, 0]
  for (; at < dirs.length && at < maxDirs && (at === 0 || Date.now() < until); at++) {
    const { dir, top } = dirs[at]
    let entries: Child[]
    try {
      entries = await list(dir)
    } catch (err) {
      if (at === 0 || err instanceof AgentError) throw err
      unreadable++
      continue
    }
    for (const { name, type, size } of entries) {
      const bytes = type === 'file' ? size : 0
      const child = top ?? { name, type, bytes: 0 }
      if (!top) children.push(child)
      child.bytes += bytes
      totalBytes += bytes
      if (type === 'directory') {
        folders++
        dirs.push({ dir: join(dir, name), top: child })
      } else if (type === 'file') {
        files++
        if (largest.length < TOP_FILES || bytes > largest[largest.length - 1].bytes)
          largest = [...largest, { path: join(dir, name), bytes }]
            .sort((a, b) => b.bytes - a.bytes)
            .slice(0, TOP_FILES)
      }
    }
  }
  const sized = <T extends { bytes: number }>(item: T): T & { size: string } => ({
    ...item,
    size: humanSize(item.bytes)
  })
  return {
    path: root,
    totalBytes,
    totalSize: humanSize(totalBytes),
    files,
    folders,
    children: children
      .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
      .slice(0, TOP_CHILDREN)
      .map(sized),
    childrenTotal: children.length,
    largestFiles: largest.map(sized),
    limitReached: at < dirs.length,
    unreadable
  }
}

export async function remoteFolderSize(
  deps: AgentDeps,
  root: string,
  server?: number | string,
  timeMs = TIME_LIMIT_MS
): Promise<Record<string, unknown>> {
  const lister = haltingLister(deps, targetSession(deps, server).manager)
  const list = async (dir: string): Promise<Child[]> =>
    (await lister.list(dir)).entries.filter((e) => e.name !== '.' && e.name !== '..')
  return sumFolder(root, list, posix.join, MAX_SEARCH_DIRS, timeMs)
}

/** 보호 구역에 드는 항목은 세지 않고 수만 알린다(E2: 목록 도구도 그 이름을 숨긴다). */
export async function localFolderSize(
  guard: LocalGuard,
  dir: string,
  stopped?: () => boolean,
  timeMs = TIME_LIMIT_MS
): Promise<Record<string, unknown>> {
  const { full, real } = await guard.check(dir, 'plain')
  const st = await lstat(real).catch(() => undefined)
  if (!st) throw new AgentError('NOT_FOUND', `Not found: ${dir}`)
  if (!st.isDirectory()) throw new AgentError('INVALID_PATH', `${dir} is not a folder.`)
  let protectedSkipped = 0
  const list = async (folder: string): Promise<Child[]> => {
    if (stopped?.()) throw new AgentError('STOPPED_BY_USER', 'The user stopped this call.')
    // 링크를 따라가지 않으므로 시작 폴더만 실제 위치로 바꾸면 그 아래는 이름을 이어 붙인 것과 같다
    const realFolder = path.join(real, path.relative(full, folder))
    const found = await Promise.all(
      (await readdir(folder, { withFileTypes: true })).map(async (d): Promise<Child | null> => {
        if (await guard.zone(path.join(realFolder, d.name))) {
          protectedSkipped++
          return null
        }
        if (d.isDirectory()) return { name: d.name, type: 'directory', size: 0 }
        if (!d.isFile()) return { name: d.name, type: 'symbolic-link', size: 0 }
        const file = await lstat(path.join(folder, d.name)).catch(() => undefined)
        return { name: d.name, type: 'file', size: file?.size ?? 0 }
      })
    )
    return found.filter((c) => c !== null)
  }
  const sum = await sumFolder(full, list, path.join, MAX_LOCAL_DIRS, timeMs)
  return { ...sum, protectedSkipped }
}
