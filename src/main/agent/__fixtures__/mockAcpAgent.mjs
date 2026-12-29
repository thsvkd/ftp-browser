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

// 실제 어댑터처럼 권한 방식(`mode`)도 함께 알린다: 앱은 이것을 보이지도 바꾸지도 않아야 한다
const values = { mode: 'default', model: 'default', effort: 'medium' }
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const select = (id, category, options) => ({
  id,
  name: id,
  category,
  type: 'select',
  currentValue: values[id],
  options: options.map((value) => ({ value, name: value.toUpperCase() }))
})
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const config = () => [
  select('mode', 'mode', ['default', 'bypassPermissions']),
  select('model', 'model', ['default', 'sonnet', 'haiku']),
  // 가벼운 모델은 깊이를 고를 수 없다
  select('effort', 'thought_level', values.model === 'haiku' ? ['default'] : ['low', 'medium'])
]

// 실제 어댑터(claude-agent-acp, codex-acp)가 보내는 도구 이벤트의 모양
const TOOL_UPDATES = {
  'tools-claude': [
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'c1',
      title: 'ftp-browser: list_directory',
      name: 'mcp__ftp-browser__list_directory',
      status: 'pending',
      rawInput: {}
    },
    { sessionUpdate: 'tool_call_update', toolCallId: 'c1', rawInput: { path: '/photos' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'c2',
      title: 'other: read',
      name: 'mcp__other__read',
      status: 'pending',
      rawInput: { path: '/etc/passwd' }
    }
  ],
  'tools-codex': [
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'x1',
      title: 'ftp-browser: rename',
      status: 'in_progress',
      rawInput: { server: 'ftp-browser', tool: 'rename', arguments: { from: '/a', to: '/b' } }
    },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'x2',
      title: 'other: read',
      status: 'in_progress',
      rawInput: { server: 'other', tool: 'read', arguments: { path: '/etc' } }
    }
  ]
}

// SIGTERM을 무시하는 어댑터(끊기 시험)
if (scenario === 'ignore-term') process.on('SIGTERM', () => undefined)
let prompts = 0
let cancelNow
const cancelled = new Promise((resolve) => (cancelNow = resolve))

const app = agent()
  .onRequest('initialize', async ({ params }) => {
    log({ method: 'initialize', params })
    if (scenario === 'hang-init') await new Promise(() => undefined)
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {},
      authMethods: [],
      ...(scenario.startsWith('steer') ? { _meta: { steering: { supported: true } } } : {})
    }
  })
  .onRequest('session/new', async ({ params }) => {
    log({ method: 'session/new', params })
    if (scenario === 'auth-new') throw RequestError.authRequired()
    if (scenario === 'slow-new') await new Promise((resolve) => setTimeout(resolve, 400))
    return {
      sessionId: 's1',
      ...(scenario.startsWith('options') ? { configOptions: config() } : {})
    }
  })
  .onRequest('session/set_config_option', async ({ params }) => {
    log({ method: 'session/set_config_option', params })
    if (scenario === 'options-fail') throw RequestError.internalError()
    values[params.configId] = params.value
    return { configOptions: config() }
  })
  .onRequest(
    '_session/steering',
    (params) => params,
    async ({ params, client }) => {
      log({ method: '_session/steering', params })
      if (scenario === 'steer-fail') throw RequestError.internalError()
      if (scenario === 'steer-idle') return { outcome: 'promptRequired', reason: 'noRunningTurn' }
      await client.notify('session/update', {
        sessionId: 's1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm2',
          content: { type: 'text', text: 'steered' }
        }
      })
      return { outcome: 'injected' }
    }
  )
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
    for (const update of TOOL_UPDATES[scenario] ?? [])
      await client.notify('session/update', { sessionId: 's1', update })
    if (scenario === 'wait-cancel' || scenario.startsWith('steer')) {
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
      update: {
        sessionUpdate: 'agent_message_chunk',
        ...(TOOL_UPDATES[scenario] ? { messageId: 'm1' } : {}),
        content: { type: 'text', text: 'hello' }
      }
    })
    return { stopReason: 'end_turn' }
  })

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
app.connect(stream)
