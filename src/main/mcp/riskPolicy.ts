import { relayCollides, remoteExists, retryResends, uploadCollides } from './agentOps'
import type { AgentDeps } from './agentOps'
import { localExists, localIsDirectory } from './localOps'
import type { Risk } from '@shared/types/agent'
import { guardLocalArgs, skippingFs, type LocalGuard } from './localPolicy'

/**
 * 도구 호출의 위험도 5단계(builtin-agent B8). `overwrite`는 도구 하나의 고정값이 아니라 호출마다 대상을 보고
 * 정한다(`classifyCall`).
 */
export type { Risk }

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
  // 읽은 내용이 모델로 나간다: 파일이 기기를 떠나는 업로드와 같은 단계다
  local_read_text_file: 'upload',
  read_text_file: 'read',
  search: 'read',
  directory_size: 'read',
  local_directory_size: 'read',
  copy_between_servers: 'upload',
  cancel_jobs: 'write',
  retry_jobs: 'write',
  chmod: 'write',
  get_ui_context: 'read'
}

/** 표에 없는 도구는 가장 높은 단계로 본다(새 도구가 분류 없이 자동 실행되지 않게). */
export const riskOfTool = (name: string): StaticRisk =>
  Object.hasOwn(RISK_OF, name) ? RISK_OF[name] : 'delete'

const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const strings = (value: unknown): string[] => (Array.isArray(value) ? (value as string[]) : [])
const server = (value: unknown): number | string | undefined =>
  typeof value === 'number' || typeof value === 'string' ? value : undefined

/**
 * 호출의 실제 위험도. `args`는 도구 입력 스키마를 통과한 것이어야 한다(`classifyToolCall`이 거치게 한다). 분류는
 * 마지막 사용 연결을 바꾸지 않는다.
 *
 * - `overwrite: true`인 업로드·서버 간 복사는 지금 충돌이 있든 없든 `overwrite`다. 승인을 기다리는 동안 생긴
 *   파일을 실행이 덮어쓰지 않게, 위험도를 호출이 정한다. `overwrite`가 아닌 호출은 실행할 때 계획을 다시 읽고
 *   있는 파일을 건너뛴다(builtin-agent B11).
 * - 업로드·서버 간 복사는 대소문자만 다른 이름이 받는 쪽에 이미 있어도 `overwrite`다: IIS 같은 서버는 그것을
 *   덮어쓴다(실행의 충돌 검사는 정확한 이름만 본다).
 * - 이름 변경·복사는 대상이 이미 있으면 `overwrite`다(도구 자체는 TARGET_EXISTS로 거절한다). 로컬 폴더를
 *   옮기는 것도 `overwrite`다.
 * 대상을 확인하다 실패하면(연결 끊김, 받는 쪽 목록 오류 등) 낮은 단계로 물러서지 않고 그 오류를 그대로 던진다.
 * `guard`가 있으면(내장 에이전트) 로컬 경로를 먼저 검사하므로 구역 안의 경로는 존재 여부를 알리지 않고 거절한다.
 */
export async function classifyCall(
  tool: string,
  args: Record<string, unknown>,
  rawDeps: AgentDeps,
  /** 내장 에이전트의 로컬 경로 정책. 있으면 파일 시스템을 만지기 전에 경로를 먼저 검사하고 업로드 폴더를 걸러서 훑는다. */
  guard?: LocalGuard
): Promise<Risk> {
  const base = riskOfTool(tool)
  let deps = rawDeps
  if (guard) {
    await guardLocalArgs(guard, tool, args)
    deps = { ...rawDeps, localFs: skippingFs(rawDeps.localFs, guard, []) }
  }
  switch (tool) {
    case 'upload':
      return args.overwrite === true ||
        (await uploadCollides(
          deps,
          strings(args.localPaths),
          str(args.remoteDir),
          server(args.server)
        ))
        ? 'overwrite'
        : base
    case 'copy_between_servers':
      return args.overwrite === true ||
        (await relayCollides(
          deps,
          strings(args.remotePaths),
          server(args.sourceServer) ?? '',
          str(args.destDir),
          server(args.server)
        ))
        ? 'overwrite'
        : base
    case 'rename':
      return (await remoteExists(deps, str(args.to), server(args.server))) ? 'overwrite' : base
    case 'retry_jobs':
      // 다시 보내는 업로드·서버 간 복사는 그 경로에 지금 있는 파일을 덮어쓸 수 있다
      return retryResends(deps, Array.isArray(args.ids) ? (args.ids as string[]) : [])
        ? 'overwrite'
        : base
    case 'local_rename':
      // 폴더를 옮기면 그 안의 것이 한꺼번에 사라져 보인다: 뒤이은 삭제 카드가 가리키는 이름이 달라진다
      if (await localIsDirectory(str(args.from))) return 'overwrite'
      return (await localExists(str(args.to))) ? 'overwrite' : base
    case 'local_copy':
      return (await localExists(str(args.to))) ? 'overwrite' : base
    default:
      return base
  }
}
