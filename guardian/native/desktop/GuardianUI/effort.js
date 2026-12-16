'use strict';

// Use the same catalog and fallback choices in the picker and the Electron
// host. The native macOS host mirrors these defaults in ModelEffort.
const effortLabels = {
  default:'Default', none:'Off', minimal:'Minimal', low:'Low', medium:'Medium', high:'High', xhigh:'Extra high', max:'Max',
};
function effortLevels(provider, model) {
  // An empty list from the provider explicitly rules out an effort control.
  const declared = provider.reasoningLevels?.[model];
  if (Array.isArray(declared)) return Object.keys(effortLabels).filter(level => level !== 'default' && declared.includes(level));
  const name = model.split('/').pop().toLowerCase();
  const basic = ['low','medium','high'];
  if (provider.adapter === 'anthropic') {
    if (name.includes('haiku')) return [];
    if (/^claude-(opus|sonnet)-4[.-]6\b/.test(name)) return [...basic,'max'];
    if (/^claude-(?:opus|sonnet)-(?:4[.-][7-9]|[5-9])|^claude-fable/.test(name)) return [...basic,'xhigh','max'];
    return [...basic,'xhigh'];
  }
  if (/^(?:gpt-4(?:o|\b)|gpt-3[.]5|text-embedding-|whisper-|dall-e-)/.test(name)) return [];
  if (/^(?:gpt-5\.6|gpt-6-astra|gpt-daybreak-blue-latest)\b/.test(name)) return [...basic,'xhigh','max'];
  if (provider.adapter === 'openai_codex' || /^gpt-[56]/.test(name)) return [...basic,'xhigh'];
  return basic;
}

function orderedEfforts(levels) {
  return [...new Set(levels.filter(level => typeof level === 'string' &&
    level !== 'default' && Object.hasOwn(effortLabels,level)))];
}

if (typeof module !== 'undefined' && module.exports) module.exports = {effortLevels,orderedEfforts};
