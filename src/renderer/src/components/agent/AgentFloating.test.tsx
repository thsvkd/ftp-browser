/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { en } from '@renderer/i18n/locales/en'
import { useAgentStore } from '@renderer/stores/useAgentStore'
import { clampRect, FLOAT_MIN } from '@renderer/lib/agentFloat'
import { AgentFloating } from './AgentFloating'
import { resetAgentStore, stubAgentApi } from './agentTestHarness'

const size = (w: number, h: number): void => {
  Object.assign(window, { innerWidth: w, innerHeight: h })
}
const panel = (): HTMLElement => screen.getByTestId('agent-floating')
const at = (): [number, number, number, number] => {
  const { left, top, width, height } = panel().style
  return [parseInt(left), parseInt(top), parseInt(width), parseInt(height)]
}

beforeEach(() => {
  resetAgentStore()
  stubAgentApi()
  size(1200, 800)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('clampRect', () => {
  it('keeps the panel inside the window and never smaller than the minimum', () => {
    // covers: Test-1429, Test-1603
    expect(clampRect({ x: -50, y: -9, w: 400, h: 400 }, 1000, 700)).toEqual({
      x: 0,
      y: 0,
      w: 400,
      h: 400
    })
    expect(clampRect({ x: 900, y: 650, w: 400, h: 400 }, 1000, 700)).toEqual({
      x: 600,
      y: 300,
      w: 400,
      h: 400
    })
    expect(clampRect({ x: 0, y: 0, w: 10, h: 10 }, 1000, 700)).toMatchObject({
      w: FLOAT_MIN.w,
      h: FLOAT_MIN.h
    })
    // 창이 최소 크기보다 작으면 창에 맞춘다
    expect(clampRect({ x: 50, y: 50, w: 400, h: 400 }, 300, 250)).toEqual({
      x: 0,
      y: 0,
      w: 300,
      h: 250
    })
  })
})

describe('AgentFloating', () => {
  it('draws nothing while docked, and the panel with its handles once floating', () => {
    // covers: Test-1429, Test-1603
    const { container } = render(<AgentFloating />)
    expect(container.innerHTML).toBe('')
    act(() => useAgentStore.getState().setFloating(true))
    expect(panel()).toBeTruthy()
    expect(screen.getByTestId('agent-panel')).toBeTruthy()
    expect(screen.getByRole('button', { name: en['agent.floatMove'] })).toBeTruthy()
    expect(screen.getByRole('button', { name: en['agent.floatResize'] })).toBeTruthy()
  })

  it('starts at the bottom right of the window', () => {
    // covers: Test-1429, Test-1603
    useAgentStore.setState({ floating: true })
    render(<AgentFloating />)
    expect(at()).toEqual([796, 192, 380, 560])
  })

  it('moves and resizes from the keyboard, in larger steps with Shift, and remembers it', () => {
    // covers: Test-1429, Test-1603
    useAgentStore.setState({ floating: true, rect: { x: 100, y: 100, w: 400, h: 400 } })
    render(<AgentFloating />)
    const move = screen.getByRole('button', { name: en['agent.floatMove'] })
    fireEvent.keyDown(move, { key: 'ArrowRight' })
    fireEvent.keyDown(move, { key: 'ArrowDown', shiftKey: true })
    expect(at()).toEqual([116, 164, 400, 400])
    const grip = screen.getByRole('button', { name: en['agent.floatResize'] })
    fireEvent.keyDown(grip, { key: 'ArrowRight', shiftKey: true })
    fireEvent.keyDown(grip, { key: 'ArrowUp' })
    expect(at()).toEqual([116, 164, 464, 384])
    expect(useAgentStore.getState().rect).toEqual({ x: 116, y: 164, w: 464, h: 384 })
  })

  it('cannot be pushed out of the window with the keyboard', () => {
    // covers: Test-1429, Test-1603
    useAgentStore.setState({ floating: true, rect: { x: 5, y: 5, w: 400, h: 400 } })
    render(<AgentFloating />)
    const move = screen.getByRole('button', { name: en['agent.floatMove'] })
    for (let i = 0; i < 3; i++) fireEvent.keyDown(move, { key: 'ArrowLeft', shiftKey: true })
    expect(at()[0]).toBe(0)
  })

  it('pulls the panel back in when the window shrinks', () => {
    // covers: Test-1429, Test-1603
    useAgentStore.setState({ floating: true, rect: { x: 700, y: 300, w: 400, h: 400 } })
    render(<AgentFloating />)
    act(() => {
      size(600, 500)
      window.dispatchEvent(new Event('resize'))
    })
    expect(at()).toEqual([200, 100, 400, 400])
  })

  it('follows a pointer drag', () => {
    // covers: Test-1429, Test-1603
    useAgentStore.setState({ floating: true, rect: { x: 100, y: 100, w: 400, h: 400 } })
    render(<AgentFloating />)
    const move = screen.getByRole('button', { name: en['agent.floatMove'] })
    fireEvent.pointerDown(move, { clientX: 10, clientY: 10, pointerId: 1 })
    fireEvent(move, new MouseEvent('pointermove', { clientX: 60, clientY: 30 }))
    expect(at()).toEqual([150, 120, 400, 400])
    fireEvent(move, new MouseEvent('pointerup'))
    fireEvent(move, new MouseEvent('pointermove', { clientX: 300, clientY: 300 }))
    expect(at()).toEqual([150, 120, 400, 400])
  })

  it('shares the conversation with the side panel and docks back from the header', () => {
    // covers: Test-1429, Test-1603
    useAgentStore.setState({
      floating: true,
      messages: [{ id: 1, kind: 'user', text: 'still here' }],
      chat: { provider: 'claude', state: 'ready', running: false },
      status: { claude: { installed: true, login: 'logged-in' } }
    })
    render(<AgentFloating />)
    expect(screen.getByText(/still here/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en['agent.dock'] }))
    expect(useAgentStore.getState().floating).toBe(false)
    expect(screen.queryByTestId('agent-floating')).toBeNull()
  })
})
