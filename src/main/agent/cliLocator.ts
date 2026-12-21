import { statSync } from 'fs'
import { homedir } from 'os'
import { posix, win32 } from 'path'

export type CliName = 'claude' | 'codex'

export interface LocatorDeps {
  platform: NodeJS.Platform
  env: Record<string, string | undefined>
  home: string
  isFile: (path: string) => boolean
}

const realDeps = (): LocatorDeps => ({
  platform: process.platform,
  env: process.env,
  home: homedir(),
  isFile: (p) => {
    try {
      return statSync(p).isFile()
    } catch {
      return false
    }
  }
})

/**
 * 사용자가 설치한 `claude`·`codex`를 찾는다(B3: 앱은 바이너리를 번들하지 않는다). 맥에서 GUI로 띄운 앱의 PATH에는
 * 셸 설정이 들어 있지 않으므로 흔한 설치 위치를 덧붙여 본다.
 */
export function locateCli(name: CliName, deps: LocatorDeps = realDeps()): string | null {
  const win = deps.platform === 'win32'
  const { join, isAbsolute } = win ? win32 : posix
  const extras = win
    ? [join(deps.home, '.local', 'bin'), join(deps.env.APPDATA ?? '', 'npm')]
    : [
        join(deps.home, '.local', 'bin'),
        join(deps.home, '.claude', 'local'),
        join(deps.home, '.npm-global', 'bin'),
        join(deps.home, '.bun', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin'
      ]
  const dirs = [...(deps.env.PATH ?? deps.env.Path ?? '').split(win ? ';' : ':'), ...extras].filter(
    // 상대 경로 항목은 앱의 작업 폴더에 둔 가짜 CLI를 집을 수 있어 버린다
    (dir) => dir && isAbsolute(dir)
  )
  const files = win ? [`${name}.exe`, `${name}.cmd`] : [name]
  for (const dir of dirs) {
    for (const file of files) {
      const candidate = join(dir, file)
      if (deps.isFile(candidate)) return candidate
    }
  }
  return null
}
