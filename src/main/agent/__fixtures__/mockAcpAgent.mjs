// 시험용 가짜 ACP 어댑터. 진짜 claude·codex·네트워크 없이 AcpRunner를 시험한다.
// MOCK_LOG에 받은 메시지를 JSON 줄로 남기고, MOCK_SCENARIO가 session/prompt의 동작을 고른다.
import { appendFileSync } from 'node:fs'
import { Readable, Writable } from 'node:stream'
import { agent, ndJsonStream, RequestError, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const log = (entry) => appendFileSync(process.env.MOCK_LOG, JSON.stringify(entry) + '\n')
const scenario = process.env.MOCK_SCENARIO ?? 'basic'

const OURS_CLAUDE = {
  toolCallId: 't1',
  kind: 'other',
  title: 'list_directory',
  _meta: { claudeCode: { toolName: 'mcp__ftp-browser__list_directory' } }
}
const REQUESTS = {
  'claude-ours': { toolCall: OURS_CLAUDE },
  'claude-other': {
    toolCall: {
      toolCallId: 't2',
      kind: 'edit',
      title: 'Edit a.txt',
      _meta: { claudeCode: { toolName: 'Edit' } }
    }
  },
  'claude-spoof': {
    toolCall: {
      toolCallId: 't3',
      kind: 'edit',
      title: 'mcp__ftp-browser__x',
      _meta: { claudeCode: { toolName: 'Bash' } }
    }
  },
  'claude-ours-other-session': { sessionId: 'OTHER', toolCall: OURS_CLAUDE },
  'codex-ours': {
    toolCall: { toolCallId: 't4', kind: 'execute', status: 'pending' },
    _meta: { is_mcp_tool_approval: true }
  },
  'codex-edit': {
    toolCall: { toolCallId: 't5', kind: 'edit', title: 'Apply patch', status: 'pending' }
  },
  'codex-exec': {
    toolCall: { toolCallId: 't6', kind: 'execute', title: 'rm -rf x', status: 'pending' }
  }
}
const OPTIONS = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
]

// SIGTERM을 무시하는 어댑터(끊기 시험)
if (scenario === 'ignore-term') process.on('SIGTERM', () => undefined)
let prompts = 0
let cancelNow
const cancelled = new Promise((resolve) => (cancelNow = resolve))

const app = agent()
  .onRequest('initialize', async ({ params }) => {
    log({ method: 'initialize', params })
    if (scenario === 'hang-init') await new Promise(() => undefined)
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [] }
  })
  .onRequest('session/new', async ({ params }) => {
    log({ method: 'session/new', params })
    if (scenario === 'auth-new') throw RequestError.authRequired()
    if (scenario === 'slow-new') await new Promise((resolve) => setTimeout(resolve, 400))
    // 답을 보낸 직후 프로세스가 끝난다(응답과 종료가 맞붙는 경쟁)
    if (scenario === 'new-exit') setTimeout(() => process.exit(0), 0)
    return { sessionId: 's1' }
  })
  .onNotification('session/cancel', ({ params }) => {
    log({ method: 'session/cancel', params })
    cancelNow()
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    log({ method: 'session/prompt', params })
    if (scenario === 'auth') throw RequestError.authRequired()
    // 첫 턴은 중지로 끝나고, 다음 턴은 한참 걸린다(유예 타이머가 남았는지 본다)
    if (scenario === 'cancel-then-slow' && ++prompts === 1) {
      await cancelled
      return { stopReason: 'cancelled' }
    }
    if (scenario === 'cancel-then-slow') {
      await new Promise((resolve) => setTimeout(resolve, 600))
      return { stopReason: 'end_turn' }
    }
    if (scenario === 'ignore-cancel') await new Promise(() => undefined)
    if (scenario === 'late-perm') {
      // 중지한 뒤에 어댑터가 새 도구 호출을 시도하는 경쟁
      await cancelled
      await new Promise((resolve) => setTimeout(resolve, 100))
      const res = await client.request('session/request_permission', {
        sessionId: 's1',
        options: OPTIONS,
        toolCall: OURS_CLAUDE
      })
      log({ method: 'permission-outcome', outcome: res.outcome })
      return { stopReason: 'cancelled' }
    }
    if (scenario === 'wait-cancel') {
      await cancelled
      return { stopReason: 'cancelled' }
    }
    if (REQUESTS[scenario]) {
      const res = await client.request('session/request_permission', {
        sessionId: 's1',
        options: OPTIONS,
        ...REQUESTS[scenario]
      })
      log({ method: 'permission-outcome', outcome: res.outcome })
      if (res.outcome.outcome !== 'selected') return { stopReason: 'cancelled' }
    }
    await client.notify('session/update', {
      sessionId: 's1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } }
    })
    return { stopReason: 'end_turn' }
  })

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
app.connect(stream)
