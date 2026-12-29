import { createElement, useEffect, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { toast } from 'sonner'
import { useT } from '@renderer/i18n'
import { parseBlocks, parseInline, safe, type Block, type Inline } from '@renderer/lib/agentText'
import { btn } from '@renderer/components/server/styles'
import { cn } from '@renderer/lib/utils'

/** 보이는 글(눈속임 문자를 풀어 쓴 것)을 그대로 복사한다. 끝나면 잠시 표시로 알린다. */
export function CopyButton({ text, label }: { text: string; label: string }): React.JSX.Element {
  const t = useT()
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (!done) return
    const timer = setTimeout(() => setDone(false), 1500)
    return () => clearTimeout(timer)
  }, [done])
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setDone(true)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }
  const Icon = done ? Check : Copy
  return (
    <button
      type="button"
      aria-label={done ? t('agent.copied') : label}
      title={done ? t('agent.copied') : label}
      onClick={() => void copy()}
      className={btn('ghost', 'iconSm')}
    >
      <Icon className={cn('h-3.5 w-3.5', done && 'text-[var(--ok)]')} aria-hidden />
    </button>
  )
}

const TAG = { bold: 'strong', italic: 'em', strike: 's' } as const

const inline = (parts: Inline[]): React.ReactNode[] =>
  parts.map((part, i) => {
    if ('children' in part)
      return createElement(TAG[part.type], { key: i }, ...inline(part.children))
    if (part.type === 'text') return part.text
    return (
      <code key={i} className="mono break-words rounded bg-[var(--hv)] px-1 py-px text-[0.92em]">
        {part.text}
      </code>
    )
  })

const ALIGN = { left: 'text-left', right: 'text-right', center: 'text-center' }

function BlockView({ block }: { block: Block }): React.JSX.Element {
  const t = useT()
  switch (block.type) {
    case 'text':
      return <p className="whitespace-pre-wrap break-words">{inline(parseInline(block.text))}</p>
    case 'heading':
      return createElement(
        `h${Math.min(6, block.level + 2)}`,
        { className: cn('break-words pt-1 font-semibold', block.level < 3 && 'text-[14px]') },
        ...inline(parseInline(block.text))
      )
    case 'rule':
      return <hr className="border-[var(--bd)]" />
    case 'quote':
      return (
        <blockquote className="space-y-2 rounded-md bg-[var(--hv)] px-3 py-2 text-[var(--mu)]">
          <Blocks blocks={block.blocks} />
        </blockquote>
      )
    case 'code':
      return (
        <div className="overflow-hidden rounded-lg border border-[var(--bd)] bg-[var(--bg)]">
          <div className="flex items-center justify-between border-b border-[var(--bd)] py-0.5 pl-3 pr-1">
            <span className="mono select-none text-[11px] text-[var(--mu)]">{block.lang}</span>
            <CopyButton text={block.text} label={t('agent.copyCode')} />
          </div>
          <pre className="mono scroll overflow-x-auto px-3 py-2 text-[12px] leading-relaxed">
            <code>{block.text}</code>
          </pre>
        </div>
      )
    case 'list':
      return createElement(
        block.ordered ? 'ol' : 'ul',
        {
          ...(block.ordered ? { start: block.start } : {}),
          className: cn(
            'space-y-1 pl-5 marker:text-[var(--mu)]',
            block.ordered ? 'list-decimal' : 'list-disc'
          )
        },
        ...block.items.map((item, i) => (
          <li key={i} className="space-y-1 pl-0.5">
            <Blocks blocks={item} />
          </li>
        ))
      )
    case 'table':
      return (
        <div className="scroll overflow-x-auto rounded-lg border border-[var(--bd)]">
          <table className="tnum w-full border-collapse text-[12px]">
            <thead className="bg-[var(--hv)]">
              <tr>
                {block.head.map((cell, i) => (
                  <th
                    key={i}
                    scope="col"
                    className={cn('px-2.5 py-1.5 font-semibold', ALIGN[block.align[i] ?? 'left'])}
                  >
                    {inline(parseInline(cell))}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i} className="border-t border-[var(--bd)]">
                  {row.map((cell, j) => (
                    <td
                      key={j}
                      className={cn(
                        'break-words px-2.5 py-1.5 align-top',
                        ALIGN[block.align[j] ?? 'left']
                      )}
                    >
                      {inline(parseInline(cell))}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
  }
}

const Blocks = ({ blocks }: { blocks: Block[] }): React.JSX.Element => (
  <>
    {blocks.map((block, i) => (
      <BlockView key={i} block={block} />
    ))}
  </>
)

/** 모델의 글을 그린다. 모든 글자는 React 텍스트 노드라 HTML, 링크, 이미지, 스크립트는 만들어지지 않는다. */
export function Markdown({ text }: { text: string }): React.JSX.Element {
  return (
    <div className="space-y-2">
      <Blocks blocks={parseBlocks(safe(text))} />
    </div>
  )
}
