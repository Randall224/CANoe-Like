/* app.js — DBC driven, signal-level selection, log-driven values */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var PALETTE = ['#b800b8', '#0a6ebd', '#2b7a2b', '#d06a00', '#7b2fbe', '#00838f', '#c62828', '#4e5f70', '#9c27b0', '#00897b'];

  var state = {
    frames: [], framesById: new Map(),
    db: null, msgById: new Map(), filteredMsgs: [],
    dbs: [], traces: [], dbIndex: -1, traceIndex: -1,
    selectedSigs: new Map(), expandedMsgs: new Set(), signalMatches: new Map(),
    sortKey: null, sortAsc: true,
    allSeries: [], activeSeries: [], selectedIndex: -1,
    playing: false, mode: 'standard', time: 0, firstTime: 0, lastTime: 0,
    speed: 1, instant: false, loop: false, animateMs: 100, lastRaf: 0, animateAcc: 0,
    follow: true, lastValueUpdate: 0,
    live: { on: false, link: null, window: 10, frames: [], timer: 0, rate: 0, dropped: 0, interface: '', channel: '' }
  };
  var view = null;

  function sigKey(msgId, name) { return msgId + '|' + name; }
  function toast(msg, isErr) {
    var el = $('toast'); el.textContent = msg; el.className = 'toast' + (isErr ? ' err' : '');
    clearTimeout(toast._t); toast._t = setTimeout(function () { el.classList.add('hidden'); }, 2800);
  }
  function hexId(id) { return '0x' + id.toString(16).toUpperCase().padStart(3, '0'); }
  function bytesHex(d) { return d.map(function (b) { return b.toString(16).toUpperCase().padStart(2, '0'); }).join(' '); }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function highlight(text, q) {
    if (!q) return escapeHtml(text);
    var i = text.toLowerCase().indexOf(q);
    if (i < 0) return escapeHtml(text);
    return escapeHtml(text.slice(0, i)) + '<mark>' + escapeHtml(text.slice(i, i + q.length)) + '</mark>' + escapeHtml(text.slice(i + q.length));
  }
  function lowerBoundTime(arr, t) {
    var lo = 0, hi = arr.length;
    while (lo < hi) { var m = (lo + hi) >> 1; if (arr[m].time < t) lo = m + 1; else hi = m; }
    return lo;
  }
  function frameForMsg(id, t) {
    var arr = state.framesById.get(id);
    if (!arr || !arr.length) return null;
    var i = lowerBoundTime(arr, t);
    return i > 0 ? arr[i - 1] : arr[0];
  }

  /* ---------- tooltips ---------- */
  var TIPS = {
    btnLoadDbc: '导入 DBC / SYM 数据库',
    btnLoadTrace: '导入 ASC / TRC / LOG 日志',
    btnDemo: '加载内置示例数据',
    btnCollapseFrames: '折叠 / 展开报文列表',
    btnStart: '按原始时间戳回放', btnStop: '停止并回到起点',
    btnStep: '前进一帧', btnAnimate: '按固定间隔逐帧播放', btnBreak: '暂停',
    selSpeed: '回放速度；选「全部数据」后立即呈现整段数据',
    chkLoop: '播放结束后从头循环',
    numAnimate: 'Animate 每帧间隔（ms）',
    chipA: '单游标：点击启用，再点取消',
    chipB: '双游标：测 Δt，两条可各自拖动',
    btnFit: '全域适应（时间轴 + 纵轴）',
    btnZoomSelect: '框选矩形放大，可连续框选',
    btnFitX: '时间轴适应全部数据', btnFitY: '纵轴按可视范围适应',
    btnFullscreen: '图像区全屏，Esc 退出',
    chkGrid: '显示 / 隐藏网格', chkFollow: '列表跟随当前报文',
    chkEnumAxis: '纵轴按 DBC 枚举显示含义',
    btnAbout: '关于本工具', resizer1: '拖动调整左侧宽度', resizer2: '拖动调整中间宽度'
  };
  function bindTooltips() {
    Object.keys(TIPS).forEach(function (id) { var el = $(id); if (el) el.dataset.tip = TIPS[id]; });
    document.querySelector('[data-mode="realbus"]').dataset.tip = '连接实时总线（先运行 bridge/can_bridge.py）';
    var tip = $('tooltip');
    document.querySelectorAll('[data-tip]').forEach(function (el) {
      el.addEventListener('mouseenter', function () {
        tip.textContent = el.dataset.tip; tip.classList.remove('hidden');
        var r = el.getBoundingClientRect(), x = r.left, y = r.bottom + 6;
        if (x + tip.offsetWidth > window.innerWidth - 8) x = window.innerWidth - tip.offsetWidth - 8;
        if (y + tip.offsetHeight > window.innerHeight - 8) y = r.top - tip.offsetHeight - 6;
        tip.style.left = Math.max(4, x) + 'px'; tip.style.top = Math.max(4, y) + 'px';
      });
      el.addEventListener('mouseleave', function () { tip.classList.add('hidden'); });
    });
  }

  /* ---------- left: DBC messages with expandable signals ---------- */
  function renderMsgList() {
    var body = $('traceBody'), msgs = state.filteredMsgs;
    var q = $('traceFilter').value.trim().toLowerCase();
    $('traceCount').textContent = state.db ? msgs.length + ' / ' + state.db.messages.length + ' msgs' : '0 msgs';
    if (!state.db) { body.innerHTML = '<div class="frame-empty">未加载数据库<br>请点击顶部「导入 DBC/SYM」</div>'; return; }
    if (!msgs.length) { body.innerHTML = '<div class="frame-empty">没有匹配的报文或信号</div>'; return; }
    var html = [];
    msgs.forEach(function (m, i) {
      var matched = state.signalMatches.get(m.id);
      var expanded = state.expandedMsgs.has(m.id) || !!matched;
      var cls = 'frame-row' + (i === state.selectedIndex ? ' viewed' : '');
      html.push('<div class="' + cls + '" data-i="' + i + '" style="height:20px">' +
        '<button class="expand-btn" data-expmsg="' + m.id + '" title="展开 / 折叠该报文的信号">' + (expanded ? '▾' : '▸') + '</button>' +
        '<span class="idc">' + hexId(m.id) + '</span>' +
        '<span class="nm">' + highlight(m.name, q) + '</span>' +
        '<span>' + m.dlc + '</span>' +
        '<span class="sigcount">' + (m.signals ? m.signals.length : 0) + '</span></div>');
      if (expanded && m.signals) {
        var shown = matched ? m.signals.filter(function (s) { return matched.indexOf(s.name) >= 0; }) : m.signals;
        shown.forEach(function (sig) {
          var key = sigKey(m.id, sig.name), on = state.selectedSigs.has(key);
          html.push('<div class="sig-pick-row' + (on ? '' : ' off') + '">' +
            '<span></span>' +
            '<span class="sigpick"><input type="checkbox" data-pick="' + key + '"' + (on ? ' checked' : '') + '>' +
            '<span class="nm">' + highlight(sig.name, q) + '</span></span>' +
            '<span></span><span></span></div>');
        });
      }
    });
    body.innerHTML = html.join('');
  }
  function scrollToListIndex(i) {
    var body = $('traceBody'), y = i * 20;
    if (y < body.scrollTop || y + 20 > body.scrollTop + body.clientHeight) {
      body.scrollTop = Math.max(0, y - body.clientHeight / 2);
    }
  }
  function togglePick(key) {
    if (state.selectedSigs.has(key)) state.selectedSigs.delete(key);
    else {
      var parts = key.split('|'), id = parseInt(parts[0], 10), name = parts.slice(1).join('|');
      var msg = state.msgById.get(id), sig = msg && msg.signals.find(function (s) { return s.name === name; });
      if (sig) state.selectedSigs.set(key, { key: key, sig: sig, msg: msg, visible: true });
    }
    updatePlot(true); renderMsgList(); renderSelected();
  }

  /* ---------- middle: selected signals ---------- */
  function valueTime() {
    if (view && view.cursorMode === 'A' && view.cursorA != null) return view.cursorA;
    if (view && view.cursorMode === 'B' && view.cursorA != null) return view.cursorA;
    return state.time;
  }
  function renderSelected() {
    var box = $('selSignals');
    if (!state.selectedSigs.size) {
      $('selMeta').textContent = '--';
      box.innerHTML = '<div class="sel-empty">在左栏展开报文，勾选需要的信号。<br>选中后显示来源、当前值、最小/最大值。</div>';
      $('selFoot').textContent = '在左栏下拉报文中勾选信号';
      return;
    }
    $('selMeta').textContent = state.selectedSigs.size + ' signals';
    var html = [], idx = 0, t = valueTime();
    state.selectedSigs.forEach(function (item) {
      var f = frameForMsg(item.msg.id, t);
      var v = f ? Parsers.decodeSignal(item.sig, f.data) : NaN;
      var stats = seriesStats(item);
      var color = PALETTE[idx++ % PALETTE.length];
      html.push('<div class="sel-sig-card' + (item.visible ? '' : ' off') + '" data-key="' + item.key + '">' +
        '<div class="sel-sig-top"><span class="nm"><i style="background:' + color + '"></i>' + item.sig.name + '</span>' +
        '<button class="eye-btn" data-eye="' + item.key + '">' + (item.visible ? '显示' : '隐藏') + '</button></div>' +
        '<div class="sel-sig-src">来自 ' + hexId(item.msg.id) + ' · ' + item.msg.name + '</div>' +
        '<div class="sel-sig-stats"><span>当前 <b class="sel-sig-val">' + (f ? Parsers.formatValue(item.sig, v) : '--') + '</b></span>' +
        '<span>Min <b>' + stats.min + '</b></span><span>Max <b>' + stats.max + '</b></span></div></div>');
    });
    box.innerHTML = html.join('');
    updateFoot();
  }
  function seriesStats(item) {
    var sr = state.allSeries.find(function (s) { return s.sig.messageId === item.msg.id && s.name === item.sig.name; });
    if (!sr || !sr.points.length) return { min: '--', max: '--' };
    var min = Infinity, max = -Infinity;
    sr.points.forEach(function (p) { if (p.v < min) min = p.v; if (p.v > max) max = p.v; });
    return { min: Parsers.formatValue(item.sig, min), max: Parsers.formatValue(item.sig, max) };
  }
  function updateFoot() {
    var t = valueTime();
    $('selFoot').textContent = 't=' + t.toFixed(3) + ' s · 已选 ' + state.selectedSigs.size + ' 个信号 · ' +
      state.activeSeries.length + ' 个绘制在图像中' + (state.playing ? ' · 回放中' : '');
  }
  function updateSelectedValues(force) {
    var now = performance.now();
    if (!force && now - state.lastValueUpdate < 100) return;
    state.lastValueUpdate = now;
    var t = valueTime();
    document.querySelectorAll('.sel-sig-card').forEach(function (el) {
      var item = state.selectedSigs.get(el.dataset.key);
      if (!item) return;
      var f = frameForMsg(item.msg.id, t);
      el.querySelector('.sel-sig-val').textContent = f ? Parsers.formatValue(item.sig, Parsers.decodeSignal(item.sig, f.data)) : '--';
    });
    updateFoot();
  }

  /* ---------- plot: parse all DBC signals, draw selected ones ---------- */
  function rebuildSeries() {
    state.allSeries = state.db ? Parsers.buildSeries(state.frames, state.db.signals) : [];
  }
  function updatePlot(keepView) {
    state.activeSeries = state.allSeries.filter(function (sr) {
      var item = state.selectedSigs.get(sigKey(sr.sig.messageId, sr.name));
      return !!item && item.visible;
    }).map(function (sr) { return { name: sr.name, sig: sr.sig, points: sr.points }; });
    view.emptyText = state.frames.length
      ? '在左栏展开报文、勾选信号，曲线会显示在这里'
      : '请先导入数据，或点击「示例数据」开始';
    view.setData(state.activeSeries, keepView);
    updateCursorLabels(); updateFoot();
  }
  function updateCursorLabels() {
    var a = view.cursorA, b = view.cursorB, mode = view.cursorMode;
    $('cursorDelta').textContent = (mode === 'B' && a != null && b != null) ? Math.abs(b - a).toFixed(6) + ' s' : '--';
    $('chipA').classList.toggle('active', mode === 'A');
    $('chipB').classList.toggle('active', mode === 'B');
    updateSelectedValues(true);
  }
  function setFileChip(id, name, detail) {
    var el = $(id); if (!el) return;
    var label = id === 'chipDbc' ? '当前数据库：' : '当前数据文件：';
    var nm = el.querySelector('.fc-name');
    if (!name) {
      el.classList.add('empty'); nm.textContent = '未导入'; el.title = label + '未导入';
      return;
    }
    el.classList.remove('empty'); nm.textContent = name;
    el.title = label + name + (detail ? '（' + detail + '）' : '');
  }

  /* ---------- 已导入文件（多 DBC / 多日志，可切换与删除） ---------- */
  function refreshFileChips() {
    var db = state.dbs[state.dbIndex] || null;
    var tr = state.traces[state.traceIndex] || null;
    setFileChip('chipDbc', db ? db.name : '', db ? db.detail : '');
    setFileChip('chipTrace', tr ? tr.name : '', tr ? tr.detail : '');
  }
  function addDb(name, db) {
    var entry = {
      name: name, db: db,
      detail: db.messages.length + ' msgs / ' + db.signals.length + ' signals'
    };
    var i = state.dbs.findIndex(function (x) { return x.name === name; });
    if (i >= 0) { state.dbs[i] = entry; state.dbIndex = i; }
    else { state.dbs.push(entry); state.dbIndex = state.dbs.length - 1; }
    applyDb();
    return entry;
  }
  function applyDb() {
    if (state.live.on) stopLiveSession();
    var cur = state.dbs[state.dbIndex] || null;
    state.db = cur ? cur.db : null;
    state.selectedSigs.clear(); state.expandedMsgs.clear();
    buildMsgMap(); rebuildSeries();
    $('traceFilter').value = ''; applyFilter();
    updatePlot(false); renderSelected();
    $('statusDb').textContent = cur
      ? 'Database: ' + cur.name + ' (' + cur.detail + ')'
      : 'Database: --';
    refreshFileChips();
    if (cur) autoFitWidths();
  }
  function addTrace(name, frames, meta) {
    var entry = {
      name: name, frames: frames, meta: meta,
      detail: frames.length + ' frames · ' + String(meta.format || '').toUpperCase()
    };
    var i = state.traces.findIndex(function (x) { return x.name === name; });
    if (i >= 0) { state.traces[i] = entry; state.traceIndex = i; }
    else { state.traces.push(entry); state.traceIndex = state.traces.length - 1; }
    applyTrace();
    return entry;
  }
  function applyTrace() {
    if (state.live.on) stopLiveSession();
    var cur = state.traces[state.traceIndex] || null;
    stopPlayback(true);
    if (view) view.clearCursors();
    if (cur) setFrames(cur.frames, cur.meta);
    else {
      state.frames = []; buildFrameIndex();
      state.firstTime = state.lastTime = state.time = 0;
      rebuildSeries(); applyFilter(); updatePlot(false); renderSelected();
      $('beginInfo').textContent = 'Begin: --'; $('endInfo').textContent = 'End: --';
      $('divInfo').textContent = 'Div: --'; $('statusFrames').textContent = 'Frames: 0';
      $('statusRange').textContent = 'Range: --';
    }
    refreshFileChips();
  }
  function removeFile(kind, idx) {
    if (kind === 'db') {
      if (idx < 0 || idx >= state.dbs.length) return;
      state.dbs.splice(idx, 1);
      if (!state.dbs.length) state.dbIndex = -1;
      else if (idx < state.dbIndex) state.dbIndex--;
      else if (idx === state.dbIndex) state.dbIndex = Math.min(idx, state.dbs.length - 1);
      applyDb();
      toast('已删除数据库文件');
    } else {
      if (idx < 0 || idx >= state.traces.length) return;
      state.traces.splice(idx, 1);
      if (!state.traces.length) state.traceIndex = -1;
      else if (idx < state.traceIndex) state.traceIndex--;
      else if (idx === state.traceIndex) state.traceIndex = Math.min(idx, state.traces.length - 1);
      applyTrace();
      toast('已删除数据文件');
    }
  }
  function openFileMenu(kind, anchor) {
    var menu = $('fileMenu'), list = $('fileMenuList');
    var items = kind === 'db' ? state.dbs : state.traces;
    var active = kind === 'db' ? state.dbIndex : state.traceIndex;
    $('fileMenuTitle').textContent = kind === 'db' ? '数据库文件（DBC / SYM）' : '数据文件（ASC / TRC / LOG）';
    if (!items.length) {
      list.innerHTML = '<div class="file-menu-empty">还没有导入文件，先点右上角的导入按钮</div>';
    } else {
      list.innerHTML = items.map(function (it, i) {
        return '<div class="file-menu-item' + (i === active ? ' active' : '') + '" data-idx="' + i + '">' +
          '<span class="fm-dot">' + (i === active ? '●' : '') + '</span>' +
          '<span class="fm-name">' + escapeHtml(it.name) + '</span>' +
          '<span class="fm-meta">' + escapeHtml(it.detail || '') + '</span>' +
          '<button class="fm-del" data-del="' + i + '" title="删除该文件">×</button></div>';
      }).join('');
    }
    menu.dataset.kind = kind;
    menu.classList.remove('hidden');
    var r = anchor.getBoundingClientRect();
    var left = Math.max(6, Math.min(window.innerWidth - menu.offsetWidth - 6, r.left));
    menu.style.left = left + 'px';
    menu.style.top = (r.bottom + 4) + 'px';
  }
  function closeFileMenu() { $('fileMenu').classList.add('hidden'); }
  function toggleFileMenu(kind, anchor) {
    var m = $('fileMenu');
    if (!m.classList.contains('hidden') && m.dataset.kind === kind) { closeFileMenu(); return; }
    openFileMenu(kind, anchor);
  }

  /* ---------- replay ---------- */
  function setPlayingUI(on) {
    state.playing = on;
    $('statusPlay').textContent = on ? (state.mode === 'animate' ? 'Animating' : 'Running') : 'Stopped';
    $('statusPlay').className = on ? 'running' : '';
    $('btnStart').classList.toggle('playing', on && state.mode === 'standard');
    $('btnAnimate').classList.toggle('playing', on && state.mode === 'animate');
    updateFoot();
  }
  function syncCurrentFrame() {
    var idx = state.frames.length ? Math.max(0, lowerBoundTime(state.frames, state.time) - 1) : -1;
    if (idx === state.currentIndex) { updateSelectedValues(); return; }
    state.currentIndex = idx;
    if (state.follow && state.frames[idx]) {
      var li = state.filteredMsgs.findIndex(function (m) { return m.id === state.frames[idx].id; });
      if (li >= 0 && li !== state.selectedIndex) { state.selectedIndex = li; renderMsgList(); }
    }
    updateSelectedValues();
  }
  function tick(ts) {
    if (!state.playing) return;
    var dt = Math.max(0, ts - state.lastRaf); state.lastRaf = ts;
    if (state.mode === 'animate') {
      state.animateAcc += dt;
      var guard = 0;
      while (state.animateAcc >= state.animateMs && guard++ < 2000) {
        state.animateAcc -= state.animateMs;
        var idx = lowerBoundTime(state.frames, state.time + 1e-9);
        if (idx >= state.frames.length) { if (state.loop) idx = 0; else { stopPlayback(); return; } }
        state.time = state.frames[idx].time;
      }
    } else state.time += (dt / 1000) * state.speed;
    if (state.time > state.lastTime) {
      if (state.loop) state.time = state.firstTime + ((state.time - state.firstTime) % (state.lastTime - state.firstTime));
      else { state.time = state.lastTime; stopPlayback(); }
    }
    view.setCurrentTime(state.time); syncCurrentFrame(); updateSelectedValues();
    requestAnimationFrame(tick);
  }
  function startPlayback(mode) {
    if (state.live.on) { toast('实时总线模式下不使用回放', true); return; }
    if (!state.frames.length) { toast('请先导入日志数据', true); return; }
    state.mode = mode || 'standard';
    if (state.instant) {
      // 全部数据：不逐帧回放，直接呈现整段时间轴
      state.time = state.lastTime;
      view.setCurrentTime(state.time);
      updateSelectedValues(true);
      setPlayingUI(false);
      $('statusPlay').textContent = 'All data';
      $('statusPlay').className = 'running';
      toast('全部数据已呈现（' + state.frames.length + ' 帧，无需逐帧回放）');
      return;
    }
    if (state.time >= state.lastTime) state.time = state.firstTime;
    state.lastRaf = performance.now(); state.animateAcc = 0;
    setPlayingUI(true); requestAnimationFrame(tick);
  }
  function stopPlayback(reset) {
    setPlayingUI(false);
    if (reset) {
      state.time = state.firstTime; state.currentIndex = -1;
      view.setCurrentTime(state.time); updateSelectedValues(true);
    }
  }

  /* ---------- data ---------- */
  function buildMsgMap() {
    state.msgById = new Map();
    state.filteredMsgs = state.db ? state.db.messages.slice() : [];
    if (state.db) state.db.messages.forEach(function (m) { state.msgById.set(m.id, m); });
  }
  function buildFrameIndex() {
    state.framesById = new Map();
    state.frames.forEach(function (f) {
      var arr = state.framesById.get(f.id);
      if (!arr) { arr = []; state.framesById.set(f.id, arr); }
      arr.push(f);
    });
  }
  function applyFilter() {
    var q = $('traceFilter').value.trim().toLowerCase();
    var all = state.db ? state.db.messages : [];
    state.signalMatches = new Map();
    if (!q) state.filteredMsgs = all.slice();
    else {
      var wantId = null, hm = q.match(/^0x([0-9a-f]+)$/);
      if (hm) wantId = parseInt(hm[1], 16);
      state.filteredMsgs = all.filter(function (m) {
        var sigHits = [];
        (m.signals || []).forEach(function (s) {
          if (s.name.toLowerCase().indexOf(q) >= 0) sigHits.push(s.name);
        });
        if (sigHits.length) state.signalMatches.set(m.id, sigHits);
        return (wantId != null && m.id === wantId) ||
          hexId(m.id).toLowerCase().indexOf(q) >= 0 ||
          m.name.toLowerCase().indexOf(q) >= 0 ||
          sigHits.length > 0;
      });
    }
    if (state.sortKey) {
      var k = state.sortKey, dir = state.sortAsc ? 1 : -1;
      state.filteredMsgs.sort(function (a, b) {
        var av = k === 'id' ? a.id : a.name.toLowerCase();
        var bv = k === 'id' ? b.id : b.name.toLowerCase();
        return (av < bv ? -1 : av > bv ? 1 : 0) * dir;
      });
    }
    state.selectedIndex = -1; renderMsgList();
  }
  /* ---------- live bus (bridge/can_bridge.py over WebSocket) ---------- */
  function setLiveUI(on) {
    $('statusMode').textContent = on ? 'Live' : 'Offline';
    $('statusMode').classList.toggle('live', on);
    ['btnStart', 'btnStop', 'btnStep', 'btnAnimate', 'btnBreak'].forEach(function (id) {
      var b = $(id); if (b) b.disabled = on;
    });
    $('statusPlay').textContent = on ? 'Live' : 'Stopped';
    $('statusPlay').classList.toggle('running', on);
    var rb = document.querySelector('[data-mode="realbus"]');
    if (rb) rb.classList.toggle('active', on);
  }
  function openLiveDialog() {
    $('liveDialog').classList.remove('hidden');
    $('liveStatus').textContent = state.live.on ? '已连接（点“断开”结束）' : '未连接';
    $('liveStatus').className = 'modal-hint' + (state.live.on ? ' ok' : '');
  }
  function closeLiveDialog() { $('liveDialog').classList.add('hidden'); }

  function connectLive() {
    if (!state.db) { toast('实时模式需要先导入 DBC', true); return; }
    var url = $('liveUrl').value.trim() || 'ws://127.0.0.1:8765';
    var cfg = {
      interface: $('liveIface').value,
      channel: $('liveChannel').value.trim(),
      bitrate: parseInt($('liveBitrate').value, 10) || 500000
    };
    state.live.window = parseFloat($('liveWindow').value) || 10;
    var hint = $('liveStatus');
    hint.className = 'modal-hint'; hint.textContent = '连接中…';

    if (!state.live.link) {
      state.live.link = new LiveLink({
        onStatus: function (st) {
          if (st.state === 'open') {
            startLiveSession(st);
            hint.className = 'modal-hint ok';
            hint.textContent = '已连接：' + st.interface + (st.channel ? ' / ' + st.channel : '') +
              (st.bitrate ? ' @ ' + st.bitrate + ' bit/s' : '');
            toast('实时总线已连接：' + st.interface);
            setTimeout(closeLiveDialog, 350);   // 连上就收起对话框，方便去左栏选信号
          } else if (st.state === 'error') {
            hint.className = 'modal-hint err';
            hint.textContent = '打开总线失败：' + (st.message || '');
            toast('打开总线失败：' + (st.message || ''), true);
            stopLiveSession();
          } else if (st.state === 'closed') {
            stopLiveSession();
            hint.className = 'modal-hint';
            hint.textContent = '已断开';
          }
        },
        onFrames: liveOnFrames,
        onStats: function (s) {
          state.live.rate = s.fps || 0;
          state.live.dropped = s.dropped || 0;
          if (state.live.on) {
            $('statusFrames').textContent = 'Frames: ' + s.total + ' · ' + s.fps + '/s' +
              (s.dropped ? ' · 丢 ' + s.dropped : '');
          }
        },
        onError: function (m) { hint.className = 'modal-hint err'; hint.textContent = m; toast(m, true); },
        onClose: function () {
          if (state.live.on) stopLiveSession();
          hint.className = 'modal-hint'; hint.textContent = '未连接';
        }
      });
    }
    state.live.link.cfg = cfg;
    state.live.link.open(url);
  }

  function startLiveSession(info) {
    state.live.on = true;
    state.live.interface = info.interface || '';
    state.live.channel = info.channel || '';
    state.live.frames = [];
    state.frames = state.live.frames;
    state.framesById = new Map();
    state.time = 0; state.firstTime = 0; state.lastTime = 0;
    state.allSeries = []; state.activeSeries = [];
    view.clearCursors();
    view.setData([], false);
    view.viewStart = 0; view.viewEnd = state.live.window;
    setFileChip('chipTrace', '实时总线 (' + state.live.interface + ')', 'live · WS');
    setLiveUI(true);
    clearInterval(state.live.timer);
    state.live.timer = setInterval(liveTick, 250);
  }
  function stopLiveSession() {
    state.live.on = false;
    clearInterval(state.live.timer);
    state.live.timer = 0;
    state.live.frames = [];
    state.frames = []; state.framesById = new Map();
    state.allSeries = []; state.activeSeries = [];
    view.setData([], false);
    setLiveUI(false);
    refreshFileChips();
    $('statusFrames').textContent = 'Frames: 0';
    renderSelected();
  }
  function liveOnFrames(items) {
    if (!state.live.on || !items || !items.length) return;
    var arr = state.live.frames;
    for (var i = 0; i < items.length; i++) {
      var f = items[i];
      arr.push({
        time: f.t, channel: (f.ch || 0) + 1, id: f.id, extended: !!f.ext,
        dir: f.dir || 'Rx', dlc: f.dlc, bus: 'CAN', data: f.data
      });
    }
    if (arr.length > 200000) arr.splice(0, arr.length - 150000);   // 兜底，防止不刷新的极端情况
  }
  function liveTick() {
    if (!state.live.on) return;
    var arr = state.live.frames;
    if (!arr.length) return;
    var last = arr[arr.length - 1].time;
    var win = state.live.window || 10;
    var cutoff = last - win - 5;
    var drop = 0;
    while (drop < arr.length && arr[drop].time < cutoff) drop++;
    if (drop > 0) arr.splice(0, drop);

    state.time = last;
    state.lastTime = last;
    state.firstTime = arr[0] ? arr[0].time : last;
    buildFrameIndex();
    rebuildSeries();
    updatePlot(true);
    view.viewStart = Math.max(0, last - win);
    view.viewEnd = last + win * 0.02;
    view.clampCursors();
    view.scheduleRender();
    renderSelected();
    $('beginInfo').textContent = 'Begin: ' + view.viewStart.toFixed(3);
    $('endInfo').textContent = 'End: ' + view.viewEnd.toFixed(3);
    $('divInfo').textContent = 'Div: ' + (win / 10).toFixed(3) + ' s';
    $('statusRange').textContent = 'Window: ' + win + ' s';
  }

  function setFrames(frames, meta) {
    state.frames = frames; buildFrameIndex();
    state.firstTime = frames.length ? frames[0].time : 0;
    state.lastTime = frames.length ? frames[frames.length - 1].time : 0;
    state.time = state.firstTime; state.currentIndex = -1;
    rebuildSeries();
    $('traceFilter').value = ''; applyFilter();
    updatePlot(false); renderSelected();
    $('beginInfo').textContent = 'Begin: ' + state.firstTime.toFixed(6);
    $('endInfo').textContent = 'End: ' + state.lastTime.toFixed(6);
    $('divInfo').textContent = 'Div: ' + ((state.lastTime - state.firstTime) / 10).toFixed(3) + ' s';
    $('statusFrames').textContent = 'Frames: ' + frames.length;
    $('statusMessages').textContent = 'DBC msgs: ' + (state.db ? state.db.messages.length : 0);
    $('statusRange').textContent = 'Range: ' + state.firstTime.toFixed(2) + ' – ' + state.lastTime.toFixed(2) + ' s';
  }
  function makeDemo() {
    var dbcText = [
      'BU_: BCM', 'BO_ 291 BCM_Status: 8 BCM',
      ' SG_ SON_FuelLevel_D : 0|4@1+ (1,0) [0|3] "" BCM',
      ' SG_ VehicleSpeed : 8|16@1+ (0.1,0) [0|200] "km/h" BCM',
      ' SG_ SensorDistance : 24|16@1+ (0.01,0) [0|60] "m" BCM',
      ' SG_ AmbientTemp : 40|8@1- (1,-40) [-40|85] "degC" BCM',
      'VAL_ 291 SON_FuelLevel_D 0 "OFF" 1 "Level 1" 2 "Level 2" 3 "Level 3" ;', ''
    ].join('\n');
    var db = Parsers.parseDatabase(dbcText, 'demo.dbc'), frames = [];
    for (var t = 0; t <= 30.0001; t += 0.02) {
      var fuel = t < 5 ? 0 : t < 11 ? 1 : t < 18 ? 2 : t < 25 ? 3 : 2;
      var speed = Math.max(0, 20 + 26 * Math.sin(t / 3.1) + 9 * Math.sin(t / 0.7));
      var dist = 1.2 + 1.1 * (1 + Math.sin(t / 2.3));
      var temp = 24 + 3 * Math.sin(t / 11);
      var sv = Math.max(0, Math.min(2000, Math.round(speed * 10)));
      var dv = Math.max(0, Math.min(6000, Math.round(dist * 100)));
      var tv = Math.max(0, Math.min(255, Math.round(temp + 40)));
      frames.push({ time: Math.round(t * 1e6) / 1e6, channel: 1, id: 291, extended: false, dir: 'Rx', dlc: 8, bus: 'CAN',
        data: [fuel & 0x0f, sv & 0xff, (sv >> 8) & 0xff, dv & 0xff, (dv >> 8) & 0xff, tv, 0, 0] });
    }
    return { frames: frames, db: db, meta: { filename: 'BCMTest_demo.asc' } };
  }
  function loadDemo() {
    if (state.live.on) stopLiveSession();
    var d = makeDemo();
    addDb('demo.dbc', d.db);
    addTrace(d.meta.filename, d.frames, d.meta);
    toast('已加载示例：1 个 DBC 报文 / 1501 帧日志');
  }
  function readFile(file, cb) {
    if (!file) return;
    var r = new FileReader();
    r.onload = function () { cb(String(r.result), file.name); };
    r.onerror = function () { toast('文件读取失败', true); };
    r.readAsText(file);
  }

  /* ---------- auto width ---------- */
  function autoFitWidths() {
    if (!state.db || !state.db.messages.length) return;
    var probe = $('traceBody');
    var maxName = '', maxSig = '';
    state.db.messages.forEach(function (m) {
      if (m.name.length > maxName.length) maxName = m.name;
      (m.signals || []).forEach(function (s) { if (s.name.length > maxSig.length) maxSig = s.name; });
    });
    var ctx = document.createElement('canvas').getContext('2d');
    ctx.font = '11px ' + getComputedStyle(document.body).fontFamily;
    var nameW = ctx.measureText(maxName).width;
    var sigW = ctx.measureText(maxSig).width;
    var leftW = Math.max(240, Math.min(460, 16 + 70 + nameW + 34 + 30 + 60));
    var midW = Math.max(210, Math.min(420, sigW + 130));
    $('framePanel').style.width = leftW + 'px'; $('framePanel').style.flexBasis = leftW + 'px';
    $('selectedPanel').style.width = midW + 'px'; $('selectedPanel').style.flexBasis = midW + 'px';
    if (view) view.resize();
  }

  /* ---------- resizers ---------- */
  function setupResizer(id, panel, min, max) {
    var el = $(id);
    el.addEventListener('mousedown', function (e) {
      e.preventDefault();
      var startX = e.clientX, startW = panel.getBoundingClientRect().width;
      el.classList.add('active'); document.body.style.cursor = 'col-resize';
      var move = function (ev) {
        var w = Math.max(min, Math.min(max, startW + ev.clientX - startX));
        panel.style.width = w + 'px'; panel.style.flexBasis = w + 'px';
      };
      var up = function () {
        document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
        el.classList.remove('active'); document.body.style.cursor = '';
      };
      document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
    });
  }

  /* ---------- wiring ---------- */
  function bind() {
    $('btnLoadDbc').onclick = function () { $('fileDbc').click(); };
    $('btnLoadTrace').onclick = function () { $('fileTrace').click(); };
    $('btnDemo').onclick = loadDemo;
    $('btnStart').onclick = function () { startPlayback('standard'); };
    $('btnAnimate').onclick = function () { startPlayback('animate'); };
    $('btnStop').onclick = function () { stopPlayback(true); toast('已停止并回到起点'); };
    $('btnBreak').onclick = function () { stopPlayback(false); toast('已暂停'); };
    $('btnStep').onclick = function () {
      if (!state.frames.length) return;
      stopPlayback(false);
      var idx = lowerBoundTime(state.frames, state.time + 1e-9);
      if (idx >= state.frames.length) idx = state.frames.length - 1;
      state.time = state.frames[idx].time;
      view.setCurrentTime(state.time); syncCurrentFrame(); updateSelectedValues(true);
    };
    $('selSpeed').onchange = function () {
      if (this.value === 'all') { state.instant = true; state.speed = 1; toast('速度：全部数据（点 Start 立即呈现整段数据）'); }
      else { state.instant = false; state.speed = parseFloat(this.value); }
    };
    $('chkLoop').onchange = function () { state.loop = this.checked; };
    $('numAnimate').onchange = function () { state.animateMs = Math.max(1, parseInt(this.value, 10) || 100); };
    function setFocusMode(on) {
      document.querySelector('.graphics-panel').classList.toggle('focused', on);
      document.body.classList.toggle('focus-mode', on);
      if (!on) setDrawer(null);
      var btn = $('btnFullscreen');
      btn.classList.toggle('active', on);
      btn.querySelector('.lbl').textContent = on ? '退出全屏' : '全屏';
      requestAnimationFrame(function () { view.resize(); });
    }
    // 全屏时左侧抽屉（报文 / 信号），可增删信号
    function setDrawer(which) {
      document.body.classList.toggle('drawer-frames', which === 'frames');
      document.body.classList.toggle('drawer-signals', which === 'signals');
      if (which === 'frames') $('framePanel').classList.remove('collapsed');
      if (which === 'signals') $('selectedPanel').classList.remove('collapsed');
      $('tabFrames').classList.toggle('on', which === 'frames');
      $('tabSignals').classList.toggle('on', which === 'signals');
      if (!which) {
        $('resizer2').classList.toggle('hidden', $('selectedPanel').classList.contains('collapsed'));
      }
      updateRail();
      requestAnimationFrame(function () { view.resize(); });
    }
    $('tabFrames').onclick = function () { setDrawer(document.body.classList.contains('drawer-frames') ? null : 'frames'); };
    $('tabSignals').onclick = function () { setDrawer(document.body.classList.contains('drawer-signals') ? null : 'signals'); };
    // 折叠后共用的竖栏
    function updateRail() {
      var f = $('framePanel').classList.contains('collapsed');
      var s = $('selectedPanel').classList.contains('collapsed');
      $('railFrames').classList.toggle('hidden', !f);
      $('railSignals').classList.toggle('hidden', !s);
      $('panelRail').classList.toggle('show', f || s);
    }
    function setCollapsed(which, on) {
      var p = $(which === 'frames' ? 'framePanel' : 'selectedPanel');
      p.classList.toggle('collapsed', on);
      $(which === 'frames' ? 'resizer1' : 'resizer2').classList.toggle('hidden', on);
      updateRail();
      view.resize();
    }
    $('railFrames').onclick = function () { setCollapsed('frames', false); };
    $('railSignals').onclick = function () { setCollapsed('signals', false); };
    // 中栏折叠
    $('btnCollapseSelected').onclick = function () {
      if (document.body.classList.contains('drawer-signals')) { setDrawer(null); return; }
      setCollapsed('signals', !$('selectedPanel').classList.contains('collapsed'));
    };
    // 顶部文件 chip：打开已导入文件列表
    $('chipDbc').onclick = function () { toggleFileMenu('db', this); };
    $('chipTrace').onclick = function () { toggleFileMenu('trace', this); };
    $('fileMenuList').addEventListener('click', function (e) {
      var kind = $('fileMenu').dataset.kind;
      var del = e.target.closest('[data-del]');
      if (del) {
        e.stopPropagation();
        removeFile(kind, parseInt(del.dataset.del, 10));
        if ((kind === 'db' ? state.dbs : state.traces).length) openFileMenu(kind, $(kind === 'db' ? 'chipDbc' : 'chipTrace'));
        else closeFileMenu();
        return;
      }
      var item = e.target.closest('.file-menu-item');
      if (!item) return;
      var idx = parseInt(item.dataset.idx, 10);
      if (kind === 'db') { state.dbIndex = idx; applyDb(); }
      else { state.traceIndex = idx; applyTrace(); autoFitWidths(); }
      closeFileMenu();
    });
    document.addEventListener('mousedown', function (e) {
      var m = $('fileMenu');
      if (m.classList.contains('hidden')) return;
      if (m.contains(e.target) || e.target.id === 'chipDbc' || e.target.id === 'chipTrace') return;
      closeFileMenu();
    });
    // 图像区全屏：隐藏标题栏 / Ribbon 与两侧栏，只留图像；Esc 退出
    $('btnFullscreen').onclick = function () { setFocusMode(!document.querySelector('.graphics-panel').classList.contains('focused')); };
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && document.querySelector('.graphics-panel').classList.contains('focused')) setFocusMode(false);
    });
    $('chipA').onclick = function () { view.toggleCursorMode('A'); };
    $('chipB').onclick = function () { view.toggleCursorMode('B'); };
    $('btnFit').onclick = function () { view.zoomReset(); };   // 全域适应：时间轴 + 纵轴一起复位
    $('btnZoomSelect').onclick = function () {
      view.setToolMode(view.toolMode === 'select' ? null : 'select');
      if (view.toolMode === 'select') toast('区域放大：在图像上框选矩形，可连续框选；再点按钮退出');
    };
    $('btnFitX').onclick = function () { view.fitX(); };
    $('btnFitY').onclick = function () { view.fitY(); };
    $('btnFit2').onclick = function () { view.zoomReset(); };
    $('btnFitX2').onclick = function () { view.fitX(); };
    $('btnFitY2').onclick = function () { view.fitY(); };
    $('chkGrid').onchange = function () { view.showGrid = this.checked; view.scheduleRender(); };
    $('chkEnumAxis').onchange = function () {
      view.showEnumAxis = this.checked;
      view.relayoutRanges();
      toast(this.checked ? '纵轴显示信号含义（按 DBC 枚举定义）' : '纵轴改为纯数值刻度');
    };
    $('chkFollow').onchange = function () { state.follow = this.checked; };
    $('btnAbout').onclick = function () { toast('CANoe Like — 浏览器端 CAN 日志回放与游标分析原型'); };
    document.querySelector('[data-mode="realbus"]').onclick = openLiveDialog;
    $('liveClose').onclick = closeLiveDialog;
    $('liveDialog').addEventListener('mousedown', function (e) {
      if (e.target.id === 'liveDialog') closeLiveDialog();
    });
    $('liveConnect').onclick = connectLive;
    $('liveDisconnect').onclick = function () {
      if (state.live.link) state.live.link.stop();
      stopLiveSession();
      $('liveStatus').className = 'modal-hint';
      $('liveStatus').textContent = '已断开';
    };

    $('traceFilter').addEventListener('input', applyFilter);
    $('btnClearFilter').onclick = function () { $('traceFilter').value = ''; applyFilter(); };
    document.querySelectorAll('.sort-head').forEach(function (btn) {
      btn.onclick = function () {
        var key = btn.dataset.sort;
        if (state.sortKey === key) state.sortAsc = !state.sortAsc;
        else { state.sortKey = key; state.sortAsc = true; }
        document.querySelectorAll('.sort-head').forEach(function (b) {
          b.classList.toggle('active', b.dataset.sort === state.sortKey);
          b.querySelector('.sort-arrow').textContent = b.dataset.sort === state.sortKey ? (state.sortAsc ? '▲' : '▼') : '';
        });
        applyFilter();
      };
    });
    $('traceBody').addEventListener('click', function (e) {
      if (e.target.tagName === 'INPUT') return;
      var exp = e.target.closest('.expand-btn');
      if (exp) {
        var id = parseInt(exp.dataset.expmsg, 10);
        if (state.expandedMsgs.has(id)) state.expandedMsgs.delete(id); else state.expandedMsgs.add(id);
        renderMsgList(); return;
      }
      var row = e.target.closest('.frame-row');
      if (row) { state.selectedIndex = parseInt(row.dataset.i, 10); renderMsgList(); }
    });
    $('traceBody').addEventListener('change', function (e) {
      if (e.target.matches('input[data-pick]')) togglePick(e.target.dataset.pick);
    });
    $('selSignals').addEventListener('click', function (e) {
      var eye = e.target.closest('.eye-btn');
      if (!eye) return;
      var item = state.selectedSigs.get(eye.dataset.eye);
      if (item) { item.visible = !item.visible; renderSelected(); updatePlot(true); }
    });
    $('btnCollapseFrames').onclick = function () {
      if (document.body.classList.contains('drawer-frames')) { setDrawer(null); return; }
      setCollapsed('frames', !$('framePanel').classList.contains('collapsed'));
    };
    setupResizer('resizer1', $('framePanel'), 200, 620);
    setupResizer('resizer2', $('selectedPanel'), 190, 520);

    $('fileDbc').addEventListener('change', function (e) {
      readFile(e.target.files[0], function (text, name) {
        var db = Parsers.parseDatabase(text, name);
        if (!db.messages.length) { toast('未解析到报文定义，请检查 DBC / SYM 文件', true); return; }
        var exists = state.dbs.some(function (x) { return x.name === name; });
        if (state.live.on) stopLiveSession();
        addDb(name, db);
        toast((exists ? '已替换数据库：' : '已导入数据库：') + name +
          '（' + db.messages.length + ' 报文 / ' + db.signals.length + ' 信号）');
      });
      e.target.value = '';
    });
    $('fileTrace').addEventListener('change', function (e) {
      readFile(e.target.files[0], function (text, name) {
        var parsed = Parsers.parseTrace(text, name);
        if (!parsed.frames.length) { toast('未解析到有效报文，请检查日志格式', true); return; }
        var exists = state.traces.some(function (x) { return x.name === name; });
        if (state.live.on) stopLiveSession();
        addTrace(name, parsed.frames, parsed.meta); autoFitWidths();
        toast((exists ? '已替换数据文件：' : '已导入数据：') + name + '（' + parsed.frames.length + ' 帧）');
      });
      e.target.value = '';
    });
  }

  /* ---------- boot: empty by default ---------- */
  view = new GraphicsView($('graphics'), {
    onCursor: updateCursorLabels,
    onHover: function (t) { $('hoverInfo').textContent = t == null ? '—' : 't = ' + t.toFixed(6) + ' s'; },
    formatValue: function (sig, v) { return Parsers.formatValue(sig, v); },
    onToolMode: function (mode) {
      $('graphics').className = mode === 'select' ? 'tool-select' : '';
      $('btnZoomSelect').classList.toggle('active', mode === 'select');
    }
  });
  bind(); bindTooltips();
  renderMsgList(); renderSelected(); updatePlot(false);
  window.__cl = { state: state, get view() { return view; } };
})();
