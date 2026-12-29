import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import type { Client } from '@modelcontextprotocol/client'
import { MAX_SEARCH_DIRS } from './agentOps'
import {
  call,
  connectClient,
  createHarness,
  dataOf,
  textOf,
  type Harness
} from './__fixtures__/agentHarness'

interface Sized {
  totalBytes: number
  totalSize: string
  files: number
  folders: number
  children: Array<{ name: string; type: string; bytes: number; size: string }>
  childrenTotal: number
  largestFiles: Array<{ path: string; bytes: number }>
  limitReached: boolean
  unreadable: number
  protectedSkipped?: number
}

let h: Harness
let client: Client
let tmp: string
let home: string
let savedEnv: Record<string, string | undefined>

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'folder-size-')))
  home = path.join(tmp, 'fakehome')
  await fs.mkdir(home)
  savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = home
  process.env.USERPROFILE = home
  h = createHarness({ audience: 'builtin' })
  client = await connectClient(h.deps)
})

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await client.close()
  h.db.close()
  await fs.rm(tmp, { recursive: true, force: true })
})

const remoteSize = async (dir: string): Promise<Sized> =>
  dataOf<Sized>(await call(client, 'directory_size', { path: dir }))

describe('directory_size', () => {
  it('adds up every sub folder and ranks the items and the largest files', async () => {
    // covers: Test-1670
    h.remote
      .addDir('/p')
      .addFile('/p/small.txt', 10)
      .addLink('/p/link')
      .addDir('/p/raw')
      .addFile('/p/raw/a.cr3', 2 * 1024 * 1024)
      .addDir('/p/raw/deep')
      .addFile('/p/raw/deep/b.cr3', 1024 * 1024)
      .addDir('/p/empty')
      .addFile('/outside.bin', 999)

    expect(await remoteSize('/p')).toMatchObject({
      totalBytes: 3 * 1024 * 1024 + 10,
      totalSize: '3 MB',
      files: 3,
      folders: 3,
      childrenTotal: 4,
      children: [
        { name: 'raw', type: 'directory', bytes: 3 * 1024 * 1024, size: '3 MB' },
        { name: 'small.txt', type: 'file', bytes: 10, size: '10 B' },
        { name: 'empty', type: 'directory', bytes: 0 },
        { name: 'link', type: 'symbolic-link', bytes: 0 }
      ],
      largestFiles: [
        { path: '/p/raw/a.cr3', bytes: 2 * 1024 * 1024 },
        { path: '/p/raw/deep/b.cr3', bytes: 1024 * 1024 },
        { path: '/p/small.txt', bytes: 10 }
      ],
      limitReached: false,
      unreadable: 0
    })
  })

  it('lists only the 20 largest items and the 10 largest files, and counts the rest', async () => {
    // covers: Test-1670
    h.remote.addDir('/many')
    for (let i = 1; i <= 30; i++) h.remote.addFile(`/many/f${i}`, i)
    const sized = await remoteSize('/many')
    expect(sized.children).toHaveLength(20)
    expect(sized.children[0]).toMatchObject({ name: 'f30', bytes: 30 })
    expect(sized.childrenTotal).toBe(30)
    expect(sized.largestFiles.map((f) => f.bytes)).toEqual([30, 29, 28, 27, 26, 25, 24, 23, 22, 21])
    expect(sized.totalBytes).toBe(465)
  })

  it('stops at the folder limit and at the time limit, and says so', async () => {
    // covers: Test-1671
    h.remote.addDir('/wide')
    for (let i = 0; i < MAX_SEARCH_DIRS + 20; i++) h.remote.addDir(`/wide/d${i}`)
    expect((await remoteSize('/wide')).limitReached).toBe(true)
    expect(h.remote.list).toHaveBeenCalledTimes(MAX_SEARCH_DIRS)

    h.deps.sizeWaitMs = 0
    h.remote.addDir('/two').addFile('/two/a', 5).addDir('/two/b').addFile('/two/b/c', 7)
    // 시작 폴더는 늘 읽는다
    expect(await remoteSize('/two')).toMatchObject({ totalBytes: 5, limitReached: true })
  })

  it('counts a sub folder it cannot read, and fails when the folder itself cannot be read', async () => {
    // covers: Test-1671
    h.remote.addDir('/a').addFile('/a/x', 3).addDir('/a/locked').addDir('/a/open')
    h.remote.addFile('/a/open/y', 4)
    const list = h.remote.list.getMockImplementation()!
    h.remote.list.mockImplementation(async (dir: string) => {
      if (dir === '/a/locked') throw Object.assign(new Error('550 no'), { code: 550 })
      return list(dir)
    })
    expect(await remoteSize('/a')).toMatchObject({ totalBytes: 7, unreadable: 1 })
    expect((await call(client, 'directory_size', { path: '/none' })).isError).toBe(true)
  })

  it('reads no more folders once the user stops the call', async () => {
    // covers: Test-1671
    let lists = 0
    const stopped = createHarness({ stopped: () => lists > 0 })
    stopped.remote.addDir('/a').addDir('/a/b')
    const list = stopped.remote.list.getMockImplementation()!
    stopped.remote.list.mockImplementation(async (dir: string) => {
      lists++
      return list(dir)
    })
    const other = await connectClient(stopped.deps)
    const result = await call(other, 'directory_size', { path: '/a' })
    await other.close()
    stopped.db.close()
    expect(textOf(result)).toMatch(/^STOPPED_BY_USER/)
    expect(lists).toBe(1)
  })
})

describe('local_directory_size', () => {
  const localSize = async (dir: string): Promise<Sized> =>
    dataOf<Sized>(await call(client, 'local_directory_size', { path: dir }))

  it('leaves protected locations out of the sum and only says how many it left out', async () => {
    // covers: Test-1672
    await fs.mkdir(path.join(home, 'Documents', 'deep'), { recursive: true })
    await fs.mkdir(path.join(home, '.ssh'))
    await fs.writeFile(path.join(home, '.ssh', 'id_rsa'), 'x'.repeat(5000))
    await fs.writeFile(path.join(home, 'note.txt'), 'abc')
    await fs.writeFile(path.join(home, 'Documents', 'deep', 'big.bin'), 'y'.repeat(100))
    await fs.symlink(path.join(home, 'Documents'), path.join(home, 'link'))

    const sized = await localSize(home)
    expect(sized).toMatchObject({
      totalBytes: 103,
      files: 2,
      folders: 2,
      protectedSkipped: 1,
      largestFiles: [
        { path: path.join(home, 'Documents', 'deep', 'big.bin'), bytes: 100 },
        { path: path.join(home, 'note.txt'), bytes: 3 }
      ]
    })
    expect(JSON.stringify(sized)).not.toContain('.ssh')
  })

  it('refuses a file and a protected folder, and is hidden from external agents', async () => {
    // covers: Test-1672
    await fs.writeFile(path.join(tmp, 'a.txt'), 'a')
    await fs.mkdir(path.join(home, '.ssh'))
    const size = async (p: string): Promise<string> =>
      textOf(await call(client, 'local_directory_size', { path: p }))
    expect(await size(path.join(tmp, 'a.txt'))).toMatch(/^INVALID_PATH/)
    expect(await size(path.join(home, '.ssh'))).toMatch(/^FORBIDDEN/)
    expect(await size('relative')).toMatch(/absolute local path/)

    const external = createHarness()
    const other = await connectClient(external.deps)
    const names = (await other.listTools()).tools.map((t) => t.name)
    await other.close()
    external.db.close()
    expect(names).toContain('directory_size')
    expect(names).not.toContain('local_directory_size')
  })
})
