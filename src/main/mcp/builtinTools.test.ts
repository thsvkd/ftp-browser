import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Client } from '@modelcontextprotocol/client'
import { connKey } from '@shared/connKey'
import { MAX_SEARCH_DIRS, TEXT_READ_MAX_BYTES } from './agentOps'
import { createUiContextStore } from './uiContext'
import {
  call,
  connectClient,
  createHarness,
  dataOf,
  textOf,
  type Harness
} from './__fixtures__/agentHarness'

let h: Harness
let client: Client

beforeEach(async () => {
  h = createHarness()
  client = await connectClient(h.deps)
})

afterEach(async () => {
  await client.close()
  h.db.close()
})

describe('read_text_file', () => {
  it('cuts a long file at the read limit and refuses binary data and folders', async () => {
    // covers: Test-1413
    h.remote
      .addFile('/a.txt', 12)
      .addFile('/big.txt', TEXT_READ_MAX_BYTES + 5)
      .addFile('/bin', 4)
    h.remote.addDir('/d').contents.set('/a.txt', Buffer.from('hello 안녕'))
    h.remote.contents.set('/bin', Buffer.from([1, 0, 2, 3]))

    const small = dataOf<Record<string, unknown>>(
      await call(client, 'read_text_file', { path: '/a.txt' })
    )
    expect(small).toMatchObject({ path: '/a.txt', text: 'hello 안녕', truncated: false })
    const big = dataOf<{ text: string; truncated: boolean }>(
      await call(client, 'read_text_file', { path: '/big.txt' })
    )
    expect(big.truncated).toBe(true)
    expect(big.text).toHaveLength(TEXT_READ_MAX_BYTES)
    expect(textOf(await call(client, 'read_text_file', { path: '/bin' }))).toMatch(/^NOT_TEXT/)
    expect(textOf(await call(client, 'read_text_file', { path: '/d' }))).toMatch(/^INVALID_PATH/)
    expect(textOf(await call(client, 'read_text_file', { path: '/none' }))).toMatch(/^NOT_FOUND/)
  })

  it('refuses a file too large to read in one go without downloading it', async () => {
    // covers: Test-1413
    h.remote.addFile('/huge.log', 50 * 1024 * 1024)

    expect(textOf(await call(client, 'read_text_file', { path: '/huge.log' }))).toMatch(
      /^TOO_LARGE/
    )
    expect(h.remote.readFile).not.toHaveBeenCalled()
  })
})

describe('read_text_file when the server lies about the size', () => {
  it('reports TOO_LARGE with its own code when the real size passes the limit', async () => {
    // covers: Test-1413
    // 목록은 작다고 했지만 받아 보니 상한을 넘는다(커지는 로그 파일, 낡은 목록)
    h.remote.addFile('/grow.log', 10)
    h.remote.contents.set('/grow.log', Buffer.alloc(5 * 1024 * 1024, 'a'))

    expect(textOf(await call(client, 'read_text_file', { path: '/grow.log' }))).toMatch(
      /^TOO_LARGE/
    )
  })
})

describe('search', () => {
  const tree = (): void => {
    h.remote
      .addDir('/a')
      .addFile('/a/Report.txt')
      .addDir('/a/b')
      .addFile('/a/b/report-2.txt')
      .addDir('/a/b/c')
      .addFile('/a/b/c/deep-report.txt')
      .addDir('/a/reports')
  }
  const search = (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
    call(client, 'search', { path: '/a', nameContains: 'report', ...args }).then((r) =>
      dataOf<Record<string, unknown>>(r)
    )

  it('finds names case-insensitively within the depth, filtered by kind', async () => {
    // covers: Test-1414
    tree()

    const all = await search({})
    expect((all.matches as Array<{ path: string }>).map((m) => m.path).sort()).toEqual([
      '/a/Report.txt',
      '/a/b/c/deep-report.txt',
      '/a/b/report-2.txt',
      '/a/reports'
    ])
    expect(all).toMatchObject({ limitReached: false })
    const shallow = await search({ maxDepth: 0, kind: 'files' })
    expect((shallow.matches as Array<{ path: string }>).map((m) => m.path)).toEqual([
      '/a/Report.txt'
    ])
  })

  it('stops at the match limit and at the folder limit and says so', async () => {
    // covers: Test-1414
    tree()

    const limited = await search({ limit: 2 })
    expect(limited.matches).toHaveLength(2)
    expect(limited.limitReached).toBe(true)

    h.remote.addDir('/wide')
    for (let i = 0; i < MAX_SEARCH_DIRS + 20; i++) h.remote.addDir(`/wide/d${i}`)
    h.remote.list.mockClear()
    const wide = await call(client, 'search', { path: '/wide', nameContains: 'zzz', maxDepth: 5 })
    expect(dataOf(wide)).toMatchObject({ matches: [], limitReached: true })
    expect(h.remote.list).toHaveBeenCalledTimes(MAX_SEARCH_DIRS)
  })

  it('keeps going when a sub folder cannot be read, and reports it', async () => {
    // covers: Test-1414
    tree()
    const list = h.remote.list.getMockImplementation()!
    h.remote.list.mockImplementation(async (dir: string) => {
      if (dir === '/a/b') throw Object.assign(new Error('550 denied'), { code: 550 })
      return list(dir)
    })

    const found = await search({})
    expect(found.unreadable).toBe(1)
    expect((found.matches as Array<{ path: string }>).map((m) => m.path)).toContain('/a/Report.txt')
  })

  it('ends with STOPPED_BY_USER as soon as the call is stopped, before listing more folders', async () => {
    // covers: Test-1439
    tree()
    let lists = 0
    const stopped = createHarness({ stopped: () => lists > 0 })
    stopped.remote.nodes = h.remote.nodes
    stopped.remote.list.mockImplementation(async (dir: string) => {
      lists++
      return h.remote.list(dir)
    })
    const stoppedClient = await connectClient(stopped.deps)

    const result = await call(stoppedClient, 'search', { path: '/a', nameContains: 'x' })
    await stoppedClient.close()
    stopped.db.close()

    expect(textOf(result)).toMatch(/^STOPPED_BY_USER/)
    expect(lists).toBe(1)
  })
})

describe('copy_between_servers', () => {
  const other = connKey('backup.local', 21, 'me')
  const nas = connKey('nas.local', 21, 'me')

  beforeEach(() => {
    h.connections.add(other)
    h.remote
      .addDir('/photos')
      .addFile('/photos/a.jpg', 10)
      .addDir('/photos/in')
      .addFile('/photos/in/b.jpg', 20)
    h.connections.remotes.get(other)!.addDir('/dest')
  })

  const copy = (args: Record<string, unknown> = {}): ReturnType<typeof call> =>
    call(client, 'copy_between_servers', {
      sourceServer: nas,
      server: other,
      remotePaths: ['/photos'],
      destDir: '/dest',
      ...args
    })

  it('queues a server-to-server batch and returns a job id to wait on', async () => {
    // covers: Test-1415
    const result = dataOf<{ jobId: string; files: number; totalBytes: number }>(await copy())

    expect(h.hub.enqueueRelay).toHaveBeenCalledTimes(1)
    const [src, dst, items, dirs] = h.hub.enqueueRelay.mock.calls[0]
    expect([src, dst]).toEqual([nas, other])
    expect(items.map((i) => [i.sourcePath, i.remotePath]).sort()).toEqual([
      ['/photos/a.jpg', '/dest/photos/a.jpg'],
      ['/photos/in/b.jpg', '/dest/photos/in/b.jpg']
    ])
    expect(dirs).toContain('/dest/photos/in')
    expect(result).toMatchObject({ files: 2, totalBytes: 30 })
    expect(h.hub.relayJobs.map((j) => j.batchId)).toEqual([result.jobId, result.jobId])
  })

  it('skips files that exist on the destination unless overwrite is true', async () => {
    // covers: Test-1415
    h.connections.remotes.get(other)!.addDir('/dest/photos').addFile('/dest/photos/a.jpg', 1)

    expect(dataOf(await copy())).toMatchObject({ files: 1, skippedTotal: 1 })
    h.hub.enqueueRelay.mockClear()
    expect(dataOf(await copy({ overwrite: true }))).toMatchObject({ files: 2, overwrites: 1 })
  })

  it('refuses the same server for both sides and queues nothing', async () => {
    // covers: Test-1440
    const result = await copy({ server: nas })

    expect(textOf(result)).toMatch(/^INVALID_PATH/)
    expect(h.hub.enqueueRelay).not.toHaveBeenCalled()
  })
})

describe('get_ui_context', () => {
  it('is listed and answers only for the built-in agent', async () => {
    // covers: Test-1416
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('get_ui_context')
    await expect(call(client, 'get_ui_context')).rejects.toThrow(/not found/i)

    const store = createUiContextStore()
    const builtin = createHarness({ audience: 'builtin', uiContext: store })
    const builtinClient = await connectClient(builtin.deps)
    expect((await builtinClient.listTools()).tools.map((t) => t.name)).toContain('get_ui_context')
    expect(dataOf(await call(builtinClient, 'get_ui_context'))).toEqual({
      active: null,
      selection: []
    })

    store.set({
      active: { kind: 'remote', server: connKey('nas.local', 21, 'me'), path: '/photos' },
      selection: ['/photos/a.jpg']
    })
    expect(dataOf(await call(builtinClient, 'get_ui_context'))).toEqual({
      active: { kind: 'remote', server: 'me@nas.local:21', path: '/photos' },
      selection: ['/photos/a.jpg']
    })
    await builtinClient.close()
    builtin.db.close()
  })
})

describe('cancel_jobs and retry_jobs', () => {
  it('cancels transfers by batch id and file operations by operation id, and accounts for every id', async () => {
    // covers: Test-1435
    const [a, b] = [
      h.queue.add({ batchId: 'batch-1', status: 'active' }),
      h.queue.add({ batchId: 'batch-1', status: 'pending' })
    ]
    const stuck = h.queue.add({ status: 'active' })
    h.queue.mainClient.add(stuck.id)
    const done = h.queue.add({ status: 'completed' })
    const op = h.operations.create('delete', { itemCount: 1 }, 'files', 1)
    const doneOp = h.operations.create('delete', { itemCount: 1 }, 'files', 1)
    h.operations.complete(doneOp.id)

    const result = dataOf<Record<string, string[]>>(
      await call(client, 'cancel_jobs', {
        ids: ['batch-1', op.id, doneOp.id, done.id, stuck.id, 'ghost']
      })
    )

    expect(h.hub.cancelMany).toHaveBeenCalledWith([a.id, b.id, stuck.id])
    expect(h.operations.isCancelled(op.id)).toBe(true)
    expect(result.cancelled.sort()).toEqual([a.id, b.id, op.id].sort())
    // 메인 연결로 도는 전송은 취소되지 않으므로 취소됐다고 알리지 않는다
    expect(result.notCancellable).toEqual([stuck.id])
    expect(result.finished.sort()).toEqual([doneOp.id, done.id].sort())
    expect(result.unknown).toEqual(['ghost'])
  })

  it('retries only failed transfers and says why every other id was skipped', async () => {
    // covers: Test-1436
    const failed = h.queue.add({ batchId: 'batch-2', status: 'failed' })
    const cancelled = h.queue.add({ batchId: 'batch-2', status: 'cancelled' })
    const completed = h.queue.add({ batchId: 'batch-2', status: 'completed' })
    const running = h.queue.add({ batchId: 'batch-2', status: 'active' })
    const op = h.operations.create('delete', { itemCount: 1 }, 'files', 1)

    const result = dataOf<{
      retried: string[]
      skipped: Array<{ id: string; reason: string }>
      unknown: string[]
    }>(await call(client, 'retry_jobs', { ids: ['batch-2', op.id, 'ghost'] }))

    expect(h.hub.retry).toHaveBeenCalledWith([failed.id])
    expect(result.retried).toEqual([failed.id])
    expect(failed.status).toBe('pending')
    // 실제 허브는 취소된 전송을 되살리지 않는다
    expect(cancelled.status).toBe('cancelled')
    expect(result.skipped.map((s) => s.id).sort()).toEqual(
      [cancelled.id, completed.id, running.id, op.id].sort()
    )
    expect(result.skipped.every((s) => s.reason.length > 0)).toBe(true)
    expect(result.unknown).toEqual(['ghost'])
  })
})

describe('chmod', () => {
  it('sets an octal mode on a remote path and refuses anything else before the server sees it', async () => {
    // covers: Test-1437
    h.remote.addFile('/f.sh')

    for (const mode of ['755', '644']) {
      expect(dataOf(await call(client, 'chmod', { path: '/f.sh', mode }))).toEqual({
        path: '/f.sh',
        mode
      })
    }
    expect(h.remote.chmod.mock.calls).toEqual([
      ['/f.sh', '755'],
      ['/f.sh', '644']
    ])
    h.remote.chmod.mockClear()
    // 4자리(setuid·setgid·sticky)와 루트도 서버에 닿기 전에 거절한다
    for (const mode of ['rwx', '888', '12345', '7', '0644', '4755', '6777', '755; DELE /f.sh']) {
      expect((await call(client, 'chmod', { path: '/f.sh', mode })).isError, mode).toBe(true)
    }
    expect((await call(client, 'chmod', { path: '/', mode: '755' })).isError).toBe(true)
    expect(h.remote.chmod).not.toHaveBeenCalled()
  })
})
