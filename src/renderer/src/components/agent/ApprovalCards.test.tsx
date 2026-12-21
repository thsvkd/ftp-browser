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

  it('compares the size and modified time of the file that exists with the one that replaces it', () => {
    // covers: Test-1426, Test-1618
    show(
      request({
        id: 'o',
        tool: 'upload',
        risk: 'overwrite',
        overwrites: [
          {
            name: 'a.jpg',
            existing: { size: 2048, modifiedAt: '2024-01-02T03:04:00Z' },
            incoming: { size: 4096, modifiedAt: '2025-05-06T07:08:00Z' }
          },
          { name: 'b.jpg', existing: { size: 1, modifiedAt: 'unknown' }, incoming: null }
        ]
      })
    )
    const [card] = cards()
    expect(within(card).getByText(/2 KB/)).toBeTruthy()
    expect(within(card).getByText(/4 KB/)).toBeTruthy()
    expect(within(card).getAllByText(en['agent.approval.existing'], { exact: false })).toHaveLength(
      2
    )
    expect(within(card).getAllByText(en['agent.approval.incoming'], { exact: false })).toHaveLength(
      2
    )
    // 알 수 없는 값은 줄표로 보이고, 시각을 읽을 수 없으면 받은 글자를 그대로 보인다
    expect(within(card).getByText(/unknown/)).toBeTruthy()
    expect(within(card).getByText(/—/)).toBeTruthy()
  })

  it('reads the comparison from the card, not from the app, so shortened paths get it too', () => {
    // covers: Test-1618
    vi.unstubAllGlobals()
    api = stubAgentApi({})
    show(
      request({
        id: 'o',
        tool: 'upload',
        risk: 'overwrite',
        paths: ['/photos', `/Users/me/${'long'.repeat(80)}…a.jpg`],
        overwrites: [
          {
            name: 'a.jpg',
            existing: { size: 2048, modifiedAt: '2024-01-02T03:04:00Z' },
            incoming: { size: 4096, modifiedAt: '2025-05-06T07:08:00Z' }
          }
        ]
      })
    )
    expect(within(cards()[0]).getByText(/2 KB/)).toBeTruthy()
    expect(api.calls('ftp:list')).toEqual([])
    expect(api.calls('local:stat')).toEqual([])
  })

  it('shows no comparison when the card carries none', () => {
    // covers: Test-1618
    show(request({ id: 'o', tool: 'upload', risk: 'overwrite' }))
    expect(
      within(cards()[0]).queryByText(en['agent.approval.existing'], { exact: false })
    ).toBeNull()
  })

  it('says what each delete target is and how much a folder holds, with a total', () => {
    // covers: Test-1617
    show(
      request({
        id: 'd',
        tool: 'delete',
        risk: 'delete',
        irreversible: true,
        canAllowSession: false,
        paths: ['/site', '/readme.txt', '/missing.txt'],
        targets: [{ kind: 'folder', items: 3, size: 500 }, { kind: 'file', size: 2048 }, null]
      })
    )
    const items = within(cards()[0]).getAllByRole('listitem')
    expect(items[0].textContent).toBe('/siteFolder · 3 items · 500 B')
    expect(items[1].textContent).toBe('/readme.txtFile · 2 KB')
    expect(items[2].textContent).toBe('/missing.txt')
    // 하나라도 읽지 못한 대상이 있으면 합계는 내지 않는다
    expect(within(cards()[0]).queryByText(/in total/)).toBeNull()
  })

  it('totals the items and sizes when every target is known, and marks a lower bound with a plus', () => {
    // covers: Test-1617
    show(
      request({
        id: 'd',
        tool: 'delete',
        risk: 'delete',
        irreversible: true,
        canAllowSession: false,
        paths: ['/a', '/b'],
        targets: [
          { kind: 'folder', items: 1000, size: 4096, more: true },
          { kind: 'file', size: 1024 }
        ]
      })
    )
    const [card] = cards()
    expect(within(card).getAllByRole('listitem')[0].textContent).toContain('Folder · 1,000+ items')
    expect(within(card).getByText('1,002+ items in total, 5 KB+')).toBeTruthy()
  })

  it('warns about a folder losing what is inside only when a folder is among the targets', () => {
    // covers: Test-1617
    const base = {
      tool: 'delete',
      risk: 'delete',
      irreversible: true,
      canAllowSession: false
    } as const
    show(
      request({ ...base, id: 'files', paths: ['/a'], targets: [{ kind: 'file', size: 1 }] }),
      request({
        ...base,
        id: 'folder',
        paths: ['/b'],
        targets: [{ kind: 'folder', items: 0, size: 0 }]
      }),
      request({ ...base, id: 'unknown', paths: ['/c'] })
    )
    const [files, folder, unknown] = cards()
    const warning = new RegExp(en['agent.approval.folderContents'])
    expect(within(files).queryByText(warning)).toBeNull()
    expect(within(files).getByText(new RegExp(en['agent.approval.irreversible']))).toBeTruthy()
    expect(within(folder).getByText(warning)).toBeTruthy()
    expect(within(unknown).getByText(warning)).toBeTruthy()
  })

  it('shows the full path on request, with tricky characters written out, and copies it', async () => {
    // covers: Test-1619
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const long = `/${'d'.repeat(250)}/file.txt`
    show(
      request({
        id: 'f',
        tool: 'delete',
        risk: 'delete',
        paths: ['/a\\u{202E}b.txt', `${long.slice(0, 100)}…${long.slice(-99)}`],
        fullPaths: ['/a\u202Eb.txt', long]
      })
    )
    const [card] = cards()
    expect(within(card).queryByText(long)).toBeNull()
    const toggle = button(card, en['agent.approval.fullPaths'])
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    // 방향 바꿈 문자는 글자로 풀어 쓰고, 줄이지 않은 경로가 보인다
    expect(within(card).getByText('/a\\u{202E}b.txt')).toBeTruthy()
    expect(within(card).getByText(long)).toBeTruthy()
    expect(card.textContent).not.toContain('\u202E')
    fireEvent.click(toggle)
    expect(within(card).queryByText(long)).toBeNull()

    fireEvent.click(button(card, en['agent.approval.copy']))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`/a\\u{202E}b.txt\n${long}`))
  })

  it('has no full-path switch when nothing was shortened or escaped', () => {
    // covers: Test-1619
    show(request({ id: 'p', paths: ['/a', '/b'] }))
    expect(screen.queryByRole('button', { name: en['agent.approval.fullPaths'] })).toBeNull()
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
