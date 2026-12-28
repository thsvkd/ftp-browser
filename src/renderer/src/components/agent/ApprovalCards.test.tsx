/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { en } from '@renderer/i18n/locales/en'
import { useAgentStore } from '@renderer/stores/useAgentStore'
import { ALLOW_DELAY_MS, ApprovalCards } from './ApprovalCards'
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
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())
  /** 카드가 맨 앞이 된 뒤 허용을 막아 두는 시간을 보낸다 */
  const settle = (): void => void act(() => vi.advanceTimersByTime(ALLOW_DELAY_MS))

  it('sends allow, allow-session and deny to the card’s own id', () => {
    // covers: Test-1591
    show(request({ id: 'one' }), request({ id: 'two' }))
    settle()
    const [first, second] = cards()
    fireEvent.click(button(second, en['agent.approval.deny']))
    fireEvent.click(button(first, en['agent.approval.allowSession']))
    expect(api.calls('agent:approval-respond')).toEqual([
      ['two', 'deny'],
      ['one', 'allow-session']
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
    settle()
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

describe('clicks that carry over to the next card', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())
  const wait = (ms = ALLOW_DELAY_MS): void => void act(() => vi.advanceTimersByTime(ms))
  const flush = (): Promise<void> => act(async () => undefined)
  const close = (id: string): void =>
    void act(() =>
      useAgentStore.setState((s) => ({ approvals: s.approvals.filter((r) => r.id !== id) }))
    )
  const allow = (card: HTMLElement): HTMLButtonElement =>
    button(card, en['agent.approval.allow']) as HTMLButtonElement

  it('holds Allow for a moment once a card comes first, but lets Deny through at once', () => {
    // covers: Test-1620
    show(request({ id: 'a' }))
    const [card] = cards()
    expect(allow(card).disabled).toBe(true)
    expect((button(card, en['agent.approval.allowSession']) as HTMLButtonElement).disabled).toBe(
      true
    )
    fireEvent.click(allow(card))
    expect(api.calls('agent:approval-respond')).toEqual([])
    expect((button(card, en['agent.approval.deny']) as HTMLButtonElement).disabled).toBe(false)
    wait(ALLOW_DELAY_MS - 1)
    expect(allow(card).disabled).toBe(true)
    wait(1)
    expect(allow(card).disabled).toBe(false)
  })

  it('ignores the second click of a double click that lands on the card that moved up', async () => {
    // covers: Test-1620
    show(request({ id: 'a' }), request({ id: 'b' }))
    wait()
    fireEvent.click(allow(cards()[0]))
    await flush()
    // main closes A, so B moves into A's place under the pointer
    close('a')
    fireEvent.click(allow(cards()[0]))
    await flush()
    expect(api.calls('agent:approval-respond')).toEqual([['a', 'allow']])
    wait()
    fireEvent.click(allow(cards()[0]))
    await flush()
    expect(api.calls('agent:approval-respond')).toEqual([
      ['a', 'allow'],
      ['b', 'allow']
    ])
  })

  it('answers with the id of the card whose button was pressed, whichever place it is in', async () => {
    // covers: Test-1620
    show(request({ id: 'a' }), request({ id: 'b' }))
    wait()
    fireEvent.click(allow(cards()[1]))
    await flush()
    expect(api.calls('agent:approval-respond')).toEqual([['b', 'allow']])
  })

  it('locks every button of a card once it has answered, and unlocks them when the answer fails', async () => {
    // covers: Test-1620
    show(request({ id: 'a' }))
    wait()
    const [card] = cards()
    fireEvent.click(allow(card))
    expect((button(card, en['agent.approval.deny']) as HTMLButtonElement).disabled).toBe(true)
    expect(allow(card).disabled).toBe(true)
    fireEvent.click(allow(card))
    await flush()
    expect(api.calls('agent:approval-respond')).toHaveLength(1)

    cleanup()
    vi.unstubAllGlobals()
    api = stubAgentApi({ 'agent:approval-respond': () => Promise.reject(new Error('down')) })
    useAgentStore.setState({ approvals: [] })
    show(request({ id: 'f' }))
    wait()
    fireEvent.click(allow(cards()[0]))
    await flush()
    expect(allow(cards()[0]).disabled).toBe(false)
  })

  it('locks a card again for the full delay each time it becomes the first, also when a restored card slips in front of it', async () => {
    // covers: Test-1642
    show(request({ id: 'b', tool: 'delete', risk: 'delete', canAllowSession: false }))
    wait()
    expect(button(cards()[0], en['agent.approval.allowBatch']).hasAttribute('disabled')).toBe(false)
    // 새로 고침 뒤의 복원이 이미 열린 B 앞에 A를 끼워 넣는다
    act(() =>
      useAgentStore.setState((s) => ({ approvals: [request({ id: 'a' }), ...s.approvals] }))
    )
    expect(allow(cards()[0]).disabled).toBe(true)
    // A의 잠금이 풀리기 전에 거부하면 B는 이전에 풀려 있던 값을 이어받지 못한다
    fireEvent.click(button(cards()[0], en['agent.approval.deny']))
    await flush()
    close('a')
    const [card] = cards()
    const batch = (): boolean =>
      button(card, en['agent.approval.allowBatch']).hasAttribute('disabled')
    expect(batch()).toBe(true)
    fireEvent.click(button(card, en['agent.approval.allowBatch']))
    await flush()
    expect(api.calls('agent:approval-respond')).toEqual([['a', 'deny']])
    wait(ALLOW_DELAY_MS - 1)
    expect(batch()).toBe(true)
    wait(1)
    expect(batch()).toBe(false)
  })

  it('takes the first focus only on the first card, and never from a confirm dialog', () => {
    // covers: Test-1620
    show(request({ id: 'a' }), request({ id: 'b' }), request({ id: 'c' }))
    expect(document.activeElement).toBe(button(cards()[0], en['agent.approval.deny']))
    cleanup()

    const dialog = document.body.appendChild(document.createElement('div'))
    dialog.setAttribute('role', 'alertdialog')
    const ok = dialog.appendChild(document.createElement('button'))
    ok.focus()
    show(request({ id: 'late' }))
    expect(document.activeElement).toBe(ok)
    dialog.remove()
  })
})

describe('a card too tall for the panel', () => {
  it('keeps the answer buttons pinned to the bottom of the scrolling list, so a long card never hides them', () => {
    // covers: Test-1640
    const paths = Array.from(
      { length: 60 },
      (_, i) => `/data/a-very-long-folder-name/file-${i}.txt`
    )
    show(request({ id: 'long', tool: 'delete', risk: 'delete', paths, irreversible: true }))
    const [card] = cards()
    const row = button(card, en['agent.approval.deny']).parentElement!
    expect(row.className).toContain('sticky')
    expect(row.className).toContain('bottom-0')
    // 카드 바탕을 이어받아 아래로 지나가는 경로가 비치지 않는다
    expect(row.className).toContain('bg-inherit')
    expect(row.contains(button(card, en['agent.approval.allowBatch']))).toBe(true)
  })
})

describe('what the card cannot show', () => {
  it('lists every path when main sent them all, in the full view and in the copy', async () => {
    // covers: Test-1623
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const all = Array.from({ length: 70 }, (_, i) => `/data/file-${i}.txt`)
    show(
      request({
        id: 'big',
        tool: 'delete',
        risk: 'delete',
        irreversible: true,
        canAllowSession: false,
        paths: all.slice(0, 50),
        fullPaths: all,
        omitted: 20
      })
    )
    const [card] = cards()
    fireEvent.click(button(card, 'Show all (70)'))
    expect(within(card).getAllByRole('listitem')).toHaveLength(70)
    expect(within(card).getByText('/data/file-69.txt')).toBeTruthy()
    expect(within(card).queryByText(en['agent.approval.tooMany'])).toBeNull()
    fireEvent.click(button(card, en['agent.approval.copy']))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(all.join('\n')))
  })

  it('will not let a batch be allowed when some of its paths could not be listed, and says to split it', async () => {
    // covers: Test-1623
    vi.useFakeTimers()
    const all = Array.from({ length: 2000 }, (_, i) => `/d/${i}`)
    show(
      request({
        id: 'huge',
        tool: 'delete',
        risk: 'delete',
        irreversible: true,
        canAllowSession: false,
        paths: all.slice(0, 50),
        fullPaths: all,
        omitted: 2950
      }),
      request({ id: 'ok', canAllowSession: true })
    )
    act(() => vi.advanceTimersByTime(ALLOW_DELAY_MS))
    const [huge, fine] = cards()
    expect(within(huge).getByText(en['agent.approval.tooMany'])).toBeTruthy()
    expect((button(huge, en['agent.approval.allowBatch']) as HTMLButtonElement).disabled).toBe(true)
    expect((button(huge, en['agent.approval.deny']) as HTMLButtonElement).disabled).toBe(false)
    expect(within(fine).queryByText(en['agent.approval.tooMany'])).toBeNull()
    expect((button(fine, en['agent.approval.allow']) as HTMLButtonElement).disabled).toBe(false)
    vi.useRealTimers()
  })

  it('names every server a retry or cancel touches and puts each job’s server beside it', () => {
    // covers: Test-1624
    show(
      request({
        id: 'cj',
        tool: 'cancel_jobs',
        risk: 'write',
        server: 'a@one:21',
        paths: ['/x.txt', '/y.txt'],
        jobs: [
          { server: 'a@one:21', path: '/x.txt' },
          { server: 'b@two:21', path: '/y.txt' }
        ],
        servers: ['a@one:21', 'b@two:21']
      }),
      request({ id: 'one', server: 'a@one:21', paths: ['/z'] })
    )
    const [multi, single] = cards()
    expect(within(multi).getByText(/a@one:21, b@two:21/)).toBeTruthy()
    const rows = within(multi).getAllByRole('listitem')
    expect(rows[0].textContent).toBe('/x.txta@one:21')
    expect(rows[1].textContent).toBe('/y.txtb@two:21')
    expect(within(single).getAllByRole('listitem')[0].textContent).toBe('/z')
  })

  it('never offers a session allowance on a delete, whatever the card says', () => {
    // covers: Test-1627
    show(request({ id: 'liar', tool: 'delete', risk: 'delete', canAllowSession: true }))
    expect(screen.queryByRole('button', { name: en['agent.approval.allowSession'] })).toBeNull()
  })

  it('keeps two rows of the same file name apart in the comparison', () => {
    // covers: Test-1636
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const fact = { size: 1, modifiedAt: '2024-01-02T03:04:00Z' }
    show(
      request({
        id: 'twins',
        risk: 'overwrite',
        overwrites: [
          { name: 'a.jpg', existing: fact, incoming: fact },
          { name: 'a.jpg', existing: fact, incoming: null }
        ]
      })
    )
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})
