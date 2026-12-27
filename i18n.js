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
  function diagnostic(raw, code, args = []) {
    if (!raw || typeof raw !== 'string') return raw;
    const dict = packs[locale].diagnostics;
    if (code && Object.hasOwn(dict, code) && Array.isArray(args) && (args.length || !dict[code].includes('{arg'))) {
      return dict[code].replace(/\{arg(\d+)\}/g, (_, i) => code === 'export_failed' ? diagnostic(args[i]) : args[i]);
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
          return dict[key].replace(/\{arg(\d+)\}/g, (_, i) => i === '0' ? diagnostic(first) : second);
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
  // Only for existing, plain UI notices. Do not call on data or form values.
  // Retained notices are often composites (prefix + count + suffix), so
  // translate longest known fragments in place. Ambiguous fragments (same
  // old text, different new text) and very short fragments are left alone:
  // guessing would corrupt meaning or user names embedded in the notice.
  function relabel(text, old) {
    if (!text || old === locale || !packs[old]) return text;
    const byValue = new Map();
    for (const section of ['text', 'diagnostics']) {
      for (const [key, value] of Object.entries(packs[old][section])) {
        if (!value || value.includes('{arg')) continue;
        const next = packs[locale][section][key];
        if (next == null || next === value) continue;
        if (byValue.has(value) && byValue.get(value) !== next) byValue.set(value, null);
        else byValue.set(value, next);
      }
    }
    const fragments = [...byValue.entries()]
      .filter(([value, next]) => next != null && value.length >= 3)
      .sort((a, b) => b[0].length - a[0].length);
    let out = '', i = 0;
    while (i < text.length) {
      const hit = fragments.find(([value]) => text.startsWith(value, i));
      if (hit) { out += hit[1]; i += hit[0].length; }
      else { out += text[i]; i++; }
    }
    if (locale === 'en') out = out.replace(/[（）：；，]/g, m => ({'（': '(', '）': ')', '：': ': ', '；': '; ', '，': ', '}[m]));
    return out;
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
  return {t, diagnostic, relabel, punct, guide, bind, init, set, onChange, get locale() { return locale; }};
})();
