/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useTabsStore } from '@renderer/stores/useTabsStore'
import { makeApiMock, invokeCalls } from '@renderer/test/rendererTestUtils'
import { UI_CONTEXT_DEBOUNCE_MS, uiContextOf, useAgentUiContext } from './useAgentUiContext'

const invoke = vi.fn(async () => ({ success: true }))
const sent = (): unknown[][] => invokeCalls(invoke, 'agent:ui-context')
const tick = (ms: number): void => void act(() => vi.advanceTimersByTime(ms))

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
  it('sends once after the tabs have been quiet, not on every change', () => {
    // covers: Test-1604
    renderHook(() => useAgentUiContext())
    useTabsStore.getState().openTab({ side: 'local', path: '/one' })
    tick(UI_CONTEXT_DEBOUNCE_MS - 10)
    useTabsStore.getState().openTab({ side: 'local', path: '/two' })
    tick(UI_CONTEXT_DEBOUNCE_MS - 10)
    expect(sent()).toHaveLength(0)
    tick(20)
    expect(sent()).toHaveLength(1)
    expect((sent()[0][0] as { active: { path: string } }).active.path).toBe('/two')
  })

  it('does not repeat an unchanged context, and stops listening on unmount', () => {
    // covers: Test-1604
    useTabsStore.getState().openTab({ side: 'local', path: '/start' })
    const { unmount } = renderHook(() => useAgentUiContext())
    tick(UI_CONTEXT_DEBOUNCE_MS)
    const first = sent().length
    expect(first).toBe(1)
    useTabsStore.setState({ split: useTabsStore.getState().split })
    tick(UI_CONTEXT_DEBOUNCE_MS)
    expect(sent()).toHaveLength(first)
    unmount()
    useTabsStore.getState().openTab({ side: 'local', path: '/late' })
    tick(UI_CONTEXT_DEBOUNCE_MS * 2)
    expect(sent()).toHaveLength(first)
  })
})
