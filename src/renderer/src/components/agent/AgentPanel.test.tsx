/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { en } from '@renderer/i18n/locales/en'
import { ko } from '@renderer/i18n/locales/ko'
import { ConfirmDialog } from '@renderer/components/common/ConfirmDialog'
import { connectAgentBridge, useAgentStore } from '@renderer/stores/useAgentStore'
import { useSettingsStore } from '@renderer/stores/useSettingsStore'
import { AgentPanel } from './AgentPanel'
import { request, resetAgentStore, stubAgentApi, type AgentApi } from './agentTestHarness'

let api: AgentApi
const READY = { installed: true, login: 'logged-in' } as const
const open = (over: Record<string, unknown> = {}): void => {
  act(() =>
    useAgentStore.setState({
      status: { claude: READY, codex: READY },
      chat: { provider: 'claude', state: 'ready', running: false },
      ...over
    })
  )
}
let off: (() => void) | undefined
const draw = (): void => {
  off?.()
  off = connectAgentBridge()
  render(
    <>
      <AgentPanel />
      <ConfirmDialog />
    </>
  )
}

beforeEach(() => {
  resetAgentStore()
  useSettingsStore.setState({ language: 'en' })
  api = stubAgentApi({
    'agent:status': READY,
    'agent:send': { ok: true, stopReason: 'end_turn' },
    'agent:set-preset': { preset: 'edit', overrides: {} }
  })
})
afterEach(() => {
  off?.()
  off = undefined
  cleanup()
  vi.unstubAllGlobals()
})

describe('conversation view', () => {
  it('draws the stream in order: the user, the agent, a tool line that follows its status, a blocked call', () => {
    // covers: Test-1425
    open({
      messages: [
        { id: 1, kind: 'user', text: 'List my photos' },
        { id: 2, kind: 'agent', text: 'Looking now.' },
        { id: 3, kind: 'tool', toolId: 't', title: 'list_directory', status: 'in_progress' },
        { id: 4, kind: 'rejected', text: 'Terminal' }
      ]
    })
    draw()
    const items = within(screen.getByRole('log')).getAllByRole('listitem')
    expect(items.map((li) => li.textContent)).toEqual([
      'You: List my photos',
      'Agent: Looking now.',
      'list_directory· running',
      'Blocked: Terminal'
    ])
    act(() =>
      useAgentStore.setState({
        messages: [
          { id: 1, kind: 'tool', toolId: 't', title: 'list_directory', status: 'completed' },
          { id: 2, kind: 'tool', toolId: 'u', title: 'rename', status: 'failed' }
        ]
      })
    )
    const tools = within(screen.getByRole('log')).getAllByRole('listitem')
    expect(tools.map((li) => [li.getAttribute('data-status'), li.textContent])).toEqual([
      ['completed', 'list_directory· done'],
      ['failed', 'rename· failed']
    ])
  })

  it('renders code blocks and inline code, and never turns agent text into HTML, images or scripts', () => {
    // covers: Test-1601
    const html = '<img src=x onerror="alert(1)"><script>alert(2)</script>'
    open({
      messages: [
        {
          id: 1,
          kind: 'agent',
          text: `Run \`ls -la\` and **read** this ${html}\n\`\`\`sh\nrm -r /tmp/x\n\`\`\`\n![pic](http://evil.test/p.png) [link](http://evil.test)`
        }
      ]
    })
    draw()
    const log = screen.getByRole('log')
    expect(log.querySelector('pre code')?.textContent).toBe('rm -r /tmp/x')
    expect(within(log).getByText('ls -la').tagName).toBe('CODE')
    expect(within(log).getByText('read').tagName).toBe('STRONG')
    expect(log.querySelector('img, script, a, iframe')).toBeNull()
    expect(log.textContent).toContain(html)
    expect(log.textContent).toContain('![pic](http://evil.test/p.png)')
  })

  it('keeps the messages in view as they grow, but not when the user has scrolled up', () => {
    // covers: Test-1425
    open({ messages: [{ id: 1, kind: 'agent', text: 'a' }] })
    draw()
    const box = screen.getByRole('log').parentElement as HTMLElement
    for (const [k, v] of Object.entries({ scrollHeight: 1000, clientHeight: 200 }))
      Object.defineProperty(box, k, { configurable: true, value: v })
    const grow = (text: string): void =>
      void act(() => useAgentStore.setState({ messages: [{ id: 1, kind: 'agent', text }] }))

    grow('ab')
    expect(box.scrollTop).toBe(1000)
    box.scrollTop = 100
    fireEvent.scroll(box)
    grow('abc')
    expect(box.scrollTop).toBe(100)
    box.scrollTop = 790
    fireEvent.scroll(box)
    grow('abcd')
    expect(box.scrollTop).toBe(1000)
  })
})

describe('composer', () => {
  it('sends on Enter (not Shift+Enter, not while composing), and Send is off for an empty box', async () => {
    // covers: Test-1587
    open()
    draw()
    const box = screen.getByRole('textbox', { name: en['agent.input'] })
    expect(screen.getByRole('button', { name: en['agent.send'] }).hasAttribute('disabled')).toBe(
      true
    )
    fireEvent.change(box, { target: { value: 'hello' } })
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true })
    expect(api.calls('agent:send')).toEqual([])
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(api.calls('agent:send')).toEqual([['hello']]))
    expect((box as HTMLTextAreaElement).value).toBe('')
  })

  it('leaves the focus in the box when a card arrives, keeps Enter sending, and reaches Deny with Esc', async () => {
    // covers: Test-1639
    api = stubAgentApi({
      'agent:send': { ok: true, stopReason: 'end_turn' },
      'agent:approval-respond': true
    })
    open()
    draw()
    const box = screen.getByRole('textbox', { name: en['agent.input'] })
    box.focus()
    act(() =>
      useAgentStore.setState({ approvals: [request({ id: 'r1', tool: 'delete', risk: 'delete' })] })
    )
    // 쓰는 중인 입력칸의 포커스를 카드가 빼앗지 않는다. 카드가 있어도 Enter는 그대로 메시지를 보낸다
    expect(document.activeElement).toBe(box)
    expect(box.getAttribute('aria-describedby')).toBe('agent-approval-hint')
    expect(document.getElementById('agent-approval-hint')?.textContent).toBe(
      en['agent.approval.focusHint']
    )
    fireEvent.change(box, { target: { value: 'wait, one more thing' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(api.calls('agent:send')).toEqual([['wait, one more thing']]))
    expect(api.calls('agent:approval-respond')).toEqual([])

    // Esc는 포커스만 "거부"로 옮긴다. 이어지는 Enter는 거부를 누르고 허용이 눌리는 일은 없다
    const user = userEvent.setup()
    box.focus()
    await user.keyboard('{Escape}')
    const deny = screen.getByRole('button', { name: en['agent.approval.deny'] })
    expect(document.activeElement).toBe(deny)
    expect(api.calls('agent:approval-respond')).toEqual([])
    await user.keyboard('{Enter}')
    expect(api.calls('agent:approval-respond')).toEqual([['r1', 'deny']])
  })

  it('does nothing on Esc when no card is waiting or while composing', () => {
    // covers: Test-1639
    open()
    draw()
    const box = screen.getByRole('textbox', { name: en['agent.input'] })
    box.focus()
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(document.activeElement).toBe(box)
    expect(box.hasAttribute('aria-describedby')).toBe(false)
    act(() => useAgentStore.setState({ approvals: [request({ id: 'r1' })] }))
    fireEvent.keyDown(box, { key: 'Escape', isComposing: true })
    expect(document.activeElement).toBe(box)
  })

  it('swaps Send for Stop while a reply runs, and Stop calls agent:cancel', () => {
    // covers: Test-1587
    open({ chat: { provider: 'claude', state: 'running', running: true } })
    draw()
    expect(screen.queryByRole('button', { name: en['agent.send'] })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en['agent.stopTurn'] }))
    expect(api.calls('agent:cancel')).toHaveLength(1)
  })

  it('shows the current folder as a chip', async () => {
    // covers: Test-1587
    const { useTabsStore } = await import('@renderer/stores/useTabsStore')
    useTabsStore.getState().openTab({ side: 'local', path: '/Users/me/Pictures' })
    open()
    draw()
    expect(screen.getByText('Current folder: /Users/me/Pictures')).toBeTruthy()
  })
})

describe('approval mode', () => {
  it('shows three modes, and says what Auto edit lets through without asking', () => {
    // covers: Test-1594
    open()
    draw()
    const modes = within(screen.getByRole('radiogroup', { name: en['agent.mode'] })).getAllByRole(
      'radio'
    )
    expect(modes.map((m) => m.textContent)).toEqual(['Ask all', 'Auto edit', 'Auto'])
    expect(modes[0].getAttribute('aria-checked')).toBe('true')
    fireEvent.click(modes[1])
    expect(api.calls('agent:set-preset')).toEqual([['edit']])
    act(() => useAgentStore.setState({ policy: { preset: 'edit', overrides: {} } }))
    const hint = screen.getByText(/connecting to other saved servers/)
    expect(hint.textContent).toContain('downloading to your computer')
    expect(hint.textContent).toContain('chmod 777')
    expect(hint.textContent).toContain('Overwriting and deleting still ask')
  })

  it('asks first for Auto, names the danger, and only a yes sends confirmed: true', async () => {
    // covers: Test-1427
    open()
    draw()
    const auto = screen.getByRole('radio', { name: 'Auto' })
    fireEvent.click(auto)
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('cannot be recovered because there is no trash')
    expect(dialog.textContent).toContain('turns off when you restart the app')
    // 첫 포커스는 취소에 있다: Enter를 두 번 눌러 자동이 켜지지 않는다
    expect(document.activeElement).toBe(
      within(dialog).getByRole('button', { name: en['common.cancel'] })
    )
    fireEvent.click(within(dialog).getByRole('button', { name: en['common.cancel'] }))
    expect(api.calls('agent:set-preset')).toEqual([])

    fireEvent.click(auto)
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: en['agent.confirm.proceed']
      })
    )
    await waitFor(() => expect(api.calls('agent:set-preset')).toEqual([['auto', true]]))
  })

  it('marks the panel while confirmations are off and keeps a way back to Ask all in view', async () => {
    // covers: Test-1427
    open({ policy: { preset: 'auto', overrides: {} } })
    api = stubAgentApi({ 'agent:set-preset': { preset: 'all', overrides: {} } })
    draw()
    expect(screen.getByTestId('agent-panel').getAttribute('data-unsafe')).toBe('true')
    expect(screen.getByRole('status').textContent).toContain(en['agent.unsafe'])
    fireEvent.click(screen.getByRole('button', { name: en['agent.backToAsk'] }))
    await waitFor(() => expect(api.calls('agent:set-preset')).toEqual([['all']]))
    act(() => useAgentStore.setState({ policy: { preset: 'all', overrides: {} } }))
    expect(screen.getByTestId('agent-panel').getAttribute('data-unsafe')).toBe('false')
    // 덮어쓰기·삭제의 확인을 꺼도 같다
    act(() => useAgentStore.setState({ policy: { preset: 'all', overrides: { delete: true } } }))
    expect(screen.getByTestId('agent-panel').getAttribute('data-unsafe')).toBe('true')
  })

  it('moves between the modes with the arrow keys', () => {
    // covers: Test-1594
    open({ policy: { preset: 'all', overrides: {} } })
    draw()
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Ask all' }), { key: 'ArrowRight' })
    expect(api.calls('agent:set-preset')).toEqual([['edit']])
  })
})

describe('session allowances', () => {
  it('shows each allowance as a chip with what, where and which folder, and revokes it', async () => {
    // covers: Test-1595
    open({
      grants: [{ id: 'g1', tool: 'upload', risk: 'upload', server: 'me@nas:21', dir: '/photos' }]
    })
    api = stubAgentApi({ 'agent:revoke-grant': true, 'agent:grants': [] })
    draw()
    const chips = within(screen.getByRole('list', { name: en['agent.grants'] }))
    expect(chips.getByText('Uploading · me@nas:21:/photos')).toBeTruthy()
    fireEvent.click(chips.getByRole('button', { name: /Stop allowing: Uploading/ }))
    await waitFor(() => expect(api.calls('agent:revoke-grant')).toEqual([['g1']]))
    await waitFor(() => expect(screen.queryByRole('list', { name: en['agent.grants'] })).toBeNull())
  })
})

describe('streaming and focus', () => {
  it('marks the message log busy while a reply streams, so a reader waits for it to end', () => {
    // covers: Test-1632
    open({
      chat: { provider: 'claude', state: 'running', running: true },
      messages: [{ id: 1, kind: 'agent', text: 'Look' }]
    })
    draw()
    expect(screen.getByRole('log').getAttribute('aria-busy')).toBe('true')
    act(() =>
      useAgentStore.setState({ chat: { provider: 'claude', state: 'ready', running: false } })
    )
    expect(screen.getByRole('log').getAttribute('aria-busy')).toBe('false')
  })

  it('returns the focus to the input when the last card closes, unless it is somewhere else', () => {
    // covers: Test-1632
    open({ approvals: [request({ id: 'a' }), request({ id: 'b' })] })
    draw()
    const box = screen.getByRole('textbox', { name: en['agent.input'] })
    const close = (id: string): void =>
      void act(() =>
        useAgentStore.setState((s) => ({ approvals: s.approvals.filter((r) => r.id !== id) }))
      )
    close('a')
    expect(document.activeElement).not.toBe(box)
    close('b')
    expect(document.activeElement).toBe(box)

    // 다른 곳(다른 입력칸, 확인 대화상자)에 포커스가 있으면 가져오지 않는다
    act(() => useAgentStore.setState({ approvals: [request({ id: 'c' })] }))
    const other = document.body.appendChild(document.createElement('button'))
    other.focus()
    close('c')
    expect(document.activeElement).toBe(other)
    other.remove()
  })

  it('does not move the focus to the input when no card was ever open', () => {
    // covers: Test-1632
    open()
    draw()
    expect(document.activeElement).toBe(document.body)
  })
})

describe('session allowance chips', () => {
  it('spells out tricky characters in the folder and shows where the source is read from', () => {
    // covers: Test-1625
    open({
      grants: [
        {
          id: 'c',
          tool: 'copy_between_servers',
          risk: 'overwrite',
          server: 'a@x:21',
          dir: '/in\u202Efdp',
          source: 'b@y:21',
          srcDir: '/out'
        },
        {
          id: 'u',
          tool: 'upload',
          risk: 'upload',
          server: 'a@x:21',
          dir: '/photos',
          srcDir: '/Users/me/Pictures'
        }
      ]
    })
    draw()
    const chips = screen.getByRole('list', { name: en['agent.grants'] })
    const copy = within(chips).getByText(/in\\u\{202E\}fdp/)
    expect(copy.textContent).toBe(
      `${en['agent.action.copy_between_servers']} · a@x:21:/in\\u{202E}fdp · from b@y:21:/out`
    )
    expect(copy.getAttribute('title')).toBe(copy.textContent)
    expect(chips.textContent).not.toContain('\u202E')
    expect(within(chips).getByText(/from \/Users\/me\/Pictures/).textContent).toBe(
      `${en['agent.action.upload']} · a@x:21:/photos · from /Users/me/Pictures`
    )
  })
})

describe('setup and sign-in', () => {
  it('shows the install instructions and no sign-in button when the CLI is missing', async () => {
    // covers: Test-1590
    api = stubAgentApi({ 'agent:status': { installed: false, login: 'unknown' } })
    act(() => useAgentStore.setState({ provider: 'codex' }))
    draw()
    expect(await screen.findByText(/command-line tool is not installed/)).toBeTruthy()
    expect(screen.getByText(/npm install -g @openai\/codex/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Sign in/ })).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en['agent.recheck'] }))
    await waitFor(() => expect(api.calls('agent:status').length).toBeGreaterThan(1))
  })

  it('offers sign-in when signed out, shows the address and device code the CLI printed, and cancels', async () => {
    // covers: Test-1589
    let finish: (v: unknown) => void = () => undefined
    api = stubAgentApi({
      'agent:status': { installed: true, login: 'logged-out' },
      'agent:login': () => new Promise((resolve) => (finish = resolve)),
      'agent:login-cancel': true
    })
    const open = vi.fn()
    vi.stubGlobal('open', open)
    act(() => useAgentStore.setState({ provider: 'codex' }))
    draw()
    expect(await screen.findByText(en['agent.login.status.logged-out'])).toBeTruthy()
    expect(screen.getByText(en['agent.login.noApiKey'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en['agent.login.device'] }))
    await waitFor(() => expect(api.calls('agent:login')).toEqual([['codex', { deviceAuth: true }]]))

    act(() => {
      api.emit('agent:login-output', {
        provider: 'codex',
        line: 'Open https://auth.example.test/device in your browser'
      })
      api.emit('agent:login-output', { provider: 'codex', line: 'Enter code ABCD-12345' })
    })
    expect(screen.getByText(/Finish signing in with your browser/)).toBeTruthy()
    expect(screen.getByText(/The code expires after a few minutes/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en['agent.login.openBrowser'] }))
    expect(open).toHaveBeenCalledWith(
      'https://auth.example.test/device',
      '_blank',
      'noopener,noreferrer'
    )
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    fireEvent.click(screen.getByRole('button', { name: en['agent.login.copyCode'] }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('ABCD-12345'))

    fireEvent.click(screen.getByRole('button', { name: en['agent.login.cancel'] }))
    expect(api.calls('agent:login-cancel')).toHaveLength(1)
    await act(async () => finish({ login: 'logged-out', cancelled: true }))
    expect(await screen.findByText(en['agent.login.result.cancelled'])).toBeTruthy()
  })

  it('shows the device code large and first, the address below it, and the raw lines only when neither was found', async () => {
    // covers: Test-1641
    api = stubAgentApi({
      'agent:status': { installed: true, login: 'logged-out' },
      'agent:login': () => new Promise(() => undefined)
    })
    act(() => useAgentStore.setState({ provider: 'codex' }))
    draw()
    fireEvent.click(await screen.findByRole('button', { name: en['agent.login.device'] }))
    await waitFor(() => expect(api.calls('agent:login')).toHaveLength(1))
    act(() =>
      api.emit('agent:login-output', { provider: 'codex', line: 'Welcome to Codex [v0.179.0]' })
    )
    // 아직 주소도 코드도 없으면 CLI가 낸 줄을 그대로 보인다
    expect(document.querySelector('pre')?.textContent).toContain('Welcome to Codex')
    act(() => {
      api.emit('agent:login-output', {
        provider: 'codex',
        line: 'Open https://auth.example.test/device'
      })
      api.emit('agent:login-output', { provider: 'codex', line: 'Enter code ABCD-12345' })
    })
    const code = screen.getByTestId('login-code')
    const url = screen.getByText('https://auth.example.test/device')
    expect(code.textContent).toBe('ABCD-12345')
    expect(code.className).toContain('text-2xl')
    expect(code.compareDocumentPosition(url) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(document.querySelector('pre')).toBeNull()
  })

  it('reports a finished sign-in and then offers the chat', async () => {
    // covers: Test-1589
    api = stubAgentApi({
      'agent:status': { installed: true, login: 'logged-out' },
      'agent:login': { login: 'logged-in', cancelled: false }
    })
    draw()
    fireEvent.click(await screen.findByRole('button', { name: en['agent.login.claude'] }))
    expect(await screen.findByText(en['agent.login.result.logged-in'])).toBeTruthy()
  })

  it('never offers anything but http(s) addresses to open', async () => {
    // covers: Test-1589
    api = stubAgentApi({
      'agent:status': { installed: true, login: 'logged-out' },
      'agent:login': () => new Promise(() => undefined)
    })
    draw()
    fireEvent.click(await screen.findByRole('button', { name: en['agent.login.claude'] }))
    act(() =>
      api.emit('agent:login-output', {
        provider: 'claude',
        line: 'See file:///etc/passwd or javascript://x%0Aalert(1) or ftp://evil.test/x'
      })
    )
    expect(screen.queryByRole('button', { name: en['agent.login.openBrowser'] })).toBeNull()
  })
})

describe('provider switch and language', () => {
  it('asks before ending an open conversation to change provider', async () => {
    // covers: Test-1596
    open({ messages: [{ id: 1, kind: 'user', text: 'hi' }] })
    draw()
    fireEvent.change(screen.getByRole('combobox', { name: en['agent.providerLabel'] }), {
      target: { value: 'codex' }
    })
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('Switch to Codex?')
    fireEvent.click(within(dialog).getByRole('button', { name: en['common.cancel'] }))
    expect(api.calls('agent:end')).toEqual([])
    expect(useAgentStore.getState().provider).toBe('claude')
  })

  it('is translated: Korean shows the Korean mode names and the placeholder', () => {
    // covers: Test-1430
    useSettingsStore.setState({ language: 'ko' })
    open()
    draw()
    expect(screen.getByRole('radio', { name: ko['agent.mode.edit'] })).toBeTruthy()
    expect(screen.getByPlaceholderText(ko['agent.placeholder'])).toBeTruthy()
  })

  it('lists the waiting cards above the input', () => {
    // covers: Test-1592
    open({ approvals: [request({ id: 'a' })] })
    draw()
    const cards = screen.getByTestId('approval-cards')
    const input = screen.getByRole('textbox')
    expect(cards.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})
