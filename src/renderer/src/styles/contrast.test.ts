import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(join(__dirname, 'globals.css'), 'utf8')
const [light, dark] = [css.slice(0, css.indexOf('@media')), css.slice(css.indexOf('@media'))]
const token = (block: string, name: string): string =>
  block.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'))![1]

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

describe('danger colors', () => {
  // covers: Test-1635
  it.each([
    ['light', light],
    ['dark', dark]
  ])('are readable (4.5:1) in the %s theme', (_name, block) => {
    const dg = token(block, 'dg')
    // 위험 색 바탕 위의 글자(선택된 "자동", 대기 개수 배지, 위험 확인 단추)
    expect(contrast(token(block, 'dgx'), dg)).toBeGreaterThanOrEqual(4.5)
    // 위험 색 글자가 올라가는 바탕들
    for (const ground of ['dgw', 'sf', 'sb', 'bg'])
      expect(contrast(dg, token(block, ground)), ground).toBeGreaterThanOrEqual(4.5)
  })

  // covers: Test-1635
  it('is what the badges and the selected mode use, not plain white on the danger color', () => {
    for (const file of [
      'components/agent/AgentPanel.tsx',
      'components/agent/ApprovalCards.tsx',
      'components/layout/RightRail.tsx',
      'components/common/ConfirmDialog.tsx'
    ]) {
      const source = readFileSync(join(__dirname, '..', file), 'utf8')
      expect(source, file).not.toMatch(/bg-\[var\(--dg\)\][^'"`]*text-white/)
      expect(source, file).toContain('bg-[var(--dg)]')
      expect(source, file).toContain('text-[var(--dgx)]')
    }
  })
})
