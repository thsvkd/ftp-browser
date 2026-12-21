import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import http from 'http'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import Database from 'better-sqlite3'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { McpService, type Audience } from './McpService'
import { createMcpToolServer } from './mcpTools'
import { createApprovalGate } from './approvalGate'
import { createHarness } from './__fixtures__/agentHarness'

const EXTERNAL_TOOLS = 18
const BUILTIN_ONLY = ['get_ui_context', 'local_list_directory', 'local_read_text_file']

let db: Database.Database
let service: McpService
let userData: string

function memoryDb(): Database.Database {
  const d = new Database(':memory:')
  d.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  return d
}

const externalToken = (): string =>
  (db.prepare("SELECT value FROM settings WHERE key = 'mcpToken'").get() as { value: string }).value

async function namesFor(token: string, headers: Record<string, string> = {}): Promise<string[]> {
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(service.getState().url), {
      requestInit: { headers: { Authorization: `Bearer ${token}`, ...headers } }
    })
  )
  const { tools } = await client.listTools()
  await client.close()
  return tools.map((t) => t.name)
}

function rawCall(headers: Record<string, string>, body: unknown): Promise<string> {
  const { port } = new URL(service.getState().url)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...headers
        }
      },
      (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk))
        res.on('end', () => resolve(text))
      }
    )
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

beforeEach(async () => {
  db = memoryDb()
  userData = mkdtempSync(join(tmpdir(), 'ftpb-audience-'))
  const h = createHarness()
  const gate = createApprovalGate()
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
  await service.stop()
  db.close()
  rmSync(userData, { recursive: true, force: true })
})

describe('McpService audience', () => {
  // covers: Test-1484
  it('gives the builtin token every tool and an external token only the external ones', async () => {
    const builtin = await namesFor(service.builtinToken())
    const external = await namesFor(externalToken())
    expect(builtin).toHaveLength(EXTERNAL_TOOLS + 7)
    expect(builtin).toEqual(expect.arrayContaining(BUILTIN_ONLY))
    expect(external).toHaveLength(EXTERNAL_TOOLS)
    for (const name of external) {
      expect(name.startsWith('local_') || name === 'get_ui_context').toBe(false)
    }
  })

  // covers: Test-1484
  it('answers a direct call of a builtin-only tool on an external token with "not found"', async () => {
    const reply = await rawCall(
      { Authorization: `Bearer ${externalToken()}` },
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'local_list_directory', arguments: { path: '/' } }
      }
    )
    expect(reply).toMatch(/not found/i)
    expect(reply).not.toContain('entries')
  })

  // covers: Test-1485
  it('decides the audience from the token only, never from headers or the request body', async () => {
    const forged = {
      'X-Audience': 'builtin',
      Audience: 'builtin',
      'X-Ftp-Browser-Audience': 'builtin',
      'User-Agent': 'ftp-browser-builtin'
    }
    expect(await namesFor(externalToken(), forged)).toHaveLength(EXTERNAL_TOOLS)
    const reply = await rawCall(
      { Authorization: `Bearer ${externalToken()}`, ...forged },
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'get_ui_context',
          arguments: { audience: 'builtin' },
          _meta: { audience: 'builtin' }
        }
      }
    )
    expect(reply).toMatch(/not found/i)
  })

  // covers: Test-1486
  it('keeps the builtin token in memory: not stored, not in the state, not in the discovery files', () => {
    const token = service.builtinToken()
    expect(token).not.toBe(externalToken())
    expect(JSON.stringify(service.getState())).not.toContain(token)
    expect(JSON.stringify(db.prepare('SELECT * FROM settings').all())).not.toContain(token)
    for (const name of ['endpoint.json', 'token']) {
      const text = readFileSync(join(userData, 'agent', name), 'utf-8')
      expect(text).not.toContain(token)
    }
    // 외부 토큰은 발견 파일에 있다(비교 기준)
    expect(readFileSync(join(userData, 'agent', 'token'), 'utf-8')).toContain(externalToken())
    const next = new McpService(memoryDb(), () => createMcpToolServer(createHarness().deps), 0)
    expect(next.builtinToken()).not.toBe(token)
  })

  it('rejects a token that is neither one', async () => {
    const reply = await rawCall(
      { Authorization: 'Bearer nope' },
      { jsonrpc: '2.0', id: 1, method: 'tools/list' }
    )
    expect(reply).toContain('Unauthorized')
  })
})
