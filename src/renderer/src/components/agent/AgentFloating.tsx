import { useEffect } from 'react'
import { GripHorizontal, Maximize2 } from 'lucide-react'
import { useT } from '@renderer/i18n'
import { useAgentStore, type FloatRect } from '@renderer/stores/useAgentStore'
import { AgentPanel } from './AgentPanel'
import { clampRect, KEY_STEP, KEY_STEP_LARGE } from '@renderer/lib/agentFloat'

const initialRect = (): FloatRect =>
  clampRect(
    { w: 380, h: 560, x: window.innerWidth - 404, y: window.innerHeight - 608 },
    window.innerWidth,
    window.innerHeight
  )

/**
 * 오른쪽 레일의 에이전트 탭을 떼어 띄운 패널. 위치와 크기는 기억하고 창이 줄면 안으로 들어온다.
 * 끌기와 크기 조절은 키보드로도 된다(화살표, Shift는 큰 폭). 레일 탭과 같은 스토어를 보므로 대화가 이어진다.
 */
export function AgentFloating(): React.JSX.Element | null {
  const t = useT()
  const floating = useAgentStore((s) => s.floating)
  const stored = useAgentStore((s) => s.rect)
  const setRect = useAgentStore((s) => s.setRect)
  const rect = clampRect(stored ?? initialRect(), window.innerWidth, window.innerHeight)

  useEffect(() => {
    if (!floating) return
    const fit = (): void =>
      setRect(clampRect(useAgentStore.getState().rect ?? rect, innerWidth, innerHeight))
    fit()
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [floating, setRect])

  if (!floating) return null
  const apply = (patch: Partial<FloatRect>): void =>
    setRect(clampRect({ ...rect, ...patch }, window.innerWidth, window.innerHeight))

  const drag = (kind: 'move' | 'size') => (e: React.PointerEvent<HTMLElement>) => {
    e.preventDefault()
    const start = { px: e.clientX, py: e.clientY, ...rect }
    const el = e.currentTarget
    el.setPointerCapture?.(e.pointerId)
    const move = (m: PointerEvent): void =>
      kind === 'move'
        ? apply({ x: start.x + m.clientX - start.px, y: start.y + m.clientY - start.py })
        : apply({ w: start.w + m.clientX - start.px, h: start.h + m.clientY - start.py })
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }
  const keys = (kind: 'move' | 'size') => (e: React.KeyboardEvent) => {
    const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]
    if (!d) return
    e.preventDefault()
    const step = e.shiftKey ? KEY_STEP_LARGE : KEY_STEP
    apply(
      kind === 'move'
        ? { x: rect.x + d[0] * step, y: rect.y + d[1] * step }
        : { w: rect.w + d[0] * step, h: rect.h + d[1] * step }
    )
  }

  return (
    <div
      role="region"
      aria-label={t('agent.title')}
      data-testid="agent-floating"
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
      className="pop fixed z-[45] flex flex-col overflow-hidden rounded-xl border border-[var(--bd2)] bg-[var(--sb)] shadow-[var(--shadow)]"
    >
      <button
        type="button"
        aria-label={t('agent.floatMove')}
        title={t('agent.floatMove')}
        onPointerDown={drag('move')}
        onKeyDown={keys('move')}
        className="flex h-6 w-full shrink-0 cursor-grab items-center justify-center bg-[var(--bg)] text-[var(--mu)] hover:text-[var(--tx)] active:cursor-grabbing"
      >
        <GripHorizontal className="h-4 w-4" aria-hidden />
      </button>
      <div className="min-h-0 flex-1">
        <AgentPanel />
      </div>
      <button
        type="button"
        aria-label={t('agent.floatResize')}
        title={t('agent.floatResize')}
        onPointerDown={drag('size')}
        onKeyDown={keys('size')}
        className="absolute bottom-0 right-0 flex h-5 w-5 cursor-nwse-resize items-center justify-center text-[var(--mu)] hover:text-[var(--tx)]"
      >
        <Maximize2 className="h-3 w-3 -scale-x-100" aria-hidden />
      </button>
    </div>
  )
}
