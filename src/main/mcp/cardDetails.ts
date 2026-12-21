import { lstat, opendir } from 'fs/promises'
import path, { posix } from 'path'
import type { DeleteTarget, FileFact, OverwriteRow, Risk } from '@shared/types/agent'
import type { FtpFileEntry } from '@shared/types/ftp'
import { foldName, haltingLister, relayEnds, type AgentDeps } from './agentOps'
import { peekSession } from './agentTarget'

/** 승인 카드에 더하는 대상의 상태(builtin-agent B11). 게이트가 카드를 내기 전에 한 번 읽는다. */
export interface CardDetails {
  targets?: Array<DeleteTarget | null>
  overwrites?: OverwriteRow[]
}

/** 폴더 하나를 셀 때의 상한: 항목 수와 폴더 읽기 횟수. 넘으면 세던 값은 하한이다(`more`). */
export const MAX_ITEMS = 1000
export const MAX_LISTS = 25
/** 카드가 보이는 대상과 비교 줄의 수 */
const MAX_TARGETS = 50
const MAX_ROWS = 5

interface Child {
  name: string
  folder: boolean
  size: number
}
type Lister = ReturnType<typeof haltingLister>

const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const strings = (value: unknown): string[] => (Array.isArray(value) ? (value as string[]) : [])
const server = (value: unknown): number | string | undefined =>
  typeof value === 'number' || typeof value === 'string' ? value : undefined

/**
 * 폴더 안을 너비 우선으로 훑어 항목 수와 파일 크기의 합을 센다. 항목 `MAX_ITEMS`개나 폴더 읽기 `MAX_LISTS`번에서
 * 멈추고 `more`로 알린다. 읽지 못한 폴더도 센 값이 모자라므로 `more`다.
 */
async function measure(
  root: string,
  list: (dir: string, limit: number) => Promise<Child[]>,
  join: (dir: string, name: string) => string
): Promise<DeleteTarget> {
  let items = 0
  let size = 0
  let more = false
  const queue = [root]
  for (let lists = 0; queue.length > 0 && !more; lists++) {
    if (lists >= MAX_LISTS) break
    const dir = queue.shift()!
    const children = await list(dir, MAX_ITEMS - items + 1).catch(() => {
      more = true
      return [] as Child[]
    })
    for (const child of children) {
      if (items >= MAX_ITEMS) {
        more = true
        break
      }
      items++
      size += child.size
      if (child.folder) queue.push(join(dir, child.name))
    }
  }
  return { kind: 'folder', size, items, ...(more || queue.length > 0 ? { more: true } : {}) }
}

const remoteChildren =
  (lister: Lister) =>
  async (dir: string, limit: number): Promise<Child[]> =>
    (await lister.list(dir)).entries
      .filter((e) => e.name !== '.' && e.name !== '..')
      .slice(0, limit)
      .map((e) => ({
        name: e.name,
        folder: e.type === 'directory',
        size: e.type === 'file' ? e.size : 0
      }))

async function localChildren(dir: string, limit: number): Promise<Child[]> {
  const out: Child[] = []
  // 링크는 따라가지 않는다: Dirent는 링크를 폴더로 알리지 않는다
  for await (const e of await opendir(dir)) {
    const st = e.isDirectory()
      ? undefined
      : await lstat(path.join(dir, e.name)).catch(() => undefined)
    out.push({ name: e.name, folder: e.isDirectory(), size: st?.isFile() ? st.size : 0 })
    if (out.length >= limit) break
  }
  return out
}

const fact = (size: number, modifiedAt: string): FileFact => ({ size, modifiedAt })
const remoteFact = (e: FtpFileEntry | undefined): FileFact | null =>
  e && e.type !== 'directory' ? fact(e.size, e.modifiedAt) : null
async function localFact(p: string): Promise<FileFact | null> {
  const st = await lstat(p).catch(() => undefined)
  return st?.isFile() ? fact(st.size, st.mtime.toISOString()) : null
}

/** 폴더 목록을 한 번씩만 읽는 원격 조회. 철자(`fold`)를 가리지 않는 조회는 위험도 분류와 같은 비교다. */
function remoteLookup(
  lister: Lister
): (p: string, fold: boolean) => Promise<FtpFileEntry | undefined> {
  const listings = new Map<string, Promise<{ entries: FtpFileEntry[] }>>()
  return async (p, fold) => {
    const dir = posix.dirname(p)
    if (!listings.has(dir)) listings.set(dir, lister.list(dir))
    const name = posix.basename(p)
    const { entries } = await listings.get(dir)!.catch(() => ({ entries: [] as FtpFileEntry[] }))
    return entries.find((e) => (fold ? foldName(e.name) === foldName(name) : e.name === name))
  }
}

async function remoteTargets(
  deps: AgentDeps,
  paths: string[],
  serverRef?: number | string
): Promise<Array<DeleteTarget | null>> {
  const lister = haltingLister(deps, peekSession(deps, serverRef).manager)
  const find = remoteLookup(lister)
  return Promise.all(
    paths.map(async (p) => {
      const entry = await find(p, false)
      if (!entry) return null
      return entry.type === 'directory'
        ? measure(p, remoteChildren(lister), posix.join)
        : { kind: 'file' as const, size: entry.type === 'file' ? entry.size : 0 }
    })
  )
}

async function localTargets(paths: string[]): Promise<Array<DeleteTarget | null>> {
  return Promise.all(
    paths.map(async (p) => {
      const st = await lstat(p).catch(() => undefined)
      if (!st) return null
      return st.isDirectory()
        ? measure(p, localChildren, path.join)
        : { kind: 'file' as const, size: st.size }
    })
  )
}

/** 있는 대상이 있는 줄만 남긴다(비교할 것이 없으면 카드에 싣지 않는다) */
const rowsOf = (rows: OverwriteRow[]): OverwriteRow[] | undefined => {
  const kept = rows.filter((r) => r.existing !== null).slice(0, MAX_ROWS)
  return kept.length > 0 ? kept : undefined
}

async function uploadRows(deps: AgentDeps, args: Record<string, unknown>): Promise<OverwriteRow[]> {
  const find = remoteLookup(haltingLister(deps, peekSession(deps, server(args.server)).manager))
  const rows: OverwriteRow[] = []
  for (const local of strings(args.localPaths).slice(0, MAX_TARGETS)) {
    const name = path.basename(local)
    const existing = remoteFact(await find(posix.join(str(args.remoteDir), name), true))
    if (existing) rows.push({ name, existing, incoming: await localFact(local) })
  }
  return rows
}

async function relayRows(deps: AgentDeps, args: Record<string, unknown>): Promise<OverwriteRow[]> {
  const { src, dst } = relayEnds(deps, server(args.sourceServer) ?? '', server(args.server), false)
  const findSrc = remoteLookup(haltingLister(deps, src.manager))
  const findDst = remoteLookup(haltingLister(deps, dst.manager))
  const rows: OverwriteRow[] = []
  for (const from of strings(args.remotePaths).slice(0, MAX_TARGETS)) {
    const name = posix.basename(from)
    const existing = remoteFact(await findDst(posix.join(str(args.destDir), name), true))
    if (existing) rows.push({ name, existing, incoming: remoteFact(await findSrc(from, false)) })
  }
  return rows
}

/**
 * 승인 카드에 더할 대상의 상태: 삭제는 대상별 종류와 폴더의 항목 수·크기, 덮어쓰기는 있는 대상과 새 원본의 크기·수정
 * 시각. 읽기만 하며 마지막 사용 연결을 바꾸지 않는다. 호출자가 도구 입력 스키마로 검증한 인자만 넘긴다. 실패하면
 * 던지므로 호출자(게이트)는 상세 없이 카드를 낸다.
 */
export async function inspectCall(
  tool: string,
  args: Record<string, unknown>,
  risk: Risk,
  deps: AgentDeps
): Promise<CardDetails | undefined> {
  const paths = strings(args.paths).slice(0, MAX_TARGETS)
  if (tool === 'delete') return { targets: await remoteTargets(deps, paths, server(args.server)) }
  if (tool === 'local_delete') return { targets: await localTargets(paths) }
  if (risk !== 'overwrite') return undefined
  let rows: OverwriteRow[] = []
  if (tool === 'upload') rows = await uploadRows(deps, args)
  else if (tool === 'copy_between_servers') rows = await relayRows(deps, args)
  else if (tool === 'rename') {
    const find = remoteLookup(haltingLister(deps, peekSession(deps, server(args.server)).manager))
    const to = str(args.to)
    rows = [
      {
        name: posix.basename(to),
        existing: remoteFact(await find(to, true)),
        incoming: remoteFact(await find(str(args.from), false))
      }
    ]
  } else if (tool === 'local_rename' || tool === 'local_copy') {
    rows = [
      {
        name: path.basename(str(args.to)),
        existing: await localFact(str(args.to)),
        incoming: await localFact(str(args.from))
      }
    ]
  }
  const overwrites = rowsOf(rows)
  return overwrites && { overwrites }
}
