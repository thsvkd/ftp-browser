import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isWebUrl } from './webUrl'

describe('isWebUrl', () => {
  // covers: Test-1634
  it('accepts http and https and nothing else, whatever the spelling', () => {
    for (const url of [
      'http://example.test/a',
      'https://example.test:8443/a?b=1',
      'HTTPS://EXAMPLE.TEST'
    ])
      expect(isWebUrl(url), url).toBe(true)
    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'java\nscript:alert(1)',
      'ftp://example.test/',
      'smb://host/share',
      'ms-msdt:/id',
      'vscode://file/x',
      '//example.test',
      'example.test',
      '',
      'not a url'
    ])
      expect(isWebUrl(url), url).toBe(false)
  })

  // covers: Test-1634
  it('is what stands between a window.open request and the operating system', () => {
    const source = readFileSync(join(__dirname, '../index.ts'), 'utf8')
    const handler = source.slice(source.indexOf('setWindowOpenHandler'))
    expect(handler.slice(0, handler.indexOf("action: 'deny'"))).toMatch(
      /if \(isWebUrl\(details\.url\)\)\s+shell\.openExternal\(details\.url\)/
    )
  })
})
