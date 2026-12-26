'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {language, run} = require('./language.cjs');
const read = file => fs.readFileSync(require.resolve('../' + file), 'utf8');
const packs = language('en').window.CANLanguages;

test('both catalogs cover static and runtime keys, substitutions and the same guide structure', () => {
  const en = packs.en, zh = packs['zh-CN'];
  for (const section of ['text','diagnostics']) {
    assert.deepEqual(Object.keys(zh[section]).sort(), Object.keys(en[section]).sort());
    for (const [key, english] of Object.entries(en[section])) {
      const chinese = zh[section][key];
      const params = text => (text.match(/\{\w+\}/g) || []).sort();
      assert.ok(english.trim() && chinese.trim(), key);
      assert.deepEqual(params(chinese), params(english), key);
      assert.doesNotMatch(english, /[\u4e00-\u9fff]/, key);
    }
  }
  function chapters(guide) {
    let ids = new Set();
    return Array.from(guide, row => {
      assert.ok(row.title && row.cat && row.body);
      ids.add(row.cat);
      return ids.size;
    });
  }
  assert.deepEqual(chapters(zh.guide), chapters(en.guide));
  assert.equal(chapters(en.guide).at(-1), 9);
  const keys = new Set();
  for (const match of read('index.html').matchAll(/data-i18n="([^"]+)"/g))
    for (const spec of match[1].split(' ')) keys.add(spec.split(':').at(-1));
  for (const file of ['app','graphics','live','clp','parsers']) {
    for (const match of read(file + '.js').matchAll(/L10n\.t\(['"]([^'"]+)['"]\)/g)) keys.add(match[1]);
  }
  for (const key of keys) assert.ok(Object.hasOwn(en.text,key), key);
});

test('browser preference, explicit choice, English fallback and denied storage', () => {
  const store = new Map();
  const memory = {getItem:k=>store.get(k), setItem:(k,v)=>store.set(k,v)};
  const first = language('zh-TW',memory).L10n;
  assert.equal(first.t('play'),'播放');
  first.set('en');
  assert.equal(language('zh-CN',memory).L10n.t('play'),'Play');
  const denied = () => { throw Error('blocked'); };
  const ctx = language('de-DE',{getItem:denied, setItem:denied});
  assert.equal(ctx.L10n.locale,'en');
  ctx.L10n.set('zh-CN');
  assert.equal(ctx.L10n.t('play'),'播放');
  delete ctx.window.CANLanguages['zh-CN'].text.play;
  assert.equal(ctx.L10n.t('play'),'Play');
});

test('new wire codes, legacy messages and opaque driver details', () => {
  const {L10n} = language('zh');
  assert.equal(L10n.diagnostic('fallback','export_canceled',[]),'已取消，仍可导出');
  assert.equal(L10n.diagnostic('fallback','origin_denied'),'页面来源不受信任');
  const raw = '接口 A / 设备 Δ / $&';
  assert.ok(L10n.diagnostic('fallback','export_failed',[raw]).endsWith(raw));
  assert.equal(L10n.diagnostic('Invalid Tx channel'),'发送通道无效');
  assert.equal(L10n.diagnostic(raw,'other',[]),raw);
  L10n.set('en');
  assert.equal(L10n.diagnostic('已取消，仍可导出'),'Canceled. Export is still available.');
  assert.equal(L10n.diagnostic('通道重复：PCAN 1'),'Duplicate channel: PCAN 1');
  assert.equal(L10n.diagnostic(raw),raw);
});

test('translation cannot change imported labels, data or conversion bytes',async () => {
  const results = [];
  for (const lang of ['en','zh-CN']) {
    const ctx = language(lang);
    run(read('parsers.js'),ctx);
    const P = ctx.window.Parsers;
    const db = P.parseDatabase('BO_ 291 Pair: 1 Node\n SG_ A : 0|8@1+ (1,0) [0|255] "温度" Node\nVAL_ 291 A 2 "打开" ;\n','设备.dbc');
    assert.equal(db.signals[0].unit,'温度');
    assert.equal(db.signals[0].enum['2'],'打开');
    const result = await P.convertTrace('base hex timestamps absolute\n0.123400 1 123 Rx d 1 02\n','测试.asc','trc',async()=>true);
    results.push(result.parts.join(''));
    assert.throws(()=>P.parseTrace('base hex timestamps relative\nbase dec timestamps absolute\n','test.asc'),err =>
      err.message === ctx.L10n.t('conflicting_asc_headers_split_by_base'));
  }
  assert.equal(results[0],results[1]);
});

test('all script assets resolve locally and load in file order', () => {
  const names = Array.from(read('index.html').matchAll(/<script src="([^"]+)"/g),m=>m[1]);
  assert.deepEqual(names.slice(0,3),['lang-en.js','lang-zh-CN.js','i18n.js']);
  for (const name of names) {
    assert.match(name,/^[\w.-]+\.js$/);
    assert.ok(read(name).length);
    assert.ok(read('tools/package_bridge.py').includes('"app/'+name+'"'));
    assert.ok(read('bridge/manager.py').includes('"'+name+'"'));
  }
});
