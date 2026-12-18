import { mkdirSync } from 'fs'
import { posix } from 'path'
import type Database from 'better-sqlite3'
import { connKey, type ConnKey } from '@shared/connKey'
import type { AgentSessionEvent } from '@shared/types/mcp'
import type {
  FtpConnectPayload,
  FtpConnectionState,
  FtpFileEntry,
  FtpServer
} from '@shared/types/ftp'
import { getRecentPaths, KEEP_PASSWORD, listServers, recordConnection } from '../db/servers'
import type { PasswordVault } from '../db/passwordVault'
import type { ConnectResult } from '../ftp/ConnectionRegistry'
import type { FtpConnectionManager } from '../ftp/FtpConnectionManager'
import type { FtpFileOperations } from '../ftp/FtpFileOperations'
import type { LocalFileSystem } from '../local/LocalFileSystem'
import type { OperationManager } from '../operation/OperationManager'
import type { TransferHub } from '../transfer/TransferHub'
import type { TransferQueue } from '../transfer/TransferQueue'
import { targetSession } from './agentTarget'
import {
  findRemote,
  outermost,
  planDownload,
  planRelay,
  planUpload,
  resolvePlan,
  type PlanDeps,
  type TransferPlan
} from '../transfer/folderPlan'

export type { TransferPlan }

/** 도구가 쓰는 연결 하나(FtpSession의 일부) */
export interface AgentSession {
  key: ConnKey
  manager: Pick<FtpConnectionManager, 'list'>
  fileOps: Pick<
    FtpFileOperations,
    'mkdir' | 'rename' | 'deleteFile' | 'deleteDirectory' | 'readFile' | 'chmod'
  >
  queue: Pick<TransferQueue, 'enqueueBatch'>
}

/** 앱의 연결들(ConnectionRegistry의 일부) */
export interface AgentConnections {
  connect(payload: FtpConnectPayload): Promise<ConnectResult>
  disconnect(key: ConnKey): Promise<void>
  get(key: ConnKey): AgentSession | undefined
  connectedKeys(): ConnKey[]
  states(): FtpConnectionState[]
}

/** 에이전트 도구가 쓰는 앱 서비스. GUI와 같은 인스턴스이고, 테스트는 가짜를 넣는다. */
export interface AgentDeps {
  db: Database.Database
  connections: AgentConnections
  /** 모든 연결의 전송 목록 */
  transfers: Pick<TransferHub, 'getAll' | 'cancelMany' | 'retry' | 'enqueueRelay'>
  /**
   * 에이전트가 마지막으로 연결·사용한 연결(multi-connection MC18 ②). 앱에 하나이고 에이전트를 구별하지
   * 않는다. `connect` 성공과 `server` 인자로 고른 도구 호출이 정하고, 그 연결의 `disconnect`가 비운다.
   */
  target: { last?: ConnKey }
  operations: Pick<OperationManager, 'create' | 'progress' | 'complete' | 'fail' | 'getAll'> &
    Pick<OperationManager, 'isCancelled' | 'markCancelled' | 'requestCancel'>
  localFs: Pick<LocalFileSystem, 'collectFiles'>
  /** 저장된 비밀번호는 연결할 때만 main 안에서 푼다(saved-password-encryption E13) */
  passwords: Pick<PasswordVault, 'reveal'>
  /** 에이전트가 연결·해제했다(`agent:session`). GUI가 그 서버와 폴더를 따라간다(K5). */
  onSession(event: AgentSessionEvent): void
  /** 로컬 파일 이름 규칙(toLocalFileName). 기본은 process.platform */
  platform?: string
  /**
   * 사용자가 이 호출을 중지했다(agent-activity A7). 중지된 호출은 목록 읽기·서버 명령·로컬 폴더 만들기·큐 넣기를
   * 더 하지 않는다. 호출마다 MCP 감싸개가 넣는다.
   */
  stopped?(): boolean
}

/** 에이전트가 고칠 수 있는 실패(NOT_CONNECTED, NOT_FOUND, TARGET_EXISTS, INVALID_PATH, BUSY). */
export class AgentError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

/** 중지된 호출(A7)을 다음 명령 전에 끝낸다. 에이전트는 이미 STOPPED_BY_USER를 받았다. */
function haltIfStopped(deps: AgentDeps): void {
  if (deps.stopped?.()) throw new AgentError('STOPPED_BY_USER', 'The user stopped this call.')
}

/** 중지된 호출은 남은 폴더를 더 읽지 않는다(A7). 메인 연결을 GUI 탐색에 돌려준다. */
export function haltingLister(
  deps: AgentDeps,
  manager: AgentSession['manager']
): Pick<PlanDeps, 'list'> {
  return {
    list: async (dir) => {
      haltIfStopped(deps)
      return manager.list(dir)
    }
  }
}

// --- 저장된 서버와 연결 ---

/** 비밀번호 없이 필드를 하나씩 옮긴다. 행을 펼쳐(...) 복사하면 다른 필드가 따라 나간다. */
export function serverSummary(s: FtpServer): Record<string, unknown> {
  return { id: s.id, name: s.name, host: s.host, port: s.port, user: s.username, secure: s.secure }
}

/** id, 별칭, 호스트·`host:port` 순으로 찾는다(대소문자 무시). 숫자 문자열은 id로도 본다. */
export function resolveServer(db: Database.Database, ref: number | string): FtpServer {
  const servers = listServers(db)
  const q = String(ref).trim().toLowerCase()
  const rules: Array<(s: FtpServer) => boolean> =
    typeof ref === 'number'
      ? [(s) => s.id === ref]
      : [
          (s) => s.name.toLowerCase() === q,
          (s) => s.host.toLowerCase() === q || `${s.host}:${s.port}`.toLowerCase() === q,
          (s) => /^\d+$/.test(q) && s.id === Number(q)
        ]
  const matches = rules.map((rule) => servers.filter(rule)).find((m) => m.length > 0) ?? []
  if (matches.length === 1) return matches[0]
  const saved = servers.map((s) => `${s.name || s.host} (id ${s.id}, ${s.host}:${s.port})`)
  const what =
    matches.length > 1
      ? `${JSON.stringify(ref)} matches ${matches.length} saved servers; use the id.`
      : `No saved server matches ${JSON.stringify(ref)}.`
  throw new AgentError('NOT_FOUND', `${what} Saved servers: ${saved.join(', ') || 'none'}.`)
}

/**
 * 연결을 끊으면 그 연결의 전송·파일 작업이 끊긴다(K4). 그 연결이 받는 쪽(`server`)이거나 보내는 쪽
 * (`sourceServer`)인 대기·진행 전송, 그 연결의 파일 작업만 본다(multi-connection MC20).
 */
function refuseIfBusy(deps: AgentDeps, key: ConnKey, action: string): void {
  const running = (s: string): boolean => s === 'pending' || s === 'active'
  if (
    deps.transfers
      .getAll()
      .some((job) => running(job.status) && (job.server === key || job.sourceServer === key)) ||
    deps.operations.getAll().some((op) => running(op.status) && op.server === key)
  ) {
    throw new AgentError(
      'BUSY',
      `Transfers or file operations are still running. Wait for them to finish before ${action}.`
    )
  }
}

/**
 * GUI 연결 흐름처럼 저장된 서버에 연결하고 폴더(없으면 마지막으로 연 폴더, 열 수 없으면 `/`)를 연다.
 * 저장된 비밀번호는 main 안에서만 풀고, 그 행의 주소·계정으로만 보낸다. 연결을 더할 뿐 다른 연결은
 * 건드리지 않고, 이미 연결된 서버에는 다시 로그인하지 않는다(MC19: 로그인은 그 연결의 전송·썸네일을
 * 비운다). 그 연결이 마지막 사용 연결이 된다.
 */
export async function connectSaved(
  deps: AgentDeps,
  ref: number | string,
  requested?: string
): Promise<{ server: FtpServer; path: string }> {
  const server = resolveServer(deps.db, ref)
  const { id, name, host, port, secure, maxTransfers } = server
  const user = server.username || 'anonymous'
  const key = connKey(host, port, user)
  if (!deps.connections.connectedKeys().includes(key)) {
    const password = (await deps.passwords.reveal(id!)) || 'anonymous@'
    haltIfStopped(deps)
    const payload = { id, name, host, port, user, password, secure, maxTransfers }
    const result = await deps.connections.connect(payload)
    if (!result.success) {
      throw new Error(
        result.cancelled ? 'Connection cancelled' : (result.error ?? 'Connection failed')
      )
    }
    try {
      // 저장된 비밀번호로 연결했으므로 그대로 두고 연결 시각만 찍는다
      recordConnection(deps.db, payload, KEEP_PASSWORD)
    } catch (err) {
      console.warn('[agent] Failed to persist server info:', err)
    }
  }
  // 로그인 중에 중지됐으면 연결만 남기고 폴더를 열거나 GUI를 옮기거나 대상을 바꾸지 않는다(A7)
  haltIfStopped(deps)
  const lister = haltingLister(deps, deps.connections.get(key)!.manager)
  let opened = requested ?? getRecentPaths(deps.db, key)[0]?.path ?? '/'
  try {
    await lister.list(opened)
  } catch (err) {
    if (opened === '/' || err instanceof AgentError) throw err
    await lister.list((opened = '/'))
  }
  haltIfStopped(deps)
  deps.target.last = key
  deps.onSession({
    server: key,
    status: 'connected',
    serverId: id,
    host,
    port,
    user,
    path: opened
  })
  return { server, path: opened }
}

/** 대상 연결(MC18) 하나만 끊는다. 그것이 마지막 사용 연결이면 비운다. */
export async function disconnect(deps: AgentDeps, ref?: number | string): Promise<void> {
  const { key } = targetSession(deps, ref)
  refuseIfBusy(deps, key, 'disconnecting')
  await deps.connections.disconnect(key)
  if (deps.target.last === key) deps.target.last = undefined
  deps.onSession({ server: key, status: 'disconnected' })
}

// --- 원격 파일 (`server`: 대상 연결, MC18) ---

export async function createDirectory(
  deps: AgentDeps,
  dir: string,
  server?: number | string
): Promise<void> {
  const { manager, fileOps } = targetSession(deps, server)
  await fileOps.mkdir(dir, () => deps.stopped?.() === true)
  // ensureRemoteDir는 MKD의 음수 응답을 "이미 있음"으로 보고 삼킨다. 정말 폴더가 있는지 확인한다.
  haltIfStopped(deps)
  const [made] = await findRemote(manager, [dir], false).catch(() => [])
  if (!made) throw new Error(`The server did not create ${dir}. Check that you may write there.`)
  if (made.entry.type !== 'directory') {
    throw new AgentError('TARGET_EXISTS', `${dir} already exists on the server as a file.`)
  }
}

/** 많은 서버가 RNTO로 대상을 덮어쓴다. RNFR을 보내기 전에 대상이 없는지 확인한다(K4). */
export async function renameRemote(
  deps: AgentDeps,
  from: string,
  to: string,
  server?: number | string
): Promise<void> {
  const { manager, fileOps } = targetSession(deps, server)
  if ((await findRemote(haltingLister(deps, manager), [to], false)).length > 0) {
    throw new AgentError(
      'TARGET_EXISTS',
      `${to} already exists on the server; rename never overwrites.`
    )
  }
  haltIfStopped(deps)
  await fileOps.rename(from, to)
}

/**
 * 원격 파일·폴더를 OperationManager 작업으로 지우고(파일 작업 패널에 보인다) 작업 id를 바로 돌려준다.
 * 대상이 하나라도 없으면 아무것도 지우지 않는다. 진행률·취소는 ftp:deleteBatch와 같다.
 */
export async function startDelete(
  deps: AgentDeps,
  paths: string[],
  server?: number | string
): Promise<string> {
  if (paths.includes('/'))
    throw new AgentError('INVALID_PATH', 'Refusing to delete the root folder.')
  const { key, manager, fileOps } = targetSession(deps, server)
  const targets = await findRemote(haltingLister(deps, manager), outermost(paths))
  haltIfStopped(deps)
  const { operations: ops } = deps
  const itemName = targets.length === 1 ? posix.basename(targets[0].remotePath) : undefined
  const { id } = ops.create(
    'delete',
    { itemCount: targets.length, itemName, server: key },
    'files',
    targets.length
  )
  const cancelled = (): boolean => ops.isCancelled(id) || deps.stopped?.() === true
  void (async () => {
    let done = 0
    try {
      for (const [i, { remotePath: p, entry }] of targets.entries()) {
        if (cancelled()) return ops.markCancelled(id)
        const rest = targets.length - i - 1
        if (entry.type === 'directory') {
          let removed = 0
          await fileOps.deleteDirectory(
            p,
            (n, total, item) => {
              removed = n
              ops.progress(id, done + n, posix.basename(item), done + total + rest)
            },
            // 폴더 하나를 지우는 동안에도 중지(agent-activity A5)가 멈추게 한다
            cancelled
          )
          done += removed
        } else {
          await fileOps.deleteFile(p)
          done++
        }
        ops.progress(id, done, posix.basename(p), done + rest)
      }
      if (cancelled()) return ops.markCancelled(id)
      ops.complete(id)
    } catch (err) {
      ops.fail(id, err instanceof Error ? err.message : String(err))
    }
  })()
  return id
}

// --- 전송 ---

const planDeps = (deps: AgentDeps, session: AgentSession): PlanDeps => ({
  ...haltingLister(deps, session.manager),
  collectFiles: async (dir) => {
    haltIfStopped(deps)
    return deps.localFs.collectFiles(dir)
  },
  platform: deps.platform ?? process.platform
})

/**
 * 원격 파일·폴더(재귀)를 로컬 폴더(없으면 만든다)로 받는다. 이름은 toLocalFileName으로 고치고, 이미 있는
 * 로컬 파일은 건너뛰며 같은 이름의 로컬 폴더에는 합쳐 받는다. 큐는 배타적 생성('wx')으로 열어, 그사이 그
 * 경로에 생긴 파일(다른 다운로드가 만든 것 포함)도 덮거나 지우지 않는다(K4).
 */
export async function download(
  deps: AgentDeps,
  remotePaths: string[],
  localDir: string,
  server?: number | string
): Promise<{ ids: string[]; plan: TransferPlan }> {
  const session = targetSession(deps, server)
  const planned = await planDownload(planDeps(deps, session), remotePaths, localDir)
  const plan: TransferPlan = { ...resolvePlan(planned, () => 'skip'), dirs: planned.dirs }
  haltIfStopped(deps)
  for (const dir of plan.dirs) mkdirSync(dir, { recursive: true })
  const options = { exclusive: true }
  const ids = session.queue.enqueueBatch(
    'download',
    plan.items,
    plan.dirs.length > 0,
    undefined,
    options
  )
  return { ids, plan }
}

/**
 * 로컬 파일·폴더(재귀)를 원격 폴더로 올린다. drag-and-drop 업로드처럼 펼치고 사이 폴더는 큐가 만든다.
 * 원격에 있는 파일은 `overwrite`가 아니면 건너뛴다.
 */
export async function upload(
  deps: AgentDeps,
  localPaths: string[],
  remoteDir: string,
  overwrite: boolean,
  server?: number | string
): Promise<{ ids: string[]; plan: TransferPlan }> {
  const session = targetSession(deps, server)
  const planned = await planUpload(planDeps(deps, session), localPaths, remoteDir)
  const decision = overwrite ? 'overwrite' : 'skip'
  const plan: TransferPlan = { ...resolvePlan(planned, () => decision), dirs: planned.dirs }
  haltIfStopped(deps)
  const ids = session.queue.enqueueBatch('upload', plan.items, plan.dirs.length > 0, plan.dirs)
  return { ids, plan }
}

/** 업로드가 `overwrite`로 원격에 이미 있는 파일을 실제로 바꾸는가(위험도 분류용, 큐에 넣지 않는다) */
export async function uploadWouldOverwrite(
  deps: AgentDeps,
  localPaths: string[],
  remoteDir: string,
  server?: number | string
): Promise<boolean> {
  const planned = await planUpload(
    planDeps(deps, targetSession(deps, server)),
    localPaths,
    remoteDir
  )
  return planned.conflicts.length > 0
}

/** 서버 간 복사가 받는 쪽에 이미 있는 파일을 바꾸는가(위험도 분류용) */
export async function relayWouldOverwrite(
  deps: AgentDeps,
  remotePaths: string[],
  sourceServer: number | string | undefined,
  destDir: string,
  server?: number | string
): Promise<boolean> {
  const src = targetSession(deps, sourceServer)
  const dst = targetSession(deps, server)
  const planned = await planRelay(
    haltingLister(deps, src.manager),
    haltingLister(deps, dst.manager),
    remotePaths,
    destDir
  )
  return planned.conflicts.length > 0
}

/** 그 경로가 원격에 있는가(위험도 분류용) */
export async function remoteExists(
  deps: AgentDeps,
  remotePath: string,
  server?: number | string
): Promise<boolean> {
  const { manager } = targetSession(deps, server)
  return (await findRemote(haltingLister(deps, manager), [remotePath], false)).length > 0
}

/**
 * 원격 파일 A를 다른 연결 B의 폴더로 서버 간 전송한다(RelayLane, 로컬 디스크를 거치지 않는다). 받는 쪽에 있는
 * 파일은 `overwrite`가 아니면 건너뛴다. 같은 서버는 rename으로 옮기게 한다.
 */
export async function copyBetweenServers(
  deps: AgentDeps,
  remotePaths: string[],
  sourceServer: number | string,
  destDir: string,
  overwrite: boolean,
  server?: number | string
): Promise<{ ids: string[]; plan: TransferPlan }> {
  const src = targetSession(deps, sourceServer)
  const dst = targetSession(deps, server)
  if (src.key === dst.key) {
    throw new AgentError(
      'INVALID_PATH',
      'Source and destination are the same server: use rename to move within one server.'
    )
  }
  const planned = await planRelay(
    haltingLister(deps, src.manager),
    haltingLister(deps, dst.manager),
    remotePaths,
    destDir
  )
  const plan: TransferPlan = {
    ...resolvePlan(planned, () => (overwrite ? 'overwrite' : 'skip')),
    dirs: planned.dirs
  }
  haltIfStopped(deps)
  // 계획 항목의 localPath 자리에 보내는 쪽 경로가 있다(transfer:send의 relay와 같다)
  const items = plan.items.map(({ localPath, remotePath, fileName, totalBytes }) => ({
    sourcePath: localPath,
    remotePath,
    fileName,
    totalBytes
  }))
  const ids =
    items.length > 0 ? deps.transfers.enqueueRelay(src.key, dst.key, items, plan.dirs) : []
  return { ids, plan }
}

// --- 텍스트 읽기와 검색 ---

/** `read_text_file`·`local_read_text_file`이 돌려주는 글자 바이트 수(256 KiB). 넘으면 잘라서 `truncated`로 알린다. */
export const TEXT_READ_MAX_BYTES = 256 * 1024

/**
 * 원격 파일을 한 번에 받아 읽는 상한(4 MiB). shortcut: 상한을 넘는 원격 파일은 앞부분만 읽지 않고 거절한다
 * (메인 연결로 받다 끊으면 연결이 어긋날 수 있다), 앞부분만 읽어야 하는 요구가 생기면 REST로 구간을 받는다.
 */
export const REMOTE_READ_MAX_BYTES = 4 * 1024 * 1024

/** 검색이 훑는 폴더 수의 상한. 넘으면 `limitReached`로 알린다. */
export const MAX_SEARCH_DIRS = 500

/** 읽은 바이트를 글자로 바꾼다. 앞부분에 NUL이 있으면 이진 파일이다. 상한을 넘는 만큼은 잘라 `truncated`로 알린다. */
export function decodeText(
  data: Buffer,
  size: number
): { text: string; size: number; truncated: boolean } {
  if (data.subarray(0, 8000).includes(0)) {
    throw new AgentError(
      'NOT_TEXT',
      'This looks like a binary file, not text. Download it instead of reading it.'
    )
  }
  const truncated = data.length > TEXT_READ_MAX_BYTES || size > data.length
  return { text: data.subarray(0, TEXT_READ_MAX_BYTES).toString('utf8'), size, truncated }
}

export async function readRemoteText(
  deps: AgentDeps,
  path: string,
  server?: number | string
): Promise<{ text: string; size: number; truncated: boolean }> {
  const { manager, fileOps } = targetSession(deps, server)
  const [found] = await findRemote(haltingLister(deps, manager), [path])
  if (found.entry.type !== 'file') {
    throw new AgentError('INVALID_PATH', `${path} is not a file. Use list_directory for folders.`)
  }
  const { size } = found.entry
  if (size > REMOTE_READ_MAX_BYTES) {
    throw new AgentError(
      'TOO_LARGE',
      `${path} is ${size} bytes, more than the ${REMOTE_READ_MAX_BYTES} bytes this tool reads.`
    )
  }
  haltIfStopped(deps)
  return decodeText(await fileOps.readFile(path, REMOTE_READ_MAX_BYTES), size)
}

/**
 * 폴더 아래를 너비 우선으로 훑어 `accept`에 맞는 항목을 찾는다(깊이 `maxDepth`, 폴더 `MAX_SEARCH_DIRS`개, 결과
 * `limit`개까지). 심볼릭 링크는 따라가지 않는다. 시작 폴더를 읽지 못하면 오류, 안쪽 폴더를 읽지 못하면 세어서
 * 알린다. 중지된 호출은 다음 폴더를 읽지 않는다.
 */
export async function searchRemote(
  deps: AgentDeps,
  root: string,
  accept: (entry: FtpFileEntry) => boolean,
  maxDepth: number,
  limit: number,
  server?: number | string
): Promise<{
  matches: Array<{ path: string; type: string; size: number; modifiedAt: string }>
  limitReached: boolean
  unreadable: number
}> {
  const lister = haltingLister(deps, targetSession(deps, server).manager)
  const matches: Array<{ path: string; type: string; size: number; modifiedAt: string }> = []
  const queue: Array<[dir: string, depth: number]> = [[root, 0]]
  let scanned = 0
  let unreadable = 0
  let limitReached = false
  for (let next = queue.shift(); next && !limitReached; next = queue.shift()) {
    const [dir, depth] = next
    if (++scanned > MAX_SEARCH_DIRS) break
    let entries: FtpFileEntry[]
    try {
      entries = (await lister.list(dir)).entries
    } catch (err) {
      if (dir === root || err instanceof AgentError) throw err
      unreadable++
      continue
    }
    for (const entry of entries) {
      if (entry.name === '.' || entry.name === '..') continue
      const path = posix.join(dir, entry.name)
      if (accept(entry)) {
        if (matches.length >= limit) {
          limitReached = true
          break
        }
        const { type, size, modifiedAt } = entry
        matches.push({ path, type, size, modifiedAt })
      }
      if (entry.type === 'directory' && depth < maxDepth) queue.push([path, depth + 1])
    }
  }
  return { matches, limitReached: limitReached || scanned > MAX_SEARCH_DIRS, unreadable }
}

export async function chmodRemote(
  deps: AgentDeps,
  path: string,
  mode: string,
  server?: number | string
): Promise<void> {
  const { manager, fileOps } = targetSession(deps, server)
  await findRemote(haltingLister(deps, manager), [path])
  haltIfStopped(deps)
  await fileOps.chmod(path, mode)
}

// --- 작업 취소·재시도 ---

/** 전송 id, 전송 묶음 id 또는 파일 작업 id가 가리키는 전송과 작업. 아무것도 가리키지 않는 id는 `unknown`이다. */
function jobsOf(
  deps: AgentDeps,
  ids: string[]
): {
  transfers: ReturnType<AgentDeps['transfers']['getAll']>
  operations: string[]
  unknown: string[]
} {
  const all = deps.transfers.getAll()
  const operationIds = new Set(deps.operations.getAll().map((op) => op.id))
  const picked = new Map<string, (typeof all)[number]>()
  const operations: string[] = []
  const unknown: string[] = []
  for (const id of ids) {
    const hit = all.filter((job) => job.id === id || job.batchId === id)
    hit.forEach((job) => picked.set(job.id, job))
    if (operationIds.has(id)) operations.push(id)
    else if (hit.length === 0) unknown.push(id)
  }
  return { transfers: [...picked.values()], operations, unknown }
}

/** 대기·진행 중인 전송과 파일 작업을 취소한다. 끝난 것과 모르는 id는 건드리지 않는다. */
export function cancelJobs(
  deps: AgentDeps,
  ids: string[]
): { cancelled: string[]; unknown: string[] } {
  const { transfers, operations, unknown } = jobsOf(deps, ids)
  const running = (status: string): boolean => status === 'pending' || status === 'active'
  const live = transfers.filter((job) => running(job.status)).map((job) => job.id)
  const liveOps = deps.operations
    .getAll()
    .filter((op) => operations.includes(op.id) && running(op.status))
    .map((op) => op.id)
  if (live.length > 0) deps.transfers.cancelMany(live)
  for (const id of liveOps) deps.operations.requestCancel(id)
  return { cancelled: [...live, ...liveOps], unknown }
}

/** 실패하거나 취소된 전송만 다시 시도한다(파일 작업은 다시 시도하지 않는다). */
export function retryJobs(
  deps: AgentDeps,
  ids: string[]
): { retried: string[]; skipped: string[]; unknown: string[] } {
  const { transfers, unknown } = jobsOf(deps, ids)
  const retryable = (status: string): boolean => status === 'failed' || status === 'cancelled'
  const retried = transfers.filter((job) => retryable(job.status)).map((job) => job.id)
  // retry가 상태를 바꾸므로 건너뛴 것을 먼저 가려 둔다
  const skipped = transfers.filter((job) => !retryable(job.status)).map((job) => job.id)
  if (retried.length > 0) deps.transfers.retry(retried)
  return { retried, skipped, unknown }
}
