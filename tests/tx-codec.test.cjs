'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const codec = { window: {} };
vm.runInNewContext(read('parsers.js'), codec, { filename: 'parsers.js' });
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

function appHarness() {
  const timers = new Map(), elements = new Map(), notices = [];
  let now = 0, nextID = 0;
  const context = {
    window: {}, Parsers: P, performance: { now: () => now },
    document: { querySelectorAll: () => [], getElementById: id => {
      if (!elements.has(id)) {
        const el = { classList: { add() {}, toggle() {} }, querySelectorAll: () => [], style: {} };
        if (id === 'toast') Object.defineProperty(el, 'textContent', { set: text => notices.push(text) });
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
  vm.runInNewContext(source.slice(0, boot) +
    '  window.testApi = { state, txFrame, txSignalText, txStartCycle, txSendOnce, txPauseForEdit, txCancelCycle, txSetRowEnabled, txCommitSignal, txSignalText, buildFrameIndex, frameForMsg, tick, setView: v => view=v }; })();',
    context, { filename: 'app.js' });
  return { api: context.window.testApi, notices, step(time) {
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

test('period zero never cycles; 75 ms deadlines work; stalls and edits do not produce bursts', () => {
  const { api, step } = appHarness(), sent = [];
  api.state.live.on = true;
  api.state.live.link = { sendFrame: f => (sent.push(f.id), true) };
  api.state.tx.rows = [row('1', 'AA', '0'), row('2', 'BB', '75')];
  api.txStartCycle();
  step(74);
  assert.deepEqual(sent, []);
  step(75); step(150); step(1000);
  assert.deepEqual(sent, [2, 2, 2]);
  api.txPauseForEdit();
  step(2000);
  assert.deepEqual(sent, [2, 2, 2]);
});

test('closed or failed WebSocket does not accept a send', () => {
  const context = { window: {} };
  vm.runInNewContext(read('live.js'), context);
  const link = new context.window.LiveLink();
  assert.equal(link.sendFrame({}), false);
  link.ws = { readyState: 1, send() { throw Error('closed'); } };
  assert.equal(link.sendFrame({}), false);
});


test('unchecking 0x123 does not delay or stop 0x234; rechecking restarts only 0x123', () => {
  const { api, step } = appHarness(), sent = [];
  api.state.live.on = true;
  api.state.live.link = { sendFrame: f => (sent.push(f.id), true) };
  const a = row('0x123', 'AA', '100');
  const b = row('0x234', 'BB', '75');
  api.state.tx.rows = [a, b];
  api.txStartCycle();
  step(75); step(100);
  assert.deepEqual(sent, [0x234, 0x123]);
  step(101);
  assert.equal(api.txSetRowEnabled(a, false), false);
  step(149);
  assert.deepEqual(sent, [0x234, 0x123]);
  step(150); step(200); step(225);
  assert.deepEqual(sent, [0x234, 0x123, 0x234, 0x234]);
  step(240);
  assert.equal(api.txSetRowEnabled(a, true), true);
  step(300); step(339);
  assert.deepEqual(sent, [0x234, 0x123, 0x234, 0x234, 0x234]);
  step(340); step(375);
  assert.deepEqual(sent, [0x234, 0x123, 0x234, 0x234, 0x234, 0x123, 0x234]);
});

test('invalid re-enable leaves other rows running; disabling the last row clears the timer', () => {
  const { api, step, notices } = appHarness(), sent = [];
  api.state.live.on = true;
  api.state.live.link = { sendFrame: f => (sent.push(f.id), true) };
  const good = row('0x234', 'AA', '75');
  const bad = { ...row('0x123', 'ZZ'), enabled: false };
  const zero = { ...row('0x345', 'AA', '0'), enabled: false };
  api.state.tx.rows = [good, bad, zero];
  api.txStartCycle();
  assert.equal(api.txSetRowEnabled(bad, true), false);
  assert.match(notices.at(-1), /Data 无效/);
  assert.equal(api.txSetRowEnabled(zero, true), true);
  step(75); step(150);
  assert.deepEqual(sent, [0x234, 0x234]);
  api.txSetRowEnabled(good, false);
  assert.equal(api.state.tx.timer, 0);
  step(225);
  assert.deepEqual(sent, [0x234, 0x234]);
});


test('committed signals take effect at the next existing deadline, without an extra send', () => {
  const { api, step } = appHarness(), sent = [];
  api.state.live.on = true;
  api.state.live.link = { sendFrame: f => (sent.push([f.id, ...f.data]), true) };
  api.state.msgById.set(0x123, { dlc: 2, signals: [{ ...signal(4, { startBit: 4 }), name: 'mode' }] });
  const target = row('0x123', 'A6 CC', '100');
  const other = row('0x234', '11', '75');
  api.state.tx.rows = [target, other];
  api.txStartCycle();
  step(75); step(100);
  assert.deepEqual(sent, [[0x234, 0x11], [0x123, 0xa6, 0xcc]]);
  step(125);
  api.txCommitSignal(target, 'mode', '3');
  assert.equal(target.dataText, '36 CC');
  assert.equal(sent.length, 2);
  step(150); step(199);
  assert.deepEqual(sent.at(-1), [0x234, 0x11]);
  step(200); step(225);
  assert.deepEqual(sent.slice(2), [[0x234, 0x11], [0x123, 0x36, 0xcc], [0x234, 0x11]]);
});

test('invalid edits preserve the existing payload; committing an inactive row does not start it', () => {
  const { api, step } = appHarness(), sent = [];
  api.state.live.on = true;
  api.state.live.link = { sendFrame: f => (sent.push([f.id, ...f.data]), true) };
  const cfg = { dlc: 1, signals: [{ ...signal(8), name: 'value' }] };
  api.state.msgById.set(0x123, cfg);
  api.state.msgById.set(0x234, cfg);
  api.state.msgById.set(0x345, cfg);
  const a = row('0x123', '11', '100');
  const b = { ...row('0x234', '22', '75'), enabled: false };
  const zero = row('0x345', '33', '0');
  api.state.tx.rows = [a, b, zero];
  api.txStartCycle();
  step(50);
  assert.throws(() => api.txCommitSignal(a, 'value', '256'), /超出可编码/);
  assert.equal(a.dataText, '11');
  api.txCommitSignal(b, 'value', '6');
  api.txCommitSignal(zero, 'value', '7');
  assert.deepEqual([b.dataText, zero.dataText], ['06', '07']);
  step(75); step(100); step(150);
  assert.deepEqual(sent, [[0x123, 0x11]]);
  api.txCancelCycle();
  api.txCommitSignal(a, 'value', '8');
  step(250);
  assert.deepEqual(sent, [[0x123, 0x11]]);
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
    ' SG_ M1 m1 : 8|8@1+ (1,0) [0|255] "" ECU',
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
