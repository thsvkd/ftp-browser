import { describe, expect, it } from 'vitest'
import { formatDuration } from './utils'

describe('formatDuration', () => {
  it('uses one decimal under ten seconds, whole seconds under a minute, then minutes', () => {
    // covers: Test-1686
    const of = (ms: number): string => formatDuration(ms, 'en')
    expect([0, 640, 2400, 9940, 9960, 59_400, 59_600, 125_000].map(of)).toEqual([
      '0s',
      '0.6s',
      '2.4s',
      '9.9s',
      '10s',
      '59s',
      '1m 0s',
      '2m 5s'
    ])
    expect(formatDuration(2400, 'ko')).toBe('2.4초')
  })
})
