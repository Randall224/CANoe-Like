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
    manualW: { frames: false, signals: false },   // 手动拖过宽度后，自适应不再覆盖
    sigNameW: null,                                // 信号名列宽（拖拽后固定，null = 按内容自适应）
    tipOff: new Set(),                             // 被 × 关掉的信号提示（重新勾选后恢复）
    live: { on: false, link: null, window: 10, frames: [], timer: 0, rate: 0, dropped: 0, interface: '', channel: '' },
    right: { selected: { image: true, receive: false, transmit: false }, minimized: { image: false, receive: false, transmit: false }, maximized: null, imageH: 0.55, recvW: 0.5 },
    rxSigNameW: null, txSigNameW: null,   // 展开区信号名列宽（手动拖过则固定）
    rxLimit: 2000,                        // 逐帧 Receive 最多保留行数
    tx: { rows: [], timer: 0 }
  };
  var view = null;
  var tipHide = null;        // 由 bindTooltips 注入，用于立即收起提示
  var mgrBase = null;        // 本地桥接管理器地址
  var mgrOk = false;         // 管理器是否可用（可用时由它启动/停止桥接）
  var liveDevices = null;    // /api/devices 的硬件列表
  var hwResolve = null;      // “未检测到硬件”询问框的回调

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
    selSpeed: '回放速度；选「All data」后立即呈现整段数据',
    chkLoop: '播放结束后从头循环',
    numAnimate: 'Animate：每 N 毫秒推进 N 毫秒数据（再乘速度），1~10000',
    chipA: '单游标：点击启用，再点取消',
    chipB: '双游标：测 Δt，两条可各自拖动',
    btnFit: '全域适应（时间轴 + 纵轴）',
    btnZoomSelect: '框选矩形放大，可连续框选',
    btnFitX: '时间轴适应全部数据', btnFitY: '纵轴按可视范围适应',
    btnFullscreen: '图像区全屏，Esc 退出',
    chkGrid: '显示 / 隐藏网格', chkFollow: '列表跟随当前报文',
    chkEnumAxis: '纵轴按 DBC 枚举显示含义',
    btnAbout: '关于本工具', resizer1: '拖动调整左侧宽度', resizer2: '拖动调整中间宽度',
    btnDetectDevices: '重新检测本机 CAN 硬件与可用通道',
    hwYes: '改用内置演示信号启动桥接（无需硬件）',
    hwNo: '取消本次连接，不启动桥接',
    liveConnect: '按所选接口检测硬件并启动桥接，然后连接实时数据',
    liveDisconnect: '断开实时数据并停止桥接程序',
    txAdd: '新增一行发送报文', txRemove: '删除最后一行发送报文',
    txSendOnce: '把启用的报文各发送一次（需连接 Real Bus）',
    txCycle: '按各行周期持续发送（需连接 Real Bus）',
    txStopCycle: '停止周期发送'
  };
  function bindTooltips() {
    Object.keys(TIPS).forEach(function (id) { var el = $(id); if (el) el.dataset.tip = TIPS[id]; });
    $('btnRealBus').dataset.tip = '连接实时总线（自动检测硬件并启动桥接）';
    var tip = $('tooltip'), hideTimer = 0, currentEl = null;

    function hideTip() {
      clearTimeout(hideTimer);
      tip.classList.add('hidden');
      tip.classList.remove('closable');
      tip.textContent = '';
      currentEl = null;
    }
    function placeTip(el) {
      var r = el.getBoundingClientRect(), x = r.left, y = r.bottom + 6;
      if (x + tip.offsetWidth > window.innerWidth - 8) x = window.innerWidth - tip.offsetWidth - 8;
      if (y + tip.offsetHeight > window.innerHeight - 8) y = r.top - tip.offsetHeight - 6;
      tip.style.left = Math.max(4, x) + 'px';
      tip.style.top = Math.max(4, y) + 'px';
    }
    function showTip(el) {
      var key = el.dataset.tipkey || '';
      if (key && state.tipOff.has(key)) return;      // 叉掉过就不再弹
      currentEl = el;
      tip.textContent = el.dataset.tip;
      tip.classList.toggle('closable', !!key);
      if (key) {
        var btn = document.createElement('button');
        btn.className = 'tip-x';
        btn.title = '关闭该提示（重新勾选信号后恢复）';
        btn.textContent = '×';
        btn.addEventListener('mousedown', function (ev) { ev.preventDefault(); ev.stopPropagation(); });
        btn.addEventListener('click', function (ev) {
          ev.preventDefault(); ev.stopPropagation();
          state.tipOff.add(key);
          hideTip();
        });
        tip.appendChild(btn);
      }
      tip.classList.remove('hidden');
      placeTip(el);
    }

    document.addEventListener('mouseover', function (e) {
      var el = e.target.closest && e.target.closest('[data-tip]');
      if (!el || !el.dataset.tip) return;
      clearTimeout(hideTimer);
      if (currentEl !== el) showTip(el);
    });
    document.addEventListener('mouseout', function (e) {
      var el = e.target.closest && e.target.closest('[data-tip]');
      if (!el) return;
      if (e.relatedTarget && (el.contains(e.relatedTarget) || tip.contains(e.relatedTarget))) return;
      if (el.dataset.tipkey) hideTimer = setTimeout(hideTip, 180);   // 只留一瞬间，够移过去点 ×
      else hideTip();
    });
    tip.addEventListener('mouseenter', function () { clearTimeout(hideTimer); });
    tip.addEventListener('mouseleave', hideTip);
    tipHide = hideTip;
  }

  /* ---------- left: DBC messages with expandable signals ---------- */
  function renderMsgList() {
    var body = $('traceBody'), msgs = state.filteredMsgs;
    var q = $('traceFilter').value.trim().toLowerCase();
    $('traceCount').textContent = state.db ? msgs.length + ' / ' + state.db.messages.length + ' msgs' : '0 msgs';
    if (!state.db) { body.innerHTML = '<div class="frame-empty">未加载数据库<br>请点击顶部「导入 DBC/SYM」</div>'; return; }
    if (!msgs.length) { body.innerHTML = '<div class="frame-empty">没有匹配的报文或信号</div>'; return; }
    var html = [], ctx = null, maxNameW = 0;
    msgs.forEach(function (m, i) {
      var matched = state.signalMatches.get(m.id);
      var expanded = state.expandedMsgs.has(m.id) || !!matched;
      var cls = 'frame-row' + (i === state.selectedIndex ? ' viewed' : '');
      var msgTip = hexId(m.id) + ' · ' + m.name + ' · DLC ' + m.dlc +
        (m.signals ? ' · ' + m.signals.length + ' 个信号' : '') + (m.comment ? '\n' + m.comment : '');
      html.push('<div class="' + cls + '" data-i="' + i + '" style="height:20px" data-tip="' + escapeHtml(msgTip) + '">' +
        '<button class="expand-btn" data-expmsg="' + m.id + '" title="展开 / 折叠该报文的信号">' + (expanded ? '▾' : '▸') + '</button>' +
        '<span class="idc">' + hexId(m.id) + '</span>' +
        '<span class="nm">' + highlight(m.name, q) + '</span>' +
        '<span>' + m.dlc + '</span>' +
        '<span class="sigcount">' + (m.signals ? m.signals.length : 0) + '</span></div>');
      if (expanded && m.signals) {
        var shown = matched ? m.signals.filter(function (s) { return matched.indexOf(s.name) >= 0; }) : m.signals;
        shown.forEach(function (sig) {
          var key = sigKey(m.id, sig.name), on = state.selectedSigs.has(key);
          if (!ctx) {
            ctx = document.createElement('canvas').getContext('2d');
            ctx.font = '11px ' + getComputedStyle(document.body).fontFamily;
          }
          var nw = ctx.measureText(sig.name).width;
          if (nw > maxNameW) maxNameW = nw;
          // 行内 = 信号名 + 注释；字长/起始位等只在悬停提示里
          var label = sig.name;
          var tip = sig.name + '（' + sig.length + ' bit）\n' +
            '起始位 ' + sig.startBit + ' · ' +
            (sig.byteOrder === 'little' ? 'Intel' : 'Motorola') + (sig.signed ? ' 有符号' : ' 无符号') + ' · ' +
            '因子 ' + sig.factor + ' / 偏移 ' + sig.offset + '\n' +
            '范围 ' + sig.min + ' ~ ' + sig.max + (sig.unit ? ' ' + sig.unit : '') +
            (sig.comment ? '\n注释：' + sig.comment : '');
          var tipAttr = on ? ' data-tip="' + escapeHtml(tip) + '" data-tipkey="' + escapeHtml(key) + '"' : '';
          html.push('<div class="sig-pick-row' + (on ? '' : ' off') + '">' +
            '<span></span>' +
            '<span class="sigpick"><input type="checkbox" data-pick="' + key + '"' + (on ? ' checked' : '') + '>' +
            '<span class="nm"' + tipAttr + '>' + highlight(label, q) + '</span>' +
            (sig.comment ? '<span class="sig-cmt">' + escapeHtml(sig.comment) + '</span>' : '') +
            '</span>' +
            '<span></span><span></span></div>');
        });
      }
    });
    body.innerHTML = html.join('');
    // 信号名固定成一列，注释才能对齐（按最长名字算，且不超过行宽 62%）
    if (maxNameW) {
      var maxW = sigColMaxW();
      var w = state.sigNameW != null
        ? Math.max(56, Math.min(maxW, state.sigNameW))
        : Math.round(Math.max(56, Math.min(maxNameW + 10, maxW)));
      body.style.setProperty('--sig-name-w', w + 'px');
    }
    requestAnimationFrame(positionSigSplitter);
  }
  function sigColMaxW() {
    var list = $('traceBody');
    return Math.max(56, (list ? list.clientWidth : 300) - 60);   // 右边至少留出注释的位置
  }
  function positionSigSplitter() {
    var el = $('sigColResizer'), list = $('traceBody');
    if (!el || !list) return;
    var nm = list.querySelector('.sig-pick-row .nm'), lr = list.getBoundingClientRect();
    if (!nm || lr.height < 10) { el.classList.add('hidden'); return; }
    var cr = el.parentElement.getBoundingClientRect();
    var x = Math.min(nm.getBoundingClientRect().right - cr.left, cr.width - 8);   // 不越过面板右边界

    // 每个展开块单独一段：从信号行上沿到该块最后一条信号行，不覆盖报文行
    var segs = [], runTop = null, runBottom = null, kids = list.children;
    for (var i = 0; i < kids.length; i++) {
      var k = kids[i], r = k.getBoundingClientRect();
      var isSig = k.classList && k.classList.contains('sig-pick-row');
      if (isSig && r.bottom > lr.top && r.top < lr.bottom) {
        var t = Math.max(lr.top, r.top), b = Math.min(lr.bottom, r.bottom);
        if (runTop == null) runTop = t;
        runBottom = b;
      } else if (runTop != null) {
        segs.push([runTop, runBottom]); runTop = null;
      }
    }
    if (runTop != null) segs.push([runTop, runBottom]);
    segs = segs.filter(function (sg) { return sg[1] - sg[0] >= 6; });

    el.style.left = Math.max(30, x) + 'px';
    el.style.top = (lr.top - cr.top) + 'px';
    el.style.height = Math.ceil(lr.height) + 'px';
    el.innerHTML = segs.map(function (sg) {
      return '<div class="sig-col-seg" style="top:' + (sg[0] - lr.top).toFixed(1) +
        'px;height:' + (sg[1] - sg[0]).toFixed(1) + 'px"></div>';
    }).join('');
    el.classList.toggle('hidden', !segs.length);
  }
  function scrollToListIndex(i) {
    var body = $('traceBody'), y = i * 20;
    if (y < body.scrollTop || y + 20 > body.scrollTop + body.clientHeight) {
      body.scrollTop = Math.max(0, y - body.clientHeight / 2);
    }
  }
  function togglePick(key) {
    if (tipHide) tipHide();     // 勾选状态一变，先把还挂着的提示收掉
    state.tipOff.delete(key);   // 重新勾选后，提示可以再弹
    if (state.selectedSigs.has(key)) state.selectedSigs.delete(key);
    else {
      var parts = key.split('|'), id = parseInt(parts[0], 10), name = parts.slice(1).join('|');
      var msg = state.msgById.get(id), sig = msg && msg.signals.find(function (s) { return s.name === name; });
      if (sig) state.selectedSigs.set(key, { key: key, sig: sig, msg: msg, visible: true });
    }
    updatePlot(true); renderMsgList(); renderSelected(); autoFitWidths();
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
    $('hoverInfo').textContent = 't = ' + t.toFixed(3) + ' s';
    $('selFoot').textContent = '已选 ' + state.selectedSigs.size + ' 个信号 · ' +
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
    view.hasData = state.frames.length > 0;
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
    if (state.live.on) setFileChip('chipTrace', '实时总线 (' + state.live.interface + ')', 'live · WS');
    else setFileChip('chipTrace', tr ? tr.name : '', tr ? tr.detail : '');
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
    var cur = state.dbs[state.dbIndex] || null;
    state.db = cur ? cur.db : null;
    state.selectedSigs.clear(); state.expandedMsgs.clear();
    buildMsgMap(); rebuildSeries();
    $('traceFilter').value = ''; applyFilter();
    updatePlot(!!state.live.on); renderSelected();
    renderReceive(true); renderTx(); updateTxUI();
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
    var cur = state.traces[state.traceIndex] || null;
    if (state.live.on) {
      if (!cur) { refreshFileChips(); return; }
      disconnectLive();
    }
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
    if (idx === state.currentIndex) { updateSelectedValues(); renderReceiveThrottled(); return; }
    state.currentIndex = idx;
    if (state.follow && state.frames[idx]) {
      var li = state.filteredMsgs.findIndex(function (m) { return m.id === state.frames[idx].id; });
      if (li >= 0 && li !== state.selectedIndex) { state.selectedIndex = li; renderMsgList(); }
    }
    updateSelectedValues();
    renderReceiveThrottled();
  }
  function tick(ts) {
    if (!state.playing) return;
    var dt = Math.max(0, ts - state.lastRaf); state.lastRaf = ts;
    if (state.mode === 'animate') {
      // Animate：每 animateMs 毫秒推进 animateMs × 速度 毫秒的数据（间隔 = 步长 = 刷新节拍）
      if (dt > 250) dt = 250;   // 窗口被切走/卡顿后不要一次性补一大堆
      state.animateAcc += dt;
      var stepMs = state.animateMs * (state.speed || 1);
      var guard = 0;
      while (state.animateAcc >= state.animateMs && guard++ < 4000) {
        state.animateAcc -= state.animateMs;
        state.time += stepMs / 1000;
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
      renderReceive();
      setPlayingUI(false);
      $('statusPlay').textContent = 'All data';
      $('statusPlay').className = 'running';
      toast('All data 已呈现（' + state.frames.length + ' 帧，无需逐帧回放）');
      return;
    }
    if (state.time >= state.lastTime) state.time = state.firstTime;
    state.lastRaf = performance.now(); state.animateAcc = 0;
    if (state.mode === 'animate') {
      toast('Animate：每 ' + state.animateMs + ' ms 前进 ' + (state.animateMs * (state.speed || 1)) + ' ms 数据');
    }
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
    var rb = $('btnRealBus');
    if (rb) rb.classList.toggle('active', on);
  }
  function managerBase() {
    if (!mgrBase) {
      mgrBase = (location.protocol === 'http:' || location.protocol === 'https:')
        ? location.origin : 'http://127.0.0.1:8766';
    }
    return mgrBase;
  }
  function api(path, opts, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () {
        if (!settled) { settled = true; reject(new Error('请求超时')); }
      }, timeoutMs || 3000);
      fetch(managerBase() + path, opts || {}).then(function (r) {
        return r.json().then(function (j) { return { status: r.status, ok: r.ok, data: j }; });
      }).then(function (res) {
        if (!settled) { settled = true; clearTimeout(timer); resolve(res); }
      }).catch(function (e) {
        if (!settled) { settled = true; clearTimeout(timer); reject(e); }
      });
    });
  }

  function openLiveDialog() {
    $('liveDialog').classList.remove('hidden');
    $('liveStatus').textContent = state.live.on ? '已连接（点“断开”结束）' : '未连接';
    $('liveStatus').className = 'modal-hint' + (state.live.on ? ' ok' : '');
    $('hwConfirm').classList.add('hidden');
    probeManager();
  }
  function closeLiveDialog() {
    $('liveDialog').classList.add('hidden');
    if (hwResolve) answerDemo(false);
  }

  function probeManager() {
    mgrOk = false;
    var hint = $('managerHint');
    hint.className = 'modal-hint'; hint.textContent = '正在检测桥接管理器…';
    $('btnDetectDevices').classList.add('hidden');
    $('liveUrlRow').classList.remove('hidden');
    api('/api/ping', {}, 1200).then(function (res) {
      if (!res.ok || !res.data.ok) throw new Error('管理器不可用');
      mgrOk = true;
      hint.className = 'modal-hint ok';
      hint.textContent = '桥接管理器已就绪：选接口 → 自动检测 → 自动启动桥接';
      $('btnDetectDevices').classList.remove('hidden');
      $('liveUrlRow').classList.add('hidden');
      return detectLiveDevices();
    }).catch(function () {
      mgrOk = false;
      hint.className = 'modal-hint err';
      hint.textContent = '未检测到桥接管理器：双击 start_realtime.bat，或手动启动 bridge/can_bridge.py 后直接连接';
    });
  }

  function deviceById(id) {
    if (!liveDevices) return null;
    for (var i = 0; i < liveDevices.length; i++) {
      if (liveDevices[i].id === id) return liveDevices[i];
    }
    return null;
  }
  function updateDeviceHint() {
    if (!liveDevices) return;
    var d = deviceById($('liveIface').value);
    var dl = $('liveChannelList');
    dl.innerHTML = '';
    ((d && d.channels) || []).forEach(function (ch) {
      var o = document.createElement('option'); o.value = ch; dl.appendChild(o);
    });
    if (!d) return;
    var hint = $('managerHint');
    if (d.id === 'demo') {
      hint.className = 'modal-hint ok';
      hint.textContent = d.connected
        ? '当前已连接演示信号（demo）'
        : '演示信号：无需硬件，点“连接”即可启动 demo 桥接';
      $('liveChannel').value = '';
    } else if (d.connected) {
      hint.className = 'modal-hint ok';
      hint.textContent = '当前已连接 ' + d.label + (d.channels.length ? '：' + d.channels.join(' / ') : '');
      if (d.channels.length && d.channels.indexOf($('liveChannel').value.trim()) < 0) {
        $('liveChannel').value = d.channels[0] || '';
      }
    } else if (d.available) {
      hint.className = 'modal-hint ok';
      hint.textContent = '已检测到 ' + d.label + '：' + d.channels.join(' / ');
      if (d.channels.indexOf($('liveChannel').value.trim()) < 0) {
        $('liveChannel').value = d.channels[0] || '';
      }
    } else {
      hint.className = 'modal-hint err';
      hint.textContent = '未检测到 ' + d.label + '：' + (d.reason || '无可用设备');
    }
  }
  function detectLiveDevices() {
    if (!mgrOk) return Promise.resolve(false);
    var hint = $('managerHint');
    hint.className = 'modal-hint'; hint.textContent = '正在检测硬件…';
    var bitrate = parseInt($('liveBitrate').value, 10) || 500000;
    return api('/api/devices?bitrate=' + bitrate, {}, 15000).then(function (res) {
      if (!res.ok || !res.data.ok) throw new Error(res.data.error || '检测失败');
      liveDevices = res.data.devices || [];
      var sel = $('liveIface'), keep = sel.value, connectedId = '';
      sel.innerHTML = '';
      liveDevices.forEach(function (d) {
        if (d.connected) connectedId = d.id;
        var opt = document.createElement('option');
        opt.value = d.id;
        var suffix = '';
        if (d.connected) suffix = ' ✓（已连接）';
        else if (d.id !== 'demo') {
          if (d.available) suffix = ' ✓';
          else if (d.reason && d.reason.indexOf('检测到通道但无法打开') === 0) suffix = '（被占用/无法打开）';
          else suffix = '（未检测到）';
        }
        opt.textContent = d.label + suffix;
        sel.appendChild(opt);
      });
      if (connectedId) sel.value = connectedId;
      else if (keep) sel.value = keep;
      updateDeviceHint();
      return true;
    }).catch(function (e) {
      hint.className = 'modal-hint err';
      hint.textContent = '硬件检测失败：' + (e.message || e);
      return false;
    });
  }

  function askDemo(label) {
    return new Promise(function (resolve) {
      hwResolve = resolve;
      $('hwConfirmText').textContent = '本机没有检测到 ' + label + ' 硬件，是否改用演示信号（demo）？';
      $('hwConfirm').classList.remove('hidden');
    });
  }
  function answerDemo(yes) {
    $('hwConfirm').classList.add('hidden');
    var r = hwResolve; hwResolve = null;
    if (r) r(!!yes);
  }

  function openLiveLink(url, cfg, hint) {
    if (!state.live.link) {
      state.live.link = new LiveLink({
        onStatus: function (st) {
          if (st.state === 'open') {
            startLiveSession(st);
            hint.className = 'modal-hint ok';
            hint.textContent = '已连接：' + st.interface +
              (st.channel ? ' / ' + st.channel : '') +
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

  function connectLive() {
    var cfg = {
      interface: $('liveIface').value,
      channel: $('liveChannel').value.trim(),
      bitrate: parseInt($('liveBitrate').value, 10) || 500000
    };
    state.live.window = parseFloat($('liveWindow').value) || 10;
    var hint = $('liveStatus');
    hint.className = 'modal-hint'; hint.textContent = '连接中…';
    var url = $('liveUrl').value.trim() || 'ws://127.0.0.1:8765';

    var chain = Promise.resolve();
    if (mgrOk) {
      if (cfg.interface !== 'demo') {
        chain = chain.then(function () {
          hint.textContent = '正在确认硬件…';
          return detectLiveDevices();
        }).then(function () {
          var d = deviceById(cfg.interface);
          if (d && d.available) return true;
          return askDemo(d ? d.label : cfg.interface).then(function (yes) {
            if (!yes) {
              hint.className = 'modal-hint';
              hint.textContent = '已取消：本机没有硬件连接，可改用演示信号（demo）';
              return false;
            }
            cfg.interface = 'demo'; cfg.channel = '';
            $('liveIface').value = 'demo'; $('liveChannel').value = '';
            return true;
          });
        });
      }
      chain = chain.then(function (proceed) {
        if (proceed === false) return false;
        if (state.live.link) state.live.link.close();
        hint.textContent = '正在启动桥接程序…';
        return api('/api/bridge/start', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cfg)
        }, 10000).then(function (res) {
          if (!res.ok || !res.data.ok) throw new Error(res.data.error || ('HTTP ' + res.status));
          url = res.data.bridge.url || url;
          return true;
        });
      });
    }
    chain.then(function (proceed) {
      if (proceed === false) return;
      openLiveLink(url, cfg, hint);
    }).catch(function (e) {
      hint.className = 'modal-hint err';
      hint.textContent = '启动/连接失败：' + (e.message || e);
      toast('启动/连接失败：' + (e.message || e), true);
    });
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
    if (!state.db && !rightVisible('receive') && !rightVisible('transmit')) {
      state.right.selected.receive = true;
      state.right.minimized.receive = false;
      applyRightLayout();
    }
    updateTxUI(); renderReceive();
    clearInterval(state.live.timer);
    state.live.timer = setInterval(liveTick, 250);
  }
  function disconnectLive() {
    if (mgrOk) api('/api/bridge/stop', { method: 'POST' }, 3000).catch(function () {});
    if (state.live.link) {
      state.live.link.stop();
      state.live.link.close();
    }
    stopLiveSession();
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
    updateTxUI();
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
    if (drop > 0) {
      arr.splice(0, drop);
      rxScanIndex = Math.max(0, rxScanIndex - drop);
      rxChronEnd = Math.max(0, rxChronEnd - drop);
    }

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
    renderReceive();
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
      'VAL_ 291 SON_FuelLevel_D 0 "OFF" 1 "Level 1" 2 "Level 2" 3 "Level 3" ;',
      'CM_ BO_ 291 "车身状态帧（示例）";',
      'CM_ SG_ 291 VehicleSpeed "车速（滤波后）";',
      'CM_ SG_ 291 SensorDistance "障碍物距离";', ''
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
    if (state.live.on) disconnectLive();
    var d = makeDemo();
    addDb('demo.dbc', d.db);
    addTrace(d.meta.filename, d.frames, d.meta);
    toast('已加载示例：1 个 DBC 报文 / 1501 帧日志');
  }
  function readFile(file, cb) {
    if (!file) return;
    var r = new FileReader();
    r.onload = function () {
      var buf = r.result, text = '';
      // DBC 常见 GBK 编码：先按 UTF-8 严格解码，失败再用 GBK
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      } catch (e) {
        try { text = new TextDecoder('gbk').decode(buf); }
        catch (e2) { text = new TextDecoder('utf-8').decode(buf); }
      }
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
      cb(text, file.name);
    };
    r.onerror = function () { toast('文件读取失败', true); };
    r.readAsArrayBuffer(file);
  }

  /* ---------- auto width（导入后自适应；手动拖过的栏不再覆盖） ---------- */
  function setPanelW(id, w) {
    var el = $(id); if (!el) return;
    el.style.width = w + 'px'; el.style.flexBasis = w + 'px';
  }
  function autoFitWidths() {
    if (!state.db || !state.db.messages.length) return;
    var ctx = document.createElement('canvas').getContext('2d');
    ctx.font = '11px ' + getComputedStyle(document.body).fontFamily;

    // 左栏：按最长的报文名 / 信号名
    if (!state.manualW.frames) {
      var maxName = '', maxSig = '';
      state.db.messages.forEach(function (m) {
        if (m.name.length > maxName.length) maxName = m.name;
        (m.signals || []).forEach(function (s) { if (s.name.length > maxSig.length) maxSig = s.name; });
      });
      var nameW = ctx.measureText(maxName).width;
      setPanelW('framePanel', Math.max(240, Math.min(460, 16 + 70 + nameW + 34 + 30 + 60)));
    }

    // 中栏：按已选信号的名字与来源行
    if (!state.manualW.signals && state.selectedSigs.size) {
      var wSig = 0, wSrc = 0;
      state.selectedSigs.forEach(function (item) {
        wSig = Math.max(wSig, ctx.measureText(item.sig.name).width);
        wSrc = Math.max(wSrc, ctx.measureText('来自 ' + hexId(item.msg.id) + ' · ' + item.msg.name).width);
      });
      setPanelW('selectedPanel', Math.max(236, Math.min(460, Math.max(wSig + 92, wSrc + 40))));
    }
    if (view) view.resize();
  }

  /* ---------- resizers ---------- */
  function setupResizer(id, panel, min, max, key) {
    var el = $(id);
    el.addEventListener('mousedown', function (e) {
      e.preventDefault();
      if (key) state.manualW[key] = true;   // 手动优先，后面不再自适应这一栏
      var startX = e.clientX, startW = panel.getBoundingClientRect().width;
      el.classList.add('active'); document.body.style.cursor = 'col-resize';
      var move = function (ev) {
        var w = Math.max(min, Math.min(max, startW + ev.clientX - startX));
        panel.style.width = w + 'px'; panel.style.flexBasis = w + 'px';
        if (typeof positionSigSplitter === 'function') positionSigSplitter();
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
      if (this.value === 'all') { state.instant = true; state.speed = 1; toast('速度：All data（点 Start 立即呈现整段数据）'); }
      else { state.instant = false; state.speed = parseFloat(this.value); }
    };
    $('chkLoop').onchange = function () { state.loop = this.checked; };
    function readAnimateMs(el) {
      var v = parseInt(el.value, 10);
      if (!isFinite(v) || v < 1) v = 1;
      if (v > 10000) v = 10000;
      state.animateMs = v;
    }
    $('numAnimate').oninput = function () { readAnimateMs(this); };   // 边打边生效，不用等失焦
    $('numAnimate').onchange = function () { readAnimateMs(this); if (String(state.animateMs) !== this.value) this.value = state.animateMs; };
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
    function applyEnumAxis(on, quiet) {
      view.showEnumAxis = on;
      $('chkEnumAxis').checked = on;
      $('chkEnumAxis2').checked = on;
      view.relayoutRanges();
      if (!quiet) toast(on ? '纵轴显示信号含义（按 DBC 枚举定义）' : '纵轴改为纯数值刻度');
    }
    $('chkEnumAxis').onchange = function () { applyEnumAxis(this.checked); };
    $('chkEnumAxis2').onchange = function () { applyEnumAxis(this.checked); };
    $('chkFollow').onchange = function () { state.follow = this.checked; };
    $('btnAbout').onclick = function () { toast('CANoe Like — 浏览器端 CAN 日志回放与游标分析原型'); };
    $('btnRealBus').onclick = openLiveDialog;
    $('liveClose').onclick = closeLiveDialog;
    $('liveDialog').addEventListener('mousedown', function (e) {
      if (e.target.id === 'liveDialog') closeLiveDialog();
    });
    $('liveConnect').onclick = connectLive;
    $('btnDetectDevices').onclick = function () { detectLiveDevices(); };
    $('hwYes').onclick = function () { answerDemo(true); };
    $('hwNo').onclick = function () { answerDemo(false); };
    $('liveIface').onchange = updateDeviceHint;
    $('liveBitrate').onchange = function () { if (mgrOk) detectLiveDevices(); };
    window.addEventListener('beforeunload', function () {
      if (mgrOk && state.live.on) {
        try { navigator.sendBeacon(managerBase() + '/api/bridge/stop', ''); } catch (e) {}
      }
    });
    $('liveDisconnect').onclick = function () {
      disconnectLive();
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
    (function () {
      var el = $('sigColResizer'), list = $('traceBody');
      el.addEventListener('mousedown', function (e) {
        e.preventDefault();
        var startX = e.clientX;
        var cur = parseFloat(getComputedStyle(list).getPropertyValue('--sig-name-w')) || 118;
        var seg = e.target.closest('.sig-col-seg');
        if (seg) seg.classList.add('active');
        document.body.style.cursor = 'col-resize';
        var move = function (ev) {
          var w = Math.max(56, Math.min(sigColMaxW(), cur + ev.clientX - startX));
          state.sigNameW = Math.round(w);
          list.style.setProperty('--sig-name-w', state.sigNameW + 'px');
          positionSigSplitter();
        };
        var up = function () {
          document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
          var s2 = document.querySelector('.sig-col-seg.active');
          if (s2) s2.classList.remove('active');
          document.body.style.cursor = '';
        };
        document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
      });
      el.addEventListener('dblclick', function () {
        state.sigNameW = null;
        renderMsgList();
      });
      list.addEventListener('scroll', positionSigSplitter);   // 滚动时跟着信号行重新定位
    })();
    setupResizer('resizer1', $('framePanel'), 200, 620, 'frames');
    setupResizer('resizer2', $('selectedPanel'), 190, 520, 'signals');

    $('fileDbc').addEventListener('change', function (e) {
      readFile(e.target.files[0], function (text, name) {
        var db = Parsers.parseDatabase(text, name);
        if (!db.messages.length) { toast('未解析到报文定义，请检查 DBC / SYM 文件', true); return; }
        var exists = state.dbs.some(function (x) { return x.name === name; });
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
        if (state.live.on) disconnectLive();
        addTrace(name, parsed.frames, parsed.meta); autoFitWidths();
        toast((exists ? '已替换数据文件：' : '已导入数据：') + name + '（' + parsed.frames.length + ' 帧）');
      });
      e.target.value = '';
    });
  }

  /* ---------- right side: Image / Receive / Transmit ---------- */
  var rxIds = new WeakMap(), rxFrameById = new Map(), rxNextId = 1, rxExpanded = new Set(), rxLastRender = 0;
  var rxOverwrite = false, rxIdExpanded = new Set();
  var rxSource = null, rxLatest = new Map(), rxOrder = [], rxScanIndex = 0;
  var rxChronEnd = 0, rxChronSource = null;
  function clampNum(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function rightCell(id) {
    return id === 'image' ? $('viewImage') : id === 'receive' ? $('viewReceive') : $('viewTransmit');
  }
  function rightVisible(id) {
    var R = state.right;
    return R.selected[id] && !R.minimized[id] && (!R.maximized || R.maximized === id);
  }
  function applyRightLayout() {
    var R = state.right, max = R.maximized;
    var vis = {
      image: rightVisible('image'),
      receive: rightVisible('receive'),
      transmit: rightVisible('transmit')
    };
    ['image', 'receive', 'transmit'].forEach(function (id) {
      var cell = rightCell(id);
      cell.classList.remove('hidden');
      cell.style.flex = '';
      cell.style.flexBasis = '';
    });
    if (max) {
      ['image', 'receive', 'transmit'].forEach(function (id) {
        if (id !== max) rightCell(id).classList.add('hidden');
      });
      rightCell(max).style.flex = '1';
      $('viewRow').classList.toggle('hidden', max === 'image');
      $('rightSplitH').classList.add('hidden');
      $('rightSplitV').classList.add('hidden');
    } else {
      rightCell('image').classList.toggle('hidden', !vis.image);
      rightCell('receive').classList.toggle('hidden', !vis.receive);
      rightCell('transmit').classList.toggle('hidden', !vis.transmit);
      var hasBottom = vis.receive || vis.transmit;
      $('viewRow').classList.toggle('hidden', !hasBottom);
      $('rightSplitH').classList.toggle('hidden', !(vis.image && hasBottom));
      $('rightSplitV').classList.toggle('hidden', !(vis.receive && vis.transmit));
      if (vis.image) {
        rightCell('image').style.flexBasis = (vis.receive || vis.transmit)
          ? (R.imageH * 100).toFixed(2) + '%' : '';
        if (!hasBottom) rightCell('image').style.flex = '1';
      }
      if (vis.receive && vis.transmit) {
        rightCell('receive').style.flexBasis = (R.recvW * 100).toFixed(2) + '%';
        rightCell('transmit').style.flex = '1';
      } else if (vis.receive || vis.transmit) {
        rightCell(vis.receive ? 'receive' : 'transmit').style.flex = '1';
      }
    }

    var anyMinimized = false;
    ['image', 'receive', 'transmit'].forEach(function (id) {
      var inRail = R.selected[id] && R.minimized[id];
      anyMinimized = anyMinimized || inRail;
      var btn = document.querySelector('[data-view-restore="' + id + '"]');
      if (btn) btn.classList.toggle('hidden', !inRail);
      var sw = document.querySelector('.view-switch[data-view="' + id + '"]');
      if (sw) {
        sw.classList.toggle('active', R.selected[id]);
        sw.classList.toggle('minimized', inRail);
      }
    });
    $('rightRail').classList.toggle('hidden', !anyMinimized);
    if (view) requestAnimationFrame(function () { view.resize(); });
  }
  function visibleRightCount() {
    var n = 0;
    ['image', 'receive', 'transmit'].forEach(function (id) { if (rightVisible(id)) n++; });
    return n;
  }
  function toggleRightView(id) {
    var R = state.right;
    if (R.maximized) {
      R.maximized = null;
      R.selected[id] = true;
      R.minimized[id] = false;
    } else if (!R.selected[id]) {
      R.selected[id] = true;
      R.minimized[id] = false;
    } else if (R.minimized[id]) {
      // 最小化仍然算“选中”，再点一次 View 按钮就是取消选中，连边栏一起消失
      R.selected[id] = false;
      R.minimized[id] = false;
    } else {
      R.selected[id] = false;
      R.minimized[id] = false;
    }
    applyRightLayout();
    if (id === 'receive') renderReceive();
  }
  function bindRightLayout() {
    document.querySelectorAll('.view-switch').forEach(function (btn) {
      btn.onclick = function () { toggleRightView(btn.dataset.view); };
    });
    document.querySelectorAll('[data-view-max]').forEach(function (btn) {
      btn.onclick = function () {
        var id = btn.dataset.viewMax, R = state.right;
        R.selected[id] = true; R.minimized[id] = false;
        R.maximized = R.maximized === id ? null : id;
        applyRightLayout();
        if (id === 'receive') renderReceive();
      };
    });
    document.querySelectorAll('[data-view-min]').forEach(function (btn) {
      btn.onclick = function () {
        var id = btn.dataset.viewMin, R = state.right;
        R.selected[id] = true;
        R.minimized[id] = true;
        if (R.maximized === id) R.maximized = null;
        applyRightLayout();
      };
    });
    document.querySelectorAll('[data-view-restore]').forEach(function (btn) {
      btn.onclick = function () {
        var id = btn.dataset.viewRestore;
        state.right.selected[id] = true;
        state.right.minimized[id] = false;
        state.right.maximized = null;
        applyRightLayout();
        if (id === 'receive') renderReceive();
      };
    });
    function bindSplit(el, kind) {
      el.addEventListener('mousedown', function (e) {
        e.preventDefault(); el.classList.add('active');
        function move(ev) {
          if (kind === 'h') {
            var r = $('rightViews').getBoundingClientRect();
            state.right.imageH = clampNum((ev.clientY - r.top) / Math.max(1, r.height), 0.15, 0.85);
            rightCell('image').style.flexBasis = (state.right.imageH * 100).toFixed(2) + '%';
          } else {
            var r2 = $('viewRow').getBoundingClientRect();
            state.right.recvW = clampNum((ev.clientX - r2.left) / Math.max(1, r2.width), 0.15, 0.85);
            rightCell('receive').style.flexBasis = (state.right.recvW * 100).toFixed(2) + '%';
          }
          if (view) view.resize();
        }
        function up() {
          el.classList.remove('active');
          document.removeEventListener('mousemove', move);
          document.removeEventListener('mouseup', up);
        }
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', up);
      });
      el.addEventListener('dblclick', function () {
        if (kind === 'h') { state.right.imageH = 0.55; applyRightLayout(); }
        else { state.right.recvW = 0.5; applyRightLayout(); }
      });
    }
    bindSplit($('rightSplitH'), 'h');
    bindSplit($('rightSplitV'), 'v');
  }

  function frameRid(f) {
    if (!rxIds.has(f)) {
      var id = rxNextId++;
      rxIds.set(f, id);
      rxFrameById.set(id, f);
    }
    return rxIds.get(f);
  }
  function rxSigsHtml(frame, sigs) {
    return sigs.map(function (sig) {
      var v = Parsers.decodeSignal(sig, frame.data);
      return '<div class="rx-sig"><span class="rx-sig-name">' + escapeHtml(sig.name) +
        '</span><span class="rx-sig-val">' + escapeHtml(Parsers.formatValue(sig, v)) + '</span></div>';
    }).join('') +
      '<div class="sig-split" data-sig-split="rx" title="拖动调整信号名列宽（双击恢复自适应）"></div>';
  }
  function rxRowHtml(f) {
    var msg = state.msgById.get(f.id), sigs = msg ? msg.signals : [];
    var rid = frameRid(f), open = rxExpanded.has(rid) && sigs.length > 0;
    var html = '<div class="rx-row" data-rid="' + rid + '">' +
      '<div class="rx-main"><span class="rx-toggle' + (sigs.length ? '' : ' empty') + '">' +
      (sigs.length ? (open ? '−' : '+') : '') + '</span>' +
      '<span class="rx-time">' + f.time.toFixed(3) + '</span>' +
      '<span class="rx-id">' + hexId(f.id) + '</span>' +
      '<span class="rx-name">' + escapeHtml(msg ? msg.name : '') + '</span>' +
      '<span class="rx-data">' + txBytesText(f.data || []) + '</span></div>';
    if (open) html += '<div class="rx-sigs">' + rxSigsHtml(f, sigs) + '</div>';
    return html + '</div>';
  }
  function rxFrameEnd() {
    var all = state.frames || [];
    if (state.live.on) return all.length;
    var end = lowerBoundTime(all, state.time + 1e-9);
    return end < 0 ? 0 : end;
  }
  function renderReceive(force) {
    var list = $('rxList');
    if (!list) return;
    // 逐帧模式下鼠标在列表里时暂停自动重建，否则刚点的 + 会被新帧顶掉；
    // 覆盖模式是原地更新，不影响点击，所以照常刷新。
    if (!force && !rxOverwrite && list.matches(':hover')) return;
    var all = state.frames || [], end = rxFrameEnd();
    if (rxOverwrite) renderReceiveOverwrite(list, all, end);
    else renderReceiveFrames(list, all, end);
    applySigNameWidth('rx');
  }

  function renderReceiveFrames(list, all, end) {
    var rebuild = list.dataset.mode !== 'frame' || all !== rxChronSource ||
      end < rxChronEnd || list.querySelector('.rx-empty');
    if (rebuild) {
      list.innerHTML = '';
      list.dataset.mode = 'frame';
      rxChronSource = all;
      var start = Math.max(0, end - state.rxLimit);
      var html = [];
      for (var i = start; i < end; i++) html.push(rxRowHtml(all[i]));
      if (html.length) list.innerHTML = html.join('');
      rxChronEnd = end;
    } else if (end > rxChronEnd) {
      // 增量追加新帧，不必每次重建整张列表
      var frag = document.createDocumentFragment();
      var tmp = document.createElement('div');
      for (var k = rxChronEnd; k < end; k++) {
        tmp.innerHTML = rxRowHtml(all[k]);
        while (tmp.firstChild) frag.appendChild(tmp.firstChild);
      }
      list.appendChild(frag);
      rxChronEnd = end;
      while (list.children.length > state.rxLimit) list.removeChild(list.firstChild);
    }
    var shown = list.children.length;
    $('rxMeta').textContent = shown + ' / ' + end + ' frames';
    if (!shown) {
      list.innerHTML = '<div class="rx-empty">暂无接收帧<br>导入日志后播放，或连接 Real Bus</div>';
    } else if ($('rxFollow').checked) {
      list.scrollTop = list.scrollHeight;
    }
  }

  function renderReceiveOverwrite(list, all, end) {
    if (list.dataset.mode !== 'id') { list.innerHTML = ''; list.dataset.mode = 'id'; }
    if (all !== rxSource || end < rxScanIndex) {
      rxSource = all; rxLatest.clear(); rxOrder = []; rxScanIndex = 0;
      list.innerHTML = '';
    }
    // 只增量扫描新到的帧，覆盖模式下每个 ID 始终只保留最新一帧
    for (var i = rxScanIndex; i < end; i++) {
      var f = all[i], id = f.id;
      if (!rxLatest.has(id)) rxOrder.push(id);
      rxLatest.set(id, f);
    }
    rxScanIndex = end;
    $('rxMeta').textContent = rxOrder.length + ' IDs / ' + end + ' frames';
    if (!rxOrder.length) {
      list.innerHTML = '<div class="rx-empty">暂无接收帧<br>导入日志后播放，或连接 Real Bus</div>';
      return;
    }
    var empty = list.querySelector('.rx-empty');
    if (empty) empty.remove();
    rxOrder.forEach(function (id) {
      var f = rxLatest.get(id), msg = state.msgById.get(id), sigs = msg ? msg.signals : [];
      var row = list.querySelector('.rx-row[data-rx-id="' + id + '"]');
      if (!row) {
        row = document.createElement('div');
        row.className = 'rx-row';
        row.dataset.rxId = id;
        row.innerHTML = '<div class="rx-main"><span class="rx-toggle"></span><span class="rx-time"></span>' +
          '<span class="rx-id">' + hexId(id) + '</span><span class="rx-name"></span><span class="rx-data"></span></div>';
        list.appendChild(row);
      }
      var parts = row.querySelector('.rx-main').children;
      var open = rxIdExpanded.has(id) && sigs.length > 0;
      parts[0].className = 'rx-toggle' + (sigs.length ? '' : ' empty');
      parts[0].textContent = sigs.length ? (open ? '−' : '+') : '';
      parts[1].textContent = f.time.toFixed(3);
      parts[3].textContent = msg ? msg.name : '';
      parts[4].textContent = txBytesText(f.data || []);
      var panel = row.querySelector('.rx-sigs');
      if (open && !panel) {
        panel = document.createElement('div');
        panel.className = 'rx-sigs';
        panel.innerHTML = sigs.map(function (sig) {
          return '<div class="rx-sig"><span class="rx-sig-name">' + escapeHtml(sig.name) +
            '</span><span class="rx-sig-val"></span></div>';
        }).join('');
        row.appendChild(panel);
      } else if (!open && panel) {
        panel.remove();
      }
      if (panel) {
        var vals = panel.querySelectorAll('.rx-sig-val');
        for (var k = 0; k < sigs.length; k++) {
          vals[k].textContent = Parsers.formatValue(sigs[k], Parsers.decodeSignal(sigs[k], f.data));
        }
      }
    });
    if ($('rxFollow').checked) list.scrollTop = list.scrollHeight;
  }

  function renderReceiveThrottled() {
    var now = performance.now();
    if (now - rxLastRender < 120) return;
    rxLastRender = now;
    renderReceive();
  }

  function txParseId(text) {
    var t = String(text || '').trim().toLowerCase();
    if (t.indexOf('0x') === 0) return parseInt(t.slice(2), 16);
    return parseInt(t, 10);
  }
  function txParseData(text) {
    return String(text || '').trim().split(/[\s,]+/).filter(Boolean)
      .map(function (x) { var v = parseInt(x, 16); return isFinite(v) ? (v & 255) : 0; }).slice(0, 8);
  }
  function txFrame(row) {
    var id = txParseId(row.idText), data = txParseData(row.dataText);
    return { id: isFinite(id) ? id : 0, ext: id > 0x7FF, data: data, channel: 0 };
  }
  function updateTxUI() {
    var on = !!state.live.on;
    $('txHint').textContent = on ? '已连接 Real Bus：可发送到总线' : '未连接 Real Bus：发送已禁用';
    $('txHint').style.color = on ? 'var(--green)' : '#999';
    ['txSendOnce', 'txCycle'].forEach(function (id) { $(id).disabled = !on; });
    if (!on && state.tx.timer) { clearInterval(state.tx.timer); state.tx.timer = 0; }
  }
  var txNextRid = 1, txExpanded = new Set();
  function txEnsureRid(row) { if (!row.rid) row.rid = txNextRid++; return row.rid; }
  function txRowByRid(rid) {
    for (var i = 0; i < state.tx.rows.length; i++) {
      if (state.tx.rows[i].rid === rid) return state.tx.rows[i];
    }
    return null;
  }
  function txBytesText(data) {
    return data.map(function (b) { return ('0' + (b & 255).toString(16).toUpperCase()).slice(-2); }).join(' ');
  }
  function txSigInputHtml(sig, value) {
    var name = escapeHtml(sig.name);
    if (sig.enum) {
      var keys = Object.keys(sig.enum), sel = Math.round(value);
      return '<select class="tx-sig-input" data-sig="' + name + '" title="按信号名赋值">' +
        keys.map(function (k) {
          return '<option value="' + k + '"' + (Number(k) === sel ? ' selected' : '') + '>' +
            escapeHtml(sig.enum[k]) + ' (' + k + ')</option>';
        }).join('') + '</select>';
    }
    var v = isFinite(value) ? Number(value.toFixed(4)) : 0;
    return '<input type="number" step="any" class="tx-sig-input" data-sig="' + name +
      '" value="' + v + '" title="按信号名赋值' + (sig.unit ? '（' + escapeHtml(sig.unit) + '）' : '') + '">';
  }
  function renderTx() {
    var list = $('txList'), rows = state.tx.rows;
    $('txMeta').textContent = rows.length + ' messages';
    if (!rows.length) {
      list.innerHTML = '<div class="tx-empty">还没有发送报文。<br>点「添加」新建一行，填 ID / Data / 周期；ID 在 DBC 中时可展开按信号名赋值。</div>';
      applySigNameWidth('tx');
      return;
    }
    list.innerHTML = rows.map(function (row, i) {
      var rid = txEnsureRid(row), msg = state.msgById.get(txParseId(row.idText));
      var sigs = msg ? msg.signals : [], open = txExpanded.has(rid) && sigs.length > 0;
      var data = txParseData(row.dataText);
      while (data.length < 8) data.push(0);
      var html = '<div class="tx-row' + (state.tx.timer && row.enabled ? ' tx-cycle-on' : '') + '">' +
        (sigs.length
          ? '<button class="tx-toggle" data-tx-toggle="' + rid + '" title="展开 / 收起信号赋值">' + (open ? '−' : '+') + '</button>'
          : '<span class="tx-toggle-space"></span>') +
        '<input type="checkbox" data-field="enabled" data-idx="' + i + '"' + (row.enabled ? ' checked' : '') + ' title="启用此报文">' +
        '<input type="text" class="tx-id-in" data-field="idText" data-idx="' + i + '" value="' + escapeHtml(row.idText) + '" title="ID：0x123 或 291">' +
        '<span class="tx-name" title="' + escapeHtml(msg ? msg.name : 'DBC 中无此 ID') + '">' + escapeHtml(msg ? msg.name : '') + '</span>' +
        '<input type="text" class="tx-data-in" data-field="dataText" data-idx="' + i + '" value="' + escapeHtml(row.dataText) + '" title="数据字节（十六进制）；有 DBC 时信号赋值会自动写回这里">' +
        '<input type="text" class="tx-period-in" data-field="period" data-idx="' + i + '" value="' + escapeHtml(row.period) + '" title="发送周期（ms），0 = 不周期发送">' +
        '<button class="view-btn" data-del="' + i + '" title="删除此行">×</button></div>';
      if (open) {
        html += '<div class="tx-sigs" data-rid="' + rid + '">' + sigs.map(function (sig) {
          var v = Parsers.decodeSignal(sig, data);
          return '<div class="tx-sig-row"><span class="tx-sig-name" title="' + escapeHtml(sig.name) +
            (sig.unit ? ' / ' + escapeHtml(sig.unit) : '') + '">' + escapeHtml(sig.name) +
            (sig.unit ? ' <span class="tx-sig-unit">' + escapeHtml(sig.unit) + '</span>' : '') +
            '</span>' + txSigInputHtml(sig, v) + '</div>';
        }).join('') +
          '<div class="sig-split" data-sig-split="tx" title="拖动调整信号名列宽（双击恢复自适应）"></div></div>';
      }
      return html;
    }).join('');
    applySigNameWidth('tx');
  }
  function refreshTxSigInputs(rid, row) {
    var panel = document.querySelector('.tx-sigs[data-rid="' + rid + '"]');
    if (!panel) return;
    var msg = state.msgById.get(txParseId(row.idText));
    if (!msg) return;
    var data = txParseData(row.dataText);
    while (data.length < 8) data.push(0);
    Array.prototype.forEach.call(panel.querySelectorAll('[data-sig]'), function (inp) {
      if (inp === document.activeElement) return;
      var sig = null;
      for (var i = 0; i < msg.signals.length; i++) {
        if (msg.signals[i].name === inp.dataset.sig) { sig = msg.signals[i]; break; }
      }
      if (!sig) return;
      var v = Parsers.decodeSignal(sig, data);
      inp.value = inp.tagName === 'SELECT' ? String(Math.round(v)) : String(Number(v.toFixed(4)));
    });
  }

  function txSendFrame(frame) {
    if (!state.live.on || !state.live.link) { toast('发送需要先连接 Real Bus', true); return false; }
    state.live.link.sendFrame(frame);
    return true;
  }
  function txSendOnce() {
    var n = 0;
    state.tx.rows.forEach(function (row) {
      if (row.enabled && txSendFrame(txFrame(row))) n++;
    });
    toast(n ? '已发送 ' + n + ' 帧' : '没有启用的发送报文', !n);
  }
  function txStartCycle() {
    if (state.tx.timer) return;
    updateTxUI();
    if (!state.live.on) return;
    state.tx.timer = setInterval(function () {
      if (!state.live.on) { clearInterval(state.tx.timer); state.tx.timer = 0; updateTxUI(); return; }
      state.tx.rows.forEach(function (row) {
        if (!row.enabled) return;
        var p = Math.max(50, parseInt(row.period, 10) || 0);
        if (!p) return;
        row._acc = (row._acc || 0) + 50;
        if (row._acc >= p) { row._acc = 0; txSendFrame(txFrame(row)); }
      });
    }, 50);
    renderTx();
    toast('周期发送已启动');
  }
  function txStopCycle() {
    if (state.tx.timer) { clearInterval(state.tx.timer); state.tx.timer = 0; }
    renderTx(); toast('周期发送已停止');
  }
  function applySigNameWidth(kind) {
    var panels = document.querySelectorAll(kind === 'rx' ? '.rx-sigs' : '.tx-sigs');
    var nameSel = kind === 'rx' ? '.rx-sig-name' : '.tx-sig-name';
    Array.prototype.forEach.call(panels, function (panel) {
      var names = panel.querySelectorAll(nameSel);
      var pad = parseFloat(getComputedStyle(panel).paddingLeft) || 0;
      // 间距 30px：Receive 给值留 60px，Transmit 还要放下 78px 的输入框
      var reserve = kind === 'tx' ? 130 : 90;
      var max = Math.max(40, panel.clientWidth - reserve - pad);
      var w = state[kind + 'SigNameW'];
      if (w == null) {
        // 先去掉固定宽度再量自然宽度，否则 scrollWidth 会把裁剪后的宽度当成内容宽度
        panel.style.removeProperty('--sig-name-w');
        w = 0;
        Array.prototype.forEach.call(names, function (n) { w = Math.max(w, n.scrollWidth); });
        w = Math.max(40, w);
      }
      w = clampNum(w, 40, max);
      panel.style.setProperty('--sig-name-w', w + 'px');
      var sp = panel.querySelector('.sig-split');
      if (sp) sp.style.left = (pad + w) + 'px';
    });
  }
  function bindSigNameSplitters() {
    document.addEventListener('mousedown', function (e) {
      var sp = e.target.closest && e.target.closest('.sig-split');
      if (!sp) return;
      e.preventDefault();
      var kind = sp.dataset.sigSplit, panel = sp.parentElement;
      var pad = parseFloat(getComputedStyle(panel).paddingLeft) || 0;
      var max = Math.max(40, panel.clientWidth - (kind === 'tx' ? 130 : 90) - pad);
      var startW = parseFloat(panel.style.getPropertyValue('--sig-name-w')) || 40;
      var x0 = e.clientX;
      sp.classList.add('active');
      function move(ev) {
        state[kind + 'SigNameW'] = clampNum(startW + ev.clientX - x0, 40, max);
        applySigNameWidth(kind);
      }
      function up() {
        sp.classList.remove('active');
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
      }
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    document.addEventListener('dblclick', function (e) {
      var sp = e.target.closest && e.target.closest('.sig-split');
      if (!sp) return;
      state[sp.dataset.sigSplit + 'SigNameW'] = null;
      applySigNameWidth(sp.dataset.sigSplit);
    });
  }

  var colSpecs = {
    'rx:time': { body: 'rxBody', css: '--rx-time-w', def: 62, min: 40, max: 160, dir: 1 },
    'rx:id': { body: 'rxBody', css: '--rx-id-w', def: 84, min: 44, max: 220, dir: 1 },
    'rx:name': { body: 'rxBody', css: '--rx-name-w', def: 110, min: 40, max: 360, dir: 1 },
    'tx:id': { body: 'txBody', css: '--tx-id-w', def: 86, min: 54, max: 220, dir: 1 },
    'tx:name': { body: 'txBody', css: '--tx-name-w', def: 96, min: 40, max: 360, dir: 1 },
    'tx:period': { body: 'txBody', css: '--tx-period-w', def: 54, min: 38, max: 140, dir: -1 }
  };
  function bindColResizers() {
    document.addEventListener('mousedown', function (e) {
      var h = e.target.closest && e.target.closest('[data-resize-col]');
      if (!h) return;
      var spec = colSpecs[h.dataset.resizeCol];
      var body = spec && $(spec.body);
      if (!spec || !body) return;
      e.preventDefault();
      var cur = parseFloat(getComputedStyle(body).getPropertyValue(spec.css)) || spec.def;
      var x0 = e.clientX;
      h.classList.add('active');
      document.body.style.cursor = 'col-resize';
      function move(ev) {
        var w = clampNum(cur + (ev.clientX - x0) * spec.dir, spec.min, spec.max);
        body.style.setProperty(spec.css, Math.round(w) + 'px');
      }
      function up() {
        h.classList.remove('active');
        document.body.style.cursor = '';
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
      }
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    document.addEventListener('dblclick', function (e) {
      var h = e.target.closest && e.target.closest('[data-resize-col]');
      if (!h) return;
      var spec = colSpecs[h.dataset.resizeCol];
      var body = spec && $(spec.body);
      if (spec && body) body.style.removeProperty(spec.css);
    });
  }

  function bindRightViews() {
    bindRightLayout();
    bindSigNameSplitters();
    bindColResizers();
    applyRightLayout();
    $('rxFollow').onchange = function () { renderReceive(); };
    $('rxList').onclick = function (e) {
      var tog = e.target.closest && e.target.closest('.rx-toggle');
      if (!tog || tog.classList.contains('empty')) return;
      var row = tog.closest('.rx-row');
      if (!row) return;
      if (row.dataset.rxId != null) {
        var oid = parseInt(row.dataset.rxId, 10), msg = state.msgById.get(oid);
        if (!msg || !msg.signals.length) return;
        if (rxIdExpanded.has(oid)) rxIdExpanded.delete(oid); else rxIdExpanded.add(oid);
        renderReceive(true);
        return;
      }
      var rid = parseInt(row.dataset.rid, 10);
      var frame = rxFrameById.get(rid);
      var m = frame && state.msgById.get(frame.id);
      if (!frame || !m || !m.signals.length) return;
      // 逐帧模式下原地展开/收起，不整表重建：否则播放中当前行会被新帧顶掉
      var panel = row.querySelector('.rx-sigs');
      var open;
      if (rxExpanded.has(rid)) { rxExpanded.delete(rid); open = false; }
      else { rxExpanded.add(rid); open = true; }
      if (open && !panel) {
        panel = document.createElement('div');
        panel.className = 'rx-sigs';
        panel.innerHTML = rxSigsHtml(frame, m.signals);
        row.appendChild(panel);
      } else if (!open && panel) {
        panel.remove();
      }
      tog.textContent = open ? '−' : '+';
      applySigNameWidth('rx');
    };
    $('rxOverwrite').onchange = function () {
      rxOverwrite = this.checked;
      rxSource = null;
      $('rxList').innerHTML = '';
      renderReceive(true);
    };
    $('rxLimit').onchange = function () {
      var v = parseInt(this.value, 10);
      state.rxLimit = clampNum(isFinite(v) ? v : 2000, 100, 10000);
      this.value = state.rxLimit;
      rxChronSource = null;   // 强制按新上限重建
      renderReceive(true);
    };
    $('txAdd').onclick = function () {
      var row = { enabled: true, idText: '0x100', dataText: '00 00 00 00 00 00 00 00', period: '100' };
      txEnsureRid(row);
      state.tx.rows.push(row);
      renderTx();
    };
    $('txRemove').onclick = function () {
      if (!state.tx.rows.length) return;
      state.tx.rows.pop(); renderTx();
    };
    $('txSendOnce').onclick = txSendOnce;
    $('txCycle').onclick = txStartCycle;
    $('txStopCycle').onclick = txStopCycle;
    $('txList').addEventListener('input', function (e) {
      var sigInp = e.target.closest && e.target.closest('[data-sig]');
      if (sigInp) {
        var panel = sigInp.closest('.tx-sigs'), rid = parseInt(panel.dataset.rid, 10);
        var srow = txRowByRid(rid);
        if (!srow) return;
        var msg = state.msgById.get(txParseId(srow.idText));
        if (!msg) return;
        var sig = null;
        for (var k = 0; k < msg.signals.length; k++) {
          if (msg.signals[k].name === sigInp.dataset.sig) { sig = msg.signals[k]; break; }
        }
        if (!sig) return;
        var val = sigInp.tagName === 'SELECT' ? Number(sigInp.value) : parseFloat(sigInp.value);
        if (!isFinite(val)) return;
        var data = txParseData(srow.dataText);
        while (data.length < 8) data.push(0);
        Parsers.encodeSignal(sig, val, data);
        srow.dataText = txBytesText(data);
        var idx = state.tx.rows.indexOf(srow);
        var raw = document.querySelector('.tx-data-in[data-idx="' + idx + '"]');
        if (raw) raw.value = srow.dataText;
        refreshTxSigInputs(rid, srow);
        return;
      }
      var inp = e.target.closest && e.target.closest('input[data-field]');
      if (!inp) return;
      var i = parseInt(inp.dataset.idx, 10), row = state.tx.rows[i];
      if (!row) return;
      row[inp.dataset.field] = inp.type === 'checkbox' ? inp.checked : inp.value;
      if (inp.dataset.field === 'idText') {
        var m2 = state.msgById.get(txParseId(inp.value));
        var nm = inp.closest('.tx-row').querySelector('.tx-name');
        if (nm) nm.textContent = m2 ? m2.name : '';
      } else if (inp.dataset.field === 'dataText') {
        refreshTxSigInputs(row.rid, row);
      }
    });
    $('txList').addEventListener('change', function (e) {
      var inp = e.target.closest && e.target.closest('[data-field="idText"]');
      if (inp) setTimeout(function () { renderTx(); }, 0);   // ID 变化会改变是否有 DBC 信号，重建 +/- 按钮（避开 blur 期间改 DOM）
    });
    $('txList').addEventListener('click', function (e) {
      var tog = e.target.closest && e.target.closest('[data-tx-toggle]');
      if (tog) {
        var trid = parseInt(tog.dataset.txToggle, 10);
        if (txExpanded.has(trid)) txExpanded.delete(trid); else txExpanded.add(trid);
        renderTx();
        return;
      }
      var btn = e.target.closest && e.target.closest('[data-del]');
      if (!btn) return;
      state.tx.rows.splice(parseInt(btn.dataset.del, 10), 1);
      renderTx();
    });
    updateTxUI(); renderReceive(); renderTx();
  }

  /* ---------- boot: empty by default ---------- */
  view = new GraphicsView($('graphics'), {
    onCursor: updateCursorLabels,
    onHover: null,
    formatValue: function (sig, v) { return Parsers.formatValue(sig, v); },
    onToolMode: function (mode) {
      $('graphics').className = mode === 'select' ? 'tool-select' : '';
      $('btnZoomSelect').classList.toggle('active', mode === 'select');
    }
  });
  bind(); bindTooltips(); bindRightViews();
  window.addEventListener('resize', function () {
    positionSigSplitter(); applySigNameWidth('rx'); applySigNameWidth('tx');
  });
  renderMsgList(); renderSelected(); updatePlot(false);
  window.__cl = { state: state, get view() { return view; } };
})();
