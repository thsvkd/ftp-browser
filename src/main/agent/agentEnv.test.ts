import { describe, expect, it } from 'vitest'
import { agentEnv } from './agentEnv'

describe('agentEnv', () => {
  // covers: Test-1530
  it('keeps only the allow-listed variables and drops keys, config paths and Node options', () => {
    const env = agentEnv({
      PATH: '/usr/bin',
      HOME: '/Users/a',
      LC_ALL: 'ko_KR.UTF-8',
      https_proxy: 'http://p:1',
      XDG_CONFIG_HOME: '/x',
      ANTHROPIC_API_KEY: 'sk-ant',
      OPENAI_API_KEY: 'sk-oai',
      CLAUDE_CONFIG_DIR: '/c',
      CODEX_HOME: '/h',
      MODEL_PROVIDER: 'x',
      NODE_OPTIONS: '--require /evil.js',
      ELECTRON_RUN_AS_NODE: '0'
    })
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/Users/a',
      LC_ALL: 'ko_KR.UTF-8',
      https_proxy: 'http://p:1',
      XDG_CONFIG_HOME: '/x'
    })
  })

  // covers: Test-1530
  it('lets the variables the app sets win over the user environment', () => {
    const env = agentEnv(
      { PATH: '/usr/bin', CODEX_HOME: '/user/home' },
      { CODEX_HOME: '/app/codex', ELECTRON_RUN_AS_NODE: '1' }
    )
    expect(env).toEqual({ PATH: '/usr/bin', CODEX_HOME: '/app/codex', ELECTRON_RUN_AS_NODE: '1' })
  })
})
