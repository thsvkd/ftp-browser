/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { en } from '@renderer/i18n/locales/en'
import { useListingStore } from '@renderer/stores/useListingStore'
import { useAgentStore } from '@renderer/stores/useAgentStore'
import { useTabsStore } from '@renderer/stores/useTabsStore'
import { request, resetAgentStore, stubAgentApi } from '@renderer/components/agent/agentTestHarness'
import {
  remoteLoc,
  setupExplorer,
  type ExplorerHarness
} from '@renderer/components/explorer/explorerTestHarness'
import { RightRail } from './RightRail'

let h: ExplorerHarness
afterEach(() => {
  vi.unstubAllGlobals()
  cleanup()
  h.restore()
})

beforeEach(() => resetAgentStore())

describe('RightRail', () => {
  it('has no shelf segment anymore: the info tab is selected and fills the rail', () => {
    // covers: Test-1254
    h = setupExplorer({ remote: { '/photos': [] } })
    useTabsStore.getState().openTab(remoteLoc('/photos'))
    useListingStore.getState().put(remoteLoc('/photos'), [])
    render(<RightRail />)

    const rail = screen.getByRole('region', { name: en['rail.info'] })
    expect(rail.getAttribute('data-region')).toBe('info')
    expect(
      within(rail)
        .getAllByRole('tab')
        .map((tab) => tab.textContent)
    ).toEqual([en['rail.info'], en['agent.title']])
    expect(
      within(rail).getByRole('tab', { name: en['rail.info'] }).getAttribute('aria-selected')
    ).toBe('true')
    expect(within(rail).getByRole('heading', { name: 'photos' })).toBeTruthy()
  })

  it('switches between the info and agent tabs by click and by arrow key, with one tab stop', () => {
    // covers: Test-1602
    h = setupExplorer({ remote: { '/photos': [] } })
    stubAgentApi()
    render(<RightRail />)
    const info = screen.getByRole('tab', { name: en['rail.info'] })
    const agent = screen.getByRole('tab', { name: en['agent.title'] })
    expect([info.tabIndex, agent.tabIndex]).toEqual([0, -1])
    fireEvent.keyDown(info, { key: 'ArrowRight' })
    expect(useAgentStore.getState().railTab).toBe('agent')
    expect(agent.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('region', { name: en['agent.title'] })).toBeTruthy()
    expect(screen.getByTestId('agent-panel')).toBeTruthy()
    fireEvent.click(info)
    expect(useAgentStore.getState().railTab).toBe('info')
    expect(screen.queryByTestId('agent-panel')).toBeNull()
  })

  it('shows how many approvals wait on the agent tab even while the info tab is open', () => {
    // covers: Test-1602
    h = setupExplorer({ remote: { '/photos': [] } })
    useAgentStore.setState({ approvals: [request({ id: 'a' }), request({ id: 'b' })] })
    render(<RightRail />)
    expect(screen.getByLabelText('2 actions are waiting for your approval').textContent).toBe('2')
  })

  it('leaves only a dock button in the tab while the panel floats', () => {
    // covers: Test-1603
    h = setupExplorer({ remote: { '/photos': [] } })
    stubAgentApi()
    useAgentStore.setState({ railTab: 'agent', floating: true })
    render(<RightRail />)
    expect(screen.queryByTestId('agent-panel')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en['agent.dock'] }))
    expect(useAgentStore.getState().floating).toBe(false)
    expect(screen.getByTestId('agent-panel')).toBeTruthy()
  })
})
