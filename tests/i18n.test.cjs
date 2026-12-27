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
  for (const match of read('clp.js').matchAll(/requireThat\([^;]*?,\s*'(\w+)'\);/g)) keys.add(match[1]);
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

test('retained diagnostics and generated mux labels follow the locale without translating imported enums', () => {
  const ctx = language('zh-CN');
  run(read('parsers.js'),ctx);
  const P = ctx.window.Parsers;
  const badText = 'BO_ 291 InvalidLayout: 1 Node\n SG_ Broken : 8|8@1+ (1,0) [0|255] "" Node\n';
  const muxText = 'BO_ 291 Pair: 2 Node\n SG_ Switch M : 0|8@1+ (1,0) [0|255] "" Node\n SG_ A m1 : 8|8@1+ (1,0) [0|255] "" Node\n SG_ B m2 : 8|8@1+ (1,0) [0|255] "" Node\n';
  const explicitEnum = muxText + 'VAL_ 291 Switch 1 "分支 1" 2 "Branch 2" ;\n';
  const bad=P.parseDatabase(badText,'broken.dbc');
  const mux=P.parseDatabase(muxText,'mux.dbc');
  const opaque=P.parseDatabase(explicitEnum,'opaque.dbc');
  const values = db => {
   const m=db.messages[0];
   return {labels:db.signals.map(s=>s.label||s.name),branch:Array.from(m.mux.branches.values(), b=>b.label),enum: {...m.mux.displaySelector.enum}};
  };
  const before = {blocked:bad.messages[0].blocked,issues:bad.issues,generated:values(mux),opaque:values(opaque)};
  ctx.L10n.set('en');
  const after = {blocked:bad.messages[0].blocked,issues:bad.issues,generated:values(mux),opaque:values(opaque)};
  const fresh = {blocked:P.parseDatabase(badText,'broken.dbc').messages[0].blocked,issues:P.parseDatabase(badText,'broken.dbc').issues,generated:values(P.parseDatabase(muxText,'mux.dbc')),opaque:values(P.parseDatabase(explicitEnum,'opaque.dbc'))};
  assert.notEqual(after.blocked, before.blocked);
  assert.deepEqual(after,fresh,'Switching the language should refresh app-generated parse diagnostics and synthetic mux labels without reparsing or losing state; explicit imported enum names must remain opaque.');
  assert.equal(after.opaque.enum['1'],'分支 1');
  assert.equal(after.opaque.enum['2'],'Branch 2');
  ctx.L10n.set('zh-CN');
  assert.equal(bad.messages[0].blocked,before.blocked);
  assert.deepEqual(values(mux),before.generated);
});

test('nested mux reasons and SYM parameters retain source detail across languages', () => {
  const ctx = language('zh-CN');
  run(read('parsers.js'), ctx);
  const parse = ctx.window.Parsers.parseDatabase;
  for (const [name, text] of [
    ['a.dbc', 'BO_ 291 Pair: 2 Node\n SG_ S M : 0|8@1+ (1,0) [0|255] "" Node\n SG_ A m1 : 0|8@1+ (1,0) [0|255] "" Node\n'],
    ['b.sym', 'FormatVersion=6.0\n{RECEIVE}\n[Pair]\nID=123h\nVar=Sensor unsigned 0,8 /f:\n']
  ]) {
    const db = parse(text, name);
    const zh = db.issues;
    assert.equal(zh.length, 1);
    ctx.L10n.set('en');
    assert.notDeepEqual(db.issues, zh);
    assert.deepEqual(db.issues, parse(text, name).issues);
    ctx.L10n.set('zh-CN');
    assert.deepEqual(db.issues, zh);
  }
});

test('retained notices reformat only application text, including repeated changes and clear', () => {
  const {L10n} = language('zh-CN'), el = {};
  const name = '未连接（试验）：，；Not connected.dbc';
  L10n.notice(el, () => L10n.t('imported_log') + name + L10n.punct('(') + '123' +
    L10n.t('unknown_lines_2') + L10n.punct(')'));
  const initial = el.textContent;
  for (const lang of ['en', 'zh-CN', 'en', 'zh-CN']) {
    L10n.set(lang);
    L10n.refreshNotice(el);
    assert.equal(el.textContent, lang === 'en' ? 'Imported log: ' + name + '(123 unknown lines)' : initial);
    assert.equal(L10n.t('disconnected'), lang === 'en' ? 'Not connected' : '未连接');
  }
  L10n.notice(el, '');
  L10n.set('en');
  L10n.refreshNotice(el);
  assert.equal(el.textContent, '');
  assert.equal(L10n.punct(';'), ';');
});

test('wire args are literal except nested bridge sentences, incomplete payloads stay raw', () => {
  const {L10n} = language('en');
  const text = '已取消，仍可导出';
  assert.ok(L10n.diagnostic('fallback','duplicate_or_invalid_channel',[text]).endsWith(text));
  // Only the producer can tell a known cause from a literal with identical spelling.
  assert.ok(L10n.diagnostic('fallback','export_failed',[text]).endsWith(text));
  const cause = {code:'file_already_exists_choose_another_name', args:[]};
  assert.ok(L10n.diagnostic('fallback','export_failed',[cause]).endsWith('Choose another name.'));
  assert.equal(L10n.diagnostic('fallback','export_failed',[{code:'other'}]),'fallback');
  assert.ok(L10n.diagnostic('fallback','export_failed',['文件已存在，请另取新名称'],cause)
    .endsWith('File already exists. Choose another name.'));
  assert.ok(L10n.diagnostic('fallback','export_failed',['客户文件.asc 已存在'])
    .endsWith('客户文件.asc 已存在'));
  L10n.set('zh-CN');
  assert.equal(
    L10n.diagnostic('Channel not found. Check the device and channel number. Driver detail: PCAN_USBBUS1 not found'),
    '找不到这个通道（设备可能没插、已被拔出，或通道号不对）。原始错误：PCAN_USBBUS1 not found');
  assert.ok(L10n.diagnostic('fallback','export_failed',['File already exists. Choose another name.'],cause)
    .endsWith('文件已存在，请另取新名称'));
  L10n.set('en');
  assert.equal(L10n.diagnostic(text,'unrecognized',[]),text);
  assert.equal(L10n.diagnostic('raw','duplicate_channel_s_s',['X']), 'raw');
  assert.equal(L10n.diagnostic('通道重复：未连接（试验） 1'), 'Duplicate channel: 未连接（试验） 1');
});

test('legacy driver envelopes are anchored, and new wire leaves stay opaque', () => {
  const {L10n} = language('zh-CN');
  const raw = '客户 $&. Driver detail: Not connected';
  assert.equal(L10n.diagnostic(raw), raw);
  const literal = 'Canceled. Export is still available.';
  const msg = {code:'s_driver_detail_s', args:['Cannot open channel',literal],
    message:'Cannot open channel. Driver detail: ' + literal,
    cause:{code:'cannot_open_channel',args:[]}};
  const initial = JSON.stringify(msg);
  for (const locale of ['zh-CN','en','zh-CN']) {
    L10n.set(locale);
    const text = L10n.wire(msg);
    assert.equal(text,packs[locale].diagnostics.s_driver_detail_s
      .replace('{arg0}',packs[locale].diagnostics.cannot_open_channel).replace('{arg1}',literal));
    assert.equal(L10n.wire({code:'raw',message:literal}),literal);
    assert.equal(JSON.stringify(msg),initial);
  }
});

test('every diagnostic renders its literal arguments through both catalogs', () => {
  const {L10n} = language('en');
  const data = ['已取消，仍可导出', '目录/$&/原始错误：{arg0}'];
  for (const locale of ['en','zh-CN','en']) {
    L10n.set(locale);
    for (const [code, pattern] of Object.entries(packs[locale].diagnostics)) {
      assert.equal(L10n.wire({message:'fallback',code,args:data}),
        pattern.replaceAll('{arg0}', () => data[0]).replaceAll('{arg1}', () => data[1]), code);
    }
  }
});

test('channel detection pending, failure, locale refresh, empty and retry use actual probe state', async () => {
  const src = read('app.js'), ctx = language('zh-CN');
  const fields = {managerHint:{},liveChannelSummary:{},liveChannelChoices:{firstChild:{},querySelectorAll:()=>[]}};
  Object.assign(ctx, {
    $:key=>fields[key], state:{live:{on:false}}, mgrOk:true, liveStopPromise:null,
    liveProbeTail:Promise.resolve(), liveDeviceProbe:null, liveDevices:null, probeState:'idle',
    liveChannelSelection:new Map(), liveLastBitrate:250000, liveChannelAutoValue:null, deviceOptions(){}, updateDeviceHint(){},
    api:async()=>({ok:false,data:{error:'legacy',code:'unknown_interface',args:['未连接 $&']}})
  });
  fields.liveChannel = {value:'自定义 $&'};
  const section = (from,to) => src.slice(src.indexOf('  function '+from+'('),src.indexOf('  function '+to+'('));
  run(section('syncLiveChannelSelection','refreshChannelLabels') +
      section('detectLiveDevices','askDemo'),ctx);
  ctx.renderLiveChannelChoices();
  assert.equal(fields.liveChannelSummary.textContent, ctx.L10n.t('manual_channel_2'));
  const result = ctx.detectLiveDevices({bitrate:250000});
  assert.equal(fields.liveChannelSummary.textContent, ctx.L10n.t('detecting_channels'));
  assert.equal(await result, false);
  for (const lang of ['zh-CN','en','zh-CN']) {
    ctx.L10n.set(lang);
    ctx.renderLiveChannelChoices();
    ctx.L10n.refreshNotice(fields.managerHint);
    assert.equal(fields.liveChannelSummary.textContent, ctx.L10n.t('detection_failed'));
    assert.equal(fields.liveChannelSummary.title,ctx.L10n.t('scan_retry'));
    assert.ok(fields.managerHint.textContent.endsWith('未连接 $&'));
  }
  ctx.api = async()=>({ok:true,data:{ok:true,devices:[]}});
  assert.equal(await ctx.detectLiveDevices({bitrate:250000}), true);
  assert.equal(fields.managerHint.textContent,ctx.L10n.t('no_channels_try_demo_or_check'));
  assert.equal(fields.liveChannelSummary.textContent,ctx.L10n.t('manual_channel_2'));
});

test('nested diagnostic causes render recursively beyond one level', () => {
  const {L10n} = language('zh-CN');
  const inner = {code:'file_already_exists_choose_another_name', args:[]};
  const mid = {code:'export_failed', args:['inner'], cause:inner};
  const text = L10n.wire({message:'fallback', code:'export_failed', args:['outer'], cause:mid});
  assert.ok(text.includes(packs['zh-CN'].diagnostics.file_already_exists_choose_another_name), text);
  assert.ok(!text.includes('inner'), text);
  // Cyclic causes terminate instead of recursing forever.
  const cyclic = {code:'export_failed', args:['x']};
  cyclic.cause = cyclic;
  assert.equal(typeof L10n.wire({message:'fallback', code:'export_failed', args:['x'], cause:cyclic}), 'string');
});

test('demo-only label is localized and CLP/probe refresh paths are wired', () => {
  assert.equal(packs.en.text.demo_only, 'Demo');
  assert.equal(packs['zh-CN'].text.demo_only, '模拟');
  const app = read('app.js'), clp = read('clp.js');
  assert.ok(app.includes("L10n.t('demo_only')"));
  assert.ok(!app.includes("partial ? 'Demo'"));
  // CLP language change refreshes placeholders before the no-current return.
  const onChange = clp.slice(clp.indexOf('L10n.onChange'));
  assert.ok(onChange.indexOf("refreshNotice($('dbInfo'))") < onChange.indexOf('if (!current) return;'));
  // Probe retry keeps only user-edited manual channels, not auto-filled ones.
  assert.ok(app.includes("liveChannelAutoValue"));
  assert.ok(app.includes("$('liveChannel').value !== liveChannelAutoValue"));
});
