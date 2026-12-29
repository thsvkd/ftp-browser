/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import {
  request,
  resetAgentStore,
  stubAgentApi,
  type AgentApi
} from '@renderer/components/agent/agentTestHarness'
import { useConfirmStore } from '@renderer/stores/useConfirmStore'
import { useTabsStore } from '@renderer/stores/useTabsStore'
import { connectAgentBridge, errorText, useAgentStore } from './useAgentStore'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

const store = useAgentStore
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const lines = (): string[] =>
  store
    .getState()
    .messages.map((m) =>
      m.kind === 'user' && m.pending ? `${m.text} [${m.pending}]` : 'text' in m ? m.text : m.toolId
    )
const READY = { provider: 'claude', state: 'ready', running: false }
const IDLE = { provider: null, state: null, running: false }
let api: AgentApi
let off: () => void
const run = (event: unknown): void => api.emit('agent:runner-event', { provider: 'claude', event })
const state = (value: string): void => run({ type: 'state', state: value })

/** 답을 시험이 정하는 호출 */
function held(): { reply: () => Promise<unknown>; settle: (v: unknown) => Promise<void> } {
  let done: (v: unknown) => void = () => undefined
  return {
    reply: () => new Promise((resolve) => (done = resolve)),
    settle: async (v) => {
      done(v)
      await settle()
    }
  }
}
async function withApi(
  replies: Record<string, unknown> = {},
  first: unknown = IDLE
): Promise<void> {
  off?.()
  let reads = 0
  api = stubAgentApi({
    'agent:state': () => (reads++ === 0 ? first : READY),
    'agent:start': { ok: true },
    'agent:send': () => new Promise(() => undefined),
    'agent:steer': { ok: true },
    ...replies
  })
  off = connectAgentBridge()
  await settle()
}
/** 첫 메시지로 턴을 시작한 상태 */
async function running(replies: Record<string, unknown> = {}): Promise<void> {
  await withApi(replies)
  void store.getState().send('first')
  await settle()
  state('running')
}

beforeEach(() => {
  vi.mocked(toast.error).mockClear()
  resetAgentStore()
})
afterEach(() => {
  off()
  vi.unstubAllGlobals()
  useConfirmStore.setState({ request: null })
})

describe('a message sent while the agent answers', () => {
  it('goes into the running turn, and is shown as delivered once the agent moves on', async () => {
    // covers: Test-1680
    await running()
    run({ type: 'tool', id: 't1', tool: 'search', status: 'in_progress' })
    await store.getState().send('  only the photos  ')
    expect(api.texts('agent:steer')).toEqual([['only the photos']])
    expect(api.texts('agent:send')).toEqual([['first']])
    expect(lines()).toEqual(['first', 't1', 'only the photos [tool]'])
    run({ type: 'tool', id: 't1', status: 'completed' })
    run({ type: 'text', text: 'Photos only.', messageId: 'm1' })
    expect(lines()).toEqual(['first', 't1', 'only the photos', 'Photos only.'])
  })

  it.each([[{ ok: false, code: 'NOT_DELIVERED' }], [new Error('gone')]])(
    'waits for the turn to end when the turn does not take it, then goes out once',
    async (reply) => {
      // covers: Test-1680
      await running({
        'agent:steer': () => (reply instanceof Error ? Promise.reject(reply) : reply)
      })
      await store.getState().send('two')
      await store.getState().send('three')
      expect(lines()).toEqual(['first', 'two [queued]', 'three [queued]'])
      run({ type: 'text', text: 'one', messageId: 'm1' })
      state('ready')
      await settle()
      // 앞의 것이 새 턴을 열고, 나머지는 그 턴에 끼워 넣는다. 또 받지 못하면 그다음 턴이다
      expect(lines()).toEqual(['first', 'one', 'two', 'three [queued]'])
      expect(api.texts('agent:send')).toEqual([['first'], ['two']])
      expect(store.getState().chat.running).toBe(true)
      state('ready')
      await settle()
      expect(lines()).toEqual(['first', 'one', 'two', 'three'])
      expect(api.texts('agent:send')).toEqual([['first'], ['two'], ['three']])
    }
  )

  it('goes out at once when the turn ended before the refusal came back', async () => {
    // covers: Test-1680
    const steer = held()
    await running({ 'agent:steer': steer.reply })
    void store.getState().send('two')
    await settle()
    state('ready')
    await steer.settle({ ok: false, code: 'NOT_DELIVERED' })
    expect(api.texts('agent:send')).toEqual([['first'], ['two']])
    expect(lines()).toEqual(['first', 'two'])
  })

  it('comes back to the input when the user stops the turn, ahead of what is being typed', async () => {
    // covers: Test-1680
    const steer = held()
    await running({ 'agent:steer': { ok: false, code: 'NOT_DELIVERED' } })
    await store.getState().send('two')
    store.getState().setDraft('typing')
    await store.getState().cancel()
    expect(store.getState().draft).toBe('two\ntyping')
    state('ready')
    await settle()
    expect(lines()).toEqual(['first'])
    expect(api.texts('agent:send')).toEqual([['first']])

    // 중지한 뒤에 돌아온 거절도 보내지 않는다
    resetAgentStore()
    await running({ 'agent:steer': steer.reply })
    void store.getState().send('late')
    await settle()
    await store.getState().cancel()
    state('ready')
    await steer.settle({ ok: false, code: 'NOT_DELIVERED' })
    expect(store.getState().draft).toBe('late')
    expect(api.texts('agent:send')).toEqual([['first']])
  })

  it.each([
    ['refused', { ok: false, code: 'NOT_DELIVERED' }],
    ['taken but not read yet', { ok: true }]
  ])('comes back to the input when the agent stops (%s)', async (_name, reply) => {
    // covers: Test-1680
    await running({ 'agent:steer': reply })
    run({ type: 'tool', id: 't', status: 'in_progress' })
    await store.getState().send('two')
    state('stopped')
    await settle()
    expect(store.getState().draft).toBe('two')
    expect(lines()).toEqual(['first', 't'])
    expect(api.texts('agent:send')).toEqual([['first']])
  })

  it('comes back when the user stops the turn that took it, since the adapter drops what it did not read', async () => {
    // covers: Test-1680
    await running()
    run({ type: 'tool', id: 't', status: 'in_progress' })
    await store.getState().send('only the photos')
    await store.getState().cancel()
    state('ready')
    await settle()
    expect(store.getState().draft).toBe('only the photos')
    expect(lines()).toEqual(['first', 't'])
    expect(api.texts('agent:send')).toEqual([['first']])
  })

  it('goes with the folder the user was in when writing it, however late it is sent', async () => {
    // covers: Test-1673
    const open = (path: string): void =>
      useTabsStore.setState({ tabs: [], activeId: '' }) ??
      void useTabsStore.getState().openTab({ side: 'local', path })
    const folders = (channel: string): unknown[] =>
      api.calls(channel).map(([, c]) => (c as { active: { path: string } }).active.path)
    const start = held()
    await withApi({
      'agent:start': start.reply,
      'agent:steer': { ok: false, code: 'NOT_DELIVERED' }
    })
    open('/photos')
    void store.getState().send('how big is this?')
    await settle()
    open('/docs')
    await start.settle({ ok: true })
    state('running')
    await store.getState().send('and this?')
    open('/music')
    state('ready')
    await settle()
    expect(folders('agent:send')).toEqual(['/photos', '/docs'])
    useTabsStore.setState({ tabs: [], activeId: '' })
  })
})

describe('steps the user ended', () => {
  it('are shown as denied or stopped, not as failures', async () => {
    // covers: Test-1678
    await running({ 'agent:approval-respond': true })
    run({ type: 'tool', id: 't1', tool: 'delete', status: 'in_progress' })
    run({ type: 'tool', id: 't2', tool: 'search', status: 'in_progress' })
    store.setState({ approvals: [request({ id: 'r', tool: 'delete' })] })
    await store.getState().respond('r', 'deny')
    run({ type: 'tool', id: 't1', status: 'failed' })
    await store.getState().cancel()
    run({ type: 'tool', id: 't2', status: 'failed' })
    const steps = store.getState().messages.flatMap((m) => (m.kind === 'tool' ? [m.status] : []))
    expect(steps).toEqual(['denied', 'cancelled'])
  })
})

describe('opening the conversation ahead of the first message', () => {
  it('opens once, and the first message uses the same opening', async () => {
    // covers: Test-1681, Test-1682
    const start = held()
    await withApi({ 'agent:start': start.reply })
    void store.getState().warmUp()
    void store.getState().warmUp()
    void store.getState().send('hi')
    await settle()
    expect(api.texts('agent:send')).toEqual([])
    await start.settle({ ok: true })
    expect(api.calls('agent:start')).toEqual([['claude']])
    expect(api.texts('agent:send')).toEqual([['hi']])
  })

  it('fails quietly and does not try again by itself, while a message tries again and says why', async () => {
    // covers: Test-1682
    await withApi({
      'agent:start': { ok: false, code: 'START_FAILED', message: 'boom' }
    })
    await store.getState().warmUp()
    await store.getState().warmUp()
    expect(api.calls('agent:start')).toHaveLength(1)
    expect(store.getState()).toMatchObject({ messages: [], chat: IDLE, warmFailed: true })
    await store.getState().send('hi')
    expect(api.calls('agent:start')).toHaveLength(2)
    expect(lines()).toEqual(['hi', errorText('START_FAILED', 'boom')])
  })

  it('switches the provider of an empty conversation without asking', async () => {
    // covers: Test-1682
    await withApi({ 'agent:status': { installed: true, login: 'logged-in' } })
    await store.getState().warmUp()
    expect(store.getState().chat.provider).toBe('claude')
    await store.getState().chooseProvider('codex')
    expect(useConfirmStore.getState().request).toBeNull()
    expect(store.getState().provider).toBe('codex')
    expect(api.calls('agent:end')).toHaveLength(1)
  })

  it('leaves nothing of a running reply in the new conversation', async () => {
    // covers: Test-1681
    const sent = held()
    await running({ 'agent:send': sent.reply })
    await store.getState().newConversation()
    await sent.settle({ ok: false, code: 'ERROR', message: 'ended' })
    expect(store.getState()).toMatchObject({ messages: [], chat: IDLE })
  })

  it('drops the opening and its message when a new conversation starts meanwhile', async () => {
    // covers: Test-1681
    const start = held()
    await withApi({ 'agent:start': start.reply })
    void store.getState().send('old')
    await settle()
    await store.getState().newConversation()
    await start.settle({ ok: false, code: 'START_FAILED' })
    expect(store.getState()).toMatchObject({ messages: [], chat: IDLE, warmFailed: false })
    expect(api.texts('agent:send')).toEqual([])
  })
})

describe('model and effort', () => {
  const option = (value: string): unknown => [
    {
      kind: 'effort',
      value,
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' }
      ]
    }
  ]
  it('follows what the agent reports and what the user picks, and says when it could not change', async () => {
    // covers: Test-1689
    await withApi({ 'agent:set-option': option('high') })
    run({ type: 'options', options: option('low') })
    expect(store.getState().chat.options?.[0].value).toBe('low')
    await store.getState().changeOption('effort', 'high')
    expect(api.calls('agent:set-option')).toEqual([['effort', 'high']])
    expect(store.getState().chat.options?.[0].value).toBe('high')
    api.invoke.mockResolvedValue({ success: false, error: 'no' })
    await store.getState().changeOption('effort', 'low')
    expect(store.getState().chat.options?.[0].value).toBe('high')
    expect(toast.error).toHaveBeenCalledTimes(1)
    // 끝난 대화에서는 고를 수 없으므로 사라진다
    state('stopped')
    expect(store.getState().chat.options).toBeUndefined()
  })
})
