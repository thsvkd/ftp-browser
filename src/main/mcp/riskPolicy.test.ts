import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import type { Client } from '@modelcontextprotocol/client'

// LocalFileSystem은 getHomePath() 때문에 electron app을 임포트한다
vi.mock('electron', () => ({ app: { getPath: vi.fn(() => os.tmpdir()) } }))

import { LocalFileSystem } from '../local/LocalFileSystem'
import { classifyCall, RISK_OF, riskOfTool } from './riskPolicy'
import { connectClient, createHarness, type Harness } from './__fixtures__/agentHarness'

let h: Harness
let client: Client
let tmp: string

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'risk-policy-'))
  h = createHarness({ localFs: new LocalFileSystem() })
  client = await connectClient(h.deps)
})

afterEach(async () => {
  await client.close()
  h.db.close()
  await fs.rm(tmp, { recursive: true, force: true })
})

const at = (...parts: string[]): string => path.join(tmp, ...parts)

describe('risk table', () => {
  it('classifies every tool, and an unknown tool as delete', async () => {
    // covers: Test-1398
    const external = (await client.listTools()).tools.map((t) => t.name)
    const builtin = createHarness({ audience: 'builtin' })
    const builtinClient = await connectClient(builtin.deps)
    const all = (await builtinClient.listTools()).tools.map((t) => t.name)
    await builtinClient.close()
    builtin.db.close()

    expect(all).toContain('get_ui_context')
    for (const name of all) expect(Object.keys(RISK_OF), name).toContain(name)
    // 표에 도구가 아닌 이름이 남아 있지 않다
    expect(Object.keys(RISK_OF).sort()).toEqual([...all].sort())
    // 로컬 도구와 get_ui_context는 내장 에이전트에게만 보인다(D1): 외부 에이전트는 자기 셸이 있다
    const builtinOnly = all.filter((name) => name.startsWith('local_') || name === 'get_ui_context')
    expect(builtinOnly).toHaveLength(7)
    expect(external.sort()).toEqual(all.filter((name) => !builtinOnly.includes(name)).sort())

    expect(riskOfTool('delete')).toBe('delete')
    expect(riskOfTool('download')).toBe('write')
    expect(riskOfTool('no_such_tool')).toBe('delete')
    // 객체 프로토타입의 이름도 모르는 도구다
    expect(riskOfTool('toString')).toBe('delete')
  })
})

describe('classifyCall', () => {
  it('upgrades an upload to overwrite only when it replaces a file that exists on the server', async () => {
    // covers: Test-1399
    await fs.writeFile(at('a.txt'), 'a')
    await fs.writeFile(at('b.txt'), 'b')
    h.remote.addDir('/dest').addFile('/dest/a.txt')
    const upload = (names: string[], overwrite?: boolean): Promise<string> =>
      classifyCall(
        'upload',
        { localPaths: names.map((n) => at(n)), remoteDir: '/dest', overwrite },
        h.deps
      )

    expect(await upload(['a.txt'])).toBe('upload')
    expect(await upload(['a.txt'], false)).toBe('upload')
    expect(await upload(['a.txt'], true)).toBe('overwrite')
    expect(await upload(['b.txt'], true)).toBe('upload')
    expect(await upload(['a.txt', 'b.txt'], true)).toBe('overwrite')
  })

  it('treats a remote rename onto an existing name as overwrite', async () => {
    // covers: Test-1399
    h.remote.addDir('/d').addFile('/d/a').addFile('/d/b')
    expect(await classifyCall('rename', { from: '/d/a', to: '/d/b' }, h.deps)).toBe('overwrite')
    expect(await classifyCall('rename', { from: '/d/a', to: '/d/c' }, h.deps)).toBe('write')
  })

  it('rates local delete as delete, and a local rename or copy onto an existing path as overwrite', async () => {
    // covers: Test-1412
    await fs.writeFile(at('a.txt'), 'a')
    await fs.writeFile(at('b.txt'), 'b')
    const args = (to: string): Record<string, unknown> => ({ from: at('a.txt'), to: at(to) })

    expect(await classifyCall('local_delete', { paths: [at('a.txt')] }, h.deps)).toBe('delete')
    expect(await classifyCall('local_rename', args('b.txt'), h.deps)).toBe('overwrite')
    expect(await classifyCall('local_rename', args('c.txt'), h.deps)).toBe('write')
    expect(await classifyCall('local_copy', args('b.txt'), h.deps)).toBe('overwrite')
    expect(await classifyCall('local_copy', args('c.txt'), h.deps)).toBe('write')
  })

  it('does not hide a failed lookup behind a lower risk', async () => {
    // covers: Test-1399
    h.remote.connected = false
    await expect(classifyCall('rename', { from: '/a', to: '/b' }, h.deps)).rejects.toThrow(
      /not connected/i
    )
  })
})
