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
  // Wire codes take precedence. Legacy messages are translated only at
  // display boundaries. Neither the locale nor the text drives a command.
  // Nested bridge-generated sentences (driver classification, export cause)
  // translate only on an exact catalog match; user data stays literal.
  function nested(value) {
    if (typeof value !== 'string') return value;
    for (const pack of Object.values(packs)) {
      if (pack === packs[locale]) continue;
      for (const [key, pattern] of Object.entries(pack.diagnostics)) {
        if (pattern === value && packs[locale].diagnostics[key]) return packs[locale].diagnostics[key];
      }
    }
    return value;
  }
  function diagnostic(raw, code, args = []) {
    if (!raw || typeof raw !== 'string') return raw;
    const dict = packs[locale].diagnostics;
    if (code) {
      if (!Object.hasOwn(dict, code) || !Array.isArray(args)) return raw;
      const template = dict[code];
      if ([...template.matchAll(/\{arg(\d+)\}/g)].some(m => args[m[1]] == null)) return raw;
      return template.replace(/\{arg(\d+)\}/g, (_, i) =>
        code === 'export_failed' && i === '0' ? nested(args[i]) : args[i]);
    }
    for (const pack of Object.values(packs)) {
      if (pack === packs[locale]) continue;
      for (const [key, pattern] of Object.entries(pack.diagnostics)) {
        if (pattern === raw) return dict[key] ?? raw;
        const parts = pattern.split('{arg0}');
        if (parts.length !== 2 || !dict[key]) continue;
        const [left, right] = parts;
        if (!left && !right || !raw.startsWith(left)) continue;
        const rest = raw.slice(left.length);
        if (right.includes('{arg1}')) {
          const [middle, suffix] = right.split('{arg1}');
          const idx = rest.indexOf(middle);
          if (idx < 0 || !rest.endsWith(suffix)) continue;
          const first = rest.slice(0,idx), second = rest.slice(idx+middle.length,rest.length-suffix.length);
          return dict[key].replace(/\{arg(\d+)\}/g, (_, i) => i === '0' && key === 's_driver_detail_s' ? nested(first) : i === '0' ? first : second);
        }
        if (rest.endsWith(right)) return dict[key].replace('{arg0}', () => rest.slice(0,rest.length-right.length));
      }
    }
    return raw;
  }
  // Locale punctuation for code-built composite strings, so English mode
  // never inherits fullwidth marks from concatenation literals.
  function punct(mark) {
    if (locale === 'en') return mark;
    return {'(': '（', ')': '）', ':': '：', ';': '；', ',': '，'}[mark] ?? mark;
  }
  // Keep a formatter only for the current notice in each persistent UI slot.
  // A literal replaces the formatter, including when clearing a dialog.
  function notice(el, value) {
    el.noticeFormat = typeof value === 'function' ? value : null;
    el.textContent = el.noticeFormat ? el.noticeFormat() : value;
  }
  function refreshNotice(el) {
    if (el.noticeFormat) el.textContent = el.noticeFormat();
  }
  function error(format, Type = Error) {
    return Object.assign(new Type(format()), {format});
  }
  function errorText(err) {
    return typeof err.format === 'function' ? err.format() : err.message || String(err);
  }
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
  return {t, diagnostic, notice, refreshNotice, error, errorText, punct, guide, bind, init, set, onChange, get locale() { return locale; }};
})();
