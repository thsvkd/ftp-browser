import type { FloatRect } from '@renderer/stores/useAgentStore'

export const FLOAT_MIN = { w: 320, h: 320 }
export const KEY_STEP = 16
export const KEY_STEP_LARGE = 64

/** 패널이 창 밖으로 나가지 않게 크기와 위치를 자른다. 창이 최소 크기보다 작으면 창에 맞춘다. */
export function clampRect(r: FloatRect, vw: number, vh: number): FloatRect {
  const w = Math.min(Math.max(r.w, Math.min(FLOAT_MIN.w, vw)), vw)
  const h = Math.min(Math.max(r.h, Math.min(FLOAT_MIN.h, vh)), vh)
  return {
    w,
    h,
    x: Math.min(Math.max(r.x, 0), vw - w),
    y: Math.min(Math.max(r.y, 0), vh - h)
  }
}
