'use strict';
// The native view passes message text as an argument, never as JavaScript source.
window.renderMessage = (source, fontSize) => {
  document.documentElement.style.fontSize = `${Math.max(12, Math.min(80, fontSize || 17))}px`;
  document.getElementById('message').innerHTML = AgrippaMath.text(source);
};
new ResizeObserver(() => {
  window.webkit?.messageHandlers?.mathHeight?.postMessage(document.body.scrollHeight);
}).observe(document.body);
