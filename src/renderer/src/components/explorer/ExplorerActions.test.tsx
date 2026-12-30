/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { en } from '@renderer/i18n/locales/en'
import { fromFtpEntry } from '@renderer/lib/explorerEntry'
import { useListingStore } from '@renderer/stores/useListingStore'
import { connectToServer } from '@renderer/lib/sendItems'
import { useServerStore } from '@renderer/stores/useServerStore'
import { useShelfStore } from '@renderer/stores/useShelfStore'
import { useTabsStore } from '@renderer/stores/useTabsStore'
import { invokeCalls } from '@renderer/test/rendererTestUtils'
import type { FtpServer } from '@shared/types/ftp'
import {
  activeTab,
  flush,
  ftp,
  listbox,
  option,
  remoteLoc,
  renderExplorer,
  selectedNames,
  server,
  setConnection,
  setupExplorer,
  type ExplorerHarness
} from './explorerTestHarness'

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() })
}))

let h: ExplorerHarness
beforeEach(async () => {
  // jsdom은 blur 중에 hasFocus()가 거짓이다. 실제로 활성인 창처럼 답하게 한다
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  h = setupExplorer({
    remote: {
      '/p': [ftp('a.txt'), ftp('b.jpg'), ftp('c.jpg'), ftp('old', { dir: true })],
      '/p/old': [ftp('in.txt')],
      '/q': [ftp('x.txt')]
    }
  })
  await renderExplorer(remoteLoc('/p'))
})
afterEach(() => {
  cleanup()
  h.restore()
  vi.restoreAllMocks()
})

const nameBox = (): HTMLElement => screen.getByRole('textbox', { name: en['menu.newName'] })
const pathBox = (): HTMLElement => screen.getByRole('textbox', { name: en['path.edit'] })
const key = (name: string, init = {}): boolean =>
  fireEvent.keyDown(listbox(), { key: name, ...init })
async function rename(name: string): Promise<HTMLElement> {
  fireEvent.click(option(name))
  key('F2')
  await flush()
  return nameBox()
}
/** 삭제를 시작하고, 끝낼 때 부를 함수를 돌려준다 */
async function startDelete(name: string): Promise<(result: unknown) => Promise<void>> {
  let finish!: (result: unknown) => void
  h.handlers['ftp:deleteBatch'] = () => new Promise((resolve) => (finish = resolve))
  fireEvent.click(option(name))
  key('Delete')
  await flush()
  return async (result) => {
    await act(async () => finish(result))
    await flush()
  }
}
const OK = { success: true, data: undefined }

describe('focus after an edit ends', () => {
  it('stays where the user clicked instead of returning to the pane being renamed or edited', async () => {
    // covers: Test-1663
    const other = document.createElement('input')
    document.body.append(other)
    try {
      for (const open of [
        () => rename('a.txt'),
        async () => {
          key('l', { ctrlKey: true })
          return pathBox()
        }
      ]) {
        const box = await open()
        expect(document.activeElement).toBe(box)
        // blur 처리 중에 포커스를 되돌리면 Chromium은 클릭이 옮기던 포커스를 버린다
        let during: Element | null = null
        const watch = (): void => void (during = document.activeElement)
        listbox().addEventListener('focus', watch)
        act(() => other.focus())
        await flush()
        listbox().removeEventListener('focus', watch)
        expect(during).toBeNull()
        expect(document.activeElement).toBe(other)
      }
    } finally {
      other.remove()
    }
    // 갈 곳이 없으면 목록으로 돌아온다
    const box = await rename('a.txt')
    fireEvent.keyDown(box, { key: 'Escape' })
    await flush()
    expect(document.activeElement).toBe(listbox())
  })
})

describe('a delete that finishes late', () => {
  it('does not submit a name being typed', async () => {
    // covers: Test-1664
    const finish = await startDelete('a.txt')
    const box = await rename('c.jpg')
    fireEvent.change(box, { target: { value: 'hal' } })
    await finish(OK)
    expect(invokeCalls(h.invoke, 'ftp:rename')).toEqual([])
    expect(document.activeElement).toBe(nameBox())
  })

  it('leaves a selection made since then, and keeps the shelf when it failed', async () => {
    // covers: Test-1664
    const shelved = fromFtpEntry(ftp('a.txt'), '/p', server())
    act(() => void useShelfStore.getState().add([shelved]))
    const count = useShelfStore.getState().items.length
    const finish = await startDelete('a.txt')
    act(() => useTabsStore.getState().navigate(remoteLoc('/q')))
    await flush()
    fireEvent.click(option('x.txt'))
    await finish({ success: false, error: '550 denied' })
    expect(selectedNames()).toEqual(['x.txt'])
    expect(useShelfStore.getState().items).toHaveLength(count)
  })
})

describe('a rename the server answers late', () => {
  async function renameLate(): Promise<() => Promise<void>> {
    let answer!: (result: unknown) => void
    h.handlers['ftp:rename'] = () => new Promise((resolve) => (answer = resolve))
    const box = await rename('a.txt')
    fireEvent.change(box, { target: { value: 'a2.txt' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await flush()
    return async () => {
      h.handlers['ftp:list'] = () => ({
        success: true,
        data: { path: '/p', entries: [ftp('a2.txt'), ftp('c.jpg')] }
      })
      await act(async () => answer(OK))
      await flush()
    }
  }

  it('selects the renamed item, but not when the user has picked another one meanwhile', async () => {
    // covers: Test-1695
    await (
      await renameLate()
    )()
    expect(selectedNames()).toEqual(['a2.txt'])
  })

  it('leaves the later choice alone, so Delete acts on what the user sees selected', async () => {
    // covers: Test-1695
    const finish = await renameLate()
    fireEvent.click(option('c.jpg'))
    await finish()
    expect(selectedNames()).toEqual(['c.jpg'])
    key('Delete')
    await flush()
    expect(invokeCalls(h.invoke, 'ftp:deleteBatch').at(-1)?.[1]).toEqual([
      { path: '/p/c.jpg', isDirectory: false }
    ])
  })
})

describe('Korean input', () => {
  it('does not submit a rename, a path or a find while a syllable is being composed', async () => {
    // covers: Test-1665
    const composing = { key: 'Enter', isComposing: true, keyCode: 229 }
    const box = await rename('old')
    fireEvent.change(box, { target: { value: '사진' } })
    fireEvent.keyDown(box, composing)
    await flush()
    expect(invokeCalls(h.invoke, 'ftp:rename')).toEqual([])
    expect(nameBox()).toBe(box)
    fireEvent.keyDown(box, { key: 'Enter' })
    await flush()
    expect(invokeCalls(h.invoke, 'ftp:rename')).toHaveLength(1)

    key('l', { ctrlKey: true })
    const path = pathBox()
    fireEvent.change(path, { target: { value: '/q' } })
    fireEvent.keyDown(path, composing)
    await flush()
    expect(activeTab().loc.path).toBe('/p')

    fireEvent.keyDown(path, { key: 'Escape' })
    await flush()
    key('f', { ctrlKey: true })
    const find = screen.getByRole('textbox', { name: en['filter.find'] })
    find.focus()
    fireEvent.keyDown(find, composing)
    expect(document.activeElement).toBe(find)
  })
})

describe('the open preview', () => {
  it('stays on the same photo when an earlier one arrives, and closes when its file is gone', async () => {
    // covers: Test-1666
    const refresh = async (names: string[]): Promise<void> => {
      h.remote['/p'] = names.map((n) => ftp(n))
      await act(() => useListingStore.getState().load(remoteLoc('/p')))
      await flush()
    }
    fireEvent.click(option('c.jpg'))
    key(' ')
    await flush()
    expect(screen.getByRole('dialog', { name: 'Preview: c.jpg' })).toBeTruthy()
    await refresh(['a.jpg', 'a.txt', 'b.jpg', 'c.jpg'])
    expect(screen.getByRole('dialog', { name: 'Preview: c.jpg' })).toBeTruthy()

    await refresh(['a.jpg', 'b.jpg'])
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(listbox())
    // 같은 이름이 다시 생겨도 저절로 열리지 않는다
    await refresh(['a.jpg', 'b.jpg', 'c.jpg'])
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('a typed path', () => {
  it('does not move the tab when the input was closed before the folder answered', async () => {
    // covers: Test-1667
    let answer!: (result: unknown) => void
    key('l', { ctrlKey: true })
    const box = pathBox()
    fireEvent.change(box, { target: { value: '/q' } })
    h.handlers['ftp:list'] = () => new Promise((resolve) => (answer = resolve))
    fireEvent.keyDown(box, { key: 'Enter' })
    fireEvent.keyDown(box, { key: 'Escape' })
    await act(async () => answer({ success: true, data: { path: '/q', entries: [ftp('x.txt')] } }))
    await flush()
    expect(activeTab().loc.path).toBe('/p')
  })
})

describe('a path that is still loading', () => {
  it('opens even when the user looks at another app meanwhile', async () => {
    // covers: Test-1697
    let answer!: (result: unknown) => void
    key('l', { ctrlKey: true })
    const box = pathBox()
    fireEvent.change(box, { target: { value: '/q' } })
    h.handlers['ftp:list'] = () => new Promise((resolve) => (answer = resolve))
    fireEvent.keyDown(box, { key: 'Enter' })
    // 다른 앱으로 옮기면 activeElement는 그대로인 채 blur만 온다
    fireEvent.blur(box)
    await act(async () => answer({ success: true, data: { path: '/q', entries: [ftp('x.txt')] } }))
    await flush()
    expect(activeTab().loc.path).toBe('/q')
  })
})

describe('Reconnect', () => {
  it('does not put its folder into the server that is being connected', () => {
    // covers: Test-1696
    const saved = (id: number, host: string): FtpServer => ({
      id,
      name: host,
      host,
      port: 21,
      username: 'carol',
      secure: false,
      hasPassword: true
    })
    const servers = [saved(7, 'a.lan'), saved(8, 'b.lan')]
    useServerStore.setState({ servers, connecting: false })
    useServerStore.getState().select(servers[0])
    useServerStore.setState({ connecting: true })
    const draft = useServerStore.getState().draft
    connectToServer('carol@b.lan:21', '/b/folder')
    expect(useServerStore.getState().draft).toEqual(draft)
    useServerStore.setState({ connecting: false })
  })

  it('reopens the folder of its own tab, not the last folder visited on that server', async () => {
    // covers: Test-1668
    const saved: FtpServer = {
      id: 7,
      name: 'Studio',
      host: 'c.lan',
      port: 21,
      username: 'carol',
      secure: false,
      hasPassword: true
    }
    const C = 'carol@c.lan:21'
    useServerStore.setState({ servers: [saved], connecting: false })
    h.handlers['ftp:getRecentServers'] = () => ({ success: true, data: [saved] })
    h.handlers['ftp:getRecentPaths'] = () => ({ success: true, data: [{ path: '/q' }] })
    act(() => useTabsStore.getState().navigate({ side: 'remote', path: '/p', server: C }))
    await flush()
    act(() => setConnection(C, 'error'))
    await flush()

    fireEvent.click(screen.getByRole('button', { name: en['explorer.reconnect'] }))
    await flush()
    expect(invokeCalls(h.invoke, 'ftp:connect').length).toBeGreaterThan(0)
    expect(activeTab().loc).toMatchObject({ server: C, path: '/p' })
  })
})
