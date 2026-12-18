import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import type { Client } from '@modelcontextprotocol/client'
import {
  call,
  connectClient,
  createHarness,
  dataOf,
  textOf,
  type Harness
} from './__fixtures__/agentHarness'
import { TEXT_READ_MAX_BYTES } from './agentOps'

let h: Harness
let client: Client
let tmp: string

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'local-ops-'))
  h = createHarness({ audience: 'builtin' })
  client = await connectClient(h.deps)
})

afterEach(async () => {
  await client.close()
  h.db.close()
  await fs.rm(tmp, { recursive: true, force: true })
})

const at = (...parts: string[]): string => path.join(tmp, ...parts)
const exists = (p: string): Promise<boolean> =>
  fs.access(p).then(
    () => true,
    () => false
  )

describe('local path rules', () => {
  it('refuses relative paths, ".." segments and control characters in every local tool', async () => {
    // covers: Test-1411
    const bad = ['relative/dir', `${tmp}${path.sep}..${path.sep}x`, `${tmp}${path.sep}a\nb`]
    for (const p of bad) {
      for (const [tool, args] of [
        ['local_list_directory', { path: p }],
        ['local_create_directory', { path: p }],
        ['local_rename', { from: p, to: at('x') }],
        ['local_rename', { from: at('x'), to: p }],
        ['local_copy', { from: p, to: at('x') }],
        ['local_copy', { from: at('x'), to: p }],
        ['local_delete', { paths: [p] }],
        ['local_read_text_file', { path: p }]
      ] as const) {
        const result = await call(client, tool, args)
        expect(result.isError, `${tool} ${JSON.stringify(p)}`).toBe(true)
        expect(textOf(result), tool).toMatch(/absolute local path/)
      }
    }
  })

  it('lists a folder, creates folders and never overwrites on rename or copy', async () => {
    // covers: Test-1411
    await fs.writeFile(at('a.txt'), 'a')
    await fs.writeFile(at('b.txt'), 'b')
    await fs.mkdir(at('sub'))

    const listed = dataOf<{ entries: Array<{ name: string; type: string }> }>(
      await call(client, 'local_list_directory', { path: tmp })
    )
    expect(listed.entries.map((e) => [e.name, e.type])).toEqual([
      ['sub', 'directory'],
      ['a.txt', 'file'],
      ['b.txt', 'file']
    ])

    await call(client, 'local_create_directory', { path: at('x', 'y') })
    expect((await fs.stat(at('x', 'y'))).isDirectory()).toBe(true)
    expect(textOf(await call(client, 'local_create_directory', { path: at('a.txt') }))).toMatch(
      /^TARGET_EXISTS/
    )

    const clash = await call(client, 'local_rename', { from: at('a.txt'), to: at('b.txt') })
    expect(textOf(clash)).toMatch(/^TARGET_EXISTS/)
    expect(await fs.readFile(at('b.txt'), 'utf8')).toBe('b')
    await call(client, 'local_rename', { from: at('a.txt'), to: at('sub', 'moved.txt') })
    expect(await exists(at('a.txt'))).toBe(false)
    expect(await fs.readFile(at('sub', 'moved.txt'), 'utf8')).toBe('a')

    const copyClash = await call(client, 'local_copy', {
      from: at('b.txt'),
      to: at('sub', 'moved.txt')
    })
    expect(textOf(copyClash)).toMatch(/^TARGET_EXISTS/)
    await call(client, 'local_copy', { from: at('sub'), to: at('sub2') })
    expect(await fs.readFile(at('sub2', 'moved.txt'), 'utf8')).toBe('a')
    expect(await exists(at('sub', 'moved.txt'))).toBe(true)
    expect(textOf(await call(client, 'local_rename', { from: at('none'), to: at('z') }))).toMatch(
      /^NOT_FOUND/
    )
  })
})

describe('local_delete', () => {
  it('deletes files and folders for good, and checks every path before removing any', async () => {
    // covers: Test-1412
    await fs.mkdir(at('dir', 'in'), { recursive: true })
    await fs.writeFile(at('dir', 'in', 'f'), 'f')
    await fs.writeFile(at('one'), '1')

    const missing = await call(client, 'local_delete', { paths: [at('one'), at('nope')] })
    expect(textOf(missing)).toMatch(/^NOT_FOUND/)
    expect(await exists(at('one'))).toBe(true)

    expect(dataOf(await call(client, 'local_delete', { paths: [at('dir'), at('one')] }))).toEqual({
      deleted: 2
    })
    expect(await exists(at('dir'))).toBe(false)
    expect(await exists(at('one'))).toBe(false)
  })

  it('refuses a drive root and the home folder', async () => {
    // covers: Test-1412
    for (const target of [path.parse(tmp).root, os.homedir()]) {
      const result = await call(client, 'local_delete', { paths: [target] })
      expect(textOf(result), target).toMatch(/^INVALID_PATH/)
    }
    expect(await exists(os.homedir())).toBe(true)
  })
})

describe('local_read_text_file', () => {
  it('cuts a long file at the read limit, flags it truncated and refuses binary data', async () => {
    // covers: Test-1413
    await fs.writeFile(at('small.txt'), '안녕 hello')
    await fs.writeFile(at('big.txt'), 'x'.repeat(TEXT_READ_MAX_BYTES + 10))
    await fs.writeFile(at('bin.dat'), Buffer.from([0x50, 0x4b, 0x00, 0x01]))

    expect(dataOf(await call(client, 'local_read_text_file', { path: at('small.txt') }))).toEqual({
      path: at('small.txt'),
      text: '안녕 hello',
      size: Buffer.byteLength('안녕 hello'),
      truncated: false
    })
    const big = dataOf<{ text: string; truncated: boolean; size: number }>(
      await call(client, 'local_read_text_file', { path: at('big.txt') })
    )
    expect(big.truncated).toBe(true)
    expect(big.text).toHaveLength(TEXT_READ_MAX_BYTES)
    expect(big.size).toBe(TEXT_READ_MAX_BYTES + 10)
    expect(textOf(await call(client, 'local_read_text_file', { path: at('bin.dat') }))).toMatch(
      /^NOT_TEXT/
    )
    expect(textOf(await call(client, 'local_read_text_file', { path: tmp }))).toMatch(
      /^INVALID_PATH/
    )
  })
})
