/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { en } from '@renderer/i18n/locales/en'
import { useAgentStore } from '@renderer/stores/useAgentStore'
import { ApprovalCards } from './ApprovalCards'
import { request, resetAgentStore, stubAgentApi, type AgentApi } from './agentTestHarness'

let api: AgentApi
const cards = (): HTMLElement[] => screen.queryAllByRole('group')
const button = (card: HTMLElement, name: string): HTMLElement =>
  within(card).getByRole('button', { name })
const show = (...list: ReturnType<typeof request>[]): void => {
  act(() => useAgentStore.setState({ approvals: list }))
  render(<ApprovalCards />)
}

beforeEach(() => {
  resetAgentStore()
  api = stubAgentApi({ 'agent:approval-respond': true })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('approval card contents', () => {
  it('tells local from remote, names the server and lists every path in full', () => {
    // covers: Test-1426
    show(
      request({
        id: 'l',
        tool: 'local_rename',
        risk: 'write',
        scope: 'local',
        server: undefined,
        paths: ['/Users/me/Documents/a.txt', '/Users/me/Documents/b.txt']
      }),
      request({ id: 'r', tool: 'rename', risk: 'write', scope: 'remote', paths: ['/x', '/y'] })
    )
    const [local, remote] = cards()
    expect(within(local).getByText(new RegExp(en['agent.approval.scope.local']))).toBeTruthy()
    expect(within(local).queryByText(/me@nas:21/)).toBeNull()
    expect(within(local).getByText('/Users/me/Documents/a.txt')).toBeTruthy()
    expect(within(local).getByText('/Users/me/Documents/b.txt')).toBeTruthy()
    expect(within(remote).getByText(/On the server/)).toBeTruthy()
    expect(within(remote).getByText(/Server me@nas:21/)).toBeTruthy()
    expect(
      within(remote)
        .getAllByRole('listitem')
        .map((li) => li.textContent)
    ).toEqual(['/x', '/y'])
  })

  it('warns that a delete cannot be undone and that a folder loses what is inside, in words and an icon', () => {
    // covers: Test-1426
    show(
      request({
        id: 'd',
        tool: 'delete',
        risk: 'delete',
        irreversible: true,
        canAllowSession: false
      })
    )
    const [card] = cards()
    expect(card.getAttribute('data-risk')).toBe('delete')
    expect(within(card).getByText(en['agent.risk.delete'])).toBeTruthy()
    expect(within(card).getByText(new RegExp(en['agent.approval.irreversible']))).toBeTruthy()
    expect(within(card).getByText(new RegExp(en['agent.approval.folderContents']))).toBeTruthy()
    expect(card.querySelector('svg')).toBeTruthy()
  })

  it('says a text read sends the file contents to the model, even though its level is upload', () => {
    // covers: Test-1426
    show(
      request({
        id: 'rd',
        tool: 'local_read_text_file',
        risk: 'upload',
        scope: 'local',
        server: undefined,
        paths: ['/Users/me/Documents/notes.txt']
      }),
      request({ id: 'up' })
    )
    const [read, upload] = cards()
    expect(within(read).getByText(en['agent.approval.contentSent'])).toBeTruthy()
    expect(within(upload).queryByText(en['agent.approval.contentSent'])).toBeNull()
  })

  it('compares the size and modified time of the file that exists with the one that replaces it', async () => {
    // covers: Test-1426
    vi.unstubAllGlobals()
    api = stubAgentApi({
      'ftp:list': {
        path: '/photos',
        entries: [{ name: 'a.jpg', type: 'file', size: 2048, modifiedAt: '2024-01-02T03:04:00Z' }]
      },
      'local:stat': [
        { name: 'a.jpg', type: 'file', size: 4096, modifiedAt: '2025-05-06T07:08:00Z' }
      ]
    })
    show(request({ id: 'o', tool: 'upload', risk: 'overwrite' }))
    const [card] = cards()
    await waitFor(() => expect(within(card).getByText(/2 KB/)).toBeTruthy())
    expect(within(card).getByText(/4 KB/)).toBeTruthy()
    expect(within(card).getByText(en['agent.approval.existing'], { exact: false })).toBeTruthy()
    expect(within(card).getByText(en['agent.approval.incoming'], { exact: false })).toBeTruthy()
    expect(api.calls('ftp:list')).toEqual([['me@nas:21', '/photos']])
    expect(api.calls('local:stat')).toEqual([[['/Users/me/a.jpg']]])
  })

  it('folds a long list and shows all of it on request', () => {
    // covers: Test-1426
    const paths = Array.from({ length: 12 }, (_, i) => `/data/file-${i}.txt`)
    show(
      request({ id: 'many', tool: 'delete', risk: 'delete', irreversible: true, paths, omitted: 3 })
    )
    const [card] = cards()
    expect(within(card).getAllByRole('listitem')).toHaveLength(5)
    expect(within(card).getByText(/3/, { selector: 'p' })).toBeTruthy()
    const more = button(card, 'Show all (12)')
    expect(more.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(more)
    expect(within(card).getAllByRole('listitem')).toHaveLength(12)
    expect(button(card, en['agent.approval.showLess']).getAttribute('aria-expanded')).toBe('true')
  })

  it('copies the paths', async () => {
    // covers: Test-1426
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    show(request({ paths: ['/a', '/b'] }))
    fireEvent.click(button(cards()[0], en['agent.approval.copy']))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/a\n/b'))
  })
})

describe('approval card buttons', () => {
  it('sends allow, allow-session and deny to the card’s own id', () => {
    // covers: Test-1591
    show(request({ id: 'one' }), request({ id: 'two' }))
    const [first, second] = cards()
    fireEvent.click(button(first, en['agent.approval.allow']))
    fireEvent.click(button(first, en['agent.approval.allowSession']))
    fireEvent.click(button(second, en['agent.approval.deny']))
    expect(api.calls('agent:approval-respond')).toEqual([
      ['one', 'allow'],
      ['one', 'allow-session'],
      ['two', 'deny']
    ])
  })

  it('has no allow-for-this-session button on a delete, only "this batch only"', () => {
    // covers: Test-1591
    show(
      request({
        id: 'del',
        tool: 'delete',
        risk: 'delete',
        irreversible: true,
        canAllowSession: false
      })
    )
    const [card] = cards()
    expect(
      within(card).queryByRole('button', { name: en['agent.approval.allowSession'] })
    ).toBeNull()
    fireEvent.click(button(card, en['agent.approval.allowBatch']))
    expect(api.calls('agent:approval-respond')).toEqual([['del', 'allow']])
  })

  it('leaves the session button out whenever main does not offer one', () => {
    // covers: Test-1591
    show(request({ id: 'x', canAllowSession: false }))
    expect(screen.queryByRole('button', { name: en['agent.approval.allowSession'] })).toBeNull()
  })

  it('puts the first focus on Deny, and does not take it from a text box being typed in', () => {
    // covers: Test-1591
    show(request({ id: 'del', tool: 'delete', risk: 'delete', irreversible: true }))
    expect(document.activeElement).toBe(button(cards()[0], en['agent.approval.deny']))
    cleanup()

    const input = document.body.appendChild(document.createElement('textarea'))
    input.focus()
    show(request({ id: 'typing' }))
    expect(document.activeElement).toBe(input)
    input.remove()
  })
})

describe('waiting cards', () => {
  it('drops a card when it closes, keeps the others in order, and shows the count', () => {
    // covers: Test-1592
    show(request({ id: 'a' }), request({ id: 'b' }), request({ id: 'c' }))
    expect(cards()).toHaveLength(3)
    expect(screen.getAllByText('3 actions are waiting for your approval').length).toBeGreaterThan(0)
    act(() =>
      useAgentStore.setState((s) => ({ approvals: s.approvals.filter((r) => r.id !== 'b') }))
    )
    expect(cards()).toHaveLength(2)
    expect(screen.getAllByText('2 actions are waiting for your approval').length).toBeGreaterThan(0)
    expect(screen.getByTestId('approval-cards').className).toContain('agent-pulse')
  })

  it('announces the waiting cards to assistive technology and goes quiet when there are none', () => {
    // covers: Test-1592
    const { container } = render(<ApprovalCards />)
    const alert = (): HTMLElement => container.querySelector('[role="alert"]') as HTMLElement
    expect(alert().textContent).toBe('')
    act(() => useAgentStore.setState({ approvals: [request({ id: 'a' })] }))
    expect(alert().getAttribute('aria-live')).toBe('assertive')
    expect(alert().textContent).toBe('1 action is waiting for your approval')
    act(() => useAgentStore.setState({ approvals: [] }))
    expect(alert().textContent).toBe('')
    expect(screen.queryByTestId('approval-cards')).toBeNull()
  })
})
