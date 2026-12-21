import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { createAgentService } from './agentService'
import type { LoginState } from './cliAuth'

function make(): {
  service: ReturnType<typeof createAgentService>
  calls: string[]
  auth: Parameters<typeof createAgentService>[0]['auth'] & object
} {
  const calls: string[] = []
  const auth = {
    claudeStatus: vi.fn(async (): Promise<LoginState> => 'logged-in'),
    claudeLogin: vi.fn(async (): Promise<LoginState> => 'logged-in'),
    codexStatus: vi.fn(async (): Promise<LoginState> => 'logged-in'),
    codexLogin: vi.fn(async (): Promise<LoginState> => 'logged-in')
  }
  const service = createAgentService({
    userDataDir: '/data',
    acquireMcp: async () => ({ url: 'http://x/mcp', token: 't' }),
    activity: { stop: () => calls.push('activity.stop') },
    gate: { cancelAll: () => calls.push('gate.cancelAll') },
    locate: (name) => `/bin/${name}`,
    auth,
    onEvent: () => undefined
  })
  return { service, calls, auth }
}

describe('agentService', () => {
  // covers: Test-1424
  it('stop() ends the running tool calls and every waiting approval card', () => {
    const { service, calls } = make()
    service.stopApp()
    expect(calls.sort()).toEqual(['activity.stop', 'gate.cancelAll'])
  })

  it('gives one runner per provider', () => {
    const { service } = make()
    expect(service.runner('claude')).toBe(service.runner('claude'))
    expect(service.runner('claude')).not.toBe(service.runner('codex'))
  })

  // covers: Test-1422, Test-1434
  it('logs in through the CLI of the provider, Codex in the app-private home', async () => {
    const { service, auth } = make()
    expect(await service.login('claude')).toBe('logged-in')
    expect(auth.claudeLogin).toHaveBeenCalledWith('/bin/claude')
    await service.login('codex', { deviceAuth: true })
    expect(auth.codexLogin).toHaveBeenCalledWith('/bin/codex', join('/data', 'agent', 'codex'), {
      deviceAuth: true
    })
  })

  it('answers "unknown" without a CLI instead of failing', async () => {
    const service = createAgentService({
      userDataDir: '/data',
      acquireMcp: async () => ({ url: '', token: '' }),
      activity: { stop: () => undefined },
      gate: { cancelAll: () => undefined },
      locate: () => null,
      auth: {
        claudeStatus: vi.fn(),
        claudeLogin: vi.fn(),
        codexStatus: vi.fn(),
        codexLogin: vi.fn()
      },
      onEvent: () => undefined
    })
    expect(await service.status('claude')).toBe('unknown')
    expect(await service.login('codex')).toBe('unknown')
  })
})

describe('agentService wiring', () => {
  // covers: Test-1541
  it('a runner [stop] ends the running tool calls and the waiting approval cards too', async () => {
    const { service, calls } = make()
    await service.runner('claude').cancel()
    expect(calls.sort()).toEqual(['activity.stop', 'gate.cancelAll'])
  })

  // covers: Test-1541
  it('dispose() drops every runner so the next call builds a fresh one', () => {
    const { service } = make()
    const before = service.runner('codex')
    service.dispose()
    expect(service.runner('codex')).not.toBe(before)
  })

  // covers: Test-1541
  it('main closes the agent service when the app quits', () => {
    const main = readFileSync(join(__dirname, '..', 'index.ts'), 'utf-8')
    expect(main).toMatch(/will-quit[\s\S]*agentService\.dispose\(\)/)
  })
})
