/**
 * 보내기 실행: 다른 쪽이면 `transfer:send`, 같은 쪽이면 원격 이동(`ftp:rename`)·로컬 복사
 * (`local:copyFiles`, D15). 끌어 놓기·선반·"보내기 ▸"·OS 드롭이 모두 여기로 온다.
 */
import { toast } from 'sonner'
import { t } from '@renderer/i18n'
import { fetchEntries, useListingStore } from '@renderer/stores/useListingStore'
import { useServerStore } from '@renderer/stores/useServerStore'
import { useShelfStore } from '@renderer/stores/useShelfStore'
import { useTabsStore } from '@renderer/stores/useTabsStore'
import {
  holdVerb,
  releaseVerb,
  useTransferStore,
  verbSettled,
  type VerbRef
} from '@renderer/stores/useTransferStore'
import {
  fromLocalEntry,
  joinPath,
  locKey,
  sameLoc,
  type ExplorerEntry,
  type Loc
} from './explorerEntry'
import { flyTo } from './flyTo'
import { pathCrumbs } from './pathCrumbs'
import { currentPlatform } from './platform'
import { moveRemoteFiles } from './remoteDrop'
import { planSameSide, type SameSideItem, type SameSideOp } from './sameSidePlan'
import { connStatus, connectedKeys, savedServerOf } from './connections'
import { planSend, type SendPlan } from './sendPlan'
import { canConnectSaved } from './serverAddress'
import { connLabel, parseConnKey } from '@shared/connKey'
import type { IpcResult } from '@shared/types/ipc'
import type { FtpServer } from '@shared/types/ftp'
import type { LocalFileEntry, LocalPlaces } from '@shared/types/local'

/**
 * 활성 탭의 폴더를 다시 읽는다(툴바 새로 고침, 창 어디서나 F5·Ctrl+R). 원격 탭은 그 탭의 서버가
 * 연결돼 있을 때만 읽는다(MC11).
 */
export function reloadActiveTab(): void {
  const { tabs, activeId } = useTabsStore.getState()
  const loc = tabs.find((tab) => tab.id === activeId)?.loc
  if (!loc) return
  if (loc.side === 'remote' && connStatus(loc.server) !== 'connected') return
  void useListingStore.getState().load(loc)
}

/** 출처 이름: 내 PC 또는 서버의 연결 이름표(`connLabel`, same-host-accounts SH3). */
export function sourceLabel(loc: Pick<Loc, 'side' | 'server'>): string {
  if (loc.side === 'local') return t('sidebar.thisPc')
  return loc.server ? connLabel(loc.server) : t('explorer.remote')
}

/** 위치의 짧은 이름: 마지막 폴더 이름. 루트면 드라이브 이름이나 "{출처} 루트". */
export function locLabel(loc: Loc): string {
  const crumbs = pathCrumbs(loc.side, loc.path)
  if (crumbs.length > 1) return crumbs[crumbs.length - 1].name
  const drive = loc.side === 'local' ? /^([A-Za-z]:)/.exec(loc.path) : null
  return drive
    ? t('place.drive', { name: drive[1] })
    : t('place.root', { source: sourceLabel(loc) })
}

/** "Download 3 · Move 2" — 그 계획이 무엇을 하는지. 다른 서버로 보내는 것은 복사다(MC17). */
export function planVerb(plan: SendPlan): string {
  const parts: string[] = []
  if (plan.direction) parts.push(t(`send.${plan.direction}`, { count: plan.transfer.length }))
  if (plan.sameSideVerb) parts.push(t(`send.${plan.sameSideVerb}`, { count: plan.sameSide.length }))
  if (plan.relay.length) parts.push(t('send.copy', { count: plan.relay.length }))
  return parts.join(' · ')
}

/** 활동 팝오버의 이름표: 첫 이름, 여럿이면 "{이름} and N more". */
function batchLabel(names: readonly string[]): string {
  return names.length > 1
    ? t('activity.labelMany', { name: names[0], count: names.length - 1 })
    : (names[0] ?? '')
}

const baseName = (path: string): string =>
  path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)

/**
 * 같은 쪽 보내기의 충돌을 묻는다(D32): 대상 폴더를 한 번 읽어 맨 위 이름을 견주고, 겹치면 충돌
 * 시트에 묻는다. 실행할 동작을 돌려주고, 취소하거나 대상 폴더를 읽지 못하면 null.
 * 시트에서 전송 작업을 바꾸면 `verbRef`에 그대로 기록한다(V3·함정 C).
 */
async function sameSideOps(
  verb: 'move' | 'copy',
  items: readonly SameSideItem[],
  dest: Loc,
  verbRef: VerbRef
): Promise<SameSideOp[] | null> {
  const listing = await fetchEntries(dest)
  if (!listing.success) {
    toast.error(t('toast.sendFailed'), { description: listing.error })
    return null
  }
  const platform = currentPlatform()
  const first = planSameSide(items, listing.data, dest, platform)
  if (!first.conflicts.length) return first.ops
  // 원격 이동의 두 카드는 그 서버의 파일이다. 로컬 복사에는 연결이 없다(MC33)
  const servers = verb === 'move' ? { server: dest.server } : {}
  // 원격↔원격(V2)은 복사 칸이 막혀 기본이 이동이므로 토글 기본값을 넘기지 않는다.
  const answer = await useTransferStore
    .getState()
    .askConflicts(verb, first.conflicts, servers, verb === 'move' ? undefined : verbRef.verb)
  if (!answer) return null
  verbRef.verb = answer.verb // 한 보내기의 다른 부분과 같은 값을 쓴다(V3·함정 C)
  return planSameSide(items, listing.data, dest, platform, answer.decisions).ops
}

async function moveRemote(items: readonly SameSideItem[], dest: Loc): Promise<boolean> {
  // 원격↔원격은 verb와 무관하게 rename이 곧 이동이다(V7). ref는 시트의 기본값 용도뿐이다.
  const verbRef: VerbRef = { verb: 'move' }
  const ops = await sameSideOps('move', items, dest, verbRef)
  if (!ops) return false
  const replace = new Set(
    ops.filter((o) => o.overwrite).map((o) => joinPath('remote', dest.path, o.name))
  )
  return moveRemoteFiles(
    dest.server ?? '',
    ops.map((o) => ({ remotePath: o.source, fileName: o.name, size: 0 })),
    dest.path,
    replace
  )
}

async function copyLocal(
  items: readonly SameSideItem[],
  dest: Loc,
  verbRef: VerbRef
): Promise<boolean> {
  holdVerb(verbRef)
  try {
    let ops: SameSideOp[] | null
    try {
      ops = await sameSideOps('copy', items, dest, verbRef)
    } finally {
      releaseVerb(verbRef)
    }
    if (!ops) return false
    if (!ops.length) return true
    // 다른 부분의 시트가 열려 있으면 verb가 바뀔 수 있어 복사를 시작하기 전에 기다린다(F3).
    await verbSettled(verbRef)
    // 이동이면 main이 파일마다 복사 직후 원본을 지운다: 취소해도 아직 복사하지 않은 원본은 남는다(F1).
    // skipped는 애초에 ops에 없다(V6).
    const r = await window.api.invoke<IpcResult<void>>(
      'local:copyFiles',
      ops.map((o) => o.source),
      dest.path,
      ops.map((o) => o.name),
      ...(verbRef.verb === 'move' ? [true] : [])
    )
    if (!r.success) toast.error(t('toast.sendFailed'), { description: r.error })
    return r.success
  } catch (err) {
    toast.error(t('toast.sendFailed'), {
      description: err instanceof Error ? err.message : String(err)
    })
    return false
  } finally {
    useListingStore.getState().invalidate('local', undefined, dest.path)
  }
}

/** 원격 쪽 연결로 보낸다: 업로드는 목적지의 서버, 다운로드는 항목의 서버(`conn`). */
function transfer(
  direction: 'upload' | 'download',
  conn: string,
  paths: string[],
  dest: Loc,
  verbRef: VerbRef
): Promise<boolean> {
  return useTransferStore
    .getState()
    .send(
      conn,
      { direction, sources: paths, destDir: dest.path },
      { label: batchLabel(paths.map(baseName)), to: dest },
      verbRef
    )
    .then((r) => r !== null)
}

/** 다른 서버의 항목을 목적지 서버로 복사한다(서버 간 전송, MC23): 받는 쪽 연결로 보내고 보내는 쪽을 함께 넘긴다. */
function relay(sourceServer: string, paths: string[], dest: Loc): Promise<boolean> {
  return useTransferStore
    .getState()
    .send(
      dest.server ?? '',
      { direction: 'relay', sourceServer, sources: paths, destDir: dest.path },
      { label: batchLabel(paths.map(baseName)), to: dest }
    )
    .then((r) => r !== null)
}

/** 원격 항목을 서버별로 묶는다(처음 나온 순서). */
function byServer(entries: readonly ExplorerEntry[]): Map<string, ExplorerEntry[]> {
  const groups = new Map<string, ExplorerEntry[]>()
  for (const e of entries) {
    const key = e.server ?? ''
    groups.set(key, [...(groups.get(key) ?? []), e])
  }
  return groups
}

/** 검사를 마친 계획을 실행한다. 시작에 성공한 부분(전송·같은 쪽 동작)의 항목을 돌려준다. */
async function runParts(plan: SendPlan, dest: Loc): Promise<ExplorerEntry[]> {
  // 한 보내기의 토글 값을 모든 부분이 함께 쓴다(함정 C): 하나를 만들어 그대로 준다.
  const verbRef: VerbRef = { verb: 'copy' }
  const parts: Array<[ExplorerEntry[], Promise<boolean>]> = []
  if (plan.direction === 'upload')
    parts.push([
      plan.transfer,
      transfer(
        'upload',
        dest.server ?? '',
        plan.transfer.map((e) => e.path),
        dest,
        verbRef
      )
    ])
  // 다운로드는 항목의 서버마다 한 번씩 보낸다(MC17).
  if (plan.direction === 'download')
    for (const [server, entries] of byServer(plan.transfer))
      parts.push([
        entries,
        transfer(
          'download',
          server,
          entries.map((e) => e.path),
          dest,
          verbRef
        )
      ])
  // 서버 간 복사는 보내는 서버마다 한 번씩 보낸다(토글 범위 밖 — verbRef를 넘기지 않는다)
  for (const [server, entries] of byServer(plan.relay))
    parts.push([
      entries,
      relay(
        server,
        entries.map((e) => e.path),
        dest
      )
    ])
  if (plan.sameSideVerb === 'move') parts.push([plan.sameSide, moveRemote(plan.sameSide, dest)])
  if (plan.sameSideVerb === 'copy')
    parts.push([plan.sameSide, copyLocal(plan.sameSide, dest, verbRef)])
  const oks = await Promise.all(parts.map(([, run]) => run))
  return parts.flatMap(([entries], i) => (oks[i] ? entries : []))
}

/** 검사를 마친 계획을 실행한다. 전송·같은 쪽 동작이 모두 시작되면 true. */
export async function runPlan(plan: SendPlan, dest: Loc): Promise<boolean> {
  const started = await runParts(plan, dest)
  return started.length === plan.transfer.length + plan.sameSide.length + plan.relay.length
}

/** 항목들을 `dest`로 보낸다. 막히면 사유를 토스트로 알리고 false. */
export async function sendItems(items: readonly ExplorerEntry[], dest: Loc): Promise<boolean> {
  const plan = planSend(items, dest, new Set(connectedKeys()))
  if (plan.invalid) {
    toast.error(t(plan.invalid))
    return false
  }
  return runPlan(plan, dest)
}

/**
 * `sendItems`와 같되 전부 시작했는지가 아니라 시작에 성공한 부분의 항목을 돌려준다(막히면 빈 배열).
 * 모두 시작하면 이미 그 폴더에 있던 항목(`plan.here`)도 함께 돌려준다(`dropShelfOnce`와 같다, F15).
 */
export async function sendItemsStarted(
  items: readonly ExplorerEntry[],
  dest: Loc
): Promise<ExplorerEntry[]> {
  const plan = planSend(items, dest, new Set(connectedKeys()))
  if (plan.invalid) {
    toast.error(t(plan.invalid))
    return []
  }
  const started = await runParts(plan, dest)
  const ok = started.length === plan.transfer.length + plan.sameSide.length + plan.relay.length
  return ok ? [...items] : started
}

/**
 * 선반의 모든 항목을 `dest`에 내려놓는다. 섬의 썸네일(접힘이면 캡슐, 펼침이면 필름 앞 3장 — I9)이
 * 활동 알약(`[data-activity-target]`)으로 날아가고,
 * 시작에 성공하면 보낸 항목만 선반에서 뺀다(그사이 더 담은 것은 남는다).
 */
// 내려놓기는 LIST 왕복이나 충돌 시트를 기다리는 동안 선반을 그대로 두므로, 그사이 다시 누르면 같은 항목을 또 보낸다
let dropping = false

export async function dropShelf(dest: Loc): Promise<boolean> {
  if (dropping) return false
  dropping = true
  try {
    return await dropShelfOnce(dest)
  } finally {
    dropping = false
  }
}

async function dropShelfOnce(dest: Loc): Promise<boolean> {
  const items = useShelfStore.getState().items.map((i) => i.entry)
  if (!items.length) {
    toast(t('toast.shelfEmpty'))
    return false
  }
  const plan = planSend(items, dest, new Set(connectedKeys()))
  if (plan.invalid) {
    toast.error(t(plan.invalid))
    return false
  }
  const cards = [...document.querySelectorAll('[data-shelf-stack] [data-card]')].map((c) => ({
    rect: c.getBoundingClientRect(),
    src: c.querySelector('img')?.getAttribute('src') ?? null
  }))
  flyTo(cards, document.querySelector('[data-activity-target]'))
  // 모두 시작하면 선반을 비운다(이미 그 폴더에 있던 항목 포함). 일부가 실패하면 시작한 부분의 항목만 뺀다
  const started = await runParts(plan, dest)
  const ok = started.length === plan.transfer.length + plan.sameSide.length + plan.relay.length
  useShelfStore.getState().remove((ok ? items : started).map(locKey))
  return ok
}

/** OS에서 끌어 온 파일: 원격 위치면 업로드, 로컬 위치면 복사(지금 로컬 패널과 같다). */
export async function dropOsFiles(files: readonly File[], dest: Loc): Promise<boolean> {
  // ponytail: File은 폴더인지 알려 주지 않는다. 크기 0·형식 없음은 폴더일 수 있어 폴더로 본다(충돌 시
  // 둘 다 두기·건너뛰기만, D32). 빈 파일도 그렇게 묻는다. 틀리면 부모 폴더를 local:list로 읽는다
  const items = files.flatMap((f): SameSideItem[] => {
    const path = window.api.getPathForFile(f)
    if (!path) return []
    const type = f.size === 0 && !f.type ? 'directory' : 'file'
    const modifiedAt = new Date(f.lastModified).toISOString()
    return [{ path, name: baseName(path), type, size: f.size, modifiedAt }]
  })
  const paths = items.map((i) => i.path)
  if (!paths.length) return false
  // OS 드롭에도 충돌 시트가 뜨면 토글이 보인다(V1의 범위): 기본은 복사로 시작한다.
  if (dest.side === 'local') return copyLocal(items, dest, { verb: 'copy' })
  const { server } = dest
  if (!server || connStatus(server) !== 'connected') {
    toast.error(t('send.invalidNotConnected'))
    return false
  }
  return transfer('upload', server, paths, dest, { verb: 'copy' })
}

/**
 * OS에서 끌어 온 파일·폴더를 선반에 담는다. 폴더는 펼치지 않고 항목 하나다. 새로 담은 수를 돌려준다.
 * `getPathForFile`은 드롭 이벤트 안에서 await 앞에 모두 부른다(DataTransfer는 그때만 믿을 수 있다).
 */
export async function shelveOsFiles(files: readonly File[]): Promise<number> {
  if (!files.length) return 0
  const paths = files.map((f) => window.api.getPathForFile(f)).filter(Boolean)
  if (!paths.length) {
    toast(t('toast.shelfDropSkipped', { count: files.length }))
    return 0
  }
  let entries: LocalFileEntry[]
  try {
    const result = await window.api.invoke<IpcResult<LocalFileEntry[]>>('local:stat', paths)
    if (!result.success) {
      toast.error(t('toast.shelfDropSkipped', { count: files.length }), {
        description: result.error
      })
      return 0
    }
    entries = result.data
  } catch (err) {
    toast.error(t('toast.shelfDropSkipped', { count: files.length }), {
      description: err instanceof Error ? err.message : String(err)
    })
    return 0
  }
  const missing = files.length - entries.length
  if (missing > 0) toast(t('toast.shelfDropSkipped', { count: missing }))
  const added = useShelfStore.getState().add(entries.map(fromLocalEntry))
  if (entries.length && !added) toast(t('toast.alreadyOnShelf'))
  return added
}

let places: LocalPlaces | null = null
let placesRequest: Promise<LocalPlaces | null> | null = null

/** `local:getPlaces`를 한 번만 묻고 기억한다. 실패하면 null(다음에 다시 묻는다). */
export function loadPlaces(): Promise<LocalPlaces | null> {
  if (places) return Promise.resolve(places)
  placesRequest ??= window.api
    .invoke<IpcResult<LocalPlaces>>('local:getPlaces')
    .then((r) => {
      placesRequest = null
      if (r.success) places = r.data
      return places
    })
    .catch(() => {
      placesRequest = null
      return null
    })
  return placesRequest
}

/** "보내기 ▸"의 대상: 열린 탭, 최근 위치, 다운로드 폴더. 지금 위치는 빼고 최대 9개. */
export function sendDestinations(current: Loc): Loc[] {
  const { tabs, recent } = useTabsStore.getState()
  const out: Loc[] = []
  const add = (loc: Loc): void => {
    if (!sameLoc(loc, current) && !out.some((o) => sameLoc(o, loc))) out.push(loc)
  }
  tabs.forEach((tab) => add(tab.loc))
  recent.forEach(add)
  if (places?.downloads) add({ side: 'local', path: places.downloads })
  return out.slice(0, 9)
}

/**
 * 원격 탭의 서버(`"user@host:port"`)에 연결한다(D2·D6). 저장된 서버면 공통 활성화 경로
 * (`connectSaved`): 바로 연결할 수 있으면(저장 비밀번호·익명) 연결하고, 아니면 툴바에 그 서버를
 * 넣고 비밀번호 칸에 포커스를 준다. `path`를 주면(탭의 다시 연결) 마지막으로 있던 폴더 대신 그 폴더를 연다.
 */
export function connectToServer(server: string, path?: string): void {
  const parsed = parseConnKey(server)
  if (!parsed) return
  const { user, host, port } = parsed
  const store = useServerStore.getState()
  // 익명 연결은 저장된 사용자 이름이 비어 있어도 'anonymous'로 접속한다(useServerStore.connect).
  const saved = savedServerOf(store.servers, server)
  if (saved) {
    void connectSaved(saved, undefined, path)
    return
  }
  store.setAddress(user ? `${user}@${host}:${port}` : `${host}:${port}`)
  focusPassword()
}

/**
 * 저장 서버의 유일한 활성화 진입점(D1·D2·D5): 1) 주소를 채우고 2) 바로 연결할 수 있으면(저장
 * 비밀번호·익명) 연결을 시작해 true를, 3) 아니면 해당 맥락의 비밀번호 칸에 포커스만 준 뒤 false를
 * 돌려준다. `scope`는 포커스할 비밀번호 칸의 범위. 없으면 문서 전체(툴바)이고, 관리창은 자기
 * 컨테이너를 넘긴다(함정 A).
 */
export function connectSaved(
  saved: FtpServer,
  scope?: ParentNode,
  path?: string
): Promise<boolean> {
  const store = useServerStore.getState()
  store.select(saved)
  if (!canConnectSaved(saved)) {
    focusPassword(scope)
    return Promise.resolve(false)
  }
  // 다른 서버에 연결하는 중이면 초안은 그 서버의 것이다(`select`도 바꾸지 않는다)
  if (path && !store.connecting) store.patch({ path })
  return store.connect()
}

// 비밀번호 칸은 사용자 이름이 있을 때만 그려진다. 다음 프레임에 찾는다.
// 범위를 넘기면 그 안에서만 찾는다: 관리창은 포커스를 가두므로 문서에서 찾으면 툴바로 빠진다(함정 A).
// 툴바는 연결된 탭이면 비밀번호 칸이 없는 표시줄이므로 입력 모드로 바꾼 뒤 찾는다(F5).
function focusPassword(scope?: ParentNode): void {
  if (!scope) useServerStore.setState({ entering: true })
  requestAnimationFrame(() =>
    (scope ?? document).querySelector<HTMLInputElement>('input[type="password"]')?.focus()
  )
}
