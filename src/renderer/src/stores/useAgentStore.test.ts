/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from '@testing-library/react'
import { en } from '@renderer/i18n/locales/en'
import { useConfirmStore } from '@renderer/stores/useConfirmStore'
import { useLayoutStore } from '@renderer/stores/useLayoutStore'
import {
  request,
  resetAgentStore,
  stubAgentApi,
  type AgentApi
} from '@renderer/components/agent/agentTestHarness'
import { connectAgentBridge, errorText, toggleAgent, useAgentStore } from './useAgentStore'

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
async function useApi(replies: Record<string, unknown> = {}): Promise<void> {
  off?.()
  api = stubAgentApi({ 'agent:state': { provider: null, state: null, running: false }, ...replies })
  off = connectAgentBridge()
  await settle()
}

beforeEach(async () => {
  resetAgentStore()
  await useApi()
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
    await useApi({
      'agent:state': { provider: 'claude', state: 'ready', running: false },
      'agent:start': { ok: true },
      'agent:send': () => new Promise((resolve) => (finish = resolve))
    })
    store.setState({ chat: { provider: 'claude', state: 'ready', running: false }, messages: [] })

    const sending = store.getState().send('hello')
    await settle()
    expect(store.getState().chat.running).toBe(true)
    // 턴 중에는 두 번째 메시지가 에이전트에 가지 않는다
    await store.getState().send('again')
    expect(api.calls('agent:send')).toEqual([['hello']])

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
    await useApi({
      'agent:state': { provider: null, state: null, running: false },
      'agent:start': { ok: false, code: 'START_FAILED', message: 'boom' }
    })
    await store.getState().send('hi')
    expect(api.calls('agent:start')).toEqual([['claude']])
    expect(api.calls('agent:send')).toEqual([])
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
    await useApi({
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
    await useApi({
      'agent:state': { provider: 'codex', state: 'running', running: true },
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
    expect(s.chat).toEqual({ provider: 'codex', state: 'running', running: true })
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
    await useApi({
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
    await useApi({ 'agent:approval-respond': false })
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
    await useApi({ 'agent:grants': [], 'agent:revoke-grant': true })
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
    await useApi({ 'agent:set-preset': { preset: 'auto', overrides: {} } })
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
    await useApi({ 'agent:set-preset': { preset: 'edit', overrides: {} } })
    await store.getState().changePreset('edit')
    expect(useConfirmStore.getState().request).toBeNull()
    expect(api.calls('agent:set-preset')).toEqual([['edit']])
  })

  it('confirms turning off the question for overwrite and delete, but not for the other steps', async () => {
    // covers: Test-1594
    await useApi({ 'agent:set-override': { preset: 'all', overrides: {} } })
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
    await useApi({ 'agent:set-preset': { preset: 'all', overrides: {} }, 'agent:set-override': {} })
    store.setState({
      policy: { preset: 'auto', overrides: { delete: true, overwrite: true, read: false } }
    })
    await store.getState().restoreAskAll()
    expect(api.calls('agent:set-preset')).toEqual([['all']])
    expect(api.calls('agent:set-override')).toEqual([
      ['overwrite', null],
      ['delete', null]
    ])
  })
})

describe('provider and sign-in', () => {
  it('asks before ending the open conversation to switch provider, and keeps it when declined', async () => {
    // covers: Test-1596
    await useApi({ 'agent:status': { installed: true, login: 'logged-in' } })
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
    await useApi({ 'agent:status': { installed: false, login: 'unknown' } })
    await store.getState().chooseProvider('codex')
    expect(useConfirmStore.getState().request).toBeNull()
    expect(store.getState().provider).toBe('codex')
  })

  it('collects the CLI output while signing in and reports the result', async () => {
    // covers: Test-1589
    let finish: (v: unknown) => void = () => undefined
    await useApi({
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
    await useApi({ 'agent:login': { login: 'logged-out', cancelled: true } })
    await store.getState().signIn('claude')
    expect(store.getState().login?.result).toBe('cancelled')
    await store.getState().cancelSignIn()
    expect(api.calls('agent:login-cancel')).toHaveLength(1)
  })

  it('signs out after a dialog and drops that provider’s conversation', async () => {
    // covers: Test-1586
    await useApi({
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
