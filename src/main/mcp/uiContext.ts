import type { UiTab } from '@shared/types/agent'

/**
 * 사용자가 창에서 보고 있는 것: 활성 탭의 위치, 선택한 항목, 열린 탭(`get_ui_context`가 내장 에이전트에게 알린다).
 * `tabs`의 로컬 폴더는 main이 목록으로 연 것을 확인한 것만 들어 있고, 에이전트의 허용 폴더가 된다(B19).
 */
export interface UiContext {
  active: UiTab
  selection: string[]
  tabs?: UiTab[]
}

/** 선택 항목은 이만큼만 넘긴다(수천 개를 골라도 에이전트의 입력이 불어나지 않게). */
const MAX_SELECTION = 100

export interface UiContextStore {
  set(context: UiContext): void
  get(): UiContext | undefined
  /** 활성 탭이 없다는 보고(`agent:ui-context`의 null)를 받으면 마지막 탭과 선택을 잊는다 */
  clear(): void
}

/**
 * 앱에 하나. 렌더러가 탭·선택이 바뀔 때 `set`하고(`agent:ui-context`), 도구가 `get`한다. `get`은 로컬 탭 폴더 가운데
 * `isListed`(main이 자신의 로컬 목록으로 연 폴더)인 것만 돌려준다: 렌더러의 버그가 임의 경로를 허용 폴더로
 * 만들지 않게 한다(B19: 침해되지 않은 렌더러를 가정한다. 침해된 렌더러는 `local:list`도 직접 부를 수 있다).
 * 읽는 때 거르므로 탭 정보가 목록 읽기보다 먼저 와도 된다. Windows의 UNC·장치 경로는 목록에 있어도 거른다.
 */
export function createUiContextStore(
  isListed: (dirPath: string) => boolean = () => false,
  platform: string = process.platform
): UiContextStore {
  let current: UiContext | undefined
  const verified = (t: UiTab): boolean =>
    t.kind === 'remote' || (!(platform === 'win32' && /^[\\/]{2}/.test(t.path)) && isListed(t.path))
  return {
    set: (context) =>
      void (current = { ...context, selection: context.selection.slice(0, MAX_SELECTION) }),
    clear: () => void (current = undefined),
    get: () =>
      current && (current.tabs ? { ...current, tabs: current.tabs.filter(verified) } : current)
  }
}

/** 메시지에 붙이는 선택 항목의 수(전체 수는 함께 알린다) */
const PROMPT_SELECTION = 20

/**
 * 사용자의 메시지 앞에 붙이는 화면 정보(agent-experience E3). 이 덕분에 모델이 `get_ui_context`를 먼저 부르지
 * 않는다. 파일 이름에 든 `</ui-context>`가 블록을 닫지 못하게 `<`를 이스케이프한다.
 */
export function uiContextBlock(context: UiContext | undefined): string | null {
  if (!context) return null
  const { active, selection } = context
  const data = {
    active,
    selection: selection.slice(0, PROMPT_SELECTION),
    selected: selection.length < MAX_SELECTION ? selection.length : `${MAX_SELECTION} or more`
  }
  return `<ui-context>${JSON.stringify(data).replace(/</g, '\\u003c')}</ui-context>`
}
