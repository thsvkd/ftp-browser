import type { MouseEvent } from 'react'
import { useTabsStore } from '@renderer/stores/useTabsStore'

/**
 * 단추를 마우스로 누른 뒤 포커스를 활성 탭의 목록에 돌려준다(explorer-ux-polish X16). 단추에 남으면 입력해서
 * 고르기·화살표가 목록에 닿지 않고, 키를 누르는 순간 그 단추에 테두리만 생긴다. 키보드로 누른 단추(detail 0)와
 * 메뉴·창을 여는 단추, 창 안의 단추는 그대로 둔다. 단추를 감싼 요소의 onClick에 붙여도 된다.
 */
export function focusListAfterClick(e: MouseEvent): void {
  const button = (e.target as Element).closest('button')
  if (!e.detail || !button || button.closest('[aria-haspopup], [role="dialog"]')) return
  const list = document.getElementById(`explorer-list-${useTabsStore.getState().activeId}`)
  // 이 클릭이 다른 탭을 열었으면 그 목록은 아직 없다. 포커스를 놓아 두면 새 목록이 그려지며 받는다(Explorer).
  if (list) list.focus({ preventScroll: true })
  else (document.activeElement as HTMLElement | null)?.blur()
}
