import { describe, expect, it } from 'vitest'
import { parseBlocks, parseInline, type Block, type Inline } from './agentText'

/** 꾸밈을 `<b>글</b>` 모양으로 되돌려 읽기 쉽게 비교한다 */
const flat = (parts: Inline[]): string =>
  parts
    .map((p) => {
      if (p.type === 'text') return p.text
      const tag = p.type[0]
      return `<${tag}>${'children' in p ? flat(p.children) : p.text}</${tag}>`
    })
    .join('')
const inline = (src: string): string => flat(parseInline(src))
const text = (t: string): Block => ({ type: 'text', text: t })

describe('parseBlocks', () => {
  it('reads headings, rules, quotes and code with its language', () => {
    // covers: Test-1683
    expect(
      parseBlocks(
        '## About C# ##\none\ntwo\n\n---\n> quoted\n> - a\n\n```ts\nconst a = 1\n\n# no\n```\nend'
      )
    ).toEqual([
      { type: 'heading', level: 2, text: 'About C#' },
      text('one\ntwo'),
      { type: 'rule' },
      {
        type: 'quote',
        blocks: [text('quoted'), { type: 'list', ordered: false, start: 1, items: [[text('a')]] }]
      },
      { type: 'code', lang: 'ts', text: 'const a = 1\n\n# no' },
      text('end')
    ])
    expect(parseBlocks('#tag and -p and 3.5')).toEqual([text('#tag and -p and 3.5')])
  })

  it('reads nested and numbered lists, with text and code inside an item', () => {
    // covers: Test-1683
    const src = [
      '3. first',
      '   more',
      '4. second',
      '   - inner a',
      '     - deep',
      '   - inner b',
      '',
      '   ```sh',
      '   ls',
      '     -la',
      '   ```',
      '',
      '5. third',
      '',
      'after'
    ].join('\n')
    expect(parseBlocks(src)).toEqual([
      {
        type: 'list',
        ordered: true,
        start: 3,
        items: [
          [text('first\nmore')],
          [
            text('second'),
            {
              type: 'list',
              ordered: false,
              start: 1,
              items: [
                [
                  text('inner a'),
                  { type: 'list', ordered: false, start: 1, items: [[text('deep')]] }
                ],
                [text('inner b')]
              ]
            },
            { type: 'code', lang: 'sh', text: 'ls\n  -la' }
          ],
          [text('third')]
        ]
      },
      text('after')
    ])
    // 글머리와 번호가 바뀌면 다른 목록이다
    expect(parseBlocks('- a\n1. b').map((b) => b.type === 'list' && b.ordered)).toEqual([
      false,
      true
    ])
  })

  it('reads tables with alignment, escaped bars and short rows', () => {
    // covers: Test-1683
    const src =
      '| 이름 | 크기 | 비고 |\n|:--|--:|:-:|\n| a\\|b | 1 MB |\n| c | 2 MB | x | extra |\n\nend'
    expect(parseBlocks(src)).toEqual([
      {
        type: 'table',
        align: ['left', 'right', 'center'],
        head: ['이름', '크기', '비고'],
        rows: [
          ['a|b', '1 MB', ''],
          ['c', '2 MB', 'x']
        ]
      },
      text('end')
    ])
  })

  it('does not break on half-received tables and fences', () => {
    // covers: Test-1683
    const src = '| a | b |\n|---|---|\n| 1 | 2 |\n```sh\nrm x\n```'
    for (let i = 0; i <= src.length; i++) expect(() => parseBlocks(src.slice(0, i))).not.toThrow()
    expect(parseBlocks('| a | b |\n|--')).toEqual([text('| a | b |\n|--')])
    expect(parseBlocks('```sh\nrm')).toEqual([{ type: 'code', lang: 'sh', text: 'rm' }])
  })

  it('takes hostile text in a short time and without running out of stack', () => {
    // covers: Test-1683
    const started = performance.now()
    for (const src of [
      '>'.repeat(50_000),
      '- '.repeat(50_000),
      `# ${' '.repeat(100_000)}`,
      `|a\n${' '.repeat(100_000)}`,
      '**a '.repeat(50_000),
      '`'.repeat(100_000),
      `a${'`'.repeat(64_000)}${'x'.repeat(64_000)}`,
      '`a``b'.repeat(20_000),
      '_a *b '.repeat(30_000)
    ])
      for (const b of parseBlocks(src)) if (b.type === 'text') parseInline(b.text)
    expect(performance.now() - started).toBeLessThan(3000)
  })
})

describe('parseInline', () => {
  it.each([
    ['**`a.txt`** is *big* and ~~gone~~', '<b><c>a.txt</c></b> is <i>big</i> and <s>gone</s>'],
    ['**46.5MB**입니다. *강조*는 _그대로_', '<b>46.5MB</b>입니다. <i>강조</i>는 <i>그대로</i>'],
    ['``a ` b``', '<c>a ` b</c>'],
    // 파일 이름과 셈, 무늬는 꾸밈이 아니다
    ['my_file_name.txt and __init__.py', 'my_file_name.txt and __init__.py'],
    ['2 * 3 * 4 and a*b*c', '2 * 3 * 4 and a*b*c'],
    ['*.jpg,*.png', '*.jpg,*.png'],
    ['보고서_최종_수정.pdf', '보고서_최종_수정.pdf'],
    ['отчёт_финал_копия.docx 資料_最新_版.xlsx', 'отчёт_финал_копия.docx 資料_最新_版.xlsx'],
    ['_draft_.txt /_next_/a a\\_b_\\c', '_draft_.txt /_next_/a a\\_b_\\c'],
    ['src/**/*.ts, test/**/*.ts', 'src/**/*.ts, test/**/*.ts'],
    ['/a/*/b/*/c', '/a/*/b/*/c'],
    ['**/photos** 폴더', '<b>/photos</b> 폴더'],
    ['C:\\Users\\.ssh\\_x', 'C:\\Users\\.ssh\\_x'],
    ['[link](http://a.test) ![x](y) <b>', '[link](http://a.test) ![x](y) <b>'],
    ['**open and `open', '**open and `open']
  ])('%s', (src, expected) => {
    // covers: Test-1683
    expect(inline(src)).toBe(expected)
  })
})
