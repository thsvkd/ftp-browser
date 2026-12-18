import { parseConnKey, type ConnKey } from '@shared/connKey'
import type { FtpServer } from '@shared/types/ftp'
import { listServers } from '../db/servers'
import { AgentError, resolveServer, type AgentDeps, type AgentSession } from './agentOps'

/**
 * 그 연결의 저장 행: 같은 host(대소문자 무시)·port에 사용자까지 같은 행. 사용자가 다른 연결에는 없다
 * (same-host-accounts SH12: 그 id를 넘기면 다른 계정이 연결될 수 있다).
 */
export function savedOf(servers: FtpServer[], key: ConnKey): FtpServer | undefined {
  const { host, port, user } = parseConnKey(key)!
  return servers.find(
    (s) =>
      s.host.toLowerCase() === host.toLowerCase() &&
      s.port === port &&
      (s.username || 'anonymous') === user
  )
}

/** 넘길 키를 앞에(SH13): `user@host:port (별칭, id N)`·`user@host:port (id N)`, 저장 행이 없으면 키만 */
function describe(servers: FtpServer[], key: ConnKey): string {
  const saved = savedOf(servers, key)
  if (!saved) return key
  return `${key} (${saved.name ? `${saved.name}, ` : ''}id ${saved.id})`
}

/**
 * 저장 서버의 연결: 사용자까지 같은 것뿐이다(transfer-stability TS15). 다른 사용자의 연결로 물러서지 않는다:
 * 그러면 `disconnect`가 다른 계정을 끊는다. 없으면 NOT_CONNECTED이고, 그 host:port의 다른 사용자 키를 알린다.
 */
function connectionOf(deps: AgentDeps, server: FtpServer): ConnKey {
  const connected = deps.connections.connectedKeys()
  const at = connected.filter((key) => {
    const { host, port } = parseConnKey(key)!
    return host.toLowerCase() === server.host.toLowerCase() && port === server.port
  })
  const user = server.username || 'anonymous'
  const exact = at.find((key) => parseConnKey(key)!.user === user)
  if (exact) return exact
  const name = `${server.name || server.host} (id ${server.id}, ${server.host}:${server.port})`
  if (at.length === 0) {
    throw new AgentError(
      'NOT_CONNECTED',
      `${name} is not connected. Call connect with server ${server.id} first.`
    )
  }
  throw new AgentError(
    'NOT_CONNECTED',
    `${name} is not connected as ${user}. Connected there as other users: ${at.join(', ')}. ` +
      `Call connect with server ${server.id} first, or pass server with one of those keys.`
  )
}

/** `get_status`가 보인 끊긴 연결의 키면 NOT_FOUND(저장 서버 검색) 대신 NOT_CONNECTED로 알린다. */
function refuseDisconnectedKey(deps: AgentDeps, ref: string): void {
  const state = deps.connections.states().find((s) => s.server.toLowerCase() === ref)
  if (!state) return
  const saved = savedOf(listServers(deps.db), state.server)
  throw new AgentError(
    'NOT_CONNECTED',
    `${state.server} is not connected. ` +
      (saved
        ? `Call connect with server ${saved.id} first.`
        : 'It is not a saved server; connect to it in FTP Browser first.')
  )
}

/**
 * 도구가 쓸 연결(multi-connection MC18). ① `server` 인자: 연결 키(대소문자 무시) 또는 저장 서버의 그 저장 행
 * 사용자의 연결.
 * 그것이 마지막 사용 연결이 된다. ② 인자가 없으면 마지막 사용 연결이 아직 연결돼 있으면 그것.
 * ③ 연결이 정확히 하나면 그것. ④ 0개면 NOT_CONNECTED, 둘 이상이면 AMBIGUOUS.
 */
export function resolveTarget(deps: AgentDeps, server?: number | string): ConnKey {
  const connected = deps.connections.connectedKeys()
  if (server !== undefined) {
    const ref = String(server).trim().toLowerCase()
    const known = connected.find((k) => k.toLowerCase() === ref)
    if (known === undefined) refuseDisconnectedKey(deps, ref)
    const key = known ?? connectionOf(deps, resolveServer(deps.db, server))
    deps.target.last = key
    return key
  }
  const { last } = deps.target
  if (last !== undefined && connected.includes(last)) return last
  if (connected.length === 1) return connected[0]
  if (connected.length === 0) {
    throw new AgentError('NOT_CONNECTED', 'FTP Browser is not connected to an FTP server.')
  }
  const servers = listServers(deps.db)
  throw new AgentError(
    'AMBIGUOUS',
    `${connected.length} servers are connected: ` +
      `${connected.map((key) => describe(servers, key)).join(', ')}.`
  )
}

/** 대상 연결의 세션 */
export function targetSession(deps: AgentDeps, server?: number | string): AgentSession {
  return deps.connections.get(resolveTarget(deps, server))!
}

/**
 * 마지막 사용 연결(`target.last`)을 바꾸지 않고 연결을 고른다. 위험도 분류처럼 호출이 승인되기 전에 대상을 읽는
 * 일이 거부된 호출 뒤의 기본 서버를 바꾸지 않게 한다.
 */
export function peekSession(deps: AgentDeps, server?: number | string): AgentSession {
  return targetSession({ ...deps, target: { last: deps.target.last } }, server)
}
