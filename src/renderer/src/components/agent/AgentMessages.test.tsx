/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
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

describe('tricky characters in the chat', () => {
  const RLO = '\u202E'
  const at = (...messages: AgentMessage[]): void => {
    act(() => useAgentStore.setState({ messages }))
    render(<AgentMessages />)
  }

  it('spells out direction and invisible characters in every kind of message, code blocks included', () => {
    // covers: Test-1637
    at(
      { id: 1, kind: 'user', text: `read cod${RLO}fdp.exe` },
      {
        id: 2,
        kind: 'agent',
        text: `Here: cod${RLO}fdp.exe and \`in${RLO}line\`\n\`\`\`\nco${RLO}de\n\`\`\``
      },
      {
        id: 3,
        kind: 'tool',
        toolId: 't',
        title: `ftp-browser: rename cod${RLO}fdp.exe`,
        status: 'completed'
      },
      { id: 4, kind: 'note', text: `Something went wrong: cod${RLO}fdp.exe` },
      { id: 5, kind: 'rejected', text: `shell cod${RLO}fdp.exe` }
    )
    const log = screen.getByRole('log')
    expect(log.textContent).not.toContain(RLO)
    expect(log.textContent?.match(/\\u\{202E\}/g)).toHaveLength(7)
    expect(log.querySelector('pre code')?.textContent).toBe('co\\u{202E}de')
  })

  it('keeps line breaks and tabs, which are what the text is made of', () => {
    // covers: Test-1637
    at({ id: 1, kind: 'user', text: 'one\r\ntwo\tthree' })
    expect(screen.getByRole('log').textContent).toContain('one\r\ntwo\tthree')
  })
})
