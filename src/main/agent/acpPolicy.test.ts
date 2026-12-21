import { describe, expect, it } from 'vitest'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import { decidePermission } from './acpPolicy'

const OPTIONS = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
  { optionId: 'always', name: 'Always', kind: 'allow_always' as const },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const }
]
const req = (
  r: Partial<RequestPermissionRequest> & Pick<RequestPermissionRequest, 'toolCall'>
): RequestPermissionRequest => ({
  sessionId: 's1',
  options: OPTIONS,
  ...r
})
const claudeTool = (toolName: string, kind: 'other' | 'edit' = 'other'): RequestPermissionRequest =>
  req({ toolCall: { toolCallId: 't', kind, title: toolName, _meta: { claudeCode: { toolName } } } })

describe('decidePermission', () => {
  // covers: Test-1419
  it('allows one run of our own tool for Claude and never picks "always"', () => {
    expect(decidePermission('claude', claudeTool('mcp__ftp-browser__list_directory'))).toEqual({
      allow: true,
      optionId: 'allow'
    })
  })

  // covers: Test-1419
  it.each([
    ['a built-in tool', claudeTool('Bash')],
    ['a file edit', claudeTool('Edit', 'edit')],
    ['another MCP server', claudeTool('mcp__other__list_directory')],
    // covers: Test-1540
    [
      'a server whose name only starts like ours',
      claudeTool('mcp__ftp-browser-evil__list_directory')
    ],
    ['our name used as a tool prefix of another server', claudeTool('mcp__other__ftp-browser__x')],
    [
      'a tool name only mentioned in the title',
      req({ toolCall: { toolCallId: 't', kind: 'other', title: 'mcp__ftp-browser__x' } })
    ]
  ])('rejects %s for Claude', (_label, r) => {
    const d = decidePermission('claude', r)
    expect(d.allow).toBe(false)
  })

  // covers: Test-1432
  it('allows only a Codex MCP tool approval and rejects edit and execute requests', () => {
    const mcp = req({
      toolCall: { toolCallId: 'c1', kind: 'execute' },
      _meta: { is_mcp_tool_approval: true }
    })
    expect(decidePermission('codex', mcp)).toEqual({ allow: true, optionId: 'allow' })

    const edit = req({ toolCall: { toolCallId: 'c2', kind: 'edit', title: 'Apply patch' } })
    const exec = req({ toolCall: { toolCallId: 'c3', kind: 'execute', title: 'rm -rf x' } })
    const other = req({
      toolCall: { toolCallId: 'c4', kind: 'execute', rawInput: { serverName: 'other' } },
      _meta: { is_mcp_tool_approval: true }
    })
    const editApproval = req({
      toolCall: { toolCallId: 'c5', kind: 'edit' },
      _meta: { is_mcp_tool_approval: true }
    })
    for (const r of [edit, exec, other, editApproval])
      expect(decidePermission('codex', r).allow).toBe(false)
  })

  it('does not allow when there is no plain "allow once" option', () => {
    const r = claudeTool('mcp__ftp-browser__list_directory')
    r.options = [OPTIONS[1], OPTIONS[2]]
    expect(decidePermission('claude', r).allow).toBe(false)
  })

  it('names what was refused so the chat can show it', () => {
    const d = decidePermission('claude', claudeTool('Bash'))
    expect(d).toMatchObject({ allow: false, title: 'Bash' })
  })
})
