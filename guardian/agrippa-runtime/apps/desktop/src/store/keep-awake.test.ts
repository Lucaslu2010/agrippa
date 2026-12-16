import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { storedBoolean } from '@/lib/storage'

import { $keepAwake, setKeepAwake } from './keep-awake'

const KEY = 'agrippa.desktop.keepAwake.v1'
const desktopWindow = window as unknown as { agrippaDesktop?: Window['agrippaDesktop'] }
const initialAgrippaDesktop = desktopWindow.agrippaDesktop
const setKeepAwakeBridge = vi.fn()

beforeEach(() => {
  desktopWindow.agrippaDesktop = { setKeepAwake: setKeepAwakeBridge } as unknown as Window['agrippaDesktop']
  setKeepAwake(false)
  setKeepAwakeBridge.mockClear()
})

afterEach(() => {
  desktopWindow.agrippaDesktop = initialAgrippaDesktop
})

describe('keep-awake store', () => {
  it('persists the pref and mirrors it to the main process', () => {
    setKeepAwake(true)
    expect($keepAwake.get()).toBe(true)
    expect(storedBoolean(KEY, false)).toBe(true)
    expect(setKeepAwakeBridge).toHaveBeenLastCalledWith(true)

    setKeepAwake(false)
    expect(storedBoolean(KEY, true)).toBe(false)
    expect(setKeepAwakeBridge).toHaveBeenLastCalledWith(false)
  })
})
