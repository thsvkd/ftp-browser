import { beforeEach, describe, expect, it } from 'vitest'
import { homedir } from 'os'
import {
  createApprovalGate,
  type ApprovalGate,
  type ApprovalRequest,
  type GateCall,
  type GateEvent
} from './approvalGate'
import type { Risk } from './riskPolicy'
import {
  call,
  connectClient,
  createHarness,
  textOf,
  type Harness
} from './__fixtures__/agentHarness'
import type { McpToolDeps } from './mcpTools'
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
  it('modo "모두 확인" runs only reads by itself and waits for the rest', async () => {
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
  it('returns to "모두 확인" after a restart even if auto was on', () => {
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
    const client = await builtin({ allowedRoots: () => [] })
    for (const paths of [[homedir()], ['/']]) {
      const result = await call(client, 'local_delete', { paths })
      expect(result.isError).toBe(true)
    }
    const remote = await call(client, 'delete', { paths: ['/'] })
    expect(remote.isError).toBe(true)
    expect(requests(events)).toHaveLength(0)
  })

  it('refuses to build a builtin server without a gate', async () => {
    const client = await connectClient({ ...h.deps, audience: 'builtin' }).catch((e) => e)
    expect(client).toBeInstanceOf(Error)
  })
})
