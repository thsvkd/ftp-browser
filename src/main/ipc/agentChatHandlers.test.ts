import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))

import { ipcMain } from 'electron'
import type {
  AgentProvider,
  AllowedFolders,
  AgentSendResult,
  AgentStartResult,
  RunnerEvent
} from '@shared/types/agent'
import type { IpcResult } from '@shared/types/ipc'
import type { AgentService } from '../agent/agentService'
import { createApprovalGate, type ApprovalGate, type SettingsStore } from '../mcp/approvalGate'
import { createUiContextStore } from '../mcp/uiContext'
import {
  ALLOWED_FOLDERS_KEY,
  createEventFilter,
  registerAgentChatHandlers,
  type AgentChat
} from './agentChatHandlers'

type Handler = (event: unknown, ...args: unknown[]) => Promise<IpcResult<unknown>>

const memory = (): SettingsStore & { data: Map<string, string> } => {
  const data = new Map<string, string>()
  return { data, get: (k) => data.get(k), set: (k, v) => void data.set(k, v) }
}
const settle = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 0))
const text = (t: string): RunnerEvent => ({ type: 'text', text: t })
const state = (s: Extract<RunnerEvent, { type: 'state' }>['state']): RunnerEvent => ({
  type: 'state',
  state: s
})

const tmps: string[] = []
const tmp = (): string => {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'ftpb-chat-')))
  tmps.push(d)
  return d
}
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('createEventFilter', () => {
  // covers: Test-1572
  it('drops the CLI notice line, even when it spans chunks, and keeps the reply text', () => {
    const filter = createEventFilter()
    filter(state('running'))
    const out = (e: RunnerEvent): string | undefined => {
      const shown = filter(e)
      return shown?.type === 'text' ? shown.text : undefined
    }
    expect(
      out(text("Notice: Raised this conversation's auto-compact window to 1M.\n\nHello"))
    ).toBe('\nHello')
    expect(out(text(' there'))).toBe(' there')
    // 안내문이 청크 둘에 걸쳐도 줄이 끝날 때까지 건너뛴다
    expect(out(text('\nNotice: Raised this conv'))).toBe('\n')
    expect(out(text('ersation window.\nDone'))).toBe('Done')
    // 안내문만 담긴 청크는 아무것도 내보내지 않는다
    expect(out(text('\nNotice: only this\n'))).toBe('\n')
    expect(filter(text('Notice: again\n'))).toBeNull()
    // 줄 한가운데의 "Notice:"는 응답 본문이다
    expect(out(text('Please Notice: this stays'))).toBe('Please Notice: this stays')
  })

  // covers: Test-1572
  it('hides the compaction tool call and its later updates, and passes other tool events', () => {
    const filter = createEventFilter()
    filter(state('running'))
    expect(
      filter({ type: 'tool', id: 'c1', title: 'Compact conversation', status: 'pending' })
    ).toBeNull()
    // 갱신에는 제목이 없을 수 있다
    expect(filter({ type: 'tool', id: 'c1', status: 'completed' })).toBeNull()
    const other: RunnerEvent = {
      type: 'tool',
      id: 't1',
      title: 'list_directory',
      status: 'pending'
    }
    expect(filter(other)).toEqual(other)
    expect(filter({ type: 'rejected', title: 'x' })).toEqual({ type: 'rejected', title: 'x' })
  })
})

describe('registerAgentChatHandlers', () => {
  let handlers: Map<string, Handler>
  let gate: ApprovalGate
  let settings: ReturnType<typeof memory>
  let sent: Array<{ channel: string; payload: unknown }>
  let listed: Set<string>
  let uiContext: ReturnType<typeof createUiContextStore>
  let runners: Record<
    AgentProvider,
    {
      start: ReturnType<typeof vi.fn>
      send: ReturnType<typeof vi.fn>
      steer: ReturnType<typeof vi.fn>
      setOption: ReturnType<typeof vi.fn>
      cancel: ReturnType<typeof vi.fn>
    }
  >
  let service: {
    runner: ReturnType<typeof vi.fn>
    end: ReturnType<typeof vi.fn>
    installed: ReturnType<typeof vi.fn>
    status: ReturnType<typeof vi.fn>
    login: ReturnType<typeof vi.fn>
    logout: ReturnType<typeof vi.fn>
    stopApp: ReturnType<typeof vi.fn>
  }
  let chat: AgentChat
  let defaults: string[]

  const invoke = async <T>(channel: string, ...args: unknown[]): Promise<IpcResult<T>> => {
    const h = handlers.get(channel)
    if (!h) throw new Error(`No handler for ${channel}`)
    return (await h(null, ...args)) as IpcResult<T>
  }
  const data = async <T>(channel: string, ...args: unknown[]): Promise<T> => {
    const res = await invoke<T>(channel, ...args)
    if (!res.success) throw new Error(res.error)
    return res.data
  }
  const eventsOf = (channel: string): unknown[] =>
    sent.filter((s) => s.channel === channel).map((s) => s.payload)

  const register = (): void => {
    chat = registerAgentChatHandlers({
      service: service as unknown as AgentService,
      gate,
      uiContext,
      settings,
      defaultFolders: () => defaults,
      protectedPaths: [],
      broadcast: (channel, payload) => sent.push({ channel, payload })
    })
  }

  beforeEach(() => {
    handlers = new Map()
    vi.mocked(ipcMain.handle).mockImplementation(((channel: string, listener: Handler) => {
      handlers.set(channel, listener)
    }) as unknown as typeof ipcMain.handle)
    gate = createApprovalGate(memory())
    settings = memory()
    sent = []
    listed = new Set()
    defaults = ['/home/me/Documents']
    uiContext = createUiContextStore((p) => listed.has(p))
    const runner = (): (typeof runners)['claude'] => ({
      start: vi.fn(async (): Promise<AgentStartResult> => ({ ok: true })),
      send: vi.fn(async (): Promise<AgentSendResult> => ({ ok: true, stopReason: 'end_turn' })),
      steer: vi.fn(async () => true),
      setOption: vi.fn(async (_kind: string, value: string) => {
        if (value === 'nope') throw new Error('This setting is not offered by the agent.')
        return [{ kind: 'model', value, choices: [] }]
      }),
      cancel: vi.fn(async () => undefined)
    })
    runners = { claude: runner(), codex: runner() }
    service = {
      runner: vi.fn((p: AgentProvider) => runners[p]),
      end: vi.fn(),
      installed: vi.fn(() => true),
      status: vi.fn(async () => 'logged-in'),
      login: vi.fn(async () => 'logged-in'),
      logout: vi.fn(async () => 'logged-out'),
      stopApp: vi.fn()
    }
    register()
  })

  describe('conversation', () => {
    // covers: Test-1573
    it('runs one conversation at a time: starting the other provider ends the open one', async () => {
      expect(await data('agent:start', 'claude')).toEqual({ ok: true })
      expect(await data('agent:send', 'hi')).toEqual({ ok: true, stopReason: 'end_turn' })
      expect(runners.claude.send).toHaveBeenCalledWith('hi', null)
      expect(runners.codex.send).not.toHaveBeenCalled()

      await data('agent:start', 'codex')
      expect(service.end).toHaveBeenCalledWith('claude')
      await data('agent:send', 'again')
      expect(runners.codex.send).toHaveBeenCalledWith('again', null)
      expect(runners.claude.send).toHaveBeenCalledTimes(1)

      // 같은 제공자를 다시 시작해도 대화를 끝내지 않는다
      service.end.mockClear()
      await data('agent:start', 'codex')
      expect(service.end).not.toHaveBeenCalled()

      await data('agent:cancel')
      expect(runners.codex.cancel).toHaveBeenCalled()
      expect(await data('agent:state')).toMatchObject({ provider: 'codex' })

      await data('agent:end')
      expect(service.end).toHaveBeenCalledWith('codex')
      expect(await data('agent:state')).toEqual({ provider: null, state: null, running: false })
      expect(await data('agent:send', 'late')).toMatchObject({ ok: false, code: 'NOT_RUNNING' })
    })

    // covers: Test-1573
    it('validates the provider and the message before they reach an agent', async () => {
      expect((await invoke('agent:start', 'gemini')).success).toBe(false)
      expect((await invoke('agent:start', undefined)).success).toBe(false)
      await data('agent:start', 'claude')
      for (const bad of ['', '   ', undefined, 42, 'x'.repeat(100_001)]) {
        expect((await invoke('agent:send', bad)).success, String(bad).slice(0, 8)).toBe(false)
      }
      expect(runners.claude.send).not.toHaveBeenCalled()
      // 취소는 열린 대화가 없어도 앱 쪽 작업과 카드를 끝낸다
      await data('agent:end')
      await data('agent:cancel')
      expect(service.stopApp).toHaveBeenCalled()
    })

    // covers: Test-1673, Test-1676
    it('sends what the user sees with every message, steered ones included', async () => {
      await data('agent:start', 'claude')
      // 지금 보고 있는 곳이 아니라 메시지를 쓴 때의 화면이 간다
      const tab = (path: string): unknown => ({ kind: 'remote', server: 'me@nas:21', path })
      await data('agent:ui-context', { active: tab('/later'), selection: [], tabs: [] })
      const context = {
        active: tab('/photos'),
        selection: ['/photos/</ui-context>.jpg'],
        tabs: []
      }
      const seen = expect.stringMatching(
        /^<ui-context>\{"active":\{.*"path":"\/photos"\}.*\\u003c\/ui-context>\.jpg.*<\/ui-context>$/
      )
      await data('agent:send', 'how big?', context)
      expect(runners.claude.send).toHaveBeenCalledWith('how big?', seen)
      expect(await data('agent:steer', 'only images', context)).toEqual({ ok: true })
      expect(runners.claude.steer).toHaveBeenCalledWith('only images', seen)

      // 탭이 없거나 모양이 틀리면 메시지만 간다
      for (const none of [null, undefined, { active: { kind: 'local', path: 'relative' } }]) {
        await data('agent:send', 'hi', none)
        expect(runners.claude.send).toHaveBeenLastCalledWith('hi', null)
      }

      runners.claude.steer.mockResolvedValueOnce(false)
      expect(await data('agent:steer', 'x')).toEqual({ ok: false, code: 'NOT_DELIVERED' })
      expect((await invoke('agent:steer', '  ')).success).toBe(false)
      await data('agent:end')
      expect(await data('agent:steer', 'x')).toEqual({ ok: false, code: 'NOT_DELIVERED' })
      expect(runners.claude.steer).toHaveBeenCalledTimes(2)
    })

    // covers: Test-1675
    it('changes only the model and the effort, and remembers them for each provider', async () => {
      expect((await invoke('agent:set-option', 'model', 'opus')).success).toBe(false)
      await data('agent:start', 'claude')
      expect(runners.claude.start).toHaveBeenCalledWith({ model: undefined, effort: undefined })
      for (const [kind, value] of [
        ['mode', 'bypassPermissions'],
        ['model', 'nope'],
        ['model', 7]
      ]) {
        expect((await invoke('agent:set-option', kind, value)).success, String(kind)).toBe(false)
      }
      expect(settings.data.size).toBe(0)
      expect(await data('agent:set-option', 'model', 'opus')).toMatchObject([{ value: 'opus' }])
      await data('agent:start', 'codex')
      expect(runners.codex.start).toHaveBeenCalledWith({ model: undefined, effort: undefined })
      await data('agent:start', 'claude')
      expect(runners.claude.start).toHaveBeenLastCalledWith({ model: 'opus', effort: undefined })
    })

    // covers: Test-1674
    it('keeps the settings of the open conversation for a reloaded window', async () => {
      const options = [{ kind: 'model' as const, value: 'sonnet', choices: [] }]
      await data('agent:start', 'claude')
      chat.onEvent('claude', { type: 'options', options })
      expect(await data('agent:state')).toMatchObject({ options })
      await data('agent:end')
      expect(await data('agent:state')).not.toHaveProperty('options')
    })

    // covers: Test-1573, Test-1572
    it('forwards the active conversation events, filtered, and drops late ones from an ended conversation', async () => {
      await data('agent:start', 'claude')
      chat.onEvent('claude', state('running'))
      chat.onEvent(
        'claude',
        text("Notice: Raised this conversation's auto-compact window.\nAnswer")
      )
      chat.onEvent('claude', { type: 'tool', id: 'c', title: 'Compact conversation' })
      chat.onEvent('claude', { type: 'tool', id: 't', title: 'list_directory', status: 'pending' })
      chat.onEvent('claude', { type: 'rejected', title: 'shell' })
      expect(eventsOf('agent:runner-event')).toEqual([
        { provider: 'claude', event: state('running') },
        { provider: 'claude', event: text('Answer') },
        {
          provider: 'claude',
          event: { type: 'tool', id: 't', title: 'list_directory', status: 'pending' }
        },
        { provider: 'claude', event: { type: 'rejected', title: 'shell' } }
      ])
      expect(await data('agent:state')).toEqual({
        provider: 'claude',
        state: 'running',
        running: true
      })

      sent.length = 0
      await data('agent:start', 'codex')
      chat.onEvent('claude', text('late'))
      chat.onEvent('codex', state('ready'))
      expect(eventsOf('agent:runner-event')).toEqual([{ provider: 'codex', event: state('ready') }])
    })
  })

  describe('sign-in', () => {
    // covers: Test-1574
    it('reports whether the CLI exists and who is signed in, without asking a missing CLI', async () => {
      expect(await data('agent:status', 'claude')).toEqual({ installed: true, login: 'logged-in' })
      service.installed.mockReturnValue(false)
      service.status.mockClear()
      expect(await data('agent:status', 'codex')).toEqual({ installed: false, login: 'unknown' })
      expect(service.status).not.toHaveBeenCalled()
      expect((await invoke('agent:status', 'x')).success).toBe(false)
    })

    // covers: Test-1574
    it('sends the sign-in lines on their own event, and cancels a sign-in that is running', async () => {
      let abort: AbortSignal | undefined
      service.login.mockImplementation(
        (_p: AgentProvider, opts: { signal: AbortSignal }) =>
          new Promise((resolve) => {
            abort = opts.signal
            opts.signal.addEventListener('abort', () => resolve('logged-out'))
          })
      )
      const done = invoke('agent:login', 'codex', { deviceAuth: true })
      await settle()
      expect(service.login).toHaveBeenCalledWith('codex', { deviceAuth: true, signal: abort })
      chat.onEvent('codex', { type: 'login-output', line: 'Code: AB-12' })
      expect(eventsOf('agent:login-output')).toEqual([{ provider: 'codex', line: 'Code: AB-12' }])
      expect(eventsOf('agent:runner-event')).toEqual([])

      // 로그인은 한 번에 하나
      expect((await invoke('agent:login', 'claude')).success).toBe(false)
      expect(await data('agent:login-cancel')).toBe(true)
      expect(await done).toEqual({ success: true, data: { login: 'logged-out', cancelled: true } })
      expect(await data('agent:login-cancel')).toBe(false)

      service.login.mockResolvedValue('logged-in')
      expect(await data('agent:login', 'claude')).toEqual({ login: 'logged-in', cancelled: false })
    })
  })

  describe('sign-out', () => {
    // covers: Test-1586
    it('ends the open conversation of that provider, signs out through the service and validates the provider', async () => {
      await data('agent:start', 'claude')
      expect(await data('agent:logout', 'codex')).toBe('logged-out')
      expect(service.end).not.toHaveBeenCalled()
      expect(await data('agent:logout', 'claude')).toBe('logged-out')
      expect(service.end).toHaveBeenCalledWith('claude')
      expect(service.logout).toHaveBeenLastCalledWith('claude')
      expect(await data('agent:state')).toMatchObject({ provider: null })
      expect((await invoke('agent:logout', 'gemini')).success).toBe(false)
    })
  })

  describe('approval', () => {
    const ask = async (): Promise<{ request: { id: string }; run: Promise<unknown> }> => {
      const run = gate.authorize({
        tool: 'delete',
        input: { paths: ['/a/b'] },
        deps: undefined as never,
        classify: async () => 'delete'
      })
      run.catch(() => undefined)
      await settle()
      const [request] = await data<Array<{ id: string }>>('agent:approval-pending')
      return { request, run }
    }

    // covers: Test-1575
    it('sends the gate events to the window, and restores the waiting cards after a reload', async () => {
      const { request, run } = await ask()
      expect(eventsOf('agent:approval')).toEqual([expect.objectContaining({ type: 'request' })])
      expect(request).toMatchObject({ tool: 'delete', risk: 'delete', irreversible: true })

      // 새로 고친 창은 같은 카드를 다시 받는다
      expect(await data('agent:approval-pending')).toEqual([request])
      expect(await data('agent:approval-respond', request.id, 'allow')).toBe(true)
      await run
      expect(eventsOf('agent:approval')).toContainEqual({
        type: 'closed',
        id: request.id,
        reason: 'answered'
      })
      expect(await data('agent:approval-pending')).toEqual([])
      // 이미 닫힌 카드
      expect(await data('agent:approval-respond', request.id, 'allow')).toBe(false)
    })

    // covers: Test-1575
    it('takes only allow and allow-session as approval and treats every other value as a refusal', async () => {
      for (const answer of ['yes', '', undefined, null, 1, { a: 1 }, 'ALLOW']) {
        const { request, run } = await ask()
        await data('agent:approval-respond', request.id, answer)
        await expect(run).rejects.toMatchObject({ code: 'DENIED_BY_USER' })
      }
      expect((await invoke('agent:approval-respond', 7, 'allow')).success).toBe(false)
      expect(await data('agent:approval-respond', 'no-such-card', 'allow')).toBe(false)
    })

    // covers: Test-1577
    it('lists the session allowances, tells the window when they change, and revokes one', async () => {
      const run = gate.authorize({
        tool: 'create_directory',
        input: { path: '/site/new', server: 'me@h:21' },
        deps: undefined as never,
        classify: async () => 'write'
      })
      await settle()
      const [{ id }] = await data<Array<{ id: string }>>('agent:approval-pending')
      await data('agent:approval-respond', id, 'allow-session')
      await run
      expect(eventsOf('agent:approval')).toContainEqual({ type: 'grants' })
      const [grant] = await data<Array<{ id: string; dir: string; tool: string }>>('agent:grants')
      expect(grant).toMatchObject({ dir: '/site', tool: 'create_directory', risk: 'write' })

      sent.length = 0
      expect(await data('agent:revoke-grant', grant.id)).toBe(true)
      expect(await data('agent:grants')).toEqual([])
      expect(eventsOf('agent:approval')).toEqual([{ type: 'grants' }])
      expect(await data('agent:revoke-grant', grant.id)).toBe(false)
      expect((await invoke('agent:revoke-grant', 1)).success).toBe(false)
    })
  })

  describe('policy', () => {
    // covers: Test-1427, Test-1428, Test-1576
    it('needs the second confirmation for auto, and restarting the app brings back "all"', async () => {
      const store = memory()
      const first = createApprovalGate(store)
      gate = first
      handlers.clear()
      register()
      expect((await invoke('agent:set-preset', 'auto')).success).toBe(false)
      expect((await invoke('agent:set-preset', 'auto', 'true')).success).toBe(false)
      expect((await invoke('agent:set-preset', 'turbo', true)).success).toBe(false)
      expect(await data('agent:policy')).toEqual({ preset: 'all', overrides: {} })
      expect(await data('agent:set-preset', 'auto', true)).toEqual({
        preset: 'auto',
        overrides: {}
      })

      // 앱을 다시 켠다: 같은 저장소로 새 게이트
      gate = createApprovalGate(store)
      handlers.clear()
      register()
      expect(await data('agent:policy')).toEqual({ preset: 'all', overrides: {} })
      expect(await data('agent:set-preset', 'edit')).toEqual({ preset: 'edit', overrides: {} })
    })

    // covers: Test-1576
    it('validates the risk and the value of a step setting, and confirms turning off asking for delete', async () => {
      expect((await invoke('agent:set-override', 'nuke', true)).success).toBe(false)
      expect((await invoke('agent:set-override', 'upload', 'yes')).success).toBe(false)
      expect((await invoke('agent:set-override', 'delete', true)).success).toBe(false)
      expect(await data('agent:set-override', 'upload', true)).toEqual({
        preset: 'all',
        overrides: { upload: true }
      })
      expect(await data('agent:set-override', 'delete', true, true)).toMatchObject({
        overrides: { upload: true, delete: true }
      })
      expect(await data('agent:set-override', 'upload', null)).toEqual({
        preset: 'all',
        overrides: { delete: true }
      })
    })
  })

  describe('allowed folders', () => {
    // 허용 폴더는 탭 폴더와 같은 규칙(홈 아래나 외장 볼륨)을 따르므로 홈을 임시 폴더 안의 가짜 홈으로 바꾼다
    let sandbox: string
    let fakeHome: string
    let saved: Record<string, string | undefined>
    beforeEach(() => {
      sandbox = tmp()
      fakeHome = path.join(sandbox, 'home')
      mkdirSync(fakeHome)
      saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
      process.env.HOME = process.env.USERPROFILE = fakeHome
    })
    afterEach(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    })
    const inHome = (name: string): string => {
      const dir = path.join(fakeHome, name)
      mkdirSync(dir, { recursive: true })
      return dir
    }

    // covers: Test-1578
    it('saves a real folder, and rejects the home folder, its parents, protected zones, files and bad paths', async () => {
      const good = inHome('good')
      const file = path.join(good, 'a.txt')
      writeFileSync(file, 'x')
      const missing = path.join(good, 'missing')
      const home = homedir()
      const result = await data<AllowedFolders>('agent:set-allowed-folders', [
        good,
        home,
        path.dirname(home),
        path.join(home, '.ssh'),
        file,
        missing,
        'relative/dir',
        `${good}/\u0007`,
        good
      ])
      expect(result.folders).toEqual([good])
      expect(result.defaults).toEqual(defaults)
      expect(result.rejected).toEqual([
        { path: home, reason: 'FORBIDDEN' },
        { path: path.dirname(home), reason: 'FORBIDDEN' },
        { path: path.join(home, '.ssh'), reason: 'FORBIDDEN' },
        { path: file, reason: 'NOT_A_FOLDER' },
        { path: missing, reason: 'NOT_FOUND' },
        { path: 'relative/dir', reason: 'NOT_ABSOLUTE' },
        { path: `${good}/\u0007`, reason: 'NOT_ABSOLUTE' }
      ])
      expect(JSON.parse(settings.data.get(ALLOWED_FOLDERS_KEY)!)).toEqual([good])
      expect(await data<AllowedFolders>('agent:allowed-folders')).toEqual({
        defaults,
        folders: [good]
      })
    })

    // covers: Test-1578
    it('refuses a non-list and an oversized list, and hands defaults plus saved folders to the guard', async () => {
      expect((await invoke('agent:set-allowed-folders', 'x')).success).toBe(false)
      expect((await invoke('agent:set-allowed-folders', [1])).success).toBe(false)
      expect(
        (
          await invoke(
            'agent:set-allowed-folders',
            Array.from({ length: 51 }, () => '/x')
          )
        ).success
      ).toBe(false)

      const good = inHome('good')
      await data('agent:set-allowed-folders', [good])
      expect(chat.allowedRoots()).toEqual([...defaults, good])
    })

    // covers: Test-1578
    it('keeps a saved folder that is gone for now, such as an unplugged drive, and ignores a corrupt setting', async () => {
      const keep = path.join(sandbox, 'usb')
      settings.set(ALLOWED_FOLDERS_KEY, JSON.stringify([keep]))
      const next = inHome('next')
      const result = await data<AllowedFolders>('agent:set-allowed-folders', [keep, next])
      expect(result.folders).toEqual([keep, next])
      expect(result.rejected).toBeUndefined()

      settings.set(ALLOWED_FOLDERS_KEY, '{not json')
      expect((await data<AllowedFolders>('agent:allowed-folders')).folders).toEqual([])
      settings.set(ALLOWED_FOLDERS_KEY, JSON.stringify({ a: 1 }))
      expect(chat.allowedRoots()).toEqual(defaults)
    })

    // covers: Test-1606
    it.skipIf(process.platform === 'win32')(
      'holds a folder to the same rule as a tab folder: under the home folder or on an external volume',
      async () => {
        const outside = path.join(sandbox, 'outside')
        mkdirSync(outside)
        const system = ['/Applications', '/opt', '/Users/Shared', '/Volumes']
        const ok = inHome('ok')
        const result = await data<AllowedFolders>('agent:set-allowed-folders', [
          outside,
          ...system,
          ok
        ])
        expect(result.folders).toEqual([ok])
        expect(result.rejected).toEqual(
          [outside, ...system].map((p) => ({ path: p, reason: 'FORBIDDEN' }))
        )
      }
    )

    // covers: Test-1607
    it('applies saves one after another, so a slow save cannot bring back a folder a later save removed', async () => {
      const keep = inHome('keep')
      const first = invoke('agent:set-allowed-folders', [keep])
      const second = invoke('agent:set-allowed-folders', [])
      await Promise.all([first, second])
      expect(JSON.parse(settings.data.get(ALLOWED_FOLDERS_KEY)!)).toEqual([])
      expect((await data<AllowedFolders>('agent:allowed-folders')).folders).toEqual([])
    })
  })

  describe('tab locations', () => {
    const tabs = (...locals: string[]): unknown => ({
      active: { kind: 'remote', server: 'me@nas:21', path: '/pub' },
      selection: ['/pub/a.txt'],
      tabs: [
        { kind: 'remote', server: 'me@nas:21', path: '/pub' },
        ...locals.map((p) => ({ kind: 'local', path: p }))
      ]
    })

    // covers: Test-1579
    it('makes only the local tab folders that main listed itself into allowed folders', async () => {
      const opened = tmp()
      mkdirSync(path.join(opened, 'sub'))
      listed.add(opened)
      await data('agent:ui-context', tabs(opened, '/etc', path.join(opened, 'sub')))
      expect(uiContext.get()?.tabs).toEqual([
        { kind: 'remote', server: 'me@nas:21', path: '/pub' },
        { kind: 'local', path: opened }
      ])
      expect(uiContext.get()?.active).toEqual({ kind: 'remote', server: 'me@nas:21', path: '/pub' })
      expect(uiContext.get()?.selection).toEqual(['/pub/a.txt'])
    })

    // covers: Test-1610
    it('refuses a local tab path that is not absolute or holds control characters', async () => {
      const ok = { kind: 'local', path: '/Users/me/Documents' }
      for (const path of ['.', 'Documents', '', '/Users/me/\u0000x', '/Users/me/a\nb']) {
        for (const bad of [
          { active: { kind: 'local', path }, selection: [], tabs: [ok] },
          { active: ok, selection: [], tabs: [{ kind: 'local', path }] }
        ]) {
          expect((await invoke('agent:ui-context', bad)).success, JSON.stringify(path)).toBe(false)
        }
      }
      expect(
        (await invoke('agent:ui-context', { active: ok, selection: [], tabs: [ok] })).success
      ).toBe(true)
    })

    // covers: Test-1579
    it('refuses a malformed report from the window and keeps the last good one', async () => {
      await data('agent:ui-context', tabs())
      for (const bad of [
        'x',
        {},
        { active: { kind: 'other', path: '/' }, selection: [], tabs: [] },
        { active: { kind: 'local', path: '/' }, selection: [1], tabs: [] },
        {
          active: { kind: 'local', path: '/' },
          selection: [],
          tabs: new Array(51).fill({ kind: 'local', path: '/' })
        },
        { active: { kind: 'local', path: 'x'.repeat(5000) }, selection: [], tabs: [] }
      ]) {
        expect(
          (await invoke('agent:ui-context', bad)).success,
          JSON.stringify(bad).slice(0, 30)
        ).toBe(false)
      }
      expect(uiContext.get()?.selection).toEqual(['/pub/a.txt'])
    })
  })

  describe('window closing', () => {
    // covers: Test-1605
    it('main ends the chat when its window is closed, also when macOS only hides it', () => {
      const main = readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf-8')
      expect(main).toContain("win.on('close', agentChat.end)")
    })

    // covers: Test-1633
    it('forgets the reported tabs when the window says it has no active tab', async () => {
      const opened = tmp()
      listed.add(opened)
      await data('agent:ui-context', {
        active: { kind: 'local', path: opened },
        selection: [],
        tabs: [{ kind: 'local', path: opened }]
      })
      expect(uiContext.get()).toBeDefined()
      expect((await invoke('agent:ui-context', null)).success).toBe(true)
      expect(uiContext.get()).toBeUndefined()
    })

    // covers: Test-1609
    it('forgets the conversation state and cancels a sign-in, but keeps the tabs of the hidden window', async () => {
      const opened = tmp()
      listed.add(opened)
      await data('agent:ui-context', {
        active: { kind: 'local', path: opened },
        selection: [],
        tabs: [{ kind: 'local', path: opened }]
      })
      expect(uiContext.get()?.tabs).toHaveLength(1)
      await data('agent:start', 'claude')
      chat.onEvent('claude', state('running'))
      let signal: AbortSignal | undefined
      service.login.mockImplementationOnce(
        (_p: string, opts: { signal: AbortSignal }) =>
          new Promise((resolve) => {
            signal = opts.signal
            opts.signal.addEventListener('abort', () => resolve('unknown'))
          })
      )
      const login = invoke('agent:login', 'claude')
      await settle()
      expect(signal?.aborted).toBe(false)

      chat.end()
      expect(uiContext.get()?.tabs).toHaveLength(1)
      expect(await data('agent:state')).toEqual({ provider: null, state: null, running: false })
      expect(signal?.aborted).toBe(true)
      expect(await login).toEqual({ success: true, data: { login: 'unknown', cancelled: true } })
    })

    // covers: Test-1582
    it('ends the conversation and the waiting cards, and keeps serving the window shown again', async () => {
      await data('agent:start', 'claude')
      const run = gate.authorize({
        tool: 'delete',
        input: { paths: ['/a'] },
        deps: undefined as never,
        classify: async () => 'delete'
      })
      run.catch(() => undefined)
      await settle()
      chat.end()
      await expect(run).rejects.toMatchObject({ code: 'STOPPED_BY_USER' })
      expect(service.end).toHaveBeenCalledWith('claude')
      expect(await data('agent:approval-pending')).toEqual([])

      // 다시 연 창에도 이벤트가 간다
      sent.length = 0
      const again = gate.authorize({
        tool: 'delete',
        input: { paths: ['/b'] },
        deps: undefined as never,
        classify: async () => 'delete'
      })
      again.catch(() => undefined)
      await settle()
      expect(eventsOf('agent:approval')).toHaveLength(1)
      chat.dispose()
      sent.length = 0
      gate.cancelAll()
      expect(eventsOf('agent:approval')).toEqual([])
      await expect(again).rejects.toBeDefined()
    })
  })
})
