// Classic scripts keep local files usable without a server. Only bind marked
// template nodes, never imported names, values, filenames or user-entered text.
var L10n = (function () {
  'use strict';
  const packs = window.CANLanguages, storageKey = 'canoe-like.language';
  const listeners = [];
  let saved;
  try { saved = window.localStorage.getItem(storageKey); } catch (_) {}
  const preferred = saved || (window.navigator && window.navigator.language) || 'en';
  let locale = /^zh/i.test(preferred) && packs['zh-CN'] ? 'zh-CN' : 'en';
  function t(key) { return packs[locale].text[key] ?? packs.en.text[key] ?? key; }
  function guide() { return (packs[locale].guide || packs.en.guide).map(entry => ({...entry})); }
  function onChange(fn) { listeners.push(fn); }
  function bind(root) {
    const slots = [];
    root.querySelectorAll('[data-i18n]').forEach(el => {
      const nodes = Array.from(el.childNodes).filter(n => n.nodeType === 3 && n.nodeValue.trim());
      for (const spec of el.dataset.i18n.split(' ')) {
        const parts = spec.split(':'), key = parts.pop();
        // Keep the original node reference. A later render can replace the
        // placeholder with a filename or status, which belongs to its renderer.
        const node = parts.length ? el.getAttributeNode(parts[0]) : nodes.shift();
        if (!node) continue;
        let previous = node.nodeValue;
        const [, left, right] = previous.match(/^(\s*)[\s\S]*?(\s*)$/);
        slots.push(() => {
          if (node.nodeValue === previous) node.nodeValue = previous = left + t(key) + right;
        });
      }
    });
    const apply = () => slots.forEach(render => render());
    apply();
    onChange(apply);
  }
  function set(value) {
    if (!Object.hasOwn(packs, value) || value === locale) return;
    const old = locale;
    locale = value;
    try { window.localStorage.setItem(storageKey, locale); } catch (_) {}
    listeners.forEach(fn => fn(old));
  }
  function init() {
    bind(document);
    const menu = document.getElementById('language');
    function sync() { document.documentElement.lang = menu.value = locale; }
    sync();
    onChange(sync);
    menu.onchange = () => set(menu.value);
  }
  return {t, guide, bind, init, set, onChange, get locale() { return locale; }};
})();
