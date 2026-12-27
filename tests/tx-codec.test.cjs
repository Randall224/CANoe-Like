'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const codec = { window: {} };
require('./language.cjs').run(read('parsers.js'), codec, { filename: 'parsers.js' });
const P = codec.window.Parsers;
const signal = (length, { signed = false, byteOrder = 'little', startBit = byteOrder === 'little' ? 0 : 7, factor = 1, offset = 0 } = {}) =>
  ({ length, signed, byteOrder, startBit, factor, offset });

test('32-bit high bit decodes correctly for both byte orders and signs', () => {
  for (const byteOrder of ['little', 'big']) {
    const data = byteOrder === 'little' ? [0, 0, 0, 128] : [128, 0, 0, 0];
    assert.equal(P.decodeSignal(signal(32, { byteOrder }), data), 2147483648);
    assert.equal(P.decodeSignal(signal(32, { byteOrder, signed: true }), data), -2147483648);
  }
});

test('signed, unsigned, scaled and non-byte-aligned fields preserve other bits', () => {
  const fields = [
    [signal(8, { signed: true, startBit: 4, factor: 0.5, offset: 2 }), -2, [0x0a, 0xf0], [0x8a, 0xff]],
    [signal(10, { byteOrder: 'big', startBit: 4 }), 0x155, [0xe0, 0x07], [0xea, 0xaf]],
    [signal(40), 4294967296, [0, 0, 0, 0, 0, 0xcc], [0, 0, 0, 0, 1, 0xcc]],
    [signal(40, { byteOrder: 'big' }), 4294967296, [0, 0, 0, 0, 0, 0xcc], [1, 0, 0, 0, 0, 0xcc]],
  ];
  for (const [sig, value, data, expected] of fields) {
    assert.equal(P.encodeSignal(sig, value, data), data);
    assert.deepEqual(data, expected);
    assert.equal(P.decodeSignal(sig, data), value);
  }
});

test('64-bit bounds round-trip exactly without Number rounding', () => {
  for (const byteOrder of ['little', 'big']) {
    for (const [signed, values] of [[false, [0n, (1n << 64n) - 1n, (1n << 60n) + 3n]], [true, [-(1n << 63n), -1n, (1n << 63n) - 1n]]]) {
      for (const value of values) {
        const sig = signal(64, { signed, byteOrder }), bytes = Array(8).fill(0);
        const reference = Buffer.alloc(8);
        reference[byteOrder === 'little' ? 'writeBigUInt64LE' : 'writeBigUInt64BE'](BigInt.asUintN(64, value));
        assert.deepEqual(P.encodeSignal(sig, String(value), bytes), Array.from(reference));
        assert.equal(P.decodeRawSignal(sig, bytes), value);
      }
    }
  }
});

test('invalid or unsafe signal edits fail before changing the payload', () => {
  const bytes = [0xaa, 0x55];
  assert.throws(() => P.encodeSignal(signal(24), 1, bytes), /超出报文/);
  assert.throws(() => P.encodeSignal(signal(8), 256, bytes), /超出可编码/);
  assert.throws(() => P.encodeSignal(signal(8), '', bytes), /无效/);
  assert.deepEqual(bytes, [0xaa, 0x55]);
  assert.throws(() => P.encodeSignal(signal(64, { factor: 2 }), '9999999999999999999', Array(8).fill(0)), /安全精度/);
  assert.ok(Number.isNaN(P.decodeSignal(signal(10), [1])));
});

// Minimal DOM stand-in: enough for Receive list rendering (rows parsed from
// innerHTML, classList, append/remove, scroll container) without a browser.
function fakeEl(tag = 'div') {
  const classes = new Set();
  const el = {
    tagName: tag.toUpperCase(), dataset: {}, options: [], children: [], childNodes: null,
    style: { removeProperty() {}, setProperty() {} }, parentNode: null,
    scrollTop: 0, scrollHeight: 1000, textContent: '', title: '', value: '', checked: false,
    addEventListener(type, fn) { this[type] = fn; },
    setAttribute(name, value) { (this._attrs ||= {})[name] = String(value); },
    getAttribute(name) { return this._attrs && name in this._attrs ? this._attrs[name] : null; },
    removeAttribute(name) { if (this._attrs) delete this._attrs[name]; },
    focus() {}, matches() { return false; },
    appendChild(node) {
      if (node && node._isFragment) { [...node.children].forEach(child => this.appendChild(child)); node.children.length = 0; return node; }
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this; this.children.push(node); this.options.push(node); return node;
    },
    removeChild(node) {
      const i = this.children.indexOf(node);
      if (i >= 0) this.children.splice(i, 1);
      const j = this.options.indexOf(node);
      if (j >= 0) this.options.splice(j, 1);
      node.parentNode = null; return node;
    },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    replaceChildren(...nodes) { this.children.length = 0; this.options.length = 0; nodes.forEach(n => this.appendChild(n)); },
    closest(sel) {
      if (sel === '.rx-body' && this._body) return this._body;
      let node = this;
      while (node) { if (node.classList && node.classList.contains(sel.slice(1))) return node; node = node.parentNode; }
      return null;
    },
    querySelectorAll(sel) {
      const dir = /data-dir="(\w+)"/.exec(sel);
      const cls = sel.replace(/\[.*\]$/, '').slice(1);
      return this.children.filter(child => child.classList.contains(cls) && (!dir || child.dataset.dir === dir[1]));
    },
    querySelector(sel) {
      if (sel === '.rx-head' && this._head) return this._head;
      return this.querySelectorAll(sel)[0] || null;
    },
    get firstChild() { return this.children[0] || null; },
  };
  el.childNodes = el.children;
  el.classList = {
    add: (...names) => names.forEach(n => classes.add(n)),
    remove: (...names) => names.forEach(n => classes.delete(n)),
    contains: name => classes.has(name),
    toggle: (name, force) => { const on = force == null ? !classes.has(name) : !!force; on ? classes.add(name) : classes.delete(name); return on; },
  };
  Object.defineProperty(el, 'className', {
    get: () => [...classes].join(' '),
    set: value => { classes.clear(); String(value).split(/\s+/).filter(Boolean).forEach(n => classes.add(n)); },
  });
  let html = '';
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: value => {
      html = String(value);
      el.children.length = 0; el.options.length = 0;
      if (!html) return;
      const chunks = html.includes('class="rx-row')
        ? html.split(/(?=<div class="rx-row)/).filter(Boolean)
        : html.includes('rx-empty') ? [html]
        : html.includes('rx-main') ? [html]
        : html.split(/(?=<span)/).filter(chunk => chunk.startsWith('<span'));
      for (const chunk of chunks) {
        const child = fakeEl('div');
        const cls = /class="([^"]*)"/.exec(chunk);
        if (cls) child.className = cls[1];
        for (const m of chunk.matchAll(/data-([\w-]+)="([^"]*)"/g)) {
          const key = m[1].replace(/-(\w)/g, (_, c) => c.toUpperCase());
          if (!(key in child.dataset)) child.dataset[key] = m[2];
        }
        if (child.classList.contains('rx-main') || chunk.includes('class="rx-main"')) {
          const main = child.classList.contains('rx-main') ? child : fakeEl('div');
          main.className = 'rx-main';
          const spans = (chunk.match(/<span/g) || []).length;
          for (let i = 0; i < spans; i++) main.appendChild(fakeEl('span'));
          if (main !== child) child.appendChild(main);
        }
        child._html = chunk;
        el.appendChild(child);
      }
    },
  });
  return el;
}

function appHarness(savedTx, savedFilter) {
  const timers = new Map(), elements = new Map(), notices = [], storage = new Map(), session = new Map();
  if (savedTx != null) storage.set('canoe-like.tx.v1', savedTx);
  if (savedFilter != null) session.set('canoeLike.rxFilters', savedFilter);
  let now = 0, nextID = 0;
  const context = {
    LiveLink: class {
      constructor(h) { this.h = h; this.supportsCycle = this.supportsTxStats = true; this.cycleRequestId = 0; this.commands = []; }
      open() {}
      sendCycle(cmd) { this.commands.push(cmd); return ++this.cycleRequestId; }
      stop() {}
      close() {}
    },
    window: { addEventListener() {} }, Parsers: P, performance: { now: () => now },
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    sessionStorage: {
      getItem: k => (session.has(k) ? session.get(k) : null),
      setItem: (k, v) => session.set(k, String(v)),
      removeItem: k => session.delete(k),
    },
    document: { createElement: tag => fakeEl(tag), createDocumentFragment: () => { const f = fakeEl('div'); f._isFragment = true; return f; },
      addEventListener() {}, querySelectorAll: () => [], getElementById: id => {
      if (id === "rxList") return elements.get(id) || null; // These tests exercise state, not DOM rendering.
      if (!elements.has(id)) {
        const el = fakeEl('div');
        if (id === 'toast') Object.defineProperty(el, 'textContent', { set: text => notices.push(text), get: () => notices.at(-1) || '' });
        elements.set(id, el);
      }
      return elements.get(id);
    } },
    setTimeout(fn, delay) { const id = ++nextID; timers.set(id, { fn, due: now + delay }); return id; },
    clearTimeout(id) { timers.delete(id); }, requestAnimationFrame() {},
  };
  // Keep production application functions; only replace the DOM boot code.
  const source = read('app.js'), boot = source.lastIndexOf('  /* ---------- boot: empty by default ---------- */');
  assert.ok(boot >= 0);
  const input = source.indexOf("$('txList').addEventListener('input'");
  const focus = source.indexOf("$('txList').addEventListener('focusin'", input);
  assert.ok(input > 0 && focus > input);
  context.Option = function(text, value) { this.text=text; this.value=value; };
  const receive = source.indexOf("$('rxOverwrite').onchange =");
  const limit = source.indexOf("$('rxLimit').onchange =", receive);
  assert.ok(receive > 0 && limit > receive);
  require('./language.cjs').run(source.slice(0, boot) + source.slice(input, focus) +
    source.slice(receive, limit) +
    '  window.rxCache = {rxLayoutOrder, rxLatest, rxRowEls, rxIdExpanded, order:()=>rxOrder, rxPageKeys, changeRxPage};' +
    '  window.filterApi = { renderReceive, syncFilterUI, loadRxFilterStore, buildFilterSigs, toggleRxSort,' +
    '    get filter() { return rxFilter; }, get render() { return rxFilterRender; }, get sort() { return rxSort; },' +
    '    setFloor: (v, src) => { rxFloor = v; rxFloorSource = src; }, setOverwrite: v => { rxOverwrite = v; } };' +
    '  window.testApi = { openLiveLink, txStopCycle, togglePick, updatePlot, historyStatus, currentAscTrace, rxDisplayKeys, traceBookmarks, saveBookmark, bookmarkTarget, liveTick, traceMatch, traceAt, sessionSummary, connectionLabel, trimLiveWindow, requestDisconnect, state, txFrame, txSignalText, txStartCycle, txSendOnce, txHandleTxAck, txHandleCycleStats, txStatusInfo, txBusLabel, txBusFullLabel, rxChannelLabel, shortChannelLabel, saveColWidth, loadColWidths, txPauseForEdit, txCancelCycle, txSetRowEnabled, txCommitSignal, txSignalText, txChooseMux, txSaveNow, txConfigObject, txParseConfigText, txApplyConfigRows, txExpanded, setTraceChannels, rebuildSeries, buildFrameIndex, frameForMsg, tick, stepPlayback, rxFrameEnd, parseLiveBitrate, rxIdOrderStyle, rxRowOrderStyle, nextRxSort, buildMsgMap, invalidateTxForDatabase, updateLiveStatsBar, liveOnFrames, normalizeLiveChannels, txChannelOptions, txSelectAllState, txToggleSelectAll, clampLiveDialogSize, readTraceFile, setLiveConnecting, getConnectGen: () => liveConnectGen, txFrame, setView: v => view=v }; })();',
    context, { filename: 'app.js' });
  return { api: context.window.testApi, cache:context.window.rxCache, filter: context.window.filterApi, notices, storage, session, elements, step(time) {
    now = time;
    const due = [...timers].filter(([, value]) => value.due <= now);
    for (const [id, value] of due) if (timers.delete(id)) value.fn();
  } };
}
const row = (idText, dataText, period = '100') => ({ idText, dataText, period, enabled: true });

test('TX rejects malformed, oversized and DLC-mismatched data instead of silently changing it', () => {
  const { api } = appHarness();
  for (const id of ['', '0x12G', '-1', '42x', '0x20000000']) assert.throws(() => api.txFrame(row(id, 'AA')), /ID 无效/);
  for (const data of ['ZZ', '100', '-1', 'AABB', '00 01 02 03 04 05 06 07 08']) assert.throws(() => api.txFrame(row('291', data)), /Data 无效/);
  api.state.msgById.set(291, { dlc: 2 });
  assert.throws(() => api.txFrame(row('291', 'AA')), /DLC/);
  assert.deepEqual(Array.from(api.txFrame(row('0x123', 'AA, 0xb')).data), [0xaa, 0x0b]);
  assert.equal(api.txFrame(row('0x1fffffff', '')).ext, true);
  assert.equal(api.txSignalText(signal(64), Array(8).fill(255)), '18446744073709551615');
});

test('single sends validate the full batch and report only submitted frames', () => {
  const { api, notices } = appHarness(), sent = [];
  api.state.live.on = true;
  api.state.live.link = { sendFrame: f => (sent.push(f.id), true) };
  api.state.tx.rows = [row('1', 'AA'), row('', 'FF')];
  api.txSendOnce();
  assert.deepEqual(sent, []);
  assert.match(notices.at(-1), /第 2 行/);
  api.state.tx.rows = [row('1', 'AA', '0')];
  api.txSendOnce();
  assert.deepEqual(sent, [1]);
  assert.match(notices.at(-1), /已提交 1 帧/);
  api.state.live.link.sendFrame = () => false;
  api.txSendOnce();
  assert.match(notices.at(-1), /已提交 0 \/ 1 帧/);
});

test('single-send acks credit the exact row, failures land on the row, bus is named', () => {
  const { api, notices } = appHarness(), sent = [];
  api.state.live.on = true;
  api.state.live.interface = 'pcan';
  api.state.live.channel = 'PCAN_USBBUS1';
  api.state.live.bitrate = 250000;
  api.state.live.link = { sendFrame: f => (sent.push(f), true) };
  assert.equal(api.txBusLabel(), 'pcan / CAN1 @ 250 kbit/s');
  assert.equal(api.txBusFullLabel(), 'pcan / PCAN_USBBUS1 @ 250 kbit/s');
  const a = row('0x123', 'AA'), b = row('0x123', 'BB');   // same ID, two rows
  api.state.tx.rows = [a, b];
  api.txSendOnce();
  assert.equal(sent.length, 2);
  assert.match(api.txStatusInfo(a).text, /等待确认/);
  api.txHandleTxAck({ ok: true, id: 0x123, key: b.rid, target: 'bus' });
  assert.equal(b.txStat.count, 1);
  assert.equal(a.txStat.count, 0);
  api.txHandleTxAck({ ok: true, id: 0x123, key: a.rid, target: 'bus' });
  assert.match(api.txStatusInfo(a).text, /已发 1 帧/);
  assert.match(api.txStatusInfo(a).title, /PCAN_USBBUS1/);
  assert.match(notices.at(-1), /已确认发送到 pcan \/ CAN1/);
  api.txSendOnce();
  api.txHandleTxAck({ ok: false, id: 0x123, key: a.rid, message: '总线未打开' });
  assert.match(api.txStatusInfo(a).text, /失败：总线未打开/);
  assert.equal(api.rxChannelLabel({ channel: 2 }), 'CAN2');
  assert.equal(api.rxChannelLabel({ channel: 1, channelLabel: 'PCAN_USBBUS1' }), 'CAN1');
  assert.equal(api.shortChannelLabel('PCAN_USBBUS2'), 'CAN2');
  assert.equal(api.shortChannelLabel('can0'), 'CAN1');
  assert.equal(api.shortChannelLabel('can1'), 'CAN2');
  assert.equal(api.shortChannelLabel('0'), 'CAN1');
  assert.equal(api.shortChannelLabel('COM3'), 'CAN1');
  assert.equal(api.shortChannelLabel('demo'), 'CAN1');
  assert.equal(api.shortChannelLabel('', 1), 'CAN2');
  assert.equal(api.shortChannelLabel('Channel 3'), 'CAN3');
});

test('dragged column widths persist and reset removes the entry', () => {
  const { api, storage } = appHarness();
  api.saveColWidth('rx:dir', 44);
  api.saveColWidth('rx:time', 88.6);
  assert.deepEqual({ ...api.loadColWidths() }, { 'rx:dir': 44, 'rx:time': 89 });
  api.saveColWidth('rx:dir', null);
  assert.deepEqual({ ...api.loadColWidths() }, { 'rx:time': 89 });
  api.saveColWidth('rx:time', null);
  assert.equal(storage.has('canoe-like.colWidths.v1'), false);
});

test('receive header puts Time first and every column has a resizer', () => {
  const html = read('index.html');
  const head = html.match(/<div class="rx-head">(.*?)<\/div>/)[1];
  const cols = [...head.matchAll(/data-col="(\w+)"/g)].map(m => m[1]);
  assert.deepEqual(cols, ['time', 'channel', 'dir', 'id', 'name', 'data']);
  for (const col of cols) assert.match(head, new RegExp('data-resize-col="rx:' + col + '"'));
});

test('online page greys out recording with a launcher hint', () => {
  const html = read('index.html'), css = read('style.css'), js = read('app.js');
  const hint = 'Run CANoe-Like.bat and use its local page to record';
  // Initial (unconnected / online) state is already grey; hint is hover-only.
  assert.match(html, new RegExp('class="record-bar record-unavailable hidden" id="recordControls"[^>]*title="' + hint + '"'));
  for (const id of ['recordToggle', 'recordStop', 'recordExport', 'historyButton'])
    assert.match(html, new RegExp('id="' + id + '"[^>]*title="' + hint + '"[^>]*disabled'));
  assert.match(html, /id="recordStatus" role="status"><\/span>/);
  assert.match(css, /\.record-bar\.record-unavailable button:disabled \{[^}]*grayscale/);
  // Bridge decides local_record; UI only reflects it, never enables recording itself.
  assert.match(js, /recordReady = st\.local_record === true/);
  assert.match(js, /classList\.toggle\('record-unavailable', !recordReady\)/);
  assert.match(js, /\$\('recordControls'\)\.title = recordReady \? '' : recordHint/);
  assert.doesNotMatch(js, /message = recordHint/);
  assert.match(css, /\.record-bar\.record-unavailable button:disabled \{[^}]*pointer-events: none/);
  // Import buttons sit immediately left of the bus button in the titlebar.
  const order = ['btnLoadDbc', 'btnLoadTrace', 'btnRealBus'].map(id => html.indexOf('id="' + id + '"'));
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2]);
  assert.equal((html.match(/id="btnLoadDbc"/g) || []).length, 1);
  assert.equal((html.match(/id="btnLoadTrace"/g) || []).length, 1);
});

test('transmit select-all toggles every row and reports partial state', () => {
  const { api } = appHarness();
  const a = { ...row('0x123', 'AA'), enabled: false };
  const b = { ...row('0x124', 'BB'), enabled: true };
  api.state.tx.rows = [a, b];
  assert.equal(api.txSelectAllState(), 'partial');
  api.txToggleSelectAll();
  assert.deepEqual(api.state.tx.rows.map(r => r.enabled), [true, true]);
  assert.equal(api.txSelectAllState(), 'all');
  api.txToggleSelectAll();
  assert.deepEqual(api.state.tx.rows.map(r => r.enabled), [false, false]);
  assert.equal(api.txSelectAllState(), 'none');
  api.state.tx.rows = [];
  assert.equal(api.txSelectAllState(), 'none');
});

test('live dialog channels are a multi-select dropdown, resizable, labels do not truncate', () => {
  const html = read('index.html'), css = read('style.css');
  assert.doesNotMatch(html, /<span[^>]*>(?:Multiple channels|多通道)<\/span>/);
  assert.match(html, /<span data-i18n="channel_2">Channel<\/span>[\s\S]*id="liveChannelDropdownBtn"[\s\S]*id="liveChannelSummary"[\s\S]*id="liveChannelPanel"[^>]*hidden[\s\S]*id="liveChannelChoices"[\s\S]*id="liveChannel"/);
  // No global default bitrate: manual channel carries its own rate select.
  assert.doesNotMatch(html, /Default bitrate|默认波特率|id="liveBitrate"|id="liveCustomBitrate"/);
  assert.match(html, /id="liveChannel"[\s\S]*id="liveManualBitrate"[\s\S]*id="liveManualCustomBitrate"/);
  assert.match(css, /\.tx-select-all \{[^}]*width: 100%; max-width: var\(--tx-enable-w\)/);
  assert.doesNotMatch(css, /\.tx-select-all \{[^}]*--tx-enable-w\) \+ 6px/);
  assert.match(html, /id="liveResizeHandle"/);
  assert.match(html, /id="txSelectAll"/);
  assert.match(css, /\.modal-row > span \{/);
  assert.doesNotMatch(css, /\.live-channel-name \{[^}]*ellipsis/);
  // Channel summary carries per-channel bitrate in parentheses, spaced out.
  const js = read('app.js');
  assert.match(js, /channelLabelWithRate\(label, rate\)/);
  assert.match(js, /picked\.join\(' · '\)/);
  assert.doesNotMatch(js, /picked\.join\('\+'\)/);
  const { api } = appHarness();
  assert.deepEqual({ ...api.clampLiveDialogSize(10, 10) }, { w: 380, h: 360 });
  assert.deepEqual({ ...api.clampLiveDialogSize(560.4, 520.6) }, { w: 560, h: 521 });
});

test('cycle status shows bridge counts cumulatively and clears on stop', () => {
  const { api } = appHarness();
  mockCycle(api);
  api.state.live.interface = 'pcan';
  api.state.live.channel = 'PCAN_USBBUS1';
  api.state.live.bitrate = 500000;
  const a = row('0x123', 'AA', '100');
  api.state.tx.rows = [a];
  api.txStartCycle();
  assert.match(api.txStatusInfo(a).text, /● 周期 100ms · 等待桥接计数/);
  api.txHandleCycleStats([{ key: a.rid, sent: 3, last_sent_at: 1700000000, period_ms: 100 }]);
  assert.match(api.txStatusInfo(a).text, /● 周期 100ms · 已发 3 帧/);
  api.txHandleCycleStats([{ key: a.rid, sent: 5, last_sent_at: 1700000001, period_ms: 100 }]);
  assert.equal(a.txStat.count, 5);
  // Bridge counter restarted (replace/reconnect): credit the new count only.
  api.txHandleCycleStats([{ key: a.rid, sent: 2, last_sent_at: 1700000002, period_ms: 100 }]);
  assert.equal(a.txStat.count, 7);
  api.txCancelCycle();
  assert.match(api.txStatusInfo(a).text, /已停 · 已发 7 帧/);
});

function mockCycle(api) {
  const commands = [];
  api.state.live.on = true;
  api.state.live.link = {
    supportsCycle: true,
    sendCycle(cmd, payload) { commands.push({cmd,payload}); return true; },
    sendFrame() { throw new Error('browser must not emit an individual periodic frame'); },
  };
  return commands;
}

test('browser submits one validated periodic list, never browser-driven frames; period 0 is excluded', () => {
  const { api, step } = appHarness(), commands = mockCycle(api);
  api.state.tx.rows = [row('0x123', 'AA', '0'), row('0x234', 'BB', '75')];
  api.txStartCycle();
  step(75); step(150); step(1000);
  assert.equal(commands.length,1);
  assert.equal(commands[0].cmd,'replace');
  assert.equal(commands[0].payload.rows.length,1);
  assert.equal(commands[0].payload.rows[0].period_ms,75);
  assert.equal(commands[0].payload.rows[0].frame.id,0x234);
  api.txPauseForEdit();
  assert.deepEqual(commands.map(x=>x.cmd),['replace','stop']);
});

test('closed or failed WebSocket does not accept a send', () => {
  const context = { window: {} };
  require('./language.cjs').run(read('live.js'), context);
  const link = new context.window.LiveLink();
  assert.equal(link.sendFrame({}), false);
  link.ws = { readyState: 1, send() { throw Error('closed'); } };
  assert.equal(link.sendFrame({}), false);
  assert.equal(link.sendCycle('stop',{}),false);
});

test('older bridge receives no browser fallback for periodic sending', () => {
  const { api, notices } = appHarness(), commands = mockCycle(api);
  api.state.live.link.supportsCycle = false;
  api.state.tx.rows = [row('0x123','AA','100')];
  api.txStartCycle();
  assert.equal(commands.length,0);
  assert.match(notices.at(-1),/重新下载 bridge.zip/);
});

test('unchecking and rechecking only changes the selected row at the bridge', () => {
  const { api } = appHarness(), commands = mockCycle(api);
  const a = row('0x123', 'AA', '100');
  const b = row('0x234', 'BB', '75');
  api.state.tx.rows = [a,b];
  api.txStartCycle();
  assert.equal(api.txSetRowEnabled(a,false), false);
  assert.equal(api.state.tx.cycle.has(b), true);
  assert.equal(api.txSetRowEnabled(a,true), true);
  assert.deepEqual(commands.map(x=>x.cmd),['replace','remove','upsert']);
  assert.equal(commands[1].payload.key,a.rid);
  assert.equal(commands[2].payload.row.key,a.rid);
});

test('invalid re-enable cannot affect a running row; disabling the last active row clears state', () => {
  const { api, notices } = appHarness(), commands = mockCycle(api);
  const good = row('0x234','AA','75');
  const bad = { ...row('0x123','ZZ'), enabled:false };
  const zero = { ...row('0x345','AA','0'), enabled:false };
  api.state.tx.rows = [good,bad,zero];
  api.txStartCycle();
  assert.equal(api.txSetRowEnabled(bad,true),false);
  assert.match(notices.at(-1),/Data 无效/);
  assert.equal(api.txSetRowEnabled(zero,true),true);
  api.txSetRowEnabled(good,false);
  assert.equal(api.state.tx.cycle,null);
  assert.deepEqual(commands.map(x=>x.cmd),['replace','remove']);
});

test('committed signal sends one update for that row, retaining its configured period', () => {
  const { api } = appHarness(), commands = mockCycle(api);
  api.state.msgById.set(0x123, { dlc:2, signals:[{...signal(4,{startBit:4}),name:'mode'}] });
  const a = row('0x123','A6 CC','100');
  api.state.tx.rows = [a,row('0x234','11','75')];
  api.txStartCycle();
  api.txCommitSignal(a,'mode','3');
  assert.equal(a.dataText,'36 CC');
  assert.deepEqual(commands.map(x=>x.cmd),['replace','upsert']);
  const {key,period_ms,frame}=commands[1].payload.row;
  assert.equal(key,a.rid);
  assert.equal(period_ms,100);
  assert.deepEqual(Array.from(frame.data),[0x36,0xcc]);
});

test('invalid and inactive signal edits create no unintended bridge commands', () => {
  const {api}=appHarness(), commands=mockCycle(api);
  const config={ dlc:1, signals:[{...signal(8),name:'value'}] };
  api.state.msgById.set(0x123,config); api.state.msgById.set(0x234,config); api.state.msgById.set(0x345,config);
  const a=row('0x123','11','100'), b={...row('0x234','22','75'),enabled:false}, zero=row('0x345','33','0');
  api.state.tx.rows=[a,b,zero];
  api.txStartCycle();
  assert.throws(()=>api.txCommitSignal(a,'value','256'),/超出可编码/);
  assert.equal(a.dataText,'11');
  api.txCommitSignal(b,'value','6'); api.txCommitSignal(zero,'value','7');
  assert.deepEqual([b.dataText,zero.dataText],['06','07']);
  assert.deepEqual(commands.map(x=>x.cmd),['replace']);
  api.txCancelCycle();
  api.txCommitSignal(a,'value','8');
  assert.deepEqual(commands.map(x=>x.cmd),['replace','stop']);
});

test('classical standard and extended frames sharing an ID never cross-decode or use the wrong TX format', () => {
  const def = P.parseDatabase([
    'BO_ 291 Std: 1 ECU', ' SG_ Normal : 0|8@1+ (1,0) [0|255] "" ECU',
    'BO_ 2147483939 Ext: 2 ECU', ' SG_ Wide : 0|16@1+ (1,0) [0|65535] "" ECU',
  ].join('\n'), 'both.dbc');
  const trace = P.parseTrace('0.1 1 123 Rx d 1 11\n0.2 1 00000123x Rx d 2 22 33', 'both.asc');
  const ss = P.buildSeries(trace.frames, def.signals);
  assert.equal(ss[0].points.length, 1);
  assert.equal(ss[0].points[0].v, 0x11);
  assert.equal(ss[1].points.length, 1);
  assert.equal(ss[1].points[0].v, 0x3322);
  const { api } = appHarness();
  for (const m of def.messages) api.state.msgById.set(m.id, m);
  assert.equal(api.txFrame(row('0x123', 'AA')).ext, false);
  assert.equal(api.txFrame(row('0x123x', 'AA BB')).ext, true);
  assert.equal(api.txFrame(row('0x123x', 'AA BB')).id, 0x123);
  assert.throws(() => api.txFrame(row('0x123x', 'AA')), /DLC/);
  api.state.msgById.delete(291);
  assert.throws(() => api.txFrame(row('0x123', 'AA BB')), /扩展帧/);
});

test('scaled enum selects and displays raw keys; DBC ranges are enforced', () => {
  const def = P.parseDatabase([
    'BO_ 291 Status: 2 ECU',
    ' SG_ Mode : 0|8@1+ (0.5,10) [10|20] "" ECU',
    ' SG_ Limit : 8|8@1+ (1,0) [0|100] "" ECU',
    'VAL_ 291 Mode 0 "Off" 1 "Standby" 2 "Active" ;',
  ].join('\n'), 'mode.dbc');
  const { api } = appHarness();
  api.state.msgById.set(291, def.messages[0]);
  const a = row('0x123', '00 04');
  api.txCommitSignal(a, 'Mode', '2');
  assert.equal(a.dataText, '02 04');
  const s = def.signals[0];
  assert.equal(api.txSignalText(s, [1,4]), '1');
  assert.equal(P.formatValue(s, P.decodeSignal(s,[1,4])), 'Standby (1)');
  assert.throws(() => api.txCommitSignal(a, 'Limit', '150'), /DBC 定义范围/);
  assert.equal(a.dataText, '02 04');
  // Partial enum tables must not block free numeric entry (e.g. range notes
  // like "00: none / 01-64: number" collapse to a single defined label).
  api.txCommitSignal(a, 'Mode', '5');
  assert.equal(a.dataText, '05 04');
  api.txCommitSignal(a, 'Mode', 'Standby (1)');
  assert.equal(a.dataText, '01 04');
  api.txCommitSignal(a, 'Mode', 'Active');
  assert.equal(a.dataText, '02 04');
  assert.throws(() => api.txCommitSignal(a, 'Mode', 'Nope'), /无效的枚举值/);
  assert.throws(() => api.txCommitSignal(a, 'Mode', 'Standby (2)'), /无效的枚举值/);
  assert.equal(a.dataText, '02 04');
});

test('DBC SIG_VALTYPE_ treats IEEE-754 float32 and float64 as floats in both byte orders', () => {
  const def = P.parseDatabase([
    'BO_ 291 Floats: 8 ECU',
    ' SG_ F32 : 0|32@1+ (1,0) [-100|100] "" ECU',
    ' SG_ F64 : 7|64@0+ (2,1) [-100|100] "" ECU',
    'SIG_VALTYPE_ 291 F32: 1;',
    'SIG_VALTYPE_ 291 F64 : 2;',
  ].join('\n'), 'floats.dbc');
  assert.equal(def.signals[0].float,1);
  assert.equal(def.signals[1].float,2);
  const le = [0,0,0,0,0xcc,0xdd,0xee,0xff], be = [...Array(8).fill(0)];
  P.encodeSignal(def.signals[0], '1.25', le);
  assert.deepEqual(le,[0,0,0xa0,0x3f,0xcc,0xdd,0xee,0xff]);
  assert.equal(P.decodeSignal(def.signals[0],le),1.25);
  P.encodeSignal(def.signals[1], '-4', be);
  const expected = Buffer.alloc(8); expected.writeDoubleBE(-2.5);
  assert.deepEqual(be,Array.from(expected));
  assert.equal(P.decodeSignal(def.signals[1],be),-4);
});

test('unsupported multiplex layouts and malformed float declarations are visible and fail closed for TX', () => {
  const mixed = P.parseDatabase([
    'BO_ 291 Mux: 2 ECU',
    ' SG_ Selector M : 0|8@1+ (1,0) [0|2] "" ECU',
    ' SG_ M1 m1M : 8|8@1+ (1,0) [0|255] "" ECU',
    'BO_ 564 Broken: 1 ECU',
    ' SG_ Type : 0|8@1+ (1,0) [0|255] "" ECU',
    'SIG_VALTYPE_ 564 Type : 2;',
  ].join('\n'), 'unsafe.dbc');
  assert.equal(mixed.issues.length,2);
  assert.equal(mixed.signals.length,0);
  const { api } = appHarness();
  for (const m of mixed.messages) api.state.msgById.set(m.id,m);
  assert.throws(() => api.txFrame(row('0x123','01 09')), /复用报文/);
  assert.throws(() => api.txFrame(row('0x234','01')), /浮点定义/);
});

test('CSV, candump and TRC parse valid data and reject length mismatches', () => {
  const csv = P.parseTrace('0.1,0x123,01 02\n0.2,0x123x,"03, 04"\n0.3,0x123,XX', 'trace.csv');
  assert.equal(csv.frames.length,2);
  assert.equal(csv.meta.skipped,1);
  assert.equal(csv.frames[1].extended,true);
  const trace = P.parseTrace('0.01 1 123 Rx d 1 01 FF\n0.02 1 123 Rx d 2 02\n0.03 2 123 Rx d 1 03', 'trace.asc');
  assert.equal(trace.frames.length,1);
  assert.equal(trace.frames[0].channel,2);
  assert.equal(trace.frames[0].data[0],3);
  assert.equal(P.parseTrace('(1.25) can0 123#0102', 'candump.log').frames[0].time,1.25);
  const trc = P.parseTrace(';$FILEVERSION=2.1\n;$COLUMNS=N,O,T,B,I,d,L,D\n1 1250.000 DT 1 0123 Rx 2 01 02\n2 1450.000 DT 1 0123 Rx 2 01', 'test.trc');
  assert.equal(trc.frames.length,1);
  assert.equal(trc.frames[0].time,1.25);
});

test('sample at an exact frame timestamp; no look-ahead or zero-span playback loop', () => {
  const { api } = appHarness();
  api.state.frames = [{id:1,time:0,data:[1]},{id:1,time:1,data:[2]},{id:2,time:2,data:[3]}];
  api.buildFrameIndex();
  assert.equal(api.frameForMsg(1,1).data[0],2);
  assert.equal(api.frameForMsg(2,0),null);
  api.state.frames = [{id:1,time:0,data:[1]}];
  Object.assign(api.state,{time:0,playing:true,loop:true,firstTime:0,lastTime:0,lastRaf:0});
  api.setView({setCurrentTime(){}});
  api.tick(50);
  assert.equal(api.state.time,0);
  assert.equal(api.state.playing,false);
});

const muxSym = [
  'FormatVersion=6.0', '{SENDRECEIVE}',
  '["MuxUnit"]', 'ID=200h', 'Len=2', 'Mux="Speed branch" 0,2 0h',
  'Var=Reading unsigned 2,6', 'Var=Temp signed 8,8',
  '[MuxUnit]', 'Len=3', 'Mux="Torque branch" 0,2 1h',
  'Var=Reading unsigned 16,8 /f:0.5', 'Var=Temp signed 8,8',
].join('\n');

test('SYM multiplex continuations with different lengths decode only their active branch; shared signals are unique', () => {
  const db=P.parseDatabase(muxSym,'mux.sym');
  assert.equal(db.issues.length,0);
  assert.equal(db.messages.length,1);
  const m=db.messages[0];
  assert.equal(m.mux.branches.size,2);
  assert.equal(db.signals.filter(s=>s.name==='Reading').length,2);
  assert.equal(db.signals.filter(s=>s.name==='Temp').length,1);
  const a=[0b00100100,0xff], b=[1,0xfe,32];
  assert.equal(P.muxBranch(m,a).label,'Speed branch');
  assert.equal(P.muxBranch(m,b).label,'Torque branch');
  assert.equal(P.activeSignals(m,b,false).find(s=>s.name==='Reading').muxValue,'1');
  assert.equal(P.activeSignals(m,[2,0xfe,32],false).length,0);
  assert.equal(P.activeSignals(m,[1,0xfe],false).length,0);
  const series=P.buildSeries([{id:0x200,time:0,data:a},{id:0x200,time:1,data:b},{id:0x200,time:2,data:[1,0x00]}],db.signals);
  assert.equal(series.find(s=>s.sig.muxValue==='0').points[0].v,9);
  assert.equal(series.find(s=>s.sig.muxValue==='0').points.length,1);
  assert.equal(series.find(s=>s.sig.muxValue==='1').points[0].v,16);
  assert.equal(series.find(s=>s.sig.name==='Temp').points.length,2);
  assert.equal(series.find(s=>s.sig.name==='Temp').points[1].v,-2);
});

test('SYM Motorola selector and hexadecimal branch value are interpreted as raw bits', () => {
  const db=P.parseDatabase('FormatVersion=6.0\n{RECEIVE}\n[A]\nID=300h\nLen=2\nMux=Five 0,3 5h -m\nVar=Raw unsigned 8,8','motorola.sym');
  assert.equal(db.issues.length,0);
  const m=db.messages[0];
  assert.equal(P.muxBranch(m,[0xa0,0x52]).value,'5');
  assert.deepEqual(Array.from(P.selectMuxPayload(m,'5',null)),[0xa0,0]);
});

test('SYM duplicate, overlapping, ambiguous and nested mux layouts remain blocked', () => {
  const variants = [
    muxSym.replace('Torque branch" 0,2 1h','Torque branch" 0,2 0h'),
    muxSym.replace('Torque branch" 0,2 1h','Torque branch" 2,2 1h'),
    muxSym.replace('Var=Reading unsigned 2,6','Var=Reading unsigned 0,8'),
    muxSym.replace('Len=3','Len=3 -v'),
    muxSym.replace('Var=Reading unsigned 2,6','Mux=Other 1,2 0h\nVar=Reading unsigned 2,6'),
    muxSym.replace('Var=Reading unsigned 2,6','Sig=Missing 2'),
  ];
  for(const text of variants){
    const db=P.parseDatabase(text,'unsafe.sym');
    assert.equal(db.messages.length,1);
    assert.ok(db.messages[0].blocked,text);
    assert.equal(db.signals.length,0);
  }
});

test('mux Tx requires a branch, never allows inactive-branch edits, and switches without affecting other rows', () => {
  const {api}=appHarness(), commands=mockCycle(api);
  const m=P.parseDatabase(muxSym,'mux.sym').messages[0];
  api.state.msgById.set(m.id,m);
  const a=row('0x200','24 FF','100'), b=row('0x234','AA','75');
  api.state.tx.rows=[a,b];
  assert.throws(()=>api.txFrame(a),/选择复用分支/);
  api.txChooseMux(a,'0');
  assert.equal(a.enabled,false);
  assert.equal(a.dataText,'00 FF'); // shared Temp is preserved; branch bits are reset
  api.txCommitSignal(a,'@branch:0:Reading','9');
  assert.equal(a.dataText,'24 FF');
  assert.throws(()=>api.txCommitSignal(a,'@branch:1:Reading','3'),/找不到该信号/);
  api.txSetRowEnabled(a,true);
  api.txStartCycle();
  api.txChooseMux(a,'1');
  assert.equal(a.enabled,false);
  assert.equal(a.dataText,'01 FF 00');
  assert.equal(api.state.tx.cycle.has(b),true);
  assert.deepEqual(commands.map(c=>c.cmd),['replace','remove']);
  api.txCommitSignal(a,'@branch:1:Reading','5.5');
  assert.equal(a.dataText,'01 FF 0B');
  assert.throws(()=>api.txFrame({...a,dataText:'00 FF 0B'}),/选择器或长度/);
  api.txSetRowEnabled(a,true);
  assert.equal(commands.at(-1).cmd,'upsert');
  assert.deepEqual(Array.from(commands.at(-1).payload.row.frame.data),[1,255,11]);
});

test('explicitly defined FD SYM never silently transmits as classic CAN', () => {
  const db=P.parseDatabase('FormatVersion=6.0\n{SEND}\n[FDMsg]\nID=201h\nType=FDStandard\nLen=8\nVar=Data unsigned 0,8','fd.sym');
  assert.equal(db.messages[0].fd,true);
  const {api}=appHarness();api.state.msgById.set(0x201,db.messages[0]);
  assert.throws(()=>api.txFrame(row('0x201','00 00 00 00 00 00 00 00')),/CAN FD/);
  assert.equal(P.activeSignals(db.messages[0],Array(8).fill(0),false).length,0);
  assert.equal(P.activeSignals(db.messages[0],Array(8).fill(0),true).length,1);
});

const equivalentDbc = [
  'BO_ 512 MuxUnit: 2 ECU',
  ' SG_ Mux M : 0|2@1+ (1,0) [0|3] "" ECU',
  ' SG_ Speed m0 : 2|6@1+ (1,0) [0|63] "" ECU',
  ' SG_ Torque m1 : 2|6@1+ (0.5,0) [0|31.5] "" ECU',
  ' SG_ Temp : 8|8@1- (1,0) [-128|127] "" ECU',
  'VAL_ 512 Mux 0 "Speed branch" 1 "Torque branch" ;',
].join('\n');
const equivalentSym = [
  'FormatVersion=6.0', '{SENDRECEIVE}',
  '[MuxUnit]', 'ID=200h', 'Len=2', 'Mux="Speed branch" 0,2 0h',
  'Var=Speed unsigned 2,6', 'Var=Temp signed 8,8',
  '[MuxUnit]', 'Len=2', 'Mux="Torque branch" 0,2 1h',
  'Var=Torque unsigned 2,6 /f:0.5', 'Var=Temp signed 8,8',
].join('\n');

test('equivalent DBC and SYM mux files decode the same data and encode the same bytes', () => {
  const first = P.parseDatabase(equivalentDbc,'layout.dbc');
  const second = P.parseDatabase(equivalentSym,'layout.sym');
  const samples=[{id:512,time:0,data:[0x24,0xff]},{id:512,time:1,data:[0x2d,0xfe]},{id:512,time:2,data:[0x2e,0xfe]}];
  const expected={'Mux':[[0,0],[1,1]],'Speed':[[0,9]],'Torque':[[1,5.5]],'Temp':[[0,-1],[1,-2]]};
  for (const db of [first,second]) {
    assert.equal(db.issues.length,0);
    const m=db.messages[0];
    assert.deepEqual(Array.from(m.mux.branches.keys()),['0','1']);
    const summary=Object.fromEntries(Array.from(P.buildSeries(samples,db.signals),s=>[s.sig.name,Array.from(s.points,p=>[p.t,p.v])]));
    assert.deepEqual(summary,expected);
    for (const f of samples.slice(0,2)) {
      const selected = P.muxBranch(m,f.data).value;
      assert.equal(selected,String(f.time));
      assert.equal(P.activeSignals(m,f.data,false).length,3);
    }
    assert.equal(P.activeSignals(m,samples[2].data,false).length,0);
    const {api}=appHarness();
    api.state.msgById.set(m.id,m);
    const send=row('0x200','24 FF');
    api.txChooseMux(send,'1');
    assert.equal(send.dataText,'01 FF');
    api.txCommitSignal(send,'@branch:1:Torque','5.5');
    const tx=api.txFrame(send);
    assert.equal(tx.id,0x200);
    assert.equal(tx.ext,false);
    assert.deepEqual(Array.from(tx.data),[0x2d,0xff]);
  }
});

test('DBC extended-mux records accept explicit values on one selector, but reject ranges or conflicting selectors', () => {
  const extra='\nSG_MUL_VAL_ 512 Speed Mux 0-0, 2-2;';
  const db=P.parseDatabase(equivalentDbc+extra,'layout.dbc');
  assert.equal(db.issues.length,0);
  const m=db.messages[0];
  assert.ok(m.mux.branches.has('2'));
  assert.deepEqual(Array.from(P.activeSignals(m,[0x26,0xff],false),s=>s.name),['Mux','Temp','Speed']);
  for(const line of [
    'SG_MUL_VAL_ 512 Speed Mux 0-2;',
    'SG_MUL_VAL_ 512 Speed OtherSelector 0-0;',
    'SG_MUL_VAL_ 512 Speed Mux 2-2;',
    'SG_MUL_VAL_ 512;',
  ]) {
    const out=P.parseDatabase(equivalentDbc+'\n'+line,'blocked.dbc');
    assert.ok(out.messages[0].blocked);
    assert.equal(out.signals.length,0);
  }
});

test('explicit DBC frame-format attribute does not allow an FD mux frame to be sent as classic CAN', () => {
  const attrs='\nBA_DEF_ BO_ "VFrameFormat" ENUM "StandardCAN","StandardCAN_FD";\nBA_ "VFrameFormat" BO_ 512 1;';
  const db=P.parseDatabase(equivalentDbc+attrs,'fd.dbc');
  const m=db.messages[0];
  assert.equal(m.fd,true);
  assert.equal(P.activeSignals(m,[0x24,0xff],false).length,0);
  assert.equal(P.activeSignals(m,[0x24,0xff],true).length,3);
  const {api}=appHarness();api.state.msgById.set(m.id,m);
  assert.throws(()=>api.txFrame(row('0x200','24 FF')),/CAN FD/);
  assert.throws(()=>api.txChooseMux(row('0x200','24 FF'),'0'),/无效的复用分支/);
});


test('database changes disarm idle rows, retain raw bytes and allow intentional raw sends', () => {
  const { api } = appHarness();
  const raw = row('0x123', 'A0'), db = row('0x456x', '01');
  db.muxSelection = '1';
  api.state.tx.rows.push(raw, db);
  const result = api.invalidateTxForDatabase();
  assert.equal(result.stopped, false);
  assert.equal(result.invalidated, true);
  assert.equal(raw.enabled, false);
  assert.equal(db.enabled, false);
  assert.equal(db.muxSelection, null);
  assert.equal(raw.dataText, 'A0');
  assert.equal(api.txSetRowEnabled(raw, true), true);
  assert.equal(api.txFrame(raw).data[0], 0xa0);
});

test('Step visits every frame including distinct frames with the same timestamp', () => {
  const { api } = appHarness();
  api.state.frames = [{id:0x123,time:0,data:[1]}, {id:0x123,time:0,data:[2]}, {id:0x234,time:1,data:[3]}];
  Object.assign(api.state, {time:0, firstTime:0, lastTime:1, follow:false, currentIndex:-1});
  api.setView({setCurrentTime(){}});
  api.buildFrameIndex();
  api.stepPlayback();
  assert.equal(api.rxFrameEnd(), 1);
  assert.equal(api.frameForMsg(0x123, 0).data[0], 1);
  api.stepPlayback();
  assert.equal(api.rxFrameEnd(), 2);
  assert.equal(api.frameForMsg(0x123, 0).data[0], 2);
  api.stepPlayback();
  assert.equal(api.rxFrameEnd(), 3);
  assert.equal(api.state.time, 1);
  api.stepPlayback();
  assert.equal(api.rxFrameEnd(), 3);
});

test('ASC base dec governs both ID and bytes; invalid bytes are not read as hex', () => {
  const trace = P.parseTrace([
    'date Sat Dec 5', 'base dec timestamps absolute',
    '0.000000 1 291 Rx d 2 12 171', '1.000000 1 291x Rx d 1 255',
    '2.000000 1 291 Rx d 1 256', '3.000000 1 CANFD Rx d 1 12',
  ].join('\n'), 'dec.asc');
  assert.deepEqual(Array.from(trace.frames, f => [f.id, f.extended, ...f.data]),
    [[0x123, false, 12, 171], [0x123, true, 255]]);
  assert.equal(trace.meta.headers, 2);
  assert.equal(trace.meta.skipped, 1);
  assert.equal(trace.meta.unsupported, 1);
});

test('TRC 1.0 accepts regular frames without a direction; TRC L and l differ for FD', () => {
  const t1 = P.parseTrace('1) 1841 0001 8 00 00 00 00 00 00 00 00', 'v1.trc');
  assert.equal(t1.frames[0].id, 1);
  assert.equal(t1.frames[0].time, 1.841);
  assert.equal(t1.frames[0].data.length, 8);
  for (const [col, length] of [['L', 9], ['l', 12]]) {
    const t2 = P.parseTrace(';$FILEVERSION=2.1\n;$COLUMNS=N,O,T,B,I,d,R,'+col+',D\n' +
      '1 1000.000 FB 1 0300 Rx - '+length+' '+Array(12).fill('A0').join(' '), 'v2.trc');
    assert.equal(t2.frames[0].data.length, 12);
    assert.equal(t2.frames[0].fd, true);
    assert.equal(t2.frames[0].brs, true);
  }
});

test('non-mux DLC mismatch displays raw data only across Receive, card and plot', () => {
  const m = P.parseDatabase('BO_ 291 Msg: 2 ECU\n SG_ Foo : 0|8@1+ (1,0) [0|255] "" RX', 't.dbc').messages[0];
  const frame = {id:291,time:0,data:[0x42]};
  assert.equal(P.activeSignals(m, frame.data, false).length, 0);
  assert.equal(P.signalActive(m.signals[0], frame.data, false), false);
  assert.equal(P.buildSeries([frame], m.signals)[0].points.length, 0);
  assert.equal(P.activeSignals(m, [0x42,0], false).length, 1);
});

test('length-agnostic SYM decodes only complete fields from six received bytes without changing TX', () => {
  const sym = [
    'FormatVersion=6.0', '{SENDRECEIVE}',
    '[Variable]', 'ID=123h', 'Type=Standard',
    'Var=First unsigned 0,8', 'Var=Sixth unsigned 40,8',
    'Var=CrossesEnd unsigned 44,8', 'Var=Seventh unsigned 48,8',
    'Var=MotorolaCrossesEnd unsigned 40,9 -m',
    '[Fixed]', 'ID=124h', 'Len=8', 'Var=First unsigned 0,8',
  ].join('\n');
  const db = P.parseDatabase(sym, 'length.sym');
  const [variable, fixed] = db.messages;
  assert.equal(db.issues.length, 0);
  assert.equal(variable.dlc, 8); // Preserve the pre-existing transmit length.
  assert.equal(variable.variableRxLength, true);
  const six = [1, 2, 3, 4, 5, 6], eight = six.concat(7, 8);
  assert.equal(P.messageRxLengthMatches(variable, six, false), true);
  assert.equal(P.messageRxLengthMatches(fixed, six, false), false);
  assert.equal(P.activeSignals(variable, six.concat(7, 8, 9), false).length, 0);
  assert.equal(P.activeSignals(variable, six, true).length, 0);
  assert.equal(P.activeSignals(fixed, six, false).length, 0);
  assert.equal(P.activeSignals(fixed, eight, false).length, 1);
  const sigs = P.activeSignals(variable, six, false);
  assert.deepEqual(Array.from(sigs, sig => P.decodeSignal(sig, six)), [1, 6, NaN, NaN, NaN]);
  assert.equal(P.signalActive(sigs[1], six, false), true);
  assert.equal(P.formatValue(sigs[2], P.decodeSignal(sigs[2], six)), '--');
  const series = P.buildSeries([{id:0x123,time:0,data:six},{id:0x123,time:1,data:eight},
    {id:0x124,time:2,data:six}], db.signals);
  assert.deepEqual(Array.from(series, sr => Array.from(sr.points, p => p.t)), [[0,1],[0,1],[1],[1],[1],[]]);
  const { api } = appHarness();
  api.state.msgById.set(0x123, variable);
  assert.throws(() => api.txFrame(row('0x123', '01 02 03 04 05 06')), /DLC/);
  assert.equal(api.txFrame(row('0x123', '01 02 03 04 05 06 07 08')).data.length, 8);
});

test('commented-out SYM length is variable, malformed length does not silently become variable', () => {
  const sym = [
    'FormatVersion=5.0', '{RECEIVE}',
    '[Any]', 'ID=201h', '// DLC=8', 'Var=Value unsigned 0,8',
    '[Unknown]', 'ID=202h', 'Len=invalid', 'Var=Value unsigned 0,8',
  ].join('\n');
  const db = P.parseDatabase(sym, 'length.sym');
  assert.equal(db.messages[0].variableRxLength, true);
  assert.equal(db.messages[1].variableRxLength, false);
  assert.equal(P.activeSignals(db.messages[1], [1], false).length, 0);
});


test('Receive display ranks actual numeric IDs, not the extension flag or hex text', () => {
  const { api } = appHarness();
  const frames = [
    { id: 0x20, extended: true, name: 'low extended' },
    { id: 0x123, extended: false, name: 'first standard' },
    { id: 0x20, extended: false, name: 'low standard' },
    { id: 0x1fffffff, extended: true, name: 'largest extended' },
    { id: 0x123, extended: false, name: 'second standard' },
  ];
  const orders = f => api.rxIdOrderStyle(P.frameKey(f)).split(';').map(kv => Number(kv.split(':')[1]));
  const byDirection = axis => frames.slice().sort((a, b) => orders(a)[axis] - orders(b)[axis]).map(f => f.name);
  assert.deepEqual(byDirection(0), ['low standard','low extended','first standard','second standard','largest extended']);
  assert.deepEqual(byDirection(1), ['largest extended','first standard','second standard','low standard','low extended']);
  assert.equal(frames[0].name, 'low extended');
  assert.deepEqual(orders({id:0,extended:false}), [0,0]);
});


test('Receive name order follows the active database, sorting numeric suffixes and keeping equal names tied', () => {
  const { api } = appHarness();
  const msg = (id, name) => ({ id, name });
  const [ten, two, equal, alpha, missing] = [
    msg(291, 'Frame10'), msg(292, 'Frame2'), msg(293, 'frame2'), msg(294, 'Alpha'), msg(295, ''),
  ];
  api.state.db = { messages: [ten,two,equal,alpha,missing] };
  api.buildMsgMap();
  const rankOf = m => api.rxRowOrderStyle(m.id, m).split(';').slice(2);
  assert.deepEqual(rankOf(alpha), ['--rx-name-asc:0','--rx-name-desc:0']);
  assert.deepEqual(rankOf(equal), rankOf(two));
  assert.deepEqual(rankOf(ten), ['--rx-name-asc:2','--rx-name-desc:-2']);
  assert.deepEqual(rankOf(missing), []);
  api.state.db = { messages: [ten,alpha] };
  api.buildMsgMap();
  assert.deepEqual(rankOf(ten), ['--rx-name-asc:1','--rx-name-desc:-1']);
});

test('Receive toggles one sort at a time, and switching columns starts ascending', () => {
  const { api } = appHarness();
  let mode = '';
  const clicks = ['id','id','name','name','name','id'];
  assert.deepEqual(clicks.map(c => mode = api.nextRxSort(mode,c)),
    ['id-asc','id-desc','name-asc','name-desc','','id-asc']);
});


test('Real Bus rates are integer bit/s and malformed custom input never falls back', () => {
  const { api } = appHarness();
  for (const rate of [125000, 250000, 400000, 500000, 1000000]) {
    assert.equal(api.parseLiveBitrate(String(rate)), rate);
  }
  for (const invalid of ['', ' ', '250K', '2e5', '250.5', '0', '-100', '1000001', '0xff']) {
    assert.throws(() => api.parseLiveBitrate(invalid), /整数/);
  }
});

test('enum keys beyond DBC max stay sendable; bit length still bounds entry', () => {
  // Bitfield fault code: sheet max=17 but Bit10 gives enum key 1024 (12-bit).
  const def = P.parseDatabase([
    'BO_ 291 Status: 2 ECU',
    ' SG_ Error_Code : 0|12@1+ (1,0) [0|17] "" ECU',
    'VAL_ 291 Error_Code 0 "None" 1 "IGBT" 2 "OverVolt" 4 "UnderVolt" 8 "TempSensor" 1024 "Comm" ;',
  ].join('\n'), 'err.dbc');
  const sig = def.signals[0];
  assert.deepEqual(P.encodeSignal(sig, '8', [0, 0], true), [8, 0]);
  assert.deepEqual(P.encodeSignal(sig, '1024', [0, 0], true), [0, 4]);
  // Bitfield combinations (multi-select checkboxes / free numeric entry).
  assert.deepEqual(P.encodeSignal(sig, '5', [0, 0], true), [5, 0]);       // Bit0+Bit2
  assert.deepEqual(P.encodeSignal(sig, '1025', [0, 0], true), [1, 4]);    // Bit0+Bit10
  assert.equal(Number(P.decodeRawSignal(sig, [5, 0])), 5);
  assert.throws(() => P.encodeSignal(sig, '8192', [0, 0], true), /超出/);
  // Multi-select summary / joined labels resolve through the commit path.
  const { api } = appHarness();
  api.state.msgById.set(291, def.messages[0]);
  const a = row('0x123', '00 00');
  api.txCommitSignal(a, 'Error_Code', 'IGBT+UnderVolt');
  assert.equal(a.dataText, '05 00');
  api.txCommitSignal(a, 'Error_Code', 'IGBT+UnderVolt (5)');
  assert.equal(a.dataText, '05 00');
  api.txCommitSignal(a, 'Error_Code', '3 项 (7)');
  assert.equal(a.dataText, '07 00');
  api.txCommitSignal(a, 'Error_Code', 'None');
  assert.equal(a.dataText, '00 00');
});

test('transmit row payload is isolated per message ID and per row', () => {
  const k1 = P.messageKey(0x1820F3B2, true), k2 = P.messageKey(0x1821F3B2, true);
  const row1 = { idText: '0x1820F3B2', dataText: '', muxSelection: null };
  const row2 = { idText: '0x1821F3B2', dataText: '', muxSelection: null };
  P.switchTxRowId(row1, k1); P.switchTxRowId(row2, k2);
  row1.dataText = '00 28 28 00 00 00 00 00';
  // Switching row1 to the second message starts blank, not with row1 settings.
  assert.equal(P.switchTxRowId(row1, k2), true);
  assert.equal(row1.dataText, '');
  assert.equal(row2.dataText, '');
  row1.dataText = '01 02 03 04 05 06 07 08';
  // Switching back restores the first message's own settings.
  assert.equal(P.switchTxRowId(row1, k1), true);
  assert.equal(row1.dataText, '00 28 28 00 00 00 00 00');
  assert.equal(row2.dataText, '');
});

test('transmit config auto-saves to localStorage and restores without cycle', () => {
  const key = 0x80000000 + 0x1820F3B2;
  const saved = JSON.stringify({ v: 1, rows: [{
    enabled: true, idText: '0x1820F3B2x', dataText: '01 02', period: '200',
    muxSelection: null, boundKey: key, expanded: true,
    dataByKey: { [key]: { dataText: '01 02', muxSelection: null } },
  }] });
  const { api, storage } = appHarness(saved);
  assert.equal(api.state.tx.rows.length, 1);
  const restored = api.state.tx.rows[0];
  assert.equal(restored.idText, '0x1820F3B2x');
  assert.equal(restored.dataText, '01 02');
  assert.equal(restored.period, '200');
  assert.equal(restored.enabled, true);
  assert.equal(restored.boundKey, key);
  assert.equal(restored.dataByKey[key].dataText, '01 02');
  assert.equal(api.txExpanded.has(restored.rid), true);
  // Config restores, but periodic sending never auto-resumes after refresh.
  assert.equal(api.state.tx.cycle, null);
  restored.dataText = '03 04';
  api.txSaveNow();
  assert.equal(JSON.parse(storage.get('canoe-like.tx.v1')).rows[0].dataText, '03 04');
  // Clearing every row removes the saved config instead of leaving it behind.
  api.state.tx.rows = [];
  api.txSaveNow();
  assert.equal(storage.has('canoe-like.tx.v1'), false);
  // Corrupt saved data is ignored, not fatal.
  assert.equal(appHarness('{broken').api.state.tx.rows.length, 0);
});

test('transmit config export/import round-trips and rejects bad files', () => {
  const { api, storage } = appHarness();
  api.state.tx.rows = [
    { enabled: true, idText: '0x1820F3B2x', dataText: '01 02', period: '200', muxSelection: null, boundKey: 0x80000000 + 0x1820F3B2, dataByKey: null },
    { enabled: false, idText: '0x123', dataText: 'AA', period: '100', muxSelection: null, boundKey: null, dataByKey: null },
  ];
  api.state.tx.rows.forEach((r, i) => { r.rid = 100 + i; });
  api.txExpanded.add(100);
  const exported = JSON.stringify(api.txConfigObject());
  assert.equal(JSON.parse(exported).v, 1);
  // Import into a fresh app: rows and expanded state come back, cycle stays off.
  const other = appHarness();
  const rows = other.api.txParseConfigText(exported);
  assert.equal(rows.length, 2);
  other.api.txApplyConfigRows(rows);
  other.api.txSaveNow();
  assert.equal(other.api.state.tx.rows[0].idText, '0x1820F3B2x');
  assert.equal(other.api.state.tx.rows[0].dataText, '01 02');
  assert.equal(other.api.state.tx.rows[1].enabled, false);
  assert.equal(other.api.txExpanded.has(other.api.state.tx.rows[0].rid), true);
  assert.equal(other.api.state.tx.cycle, null);
  assert.equal(JSON.parse(other.storage.get('canoe-like.tx.v1')).rows.length, 2);
  // Bad files are rejected whole, leaving current rows untouched.
  for (const bad of ['{broken', 'null', '{"v":2,"rows":[]}', '{"v":1}', '{"v":1,"rows":[42]}', '[]']) {
    assert.equal(other.api.txParseConfigText(bad), null, bad);
  }
  assert.equal(other.api.state.tx.rows.length, 2);
  assert.equal(storage.has('canoe-like.tx.v1'), false);
});

test('live stats bar shows load/drops/errors and flags old bridge', () => {
  const { api, elements } = appHarness();
  const L = api.state.live;
  L.on = true; L.bitrate = 250000; L.totalRx = 12345; L.rate = 800;
  L.loadPct = 41.6; L.dropped = 7; L.busErrors = 2;
  L.queuePeak = 120; L.queueMax = 50000; L.lastFrameWall = 0;
  L.link = { supportsBusStats: true, supportsTxStats: true };
  api.updateLiveStatsBar();
  const bar = elements.get('statusFrames');
  assert.match(bar.textContent, /Rx 12345 · 800\/s · 负载 41\.6%/);
  assert.match(bar.textContent, /桥接丢 7/);
  assert.match(bar.textContent, /错误帧 2/);
  assert.match(bar.textContent, /队列峰 120\/50000/);
  // Old bridge: no load figure, said plainly instead of guessed.
  L.loadPct = null; L.link = { supportsBusStats: false };
  api.updateLiveStatsBar();
  assert.match(bar.textContent, /负载 --（桥接旧版）/);
});

test('live session trim is chunked and counted', () => {
  const { api, elements } = appHarness();
  const L = api.state.live;
  L.on = true; L.frames = []; L.session = new Array(308192).fill({ time: 0 });
  L.link = { supportsTxStats: true };
  api.liveOnFrames([{ t: 1, id: 0x123, ext: false, dlc: 1, data: [1], ch: 0, dir: 'Rx' }]);
  assert.equal(L.session.length, 300000);
  assert.equal(L.trimmedSession, 8193);
  L.channels = api.normalizeLiveChannels([{}, {}]);
  api.updateLiveStatsBar();
  const bar = elements.get('statusFrames');
  assert.match(bar.textContent, /^会话截断 8193.*CAN1 Rx/);
  assert.match(bar.title, /会话截断 8193/);
  assert.equal(L.frames.length, 1);
});


test('multi-channel: row channel choice routes sends, saves, and rejects unconnected bus', () => {
  const { api, notices } = appHarness(), sent = [];
  const chans = api.normalizeLiveChannels([
    { interface: 'pcan', channel: 'PCAN_USBBUS1', bitrate: 500000 },
    { interface: 'pcan', channel: 'PCAN_USBBUS2', bitrate: 250000 },
  ]);
  assert.deepEqual(Array.from(chans, c => c.label), ['CAN1', 'CAN2']);
  api.state.live.on = true;
  api.state.live.channels = chans;
  api.state.live.interface = 'pcan';
  api.state.live.channel = 'PCAN_USBBUS1';
  api.state.live.bitrate = 500000;
  api.state.live.link = { sendFrame: f => (sent.push(f), true) };
  const a = { ...row('0x123', 'AA'), channelKey: 'pcan|PCAN_USBBUS2' };
  const b = row('0x124', 'BB');   // no channelKey: first connected bus
  api.state.tx.rows = [a, b];
  api.txSendOnce();
  assert.equal(sent.length, 2);
  assert.equal(sent[0].channel_key, 'pcan|PCAN_USBBUS2');
  assert.equal(sent[0].channel, 1);
  assert.equal(sent[1].channel_key, 'pcan|PCAN_USBBUS1');
  // Choice survives export/import; old configs without it default to ''.
  const exported = JSON.stringify(api.txConfigObject());
  assert.equal(JSON.parse(exported).rows[0].channelKey, 'pcan|PCAN_USBBUS2');
  const restored = api.txParseConfigText(exported);
  assert.equal(restored[0].channelKey, 'pcan|PCAN_USBBUS2');
  const legacy = api.txParseConfigText('{"v":1,"rows":[{"idText":"0x123","dataText":"AA","period":"100"}]}');
  assert.equal(legacy[0].channelKey, '');
  // A row aimed at a bus that is not connected fails loudly, sends nothing.
  sent.length = 0;
  api.state.tx.rows = [{ ...row('0x125', 'CC'), channelKey: 'pcan|PCAN_USBBUS9' }];
  api.txSendOnce();
  assert.equal(sent.length, 0);
  assert.match(notices.at(-1), /通道未连接/);
});

test('multi-channel: frames keep channel attribution and stats split per bus', () => {
  const { api, elements } = appHarness();
  const L = api.state.live;
  L.on = true;
  L.channels = api.normalizeLiveChannels([
    { interface: 'demo', channel: 'demo1', bitrate: 250000 },
    { interface: 'demo', channel: 'demo2', bitrate: 500000 },
  ]);
  L.interface = 'demo'; L.channel = 'demo1'; L.bitrate = 250000;
  L.frames = []; L.session = [];
  L.link = { supportsTxStats: true, supportsBusStats: true };
  api.liveOnFrames([
    { t: 1, id: 0x123, ext: false, dlc: 1, data: [1], ch: 0, channel_key: 'demo|demo1', dir: 'Rx' },
    { t: 1.1, id: 0x123, ext: false, dlc: 1, data: [2], ch: 1, channel_key: 'demo|demo2', dir: 'Rx' },
    { t: 1.2, id: 0x234, ext: false, dlc: 1, data: [3], ch: 1, channel_key: 'demo|demo2', dir: 'Tx', src: 'tx' },
  ]);
  assert.deepEqual(Array.from(L.frames, f => f.channelLabel), ['CAN1', 'CAN2', 'CAN2']);
  assert.deepEqual(Array.from(L.frames, f => f.channel), [1, 2, 2]);
  assert.notEqual(L.frames[0].channelRaw, L.frames[1].channelRaw);
  L.channelStats = [
    { key: 'demo|demo1', total: 100, fps: 50, load_pct: 10.5, dropped: 0, errors: 0, recv_errors: 0, queue_peak: 2 },
    { key: 'demo|demo2', total: 200, fps: 80, load_pct: 22.5, dropped: 3, errors: 1, recv_errors: 0, queue_peak: 5 },
  ];
  L.totalRx = 300; L.rate = 130; L.loadPct = 22.5; L.dropped = 3; L.busErrors = 1;
  L.queuePeak = 5; L.queueMax = 50000; L.lastFrameWall = 0;
  api.updateLiveStatsBar();
  const bar = elements.get('statusFrames');
  assert.match(bar.textContent, /CAN1 Rx 100 · 50\/s · 负载 10\.5%/);
  assert.match(bar.textContent, /CAN2 Rx 200 · 80\/s · 负载 22\.5% · 丢 3 · 错误帧 1/);
});

test('an unmatched keyed ack never consumes another single send', () => {
  const {api} = appHarness();
  api.state.live.on = true;
  api.state.live.link = { sendFrame: () => true };
  const a = row('0x123','01');
  api.state.tx.rows = [a];
  api.txSendOnce();
  api.txHandleTxAck({ok:true,key:777});
  assert.equal(a.txStat.count,0);
  api.txHandleTxAck({ok:true,key:a.rid});
  assert.equal(a.txStat.count,1);
});

test('a legacy row with no explicit key cannot send on a failed default bus', () => {
  const {api} = appHarness(), sent = [];
  api.state.live.on = true;
  api.state.live.channels = api.normalizeLiveChannels([{state:'error'},{}]);
  api.state.live.link = {sendFrame:f=>sent.push(f)};
  api.state.tx.rows = [row('0x123','FF')];
  api.txSendOnce();
  assert.equal(sent.length,0);
});

test('final counters fill the stopped tail once, even before rapid restart', () => {
  const {api} = appHarness();
  mockCycle(api);
  const a = row('0x123','AA');
  api.state.tx.rows = [a];
  api.txStartCycle();
  const report = (generation,sent,final=false) =>
    api.txHandleCycleStats([{key:a.rid,generation,sent}],final);
  report(1,3);
  api.txCancelCycle();
  report(1,6,true);
  assert.equal(a.txStat.count,6);
  api.txStartCycle();
  report(1,6,true);
  report(2,1);
  report(1,6,true);
  assert.equal(a.txStat.count,7);
});

test('wide bitfields survive label edits, range checks and periodic updates', () => {
  for (const n of [31n,32n,63n]) {
    const hi = 1n<<n;
    const def = P.parseDatabase('BO_ 291 Test: 8 ECU\n SG_ Flags : 0|64@1+ (1,0) [0|17] "" ECU\n' +
      'VAL_ 291 Flags 0 "None" 1 "Low" '+hi+' "High" ;','flags.dbc');
    const {api}=appHarness(), commands=mockCycle(api);
    api.state.msgById.set(291,def.messages[0]);
    const a=row('0x123','00 00 00 00 00 00 00 00');
    api.state.tx.rows=[a];
    api.txStartCycle();
    api.txCommitSignal(a,'Flags','Low+High');
    assert.equal(Buffer.from(commands[1].payload.row.frame.data).readBigUInt64LE(),hi+1n);
    assert.equal(P.decodeRawSignal(def.signals[0],P.encodeSignal(def.signals[0],String(hi+1n),Array(8).fill(0),true)), hi+1n);
  }
});

test('SYM labels distinguish adjacent integer enum keys above 2^53', () => {
  const def=P.parseDatabase(['FormatVersion=6.0','{ENUMS}',
    'enum States(9007199254740992="A",0x20000000000001="B")',
    '{SENDRECEIVE}','[Test]','ID=123h','Len=8','Var=Code unsigned 0,64 /e:States'].join('\n'),'wide.sym');
  assert.equal(def.signals[0].enum['9007199254740993'],'B');
  assert.equal(def.signals[0].enum['9007199254740992'],'A');
});

test('relative ASC accumulates across channels and timestamped skipped events', () => {
  const parsed=P.parseTrace(['base hex timestamps relative',
    '0.100 1 123 Rx d 1 01','0.040 2 123 Rx d 1 02','0.060 1 123 Rx d 1 03',
    '0.050 2 ErrorFrame','0.010 1 123 Rx d 1 04','0.000 1 123 Rx d 1 05'].join('\n'),'seq.asc');
  assert.deepEqual(Array.from(parsed.frames,f=>[Math.round(f.time*1000),f.data[0]]),
    [[100,1],[140,2],[200,3],[260,4],[260,5]]);
  assert.equal(parsed.meta.unsupported,1);
  const abs=P.parseTrace('base dec timestamps absolute\n0.2 1 291 Rx d 1 10\n0.1 1 291 Rx d 1 20','a.asc');
  assert.deepEqual(Array.from(abs.frames,f=>f.data[0]),[20,10]);
});

test('same-ID live signal and cursor follow the selected source, keeping both raw rows', () => {
  const {api} = appHarness(), s=api.state, l=s.live;
  l.on = true;
  l.channels = api.normalizeLiveChannels([{},{}]);
  s.frames = l.frames;
  s.selectedSigs.set('x',{sig:{...signal(8),messageId:291,messageDlc:1}});
  api.liveOnFrames([0,1].map(ch=>({t:ch,id:291,data:[ch+1],dlc:1,ch,channel_key:l.channels[ch].key})));
  for (const [filter,value] of [['all',1],['demo|demo2',2],['demo|demo1',1]]) {
    l.rxFilter=filter;
    api.buildFrameIndex();
    api.rebuildSeries();
    assert.equal(api.frameForMsg(291,2).data[0],value);
    assert.deepEqual(Array.from(s.allSeries[0].points,p=>p.v),[value]);
    assert.equal(s.frames.length,2);
  }
});

test('unknown channels are visible as rejected, never stamped CAN1', () => {
  const {api}=appHarness(), l=api.state.live;
  l.on=true; l.channels=api.normalizeLiveChannels([{},{}]);
  api.liveOnFrames([{t:0,id:1,channel_key:'stale',ch:0},{t:1,id:1,ch:7},{t:2,id:1,ch:1}]);
  assert.equal(l.session.length,1);
  assert.equal(l.session[0].channel,2);
  assert.equal(l.rejected,2);
});

test('frozen dropdown labels follow actual bus names even in reversed connection order', () => {
  const {api,elements}=appHarness();
  api.state.frozenMeta={format:'live'};
  api.setTraceChannels([{channel:1,channelLabel:'CAN2'},{channel:2,channelLabel:'CAN1'}]);
  for (const selector of ['traceChannel','rxChannelFilter']) {
    assert.deepEqual(elements.get(selector).options.map(o=>o.textContent),['全部（信号 CAN2）','CAN2','CAN1']);
  }
});

test('checkbox input preceding enum change keeps other rows cycling, raw changes still stop', () => {
  const {api,elements}=appHarness(), commands=mockCycle(api);
  const a=row('0x123','00 00 00 00 01'), b=row('0x124','00');
  const db=P.parseDatabase('BO_ 291 Test: 5 ECU\n SG_ Flags : 0|40@1+ (1,0) [0|1099511627775] "" ECU\nVAL_ 291 Flags 0 "None" 1 "Low" 4294967296 "High" ;','flags.dbc');
  api.state.msgById.set(291,db.messages[0]);
  api.state.tx.rows=[a,b];
  api.txStartCycle();
  const input=elements.get('txList').input;
  input({target:{closest:sel=>sel==='[data-tx-enum-bit]'?{}:null}});
  api.txCommitSignal(a,'Flags','High+Low');
  assert.deepEqual(commands.map(x=>x.cmd),['replace','upsert']);
  assert.equal(api.state.tx.cycle.has(b),true);
  const period={value:'200',dataset:{idx:'1',field:'period'}};
  input({target:{closest:sel=>sel==='input[data-field]'?period:null}});
  assert.deepEqual(commands.map(x=>x.cmd),['replace','upsert','stop']);
});

test('Tx and traffic on another bus do not hide a quiet receiver', () => {
  const {api,step,elements}=appHarness(), l=api.state.live;
  l.on=true; l.channels=api.normalizeLiveChannels([{},{}]);
  step(100);
  api.liveOnFrames([{t:0,ch:0,dir:'Rx'}]);
  step(4200);
  api.liveOnFrames([{t:4,ch:0,dir:'Tx',src:'tx'},{t:4,ch:1,dir:'Rx'}]);
  api.updateLiveStatsBar();
  const parts=elements.get('statusFrames').textContent.split(' | ');
  assert.match(parts[0],/CAN1.*距上次 Rx 4.1s/);
  assert.doesNotMatch(parts[1],/距上次 Rx/);
});

test('disconnect requests a final cycle snapshot, counts it once and bounds the wait', () => {
  const {api,step} = appHarness();
  const commands = mockCycle(api);
  const r = row('0x321','01');
  api.state.tx.rows = [r];
  const link = api.state.live.link;
  link.supportsTxStats = true;
  link.stop = () => commands.push({cmd:'close-session'});
  link.close = () => commands.push({cmd:'close-socket'});
  api.txStartCycle();
  api.txHandleCycleStats([{key:r.rid, generation:1, sent:20}]);
  api.requestDisconnect();
  api.requestDisconnect();
  assert.deepEqual(commands.map(x=>x.cmd), ['replace','stop','close-session']);
  assert.equal(api.state.tx.cycle,null);
  assert.match(api.txStatusInfo(r).text,/未确认/);
  for (let n=0; n<2; n++) api.txHandleCycleStats([{key:r.rid,generation:1,sent:23}],true);
  assert.match(api.txStatusInfo(r).text,/已停 · 已发 23 帧/);
  api.state.live.on = false;
  step(2000);
  assert.equal(commands.at(-1).cmd,'close-socket');
});
test('graphics uses last sample at or before the cursor, including ties and endpoints', () => {
  const env = {window:{}};
  require('./language.cjs').run(read('graphics.js'),env);
  const G = env.window.GraphicsView;
  const points = [0,1,1,3].map((t,v)=>({t,v}));
  const values = [-1,0,.999,1,2,3,4].map(t=>G.sampleAt([{points}],t)[0].value);
  assert.deepEqual(values,[null,0,0,2,2,3,3]);
});

test('fit X retains a usable span for single point traces', () => {
  const env = {window:{}};
  require('./language.cjs').run(read('graphics.js'),env);
  const v = Object.create(env.window.GraphicsView.prototype);
  Object.assign(v,{series:[{points:[{t:3,v:7}]}],margin:{left:10,right:10},width:500,
    scheduleRender(){},clampCursors(){}});
  v.fitX();
  assert.ok(v.viewStart < 3 && v.viewEnd > 3);
  assert.ok(Number.isFinite(v.timeToX(3)));
});

test('playback ending inside the refresh interval paints the last value', () => {
  const {api,step} = appHarness();
  const frames = [{id:1,time:0,data:[1]},{id:1,time:.06,data:[3]}];
  Object.assign(api.state,{frames,time:0,playing:true,loop:false,speed:1,firstTime:0,lastTime:.06,lastRaf:0});
  api.setView({setCurrentTime(){}});
  step(10); api.tick(10);
  step(70); api.tick(70);
  assert.equal(api.state.playing,false);
  assert.equal(api.state.lastValueUpdate,70);
});

test('frozen trace keeps a selected silent bus and its physical label', () => {
  const {api,elements} = appHarness();
  api.state.frozenMeta = {format:'live',selected:2,labels:['CAN2','CAN7']};
  const channels = api.setTraceChannels([{channel:1,channelLabel:'CAN2'}]);
  assert.deepEqual(Array.from(channels),[1,2]);
  assert.equal(api.state.traceChannel,2);
  assert.equal(elements.get('traceChannel').options.at(-1).textContent,'CAN7');
});

test('rolling a live window changes only buffered counts, never session totals', () => {
  const {api}=appHarness(), l=api.state.live;
  l.on=true; l.channels=api.normalizeLiveChannels([{},{}]);
  l.link={supportsTxStats:true};
  api.liveOnFrames([{t:0,ch:0,dir:'Rx'},{t:1,ch:1,dir:'Tx',src:'tx'},
    {t:2,ch:1,dir:'Tx'},{t:3,ch:1,dir:'Rx'}]);
  assert.deepEqual(l.channels.map(c=>[c.rxSeen,c.txSeen]).flat().join(','),'1,0,1,1');
  api.trimLiveWindow(2);
  assert.equal(l.frames.length,1);
  assert.equal(l.session.length,3);
  assert.equal(l.channels[0].rxWindow,0);
  assert.equal(l.channels[1].rxWindow,1);
  assert.equal(l.channels[1].txWindow,0);
  assert.equal(l.channels[1].txSeen,1);
});

test('health separates bridge loss, queue, trim and unacknowledged sends by original route', () => {
  const {api,elements}=appHarness(), l=api.state.live;
  l.on=true;
  l.channels=api.normalizeLiveChannels([{},{}]);
  l.link={sendFrame:()=>true};
  l.channelStats=[{key:l.channels[0].key,total:13,dropped:2,rx_queue:4,tx_confirmed:7,tx_dropped:1}];
  l.trimmedSession=1500;
  const a=row('0x321','01');
  api.state.tx.rows=[a];
  api.txSendOnce();
  a.channelKey=l.channels[1].key;
  api.updateLiveStatsBar();
  const html=elements.get('busHealthRows').innerHTML;
  assert.match(html,/CAN1.*>13<.*>4<.*>2<.*>7<.*>1<.*>1</);
  assert.match(html,/CAN2.*未知/);
  assert.match(elements.get('healthTrim').textContent,/1500/);
  api.txHandleTxAck({key:a.rid,ok:true,channel_key:l.channels[0].key});
  api.updateLiveStatsBar();
  assert.match(elements.get('busHealthRows').innerHTML,/CAN1.*>7<.*>0<.*>1</);
});

test('connection label distinguishes demo, physical, mixed and disconnected buses', () => {
  const {api}=appHarness();
  const demo={interface:'demo'}, real={interface:'pcan'};
  assert.equal(api.connectionLabel([]),'总线 · 未连接');
  assert.equal(api.connectionLabel([demo,demo]),'Demo · 模拟');
  assert.equal(api.connectionLabel([real]),'实体总线');
  assert.equal(api.connectionLabel([demo,real]),'混合 · 含实体');
  assert.equal(api.connectionLabel([demo,{...real,state:'error'}]),'Demo · 部分断开');
  assert.equal(api.connectionLabel([{...demo,state:'error'}]),'总线 · 未连接');
});

test('session summary joins by bus key, keeps missing metrics unknown and excludes frame content', () => {
  const {api}=appHarness();
  const channels=api.normalizeLiveChannels([{key:'a',interface:'demo'},{key:'b',interface:'pcan'}]);
  channels[0].rxSeen=10;
  channels[1].txSeen=7;
  const text=api.sessionSummary({channels,channelStats:[{key:'b',tx_confirmed:6,dropped:2,tx_dropped:0}],
    trimmedSession:45,frames:[{data:'secret payload'}]});
  assert.match(text,/CAN1.*Demo.*RX 10.*软件丢 RX 未知.*TX 已确认 未知/);
  assert.match(text,/CAN2.*实体.*TX 7.*软件丢 RX 2.*TX 已确认 6.*TX 记录丢弃 0/);
  assert.match(text,/裁剪 45 帧/);
  assert.match(text,/适配器丢帧未知/);
  assert.doesNotMatch(text,/secret payload/);
});

test('trace links require exact frame identity, signal, bus, ID kind and payload shape', () => {
  const {api}=appHarness();
  const sig={...signal(8),messageId:291,messageDlc:1};
  const a={id:291,channel:1,time:1,data:[5]};
  const b={...a,channel:2}, c={...a,data:[8]}, d={...a,extended:true}, e={...a,data:[]};
  Object.assign(api.state,{frames:[a,b,c,d,e],traceAll:true,traceChannel:1,activeSeries:[{sig}]});
  assert.equal(api.traceMatch(a).value,5);
  assert.equal(api.traceMatch(c).value,8);
  assert.match(api.traceMatch(b).error,/通道/);
  for (const f of [d,e,{...a},null]) assert.ok(api.traceMatch(f).error);
  api.state.activeSeries=[];
  assert.ok(api.traceMatch(a).error);
  api.state.live.on=true;
  assert.ok(api.traceMatch(a).error);
});

test('cursor targets the last chronological frame on the analysis bus, never another bus or a future frame', () => {
  const {api}=appHarness();
  const a={channel:1,time:1}, b={channel:2,time:1}, c={channel:1,time:1};
  Object.assign(api.state,{frames:[a,b,c,{channel:2,time:2}],traceAll:true,traceChannel:1});
  assert.equal(api.traceAt(.9),null);
  assert.equal(api.traceAt(1),c);
  assert.equal(api.traceAt(2),c);
  api.state.traceChannel=2;
  assert.equal(api.traceAt(1.5),b);
  assert.equal(api.traceAt(null),null);
});

test('late RX cannot rewind the live clock or hide newer frames in the same batch', () => {
  const {api}=appHarness(), l=api.state.live;
  l.on=true;
  l.channels=api.normalizeLiveChannels([{},{}]);
  api.setView({setData(){},clampCursors(){},scheduleRender(){}});
  function receive(...items) {
    api.liveOnFrames(items);
    api.liveTick();
    return api.state.time;
  }
  assert.equal(receive({ch:0,t:20,id:1}),20);
  assert.equal(receive({ch:1,t:19.5,id:1}),20);
  assert.equal(receive({ch:0,t:21,id:1},{ch:1,t:20.5,id:1}),21);
  assert.equal(receive({channel_key:'unknown',t:99,id:1}),21);
  assert.deepEqual(Array.from(l.session,f=>f.time),[20,19.5,21,20.5]);
});

test('bookmarks isolate sources and keep identical timestamp frames distinct across channel filters', () => {
  const {api}=appHarness();
  const a={time:1,id:291,channel:1,data:[2]}, b={...a,data:[3]}, c={...a,channel:2};
  const source=[a,c,b];
  Object.assign(api.state,{traceFrames:source,frames:[a,b],traceChannel:1,
    activeSeries:[{sig:{...signal(8),messageId:291,messageDlc:1}}]});
  assert.equal(api.saveBookmark(a,' first '),'');
  assert.equal(api.saveBookmark(b,'second'),'');
  assert.equal(api.saveBookmark(b,'renamed'),'');
  assert.equal(api.traceBookmarks().size,2);
  assert.equal(api.traceBookmarks().get(a).label,'first');
  const mark=api.traceBookmarks().get(b);
  assert.equal(mark.label,'renamed');
  assert.equal(api.bookmarkTarget(mark),b);
  Object.assign(api.state,{frames:[c],traceChannel:2});
  assert.equal(api.saveBookmark(c,'bus two'),'');
  assert.equal(api.bookmarkTarget(mark),b);
  api.state.traceFrames=[{...a},{...c},{...b}];
  assert.equal(api.traceBookmarks().size,0);
  assert.equal(api.bookmarkTarget(mark),null);
  api.state.traceFrames=source;
  assert.equal(api.traceBookmarks().size,3);
  api.state.live.on=true;
  assert.equal(api.bookmarkTarget(mark),null);
  assert.ok(api.saveBookmark(c,'live'));
});

test('bookmarks reject blanks and stale frames, bound the list and allow renaming at capacity', () => {
  const {api}=appHarness();
  const frames=Array.from({length:9},(_,i)=>({time:i,id:291,channel:1,data:[i]}));
  Object.assign(api.state,{traceFrames:frames,frames,traceChannel:1,
    activeSeries:[{sig:{...signal(8),messageId:291,messageDlc:1}}]});
  assert.ok(api.saveBookmark(frames[0],'  '));
  assert.ok(api.saveBookmark({...frames[0]},'stale'));
  frames.slice(0,8).forEach((f,i)=>assert.equal(api.saveBookmark(f,'mark '+i),''));
  assert.ok(api.saveBookmark(frames[8],'extra'));
  assert.equal(api.saveBookmark(frames[0],'changed'),'');
  assert.equal(api.traceBookmarks().size,8);
});

test('removing the last row keeps disconnect readable for its final counters', () => {
  const {api}=appHarness(), commands=mockCycle(api);
  const link=api.state.live.link;
  link.supportsTxStats=true;
  link.stop=()=>commands.push({cmd:'close-session'});
  link.close=()=>commands.push({cmd:'close-socket'});
  const a=row('0x321','01');
  api.state.tx.rows=[a];
  api.txStartCycle();
  api.txHandleCycleStats([{key:a.rid,generation:1,sent:16}]);
  api.txSetRowEnabled(a,false);
  assert.match(api.txStatusInfo(a).text,/未确认/);
  api.requestDisconnect();
  assert.deepEqual(commands.map(c=>c.cmd),['replace','remove','close-session']);
  api.txHandleCycleStats([{key:a.rid,generation:1,sent:30}],true);
  assert.match(api.txStatusInfo(a).text,/已停 · 已发 30 帧/);
});

test('transport loss cannot turn a partial periodic count into a confirmed stop', () => {
  const {api}=appHarness();
  mockCycle(api);
  const a=row('0x321','01');
  api.state.tx.rows=[a];
  api.txStartCycle();
  api.txHandleCycleStats([{key:a.rid,generation:1,sent:16}]);
  api.state.live.on=false;
  api.state.live.link.supportsTxStats=false; // cleared by LiveLink.close
  api.txCancelCycle(false);
  assert.match(api.txStatusInfo(a).text,/末次计数未确认 · 已确认 16 帧/);
  assert.equal(api.state.tx.cycle,null);
});

test('late remove after re-enable does not confirm a newer pending stop', () => {
  const {api}=appHarness();
  mockCycle(api);
  const link=api.state.live.link;
  link.supportsTxStats=true;
  link.cycleRequestId=0;
  link.sendCycle=()=>++link.cycleRequestId;
  const a=row('0x321','01'), b=row('0x321','02');
  api.state.tx.rows=[a,b];
  api.txStartCycle();
  api.txSetRowEnabled(a,false);
  api.txSetRowEnabled(a,true);
  api.txSetRowEnabled(a,false);
  api.txHandleCycleStats([{key:a.rid,generation:1,sent:3}],true,2);
  assert.match(api.txStatusInfo(a).text,/未确认/);
  api.txHandleCycleStats([{key:a.rid,generation:3,sent:4}],true,4);
  assert.match(api.txStatusInfo(a).text,/已停 · 已发 7 帧/);
  assert.ok(api.state.tx.cycle.has(b));
});

test('receive-only disconnect waits for negotiated final history, never indefinitely', () => {
  const {api,step}=appHarness();
  const commands=mockCycle(api);
  const L=api.state.live;
  L.drainOnStop=true;
  L.link.stop=()=>commands.push({cmd:'stop'});
  L.link.close=()=>{ commands.push({cmd:'close'}); L.on=false; };
  api.requestDisconnect();
  api.requestDisconnect();
  assert.deepEqual(commands.map(c=>c.cmd),['stop']);
  L.on=false;
  step(2000);
  assert.deepEqual(commands.map(c=>c.cmd),['stop','close']);
});

test('history reconciles each bus independently of window trims and known software drops', () => {
  const {api}=appHarness();
  const channels=api.normalizeLiveChannels([{key:'a',interface:'demo'},{key:'b',interface:'demo'}]);
  channels[0].rxSeen=10;
  channels[1].txSeen=7;
  const L={channels,channelStats:[
    {key:'b',total:0,dropped:0,tx_confirmed:8,tx_dropped:1},
    {key:'a',total:12,dropped:2,tx_confirmed:0,tx_dropped:0}],
    trimmedWindow:10,trimmedSession:4,drainOnStop:true,historyDrained:true};
  assert.match(api.sessionSummary(L),/末批记录已核对/);
  assert.match(api.sessionSummary(L),/窗口裁剪 10 帧.*会话裁剪 4 帧/);
  channels[0].rxSeen--;
  channels[1].rxSeen++;
  assert.match(api.sessionSummary(L),/末批记录未确认/);
  channels[0].rxSeen++;
  channels[1].rxSeen--;
  L.historyDrained=false;
  assert.match(api.sessionSummary(L),/末批记录未确认/);
});

test('Receive clear and mode changes release detached ID rows without touching history', () => {
  const {api,cache,elements}=appHarness();
  const frames=[{id:291,channel:1,time:0}];
  Object.assign(api.state,{frames,traceFrames:frames});
  // Detach the stub on clearing its markup so the state-only harness skips rendering.
  for (const clear of [true,false]) {
    elements.set('rxList',{set innerHTML(value) { elements.delete('rxList'); }});
    cache.rxLatest.set('A',frames[0]);
    cache.order().push('A');
    cache.rxRowEls.set('A',{rxFrame:frames[0]});
    cache.rxIdExpanded.add('A');
    if (clear) elements.get('rxClear').onclick();
    else elements.get('rxOverwrite').onchange.call({checked:false});
    assert.equal(cache.rxRowEls.size,0);
    assert.equal(cache.rxLatest.size,0);
    assert.equal(cache.order().length,0);
    assert.equal(cache.rxIdExpanded.has('A'),!clear);
    assert.equal(api.state.traceFrames,frames);
    assert.equal(api.state.frames.length,1);
  }
});

test('Receive filters and ranks all ID keys before slicing a page, preserving arrival ties', () => {
  const {api}=appHarness();
  const latest=new Map();
  const add=(key,id,channelKey='a',extended=false)=>latest.set(key,{id,channelKey,extended});
  add('other',1,'b');
  for(let i=0;i<600;i++) add('k'+i,1000-i);
  add('ext',2,'a',true);
  add('rx',2);
  add('tx',2);
  const order=Array.from(latest.keys());
  const keys=(sort,filter='a')=>Array.from(api.rxDisplayKeys(order,latest,filter,sort));
  assert.deepEqual(keys('id-asc').slice(0,4),['rx','tx','ext','k599']);
  assert.deepEqual(keys('id-desc').slice(-3),['rx','tx','ext']);
  assert.equal(keys('id-asc','all')[0],'other');
  assert.deepEqual(keys('id-asc','b'),['other']);
  api.state.db={messages:[{id:2,name:'M2'},{id:1000,name:'M10'}]};
  api.buildMsgMap();
  assert.deepEqual(keys('name-desc').slice(0,4),['k0','rx','tx','k1']);
  assert.deepEqual(keys('name-asc').slice(0,4),['rx','tx','k0','k1']);
  assert.deepEqual(keys('','all'),Array.from(latest.keys()));
});

test('Receive paging bounds row references, keeps quiet keys and filters before counting pages', () => {
  const {api,cache,elements}=appHarness();
  const pages={length:0,add(){this.length++;},remove(){this.length--;}};
  elements.set('rxPage',pages);
  const list={replaceChildren(){}};
  Object.assign(api.state.live,{on:true,rxFilter:'all'});
  for (let i=0;i<513;i++) {
    const key='k'+i;
    cache.order().push(key);
    cache.rxLatest.set(key,{channelKey:i%2?'b':'a',id:i});
  }
  const first=cache.rxPageKeys(list);
  assert.equal(first.length,256);
  assert.equal(pages.length,3);
  first.forEach(key=>cache.rxRowEls.set(key,{}));
  cache.changeRxPage(2);
  assert.deepEqual(Array.from(cache.rxPageKeys(list)),['k512']);
  assert.equal(cache.rxRowEls.size,0);
  api.state.live.rxFilter='b';
  assert.equal(cache.rxPageKeys(list).length,256);
  assert.equal(pages.length,1);
  api.state.live.rxFilter='a';
  assert.equal(cache.rxPageKeys(list)[0],'k0');
  assert.equal(pages.length,2);
  assert.equal(cache.rxLatest.size,513);
});

test('a superseded ASC read cannot replace the latest selection, even on failure or same name', async () => {
  const source=read('app.js'), readers=[], imported=[], pending=[];
  const start=source.indexOf("    $('fileTrace').addEventListener('change'");
  const notices=[];
  const input={addEventListener(type,fn){this[type]=fn;}, classList:{add(){},remove(){}}};
  class Tasks {
    port1={close(){}};
    port2={postMessage:()=>pending.push(this.port1.onmessage),close(){}};
  }
  class Reader {
    static LOADING=1;
    readAsArrayBuffer(file){ this.readyState=1; this.result=Buffer.from(file.text); readers.push(this); }
    abort(){ this.readyState=2; this.onloadend?.(); }
    finish(){ if(this.readyState!==1)return; this.readyState=2; this.onload(); this.onloadend?.(); }
  }
  const boot=source.lastIndexOf('  /* ---------- boot: empty by default ---------- */');
  assert.ok(start>0 && boot>start);
  require('./language.cjs').run(source.slice(0,boot)+source.slice(start,source.indexOf('\n  }',start))+
    'addTrace=(name,frames)=>imported.push(frames[0].data[0]);autoFitWidths=()=>{};toast=m=>notices.push(typeof m==="function"?m():m);input.connect=setLiveConnecting;})();',
    {window:{addEventListener(){}},document:{getElementById:()=>input},FileReader:Reader,
      Parsers:P,TextDecoder,imported,input,notices,MessageChannel:Tasks});
  function pick(text){
    input.change({target:{files:text==null?[]:[{name:'same.asc',text}]}});
  }
  pick('0.000 1 123 Rx d 1 01');
  pick('0.000 1 123 Rx d 1 02');
  pick(null);
  readers[1].finish();
  readers[0].finish();
  assert.deepEqual(imported,[2]);
  pick('0.000 1 123 Rx d 1 03');
  pick('not an ASC log');
  readers[3].finish();
  readers[2].finish();
  assert.deepEqual(imported,[2]);

  // The first reader has fired loadend but its parse has not finished.
  pick('0.000 1 123 Rx d 1 04\n'.repeat(15000));
  readers[4].finish();
  assert.equal(pending.length,1);
  pick('0.000 1 123 Rx d 1 05');
  readers[5].finish();
  pending.shift()();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(pending.length,0);
  assert.deepEqual(imported,[2,5]);

  // A later connection takes priority both before load and between batches.
  pick('0.000 1 123 Rx d 1 06');
  input.connect(true);
  readers[6].finish();
  assert.deepEqual(imported,[2,5]);
  assert.match(notices.at(-1),/取消日志导入/);
  input.connect(false);
  notices.length=0;
  pick('0.000 1 123 Rx d 1 07\n'.repeat(15000));
  readers[7].finish();
  input.connect(true);
  input.connect(false);
  pending.shift()();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(pending.length,0);
  assert.deepEqual(imported,[2,5]);
  assert.match(notices.at(-1),/取消日志导入/);
});

test('chunked ASC preserves relative time, omitted events, equal-time order and line counts', async () => {
  const lines=['base hex timestamps relative', ...Array(2045).fill('0.000001 1 123 Rx d 1 FF'),
    '0.000002 1 ErrorFrame','0.01 2 123 Rx d 1 01','0 1 123 Tx d 1 02',
    '0.003 1 123 Rx d 2 01', '', '// '+ 'a'.repeat(65537),
    ...Array(2048).fill('0 1 123 Rx d 1 03'),'0.000004 2 123 Rx d 1 04'];
  for(const [sep,tail] of [['\n',''],['\r\n','\r\n']]){
    const text=lines.join(sep)+tail;
    const stops=[];
    const result=await P.parseTraceAsync(text,'test.asc',pos=>{stops.push(pos);return true;});
    assert.deepEqual(result,P.parseTrace(text,'test.asc'));
    assert.equal(result.meta.lines,lines.length+Number(!!tail));
    assert.equal(result.meta.unsupported,1);
    assert.equal(result.meta.skipped,1);
    assert.ok(Math.abs(result.frames.at(-1).time-0.015051)<1e-12);
    assert.equal(result.frames[2045].time,result.frames[2046].time);
    assert.deepEqual(Array.from(result.frames.slice(2045,2047),f=>f.data[0]),[1,2]);
    assert.ok(stops.length>=2 && stops[1]>stops[0]);
  }
});

test('chunked ASC cancellation never returns partial frames', async () => {
  let stops=0;
  const text='base dec timestamps absolute\n'+'1 2 291 Rx d 1 10\n'.repeat(10000);
  const result=await P.parseTraceAsync(text,'cancel.asc',async ()=>++stops<2);
  assert.equal(stops,2);
  assert.equal(result,null);
});

test('live health distinguishes missing, stale and recovered stats from RX silence and cumulative errors', () => {
  for (const count of [1,2]) {
    const {api,step,elements}=appHarness(), l=api.state.live;
    l.on=true;
    l.channels=api.normalizeLiveChannels(Array.from({length:count},()=>({})));
    l.link={supportsBusStats:false};
    l.lastStatsWall=null;
    api.updateLiveStatsBar();
    const bar=elements.get('statusFrames'), rows=elements.get('busHealthRows');
    assert.match(rows.innerHTML,/不支持/);
    l.link.supportsBusStats=true;
    api.updateLiveStatsBar();
    assert.match(bar.textContent,/等待统计/);
    assert.doesNotMatch(bar.textContent,/Rx 0/);
    l.lastStatsWall=0;
    l.channelStats=l.channels.map(c=>({key:c.key,total:0,fps:0,recv_errors:0}));
    let warn;
    bar.classList.toggle=(name,on)=>{if(name==='status-warn')warn=on;};
    api.updateLiveStatsBar();
    assert.equal(warn,false);
    assert.match(bar.textContent,/Rx 0/);
    l.channelStats.at(-1).recv_errors=4;
    l.recvErrors=4;
    api.updateLiveStatsBar();
    assert.equal(warn,true);
    assert.match(rows.innerHTML,/累计接收异常 4/);
    l.recvErrors=l.channelStats.at(-1).recv_errors=0;
    step(3200);
    api.liveOnFrames([{t:3.2,ch:0,dir:'Rx'}]);
    api.updateLiveStatsBar();
    assert.equal(warn,true);
    assert.match(rows.innerHTML,/统计未更新/);
    assert.doesNotMatch(rows.innerHTML,/已断开/);
    l.lastStatsWall=3200;
    api.updateLiveStatsBar();
    assert.equal(warn,false);
    assert.doesNotMatch(bar.textContent,/统计未更新/);
  }
});

test('frozen ASC preserves exact bytes, equal-time order and low extended IDs', async () => {
  const frames = [
    { time:0, channel:2, id:13, extended:false, dir:'Tx', dlc:0, data:[] },
    { time:0, channel:1, id:13, extended:true, dir:'Rx', dlc:2, data:[0,255] },
    { time:12345.000001, channel:2, id:0x1fffffff, extended:true, dir:'Tx', dlc:8, data:[1,2,3,4,5,6,171,128] },
  ];
  const parts = await P.encodeClassicAsc(frames);
  // The download inserts session metadata at index 1. ASCReader 4.6.1
  // consumes the first frame as header without the internal-events line.
  parts.splice(1, 0, '// retained=3 trimmed=0\r\n');
  const text = parts.join('');
  assert.equal(text, 'base hex timestamps absolute\r\n' +
    '// retained=3 trimmed=0\r\nno internal events logged\r\n' +
    '0.000000 2 00D Tx d 0\r\n0.000000 1 00Dx Rx d 2 00 FF\r\n' +
    '12345.000001 2 1FFFFFFFx Tx d 8 01 02 03 04 05 06 AB 80\r\n');
  const parsed = P.parseTrace(text, 'session.asc');
  assert.equal(parsed.meta.skipped + parsed.meta.unsupported, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.frames)), frames.map(f=>({...f, bus:'CAN',fd:false,brs:false})));
});

test('ASC export rejects unsupported or lossy records and never returns partial output', async () => {
  const f = {time:1, channel:1, id:0, extended:false, dir:'Rx', dlc:0, data:[]};
  for (const patch of [{fd:true},{brs:true},{rtr:true},{bus:'CAN FD'},{error:true},
    {id:2048},{id:-1},{extended:true,id:0x20000000},{channel:0},{channel:1.1},
    {time:NaN},{time:1.0000001},{time:0.5},{dir:'other'},{dlc:1},{dlc:9,data:Array(9).fill(0)},
    {dlc:1,data:[256]},{dlc:1,data:[-1]},{dlc:1,data:[1.1]},{dlc:1,data:Array(1)}]) {
    await assert.rejects(P.encodeClassicAsc([f,{...f,...patch}]), /第 2 帧/);
  }
  assert.equal(await P.encodeClassicAsc(Array(5000).fill(f), ()=>false), null);
});

test('ASC uses the selected frozen source and keeps its own final count status across sessions', () => {
  const {api}=appHarness(), s=api.state;
  const ch=api.normalizeLiveChannels([{key:'a'},{key:'b'}]);
  ch[0].rxSeen=1;
  const L={channels:ch,drainOnStop:true,historyDrained:true,channelStats:[
    {key:'b',total:0,dropped:0,tx_confirmed:1,tx_dropped:1},
    {key:'a',total:3,dropped:2,tx_confirmed:0,tx_dropped:0}]};
  const first={frames:[{channel:1}],ascStatus:api.historyStatus(L)};
  assert.equal(first.ascStatus.verified,true);
  assert.equal(first.ascStatus.rx,2);
  assert.equal(first.ascStatus.tx,1);
  L.channelStats[0].total++;
  assert.equal(api.historyStatus(L).verified,false);
  L.channelStats=[];
  const second={frames:[{channel:2}],ascStatus:api.historyStatus(L)};
  assert.equal(second.ascStatus.verified,false);
  assert.equal(second.ascStatus.rx,null);
  assert.equal(first.ascStatus.verified,true);
  s.traces=[first,second];
  s.traceIndex=0;
  s.traceFrames=first.frames;
  s.frames=[];
  assert.equal(api.currentAscTrace(),first);
  s.live.on=true;
  assert.equal(api.currentAscTrace(),null);
  s.live.on=false;
  s.traceFrames=[];
  assert.equal(api.currentAscTrace(),null);
  s.traceIndex=1;
  s.traceFrames=second.frames;
  assert.equal(api.currentAscTrace(),second);
});

test('live capacity reclaims padding without splitting the visible left edge', () => {
  for (const win of [5,10,30,60]) {
    const {api}=appHarness(), l=api.state.live;
    l.on=true; l.window=win; l.channels=api.normalizeLiveChannels([{},{}]);
    const pair=[{time:.1,channel:1},{time:.1,channel:2}];
    l.frames.push(...Array(20000).fill({time:0,channel:1}),...pair);
    while(l.frames.length<200000) l.frames.push({time:1,channel:1});
    l.channels[0].rxWindow=199999; l.channels[1].rxWindow=1;
    api.liveOnFrames([{t:win+.1,ch:1,dir:'Tx',src:'tx'}]);
    assert.equal(l.frames[0],pair[0]);
    assert.equal(l.frames[1],pair[1]);
    assert.equal(l.trimmedWindow,20000);
    assert.equal(l.channels[0].rxWindow,179999);
    assert.equal(l.channels[1].txWindow,1);
    assert.equal(l.trimmedSession,0);
  }
});

test('over budget warns until the last removed timestamp leaves the interval', () => {
  const {api,elements}=appHarness(), l=api.state.live;
  l.on=true; l.window=10; l.channels=api.normalizeLiveChannels([{},{}]);
  l.frames=Array(200000).fill({time:4,channel:1});
  l.channels[0].rxWindow=200000;
  api.liveOnFrames([{t:14,ch:1}]);
  assert.equal(l.frames.length,200000);
  assert.equal(l.trimmedWindow,1);
  api.updateLiveStatsBar();
  assert.match(elements.get('statusFrames').textContent,/窗口不全/);
  assert.equal(l.dropped,0);
  api.liveOnFrames([{t:14.000001,ch:1}]);
  api.updateLiveStatsBar();
  assert.doesNotMatch(elements.get('statusFrames').textContent,/窗口不全/);
});

test('live series reuse retained points by arrival, including ties, late and non-samples', () => {
  const {api}=appHarness(), s=api.state, l=s.live;
  l.on=true;
  l.channels=api.normalizeLiveChannels([{},{}]);
  s.frames=l.frames;
  const sig={...signal(8),messageId:291,messageDlc:1};
  s.selectedSigs.set('x',{sig});
  function push(t,v,ch=0,id=291){api.liveOnFrames([{ch,t,id,data:[v],dlc:1}]);}
  function compare() {
    api.rebuildSeries();
    const src=s.frames.filter(f=>f.channel===1);
    const def=Array.from(s.selectedSigs.values(),item=>item.sig);
    const pairs=series=>Array.from(series,sr=>Array.from(sr.points,p=>[p.t,p.v]));
    assert.deepEqual(pairs(s.allSeries),pairs(P.buildSeries(src,def)));
    return s.allSeries[0]?.points;
  }
  push(8,1); push(8,2); push(7,3); push(8,4,1); push(8,5,0,77);
  const retained=compare()[1];
  api.trimLiveWindow(1); push(8,6);
  assert.equal(compare()[0],retained);
  compare();
  s.selectedSigs.set('y',{sig:{...sig,messageId:77}});
  compare();
  s.selectedSigs.set('x',{sig:{...sig,factor:2}});
  compare();
  api.trimLiveWindow(s.frames.length); push(0,7);
  compare();
  l.frames=[]; s.frames=l.frames; l.trimmedWindow=0;
  push(0,9);compare();
  s.selectedSigs.clear();compare();
  s.selectedSigs.set('x',{sig});compare();
});

test('ordinary dual-bus logs offer All without changing the default signal bus', () => {
  const {api,elements}=appHarness();
  api.setTraceChannels([{channel:2},{channel:1}]);
  assert.equal(api.state.traceAll,false);
  assert.equal(api.state.traceChannel,1);
  for (const name of ['traceChannel','rxChannelFilter']) {
    assert.deepEqual(elements.get(name).options.map(o=>o.value),['-1','0','1']);
  }
});

test('Receive orders expanded signals by occupied byte and bit without changing database order', () => {
  const { cache } = appHarness();
  function order(msg, data) {
    const active = P.activeSignals(msg, data, false);
    const original = Array.from(active);
    const sorted = cache.rxLayoutOrder(Object.freeze(active));
    assert.deepEqual(Array.from(active), original);
    return Array.from(sorted, s => s.name);
  }
  const dbc = ['BO_ 291 Pair: 8 ECU', ...['D','C','B','A'].map((name, i) =>
    ` SG_ ${name} : ${48-i*16}|16@1+ (1,0) [0|65535] "" ECU`)].join('\n');
  assert.deepEqual(order(P.parseDatabase(dbc, 'pair.dbc').messages[0], Array(8).fill(0)), ['A','B','C','D']);

  // Intel occupies bits 4..11, so its first cell is bit 7, ahead of Motorola bit 6.
  // Overlap deliberately exercises stable ties, independent of the signal name.
  const fields = [{name:'Middle', ...signal(2,{startBit:6,byteOrder:'big'})},
    {name:'Z', ...signal(8,{startBit:4})}, {name:'A', ...signal(1,{startBit:7})}];
  assert.deepEqual(Array.from(cache.rxLayoutOrder(fields), s=>s.name), ['Z','A','Middle']);
  const sym = ['{RECEIVE}', '[Mix]', 'ID=123h', 'Var=Tail unsigned 56,8',
    'Var=Cross unsigned 12,12 -m', 'Var=Lower unsigned 0,4', 'Var=Upper unsigned 4,8'].join('\n');
  const msg = P.parseDatabase(sym,'mix.sym').messages[0];
  for (const n of [2,8]) assert.deepEqual(order(msg, Array(n).fill(0)), ['Upper','Lower','Cross','Tail']);
  for (const [text, name] of [[equivalentDbc,'m.dbc'], [equivalentSym,'m.sym']]) {
    const mux = P.parseDatabase(text,name).messages[0];
    assert.deepEqual(order(mux,[0,0]), ['Speed','Mux','Temp']);
    assert.deepEqual(order(mux,[1,0]), ['Torque','Mux','Temp']);
  }
});

test('Graphics follows selected cards across messages and keeps hidden card palette slots', () => {
  const {api} = appHarness(), s = api.state;
  const env = {window:{}};
  require('./language.cjs').run(read('graphics.js'),env);
  const view = Object.create(env.window.GraphicsView.prototype);
  Object.assign(view,{series:[],relayoutRanges(){},fitAll(){}});
  api.setView(view);
  const signals = [1,2,3].map(messageId => ({messageId,name:'Value'}));
  s.allSeries = signals.map(sig=>({sig,name:sig.name,points:[{t:1,v:sig.messageId}]}));
  for (const id of [3,1,2]) s.selectedSigs.set(id+'|Value',{sig:signals[id-1],visible:true});
  api.updatePlot(false);
  assert.deepEqual(Array.from(view.series,x=>x.sig.messageId),[3,1,2]);
  const colors=Array.from(view.series,x=>x.color);
  s.selectedSigs.get('1|Value').visible=false;
  api.updatePlot(false);
  assert.deepEqual(Array.from(view.series,x=>[x.points[0].v,x.color]),[[3,colors[0]],[2,colors[2]]]);
  assert.deepEqual(s.allSeries.map(x=>x.sig.messageId),[1,2,3]);
});

/* ---------- Receive Filter regression batch ---------- */
function rxFilterSetup(harness, { activate = true, preserveFilter = false, beforeSync } = {}) {
  const { api, elements, filter } = harness;
  const sig = { ...signal(8), name: 'Speed', key: 'Speed' };
  const msg = { id: 291, name: 'Msg', dlc: 1, signals: [sig] };
  api.state.db = { messages: [msg], signals: [sig] };
  api.state.msgById.set(291, msg);
  const list = fakeEl(), body = fakeEl(), head = fakeEl(), meta = fakeEl(), follow = fakeEl();
  body._head = head; list._body = body; follow.checked = true;
  elements.set('rxList', list); elements.set('rxBody', body);
  elements.set('rxMeta', meta); elements.set('rxFollow', follow);
  if (!preserveFilter) {
    filter.filter.schemes = [{ name: 'F1', keys: ['291|Speed'] }];
    filter.filter.active = activate ? 'F1' : '';
    filter.filter.selected = 'F1';
  }
  if (beforeSync) beforeSync({ head, list, body, elements, filter, api });
  filter.syncFilterUI();
  const frames = n => Array.from({ length: n }, (_, i) => ({ id: 291, time: i, data: [i % 256], channel: 1 }));
  return { list, body, head, meta, follow, frames, sig, msg };
}

test('live trim shifts Filter render indices so new frames keep appearing', () => {
  const harness = appHarness(), { api, filter } = harness;
  const { list, frames } = rxFilterSetup(harness);
  const live = frames(10);
  api.state.live.on = true;
  api.state.live.channels = api.normalizeLiveChannels([{}]);
  api.state.live.frames = live;
  api.state.frames = live;
  filter.renderReceive(true);
  assert.equal(list.querySelectorAll('.rx-row-filter').length, 10);
  assert.equal(filter.render.end, 10);
  api.trimLiveWindow(4);
  assert.equal(live.length, 6);
  assert.equal(filter.render.end, 6);
  assert.deepEqual(list.querySelectorAll('.rx-row-filter').map(r => Number(r.dataset.fi)), [0, 1, 2, 3, 4, 5]);
  live.push({ id: 291, time: 10, data: [99], channel: 1 });
  filter.renderReceive();
  const rows = list.querySelectorAll('.rx-row-filter');
  assert.equal(rows.length, 7);
  assert.equal(Number(rows.at(-1).dataset.fi), 6);
  assert.match(rows.at(-1)._html, /99/);
});

test('Clear floor from another source does not blank Filter on an imported log', () => {
  const harness = appHarness(), { api, filter } = harness;
  const { list, meta, frames } = rxFilterSetup(harness);
  filter.setFloor(50, frames(50));   // Cleared while live, then a log is imported.
  const log = frames(5);
  api.state.frames = log;
  filter.renderReceive(true);
  assert.equal(list.querySelectorAll('.rx-row-filter').length, 5);
  assert.match(meta.textContent, /^5 个信号值 \/ 5 帧/);
  filter.setFloor(3, log);           // Same source: the floor still applies.
  filter.renderReceive(true);
  assert.deepEqual(list.querySelectorAll('.rx-row-filter').map(r => Number(r.dataset.fi)), [3, 4]);
});

test('playback seek backwards drops Filter rows past the new end', () => {
  const harness = appHarness(), { api, filter } = harness;
  const { list, meta, frames } = rxFilterSetup(harness);
  api.state.frames = frames(10);
  api.state.stepIndex = 9;
  filter.renderReceive(true);
  assert.equal(list.querySelectorAll('.rx-row-filter').length, 10);
  api.state.stepIndex = 3;
  filter.renderReceive();
  assert.equal(list.querySelectorAll('.rx-row-filter').length, 4);
  assert.match(meta.textContent, /^4 个信号值 \/ 4 帧/);
  api.state.stepIndex = 6;
  filter.renderReceive();
  assert.equal(list.querySelectorAll('.rx-row-filter').length, 7);
});

test('follow scrolling writes the rxBody scroll container in every Receive mode', () => {
  { // Filter mode
    const harness = appHarness(), { api, filter } = harness;
    const { list, body, frames } = rxFilterSetup(harness);
    api.state.frames = frames(5);
    filter.renderReceive(true);
    assert.equal(body.scrollTop, body.scrollHeight);
    assert.equal(list.scrollTop, 0);
  }
  { // Per-frame mode
    const harness = appHarness(), { api, filter } = harness;
    const { list, body, frames } = rxFilterSetup(harness, { activate: false });
    filter.setOverwrite(false);
    api.state.frames = frames(5);
    filter.renderReceive(true);
    assert.equal(list.querySelectorAll('.rx-row').length, 5);
    assert.equal(body.scrollTop, body.scrollHeight);
    assert.equal(list.scrollTop, 0);
  }
  { // Overwrite-by-ID mode
    const harness = appHarness(), { api, filter } = harness;
    const { list, body, frames } = rxFilterSetup(harness, { activate: false });
    api.state.frames = frames(5);
    filter.renderReceive(true);
    assert.equal(list.querySelectorAll('.rx-row').length, 1);
    assert.equal(body.scrollTop, body.scrollHeight);
    assert.equal(list.scrollTop, 0);
  }
});

test('toggling Filter preserves the ID/Name sort buttons and their handlers', () => {
  const harness = appHarness(), { filter } = harness;
  let idBtn, nameBtn, idSpan, nameSpan;
  const { head } = rxFilterSetup(harness, {
    activate: false,
    beforeSync({ head, elements }) {
      idBtn = fakeEl('button'); nameBtn = fakeEl('button');
      idBtn.onclick = () => filter.toggleRxSort('id');
      nameBtn.onclick = () => filter.toggleRxSort('name');
      idSpan = fakeEl('span'); nameSpan = fakeEl('span');
      idSpan.appendChild(idBtn); nameSpan.appendChild(nameBtn);
      head.appendChild(idSpan); head.appendChild(nameSpan);
      elements.set('rxSortId', idBtn); elements.set('rxSortName', nameBtn);
    },
  });
  filter.filter.active = 'F1';
  filter.syncFilterUI();
  assert.ok(head.classList.contains('rx-head-filter'));
  assert.match(head.innerHTML, /class="col-resizer" data-resize-col="rx:channel"/);
  assert.ok(!head.children.includes(idSpan));
  filter.filter.active = '';
  filter.syncFilterUI();
  assert.deepEqual(head.children, [idSpan, nameSpan]);   // same nodes, not reparsed HTML
  idBtn.onclick();
  assert.equal(filter.sort, 'id-asc');
  assert.match(idBtn.textContent, /ID ▲/);
  nameBtn.onclick();
  assert.equal(filter.sort, 'name-asc');
});

test('corrupt Filter storage is sanitised instead of killing startup', () => {
  const corrupt = JSON.stringify({
    schemes: [
      { name: 'Bad', keys: [123, null, {}, '291|Speed', 'x|Y', '291|', '|Speed', '291|Speed'] },
      { name: '', keys: [] }, { name: 'Bad', keys: ['1|A'] }, null, 'junk',
      { name: 'Ok', keys: ['291|Speed'] },
    ],
    active: 'Bad',
  });
  const harness = appHarness(null, corrupt), { api, filter } = harness;
  assert.deepEqual(
    Array.from(filter.filter.schemes, s => [s.name, Array.from(s.keys)]),
    [['Bad', ['291|Speed']], ['Ok', ['291|Speed']]]);
  assert.equal(filter.filter.active, 'Bad');
  const { list, frames } = rxFilterSetup(harness, { preserveFilter: true });
  api.state.frames = frames(3);
  filter.renderReceive(true);   // syncFilterUI/buildFilterSigs must not throw
  assert.equal(list.querySelectorAll('.rx-row-filter').length, 3);

  const broken = appHarness(null, '{oops');
  assert.deepEqual(Array.from(broken.filter.filter.schemes), []);
  assert.equal(broken.filter.filter.active, '');
  const wrongActive = appHarness(null, JSON.stringify({ schemes: [{ name: 'A', keys: [] }], active: 42 }));
  assert.equal(wrongActive.filter.filter.active, '');
});

test('offline waveform builds series only for selected signals', () => {
  const { api } = appHarness(), s = api.state;
  const sigA = { ...signal(8), messageId: 291, messageDlc: 1, name: 'A' };
  const sigB = { ...signal(8), messageId: 292, messageDlc: 1, name: 'B' };
  s.db = { signals: [sigA, sigB], messages: [] };
  s.frames = [{ time: 0, id: 291, data: [1], channel: 1 }, { time: 1, id: 292, data: [2], channel: 1 }];
  s.selectedSigs.set('a', { sig: sigA });
  api.rebuildSeries();
  assert.equal(s.allSeries.length, 1);
  assert.equal(s.allSeries[0].sig, sigA);
});

test('import during live/connecting is refused with a notice, not parsed over live data', () => {
  const { api, notices } = appHarness();
  let called = false;
  api.state.live.on = true;
  api.readTraceFile({ name: 'big.asc' }, () => { called = true; });
  assert.equal(called, false);
  assert.match(notices.at(-1), /先断开/);
  api.state.live.on = false;
  api.setLiveConnecting(true);
  api.readTraceFile({ name: 'big.asc' }, () => { called = true; });
  assert.equal(called, false);
  assert.match(notices.at(-1), /先断开/);
});

test('disconnect during connecting cancels the chain via generation bump', () => {
  const { api, elements } = appHarness();
  api.setLiveConnecting(true);
  const gen = api.getConnectGen();
  api.requestDisconnect();
  assert.ok(api.getConnectGen() > gen);
  assert.match(elements.get('liveStatus').textContent, /已取消连接/);
});

test('SYM corruption is blocked with an issue, never silently swallowed', () => {
  const base = body => ['FormatVersion=6.0','{SENDRECEIVE}','[M]','ID=123h','Len=8',body].join('\n');
  for (const [body, pattern] of [
    ['Var=A unsigned 0,8 /f:abc', /参数无效/],
    ['Var=A unsigned 0,8 /o:xyz', /参数无效/],
    ['Var=A unsigned 0,8 /e:Missing', /参数无效/],
    ['Sig=Missing 0', /未识别或缺失/],
    ['Var=A unsigned 0,8\nID=123h-124h', /ID 范围/],
  ]) {
    const db = P.parseDatabase(base(body), 'bad.sym');
    assert.ok(db.issues.some(i => pattern.test(i)), body + ' -> ' + db.issues);
    assert.equal(db.signals.length, 0, body);
  }
  const good = P.parseDatabase(base('Var=A unsigned 0,8 /f:0.5 /o:1'), 'good.sym');
  assert.equal(good.issues.length, 0);
  assert.equal(good.signals[0].factor, 0.5);
});

test('wide enum above 2^53 formats the exact label from raw', () => {
  const def = P.parseDatabase(['FormatVersion=6.0','{ENUMS}',
    'enum States(9007199254740992="A",0x20000000000001="B")',
    '{SENDRECEIVE}','[Test]','ID=123h','Len=8','Var=Code unsigned 0,64 /e:States'].join('\n'),'wide.sym');
  const sig = def.signals[0];
  const data = P.encodeSignal(sig, '9007199254740993', Array(8).fill(0), true);
  assert.equal(P.formatValue(sig, P.decodeSignal(sig, data), P.decodeRawSignal(sig, data)), 'B (9007199254740993)');
});

test('late cycle failure cannot retire a restarted row or hide the stop control', () => {
  const {api,elements} = appHarness();
  api.openLiveLink('demo', {}, {});
  const link = api.state.live.link, a = row('0x123','AB');
  api.state.live.on = true;
  api.state.tx.rows = [a];
  api.txStartCycle();
  api.txStopCycle();
  api.txStartCycle();
  const ack = (id, gen) => link.h.onCycleAck({ok:true, request_id:id, cmd:'tx_cycle_replace', generations:{[a.rid]:gen}});
  const fail = gen => link.h.onCycleError({key:a.rid, message:'failed', final:[{key:a.rid,generation:gen,sent:2}]});
  ack(1, 1);
  fail(1);
  link.h.onCycleAck({ok:true, request_id:2, cmd:'tx_cycle_stop'});
  ack(3, 2);
  fail(1);
  assert.ok(api.state.tx.cycle.has(a) && a.enabled);
  api.txStopCycle();
  assert.match(elements.get('txHint').textContent,/等待桥接确认停发/);
  link.h.onCycleAck({ok:true,request_id:4,cmd:'tx_cycle_stop',final:[{key:a.rid,generation:2,sent:5}]});
  assert.match(api.txStatusInfo(a).text,/已停 · 已发 7 帧/);
  api.txStartCycle();
  ack(5,3);
  fail(3);
  assert.equal(api.state.tx.cycle,null);
  assert.equal(a.enabled,false);
  api.txStopCycle();
  assert.deepEqual(link.commands,['replace','stop','replace','stop','replace','stop']);
});

test('a cancelled link cannot close the next attempt on the same page', () => {
  const {api}=appHarness();
  api.setLiveConnecting(true);
  api.openLiveLink('demo', {}, {}, api.getConnectGen());
  const old=api.state.live.link;
  api.requestDisconnect();
  api.openLiveLink('demo', {}, {}, api.getConnectGen());
  const current=api.state.live.link;
  assert.notEqual(current,old);
  current.close=()=>assert.fail('stale open closed the current link');
  old.h.onStatus({state:'open'});
  assert.equal(api.state.live.link,current);
  assert.equal(api.state.live.on,false);
});

test('picking after offline import builds just that signal on the current channel', () => {
  const {api} = appHarness(), s=api.state;
  const sig={...signal(8),messageId:291,messageDlc:1,name:'Speed'};
  s.msgById.set(291,{id:291,signals:[sig],name:'Test'});
  s.traceAll=true;
  s.frames=[1,2].map(channel=>({time:1,id:291,data:[channel*5],channel}));
  api.setView({setData(){}});
  for (const channel of [2,1]) {
    s.traceChannel=channel;
    api.buildFrameIndex();
    api.rebuildSeries();
    api.togglePick('291|Speed');
    assert.deepEqual(Array.from(s.activeSeries, x=>x.points[0].v),[channel*5]);
    api.togglePick('291|Speed');
    assert.equal(s.allSeries.length,0);
  }
});

test('selected card hides inactive or wrong-length mux enums even with readable bits', () => {
  const {api,elements} = appHarness(), s=api.state;
  const msg=P.parseDatabase(['BO_ 291 Packet: 2 Node',
    ' SG_ Sel M : 0|8@1+ (1,0) [0|255] "" Node',
    ' SG_ A m0 : 8|8@1+ (1,0) [0|255] "" Node',
    ' SG_ B m1 : 8|8@1+ (1,0) [0|255] "" Node',
    'VAL_ 291 A 0 "Off" 1 "On";'].join('\n'),'mux.dbc').messages[0];
  const sig=msg.signals.find(x=>x.name==='A');
  s.msgById.set(msg.id,msg);
  api.setView({setData(){}});
  for(const data of [[1,1],[0,1,0],[2,1],[0,1]]) {
    s.frames=[{time:0,id:291,data}];
    api.buildFrameIndex();
    const key='291|'+(sig.key||sig.name);
    api.togglePick(key);
    const html=elements.get('selSignals').innerHTML;
    assert.match(html,data.length===2 && data[0]===0 ? /sel-sig-val">On \(1\)</ : /sel-sig-val">--</);
    api.togglePick(key);
  }
});

test('wide scaled edits preserve decimal digits and re-edit bytes in both byte orders', () => {
  const {api}=appHarness();
  for(const byteOrder of ['little','big']) for(const signed of [false,true]) {
    const sig=signal(64,{factor:0.01,byteOrder,signed});
    const input=(signed?'-':'')+'90071992547409.91';
    const ref=Buffer.alloc(8);
    ref[byteOrder==='little'?'writeBigUInt64LE':'writeBigUInt64BE'](
      BigInt.asUintN(64,(signed?-1n:1n)*9007199254740991n));
    const data=P.encodeSignal(sig,input,Array(8).fill(0));
    assert.deepEqual(data,Array.from(ref));
    assert.equal(api.txSignalText(sig,data),input);
  }
  const s=signal(64,{signed:true,factor:-0.1,offset:2});
  for(const [v,n] of [['2.15',-1n],['1.85',2n],['2.16',-2n],['2e0',0n]])
    assert.equal(P.decodeRawSignal(s,P.encodeSignal(s,v,Array(8).fill(0))),n);
  const bytes=Array(8).fill(17);
  assert.throws(()=>P.encodeSignal(s, '1e99999',bytes),/Data/);
  assert.deepEqual(bytes,Array(8).fill(17));
});

test('SYM floats accept negative physical values, enforce one-sided ranges and overflow', () => {
  const parse=flags=>P.parseDatabase('{SENDRECEIVE}\n[M]\nID=123h\nLen=4\nVar=T float 0,32 '+flags,'f.sym').signals[0];
  assert.deepEqual(P.encodeSignal(parse(''),'-2.50',[0,0,0,0]),[0,0,32,192]);
  assert.deepEqual(P.encodeSignal(parse('-m /max:0'),'-2.50',[0,0,0,0]),[192,32,0,0]);
  assert.throws(()=>P.encodeSignal(parse('/min:-2'),'-2.50',[0,0,0,0]),/范围/);
  assert.throws(()=>P.encodeSignal(parse('/max:1'),'2',[0,0,0,0]),/范围/);
  assert.throws(()=>P.encodeSignal(parse(''),'4e38',[0,0,0,0]),/float32/);
});

test('empty SYM flags and partial DBC scale tokens block affected definitions only', () => {
  for(const flag of ['/f:', '/o:', '/e:', '/o:""', '/f: /o:1']) {
    const db=P.parseDatabase('{SENDRECEIVE}\n[M]\nID=123h\nLen=1\nVar=A unsigned 0,8 '+flag+
      '\n[N]\nID=124h\nLen=1\nVar=B unsigned 0,8 /u:"m/s" /f:1e-2','a.sym');
    assert.equal(db.issues.length,1);
    assert.ok(db.messages[0].blocked);
    assert.equal(db.signals[0].factor,.01);
  }
  const dbc=v=>P.parseDatabase('BO_ 291 M: 1 Node\n SG_ V : 0|8@1+ ('+v+',0) [0|100] "" Node','m.dbc');
  assert.ok(dbc('0.5e').messages[0].blocked);
  assert.equal(dbc('0.5e+1').signals[0].factor,5);
});

test('ASC conflicting bases or time modes fail both imports and conversion', async () => {
  const prefix='base hex timestamps absolute\n1 1 123 Rx d 1 10\n';
  for(const header of ['base dec timestamps absolute','BASE HEX TIMESTAMPS RELATIVE']) {
    const text=prefix+header+'\n2 1 123 Rx d 1 10';
    assert.throws(()=>P.parseTrace(text,'a.asc'),/冲突/);
    await assert.rejects(P.parseTraceAsync(text,'a.asc',async()=>true),/冲突/);
    await assert.rejects(P.convertTrace(text,'a.asc','log'),/冲突/);
  }
  assert.equal(P.parseTrace(prefix+prefix,'a.asc').frames.length,2);
});

test('live DLC0 RTR is retained and refused for frozen export, unlike a data frame', async () => {
  const {api}=appHarness(), l=api.state.live;
  l.on=true;
  l.channels=api.normalizeLiveChannels([{}]);
  const f={t:0,ch:0,id:35,dlc:0,data:[],dir:'Rx',ext:false};
  api.liveOnFrames([f,{...f,rtr:true}]);
  assert.equal(l.session[1].rtr,true);
  assert.match((await P.encodeClassicAsc([l.session[0]])).join(''),/023 Rx d 0/);
  await assert.rejects(P.encodeClassicAsc(l.session),/第 2 帧.*RTR/);
});

test('DBC and SYM templates retain decimal source literals through wide edits', () => {
  const {api}=appHarness();
  const defs=[
    P.parseDatabase('BO_ 291 N: 8 ECU\n SG_ V : 7|64@0+ (1e-2,9007199254740993) [0|0] "" ECU','t.dbc'),
    P.parseDatabase('{SIGNALS}\nSig=V unsigned 64 /f:1e-2 /o:9007199254740993\n{SENDRECEIVE}\n[N]\nID=123h\nLen=8\nSig=V 0','t.sym')
  ];
  for(const db of defs) {
    assert.equal(db.issues.length,0);
    const sig=db.signals[0], text='9007199254740993.01';
    const data=P.encodeSignal(sig,text,Array(8).fill(0));
    assert.equal(P.decodeRawSignal(sig,data),1n);
    assert.equal(api.txSignalText(sig,data),text);
  }
  const big=signal(64,{factor:0.01});
  const max=Array(8).fill(255);
  assert.equal(api.txSignalText(big,max),'184467440737095516.15');
  assert.deepEqual(P.encodeSignal(big,'184467440737095516.15',Array(8).fill(0)),max);
  assert.throws(()=>P.encodeSignal(big,'184467440737095516.16',max),/超出/);
  assert.deepEqual(max,Array(8).fill(255));
});

test('blocked TX row keeps the failed definition and reformats its reason on locale change', () => {
  const { api } = appHarness();
  const bad = P.parseDatabase('BO_ 291 Pair: 1 Node\n SG_ Broken : 8|8@1+ (1,0) [0|255] "" Node\n', 'bad.dbc');
  api.state.msgById.set(291, bad.messages[0]);
  const r = row('291', 'AA');
  api.state.tx.rows = [r];
  api.txSendOnce();
  const zh = api.txStatusInfo(r).text;
  assert.match(zh, /DBC 信号位置/);
  try {
    codec.L10n.set('en');
    assert.match(api.txStatusInfo(r).text, /Invalid DBC position/);
    assert.doesNotMatch(api.txStatusInfo(r).title, /[\u4e00-\u9fff]/);
    assert.equal(r.txStat.count, 0);
  } finally {
    codec.L10n.set('zh-CN');
  }
  assert.equal(api.txStatusInfo(r).text, zh);
});

test('rejected cycle row keeps its wire reason and literal channel across locale changes', () => {
  const {api, notices} = appHarness();
  api.openLiveLink('demo', {}, {});
  const link = api.state.live.link, a = row('0x123','AB');
  api.state.live.on = true;
  api.state.tx.rows = [a];
  api.txStartCycle();
  const channel = '未连接（试验）';
  link.h.onCycleAck({ok:true, request_id:1, cmd:'tx_cycle_replace',
    rejected:[{key:a.rid, message:'通道重复：' + channel + ' 1'}]});
  assert.equal(a.enabled,false);
  assert.equal(api.state.tx.cycle,null);
  assert.match(api.txStatusInfo(a).text,/通道重复：未连接（试验） 1/);
  assert.equal(typeof notices.at(-1),'string');
  try {
    codec.L10n.set('en');
    assert.match(api.txStatusInfo(a).text,/Duplicate channel: 未连接（试验） 1/);
    assert.equal(a.enabled,false);
    assert.equal(api.state.tx.cycle,null);
  } finally { codec.L10n.set('zh-CN'); }
  assert.match(api.txStatusInfo(a).text,/通道重复：未连接（试验） 1/);
});

test('retained TX target follows locale after disconnect without resolving a new channel', () => {
  const {api} = appHarness(), a = row('0x123','AA');
  Object.assign(api.state.live, {on:true,interface:'demo',channel:'demo1',link:{sendFrame:()=>true}});
  api.state.tx.rows = [a];
  api.txSendOnce();
  api.txHandleTxAck({ok:true,id:0x123,key:a.rid});
  api.state.live.on = false;
  try {
    codec.L10n.set('en');
    assert.match(api.txStatusInfo(a).title,/CAN1 .*Simulation/);
  } finally { codec.L10n.set('zh-CN'); }
  assert.match(api.txStatusInfo(a).title,/CAN1 .*模拟/);
});
