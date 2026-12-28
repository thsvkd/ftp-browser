import { describe, expect, it } from 'vitest'
import { createUiContextStore, type UiContext } from './uiContext'

const ctx = (tabs: Array<{ kind: 'local' | 'remote'; path: string }>): UiContext => ({
  active: { kind: 'remote', server: 'me@nas:21', path: '/a' },
  selection: [],
  tabs
})

describe('createUiContextStore', () => {
  // covers: Test-1579
  it('hands out only the local tab folders that main opened itself, read at the time of the call', () => {
    const listed = new Set(['/home/me/photos'])
    const store = createUiContextStore((p) => listed.has(p))
    store.set(
      ctx([
        { kind: 'local', path: '/home/me/photos' },
        { kind: 'local', path: '/etc' },
        { kind: 'remote', path: '/pub' }
      ])
    )
    expect(store.get()?.tabs).toEqual([
      { kind: 'local', path: '/home/me/photos' },
      { kind: 'remote', path: '/pub' }
    ])

    // 목록을 읽기 전에 탭 정보가 먼저 와도, 그 뒤 읽으면 허용된다
    listed.add('/etc')
    expect(store.get()?.tabs?.map((t) => t.path)).toContain('/etc')
  })

  // covers: Test-1579
  it('drops Windows network and device paths even when they were listed, and trusts nothing by default', () => {
    const win = createUiContextStore(() => true, 'win32')
    win.set(
      ctx([
        { kind: 'local', path: '\\\\evil\\share' },
        { kind: 'local', path: '//evil/share' },
        { kind: 'local', path: '\\\\?\\C:\\x' },
        { kind: 'local', path: 'C:\\Users\\me\\Pictures' }
      ])
    )
    expect(win.get()?.tabs?.map((t) => t.path)).toEqual(['C:\\Users\\me\\Pictures'])

    const none = createUiContextStore()
    none.set(ctx([{ kind: 'local', path: '/home/me' }]))
    expect(none.get()?.tabs).toEqual([])
  })
})
