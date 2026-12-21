import type { IpcResult } from '@shared/types/ipc'
import type { FtpListResult } from '@shared/types/ftp'
import type { LocalFileEntry } from '@shared/types/local'
import type { ApprovalRequest } from '@shared/types/agent'

export interface FileFact {
  size: number
  modifiedAt: string
}
/** 덮어쓰기 카드의 한 줄: 이미 있는 것과 새로 들어올 것. 알 수 없으면 null이다. */
export interface OverwriteRow {
  name: string
  existing: FileFact | null
  incoming: FileFact | null
}

const MAX_ROWS = 5
const base = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p
// 원격 이름에는 `\`가 들어갈 수 있으므로 원격 경로는 `/`만 구분자로 본다
const rbase = (p: string): string => p.slice(p.lastIndexOf('/') + 1)
const rdir = (p: string): string => p.slice(0, Math.max(1, p.lastIndexOf('/')))
/** 카드가 줄이거나 이스케이프한 경로(`…`, `\u{…}`)는 실제 파일을 가리키지 않으므로 조회하지 않는다. */
const exact = (p: string): boolean => !p.includes('…') && !p.includes('\\u{')

async function remoteFact(server: string, path: string): Promise<FileFact | null> {
  const r = await window.api.invoke<IpcResult<FtpListResult>>('ftp:list', server, rdir(path))
  const hit = r.success ? r.data.entries.find((e) => e.name === rbase(path)) : undefined
  return hit && hit.type !== 'directory' ? { size: hit.size, modifiedAt: hit.modifiedAt } : null
}
async function localFact(path: string): Promise<FileFact | null> {
  const r = await window.api.invoke<IpcResult<LocalFileEntry[]>>('local:stat', [path])
  const hit = r.success ? r.data[0] : undefined
  return hit && hit.type === 'file' ? { size: hit.size, modifiedAt: hit.modifiedAt } : null
}

/**
 * 덮어쓰기 카드가 보일 크기와 수정 시각의 비교(B11). 카드에는 값이 없으므로 같은 IPC로 읽는다.
 * 업로드(원격에 있는 것과 올릴 로컬 파일), 원격 이름 변경, 로컬 이름 변경·복사만 비교하고, 그 밖의 도구는 빈 목록이다.
 * 조회가 실패하면 그 값만 null이다.
 */
export async function compareOverwrite(req: ApprovalRequest): Promise<OverwriteRow[]> {
  const { tool, paths, server } = req
  try {
    if (tool === 'upload' && server) {
      const [remoteDir, ...locals] = paths
      return await Promise.all(
        locals
          .filter(exact)
          .slice(0, MAX_ROWS)
          .map(async (local) => ({
            name: base(local),
            existing: exact(remoteDir)
              ? await remoteFact(server, `${remoteDir.replace(/\/$/, '')}/${base(local)}`)
              : null,
            incoming: await localFact(local)
          }))
      )
    }
    const [from, to] = paths
    if (!from || !to || !exact(from) || !exact(to)) return []
    if (tool === 'rename' && server)
      return [
        {
          name: rbase(to),
          existing: await remoteFact(server, to),
          incoming: await remoteFact(server, from)
        }
      ]
    if (tool === 'local_rename' || tool === 'local_copy')
      return [{ name: base(to), existing: await localFact(to), incoming: await localFact(from) }]
  } catch {
    // 비교는 보조 정보다. 읽지 못해도 카드는 그대로 뜬다.
  }
  return []
}
