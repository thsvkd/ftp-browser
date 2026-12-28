import type { PermissionOption, RequestPermissionRequest } from '@agentclientprotocol/sdk'
import type { AgentProvider } from '@shared/types/agent'

/** 에이전트에게 주는 우리 MCP 서버의 이름. 이 이름의 도구만 허용한다(B6). */
export const SERVER_NAME = 'ftp-browser'
export type { AgentProvider }

export type PermissionDecision = { allow: true; optionId: string } | { allow: false; title: string }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

function isOurTool(provider: AgentProvider, req: RequestPermissionRequest): boolean {
  const call = req.toolCall
  if (provider === 'claude') {
    const toolName =
      isRecord(call._meta) && isRecord(call._meta.claudeCode)
        ? call._meta.claudeCode.toolName
        : undefined
    return typeof toolName === 'string' && toolName.startsWith(`mcp__${SERVER_NAME}__`)
  }
  // Codex: 전용 CODEX_HOME에는 우리 서버만 MCP로 등록되므로 MCP 도구 승인은 우리 호출이다.
  // 서버 이름이 요청에 있으면(단독 요청) 우리 이름과 같아야 한다.
  if (!isRecord(req._meta) || req._meta.is_mcp_tool_approval !== true || call.kind !== 'execute')
    return false
  const server = isRecord(call.rawInput) ? call.rawInput.serverName : undefined
  return server === undefined || server === SERVER_NAME
}

/**
 * `session/request_permission`에 답한다. 우리 도구는 한 번만 허용하고("항상"은 고르지 않는다) 나머지는 전부
 * 거부한다. 실제 확인은 우리 서버 안의 게이트(B7)가 한다.
 */
export function decidePermission(
  provider: AgentProvider,
  req: RequestPermissionRequest
): PermissionDecision {
  const once: PermissionOption | undefined = req.options.find((o) => o.kind === 'allow_once')
  if (isOurTool(provider, req) && once) return { allow: true, optionId: once.optionId }
  return { allow: false, title: req.toolCall.title ?? req.toolCall.kind ?? 'unknown' }
}
