'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const directory = path.resolve(__dirname, '../GuardianUI');
const context = vm.createContext({katex:require('../GuardianUI/vendor/katex.min.js')});
vm.runInContext(fs.readFileSync(path.join(directory,'math.js'),'utf8'),context);
const math = context.AgrippaMath;
const formula = String.raw`\text{MSB} = \text{MPB} + \text{marginal external benefit}`;

test('shared offline math renders the reported economics equation as semantic text',()=>{
  const html = math.render(formula,true);
  assert.match(html,/<math[^>]*display="block"/);
  assert.match(html,/<mtext>MSB<\/mtext>/);
  assert.match(html,/<mtext>marginal\s+external\s+benefit<\/mtext>/);
  assert.doesNotMatch(html,/math-source/);
});
test('nested fractions, roots, indices, Greek and matrices are not regex approximations',()=>{
  for (const source of [String.raw`\frac{1}{\frac{a}{b}}`,String.raw`x_i^2 + \sqrt{\alpha}`,
    String.raw`\begin{pmatrix}a&b\\c&d\end{pmatrix}`,String.raw`a < b > c`]) {
    const html = math.render(source);
    assert.match(html,/<math/);
    assert.doesNotMatch(html,/math-source/);
  }
  assert.match(math.render(String.raw`\frac{1}{\frac{a}{b}}`),/<mfrac><mn>1<\/mn><mfrac>/);
});
test('web and mobile recognize both inline and both display delimiter forms',()=>{
  const html = math.text(`\\[${formula}\\]\n$$${formula}$$\nInline $x_i^2$ and \\(y^2\\).`);
  assert.equal((html.match(/<math /g)||[]).length,4);
  assert.equal((html.match(/class="agrippa-math-block"/g)||[]).length,2);
});
test('code examples, unfinished code fences and currency are not interpreted as math',()=>{
  for (const code of ['`$x$`','``$x$``','```tex\n$x$\n```','~~~tex\n$$x$$\n~~~','```tex\n$x$']) {
    assert.doesNotMatch(math.text(code),/<math/);
  }
  assert.doesNotMatch(math.text('Costs $5.00 today and $10.00 tomorrow.'),/<math/);
  assert.doesNotMatch(math.text(String.raw`Escaped \$x$`),/<math/);
});
test('untrusted HTML, URLs and trusted KaTeX extensions cannot produce active content',()=>{
  for (const source of [String.raw`\href{javascript:alert(1)}{click}`,String.raw`\htmlClass{evil}{x}`,
    String.raw`\includegraphics{https://example.invalid/tracker}`, '<img src=x onerror=alert(1)>']) {
    const html = math.text('\\[' + source + '\\]');
    assert.doesNotMatch(html,/<(?:img|script|iframe|a)\b/);
  }
  assert.equal(math.text('<script>alert(1)</script>'),'&lt;script&gt;alert(1)&lt;/script&gt;');
});
test('unsupported, incomplete and excessive math has an escaped non-crashing fallback',()=>{
  for (const source of [String.raw`\frac{1}{`,String.raw`\notARealCommand{x}`,'a'.repeat(20001)]) {
    assert.match(math.render(source),/class="math-source"/);
  }
  const bare = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(directory,'math.js'),'utf8'),bare);
  assert.equal(bare.AgrippaMath.render('<bad>'),'<code class="math-source">&lt;bad&gt;</code>');
});
