import { describe, expect, it } from 'vitest'
import { win32 } from 'path'
import { locateCli } from './cliLocator'

const mac = (
  files: string[],
  env: Record<string, string> = {}
): Parameters<typeof locateCli>[1] => ({
  platform: 'darwin',
  env: { PATH: '/usr/bin:/bin', ...env },
  home: '/Users/u',
  isFile: (p: string) => files.includes(p)
})

describe('locateCli', () => {
  // covers: Test-1420
  it('returns null when the CLI is nowhere', () => {
    expect(locateCli('claude', mac([]))).toBeNull()
  })

  it('finds the CLI on PATH first', () => {
    expect(locateCli('claude', mac(['/usr/bin/claude', '/Users/u/.local/bin/claude']))).toBe(
      '/usr/bin/claude'
    )
  })

  it('also looks in the folders a GUI app does not get on PATH', () => {
    expect(locateCli('claude', mac(['/Users/u/.local/bin/claude']))).toBe(
      '/Users/u/.local/bin/claude'
    )
    expect(locateCli('codex', mac(['/opt/homebrew/bin/codex']))).toBe('/opt/homebrew/bin/codex')
  })

  it('tries the Windows executable extensions', () => {
    const dir = 'C:\\Users\\u\\.local\\bin'
    const found = locateCli('claude', {
      platform: 'win32',
      env: { PATH: dir },
      home: 'C:\\Users\\u',
      isFile: (p: string) => p === win32.join(dir, 'claude.exe')
    })
    expect(found).toBe(win32.join(dir, 'claude.exe'))
  })

  // covers: Test-1533
  it('skips PATH entries that are not absolute, so a folder next to the app cannot shadow the CLI', () => {
    const files = ['bin/claude', './claude', 'claude']
    expect(locateCli('claude', mac(files, { PATH: '.:bin:/usr/bin' }))).toBeNull()
  })
})
