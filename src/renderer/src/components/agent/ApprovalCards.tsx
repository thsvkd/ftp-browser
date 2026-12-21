import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Copy, Eye, Pencil, ShieldAlert, Trash2, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { useLocale, useT, type MessageKey } from '@renderer/i18n'
import { cn, formatBytes } from '@renderer/lib/utils'
import { btn } from '@renderer/components/server/styles'
import { useAgentStore } from '@renderer/stores/useAgentStore'
import { escapeUnsafe } from '@shared/escapeUnsafe'
import type { ApprovalRequest, DeleteTarget, FileFact } from '@shared/types/agent'

const RISK_ICON = {
  read: Eye,
  write: Pencil,
  upload: Upload,
  overwrite: AlertTriangle,
  delete: Trash2
}
const COLLAPSED_PATHS = 5
/** 내용이 모델로 전달되는 도구. `local_read_text_file`은 upload 등급이라 경로만으로는 무해해 보인다. */
const READS_CONTENT = new Set(['local_read_text_file', 'read_text_file'])

function Fact({ label, fact }: { label: string; fact: FileFact | null }): React.JSX.Element {
  const locale = useLocale()
  const date = fact && new Date(fact.modifiedAt)
  return (
    <span className="min-w-0">
      <span className="text-[var(--mu)]">{label}: </span>
      {fact
        ? `${formatBytes(fact.size)} · ${
            date && !Number.isNaN(+date)
              ? date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
              : fact.modifiedAt
          }`
        : '—'}
    </span>
  )
}

function Card({ req, first }: { req: ApprovalRequest; first: boolean }): React.JSX.Element {
  const t = useT()
  const respond = useAgentStore((s) => s.respond)
  const locale = useLocale()
  const [all, setAll] = useState(false)
  const [full, setFull] = useState(false)
  const deny = useRef<HTMLButtonElement>(null)
  const Icon = RISK_ICON[req.risk]
  const danger = req.risk === 'delete' || req.risk === 'overwrite'
  // 줄이기 전의 경로는 눈속임 문자가 그대로 들어 있으므로 보이거나 복사하기 전에 글자로 풀어 쓴다
  const fullOf = (i: number): string =>
    req.fullPaths?.[i] === undefined ? req.paths[i] : escapeUnsafe(req.fullPaths[i])
  const paths = req.paths.map((p, i) => (full ? fullOf(i) : p))
  const shown = all ? paths : paths.slice(0, COLLAPSED_PATHS)
  const num = (n: number, more?: boolean): string => `${n.toLocaleString(locale)}${more ? '+' : ''}`
  const bytes = (n: number, more?: boolean): string => `${formatBytes(n)}${more ? '+' : ''}`
  /** 삭제 대상 한 줄의 설명. 읽지 못한 대상은 없다. */
  const describe = (target: DeleteTarget | null | undefined): string | null =>
    !target
      ? null
      : target.kind === 'file'
        ? t('agent.approval.kindFile', { size: bytes(target.size) })
        : t('agent.approval.kindFolder', {
            count: target.items ?? 0,
            items: num(target.items ?? 0, target.more),
            size: bytes(target.size, target.more)
          })
  // 합계는 모든 대상을 읽었을 때만 낸다(대상 자신도 센다)
  const readable =
    req.targets && req.targets.length > 1 && !req.omitted && req.targets.every((x) => x !== null)
      ? (req.targets as DeleteTarget[])
      : null
  const sum = readable?.reduce(
    (acc, x) => ({
      items: acc.items + 1 + (x.items ?? 0),
      size: acc.size + x.size,
      more: acc.more || x.more === true
    }),
    { items: 0, size: 0, more: false }
  )
  // 폴더가 있거나 종류를 모르면 "안의 내용도 삭제된다"고 알린다
  const mayHoldFolder =
    !req.targets || !!req.omitted || req.targets.some((x) => x === null || x.kind === 'folder')
  const titleId = `agent-card-${req.id}`

  // 맨 앞 카드의 기본 포커스는 "거부"다. 글을 쓰는 중이면 키 입력이 버튼을 누르지 않게 포커스를 빼앗지 않는다.
  useEffect(() => {
    const active = document.activeElement as HTMLElement | null
    const typing =
      active && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))
    if (first && !typing) deny.current?.focus()
  }, [first])
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(req.paths.map((_, i) => fullOf(i)).join('\n'))
      toast.success(t('agent.approval.copied'))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }
  const action = t(`agent.action.${req.tool}` as MessageKey)

  return (
    <div
      role="group"
      aria-labelledby={titleId}
      data-risk={req.risk}
      className={cn(
        'rounded-lg border bg-[var(--sf)] p-3 text-[12.5px] shadow-sm',
        danger ? 'border-[var(--dg)] bg-[var(--dgw)]' : 'border-[var(--bd2)]'
      )}
    >
      <div id={titleId} className="flex items-center gap-2 font-semibold">
        <Icon className={cn('h-4 w-4 shrink-0', danger && 'text-[var(--dg)]')} aria-hidden />
        <span className="min-w-0 flex-1 truncate">{action}</span>
        {/* 색만으로 구분하지 않도록 단계 이름을 글자로도 적는다 */}
        <span
          className={cn(
            'shrink-0 rounded-full border px-2 py-0.5 text-[11px]',
            danger ? 'border-[var(--dg)] text-[var(--dg)]' : 'border-[var(--bd2)] text-[var(--mu)]'
          )}
        >
          {t(`agent.risk.${req.risk}` as MessageKey)}
        </span>
      </div>
      <p className="mono mt-1.5 break-all text-[11.5px] text-[var(--mu)]">
        {t(`agent.approval.scope.${req.scope}` as MessageKey)}
        {req.server && ` · ${t('agent.approval.server', { server: req.server })}`}
        {req.sourceServer && ` · ${t('agent.approval.from', { server: req.sourceServer })}`}
      </p>
      <ul aria-label={t('agent.approval.paths')} className="mono mt-2 space-y-1 text-[11.5px]">
        {shown.map((p, i) => {
          const note = describe(req.targets?.[i])
          return (
            <li key={i} className="break-all">
              {p}
              {note && <span className="block text-[11px] text-[var(--mu)]">{note}</span>}
            </li>
          )
        })}
      </ul>
      {!!req.omitted && (
        <p className="mt-1 text-[11.5px] text-[var(--mu)]">
          {t('agent.approval.omitted', { total: req.omitted })}
        </p>
      )}
      <div className="mt-1.5 flex gap-1">
        {req.fullPaths && (
          <button
            type="button"
            aria-pressed={full}
            onClick={() => setFull(!full)}
            className={btn('ghost', 'sm')}
          >
            {t('agent.approval.fullPaths')}
          </button>
        )}
        {req.paths.length > COLLAPSED_PATHS && (
          <button
            type="button"
            aria-expanded={all}
            onClick={() => setAll(!all)}
            className={btn('ghost', 'sm')}
          >
            {all
              ? t('agent.approval.showLess')
              : t('agent.approval.showAll', { total: req.paths.length })}
          </button>
        )}
        <button type="button" onClick={() => void copy()} className={btn('ghost', 'sm')}>
          <Copy className="h-3.5 w-3.5" aria-hidden />
          {t('agent.approval.copy')}
        </button>
      </div>
      {req.mode && <p className="mt-1.5">{t('agent.approval.mode', { mode: req.mode })}</p>}
      {!!req.overwrites?.length && (
        <ul className="mt-2 space-y-1.5 rounded-md border border-[var(--bd)] bg-[var(--sf)] p-2">
          {req.overwrites.map((row) => (
            <li key={row.name}>
              <div className="mono break-all font-semibold">{row.name}</div>
              <div className="flex flex-col">
                <Fact label={t('agent.approval.existing')} fact={row.existing} />
                <Fact label={t('agent.approval.incoming')} fact={row.incoming} />
              </div>
            </li>
          ))}
        </ul>
      )}
      {READS_CONTENT.has(req.tool) && (
        <p className="mt-2 flex items-start gap-1.5 font-medium">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          {t('agent.approval.contentSent')}
        </p>
      )}
      {sum && (
        <p className="mt-2 font-medium">
          {t('agent.approval.deleteTotal', {
            count: sum.items,
            items: num(sum.items, sum.more),
            size: bytes(sum.size, sum.more)
          })}
        </p>
      )}
      {req.irreversible && (
        <p className="mt-2 flex items-start gap-1.5 font-semibold text-[var(--dg)]">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            {t('agent.approval.irreversible')}
            {mayHoldFolder && ` ${t('agent.approval.folderContents')}`}
          </span>
        </p>
      )}
      <div className="mt-3 flex flex-wrap justify-end gap-1.5">
        <button
          ref={deny}
          type="button"
          onClick={() => void respond(req.id, 'deny')}
          className={btn('secondary', 'md')}
        >
          {t('agent.approval.deny')}
        </button>
        {req.canAllowSession && (
          <button
            type="button"
            onClick={() => void respond(req.id, 'allow-session')}
            className={btn('secondary', 'md')}
          >
            {t('agent.approval.allowSession')}
          </button>
        )}
        <button
          type="button"
          onClick={() => void respond(req.id, 'allow')}
          className={cn(
            btn(danger ? 'secondary' : 'primary', 'md'),
            danger && 'border-[var(--dg)] font-semibold text-[var(--dg)]'
          )}
        >
          {req.risk === 'delete' ? t('agent.approval.allowBatch') : t('agent.approval.allow')}
        </button>
      </div>
    </div>
  )
}

/** 입력창 위에 쌓이는 승인 카드. 순서대로 보이고, 닫힌 카드는 스토어에서 빠지면서 사라진다. */
export function ApprovalCards(): React.JSX.Element | null {
  const t = useT()
  const approvals = useAgentStore((s) => s.approvals)
  // 알림 영역은 늘 두고 글만 바꾼다: 글을 가진 채 새로 들어온 영역은 읽지 않는 스크린 리더가 있다
  const live = (
    <span role="alert" aria-live="assertive" className="sr-only">
      {approvals.length ? t('agent.approval.waiting', { count: approvals.length }) : ''}
    </span>
  )
  if (!approvals.length) return live
  return (
    <section
      aria-label={t('agent.approval.region')}
      data-testid="approval-cards"
      className="agent-pulse max-h-[55%] shrink-0 space-y-2 overflow-y-auto border-t border-[var(--dg)] bg-[var(--sb)] p-2.5"
    >
      {live}
      <p className="flex items-center gap-1.5 text-[12px] font-semibold">
        <span
          aria-hidden
          className="mono rounded-full bg-[var(--dg)] px-1.5 text-[11px] text-white"
        >
          {approvals.length}
        </span>
        {t('agent.approval.waiting', { count: approvals.length })}
      </p>
      {approvals.map((req, i) => (
        <Card key={req.id} req={req} first={i === 0} />
      ))}
    </section>
  )
}
