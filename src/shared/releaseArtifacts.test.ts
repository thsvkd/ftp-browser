import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'

// npm test / setup scripts run from the repo root.
const repoRoot = process.cwd()

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripYamlQuotes(value: string): string {
  if (value.length >= 2) {
    const start = value[0]
    const end = value[value.length - 1]
    if ((start === "'" && end === "'") || (start === '"' && end === '"')) {
      return value.slice(1, -1)
    }
  }
  return value
}

function parseInlineYamlList(inline: string): string[] {
  if (inline.startsWith('[') && inline.endsWith(']')) {
    return inline
      .slice(1, -1)
      .split(',')
      .map((part) => stripYamlQuotes(part.trim()))
      .filter((part) => part.length > 0)
  }
  return [stripYamlQuotes(inline)]
}

/** First mapping named `key`, including indented children. Skips comment lines. */
function yamlBlock(source: string, key: string): string {
  const lines = source.split(/\r?\n/)
  const keyRe = new RegExp(`^([ \\t]*)${escapeRegExp(key)}:\\s*(.*)$`)
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trimStart().startsWith('#')) continue
    const match = lines[i].match(keyRe)
    if (!match) continue
    const indent = match[1]
    const collected: string[] = []
    const inline = match[2].trim()
    if (inline) collected.push(inline)
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]
      if (line.trim() === '') {
        collected.push(line)
        continue
      }
      if (line.trimStart().startsWith('#')) continue
      const lineIndent = line.match(/^[ \t]*/)?.[0] ?? ''
      if (lineIndent.length <= indent.length) break
      collected.push(line)
    }
    return collected.join('\n')
  }
  return ''
}

function mappingKeys(block: string): string[] {
  const lines = block.split(/\r?\n/)
  let minIndent: string | null = null
  const keys: string[] = []
  for (const line of lines) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const indent = line.match(/^[ \t]*/)?.[0] ?? ''
    if (minIndent === null) minIndent = indent
    if (indent !== minIndent) continue
    const keyMatch = line.match(/^[ \t]*([^:#\s][^:]*):/)
    if (keyMatch) keys.push(keyMatch[1].trim())
  }
  return keys
}

/** Every list/scalar under `key`. Nested lists under a different key are ignored. */
function yamlListItems(block: string, key: string): string[] {
  const lines = block.split(/\r?\n/)
  const keyRe = new RegExp(`^([ \\t]*)${escapeRegExp(key)}:\\s*(.*)$`)
  const found: string[] = []

  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trimStart().startsWith('#')) continue
    const match = lines[i].match(keyRe)
    if (!match) continue
    const indent = match[1]
    const inline = match[2].trim()
    if (inline) {
      found.push(...parseInlineYamlList(inline))
      continue
    }
    let itemIndent: string | null = null
    for (let j = i + 1; j < lines.length; j++) {
      const child = lines[j]
      if (child.trim() === '' || child.trimStart().startsWith('#')) continue
      const childIndent = child.match(/^[ \t]*/)?.[0] ?? ''
      if (childIndent.length <= indent.length) break
      const dash = child.match(/^([ \t]*)-\s+(.*)$/)
      if (!dash) continue
      if (itemIndent === null) itemIndent = dash[1]
      if (dash[1] === itemIndent) {
        found.push(stripYamlQuotes(dash[2].trim()))
      }
    }
  }
  return found
}

/**
 * `key:`가 나올 때마다 그 목록을 들여쓰기와 함께 따로 돌려준다. 최상위 목록은 들여쓰기 0이다(나온 순서가
 * 아니다). yamlListItems는 모두 이어 붙여, 플랫폼 블록(mac·linux)의 목록이 최상위 목록을 대신하는지
 * 가려낼 수 없다.
 */
function eachYamlList(source: string, key: string): Array<{ indent: number; items: string[] }> {
  const lines = source.split(/\r?\n/)
  const keyRe = new RegExp(`^([ \\t]*)${escapeRegExp(key)}:`)
  const lists: Array<{ indent: number; items: string[] }> = []
  lines.forEach((line, start) => {
    const match = line.match(keyRe)
    if (!match) return
    const end = lines.findIndex(
      (l, i) =>
        i > start &&
        l.trim() !== '' &&
        !l.trimStart().startsWith('#') &&
        (l.match(/^[ \t]*/)?.[0] ?? '').length <= match[1].length
    )
    const block = lines.slice(start, end === -1 ? undefined : end).join('\n')
    lists.push({ indent: match[1].length, items: yamlListItems(block, key) })
  })
  return lists
}

function yamlScalar(block: string, key: string): string | undefined {
  const keyRe = new RegExp(`^([ \\t]*)${escapeRegExp(key)}:\\s*(.*)$`)
  for (const line of block.split(/\r?\n/)) {
    if (line.trimStart().startsWith('#')) continue
    const match = line.match(keyRe)
    if (!match) continue
    let inline = match[2].trim()
    const hash = inline.indexOf(' #')
    if (hash !== -1) inline = inline.slice(0, hash).trim()
    if (!inline) return undefined
    return stripYamlQuotes(inline)
  }
  return undefined
}

function winTargetNames(winBlock: string): string[] {
  return yamlListItems(winBlock, 'target').map((item) => {
    if (item.startsWith('target:')) {
      return stripYamlQuotes(item.slice('target:'.length).trim())
    }
    return item
  })
}

function uncommented(source: string): string {
  return source
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n')
}

/** Drop an unquoted `#...` comment. `#` inside quotes is left alone. */
function stripInlineComment(line: string): string {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line
}

function walkLines(source: string): { line: string; index: number }[] {
  const result: { line: string; index: number }[] = []
  const re = /\r\n|\n|\r/g
  let last = 0
  let match
  while ((match = re.exec(source)) !== null) {
    result.push({ line: source.slice(last, match.index), index: last })
    last = match.index + match[0].length
  }
  result.push({ line: source.slice(last), index: last })
  return result
}

function isWriteOrEcho(line: string): boolean {
  const cmd = line.trim().replace(/^(?:&|\.|call)\s+/i, '')
  return /^(?:Write-Host|Write-Output|echo)\b/i.test(cmd)
}

function isBlockScalarIndicator(value: string): boolean {
  return /^(?:[|>][+-]?)$/.test(value)
}

/** Command text of each `run:` / `pwsh:` / `powershell:` line (not step names). */
function extractWorkflowRunLines(source: string): { index: number; text: string }[] {
  const lines = walkLines(source)
  const found: { index: number; text: string }[] = []

  for (let i = 0; i < lines.length; i++) {
    const stripped = stripInlineComment(lines[i].line)
    if (stripped.trim() === '' || stripped.trimStart().startsWith('#')) continue

    const runMatch = stripped.match(/^([ \t]*)(?:run|pwsh|powershell):\s*(.*)$/)
    if (!runMatch) continue

    const indent = runMatch[1]
    const rest = runMatch[2].trim()
    if (isBlockScalarIndicator(rest)) {
      for (let j = i + 1; j < lines.length; j++) {
        const childRaw = lines[j].line
        const child = stripInlineComment(childRaw)
        if (child.trim() === '') continue
        if (child.trimStart().startsWith('#')) continue
        const childIndent = childRaw.match(/^[ \t]*/)?.[0] ?? ''
        if (childIndent.length <= indent.length) break
        const text = child.trim()
        if (!text) continue
        const lead = childRaw.length - childRaw.trimStart().length
        found.push({ index: lines[j].index + lead, text })
      }
      continue
    }

    if (rest) {
      const unquoted = stripYamlQuotes(rest)
      found.push({
        index: lines[i].index + stripped.indexOf(runMatch[2]),
        text: unquoted
      })
    }
  }
  return found
}

function splitShellStatements(line: string): string[] {
  const statements: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    const next = line[i + 1]
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      current += ch
      continue
    }
    if (!inSingle && !inDouble && ch === '&' && next === '&') {
      statements.push(current.trim())
      current = ''
      i += 1
      continue
    }
    if (!inSingle && !inDouble && ch === '|' && next === '|') {
      statements.push(current.trim())
      current = ''
      i += 1
      continue
    }
    if (!inSingle && !inDouble && ch === ';') {
      statements.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) statements.push(current.trim())
  return statements.filter((statement) => statement.length > 0)
}

function isPackagingStatement(statement: string): boolean {
  const text = stripInlineComment(statement).trim()
  if (!text || isWriteOrEcho(text)) return false
  const unprefixed = text.replace(/^(?:&|call)\s+/i, '')
  if (/^npm(?:\.cmd)?\s+run\s+build:(?:win|mac|linux)(?:\s|$)/.test(unprefixed)) return true
  return /^(?:npx\s+)?electron-builder(?!\.ya?ml\b)(?:\s|$)/.test(unprefixed)
}

function packagingStatementsFromRunLine(line: string): string[] {
  return splitShellStatements(stripInlineComment(line)).filter(isPackagingStatement)
}

function parseFilesMappingValue(inline: string, children: string[]): string[] {
  if (isBlockScalarIndicator(inline) || /^(?:[|>][+-]?)/.test(inline)) {
    return children.map(stripYamlQuotes).filter((item) => item.length > 0)
  }
  if (inline) {
    if (inline.startsWith('[')) return parseInlineYamlList(inline)
    if (inline.includes(',')) {
      return inline
        .split(',')
        .map((part) => stripYamlQuotes(part.trim()))
        .filter((part) => part.length > 0)
    }
    return [stripYamlQuotes(inline)]
  }
  const items: string[] = []
  for (const child of children) {
    if (child.startsWith('- ')) items.push(stripYamlQuotes(child.slice(2).trim()))
    else if (child.length > 0) items.push(stripYamlQuotes(child))
  }
  return items
}

function filesFromBlock(source: string): string[] {
  const lines = walkLines(source)
  const globs: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const stripped = stripInlineComment(lines[i].line)
    if (stripped.trim() === '' || stripped.trimStart().startsWith('#')) continue
    const match = stripped.match(/^([ \t]*)files:\s*(.*)$/)
    if (!match) continue

    const indent = match[1]
    const inline = match[2].trim()
    const children: string[] = []
    for (let j = i + 1; j < lines.length; j++) {
      const childRaw = lines[j].line
      const child = stripInlineComment(childRaw)
      if (child.trim() === '') continue
      if (child.trimStart().startsWith('#')) continue
      const childIndent = childRaw.match(/^[ \t]*/)?.[0] ?? ''
      if (childIndent.length <= indent.length) break
      children.push(child.trim())
    }
    globs.push(...parseFilesMappingValue(inline, children))
  }
  return globs
}

function extractJobSteps(source: string): string[] {
  const lines = walkLines(source)
  const steps: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const stripped = stripInlineComment(lines[i].line)
    if (stripped.trim() === '' || stripped.trimStart().startsWith('#')) continue
    const stepsMatch = stripped.match(/^([ \t]*)steps:\s*$/)
    if (!stepsMatch) continue

    const stepsIndent = stepsMatch[1]
    let itemIndent: string | null = null
    let current: string[] = []

    const flush = (): void => {
      if (current.length === 0) return
      const first = current[0].replace(/^([ \t]*)-\s+/, '$1')
      steps.push([first, ...current.slice(1)].join('\n'))
      current = []
    }

    for (let j = i + 1; j < lines.length; j++) {
      const raw = lines[j].line
      const child = stripInlineComment(raw)
      if (child.trim() === '' || child.trimStart().startsWith('#')) {
        if (current.length > 0) current.push(child)
        continue
      }
      const childIndent = raw.match(/^[ \t]*/)?.[0] ?? ''
      if (childIndent.length <= stepsIndent.length) break
      const dash = child.match(/^([ \t]*)-\s+/)
      if (dash) {
        if (itemIndent === null) itemIndent = dash[1]
        if (dash[1] === itemIndent) {
          flush()
          current.push(child)
          continue
        }
      }
      current.push(child)
    }
    flush()
  }
  return steps
}

/** `files:` lists from steps whose `uses` contains `action-gh-release`. */
function ghReleaseFileLists(source: string): string[][] {
  const lists: string[][] = []
  for (const step of extractJobSteps(source)) {
    const uses = yamlScalar(step, 'uses') ?? ''
    if (!uses.includes('action-gh-release')) continue
    lists.push(filesFromBlock(step))
  }
  return lists
}

function isSetupExeGlob(glob: string): boolean {
  const normalized = stripYamlQuotes(glob.trim())
  return /(?:\*setup\*\.exe|\*-setup\.exe)$/.test(normalized)
}

function isPortableExeGlob(glob: string): boolean {
  const normalized = stripYamlQuotes(glob.trim())
  return /(?:\*portable\*\.exe|\*-portable\.exe)$/.test(normalized)
}

function canMatchExeBlockmap(glob: string): boolean {
  if (glob.trim().startsWith('!')) return false
  const normalized = stripYamlQuotes(glob.trim())
  return normalized.includes('.blockmap') || /\.exe\*/.test(normalized)
}

function hasBlockmapExclusion(globs: string[]): boolean {
  return globs.some((glob) => /^\s*!.*\.blockmap/.test(glob))
}

function isOverlyBroadUploadGlob(glob: string): boolean {
  const normalized = glob.replace(/\\/g, '/').replace(/\/+$/, '').trim()
  if (normalized.startsWith('!')) return false
  return (
    normalized === '*' ||
    normalized === '**' ||
    normalized === '**/*' ||
    normalized === 'dist/*' ||
    normalized === 'dist/**' ||
    normalized === 'dist/**/*' ||
    /\/\*\*$/.test(normalized) ||
    /\/\*$/.test(normalized)
  )
}

/** setup-node spec that satisfies jsdom 30 (`^22.22.2 || ^24.15.0 || >=26.0.0`). */
function isJsdom30CompatibleNodeSpec(spec: string): boolean {
  const trimmed = spec.trim()
  if (trimmed === '26' || /^26\./.test(trimmed)) return true
  if (/^24\.(1[5-9]|[2-9]\d)(?:\.|$)/.test(trimmed)) return true
  if (/^22\.(22\.(?:[2-9]|\d{2,})|2[3-9]|[3-9]\d)(?:\.|$)/.test(trimmed)) return true
  return false
}

function isBuildWinInvocation(line: string): boolean {
  const stripped = stripInlineComment(line).trim()
  if (!stripped || isWriteOrEcho(stripped)) return false
  const unprefixed = stripped.replace(/^(?:&|call)\s+/i, '')
  return /^npm(?:\.cmd)?\s+run\s+build:win(?:\s|;|$)/.test(unprefixed)
}

const AGENT_BINARY_EXCLUDES = [
  '!**/node_modules/@anthropic-ai/claude-agent-sdk-*{,/**/*}',
  '!**/node_modules/@openai/codex-*{,/**/*}'
]

describe('electron-builder.yml Windows release contract', () => {
  const yml = readRepoFile('electron-builder.yml')

  it('should list nsis and portable as the only win targets', () => {
    // covers: Test-172
    // Parse the win: block only so linux.target (AppImage/snap/deb) cannot satisfy this.
    const targets = winTargetNames(yamlBlock(yml, 'win'))
    expect([...targets].sort()).toEqual(['nsis', 'portable'])
  })

  it('should set NSIS oneClick, perMachine and allowElevation explicitly', () => {
    // covers: Test-173
    const nsis = yamlBlock(yml, 'nsis')
    expect(yamlScalar(nsis, 'oneClick')).toBe('true')
    expect(yamlScalar(nsis, 'perMachine')).toBe('false')
    expect(yamlScalar(nsis, 'allowElevation')).toBe('false')
  })

  it('should use the setup artifactName for NSIS', () => {
    // covers: Test-174
    expect(yamlScalar(yamlBlock(yml, 'nsis'), 'artifactName')).toBe(
      '${name}-${version}-setup.${ext}'
    )
  })

  it('should use the portable artifactName for portable', () => {
    // covers: Test-175
    expect(yamlScalar(yamlBlock(yml, 'portable'), 'artifactName')).toBe(
      '${name}-${version}-portable.${ext}'
    )
  })

  it('should restrict win arch to x64', () => {
    // covers: Test-176
    const win = yamlBlock(yml, 'win')
    const archValues = yamlListItems(win, 'arch')
    expect(archValues.length).toBeGreaterThan(0)
    expect(archValues.every((arch) => arch === 'x64')).toBe(true)
    expect(win).not.toMatch(/\bia32\b/)
    expect(win).not.toMatch(/\barm64\b/)
  })

  it('should not contain the example.com publish placeholder', () => {
    // covers: Test-177
    expect(yml).not.toContain('example.com')
  })

  it('should generate update metadata against the versioned GitHub release', () => {
    // covers: Test-206
    // generic provider는 파일을 releases/latest/download에서 찾는다. 그 경로에는 최신 버전
    // 에셋만 있어 차등 업데이트가 필요로 하는 "이전 버전" blockmap이 404가 되고, 매번 전체
    // 다운로드로 폴백한다. github provider는 releases/download/v을 쓰므로 두 버전이
    // 모두 잡힌다.
    const publish = yamlBlock(yml, 'publish')
    expect(yamlScalar(publish, 'provider')).toBe('github')
    expect(yamlScalar(publish, 'owner')).toBe('thsvkd')
    expect(yamlScalar(publish, 'repo')).toBe('ftp-browser')
    expect(publish).not.toContain('releases/latest/download')
    expect(yamlScalar(yamlBlock(yml, 'nsis'), 'differentialPackage')).toBe('true')
  })

  it('should package only the runtime files so working-directory artifacts cannot leak in', () => {
    // covers: Test-230
    // 제외 목록(`!...`)은 완전할 수 없다. 루트에 새 디렉터리가 하나 생기면 조용히 다시 샌다.
    // 실제로 .stryker-tmp(뮤테이션 샌드박스 — 뮤턴트가 적용된 프로젝트 전체 복사본과 중복
    // out/main/index.js를 포함한다)가 통째로 패키징돼 패키징된 앱이 실행 즉시 죽었다.
    // CI는 fresh checkout이라 이 실패가 드러나지 않는다. 허용 목록이라야 기본이 '제외'가 된다.
    // 플랫폼 블록(mac·linux)의 files는 최상위 목록을 대신한다. `!` 패턴만으로 된 목록이면 electron-builder가
    // 앞에 `**/*`를 붙여 루트 전체(src/, .claude/, .omc/, dist/)가 다시 패키징되므로 그 목록도 허용 목록으로 시작해야 한다.
    const allowList = ['out/**', 'resources/**', 'package.json']
    const lists = eachYamlList(yml, 'files')
    const topLevel = lists.filter((list) => list.indent === 0)
    expect(topLevel).toHaveLength(1)
    const patterns = topLevel[0].items
    // 허용 목록 뒤에는 제외(`!`) 패턴만 올 수 있다(내장 에이전트 바이너리 제외는 아래 별도 시험)
    expect(patterns.slice(0, allowList.length)).toEqual(allowList)
    expect(patterns.slice(allowList.length).every((p) => p.startsWith('!'))).toBe(true)
    const platformLists = lists.filter((list) => list.indent > 0)
    for (const { items } of platformLists)
      expect(items.slice(0, allowList.length)).toEqual(allowList)

    // 허용 목록이 실제 진입점을 덮는지 교차 확인한다. package.json의 main이 허용 목록 밖으로
    // 옮겨가면 여기서 깨진다 — 목록만 단언하면 그 경우를 놓친다.
    const mainEntry = (JSON.parse(readRepoFile('package.json')) as { main: string }).main
    const covered = patterns.some((p) => mainEntry.startsWith(`./${p.replace(/\/\*\*$/, '')}`))
    expect(covered).toBe(true)
  })

  it('should unpack sharp and its platform-specific native dependencies from ASAR', () => {
    const patterns = yamlListItems(yml, 'asarUnpack')
    expect(patterns).toContain('**/node_modules/sharp/**/*')
    expect(patterns).toContain('**/node_modules/@img/**/*')
  })

  it('should unpack the ftpb CLI from ASAR so the app executable can run it as Node', () => {
    // covers: Test-562
    // 셔임은 `ELECTRON_RUN_AS_NODE=1 <앱> <cli>`로 돈다. Node 모드의 진입 스크립트와 Claude Desktop의
    // stdio 설정이 가리키는 경로는 실제 파일이어야 하므로 app.asar.unpacked로 꺼낸다(L1).
    const unpack = yamlListItems(yml, 'asarUnpack')
    expect(unpack).toContain('out/cli/**')
    // 빌드 산출물(out/cli/ftpb.cjs)은 이미 files 허용 목록(out/**) 안에 있다
    expect(yamlListItems(yml, 'files')).toContain('out/**')
  })

  it('should not ship the claude and codex CLI binaries the agent adapters pull in', () => {
    // covers: Test-1529
    // 내장 에이전트의 어댑터 패키지는 플랫폼별 claude·codex 바이너리(각 300MB 이상)를 선택 의존성으로 끌고 온다.
    // 앱은 사용자가 설치한 CLI를 쓰므로(builtin-agent B3) 모든 files 목록에서 뺀다.
    for (const { items } of eachYamlList(yml, 'files'))
      expect(items).toEqual(expect.arrayContaining(AGENT_BINARY_EXCLUDES))
  })

  it('should ship koffi unpacked on Windows only', () => {
    // koffi는 Windows 희소 파일(sparseFile.ts)에만 쓰인다. 맥·리눅스 패키지에 네이티브 모듈을 싣지 않는다.
    // 플랫폼 files는 최상위 목록을 대신하므로 허용 목록을 되풀이한 뒤 koffi만 뺀다
    const files = [
      'out/**',
      'resources/**',
      'package.json',
      '!**/node_modules/koffi{,/**/*}',
      '!**/node_modules/@koromix{,/**/*}',
      ...AGENT_BINARY_EXCLUDES
    ]
    expect(yamlListItems(yamlBlock(yml, 'mac'), 'files')).toEqual(files)
    expect(yamlListItems(yamlBlock(yml, 'linux'), 'files')).toEqual(files)
    expect(yamlListItems(yamlBlock(yml, 'win'), 'files')).toEqual([])
    const unpack = yamlListItems(yml, 'asarUnpack')
    expect(unpack).toContain('**/node_modules/koffi/**/*')
    expect(unpack).toContain('**/node_modules/@koromix/**/*')
  })

  it('should include the platform and architecture in macOS artifact names', () => {
    const expected = '${name}-${version}-mac-${arch}.${ext}'
    expect(yamlScalar(yamlBlock(yml, 'mac'), 'artifactName')).toBe(expected)
    expect(yamlScalar(yamlBlock(yml, 'dmg'), 'artifactName')).toBe(expected)
  })

  it('should sign macOS builds ad hoc without hardened runtime', () => {
    // covers: Test-1655
    const mac = yamlBlock(yml, 'mac')
    expect(yamlScalar(mac, 'identity')).toBe('-')
    expect(yamlScalar(mac, 'hardenedRuntime')).toBe('false')
  })

  it('should include the platform and architecture in published Linux artifact names', () => {
    const expected = '${name}-${version}-linux-${arch}.${ext}'
    expect(yamlScalar(yamlBlock(yml, 'appImage'), 'artifactName')).toBe(expected)
    expect(yamlScalar(yamlBlock(yml, 'deb'), 'artifactName')).toBe(expected)
  })
})

describe('.github/workflows/release.yml contract', () => {
  it('should trigger only on push tags v* and omit workflow_dispatch', () => {
    // covers: Test-178
    const workflow = readRepoFile('.github/workflows/release.yml')
    expect(uncommented(workflow)).not.toMatch(/^\s*workflow_dispatch\s*:/m)

    const onBlock = yamlBlock(workflow, 'on')
    expect(mappingKeys(onBlock)).toEqual(['push'])

    const pushBlock = yamlBlock(onBlock, 'push')
    expect(mappingKeys(pushBlock)).toEqual(['tags'])
    expect(yamlListItems(pushBlock, 'tags')).toEqual(['v*'])
  })

  it('should build release artifacts on native Windows, Linux and macOS runners', () => {
    const workflow = readRepoFile('.github/workflows/release.yml')
    const body = uncommented(workflow)
    for (const runner of ['windows-latest', 'macos-15', 'macos-15-intel', 'ubuntu-latest']) {
      expect(body).toContain(`- os: ${runner}`)
    }
    expect(body).toContain('runs-on: ${{ matrix.os }}')
  })

  it('should verify all platforms before building and publish only after every build succeeds', () => {
    const workflow = readRepoFile('.github/workflows/release.yml')
    const jobs = yamlBlock(workflow, 'jobs')
    expect(yamlScalar(yamlBlock(jobs, 'build-release'), 'needs')).toBe('verify')
    expect(yamlScalar(yamlBlock(jobs, 'publish-release'), 'needs')).toBe('build-release')
  })

  it('should pass --publish never to the packaging command', () => {
    // covers: Test-181
    const runLines = extractWorkflowRunLines(readRepoFile('.github/workflows/release.yml'))
    const packagingStatements = runLines.flatMap((line) =>
      packagingStatementsFromRunLine(line.text)
    )
    expect(packagingStatements.length).toBeGreaterThan(0)
    expect(packagingStatements.every((statement) => /--publish\s+never\b/.test(statement))).toBe(
      true
    )
  })

  it('should not create a draft release', () => {
    // covers: Test-182
    const body = walkLines(readRepoFile('.github/workflows/release.yml'))
      .map((entry) => stripInlineComment(entry.line))
      .filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'))
      .join('\n')
    expect(body).not.toMatch(/^\s*draft:\s*(?:true|"true"|'true')\b/m)
  })

  it('should upload every supported platform artifact and Windows update metadata', () => {
    // covers: Test-207
    const lists = ghReleaseFileLists(readRepoFile('.github/workflows/release.yml'))
    expect(lists).toEqual([
      [
        'release-assets/*-setup.exe',
        'release-assets/*-setup.exe.blockmap',
        'release-assets/*-portable.exe',
        'release-assets/latest.yml',
        'release-assets/*-mac-arm64.dmg',
        'release-assets/*-mac-arm64.zip',
        'release-assets/*-mac-x64.dmg',
        'release-assets/*-mac-x64.zip',
        'release-assets/*-linux-x86_64.AppImage',
        'release-assets/*-linux-amd64.deb'
      ]
    ])
    for (const globs of lists) {
      expect(globs.some(isSetupExeGlob)).toBe(true)
      expect(globs.some(isPortableExeGlob)).toBe(true)
      expect(globs.some(canMatchExeBlockmap)).toBe(true)
      const broad = globs.filter(isOverlyBroadUploadGlob)
      const unexcludedDoubleStar = broad.some((glob) => glob.includes('**'))
      expect(unexcludedDoubleStar && !hasBlockmapExclusion(globs)).toBe(false)
      expect(broad.some((glob) => !glob.includes('**'))).toBe(false)
    }
  })

  it('should pin a Node version that jsdom 30 can boot', () => {
    // covers: Test-185
    // jsdom 30 engines: ^22.22.2 || ^24.15.0 || >=26.0.0
    // Node 20 + undici 8 throws: webidl.util.markAsUncloneable is not a function
    const spec = yamlScalar(readRepoFile('.github/workflows/release.yml'), 'node-version')
    expect(spec).toBeDefined()
    expect(isJsdom30CompatibleNodeSpec(spec ?? '')).toBe(true)
  })
})

describe('script/package.ps1 contract', () => {
  it('should invoke npm run build:win', () => {
    // covers: Test-184
    const script = readRepoFile('script/package.ps1')
    const commandLines = script
      .split(/\r?\n/)
      .map((line) => stripInlineComment(line).trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'))
    expect(commandLines.some(isBuildWinInvocation)).toBe(true)
  })
})
