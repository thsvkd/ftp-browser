import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApprovalRequest, GateEvent } from '@shared/types/agent'
import { createApprovalGate, type ApprovalGate, type GateCall } from './approvalGate'
import { MAX_ITEMS, MAX_LISTS } from './cardDetails'
import { call, connectClient, createHarness, type Harness } from './__fixtures__/agentHarness'
import type { McpToolDeps } from './mcpTools'

const settle = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 0))
const tmps: string[] = []
const tmp = (): string => {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'ftpb-card-')))
  tmps.push(d)
  return d
}
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true })
})
const write = (file: string, size: number, mtime?: Date): string => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, 'x'.repeat(size))
  if (mtime) utimesSync(file, mtime, mtime)
  return file
}

describe('what main puts on an approval card', () => {
  let h: Harness
  let gate: ApprovalGate
  let events: GateEvent[]
  const requests = (): ApprovalRequest[] =>
    events.flatMap((e) => (e.type === 'request' ? [e.request] : []))
  const builtin = (extra: Partial<McpToolDeps> = {}): ReturnType<typeof connectClient> =>
    connectClient({ ...h.deps, audience: 'builtin', gate, ...extra })
  /** 도구를 부르고 카드가 뜨면 그 카드를 돌려준 뒤 거부한다 */
  const cardOf = async (
    client: Awaited<ReturnType<typeof connectClient>>,
    tool: string,
    args: Record<string, unknown>
  ): Promise<ApprovalRequest> => {
    let ended = false
    const running = call(client, tool, args).finally(() => (ended = true))
    // 횟수로 끊으면 느린 러너에서 카드보다 먼저 포기하고, 답할 사람이 없는 호출을 끝없이 기다린다
    while (!ended && requests().length === 0) await settle()
    const card = requests().at(-1)
    if (!card) throw new Error(`no card for ${tool}: ${JSON.stringify(await running)}`)
    gate.respond(card.id, 'deny')
    await running
    return card
  }

  beforeEach(() => {
    h = createHarness()
    gate = createApprovalGate()
    events = []
    gate.subscribe((e) => events.push(e))
  })

  describe('delete cards', () => {
    // covers: Test-1612
    it('says for each remote target whether it is a file or a folder, and how much a folder holds', async () => {
      h.remote
        .addDir('/site')
        .addFile('/site/a.txt', 100)
        .addDir('/site/img')
        .addFile('/site/img/b.png', 400)
        .addFile('/readme.txt', 7)
      const card = await cardOf(await builtin(), 'delete', {
        paths: ['/site', '/readme.txt', '/missing.txt']
      })
      expect(card.paths).toEqual(['/site', '/readme.txt', '/missing.txt'])
      expect(card.targets).toEqual([
        { kind: 'folder', items: 3, size: 500 },
        { kind: 'file', size: 7 },
        null
      ])
    })

    // covers: Test-1612
    it('does the same for local targets, without following links', async () => {
      const root = tmp()
      write(path.join(root, 'proj/x.txt'), 10)
      write(path.join(root, 'proj/sub/y.txt'), 20)
      write(path.join(root, 'f.txt'), 5)
      const client = await builtin({ allowedRoots: () => [root] })
      const card = await cardOf(client, 'local_delete', {
        paths: [path.join(root, 'proj'), path.join(root, 'f.txt'), path.join(root, 'gone')]
      })
      expect(card.targets).toEqual([
        { kind: 'folder', items: 3, size: 30 },
        { kind: 'file', size: 5 },
        null
      ])
    })

    // covers: Test-1613
    it('stops counting at the item limit and says the numbers are a lower bound', async () => {
      h.remote.addDir('/big')
      for (let i = 0; i < MAX_ITEMS + 50; i++) h.remote.addFile(`/big/f${i}`, 2)
      const card = await cardOf(await builtin(), 'delete', { paths: ['/big'] })
      expect(card.targets).toEqual([
        { kind: 'folder', items: MAX_ITEMS, size: MAX_ITEMS * 2, more: true }
      ])
    })

    // covers: Test-1613
    it('stops walking down a deep tree after a fixed number of folder reads', async () => {
      let dir = '/deep'
      h.remote.addDir(dir)
      for (let i = 0; i < MAX_LISTS + 15; i++) h.remote.addDir((dir = `${dir}/d`))
      h.remote.list.mockClear()
      const card = await cardOf(await builtin(), 'delete', { paths: ['/deep'] })
      expect(card.targets?.[0]).toMatchObject({ kind: 'folder', more: true })
      // 부모 목록 한 번과 폴더 읽기 상한
      expect(h.remote.list.mock.calls.length).toBeLessThanOrEqual(MAX_LISTS + 2)
    })

    // covers: Test-1613
    it('reads at most the limit from a huge local folder', async () => {
      const root = tmp()
      for (let i = 0; i < MAX_ITEMS + 20; i++) write(path.join(root, 'big', `f${i}`), 1)
      const client = await builtin({ allowedRoots: () => [root] })
      const card = await cardOf(client, 'local_delete', { paths: [path.join(root, 'big')] })
      expect(card.targets).toEqual([
        { kind: 'folder', items: MAX_ITEMS, size: MAX_ITEMS, more: true }
      ])
    })
  })

  describe('overwrite cards', () => {
    const old = new Date('2024-01-02T03:04:05Z')
    const fresh = new Date('2025-05-06T07:08:09Z')

    // covers: Test-1614
    it('compares the remote file with the local one that replaces it, for an upload', async () => {
      h.remote.addDir('/photos').addFile('/photos/a.jpg', 2048, '2024-01-02T03:04:00Z')
      const root = tmp()
      const local = write(path.join(root, 'a.jpg'), 4096, fresh)
      const other = write(path.join(root, 'new.jpg'), 1)
      const card = await cardOf(await builtin(), 'upload', {
        localPaths: [local, other],
        remoteDir: '/photos',
        overwrite: true
      })
      expect(card.risk).toBe('overwrite')
      expect(card.overwrites).toEqual([
        {
          name: 'a.jpg',
          existing: { size: 2048, modifiedAt: '2024-01-02T03:04:00Z' },
          incoming: { size: 4096, modifiedAt: fresh.toISOString() }
        }
      ])
    })

    // covers: Test-1614
    it('compares the two remote files of a rename onto an existing name', async () => {
      h.remote
        .addFile('/a.txt', 10, '2024-01-01T00:00:00Z')
        .addFile('/b.txt', 20, '2023-01-01T00:00:00Z')
      const card = await cardOf(await builtin(), 'rename', { from: '/a.txt', to: '/b.txt' })
      expect(card.overwrites).toEqual([
        {
          name: 'b.txt',
          existing: { size: 20, modifiedAt: '2023-01-01T00:00:00Z' },
          incoming: { size: 10, modifiedAt: '2024-01-01T00:00:00Z' }
        }
      ])
    })

    // covers: Test-1614
    it('compares the local files of a rename and a copy onto an existing name', async () => {
      const root = tmp()
      const from = write(path.join(root, 'from.txt'), 3, fresh)
      const to = write(path.join(root, 'to.txt'), 9, old)
      const client = await builtin({ allowedRoots: () => [root] })
      for (const tool of ['local_rename', 'local_copy']) {
        events.length = 0
        const card = await cardOf(client, tool, { from, to })
        expect(card.risk, tool).toBe('overwrite')
        expect(card.overwrites, tool).toEqual([
          {
            name: 'to.txt',
            existing: { size: 9, modifiedAt: old.toISOString() },
            incoming: { size: 3, modifiedAt: fresh.toISOString() }
          }
        ])
      }
    })

    // covers: Test-1614
    it('compares what a server-to-server copy would replace', async () => {
      const other = 'me@other.lan:21'
      const dst = h.connections.add(other)
      h.remote.addDir('/src').addFile('/src/a.txt', 5, '2024-01-01T00:00:00Z')
      dst.addDir('/in').addFile('/in/a.txt', 50, '2020-01-01T00:00:00Z')
      const card = await cardOf(await builtin(), 'copy_between_servers', {
        sourceServer: 'me@nas.local:21',
        server: other,
        remotePaths: ['/src/a.txt'],
        destDir: '/in',
        overwrite: true
      })
      expect(card.overwrites).toEqual([
        {
          name: 'a.txt',
          existing: { size: 50, modifiedAt: '2020-01-01T00:00:00Z' },
          incoming: { size: 5, modifiedAt: '2024-01-01T00:00:00Z' }
        }
      ])
    })

    // covers: Test-1614
    it('leaves a card without details when nothing could be compared', async () => {
      h.remote.addDir('/photos').addFile('/photos/a.jpg', 1)
      const root = tmp()
      const card = await cardOf(await builtin(), 'upload', {
        localPaths: [write(path.join(root, 'z.jpg'), 1)],
        remoteDir: '/photos',
        overwrite: true
      })
      expect(card.risk).toBe('overwrite')
      expect(card.overwrites).toBeUndefined()
      expect(card.targets).toBeUndefined()

      // 폴더를 옮기는 이름 변경은 덮어쓰기로 분류되지만 비교할 기존 파일이 없다
      mkdirSync(path.join(root, 'dir'))
      events.length = 0
      const moved = await cardOf(await builtin({ allowedRoots: () => [root] }), 'local_rename', {
        from: path.join(root, 'dir'),
        to: path.join(root, 'dir2')
      })
      expect(moved.risk).toBe('overwrite')
      expect(moved.overwrites).toBeUndefined()
    })
  })

  describe('through the gate', () => {
    const callOf = (input: Record<string, unknown>, extra: Partial<GateCall> = {}): GateCall => ({
      tool: 'delete',
      input,
      deps: undefined as never,
      classify: async () => 'delete',
      ...extra
    })
    const open = async (
      c: GateCall
    ): Promise<{ card: ApprovalRequest; done: Promise<unknown> }> => {
      const done = gate.authorize(c)
      done.catch(() => undefined)
      for (let i = 0; i < 50 && requests().length === 0; i++) await settle()
      return { card: requests().at(-1)!, done }
    }

    // covers: Test-1615
    it('sends the paths as they were, next to the escaped and shortened ones', async () => {
      const long = `/${'d'.repeat(300)}/file.txt`
      const sneaky = '/a‮b.txt'
      const { card } = await open(callOf({ paths: ['/plain.txt', sneaky, long] }))
      expect(card.paths[0]).toBe('/plain.txt')
      expect(card.paths[1]).toBe('/a\\u{202E}b.txt')
      expect(card.paths[2]).toContain('…')
      expect(card.fullPaths).toEqual(['/plain.txt', sneaky, long])
      gate.cancelAll()
    })

    // covers: Test-1615
    it('leaves fullPaths out when nothing was escaped or shortened, and caps what it sends', async () => {
      const first = await open(callOf({ paths: ['/a', '/b'] }))
      expect(first.card.fullPaths).toBeUndefined()
      gate.cancelAll()
      events.length = 0
      const huge = `/${'x'.repeat(10_000)}`
      const second = await open(callOf({ paths: [huge] }))
      expect(second.card.fullPaths?.[0]).toHaveLength(4096)
      gate.cancelAll()
    })

    // covers: Test-1616
    it('still asks when the inspection fails, and reads what the approved call runs with unchanged', async () => {
      const inspect = vi.fn(async () => {
        throw new Error('boom')
      })
      const { card, done } = await open(callOf({ paths: ['/a'] }, { inspect }))
      expect(card.targets).toBeUndefined()
      expect(inspect).toHaveBeenCalledTimes(1)
      gate.respond(card.id, 'allow')
      expect(await done).toEqual({ paths: ['/a'] })
    })

    // covers: Test-1616
    it('asks without details when the inspection takes too long, and a stop ends the wait', async () => {
      vi.useFakeTimers()
      try {
        const hang = new Promise<never>(() => undefined)
        const done = gate.authorize(callOf({ paths: ['/a'] }, { inspect: () => hang }))
        done.catch(() => undefined)
        await vi.advanceTimersByTimeAsync(30_000)
        expect(requests()).toHaveLength(1)
        expect(requests()[0].targets).toBeUndefined()
        gate.cancelAll()
        await expect(done).rejects.toMatchObject({ code: 'STOPPED_BY_USER' })

        let stop = (): void => undefined
        const stopped = new Promise<void>((resolve) => (stop = resolve))
        events.length = 0
        const second = gate.authorize(callOf({ paths: ['/b'] }, { inspect: () => hang, stopped }))
        second.catch(() => undefined)
        await vi.advanceTimersByTimeAsync(10)
        stop()
        await expect(second).rejects.toMatchObject({ code: 'STOPPED_BY_USER' })
        expect(requests()).toHaveLength(0)
      } finally {
        vi.useRealTimers()
      }
    })

    // covers: Test-1616
    it('inspects again before every question, with the input the call was pinned to', async () => {
      let risk: 'upload' | 'overwrite' = 'upload'
      const inspect = vi.fn(async () => undefined)
      const { card, done } = await open(
        callOf({ paths: ['/a'] }, { classify: async () => risk, inspect })
      )
      risk = 'overwrite'
      gate.respond(card.id, 'allow')
      for (let i = 0; i < 50 && requests().length < 2; i++) await settle()
      expect(inspect).toHaveBeenCalledTimes(2)
      expect(inspect).toHaveBeenLastCalledWith({ paths: ['/a'] }, 'overwrite')
      gate.respond(requests().at(-1)!.id, 'allow')
      await done
    })
  })
})
