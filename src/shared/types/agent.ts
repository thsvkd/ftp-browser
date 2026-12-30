import type { ConnKey } from '../connKey'

/** 내장 에이전트가 쓸 수 있는 제공자. 한 번에 하나의 대화만 연다(builtin-agent B20). */
export type AgentProvider = 'claude' | 'codex'
export type LoginState = 'logged-in' | 'logged-out' | 'unknown'

/** 도구 호출의 위험도 5단계(B8) */
export type Risk = 'read' | 'write' | 'upload' | 'overwrite' | 'delete'
/** 승인 모드(B9). `auto`는 앱을 다시 켜면 `all`로 돌아간다(B10). */
export type Preset = 'all' | 'edit' | 'auto'
export type Answer = 'allow' | 'deny' | 'allow-session'

export interface Policy {
  preset: Preset
  /** 단계별 재정의: true는 묻지 않고, false는 늘 묻는다. 없으면 프리셋을 따른다. */
  overrides: Partial<Record<Risk, boolean>>
}

/** 파일의 크기와 수정 시각(덮어쓰기 비교) */
export interface FileFact {
  size: number
  modifiedAt: string
}
/** 덮어쓰기 카드의 한 줄: 이미 있는 것과 새로 들어올 것. 알 수 없으면 null이다. */
export interface OverwriteRow {
  name: string
  existing: FileFact | null
  incoming: FileFact | null
}
/**
 * 삭제 대상 하나. 폴더는 안의 항목 수(`items`)와 파일 크기의 합(`size`)을 상한까지만 센다: `more`가 참이면
 * 상한에서 멈췄으므로 실제는 이 값 이상이다.
 */
export interface DeleteTarget {
  kind: 'file' | 'folder'
  size: number
  items?: number
  more?: boolean
}

/** 승인 카드가 보일 내용(B11) */
export interface ApprovalRequest {
  id: string
  tool: string
  risk: Risk
  scope: 'local' | 'remote' | 'both'
  /** 호출이 실행될 서버(연결 키). 카드가 보이는 서버로만 실행된다(B11). */
  server?: string
  sourceServer?: string
  /** 카드에 보일 경로: 제어·방향 바꿈·폭 없는 문자는 이스케이프하고 긴 경로는 가운데를 줄였다 */
  paths: string[]
  /**
   * 이스케이프하거나 줄이기 전의 경로(`paths`와 같은 순서, 4,096자까지). 경로가 하나라도 달라졌을 때만 있다. 눈속임
   * 문자가 그대로 들어 있으므로 화면에 보이기 전에 `escapeUnsafe`를 거친다.
   */
  fullPaths?: string[]
  /** 삭제 도구(`delete`, `local_delete`)만: `paths`와 같은 순서의 대상별 종류와 크기. 읽지 못한 항목은 null */
  targets?: Array<DeleteTarget | null>
  /** 덮어쓰기 카드만: 있는 대상과 새로 들어올 원본의 크기·수정 시각(5건까지). 비교하지 못했으면 없다. */
  overwrites?: OverwriteRow[]
  /** `paths`가 상한을 넘어 싣지 못한 경로의 수 */
  omitted?: number
  /** `chmod`의 권한 값 */
  mode?: string
  jobIds?: string[]
  /** `retry_jobs`·`cancel_jobs`가 건드리는 작업의 서버와 대상(서버마다 한 건은 싣는다) */
  jobs?: Array<{ server?: string; path: string }>
  /** 카드에 싣지 못한 작업까지 포함해 호출이 건드리는 서버 전체 */
  servers?: string[]
  /** 삭제는 휴지통이 없어 되돌릴 수 없다 */
  irreversible: boolean
  /** 삭제에는 "이 세션 동안 허용"이 없다(B12) */
  canAllowSession: boolean
}

/** 게이트가 내는 이벤트. `grants`는 세션 허용 목록이 바뀌었으니 `agent:grants`를 다시 읽으라는 뜻이다. */
export type GateEvent =
  | { type: 'request'; request: ApprovalRequest }
  | { type: 'closed'; id: string; reason: 'answered' | 'stopped' | 'disconnected' | 'expired' }
  | { type: 'grants' }

/** 칩으로 보이는 세션 허용 하나(B12): 서버 + 폴더 + 동작 */
export interface SessionGrant {
  id: string
  tool: string
  risk: Risk
  server: string
  dir: string
  /** 서버 간 복사만: 보내는 쪽 서버 */
  source?: string
  /** 서버 간 복사와 업로드: 보내는 쪽 폴더 */
  srcDir?: string
}

/** 에이전트 구동기가 내는 이벤트(`agent:runner-event`) */
export type RunnerEvent =
  | { type: 'state'; state: 'starting' | 'ready' | 'running' | 'stopped' | 'login-required' }
  /** `messageId`가 바뀌면 새 답이다(끼워 넣은 메시지에 답하기 시작할 때도 바뀐다) */
  | { type: 'text'; text: string; messageId?: string }
  /** `tool`은 우리 MCP 도구의 이름이고 `target`은 그 호출의 대상(경로)이다. 다른 도구에는 없다. */
  | { type: 'tool'; id: string; title?: string; status?: string; tool?: string; target?: string }
  | { type: 'options'; options: AgentOption[] }
  | { type: 'rejected'; title: string }
  /** 로그인 CLI가 출력한 한 줄(브라우저 주소나 기기 코드). 렌더러에는 `agent:login-output`으로 간다. */
  | { type: 'login-output'; line: string }

/** 사용자가 고를 수 있는 세션 설정: 모델과 생각의 깊이뿐이다(권한 방식은 알리지 않는다, agent-experience E4) */
export type AgentOptionKind = 'model' | 'effort'
export interface AgentOption {
  kind: AgentOptionKind
  value: string
  choices: Array<{ value: string; name: string; description?: string }>
}

/** 답하는 중에 끼워 넣기(`agent:steer`). 받지 못하면 렌더러가 턴이 끝난 뒤에 보낸다(E6). */
export type AgentSteerResult = { ok: true } | { ok: false; code: 'NOT_DELIVERED' }

export type AgentStartResult =
  | { ok: true }
  | { ok: false; code: 'NOT_INSTALLED' | 'LOGIN_REQUIRED' | 'START_FAILED'; message: string }
export type AgentSendResult =
  | { ok: true; stopReason: string }
  | {
      ok: false
      code: 'NOT_RUNNING' | 'BUSY' | 'LOGIN_REQUIRED' | 'ERROR'
      message: string
    }

export interface AgentStatus {
  /** `claude`·`codex` 실행 파일을 찾았는가 */
  installed: boolean
  login: LoginState
}
export interface AgentLoginResult {
  login: LoginState
  /** 사용자가 [취소]해서 CLI를 끝냈다 */
  cancelled: boolean
}

/** `agent:runner-event`의 payload */
export interface AgentRunnerEvent {
  provider: AgentProvider
  event: Exclude<RunnerEvent, { type: 'login-output' }>
}
/** `agent:login-output`의 payload */
export interface AgentLoginOutput {
  provider: AgentProvider
  line: string
}

/** 렌더러가 main에 알리는 탭 위치(`agent:ui-context`). `get_ui_context`가 내장 에이전트에게 알린다. */
export interface UiTab {
  kind: 'local' | 'remote'
  server?: ConnKey
  path: string
}
export interface AgentUiContext {
  active: UiTab
  /** 선택한 항목의 전체 경로(100개까지) */
  selection: string[]
  /** 열린 탭 전부(활성 탭 포함). main은 이 가운데 자신의 로컬 목록으로 연 폴더만 허용 폴더로 쓴다(B19). */
  tabs: UiTab[]
}

/** `agent:state`: 창을 새로 불러온 렌더러가 지금 대화 상태를 다시 그리는 데 쓴다 */
export interface AgentChatState {
  /** 지금 대화를 연 제공자. 없으면 null */
  provider: AgentProvider | null
  state: Extract<RunnerEvent, { type: 'state' }>['state'] | null
  /** 응답 중인 턴이 있다 */
  running: boolean
  /** 이 대화에 메시지를 보낸 적이 있다(미리 열어 두기만 한 대화가 아니다) */
  used?: boolean
  /** 열린 대화의 모델·깊이. 어댑터가 알리지 않으면 없다. */
  options?: AgentOption[]
}

export interface RejectedFolder {
  path: string
  reason: 'NOT_ABSOLUTE' | 'NOT_FOUND' | 'NOT_A_FOLDER' | 'FORBIDDEN'
}
export interface AllowedFolders {
  /** 앱이 고정으로 허용하는 폴더(문서, 다운로드 …). 읽기만 한다. */
  defaults: string[]
  /** 사용자가 더한 폴더(`agent.allowedFolders`) */
  folders: string[]
  /** `agent:set-allowed-folders`가 거절한 경로와 이유 */
  rejected?: RejectedFolder[]
}
