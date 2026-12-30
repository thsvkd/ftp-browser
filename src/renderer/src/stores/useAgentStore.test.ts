/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from '@testing-library/react'
import { toast } from 'sonner'
import { en } from '@renderer/i18n/locales/en'
import { useConfirmStore } from '@renderer/stores/useConfirmStore'
import { useLayoutStore } from '@renderer/stores/useLayoutStore'
import {
  request,
  resetAgentStore,
  stubAgentApi,
  type AgentApi
} from '@renderer/components/agent/agentTestHarness'
import { MAX_MESSAGES, MAX_MESSAGE_CHARS } from '@renderer/lib/agentTranscript'
import {
  MAX_LOGIN_LINES,
  MAX_SEND_CHARS,
  connectAgentBridge,
  errorText,
  toggleAgent,
  useAgentStore
} from './useAgentStore'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

const store = useAgentStore
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const text = (): string[] => store.getState().messages.map((m) => ('text' in m ? m.text : m.title))
let api: AgentApi
let off: () => void

/** 확인 대화상자가 뜨면 답한다 */
async function answer(confirmed: boolean): Promise<void> {
  await settle()
  const pending = useConfirmStore.getState().request
  expect(pending, 'a confirm dialog should be open').not.toBeNull()
  pending!.resolve(confirmed)
  useConfirmStore.setState({ request: null })
}

/** `window.api`를 새 답으로 바꾸고 이벤트 구독도 새로 건다 */
async function withApi(replies: Record<string, unknown> = {}): Promise<void> {
  off?.()
  api = stubAgentApi({ 'agent:state': { provider: null, state: null, running: false }, ...replies })
  off = connectAgentBridge()
  await settle()
}

beforeEach(async () => {
  vi.mocked(toast.error).mockClear()
  resetAgentStore()
  await withApi()
})
afterEach(() => {
  off()
  vi.unstubAllGlobals()
  useConfirmStore.setState({ request: null })
})

describe('chat stream', () => {
  it('appends text pieces in order and follows a tool call from pending to completed', () => {
    // covers: Test-1425
    const run = (event: unknown): void =>
      api.emit('agent:runner-event', { provider: 'claude', event })
    run({ type: 'state', state: 'running' })
    run({ type: 'text', text: 'Let me ' })
    run({ type: 'text', text: 'look.' })
    run({ type: 'tool', id: 't1', title: 'list_directory', status: 'pending' })
    run({ type: 'tool', id: 't1', status: 'in_progress' })
    run({ type: 'tool', id: 't1', status: 'completed' })
    run({ type: 'text', text: 'Done.' })
    run({ type: 'rejected', title: 'Terminal' })

    const { messages } = store.getState()
    expect(messages.map((m) => m.kind)).toEqual(['agent', 'tool', 'agent', 'rejected'])
    expect(text()).toEqual(['Let me look.', 'list_directory', 'Done.', 'Terminal'])
    expect(messages[1]).toMatchObject({
      toolId: 't1',
      title: 'list_directory',
      status: 'completed'
    })
  })

  it('lets the runner events, not the pending send, decide whether the input is usable', async () => {
    // covers: Test-1587
    let finish: (v: unknown) => void = () => undefined
    await withApi({
      'agent:state': { provider: 'claude', state: 'ready', running: false },
      'agent:start': { ok: true },
      'agent:send': () => new Promise((resolve) => (finish = resolve))
    })
    store.setState({ chat: { provider: 'claude', state: 'ready', running: false }, messages: [] })

    const sending = store.getState().send('hello')
    await settle()
    expect(store.getState().chat.running).toBe(true)
    // send의 응답이 아직 없어도 ready 이벤트가 입력을 다시 연다
    api.emit('agent:runner-event', { provider: 'claude', event: { type: 'state', state: 'ready' } })
    expect(store.getState().chat).toMatchObject({ state: 'ready', running: false })
    finish({ ok: true, stopReason: 'end_turn' })
    await sending
    expect(text()).toEqual(['hello'])
  })

  it('follows the state event in both directions, with no send of ours involved', () => {
    // covers: Test-1587
    const state = (value: string): void =>
      api.emit('agent:runner-event', {
        provider: 'claude',
        event: { type: 'state', state: value }
      })
    state('running')
    expect(store.getState().chat).toMatchObject({ state: 'running', running: true })
    state('ready')
    expect(store.getState().chat).toMatchObject({ state: 'ready', running: false })
  })

  it('starts the conversation first when none is open, and says why when it cannot', async () => {
    // covers: Test-1587
    await withApi({
      'agent:state': { provider: null, state: null, running: false },
      'agent:start': { ok: false, code: 'START_FAILED', message: 'boom' }
    })
    await store.getState().send('hi')
    expect(api.calls('agent:start')).toEqual([['claude']])
    expect(api.texts('agent:send')).toEqual([])
    expect(text().at(-1)).toBe(en['agent.error.START_FAILED'])
  })
})

describe('error codes', () => {
  it('turns every code the agent can answer with into a sentence', () => {
    // covers: Test-1588
    for (const code of [
      'BUSY',
      'START_FAILED',
      'NOT_RUNNING',
      'ERROR',
      'CANCELLED',
      'TIMEOUT',
      'NOT_INSTALLED',
      'LOGIN_REQUIRED'
    ]) {
      const sentence = errorText(code)
      expect(sentence, code).toBe(en[`agent.error.${code}` as keyof typeof en])
      expect(sentence, code).not.toMatch(/^agent\.error/)
    }
    expect(errorText('SOMETHING_NEW', 'details')).toBe('Something went wrong: details')
  })

  it('shows the sentence in the conversation when a send fails and asks main for the state', async () => {
    // covers: Test-1588
    await withApi({
      'agent:state': { provider: 'claude', state: 'ready', running: false },
      'agent:send': { ok: false, code: 'BUSY', message: 'still answering' }
    })
    store.setState({ chat: { provider: 'claude', state: 'ready', running: false } })
    await store.getState().send('hello')
    expect(text().at(-1)).toBe(en['agent.error.BUSY'])
    expect(api.calls('agent:state').length).toBeGreaterThan(0)
  })
})

describe('window reload', () => {
  it('restores the conversation state, the waiting cards and the session allowances', async () => {
    // covers: Test-1593
    store.setState({ railTab: 'info' })
    await withApi({
      'agent:state': { provider: 'codex', state: 'running', running: true, used: true },
      'agent:approval-pending': [request({ id: 'old' })],
      'agent:grants': [
        { id: 'g1', tool: 'upload', risk: 'upload', server: 'me@nas:21', dir: '/photos' }
      ],
      'agent:policy': { preset: 'edit', overrides: { read: false } },
      'agent:status': { installed: true, login: 'logged-in' }
    })
    off = connectAgentBridge()
    await settle()
    const s = store.getState()
    expect(s.chat).toMatchObject({ provider: 'codex', state: 'running', running: true })
    expect(s.provider).toBe('codex')
    expect(s.approvals.map((a) => a.id)).toEqual(['old'])
    expect(s.grants.map((g) => g.id)).toEqual(['g1'])
    expect(s.policy).toEqual({ preset: 'edit', overrides: { read: false } })
    // 기록은 사라졌으니 그렇다고 알린다
    expect(text()).toEqual([en['agent.restored']])
    // 기다리는 카드가 있으면 패널을 연다
    expect(s.railTab).toBe('agent')
  })
})

describe('approvals', () => {
  it('adds a card once, drops it when it closes for any reason, and re-reads the grants on a grants event', async () => {
    // covers: Test-1592, Test-1595
    await withApi({
      'agent:grants': [{ id: 'g', tool: 'rename', risk: 'write', server: 's', dir: '/d' }]
    })
    const gate = (event: unknown): void => api.emit('agent:approval', event)
    gate({ type: 'request', request: request({ id: 'a' }) })
    gate({ type: 'request', request: request({ id: 'a' }) })
    gate({ type: 'request', request: request({ id: 'b' }) })
    gate({ type: 'request', request: request({ id: 'c' }) })
    expect(store.getState().approvals.map((a) => a.id)).toEqual(['a', 'b', 'c'])
    for (const [id, reason] of [
      ['b', 'stopped'],
      ['a', 'answered'],
      ['c', 'expired']
    ])
      gate({ type: 'closed', id, reason })
    expect(store.getState().approvals).toEqual([])

    store.setState({ grants: [] })
    gate({ type: 'grants' })
    await settle()
    expect(store.getState().grants.map((g) => g.id)).toEqual(['g'])
  })

  it('answers through agent:approval-respond and forgets a card main says is already closed', async () => {
    // covers: Test-1591
    await withApi({ 'agent:approval-respond': false })
    store.setState({ approvals: [request({ id: 'x' }), request({ id: 'y' })] })
    await store.getState().respond('x', 'deny')
    expect(api.calls('agent:approval-respond')).toEqual([['x', 'deny']])
    expect(store.getState().approvals.map((a) => a.id)).toEqual(['y'])
  })

  it('shows the panel when a card arrives, so nothing waits behind a hidden tab', () => {
    // covers: Test-1592
    useLayoutStore.getState().commit('right', { collapsed: true })
    store.setState({ railTab: 'info' })
    api.emit('agent:approval', { type: 'request', request: request() })
    expect(store.getState().railTab).toBe('agent')
    expect(useLayoutStore.getState().right.collapsed).toBe(false)
  })

  it('revokes a session allowance and re-reads the list', async () => {
    // covers: Test-1595
    await withApi({ 'agent:grants': [], 'agent:revoke-grant': true })
    store.setState({
      grants: [{ id: 'g', tool: 'rename', risk: 'write', server: 's', dir: '/d' }]
    })
    await store.getState().revokeGrant('g')
    expect(api.calls('agent:revoke-grant')).toEqual([['g']])
    expect(store.getState().grants).toEqual([])
  })
})

describe('approval mode', () => {
  it('turns on Auto only after the dialog, and sends confirmed: true only then', async () => {
    // covers: Test-1594, Test-1427
    await withApi({ 'agent:set-preset': { preset: 'auto', overrides: {} } })
    const refused = store.getState().changePreset('auto')
    await answer(false)
    await refused
    expect(api.calls('agent:set-preset')).toEqual([])
    expect(store.getState().policy.preset).toBe('all')

    const accepted = store.getState().changePreset('auto')
    await answer(true)
    await accepted
    expect(api.calls('agent:set-preset')).toEqual([['auto', true]])
    expect(store.getState().policy.preset).toBe('auto')
  })

  it('needs no dialog for the safer presets', async () => {
    // covers: Test-1594
    await withApi({ 'agent:set-preset': { preset: 'edit', overrides: {} } })
    await store.getState().changePreset('edit')
    expect(useConfirmStore.getState().request).toBeNull()
    expect(api.calls('agent:set-preset')).toEqual([['edit']])
  })

  it('confirms turning off the question for overwrite and delete, but not for the other steps', async () => {
    // covers: Test-1594
    await withApi({ 'agent:set-override': { preset: 'all', overrides: {} } })
    const del = store.getState().changeOverride('delete', true)
    await answer(true)
    await del
    const over = store.getState().changeOverride('overwrite', true)
    await answer(false)
    await over
    await store.getState().changeOverride('write', true)
    await store.getState().changeOverride('delete', false)
    await store.getState().changeOverride('delete', null)
    expect(api.calls('agent:set-override')).toEqual([
      ['delete', true, true],
      ['write', true],
      ['delete', false],
      ['delete', null]
    ])
  })

  it('goes back to Ask all and clears the turned-off questions in one step', async () => {
    // covers: Test-1427
    await withApi({
      'agent:set-preset': { preset: 'all', overrides: {} },
      'agent:set-override': {}
    })
    store.setState({
      policy: { preset: 'auto', overrides: { delete: true, overwrite: true, read: false } }
    })
    await store.getState().restoreAskAll()
    expect(api.calls('agent:set-preset')).toEqual([['all']])
    expect(api.calls('agent:set-override')).toEqual([
      ['delete', null],
      ['overwrite', null]
    ])
  })
})

describe('going back to Ask all', () => {
  it('turns off every step the user switched on, the upload step that reads files included', async () => {
    // covers: Test-1626
    await withApi({
      'agent:set-preset': { preset: 'all', overrides: {} },
      'agent:set-override': {}
    })
    store.setState({
      policy: {
        preset: 'edit',
        overrides: { read: true, write: true, upload: true, overwrite: false, delete: true }
      }
    })
    await store.getState().restoreAskAll()
    expect(api.calls('agent:set-preset')).toEqual([['all']])
    expect(api.calls('agent:set-override')).toEqual([
      ['read', null],
      ['write', null],
      ['upload', null],
      ['delete', null]
    ])
  })
})

describe('provider and sign-in', () => {
  it('asks before ending the open conversation to switch provider, and keeps it when declined', async () => {
    // covers: Test-1596
    await withApi({ 'agent:status': { installed: true, login: 'logged-in' } })
    store.setState({ chat: { provider: 'claude', state: 'ready', running: false } })
    store.setState({ messages: [{ id: 1, kind: 'user', text: 'hi' }] })

    const declined = store.getState().chooseProvider('codex')
    await answer(false)
    await declined
    expect(store.getState().provider).toBe('claude')
    expect(api.calls('agent:end')).toEqual([])

    const accepted = store.getState().chooseProvider('codex')
    await answer(true)
    await accepted
    expect(api.calls('agent:end')).toHaveLength(1)
    expect(store.getState()).toMatchObject({ provider: 'codex', messages: [] })
    expect(api.calls('agent:status').at(-1)).toEqual(['codex'])
  })

  it('switches without a question when no conversation is open', async () => {
    // covers: Test-1596
    await withApi({ 'agent:status': { installed: false, login: 'unknown' } })
    await store.getState().chooseProvider('codex')
    expect(useConfirmStore.getState().request).toBeNull()
    expect(store.getState().provider).toBe('codex')
  })

  it('collects the CLI output while signing in and reports the result', async () => {
    // covers: Test-1589
    let finish: (v: unknown) => void = () => undefined
    await withApi({
      'agent:login': () => new Promise((resolve) => (finish = resolve)),
      'agent:status': { installed: true, login: 'logged-in' }
    })
    const signing = store.getState().signIn('codex', true)
    await settle()
    expect(api.calls('agent:login')).toEqual([['codex', { deviceAuth: true }]])
    api.emit('agent:login-output', { provider: 'codex', line: 'Open https://example.test/device' })
    api.emit('agent:login-output', { provider: 'claude', line: 'not mine' })
    expect(store.getState().login).toMatchObject({
      busy: true,
      lines: ['Open https://example.test/device']
    })
    finish({ login: 'logged-in', cancelled: false })
    await signing
    expect(store.getState().login).toMatchObject({ busy: false, lines: [], result: 'logged-in' })
    expect(store.getState().status.codex).toEqual({ installed: true, login: 'logged-in' })
  })

  it('reports a cancelled sign-in, and cancel goes to agent:login-cancel', async () => {
    // covers: Test-1589
    await withApi({ 'agent:login': { login: 'logged-out', cancelled: true } })
    await store.getState().signIn('claude')
    expect(store.getState().login?.result).toBe('cancelled')
    await store.getState().cancelSignIn()
    expect(api.calls('agent:login-cancel')).toHaveLength(1)
  })

  it('signs out after a dialog and drops that provider’s conversation', async () => {
    // covers: Test-1586
    await withApi({
      'agent:logout': 'logged-out',
      'agent:status': { installed: true, login: 'logged-out' }
    })
    store.setState({
      chat: { provider: 'claude', state: 'ready', running: false },
      messages: [{ id: 1, kind: 'user', text: 'hi' }]
    })
    const declined = store.getState().signOut('claude')
    await answer(false)
    await declined
    expect(api.calls('agent:logout')).toEqual([])

    const done = store.getState().signOut('claude')
    await answer(true)
    await done
    expect(api.calls('agent:logout')).toEqual([['claude']])
    expect(store.getState()).toMatchObject({ messages: [], chat: { provider: null } })
    expect(store.getState().status.claude?.login).toBe('logged-out')
  })
})

describe('signing out', () => {
  const messageOf = async (provider: 'claude' | 'codex'): Promise<string | undefined> => {
    const done = store.getState().signOut(provider)
    await settle()
    const message = useConfirmStore.getState().request?.message
    await answer(false)
    await done
    return message
  }

  it('says Claude’s sign-out also signs out Claude Code on this computer, and Codex’s does not', async () => {
    // covers: Test-1628
    expect(await messageOf('claude')).toContain(en['agent.login.logoutClaudeCode'])
    expect(await messageOf('codex')).toBe(en['agent.login.logoutMessage'])
  })

  it('reports it when the state read after the sign-out is not "signed out", or the call fails', async () => {
    // covers: Test-1628
    const signOutWith = async (reply: unknown): Promise<void> => {
      await withApi({ 'agent:logout': reply })
      const done = store.getState().signOut('claude')
      await answer(true)
      await done
    }
    await signOutWith('unknown')
    await signOutWith('logged-in')
    expect(toast.error).toHaveBeenCalledTimes(2)
    expect(toast.error).toHaveBeenCalledWith(en['agent.login.logoutFailed'], expect.anything())

    vi.mocked(toast.error).mockClear()
    await withApi({ 'agent:logout': () => Promise.reject(new Error('down')) })
    const failed = store.getState().signOut('codex')
    await answer(true)
    await failed
    expect(toast.error).toHaveBeenCalledWith(en['agent.login.logoutFailed'], {
      description: 'down'
    })

    vi.mocked(toast.error).mockClear()
    await withApi({ 'agent:logout': 'logged-out' })
    const fine = store.getState().signOut('codex')
    await answer(true)
    await fine
    expect(toast.error).not.toHaveBeenCalled()
  })
})

describe('opening the conversation', () => {
  it('fixes the provider while it opens, refuses a switch, and holds messages until it has', async () => {
    // covers: Test-1629
    let started: (v: unknown) => void = () => undefined
    await withApi({
      'agent:start': () => new Promise((resolve) => (started = resolve)),
      'agent:send': { ok: true, stopReason: 'end_turn' },
      'agent:steer': { ok: true },
      'agent:status': { installed: true, login: 'logged-in' }
    })
    const sending = store.getState().send('hi')
    await settle()
    expect(store.getState().chat).toMatchObject({ provider: 'claude', state: 'starting' })
    await store.getState().chooseProvider('codex')
    expect(useConfirmStore.getState().request).toBeNull()
    expect(store.getState().provider).toBe('claude')
    const second = store.getState().send('again')
    await settle()
    expect(api.texts('agent:send')).toEqual([])
    api.invoke.mockImplementation(async (channel: string) => ({
      success: true,
      data:
        channel === 'agent:state'
          ? { provider: 'claude', state: 'ready', running: false }
          : { ok: true }
    }))
    started({ ok: true })
    await Promise.all([sending, second])
    expect(api.calls('agent:start')).toEqual([['claude']])
    expect(api.texts('agent:send')).toEqual([['hi']])
    expect(api.texts('agent:steer')).toEqual([['again']])
    expect(text()).toEqual(['hi', 'again'])
  })

  it('lets go of the provider when the conversation cannot be opened at all', async () => {
    // covers: Test-1629
    await withApi({
      'agent:start': () => Promise.reject(new Error('down')),
      'agent:state': () => Promise.reject(new Error('down'))
    })
    await store.getState().send('hi')
    expect(store.getState().chat).toEqual({ provider: null, state: null, running: false })
    expect(text().at(-1)).toBe(errorText('ERROR', 'down'))
  })
})

describe('the first read after a reload', () => {
  const gate = (event: unknown): void => api.emit('agent:approval', event)

  it('does not bring back a card that closed meanwhile, and keeps one that arrived meanwhile', async () => {
    // covers: Test-1630
    let snapshot: (v: unknown) => void = () => undefined
    await withApi({
      'agent:approval-pending': () => new Promise((resolve) => (snapshot = resolve))
    })
    gate({ type: 'request', request: request({ id: 'new' }) })
    gate({ type: 'request', request: request({ id: 'gone' }) })
    gate({ type: 'closed', id: 'gone', reason: 'answered' })
    snapshot([request({ id: 'old' }), request({ id: 'gone' })])
    await settle()
    expect(store.getState().approvals.map((a) => a.id)).toEqual(['old', 'new'])
  })

  it('does not let the policy it read overwrite one the user changed since', async () => {
    // covers: Test-1630
    let snapshot: (v: unknown) => void = () => undefined
    await withApi({
      'agent:policy': () => new Promise((resolve) => (snapshot = resolve)),
      'agent:set-preset': { preset: 'edit', overrides: {} }
    })
    await store.getState().changePreset('edit')
    snapshot({ preset: 'all', overrides: {} })
    await settle()
    expect(store.getState().policy.preset).toBe('edit')
  })

  it('does not let the conversation state it read overwrite one an event already reported', async () => {
    // covers: Test-1630
    let snapshot: (v: unknown) => void = () => undefined
    await withApi({ 'agent:state': () => new Promise((resolve) => (snapshot = resolve)) })
    api.emit('agent:runner-event', {
      provider: 'claude',
      event: { type: 'state', state: 'running' }
    })
    snapshot({ provider: 'claude', state: 'ready', running: false })
    await settle()
    expect(store.getState().chat).toMatchObject({ state: 'running', running: true })
  })

  it('does not let an idle state it read overwrite the conversation this window is already opening', async () => {
    // covers: Test-1644
    let snapshot: (v: unknown) => void = () => undefined
    let started: (v: unknown) => void = () => undefined
    let reads = 0
    await withApi({
      'agent:state': () =>
        reads++ === 0
          ? new Promise((resolve) => (snapshot = resolve))
          : { provider: 'claude', state: 'ready', running: false },
      'agent:start': () => new Promise((resolve) => (started = resolve)),
      'agent:send': { ok: true, stopReason: 'end_turn' }
    })
    const sending = store.getState().send('hi')
    await settle()
    expect(store.getState().chat.state).toBe('starting')
    // 시작하는 중에 새로 고침 때 보낸 조회의 낡은 "대화 없음" 답이 먼저 온다
    snapshot({ provider: null, state: null, running: false })
    await settle()
    expect(store.getState().chat).toMatchObject({ provider: 'claude', state: 'starting' })
    // 제공자 전환과 두 번째 시작은 아직 막혀 있다
    await store.getState().chooseProvider('codex')
    void store.getState().warmUp()
    expect(store.getState().provider).toBe('claude')
    expect(api.calls('agent:start')).toEqual([['claude']])
    started({ ok: true })
    await sending
    expect(api.texts('agent:send')).toEqual([['hi']])
  })

  it('stops remembering closed cards once the waiting ones have been read', async () => {
    // covers: Test-1645
    const remembered = vi.spyOn(Set.prototype, 'add')
    const seen = (id: string): number => remembered.mock.calls.filter(([v]) => v === id).length
    let snapshot: (v: unknown) => void = () => undefined
    await withApi({
      'agent:approval-pending': () => new Promise((resolve) => (snapshot = resolve))
    })
    api.emit('agent:approval', { type: 'closed', id: 'early', reason: 'answered' })
    expect(seen('early')).toBe(1)
    snapshot([])
    await settle()
    for (let i = 0; i < 50; i++)
      api.emit('agent:approval', { type: 'closed', id: `late-${i}`, reason: 'answered' })
    expect(seen('late-0') + seen('late-49')).toBe(0)
    remembered.mockRestore()
  })

  it('applies each answer as it arrives instead of waiting for the slowest one', async () => {
    // covers: Test-1630
    await withApi({
      'agent:state': () => new Promise(() => undefined),
      'agent:policy': { preset: 'edit', overrides: {} },
      'agent:approval-pending': [request({ id: 'old' })]
    })
    expect(store.getState().policy.preset).toBe('edit')
    expect(store.getState().approvals.map((a) => a.id)).toEqual(['old'])
  })
})

describe('a message that is too long', () => {
  it('is turned down before it is sent, and what was typed stays in the box', async () => {
    // covers: Test-1646
    await withApi({
      'agent:start': { ok: true },
      'agent:send': { ok: true, stopReason: 'end_turn' }
    })
    const long = 'x'.repeat(MAX_SEND_CHARS + 1)
    store.setState({ draft: long })
    await store.getState().send(long)
    expect(api.calls('agent:start')).toEqual([])
    expect(api.texts('agent:send')).toEqual([])
    expect(store.getState().draft).toBe(long)
    expect(store.getState().messages).toHaveLength(1)
    expect(text()[0]).toBe(en['agent.error.TOO_LONG'])
    await store.getState().send('x'.repeat(MAX_SEND_CHARS))
    expect(api.calls('agent:start')).toEqual([['claude']])
  })
})

describe('a long conversation', () => {
  const run = (event: unknown): void =>
    api.emit('agent:runner-event', { provider: 'claude', event })

  it('keeps the latest 2,000 messages and cuts one message at 200,000 characters', () => {
    // covers: Test-1633
    for (let i = 0; i < MAX_MESSAGES + 100; i++) run({ type: 'rejected', title: `t${i}` })
    const { messages } = store.getState()
    expect(messages).toHaveLength(MAX_MESSAGES)
    expect(text()[0]).toBe('t100')
    expect(text().at(-1)).toBe(`t${MAX_MESSAGES + 99}`)

    store.setState({ messages: [] })
    run({ type: 'text', text: 'a'.repeat(150_000) })
    run({ type: 'text', text: 'b'.repeat(150_000) })
    const [only] = store.getState().messages
    expect('text' in only && only.text.length).toBe(MAX_MESSAGE_CHARS)
    expect(store.getState().messages).toHaveLength(1)
  })
})

describe('what the stream can do to the panel', () => {
  it('keeps only the latest sign-in lines', async () => {
    // covers: Test-1636
    await withApi({ 'agent:login': () => new Promise(() => undefined) })
    void store.getState().signIn('claude')
    await settle()
    for (let i = 0; i < MAX_LOGIN_LINES + 10; i++)
      api.emit('agent:login-output', { provider: 'claude', line: `line ${i}` })
    const { lines } = store.getState().login!
    expect(lines).toHaveLength(MAX_LOGIN_LINES)
    expect(lines[0]).toBe('line 10')
    expect(lines.at(-1)).toBe(`line ${MAX_LOGIN_LINES + 9}`)
  })

  it('says the sign-in is needed when the agent reports it, and stops treating the turn as running', () => {
    // covers: Test-1636
    const run = (event: unknown): void =>
      api.emit('agent:runner-event', { provider: 'claude', event })
    store.setState({ messages: [{ id: 1, kind: 'user', text: 'hi' }] })
    run({ type: 'state', state: 'running' })
    run({ type: 'state', state: 'login-required' })
    expect(store.getState().chat).toMatchObject({ state: 'login-required', running: false })
    expect(text()).toEqual(['hi', errorText('LOGIN_REQUIRED')])

    // 미리 열어 두기만 한 대화에는 적지 않는다: 로그인 화면이 대신 보인다
    store.setState({ messages: [] })
    run({ type: 'state', state: 'login-required' })
    expect(text()).toEqual([])
  })
})

describe('bridge', () => {
  it('listens for the three agent events and lets go of every one when it disconnects', () => {
    // covers: Test-1600
    expect(api.listening()).toBe(3)
    off()
    expect(api.listening()).toBe(0)
    off = connectAgentBridge()
    expect(api.listening()).toBe(3)
    off()
    off = connectAgentBridge()
    expect(api.listening()).toBe(3)
  })
})

describe('shortcut', () => {
  it('opens the agent tab, hides it when it is showing, and docks a floating panel', () => {
    // covers: Test-1429, Test-1603
    useLayoutStore.getState().commit('right', { collapsed: true })
    store.setState({ railTab: 'info', floating: false })
    act(() => toggleAgent())
    expect(store.getState().railTab).toBe('agent')
    expect(useLayoutStore.getState().right.collapsed).toBe(false)
    act(() => toggleAgent())
    expect(useLayoutStore.getState().right.collapsed).toBe(true)
    store.setState({ floating: true })
    act(() => toggleAgent())
    expect(store.getState().floating).toBe(false)
  })
})
