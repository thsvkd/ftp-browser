import { useEffect } from 'react'
import { useTabsStore, type Tab } from '@renderer/stores/useTabsStore'
import type { AgentUiContext, UiTab } from '@shared/types/agent'
import type { IpcResult } from '@shared/types/ipc'

/** 탭이나 선택이 바뀐 뒤 이 시간 동안 조용하면 한 번만 main에 알린다. */
export const UI_CONTEXT_DEBOUNCE_MS = 250
const MAX_SELECTION = 100
const MAX_TABS = 50

const uiTab = ({ loc }: Tab): UiTab => ({
  kind: loc.side === 'local' ? 'local' : 'remote',
  ...(loc.server ? { server: loc.server } : {}),
  path: loc.path
})

/** 탭 스토어의 상태를 `agent:ui-context`의 모양으로 바꾼다. 탭이 없으면 null. */
export function uiContextOf(tabs: Tab[], activeId: string): AgentUiContext | null {
  const active = tabs.find((t) => t.id === activeId)
  if (!active) return null
  return {
    active: uiTab(active),
    selection: active.sel.slice(0, MAX_SELECTION),
    tabs: tabs.slice(0, MAX_TABS).map(uiTab)
  }
}

/**
 * 활성 탭, 선택한 항목, 열린 탭의 위치를 main에 알린다(builtin-agent B15, B20). 로컬 탭 폴더가 허용 폴더가
 * 되는지는 main이 자신의 `local:list` 기록으로 판단하므로 여기서는 경로만 보낸다. 같은 내용은 다시 보내지 않는다.
 */
export function useAgentUiContext(): void {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    // 마지막으로 보낸 값. 답을 기다리는 중일 수도 있다: 같은 값은 다시 보내지 않지만, 그 앞에 보낸 값의 답이
    // 아직 오지 않았다면 되돌아온 값도 보낸다(main에는 앞의 값이 가 있다). 실패한 값은 보내지 않은 것으로 돌린다.
    let last = ''
    const flush = (): void => {
      const { tabs, activeId } = useTabsStore.getState()
      const context = uiContextOf(tabs, activeId)
      const body = JSON.stringify(context)
      if (body === last) return
      last = body
      const fail = (): void => {
        if (last === body) last = ''
      }
      // 활성 탭이 없으면 null을 보내 main이 마지막 탭을 잊게 한다.
      void window.api
        .invoke<IpcResult<void>>('agent:ui-context', context)
        .then((r) => r.success || fail())
        .catch(fail)
    }
    const schedule = (): void => {
      clearTimeout(timer)
      timer = setTimeout(flush, UI_CONTEXT_DEBOUNCE_MS)
    }
    schedule()
    const off = useTabsStore.subscribe(schedule)
    return () => {
      off()
      clearTimeout(timer)
    }
  }, [])
}
