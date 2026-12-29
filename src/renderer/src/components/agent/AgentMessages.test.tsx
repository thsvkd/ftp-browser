/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { en } from '@renderer/i18n/locales/en'
import { parseBlocks } from '@renderer/lib/agentText'
import type { AgentMessage } from '@renderer/lib/agentTranscript'
import { useAgentStore } from '@renderer/stores/useAgentStore'
import { AgentMessages } from './AgentMessages'
import { useTabsStore } from '@renderer/stores/useTabsStore'
import { resetAgentStore, stubAgentApi } from './agentTestHarness'

vi.mock('@renderer/lib/agentText', async (original) => {
  const real = await original<typeof import('@renderer/lib/agentText')>()
  return { ...real, parseBlocks: vi.fn(real.parseBlocks) }
})

beforeEach(() => {
  resetAgentStore()
  vi.mocked(parseBlocks).mockClear()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
const show = (messages: AgentMessage[], over: Record<string, unknown> = {}): void => {
  act(() => useAgentStore.setState({ messages, ...over }))
  render(<AgentMessages />)
}
const RUNNING = { chat: { provider: 'claude', state: 'running', running: true } }
const step = (id: number, over: Record<string, unknown> = {}): AgentMessage =>
  ({
    id,
    kind: 'tool',
    toolId: `t${id}`,
    title: 'x',
    tool: 'list_directory',
    target: `/a/b/c/d${id}`,
    status: 'completed',
    startedAt: id * 1000,
    endedAt: id * 1000 + 1500,
    ...over
  }) as AgentMessage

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

describe('rich text', () => {
  it('draws tables and lists as real elements, and nothing the text did not ask for', () => {
    // covers: Test-1684
    show([
      {
        id: 1,
        kind: 'agent',
        text: '## Files\n| Name | Size |\n|:--|--:|\n| a.jpg | **1 MB** |\n\n2. two\n   - <b>x</b>\n\n[l](http://e.test) ![i](http://e.test/p.png)'
      }
    ])
    const log = screen.getByRole('log')
    expect(within(log).getByRole('heading', { name: 'Files' })).toBeTruthy()
    expect(
      within(log)
        .getAllByRole('columnheader')
        .map((c) => c.textContent)
    ).toEqual(['Name', 'Size'])
    const [, size] = within(log).getAllByRole('cell')
    expect([size.textContent, size.className.includes('text-right')]).toEqual(['1 MB', true])
    expect(log.querySelector('ol')?.start).toBe(2)
    expect(log.querySelector('ol ul li')?.textContent).toBe('<b>x</b>')
    expect(log.querySelector('b, a, img, script')).toBeNull()
  })
})

describe('jump to the end', () => {
  it('appears when new text comes below what the user reads, and follows again after a click', () => {
    // covers: Test-1691
    const say = (text: string): AgentMessage[] => [{ id: 1, kind: 'agent', text }]
    show(say('a'))
    const box = screen.getByTestId('agent-log')
    for (const [k, v] of Object.entries({ scrollHeight: 1000, clientHeight: 200 }))
      Object.defineProperty(box, k, { configurable: true, value: v })
    const button = (): HTMLElement | null =>
      screen.queryByRole('button', { name: en['agent.toBottom'] })
    expect(button()).toBeNull()
    box.scrollTop = 100
    fireEvent.scroll(box)
    act(() => useAgentStore.setState({ messages: say('ab') }))
    expect(box.scrollTop).toBe(100)
    fireEvent.click(button()!)
    expect(box.scrollTop).toBe(1000)
    expect(button()).toBeNull()
    act(() => useAgentStore.setState({ messages: say('abc') }))
    expect(box.scrollTop).toBe(1000)
  })
})

describe('taking text out of the chat', () => {
  it('lets messages be selected, and copies a reply as the text the agent wrote', async () => {
    // covers: Test-1685
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    show([
      { id: 1, kind: 'user', text: 'hi' },
      { id: 2, kind: 'agent', text: 'First' },
      { id: 3, kind: 'agent', text: '**Bold** \u202Ex\n```sh\nls\n```' }
    ])
    expect(screen.getByRole('log').className).toContain('select-text')
    // 턴의 마지막 답에만 단추가 있다
    const [copy, ...more] = screen.getAllByRole('button', { name: en['agent.copyReply'] })
    expect(more).toEqual([])
    await act(async () => void fireEvent.click(copy))
    expect(writeText).toHaveBeenCalledWith('**Bold** \\u{202E}x\n```sh\nls\n```')
    expect(screen.getByRole('button', { name: en['agent.copied'] })).toBeTruthy()
    await act(
      async () => void fireEvent.click(screen.getByRole('button', { name: en['agent.copyCode'] }))
    )
    expect(writeText).toHaveBeenLastCalledWith('ls')
  })
})

describe('steps', () => {
  it('folds finished steps into one line with the time and the failures, and opens on a click', () => {
    // covers: Test-1686
    show([step(1), step(2), step(3, { status: 'failed' })])
    const head = screen.getByRole('button', { name: /3 steps/ })
    expect(head.textContent).toBe('3 steps· 3.5s· 1 failed')
    expect(document.querySelectorAll('[data-status]')).toHaveLength(0)
    fireEvent.click(head)
    expect(head.getAttribute('aria-expanded')).toBe('true')
    const rows = [...document.querySelectorAll('[data-status]')]
    expect(rows.map((r) => r.textContent)).toEqual([
      'Read folder…/c/d1done1.5s',
      'Read folder…/c/d2done1.5s',
      'Read folder…/c/d3failed1.5s'
    ])
    expect(within(rows[0] as HTMLElement).getByTitle('/a/b/c/d1')).toBeTruthy()
  })

  it('shows the latest steps while they run, and one step as it is', () => {
    // covers: Test-1686
    const live = { status: 'in_progress', endedAt: undefined }
    show([1, 2, 3, 4].map((i) => step(i)).concat(step(5, live)), RUNNING)
    expect(document.querySelectorAll('[data-status]')).toHaveLength(3)
    act(() =>
      useAgentStore.setState({ messages: [step(1, { target: '/a/b/x.txt → /a/b/y.txt' })] })
    )
    expect(screen.getByTitle('/a/b/x.txt → /a/b/y.txt').textContent).toBe('x.txt → y.txt')
    expect(screen.queryByRole('button', { name: /step/ })).toBeNull()
    expect(document.querySelectorAll('[data-status]')).toHaveLength(1)
  })
})

describe('what the agent is doing', () => {
  const status = (): string | null => screen.queryByRole('status')?.textContent ?? null
  it('says it is thinking until there is text or a running step, and counts the seconds', () => {
    // covers: Test-1687
    vi.useFakeTimers({ now: 10_000 })
    const user: AgentMessage = { id: 1, kind: 'user', text: 'hi' }
    show([user], { ...RUNNING, turnStartedAt: 10_000 })
    expect(status()).toBe(en['agent.thinking'])
    expect(document.body.textContent).not.toContain('2s')
    act(() => void vi.advanceTimersByTime(4000))
    expect(document.body.textContent).toContain('4s')
    act(() => useAgentStore.setState({ messages: [user, step(2, { status: 'pending' })] }))
    expect(status()).toBeNull()
    act(() => useAgentStore.setState({ messages: [user, step(2)] }))
    expect(status()).toBe(en['agent.thinking'])
    act(() => useAgentStore.setState({ messages: [user, { id: 3, kind: 'agent', text: 'a' }] }))
    expect(status()).toBeNull()
  })

  it('marks a message that is still on its way', () => {
    // covers: Test-1680
    show(
      [
        { id: 1, kind: 'user', text: 'one', pending: 'tool' },
        { id: 2, kind: 'user', text: 'two', pending: 'queued' }
      ],
      RUNNING
    )
    const [one, two] = screen.getAllByRole('listitem').map((li) => li.textContent)
    expect(one).toBe(`You: one${en['agent.pending']}`)
    expect(two).toBe(`You: two${en['agent.queued']}`)
  })
})

describe('an empty conversation', () => {
  it('offers questions it can answer at once, only when a folder is open', async () => {
    // covers: Test-1690
    const api = stubAgentApi({ 'agent:start': { ok: true }, 'agent:send': { ok: true } })
    act(() => useTabsStore.setState({ tabs: [], activeId: '' }))
    show([])
    expect(screen.getByRole('heading', { name: en['agent.emptyTitle'] })).toBeTruthy()
    expect(screen.queryByRole('list', { name: en['agent.suggestions'] })).toBeNull()
    act(() => useTabsStore.getState().openTab({ side: 'local', path: '/a' }))
    const names = (): Array<string | null> =>
      within(screen.getByRole('list', { name: en['agent.suggestions'] }))
        .getAllByRole('button')
        .map((b) => b.textContent)
    expect(names()[0]).toBe(en['agent.suggest.size'])
    act(() =>
      useTabsStore.setState((s) => ({ tabs: s.tabs.map((x) => ({ ...x, sel: ['b.txt'] })) }))
    )
    expect(names()[0]).toBe(en['agent.suggest.selection'])
    expect(names()).toHaveLength(3)
    await act(
      async () =>
        void fireEvent.click(screen.getByRole('button', { name: en['agent.suggest.size'] }))
    )
    expect(api.calls('agent:start')).toEqual([['claude']])
  })
})
