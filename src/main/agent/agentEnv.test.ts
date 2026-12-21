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
    // PATH는 허용 목록 안이라 두 쪽에 모두 있다. 순서가 뒤집히면 사용자 값이 이긴다.
    const env = agentEnv(
      { PATH: '/user/bin', ELECTRON_RUN_AS_NODE: '0' },
      { PATH: '/app/bin', ELECTRON_RUN_AS_NODE: '1' }
    )
    expect(env).toEqual({ PATH: '/app/bin', ELECTRON_RUN_AS_NODE: '1' })
  })

  // covers: Test-1544
  it('passes the Codex CA variable by its exact name only', () => {
    const env = agentEnv({
      CODEX_CA_CERTIFICATE: '/ca.pem',
      CODEX_CA_CERTIFICATE_X: 'x',
      CODEX_API_KEY: 'k',
      CODEX_HOME: '/h'
    })
    expect(env).toEqual({ CODEX_CA_CERTIFICATE: '/ca.pem' })
  })

  // covers: Test-1554
  it('keeps the Windows, display and XDG variables the CLIs need, but not other XDG ones', () => {
    const keep = [
      'USERNAME',
      'HOMEDRIVE',
      'HOMEPATH',
      'ProgramFiles',
      'ProgramData',
      'XAUTHORITY',
      'BROWSER',
      'DISPLAY',
      'WAYLAND_DISPLAY',
      'XDG_RUNTIME_DIR',
      'DBUS_SESSION_BUS_ADDRESS',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
      'CLAUDE_CODE_GIT_BASH_PATH'
    ]
    const base = Object.fromEntries(
      [...keep, 'XDG_SECRET', 'CLAUDE_CODE_OAUTH_TOKEN'].map((k) => [k, 'v'])
    )
    expect(Object.keys(agentEnv(base)).sort()).toEqual([...keep].sort())
  })
})
