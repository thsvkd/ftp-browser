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
import { classifyCall } from './riskPolicy'
import { copyLocal, listLocal } from './localOps'
import { localGuard } from './localPolicy'

let h: Harness
let client: Client
let tmp: string
/** 이 테스트의 홈 폴더(tmp 안). 삭제·읽기 보호를 실제 홈이 아닌 이 가짜 홈에서 시험한다. */
let home: string
/** 에이전트가 바꿔도 되는 폴더(허용 폴더). 가짜 홈과는 따로 둔다. */
let work: string
let savedEnv: Record<string, string | undefined>

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'local-ops-'))
  home = path.join(await fs.realpath(tmp), 'fakehome')
  await fs.mkdir(home)
  work = path.join(await fs.realpath(tmp), 'work')
  await fs.mkdir(work)
  savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = home
  process.env.USERPROFILE = home
  h = createHarness({ audience: 'builtin', allowedRoots: () => [work] })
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

const at = (...parts: string[]): string => path.join(work, ...parts)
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
      await call(client, 'local_list_directory', { path: work })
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

  it('refuses a drive root, the home folder and every folder above it', async () => {
    // covers: Test-1412
    await fs.writeFile(path.join(home, 'keep.txt'), 'k')
    const above = [path.dirname(home), path.dirname(path.dirname(home))]
    // 실제 드라이브 루트와 tmp의 상위 폴더가 대상이다: 보호가 깨져도 지우지 않도록 중지된 호출로 시험한다
    const guarded = createHarness({ audience: 'builtin', stopped: () => true })
    const guardedClient = await connectClient(guarded.deps)
    for (const target of [path.parse(tmp).root, os.homedir(), ...above]) {
      const result = await call(guardedClient, 'local_delete', { paths: [target] })
      expect(textOf(result), target).toMatch(/^INVALID_PATH/)
    }
    await guardedClient.close()
    guarded.db.close()
    expect(await exists(path.join(home, 'keep.txt'))).toBe(true)
  })

  it('refuses the home folder under another spelling of the same folder', async () => {
    // covers: Test-1412
    await fs.writeFile(path.join(home, 'keep.txt'), 'k')
    // macOS의 /var → /private/var 같은 별칭: 이름은 다르지만 같은 폴더다(파일 id로 비교한다)
    const alias = path.join(tmp, 'fakehome')
    expect((await fs.stat(alias, { bigint: true })).ino).toBe(
      (await fs.stat(home, { bigint: true })).ino
    )
    const result = await call(client, 'local_delete', { paths: [alias] })
    expect(textOf(result)).toMatch(/^INVALID_PATH/)
    expect(await exists(path.join(home, 'keep.txt'))).toBe(true)
  })

  it.runIf(process.platform === 'darwin')(
    'refuses the home folder spelled in another letter case on a case-insensitive disk',
    async () => {
      // covers: Test-1412
      await fs.writeFile(path.join(home, 'keep.txt'), 'k')
      // 대소문자를 가리는 디스크에서는 대문자 표기도 같은 폴더다. 가리는 디스크면 이 케이스는 해당 없다.
      if (!(await exists(home.toUpperCase()))) return
      const result = await call(client, 'local_delete', { paths: [home.toUpperCase()] })
      expect(textOf(result)).toMatch(/^INVALID_PATH/)
      expect(await exists(path.join(home, 'keep.txt'))).toBe(true)
    }
  )

  it('deletes the link itself for a path with a trailing separator, never the folder it points to', async () => {
    // covers: Test-1412
    await fs.writeFile(path.join(home, 'keep.txt'), 'k')
    const link = at('home-link')
    await fs.symlink(home, link)
    // 끝 구분자는 정리되어 링크 자체를 지운다(rm이 링크를 따라가지 않는다)
    expect(dataOf(await call(client, 'local_delete', { paths: [`${link}${path.sep}`] }))).toEqual({
      deleted: 1
    })
    expect(await exists(link)).toBe(false)
    expect(await exists(path.join(home, 'keep.txt'))).toBe(true)
    // 홈 폴더 자체는 끝 구분자를 붙여도 거절된다
    const result = await call(client, 'local_delete', { paths: [`${home}${path.sep}`] })
    expect(textOf(result)).toMatch(/^INVALID_PATH/)
    expect(await exists(path.join(home, 'keep.txt'))).toBe(true)
  })

  it('deletes only the outermost of nested paths and does not fail after the folder is gone', async () => {
    // covers: Test-1412
    await fs.mkdir(at('work', 'x'), { recursive: true })
    await fs.writeFile(at('work', 'x', 'a'), 'a')

    const result = await call(client, 'local_delete', {
      paths: [at('work', 'x'), at('work', 'x', 'a'), at('work', 'x')]
    })

    expect(dataOf(result)).toEqual({ deleted: 1 })
    expect(await exists(at('work', 'x'))).toBe(false)
    expect(await exists(at('work'))).toBe(true)
  })
})

describe('local_rename safety', () => {
  it('refuses to move the home folder or a folder above it', async () => {
    // covers: Test-1412
    for (const from of [home, path.dirname(home)]) {
      const result = await call(client, 'local_rename', { from, to: at('elsewhere') })
      expect(textOf(result), from).toMatch(/^INVALID_PATH/)
    }
    expect(await exists(home)).toBe(true)
    expect(await exists(at('elsewhere'))).toBe(false)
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

describe('local_read_text_file protection', () => {
  const sensitive = [
    ['.ssh', 'id_ed25519'],
    ['.aws', 'credentials'],
    ['.gnupg', 'key'],
    ['.config', 'app.json'],
    ['.codex', 'auth.json'],
    ['.docker', 'config.json'],
    ['.claude', 'settings.json'],
    ['Library', 'Keychains', 'login.keychain-db'],
    ['Library', 'Application Support', 'Google', 'Chrome', 'Default', 'Cookies']
  ]

  it('refuses the folders that hold secrets under home, whatever the settings', async () => {
    // covers: Test-1413
    for (const parts of sensitive) {
      await fs.mkdir(path.join(home, ...parts.slice(0, -1)), { recursive: true })
      await fs.writeFile(path.join(home, ...parts), 'secret')
    }
    await fs.writeFile(path.join(home, '.netrc'), 'secret')
    await fs.writeFile(path.join(home, '.claude.json'), 'secret')
    await fs.writeFile(at('notes.txt'), 'fine')

    const files = [
      ...sensitive.map((parts) => path.join(home, ...parts)),
      ...['.netrc', '.claude.json'].map((n) => path.join(home, n))
    ]
    for (const file of files) {
      const result = await call(client, 'local_read_text_file', { path: file })
      expect(textOf(result), file).toMatch(/^FORBIDDEN/)
    }
    expect(
      dataOf(await call(client, 'local_read_text_file', { path: at('notes.txt') }))
    ).toMatchObject({ text: 'fine' })
  })

  it('refuses a link that points into a protected folder, and the app data folder', async () => {
    // covers: Test-1413
    await fs.mkdir(path.join(home, '.ssh'))
    await fs.writeFile(path.join(home, '.ssh', 'id'), 'secret')
    await fs.symlink(path.join(home, '.ssh', 'id'), at('innocent.txt'))
    const appData = at('app-data')
    await fs.mkdir(appData)
    await fs.writeFile(path.join(appData, 'token'), 'secret')
    const guarded = createHarness({ audience: 'builtin', protectedPaths: [appData] })
    const guardedClient = await connectClient(guarded.deps)

    expect(
      textOf(await call(client, 'local_read_text_file', { path: at('innocent.txt') }))
    ).toMatch(/^FORBIDDEN/)
    expect(
      textOf(
        await call(guardedClient, 'local_read_text_file', { path: path.join(appData, 'token') })
      )
    ).toMatch(/^FORBIDDEN/)
    await guardedClient.close()
    guarded.db.close()
  })

  it('rates a local read as an upload because the contents go to the model', async () => {
    // covers: Test-1413
    const description = (await client.listTools()).tools.find(
      (t) => t.name === 'local_read_text_file'
    )!.description!
    expect(description.split('\n')[0]).toMatch(/^\[RISK: sends the contents of a local file/)
    expect(await classifyCall('local_read_text_file', { path: at('x') }, h.deps)).toBe('upload')
  })
})

describe('local folders and stopped calls', () => {
  it('treats a link to a folder as an existing folder and a broken link as a name clash', async () => {
    // covers: Test-1411
    await fs.mkdir(at('real'))
    await fs.symlink(at('real'), at('link'))
    await fs.symlink(at('nowhere'), at('broken'))

    expect(dataOf(await call(client, 'local_create_directory', { path: at('link') }))).toEqual({
      created: at('link')
    })
    expect(textOf(await call(client, 'local_create_directory', { path: at('broken') }))).toMatch(
      /^TARGET_EXISTS/
    )
  })

  it('a stopped listing or copy does no further work', async () => {
    // covers: Test-1411
    await fs.mkdir(at('src'))
    await fs.writeFile(at('src', 'a'), 'a')
    await fs.writeFile(at('src', 'b'), 'b')
    const stopped = (): boolean => true

    await expect(
      listLocal(
        localGuard([], () => [work]),
        at('src'),
        '',
        10,
        stopped
      )
    ).rejects.toMatchObject({
      code: 'STOPPED_BY_USER'
    })
    await expect(
      copyLocal(
        localGuard([], () => [work]),
        at('src'),
        at('dst'),
        stopped
      )
    ).rejects.toMatchObject({
      code: 'STOPPED_BY_USER'
    })
    expect(await exists(at('dst', 'b'))).toBe(false)
  })
})
