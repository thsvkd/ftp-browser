/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { en } from '@renderer/i18n/locales/en'
import { confirmDialog, useConfirmStore } from '@renderer/stores/useConfirmStore'
import { useSettingsStore } from '@renderer/stores/useSettingsStore'
import { ConfirmDialog } from './ConfirmDialog'

const ask = (focusCancel?: boolean): void => {
  render(<ConfirmDialog />)
  act(() => {
    void confirmDialog({ title: 'Sure?', confirmLabel: 'Go', destructive: true, focusCancel })
  })
}

beforeEach(() => useSettingsStore.setState({ language: 'en' }))
afterEach(() => {
  cleanup()
  useConfirmStore.setState({ request: null })
})

describe('confirm dialog first focus', () => {
  it('starts on Cancel when the question asks for it, so two Enter presses cannot confirm it', () => {
    // covers: Test-1621
    ask(true)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: en['common.cancel'] }))
  })

  it('keeps the confirm button first for the everyday delete confirmation (Delete, then Enter)', () => {
    // covers: Test-1621
    ask()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Go' }))
  })
})
