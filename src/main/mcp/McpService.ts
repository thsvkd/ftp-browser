import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { randomBytes, timingSafeEqual } from 'crypto'
import type Database from 'better-sqlite3'
import { createMcpHandler, type McpHttpHandler, type McpServer } from '@modelcontextprotocol/server'
import {
  localhostHostValidation,
  localhostOriginValidation,
  toNodeHandler
} from '@modelcontextprotocol/node'
import { MCP_PORT } from '@shared/constants'
import type { McpState } from '@shared/types/mcp'
import { removeDiscovery, writeDiscovery } from './discovery'
import { runWithDrop } from './connectionDrop'

/** Claude Code에 이 앱을 user 스코프 HTTP MCP 서버로 등록하는 명령 */
export function buildClaudeCodeCommand(url: string, token: string): string {
  return `claude mcp add --scope user --transport http ftp-browser ${url} --header "Authorization: Bearer ${token}"`
}

/**
 * Codex `~/.codex/config.toml`에 붙여 넣는 조각. `codex mcp add --url`은 토큰을 환경변수로만 받는다. 값은 JSON
 * 문자열로 적어 따옴표·역슬래시·제어문자를 TOML 기본 문자열로도 맞게 이스케이프한다(DEL·짝 없는 서로게이트는
 * 다르지만 URL은 고정 루프백이고 토큰은 base64url이라 나오지 않는다).
 */
export function buildCodexConfig(url: string, token: string): string {
  return (
    '[mcp_servers.ftp-browser]\n' +
    `url = ${JSON.stringify(url)}\n` +
    `http_headers = { Authorization = ${JSON.stringify(`Bearer ${token}`)} }\n`
  )
}

/** Cursor 등 `mcpServers` JSON 설정을 읽는 클라이언트용 */
export function buildJsonConfig(url: string, token: string): string {
  const server = { type: 'http', url, headers: { Authorization: `Bearer ${token}` } }
  return JSON.stringify({ mcpServers: { 'ftp-browser': server } }, null, 2)
}

/** 호출한 쪽. 서버가 토큰으로 정하며(builtin-agent B7), 요청의 다른 어떤 값도 보지 않는다. */
export type Audience = 'builtin' | 'external'

const validateHost = localhostHostValidation()
const validateOrigin = localhostOriginValidation()

/** 발견 파일(K6)을 쓸 userData 폴더와 앱 버전. 없으면 쓰지 않는다(테스트). */
export interface DiscoveryOptions {
  userDataDir: string
  version: string
}

/**
 * 내장 MCP 서버(Streamable HTTP)의 켜기·끄기·토큰. 설정은 SQLite `settings`의
 * `mcpEnabled`('true'/'false')와 `mcpToken`에 둔다. 127.0.0.1에만 바인드하고
 * Host·Origin 검증(403) 뒤 Bearer 토큰(401)을 확인한 요청만 `/mcp` 핸들러로 넘긴다.
 */
export class McpService {
  private server: Server | null = null
  private handlers: Record<Audience, McpHttpHandler> | null = null
  /** 내장 에이전트 전용 토큰. 앱을 켤 때마다 새로 만들고 저장하지 않으며 상태·발견 파일에도 싣지 않는다. */
  private readonly builtin = randomBytes(32).toString('base64url')
  /** 진행 중인 listen. 겹친 켜기는 이것을 함께 기다리고, stop()은 이것이 끝난 뒤 닫는다. */
  private listening: Promise<void> | null = null
  private error: string | undefined
  private token: string | undefined
  /** 내장 에이전트가 서버를 쓰는 중이면 외부 스위치를 꺼도 서버를 닫지 않는다(외부 토큰만 거절). */
  private builtinInUse = false

  constructor(
    private db: Database.Database,
    private createToolServer: (audience: Audience) => McpServer,
    private port = MCP_PORT,
    private discovery?: DiscoveryOptions
  ) {
    this.token = this.readSetting('mcpToken')
  }

  /** 앱 시작 시 저장된 설정이 켜져 있으면 연다. listen 실패는 state.error로만 남는다. */
  async init(): Promise<void> {
    if (this.readSetting('mcpEnabled') === 'true') await this.listen()
  }

  /** 내장 에이전트에게 줄 Bearer 토큰(main 안에서만 쓴다) */
  builtinToken(): string {
    return this.builtin
  }

  /**
   * 내장 에이전트가 쓸 서버 주소와 토큰. 외부 스위치가 꺼져 있어도 서버를 열고, 그 경우 외부 토큰은 거절하며
   * 발견 파일도 쓰지 않는다(builtin-agent 단계 3).
   */
  async acquireBuiltin(): Promise<{ url: string; token: string }> {
    this.builtinInUse = true
    await this.listen()
    if (!this.server) {
      this.builtinInUse = false
      throw new Error(this.error ?? 'The MCP server did not start')
    }
    return { url: this.getState().url, token: this.builtin }
  }

  getState(): McpState {
    const url = `http://127.0.0.1:${this.port}/mcp`
    return {
      enabled: this.externalOn(),
      running: this.server !== null && this.externalOn(),
      url,
      ...(this.token
        ? {
            command: buildClaudeCodeCommand(url, this.token),
            codexConfig: buildCodexConfig(url, this.token),
            jsonConfig: buildJsonConfig(url, this.token)
          }
        : {}),
      ...(this.error ? { error: this.error } : {})
    }
  }

  async setEnabled(enabled: boolean): Promise<McpState> {
    this.writeSetting('mcpEnabled', enabled ? 'true' : 'false')
    if (enabled) {
      await this.listen()
      this.publishDiscovery()
    } else {
      this.error = undefined
      if (this.builtinInUse) this.withdrawDiscovery()
      else await this.stop()
    }
    return this.getState()
  }

  /** 새 토큰은 즉시 적용된다. 이전 토큰으로 등록한 클라이언트는 다음 요청부터 401을 받는다. */
  regenerateToken(): McpState {
    this.saveNewToken()
    if (this.server) this.publishDiscovery()
    return this.getState()
  }

  /** 설정은 바꾸지 않고 서버만 닫는다(앱 종료). 진행 중인 listen이 있으면 그 결과까지 닫는다. */
  async stop(): Promise<void> {
    this.builtinInUse = false
    if (this.listening) await this.listening
    const { server, handlers } = this
    if (!server || !handlers) return
    this.server = null
    this.handlers = null
    this.withdrawDiscovery()
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    server.closeAllConnections()
    await Promise.all([closed, handlers.builtin.close(), handlers.external.close()])
  }

  address(): AddressInfo | null {
    return (this.server?.address() as AddressInfo | null | undefined) ?? null
  }

  private listen(): Promise<void> {
    if (this.server) return Promise.resolve()
    this.listening ??= this.startListening().finally(() => {
      this.listening = null
    })
    return this.listening
  }

  private async startListening(): Promise<void> {
    if (!this.token) this.saveNewToken()
    // 호출한 쪽마다 따로 핸들러를 둔다: 토큰이 어느 핸들러로 갈지 정하므로 요청 값으로 바꿀 수 없다.
    const handlers: Record<Audience, McpHttpHandler> = {
      builtin: createMcpHandler(() => this.createToolServer('builtin')),
      external: createMcpHandler(() => this.createToolServer('external'))
    }
    const nodeHandlers = {
      builtin: toNodeHandler(handlers.builtin),
      external: toNodeHandler(handlers.external)
    }
    const server = createServer((req, res) => {
      if (!validateHost(req, res) || !validateOrigin(req, res)) return
      const audience = this.audienceOf(req)
      if (!audience) {
        respondError(res, 401, 'Unauthorized: missing or invalid bearer token')
        return
      }
      if ((req.url ?? '').split('?')[0] !== '/mcp') {
        respondError(res, 404, 'Not found')
        return
      }
      // 응답을 마치기 전에 연결이 끊기면 그 요청을 기다리는 승인 카드를 닫을 수 있게 알린다
      const dropped = new AbortController()
      res.on('close', () => {
        if (!res.writableFinished) dropped.abort()
      })
      void runWithDrop(dropped.signal, () => nodeHandlers[audience](req, res))
    })
    try {
      // 'error' 리스너를 listen 뒤에도 남겨 둔다. 리스너 없는 'error'는 main 프로세스를 죽인다.
      await new Promise<void>((resolve, rejectListen) => {
        server.on('error', rejectListen)
        server.listen(this.port, '127.0.0.1', resolve)
      })
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err)
      await Promise.all([handlers.builtin.close(), handlers.external.close()])
      return
    }
    this.server = server
    this.handlers = handlers
    this.error = undefined
    // 포트 0(테스트)이면 OS가 고른 포트를 기억한다. url·발견 파일이 그 포트를 쓰고,
    // 다시 켤 때도 같은 포트로 연다.
    this.port = (server.address() as AddressInfo).port
    this.publishDiscovery()
  }

  /** CLI(`ftpb`)가 앱을 찾는 파일을 0600으로 쓴다. 실패해도 MCP 서버는 그대로 둔다(CLI만 못 찾는다). */
  private publishDiscovery(): void {
    if (!this.discovery || !this.token || !this.server || !this.externalOn()) return
    try {
      writeDiscovery(this.discovery.userDataDir, {
        url: this.getState().url,
        token: this.token,
        pid: process.pid,
        version: this.discovery.version
      })
    } catch (err) {
      console.warn('[mcp] could not write the agent discovery files:', err)
    }
  }

  private withdrawDiscovery(): void {
    if (!this.discovery) return
    try {
      removeDiscovery(this.discovery.userDataDir)
    } catch (err) {
      console.warn('[mcp] could not remove the agent discovery files:', err)
    }
  }

  /** 요청의 Bearer 토큰이 어느 쪽 것인지(둘 다 아니면 undefined). 인증 스킴 이름은 대소문자를 구분하지 않는다(RFC 7235). */
  private audienceOf(req: IncomingMessage): Audience | undefined {
    const match = /^bearer (.*)$/i.exec(req.headers.authorization ?? '')
    if (!match) return undefined
    const actual = Buffer.from(match[1])
    const same = (token: string | undefined): boolean => {
      const expected = Buffer.from(token ?? '')
      return (
        token !== undefined &&
        actual.length === expected.length &&
        timingSafeEqual(actual, expected)
      )
    }
    const isBuiltin = same(this.builtin)
    const isExternal = this.externalOn() && same(this.token)
    return isBuiltin ? 'builtin' : isExternal ? 'external' : undefined
  }

  private externalOn(): boolean {
    return this.readSetting('mcpEnabled') === 'true'
  }

  private saveNewToken(): void {
    this.token = randomBytes(32).toString('base64url')
    this.writeSetting('mcpToken', this.token)
  }

  private readSetting(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined
    return row?.value
  }

  private writeSetting(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      )
      .run(key, value)
  }
}

function respondError(res: ServerResponse, status: number, message: string): void {
  res
    .writeHead(status, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }))
}
