'use strict';

(() => {
  const key = 'nearremote.theme';
  const root = document.documentElement;
  const color = document.querySelector('meta[name="theme-color"]');

  function applyTheme(value) {
    const light = value === 'light';
    root.dataset.theme = light ? 'light' : 'dark';
    color.content = light ? '#f3f6fc' : '#0c0f17';
    const toggle = document.getElementById('theme-toggle');
    if (toggle) {
      toggle.title = light ? '切换到深色模式' : '切换到浅色模式';
      toggle.setAttribute('aria-label', toggle.title);
    }
  }

  // Apply the saved palette before the first paint, even on a local HTTP page.
  let theme;
  try { theme = localStorage.getItem(key); } catch { /* Storage is optional. */ }
  applyTheme(theme);
  document.addEventListener('DOMContentLoaded', () => {
    applyTheme(root.dataset.theme);
    document.getElementById('theme-toggle').addEventListener('click', () => {
      applyTheme(root.dataset.theme === 'dark' ? 'light' : 'dark');
      try { localStorage.setItem(key, root.dataset.theme); } catch { /* Keep the choice for this tab. */ }
    });
  });
  window.addEventListener('storage', (event) => {
    if (event.key === key) applyTheme(event.newValue);
  });
})();
