/* parsers.js — CAN trace / DBC / SYM parsing and signal decoding */
(function (global) {
  'use strict';

  function hexToBytes(str) {
    var clean = String(str || '').replace(/[^0-9a-fA-F]/g, '');
    var out = [];
    for (var i = 0; i + 1 < clean.length; i += 2) {
      out.push(parseInt(clean.slice(i, i + 2), 16));
    }
    return out;
  }

  function detectFormat(text) {
    if (/^\s*BO_\s+\d+/m.test(text)) return 'dbc';
    if (/^\s*\[(SEND|RECEIVE|General|Symbols)\]/m.test(text)) return 'sym';
    if (/base\s+hex|timestamps\s+absolute/i.test(text)) return 'asc';
    if (/^\s*;\s*(TRC|CANalyzer|CANoe)/im.test(text)) return 'trc';
    return 'log';
  }

  /* ---------- trace logs ---------- */
  function parseTraceLine(line) {
    if (!line || !line.trim()) return null;
    var t = line.trim();
    if (t.charAt(0) === ';' || t.charAt(0) === '#') return null;
    if (/^(date|base|no internal|\/\/|version)/i.test(t)) return null;

    // TRC often starts with a sequence number, then the timestamp.
    var seq = line.match(/^\s*(\d{1,7})\s+(\d+\.\d+)\s+(.*)$/);
    var time, rest;
    if (seq) { time = parseFloat(seq[2]); rest = seq[3]; }
    else {
      var tm = line.match(/^\s*(-?\d+(?:\.\d+)?)\s+(.*)$/);
      if (!tm) return null;
      time = parseFloat(tm[1]); rest = tm[2];
    }
    if (!isFinite(time)) return null;

    // Find "<id> d <dlc> <hex bytes>" anywhere after the timestamp.
    var idMatch = rest.match(/(?:0x)?([0-9A-Fa-f]{1,8})\s+(?:(?:Rx|Tx)\s+)?d\s+(\d{1,2})\s+((?:[0-9A-Fa-f]{2}[\s,]*)*)/i);
    if (!idMatch) {
      // CSV style: time,id,data
      var csv = rest.match(/^(?:0x)?([0-9A-Fa-f]{1,8})\s*,\s*([0-9A-Fa-f ]+)$/i);
      if (csv) {
        var bytes = hexToBytes(csv[2]);
        return {
          time: time, channel: 1, id: parseInt(csv[1], 16), extended: false,
          dir: '', dlc: bytes.length, data: bytes, bus: 'CAN'
        };
      }
      return null;
    }

    var prefix = rest.slice(0, idMatch.index);
    var rawId = idMatch[1];
    var id = parseInt(rawId, 16);
    var dlc = parseInt(idMatch[2], 10);
    var data = hexToBytes(idMatch[3]).slice(0, Math.max(dlc, 8));
    if (!data.length) return null;

    var bus = 'CAN';
    if (/\bCAN\s*FD\b/i.test(prefix)) bus = 'CAN FD';
    else if (/\bLIN\b/i.test(prefix)) bus = 'LIN';
    else if (/\bFlexRay\b/i.test(prefix)) bus = 'FlexRay';
    else if (/\bCAN\b/i.test(prefix)) bus = 'CAN';

    var dir = '';
    if (/\bRx\b/i.test(rest)) dir = 'Rx';
    else if (/\bTx\b/i.test(rest)) dir = 'Tx';

    var channel = 1;
    var chanTokens = prefix.match(/\b(\d{1,2})\b/g);
    if (chanTokens && chanTokens.length) channel = parseInt(chanTokens[chanTokens.length - 1], 10);

    return {
      time: time, channel: channel, id: id, extended: rawId.length > 6,
      dir: dir, dlc: dlc, data: data, bus: bus
    };
  }

  function parseTrace(text, filename) {
    var lines = text.split(/\r?\n/);
    var frames = [], skipped = 0;
    for (var i = 0; i < lines.length; i++) {
      var f = parseTraceLine(lines[i]);
      if (f) frames.push(f);
      else if (lines[i].trim()) skipped++;
    }
    frames.sort(function (a, b) { return a.time - b.time; });
    return {
      frames: frames,
      meta: {
        filename: filename || '',
        format: detectFormat(text),
        lines: lines.length,
        skipped: skipped,
        channels: frames.reduce(function (s, f) { s[f.channel] = 1; return s; }, {})
      }
    };
  }

  /* ---------- DBC ---------- */
  function parseDbc(text) {
    var messages = [], msgById = new Map(), lastMsg = null;
    var lines = text.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var m = line.match(/^\s*BO_\s+(\d+)\s+(\S+)\s*:\s*(\d+)\s+(\S+)/);
      if (m) {
        lastMsg = {
          id: parseInt(m[1], 10), name: m[2], dlc: parseInt(m[3], 10),
          transmitter: m[4], signals: []
        };
        messages.push(lastMsg);
        msgById.set(lastMsg.id, lastMsg);
        continue;
      }
      m = line.match(/^\s*SG_\s+(\S+)\s*:\s*(\d+)\|(\d+)@([01])([+-])\s*\(\s*([\d.eE+-]+)\s*,\s*([\d.eE+-]+)\s*\)\s*\[\s*([^\]]+)\]\s*"([^"]*)"/);
      if (m && lastMsg) {
        var bounds = m[8].split('|');
        lastMsg.signals.push({
          name: m[1],
          startBit: parseInt(m[2], 10),
          length: parseInt(m[3], 10),
          byteOrder: m[4] === '1' ? 'little' : 'big',
          signed: m[5] === '-',
          factor: parseFloat(m[6]),
          offset: parseFloat(m[7]),
          min: parseFloat(bounds[0]),
          max: parseFloat(bounds[1]),
          unit: m[9] || '',
          messageId: lastMsg.id,
          messageName: lastMsg.name,
          comment: '',
          enum: null
        });
        continue;
      }
      m = line.match(/^\s*CM_\s+SG_\s+(\d+)\s+(\S+)\s+"([^"]*)"/);
      if (m) {
        var cmsg = msgById.get(parseInt(m[1], 10));
        if (cmsg) {
          var csig = cmsg.signals.find(function (s) { return s.name === m[2]; });
          if (csig) csig.comment = m[3].replace(/\s+/g, ' ').trim();
        }
        continue;
      }
      m = line.match(/^\s*CM_\s+BO_\s+(\d+)\s+"([^"]*)"/);
      if (m) {
        var bmsg = msgById.get(parseInt(m[1], 10));
        if (bmsg) bmsg.comment = m[2].replace(/\s+/g, ' ').trim();
        continue;
      }
      m = line.match(/^\s*VAL_\s+(\d+)\s+(\S+)\s+(.+);/);
      if (m) {
        var msg = msgById.get(parseInt(m[1], 10));
        if (msg) {
          var sig = msg.signals.find(function (s) { return s.name === m[2]; });
          if (sig) {
            sig.enum = {};
            var pairs = m[3].match(/-?\d+\s+"[^"]*"/g) || [];
            pairs.forEach(function (p) {
              var pm = p.match(/(-?\d+)\s+"([^"]*)"/);
              if (pm) sig.enum[pm[1]] = pm[2].trim();
            });
          }
        }
      }
    }
    var signals = [];
    messages.forEach(function (msg) { signals = signals.concat(msg.signals); });
    return { messages: messages, signals: signals, format: 'dbc' };
  }

  /* ---------- SYM (basic support) ---------- */
  function parseSym(text) {
    var messages = [], current = null;
    var lines = text.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line || /^[;\[]/.test(line)) continue;
      var m = line.match(/^([A-Za-z_]\w*)\s*\(\s*ID\s*=\s*(0x[0-9A-Fa-f]+|\d+)\s*,\s*DLC\s*=\s*(\d+)/i);
      if (m) {
        current = {
          id: parseInt(m[2], 16), name: m[1], dlc: parseInt(m[3], 10),
          transmitter: '', signals: []
        };
        messages.push(current);
        continue;
      }
      m = line.match(/^([A-Za-z_]\w*)\s*=\s*(\d+)\s*[|,\s]\s*(\d+)/);
      if (m && current) {
        var len = parseInt(m[3], 10);
        current.signals.push({
          name: m[1], startBit: parseInt(m[2], 10), length: len,
          byteOrder: /intel/i.test(line) ? 'little' : 'big',
          signed: /signed/i.test(line), factor: 1, offset: 0,
          min: 0, max: Math.pow(2, len) - 1, unit: '',
          messageId: current.id, messageName: current.name, enum: null
        });
      }
    }
    var signals = [];
    messages.forEach(function (msg) { signals = signals.concat(msg.signals); });
    return { messages: messages, signals: signals, format: 'sym' };
  }

  function parseDatabase(text, filename) {
    var fmt = detectFormat(text);
    if (fmt === 'dbc') return parseDbc(text);
    if (fmt === 'sym') return parseSym(text);
    // Last resort: try both, report whichever has signals.
    var dbc = parseDbc(text);
    if (dbc.signals.length) return dbc;
    var sym = parseSym(text);
    if (sym.signals.length) return sym;
    return { messages: [], signals: [], format: fmt };
  }

  /* ---------- signal decoding ---------- */
  function decodeSignal(sig, data) {
    if (!data || !data.length) return NaN;
    var raw = 0, i, byteIdx, bitIdx;
    if (sig.byteOrder === 'little') {
      for (i = 0; i < sig.length; i++) {
        var bit = sig.startBit + i;
        byteIdx = bit >> 3; bitIdx = bit & 7;
        if (byteIdx >= data.length) return NaN;
        raw |= ((data[byteIdx] >> bitIdx) & 1) << i;
      }
    } else {
      var b = sig.startBit;
      for (i = 0; i < sig.length; i++) {
        byteIdx = b >> 3; bitIdx = b & 7;
        if (byteIdx >= data.length) return NaN;
        raw = (raw << 1) | ((data[byteIdx] >> bitIdx) & 1);
        if (bitIdx === 0) b += 15;
        else b -= 1;
      }
    }
    if (sig.signed && sig.length > 0 && raw >= Math.pow(2, sig.length - 1)) {
      raw -= Math.pow(2, sig.length);
    }
    return raw * (isFinite(sig.factor) ? sig.factor : 1) + (isFinite(sig.offset) ? sig.offset : 0);
  }

  /* 把信号值写回数据字节（decodeSignal 的逆运算，只改该信号占用的位） */
  function encodeSignal(sig, value, data) {
    var arr = Array.isArray(data) ? data : [];
    if (!isFinite(value)) return arr;
    var factor = isFinite(sig.factor) && sig.factor ? sig.factor : 1;
    var offset = isFinite(sig.offset) ? sig.offset : 0;
    var len = Math.max(1, sig.length || 1);
    var raw = Math.round((value - offset) / factor);
    var min = sig.signed ? -Math.pow(2, len - 1) : 0;
    var max = sig.signed ? Math.pow(2, len - 1) - 1 : Math.pow(2, len) - 1;
    raw = Math.max(min, Math.min(max, raw));
    if (raw < 0) raw += Math.pow(2, len);

    var i, bit, byteIdx, bitIdx, mask;
    function put(idx, val) {
      while (arr.length < (idx >> 3) + 1) arr.push(0);
      mask = 1 << (idx & 7);
      if (val) arr[idx >> 3] |= mask;
      else arr[idx >> 3] &= ~mask;
      arr[idx >> 3] &= 255;
    }
    if (sig.byteOrder === 'little') {
      for (i = 0; i < len; i++) put(sig.startBit + i, (raw >> i) & 1);
    } else {
      var b = sig.startBit;
      for (i = 0; i < len; i++) {
        byteIdx = b >> 3; bitIdx = b & 7;
        put(b, (raw >> (len - 1 - i)) & 1);
        if (bitIdx === 0) b += 15; else b -= 1;
      }
    }
    return arr;
  }

  function enumText(sig, value) {
    if (!sig.enum) return null;
    var t = sig.enum[String(Math.round(value))];
    return t == null ? null : String(t).trim();
  }
  function formatValue(sig, value) {
    if (!isFinite(value)) return '--';
    var et = enumText(sig, value);
    if (et) return et + ' (' + Math.round(value) + ')';
    var decimals = 0;
    if (sig.factor && sig.factor < 1) {
      var s = String(sig.factor);
      decimals = Math.min(3, s.length - s.indexOf('.') - 1);
    }
    return value.toFixed(decimals) + (sig.unit ? ' ' + sig.unit : '');
  }

  function buildSeries(frames, signals) {
    var byMsg = new Map();
    signals.forEach(function (sig) {
      if (!byMsg.has(sig.messageId)) byMsg.set(sig.messageId, []);
      byMsg.get(sig.messageId).push(sig);
    });
    var series = signals.map(function (sig) {
      return { sig: sig, points: [], name: sig.name };
    });
    var seriesByMsg = new Map();
    series.forEach(function (sr, idx) {
      if (!seriesByMsg.has(sr.sig.messageId)) seriesByMsg.set(sr.sig.messageId, []);
      seriesByMsg.get(sr.sig.messageId).push(sr);
    });
    frames.forEach(function (f) {
      var list = seriesByMsg.get(f.id);
      if (!list) return;
      list.forEach(function (sr) {
        var v = decodeSignal(sr.sig, f.data);
        if (isFinite(v)) sr.points.push({ t: f.time, v: v });
      });
    });
    return series;
  }

  global.Parsers = {
    detectFormat: detectFormat,
    parseTrace: parseTrace,
    parseDatabase: parseDatabase,
    decodeSignal: decodeSignal,
    encodeSignal: encodeSignal,
    formatValue: formatValue,
    buildSeries: buildSeries,
    hexToBytes: hexToBytes
  };
})(window);
