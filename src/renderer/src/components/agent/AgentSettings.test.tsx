/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { en } from '@renderer/i18n/locales/en'
import { ConfirmDialog } from '@renderer/components/common/ConfirmDialog'
import { useAgentStore } from '@renderer/stores/useAgentStore'
import { AgentSettings } from './AgentSettings'
import { resetAgentStore, stubAgentApi, type AgentApi } from './agentTestHarness'

let api: AgentApi
const FOLDERS = { defaults: ['/Users/me/Documents', '/Users/me/Downloads'], folders: ['/data/x'] }
const draw = async (replies: Record<string, unknown> = {}, ready = '/data/x'): Promise<void> => {
  api = stubAgentApi({
    'agent:allowed-folders': FOLDERS,
    'agent:status': { installed: true, login: 'logged-in' },
    ...replies
  })
  render(
    <>
      <AgentSettings />
      <ConfirmDialog />
    </>
  )
  await screen.findByText(ready)
}

beforeEach(() => resetAgentStore())
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('allowed folders', () => {
  it('lists the built-in folders as read-only and the user’s own with a remove button', async () => {
    // covers: Test-1597
    await draw()
    const list = screen.getByRole('list', { name: en['agent.folders.title'] })
    const rows = within(list).getAllByRole('listitem')
    expect(rows.map((r) => r.textContent)).toEqual([
      `/Users/me/Documents${en['agent.folders.builtin']}`,
      `/Users/me/Downloads${en['agent.folders.builtin']}`,
      '/data/x'
    ])
    expect(within(rows[0]).queryByRole('button')).toBeNull()
    expect(within(rows[2]).getByRole('button', { name: 'Remove /data/x' })).toBeTruthy()
  })

  it('adds the folder picked in the system dialog and removes one', async () => {
    // covers: Test-1597
    await draw({
      'local:selectDirectory': '/Users/me/Pictures',
      'agent:set-allowed-folders': (paths: unknown) => ({ ...FOLDERS, folders: paths })
    })
    fireEvent.click(screen.getByRole('button', { name: en['agent.folders.add'] }))
    await waitFor(() =>
      expect(api.calls('agent:set-allowed-folders')).toEqual([[['/data/x', '/Users/me/Pictures']]])
    )
    await screen.findByText('/Users/me/Pictures')
    fireEvent.click(screen.getByRole('button', { name: 'Remove /data/x' }))
    await waitFor(() =>
      expect(api.calls('agent:set-allowed-folders').at(-1)).toEqual([['/Users/me/Pictures']])
    )
  })

  it('does nothing when the picker is closed without a choice', async () => {
    // covers: Test-1597
    await draw({ 'local:selectDirectory': null })
    fireEvent.click(screen.getByRole('button', { name: en['agent.folders.add'] }))
    await act(async () => undefined)
    expect(api.calls('agent:set-allowed-folders')).toEqual([])
  })

  it('says in a sentence why main refused a folder', async () => {
    // covers: Test-1597
    await draw({
      'local:selectDirectory': '/etc',
      'agent:set-allowed-folders': {
        ...FOLDERS,
        rejected: [
          { path: '/etc', reason: 'FORBIDDEN' },
          { path: 'rel', reason: 'NOT_ABSOLUTE' },
          { path: '/nope', reason: 'NOT_FOUND' },
          { path: '/a.txt', reason: 'NOT_A_FOLDER' }
        ]
      }
    })
    fireEvent.click(screen.getByRole('button', { name: en['agent.folders.add'] }))
    const alert = await screen.findByRole('alert')
    const lines = within(alert)
      .getAllByRole('listitem')
      .map((li) => li.textContent)
    expect(lines).toEqual([
      en['agent.folders.reject.FORBIDDEN'].replace('{{path}}', '/etc'),
      en['agent.folders.reject.NOT_ABSOLUTE'].replace('{{path}}', 'rel'),
      en['agent.folders.reject.NOT_FOUND'].replace('{{path}}', '/nope'),
      en['agent.folders.reject.NOT_A_FOLDER'].replace('{{path}}', '/a.txt')
    ])
    expect(lines.every((l) => !l?.startsWith('agent.'))).toBe(true)
  })
})

describe('removing folders quickly', () => {
  it('saves one change after the other from the latest list, so a second removal keeps the first', async () => {
    // covers: Test-1631
    const two = { defaults: [], folders: ['/data/a', '/data/b'] }
    await draw(
      {
        'agent:allowed-folders': two,
        'agent:set-allowed-folders': async (paths: unknown) => {
          await new Promise((resolve) => setTimeout(resolve, 10))
          return { ...two, folders: paths }
        }
      },
      '/data/a'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Remove /data/a' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove /data/b' }))
    await waitFor(() => expect(api.calls('agent:set-allowed-folders')).toHaveLength(2))
    expect(api.calls('agent:set-allowed-folders')).toEqual([[['/data/b']], [[]]])
    await waitFor(() => expect(useAgentStore.getState().folders?.folders).toEqual([]))
  })
})

describe('confirmations by step', () => {
  it('shows a "customized" marker only on the steps that were changed', async () => {
    // covers: Test-1598
    await draw()
    act(() => useAgentStore.setState({ policy: { preset: 'all', overrides: { read: false } } }))
    expect(screen.getAllByText(en['agent.settings.customized'])).toHaveLength(1)
    const select = screen.getByLabelText(new RegExp(`^${en['agent.risk.read']}`))
    expect((select as HTMLSelectElement).value).toBe('ask')
    expect(
      (screen.getByLabelText(new RegExp(`^${en['agent.risk.write']}`)) as HTMLSelectElement).value
    ).toBe('follow')
  })

  it('sends the choice, and goes through the dialog for overwrite and delete', async () => {
    // covers: Test-1598
    await draw({ 'agent:set-override': { preset: 'all', overrides: {} } })
    fireEvent.change(screen.getByLabelText(new RegExp(`^${en['agent.risk.write']}`)), {
      target: { value: 'ask' }
    })
    await waitFor(() => expect(api.calls('agent:set-override')).toEqual([['write', false]]))

    fireEvent.change(screen.getByLabelText(new RegExp(`^${en['agent.risk.delete']}`)), {
      target: { value: 'auto' }
    })
    const dialog = await screen.findByRole('alertdialog')
    expect(api.calls('agent:set-override')).toHaveLength(1)
    fireEvent.click(within(dialog).getByRole('button', { name: en['agent.confirm.proceed'] }))
    await waitFor(() =>
      expect(api.calls('agent:set-override').at(-1)).toEqual(['delete', true, true])
    )
  })

  it('explains the subscription sign-in and what the read scope and allowed folders mean', async () => {
    // covers: Test-1598
    await draw()
    for (const key of [
      'agent.settings.guideCli',
      'agent.settings.guideApiKey',
      'agent.settings.guideRead',
      'agent.settings.guideFolders'
    ] as const)
      expect(screen.getByText(en[key])).toBeTruthy()
  })
})

describe('sign-in in settings', () => {
  it('offers a sign-out for each provider that is signed in', async () => {
    // covers: Test-1599
    await draw({ 'agent:logout': 'logged-out' })
    const outs = screen.getAllByRole('button', { name: en['agent.login.logout'] })
    expect(outs).toHaveLength(2)
    fireEvent.click(outs[0])
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: en['agent.login.logout']
      })
    )
    await waitFor(() => expect(api.calls('agent:logout')).toEqual([['claude']]))
  })
})
