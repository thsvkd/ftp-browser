import fs from 'fs/promises'
import { constants, createReadStream, createWriteStream } from 'fs'
import path from 'path'
import { app } from 'electron'
import { isImageFile } from '@shared/constants'
import { movePartialIntoPlace, partialPathFor } from '../utils/partialFile'
import type { LocalFileEntry, LocalListResult } from '@shared/types/local'

/** 같은 폴더인지 비교하는 키: Windows·macOS 파일 시스템은 기본으로 대소문자를 가리지 않는다 */
const listedKey = (dirPath: string): string => {
  const full = path.resolve(dirPath)
  return process.platform === 'win32' || process.platform === 'darwin' ? full.toLowerCase() : full
}
/** 기억하는 폴더 수(오래된 것부터 잊는다) */
const MAX_LISTED = 200

export class LocalFileSystem {
  /** 목록을 실제로 읽어 낸 폴더들. 내장 에이전트의 허용 폴더(탭 폴더)가 이 안에 든 것만 믿는다(B19). */
  private readonly listed = new Set<string>()

  /** 이 폴더를 방금 `list`로 연 적이 있는가 */
  wasListed(dirPath: string): boolean {
    return this.listed.has(listedKey(dirPath))
  }

  async list(dirPath: string): Promise<LocalListResult> {
    const dirents = await fs.readdir(dirPath, { withFileTypes: true })
    const key = listedKey(dirPath)
    this.listed.delete(key)
    this.listed.add(key)
    if (this.listed.size > MAX_LISTED) this.listed.delete(this.listed.values().next().value!)
    const entries: LocalFileEntry[] = []

    for (const dirent of dirents) {
      // Hidden (dotfile) entries are returned too; the renderer decides whether
      // to show them based on the "show hidden files" setting.
      try {
        const fullPath = path.join(dirPath, dirent.name)
        const stat = await fs.stat(fullPath)

        entries.push({
          name: dirent.name,
          path: fullPath,
          type: dirent.isDirectory() ? 'directory' : 'file',
          size: stat.size,
          modifiedAt: stat.mtime.toISOString(),
          isImage: !dirent.isDirectory() && isImageFile(dirent.name)
        })
      } catch {
        // Skip files we can't stat (permission denied, etc.)
      }
    }

    return { path: dirPath, entries }
  }

  /**
   * 경로들의 파일 정보. 절대 경로만 받고(`path.resolve`로 정규화), 입력 순서를 지키며, 읽을 수 없는
   * 것(없음·권한·상대 경로·문자열 아님)은 던지지 않고 뺀다. 심볼릭 링크는 가리키는 대상 기준이다.
   */
  async statEntries(paths: unknown[]): Promise<LocalFileEntry[]> {
    // 병렬로 stat하되 Promise.all이 입력 순서를 지킨다
    const results = await Promise.all(
      paths.map(async (input): Promise<LocalFileEntry | null> => {
        if (typeof input !== 'string' || !path.isAbsolute(input)) return null
        try {
          const fullPath = path.resolve(input)
          const stat = await fs.stat(fullPath)
          const isDirectory = stat.isDirectory()
          const name = path.basename(fullPath) || fullPath
          return {
            name,
            path: fullPath,
            type: isDirectory ? 'directory' : 'file',
            size: stat.size,
            modifiedAt: stat.mtime.toISOString(),
            isImage: !isDirectory && isImageFile(name)
          }
        } catch {
          // 읽을 수 없는 경로는 조용히 뺀다(호출자가 결과 길이로 빠진 수를 안다)
          return null
        }
      })
    )
    return results.filter((entry): entry is LocalFileEntry => entry !== null)
  }

  getHomePath(): string {
    return app.getPath('home')
  }

  async exists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath)
      return true
    } catch {
      return false
    }
  }

  /**
   * Recursively collect every file under `root`, with paths relative to `root`,
   * their sizes and modification times (ISO). Used to build a flat work list for
   * copy progress and upload plans.
   */
  async collectFiles(
    root: string
  ): Promise<Array<{ abs: string; rel: string; size: number; modifiedAt: string }>> {
    const out: Array<{ abs: string; rel: string; size: number; modifiedAt: string }> = []

    const walk = async (dir: string, rel: string): Promise<void> => {
      const dirents = await fs.readdir(dir, { withFileTypes: true })
      for (const dirent of dirents) {
        const abs = path.join(dir, dirent.name)
        const childRel = rel ? path.join(rel, dirent.name) : dirent.name
        if (dirent.isDirectory()) {
          await walk(abs, childRel)
        } else if (dirent.isFile()) {
          const stat = await fs.stat(abs)
          out.push({ abs, rel: childRel, size: stat.size, modifiedAt: stat.mtime.toISOString() })
        }
      }
    }

    await walk(root, '')
    return out
  }

  async delete(targetPath: string, isDirectory: boolean): Promise<void> {
    if (isDirectory) {
      await fs.rm(targetPath, { recursive: true, force: false })
    } else {
      await fs.unlink(targetPath)
    }
  }

  /**
   * Rename a file or directory, refusing to clobber an existing target.
   *
   * `fs.rename` silently replaces the destination on POSIX, which would destroy
   * a file the user never named. There is no atomic no-overwrite rename in the
   * fs API, so this checks first and accepts the (narrow) race: another process
   * creating the target in between still loses the file. Guarding the common
   * case — the user typing a name that is already taken — is what matters here.
   */
  async rename(oldPath: string, newPath: string): Promise<void> {
    // A name carrying a separator (`..\other`) would make this a move: the file
    // leaves the directory the user is looking at and `fs.rename` reports
    // success. Compare resolved parents so the operation stays a rename. The
    // renderer validates too, but that check is bypassed by calling IPC directly.
    if (path.dirname(path.resolve(oldPath)) !== path.dirname(path.resolve(newPath))) {
      throw new Error('Rename must stay in the same directory')
    }
    if (await this.exists(newPath)) {
      throw new Error(`Target already exists: ${path.basename(newPath)}`)
    }
    await fs.rename(oldPath, newPath)
  }

  /**
   * Create a single directory. Deliberately not `recursive: true` — that would
   * succeed silently when the name is already taken, hiding the collision from
   * the user instead of reporting it.
   */
  async mkdir(dirPath: string): Promise<void> {
    await fs.mkdir(dirPath)
  }

  /**
   * Stream-copy a single file, reporting each read chunk's length so callers can
   * accumulate byte progress. Polls `shouldCancel` between chunks; on cancel it
   * throws an error tagged `cancelled`.
   *
   * Writes to a sibling partial file that replaces `dest` only once complete, so
   * a cancelled or failed copy leaves the file already there untouched.
   */
  async copyFileWithProgress(
    src: string,
    dest: string,
    onBytes: (chunkLength: number) => void,
    shouldCancel: () => boolean
  ): Promise<void> {
    // Renaming over a link would replace the link, and renaming ignores the
    // target's read-only bit; writing in place did neither.
    const target = await fs.realpath(dest).catch(() => null)
    if (target) await fs.access(target, constants.W_OK)
    const finalPath = target ?? dest
    const partPath = partialPathFor(finalPath)
    const readStream = createReadStream(src)
    const writeStream = createWriteStream(partPath, { flags: 'wx' })
    // Wait for the write handle to fully close before removing the file: on
    // Windows that fails while the descriptor is still open.
    const writeClosed = async (): Promise<void> => {
      if (!writeStream.closed) {
        await new Promise<void>((resolve) => writeStream.once('close', () => resolve()))
      }
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (err: Error): void => {
          readStream.destroy()
          writeStream.destroy()
          reject(err)
        }

        readStream.on('data', (chunk) => {
          if (shouldCancel()) {
            fail(new Error('cancelled'))
            return
          }
          onBytes(chunk.length)
        })
        readStream.on('error', fail)
        writeStream.on('error', fail)
        // Not on 'finish': a network volume may report a full disk only when the
        // file closes, and the partial must not replace anything then.
        writeStream.on('close', () => resolve())

        readStream.pipe(writeStream)
      })
      await movePartialIntoPlace(partPath, finalPath)
    } catch (err) {
      await writeClosed()
      await fs.rm(partPath, { force: true }).catch(() => undefined)
      throw err
    }
  }
}
