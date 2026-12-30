import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import type { Client } from '@modelcontextprotocol/client'

// LocalFileSystem은 getHomePath() 때문에 electron app을 임포트한다
vi.mock('electron', () => ({ app: { getPath: vi.fn(() => os.tmpdir()) } }))

import { LocalFileSystem } from '../local/LocalFileSystem'
import { connKey, type ConnKey } from '@shared/connKey'
import { classifyCall, RISK_OF, riskOfTool } from './riskPolicy'
import { classifyToolCall } from './mcpTools'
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
let tmp: string

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'risk-policy-'))
  h = createHarness({ localFs: new LocalFileSystem() })
  client = await connectClient(h.deps)
})

afterEach(async () => {
  await client.close()
  h.db.close()
  await fs.rm(tmp, { recursive: true, force: true })
})

const at = (...parts: string[]): string => path.join(tmp, ...parts)

describe('risk table', () => {
  it('classifies every tool, and an unknown tool as delete', async () => {
    // covers: Test-1398
    const external = (await client.listTools()).tools.map((t) => t.name)
    const builtin = createHarness({ audience: 'builtin' })
    const builtinClient = await connectClient(builtin.deps)
    const all = (await builtinClient.listTools()).tools.map((t) => t.name)
    await builtinClient.close()
    builtin.db.close()

    expect(all).toContain('get_ui_context')
    for (const name of all) expect(Object.keys(RISK_OF), name).toContain(name)
    // 표에 도구가 아닌 이름이 남아 있지 않다
    expect(Object.keys(RISK_OF).sort()).toEqual([...all].sort())
    // 로컬 도구와 get_ui_context는 내장 에이전트에게만 보인다(D1): 외부 에이전트는 자기 셸이 있다
    const builtinOnly = all.filter((name) => name.startsWith('local_') || name === 'get_ui_context')
    expect(builtinOnly).toHaveLength(8)
    expect(external.sort()).toEqual(all.filter((name) => !builtinOnly.includes(name)).sort())

    expect(riskOfTool('delete')).toBe('delete')
    expect(riskOfTool('download')).toBe('write')
    expect(riskOfTool('no_such_tool')).toBe('delete')
    // 객체 프로토타입의 이름도 모르는 도구다
    expect(riskOfTool('toString')).toBe('delete')
  })
})

describe('classifyCall', () => {
  it('rates an upload as overwrite exactly when the call asks to overwrite, whatever exists now', async () => {
    // covers: Test-1399
    await fs.writeFile(at('a.txt'), 'a')
    await fs.writeFile(at('b.txt'), 'b')
    h.remote.addDir('/dest').addFile('/dest/a.txt')
    const upload = (names: string[], overwrite?: boolean): Promise<string> =>
      classifyToolCall(
        'upload',
        { localPaths: names.map((n) => at(n)), remoteDir: '/dest', overwrite },
        h.deps
      )

    expect(await upload(['a.txt'])).toBe('upload')
    expect(await upload(['a.txt'], false)).toBe('upload')
    expect(await upload(['a.txt'], true)).toBe('overwrite')
    // 승인을 기다리는 동안 파일이 생겨도 실행이 덮어쓰지 않도록, 지금 충돌이 없어도 같은 단계다
    expect(await upload(['b.txt'], true)).toBe('overwrite')
  })

  it('never lets a call without overwrite replace a file that appeared after classification', async () => {
    // covers: Test-1399
    await fs.writeFile(at('late.txt'), 'late')
    h.remote.addDir('/dest')
    const args = { localPaths: [at('late.txt')], remoteDir: '/dest' }
    expect(await classifyToolCall('upload', args, h.deps)).toBe('upload')

    h.remote.addFile('/dest/late.txt')
    const result = dataOf<{ skippedTotal: number }>(await call(client, 'upload', args))

    expect(result.skippedTotal).toBe(1)
    expect(h.queue.enqueueBatch.mock.calls.flatMap(([, items]) => items)).toEqual([])
  })

  it('rates a server copy as overwrite exactly when the call asks to overwrite', async () => {
    // covers: Test-1399
    const other = connKey('b.local', 21, 'me')
    h.connections.add(other).addDir('/src').addFile('/src/f')
    h.remote.addDir('/dst')
    const copy = (overwrite?: boolean): Promise<string> =>
      classifyToolCall(
        'copy_between_servers',
        {
          remotePaths: ['/src/f'],
          sourceServer: other,
          destDir: '/dst',
          overwrite,
          server: h.remote.getConnKey()
        },
        h.deps
      )

    expect(await copy()).toBe('upload')
    expect(await copy(true)).toBe('overwrite')
  })

  it('rates a server copy of a folder into new nested folders without listing the ones that do not exist yet', async () => {
    // covers: Test-1466
    const other = connKey('b.local', 21, 'me')
    h.connections
      .add(other)
      .addDir('/src')
      .addDir('/src/tree')
      .addDir('/src/tree/sub')
      .addFile('/src/tree/sub/f')
    h.remote.addDir('/dst')
    expect(
      await classifyToolCall(
        'copy_between_servers',
        {
          remotePaths: ['/src/tree'],
          sourceServer: other,
          destDir: '/dst',
          server: h.remote.getConnKey()
        },
        h.deps
      )
    ).toBe('upload')
  })

  it('classifies without moving the last-used connection, and only from validated input', async () => {
    // covers: Test-1399
    const second = connKey('b.local', 21, 'me')
    h.connections.add(second).addDir('/d').addFile('/d/b')
    const first = h.remote.getConnKey() as ConnKey
    h.deps.target.last = first

    expect(
      await classifyToolCall('rename', { from: '/d/a', to: '/d/b', server: second }, h.deps)
    ).toBe('overwrite')
    expect(h.deps.target.last).toBe(first)

    // 검증을 통과하지 못한 인자는 읽지 않고 거절한다(Windows의 \\host\share는 stat만으로 SMB에 접속한다)
    await expect(
      classifyToolCall('local_rename', { from: at('a'), to: '\\\\evil\\share\\x' }, h.deps)
    ).rejects.toThrow(/INVALID_INPUT|absolute local path/)
    await expect(
      classifyToolCall('rename', { from: '/a', to: 'relative' }, h.deps)
    ).rejects.toThrow()
  })

  it('lets a server copy without server name the only other connection as its destination', async () => {
    // covers: Test-1399
    const other = connKey('b.local', 21, 'me')
    h.connections.add(other).addDir('/dst')
    h.remote.addDir('/src').addFile('/src/f')

    const result = await call(client, 'copy_between_servers', {
      remotePaths: ['/src/f'],
      sourceServer: h.remote.getConnKey(),
      destDir: '/dst'
    })

    expect(result.isError, textOf(result)).toBeFalsy()
    expect(h.hub.enqueueRelay.mock.calls[0].slice(0, 2)).toEqual([h.remote.getConnKey(), other])
  })

  it('treats a remote rename onto an existing name, even one that differs only in case, as overwrite', async () => {
    // covers: Test-1399
    h.remote.addDir('/d').addFile('/d/a').addFile('/d/b')
    expect(await classifyCall('rename', { from: '/d/a', to: '/d/b' }, h.deps)).toBe('overwrite')
    expect(await classifyCall('rename', { from: '/d/a', to: '/d/B' }, h.deps)).toBe('overwrite')
    expect(await classifyCall('rename', { from: '/d/a', to: '/d/c' }, h.deps)).toBe('write')
  })

  it('executes a rename with the original exact-name check, so a case-only rename still works', async () => {
    // covers: Test-1449
    h.remote.addDir('/d').addFile('/d/a').addFile('/d/b')
    // 분류는 대소문자만 다른 이름도 충돌로 보지만(`overwrite`), 실행은 원래대로 정확한 이름만 본다
    const exact = await call(client, 'rename', { from: '/d/a', to: '/d/b' })
    expect(textOf(exact)).toMatch(/^TARGET_EXISTS/)
    expect(h.remote.rename).not.toHaveBeenCalled()
    const caseOnly = await call(client, 'rename', { from: '/d/a', to: '/d/A' })
    expect(caseOnly.isError, textOf(caseOnly)).toBeFalsy()
    expect(h.remote.rename).toHaveBeenCalledWith('/d/a', '/d/A')
  })

  it('rates local delete as delete, and a local rename or copy onto an existing path as overwrite', async () => {
    // covers: Test-1412
    await fs.writeFile(at('a.txt'), 'a')
    await fs.writeFile(at('b.txt'), 'b')
    const args = (to: string): Record<string, unknown> => ({ from: at('a.txt'), to: at(to) })

    expect(await classifyCall('local_delete', { paths: [at('a.txt')] }, h.deps)).toBe('delete')
    expect(await classifyCall('local_rename', args('b.txt'), h.deps)).toBe('overwrite')
    expect(await classifyCall('local_rename', args('c.txt'), h.deps)).toBe('write')
    expect(await classifyCall('local_copy', args('b.txt'), h.deps)).toBe('overwrite')
    expect(await classifyCall('local_copy', args('c.txt'), h.deps)).toBe('write')
  })

  it('rates a retry by what it re-sends: uploads and server copies overwrite, downloads do not', async () => {
    // covers: Test-1436
    const failedUpload = h.queue.add({ direction: 'upload', status: 'failed' })
    const failedDownload = h.queue.add({ direction: 'download', status: 'failed' })
    const failedRelay = h.queue.add({ direction: 'relay', status: 'failed' })
    const cancelledUpload = h.queue.add({ direction: 'upload', status: 'cancelled' })
    const retry = (...ids: string[]): Promise<string> =>
      classifyToolCall('retry_jobs', { ids }, h.deps)

    expect(await retry(failedUpload.id)).toBe('overwrite')
    expect(await retry(failedRelay.id)).toBe('overwrite')
    expect(await retry(failedDownload.id)).toBe('write')
    expect(await retry(failedDownload.id, failedUpload.id)).toBe('overwrite')
    // 취소된 전송은 다시 시도하지 않으므로 올릴 것이 없다
    expect(await retry(cancelledUpload.id)).toBe('write')
    expect(await retry('ghost')).toBe('write')
  })

  it('does not hide a failed lookup behind a lower risk', async () => {
    // covers: Test-1399
    h.remote.connected = false
    await expect(classifyCall('rename', { from: '/a', to: '/b' }, h.deps)).rejects.toThrow(
      /not connected/i
    )
  })
})
