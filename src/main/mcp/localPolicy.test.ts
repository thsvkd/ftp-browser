import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'child_process'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import type { Client } from '@modelcontextprotocol/client'

// LocalFileSystem은 getHomePath() 때문에 electron app을 임포트한다
vi.mock('electron', () => ({ app: { getPath: vi.fn(() => os.tmpdir()) } }))

import { LocalFileSystem } from '../local/LocalFileSystem'
import { connKey } from '@shared/connKey'
import { classifyToolCall } from './mcpTools'
import {
  call,
  connectClient,
  createHarness,
  dataOf,
  textOf,
  type Harness
} from './__fixtures__/agentHarness'

// 가짜 홈은 tmp 안이다: 실제 홈과 실제 디스크 위치는 읽거나 지우지 않는다(실제 위치 시험은 stopped로 막는다).
let h: Harness
let client: Client
let tmp: string
let home: string
let appData: string
let savedEnv: Record<string, string | undefined>

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'local-policy-')))
  home = path.join(tmp, 'fakehome')
  appData = path.join(tmp, 'app-data')
  await fs.mkdir(home)
  await fs.mkdir(appData)
  savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = home
  process.env.USERPROFILE = home
  h = createHarness({
    audience: 'builtin',
    localFs: new LocalFileSystem(),
    protectedPaths: [appData]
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

const at = (...parts: string[]): string => path.join(tmp, ...parts)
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
    await put(inHome('Documents', 'ok.txt'), 'fine')
    expect(
      dataOf(await call(client, 'local_read_text_file', { path: inHome('Documents', 'ok.txt') }))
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
    expect(await exists(at('dst', '.git', 'config'))).toBe(true)
    for (const name of SECRET_NAMES) expect(await exists(at('dst', name)), name).toBe(false)
    expect(await exists(at('dst', '.git', 'hooks'))).toBe(false)
    expect(result.skipped.map((s) => path.basename(s.path)).sort()).toEqual(
      [...SECRET_NAMES, 'hooks'].sort()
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

  it('deletes only the outer one when two spellings reach the same folder', async () => {
    // covers: Test-1445
    await put(at('x', 'A', 'b'), 'b')
    // 대소문자를 가리는 디스크에서만 의미가 있다
    if (!(await exists(at('x', 'a')))) return
    const result = await call(client, 'local_delete', { paths: [at('x', 'A'), at('x', 'a', 'b')] })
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
