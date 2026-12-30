import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import Database from 'better-sqlite3'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { McpService, type Audience } from './McpService'
import { createMcpToolServer } from './mcpTools'
import { createApprovalGate } from './approvalGate'
import { createHarness } from './__fixtures__/agentHarness'

let db: Database.Database
let service: McpService
let userData: string

const externalToken = (): string =>
  (db.prepare("SELECT value FROM settings WHERE key = 'mcpToken'").get() as { value: string }).value

async function toolCount(url: string, token: string): Promise<number | 'rejected'> {
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } }
      })
    )
    return (await client.listTools()).tools.length
  } catch {
    return 'rejected'
  } finally {
    await client.close().catch(() => undefined)
  }
}

beforeEach(() => {
  db = new Database(':memory:')
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  userData = mkdtempSync(join(tmpdir(), 'ftpb-builtin-only-'))
  const h = createHarness()
  const gate = createApprovalGate()
  service = new McpService(
    db,
    (audience: Audience) =>
      createMcpToolServer(audience === 'builtin' ? { ...h.deps, audience, gate } : h.deps),
    0,
    { userDataDir: userData, version: '0.0.0-test' }
  )
})

afterEach(async () => {
  await service.stop()
  db.close()
  rmSync(userData, { recursive: true, force: true })
})

describe('McpService with the external switch off', () => {
  // covers: Test-1525
  it('serves the builtin agent while refusing the external token and publishing no discovery files', async () => {
    const { url, token } = await service.acquireBuiltin()
    expect(await toolCount(url, token)).toBe(27)
    expect(await toolCount(url, externalToken())).toBe('rejected')
    expect(service.getState().running).toBe(false)
    expect(existsSync(join(userData, 'agent'))).toBe(false)
  })

  // covers: Test-1526
  it('keeps the server for the builtin agent when the external switch is turned off, and stops accepting the external token', async () => {
    await service.setEnabled(true)
    const { url, token } = await service.acquireBuiltin()
    expect(await toolCount(url, externalToken())).toBe(19)
    expect(existsSync(join(userData, 'agent', 'token'))).toBe(true)

    await service.setEnabled(false)
    expect(await toolCount(url, token)).toBe(27)
    expect(await toolCount(url, externalToken())).toBe('rejected')
    expect(service.getState().running).toBe(false)
    expect(existsSync(join(userData, 'agent', 'token'))).toBe(false)
  })

  // covers: Test-1527
  it('lets the external token in and publishes the discovery files once the switch is turned on later', async () => {
    const { url } = await service.acquireBuiltin()
    await service.setEnabled(true)
    expect(await toolCount(url, externalToken())).toBe(19)
    expect(existsSync(join(userData, 'agent', 'token'))).toBe(true)
    expect(service.getState().running).toBe(true)
  })

  // covers: Test-1528
  it('does not keep the builtin server alive after stop() when the external switch is turned off', async () => {
    await service.acquireBuiltin()
    await service.stop()
    expect(service.address()).toBeNull()
    await service.setEnabled(true)
    await service.setEnabled(false)
    expect(service.address()).toBeNull()
  })
})
