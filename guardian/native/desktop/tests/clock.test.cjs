'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {hourPreference,clockLocale} = require('../host/system-clock.cjs');

test('Windows short time and desktop clock overrides take priority over regional defaults',()=>{
  assert.equal(hourPreference('HKEY_CURRENT_USER\\Control Panel\\International\r\n    sShortTime    REG_SZ    h:mm tt\r\n'),true);
  assert.equal(hourPreference('    sShortTime    REG_SZ    HH:mm'),false);
  assert.equal(hourPreference("    sShortTime    REG_SZ    tt h'时'mm'分'"),true);
  assert.equal(hourPreference("'24h'\n"),false);
  assert.equal(hourPreference("'12h'"),true);
  assert.equal(hourPreference('key not found'),undefined);
  assert.equal(hourPreference(''),undefined);
});

test('clock locale respects LC_TIME and ignores display language and invalid locale names',()=>{
  assert.equal(clockLocale({LANG:'fr_FR.UTF-8',LC_TIME:'en_GB.UTF-8'},'de-DE'),'en-GB');
  assert.equal(clockLocale({LC_ALL:'zh_CN.UTF-8',LC_TIME:'en_GB'},'de-DE'),'zh-CN');
  assert.equal(clockLocale({LANG:'C.UTF-8'},'ja-JP'),'ja-JP');
  assert.equal(clockLocale({},'en_US'),'en-US');
});
