import type { ConnKey } from '@shared/connKey'

/** 사용자가 창에서 보고 있는 것: 활성 탭의 위치와 선택한 항목(`get_ui_context`가 내장 에이전트에게 알린다). */
export interface UiContext {
  active: { kind: 'local' | 'remote'; server?: ConnKey; path: string }
  selection: string[]
}

/** 선택 항목은 이만큼만 넘긴다(수천 개를 골라도 에이전트의 입력이 불어나지 않게). */
const MAX_SELECTION = 100

export interface UiContextStore {
  set(context: UiContext): void
  get(): UiContext | undefined
}

/** 앱에 하나. 렌더러가 탭·선택이 바뀔 때 `set`하고(4단계), 도구가 `get`한다. */
export function createUiContextStore(): UiContextStore {
  let current: UiContext | undefined
  return {
    set: (context) =>
      void (current = { ...context, selection: context.selection.slice(0, MAX_SELECTION) }),
    get: () => current
  }
}
