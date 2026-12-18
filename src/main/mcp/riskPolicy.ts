import { remoteExists, relayWouldOverwrite, uploadWouldOverwrite } from './agentOps'
import type { AgentDeps } from './agentOps'
import { localExists } from './localOps'

/**
 * 도구 호출의 위험도 5단계(builtin-agent B8). `overwrite`는 도구 하나의 고정값이 아니라 호출마다 대상을 보고
 * 정한다(`classifyCall`).
 */
export type Risk = 'read' | 'write' | 'upload' | 'overwrite' | 'delete'

/** 도구마다 고정된 위험도. 설명 첫 줄의 `[RISK: …]`와 MCP 어노테이션이 이것에서 나온다(K3). */
export type StaticRisk = Exclude<Risk, 'overwrite'>

/** 모든 도구의 위험도. 새 도구를 `TOOLS`에 더하면 여기에도 더한다(Test-1398이 빠진 것을 잡는다). */
export const RISK_OF: Record<string, StaticRisk> = {
  get_status: 'read',
  list_servers: 'read',
  list_directory: 'read',
  get_image_previews: 'read',
  wait_for_jobs: 'read',
  connect: 'write',
  disconnect: 'write',
  create_directory: 'write',
  rename: 'write',
  download: 'write',
  upload: 'upload',
  delete: 'delete',
  local_list_directory: 'read',
  local_create_directory: 'write',
  local_rename: 'write',
  local_copy: 'write',
  local_delete: 'delete',
  local_read_text_file: 'read',
  read_text_file: 'read',
  search: 'read',
  copy_between_servers: 'upload',
  cancel_jobs: 'write',
  retry_jobs: 'write',
  chmod: 'write',
  get_ui_context: 'read'
}

/** 표에 없는 도구는 가장 높은 단계로 본다(새 도구가 분류 없이 자동 실행되지 않게). */
export const riskOfTool = (name: string): StaticRisk =>
  Object.hasOwn(RISK_OF, name) ? RISK_OF[name] : 'delete'

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const server = (value: unknown): number | string | undefined =>
  typeof value === 'number' || typeof value === 'string' ? value : undefined

/**
 * 호출의 실제 위험도. 고정 위험도에서 출발해, 대상이 이미 있어 덮어쓰게 되는 호출만 `overwrite`로 올린다.
 * 대상을 확인하다 실패하면(연결 끊김 등) 낮은 단계로 물러서지 않고 그 오류를 그대로 던진다.
 */
export async function classifyCall(
  tool: string,
  args: Record<string, unknown>,
  deps: AgentDeps
): Promise<Risk> {
  const base = riskOfTool(tool)
  switch (tool) {
    case 'upload':
      return args.overwrite === true &&
        (await uploadWouldOverwrite(
          deps,
          strings(args.localPaths),
          str(args.remoteDir),
          server(args.server)
        ))
        ? 'overwrite'
        : base
    case 'copy_between_servers':
      return args.overwrite === true &&
        (await relayWouldOverwrite(
          deps,
          strings(args.remotePaths),
          server(args.sourceServer),
          str(args.destDir),
          server(args.server)
        ))
        ? 'overwrite'
        : base
    case 'rename':
      return (await remoteExists(deps, str(args.to), server(args.server))) ? 'overwrite' : base
    case 'local_rename':
    case 'local_copy':
      return (await localExists(str(args.to))) ? 'overwrite' : base
    default:
      return base
  }
}
