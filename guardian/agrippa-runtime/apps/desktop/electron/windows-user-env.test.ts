import assert from 'node:assert/strict'

import { test } from 'vitest'

import { expandWindowsEnvRefs, parseRegQueryValue, readWindowsUserEnvVar } from './windows-user-env'

// ── parseRegQueryValue ─────────────────────────────────────────────────────

test('parseRegQueryValue extracts a REG_SZ value', () => {
  const out = ['', 'HKEY_CURRENT_USER\\Environment', '    AGRIPPA_HOME    REG_SZ    F:\\Agrippa\\data', ''].join('\r\n')
  assert.equal(parseRegQueryValue(out, 'AGRIPPA_HOME'), 'F:\\Agrippa\\data')
})

test('parseRegQueryValue matches the name case-insensitively', () => {
  const out = 'HKEY_CURRENT_USER\\Environment\r\n    Agrippa_Home    REG_EXPAND_SZ    %USERPROFILE%\\h\r\n'
  assert.equal(parseRegQueryValue(out, 'AGRIPPA_HOME'), '%USERPROFILE%\\h')
})

test('parseRegQueryValue preserves spaces inside the value', () => {
  const out = '    AGRIPPA_HOME    REG_SZ    C:\\Program Files\\Agrippa\r\n'
  assert.equal(parseRegQueryValue(out, 'AGRIPPA_HOME'), 'C:\\Program Files\\Agrippa')
})

test('parseRegQueryValue returns null when the value line is absent', () => {
  const out = 'HKEY_CURRENT_USER\\Environment\r\n    Path    REG_SZ    C:\\x\r\n'
  assert.equal(parseRegQueryValue(out, 'AGRIPPA_HOME'), null)
  assert.equal(parseRegQueryValue('', 'AGRIPPA_HOME'), null)
  assert.equal(parseRegQueryValue('garbage', 'AGRIPPA_HOME'), null)
})

// ── expandWindowsEnvRefs ───────────────────────────────────────────────────

test('expandWindowsEnvRefs expands %VAR% case-insensitively', () => {
  assert.equal(expandWindowsEnvRefs('%UserProfile%\\h', { USERPROFILE: 'C:\\Users\\jeff' }), 'C:\\Users\\jeff\\h')
})

test('expandWindowsEnvRefs leaves literal paths and unknown refs intact', () => {
  assert.equal(expandWindowsEnvRefs('F:\\Agrippa\\data', {}), 'F:\\Agrippa\\data')
  assert.equal(expandWindowsEnvRefs('%NOPE%\\x', {}), '%NOPE%\\x')
})

// ── readWindowsUserEnvVar ──────────────────────────────────────────────────

test('readWindowsUserEnvVar returns null off Windows without spawning', () => {
  let spawned = false

  const exec = () => {
    spawned = true

    return ''
  }

  assert.equal(readWindowsUserEnvVar('AGRIPPA_HOME', { platform: 'linux', exec }), null)
  assert.equal(spawned, false)
})

test('readWindowsUserEnvVar queries HKCU\\Environment and expands the value', () => {
  const calls = []

  const exec = (cmd, args) => {
    calls.push([cmd, args])

    return 'HKEY_CURRENT_USER\\Environment\r\n    AGRIPPA_HOME    REG_EXPAND_SZ    %DRIVE%\\Agrippa\r\n'
  }

  const value = readWindowsUserEnvVar('AGRIPPA_HOME', {
    platform: 'win32',
    env: { DRIVE: 'F:' },
    exec
  })

  assert.equal(value, 'F:\\Agrippa')
  assert.deepEqual(calls, [['reg', ['query', 'HKCU\\Environment', '/v', 'AGRIPPA_HOME']]])
})

test('readWindowsUserEnvVar returns null when reg exits non-zero (value missing)', () => {
  const exec = () => {
    throw new Error('reg exited 1')
  }

  assert.equal(readWindowsUserEnvVar('AGRIPPA_HOME', { platform: 'win32', exec }), null)
})

test('readWindowsUserEnvVar returns null for an empty value', () => {
  const exec = () => '    AGRIPPA_HOME    REG_SZ    \r\n'
  assert.equal(readWindowsUserEnvVar('AGRIPPA_HOME', { platform: 'win32', exec }), null)
})
