/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useTabsStore } from '@renderer/stores/useTabsStore'
import { makeApiMock, invokeCalls } from '@renderer/test/rendererTestUtils'
import { UI_CONTEXT_DEBOUNCE_MS, uiContextOf, useAgentUiContext } from './useAgentUiContext'

const invoke = vi.fn(async () => ({ success: true }))
const sent = (): unknown[][] => invokeCalls(invoke, 'agent:ui-context')
/** 시간을 보내고, 그 사이 끝난 IPC 응답까지 처리한다 */
const tick = (ms: number): Promise<void> =>
  act(async () => {
    vi.advanceTimersByTime(ms)
  })

beforeEach(() => {
  vi.useFakeTimers()
  invoke.mockClear()
  vi.stubGlobal('api', makeApiMock(invoke))
  useTabsStore.setState(useTabsStore.getInitialState(), true)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('uiContextOf', () => {
  it('turns the tabs into paths only: kind, server and folder, plus the selected paths', () => {
    // covers: Test-1604
    const store = useTabsStore.getState()
    store.openTab({ side: 'remote', server: 'me@nas:21', path: '/photos' })
    const { tabs, activeId } = useTabsStore.getState()
    const active = tabs.find((t) => t.id === activeId)!
    active.sel = ['/photos/a.jpg']
    const context = uiContextOf(tabs, activeId)
    expect(context?.active).toEqual({ kind: 'remote', server: 'me@nas:21', path: '/photos' })
    expect(context?.selection).toEqual(['/photos/a.jpg'])
    expect(context?.tabs.length).toBe(tabs.length)
    expect(JSON.stringify(context)).not.toMatch(/size|name|mtime/)
    expect(uiContextOf([], 'none')).toBeNull()
  })

  it('caps a huge selection and tab list', () => {
    // covers: Test-1604
    const store = useTabsStore.getState()
    store.openTab({ side: 'local', path: '/a' })
    const { tabs, activeId } = useTabsStore.getState()
    const active = tabs.find((t) => t.id === activeId)!
    active.sel = Array.from({ length: 500 }, (_, i) => `/a/${i}`)
    const many = Array.from({ length: 80 }, () => active)
    const context = uiContextOf(many, activeId)
    expect(context?.selection).toHaveLength(100)
    expect(context?.tabs).toHaveLength(50)
  })
})

describe('useAgentUiContext', () => {
  it('sends once after the tabs have been quiet, not on every change', async () => {
    // covers: Test-1604
    renderHook(() => useAgentUiContext())
    useTabsStore.getState().openTab({ side: 'local', path: '/one' })
    await tick(UI_CONTEXT_DEBOUNCE_MS - 10)
    useTabsStore.getState().openTab({ side: 'local', path: '/two' })
    await tick(UI_CONTEXT_DEBOUNCE_MS - 10)
    expect(sent()).toHaveLength(0)
    await tick(20)
    expect(sent()).toHaveLength(1)
    expect((sent()[0][0] as { active: { path: string } }).active.path).toBe('/two')
  })

  it('does not repeat an unchanged context, and stops listening on unmount', async () => {
    // covers: Test-1604
    useTabsStore.getState().openTab({ side: 'local', path: '/start' })
    const { unmount } = renderHook(() => useAgentUiContext())
    await tick(UI_CONTEXT_DEBOUNCE_MS)
    const first = sent().length
    expect(first).toBe(1)
    useTabsStore.setState({ split: useTabsStore.getState().split })
    await tick(UI_CONTEXT_DEBOUNCE_MS)
    expect(sent()).toHaveLength(first)
    unmount()
    useTabsStore.getState().openTab({ side: 'local', path: '/late' })
    await tick(UI_CONTEXT_DEBOUNCE_MS * 2)
    expect(sent()).toHaveLength(first)
  })

  it('does not count a send as done until main answered, so a failed one is tried again', async () => {
    // covers: Test-1633
    useTabsStore.getState().openTab({ side: 'local', path: '/start' })
    renderHook(() => useAgentUiContext())
    invoke.mockImplementationOnce(async () => ({ success: false }))
    await tick(UI_CONTEXT_DEBOUNCE_MS)
    expect(sent()).toHaveLength(1)
    useTabsStore.setState({ split: useTabsStore.getState().split })
    await tick(UI_CONTEXT_DEBOUNCE_MS)
    expect(sent()).toHaveLength(2)
    useTabsStore.setState({ split: useTabsStore.getState().split })
    await tick(UI_CONTEXT_DEBOUNCE_MS)
    expect(sent()).toHaveLength(2)
  })

  it('sends the tab it went back to even while the answer for the one before is still on its way', async () => {
    // covers: Test-1643
    const a = useTabsStore.getState().openTab({ side: 'local', path: '/a' })
    const b = useTabsStore.getState().openTab({ side: 'local', path: '/b' }, false)
    renderHook(() => useAgentUiContext())
    await tick(UI_CONTEXT_DEBOUNCE_MS)
    expect(sent()).toHaveLength(1)

    // B를 보냈지만 main의 답이 아직 오지 않았다
    let answer!: () => void
    invoke.mockImplementationOnce(
      () => new Promise((resolve) => (answer = () => resolve({ success: true })))
    )
    useTabsStore.getState().activate(b)
    await tick(UI_CONTEXT_DEBOUNCE_MS)
    expect(sent()).toHaveLength(2)
    // 답이 오기 전에 A로 돌아와 디바운스가 끝난다: 마지막으로 성공한 값(A)과 같아도 main에는 B가 가 있다
    useTabsStore.getState().activate(a)
    await tick(UI_CONTEXT_DEBOUNCE_MS)
    expect(sent()).toHaveLength(3)
    expect(sent().at(-1)?.[0]).toMatchObject({ active: { path: '/a' } })
    await act(async () => answer())
    await tick(UI_CONTEXT_DEBOUNCE_MS)
    expect(sent()).toHaveLength(3)
  })

  it('tells main to forget the tabs when there is no active tab any more', async () => {
    // covers: Test-1633
    useTabsStore.getState().openTab({ side: 'local', path: '/start' })
    renderHook(() => useAgentUiContext())
    await tick(UI_CONTEXT_DEBOUNCE_MS)
    expect(sent().at(-1)?.[0]).toMatchObject({ active: { path: '/start' } })
    act(() => useTabsStore.setState({ tabs: [], activeId: 'gone' }))
    await tick(UI_CONTEXT_DEBOUNCE_MS)
    expect(sent().at(-1)).toEqual([null])
  })
})
