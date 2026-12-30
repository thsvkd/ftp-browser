import { describe, expect, it } from 'vitest'
import {
  appendMessage,
  cancelTools,
  denyTool,
  groupSteps,
  MAX_MESSAGE_CHARS,
  MAX_MESSAGES,
  nextId,
  reduceTranscript,
  steerState,
  type AgentMessage
} from './agentTranscript'
import type { AgentRunnerEvent } from '@shared/types/agent'

type Event = AgentRunnerEvent['event']
const text = (t: string, messageId?: string): Event => ({ type: 'text', text: t, messageId })
const tool = (id: string, status: string, over: Partial<Event> = {}): Event =>
  ({ type: 'tool', id, status, ...over }) as Event
const READY: Event = { type: 'state', state: 'ready' }

/** 이벤트와 끼워 넣는 말(`steer`)을 차례로 넣고 `누구: 글 [대기]` 줄로 돌려준다 */
function play(...steps: Array<Event | { steer: string } | { user: string }>): string[] {
  let list: AgentMessage[] = []
  steps.forEach((s, i) => {
    if ('type' in s) list = reduceTranscript(list, s, i * 1000)
    else if ('user' in s) list = appendMessage(list, { id: nextId(), kind: 'user', text: s.user })
    else
      list = appendMessage(list, {
        id: nextId(),
        kind: 'user',
        text: s.steer,
        pending: steerState(list)
      })
  })
  return list.map((m) =>
    m.kind === 'tool'
      ? `tool ${m.toolId} ${m.status}`
      : `${m.kind}: ${m.text}${m.kind === 'user' && m.pending ? ' [waiting]' : ''}`
  )
}

describe('reduceTranscript', () => {
  it('joins pieces of one message, and starts a new one when the message id changes', () => {
    // covers: Test-1678
    expect(
      play({ user: 'hi' }, text('a', 'm1'), text('b', 'm1'), text('c', 'm2'), text('d', 'm2'))
    ).toEqual(['user: hi', 'agent: ab', 'agent: cd'])
    // 번호를 주지 않는 어댑터는 이어진 글을 한 답으로 본다
    expect(play(text('a'), text('b'), tool('t', 'pending'), text('c'))).toEqual([
      'agent: ab',
      'tool t pending',
      'agent: c'
    ])
  })

  it('times a tool from its first event to its end and keeps what an update leaves out', () => {
    // covers: Test-1678
    let list = reduceTranscript([], tool('t', 'pending', { title: 'x: rename' } as never), 1000)
    list = reduceTranscript(
      list,
      { type: 'tool', id: 't', tool: 'rename', target: '/a → /b' },
      1500
    )
    list = reduceTranscript(list, tool('t', 'completed'), 3400)
    list = reduceTranscript(list, tool('t', 'completed'), 9000)
    expect(list).toEqual([
      {
        id: expect.any(Number),
        kind: 'tool',
        toolId: 't',
        title: 'x: rename',
        status: 'completed',
        tool: 'rename',
        target: '/a → /b',
        startedAt: 1000,
        endedAt: 3400
      }
    ])
  })

  it('marks a tool that never reported its end as stopped when the turn ends', () => {
    // covers: Test-1678
    expect(play(tool('a', 'completed'), tool('b', 'in_progress'), READY)).toEqual([
      'tool a completed',
      'tool b cancelled'
    ])
  })

  it('keeps the limits on messages and characters, and unchanged messages stay the same object', () => {
    // covers: Test-1678
    let list: AgentMessage[] = []
    for (let i = 0; i < MAX_MESSAGES + 5; i++) list = reduceTranscript(list, text('x', `m${i}`), i)
    expect(list).toHaveLength(MAX_MESSAGES)
    const grown = reduceTranscript(list, text('y'.repeat(MAX_MESSAGE_CHARS + 9), 'big'), 0)
    expect((grown.at(-1) as { text: string }).text).toHaveLength(MAX_MESSAGE_CHARS)
    expect(grown[0]).toBe(list[1])
  })
})

describe('a tool the user ended', () => {
  it('stays stopped or denied when the agent then reports it as failed', () => {
    // covers: Test-1678
    const start = [tool('a', 'in_progress', { tool: 'delete' } as never), tool('b', 'pending')]
    const live = start.reduce((all, e) => reduceTranscript(all, e, 0), [] as AgentMessage[])
    const late = (list: AgentMessage[]): string[] =>
      ['a', 'b']
        .reduce((all, id) => reduceTranscript(all, tool(id, 'failed'), 9), list)
        .map((m) => (m.kind === 'tool' ? m.status : m.kind))
    expect(late(cancelTools(live, 5))).toEqual(['cancelled', 'cancelled'])
    expect(late(denyTool(live, 'delete', 5))).toEqual(['denied', 'failed'])
  })
})

describe('a message steered into a running turn', () => {
  it('waits below the text being written, and moves above the next new message', () => {
    // covers: Test-1679
    const start = [{ user: 'q' }, text('one', 'm1'), { steer: 's' }, text(' more', 'm1')] as const
    expect(play(...start)).toEqual(['user: q', 'agent: one more', 'user: s [waiting]'])
    expect(play(...start, text('two', 'm2'))).toEqual([
      'user: q',
      'agent: one more',
      'user: s',
      'agent: two'
    ])
  })

  it('is delivered by the first step after a running tool ends, not by what was already under way', () => {
    // covers: Test-1679
    const start = [tool('a', 'in_progress'), { steer: 's' }] as const
    // 함께 시작한 다른 도구는 이 메시지를 읽기 전에 부른 것이다
    expect(play(...start, tool('b', 'in_progress'))).toEqual([
      'tool a in_progress',
      'tool b in_progress',
      'user: s [waiting]'
    ])
    expect(play(...start, tool('a', 'completed'), tool('c', 'pending'))).toEqual([
      'tool a completed',
      'user: s',
      'tool c pending'
    ])
    expect(play(...start, tool('a', 'completed'), text('ok', 'm1'))).toEqual([
      'tool a completed',
      'user: s',
      'agent: ok'
    ])
  })

  it('sent before the first word: the answer already under way comes first', () => {
    // covers: Test-1679
    expect(play({ user: 'q' }, { steer: 's' }, text('one', 'm1'))).toEqual([
      'user: q',
      'agent: one',
      'user: s [waiting]'
    ])
    expect(play({ user: 'q' }, { steer: 's' }, text('one', 'm1'), text('two', 'm2'))).toEqual([
      'user: q',
      'agent: one',
      'user: s',
      'agent: two'
    ])
  })

  it('stops waiting when the turn ends, but a message that was never sent keeps waiting', () => {
    // covers: Test-1679
    expect(play(text('one', 'm1'), { steer: 's' }, READY)).toEqual(['agent: one', 'user: s'])
    const queued = appendMessage([], { id: 1, kind: 'user', text: 'later', pending: 'queued' })
    const after = [text('a', 'm1'), tool('t', 'completed'), text('b', 'm2'), READY].reduce(
      (list, e) => reduceTranscript(list, e, 0),
      queued
    )
    expect(after.at(-1)).toEqual({ id: 1, kind: 'user', text: 'later', pending: 'queued' })
  })
})

describe('groupSteps', () => {
  it('puts tool calls in a row into one group and splits them at any other message', () => {
    // covers: Test-1686
    const list = [
      tool('a', 'completed'),
      tool('b', 'failed'),
      text('x'),
      tool('c', 'pending')
    ].reduce((all, e) => reduceTranscript(all, e, 0), [] as AgentMessage[])
    expect(
      groupSteps(list).map((i) => (i.kind === 'steps' ? i.steps.map((s) => s.toolId) : i.kind))
    ).toEqual([['a', 'b'], 'agent', ['c']])
  })
})
