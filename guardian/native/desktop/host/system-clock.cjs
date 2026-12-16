'use strict';

const {execFile} = require('node:child_process');
const {join} = require('node:path');

function clockLocale(env, system) {
  for (const raw of [env.LC_ALL || env.LC_TIME || env.LANG, system]) {
    if (!raw) continue;
    const locale = raw.split(/[.@]/)[0].replaceAll('_','-');
    try {
      const [supported] = Intl.DateTimeFormat.supportedLocalesOf(locale);
      if (supported) return supported;
    } catch { /* Some POSIX locale names have no BCP 47 equivalent. */ }
  }
}

function hourPreference(output) {
  const value = output.trim();
  if (value === "'12h'" || value === "'24h'") return value === "'12h'";
  const pattern = value.match(/\bsShortTime\s+REG_SZ\s+(.+)/i)?.[1];
  const hour = pattern?.replace(/'[^']*'/g,'').match(/[hH]/)?.[0];
  return hour && hour === 'h';
}

// Query only the system's clock preference. A desktop session without a
// settings service still has its locale's time format.
function systemClock(systemLocale) {
  const env = process.env;
  const locale = clockLocale(process.platform === 'linux' ? env : {},systemLocale);
  const clock = {locale, timeZone:new Intl.DateTimeFormat().resolvedOptions().timeZone};
  let query;
  if (process.platform === 'win32' && env.SystemRoot) {
    query = [join(env.SystemRoot,'System32','reg.exe'),['query','HKCU\\Control Panel\\International','/v','sShortTime']];
  } else if (process.platform === 'linux' && /gnome|unity|cinnamon|pantheon/i.test(env.XDG_CURRENT_DESKTOP || '')) {
    const schema = /cinnamon/i.test(env.XDG_CURRENT_DESKTOP) ? 'org.cinnamon.desktop.interface' : 'org.gnome.desktop.interface';
    query = ['/usr/bin/gsettings',['get',schema,'clock-format']];
  }
  if (!query) return Promise.resolve(clock);
  return new Promise(resolve => {
    execFile(...query,{timeout:1500,windowsHide:true,maxBuffer:4096},(error,output)=>{
      if (!error) clock.hour12 = hourPreference(output);
      resolve(clock);
    });
  });
}

module.exports = {systemClock, hourPreference, clockLocale};
