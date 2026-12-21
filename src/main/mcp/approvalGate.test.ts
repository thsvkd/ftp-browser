import { beforeEach, describe, expect, it, vi } from 'vitest'
import { homedir } from 'os'
import path from 'path'
import {
  CARD_EXPIRES_MS,
  createApprovalGate,
  type ApprovalGate,
  type ApprovalRequest,
  type GateCall,
  type GateEvent
} from './approvalGate'
import type { Risk } from './riskPolicy'
import {
  addServer,
  call,
  connectClient,
  createHarness,
  textOf,
  type Harness
} from './__fixtures__/agentHarness'
import { connKey } from '@shared/connKey'
import { waitingCount, type McpToolDeps } from './mcpTools'
import { AgentError } from './agentOps'
import type { SettingsStore } from './approvalGate'

const memory = (): SettingsStore & { data: Map<string, string> } => {
  const data = new Map<string, string>()
  return { data, get: (k) => data.get(k), set: (k, v) => void data.set(k, v) }
}

/** 게이트가 낸 승인 요청을 모은다. */
function watch(gate: ApprovalGate): GateEvent[] {
  const events: GateEvent[] = []
  gate.subscribe((e) => events.push(e))
  return events
}

const requests = (events: GateEvent[]): ApprovalRequest[] =>
  events.flatMap((e) => (e.type === 'request' ? [e.request] : []))

/** 위험도를 고정으로 돌려주는 호출 */
const callOf = (
  tool: string,
  risk: Risk | (() => Risk),
  input: Record<string, unknown> = {}
): GateCall => ({
  tool,
  input,
  deps: undefined as never,
  classify: async () => (typeof risk === 'function' ? risk() : risk)
})

const settle = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 0))

describe('approvalGate', () => {
  let gate: ApprovalGate
  let events: GateEvent[]
  beforeEach(() => {
    gate = createApprovalGate(memory())
    events = watch(gate)
  })

  // covers: Test-1400
  it('modo "모두 묻기" runs only reads by itself and waits for the rest', async () => {
    await gate.authorize(callOf('list_directory', 'read'))
    expect(requests(events)).toHaveLength(0)
    for (const risk of ['write', 'upload', 'overwrite', 'delete'] as const) {
      let done = false
      const pending = gate.authorize(callOf('x', risk)).then(() => (done = true))
      await settle()
      expect(requests(events).at(-1)?.risk).toBe(risk)
      expect(done).toBe(false)
      gate.respond(requests(events).at(-1)!.id, 'allow')
      await pending
    }
  })

  // covers: Test-1401
  it('preset "편집 자동" waits only for overwrites and deletes', async () => {
    gate.setPreset('edit')
    for (const risk of ['read', 'write', 'upload'] as const) {
      await gate.authorize(callOf('x', risk))
    }
    expect(requests(events)).toHaveLength(0)
    for (const risk of ['overwrite', 'delete'] as const) {
      const pending = gate.authorize(callOf('x', risk))
      await settle()
      expect(requests(events).at(-1)?.risk).toBe(risk)
      gate.respond(requests(events).at(-1)!.id, 'allow')
      await pending
    }
  })

  // covers: Test-1402
  it('keeps a level the user changed when the preset changes, and saves it', async () => {
    gate.setPreset('edit')
    gate.setOverride('upload', false)
    gate.setPreset('all')
    gate.setPreset('edit')
    const pending = gate.authorize(callOf('upload', 'upload'))
    await settle()
    expect(requests(events)).toHaveLength(1)
    gate.respond(requests(events)[0].id, 'allow')
    await pending
    expect(gate.policy().overrides).toEqual({ upload: false })
  })

  // covers: Test-1487
  it('needs a second confirmation for auto and for turning off overwrite and delete questions', () => {
    expect(() => gate.setPreset('auto')).toThrow(/NEEDS_CONFIRMATION|confirm/i)
    expect(() => gate.setOverride('delete', true)).toThrow(/confirm/i)
    expect(() => gate.setOverride('overwrite', true)).toThrow(/confirm/i)
    gate.setOverride('write', true) // 덮어쓰기·삭제가 아니면 한 번으로 된다
    gate.setPreset('auto', { confirmed: true })
    expect(gate.policy().preset).toBe('auto')
  })

  // covers: Test-1487
  it('returns to "모두 묻기" after a restart even if auto was on', () => {
    const store = memory()
    const first = createApprovalGate(store)
    first.setPreset('edit')
    first.setOverride('write', false)
    first.setOverride('delete', true, { confirmed: true })
    first.setPreset('auto', { confirmed: true })
    expect(store.data.get('agentPreset')).toBe('all') // 자동은 저장하지 않는다
    const second = createApprovalGate(store)
    expect(second.policy()).toEqual({ preset: 'all', overrides: { write: false } })
    // 편집 자동은 다시 시작해도 남는다
    const third = createApprovalGate(store)
    third.setPreset('edit')
    expect(createApprovalGate(store).policy().preset).toBe('edit')
  })

  // covers: Test-1405
  it('ends a waiting call with STOPPED_BY_USER and closes the card when the user stops it', async () => {
    let stop = (): void => undefined
    const stopped = new Promise<void>((resolve) => (stop = resolve))
    const pending = gate.authorize({ ...callOf('delete', 'delete'), stopped })
    const outcome = expect(pending).rejects.toMatchObject({ code: 'STOPPED_BY_USER' })
    await settle()
    expect(gate.pendingCount()).toBe(1)
    stop()
    await outcome
    expect(gate.pendingCount()).toBe(0)
    expect(events.at(-1)).toMatchObject({ type: 'closed', reason: 'stopped' })
    // 늦은 응답은 아무 일도 하지 않는다
    expect(gate.respond(requests(events)[0].id, 'allow')).toBe(false)
  })

  // covers: Test-1404
  it('rejects with DENIED_BY_USER when the user declines', async () => {
    const pending = gate.authorize(callOf('delete', 'delete'))
    const outcome = expect(pending).rejects.toMatchObject({ code: 'DENIED_BY_USER' })
    await settle()
    gate.respond(requests(events)[0].id, 'deny')
    await outcome
  })

  // covers: Test-1408
  it('offers no session allowance for a delete, and allow-session on a delete grants nothing', async () => {
    const input = { paths: ['/d/a'], server: 'me@nas.local:21' }
    const first = gate.authorize(callOf('delete', 'delete', input))
    await settle()
    expect(requests(events)[0]).toMatchObject({ canAllowSession: false, irreversible: true })
    gate.respond(requests(events)[0].id, 'allow-session')
    await first
    const second = gate.authorize(callOf('delete', 'delete', input))
    await settle()
    expect(requests(events)).toHaveLength(2)
    gate.respond(requests(events)[1].id, 'allow')
    await second
  })

  // covers: Test-1409
  it('limits a session allowance to the server, the folder and the action, and drops it on disconnect', async () => {
    const upload = (server: string, remoteDir: string): GateCall =>
      callOf('upload', 'overwrite', { server, remoteDir, localPaths: ['/l/a'] })
    const a = 'me@nas.local:21'
    const first = gate.authorize(upload(a, '/d/proj'))
    await settle()
    expect(requests(events)[0].canAllowSession).toBe(true)
    gate.respond(requests(events)[0].id, 'allow-session')
    await first

    // 같은 서버, 그 폴더 안, 같은 동작: 묻지 않는다
    await gate.authorize(upload(a, '/d/proj/sub'))
    expect(requests(events)).toHaveLength(1)

    // 다른 폴더, 이름만 비슷한 폴더, 다른 서버, 다른 동작은 묻는다
    const others = [
      upload(a, '/d/other'),
      upload(a, '/d/project'),
      upload('me@other.lan:21', '/d/proj'),
      callOf('copy_between_servers', 'overwrite', {
        server: a,
        destDir: '/d/proj',
        remotePaths: ['/x']
      })
    ]
    for (const [index, other] of others.entries()) {
      const pending = gate.authorize(other)
      await settle()
      expect(requests(events)).toHaveLength(index + 2)
      gate.respond(requests(events).at(-1)!.id, 'deny')
      await pending.catch(() => undefined)
    }

    gate.dropServer(a)
    const again = gate.authorize(upload(a, '/d/proj'))
    await settle()
    expect(requests(events)).toHaveLength(others.length + 2)
    gate.respond(requests(events).at(-1)!.id, 'allow')
    await again
  })

  // covers: Test-1488
  it('asks again when the call is rated higher right before it runs', async () => {
    let risk: Risk = 'write'
    const pending = gate.authorize(callOf('retry_jobs', () => risk))
    await settle()
    expect(requests(events).at(-1)?.risk).toBe('write')
    risk = 'overwrite' // 승인을 기다리는 사이 재시도할 업로드가 덮어쓰기가 되었다
    gate.respond(requests(events).at(-1)!.id, 'allow')
    await settle()
    expect(requests(events).at(-1)?.risk).toBe('overwrite')
    expect(requests(events)).toHaveLength(2)
    gate.respond(requests(events).at(-1)!.id, 'allow')
    await pending
  })

  // covers: Test-1488
  it('runs after one approval when the rating stays or falls', async () => {
    let risk: Risk = 'overwrite'
    const pending = gate.authorize(callOf('x', () => risk))
    await settle()
    risk = 'upload'
    gate.respond(requests(events)[0].id, 'allow')
    await pending
    expect(requests(events)).toHaveLength(1)
  })

  // covers: Test-1410
  it('never asks for a recursive delete of the remote root, whatever the settings are', async () => {
    gate.setPreset('auto', { confirmed: true })
    await expect(
      gate.authorize(callOf('delete', 'delete', { paths: ['/'] }))
    ).rejects.toMatchObject({ code: 'INVALID_PATH' })
    gate.setPreset('all')
    await expect(
      gate.authorize(callOf('delete', 'delete', { paths: ['/a', '/'] }))
    ).rejects.toMatchObject({ code: 'INVALID_PATH' })
    expect(requests(events)).toHaveLength(0)
  })

  // covers: Test-1489
  it('closes every waiting card with cancelAll', async () => {
    const pending = gate.authorize(callOf('x', 'write'))
    const outcome = expect(pending).rejects.toMatchObject({ code: 'STOPPED_BY_USER' })
    await settle()
    gate.cancelAll()
    await outcome
    expect(gate.pendingCount()).toBe(0)
  })
})

describe('approvalGate hardening', () => {
  let gate: ApprovalGate
  let events: GateEvent[]
  beforeEach(() => {
    gate = createApprovalGate(memory())
    events = watch(gate)
  })
  const last = (): ApprovalRequest => requests(events).at(-1)!

  // covers: Test-1490
  it('offers no session allowance when a call crosses folders or sits in the root', async () => {
    const crossing = gate.authorize(callOf('rename', 'write', { from: '/a/f', to: '/b/f' }))
    await settle()
    expect(last().canAllowSession).toBe(false)
    gate.respond(last().id, 'allow-session')
    await crossing
    // 허용한 것이 없으므로 다른 폴더의 같은 동작도 다시 묻는다
    const other = gate.authorize(callOf('rename', 'write', { from: '/z/g', to: '/z/h' }))
    await settle()
    expect(requests(events)).toHaveLength(2)
    expect(last().canAllowSession).toBe(true)
    gate.respond(last().id, 'allow')
    await other

    // 이름이 `..`로 시작하는 폴더와 다른 폴더를 함께 건드려도 공통 조상으로 넓어지지 않는다
    const dots = gate.authorize(callOf('rename', 'write', { from: '/work/f', to: '/..archive/f' }))
    await settle()
    expect(last().canAllowSession).toBe(false)
    gate.respond(last().id, 'allow')
    await dots

    // 루트 폴더 안의 작업은 서버 전체를 허용하게 되므로 세션 허용이 없다
    const root = gate.authorize(callOf('create_directory', 'write', { path: '/x' }))
    await settle()
    expect(last().canAllowSession).toBe(false)
    gate.respond(last().id, 'allow')
    await root
  })

  // covers: Test-1490
  it('ends on drives that have no common folder instead of looping', async () => {
    const win = createApprovalGate(memory(), { localPath: path.win32 })
    const winEvents = watch(win)
    const pending = win.authorize(
      callOf('local_copy', 'write', { from: 'C:\\Users\\a\\x.txt', to: 'D:\\data\\x.txt' })
    )
    await settle()
    const request = requests(winEvents)[0]
    expect(request.canAllowSession).toBe(false)
    win.respond(request.id, 'allow-session')
    await pending
  })

  // covers: Test-1491
  it('treats any answer other than allow and allow-session as a refusal', async () => {
    for (const answer of ['Deny', '', undefined, null, {}, 'ALLOW', 1]) {
      const pending = gate.authorize(callOf('x', 'write'))
      const outcome = expect(pending).rejects.toMatchObject({ code: 'DENIED_BY_USER' })
      await settle()
      gate.respond(last().id, answer as never)
      await outcome
      expect(gate.pendingCount()).toBe(0)
    }
  })

  // covers: Test-1492
  it('keys a session allowance of copy_between_servers on the source server too', async () => {
    const copy = (sourceServer: string): GateCall =>
      callOf('copy_between_servers', 'upload', {
        sourceServer,
        server: 'me@b.lan:21',
        destDir: '/pub',
        remotePaths: ['/src/x']
      })
    const first = gate.authorize(copy('me@a.lan:21'))
    await settle()
    gate.respond(last().id, 'allow-session')
    await first
    await gate.authorize(copy('me@a.lan:21'))
    expect(requests(events)).toHaveLength(1)
    const other = gate.authorize(copy('me@c.lan:21')) // 같은 받는 쪽, 다른 보내는 쪽
    await settle()
    expect(requests(events)).toHaveLength(2)
    gate.respond(last().id, 'deny')
    await other.catch(() => undefined)
  })

  // covers: Test-1493
  it('closes the card when the request is cancelled and refuses a call that was already cancelled', async () => {
    const controller = new AbortController()
    const pending = gate.authorize({ ...callOf('x', 'write'), signal: controller.signal })
    const outcome = expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    await settle()
    expect(gate.pendingCount()).toBe(1)
    controller.abort()
    await outcome
    expect(gate.pendingCount()).toBe(0)
    expect(events.at(-1)).toMatchObject({ type: 'closed', reason: 'stopped' })
    // 묻지 않고 실행하는 호출도 취소됐다면 시작하지 않는다
    await expect(
      gate.authorize({ ...callOf('list', 'read'), signal: AbortSignal.abort() })
    ).rejects.toMatchObject({ code: 'CANCELLED' })
  })

  // covers: Test-1493
  it('refuses new calls when too many cards are waiting', async () => {
    const waiting = Array.from({ length: 20 }, () => gate.authorize(callOf('x', 'write')))
    waiting.forEach((p) => p.catch(() => undefined))
    await settle()
    expect(gate.pendingCount()).toBe(20)
    await expect(gate.authorize(callOf('x', 'write'))).rejects.toMatchObject({
      code: 'TOO_MANY_PENDING',
      message: expect.stringContaining('Wait until the user answers')
    })
    expect(gate.pendingCount()).toBe(20)
    gate.cancelAll()
  })

  // covers: Test-1493
  it('closes the cards of a server that disconnects and keeps the others', async () => {
    const a = gate.authorize(
      callOf('rename', 'write', { server: 'me@a.lan:21', from: '/a', to: '/b' })
    )
    const b = gate.authorize(
      callOf('rename', 'write', { server: 'me@b.lan:21', from: '/a', to: '/b' })
    )
    const outcome = expect(a).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    await settle()
    gate.dropServer('me@a.lan:21')
    await outcome
    expect(gate.pendingCount()).toBe(1)
    expect(events.at(-1)).toMatchObject({ type: 'closed', reason: 'disconnected' })
    gate.respond(requests(events)[1].id, 'allow')
    await b
  })

  // covers: Test-1493
  it('does not keep a card when a subscriber throws', async () => {
    gate.subscribe(() => {
      throw new Error('window gone')
    })
    vi.useFakeTimers()
    try {
      await expect(gate.authorize(callOf('x', 'write'))).rejects.toThrow('window gone')
      expect(gate.pendingCount()).toBe(0)
      expect(vi.getTimerCount()).toBe(0) // 보여 주지 못한 카드의 만료 타이머도 남지 않는다
    } finally {
      vi.useRealTimers()
    }
  })

  // covers: Test-1493
  it('ends a call that was being rated when cancelAll ran, without a card', async () => {
    let release = (): void => undefined
    const slow: GateCall = {
      ...callOf('x', 'write'),
      classify: () => new Promise<Risk>((resolve) => (release = () => resolve('write')))
    }
    const pending = gate.authorize(slow)
    const outcome = expect(pending).rejects.toMatchObject({ code: 'STOPPED_BY_USER' })
    await settle()
    gate.cancelAll()
    release()
    await outcome
    expect(requests(events)).toHaveLength(0)
  })

  // covers: Test-1493
  it('lists the cards that wait so a reloaded window can show them again', async () => {
    expect(gate.pending()).toEqual([])
    const pending = gate.authorize(callOf('x', 'write', { path: '/a/f' }))
    await settle()
    expect(gate.pending().map((r) => r.id)).toEqual([last().id])
    gate.respond(last().id, 'allow')
    await pending
    expect(gate.pending()).toEqual([])
  })

  // covers: Test-1494
  it('shows paths safely: escapes controls and direction marks, shortens, and caps the count', async () => {
    const paths = ['/a/invoice\u202Efdp.exe\u200B', '/x/\u0007bell', '/' + 'a'.repeat(5000)]
    const pending = gate.authorize(callOf('delete', 'delete', { paths }))
    await settle()
    const [first, second, third] = last().paths
    expect(first).toBe('/a/invoice\\u{202E}fdp.exe\\u{200B}')
    expect(second).toBe('/x/\\u{7}bell')
    expect(third.length).toBeLessThanOrEqual(200)
    expect(third).toContain('…')
    gate.respond(last().id, 'allow')
    await pending

    const many = gate.authorize(
      callOf('delete', 'delete', { paths: Array.from({ length: 80 }, (_, i) => `/d/${i}`) })
    )
    await settle()
    expect(last().paths).toHaveLength(50)
    expect(last().omitted).toBe(30)
    gate.respond(last().id, 'allow')
    await many
  })

  // covers: Test-1622
  it('sends every path of a long request, up to 2,000, so the card can show all of what it asks to allow', async () => {
    const list = (n: number): string[] => Array.from({ length: n }, (_, i) => `/d/${i}`)
    const some = gate.authorize(callOf('delete', 'delete', { paths: list(80) }))
    await settle()
    expect(last().paths).toHaveLength(50)
    expect(last().fullPaths).toEqual(list(80))
    gate.respond(last().id, 'deny')
    await some.catch(() => undefined)

    const most = gate.authorize(callOf('delete', 'delete', { paths: list(2500) }))
    await settle()
    expect(last().omitted).toBe(2450)
    expect(last().fullPaths).toEqual(list(2000))
    gate.respond(last().id, 'deny')
    await most.catch(() => undefined)

    const few = gate.authorize(callOf('delete', 'delete', { paths: list(50) }))
    await settle()
    expect(last().fullPaths).toBeUndefined()
    gate.respond(last().id, 'deny')
    await few.catch(() => undefined)
  })

  // covers: Test-1494
  it('escapes invisible filler, separator, tag and space characters, and keeps ordinary text', async () => {
    const odd = [
      'a\u00A0b', // 줄 바꾸지 않는 공백
      'a\u3000b', // 전각 공백
      'a\u2028b', // 줄 구분
      'a\u00ADb', // 보이지 않는 하이픈
      'a\u3164b', // 한글 채움 문자
      'a\u034Fb',
      'a\uFE0Fb', // 변이 선택자
      'a\u{E0041}b', // 태그 문자
      'a\u2800b', // 점자 빈칸
      'a\u17B4b',
      'a\u180Bb',
      'a\uFFFCb'
    ]
    const pending = gate.authorize(callOf('delete', 'delete', { paths: [...odd, '/문서/a b.txt'] }))
    await settle()
    const shown = last().paths
    for (const path of shown.slice(0, odd.length)) expect(path).toMatch(/^a\\u\{[0-9A-F]+\}b$/)
    expect(shown.at(-1)).toBe('/문서/a b.txt')
    gate.respond(last().id, 'allow')
    await pending
  })

  // covers: Test-1493
  it('hands out copies of the waiting cards', async () => {
    const pending = gate.authorize(callOf('x', 'write', { path: '/a/f' }))
    await settle()
    gate.pending()[0].paths.push('/injected')
    expect(gate.pending()[0].paths).toEqual(['/a/f'])
    gate.respond(last().id, 'allow')
    await pending
  })

  // covers: Test-1494
  it('puts the chmod mode and the jobs a retry or cancel touches on the card', async () => {
    const chmod = gate.authorize(callOf('chmod', 'write', { path: '/a', mode: '777' }))
    await settle()
    expect(last().mode).toBe('777')
    gate.respond(last().id, 'allow')
    await chmod

    const job = { id: 'j1', server: 'me@a.lan:21', remotePath: '/pub/a.txt', sourcePath: undefined }
    const retry = gate.authorize({
      ...callOf('retry_jobs', 'overwrite', { ids: ['j1'] }),
      deps: { transfers: { getAll: () => [job] } } as never
    })
    await settle()
    expect(last().jobIds).toEqual(['j1'])
    expect(last().paths).toEqual(['/pub/a.txt'])
    expect(last().server).toBe('me@a.lan:21')
    gate.respond(last().id, 'allow')
    await retry
  })

  // covers: Test-1495
  it('asks again for a higher rating than the one that was allowed for the session', async () => {
    const upload = (risk: Risk): GateCall =>
      callOf('upload', risk, { server: 'me@a.lan:21', remoteDir: '/d', localPaths: ['/l/a'] })
    const first = gate.authorize(upload('upload'))
    await settle()
    gate.respond(last().id, 'allow-session')
    await first
    await gate.authorize(upload('upload')) // 같은 등급은 묻지 않는다
    expect(requests(events)).toHaveLength(1)
    const over = gate.authorize(upload('overwrite'))
    await settle()
    expect(requests(events)).toHaveLength(2)
    gate.respond(last().id, 'deny')
    await over.catch(() => undefined)
  })

  // covers: Test-1495
  it('asks when only one of several folders is allowed and when a call has no folder', async () => {
    const first = gate.authorize(callOf('rename', 'write', { from: '/d/proj/a', to: '/d/proj/b' }))
    await settle()
    gate.respond(last().id, 'allow-session')
    await first
    for (const input of [{ from: '/d/proj/c', to: '/other/d' }, {}]) {
      const pending = gate.authorize(callOf('rename', 'write', input))
      await settle()
      gate.respond(last().id, 'deny')
      await pending.catch(() => undefined)
    }
    expect(requests(events)).toHaveLength(3)
  })

  // covers: Test-1495
  it('runs a call that needs no card on the server it was pinned to, even if the last used connection changes while it is rated', async () => {
    const [a, b] = ['me@a.lan:21', 'me@b.lan:21']
    const deps = {
      target: { last: a },
      connections: { connectedKeys: () => [a, b], get: (key: string) => ({ key }) }
    }
    gate.setPreset('edit')
    const input = await gate.authorize({
      ...callOf('create_directory', 'write', { path: '/x' }),
      pinKeys: ['server'],
      deps: deps as never,
      classify: async () => {
        deps.target.last = b
        return 'write'
      }
    })
    expect(input.server).toBe(a)
  })

  // covers: Test-1496
  it('lets a card expire after the user stays away, and ends the call with TIMEOUT', async () => {
    vi.useFakeTimers()
    try {
      const pending = gate.authorize(callOf('x', 'write'))
      const outcome = expect(pending).rejects.toMatchObject({ code: 'TIMEOUT' })
      await vi.advanceTimersByTimeAsync(CARD_EXPIRES_MS - 1)
      expect(gate.pendingCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(2)
      await outcome
      expect(gate.pendingCount()).toBe(0)
      expect(events.at(-1)).toMatchObject({ type: 'closed', reason: 'expired' })
      // 응답한 카드의 타이머는 남지 않는다
      const answered = gate.authorize(callOf('x', 'write'))
      await vi.advanceTimersByTimeAsync(0)
      gate.respond(last().id, 'allow')
      await answered
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  // covers: Test-1497
  it('gives no session allowance to connect, whose server is a saved id and not a connection key', async () => {
    const first = gate.authorize(callOf('connect', 'write', { server: 1, path: '/a/b' }))
    await settle()
    expect(last().canAllowSession).toBe(false)
    gate.respond(last().id, 'allow-session')
    await first
    const second = gate.authorize(callOf('connect', 'write', { server: 2, path: '/a/c' }))
    await settle()
    expect(requests(events)).toHaveLength(2)
    gate.respond(last().id, 'deny')
    await second.catch(() => undefined)
  })

  // covers: Test-1498
  it('closes every card when a subscriber throws on the closed event', async () => {
    const a = gate.authorize(callOf('x', 'write', { path: '/a/f' }))
    const b = gate.authorize(callOf('x', 'write', { path: '/b/f' }))
    const outcomes = [a, b].map((p) => expect(p).rejects.toMatchObject({ code: 'STOPPED_BY_USER' }))
    await settle()
    gate.subscribe((event) => {
      if (event.type === 'closed') throw new Error('window gone')
    })
    gate.cancelAll()
    await Promise.all(outcomes)
    expect(gate.pendingCount()).toBe(0)

    const answered = gate.authorize(callOf('x', 'write'))
    await settle()
    expect(() => gate.respond(last().id, 'allow')).not.toThrow()
    await answered
  })

  // covers: Test-1499
  it('shows the server of each job on a card and closes it when any of those servers disconnects', async () => {
    const jobs = [
      { id: 'j1', server: 'me@a.lan:21', remotePath: '/pub/a.txt', sourcePath: undefined },
      { id: 'j2', server: 'me@b.lan:21', remotePath: '/pub/b.txt', sourcePath: undefined }
    ]
    const retry = gate.authorize({
      ...callOf('retry_jobs', 'overwrite', { ids: ['j1', 'j2'] }),
      deps: { transfers: { getAll: () => jobs } } as never
    })
    const outcome = expect(retry).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    await settle()
    expect(last().jobs).toEqual([
      { server: 'me@a.lan:21', path: '/pub/a.txt' },
      { server: 'me@b.lan:21', path: '/pub/b.txt' }
    ])
    gate.dropServer('me@b.lan:21')
    await outcome
    expect(gate.pendingCount()).toBe(0)
  })

  // covers: Test-1500
  it('leaves no session allowance and starts nothing when cancelAll runs while the answer is being applied', async () => {
    const first = gate.authorize(callOf('rename', 'write', { from: '/d/a', to: '/d/b' }))
    await settle()
    const request = last()
    const outcome = expect(first).rejects.toMatchObject({ code: 'STOPPED_BY_USER' })
    gate.respond(request.id, 'allow-session')
    gate.cancelAll() // 응답은 이미 약속을 풀었지만 호출은 아직 이어지지 않았다
    await outcome
    const again = gate.authorize(callOf('rename', 'write', { from: '/d/c', to: '/d/e' }))
    await settle()
    expect(requests(events)).toHaveLength(2) // 허용이 남아 있다면 묻지 않았을 것이다
    gate.respond(last().id, 'deny')
    await again.catch(() => undefined)
  })

  // covers: Test-1501
  it('judges the root and the session folder on a normalized path', async () => {
    await expect(
      gate.authorize(callOf('delete', 'delete', { paths: ['/data/..'] }))
    ).rejects.toMatchObject({ code: 'INVALID_PATH' })
    const upload = gate.authorize(
      callOf('upload', 'upload', {
        server: 'me@a.lan:21',
        remoteDir: '/data/..',
        localPaths: ['/l/a']
      })
    )
    await settle()
    expect(last().canAllowSession).toBe(false)
    gate.respond(last().id, 'deny')
    await upload.catch(() => undefined)
  })

  // covers: Test-1502
  it('drops a copy allowance when the source server disconnects, and allows folders that start with two dots', async () => {
    const copy = (): GateCall =>
      callOf('copy_between_servers', 'upload', {
        sourceServer: 'me@a.lan:21',
        server: 'me@b.lan:21',
        destDir: '/pub',
        remotePaths: ['/x']
      })
    const first = gate.authorize(copy())
    await settle()
    gate.respond(last().id, 'allow-session')
    await first
    gate.dropServer('me@a.lan:21')
    const again = gate.authorize(copy())
    await settle()
    expect(requests(events)).toHaveLength(2)
    gate.respond(last().id, 'deny')
    await again.catch(() => undefined)

    const dots = (path: string): GateCall =>
      callOf('create_directory', 'write', { server: 'me@a.lan:21', path })
    const grant = gate.authorize(dots('/pub/a'))
    await settle()
    gate.respond(last().id, 'allow-session')
    await grant
    await gate.authorize(dots('/pub/..cache/b'))
    expect(requests(events)).toHaveLength(3)
  })

  // covers: Test-1503
  it('asks again when the user turned the rating to always ask, even inside a session allowance', async () => {
    const chmod = (): GateCall =>
      callOf('chmod', 'write', { server: 'me@a.lan:21', path: '/d/a', mode: '644' })
    const first = gate.authorize(chmod())
    await settle()
    gate.respond(last().id, 'allow-session')
    await first
    await gate.authorize(chmod()) // 허용 범위 안이라 묻지 않는다
    expect(requests(events)).toHaveLength(1)
    gate.setOverride('write', false)
    const again = gate.authorize(chmod())
    await settle()
    expect(requests(events)).toHaveLength(2)
    gate.respond(last().id, 'deny')
    await again.catch(() => undefined)
  })

  // covers: Test-1504
  it('takes the folder of a path after normalizing it, not before', async () => {
    const chmod = (path: string): GateCall =>
      callOf('chmod', 'write', { server: 'me@a.lan:21', path, mode: '644' })
    const first = gate.authorize(chmod('/team/private/approved/file'))
    await settle()
    gate.respond(last().id, 'allow-session')
    await first
    const outside = gate.authorize(chmod('/team/private/approved/..'))
    await settle()
    expect(requests(events)).toHaveLength(2) // 정규화하면 /team/private라 허용 밖이다
    gate.respond(last().id, 'deny')
    await outside.catch(() => undefined)
  })

  // covers: Test-1505
  it('starts nothing and keeps no allowance when the user stops the call as the answer arrives', async () => {
    let stop = (): void => undefined
    const stopped = new Promise<void>((resolve) => (stop = resolve))
    const call = (): GateCall => ({
      ...callOf('rename', 'write', { server: 'me@a.lan:21', from: '/d/a', to: '/d/b' }),
      stopped
    })
    const first = gate.authorize(call())
    const outcome = expect(first).rejects.toMatchObject({ code: 'STOPPED_BY_USER' })
    await settle()
    gate.respond(last().id, 'allow-session')
    stop() // 응답이 처리되기 전에 사용자가 중지했다
    await outcome
    const again = gate.authorize({
      ...callOf('rename', 'write', { server: 'me@a.lan:21', from: '/d/c', to: '/d/e' })
    })
    await settle()
    expect(requests(events)).toHaveLength(2) // 남은 허용이 있다면 묻지 않았을 것이다
    gate.respond(last().id, 'deny')
    await again.catch(() => undefined)
  })

  // covers: Test-1506
  it('does not carry an approval over to a new connection that was made while it was rated again', async () => {
    let release = (): void => undefined
    let rated = 0
    const slow: GateCall = {
      ...callOf('rename', 'write', { server: 'me@a.lan:21', from: '/d/a', to: '/d/b' }),
      classify: () =>
        ++rated === 1
          ? Promise.resolve('write')
          : new Promise<Risk>((resolve) => (release = () => resolve('write')))
    }
    const pending = gate.authorize(slow)
    const outcome = expect(pending).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    await settle()
    gate.respond(last().id, 'allow') // 승인 뒤 재분류가 시작된다
    await settle()
    gate.dropServer('me@a.lan:21') // 그 사이 연결이 끊긴다
    release()
    await outcome
  })

  // covers: Test-1494
  it('escapes the paths of the jobs on a card too', async () => {
    const job = {
      id: 'j1',
      server: 'me@a.lan:21',
      remotePath: '/a/x\u202Ey\nz',
      sourcePath: undefined
    }
    const retry = gate.authorize({
      ...callOf('retry_jobs', 'overwrite', { ids: ['j1'] }),
      deps: { transfers: { getAll: () => [job] } } as never
    })
    await settle()
    expect(last().jobs?.[0].path).toBe('/a/x\\u{202E}y\\u{A}z')
    gate.respond(last().id, 'allow')
    await retry
  })

  // covers: Test-1495
  it('does not trust a stored override that turns off questions for overwrite or delete', () => {
    const store = memory()
    store.set('agentOverrides', JSON.stringify({ delete: true, overwrite: true, write: true }))
    expect(createApprovalGate(store).policy().overrides).toEqual({ write: true })
  })

  // covers: Test-1508
  it('keys a session allowance of copy_between_servers on the source folder too', async () => {
    const copy = (remotePaths: string[]): GateCall =>
      callOf('copy_between_servers', 'upload', {
        sourceServer: 'me@a.lan:21',
        server: 'me@b.lan:21',
        destDir: '/pub',
        remotePaths
      })
    const first = gate.authorize(copy(['/public/x']))
    await settle()
    gate.respond(last().id, 'allow-session')
    await first
    await gate.authorize(copy(['/public/y']))
    expect(requests(events)).toHaveLength(1)
    const other = gate.authorize(copy(['/private/y'])) // 같은 서버 쌍, 다른 보내는 폴더
    await settle()
    expect(requests(events)).toHaveLength(2)
    gate.respond(last().id, 'deny')
    await other.catch(() => undefined)
    const spread = gate.authorize(copy(['/public/a', '/private/b'])) // 폴더가 둘이면 세션 허용이 없다
    await settle()
    expect(last().canAllowSession).toBe(false)
    gate.respond(last().id, 'deny')
    await spread.catch(() => undefined)
  })

  // covers: Test-1509
  it('resolves the jobs of a batch id on the card of retry_jobs', async () => {
    const job = { id: 'j1', batchId: 'b1', server: 'me@a.lan:21', remotePath: '/a/x' }
    const retry = gate.authorize({
      ...callOf('retry_jobs', 'overwrite', { ids: ['b1'] }),
      deps: { transfers: { getAll: () => [job] } } as never
    })
    await settle()
    expect(last().server).toBe('me@a.lan:21')
    expect(last().jobs?.[0].path).toBe('/a/x')
    gate.respond(last().id, 'allow')
    await retry
  })

  // covers: Test-1510
  it('shows the destination folder on the card even when many source paths come first', async () => {
    const remotePaths = Array.from({ length: 80 }, (_, i) => `/src/f${i}`)
    const pending = gate.authorize(
      callOf('download', 'write', {
        server: 'me@a.lan:21',
        remotePaths,
        localDir: '/Users/me/Documents/x'
      })
    )
    await settle()
    expect(last().paths).toContain('/Users/me/Documents/x')
    expect(last().omitted).toBeGreaterThan(0)
    gate.respond(last().id, 'deny')
    await pending.catch(() => undefined)
  })

  // covers: Test-1511
  it('does not offer a session allowance while the rating is set to always ask', async () => {
    gate.setOverride('write', false)
    const pending = gate.authorize(
      callOf('chmod', 'write', { server: 'me@a.lan:21', path: '/d/a', mode: '644' })
    )
    await settle()
    expect(last().canAllowSession).toBe(false)
    gate.respond(last().id, 'deny')
    await pending.catch(() => undefined)
  })

  // covers: Test-1512
  it('does not carry an approval of retry_jobs over to a connection made while it was rated again', async () => {
    let release = (): void => undefined
    let rated = 0
    const job = { id: 'j1', server: 'me@a.lan:21', remotePath: '/a/x' }
    const slow: GateCall = {
      ...callOf('retry_jobs', 'overwrite', { ids: ['j1'] }),
      deps: { transfers: { getAll: () => [job] } } as never,
      classify: () =>
        ++rated === 1
          ? Promise.resolve('overwrite')
          : new Promise<Risk>((resolve) => (release = () => resolve('overwrite')))
    }
    const pending = gate.authorize(slow)
    const outcome = expect(pending).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    await settle()
    gate.respond(last().id, 'allow')
    await settle()
    gate.dropServer('me@a.lan:21')
    release()
    await outcome
  })

  // covers: Test-1514
  it('runs a batch retry on the jobs the card showed, not on jobs that joined the batch later', async () => {
    const jobs = [{ id: 'j1', batchId: 'b1', server: 'me@a.lan:21', remotePath: '/a/x' }]
    const retry = gate.authorize({
      ...callOf('retry_jobs', 'overwrite', { ids: ['b1', 'op-9'] }),
      deps: { transfers: { getAll: () => jobs } } as never
    })
    await settle()
    jobs.push({ id: 'j2', batchId: 'b1', server: 'me@c.lan:21', remotePath: '/c/y' })
    gate.respond(last().id, 'allow')
    expect((await retry).ids).toEqual(['j1', 'op-9'])
  })

  // covers: Test-1515
  it('limits the jobs listed on a card like the paths', async () => {
    const jobs = Array.from({ length: 80 }, (_, i) => ({
      id: `j${i}`,
      server: 'me@a.lan:21',
      remotePath: `/a/${i}`
    }))
    const retry = gate.authorize({
      ...callOf('retry_jobs', 'overwrite', { ids: jobs.map((j) => j.id) }),
      deps: { transfers: { getAll: () => jobs } } as never
    })
    await settle()
    expect(last().jobs).toHaveLength(50)
    gate.respond(last().id, 'deny')
    await retry.catch(() => undefined)
  })

  // covers: Test-1523
  it('keeps one job of every server on a card and closes it when a server of the cut-off jobs disconnects', async () => {
    const jobs = [
      ...Array.from({ length: 60 }, (_, i) => ({
        id: `a${i}`,
        server: 'me@a.lan:21',
        remotePath: `/a/${i}`
      })),
      { id: 'b0', server: 'me@b.lan:21', remotePath: '/b/x' }
    ]
    const retry = gate.authorize({
      ...callOf('retry_jobs', 'overwrite', { ids: jobs.map((j) => j.id) }),
      deps: { transfers: { getAll: () => jobs } } as never
    })
    const outcome = expect(retry).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    await settle()
    expect(last().jobs).toHaveLength(50)
    expect(last().jobs).toContainEqual({ server: 'me@b.lan:21', path: '/b/x' })
    expect(last().paths).toContain('/b/x')
    expect(last().servers).toEqual(['me@a.lan:21', 'me@b.lan:21'])
    gate.dropServer('me@b.lan:21')
    await outcome
    expect(gate.pendingCount()).toBe(0)
  })

  // covers: Test-1524
  it('does not give a session allowance for a home folder spelled in another case', async () => {
    const upload = (localPaths: string[]): GateCall =>
      callOf('upload', 'upload', { server: 'me@a.lan:21', remoteDir: '/incoming', localPaths })
    const spellings = [homedir().toUpperCase()]
    if (/k/i.test(homedir())) spellings.push(homedir().replace(/k/i, '\u212A'))
    for (const home of spellings) {
      const pending = gate.authorize(upload([path.join(home, 'a.txt')]))
      await settle()
      expect(last().canAllowSession).toBe(false)
      gate.respond(last().id, 'deny')
      await pending.catch(() => undefined)
    }
    const sub = gate.authorize(upload([path.join(homedir(), 'proj', 'a.txt')]))
    await settle()
    expect(last().canAllowSession).toBe(true)
    gate.respond(last().id, 'deny')
    await sub.catch(() => undefined)
  })

  // covers: Test-1513
  it('escapes every default-ignorable character in a path', async () => {
    const pending = gate.authorize(
      callOf('chmod', 'write', { path: '/a/\u180f\u2065b', mode: '644' })
    )
    await settle()
    expect(last().paths[0]).toBe('/a/\\u{180F}\\u{2065}b')
    gate.respond(last().id, 'deny')
    await pending.catch(() => undefined)
  })

  // covers: Test-1516
  it('keys a session allowance of upload on the local source folder too', async () => {
    const upload = (localPaths: string[]): GateCall =>
      callOf('upload', 'upload', { server: 'me@a.lan:21', remoteDir: '/incoming', localPaths })
    const first = gate.authorize(upload(['/Users/me/proj/log.txt']))
    await settle()
    expect(last().canAllowSession).toBe(true)
    gate.respond(last().id, 'allow-session')
    await first
    // 같은 폴더의 다른 파일과 그 하위는 허용 안이다
    await gate.authorize(upload(['/Users/me/proj/a.txt', '/Users/me/proj/sub/b.txt']))
    expect(requests(events)).toHaveLength(1)
    // 다른 로컬 폴더의 파일은 같은 원격 폴더로 가도 다시 묻는다
    const other = gate.authorize(upload(['/Users/me/private/key.txt']))
    await settle()
    expect(requests(events)).toHaveLength(2)
    gate.respond(last().id, 'deny')
    await other.catch(() => undefined)
    // 원본 폴더가 둘이거나 루트나 홈이면 세션 허용을 주지 않는다
    for (const spread of [
      ['/Users/me/proj/a.txt', '/Users/me/other/b.txt'],
      ['/a.txt'],
      [path.join(homedir(), 'a.txt')]
    ]) {
      const pending = gate.authorize(upload(spread))
      await settle()
      expect(last().canAllowSession).toBe(false)
      gate.respond(last().id, 'deny')
      await pending.catch(() => undefined)
    }
  })

  // covers: Test-1518
  it('ends a call the agent cancelled with CANCELLED, not with STOPPED_BY_USER', async () => {
    const controller = new AbortController()
    const cancelled = gate.authorize({ ...callOf('x', 'write'), signal: controller.signal })
    const outcome = expect(cancelled).rejects.toMatchObject({ code: 'CANCELLED' })
    await settle()
    controller.abort()
    await outcome
    // 이미 취소된 신호로 분류가 끝나지 않아도 CANCELLED로 끝난다
    await expect(
      gate.authorize({
        ...callOf('x', 'read'),
        classify: () => new Promise<Risk>(() => undefined),
        signal: AbortSignal.abort()
      })
    ).rejects.toMatchObject({ code: 'CANCELLED' })
    let stop = (): void => undefined
    const stopped = new Promise<void>((resolve) => (stop = resolve))
    const halted = gate.authorize({ ...callOf('x', 'write'), stopped })
    const other = expect(halted).rejects.toMatchObject({ code: 'STOPPED_BY_USER' })
    await settle()
    stop()
    await other
  })

  // covers: Test-1520
  it('escapes the job ids and an unknown server reference on a card', async () => {
    const retry = gate.authorize({
      ...callOf('retry_jobs', 'overwrite', { ids: ['j\u202E1'] }),
      deps: { transfers: { getAll: () => [] } } as never
    })
    await settle()
    expect(last().jobIds).toEqual(['j\\u{202E}1'])
    gate.respond(last().id, 'deny')
    await retry.catch(() => undefined)
    const connect = gate.authorize({
      ...callOf('connect', 'write', { server: 'x\u202Ey' }),
      deps: { db: undefined } as never
    })
    await settle()
    expect(last().server).toBe('x\\u{202E}y')
    gate.respond(last().id, 'deny')
    await connect.catch(() => undefined)
  })

  // covers: Test-1521
  it('does not record a session allowance the card did not offer', async () => {
    const copy = (remotePaths: string[]): GateCall =>
      callOf('copy_between_servers', 'upload', {
        sourceServer: 'me@a.lan:21',
        server: 'me@b.lan:21',
        destDir: '/pub',
        remotePaths
      })
    // 보내는 폴더가 둘이거나 루트이면 카드는 세션 허용을 주지 않는다: 그래도 allow-session이 와도 기록하지 않는다
    for (const unscoped of [['/public/a', '/private/b'], ['/x']]) {
      const first = gate.authorize(copy(unscoped))
      await settle()
      expect(last().canAllowSession).toBe(false)
      gate.respond(last().id, 'allow-session')
      await first
      const before = requests(events).length
      const next = gate.authorize(copy(['/public/y']))
      await settle()
      expect(requests(events)).toHaveLength(before + 1)
      gate.respond(last().id, 'deny')
      await next.catch(() => undefined)
    }
    // 항상 묻기로 지정한 동안 온 allow-session은 되돌린 뒤에도 남지 않는다
    gate.setOverride('write', false)
    const write = callOf('chmod', 'write', { server: 'me@a.lan:21', path: '/d/a', mode: '644' })
    const asked = gate.authorize(write)
    await settle()
    gate.respond(last().id, 'allow-session')
    await asked
    gate.setOverride('write', null)
    const before = requests(events).length
    const again = gate.authorize(write)
    await settle()
    expect(requests(events)).toHaveLength(before + 1)
    gate.respond(last().id, 'deny')
    await again.catch(() => undefined)
  })
})

/** 내장 토큰 호출은 도구가 시작되기 전에 게이트를 거친다. */
describe('the gate in the tool server', () => {
  let h: Harness
  let gate: ApprovalGate
  let events: GateEvent[]
  const builtin = (extra: Partial<McpToolDeps> = {}): ReturnType<typeof connectClient> =>
    connectClient({ ...h.deps, audience: 'builtin', gate, ...extra })
  const answerNext = async (answer: 'allow' | 'deny' | 'allow-session'): Promise<void> => {
    for (let i = 0; i < 50 && requests(events).length === 0; i++) await settle()
    gate.respond(requests(events).at(-1)!.id, answer)
  }

  beforeEach(() => {
    h = createHarness()
    gate = createApprovalGate(memory())
    events = watch(gate)
  })

  // covers: Test-1403
  it('does not start the tool until the user approves', async () => {
    const client = await builtin()
    const running = call(client, 'create_directory', { path: '/made' })
    for (let i = 0; i < 20; i++) await settle()
    expect(requests(events)).toHaveLength(1)
    expect(h.remote.nodes.has('/made')).toBe(false)
    await answerNext('allow')
    expect((await running).isError).toBeFalsy()
    expect(h.remote.nodes.has('/made')).toBe(true)
  })

  // covers: Test-1404
  it('returns DENIED_BY_USER as an error and leaves the server untouched', async () => {
    const client = await builtin()
    const running = call(client, 'create_directory', { path: '/made' })
    await answerNext('deny')
    const result = await running
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('DENIED_BY_USER')
    expect(h.remote.nodes.has('/made')).toBe(false)
  })

  // covers: Test-1405
  it('ends a waiting call with STOPPED_BY_USER when the user stops the agent', async () => {
    let stop = (): void => undefined
    const stopped = new Promise<void>((resolve) => (stop = resolve))
    const activity = {
      begin: () => ({
        stopped,
        isStopped: () => false,
        track: () => undefined,
        end: () => undefined
      })
    } as unknown as McpToolDeps['activity']
    const client = await builtin({ activity })
    const running = call(client, 'create_directory', { path: '/made' })
    for (let i = 0; i < 20; i++) await settle()
    expect(gate.pendingCount()).toBe(1)
    stop()
    const result = await running
    expect(textOf(result)).toContain('STOPPED_BY_USER')
    expect(gate.pendingCount()).toBe(0)
    expect(h.remote.nodes.has('/made')).toBe(false)
  })

  // covers: Test-1406
  it('runs on the server the card showed, even if the last used connection changes', async () => {
    const other = 'me@other.lan:21'
    const otherRemote = h.connections.add(other).setOffline() // 처음에는 연결이 하나뿐이다
    const client = await builtin()
    const running = call(client, 'create_directory', { path: '/made' })
    for (let i = 0; i < 20; i++) await settle()
    expect(requests(events)[0].server).toBe('me@nas.local:21')
    // 승인을 기다리는 사이 다른 서버도 연결되고 그 서버가 마지막 사용 연결이 된다
    Object.assign(otherRemote, { connected: true, status: 'connected' })
    h.deps.target.last = other
    await answerNext('allow')
    expect((await running).isError).toBeFalsy()
    expect(h.remote.nodes.has('/made')).toBe(true)
    expect(otherRemote.nodes.has('/made')).toBe(false)
  })

  // covers: Test-1407
  it('does not gate calls that come in on an external token', async () => {
    const client = await connectClient({ ...h.deps, gate })
    const result = await call(client, 'create_directory', { path: '/made' })
    expect(result.isError).toBeFalsy()
    expect(requests(events)).toHaveLength(0)
    expect(h.remote.nodes.has('/made')).toBe(true)
  })

  // covers: Test-1410
  it('refuses to delete the home folder or the root with no card, even in auto', async () => {
    gate.setPreset('auto', { confirmed: true })
    // 허용 폴더가 있어도(현실의 설정) 홈과 루트는 허용 폴더 밖이라는 이유가 아니라 홈 규칙으로 거절된다
    const client = await builtin({ allowedRoots: () => [path.join(homedir(), 'Documents')] })
    for (const paths of [[homedir()], [path.dirname(homedir())], ['/']]) {
      const result = await call(client, 'local_delete', { paths })
      expect(result.isError).toBe(true)
    }
    const remote = await call(client, 'delete', { paths: ['/'] })
    expect(remote.isError).toBe(true)
    expect(requests(events)).toHaveLength(0)
  })

  // covers: Test-1492
  it('resolves the destination of copy_between_servers like an external call when server is omitted', async () => {
    const nas = connKey('nas.local', 21, 'me')
    const backup = connKey('backup.local', 21, 'me')
    h.connections.add(backup).addDir('/dest')
    h.remote.addDir('/photos').addFile('/photos/a.jpg', 10)
    gate.setPreset('edit') // 서버 간 복사는 업로드 등급이라 묻지 않고 실행된다
    const client = await builtin()
    for (const lastUsed of [undefined, nas, backup]) {
      h.deps.target.last = lastUsed
      h.hub.enqueueRelay.mockClear()
      const result = await call(client, 'copy_between_servers', {
        sourceServer: nas,
        remotePaths: ['/photos'],
        destDir: '/dest'
      })
      expect(result.isError).toBeFalsy()
      expect(h.hub.enqueueRelay.mock.calls[0].slice(0, 2)).toEqual([nas, backup])
    }
  })

  // covers: Test-1492
  it('runs copy_between_servers on the destination it was pinned to, even if the last used connection changes while it is rated', async () => {
    const nas = connKey('nas.local', 21, 'me')
    const backup = connKey('backup.local', 21, 'me')
    const third = connKey('third.local', 21, 'me')
    const backupRemote = h.connections.add(backup).addDir('/dest')
    h.connections.add(third).addDir('/dest')
    h.remote.addDir('/photos').addFile('/photos/a.jpg', 10)
    gate.setPreset('edit')
    h.deps.target.last = backup
    const list = backupRemote.list.getMockImplementation()!
    backupRemote.list.mockImplementation(async (dir: string) => {
      h.deps.target.last = third // 분류가 기다리는 동안 마지막 사용 연결이 바뀐다
      return list(dir)
    })
    const client = await builtin()
    const result = await call(client, 'copy_between_servers', {
      sourceServer: nas,
      remotePaths: ['/photos'],
      destDir: '/dest'
    })
    expect(result.isError).toBeFalsy()
    expect(h.deps.target.last).toBe(third)
    expect(h.hub.enqueueRelay.mock.calls[0].slice(0, 2)).toEqual([nas, backup])
  })

  // covers: Test-1494
  it('shows the resolved server on the card of connect', async () => {
    const id = addServer(h.db, { host: 'files.example', port: 2121, user: 'ann' })
    const client = await builtin()
    const running = call(client, 'connect', { server: id })
    for (let i = 0; i < 20 && requests(events).length === 0; i++) await settle()
    expect(requests(events)[0].server).toBe('ann@files.example:2121')
    await answerNext('deny')
    await running
  })

  // covers: Test-1519
  it('tells the agent not to retry an expired or cancelled call', async () => {
    for (const [code, expected] of [
      ['TIMEOUT', 'Do not retry'],
      ['CANCELLED', 'was cancelled']
    ]) {
      const stub = {
        ...gate,
        authorize: () => Promise.reject(new AgentError(code, 'x'))
      } as ApprovalGate
      const client = await builtin({ gate: stub })
      const result = await call(client, 'create_directory', { path: '/made' })
      expect(textOf(result)).toContain(`${code}:`)
      expect(textOf(result)).toContain(expected)
      expect(textOf(result)).not.toContain('Retry once')
    }
  })

  // covers: Test-1522
  it('releases the waiting entry of a call once it ends', async () => {
    const client = await builtin()
    const running = call(client, 'create_directory', { path: '/made' })
    for (let i = 0; i < 20 && requests(events).length === 0; i++) await settle()
    expect(waitingCount()).toBe(1)
    await answerNext('allow')
    await running
    expect(waitingCount()).toBe(0)
  })

  it('refuses to build a builtin server without a gate', async () => {
    const client = await connectClient({ ...h.deps, audience: 'builtin' }).catch((e) => e)
    expect(client).toBeInstanceOf(Error)
  })
})

describe('approvalGate session allowances', () => {
  let gate: ApprovalGate
  let events: GateEvent[]
  beforeEach(() => {
    gate = createApprovalGate(memory())
    events = watch(gate)
  })
  const mkdir = (path: string, server = 'me@h:21'): Promise<unknown> =>
    gate.authorize(callOf('create_directory', 'write', { path, server }))
  const answer = async (a: 'allow' | 'allow-session'): Promise<void> => {
    await settle()
    gate.respond(requests(events).at(-1)!.id, a)
  }

  // covers: Test-1577
  it('lists what the user allowed for the session and revokes one, so the same call asks again', async () => {
    const first = mkdir('/site/a')
    await answer('allow-session')
    await first
    expect(gate.grants()).toEqual([
      expect.objectContaining({
        id: expect.any(String),
        tool: 'create_directory',
        risk: 'write',
        server: 'me@h:21',
        dir: '/site'
      })
    ])
    // 목록을 고쳐도 게이트 안의 허용은 그대로다
    gate.grants()[0].dir = '/elsewhere'
    expect(gate.grants()[0].dir).toBe('/site')

    await mkdir('/site/b')
    expect(requests(events)).toHaveLength(1)

    events.length = 0
    expect(gate.revokeGrant(gate.grants()[0].id)).toBe(true)
    expect(events).toEqual([{ type: 'grants' }])
    expect(gate.grants()).toEqual([])
    expect(gate.revokeGrant('nope')).toBe(false)

    const again = mkdir('/site/c')
    await settle()
    expect(requests(events)).toHaveLength(1)
    gate.respond(requests(events)[0].id, 'allow')
    await again
  })

  // covers: Test-1577
  it('announces the change when a lost connection takes its allowances away, and a plain allow adds none', async () => {
    const plain = mkdir('/x/a')
    await answer('allow')
    await plain
    expect(gate.grants()).toEqual([])
    expect(events.filter((e) => e.type === 'grants')).toEqual([])

    const granted = mkdir('/site/a')
    await answer('allow-session')
    await granted
    expect(events.filter((e) => e.type === 'grants')).toHaveLength(1)

    gate.dropServer('other@h:21')
    expect(events.filter((e) => e.type === 'grants')).toHaveLength(1)
    gate.dropServer('me@h:21')
    expect(events.filter((e) => e.type === 'grants')).toHaveLength(2)
    expect(gate.grants()).toEqual([])
  })

  // covers: Test-1577
  it('keeps the allowance when a listener throws on the change event', async () => {
    gate.subscribe((e) => {
      if (e.type === 'grants') throw new Error('window gone')
    })
    const run = mkdir('/site/a')
    await answer('allow-session')
    await run
    expect(gate.grants()).toHaveLength(1)
    expect(gate.revokeGrant(gate.grants()[0].id)).toBe(true)
  })
})
