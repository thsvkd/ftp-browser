/**
 * 에이전트 화면의 순수 텍스트 도구. 마크다운은 HTML로 바꾸지 않는다: 코드 블록, 인라인 코드, 굵게만 알아보고
 * 나머지(이미지, 링크, HTML)는 글자 그대로 둔다. 결과는 React 노드가 되어 `dangerouslySetInnerHTML`을 쓰지 않는다.
 */
export type Block = { type: 'code' | 'text'; text: string }
export type Inline = { type: 'code' | 'bold' | 'text'; text: string }

/** ``` 울타리로 나눈다. 스트리밍 중 닫히지 않은 울타리는 끝까지 코드로 본다. */
export function parseBlocks(src: string): Block[] {
  const blocks: Block[] = []
  const parts = src.split(/^```.*$/m)
  parts.forEach((part, i) => {
    const text = i % 2 ? part.replace(/^\n/, '').replace(/\n$/, '') : part.trim()
    if (i % 2 || text) blocks.push({ type: i % 2 ? 'code' : 'text', text })
  })
  return blocks
}

export function parseInline(line: string): Inline[] {
  return line
    .split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)
    .filter(Boolean)
    .map((part) =>
      part.startsWith('`') && part.endsWith('`') && part.length > 2
        ? { type: 'code', text: part.slice(1, -1) }
        : part.startsWith('**') && part.endsWith('**') && part.length > 4
          ? { type: 'bold', text: part.slice(2, -2) }
          : { type: 'text', text: part }
    )
}

/** 로그인 CLI의 출력 줄에서 브라우저 주소(http·https만)와 기기 코드를 찾는다. */
export const urlOf = (line: string): string | undefined => /https?:\/\/[^\s<>"'`]+/.exec(line)?.[0]
export const codeOf = (line: string): string | undefined =>
  /\b[A-Z0-9]{4,}-[A-Z0-9]{4,}\b/.exec(line)?.[0]
