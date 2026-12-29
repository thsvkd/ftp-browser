import { escapeUnsafe } from '@shared/escapeUnsafe'

/** 줄바꿈과 탭은 글의 모양이라 남기고, 방향 바꿈 같은 눈속임 문자는 글자로 풀어 쓴다(카드의 경로와 같은 함수). */
export const safe = (text: string): string => text.replace(/[^\n\r\t]+/g, escapeUnsafe)

/**
 * 에이전트 화면의 순수 텍스트 도구. 마크다운을 HTML로 바꾸지 않고 구조로만 나눈다(agent-experience E9). 화면은 이것을
 * React 노드로 그리므로 `dangerouslySetInnerHTML`을 쓰지 않는다. 링크, 이미지, HTML은 글자 그대로 둔다.
 */
export type Inline =
  | { type: 'text' | 'code'; text: string }
  | { type: 'bold' | 'italic' | 'strike'; children: Inline[] }
export type Align = 'left' | 'right' | 'center' | undefined
export type Block =
  | { type: 'text'; text: string }
  | { type: 'heading'; level: number; text: string }
  | { type: 'code'; lang: string; text: string }
  | { type: 'list'; ordered: boolean; start: number; items: Block[][] }
  | { type: 'table'; align: Align[]; head: string[]; rows: string[][] }
  | { type: 'quote'; blocks: Block[] }
  | { type: 'rule' }

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/
const HEADING = /^ {0,3}(#{1,6})\s+(\S.*)$/
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/
const QUOTE = /^ {0,3}> ?/
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+|$)(.*)$/
const DELIMITER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/
/** 인용과 목록이 겹치는 깊이. 넘으면 글자로 둔다: 모델의 글이 재귀로 화면을 멈추지 못하게 한다. */
const MAX_DEPTH = 8

/** 표의 한 줄을 칸으로 나눈다. `\|`는 칸을 나누지 않는 글자다. */
const cells = (line: string): string[] =>
  line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'))

const indentOf = (line: string): number => line.length - line.trimStart().length

function parseLines(lines: string[], depth: number): Block[] {
  const blocks: Block[] = []
  let text: string[] = []
  const flush = (): void => {
    const joined = text.join('\n').trim()
    if (joined) blocks.push({ type: 'text', text: joined })
    text = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = FENCE.exec(line)
    if (fence) {
      flush()
      // 스트리밍 중 닫히지 않은 울타리는 끝까지 코드다
      const close = new RegExp(`^ {0,3}\\${fence[1][0]}{${fence[1].length},}\\s*$`)
      const body: string[] = []
      const indent = indentOf(line)
      while (++i < lines.length && !close.test(lines[i]))
        body.push(lines[i].slice(Math.min(indent, indentOf(lines[i]))))
      blocks.push({ type: 'code', lang: fence[2], text: body.join('\n') })
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      flush()
      blocks.push({
        type: 'heading',
        level: heading[1].length,
        text: heading[2].trimEnd().replace(/ #+$/, '')
      })
      continue
    }
    if (RULE.test(line)) {
      flush()
      blocks.push({ type: 'rule' })
      continue
    }
    const under = lines[i + 1] ?? ''
    if (line.includes('|') && under.length < 1000 && DELIMITER.test(under)) {
      const head = cells(line)
      const align = cells(under).map((c): Align => {
        const [l, r] = [c.startsWith(':'), c.endsWith(':')]
        return l && r ? 'center' : r ? 'right' : l ? 'left' : undefined
      })
      // 칸 수가 다르면 표가 아니다(글 아래의 구분선일 수 있다)
      if (align.length === head.length) {
        flush()
        const rows: string[][] = []
        for (i += 2; i < lines.length && lines[i].includes('|'); i++) {
          const row = cells(lines[i])
          rows.push(head.map((_, c) => row[c] ?? ''))
        }
        i--
        blocks.push({ type: 'table', align, head, rows })
        continue
      }
    }
    if (depth < MAX_DEPTH && QUOTE.test(line)) {
      flush()
      const body: string[] = []
      for (; i < lines.length && QUOTE.test(lines[i]); i++) body.push(lines[i].replace(QUOTE, ''))
      i--
      blocks.push({ type: 'quote', blocks: parseLines(body, depth + 1) })
      continue
    }
    const first = depth < MAX_DEPTH ? ITEM.exec(line) : null
    if (first) {
      flush()
      const ordered = /\d/.test(first[2])
      const indent = first[1].length
      const items: string[][] = []
      for (; i < lines.length; i++) {
        const item = ITEM.exec(lines[i])
        const at = indentOf(lines[i])
        if (item && at <= indent + 1 && !RULE.test(lines[i])) {
          if (/\d/.test(item[2]) !== ordered) break
          items.push([item[4]])
        } else if (lines[i].trim() === '') {
          // 빈 줄 뒤에 들여 쓴 줄이나 다음 항목이 오면 목록이 이어진다
          const next = lines[i + 1]
          if (!next?.trim() || (indentOf(next) <= indent && !ITEM.test(next))) break
          items[items.length - 1].push('')
        } else if (at > indent) {
          items[items.length - 1].push(lines[i].slice(Math.min(at, indent + first[2].length + 1)))
        } else break
      }
      i--
      blocks.push({
        type: 'list',
        ordered,
        start: ordered ? parseInt(first[2], 10) : 1,
        items: items.map((body) => parseLines(body, depth + 1))
      })
      continue
    }
    if (line.trim()) text.push(line)
    else flush()
  }
  flush()
  return blocks
}

export const parseBlocks = (src: string): Block[] => parseLines(src.split(/\r?\n/), 0)

/**
 * 한 줄 안의 꾸밈. 파일 이름과 경로가 망가지지 않게 다음은 글자로 둔다: 낱말 안의 `_`(모든 언어의 글자)와 `*`, 띄어
 * 쓴 `*`, 경로 구분자에 붙은 표시, `*.jpg` 같은 무늬. 길이를 묶고 이어진 역따옴표를 한 덩이로만 읽는 것은, 짝이
 * 없는 표시가 많은 긴 글에서도 시간이 길이에 비례하게 하려는 것이다.
 */
const INLINE = new RegExp(
  [
    '(?<!`)(`+)(?!`)([^\\n]{1,500}?)(?<!`)\\1(?!`)',
    '(?<![/\\\\])\\*\\*(?=[^\\s*])([^\\n]{0,500}?[^\\s])\\*\\*(?![/\\\\])',
    '(?<![\\w*/\\\\])\\*(?=[^\\s*./\\\\])([^*\\n]{0,500}?[^\\s*])\\*(?![\\w*/\\\\])',
    '(?<![\\p{L}\\p{N}_/\\\\])_(?=[^\\s_])([^_\\n]{0,500}?[^\\s_])_(?![\\p{L}\\p{N}_/\\\\]|\\.\\p{L})',
    '~~(?=\\S)([^~\\n]{1,500}?)~~'
  ].join('|'),
  'u'
)

export function parseInline(src: string): Inline[] {
  const out: Inline[] = []
  let rest = src
  for (let m = INLINE.exec(rest); m; m = INLINE.exec(rest)) {
    if (m.index > 0) out.push({ type: 'text', text: rest.slice(0, m.index) })
    const [whole, , code, bold, star, under, strike] = m
    if (code !== undefined) out.push({ type: 'code', text: code.replace(/^ (.+) $/, '$1') })
    else if (bold !== undefined) out.push({ type: 'bold', children: parseInline(bold) })
    else if (strike !== undefined) out.push({ type: 'strike', children: parseInline(strike) })
    else out.push({ type: 'italic', children: parseInline(star ?? under) })
    rest = rest.slice(m.index + whole.length)
  }
  if (rest) out.push({ type: 'text', text: rest })
  return out
}

/** 로그인 CLI의 출력 줄에서 브라우저 주소(http·https만)와 기기 코드를 찾는다. */
export const urlOf = (line: string): string | undefined => /https?:\/\/[^\s<>"'`]+/.exec(line)?.[0]
export const codeOf = (line: string): string | undefined =>
  /\b[A-Z0-9]{4,}-[A-Z0-9]{4,}\b/.exec(line)?.[0]
