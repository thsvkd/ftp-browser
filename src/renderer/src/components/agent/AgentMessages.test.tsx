/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { parseBlocks } from '@renderer/lib/agentText'
import { useAgentStore, type AgentMessage } from '@renderer/stores/useAgentStore'
import { AgentMessages } from './AgentMessages'
import { resetAgentStore } from './agentTestHarness'

vi.mock('@renderer/lib/agentText', async (original) => {
  const real = await original<typeof import('@renderer/lib/agentText')>()
  return { ...real, parseBlocks: vi.fn(real.parseBlocks) }
})

beforeEach(() => {
  resetAgentStore()
  vi.mocked(parseBlocks).mockClear()
})
afterEach(cleanup)

describe('long conversation rows', () => {
  it('draws only the message that changed while a reply streams in', () => {
    // covers: Test-1633
    const old: AgentMessage[] = Array.from({ length: 30 }, (_, i) => ({
      id: i + 1,
      kind: 'agent',
      text: `answer ${i}`
    }))
    act(() => useAgentStore.setState({ messages: old }))
    render(<AgentMessages />)
    expect(parseBlocks).toHaveBeenCalledTimes(30)
    vi.mocked(parseBlocks).mockClear()
    act(() =>
      useAgentStore.setState({
        messages: [...old.slice(0, -1), { id: 30, kind: 'agent', text: 'answer 29 and more' }]
      })
    )
    expect(parseBlocks).toHaveBeenCalledTimes(1)
  })
})
