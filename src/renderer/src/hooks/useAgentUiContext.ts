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
    let sent = ''
    const flush = (): void => {
      const { tabs, activeId } = useTabsStore.getState()
      const context = uiContextOf(tabs, activeId)
      const body = JSON.stringify(context)
      if (body === sent) return
      // 보낸 것으로 치는 것은 main이 받은 뒤다. 활성 탭이 없으면 null을 보내 main이 마지막 탭을 잊게 한다.
      void window.api
        .invoke<IpcResult<void>>('agent:ui-context', context)
        .then((r) => {
          if (r.success) sent = body
        })
        .catch(() => undefined)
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
