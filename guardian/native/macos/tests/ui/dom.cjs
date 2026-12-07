'use strict';

// Dependency-free DOM fixture for Node behavioral tests. Browser acceptance is
// separate: this implements only standard DOM operations used by the real UI.
const decode = value => String(value).replace(/&(quot|#39|lt|gt|amp|nbsp);/g,
  (_, entity) => ({ quot: '"', '#39': "'", lt: '<', gt: '>', amp: '&', nbsp: ' ' })[entity]);
const encode = value => String(value).replace(/[&<>"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character]);
const voidTags = new Set(['input', 'br', 'hr', 'meta', 'link', 'img']);
const dataKey = name => name.slice(5).replace(/-([a-z])/g, (_, character) => character.toUpperCase());

class TextNode {
  constructor(text, document) { this.textContent = decode(text); this.ownerDocument = document; this.parentNode = null; }
  get outerHTML() { return encode(this.textContent); }
}
class Element {
  constructor(tag, document) {
    this.tagName = tag.toUpperCase(); this.ownerDocument = document;
    this.attributes = {}; this.dataset = {}; this.style = {}; this.childNodes = [];
    this.parentNode = null; this._value = undefined; this.scrollTop = 0; this.scrollLeft = 0;
    this.scrollHeight = 1000; this.clientHeight = 500;
    this.selectionStart = 0; this.selectionEnd = 0; this.selectionDirection = 'none';
    this.classList = {
      contains: name => this.className.split(/\s+/).includes(name),
      add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(' '); },
      remove: (...names) => { this.className = this.className.split(/\s+/).filter(name => !names.includes(name)).join(' '); },
    };
  }
  get id() { return this.getAttribute('id') || ''; }
  set id(value) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') || ''; }
  set className(value) { this.setAttribute('class', value); }
  get children() { return this.childNodes.filter(node => node instanceof Element); }
  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(value) { if (value) this.setAttribute('disabled', ''); else this.removeAttribute('disabled'); }
  get checked() { return this.hasAttribute('checked'); }
  set checked(value) { if (value) this.setAttribute('checked', ''); else this.removeAttribute('checked'); }
  get open() { return this.hasAttribute('open'); }
  set open(value) { if (value) this.setAttribute('open', ''); else this.removeAttribute('open'); }
  get type() { return this.getAttribute('type') || (this.tagName === 'BUTTON' ? 'submit' : 'text'); }
  get placeholder() { return this.getAttribute('placeholder') || ''; }
  set placeholder(value) { this.setAttribute('placeholder', value || ''); }
  get value() {
    if (this._value !== undefined) return this._value;
    if (this.tagName === 'TEXTAREA') return this.textContent;
    if (this.tagName === 'SELECT') { const options = this.querySelectorAll('option'); return (options.find(node => node.hasAttribute('selected')) || options[0])?.value || ''; }
    if (this.tagName === 'OPTION') return this.getAttribute('value') ?? this.textContent;
    return this.getAttribute('value') || '';
  }
  set value(value) { this._value = String(value); }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  set textContent(value) { const text = new TextNode('', this.ownerDocument); text.textContent = String(value); text.parentNode = this; this.childNodes = [text]; }
  get innerHTML() { return this.childNodes.map(node => node.outerHTML).join(''); }
  set innerHTML(markup) {
    this.childNodes.forEach(node => { node.parentNode = null; });
    this.childNodes = [];
    parse(String(markup), this, this.ownerDocument);
  }
  get outerHTML() {
    const tag = this.tagName.toLowerCase();
    const attrs = Object.entries(this.attributes).map(([key, value]) => ` ${key}="${encode(value)}"`).join('');
    return `<${tag}${attrs}>${voidTags.has(tag) ? '' : this.innerHTML + `</${tag}>`}`;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); if (name.startsWith('data-')) this.dataset[dataKey(name)] = String(value); }
  getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; }
  hasAttribute(name) { return Object.hasOwn(this.attributes, name); }
  removeAttribute(name) { delete this.attributes[name]; if (name.startsWith('data-')) delete this.dataset[dataKey(name)]; }
  appendChild(node) { node.remove?.(); node.parentNode = this; this.childNodes.push(node); return node; }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.childNodes = this.parentNode.childNodes.filter(node => node !== this);
    this.parentNode = null;
  }
  replaceWith(node) {
    const parent = this.parentNode;
    if (!parent) return;
    node.remove?.();
    const index = parent.childNodes.indexOf(this);
    parent.childNodes[index] = node;
    node.parentNode = parent;
    this.parentNode = null;
  }
  matches(selector) {
    const negative = [...selector.matchAll(/:not\(([^)]+)\)/g)];
    if (negative.some(match => this.matches(match[1]))) return false;
    selector = selector.replace(/:not\([^)]+\)/g, '');
    const attrs = [...selector.matchAll(/\[([^\]=]+)(?:="([^"]*)"|'([^']*)')?\]/g)];
    for (const match of attrs) {
      if (!this.hasAttribute(match[1])) return false;
      if (match[2] !== undefined && this.getAttribute(match[1]) !== match[2]) return false;
      if (match[3] !== undefined && this.getAttribute(match[1]) !== match[3]) return false;
    }
    selector = selector.replace(/\[[^\]]+\]/g, '');
    const id = selector.match(/#([\w-]+)/)?.[1];
    if (id && this.id !== id) return false;
    const classes = [...selector.matchAll(/\.([\w-]+)/g)].map(match => match[1]);
    if (classes.some(name => !this.classList.contains(name))) return false;
    const tag = selector.match(/^[A-Za-z][\w-]*/)?.[0];
    return !tag || this.tagName.toLowerCase() === tag.toLowerCase();
  }
  closest(selector) {
    for (let node = this; node instanceof Element; node = node.parentNode) {
      if (selector.split(/\s*,\s*/).some(part => node.matches(part))) return node;
    }
    return null;
  }
  querySelectorAll(selector) {
    const output = [], selectors = selector.split(/\s*,\s*/);
    const matches = node => selectors.some(part => {
      const pieces = part.trim().split(/\s+(?![^\[]*\])/);
      if (!node.matches(pieces.pop())) return false;
      let parent = node.parentNode;
      while (pieces.length) {
        const piece = pieces.pop();
        while (parent && (!(parent instanceof Element) || !parent.matches(piece))) parent = parent.parentNode;
        if (!parent) return false;
        parent = parent.parentNode;
      }
      return true;
    });
    const visit = node => { for (const child of node.children) { if (matches(child)) output.push(child); visit(child); } };
    visit(this);
    return output;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  focus() { this.ownerDocument.activeElement = this; }
  setSelectionRange(start, end, direction = 'none') { this.selectionStart = start; this.selectionEnd = end; this.selectionDirection = direction; }
  getBoundingClientRect() { return { left: 30, right: 230, top: 40, bottom: 80, width: 200, height: 40 }; }
  scrollIntoView() { this.wasScrolledIntoView = true; }
  scrollTo(x, y) { this.scrollTop = typeof x === 'object' ? x.top : y; }
  reportValidity() {
    return this.querySelectorAll('[required]').every(node => node.value && (!node.getAttribute('minlength') || node.value.length >= Number(node.getAttribute('minlength'))));
  }
  click() {
    if (this.disabled) return;
    const event = this.ownerDocument.emit('click', { target: this });
    if (event.defaultPrevented) return;
    if (this.tagName === 'BUTTON' && this.type === 'submit') {
      const form = this.getAttribute('form') ? this.ownerDocument.getElementById(this.getAttribute('form')) : this.closest('form');
      if (form) this.ownerDocument.emit('submit', { target: form });
    }
  }
}
function parse(markup, root, document) {
  const stack = [root];
  for (const token of markup.match(/<!--[\s\S]*?-->|<[^>]+>|[^<]+/g) || []) {
    if (token.startsWith('<!--')) continue;
    if (token.startsWith('</')) {
      const tag = token.match(/^<\/([^\s>]+)/)?.[1].toUpperCase();
      const index = stack.findLastIndex(node => node.tagName === tag);
      if (index > 0) stack.length = index;
      continue;
    }
    if (token.startsWith('<')) {
      const tag = token.match(/^<([^\s/>]+)/)?.[1];
      if (!tag) continue;
      const node = new Element(tag, document);
      const raw = token.slice(tag.length + 1, -1).replace(/\/$/, '');
      for (const match of raw.matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?/g)) node.setAttribute(match[1], decode(match[2] ?? match[3] ?? match[4] ?? ''));
      stack.at(-1).appendChild(node);
      if (!voidTags.has(tag.toLowerCase())) stack.push(node);
    } else stack.at(-1).appendChild(new TextNode(token, document));
  }
}
function createDOM() {
  const listeners = new Map();
  const document = {
    activeElement: null,
    addEventListener(type, callback) { const callbacks = listeners.get(type) || []; callbacks.push(callback); listeners.set(type, callbacks); },
    emit(type, options = {}) {
      const event = { type, target: document.body, key: '', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...options };
      for (const callback of listeners.get(type) || []) callback(event);
      return event;
    },
    createElement(tag) { return new Element(tag, document); },
    querySelectorAll(selector) { return document.documentElement.querySelectorAll(selector); },
    querySelector(selector) { return document.querySelectorAll(selector)[0] || null; },
    getElementById(id) { return document.querySelectorAll('[id]').find(node => node.id === id) || null; },
  };
  document.documentElement = new Element('html', document);
  document.body = document.documentElement.appendChild(new Element('body', document));
  const root = document.body.appendChild(new Element('div', document)); root.id = 'root';
  document.activeElement = document.body;
  return { document, root, Element };
}
module.exports = { createDOM, decode };
