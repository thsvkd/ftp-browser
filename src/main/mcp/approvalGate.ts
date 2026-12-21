import { randomUUID } from 'crypto'
import { homedir } from 'os'
import path from 'path'
import type Database from 'better-sqlite3'
import { connKey } from '@shared/connKey'
import { escapeUnsafe } from '@shared/escapeUnsafe'
import { AgentError, foldName, relayEnds, resolveServer, type AgentDeps } from './agentOps'
import { peekSession } from './agentTarget'
import type { CardDetails } from './cardDetails'
import type {
  Answer,
  ApprovalRequest,
  GateEvent,
  Policy,
  Preset,
  Risk,
  SessionGrant
} from '@shared/types/agent'

export type { Preset, Answer, Policy, ApprovalRequest, GateEvent }

const ORDER: readonly Risk[] = ['read', 'write', 'upload', 'overwrite', 'delete']
const rank = (risk: Risk): number => ORDER.indexOf(risk)
/** 프리셋이 묻지 않고 실행하는 단계는 이 순위보다 아래다. */
const AUTO_BELOW: Record<Preset, number> = { all: 1, edit: 3, auto: 5 }
/** 기다리는 카드가 이보다 많으면 새 호출은 묻지 않고 거절한다(승인 피로와 메모리) */
const MAX_PENDING = 20
/** 사용자가 이 시간 안에 답하지 않으면 카드는 만료되고 호출은 `TIMEOUT`으로 끝난다(취소 신호가 닿지 않는 경우의 안전장치) */
export const CARD_EXPIRES_MS = 30 * 60_000
/** 카드에 싣는 경로의 수와 길이 */
const MAX_PATHS = 50
const MAX_PATH_LENGTH = 200
/** 전체 경로 보기에 싣는 경로의 길이와 수. 수를 넘는 요청은 카드가 허용을 막는다. */
const MAX_FULL_PATH = 4096
const MAX_FULL_LISTED = 2000
/** 카드에 더할 대상의 상태를 읽는 데 주는 시간: 느린 서버가 카드를 막지 않게 한다 */
const INSPECT_MS = 5_000
/** 한 번 더 확인해야 켜는 설정: 자동 프리셋, 덮어쓰기·삭제의 확인 끄기(B10) */
const DANGEROUS: readonly Risk[] = ['overwrite', 'delete']

export interface SettingsStore {
  get(key: string): string | undefined
  set(key: string, value: string): void
}

/** 앱의 SQLite `settings` 표(McpService와 같은 표) */
export function dbSettings(db: Database.Database): SettingsStore {
  return {
    get: (key) =>
      (
        db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
          | { value: string }
          | undefined
      )?.value,
    set: (key, value) =>
      void db
        .prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        )
        .run(key, value)
  }
}

/** 게이트가 검사할 호출 하나 */
export interface GateCall {
  tool: string
  input: Record<string, unknown>
  /** 연결 인자를 묶어 둘 서버 키 이름(`server`, `sourceServer`). 없으면 묶지 않는다. */
  pinKeys?: string[]
  deps: AgentDeps
  /** 지금 이 입력의 위험도. 승인 뒤 실행 직전에도 다시 부른다(B11). */
  classify(input: Record<string, unknown>): Promise<Risk>
  /**
   * 카드에 더할 대상의 상태(삭제 대상의 종류·크기, 덮어쓰기의 크기·수정 시각). 카드를 내기 직전에 한 번 부르고, 던지거나
   * `INSPECT_MS`를 넘기면 상세 없이 카드를 낸다. 읽기만 해야 하며 결정과 실행에는 쓰이지 않는다(카드는 승인된 인자 그대로
   * 실행한다, B11).
   */
  inspect?(input: Record<string, unknown>, risk: Risk): Promise<CardDetails | undefined>
  /** 서버 간 복사: `server`가 없으면 `relayEnds`와 같은 규칙으로 받는 쪽을 구해 묶는다 */
  pinRelay?: boolean
  /** 사용자가 이 호출을 중지하면 풀린다 */
  stopped?: Promise<void>
  /** 에이전트 쪽이 요청을 취소하거나 연결을 끊으면 abort된다 */
  signal?: AbortSignal
}

type Grant = SessionGrant

// 쓰는 폴더를 앞에 둔다: 경로가 많아 카드가 잘려도 어디에 쓰는지는 보인다
const PATH_KEYS = [
  'remoteDir',
  'destDir',
  'localDir',
  'path',
  'from',
  'to',
  'paths',
  'remotePaths',
  'localPaths'
]

const strings = (value: unknown): string[] =>
  [value].flat().filter((v): v is string => typeof v === 'string')

function scopeOf(tool: string): ApprovalRequest['scope'] {
  if (tool.startsWith('local_')) return 'local'
  return tool === 'upload' || tool === 'download' ? 'both' : 'remote'
}

/** 호출이 바꾸는 폴더들. 세션 허용이 이 안에 있는 호출에만 적용된다. */
function affectedDirs(tool: string, input: Record<string, unknown>, mod: typeof path): string[] {
  if (tool === 'upload') return strings(input.remoteDir)
  if (tool === 'download') return strings(input.localDir)
  if (tool === 'copy_between_servers') return strings(input.destDir)
  return PATH_KEYS.flatMap((key) => strings(input[key])).map((p) => mod.dirname(mod.normalize(p)))
}

/** 서버 간 복사와 업로드가 읽는 폴더들. 세션 허용이 보낼 원본 폴더도 묶는다: 원격 내용에 삽입된 지시로 다른 로컬 폴더를 올리지 못하게 한다 */
const sourceDirs = (tool: string, input: Record<string, unknown>, mod: typeof path): string[] => {
  const sources =
    tool === 'copy_between_servers'
      ? input.remotePaths
      : tool === 'upload'
        ? input.localPaths
        : undefined
  return strings(sources).map((p) => mod.dirname(mod.normalize(p)))
}

const under = (mod: typeof path, prefix: string, p: string): boolean => {
  const rel = mod.relative(prefix, p)
  // `..cache`처럼 점 두 개로 시작하는 폴더 이름은 상위로 나가는 경로가 아니다
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${mod.sep}`) && !mod.isAbsolute(rel))
}

/**
 * 세션 허용이 가리킬 폴더. 호출이 폴더 하나만 건드리고 그 폴더가 루트가 아닐 때만 있다. 여러 폴더를 가로지르는
 * 호출이나 루트 안의 작업은 공통 조상으로 넓어져 서버 전체를 허용하게 되므로 세션 허용을 주지 않는다.
 */
function sessionDir(
  tool: string,
  input: Record<string, unknown>,
  mod: typeof path
): string | undefined {
  // `connect`의 `server`는 연결 키가 아니라 저장 서버 번호라 허용 키로 쓸 수 없고, 연결은 드물어 묻는다
  if (tool === 'connect') return undefined
  // `/data/..`처럼 루트로 풀리는 경로를 루트로 본다
  const dirs = [...new Set(affectedDirs(tool, input, mod).map((dir) => mod.normalize(dir)))]
  return dirs.length === 1 && mod.dirname(dirs[0]) !== dirs[0] ? dirs[0] : undefined
}

/** 세션 허용이 가리킬 보내는 폴더: 폴더 하나, 루트나 홈이 아닐 때만 있다 */
function sessionSrcDir(
  tool: string,
  input: Record<string, unknown>,
  mod: typeof path
): string | undefined {
  const dirs = [...new Set(sourceDirs(tool, input, mod))]
  const home = tool === 'upload' ? mod.normalize(homedir()) : undefined
  // 대소문자를 가리지 않는 디스크에서 `/Users/ALICE`도 홈이다
  const isHome = home !== undefined && dirs[0] !== undefined && foldName(dirs[0]) === foldName(home)
  return dirs.length === 1 && mod.dirname(dirs[0]) !== dirs[0] && !isHome ? dirs[0] : undefined
}

const needsSrc = (tool: string): boolean => tool === 'copy_between_servers' || tool === 'upload'

/** 전체 경로 보기에 싣는 경로: 비정상으로 긴 경로는 가운데를 줄인다(끝의 파일 이름은 남긴다) */
const clip = (p: string): string =>
  p.length > MAX_FULL_PATH
    ? `${p.slice(0, MAX_FULL_PATH / 2)}…${p.slice(1 - MAX_FULL_PATH / 2)}`
    : p

/** 카드에 보일 경로: 눈속임이 되는 문자를 이스케이프하고 긴 경로는 가운데를 줄인다 */
function show(p: string): string {
  const safe = escapeUnsafe(p)
  return safe.length > MAX_PATH_LENGTH
    ? `${safe.slice(0, MAX_PATH_LENGTH / 2)}…${safe.slice(1 - MAX_PATH_LENGTH / 2)}`
    : safe
}

const sourceOf = (input: Record<string, unknown>): string | undefined =>
  typeof input.sourceServer === 'string' ? input.sourceServer : undefined

const stoppedError = (): AgentError =>
  new AgentError('STOPPED_BY_USER', 'The user stopped you in FTP Browser.')

// 에이전트가 요청을 취소했거나 연결이 끊긴 것은 사용자의 중지가 아니다: 같은 요청 id를 쓰는 다른 클라이언트의 호출이 이렇게 끝날 수 있다
const cancelledError = (): AgentError =>
  new AgentError('CANCELLED', 'The call was cancelled before the user answered.')

export interface ApprovalGate {
  policy(): Policy
  setPreset(next: Preset, options?: { confirmed?: boolean }): void
  /** `auto`가 null이면 재정의를 지우고 프리셋을 따른다 */
  setOverride(risk: Risk, auto: boolean | null, options?: { confirmed?: boolean }): void
  subscribe(listener: (event: GateEvent) => void): () => void
  /** 카드의 응답. 허용 두 값 말고는 모두 거부로 본다. 이미 닫힌 카드면 false */
  respond(id: string, answer: unknown): boolean
  pendingCount(): number
  /** 기다리는 카드들. 창을 다시 불러온 뒤에 카드를 복원하는 데 쓴다 */
  pending(): ApprovalRequest[]
  /** 에이전트가 끝나면 기다리던 카드를 모두 닫는다 */
  cancelAll(): void
  /** 그 연결이 끊기면 그 서버의 세션 허용을 지운다(B12) */
  dropServer(server: string): void
  /** 지금 살아 있는 세션 허용(칩 UI용, B12) */
  grants(): SessionGrant[]
  /** 세션 허용 하나를 바로 해제한다. 없는 id면 false */
  revokeGrant(id: string): boolean
  /**
   * 도구를 시작해도 되는지 정한다. 허용되면 서버를 묶은 입력을 돌려주고(승인 뒤 마지막 사용 연결이 바뀌어도
   * 카드가 보인 서버에서 실행된다, B11), 거부·중지면 던진다.
   */
  authorize(call: GateCall): Promise<Record<string, unknown>>
}

/**
 * 내장 에이전트 호출의 확인 게이트(builtin-agent B7~B12). 외부 에이전트 호출은 이것을 거치지 않는다(B13).
 * 위험도에 따라 승인 요청을 내고 사용자의 응답이 올 때까지 호출을 기다리게 한다. 요청과 응답은 이 객체의 API로만
 * 오가며, 창과 연결하는 것은 4단계다.
 */
export function createApprovalGate(
  store: SettingsStore = memoryStore(),
  options: { localPath?: typeof path } = {}
): ApprovalGate {
  /** 다운로드의 영향 폴더와 로컬 도구의 경로는 이 컴퓨터의 경로, 나머지는 원격 경로다 */
  const pathModule = (tool: string): typeof path =>
    tool.startsWith('local_') || tool === 'download' ? (options.localPath ?? path) : path.posix
  /** 보내는 폴더의 경로: 업로드는 이 컴퓨터의 경로, 서버 간 복사는 원격 경로다 */
  const srcModule = (tool: string): typeof path =>
    tool === 'upload' ? (options.localPath ?? path) : path.posix
  let preset: Preset = store.get('agentPreset') === 'edit' ? 'edit' : 'all'
  let overrides = loadOverrides(store.get('agentOverrides'))
  const grants: Grant[] = []
  type Closing = Answer | 'stopped' | 'cancelled' | 'disconnected' | 'expired'
  const pending = new Map<string, { request: ApprovalRequest; finish: (answer: Closing) => void }>()
  /** `cancelAll`이 불릴 때마다 오른다: 그 전에 시작한 호출은 재분류 중이었어도 끝난다 */
  let generation = 0
  /** 서버마다 `dropServer`가 불린 횟수: 승인 뒤 재분류 중에 그 연결이 끊겼다면 그 승인은 새 연결의 것이 아니다 */
  const drops = new Map<string, number>()
  const listeners = new Set<(event: GateEvent) => void>()
  const emit = (event: GateEvent): void => listeners.forEach((listener) => listener(event))
  // 허용 목록이 바뀐 것을 알린다. 구독자가 던져도 허용 변경은 이미 끝났다
  const grantsChanged = (): void => {
    try {
      emit({ type: 'grants' })
    } catch {
      // 알리지 못했을 뿐이다
    }
  }

  const autoRuns = (risk: Risk): boolean => overrides[risk] ?? rank(risk) < AUTO_BELOW[preset]

  function save(): void {
    store.set('agentPreset', preset === 'auto' ? 'all' : preset)
    // 확인을 끈 덮어쓰기·삭제는 자동 프리셋처럼 이번 실행에서만 유지한다
    const kept = Object.entries(overrides).filter(
      ([risk, auto]) => !(auto && DANGEROUS.includes(risk as Risk))
    )
    store.set('agentOverrides', JSON.stringify(Object.fromEntries(kept)))
  }

  const needConfirmation = (confirmed?: boolean): void => {
    if (!confirmed) {
      throw new AgentError('NEEDS_CONFIRMATION', 'This setting needs a second confirmation.')
    }
  }

  /** 이 호출이 이미 허용된 세션 허용에 드는가 */
  function granted(call: GateCall, risk: Risk, server: string): boolean {
    const mod = pathModule(call.tool)
    const dirs = affectedDirs(call.tool, call.input, mod)
    return grants.some(
      (g) =>
        g.tool === call.tool &&
        g.server === server &&
        g.source === sourceOf(call.input) &&
        rank(risk) <= rank(g.risk) &&
        dirs.length > 0 &&
        dirs.every((dir) => under(mod, g.dir, dir)) &&
        (g.srcDir === undefined ||
          sourceDirs(call.tool, call.input, srcModule(call.tool)).every((d) =>
            under(srcModule(call.tool), g.srcDir!, d)
          ))
    )
  }

  function serverOf(call: GateCall): string | undefined {
    const { server } = call.input
    // 저장 서버를 고르는 connect는 카드에 연결 키(사용자@호스트:포트)를 보인다
    if (call.tool === 'connect' && (typeof server === 'number' || typeof server === 'string')) {
      try {
        const saved = resolveServer(call.deps.db, server)
        return connKey(saved.host, saved.port, saved.username)
      } catch {
        return show(String(server))
      }
    }
    return typeof server === 'string' ? server : undefined
  }

  /** 카드가 잘려도 서버마다 한 건은 앞에 오도록 늘어놓는다 */
  function repsFirst<T extends { server?: string }>(jobs: T[]): T[] {
    const firsts = jobs.filter((j, i) => jobs.findIndex((o) => o.server === j.server) === i)
    return [...firsts, ...jobs.filter((j) => !firsts.includes(j))]
  }

  /** 재시도·취소 카드가 가리킬 작업들 */
  function jobsOf(call: GateCall, ids: string[]): Array<{ server?: string; path: string }> {
    try {
      return call.deps.transfers
        .getAll()
        .filter(
          (job) => ids.includes(job.id) || (job.batchId !== undefined && ids.includes(job.batchId))
        )
        .map((job) => ({
          server: job.server,
          path: show(job.sourcePath ? `${job.sourcePath} → ${job.remotePath}` : job.remotePath)
        }))
    } catch {
      return []
    }
  }

  function pinJobIds(call: GateCall, ids: string[]): string[] {
    try {
      const all = call.deps.transfers.getAll()
      return [
        ...new Set(
          ids.flatMap((id) => {
            const hit = all.filter((j) => j.id === id || j.batchId === id).map((j) => j.id)
            return hit.length > 0 ? hit : [id]
          })
        )
      ]
    } catch {
      return ids
    }
  }

  /** 카드에 더할 상태. 읽지 못했거나 늦으면 없는 것으로 두고 카드를 낸다(결정에는 쓰이지 않는다). */
  async function inspected(
    call: GateCall,
    input: Record<string, unknown>,
    risk: Risk
  ): Promise<CardDetails | undefined> {
    if (!call.inspect) return undefined
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        call.inspect(input, risk),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), INSPECT_MS)
        })
      ])
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  function requestOf(call: GateCall, risk: Risk, details?: CardDetails): ApprovalRequest {
    const { input } = call
    const jobIds = strings(input.ids)
    const jobs = repsFirst(jobIds.length > 0 ? jobsOf(call, jobIds) : [])
    const all = [...PATH_KEYS.flatMap((key) => strings(input[key])), ...jobs.map((j) => j.path)]
    const server = serverOf(call) ?? jobs[0]?.server
    const mode =
      typeof input.mode === 'string' || typeof input.mode === 'number'
        ? String(input.mode)
        : undefined
    const listed = all.slice(0, MAX_PATHS)
    const paths = listed.map(show)
    const raw = all.slice(0, MAX_FULL_LISTED).map(clip)
    return {
      id: randomUUID(),
      tool: call.tool,
      risk,
      scope: scopeOf(call.tool),
      ...(server !== undefined ? { server } : {}),
      ...(typeof input.sourceServer === 'string' ? { sourceServer: input.sourceServer } : {}),
      paths,
      // 줄이거나 이스케이프한 경로가 있거나 카드에 다 싣지 못했을 때만 모든 경로를 줄이기 전의 모양으로 함께 보낸다
      ...(paths.some((p, i) => p !== raw[i]) || all.length > MAX_PATHS ? { fullPaths: raw } : {}),
      ...(details?.targets ? { targets: details.targets.slice(0, MAX_PATHS) } : {}),
      ...(details?.overwrites ? { overwrites: details.overwrites } : {}),
      ...(all.length > MAX_PATHS ? { omitted: all.length - MAX_PATHS } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(jobIds.length > 0 ? { jobIds: jobIds.map(show) } : {}),
      ...(jobs.length > 0
        ? {
            jobs: jobs.slice(0, MAX_PATHS),
            servers: [...new Set(jobs.flatMap((j) => j.server ?? []))]
          }
        : {}),
      irreversible: risk === 'delete',
      canAllowSession:
        risk !== 'delete' &&
        overrides[risk] !== false &&
        sessionDir(call.tool, input, pathModule(call.tool)) !== undefined &&
        (!needsSrc(call.tool) ||
          sessionSrcDir(call.tool, input, srcModule(call.tool)) !== undefined)
    }
  }

  function ask(
    call: GateCall,
    risk: Risk,
    halt?: Promise<never>,
    details?: CardDetails
  ): Promise<Answer> {
    if (pending.size >= MAX_PENDING) {
      throw new AgentError(
        'TOO_MANY_PENDING',
        'Too many actions are waiting for the user to approve. Wait until the user answers them.'
      )
    }
    const request = requestOf(call, risk, details)
    const { id } = request
    return new Promise<Answer>((resolve, reject) => {
      const finish = (answer: Closing): void => {
        if (!pending.delete(id)) return
        clearTimeout(timer)
        // 창이 이미 닫혀 알림이 던져도 호출은 끝나야 하고, 다른 카드를 닫는 반복도 이어져야 한다
        try {
          emit({
            type: 'closed',
            id,
            reason:
              answer === 'stopped' || answer === 'cancelled'
                ? 'stopped'
                : answer === 'expired' || answer === 'disconnected'
                  ? answer
                  : 'answered'
          })
        } catch {
          // 카드가 닫힌 것을 알리지 못했을 뿐이다
        }
        if (answer === 'stopped') reject(stoppedError())
        else if (answer === 'cancelled') reject(cancelledError())
        else if (answer === 'expired')
          reject(
            new AgentError('TIMEOUT', 'The user did not answer in time, so the request expired.')
          )
        else if (answer === 'disconnected')
          reject(
            new AgentError('NOT_CONNECTED', 'The connection closed while waiting for approval.')
          )
        else resolve(answer)
      }
      const timer = setTimeout(() => finish('expired'), CARD_EXPIRES_MS)
      pending.set(id, { request, finish })
      halt?.catch((err: unknown) =>
        finish(err instanceof AgentError && err.code === 'CANCELLED' ? 'cancelled' : 'stopped')
      )
      try {
        emit({ type: 'request', request })
      } catch (err) {
        // 카드를 보여 주지 못했다: 기다리게 두지 않고 호출을 실패시킨다
        pending.delete(id)
        clearTimeout(timer)
        reject(err)
      }
    })
  }

  /** `authorize`가 끝에서 확인한 뒤에만 세션 허용을 저장한다: 응답과 중지가 겹쳐도 허용이 남지 않는다 */
  interface Flags {
    stopped: boolean
    grants: Grant[]
  }

  async function decide(
    call: GateCall,
    gen: number,
    flags: Flags
  ): Promise<Record<string, unknown>> {
    if (
      call.tool === 'delete' &&
      strings(call.input.paths).some((p) => path.posix.normalize(p) === '/')
    ) {
      throw new AgentError('INVALID_PATH', 'Refusing to delete the root folder.')
    }
    const halt =
      call.stopped || call.signal
        ? new Promise<never>((_, reject) => {
            void call.stopped?.then(() => reject(stoppedError()))
            if (call.signal?.aborted) reject(cancelledError())
            call.signal?.addEventListener('abort', () => reject(cancelledError()), { once: true })
          })
        : undefined
    halt?.catch(() => undefined)
    const race = <T>(work: Promise<T>): Promise<T> => (halt ? Promise.race([work, halt]) : work)
    const cancelled = (): boolean =>
      gen !== generation || call.signal?.aborted === true || flags.stopped
    // 사용자의 중지(또는 에이전트 종료)와 에이전트 쪽 취소는 다른 오류로 끝난다
    const endError = (): AgentError =>
      call.signal?.aborted && !flags.stopped && gen === generation
        ? cancelledError()
        : stoppedError()

    const input = { ...call.input }
    if (call.pinRelay) {
      const { src, dst } = relayEnds(
        call.deps,
        input.sourceServer as string | number,
        input.server as string | number | undefined,
        false
      )
      input.sourceServer = src.key
      input.server = dst.key
    } else {
      for (const key of call.pinKeys ?? [])
        input[key] = peekSession(call.deps, input[key] as string).key
    }
    // 묶음 id는 카드가 보인 작업들로 풀어 묶는다: 승인을 기다리는 사이 묶음에 작업이 늘어도 보지 않은 작업은 실행되지 않는다
    if (Array.isArray(input.ids)) input.ids = pinJobIds(call, strings(input.ids))
    const pinned = { ...call, input }
    const server = typeof input.server === 'string' ? input.server : 'local'
    // 재시도·취소 호출은 서버를 입력에 담지 않고 작업이 가리킨다
    const touched = [
      server,
      sourceOf(input) ?? '',
      ...jobsOf(call, strings(input.ids)).map((job) => job.server ?? '')
    ]
    const dropped = (): number => touched.reduce((sum, key) => sum + (drops.get(key) ?? 0), 0)
    const startDrops = dropped()

    let approved: Risk | undefined
    for (;;) {
      const risk = await race(call.classify(input))
      if (cancelled()) throw endError()
      if (dropped() !== startDrops) {
        throw new AgentError('NOT_CONNECTED', 'The connection closed while waiting for approval.')
      }
      if (approved !== undefined && rank(risk) <= rank(approved)) return input
      if (autoRuns(risk) || (overrides[risk] !== false && granted(pinned, risk, server)))
        return input
      const details = await race(inspected(pinned, input, risk))
      if (cancelled()) throw endError()
      const answer = await ask(pinned, risk, halt, details)
      // 응답이 온 사이에 중지됐다면 허용을 남기지 않고 끝낸다
      if (cancelled()) throw endError()
      if (answer !== 'allow' && answer !== 'allow-session')
        throw new AgentError('DENIED_BY_USER', 'The user declined this action in FTP Browser.')
      approved = risk
      const mod = pathModule(call.tool)
      const dir = sessionDir(call.tool, input, mod)
      const srcDir = sessionSrcDir(call.tool, input, srcModule(call.tool))
      if (
        answer === 'allow-session' &&
        risk !== 'delete' &&
        overrides[risk] !== false &&
        dir !== undefined &&
        (!needsSrc(call.tool) || srcDir !== undefined)
      ) {
        flags.grants.push({
          id: randomUUID(),
          server,
          source: sourceOf(input),
          srcDir,
          dir,
          tool: call.tool,
          risk
        })
      }
    }
  }

  return {
    policy: (): Policy => ({ preset, overrides: { ...overrides } }),

    setPreset(next: Preset, options: { confirmed?: boolean } = {}): void {
      if (next === 'auto') needConfirmation(options.confirmed)
      preset = next
      save()
    },

    /** `auto`가 null이면 재정의를 지우고 프리셋을 따른다 */
    setOverride(risk: Risk, auto: boolean | null, options: { confirmed?: boolean } = {}): void {
      if (auto && DANGEROUS.includes(risk)) needConfirmation(options.confirmed)
      overrides = { ...overrides }
      if (auto === null) delete overrides[risk]
      else overrides[risk] = auto
      save()
    },

    subscribe(listener: (event: GateEvent) => void): () => void {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },

    /** 카드의 응답. 이미 닫힌 카드면 false */
    respond(id: string, answer: unknown): boolean {
      const entry = pending.get(id)
      // 허용 두 값 말고는(오타, 빈 값, 창이 닫힌 응답) 거부다
      entry?.finish(answer === 'allow' || answer === 'allow-session' ? answer : 'deny')
      return entry !== undefined
    },

    pendingCount: (): number => pending.size,

    pending: (): ApprovalRequest[] =>
      [...pending.values()].map((entry) => structuredClone(entry.request)),

    /** 에이전트가 끝나면 기다리던 카드를 모두 닫는다 */
    cancelAll(): void {
      generation++
      for (const { finish } of [...pending.values()]) finish('stopped')
    },

    /** 그 연결이 끊기면 그 서버의 세션 허용을 지우고 그 서버를 기다리는 카드를 닫는다(B12) */
    dropServer(server: string): void {
      drops.set(server, (drops.get(server) ?? 0) + 1)
      for (const { request, finish } of [...pending.values()]) {
        const touched = [request.server, request.sourceServer, ...(request.servers ?? [])]
        if (touched.includes(server)) finish('disconnected')
      }
      const before = grants.length
      for (let i = grants.length - 1; i >= 0; i--)
        if (grants[i].server === server || grants[i].source === server) grants.splice(i, 1)
      if (grants.length !== before) grantsChanged()
    },

    grants: (): SessionGrant[] => grants.map((g) => ({ ...g })),

    revokeGrant(id: string): boolean {
      const i = grants.findIndex((g) => g.id === id)
      if (i < 0) return false
      grants.splice(i, 1)
      grantsChanged()
      return true
    },

    /**
     * 도구를 시작해도 되는지 정한다. 허용되면 서버를 묶은 입력을 돌려주고(승인 뒤 마지막 사용 연결이 바뀌어도
     * 카드가 보인 서버에서 실행된다, B11), 거부·중지면 던진다.
     */
    async authorize(call: GateCall): Promise<Record<string, unknown>> {
      const gen = generation
      const flags: Flags = { stopped: false, grants: [] }
      void call.stopped?.then(() => (flags.stopped = true))
      const input = await decide(call, gen, flags)
      // 에이전트가 취소했거나 사용자가 중지했다면 도구를 시작하지 않고 허용도 남기지 않는다
      if (call.signal?.aborted || flags.stopped || gen !== generation) {
        throw call.signal?.aborted && !flags.stopped && gen === generation
          ? cancelledError()
          : stoppedError()
      }
      grants.push(...flags.grants)
      if (flags.grants.length > 0) grantsChanged()
      return input
    }
  }
}

function memoryStore(): SettingsStore {
  const data = new Map<string, string>()
  return { get: (key) => data.get(key), set: (key, value) => void data.set(key, value) }
}

function loadOverrides(raw: string | undefined): Policy['overrides'] {
  try {
    const parsed = JSON.parse(raw ?? '{}') as Record<string, unknown>
    return Object.fromEntries(
      Object.entries(parsed).filter(
        ([risk, auto]) =>
          ORDER.includes(risk as Risk) &&
          typeof auto === 'boolean' &&
          // 저장값을 믿지 않는다: 확인을 끈 덮어쓰기·삭제는 저장하지 않으므로 읽을 때도 버린다
          !(auto && DANGEROUS.includes(risk as Risk))
      )
    )
  } catch {
    return {}
  }
}
