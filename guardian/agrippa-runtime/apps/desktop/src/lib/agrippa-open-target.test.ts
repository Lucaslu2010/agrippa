import { describe, expect, it } from 'vitest'

import {
  normalizeAgrippaOpenString,
  pathFromAgrippaDeepLink,
  pathFromOpenDeepLink,
  resolveAgrippaOpenPath
} from './agrippa-open-target'

describe('normalizeAgrippaOpenString', () => {
  it('accepts hash-router paths and strips a leading hash', () => {
    expect(normalizeAgrippaOpenString('/index-network/intent/1')).toBe('/index-network/intent/1')
    expect(normalizeAgrippaOpenString('#/index-network/intent/1')).toBe('/index-network/intent/1')
  })

  it('maps plugin-scoped agrippa:// deep links to the same path', () => {
    expect(normalizeAgrippaOpenString('agrippa://index-network/intent/1')).toBe('/index-network/intent/1')
    expect(normalizeAgrippaOpenString('agrippa://index-network/intent/1?focus=true')).toBe(
      '/index-network/intent/1?focus=true'
    )
  })

  it('maps agrippa://open/… deep links by stripping the open host', () => {
    expect(normalizeAgrippaOpenString('agrippa://open/index-network/intent/1')).toBe('/index-network/intent/1')
    expect(normalizeAgrippaOpenString('agrippa://open/settings/plugins')).toBe('/settings/plugins')
  })

  it('rejects reserved agrippa kinds and unsafe paths', () => {
    expect(normalizeAgrippaOpenString('agrippa://blueprint/morning-brief')).toBeNull()
    expect(normalizeAgrippaOpenString('agrippa://plugin/install')).toBeNull()
    expect(normalizeAgrippaOpenString('https://example.com/x')).toBeNull()
    expect(normalizeAgrippaOpenString('/../etc/passwd')).toBeNull()
    expect(normalizeAgrippaOpenString('index-network')).toBeNull()
  })
})

describe('resolveAgrippaOpenPath', () => {
  it('merges structured path + params', () => {
    expect(resolveAgrippaOpenPath({ path: '/index-network/intent/1', params: { focus: 'true' } })).toBe(
      '/index-network/intent/1?focus=true'
    )
  })

  it('resolves href the same as a bare string', () => {
    expect(resolveAgrippaOpenPath({ href: 'agrippa://index-network/intent/1' })).toBe('/index-network/intent/1')
  })
})

describe('pathFromAgrippaDeepLink', () => {
  it('builds the navigate path from a plugin-scoped deep-link payload', () => {
    expect(pathFromAgrippaDeepLink('index-network', 'intent/1')).toBe('/index-network/intent/1')
  })

  it('builds the navigate path from agrippa://open/… payloads', () => {
    expect(pathFromOpenDeepLink('index-network/intent/1')).toBe('/index-network/intent/1')
    expect(pathFromAgrippaDeepLink('open', 'agent/42')).toBe('/agent/42')
  })

  it('ignores reserved kinds', () => {
    expect(pathFromAgrippaDeepLink('blueprint', 'morning-brief')).toBeNull()
    expect(pathFromAgrippaDeepLink('plugin', 'install')).toBeNull()
    expect(pathFromAgrippaDeepLink('skill', 'install')).toBeNull()
  })
})
