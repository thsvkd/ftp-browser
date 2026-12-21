import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import Database from 'better-sqlite3'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { McpService, type Audience } from './McpService'
import { createMcpToolServer } from './mcpTools'
import { createApprovalGate, type ApprovalGate } from './approvalGate'
import { createHarness, type Harness } from './__fixtures__/agentHarness'

let db: Database.Database
let service: McpService
let userData: string
let gate: ApprovalGate
let h: Harness

beforeEach(async () => {
  db = new Database(':memory:')
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  userData = mkdtempSync(join(tmpdir(), 'ftpb-cancel-'))
  h = createHarness()
  gate = createApprovalGate()
  service = new McpService(
    db,
    (audience: Audience) =>
      createMcpToolServer(audience === 'builtin' ? { ...h.deps, audience, gate } : h.deps),
    0,
    { userDataDir: userData, version: '0.0.0-test' }
  )
  await service.setEnabled(true)
})

afterEach(async () => {
  gate.cancelAll()
  await service.stop()
  db.close()
  rmSync(userData, { recursive: true, force: true })
})

const until = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 20))
}

async function sdkClient(): Promise<Client> {
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(service.getState().url), {
      requestInit: { headers: { Authorization: `Bearer ${service.builtinToken()}` } }
    })
  )
  return client
}

/** 카드가 하나 뜰 때까지 기다린 뒤 그 카드의 id를 돌려준다 */
async function cardId(): Promise<string> {
  await until(() => gate.pendingCount() === 1)
  expect(gate.pendingCount()).toBe(1)
  return gate.pending()[0].id
}

/** 취소된 호출의 카드는 닫혀야 하고, 늦게 허용해도 도구는 실행되지 않아야 한다 */
async function expectClosedAndNotRun(id: string): Promise<void> {
  await until(() => gate.pendingCount() === 0)
  expect(gate.pendingCount()).toBe(0)
  expect(gate.respond(id, 'allow')).toBe(false)
  await new Promise((r) => setTimeout(r, 50))
  expect(h.remote.nodes.has('/made')).toBe(false)
}

describe('McpService: a call the agent gave up on', () => {
  // covers: Test-1493
  it('closes the card when the HTTP connection is dropped', async () => {
    const controller = new AbortController()
    const sent = fetch(service.getState().url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${service.builtinToken()}`
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'create_directory', arguments: { path: '/made' } }
      })
    }).catch(() => undefined)
    const id = await cardId()
    controller.abort()
    await sent
    await expectClosedAndNotRun(id)
  })

  // covers: Test-1493
  it('closes the card when the client times the call out and only sends a cancel notification', async () => {
    const client = await sdkClient()
    const running = client
      .callTool({ name: 'create_directory', arguments: { path: '/made' } }, { timeout: 1500 })
      .catch((err: unknown) => err)
    const id = await cardId()
    expect(await running).toBeInstanceOf(Error)
    await expectClosedAndNotRun(id)
    await client.close()
  })

  // covers: Test-1493
  it('closes the card when the client aborts the call with a signal', async () => {
    const client = await sdkClient()
    const controller = new AbortController()
    const running = client
      .callTool(
        { name: 'create_directory', arguments: { path: '/made' } },
        { signal: controller.signal }
      )
      .catch((err: unknown) => err)
    const id = await cardId()
    controller.abort()
    expect(await running).toBeDefined()
    await expectClosedAndNotRun(id)
    await client.close()
  })

  // covers: Test-1507
  it('closes every waiting call that shares the id of a cancelled one', async () => {
    const a = await sdkClient()
    const b = await sdkClient() // 두 클라이언트는 같은 요청 id(0)부터 센다
    const controller = new AbortController()
    const first = a
      .callTool(
        { name: 'create_directory', arguments: { path: '/made' } },
        { signal: controller.signal }
      )
      .catch((err: unknown) => err)
    await until(() => gate.pendingCount() === 1)
    const second = b
      .callTool({ name: 'create_directory', arguments: { path: '/other' } })
      .catch((err: unknown) => err)
    await until(() => gate.pendingCount() === 2)
    const ids = gate.pending().map((card) => card.id)
    controller.abort()
    await first
    await until(() => gate.pendingCount() === 0)
    expect(gate.pendingCount()).toBe(0)
    for (const id of ids) expect(gate.respond(id, 'allow')).toBe(false)
    expect(h.remote.nodes.has('/made')).toBe(false)
    expect(h.remote.nodes.has('/other')).toBe(false)
    await Promise.all([a.close(), b.close(), second])
  })

  // covers: Test-1517
  it('ignores a cancel notification without a request id and tells the id 1 from "1"', async () => {
    const post = (body: object): Promise<Response> =>
      fetch(service.getState().url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${service.builtinToken()}`
        },
        body: JSON.stringify(body)
      })
    const cancel = (params: object): Promise<Response> =>
      post({ jsonrpc: '2.0', method: 'notifications/cancelled', params })
    const callAs = (id: string | number, path: string): Promise<unknown> =>
      post({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'create_directory', arguments: { path } }
      }).then(
        (r) => r.text(),
        () => undefined
      )
    const running = [callAs('undefined', '/made'), callAs('null', '/made')]
    await until(() => gate.pendingCount() === 2)
    for (const params of [{}, { requestId: null }, { requestId: 1 }]) {
      await cancel(params)
    }
    await new Promise((r) => setTimeout(r, 100))
    expect(gate.pendingCount()).toBe(2)
    const one = callAs('1', '/other')
    await until(() => gate.pendingCount() === 3)
    await cancel({ requestId: 1 }) // 숫자 1은 문자열 "1"의 호출이 아니다
    await new Promise((r) => setTimeout(r, 100))
    expect(gate.pendingCount()).toBe(3)
    await cancel({ requestId: '1' })
    await until(() => gate.pendingCount() === 2)
    expect(gate.pendingCount()).toBe(2)
    gate.cancelAll()
    await Promise.all([...running, one])
  })

  // covers: Test-1493
  it('still runs a call that was not cancelled once the user allows it', async () => {
    const client = await sdkClient()
    const running = client.callTool({ name: 'create_directory', arguments: { path: '/made' } })
    const id = await cardId()
    expect(gate.respond(id, 'allow')).toBe(true)
    expect((await running).isError).toBeFalsy()
    expect(h.remote.nodes.has('/made')).toBe(true)
    await client.close()
  })
})
