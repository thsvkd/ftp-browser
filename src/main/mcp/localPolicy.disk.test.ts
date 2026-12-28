import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'

// realpath만 가로챈다: 디스크가 적은 철자와 다른 이름을 돌려주는 경우(Windows의 끝 점·공백, 8.3 이름)를 흉내 낸다
vi.mock('fs/promises', async () => {
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises')
  return { ...actual, realpath: vi.fn(actual.realpath) }
})

import { realpath } from 'fs/promises'
import { localGuard } from './localPolicy'

let tmp: string
let work: string
let savedHome: string | undefined

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'local-disk-')))
  work = path.join(tmp, 'work')
  await fs.mkdir(path.join(tmp, 'fakehome'))
  await fs.mkdir(work)
  savedHome = process.env.HOME
  process.env.HOME = path.join(tmp, 'fakehome')
})

afterEach(async () => {
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  vi.mocked(realpath).mockRestore()
  await fs.rm(tmp, { recursive: true, force: true })
})

describe('the on-disk spelling of the last name of a source', () => {
  it.skipIf(process.platform === 'win32')(
    'is checked for secret names, because the written spelling can differ from what the disk stores',
    async () => {
      // covers: Test-1477
      const written = path.join(work, '.pgpass.')
      await fs.writeFile(written, 'secret')
      const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises')
      vi.mocked(realpath).mockImplementation((async (p: string) =>
        p === written ? path.join(work, '.pgpass') : actual.realpath(p)) as typeof realpath)
      const guard = localGuard([], () => [work])
      await expect(guard.check(written, 'source')).rejects.toMatchObject({ code: 'FORBIDDEN' })
      // 같은 이름이라도 디스크가 다른 철자를 돌려주지 않으면 평범한 이름이다
      vi.mocked(realpath).mockImplementation(actual.realpath as typeof realpath)
      await expect(guard.check(written, 'source')).resolves.toMatchObject({ full: written })
    }
  )
})

describe('the on-disk spelling of a repository folder', () => {
  it.skipIf(process.platform === 'win32')(
    'keeps a bare repository from being renamed under another spelling',
    async () => {
      // covers: Test-1477
      const written = path.join(work, 'bare.git.')
      await fs.mkdir(written)
      const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises')
      vi.mocked(realpath).mockImplementation((async (p: string) =>
        p === written ? path.join(work, 'bare.git') : actual.realpath(p)) as typeof realpath)
      const guard = localGuard([], () => [work])
      await expect(guard.check(written, 'source')).rejects.toMatchObject({ code: 'FORBIDDEN' })
    }
  )
})

describe('network and device paths on Windows', () => {
  it('are refused before any file system call, so no SMB connection or NTLM login can start', async () => {
    // covers: Test-1480
    const guard = localGuard([], () => [work], undefined, 'win32')
    vi.mocked(realpath).mockClear()
    for (const mode of ['plain', 'export', 'read', 'source', 'dest'] as const) {
      for (const p of [
        '\\\\evil\\share\\x',
        '//evil/share/x',
        '\\\\?\\UNC\\evil\\share\\x',
        '\\\\.\\pipe\\x'
      ]) {
        await expect(guard.check(p, mode), `${mode} ${p}`).rejects.toMatchObject({
          code: 'INVALID_PATH'
        })
      }
    }
    expect(realpath).not.toHaveBeenCalled()
  })
})
