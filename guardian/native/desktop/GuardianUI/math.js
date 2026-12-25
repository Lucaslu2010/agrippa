'use strict';

// Shared offline math renderer for desktop, web and mobile. MathML is supported
// by WebKit and Chromium, needs no downloaded fonts, and exposes semantic math
// to assistive technology. Never enable KaTeX's trusted HTML/URL extensions.
(function (root) {
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
    ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function render(source, display = false) {
    const text = String(source ?? '');
    // Bound parser work for very large or adversarial model output.
    if (text.length > 20000 || !root.katex) return `<code class="math-source">${escape(text)}</code>`;
    try {
      return root.katex.renderToString(text, {displayMode:display, output:'mathml',
        trust:false, strict:'ignore', throwOnError:true, maxExpand:1000, maxSize:20});
    } catch (_) {
      // Incomplete streaming input and unsupported commands remain readable.
      return `<code class="math-source">${escape(text)}</code>`;
    }
  }
  function text(source) {
    const value = String(source ?? '');
    // Protect fenced/inline code before looking for math. Do not interpret
    // currency, raw HTML, or arbitrary undelimited backslash commands as math.
    const pattern = /(^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\2[ \t]*(?=\n|$)|(?![\s\S])))|(`+)([^\n]*?)\3|\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([^\n]+?)\\\)|(?<![\\$])\$([^\s$](?:[^$\n]*?[^\s$])?)\$(?!\$)/gm;
    let html = '', position = 0, match;
    while ((match = pattern.exec(value))) {
      html += escape(value.slice(position, match.index));
      if (match[1] || match[3]) html += escape(match[0]);
      else {
        const display = match[5] !== undefined || match[6] !== undefined;
        const formula = match[5] ?? match[6] ?? match[7] ?? match[8];
        const tag = display ? 'div' : 'span';
        html += `<${tag} class="${display ? 'agrippa-math-block' : 'agrippa-math-inline'}">${render(formula,display)}</${tag}>`;
      }
      position = pattern.lastIndex;
    }
    return html + escape(value.slice(position));
  }
  root.AgrippaMath = Object.freeze({render,text});
})(globalThis);
