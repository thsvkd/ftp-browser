import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import type { Client } from '@modelcontextprotocol/client'

// LocalFileSystem은 getHomePath() 때문에 electron app을 임포트한다
vi.mock('electron', () => ({ app: { getPath: vi.fn(() => os.tmpdir()) } }))

import { LocalFileSystem } from '../local/LocalFileSystem'
import { connKey } from '@shared/connKey'
import { download, foldName } from './agentOps'
import { classifyToolCall } from './mcpTools'
import { createUiContextStore } from './uiContext'
import {
  call,
  connectClient,
  createHarness,
  dataOf,
  textOf,
  type Harness
} from './__fixtures__/agentHarness'

/** 이 디스크가 두 이름을 같은 파일로 보는가(대소문자를 가리지 않는 디스크, 긴 s를 접는 디스크만 해당) */
const probeFs = (a: string, b: string): boolean => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fs-probe-'))
  try {
    writeFileSync(path.join(dir, a), '')
    return existsSync(path.join(dir, b))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const CASE_BLIND = probeFs('a', 'A')
const LONG_S_FOLDS = probeFs('s', '\u017F')

// 가짜 홈은 tmp 안이다: 실제 홈과 실제 디스크 위치는 읽거나 지우지 않는다(실제 위치 시험은 stopped로 막는다).
let h: Harness
let client: Client
let tmp: string
let home: string
let appData: string
/** 에이전트가 바꿔도 되는 폴더(허용 폴더) */
let work: string
let savedEnv: Record<string, string | undefined>

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'local-policy-')))
  home = path.join(tmp, 'fakehome')
  appData = path.join(tmp, 'app-data')
  await fs.mkdir(home)
  await fs.mkdir(appData)
  work = path.join(tmp, 'work')
  await fs.mkdir(work)
  savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = home
  process.env.USERPROFILE = home
  h = createHarness({
    audience: 'builtin',
    localFs: new LocalFileSystem(),
    protectedPaths: [appData],
    allowedRoots: () => [work]
  })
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
const inHome = (...parts: string[]): string => path.join(home, ...parts)
const exists = (p: string): Promise<boolean> =>
  fs.access(p).then(
    () => true,
    () => false
  )
const put = async (file: string, text = 'x'): Promise<void> => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text)
}
const forbidden = (result: Awaited<ReturnType<typeof call>>): string => {
  expect(result.isError).toBe(true)
  const text = textOf(result)
  expect(text).toMatch(/^(FORBIDDEN|INVALID_PATH)/)
  return text
}

const SECRET_ZONES = [
  ['.kube', 'config'],
  ['.npmrc'],
  ['.git-credentials'],
  ['.zsh_history'],
  ['.doppler', 'token'],
  ['.cursor', 'mcp.json'],
  ['.ssh', 'id_ed25519'],
  ['.local', 'share', 'keyrings', 'login.keyring']
]

describe('default-deny zones for local paths', () => {
  it('refuses to read or list anything under a dot entry of home, the app data folder and system folders', async () => {
    // covers: Test-1441
    for (const parts of SECRET_ZONES) await put(inHome(...parts), 'secret')
    await put(path.join(appData, 'agent', 'token'), 'secret')
    for (const parts of SECRET_ZONES) {
      forbidden(await call(client, 'local_read_text_file', { path: inHome(...parts) }))
    }
    forbidden(
      await call(client, 'local_read_text_file', { path: path.join(appData, 'agent', 'token') })
    )
    forbidden(await call(client, 'local_list_directory', { path: inHome('.kube') }))
    forbidden(await call(client, 'local_list_directory', { path: appData }))
    if (process.platform !== 'win32') {
      forbidden(await call(client, 'local_read_text_file', { path: '/etc/hosts' }))
      forbidden(await call(client, 'local_read_text_file', { path: '/dev/null' }))
      forbidden(await call(client, 'local_list_directory', { path: '/usr' }))
    }
  })

  it.runIf(process.platform === 'darwin')('refuses ~/Library on macOS', async () => {
    // covers: Test-1441
    await put(inHome('Library', 'LaunchAgents', 'a.plist'), 'x')
    forbidden(
      await call(client, 'local_read_text_file', {
        path: inHome('Library', 'LaunchAgents', 'a.plist')
      })
    )
    forbidden(await call(client, 'local_list_directory', { path: inHome('Library') }))
  })

  it('hides the protected entries when the home folder itself is listed', async () => {
    // covers: Test-1441
    await fs.mkdir(inHome('Documents'))
    await fs.mkdir(inHome('.ssh'))
    await put(inHome('.zshrc'), 'x')
    await put(inHome('notes.txt'), 'n')
    const listed = dataOf<{ entries: Array<{ name: string }> }>(
      await call(client, 'local_list_directory', { path: home })
    )
    expect(listed.entries.map((e) => e.name).sort()).toEqual(['Documents', 'notes.txt'])
  })

  it('refuses a link that leads into a zone, and ordinary folders still work', async () => {
    // covers: Test-1441
    await put(inHome('.ssh', 'id'), 'secret')
    await fs.symlink(inHome('.ssh', 'id'), at('innocent.txt'))
    forbidden(await call(client, 'local_read_text_file', { path: at('innocent.txt') }))
    await put(at('ok.txt'), 'fine')
    expect(
      dataOf(await call(client, 'local_read_text_file', { path: at('ok.txt') }))
    ).toMatchObject({ text: 'fine' })
  })
})

describe('no other tool opens a way around the zones', () => {
  it('refuses a zone as source or destination of copy, rename, mkdir and delete', async () => {
    // covers: Test-1442
    await put(inHome('.ssh', 'id'), 'secret')
    await put(at('ok.txt'), 'ok')
    await fs.mkdir(inHome('.config'), { recursive: true })

    forbidden(await call(client, 'local_copy', { from: inHome('.ssh', 'id'), to: at('x.txt') }))
    forbidden(
      await call(client, 'local_copy', {
        from: at('ok.txt'),
        to: inHome('.ssh', 'authorized_keys')
      })
    )
    forbidden(await call(client, 'local_rename', { from: inHome('.ssh'), to: at('sshx') }))
    forbidden(await call(client, 'local_rename', { from: at('ok.txt'), to: inHome('.zshenv') }))
    forbidden(await call(client, 'local_create_directory', { path: inHome('.config', 'x') }))
    forbidden(await call(client, 'local_delete', { paths: [inHome('.ssh', 'id')] }))

    expect(await exists(at('x.txt'))).toBe(false)
    expect(await exists(inHome('.ssh', 'authorized_keys'))).toBe(false)
    expect(await exists(at('sshx'))).toBe(false)
    expect(await exists(inHome('.zshenv'))).toBe(false)
    expect(await exists(inHome('.ssh', 'id'))).toBe(true)
  })

  it('refuses a folder that contains a zone as a source: home and every folder above it', async () => {
    // covers: Test-1442
    await put(inHome('.ssh', 'id'), 'secret')
    for (const source of [home, tmp]) {
      forbidden(await call(client, 'local_copy', { from: source, to: at('copy-of-home') }))
      forbidden(await call(client, 'local_rename', { from: source, to: at('moved-home') }))
    }
    expect(await exists(at('copy-of-home'))).toBe(false)
    expect(await exists(inHome('.ssh', 'id'))).toBe(true)
  })

  it('refuses the app data folder and the folders above it as a source', async () => {
    // covers: Test-1442
    await put(path.join(appData, 'agent', 'token'), 'secret')
    forbidden(await call(client, 'local_copy', { from: appData, to: at('stolen') }))
    expect(await exists(at('stolen'))).toBe(false)
  })

  it('refuses .git/hooks as a destination anywhere', async () => {
    // covers: Test-1442
    await put(at('repo', '.git', 'config'), 'c')
    await put(at('hook.sh'), '#!/bin/sh')
    forbidden(
      await call(client, 'local_copy', {
        from: at('hook.sh'),
        to: at('repo', '.git', 'hooks', 'pre-commit')
      })
    )
    expect(await exists(at('repo', '.git', 'hooks'))).toBe(false)
  })

  it.runIf(process.platform === 'darwin')(
    'refuses the macOS autostart folder as a destination',
    async () => {
      // covers: Test-1442
      await put(at('a.plist'), 'x')
      forbidden(
        await call(client, 'local_copy', {
          from: at('a.plist'),
          to: inHome('Library', 'LaunchAgents', 'a.plist')
        })
      )
    }
  )
})

describe('secret-looking names are never copied or uploaded', () => {
  const SECRET_NAMES = ['.env', '.env.local', 'deploy_history', 'id_rsa', 'a.pem', 'b.key', 'c.p12']

  it('skips them while copying a folder, reports them, and refuses one named directly', async () => {
    // covers: Test-1443
    await put(at('src', 'a.txt'), 'a')
    for (const name of SECRET_NAMES) await put(at('src', name), 'secret')
    await put(at('src', '.git', 'config'), 'c')
    await put(at('src', '.git', 'hooks', 'pre-commit'), 'h')

    const result = dataOf<{ skipped: Array<{ path: string; reason: string }> }>(
      await call(client, 'local_copy', { from: at('src'), to: at('dst') })
    )

    expect(await exists(at('dst', 'a.txt'))).toBe(true)
    for (const name of SECRET_NAMES) expect(await exists(at('dst', name)), name).toBe(false)
    // 복사본이 놓일 자리가 `.git` 안이면 훅·설정으로 코드가 실행되므로 `.git` 폴더 전체를 건너뛴다
    expect(await exists(at('dst', '.git'))).toBe(false)
    expect(result.skipped.map((s) => path.basename(s.path)).sort()).toEqual(
      [...SECRET_NAMES, '.git'].sort()
    )
    for (const s of result.skipped) expect(s.reason).toMatch(/protected/)

    forbidden(await call(client, 'local_copy', { from: at('src', '.env'), to: at('e') }))
    forbidden(await call(client, 'local_copy', { from: at('src', 'id_rsa'), to: at('e') }))
  })

  it('applies the same rules to uploads and downloads of the built-in agent only', async () => {
    // covers: Test-1444
    h.remote.addDir('/dest')
    await put(at('proj', 'a.txt'), 'a')
    for (const name of SECRET_NAMES) await put(at('proj', name), 'secret')
    await put(inHome('.ssh', 'id'), 'secret')

    forbidden(await call(client, 'upload', { localPaths: [inHome('.ssh')], remoteDir: '/dest' }))
    forbidden(
      await call(client, 'upload', { localPaths: [at('proj', 'a.pem')], remoteDir: '/dest' })
    )
    expect(h.queue.enqueueBatch).not.toHaveBeenCalled()

    const result = dataOf<{ files: number; skipped: Array<{ path: string; reason: string }> }>(
      await call(client, 'upload', { localPaths: [at('proj')], remoteDir: '/dest' })
    )
    expect(result.files).toBe(1)
    expect(result.skipped.map((s) => path.basename(s.path)).sort()).toEqual(
      [...SECRET_NAMES].sort()
    )
    const queued = h.queue.enqueueBatch.mock.calls.flatMap(([, items]) => items) as Array<{
      localPath: string
    }>
    expect(queued.map((i) => path.basename(i.localPath))).toEqual(['a.txt'])

    h.remote.addDir('/p').addFile('/p/a.jpg', 3)
    forbidden(
      await call(client, 'download', { remotePaths: ['/p/a.jpg'], localDir: inHome('.config') })
    )
  })

  it('leaves the external agent exactly as it was', async () => {
    // covers: Test-1444
    const external = createHarness({ localFs: new LocalFileSystem() })
    const externalClient = await connectClient(external.deps)
    external.remote.addDir('/dest')
    await put(at('proj', '.env'), 'secret')
    const result = dataOf<{ files: number }>(
      await call(externalClient, 'upload', { localPaths: [at('proj')], remoteDir: '/dest' })
    )
    expect(result.files).toBe(1)
    await externalClient.close()
    external.db.close()
  })
})

describe('delete and read hardening', () => {
  it.runIf(process.platform === 'darwin')(
    'refuses the Data volume and every folder that leads to the real home (a stopped call never deletes)',
    async () => {
      // covers: Test-1445
      const guarded = createHarness({ audience: 'builtin', stopped: () => true })
      const guardedClient = await connectClient(guarded.deps)
      for (const target of ['/System/Volumes/Data', '/System/Volumes', '/System']) {
        const text = textOf(await call(guardedClient, 'local_delete', { paths: [target] }))
        expect(text, target).toMatch(/^(FORBIDDEN|INVALID_PATH)/)
      }
      await guardedClient.close()
      guarded.db.close()
    }
  )

  // 대소문자를 가리지 않는 디스크에서만 의미가 있다
  it.skipIf(!CASE_BLIND)(
    'deletes only the outer one when two spellings reach the same folder',
    async () => {
      // covers: Test-1445
      await put(at('x', 'A', 'b'), 'b')
      const result = await call(client, 'local_delete', {
        paths: [at('x', 'A'), at('x', 'a', 'b')]
      })
      expect(dataOf(result)).toEqual({ deleted: 1 })
      expect(await exists(at('x', 'A'))).toBe(false)
    }
  )

  it.skipIf(!CASE_BLIND)('merges two spellings of the same folder into one delete', async () => {
    // covers: Test-1445
    await put(at('x', 'A', 'b'), 'b')
    const result = await call(client, 'local_delete', { paths: [at('x', 'A'), at('x', 'a')] })
    expect(dataOf(result)).toEqual({ deleted: 1 })
    expect(await exists(at('x', 'A'))).toBe(false)
  })

  it.runIf(process.platform !== 'win32')(
    'does not hang on a FIFO and says it is not a file',
    async () => {
      // covers: Test-1446
      execFileSync('mkfifo', [at('pipe')])
      const started = Date.now()
      const text = textOf(await call(client, 'local_read_text_file', { path: at('pipe') }))
      expect(text).toMatch(/^INVALID_PATH/)
      expect(Date.now() - started).toBeLessThan(2000)
    }
  )
})

describe('path schema', () => {
  it('accepts a trailing separator on download and upload and ignores it', async () => {
    // covers: Test-1447
    h.remote.addDir('/p').addFile('/p/a.jpg', 3).addDir('/dest')
    await put(at('up', 'f.txt'), 'f')
    const download = await call(client, 'download', {
      remotePaths: ['/p/a.jpg'],
      localDir: at('dl') + path.sep
    })
    expect(download.isError).not.toBe(true)
    const upload = await call(client, 'upload', {
      localPaths: [at('up') + path.sep],
      remoteDir: '/dest'
    })
    expect(upload.isError).not.toBe(true)
  })

  it('rejects invisible formatting characters in a path', async () => {
    // covers: Test-1447
    for (const bad of [`${tmp}${path.sep}a\u202eb`, `${tmp}${path.sep}a\u200bb`]) {
      const result = await call(client, 'local_read_text_file', { path: bad })
      expect(result.isError, JSON.stringify(bad)).toBe(true)
      expect(textOf(result)).toMatch(/absolute local path/)
    }
  })
})

describe('risk of moves and case-only clashes', () => {
  it('rates moving a folder as overwrite and moving a file as write', async () => {
    // covers: Test-1448
    await put(at('d', 'f'), 'f')
    await put(at('file.txt'), 'f')
    expect(await classifyToolCall('local_rename', { from: at('d'), to: at('d2') }, h.deps)).toBe(
      'overwrite'
    )
    expect(
      await classifyToolCall('local_rename', { from: at('file.txt'), to: at('f2.txt') }, h.deps)
    ).toBe('write')
  })

  it('rates an upload that differs from a remote name only in letter case as overwrite', async () => {
    // covers: Test-1448
    h.remote.addDir('/dest').addFile('/dest/report.txt')
    await put(at('REPORT.TXT'), 'r')
    await put(at('other.txt'), 'o')
    const upload = (name: string): Promise<string> =>
      classifyToolCall('upload', { localPaths: [at(name)], remoteDir: '/dest' }, h.deps)
    expect(await upload('REPORT.TXT')).toBe('overwrite')
    expect(await upload('other.txt')).toBe('upload')
  })

  it('rates a server copy that differs only in letter case as overwrite', async () => {
    // covers: Test-1448
    const other = connKey('b.local', 21, 'me')
    const b = h.connections.add(other)
    b.addDir('/dst').addFile('/dst/report.txt')
    h.remote.addDir('/src').addFile('/src/REPORT.TXT').addFile('/src/new.txt')
    const copy = (name: string): Promise<string> =>
      classifyToolCall(
        'copy_between_servers',
        {
          remotePaths: [`/src/${name}`],
          sourceServer: h.remote.getConnKey(),
          destDir: '/dst',
          server: other
        },
        h.deps
      )
    expect(await copy('REPORT.TXT')).toBe('overwrite')
    expect(await copy('new.txt')).toBe('upload')
  })
})

describe('round 3: aliases, planned destinations, links and write roots', () => {
  it.runIf(process.platform === 'darwin')(
    'refuses the /.nofollow, /.resolve and /.vol spellings of a protected path',
    async () => {
      // covers: Test-1450
      await put(inHome('.ssh', 'id'), 'secret')
      for (const prefix of ['/.nofollow', '/.resolve']) {
        const spelled = `${prefix}${inHome('.ssh', 'id')}`
        forbidden(await call(client, 'local_read_text_file', { path: spelled }))
        forbidden(
          await call(client, 'local_list_directory', { path: `${prefix}${inHome('.ssh')}` })
        )
        forbidden(await call(client, 'local_copy', { from: spelled, to: at('stolen') }))
      }
      expect(await exists(at('stolen'))).toBe(false)
    }
  )

  it('refuses a download whose planned destination is inside a .git folder, before anything is queued', async () => {
    // covers: Test-1451
    h.remote
      .addDir('/p')
      .addDir('/p/.git')
      .addDir('/p/.git/hooks')
      .addFile('/p/.git/hooks/pre-commit', 3)
    forbidden(await call(client, 'download', { remotePaths: ['/p'], localDir: at() }))
    expect(h.queue.enqueueBatch).not.toHaveBeenCalled()
    expect(await exists(at('p'))).toBe(false)

    h.remote.addDir('/q').addFile('/q/a.txt', 3)
    const ok = await call(client, 'download', { remotePaths: ['/q'], localDir: at() })
    expect(ok.isError, textOf(ok)).toBeFalsy()
  })

  it('refuses a link as a top-level source and skips links inside a folder', async () => {
    // covers: Test-1452
    await put(inHome('.ssh', 'id'), 'secret')
    await put(at('proj', 'a.txt'), 'a')
    await fs.symlink(inHome('.ssh'), at('proj', 'link'))
    await fs.symlink(inHome('.ssh'), at('top'))
    h.remote.addDir('/dest')

    forbidden(await call(client, 'upload', { localPaths: [at('top')], remoteDir: '/dest' }))
    forbidden(await call(client, 'local_copy', { from: at('top'), to: at('copy-top') }))

    const up = dataOf<{ files: number; skipped: Array<{ path: string; reason: string }> }>(
      await call(client, 'upload', { localPaths: [at('proj')], remoteDir: '/dest' })
    )
    expect(up.files).toBe(1)
    // 폴더 링크는 따라가지 않으므로 아래 파일이 올라가지 않는다
    expect(
      h.queue.enqueueBatch.mock.calls
        .flatMap(([, items]) => items)
        .map((i: { localPath: string }) => i.localPath)
    ).toEqual([at('proj', 'a.txt')])

    const copied = dataOf<{ skipped: Array<{ path: string; reason: string }> }>(
      await call(client, 'local_copy', { from: at('proj'), to: at('proj-copy') })
    )
    expect(copied.skipped).toEqual([expect.objectContaining({ reason: 'symlink' })])
    expect(await exists(at('proj-copy', 'link'))).toBe(false)
    expect(await exists(at('proj-copy', 'a.txt'))).toBe(true)
  })

  it('changes nothing outside the allowed folders and follows the folder open in the app', async () => {
    // covers: Test-1453
    const outside = inHome('opened-in-tab')
    await put(path.join(outside, 'a.txt'), 'a')
    await put(at('mine.txt'), 'm')

    forbidden(await call(client, 'local_delete', { paths: [path.join(outside, 'a.txt')] }))
    forbidden(await call(client, 'local_create_directory', { path: path.join(outside, 'new') }))
    forbidden(
      await call(client, 'local_rename', { from: at('mine.txt'), to: path.join(outside, 'm') })
    )
    forbidden(
      await call(client, 'local_copy', { from: at('mine.txt'), to: path.join(outside, 'm') })
    )
    forbidden(await call(client, 'local_delete', { paths: [work] }))
    expect(await exists(path.join(outside, 'a.txt'))).toBe(true)
    // 읽기는 구역만 거절한다
    const listed = await call(client, 'local_list_directory', { path: outside })
    expect(listed.isError, textOf(listed)).toBeFalsy()

    const store = createUiContextStore(() => true)
    store.set({
      active: { kind: 'local', path: outside },
      selection: [],
      tabs: [{ kind: 'local', path: outside }]
    })
    const open = createHarness({
      audience: 'builtin',
      localFs: new LocalFileSystem(),
      uiContext: store
    })
    const openClient = await connectClient(open.deps)
    const done = await call(openClient, 'local_delete', { paths: [path.join(outside, 'a.txt')] })
    expect(done.isError, textOf(done)).toBeFalsy()
    await openClient.close()
    open.db.close()
  })

  it('writes nowhere when no folder is allowed, and drops the home folder and its parents as roots', async () => {
    // covers: Test-1453
    for (const roots of [[], [home], [path.dirname(home)], [path.parse(home).root]]) {
      const guarded = createHarness({
        audience: 'builtin',
        localFs: new LocalFileSystem(),
        allowedRoots: () => roots
      })
      const guardedClient = await connectClient(guarded.deps)
      forbidden(await call(guardedClient, 'local_create_directory', { path: inHome('docs') }))
      await guardedClient.close()
      guarded.db.close()
    }
    expect(await exists(inHome('docs'))).toBe(false)
  })

  it('refuses secret names on explicit reads, moves and copies, and prunes secret-named folders', async () => {
    // covers: Test-1454
    await put(at('.env'), 'k=v')
    await put(at('.env-backup', 'notes.txt'), 'n')
    await put(at('src', 'a.txt'), 'a')
    forbidden(await call(client, 'local_read_text_file', { path: at('.env') }))
    forbidden(await call(client, 'local_rename', { from: at('.env'), to: at('visible.txt') }))
    forbidden(await call(client, 'local_copy', { from: at('.env-backup'), to: at('x') }))

    await put(at('src', '.env-old', 'k.txt'), 'k')
    const copied = dataOf<{ skipped: Array<{ path: string }> }>(
      await call(client, 'local_copy', { from: at('src'), to: at('src-copy') })
    )
    expect(await exists(at('src-copy', '.env-old'))).toBe(false)
    expect(copied.skipped.map((x) => path.basename(x.path))).toEqual(['.env-old'])
    expect(await exists(at('.env'))).toBe(true)
  })

  it('treats .git as a protected place for writes only', async () => {
    // covers: Test-1455
    await put(at('repo', '.git', 'config'), 'c')
    await put(at('repo', '.git', 'hooks', 'pre-commit'), 'h')
    forbidden(await call(client, 'local_delete', { paths: [at('repo', '.git', 'config')] }))
    forbidden(await call(client, 'local_create_directory', { path: at('repo', '.git', 'x') }))
    forbidden(await call(client, 'local_rename', { from: at('repo', '.git'), to: at('moved') }))
    await put(at('repo', '.git', 'HEAD'), 'ref: refs/heads/main')
    const read = await call(client, 'local_read_text_file', { path: at('repo', '.git', 'HEAD') })
    expect(read.isError, textOf(read)).toBeFalsy()
  })

  it('checks local paths before touching the disk when it rates a call', async () => {
    // covers: Test-1456
    await put(inHome('.ssh', 'id'), 'secret')
    for (const [name, args] of [
      ['local_delete', { paths: [inHome('.ssh')] }],
      ['local_copy', { from: inHome('.ssh'), to: at('x') }],
      ['upload', { localPaths: [inHome('.ssh')], remoteDir: '/' }]
    ] as const) {
      await expect(classifyToolCall(name, args, h.deps), name).rejects.toMatchObject({
        code: expect.stringMatching(/^(FORBIDDEN|INVALID_PATH)$/)
      })
    }
  })

  it('does not rate a call lower when the listing of the receiving folder fails for another reason than a missing folder', async () => {
    // covers: Test-1457
    await put(at('proj', 'a.txt'), 'a')
    h.remote.addDir('/d')
    const rate = (): Promise<string> =>
      classifyToolCall('upload', { localPaths: [at('proj')], remoteDir: '/d' }, h.deps)
    expect(await rate()).toBe('upload')
    // 올릴 폴더 `proj`의 목록만 실패한다: 계획은 `/d`만 읽고, 충돌 확인이 `/d/proj`를 읽다 실패한다
    const list = h.remote.list.getMockImplementation()!
    h.remote.list.mockImplementation(async (dir: string) => {
      if (dir === '/d/proj') throw new Error('ECONNRESET')
      return list(dir)
    })
    await expect(rate()).rejects.toThrow('ECONNRESET')
    // 폴더가 있는데 목록이 550(권한 거부)이면 낮은 단계로 물러서지 않는다
    h.remote.list.mockImplementation(list)
    h.remote.addDir('/d/proj')
    h.remote.list.mockImplementation(async (dir: string) => {
      if (dir === '/d/proj') throw Object.assign(new Error('550 denied'), { code: 550 })
      return list(dir)
    })
    await expect(rate()).rejects.toThrow('550 denied')
  })

  it('does not retry a failed job whose local path the policy refuses', async () => {
    // covers: Test-1458
    const bad = h.queue.add({
      status: 'failed',
      direction: 'upload',
      localPath: inHome('.ssh', 'id')
    })
    const fine = h.queue.add({ status: 'failed', direction: 'upload', localPath: at('a.txt') })
    const result = dataOf<{ retried: string[]; skipped: Array<{ id: string; reason: string }> }>(
      await call(client, 'retry_jobs', { ids: [bad.id, fine.id] })
    )
    expect(result.retried).toEqual([fine.id])
    expect(result.skipped).toEqual([expect.objectContaining({ id: bad.id })])
    expect(h.hub.retry).toHaveBeenCalledWith([fine.id])
  })

  it('accepts joiner characters in names but refuses direction overrides', async () => {
    // covers: Test-1459
    const persian = at('می\u200Cخواهم.txt')
    const family = at('👨\u200D👩\u200D👧.txt')
    await put(persian)
    await put(family)
    const listed = dataOf<{ entries: Array<{ name: string }> }>(
      await call(client, 'local_list_directory', { path: work })
    )
    expect(listed.entries.map((e) => e.name).sort()).toEqual(
      [path.basename(persian), path.basename(family)].sort()
    )
    // 이름을 인자로 받는 도구도 받아들인다(예전에는 서식 문자를 모두 거절했다)
    for (const name of [persian, family]) {
      const read = await call(client, 'local_read_text_file', { path: name })
      expect(read.isError, textOf(read)).toBeFalsy()
    }
    const spoof = await call(client, 'local_read_text_file', { path: at('a\u202Etxt.exe') })
    expect(spoof.isError).toBe(true)
    expect(textOf(spoof)).toMatch(/invalid|validation/i)
  })

  it.runIf(process.platform === 'darwin')(
    'treats the dot folders of other users like the own home',
    async () => {
      // covers: Test-1460
      forbidden(await call(client, 'local_list_directory', { path: '/Users/someone-else/.ssh' }))
      forbidden(
        await call(client, 'local_list_directory', {
          path: '/Users/someone-else/Library/Keychains'
        })
      )
    }
  )
})

describe('round 5: secrets, links, read roots and tab roots', () => {
  const asBuiltin = async (
    overrides: Parameters<typeof createHarness>[0]
  ): Promise<{ client: Client; close: () => Promise<void> }> => {
    const extra = createHarness({
      audience: 'builtin',
      localFs: new LocalFileSystem(),
      ...overrides
    })
    const extraClient = await connectClient(extra.deps)
    return {
      client: extraClient,
      close: async () => {
        await extraClient.close()
        extra.db.close()
      }
    }
  }

  it('refuses credential files by name, the on-disk spelling and every folder of the path', async () => {
    // covers: Test-1461
    const names = [
      '.npmrc',
      '.netrc',
      '.pypirc',
      '.pgpass',
      'a.pfx',
      'b.ppk',
      'c.kdbx',
      'd.tfstate'
    ]
    for (const name of names) {
      await put(at(name), 'secret')
      forbidden(await call(client, 'local_read_text_file', { path: at(name) }))
    }
    await put(at('repo', '.git', 'config'), 'url = https://user:token@host/x.git')
    await put(at('repo', '.docker', 'config.json'), '{"auths":{}}')
    forbidden(await call(client, 'local_read_text_file', { path: at('repo', '.git', 'config') }))
    forbidden(
      await call(client, 'local_read_text_file', { path: at('repo', '.docker', 'config.json') })
    )
    // 폴더 이름이 비밀 이름이면 그 안의 평범한 이름도 거절한다
    await put(at('.env-backup', 'token.txt'), 'secret')
    forbidden(await call(client, 'local_read_text_file', { path: at('.env-backup', 'token.txt') }))
    forbidden(
      await call(client, 'local_copy', { from: at('.env-backup', 'token.txt'), to: at('x') })
    )
    forbidden(
      await call(client, 'local_rename', { from: at('.env-backup', 'token.txt'), to: at('y') })
    )
    // 켈빈 기호(U+212A)는 소문자로 k라서, 대소문자를 가리는 디스크에서는 `.key`와 같은 이름이다
    await put(at('cert.Key'), 'secret')
    forbidden(await call(client, 'local_read_text_file', { path: at('cert.Key') }))
    expect(await exists(at('x'))).toBe(false)
    expect(await exists(at('y'))).toBe(false)
  })

  it('reads only inside the allowed folders and refuses temp and backup places on macOS', async () => {
    // covers: Test-1461
    const outside = path.join(tmp, 'outside')
    await put(path.join(outside, 'a.txt'), 'a')
    await put(at('in.txt'), 'in')
    const text = forbidden(
      await call(client, 'local_read_text_file', { path: path.join(outside, 'a.txt') })
    )
    expect(text).toMatch(/outside the folders/)
    expect(textOf(await call(client, 'local_read_text_file', { path: at('in.txt') }))).toContain(
      'in'
    )
    // 목록은 구역만 거절한다
    const listed = await call(client, 'local_list_directory', { path: outside })
    expect(listed.isError, textOf(listed)).toBeFalsy()
    if (process.platform === 'darwin') {
      forbidden(await call(client, 'local_read_text_file', { path: '/private/tmp/x.txt' }))
      forbidden(await call(client, 'local_list_directory', { path: '/tmp' }))
      forbidden(
        await call(client, 'local_list_directory', {
          path: '/Volumes/Backup/Backups.backupdb/mac/Latest'
        })
      )
    }
  })

  it('answers FORBIDDEN, not a link-loop error, for a looping link inside a protected folder', async () => {
    // covers: Test-1462
    await fs.mkdir(inHome('.ssh'), { recursive: true })
    await fs.symlink(inHome('.ssh', 'loop'), inHome('.ssh', 'loop'))
    const text = forbidden(
      await call(client, 'local_read_text_file', { path: inHome('.ssh', 'loop') })
    )
    expect(text).not.toMatch(/ELOOP/)
  })

  it('writes a download only through real folders: no planned path leaves the folder through a link', async () => {
    // covers: Test-1463
    await put(inHome('.ssh', 'old'), 'x')
    await fs.mkdir(at('proj'), { recursive: true })
    await fs.symlink(inHome('.ssh'), at('proj', 'sub'))
    h.remote
      .addDir('/r')
      .addDir('/r/sub')
      .addFile('/r/sub/authorized_keys', 3)
      .addFile('/r/ok.txt', 3)
    const done = dataOf<{ skipped: Array<{ path: string; reason: string }> }>(
      await call(client, 'download', { remotePaths: ['/r/sub', '/r/ok.txt'], localDir: at('proj') })
    )
    const queued = h.queue.enqueueBatch.mock.calls
      .flatMap(([, items]) => items)
      .map((i: { localPath: string }) => i.localPath)
    expect(queued).toEqual([at('proj', 'ok.txt')])
    expect(done.skipped).toEqual([expect.objectContaining({ path: '/r/sub' })])
    expect(await exists(inHome('.ssh', 'authorized_keys'))).toBe(false)
  })

  it('refuses a download into a folder outside the allowed folders that is not a protected zone', async () => {
    // covers: Test-1463
    const outside = path.join(tmp, 'outside')
    await fs.mkdir(outside)
    h.remote.addDir('/r').addFile('/r/a.txt', 3)
    const text = forbidden(
      await call(client, 'download', { remotePaths: ['/r'], localDir: outside })
    )
    expect(text).toMatch(/outside the folders/)
    expect(h.queue.enqueueBatch).not.toHaveBeenCalled()
    // 받을 것이 하나도 없어도(모두 이미 있어 건너뜀) 받을 폴더 자체를 먼저 거절한다
    await put(path.join(outside, 'a.txt'), 'old')
    forbidden(await call(client, 'download', { remotePaths: ['/r/a.txt'], localDir: outside }))
  })

  // Windows는 드라이브가 여러 개라 홈 밖의 탭 폴더도 받는다(`onUserVolume`)
  it.skipIf(process.platform === 'win32')(
    'only takes a tab folder under the home folder as a place to change',
    async () => {
      // covers: Test-1464
      const elsewhere = path.join(tmp, 'elsewhere')
      await put(path.join(elsewhere, 'a.txt'), 'a')
      const store = createUiContextStore(() => true)
      store.set({
        active: { kind: 'local', path: elsewhere },
        selection: [],
        tabs: [{ kind: 'local', path: elsewhere }]
      })
      const tab = await asBuiltin({ uiContext: store })
      forbidden(await call(tab.client, 'local_delete', { paths: [path.join(elsewhere, 'a.txt')] }))
      expect(await exists(path.join(elsewhere, 'a.txt'))).toBe(true)
      await tab.close()
    }
  )

  it('refuses links as rename sources', async () => {
    // covers: Test-1464
    await put(at('real.txt'), 'r')
    await fs.symlink(at('real.txt'), at('lnk'))
    forbidden(await call(client, 'local_rename', { from: at('lnk'), to: at('moved') }))
    expect(await exists(at('moved'))).toBe(false)
    expect(await exists(at('lnk'))).toBe(true)
  })

  it('does not make the active tab alone a place to change: only the verified tab list counts', async () => {
    // covers: Test-1585
    const elsewhere = inHome('active-only')
    await put(path.join(elsewhere, 'a.txt'), 'a')
    const store = createUiContextStore(() => true)
    store.set({ active: { kind: 'local', path: elsewhere }, selection: [], tabs: [] })
    const tab = await asBuiltin({ uiContext: store })
    forbidden(await call(tab.client, 'local_delete', { paths: [path.join(elsewhere, 'a.txt')] }))
    await tab.close()

    // 목록으로 연 적이 없는 폴더는 탭에 적혀 있어도 허용 폴더가 아니다
    const unlisted = createUiContextStore(() => false)
    unlisted.set({
      active: { kind: 'local', path: elsewhere },
      selection: [],
      tabs: [{ kind: 'local', path: elsewhere }]
    })
    const closed = await asBuiltin({ uiContext: unlisted })
    forbidden(await call(closed.client, 'local_delete', { paths: [path.join(elsewhere, 'a.txt')] }))
    expect(await exists(path.join(elsewhere, 'a.txt'))).toBe(true)
    await closed.close()
  })

  it('rates a name that differs from a remote one only in letter case or Unicode form as overwrite', async () => {
    // covers: Test-1465
    h.remote.addDir('/dest').addFile('/dest/Éclair.txt'.normalize('NFD'))
    await put(at('éCLAIR.txt'.normalize('NFC')), 'e')
    expect(
      await classifyToolCall(
        'upload',
        { localPaths: [at('éCLAIR.txt'.normalize('NFC'))], remoteDir: '/dest' },
        h.deps
      )
    ).toBe('overwrite')
  })

  it('refuses a file in a secret-named folder when named directly and skips the folder in an upload', async () => {
    // covers: Test-1461
    h.remote.addDir('/dest')
    await put(at('proj', '.env-backup', 'notes.txt'), 'n')
    await put(at('proj', 'a.txt'), 'a')
    forbidden(
      await call(client, 'upload', {
        localPaths: [at('proj', '.env-backup', 'notes.txt')],
        remoteDir: '/dest'
      })
    )
    const result = dataOf<{ files: number; skipped: Array<{ path: string }> }>(
      await call(client, 'upload', { localPaths: [at('proj')], remoteDir: '/dest' })
    )
    expect(result.files).toBe(1)
    expect(result.skipped.map((s) => path.basename(s.path))).toEqual(['notes.txt'])
  })

  it('refuses a link as the source of a copy or a read, apart from the secret rule', async () => {
    // covers: Test-1452
    await put(at('real.txt'), 'r')
    await fs.symlink(at('real.txt'), at('notes.txt'))
    forbidden(await call(client, 'local_copy', { from: at('notes.txt'), to: at('dup.txt') }))
    forbidden(await call(client, 'local_read_text_file', { path: at('notes.txt') }))
    expect(await exists(at('dup.txt'))).toBe(false)
  })

  it('rates an upload into new nested folders without listing folders that do not exist yet', async () => {
    // covers: Test-1466
    await put(at('proj', 'a.txt'), 'a')
    await put(at('proj', 'src', 'b.txt'), 'b')
    h.remote.addDir('/d')
    expect(
      await classifyToolCall('upload', { localPaths: [at('proj')], remoteDir: '/d' }, h.deps)
    ).toBe('upload')
  })

  it('does not take a folder for missing when only its second listing is refused and the parent shows it', async () => {
    // covers: Test-1466
    await put(at('proj', 'a.txt'), 'a')
    h.remote.addDir('/d').addDir('/d/proj')
    const list = h.remote.list.getMockImplementation()!
    // 계획이 `/d/proj`를 한 번 읽고, 충돌 확인이 두 번째로 읽을 때만 550(권한 거부)이다
    let reads = 0
    h.remote.list.mockImplementation(async (dir: string) => {
      if (dir === '/d/proj' && ++reads > 1) {
        throw Object.assign(new Error('550 denied'), { code: 550 })
      }
      return list(dir)
    })
    await expect(
      classifyToolCall('upload', { localPaths: [at('proj')], remoteDir: '/d' }, h.deps)
    ).rejects.toThrow('550 denied')
    expect(reads).toBe(2)
  })

  it('reads the folder that differs from a refused one only in letter case, and rates by what it holds', async () => {
    // covers: Test-1466
    await put(at('proj', 'a.txt'), 'a')
    h.remote.addDir('/d').addDir('/d/Proj')
    const list = h.remote.list.getMockImplementation()!
    // 대소문자를 가리는 서버: `/d/proj`는 없어서 목록이 550이고, 부모 목록에는 `Proj`만 있다
    h.remote.list.mockImplementation(async (dir: string) => {
      if (dir === '/d/proj') throw Object.assign(new Error('550 no such dir'), { code: 550 })
      return list(dir)
    })
    const args = { localPaths: [at('proj')], remoteDir: '/d' }
    expect(await classifyToolCall('upload', args, h.deps)).toBe('upload')
    // 대소문자를 가리지 않는 서버였다면 같은 폴더이므로, 안에 같은 이름이 있으면 덮어쓰기다
    h.remote.addFile('/d/Proj/A.TXT', 1)
    expect(await classifyToolCall('upload', args, h.deps)).toBe('overwrite')
  })

  it('throws when the letter-case variant of a refused folder cannot be read either', async () => {
    // covers: Test-1466
    await put(at('proj', 'a.txt'), 'a')
    h.remote.addDir('/d').addDir('/d/Proj')
    const list = h.remote.list.getMockImplementation()!
    h.remote.list.mockImplementation(async (dir: string) => {
      if (dir === '/d/proj' || dir === '/d/Proj') {
        throw Object.assign(new Error('550 denied'), { code: 550 })
      }
      return list(dir)
    })
    await expect(
      classifyToolCall('upload', { localPaths: [at('proj')], remoteDir: '/d' }, h.deps)
    ).rejects.toThrow('550')
  })

  it('does not list every missing ancestor again for each file of a new folder tree', async () => {
    // covers: Test-1472
    for (let i = 0; i < 20; i++) await put(at('proj', `l${i}`, 'b', 'c', 'd', 'f.txt'), 'f')
    h.remote.addDir('/d')
    h.remote.list.mockClear()
    expect(
      await classifyToolCall('upload', { localPaths: [at('proj')], remoteDir: '/d' }, h.deps)
    ).toBe('upload')
    const listed = h.remote.list.mock.calls.map(([dir]) => dir as string)
    expect(listed.filter((dir) => dir.startsWith('/d/proj')).length).toBeLessThan(50)
  })

  it('rates two planned files that differ only in letter case as an overwrite', async () => {
    // covers: Test-1473
    await put(at('x', 'Report.txt'), '1')
    await put(at('y', 'report.txt'), '2')
    h.remote.addDir('/d')
    expect(
      await classifyToolCall(
        'upload',
        { localPaths: [at('x', 'Report.txt'), at('y', 'report.txt')], remoteDir: '/d' },
        h.deps
      )
    ).toBe('overwrite')
  })

  it('refuses to rename or delete a folder whose name makes what is inside it secret', async () => {
    // covers: Test-1471
    for (const dir of ['.aws', '.docker', '.kube', '.ssh', '.git']) {
      await put(at('proj', dir, 'x.txt'), 'x')
      forbidden(
        await call(client, 'local_rename', { from: at('proj', dir), to: at('proj', 'plain') })
      )
      forbidden(await call(client, 'local_delete', { paths: [at('proj', dir)] }))
      expect(await exists(at('proj', dir, 'x.txt')), dir).toBe(true)
    }
    expect(await exists(at('proj', 'plain'))).toBe(false)
  })

  it('keeps a credential file where the pair rule can see it', async () => {
    // covers: Test-1471
    await put(at('proj', '.aws', 'credentials'), 'key')
    forbidden(
      await call(client, 'local_rename', { from: at('proj', '.aws'), to: at('proj', 'aws_x') })
    )
    forbidden(
      await call(client, 'local_read_text_file', { path: at('proj', '.aws', 'credentials') })
    )
    expect(await exists(at('proj', 'aws_x'))).toBe(false)
  })

  it('treats everything under a credentials folder and every git config as secret', async () => {
    // covers: Test-1478
    const secret = [
      ['.aws', 'config'],
      ['.ssh', 'known_hosts'],
      ['.kube', 'cache', 'tok'],
      ['.docker', 'contexts', 'x', 'm.json'],
      ['.azure', 'accessTokens.json'],
      ['.gnupg', 'pubring.kbx'],
      ['repo', '.git', 'modules', 'sub', 'config'],
      ['repo', '.git', 'worktrees', 'w', 'config.worktree'],
      ['bare.git', 'config'],
      ['bare.git', 'credentials']
    ]
    for (const parts of secret) {
      await put(at('proj', ...parts), 'token')
      forbidden(await call(client, 'local_read_text_file', { path: at('proj', ...parts) }))
      forbidden(await call(client, 'local_copy', { from: at('proj', ...parts), to: at('x') }))
    }
    // 베어 저장소를 통째로 복사해도 설정 파일은 따라가지 않아, 복사본에서 읽어 낼 수 없다
    await call(client, 'local_copy', { from: at('proj', 'bare.git'), to: at('cp2') })
    expect(await exists(at('cp2', 'config'))).toBe(false)
    expect(await exists(at('cp2', 'credentials'))).toBe(false)
    // 베어 저장소 폴더도 이름을 바꿔 쌍 규칙을 피하지 못한다
    forbidden(
      await call(client, 'local_rename', { from: at('proj', 'bare.git'), to: at('proj', 'bare') })
    )
    expect(await exists(at('proj', 'bare', 'config'))).toBe(false)
  })

  it('does not block names that only look like a credentials folder or a git folder', async () => {
    // covers: Test-1478
    const fine = [
      ['.aws-docs', 'readme.md'],
      ['my.github.io', 'index.html'],
      ['.github', 'config'],
      ['.github', 'credentials'],
      ['repo', '.gitignore'],
      ['notes.gitx', 'config']
    ]
    for (const parts of fine) {
      await put(at('ok', ...parts), 'fine')
      const read = await call(client, 'local_read_text_file', { path: at('ok', ...parts) })
      expect(read.isError, parts.join('/') + ': ' + textOf(read)).toBeFalsy()
    }
  })

  it('refuses more credential file names', async () => {
    // covers: Test-1479
    const secret = [
      ['.vault-token'],
      ['.dockercfg'],
      ['.s3cfg'],
      ['.boto'],
      ['.cargo', 'credentials.toml'],
      ['.config', 'gh', 'hosts.yml'],
      ['wp-config.php'],
      ['release.keystore'],
      ['_netrc'],
      ['application_default_credentials.json']
    ]
    for (const parts of secret) {
      await put(at('proj', ...parts), 'token')
      forbidden(await call(client, 'local_read_text_file', { path: at('proj', ...parts) }))
    }
    // 이름이 비슷한 평범한 파일은 읽는다
    for (const parts of [['hosts.yml'], ['wp-config.sample.php'], ['credentials.md']]) {
      await put(at('proj', ...parts), 'fine')
      const read = await call(client, 'local_read_text_file', { path: at('proj', ...parts) })
      expect(read.isError, parts.join('/') + ': ' + textOf(read)).toBeFalsy()
    }
  })

  it('folds the capital sharp s like the other spellings and still lets ordinary names through', async () => {
    // covers: Test-1474
    expect(foldName('.pgpa\u1E9E')).toBe(foldName('.pgpass'))
    expect(foldName('Stra\u00DFe')).toBe(foldName('STRASSE'))
    await put(at('Stra\u00DFe.txt'), 'ok')
    const read = await call(client, 'local_read_text_file', { path: at('Stra\u00DFe.txt') })
    expect(read.isError, textOf(read)).toBeFalsy()
  })

  it('keeps a long Hangul name on Windows, where the limit counts UTF-16 units, but not elsewhere', async () => {
    // covers: Test-1475
    const name = `${'\uD55C'.repeat(100)}.txt`
    h.remote.addDir('/r').addFile(`/r/${name}`, 3)
    const queued = (): string[] =>
      h.queue.enqueueBatch.mock.calls
        .flatMap(([, items]) => items)
        .map((i: { localPath: string }) => path.basename(i.localPath))
    h.queue.enqueueBatch.mockClear()
    await download({ ...h.deps, platform: 'win32' }, [`/r/${name}`], at('out-win'))
    expect(queued()).toEqual([name])
    h.queue.enqueueBatch.mockClear()
    await download({ ...h.deps, platform: 'linux' }, [`/r/${name}`], at('out-linux'))
    expect(queued()).toEqual([])
  })

  it('refuses to copy a file or folder that lies outside the folders it may read', async () => {
    // covers: Test-1467
    const outside = path.join(tmp, 'outside')
    await put(path.join(outside, 'app', 'data.json'), '{"token":"X"}')
    await put(at('ok.txt'), 'ok')
    for (const from of [path.join(outside, 'app', 'data.json'), path.join(outside, 'app')]) {
      const text = forbidden(await call(client, 'local_copy', { from, to: at('copy') }))
      expect(text).toMatch(/outside the folders/)
      await expect(
        classifyToolCall('local_copy', { from, to: at('copy') }, h.deps)
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    }
    expect(await exists(at('copy'))).toBe(false)
    const fine = await call(client, 'local_copy', { from: at('ok.txt'), to: at('ok2.txt') })
    expect(fine.isError, textOf(fine)).toBeFalsy()
  })

  it('refuses a read from outside the allowed folders at the rating step', async () => {
    // covers: Test-1467
    const outside = path.join(tmp, 'outside')
    await put(path.join(outside, 'a.txt'), 'a')
    await expect(
      classifyToolCall('local_read_text_file', { path: path.join(outside, 'a.txt') }, h.deps)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('treats the long s and the Kelvin sign like the letters they fold to in secret names', async () => {
    // covers: Test-1468
    for (const name of ['terraform.tf\u017Ftate', '.zsh_hi\u017Ftory', 'CERT.\u212Aey']) {
      forbidden(await call(client, 'local_rename', { from: at(name), to: at('x') }))
      forbidden(await call(client, 'local_delete', { paths: [at(name)] }))
      forbidden(await call(client, 'local_copy', { from: at(name), to: at('x') }))
    }
  })

  it.skipIf(!LONG_S_FOLDS)(
    'refuses the on-disk spelling of a secret name reached through another spelling',
    async () => {
      // covers: Test-1468
      await put(at('terraform.tfstate'), 'STATE')
      forbidden(
        await call(client, 'local_rename', { from: at('terraform.tf\u017Ftate'), to: at('x.txt') })
      )
      expect(await exists(at('x.txt'))).toBe(false)
    }
  )

  it('reaches a secret-named folder through a link and still refuses what lies inside', async () => {
    // covers: Test-1468
    await put(at('.env-backup', 'token.txt'), 'secret')
    await fs.symlink(at('.env-backup'), at('plain'))
    forbidden(await call(client, 'local_read_text_file', { path: at('plain', 'token.txt') }))
  })

  it('leaves out the config of a .git folder that was named as the upload root, and refuses a .docker folder', async () => {
    // covers: Test-1469
    h.remote.addDir('/dest')
    await put(at('proj', '.git', 'config'), 'url = https://user:token@host/x.git')
    await put(at('proj', '.git', 'HEAD'), 'ref: refs/heads/main')
    await put(at('proj', '.docker', 'config.json'), '{"auths":{}}')
    await put(at('proj', '.docker', 'note.txt'), 'n')
    const result = dataOf<{ files: number; skipped: Array<{ path: string }> }>(
      await call(client, 'upload', { localPaths: [at('proj', '.git')], remoteDir: '/dest' })
    )
    const queued = h.queue.enqueueBatch.mock.calls
      .flatMap(([, items]) => items)
      .map((i: { localPath: string }) => path.basename(i.localPath))
    expect(queued).toEqual(['HEAD'])
    expect(result.skipped.map((s) => path.basename(s.path))).toContain('config')
    // 자격 증명 폴더는 안의 파일 이름과 상관없이 통째로 올릴 수 없다
    h.queue.enqueueBatch.mockClear()
    forbidden(
      await call(client, 'upload', { localPaths: [at('proj', '.docker')], remoteDir: '/dest' })
    )
    expect(h.queue.enqueueBatch).not.toHaveBeenCalled()
  })

  it('treats more credential files as secret by name', async () => {
    // covers: Test-1461
    for (const parts of [
      ['.git-credentials'],
      ['prod.tfvars'],
      ['prod.env'],
      ['.aws', 'credentials'],
      ['.kube', 'config'],
      ['.ssh', 'config'],
      ['credentials.json'],
      ['.htpasswd'],
      ['store.jks'],
      ['key.p8'],
      ['mail.gpg'],
      ['terraform.tfstate.backup'],
      ['.aws', 'cli', 'cache', 'x.json'],
      ['.aws', 'sso', 'cache', 'x.json'],
      ['.git', 'config.worktree'],
      ['.git', 'credentials']
    ]) {
      await put(at(...parts), 'secret')
      forbidden(await call(client, 'local_read_text_file', { path: at(...parts) }))
    }
  })

  it('lists the real temp folder of macOS as a protected zone, not as a missing folder', async () => {
    // covers: Test-1461
    if (process.platform !== 'darwin') return
    expect(textOf(await call(client, 'local_list_directory', { path: '/private/tmp' }))).toMatch(
      /^FORBIDDEN/
    )
  })

  it('does not fail a whole download because one remote folder name is too long for this computer', async () => {
    // covers: Test-1470
    const long = 'a'.repeat(300)
    h.remote
      .addDir('/r')
      .addDir(`/r/${long}`)
      .addFile(`/r/${long}/f.txt`, 3)
      .addFile('/r/ok.txt', 3)
    const result = await call(client, 'download', { remotePaths: ['/r'], localDir: at('out') })
    expect(result.isError, textOf(result)).toBeFalsy()
    const queued = h.queue.enqueueBatch.mock.calls
      .flatMap(([, items]) => items)
      .map((i: { localPath: string }) => path.basename(i.localPath))
    expect(queued).toEqual(['ok.txt'])
    const done = dataOf<{ skipped: Array<{ path: string; reason: string }> }>(result)
    expect(done.skipped).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/too long/) })
    ])
    // covers: Test-1476
    expect((done as unknown as { totalBytes: number }).totalBytes).toBe(3)
  })

  it('refuses to write into a bare repository folder like a .git folder', async () => {
    // covers: Test-1481
    await put(at('repo.git', 'HEAD'), 'ref')
    await put(at('src', 'a.txt'), 'a')
    forbidden(await call(client, 'local_create_directory', { path: at('repo.git', 'hooks') }))
    forbidden(
      await call(client, 'local_copy', { from: at('src', 'a.txt'), to: at('repo.git', 'config') })
    )
    forbidden(
      await call(client, 'local_rename', { from: at('src', 'a.txt'), to: at('repo.git', 'config') })
    )
    forbidden(await call(client, 'local_delete', { paths: [at('repo.git', 'HEAD')] }))
    h.remote.addDir('/r').addFile('/r/a.txt', 3)
    forbidden(await call(client, 'download', { remotePaths: ['/r'], localDir: at('repo.git') }))
    expect(h.queue.enqueueBatch).not.toHaveBeenCalled()
    expect(await exists(at('repo.git', 'config'))).toBe(false)
    // 접미사만 비슷한 이름에는 쓸 수 있다
    for (const name of ['.github', 'my.github.io', 'foo.gitignore', '.gitmodules']) {
      const made = await call(client, 'local_create_directory', { path: at(name, 'sub') })
      expect(made.isError, name + ': ' + textOf(made)).toBeFalsy()
    }
  })

  it('does not copy a folder into a repository folder or a bare repository config', async () => {
    // covers: Test-1481
    await put(at('proj', 'inner.git', 'hooks', 'pre-commit'), 'run')
    await put(at('proj', 'inner.git', 'HEAD'), 'ref')
    await put(at('proj', 'mirror', 'HEAD'), 'ref')
    await fs.mkdir(at('proj', 'mirror', 'objects'))
    await put(at('proj', 'mirror', 'config'), 'token')
    await put(at('proj', 'ok.txt'), 'ok')
    const done = dataOf<{ skipped: Array<{ path: string }> }>(
      await call(client, 'local_copy', { from: at('proj'), to: at('cp') })
    )
    expect(await exists(at('cp', 'ok.txt'))).toBe(true)
    expect(await exists(at('cp', 'inner.git', 'hooks', 'pre-commit'))).toBe(false)
    expect(await exists(at('cp', 'inner.git', 'HEAD'))).toBe(false)
    expect(await exists(at('cp', 'mirror', 'config'))).toBe(false)
    expect(done.skipped.map((x) => path.relative(at('proj'), x.path)).sort()).toEqual([
      'inner.git',
      path.join('mirror', 'config')
    ])
  })

  it('refuses to move a folder out of the rule that protects what is inside it', async () => {
    // covers: Test-1482
    await put(at('repo.git', 'worktrees', 'wt', 'config.worktree'), 'token')
    forbidden(
      await call(client, 'local_rename', { from: at('repo.git', 'worktrees', 'wt'), to: at('wt') })
    )
    await put(at('backup', 'gh', 'hosts.yml'), 'token')
    forbidden(
      await call(client, 'local_rename', { from: at('backup', 'gh'), to: at('backup', 'x') })
    )
    await put(at('deep', 'a', 'b', 'creds', 'x.txt'), 'x')
    await put(at('deep', 'a', 'b', 'id_rsa'), 'key')
    forbidden(
      await call(client, 'local_rename', { from: at('deep', 'a'), to: at('deep', 'moved') })
    )
    expect(await exists(at('wt'))).toBe(false)
    expect(await exists(at('backup', 'x'))).toBe(false)
    expect(await exists(at('deep', 'moved'))).toBe(false)
    // 비밀이 없는 평범한 폴더는 계속 옮긴다
    await put(at('plain', 'a', 'b.txt'), 'b')
    const moved = await call(client, 'local_rename', { from: at('plain'), to: at('plain2') })
    expect(moved.isError, textOf(moved)).toBeFalsy()
    expect(await exists(at('plain2', 'a', 'b.txt'))).toBe(true)
  })

  it('refuses to move a folder that is too big to scan for secrets', async () => {
    // covers: Test-1482
    const names = Array.from({ length: 5001 }, (_, i) => `f${i}.txt`)
    await fs.mkdir(at('big'), { recursive: true })
    await Promise.all(names.map((n) => fs.writeFile(at('big', n), '')))
    forbidden(await call(client, 'local_rename', { from: at('big'), to: at('big2') }))
    expect(await exists(at('big2'))).toBe(false)
  })

  it('treats a config next to HEAD and objects as a bare repository and more tool configs as secret', async () => {
    // covers: Test-1483
    await put(at('mirror', 'HEAD'), 'ref')
    await fs.mkdir(at('mirror', 'objects'))
    await put(at('mirror', 'config'), 'token')
    forbidden(await call(client, 'local_read_text_file', { path: at('mirror', 'config') }))
    // HEAD와 objects가 없는 `config`는 평범한 파일이다
    await put(at('plain', 'config'), 'fine')
    const ok = await call(client, 'local_read_text_file', { path: at('plain', 'config') })
    expect(ok.isError, textOf(ok)).toBeFalsy()
    for (const parts of [['.yarnrc.yml'], ['.terraformrc'], ['.lfsconfig'], ['.hg', 'hgrc']]) {
      await put(at('tools', ...parts), 'token')
      forbidden(await call(client, 'local_read_text_file', { path: at('tools', ...parts) }))
    }
  })

  it('retries a failed server copy even though its local path is empty', async () => {
    // covers: Test-1458
    const relay = h.queue.add({ status: 'failed', direction: 'relay', localPath: '' })
    const result = dataOf<{ retried: string[] }>(
      await call(client, 'retry_jobs', { ids: [relay.id] })
    )
    expect(result.retried).toEqual([relay.id])
  })
})
