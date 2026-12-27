/* app.js — DBC driven, signal-level selection, log-driven values */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var PALETTE = ['#b800b8', '#0a6ebd', '#2b7a2b', '#d06a00', '#7b2fbe', '#00838f', '#c62828', '#4e5f70', '#9c27b0', '#00897b'];

  var state = {
    frames: [], framesById: new Map(), traceFrames: [], traceChannel: null,
    db: null, msgById: new Map(), filteredMsgs: [],
    dbs: [], traces: [], dbIndex: -1, traceIndex: -1,
    selectedSigs: new Map(), expandedMsgs: new Set(), signalMatches: new Map(),
    sortKey: null, sortAsc: true,
    allSeries: [], activeSeries: [], selectedIndex: -1,
    playing: false, mode: 'standard', stepIndex: null, time: 0, firstTime: 0, lastTime: 0,
    speed: 1, instant: false, loop: false, animateMs: 100, lastRaf: 0, animateAcc: 0,
    follow: true, lastValueUpdate: 0,
    manualW: { frames: false, signals: false },   // Do not auto-fit manually sized columns.
    sigNameW: null,                                // Null fits the signal name to its content.
    uiFont: { rx: null, tx: null },                // Rx and Tx font sizes, null for automatic.
    tipOff: new Set(),                             // Dismissed until the signal is selected again.
    live: { on: false, link: null, window: 10, frames: [], session: [], capped: false, timer: 0, rate: 0, dropped: 0, interface: '', channel: '', bitrate: 0, channels: [], channelStats: [], rxFilter: 'all', rejected: 0,
      // Bridge statistics plus local counters.
      totalRx: 0, loadPct: null, busErrors: 0, recvErrors: 0,
      queue: 0, queuePeak: 0, queueMax: 0,
      trimmedWindow: 0, trimmedSession: 0, lastRxWall: 0, latestTime: 0 },
    right: { selected: { image: true, receive: false, transmit: false }, minimized: { image: false, receive: false, transmit: false }, maximized: null, imageH: 0.55, recvW: 0.5 },
    rxLimit: 2000,                        // Frame-by-frame Receive row limit.
    tx: { rows: [], cycle: null }
  };
  var view = null;
  var tipHide = null;        // Installed by bindTooltips for immediate dismissal.
  var mgrBase = null;        // Local bridge manager.
  var mgrOk = false;                 // Manager availability.
  var mgrLegacy = false, mgrCustomBitrate = false, mgrMultiChannel = false, liveManager = null, liveConnecting = false, liveConnectGen = 0;
  var liveChannelSelection = new Map();  // key -> {checked, bitrate, custom} across device re-probes
  var liveLastBitrate = 250000;  // last rate picked anywhere; seeds newly detected channels
  var liveDeviceProbe = null, liveProbeTail = Promise.resolve();
  var probeState = 'idle', manualInterfaces, liveChannelAutoValue = null; // last probe-filled manual channel; user edits differ
  var liveDevices = null;    // Device list from /api/devices.
  var hwResolve = null;      // Resolver for Demo confirmation.

  function signalToken(sig) { return sig.key || sig.name; }
  function signalLabel(sig) { return sig.label || sig.name; }
  function sigKey(msgId, name) { return msgId + '|' + name; }
  function toast(msg, isErr) {
    var el = $('toast');
    L10n.notice(el, msg);
    el.className = 'toast' + (isErr ? ' err' : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () {
      el.classList.add('hidden');
      el.noticeFormat = null;
    }, 2800);
  }
  function hexId(id) { return Parsers.idText(id); }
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
  function upperBoundTime(arr, t) {
    var lo = 0, hi = arr.length;
    while (lo < hi) { var m = (lo + hi) >> 1; if (arr[m].time <= t) lo = m + 1; else hi = m; }
    return lo;
  }
  function frameForMsg(id, t) {
    var arr = state.framesById.get(id);
    if (!arr || !arr.length) return null;
    var i = upperBoundTime(arr, t);
    if (state.stepIndex != null && state.frameOrdinal && t === state.time &&
        !(view && (view.cursorMode === 'A' || view.cursorMode === 'B') && view.cursorA != null)) {
      while (i > 0 && arr[i - 1].time === t && state.frameOrdinal.get(arr[i - 1]) > state.stepIndex) i--;
    }
    return i > 0 ? arr[i - 1] : null;
  }

  /* ---------- tooltips ---------- */
  function applyTips() {
    var TIPS = {
      btnLoadDbc: L10n.t('import_dbc_sym_2'),
      btnLoadTrace: L10n.t('import_asc_trc_log_or_open'),
      btnCollapseFrames: L10n.t('toggle_message_list'),
      btnStart: L10n.t('play_using_original_timestamps'), btnStop: L10n.t('stop_and_return_to_start'),
      btnStep: L10n.t('advance_one_frame'), btnAnimate: L10n.t('animate_at_a_fixed_interval'),
      selSpeed: L10n.t('playback_speed_select_all_data_and'),
      chkLoop: L10n.t('repeat_from_the_beginning'),
      numAnimate: L10n.t('animation_interval_1_10000_ms_scaled'),
      chipA: L10n.t('toggle_one_cursor'),
      chipB: L10n.t('drag_two_cursors_to_measure_t'),
      btnFit: L10n.t('fit_both_axes'),
      btnZoomSelect: L10n.t('drag_a_rectangle_to_zoom_repeatedly'),
      btnFitX: L10n.t('fit_entire_time_range'), btnFitY: L10n.t('fit_y_to_visible_data'),
      btnFullscreen: L10n.t('full_screen_esc_to_exit'),
      btnLayout: L10n.t('layout_grid_follow_and_y_labels'),
      btnDisplayFocus: L10n.t('grid_follow_and_y_labels'),
      btnAbout: L10n.t('help_convert_logs_samples_guide_and'), resizer1: L10n.t('resize_left_pane_2'), resizer2: L10n.t('resize_middle_pane_2'),
      btnDetectDevices: L10n.t('scan_for_local_can_devices_and'),
      hwYes: L10n.t('start_the_demo_bridge_without_hardware'),
      hwNo: L10n.t('cancel_without_starting_the_bridge'),
      liveConnect: L10n.t('detect_the_selected_interface_start_the'),
      liveDisconnect: L10n.t('disconnect_and_stop_the_bridge'),
      txAdd: L10n.t('add_a_tx_row'), txRemove: L10n.t('delete_the_last_tx_row'),
      txClear: L10n.t('clear_tx_rows_and_remove_the'),
      txExport: L10n.t('download_the_tx_setup_as_json'),
      txImport: L10n.t('replace_tx_rows_from_a_json'),
      txSendOnce: L10n.t('send_enabled_rows_once_on_the'),
      txCycle: L10n.t('repeat_each_enabled_row_at_its'),
      txStopCycle: L10n.t('stop_cyclic_transmission')
    };
    Object.keys(TIPS).forEach(function (id) { var el = $(id); if (el) el.dataset.tip = TIPS[id]; });
    $('btnRealBus').dataset.tip = L10n.t('detect_hardware_start_the_bridge_and');
  }
  function bindTooltips() {
    applyTips();
    L10n.onChange(hideTip);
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
      if (key && state.tipOff.has(key)) return;      // Keep dismissed tips hidden.
      currentEl = el;
      tip.textContent = el.dataset.tip;
      tip.classList.toggle('closable', !!key);
      if (key) {
        var btn = document.createElement('button');
        btn.className = 'tip-x';
        btn.title = L10n.t('dismiss_until_selected_again');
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
      if (el.dataset.tipkey) hideTimer = setTimeout(hideTip, 180);   // Leave time to reach the dismiss button.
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
    $('traceCount').textContent = state.db ? msgs.length + ' / ' + state.db.messages.length + (" " + L10n.t('messages')) : L10n.t('0_messages');
    if (!state.db) { body.innerHTML = ("<div class=\"frame-empty\">" + L10n.t('no_database_loaded') + "<br>" + L10n.t('click_import_dbc_sym_above') + "</div>"); return; }
    if (!msgs.length) { body.innerHTML = ("<div class=\"frame-empty\">" + L10n.t('no_matching_messages_or_signals') + "</div>"); return; }
    var html = [], ctx = null, maxNameW = 0;
    msgs.forEach(function (m, i) {
      var matched = state.signalMatches.get(m.id), lengthLabel = m.mux ? L10n.t('per_branch') : m.variableRxLength ? L10n.t('variable') : m.dlc;
      var expanded = state.expandedMsgs.has(m.id) || !!matched;
      var cls = 'frame-row' + (i === state.selectedIndex ? ' viewed' : '');
      var msgTip = hexId(m.id) + ' · ' + m.name + ' · DLC ' + lengthLabel + (m.blocked ? ' · ' + m.blocked : '') +
        (m.signals ? ' · ' + m.signals.length + (" " + L10n.t('signals')) : '') + (m.comment ? '\n' + m.comment : '');
      html.push('<div class="' + cls + '" data-i="' + i + '" style="height:20px" data-tip="' + escapeHtml(msgTip) + '">' +
        '<button class="expand-btn" data-expmsg="' + m.id + ("\" title=\"" + L10n.t('toggle_message_signals') + "\">") + (expanded ? '▾' : '▸') + '</button>' +
        '<span class="idc">' + hexId(m.id) + '</span>' +
        '<span class="nm">' + highlight(m.name, q) + (m.blocked ? ' ⚠' : '') + '</span>' +
        '<span>' + lengthLabel + '</span>' +
        '<span class="sigcount">' + (m.signals ? m.signals.length : 0) + '</span></div>');
      if (expanded && m.signals) {
        var shown = matched ? m.signals.filter(function (s) { return matched.indexOf(signalToken(s)) >= 0; }) : m.signals;
        shown.forEach(function (sig) {
          var key = sigKey(m.id, signalToken(sig)), on = state.selectedSigs.has(key);
          if (!ctx) {
            ctx = document.createElement('canvas').getContext('2d');
            ctx.font = '11px ' + getComputedStyle(document.body).fontFamily;
          }
          var nw = ctx.measureText(signalLabel(sig)).width;
          if (nw > maxNameW) maxNameW = nw;
          // Name and comment inline, field layout in tooltip.
          var label = signalLabel(sig);
          var tip = sig.name + L10n.punct('(') + sig.length + ' bit' + L10n.punct(')') + '\n' +
            (L10n.t('start_bit') + " ") + sig.startBit + ' · ' +
            (sig.byteOrder === 'little' ? 'Intel' : 'Motorola') + (sig.signed ? (" " + L10n.t('signed')) : (" " + L10n.t('unsigned'))) + ' · ' +
            (L10n.t('factor') + " ") + sig.factor + (" " + L10n.t('offset') + " ") + sig.offset + '\n' +
            (L10n.t('range_2') + " ") + (Number.isFinite(sig.min) ? sig.min : '--') + ' ~ ' + (Number.isFinite(sig.max) ? sig.max : '--') + (sig.unit ? ' ' + sig.unit : '') +
            (sig.comment ? ("\n" + L10n.t('comment')) + sig.comment : '');
          var tipAttr = on ? ' data-tip="' + escapeHtml(tip) + '" data-tipkey="' + escapeHtml(key) + '"' : '';
          html.push('<div class="sig-pick-row' + (on ? '' : ' off') + '">' +
            '<span></span>' +
            '<span class="sigpick"><input type="checkbox" data-pick="' + escapeHtml(key) + '"' + (on ? ' checked' : '') + '>' +
            '<span class="nm"' + tipAttr + '>' + highlight(label, q) + '</span>' +
            (sig.comment ? '<span class="sig-cmt">' + escapeHtml(sig.comment) + '</span>' : '') +
            '</span>' +
            '<span></span><span></span></div>');
        });
      }
    });
    body.innerHTML = html.join('');
    // Align comments with the widest signal name, subject to the panel width.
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
    return Math.max(56, (list ? list.clientWidth : 300) - 60);   // Reserve space for comments.
  }
  function positionSigSplitter() {
    var el = $('sigColResizer'), list = $('traceBody');
    if (!el || !list) return;
    var nm = list.querySelector('.sig-pick-row .nm'), lr = list.getBoundingClientRect();
    if (!nm || lr.height < 10) { el.classList.add('hidden'); return; }
    var cr = el.parentElement.getBoundingClientRect();
    var x = Math.min(nm.getBoundingClientRect().right - cr.left, cr.width - 8);   // Stay inside the panel.

    // One splitter per expanded message, spanning its signal rows.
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
    if (tipHide) tipHide();     // Dismiss any open tooltip when selection changes.
    state.tipOff.delete(key);   // Allow the tip again after reselection.
    var removed = state.selectedSigs.get(key);
    if (removed) {
      state.selectedSigs.delete(key);
      if (!state.live.on) state.allSeries = state.allSeries.filter(function (sr) { return sr.sig !== removed.sig; });
    } else {
      var parts = key.split('|'), id = parseInt(parts[0], 10), name = parts.slice(1).join('|');
      var msg = state.msgById.get(id), sig = msg && msg.signals.find(function (s) { return signalToken(s) === name; });
      if (!sig) return;
      state.selectedSigs.set(key, { key: key, sig: sig, msg: msg, visible: true });
      // The offline frame index already follows the analysis channel.
      if (!state.live.on) state.allSeries.push(Parsers.buildSeries(state.framesById.get(id) || [], [sig])[0]);
    }
    if (state.live.on) rebuildSeries();
    updatePlot(true); renderMsgList(); renderSelected(); autoFitWidths();
  }

  /* ---------- middle: selected signals ---------- */
  function valueTime() {
    if (view && view.cursorMode === 'A' && view.cursorA != null) return view.cursorA;
    if (view && view.cursorMode === 'B' && view.cursorA != null) return view.cursorA;
    return state.time;
  }
  function frameValue(sig, f) {
    if (!f || !Parsers.signalActive(sig, f.data, f.fd || f.bus === 'CAN FD')) return NaN;
    return Parsers.decodeSignal(sig, f.data);
  }
  function cardValue(sig, f) {
    var value = frameValue(sig, f);
    if (!Number.isFinite(value)) return '--';
    return Parsers.formatValue(sig, value, sig.enum ? Parsers.decodeRawSignal(sig, f.data) : null);
  }
  function renderSelected() {
    var box = $('selSignals');
    if (!state.selectedSigs.size) {
      $('selMeta').textContent = '--';
      box.innerHTML = ("<div class=\"sel-empty\">" + L10n.t('expand_a_message_on_the_left_2') + "<br>" + L10n.t('see_the_source_current_value_and') + "</div>");
      $('selFoot').textContent = L10n.t('expand_a_message_on_the_left');
      return;
    }
    $('selMeta').textContent = state.selectedSigs.size + (" " + L10n.t('signals'));
    var html = [], idx = 0, t = valueTime();
    state.selectedSigs.forEach(function (item) {
      var f = frameForMsg(item.msg.id, t);
      var stats = seriesStats(item);
      var color = PALETTE[idx++ % PALETTE.length];
      html.push('<div class="sel-sig-card' + (item.visible ? '' : ' off') + '" data-key="' + escapeHtml(item.key) + '">' +
        '<div class="sel-sig-top"><span class="nm"><i style="background:' + color + '"></i>' + escapeHtml(signalLabel(item.sig)) + '</span>' +
        '<button class="eye-btn" data-eye="' + escapeHtml(item.key) + '">' + (item.visible ? L10n.t('display_2') : L10n.t('hide')) + '</button>' +
        '<button class="del-btn" data-del="' + escapeHtml(item.key) + ("\" title=\"" + L10n.t('remove_signal_from_selection') + "\" aria-label=\"" + L10n.t('remove_signal') + " ") + escapeHtml(signalLabel(item.sig)) + '">×</button></div>' +
        ("<div class=\"sel-sig-src\">" + L10n.t('from') + " ") + hexId(item.msg.id) + ' · ' + escapeHtml(item.msg.name) + '</div>' +
        ("<div class=\"sel-sig-stats\"><span>" + L10n.t('now') + " <b class=\"sel-sig-val\">") + escapeHtml(cardValue(item.sig, f)) + '</b></span>' +
        ("<span>" + L10n.t('min') + " <b>") + escapeHtml(stats.min) + ("</b></span><span>" + L10n.t('max') + " <b>") + escapeHtml(stats.max) + '</b></span></div></div>');
    });
    box.innerHTML = html.join('');
    updateFoot();
  }
  function seriesStats(item) {
    var sr = state.allSeries.find(function (s) { return s.sig === item.sig; });
    if (!sr || !sr.points.length) return { min: '--', max: '--' };
    var min = Infinity, max = -Infinity;
    sr.points.forEach(function (p) { if (p.v < min) min = p.v; if (p.v > max) max = p.v; });
    return { min: Parsers.formatValue(item.sig, min), max: Parsers.formatValue(item.sig, max) };
  }
  function updateFoot() {
    $('footTime').textContent = 't = ' + state.time.toFixed(3) + ' s';
    $('selFoot').textContent = (L10n.t('selected') + " ") + state.selectedSigs.size + (" " + L10n.t('signals_2') + " ") +
      state.activeSeries.length + (" " + L10n.t('plotted')) + (state.playing ? (" " + L10n.t('playing')) : '');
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
      el.querySelector('.sel-sig-val').textContent = cardValue(item.sig, f);
    });
    updateFoot();
  }

  /* ---------- plot: parse all DBC signals, draw selected ones ---------- */
  // Receive can show every bus, but a signal trace has one source.
  function analysisChannel() {
    if (state.live.on) {
      var ch = liveChannelByKey(state.live.rxFilter) || state.live.channels[0];
      return ch ? ch.index + 1 : null;
    }
    return state.traceAll ? state.traceChannel : null;
  }
  // A live frame array is append-only except for prefix trims. Key by the
  // array itself so a new connection cannot inherit old channel samples.
  var liveSeries = new WeakMap();
  function liveWaveforms(frames, signals, channel) {
    var base = state.live.trimmedWindow, prev = liveSeries.get(frames);
    var start = prev ? prev.end - base : 0;
    var reuse = start > 0 && start <= frames.length && prev.channel === channel &&
      prev.series.length === signals.length &&
      signals.every(function (sig, i) { return sig === prev.series[i].sig; });
    if (!reuse) start = 0;
    var added = Parsers.buildSeries(start ? frames.slice(start) : frames, signals,
      { channel: channel, base: base + start });
    if (reuse) {
      added.forEach(function (sr, i) {
        var points = prev.series[i].points, drop = 0;
        // Time is not a frame identity: equal and late frames are valid.
        while (drop < points.length && points[drop].arrival < base) drop++;
        if (drop) points.splice(0, drop);
        for (var j = 0; j < sr.points.length; j++) points.push(sr.points[j]);
      });
      added = prev.series;
    }
    liveSeries.set(frames, { end: base + frames.length, channel: channel, series: added });
    return added;
  }
  function rebuildSeries() {
    // Only selected signals ever get a series, live or offline: building
    // every DBC signal over a long trace froze the page for seconds.
    var signals = Array.from(state.selectedSigs.values(), function (item) { return item.sig; });
    var channel = analysisChannel();
    if (state.live.on) {
      state.allSeries = liveWaveforms(state.frames, signals, channel);
      return;
    }
    var frames = channel == null || !signals.length ? state.frames :
      state.frames.filter(function (f) { return f.channel === channel; });
    state.allSeries = Parsers.buildSeries(frames, signals);
  }
  function updatePlot(keepView) {
    clearTracePin();
    // Follow card order, including hidden cards when assigning palette slots.
    var bySignal = new Map(), idx = 0;
    state.allSeries.forEach(function (sr) { bySignal.set(sr.sig, sr); });
    state.activeSeries = [];
    state.selectedSigs.forEach(function (item) {
      var color = PALETTE[idx++ % PALETTE.length];
      var sr = bySignal.get(item.sig);
      if (item.visible && sr) state.activeSeries.push({ get name() { return sr.name; }, sig: sr.sig, points: sr.points, color: color });
    });
    view.hasData = state.frames.length > 0;
    view.emptyText = state.frames.length
      ? L10n.t('expand_a_message_and_select_signals')
      : L10n.t('import_a_log_or_choose_help_2');
    view.setData(state.activeSeries, keepView);
    updateCursorLabels(); updateFoot();
  }
  function updateCursorLabels() {
    var a = view.cursorA, b = view.cursorB, mode = view.cursorMode;
    $('traceAtCursor').classList.toggle('hidden', state.live.on || a == null);
    $('cursorDelta').textContent = (mode === 'B' && a != null && b != null) ? Math.abs(b - a).toFixed(6) + ' s' : '--';
    $('chipA').classList.toggle('active', mode === 'A');
    $('chipB').classList.toggle('active', mode === 'B');
    updateSelectedValues(true);
  }
  function setFileChip(id, name, detail) {
    var el = $(id); if (!el) return;
    var label = id === 'chipDbc' ? L10n.t('current_database') : L10n.t('current_log');
    var nm = el.querySelector('.fc-name');
    if (!name) {
      el.classList.add('empty'); nm.textContent = L10n.t('not_loaded'); el.title = label + L10n.t('not_loaded');
      return;
    }
    el.classList.remove('empty'); nm.textContent = name;
    el.title = label + name + (detail ? L10n.punct('(') + detail + L10n.punct(')') : '');
  }

  /* Imported databases and logs */
  function refreshFileChips() {
    var db = state.dbs[state.dbIndex] || null;
    var tr = state.traces[state.traceIndex] || null;
    setFileChip('chipDbc', db ? db.name : '', db ? db.detail : '');
    $('ascOpen').classList.toggle('hidden', !currentAscTrace());
    if (state.live.on) setFileChip('chipTrace', L10n.t('live_bus') + state.live.channels.map(function (c) { return channelLabelWithRate(c.label, c.bitrate); }).join(' · ') + ')', 'live · WS');
    else setFileChip('chipTrace', tr ? tr.name : '', tr ? tr.detail : '');
  }
  function addDb(name, db) {
    var entry = {
      name: name, db: db,
      get detail() { return db.messages.length + (" " + L10n.t('messages_2') + " ") + db.signals.length + (" " + L10n.t('signals')); }
    };
    var i = state.dbs.findIndex(function (x) { return x.name === name; });
    if (i >= 0) { state.dbs[i] = entry; state.dbIndex = i; }
    else { state.dbs.push(entry); state.dbIndex = state.dbs.length - 1; }
    entry.txChange = applyDb();
    return entry;
  }
  function invalidateTxForDatabase() {
    var stopped = !!state.tx.cycle;
    var invalidated = state.tx.rows.some(function (row) { return row.enabled; });
    if (stopped) txCancelCycle();
    state.tx.rows.forEach(function (row) {
      row.enabled = false;
      row.muxSelection = null;
    });
    return { stopped: stopped, invalidated: invalidated };
  }
  function applyDb() {
    var txChange = invalidateTxForDatabase();
    var cur = state.dbs[state.dbIndex] || null;
    state.db = cur ? cur.db : null;
    state.selectedSigs.clear(); state.expandedMsgs.clear();
    buildMsgMap(); rebuildSeries();
    $('traceFilter').value = ''; applyFilter();
    updatePlot(!!state.live.on); renderSelected();
    $('rxList').dataset.mode = '';
    renderReceive(true); renderTx(); updateTxUI();
    databaseLabels(cur);
    refreshFileChips();
    if (cur) autoFitWidths();
    if (txChange.stopped || txChange.invalidated) toast(() => txChange.stopped
      ? L10n.t('database_switched_cyclic_tx_stopped_review')
      : L10n.t('database_switched_review_data_and_reselect'), true);
    return txChange;
  }
  function addTrace(name, frames, meta) {
    var entry = {
      name: name, frames: frames, meta: meta,
      get detail() { return frames.length + (" " + L10n.t('frames_2') + " ") + String(meta.format || '').toUpperCase(); }
    };
    var i = state.traces.findIndex(function (x) { return x.meta?.format !== 'live' && x.name === name; });
    if (i >= 0) { state.traces[i] = entry; state.traceIndex = i; }
    else { state.traces.push(entry); state.traceIndex = state.traces.length - 1; }
    applyTrace();
    return entry;
  }
  function applyTrace() {
    cancelTraceRead();
    leaveClp();
    showControls('play');
    var cur = state.traces[state.traceIndex] || null;
    if (state.live.on) {
      if (!cur) { refreshFileChips(); return; }
      disconnectLive();
      // Disconnect selects a new frozen trace. Restore the requested log below.
      var back = state.traces.indexOf(cur);
      if (back >= 0) state.traceIndex = back;
    }
    stopPlayback(true);
    if (view) view.clearCursors();
    if (cur) setFrames(cur.frames, cur.meta);
    else {
      state.frames = []; setTraceChannels([]); buildFrameIndex();
      state.firstTime = state.lastTime = state.time = 0;
      rebuildSeries(); applyFilter(); updatePlot(false); renderSelected();
      $('beginInfo').textContent = L10n.t('start'); $('endInfo').textContent = L10n.t('end');
      $('divInfo').textContent = L10n.t('step_2'); $('statusFrames').textContent = L10n.t('frames_0');
      $('statusRange').textContent = L10n.t('range');
    }
    // Refresh the right pane before playback starts.
    renderReceive(true);
    renderTx();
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
      toast(() => L10n.t('database_removed'));
    } else {
      if (idx < 0 || idx >= state.traces.length) return;
      state.traces.splice(idx, 1);
      if (!state.traces.length) state.traceIndex = -1;
      else if (idx < state.traceIndex) state.traceIndex--;
      else if (idx === state.traceIndex) state.traceIndex = Math.min(idx, state.traces.length - 1);
      applyTrace();
      toast(() => L10n.t('log_removed'));
    }
  }
  function openFileMenu(kind, anchor) {
    var menu = $('fileMenu'), list = $('fileMenuList');
    var items = kind === 'db' ? state.dbs : state.traces;
    var active = kind === 'db' ? state.dbIndex : state.traceIndex;
    $('fileMenuTitle').textContent = kind === 'db' ? L10n.t('databases_dbc_sym') : L10n.t('logs_asc_trc_log');
    if (!items.length) {
      list.innerHTML = ("<div class=\"file-menu-empty\">" + L10n.t('use_the_import_buttons_above_to') + "</div>");
    } else {
      list.innerHTML = items.map(function (it, i) {
        return '<div class="file-menu-item' + (i === active ? ' active' : '') + '" data-idx="' + i + '">' +
          '<span class="fm-dot">' + (i === active ? '●' : '') + '</span>' +
          '<span class="fm-name">' + escapeHtml(it.name) + '</span>' +
          '<span class="fm-meta">' + escapeHtml(it.detail || '') + '</span>' +
          '<button class="fm-del" data-del="' + i + ("\" title=\"" + L10n.t('remove_file') + "\">×</button></div>");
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
  var paused = false;
  function showControls(mode) {
    if ($('controlMode').value !== mode) $('controlMode').value = mode;
    var record = mode === 'record';
    $('recordControls').classList.toggle('hidden', !record);
    $('playControls').classList.toggle('hidden', record);
    var other = $('otherMode');
    var notice = record ? (state.playing ? L10n.t('playing_2') : paused ? L10n.t('playback_paused') : '') :
      ({ RECORDING: L10n.t('recording'), PAUSED: L10n.t('recording_paused'), STOPPED: L10n.t('export_pending'), BUSY: L10n.t('processing_recording'), FAILED: L10n.t('recording_failed'), OFF: $('recordStatus').textContent ? L10n.t('recording_unconfirmed') : '' }[recordState] ||
       '');
    other.textContent = notice;
    other.title = !record && notice ? $('recordStatus').textContent : L10n.t('back_to_playback');
    other.classList.toggle('hidden', !notice);
  }
  var showingAll = false;
  function setPlayingUI(on, pause) {
    showingAll = false;
    paused = !!pause;
    state.playing = on;
    renderPlaybackControls(on, paused);
  }
  function renderPlaybackControls(on, pause) {
    $('statusPlay').textContent = on ? (state.mode === 'animate' ? L10n.t('animating') : L10n.t('playing_3')) : (pause ? L10n.t('paused_2') : L10n.t('stopped'));
    $('statusPlay').className = on ? 'running' : '';
    var main = $('btnStart');
    main.classList.toggle('playing', on);
    main.innerHTML = on ? ("<span class=\"ic\" aria-hidden=\"true\">❚❚</span> " + L10n.t('pause')) :
      '<span class="ic" aria-hidden="true">▶</span> ' + (paused ? L10n.t('resume_playback') : L10n.t('play'));
    main.dataset.tip = on ? L10n.t('pause_playback') : paused ? L10n.t('resume_from_pause') : L10n.t('play_using_original_timestamps');
    showControls($('controlMode').value);
    $('btnAnimate').classList.toggle('playing', on && state.mode === 'animate');
    updateFoot();
  }
  function syncCurrentFrame() {
    var idx = state.stepIndex != null ? state.stepIndex : state.frames.length ? Math.max(0, upperBoundTime(state.frames, state.time) - 1) : -1;
    if (idx === state.currentIndex) { updateSelectedValues(); renderReceiveThrottled(); return; }
    state.currentIndex = idx;
    if (state.follow && state.frames[idx]) {
      var li = state.filteredMsgs.findIndex(function (m) { return m.id === Parsers.frameKey(state.frames[idx]); });
      if (li >= 0 && li !== state.selectedIndex) { state.selectedIndex = li; renderMsgList(); }
    }
    updateSelectedValues();
    renderReceiveThrottled();
  }
  function tick(ts) {
    if (!state.playing) return;
    var dt = Math.max(0, ts - state.lastRaf); state.lastRaf = ts;
    if (state.mode === 'animate') {
      // Animate advances one frame per interval.
      if (dt > 250) dt = 250;   // Bound catch-up after a hidden or stalled tab.
      state.animateAcc += dt;
      var stepMs = state.animateMs * (state.speed || 1);
      var guard = 0;
      while (state.animateAcc >= state.animateMs && guard++ < 4000) {
        state.animateAcc -= state.animateMs;
        state.time += stepMs / 1000;
      }
    } else state.time += (dt / 1000) * state.speed;
    if (state.time > state.lastTime) {
      if (state.loop && state.lastTime > state.firstTime) state.time = state.firstTime + ((state.time - state.firstTime) % (state.lastTime - state.firstTime));
      else { state.time = state.lastTime; stopPlayback(); }
    }
    view.setCurrentTime(state.time);
    syncCurrentFrame();
    if (state.playing) requestAnimationFrame(tick);
  }
  function stepPlayback() {
    if (state.live.on || !state.frames.length) return;
    stopPlayback(false);
    var next = state.stepIndex != null ? state.stepIndex + 1 :
      state.time <= state.firstTime && state.currentIndex < 0 ? 0 : upperBoundTime(state.frames, state.time);
    state.stepIndex = Math.min(next, state.frames.length - 1);
    state.time = state.frames[state.stepIndex].time;
    view.setCurrentTime(state.time);
    syncCurrentFrame();
    updateSelectedValues(true);
    renderReceive(true);
  }
  function startPlayback(mode) {
    if (state.live.on) { toast(() => L10n.t('playback_unavailable_on_a_live_bus'), true); return; }
    if (!state.frames.length) { toast(() => L10n.t('import_a_log_first'), true); return; }
    state.stepIndex = null;
    state.mode = mode || 'standard';
    if (state.instant) {
      // Show the full range immediately.
      state.time = state.lastTime;
      view.setCurrentTime(state.time);
      updateSelectedValues(true);
      renderReceive();
      setPlayingUI(false);
      showingAll = true;
      $('statusPlay').textContent = L10n.t('all_data');
      const frameCount = state.frames.length;
      toast(() => L10n.t('all_data_displayed') + frameCount + (" " + L10n.t('frames_no_stepping_needed')));
      return;
    }
    if (state.lastTime <= state.firstTime) { stopPlayback(true); return; }
    if (state.time >= state.lastTime) state.time = state.firstTime;
    state.lastRaf = performance.now(); state.animateAcc = 0;
    if (state.mode === 'animate') {
      const interval = state.animateMs, advance = interval * (state.speed || 1);
      toast(() => (L10n.t('animate_every') + " ") + interval + (" " + L10n.t('ms_advance') + " ") + advance + (" " + L10n.t('ms_of_data')));
    }
    var alreadyPlaying = state.playing;
    setPlayingUI(true);
    if (!alreadyPlaying) requestAnimationFrame(tick);
  }
  function stopPlayback(reset, pause) {
    var wasPlaying = state.playing;
    setPlayingUI(false, pause);
    if (reset) {
      state.time = state.firstTime; state.currentIndex = -1; state.stepIndex = null;
      view.setCurrentTime(state.time);
    }
    if (wasPlaying || reset) {
      // The next animation tick may never arrive. Flush both throttled views.
      updateSelectedValues(true);
      renderReceive(true);
    }
  }

  /* ---------- data ---------- */
  function buildMsgMap() {
    state.msgById = new Map();
    state.filteredMsgs = state.db ? state.db.messages.slice() : [];
    if (state.db) state.db.messages.forEach(function (m) { state.msgById.set(m.id, m); });
    rxNameRanks = buildRxNameRanks(state.msgById.values());
  }
  function buildFrameIndex() {
    state.framesById = new Map();
    state.frameOrdinal = state.live.on ? null : new WeakMap();
    var channel = analysisChannel();
    state.frames.forEach(function (f, i) {
      if (channel != null && f.channel !== channel) return;
      if (state.frameOrdinal) state.frameOrdinal.set(f, i);
      var key = Parsers.frameKey(f), arr = state.framesById.get(key);
      if (!arr) { arr = []; state.framesById.set(key, arr); }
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
          if (signalLabel(s).toLowerCase().indexOf(q) >= 0) sigHits.push(signalToken(s));
        });
        if (sigHits.length) state.signalMatches.set(m.id, sigHits);
        return (wantId != null && m.id % 0x80000000 === wantId) ||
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
  function connectionLabel(channels) {
    var open = channels.filter(function (c) { return c.state !== 'error'; });
    if (!open.length) return L10n.t('bus_offline');
    var demo = open.filter(function (c) { return c.interface === 'demo'; }).length;
    var partial = open.length !== channels.length;
    var mode = demo === open.length ? (partial ? L10n.t('demo_only') : L10n.t('demo_simulated'))
      : demo ? L10n.t('mixed_hardware') : L10n.t('hardware_bus');
    return mode + (partial ? (" " + L10n.t('partly_disconnected')) : '');
  }
  function showConnection(channels) {
    var rb = $('btnRealBus');
    var label = connectionLabel(channels);
    rb.querySelector('span').textContent = label;
    var open = channels.filter(function (c) { return c.state !== 'error'; });
    rb.dataset.mode = open.length && open.every(function (c) { return c.interface === 'demo'; }) ? 'demo' : channels.length ? 'physical' : 'offline';
    rb.dataset.tip = label + (" " + L10n.t('open_bus_settings'));
  }
  function setLiveUI(on) {
    showingAll = false;
    $('traceAtCursor').classList.toggle('hidden', on || view.cursorA == null);
    $('healthToggle').classList.toggle('hidden', !on);
    $('busHealth').hidden = true;
    $('healthToggle').setAttribute('aria-expanded', 'false');
    $('statusMode').textContent = on ? L10n.t('live') : L10n.t('offline');
    $('statusMode').classList.toggle('live', on);
    showControls(on ? 'record' : 'play');
    ['btnStart', 'btnStop', 'btnStep', 'btnAnimate'].forEach(function (id) {
      var b = $(id); if (b) b.disabled = on;
    });
    $('statusPlay').textContent = on ? L10n.t('live') : L10n.t('stopped');
    $('statusPlay').classList.toggle('running', on);
    var rb = $('btnRealBus');
    if (rb) {
      rb.classList.toggle('active', on);
      showConnection(on ? state.live.channels : []);
    }
  }
  // Hosted pages may require browser permission to reach loopback.
  function onCloudPage() {
    var h = location.hostname;
    return h !== '127.0.0.1' && h !== 'localhost' && h !== '';
  }
  function setGrantHint(show) {
    var el = $('grantHint');
    if (el) el.classList.toggle('hidden', !show);
  }
  // Link to setup instructions when the manager is absent.
  function setSetupHint(show) {
    var el = $('setupHint');
    if (el) el.classList.toggle('hidden', !show);
  }
  function managerBase() {
    if (!mgrBase) {
      var onLocalPage = (location.hostname === '127.0.0.1' || location.hostname === 'localhost')
        && (location.protocol === 'http:' || location.protocol === 'https:');
      mgrBase = onLocalPage ? location.origin : 'http://127.0.0.1:8766';
    }
    return mgrBase;
  }
  function api(path, opts, timeoutMs, base) {
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, timeoutMs || 3000);
    return fetch((base || managerBase()) + path, Object.assign({}, opts, { signal: controller.signal }))
      .then(function (r) {
        return r.json().then(function (j) { return { status: r.status, ok: r.ok, data: j }; });
      }).catch(function (e) {
        if (e.name === 'AbortError') throw L10n.error(() => L10n.t('request_timed_out'));
        throw e;
      }).finally(function () { clearTimeout(timer); });
  }

  // Connection dialog size: drag the bottom-right handle, remembered in
  // localStorage (one overwritten slot, like column widths).
  var LIVE_DIALOG_SIZE_KEY = 'canoe-like.liveDialogSize.v1';
  function clampLiveDialogSize(w, h) {
    var maxW = Math.max(380, (window.innerWidth || 1024) - 24);
    var maxH = Math.max(360, (window.innerHeight || 768) - 24);
    return { w: Math.round(clampNum(w, 380, maxW)), h: Math.round(clampNum(h, 360, maxH)) };
  }
  function applyLiveDialogSize(size) {
    var box = $('liveBox');
    if (!box || !box.style) return;
    var s = clampLiveDialogSize(size.w, size.h);
    box.style.width = s.w + 'px';
    box.style.height = s.h + 'px';
  }
  function restoreLiveDialogSize() {
    try {
      var saved = JSON.parse(localStorage.getItem(LIVE_DIALOG_SIZE_KEY) || 'null');
      if (saved && isFinite(saved.w) && isFinite(saved.h)) applyLiveDialogSize(saved);
    } catch (err) { /* private mode: default size */ }
  }
  function bindLiveDialogResize() {
    restoreLiveDialogSize();
    var handle = $('liveResizeHandle'), box = $('liveBox');
    if (!handle || !handle.addEventListener || !box) return;
    handle.addEventListener('mousedown', function (e) {
      e.preventDefault();
      var rect = box.getBoundingClientRect();
      var x0 = e.clientX, y0 = e.clientY, w0 = rect.width, h0 = rect.height, size = null;
      document.body.style.cursor = 'nwse-resize';
      function move(ev) {
        size = clampLiveDialogSize(w0 + ev.clientX - x0, h0 + ev.clientY - y0);
        box.style.width = size.w + 'px';
        box.style.height = size.h + 'px';
      }
      function up() {
        document.body.style.cursor = '';
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        if (size) {
          try { localStorage.setItem(LIVE_DIALOG_SIZE_KEY, JSON.stringify(size)); } catch (err) {}
        }
      }
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  }

  function openLiveDialog() {
    restoreLiveDialogSize();
    $('liveDialog').classList.remove('hidden');
    L10n.notice($('liveStatus'), () => state.live.on ? L10n.t('connected_click_disconnect_to_end') : L10n.t('disconnected'));
    $('liveStatus').className = 'modal-hint' + (state.live.on ? ' ok' : '');
    $('hwConfirm').classList.add('hidden');
    probeManager();
  }
  function closeLiveDialog() {
    $('liveDialog').classList.add('hidden');
    var panel = $('liveChannelPanel');
    if (panel) panel.hidden = true;
    var btn = $('liveChannelDropdownBtn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    if (hwResolve) answerDemo(false);
  }

  function probeManager() {
    mgrOk = false; mgrLegacy = false; mgrCustomBitrate = false; mgrMultiChannel = false;
    liveDeviceProbe = null;
    if (!state.live.on) {
      probeState = 'idle';
      liveDevices = null;
      deviceOptions(false);
      renderLiveChannelChoices();
    }
    var hint = $('managerHint');
    hint.className = 'modal-hint'; L10n.notice(hint, () => L10n.t('checking_bridge_manager'));
    setGrantHint(false);
    setSetupHint(false);
    $('btnDetectDevices').classList.add('hidden');
    $('liveUrlRow').classList.remove('hidden');
    api('/api/ping', {}, 1200).then(function (res) {
      if (!res.ok || !res.data.ok) throw L10n.error(() => L10n.t('manager_unavailable'));
      mgrLegacy = res.data.session_ticket !== true;
      if (mgrLegacy) {
        hint.className = 'modal-hint err';
        L10n.notice(hint, () => L10n.t('outdated_bridge_download_bridge_zip_and'));
        setSetupHint(true);
        return;
      }
      mgrOk = true;
      mgrCustomBitrate = res.data.custom_bitrate === true;
      mgrMultiChannel = res.data.multi_channel === true;
      setGrantHint(false);
      setSetupHint(false);
      hint.className = 'modal-hint ok';
      L10n.notice(hint, () => L10n.t('manager_ready_choose_an_interface_to'));
      $('btnDetectDevices').classList.remove('hidden');
      $('liveUrlRow').classList.add('hidden');
      if (res.data.bridge && res.data.bridge.running && !liveManager) {
        L10n.notice(hint, () => L10n.t('bridge_in_use_disconnect_the_other'));
        return;
      }
      return detectLiveDevices();
    }).catch(function () {
      mgrOk = false;
      hint.className = 'modal-hint err';
      if (onCloudPage()) {
        L10n.notice(hint, () => L10n.t('cannot_reach_the_bridge_check_local'));
        setGrantHint(true);
      } else {
        L10n.notice(hint, () => L10n.t('manager_not_found_run_canoe_like'));
      }
      setSetupHint(true);
    });
  }

  function deviceById(id) {
    if (!liveDevices) return null;
    for (var i = 0; i < liveDevices.length; i++) {
      if (liveDevices[i].id === id) return liveDevices[i];
    }
    return null;
  }
  // ---- Multi-channel identity ----
  // A channel key is stable across reconnects (interface|device channel),
  // so Transmit rows can remember their destination bus in the saved
  // config. Display stays CAN1/CAN2: natural device numbering when it is
  // unambiguous, selection order when two buses would share a short name.
  function channelKeyFor(iface, channel) {
    return String(iface || 'demo') + '|' + String(channel == null ? '' : channel);
  }
  function normalizeLiveChannels(list, fallback) {
    var raw = Array.isArray(list) && list.length ? list : (fallback ? [fallback] : []);
    var channels = raw.slice(0, 8).map(function (c, i) {
      var iface = String(c.interface || 'demo').toLowerCase();
      var channel = c.channel == null ? '' : String(c.channel);
      if (iface === 'demo' && !channel) channel = 'demo' + (i + 1);
      return {
        key: String(c.key || c.channel_key || channelKeyFor(iface, channel)),
        index: i, interface: iface, channel: channel,
        bitrate: Number(c.bitrate) || 0,
        rxSeen: 0, txSeen: 0, rxWindow: 0, txWindow: 0,
        state: c.state || 'open'
      };
    });
    var labels = channels.map(function (c, i) { return shortChannelLabel(c.channel, i); });
    var dup = labels.some(function (label, i) { return labels.indexOf(label) !== i; });
    channels.forEach(function (c, i) { c.label = dup ? 'CAN' + (i + 1) : labels[i]; });
    return channels;
  }
  function liveChannelByKey(key) {
    var channels = state.live.channels || [];
    for (var i = 0; i < channels.length; i++) {
      if (channels[i].key === key) return channels[i];
    }
    return null;
  }
  function liveChannelRowBitrate(row) {
    var rate = row.querySelector('select');
    if (!rate) return 0;
    if (rate.value !== 'custom') return Number(rate.value) || 0;
    var custom = row.querySelector('.live-channel-custom-rate');
    try { return parseLiveBitrate(custom ? custom.value : ''); } catch (e) { return 0; }
  }
  function syncLiveChannelSelection() {
    var box = $('liveChannelChoices');
    if (!box || !box.querySelectorAll) return;
    Array.prototype.forEach.call(box.querySelectorAll('[data-live-channel-key]'), function (row) {
      var check = row.querySelector('input[type="checkbox"]');
      var rate = row.querySelector('select');
      liveChannelSelection.set(row.dataset.liveChannelKey, {
        checked: !!(check && check.checked),
        bitrate: liveChannelRowBitrate(row),
        custom: !!(rate && rate.value === 'custom')
      });
    });
  }
  function channelLabelWithRate(label, rate) {
    return label + ' (' + (rate ? txBitrateText(rate) : L10n.t('bitrate_missing')) + ')';
  }
  function updateLiveChannelSummary() {
    var el = $('liveChannelSummary'), box = $('liveChannelChoices');
    if (!el || !box || !box.querySelectorAll) return;
    var picked = [], details = [];
    Array.prototype.forEach.call(box.querySelectorAll('[data-live-channel-key]'), function (row) {
      var check = row.querySelector('input[type="checkbox"]');
      if (!check || !check.checked) return;
      var label = row.dataset.label || row.dataset.channel || '';
      var rate = liveChannelRowBitrate(row);
      picked.push(channelLabelWithRate(label, rate));
      details.push(label + ' ' + (row.dataset.interface || '') + ' / ' +
        (row.dataset.channel || '') + ' (' + (rate ? txBitrateText(rate) : L10n.t('bitrate_missing')) + ')');
    });
    el.textContent = picked.length ? picked.join(' · ') : L10n.t('manual_channel_2');
    el.title = picked.length ? L10n.t('selected_channels') + details.join(L10n.punct(';')) : L10n.t('no_channels_selected_using_manual_channel');
  }
  function renderLiveChannelChoices() {
    var box = $('liveChannelChoices');
    if (!box) return;
    syncLiveChannelSelection();
    if (!liveDevices) {
      var pending = probeState === 'pending', failed = probeState === 'failed';
      var help = L10n.t(pending ? 'detecting_choose_channels_or_use_manual' :
        failed ? 'scan_retry' : 'no_channels_selected_using_manual_channel');
      box.innerHTML = '<div class="live-channel-empty"></div>';
      box.firstChild.textContent = help;
      var el = $('liveChannelSummary');
      el.textContent = L10n.t(pending ? 'detecting_channels' : failed ? 'detection_failed' : 'manual_channel_2');
      el.title = help;
      return;
    }
    var defaultRate = liveLastBitrate || 250000;
    var rows = [];
    // First probe with no remembered choice: default-check the first real
    // channel so Connect keeps the previous behavior.
    // user has touched any checkbox the map is non-empty and their choice
    // (including unchecking everything for manual entry) is respected.
    var defaultFirstReal = liveChannelSelection.size === 0;
    liveDevices.forEach(function (d) {
      var chans = (d.channels && d.channels.length) ? d.channels
        : (d.id === 'demo' ? ['demo1', 'demo2'] : []);
      if (d.id !== 'demo' && !d.available) return;
      chans.forEach(function (channel) {
        var key = channelKeyFor(d.id, channel);
        var saved = liveChannelSelection.get(key) || {};
        var checked = !!saved.checked;
        if (defaultFirstReal && d.id !== 'demo') { checked = true; defaultFirstReal = false; }
        var rates = [125000, 250000, 500000, 1000000];
        var custom = !!saved.custom || (saved.bitrate && rates.indexOf(saved.bitrate) < 0);
        var rate = saved.bitrate || (custom ? 0 : defaultRate);
        var label = shortChannelLabel(channel, rows.length);
        rows.push('<div class="live-channel-choice" data-live-channel-key="' + escapeHtml(key) +
          '" data-interface="' + escapeHtml(d.id) + '" data-channel="' + escapeHtml(channel) +
          '" data-label="' + escapeHtml(label) + '">' +
          '<label title="' + escapeHtml(deviceLabel(d) + ' / ' + channel) + '">' +
          '<input type="checkbox"' + (checked ? ' checked' : '') + (state.live.on ? ' disabled' : '') + '>' +
          '<span class="live-channel-name"><b>' + escapeHtml(label) + '</b> ' +
          escapeHtml(deviceLabel(d) + ' / ' + channel) + '</span></label>' +
          ("<select title=\"" + L10n.t('channel_bitrate') + "\" aria-label=\"") + escapeHtml(label + (" " + L10n.t('bitrate'))) + '"' +
          (state.live.on ? ' disabled' : '') + '>' +
          rates.map(function (r) {
            return '<option value="' + r + '"' + (!custom && r === rate ? ' selected' : '') + '>' +
              (r / 1000) + ' kbit/s</option>';
          }).join('') +
          '<option value="custom"' + (custom ? ' selected' : '') + (">" + L10n.t('custom') + "</option></select>") +
          '<input type="text" class="live-channel-custom-rate' + (custom ? '' : ' hidden') +
          '" inputmode="numeric" maxlength="7" placeholder="bit/s" autocomplete="off"' +
          (" title=\"" + L10n.t('custom_channel_bitrate_bit_s') + "\" aria-label=\"") + escapeHtml(label + (" " + L10n.t('custom_bitrate'))) + '"' +
          ' value="' + (custom && rate ? rate : '') + '"' +
          (state.live.on ? ' disabled' : '') + '></div>');
      });
    });
    box.innerHTML = rows.length ? rows.join('') +
      ("<div class=\"live-channel-empty\">" + L10n.t('select_channels_to_connect_or_leave') + "</div>")
      : ("<div class=\"live-channel-empty\">" + L10n.t('no_channels_try_demo_or_check') + "</div>");
    updateLiveChannelSummary();
  }
  // Relabel in place so even an unfinished custom rate survives.
  function refreshChannelLabels() {
    var box = $('liveChannelChoices'), rows = box.querySelectorAll('.live-channel-choice');
    rows.forEach(function (row) {
      var device = deviceById(row.dataset.interface);
      if (device) {
        var description = deviceLabel(device) + ' / ' + row.dataset.channel;
        row.querySelector('label').title = description;
        row.querySelector('.live-channel-name').lastChild.nodeValue = ' ' + description;
      }
      var label = row.dataset.label + ' ', select = row.querySelector('select');
      select.title = L10n.t('channel_bitrate');
      select.setAttribute('aria-label', label + L10n.t('bitrate'));
      select.querySelector('[value="custom"]').textContent = L10n.t('custom');
      var input = row.querySelector('.live-channel-custom-rate');
      input.title = L10n.t('custom_channel_bitrate_bit_s');
      input.setAttribute('aria-label', label + L10n.t('custom_bitrate'));
    });
    var hint = box.querySelector('.live-channel-empty');
    if (hint && liveDevices) hint.textContent = rows.length ? L10n.t('select_channels_to_connect_or_leave') :
      L10n.t('no_channels_try_demo_or_check');
  }
  function selectedLiveChannels() {
    syncLiveChannelSelection();
    var box = $('liveChannelChoices'), out = [];
    if (!box || !box.querySelectorAll) return out;
    Array.prototype.forEach.call(box.querySelectorAll('[data-live-channel-key]'), function (row) {
      var check = row.querySelector('input[type="checkbox"]');
      if (!check || !check.checked) return;
      out.push({
        key: row.dataset.liveChannelKey,
        interface: row.dataset.interface,
        channel: row.dataset.channel,
        bitrate: liveChannelRowBitrate(row)
      });
    });
    return normalizeLiveChannels(out);
  }
  function updateDeviceHint(keepManual) {
    $('liveSocketcanRateHint').classList.toggle('hidden', $('liveIface').value !== 'socketcan');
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
      L10n.notice(hint, () => d.connected
        ? L10n.t('demo_connected')
        : L10n.t('demo_requires_no_hardware_click_connect'));
      if (!keepManual) { $('liveChannel').value = ''; liveChannelAutoValue = ''; }
    } else if (d.connected) {
      hint.className = 'modal-hint ok';
      L10n.notice(hint, () => (L10n.t('connected_to') + " ") + deviceLabel(d) + (d.channels.length ? L10n.punct(':') + d.channels.join(' / ') : ''));
      if (!keepManual && d.channels.length && d.channels.indexOf($('liveChannel').value.trim()) < 0) {
        $('liveChannel').value = liveChannelAutoValue = d.channels[0] || '';
      }
    } else if (d.available) {
      hint.className = 'modal-hint ok';
      L10n.notice(hint, () => (L10n.t('detected') + " ") + deviceLabel(d) + L10n.punct(':') + d.channels.join(' / '));
      if (!keepManual && d.channels.indexOf($('liveChannel').value.trim()) < 0) {
        $('liveChannel').value = liveChannelAutoValue = d.channels[0] || '';
      }
    } else {
      hint.className = 'modal-hint err';
      // Older managers may omit the device state.
      var head = () => (d.state && d.state !== 'none') ? (deviceLabel(d) + L10n.punct(':')) : ((L10n.t('not_found') + " ") + deviceLabel(d) + L10n.punct(':'));
      L10n.notice(hint, () => head() + (L10n.wire(d, 'reason') || L10n.t('no_devices')));
    }
  }
  function parseLiveBitrate(value) {
    var text = String(value).trim(), rate = Number(text);
    if (!/^\d{1,7}$/.test(text) || rate < 1 || rate > 1000000) {
      throw L10n.error(() => L10n.t('enter_an_integer_from_1_to'));
    }
    return rate;
  }
  function manualBitrateSettings() {
    var selected = $('liveManualBitrate').value, custom = selected === 'custom';
    var rate = parseLiveBitrate(custom ? $('liveManualCustomBitrate').value : selected);
    if (custom && mgrOk && !mgrCustomBitrate) {
      throw L10n.error(() => L10n.t('custom_bitrate_requires_an_updated_bridge'));
    }
    liveLastBitrate = rate;
    return { bitrate: rate, customBitrate: custom };
  }
  // Hardware probing opens devices at one rate: use the first checked
  // channel's own rate, else the last rate the user picked.
  function liveProbeSettings() {
    syncLiveChannelSelection();
    var found = 0;
    liveChannelSelection.forEach(function (saved) {
      if (!found && saved.checked && saved.bitrate) found = saved.bitrate;
    });
    return { bitrate: found || liveLastBitrate || 250000 };
  }
  function deviceLabel(d) {
    // Only the two manager-owned labels have translations. Adapter names are data.
    if (d.id === 'demo' && d.label === 'Demo (no hardware)') return L10n.diagnostic(d.label, 'demo_no_hardware');
    if (d.id === 'slcan' && d.label === 'USB-CAN / SLCAN (serial)') return L10n.diagnostic(d.label, 'usb_can_slcan_serial');
    return d.label;
  }
  function deviceOptions(selectConnected) {
      var sel = $('liveIface'), keep = sel.value, connectedId = '';
      if (!manualInterfaces) manualInterfaces = Array.from(sel.options);
      if (!liveDevices || !liveDevices.length) {
        sel.replaceChildren(...manualInterfaces);
        if (keep) sel.value = keep;
        $('liveChannelList').replaceChildren();
        return;
      }
      sel.innerHTML = '';
      liveDevices.forEach(function (d) {
        if (d.connected) connectedId = d.id;
        var opt = document.createElement('option');
        opt.value = d.id;
        var suffix = '';
        if (d.connected) suffix = (" " + L10n.t('connected'));
        else if (d.id !== 'demo') {
          if (d.available) suffix = ' ✓';
          else {
            var shortTag = { virtual: L10n.t('virtual_only'), busy: L10n.t('busy'), param: L10n.t('cannot_open'), bitrate: L10n.t('unsupported_bitrate'), error: L10n.t('error') };
            suffix = L10n.punct('(') + (shortTag[d.state] || L10n.t('not_found')) + L10n.punct(')');
          }
        }
        opt.textContent = deviceLabel(d) + suffix;
        sel.appendChild(opt);
      });
      if (selectConnected && connectedId) sel.value = connectedId;
      else if (keep && deviceById(keep)) sel.value = keep;
  }
  function detectLiveDevices(settings) {
    if (!mgrOk || state.live.on) return Promise.resolve(false);
    var hint = $('managerHint');
    settings = settings || liveProbeSettings();
    if (liveDeviceProbe && liveDeviceProbe.bitrate === settings.bitrate) return liveDeviceProbe.promise;
    var probe = { bitrate: settings.bitrate, retry: probeState === 'failed' || !liveDevices || !liveDevices.length };
    liveDeviceProbe = probe;
    probeState = 'pending';
    if (!liveDevices) renderLiveChannelChoices();
    hint.className = 'modal-hint'; L10n.notice(hint, () => L10n.t('detecting_hardware'));
    var waitStop = liveStopPromise ? liveStopPromise.catch(function () {}) : Promise.resolve();
    probe.promise = liveProbeTail.then(function () { return waitStop; }).then(function () {
      // Do not overlap hardware probes configured with different bitrates.
      return liveDeviceProbe === probe ? api('/api/devices?bitrate=' + probe.bitrate, {}, 15000) : null;
    }).then(function (res) {
      if (!res || liveDeviceProbe !== probe) return false;
      if (!res.ok || !res.data.ok) throw L10n.error(() => L10n.wire(res.data, 'error') || L10n.t('detection_failed'));
      probeState = 'ready';
      liveDevices = res.data.devices || [];
      deviceOptions(true);
      L10n.notice(hint, () => L10n.t('no_channels_try_demo_or_check'));
      updateDeviceHint(probe.retry && !!$('liveChannel').value && $('liveChannel').value !== liveChannelAutoValue);
      renderLiveChannelChoices();
      return true;
    }).catch(function (e) {
      if (liveDeviceProbe === probe) {
        probeState = 'failed';
        liveDevices = null;
        deviceOptions(false);
        renderLiveChannelChoices();
        hint.className = 'modal-hint err';
        L10n.notice(hint, () => L10n.t('detection_failed_2') + L10n.errorText(e));
      }
      return false;
    }).finally(function () {
      if (liveDeviceProbe === probe) liveDeviceProbe = null;
    });
    liveProbeTail = probe.promise;
    return probe.promise;
  }

  function askDemo(label) {
    return new Promise(function (resolve) {
      hwResolve = resolve;
      L10n.notice($('hwConfirmText'), () => (L10n.t('no_local') + " ") + (typeof label === 'string' ? label : deviceLabel(label)) + (" " + L10n.t('hardware_use_demo_instead')));
      $('hwConfirm').classList.remove('hidden');
    });
  }
  function answerDemo(yes) {
    $('hwConfirm').classList.add('hidden');
    var r = hwResolve; hwResolve = null;
    if (r) r(!!yes);
  }

  function setLiveConnecting(on) {
    // A validated connection request supersedes an earlier file choice.
    liveConnecting = on;
    connectionCancelledImport = on && cancelTraceRead();
    if (on) leaveClp();
    if (connectionCancelledImport) toast(() => L10n.t('connecting_log_import_canceled'));
    var locked = on || state.live.on;
    $('liveConnect').disabled = locked;
    $('liveManualBitrate').disabled = locked;
    $('liveManualCustomBitrate').disabled = locked;
  }

  function txRetireRow(row, reason) {
    if (!row) return;
    var cycle = state.tx.cycle;
    if (cycle && cycle.delete(row) && !cycle.size) state.tx.cycle = null;
    row.enabled = false;
    txMarkError(row, reason);
  }
  function wireText(event) {
    if (!event) return '';
    return L10n.wire(event) || '';
  }
  function liveChannelFailed(key, status) {
    var ch = liveChannelByKey(key);
    if (!ch || ch.state === 'error') return;
    ch.state = 'error';
    showConnection(state.live.channels);
    var reason = () => {
      var detail = wireText(status);
      return ch.label + ' ' + L10n.t('disconnected_2') + (detail ? L10n.punct(':') + detail : '');
    };
    state.tx.rows.forEach(function (row) {
      if ((row.channelKey || state.live.channels[0].key) === key && row.enabled) txRetireRow(row, reason);
    });
    toast(reason, true);
    updateRxChannelInfo([], []);
    updateLiveStatsBar();
    txRefreshTxHint();
    renderTx();
  }

  var recordReady = false, recordState = 'OFF';
  var historyKey = 'canoe.asc.exports.v1', exportsList = [];
  function updateHistoryButton() {
    var btn = $('historyButton');
    btn.disabled = !recordReady && !exportsList.length;
    btn.title = btn.disabled ? recordHint : L10n.t('view_local_exports');
  }
  function displayExports() {
    updateHistoryButton();
    $('historyList').innerHTML = exportsList.map(function (item, index) {
      return '<button class="dd-item" data-copy-export="' + index + '" title="' + escapeHtml(item.path) +
        '"><span><b>' + escapeHtml(item.path.split(/[\\/]/).pop()) + '</b><small>' +
        escapeHtml(new Date(item.time).toLocaleString(L10n.locale)) + ' · ' + item.count + (" " + L10n.t('frames') + "</small></span>" + L10n.t('copy_path') + "</button>");
    }).join('') || ("<div class=\"menu-heading\">" + L10n.t('no_exports_in_this_browser') + "</div>");
  }
  var recordHint = L10n.t('run_canoe_like_bat_and_use');
  var recordingLabel;
  function recordingUI(phase, label) {
    recordingLabel = label;
    var message = typeof label === 'function' ? label() : label;
    recordState = phase;
    renderRecording(phase, message);
  }
  function renderRecording(phase, message) {
    var main = $('recordToggle');
    main.textContent = phase === 'RECORDING' ? L10n.t('pause') : phase === 'PAUSED' ? L10n.t('resume_recording') : L10n.t('start_recording');
    main.title = recordReady ? main.textContent : recordHint;
    main.classList.toggle('recording', phase === 'RECORDING');
    main.disabled = !recordReady || ['STOPPED','BUSY'].includes(phase);
    $('recordStop').disabled = !recordReady || !['RECORDING','PAUSED'].includes(phase);
    $('recordStop').title = recordReady ? L10n.t('stop_recording') : recordHint;
    $('recordExport').disabled = !recordReady || phase !== 'STOPPED';
    $('recordExport').title = recordReady ? L10n.t('stop_first_then_choose_a_path') : recordHint;
    updateHistoryButton();
    $('recordControls').classList.toggle('record-unavailable', !recordReady);
    // Disabled buttons swallow hover in some browsers; the bar itself
    // carries the title and CSS lets pointer events fall through to it.
    $('recordControls').title = recordReady ? '' : recordHint;
    $('recordStatus').title = $('recordStatus').textContent = message;
    showControls($('controlMode').value);
  }
  function recordUpdate(msg) {
    if (!recordReady) return;
    var number = () => msg.count + ' ' + L10n.t('frames');
    var reason = () => L10n.wire(msg);
    switch (msg.state) {
      case 'RX':
        if (recordState !== 'RECORDING') return;
        // fall through
      case 'RECORDING': recordingUI('RECORDING', () => (L10n.t('recording_all_rx') + " ") + number()); break;
      case 'PAUSED': recordingUI('PAUSED', () => (L10n.t('paused_3') + " ") + number()); break;
      case 'STOPPED':
        recordingUI('STOPPED', () => (L10n.t('stopped_2') + " ") + number() + ' · ' + (reason() || L10n.t('export_before_disconnecting_or_starting_again')));
        if (reason()) toast(reason, true);
        break;
      case 'FINALIZING': recordingUI('BUSY', () => (L10n.t('verifying') + " ") + number() + L10n.t('stay_connected')); break;
      case 'VERIFIED':
        recordingUI('VERIFIED', '');
        exportsList.unshift({path: msg.path, time: Date.now(), count: msg.count});
        exportsList.length = Math.min(exportsList.length, 10);
        displayExports();
        try { localStorage.setItem(historyKey, JSON.stringify(exportsList)); }
        catch (_) { toast(() => L10n.t('asc_saved_history_available_on_this')); break; }
        toast(() => (L10n.t('asc_saved') + " ") + number() + L10n.t('copy_the_path_from_exports'));
        break;
      case 'FAILED':
        recordingUI('FAILED', () => (L10n.t('recording_incomplete') + " ") + reason());
        toast(() => (L10n.t('recording_incomplete') + " ") + reason(), true); break;
    }
  }

  function openLiveLink(url, cfg, hint, gen) {
    if (!state.live.link) {
      state.live.link = new LiveLink({
        onNotice: function (m, format) { toast(format || m, true); },
        onRecord: recordUpdate,
        onStatus: function (st) {
          if (gen != null && gen !== liveConnectGen) return;
          txHandleCycleStats(st.final, true);
          if (st.state === 'open') {
            var canceled = connectionCancelledImport;
            startLiveSession(st);
            recordReady = st.local_record === true;
            recordingUI('OFF', '');
            setLiveConnecting(false);
            hint.className = 'modal-hint ok';
            var connectedChannels = state.live.channels;
            L10n.notice(hint, () => L10n.t('connected_2') + connectedChannels.map(function (c) {
              return c.label + ' ' + c.interface + (c.channel ? ' / ' + c.channel : '') +
                (c.bitrate ? ' @ ' + c.bitrate + ' bit/s' : '');
            }).join(L10n.punct(';')));
            toast(() => L10n.t('live_bus_connected') + connectedChannels.map(function (c) { return c.label; }).join(' / ') + (canceled ? L10n.t('log_import_canceled') : ''));
            setTimeout(function () { if (gen === liveConnectGen && state.live.on) closeLiveDialog(); }, 350);   // Return to signal selection after connecting.
          } else if (st.state === 'channel_error') {
            liveChannelFailed(st.channel_key, st);
          } else if (st.state === 'error') {
            hint.className = 'modal-hint err';
            var wasLive = state.live.on;
            L10n.notice(hint, () => (wasLive ? L10n.t('bus_disconnected_2') : L10n.t('cannot_open_bus')) + wireText(st));
            toast(hint.noticeFormat, true);
            disconnectLive();
          } else if (st.state === 'closed') {
            if (state.live.drainOnStop && Array.isArray(st.channels)) {
              state.live.channelStats = st.channels;
              state.live.historyDrained = st.history_drained === true;
            }
            disconnectLive();
            hint.className = 'modal-hint';
            L10n.notice(hint, () => L10n.t('disconnected_2'));
          }
        },
        onFrames: liveOnFrames,
        onTx: function (ack) { txHandleTxAck(ack); },
        onCycleLate: function (event) {
          // An already submitted frame belongs to the retired configuration.
          toast(() => (L10n.t('previous_cyclic_row') + " ") + event.key + ' · ' + event.channel_key +
            (event.ok ? (" " + L10n.t('in_flight_frame_sent')) : (" " + L10n.t('in_flight_frame_failed')) + wireText(event)), true);
        },
        onCycleAck: function (ack) {
          txHandleCycleStats(ack.final, true, ack.request_id);
          // The bridge acknowledges a configuration before reporting its
          // failures. An older reply may arrive after another local start.
          var cycle = state.tx.cycle, accepted = false;
          var rejected = ack.rejected || [];
          if (!ack.ok && ack.key != null) rejected = [ack];
          if (cycle) cycle.forEach(function (entry, row) {
            if (entry.pendingRequest !== ack.request_id) return;
            var failure = rejected.find(function (r) { return r.key === row.rid; });
            if (failure) {
              txRetireRow(row, () => wireText(failure) || L10n.t('invalid_cyclic_setup'));
            } else if (ack.ok) {
              entry.pendingRequest = null;
              entry.generation = ack.generations && ack.generations[row.rid];
              accepted = true;
            }
          });
          if (rejected.length) {
            txRefreshTxHint();
            renderTx();
            toast(() => wireText(ack) || rejected.length + (" " + L10n.t('cyclic_rows_rejected')), true);
            return;
          }
          if (!ack.ok) {
            var rejectedSetup = () => L10n.t('bridge_rejected_cyclic_setup') + (ack.message ? wireText(ack) : L10n.t('unknown_error'));
            txCycleConnectionLost(rejectedSetup);
            return;
          }
          if (ack.cmd === 'tx_cycle_replace' && accepted) {
            const startedChannels = state.live.channels || [];
            toast(() => L10n.t('bridge_started_cyclic_tx') + startedChannels.map(function (c) { return channelLabelWithRate(c.label, c.bitrate); }).join(' · ') + L10n.punct(')'));
          }
          if (ack.cmd === 'tx_cycle_stop' && state.live.link.pendingStop === ack.request_id) {
            state.live.link.pendingStop = null;
            txRefreshTxHint();
            if (!state.tx.cycle) toast(() => L10n.t('bridge_confirmed_cyclic_tx_stopped'));
          }
        },
        onCycleError: function (event) {
          txHandleCycleStats(event.final, true);
          if (event.key != null) {
            var row = txRowByRid(event.key), entry = state.tx.cycle && state.tx.cycle.get(row);
            var failed = (event.final || []).find(function (r) { return r.key === event.key; });
            if (!entry || entry.pendingRequest != null ||
                (entry.generation != null && failed && failed.generation !== entry.generation)) {
              toast(() => L10n.t('previous_cyclic_tx_failed') + wireText(event), true);
              return;
            }
            // Only the failing row stops; other rows keep cycling.
            txRetireRow(row, event.message ? () => wireText(event) : () => L10n.t('send_failed'));
            txRefreshTxHint();
            renderTx();
            toast(() => L10n.t('failed_row_stopped_others_continue') + (wireText(event) || L10n.t('send_failed')), true);
            return;
          }
          txMarkCycleRowsError(event.message ? () => wireText(event) : () => L10n.t('send_failed'));
          txCancelCycle(false);
          renderTx();
          toast(() => L10n.t('bridge_stopped_cyclic_tx') + (wireText(event) || L10n.t('send_failed')), true);
        },
        onStats: function (s) {
          txHandleCycleStats(s.tx_cycle);
          var L = state.live;
          L.lastStatsWall = performance.now();
          L.rate = s.fps || 0;
          L.dropped = s.dropped || 0;
          L.txDropped = s.tx_dropped || 0;
          L.totalRx = s.total || 0;
          // Older bridges omit load statistics. Keep missing values null
          // rather than passing an estimate off as a measurement.
          L.loadPct = (typeof s.load_pct === 'number') ? s.load_pct : null;
          L.busErrors = s.errors || 0;
          L.recvErrors = s.recv_errors || 0;
          L.queue = s.queue || 0;
          L.queuePeak = s.queue_peak || 0;
          L.queueMax = s.queue_max || 0;
          L.channelStats = Array.isArray(s.channels) ? s.channels : [];
          if (!L.on) return;
          L.channelStats.forEach(function (c) {
            if (c.state === 'error') liveChannelFailed(c.key);
          });
          if (L.channels.length && L.channels.every(function (c) { return c.state === 'error'; })) {
            toast(() => L10n.t('all_channels_disconnected'), true);
            disconnectLive();
          } else updateLiveStatsBar();
        },
        onError: function (m, format) {
          disconnectLive();
          hint.className = 'modal-hint err'; L10n.notice(hint, format || m); toast(format || m, true);
          if (onCloudPage()) setGrantHint(true);
          setSetupHint(true);
        },
        onClose: function () {
          disconnectLive();
          hint.className = 'modal-hint'; L10n.notice(hint, () => L10n.t('disconnected'));
        }
      });
    }
    state.live.link.cfg = cfg;
    state.live.link.open(url);
  }

  function connectLive() {
    if (liveConnecting || state.live.on) return;
    if (mgrLegacy) { toast(() => L10n.t('download_bridge_zip_again_and_restart'), true); return; }
    var hint = $('liveStatus'), settings;
    var chosen = selectedLiveChannels();
    if (chosen.length) {
      // Each checked channel carries its own bitrate; the manual row's
      // rate only applies when nothing is checked.
      if (chosen.some(function (c) { return !c.bitrate; })) {
        hint.className = 'modal-hint err';
        L10n.notice(hint, () => L10n.t('enter_1_1000000_bit_s_for'));
        return;
      }
      settings = { bitrate: chosen[0].bitrate,
        customBitrate: chosen.some(function (c) {
          return [125000, 250000, 500000, 1000000].indexOf(c.bitrate) < 0;
        }) };
    } else {
      try { settings = manualBitrateSettings(); }
      catch (e) {
        hint.className = 'modal-hint err'; L10n.notice(hint, () => L10n.errorText(e));
        if ($('liveManualBitrate').value === 'custom') $('liveManualCustomBitrate').focus();
        return;
      }
    }
    if (chosen.length > 1 && mgrOk && !mgrMultiChannel) {
      toast(() => L10n.t('legacy_manager_only_the_first_channel'), true);
      chosen = chosen.slice(0, 1);
    }
    if (chosen.some(function (c) { return [125000, 250000, 500000, 1000000].indexOf(c.bitrate) < 0; }) &&
        mgrOk && !mgrCustomBitrate) {
      hint.className = 'modal-hint err';
      L10n.notice(hint, () => L10n.t('custom_bitrate_requires_an_updated_bridge'));
      return;
    }
    setLiveConnecting(true);
    var gen = ++liveConnectGen;
    var stale = function () { return gen !== liveConnectGen; };
    var cfg = Object.assign({
      interface: $('liveIface').value,
      channel: $('liveChannel').value.trim()
    }, settings);
    if (chosen.length) {
      cfg.channels = chosen;
      cfg.interface = chosen[0].interface;
      cfg.channel = chosen[0].channel;
      cfg.bitrate = chosen[0].bitrate;
    }
    state.live.window = parseFloat($('liveWindow').value) || 10;
    hint.className = 'modal-hint'; L10n.notice(hint, () => L10n.t('connecting'));
    var url = $('liveUrl').value.trim() || 'ws://127.0.0.1:8765';

    var chain = liveStopPromise ? liveStopPromise.catch(function () {}) : Promise.resolve();
    if (mgrOk) {
      var base = managerBase();
      if (!cfg.channels && cfg.interface !== 'demo') {
        chain = chain.then(function () {
          return api('/api/bridge/status', {}, 3000, base);
        }).then(function (res) {
          if (!res.ok || !res.data.ok) throw L10n.error(() => L10n.t('cannot_confirm_bridge_state'));
          if (res.data.bridge && res.data.bridge.running) {
            throw L10n.error(() => L10n.t('disconnect_the_other_page_first'));
          }
          L10n.notice(hint, () => L10n.t('checking_hardware'));
          return detectLiveDevices(settings);
        }).then(function (detected) {
          if (!detected) throw L10n.error(() => L10n.t('detection_incomplete_check_bitrate_and_bridge'));
          var d = deviceById(cfg.interface);
          if (d && d.state === 'bitrate') throw L10n.error(() => L10n.wire(d, 'reason'));
          if (d && d.available) {
            if (!cfg.channel && d.channels.length) cfg.channel = d.channels[0];
            return true;
          }
          return askDemo(d || cfg.interface).then(function (yes) {
            if (!yes) {
              hint.className = 'modal-hint';
              L10n.notice(hint, () => L10n.t('canceled_no_hardware_try_demo'));
              return false;
            }
            cfg.interface = 'demo'; cfg.channel = '';
            $('liveIface').value = 'demo'; $('liveChannel').value = '';
            return true;
          });
        });
      } else if (cfg.channels) {
        chain = chain.then(function () {
          return api('/api/bridge/status', {}, 3000, base);
        }).then(function (res) {
          if (!res.ok || !res.data.ok) throw L10n.error(() => L10n.t('cannot_confirm_bridge_state'));
          if (res.data.bridge && res.data.bridge.running) {
            throw L10n.error(() => L10n.t('disconnect_the_other_page_first'));
          }
          return true;
        });
      }
      chain = chain.then(function (proceed) {
        if (proceed === false || stale()) return false;
        L10n.notice(hint, () => L10n.t('starting_bridge'));
        return api('/api/bridge/start', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cfg)
        }, 10000, base).then(function (res) {
          if (!res.ok || !res.data.ok) throw L10n.error(() => L10n.wire(res.data, 'error') || ('HTTP ' + res.status));
          if (!res.data.bridge || !res.data.bridge.ticket) throw L10n.error(() => L10n.t('update_the_bridge_and_retry'));
          cfg.ticket = res.data.bridge.ticket;
          if (stale()) {
            // Cancelled while starting: stop the bridge we just started.
            api('/api/bridge/stop', { method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ticket: cfg.ticket }) }, 5000, base).catch(function () {});
            return false;
          }
          liveManager = { base: base, ticket: cfg.ticket };
          url = res.data.bridge.url || url;
          return true;
        });
      });
    }
    chain.then(function (proceed) {
      if (stale()) return;
      if (proceed === false) { setLiveConnecting(false); return; }
      openLiveLink(url, cfg, hint, gen);
    }).catch(function (e) {
      if (stale()) return;
      disconnectLive();
      hint.className = 'modal-hint err';
      L10n.notice(hint, () => L10n.t('startup_or_connection_failed') + L10n.errorText(e));
      toast(() => L10n.t('startup_or_connection_failed') + L10n.errorText(e), true);
    });
  }

  // Display freshness only. Traffic and statistics arrive independently.
  function statsNotice(L, now) {
    if (L.lastStatsWall === null)
      return L.link && L.link.supportsBusStats ? L10n.t('waiting_for_stats') : L10n.t('bus_stats_unavailable');
    return now - L.lastStatsWall > 3000 ? L10n.t('stats_stale_last_value') : '';
  }

  function renderBusHealth(L) {
    var panel = $('busHealth');
    if (!panel || panel.hidden) return;
    function count(value) {
      return Number.isFinite(value) ? value : L10n.t('unknown');
    }
    var now = performance.now(), notice = statsNotice(L, now);
    var rows = L.channels.map(function (ch) {
      var c = L.channelStats.find(function (entry) { return entry.key === ch.key; }) || {};
      var pending = txPendingAcks.filter(function (a) { return a.channelKey === ch.key; }).length;
      var failed = ch.state === 'error';
      var quiet = ch.lastRxWall != null && now - ch.lastRxWall > 3000;
      var errors = c.recv_errors ?? (L.channels.length === 1 ? L.recvErrors : 0);
      var status = failed ? L10n.t('disconnected_2') : quiet ? L10n.t('no_rx') : '';
      var detail = notice;
      if (!detail && !c.key)
        detail = L.link && L.link.supportsBusStats ? L10n.t('waiting_for_channel_stats') : L10n.t('channel_stats_unavailable');
      if (!failed && detail) status += (status ? '<br>' : '') + detail;
      if (Number.isFinite(errors) && errors > 0)
        status += (status ? '<br>' : '') + (L10n.t('total_rx_errors') + " ") + errors;
      if (!status) status = L10n.t('connected_3');
      return '<tr><th scope="row" title="' + escapeHtml(txBusFullLabel(ch)) + '">' + escapeHtml(ch.label) +
        '</th><td class="' + (failed || quiet || errors > 0 || (notice && L.lastStatsWall != null) ? 'health-alert' : '') + '">' + status +
        '</td><td>' + count(c.total) + '</td><td>' + count(c.rx_queue) +
        '</td><td class="' + (c.dropped ? 'health-alert' : '') + '">' + count(c.dropped) +
        '</td><td>' + count(c.tx_confirmed) + '</td><td>' + pending +
        '</td><td>' + count(c.tx_dropped) + ("</td><td>" + L10n.t('unknown') + "</td></tr>");
    }).join('');
    if (rows !== L.healthHtml) {
      $('busHealthRows').innerHTML = rows;
      L.healthHtml = rows;
    }
    $('healthTrim').textContent = (L10n.t('session_trimmed') + " ") + L.trimmedSession + (" " + L10n.t('frames'));
  }

  // Show load, rate, errors and bridge drops separately from
  // the display and session retention limits and time since last Rx.
  // High load with rising drops suggests downstream backpressure.
  // A quiet channel may be idle or stalled. Error frames are distinct.
  // Neither window trimming nor history trimming counts as a bridge drop.
  function updateLiveStatsBar() {
    var L = state.live, el = $('statusFrames');
    if (!el || !L.on) return;
    renderBusHealth(L);
    var oldBridge = !(L.link && L.link.supportsBusStats);
    var now = performance.now(), notice = statsNotice(L, now);
    var stale = !!notice && L.lastStatsWall != null;
    var shortWindow = L.windowCutTime != null && L.windowCutTime >= visibleStart(L);
    var prefix = (shortWindow ? (L10n.t('partial_window_200k_limit') + " ") : '') + (notice ? notice + ' · ' : '');
    var recvErrors = L.recvErrors || (L.channelStats || []).reduce(function (sum, c) {
      return sum + (c.recv_errors || 0);
    }, 0);
    if (recvErrors) prefix += (L10n.t('total_rx_errors') + " ") + recvErrors + ' · ';
    if ((L.channels || []).length > 1) {
      var byKey = {};
      (L.channelStats || []).forEach(function (c) { byKey[c.key] = c; });
      var segments = L.channels.map(function (ch) {
        var c = byKey[ch.key] || {};
        var seg = ch.label + ' Rx ' + (c.total ?? '--') + ' · ' + (c.fps ?? '--') + (L10n.t('s_load') + " ") +
          (typeof c.load_pct === 'number' ? c.load_pct + '%' : '--');
        if (c.dropped) seg += (" " + L10n.t('dropped') + " ") + c.dropped;
        if (c.tx_dropped) seg += (" " + L10n.t('tx_log_drops_2') + " ") + c.tx_dropped;
        if (c.errors) seg += (" " + L10n.t('error_frames') + " ") + c.errors;
        if (c.recv_errors) seg += (" " + L10n.t('total_rx_errors_2') + " ") + c.recv_errors;
        var quiet = ch.lastRxWall == null ? 0 : (now - ch.lastRxWall) / 1000;
        if (ch.state === 'error') seg += (" " + L10n.t('disconnected_3'));
        else if (quiet > 1) seg += (" " + L10n.t('last_rx') + " ") + quiet.toFixed(1) + 's';
        if (quiet > 3) stale = true;
        return seg;
      });
      if (L.rejected) segments.push((L10n.t('unknown_channel_rejected') + " ") + L.rejected);
      if (L.queueMax) segments.push((L10n.t('queue_peak') + " ") + L.queuePeak + '/' + L.queueMax);
      if (L.trimmedSession) prefix += (L10n.t('session_trimmed_2') + " ") + L.trimmedSession + ' · ';
      el.textContent = prefix + segments.join(' | ');
      el.title = prefix + L.channels.map(function (ch) {
        var c = byKey[ch.key] || {};
        return ch.label + L10n.punct(':') + txBusFullLabel(ch) + L10n.punct(',') + 'Rx ' + (c.total ?? '--') +
          L10n.punct(',') + (c.fps ?? '--') + (L10n.t('s_load_2') + " ") +
          (typeof c.load_pct === 'number' ? c.load_pct + '%' : '--') +
          (L10n.t('drops') + " ") + (c.dropped ?? '--') + (L10n.t('error_frames_2') + " ") + (c.errors ?? '--') +
          (L10n.t('queue_peak_2') + " ") + (c.queue_peak ?? '--');
      }).join('\n') + ("\n" + L10n.t('estimated_load_classic_can_bits_including')) +
        ("\n" + L10n.t('buffer_window') + " ") + L.frames.length + (" " + L10n.t('frames_session') + " ") + L.session.length + (" " + L10n.t('frames'));
      el.classList.toggle('status-warn', !!(shortWindow || L.dropped || L.txDropped || L.rejected || L.busErrors || recvErrors || stale ||
        (L.loadPct != null && L.loadPct >= 70) ||
        L.channels.some(function (ch) { return ch.state === 'error'; })));
      return;
    }
    var parts = L.lastStatsWall === null ? ['Rx --', '--/s'] : ['Rx ' + L.totalRx, L.rate + '/s'];
    parts.push(L.loadPct != null ? (L10n.t('load') + " ") + L.loadPct + '%'
      : L10n.t('load_2') + (oldBridge ? L10n.t('legacy_bridge') : ''));
    if (L.dropped) parts.push((L10n.t('bridge_drops') + " ") + L.dropped);
    if (L.txDropped) parts.push((L10n.t('tx_log_drops_3') + " ") + L.txDropped);
    if (L.busErrors) parts.push((L10n.t('error_frames_3') + " ") + L.busErrors);
    if (L.rejected) parts.push((L10n.t('unknown_channel_rejected') + " ") + L.rejected);
    if (L.queueMax) parts.push((L10n.t('queue_peak') + " ") + L.queuePeak + '/' + L.queueMax);
    if (L.trimmedSession) parts.push((L10n.t('session_trimmed_2') + " ") + L.trimmedSession);
    var age = (now - L.lastRxWall) / 1000;
    if (age > 1) parts.push((L10n.t('last_rx_2') + " ") + age.toFixed(1) + 's');
    if (age > 3) parts.unshift(L10n.t('no_rx'));
    el.textContent = prefix + parts.join(' · ');
    el.title = prefix + L10n.t('estimated_load_classic_can_bits_including') +
      (L.bitrate ? (L10n.t('bitrate_2') + " ") + L.bitrate + ' bit/s' : '') +
      ("\n" + L10n.t('bridge_drops_frames_lost_to_a')) +
      ("\n" + L10n.t('peak_outgoing_queue_in_this_interval')) +
      ("\n" + L10n.t('buffer_window') + " ") + L.frames.length + (" " + L10n.t('frames_rolled_off') + " ") + L.trimmedWindow +
      (L10n.t('session') + " ") + L.session.length + (" " + L10n.t('frames_trimmed') + " ") + L.trimmedSession  + L10n.punct(')') +
      (oldBridge ? ("\n" + L10n.t('legacy_bridge_lacks_load_error_stats')) : '');
    el.classList.toggle('status-warn', !!(shortWindow || L.dropped || L.txDropped || L.rejected || L.busErrors || recvErrors || stale || age > 3 ||
      (L.loadPct != null && L.loadPct >= 70)));
  }

  function startLiveSession(info) {
    clearTracePin();
    stopPlayback(false);
    state.frozenMeta = null;
    setTraceChannels([]);
    state.live.on = true;
    state.live.drainOnStop = info.drain_on_stop === true;
    state.live.historyDrained = false;
    state.stepIndex = null;
    state.live.channels = normalizeLiveChannels(info.channels, {
      interface: info.interface || '', channel: info.channel || '', bitrate: info.bitrate || 0
    });
    state.live.channelStats = [];
    state.live.txDropped = 0;
    state.live.rejected = 0;
    state.tx.rows.forEach(function (r) {
      var st = txStat(r);
      st.stopRequest = null;
      st.generation = null;
      st.generationSent = 0;
    });
    state.live.rxFilter = 'all';
    state.live.interface = state.live.channels[0].interface;
    state.live.channel = state.live.channels[0].channel;
    state.live.bitrate = state.live.channels[0].bitrate;
    state.live.frames = [];
    state.live.session = [];   // Session copy for offline playback after disconnect.
    state.live.capped = false;
    state.live.totalRx = 0; state.live.rate = 0; state.live.dropped = 0;
    state.live.loadPct = null; state.live.busErrors = 0; state.live.recvErrors = 0;
    state.live.queue = 0; state.live.queuePeak = 0; state.live.queueMax = 0;
    state.live.trimmedWindow = 0; state.live.trimmedSession = 0;
    state.live.latestTime = 0; state.live.windowCutTime = null;
    state.live.lastStatsWall = null;
    state.live.lastRxWall = performance.now();
    state.live.channels.forEach(function (c) { c.lastRxWall = state.live.lastRxWall; });
    state.frames = state.live.frames;
    state.framesById = new Map();
    state.time = 0; state.firstTime = 0; state.lastTime = 0; state.currentIndex = -1;
    state.allSeries = []; state.activeSeries = [];
    view.clearCursors();
    view.setData([], false);
    view.viewStart = 0; view.viewEnd = state.live.window;
    setFileChip('chipTrace', L10n.t('live_bus') + state.live.channels.map(function (c) { return channelLabelWithRate(c.label, c.bitrate); }).join(' · ') + ')', 'live · WS');
    $('summaryOpen').classList.add('hidden');
    $('ascOpen').classList.add('hidden');
    setLiveUI(true);
    if (!state.db && !rightVisible('receive') && !rightVisible('transmit')) {
      if (usesTabs()) state.right.tab = 'receive';
      state.right.selected.receive = true;
      state.right.minimized.receive = false;
      applyRightLayout();
    }
    updateTxUI(); renderTx(); updateRxChannelInfo([], []); renderReceive();
    clearInterval(state.live.timer);
    state.live.timer = setInterval(liveTick, 250);
  }
  var liveStopPromise = null;
  var disconnectTimer = null;
  function requestDisconnect() {
    if (liveConnecting && !state.live.on) {
      liveConnectGen++;   // invalidate the in-flight connection chain
      disconnectLive();
      L10n.notice($('liveStatus'), () => L10n.t('connection_canceled'));
      return;
    }
    if (disconnectTimer != null) return;
    var link = state.live.link;
    var pending = state.tx.cycle || txPendingAcks.length ||
      state.tx.rows.some(function (row) { return txStat(row).awaitingFinal; });
    if (!state.live.on || !link || (!pending && !state.live.drainOnStop)) {
      disconnectLive();
      L10n.notice($('liveStatus'), () => L10n.t('disconnected_2'));
      return;
    }
    // The bridge processes commands in order. Send both immediately, but
    // keep the socket readable for the final counts until closed or timeout.
    disconnectTimer = setTimeout(disconnectLive, 1000);
    L10n.notice($('liveStatus'), () => pending ? L10n.t('disconnecting_waiting_for_tx_confirmation') : L10n.t('disconnecting_draining_records'));
    $('txCycle').disabled = $('txSendOnce').disabled = true;
    if (state.tx.cycle && !txCancelCycle()) return;
    link.stop();
  }
  function disconnectLive() {
    recordReady = false;
    $('recordToggle').disabled = true;
    if (['BUSY','STOPPED','PAUSED','RECORDING'].includes(recordState)) {
      recordingUI('OFF', () => L10n.t('disconnected_recording_not_confirmed'));
      toast(() => L10n.t('export_unconfirmed_do_not_use_temporary'), true);
    } else recordingUI('OFF', '');
    var requested = disconnectTimer != null;
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
    if (requested) L10n.notice($('liveStatus'), () => L10n.t('disconnected_2'));
    if (state.live.link) {
      if (!requested) state.live.link.stop();
      state.live.link.close();
      state.live.link = null;  // handlers capture the generation of this attempt
    }
    if (state.live.on) stopLiveSession();
    setLiveConnecting(false);
    var owner = liveManager;
    liveManager = null;
    if (!owner) return liveStopPromise || Promise.resolve();
    var p = api('/api/bridge/stop', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: owner.ticket })
    }, 5000, owner.base).catch(function () {});
    liveStopPromise = p;
    p.then(function () { if (liveStopPromise === p) liveStopPromise = null; });
    return p;
  }
  // Freeze the recent session for Graphics and Receive.
  // Keep last values by ID and original frames for frame-by-frame mode.
  function freezeLiveSession() {
    var ses = state.live.session || [];
    var frames = ses.length ? ses.slice() : (state.live.frames || []).slice();
    if (!frames.length) return false;
    var d = new Date(), p2 = function (n) { return (n < 10 ? '0' : '') + n; };
    var clock = p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
    // Reader threads timestamp before enqueueing. Restore chronological
    // order for playback; stable sort preserves equal-time arrival order.
    frames.sort(function (a, b) { return a.time - b.time; });
    var selected = liveChannelByKey(state.live.rxFilter);
    var trimmed = state.live.trimmedSession;
    var entry = { get name() { return L10n.t('live_session') + ' ' + clock; }, frames: frames,
      meta: { format: 'live', labels: state.live.channels.map(function (c) { return c.label; }),
        selected: selected ? selected.index + 1 : null, trimmed: trimmed },
      get detail() { return frames.length + (" " + L10n.t('frames_live')) + (trimmed ? (" " + L10n.t('session_trimmed_3') + " ") + trimmed : ''); } };
    state.traces.push(entry);
    state.traceIndex = state.traces.length - 1;
    state.live.session = [];
    setFrames(frames, entry.meta);
    // Leave the cursor at the last frame on disconnect.
    state.time = state.lastTime;
    view.setCurrentTime(state.time);
    view.clampCursors();
    view.scheduleRender();
    // Bound retained live sessions across repeated connections.
    var liveIdx = [];
    state.traces.forEach(function (t, i) { if (t.meta && t.meta.format === 'live') liveIdx.push(i); });
    while (liveIdx.length > 10) {
      var cut = liveIdx.shift();
      if (cut === state.traceIndex) continue;
      state.traces.splice(cut, 1);
      if (cut < state.traceIndex) state.traceIndex--;
      liveIdx = liveIdx.map(function (i) { return i > cut ? i - 1 : i; });
    }
    return true;
  }
  // Keep the reconciliation result with this trace, not the most recent
  // summary. A later connection can replace every live counter.
  function historyStatus(L) {
    var verified = !!(L.drainOnStop && L.historyDrained && !L.rejected && L.channels.length);
    var rx = 0, tx = 0, known = true;
    L.channels.forEach(function (ch) {
      var s = L.channelStats.find(function (item) { return item.key === ch.key; });
      if (!s || !Number.isSafeInteger(s.dropped) || s.dropped < 0 ||
          !Number.isSafeInteger(s.tx_dropped) || s.tx_dropped < 0) {
        known = verified = false;
        return;
      }
      rx += s.dropped;
      tx += s.tx_dropped;
      if (ch.rxSeen + s.dropped !== s.total || ch.txSeen + s.tx_dropped !== s.tx_confirmed) verified = false;
    });
    return { verified: verified, rx: known ? rx : null, tx: known ? tx : null,
      rejected: L.rejected || 0, failed: L.channels.some(function (ch) { return ch.state === 'error'; }) };
  }

  function currentAscTrace() {
    var tr = state.traces[state.traceIndex];
    return !state.live.on && tr && tr.ascStatus && tr.frames === state.traceFrames && tr.frames.length ? tr : null;
  }

  function bindAscExport() {
    var dialog = $('ascDialog'), save = $('ascSave'), note = $('ascNote'), job;
    function describe(tr) {
      var s = tr.ascStatus, trimmed = tr.meta.trimmed;
      var partial = !!(trimmed || s.rx || s.tx || s.rejected || s.failed);
      var warnings = [];
      if (partial) warnings.push(L10n.t('incomplete_record'));
      if (!s.verified) warnings.push(L10n.t('final_batch_unconfirmed_frames_may_be'));
      if (s.failed) warnings.push(L10n.t('channel_disconnected_unexpectedly'));
      if (s.rejected) warnings.push((L10n.t('unknown_channel_rejected') + " ") + s.rejected + (" " + L10n.t('frames')));
      $('ascScope').textContent = tr.name + (" " + L10n.t('retained_across_channels') + " ") + tr.frames.length + (" " + L10n.t('frames_independent_of_filters_and_playback'));
      $('ascCounts').textContent = (L10n.t('session_trimmed') + " ") + trimmed + (" " + L10n.t('frames_reported_software_drops_rx') + " ") + (s.rx ?? L10n.t('unknown')) +
        (" " + L10n.t('tx_records') + " ") + (s.tx ?? L10n.t('unknown')) + (" " + L10n.t('adapter_drops_unknown'));
      $('ascWarning').textContent = warnings.join(' · ');
      return partial;
    }
    L10n.onChange(function () { if (job && dialog.open) describe(job.trace); });
    $('ascOpen').onclick = function () {
      var tr = currentAscTrace();
      if (!tr) return;
      var partial = describe(tr);
      L10n.notice(note, '');
      save.disabled = false;
      job = { trace: tr, partial: partial };
      dialog.showModal();
    };
    dialog.onkeydown = function (e) { if (e.key === 'Escape') e.stopPropagation(); };
    dialog.onclose = function () { if (!dialog.open) { job = null; L10n.notice(note, ''); } };
    save.onclick = async function () {
      if (!job || save.disabled) return;
      var active = job, tr = active.trace, s = tr.ascStatus;
      function current() { return dialog.open && job === active && currentAscTrace() === tr; }
      save.disabled = true;
      try {
        var parts = await Parsers.encodeClassicAsc(tr.frames, async function (progress) {
          L10n.notice(note, () => (L10n.t('generating') + " ") + Math.floor(progress * 100) + '%');
          if (window.scheduler && window.scheduler.yield) await window.scheduler.yield();
          else await new Promise(function (resolve) { setTimeout(resolve, 0); });
          return current();
        });
        if (!current() || !parts) {
          if (job === active && dialog.open) L10n.notice(note, () => L10n.t('session_changed_no_output'));
          return;
        }
        parts.splice(1, 0, '// retained=' + tr.frames.length + ' trimmed=' + tr.meta.trimmed +
          ' rx_dropped_reported=' + (s.rx ?? 'unknown') + ' tx_records_dropped_reported=' + (s.tx ?? 'unknown') +
          ' rejected=' + s.rejected + ' channel_failure=' + Number(s.failed) +
          ' final_counts=' + (s.verified ? 'matched' : 'unconfirmed') + ' adapter_loss=unknown\r\n');
        var link = document.createElement('a');
        link.download = 'session-' + tr.frames.length + (active.partial ? '-partial' : '') +
          (s.verified ? '' : '-unverified') + '.asc';
        var url = URL.createObjectURL(new Blob(parts, { type: 'text/plain;charset=utf-8' }));
        setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
        link.href = url;
        link.click();
        dialog.close();
      } catch (err) {
        if (current()) L10n.notice(note, () => L10n.t('export_failed') + L10n.errorText(err));
      }
    };
  }

  var lastSummary;
  function sessionSummary(L, status, ended) {
    function count(n) { return Number.isFinite(n) ? n : L10n.t('unknown'); }
    var verified = (status || historyStatus(L)).verified;
    var history = L.drainOnStop ? (verified ? L10n.t('final_batch_verified') : L10n.t('final_batch_unconfirmed_session_may_be')) :
      L10n.t('last_bridge_stats_may_predate_disconnection');
    var lines = [
      (L10n.t('session_ended') + " ") + (ended || new Date()).toLocaleString(L10n.locale),
      (L10n.t('page_totals_include_evictions_window_trimmed') + " ") + count(L.trimmedWindow) + (" " + L10n.t('frames_session_trimmed') + " ") + count(L.trimmedSession) + (" " + L10n.t('frames_3')),
      history + L10n.t('tx_confirmation_indicates_bridge_success_only')
    ];
    L.channels.forEach(function (ch) {
      var stats = L.channelStats.find(function (s) { return s.key === ch.key; }) || {};
      lines.push('', ch.label + (ch.interface === 'demo' ? ' · ' + L10n.t('demo_only') : (" " + L10n.t('hardware'))) +
        (" " + L10n.t('page_rx') + " ") + count(ch.rxSeen) + ' · TX ' + count(ch.txSeen) +
        (" " + L10n.t('software_rx_drops') + " ") + count(stats.dropped) + (" " + L10n.t('confirmed_tx') + " ") + count(stats.tx_confirmed) +
        (" " + L10n.t('tx_log_drops_4') + " ") + count(stats.tx_dropped));
    });
    return lines.join('\n');
  }
  function stopLiveSession() {
    clearInterval(state.live.timer);
    state.live.timer = 0;
    state.live.on = false;
    txFailPendingAcks(() => L10n.t('disconnected_transmission_unconfirmed'));
    var status = historyStatus(state.live);
    // Retain only scalar counters needed to switch languages after disconnect.
    var live = state.live;
    lastSummary = {
      ended: new Date(), status: status,
      channels: live.channels.map(c => ({label:c.label, interface:c.interface, key:c.key, rxSeen:c.rxSeen, txSeen:c.txSeen})),
      channelStats: live.channelStats.slice(), trimmedWindow: live.trimmedWindow,
      trimmedSession: live.trimmedSession, drainOnStop: live.drainOnStop
    };
    $('summaryText').value = sessionSummary(lastSummary, status, lastSummary.ended);
    $('summaryOpen').classList.remove('hidden');
    var kept = freezeLiveSession();
    if (kept) state.traces[state.traceIndex].ascStatus = status;
    state.live.interface = ''; state.live.channel = ''; state.live.bitrate = 0;
    state.live.channels = []; state.live.channelStats = []; state.live.rxFilter = 'all';
    state.live.frames = [];
    if (!kept) {
      state.frames = []; state.framesById = new Map();
      state.allSeries = []; state.activeSeries = [];
      view.setData([], false);
      $('statusFrames').textContent = L10n.t('frames_0');
    }
    setLiveUI(false);
    if (!kept) updateRxChannelInfo([], []);
    updateTxUI(); renderTx();
    refreshFileChips();
    renderSelected();
    renderReceive(true);
  }
  // Times are in seconds at microsecond resolution. Keep equal-time frames
  // on the inclusive left edge even if floating subtraction rounds up.
  function visibleStart(L) {
    return L.latestTime - (L.window || 10) - 1e-9;
  }
  function limitLiveWindow(L) {
    var arr = L.frames, required = arr.length - 200000;
    if (required <= 0) return;
    var edge = visibleStart(L), target = arr.length - 150000, drop = 0;
    // Only reclaim padding in chunks. Never assume merged channels are sorted.
    while (drop < target && arr[drop].time < edge) drop++;
    // Preserve the newest contiguous arrival suffix. Report any clipped
    // interval until the latest removed timestamp is outside the viewport.
    while (drop < required) {
      var t = arr[drop++].time;
      if (L.windowCutTime == null || t > L.windowCutTime) L.windowCutTime = t;
    }
    trimLiveWindow(drop);
  }
  function trimLiveWindow(drop) {
    var L = state.live;
    for (var i = 0; i < drop; i++) {
      var frame = L.frames[i], ch = L.channels[frame.channel - 1];
      if (!ch) continue;
      if (frame.dir === 'Tx') ch.txWindow--;
      else ch.rxWindow--;
    }
    L.frames.splice(0, drop);
    L.trimmedWindow += drop;
    rxScanIndex = Math.max(0, rxScanIndex - drop);
    rxChronEnd = Math.max(0, rxChronEnd - drop);
    rxFloor = Math.max(0, rxFloor - drop);
    // Filter rendering tracks array indices. After eviction, invalidate the
    // old end index or newly arrived frames may never be appended.
    if (rxFilterRender.source === L.frames) {
      rxFilterRender.start = Math.max(0, rxFilterRender.start - drop);
      rxFilterRender.end = Math.max(0, rxFilterRender.end - drop);
      var list = $('rxList');
      if (list && list.querySelectorAll) {
        Array.prototype.forEach.call(list.querySelectorAll('.rx-row-filter'), function (row) {
          var fi = Number(row.dataset.fi) - drop;
          if (fi < 0) {   // Evicted frame, drop the corresponding row.
            rxFrameById.delete(Number(row.dataset.rid));
            if (row.remove) row.remove();
            else if (row.parentNode) row.parentNode.removeChild(row);
          } else row.dataset.fi = fi;
        });
      }
    }
  }
  function liveOnFrames(items) {
    if (!state.live.on || !items || !items.length) return;
    var receivedAt = performance.now();
    var arr = state.live.frames, ses = state.live.session;
    for (var i = 0; i < items.length; i++) {
      var f = items[i];
      // New bridges emit each confirmed send as src:'tx'; a driver
      // own-echo of the same frame (dir Tx without src) would double it.
      if (f.dir === 'Tx' && !f.src && state.live.link && state.live.link.supportsTxStats) continue;
      var chan = f.channel_key != null ? liveChannelByKey(f.channel_key) :
        state.live.channels[f.ch == null ? 0 : f.ch];
      if (!chan && state.live.channels.length) {
        state.live.rejected++;
        continue;
      }
      chan = chan ||
        { key: channelKeyFor(state.live.interface, state.live.channel), index: 0,
          interface: state.live.interface, channel: state.live.channel,
          bitrate: state.live.bitrate, label: shortChannelLabel(state.live.channel) };
      if (f.dir === 'Tx') {
        chan.txSeen++;
        chan.txWindow++;
      } else {
        chan.rxSeen++;
        chan.rxWindow++;
        chan.lastRxWall = state.live.lastRxWall = receivedAt;
      }
      var fr = {
        time: f.t, channel: chan.index + 1, id: f.id, extended: !!f.ext,
        channelKey: chan.key,
        channelLabel: chan.label,
        channelRaw: chan.key,
        busLabel: txBusFullLabel(chan),
        dir: f.dir || 'Rx', dlc: f.dlc, bus: f.fd ? 'CAN FD' : 'CAN', fd: !!f.fd, brs: !!f.brs, data: f.data
      };
      if (f.rtr) { fr.rtr = true; fr.data = []; }
      // Readers timestamp before enqueueing. Keep arrival order but never rewind the display.
      if (Number.isFinite(f.t) && f.t > state.live.latestTime) state.live.latestTime = f.t;
      arr.push(fr);
      ses.push(fr);            // Share frame objects between rolling display and session history.
    }
    limitLiveWindow(state.live);
    // Trim in chunks to avoid shifting the entire buffer on every batch.
    // This limits main-thread stalls and downstream backpressure.
    if (ses.length > 300000 + 8192) {
      var sesDrop = ses.length - 300000;
      ses.splice(0, sesDrop);
      state.live.trimmedSession += sesDrop;
      if (!state.live.capped) {
        state.live.capped = true;
        toast(() => L10n.t('older_records_removed_at_the_300'));
      }
    }
  }
  function liveTick() {
    if (!state.live.on) return;
    updateLiveStatsBar();   // Update the Rx age even on silent channels.
    var arr = state.live.frames;
    if (!arr.length) return;
    var last = state.live.latestTime;
    var win = state.live.window || 10;
    var cutoff = last - win - 5;
    var drop = 0;
    while (drop < arr.length && arr[drop].time < cutoff) drop++;
    if (drop > 0) trimLiveWindow(drop);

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
    $('beginInfo').textContent = L10n.t('start_2') + view.viewStart.toFixed(3);
    $('endInfo').textContent = L10n.t('end_2') + view.viewEnd.toFixed(3);
    $('divInfo').textContent = L10n.t('step_3') + (win / 10).toFixed(3) + ' s';
    $('statusRange').textContent = L10n.t('window_duration') + win + ' s';
  }

  // Short CANn display form for any channel identity: PCAN_USBBUS2 -> CAN2,
  // socketcan can0 -> CAN1, zero-based device index "0" -> CAN1, log
  // channel 2 -> CAN2. Names without a usable number (COM3, demo, plain
  // interface names) fall back to sequential numbering (single live bus
  // is CAN1). The raw name is kept elsewhere for hover titles / row keys.
  function shortChannelLabel(raw, fallbackIndex) {
    var fallback = 'CAN' + ((fallbackIndex || 0) + 1);
    if (raw == null || raw === '') return fallback;
    if (typeof raw === 'number') return isFinite(raw) && raw >= 1 ? 'CAN' + Math.trunc(raw) : fallback;
    var text = String(raw).trim();
    if (!text) return fallback;
    var m = /USBBUS(\d+)$/i.exec(text) || /^CAN[\s_-]?(\d+)$/.exec(text);
    if (m) return 'CAN' + Math.max(1, parseInt(m[1], 10));
    m = /^can(\d+)$/.exec(text);            // socketcan names are zero-based
    if (m) return 'CAN' + (parseInt(m[1], 10) + 1);
    if (/^\d+$/.test(text)) return 'CAN' + (parseInt(text, 10) + 1);
    if (/^COM\d+$/i.test(text)) return fallback;   // serial port, not a CAN index
    m = /(\d+)$/.exec(text);
    if (m && parseInt(m[1], 10) >= 1) return 'CAN' + parseInt(m[1], 10);
    return fallback;
  }
  function rxChannelLabel(f) {
    if (f && f.channelLabel) return shortChannelLabel(f.channelLabel);
    return shortChannelLabel(f && f.channel != null ? f.channel : 1);
  }
  function rxDir(f) { return f && f.dir === 'Tx' ? 'Tx' : 'Rx'; }
  function rxDirHtml(f) {
    var dir = rxDir(f);
    return '<span class="rx-dir' + (dir === 'Tx' ? ' rx-dir-tx' : '') + '" title="' +
      (dir === 'Tx' ? L10n.t('local_tx_confirmed') : L10n.t('bus_rx')) + '">' + dir.toUpperCase() + '</span>';
  }
  function rxChannelTitle(f) {
    var title = L10n.t('channel_3') + (f && f.busLabel ? f.busLabel : rxChannelLabel(f));
    if (f && f.dir) title += ' · ' + f.dir;
    return title;
  }
  // Receive header channel identity + multi-channel filter. The filter is
  // the same single-channel selection as the log channel selector (analysis
  // never mixes same-ID frames across channels); single-channel sources
  // still name their channel here and in every row.
  function updateRxChannelInfo(channels, frames) {
    var info = $('rxChannelInfo'), wrap = $('rxChannelFilterWrap'), sel = $('rxChannelFilter');
    if (!info) return;
    if (state.live.on && state.live.channels.length) {
      var liveChans = state.live.channels || [];
      info.textContent = L10n.t('channel_3') + liveChans.map(function (c) { return channelLabelWithRate(c.label, c.bitrate); }).join(' · ');
      info.title = L10n.t('source_channel') +
        liveChans.map(function (c) { return c.label + ' ' + txBusFullLabel(c); }).join(L10n.punct(';'));
      if (wrap && wrap.classList) wrap.classList.toggle('hidden', liveChans.length <= 1);
      if (sel && sel.replaceChildren && document.createElement) {
        sel.replaceChildren();
        var allOpt = document.createElement('option');
        allOpt.value = 'all'; allOpt.textContent = (L10n.t('all_signals') + " ") + liveChans[0].label + L10n.punct(')');
        allOpt.selected = state.live.rxFilter === 'all';
        sel.appendChild(allOpt);
        liveChans.forEach(function (c) {
          var opt = document.createElement('option');
          opt.value = c.key; opt.textContent = channelLabelWithRate(c.label, c.bitrate);
          opt.selected = state.live.rxFilter === c.key;
          sel.appendChild(opt);
        });
      }
      return;
    }
    if (!channels || !channels.length) {
      info.textContent = L10n.t('channel');
      if (wrap && wrap.classList) wrap.classList.add('hidden');
      return;
    }
    var label = null;
    (frames || []).some(function (f) {
      if ((f.channel == null ? 1 : f.channel) === state.traceChannel) {
        label = rxChannelLabel(f);
        return true;
      }
      return false;
    });
    if (!label) label = state.traceLabels.get(state.traceChannel);
    info.textContent = (state.traceAll ? L10n.t('all_signals_2') : L10n.t('channel_3')) + label +
      (channels.length > 1 ? (L10n.t('separator') + " ") + channels.length + (" " + L10n.t('channels')) : '');
    if (wrap && wrap.classList) wrap.classList.toggle('hidden', channels.length <= 1);
    if (sel && sel.replaceChildren && document.createElement) {
      sel.replaceChildren();
      addAllChannelsOption(sel, channels);
      channels.forEach(function (ch, i) {
        var opt = document.createElement('option');
        opt.value = String(i);
        opt.textContent = state.traceLabels.get(ch);
        opt.selected = !state.traceAll && ch === state.traceChannel;
        sel.appendChild(opt);
      });
    }
  }
  function addAllChannelsOption(sel, channels) {
    if (channels.length < 2) return;
    var opt = document.createElement('option');
    opt.value = '-1';
    opt.textContent = (L10n.t('all_signals') + " ") + state.traceLabels.get(channels[0]) + L10n.punct(')');
    opt.selected = state.traceAll;
    sel.appendChild(opt);
  }
  function switchTraceChannelByIndex(index) {
    if (state.live.on) return;
    var selector = $('traceChannel');
    var channels = [];
    try { channels = JSON.parse(selector.dataset.channels || '[]'); } catch (e) { /* keep empty */ }
    var all = index === -1 && channels.length > 1;
    if (!channels.length || (!all && channels[index] == null)) return;
    state.traceAll = all;
    state.traceChannel = channels[all ? 0 : index];
    stopPlayback(false);
    view.clearCursors();
    setFrames(state.traceFrames, {}, true);
    renderReceive(true);
  }
  function setTraceChannels(frames, preserve) {
    if (state.traceFrames !== frames) {
      if ($('bookmarkDialog').open) $('bookmarkDialog').close();
      state.traceFrames = frames;
      updateBookmarkButton();
    }
    var labels = state.traceLabels = new Map();
    // Keep silent buses selectable even if their last frames were trimmed.
    if (state.frozenMeta && state.frozenMeta.labels && frames.length) {
      state.frozenMeta.labels.forEach(function (name, i) { labels.set(i + 1, name); });
    }
    frames.forEach(function (f) {
      var ch = f.channel == null ? 1 : f.channel;
      if (!labels.has(ch)) labels.set(ch, f.channelLabel ? rxChannelLabel(f) : shortChannelLabel(ch));
    });
    var channels = Array.from(labels.keys());
    channels.sort(function (a, b) { return String(a).localeCompare(String(b), undefined, { numeric: true }); });
    if (!preserve) {
      state.traceAll = !!state.frozenMeta && channels.length > 1 && state.frozenMeta.selected == null;
      state.traceChannel = state.frozenMeta ? state.frozenMeta.selected : null;
    }
    if (!channels.includes(state.traceChannel)) state.traceChannel = channels[0] ?? null;
    var selector = $('traceChannel');
    selector.replaceChildren();
    addAllChannelsOption(selector, channels);
    channels.forEach(function (ch, i) {
      var opt = document.createElement('option');
      opt.value = String(i); opt.textContent = state.traceLabels.get(ch);
      opt.selected = !state.traceAll && ch === state.traceChannel;
      selector.appendChild(opt);
    });
    selector.dataset.channels = JSON.stringify(channels);
    $('traceChannelLabel').classList.toggle('hidden', channels.length <= 1);
    updateRxChannelInfo(channels, frames);
    return channels;
  }

  function setFrames(frames, meta, preserveChannel) {
    if (!preserveChannel) state.frozenMeta = meta && meta.format === 'live' ? meta : null;
    var channels = setTraceChannels(frames, preserveChannel);
    if (channels.length > 1 && !state.traceAll) frames = frames.filter(function (f) { return (f.channel == null ? 1 : f.channel) === state.traceChannel; });
    state.frames = frames; buildFrameIndex();
    state.firstTime = frames.length ? frames[0].time : 0;
    state.lastTime = frames.length ? frames[frames.length - 1].time : 0;
    state.time = state.firstTime; state.currentIndex = -1; state.stepIndex = null;
    rebuildSeries();
    $('traceFilter').value = ''; applyFilter();
    updatePlot(false); renderSelected();
    frameLabels(frames);
  }
  function frameLabels(frames) {
    $('beginInfo').textContent = L10n.t('start_2') + state.firstTime.toFixed(6);
    $('endInfo').textContent = L10n.t('end_2') + state.lastTime.toFixed(6);
    $('divInfo').textContent = L10n.t('step_3') + ((state.lastTime - state.firstTime) / 10).toFixed(3) + ' s';
    $('statusFrames').textContent = L10n.t('frames_4') + frames.length +
      (state.frozenMeta && state.frozenMeta.trimmed ? (" " + L10n.t('session_trimmed_3') + " ") + state.frozenMeta.trimmed : '');
    $('statusFrames').title = '';
    $('statusFrames').classList.toggle('status-warn', !!(state.frozenMeta && state.frozenMeta.trimmed));
    $('statusMessages').textContent = L10n.t('messages_3') + (state.db ? state.db.messages.length : 0);
    $('statusRange').textContent = L10n.t('range_3') + state.firstTime.toFixed(2) + ' – ' + state.lastTime.toFixed(2) + ' s';
  }
  function databaseLabels(cur) {
    $('statusDb').textContent = cur
      ? L10n.t('database_3') + cur.name + ' (' + cur.detail + ')'
      : L10n.t('database');
    var issues = cur && cur.db.issues || [];
    $('statusDb').title = issues.join('\n');
    if (issues.length) $('statusDb').textContent += ' · ⚠ ' + issues.length + (" " + L10n.t('restrictions'));
  }
  function makeDemo() {
    var dbcText = [
      'BU_: BCM', 'BO_ 291 BCM_Status: 8 BCM',
      ' SG_ SON_FuelLevel_D : 0|4@1+ (1,0) [0|3] "" BCM',
      ' SG_ VehicleSpeed : 8|16@1+ (0.1,0) [0|200] "km/h" BCM',
      ' SG_ SensorDistance : 24|16@1+ (0.01,0) [0|60] "m" BCM',
      ' SG_ AmbientTemp : 40|8@1- (1,-40) [-40|85] "degC" BCM',
      'VAL_ 291 SON_FuelLevel_D 0 "OFF" 1 "Level 1" 2 "Level 2" 3 "Level 3" ;',
      ("CM_ BO_ 291 \"" + L10n.t('sample_0') + "\";"),
      ("CM_ SG_ 291 VehicleSpeed \"" + L10n.t('sample_1') + "\";"),
      ("CM_ SG_ 291 SensorDistance \"" + L10n.t('sample_2') + "\";"), ''
    ].join('\n');
    var db = Parsers.parseDatabase(dbcText, 'demo.dbc'), frames = [];
    // Only the built-in example uses translated comments. Imported data is opaque.
    [db.messages[0], db.signals[1], db.signals[2]].forEach((entry, i) => {
      Object.defineProperty(entry, 'comment', { get: () => L10n.t(['sample_0','sample_1','sample_2'][i]) });
    });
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
    toast(() => L10n.t('sample_loaded_1_dbc_message_1'));
  }

  /* Searchable guide */
  // Chapter order follows the guide. Keywords are search-only.
  var HELP, chapters, helpChapter;
  function setupGuide() {
    var index = chapters ? chapters.indexOf(helpChapter) : 0;
    HELP = L10n.guide();
    chapters = Array.from(new Set(HELP.map(function (e) { return e.cat; })));
    helpChapter = chapters[index];
    $('helpNav').replaceChildren();
    HELP.forEach(function (e) { e._t = (e.cat + ' ' + (e.keys || '') + ' ' + e.title + ' ' + e.body.replace(/<[^>]+>/g, ' ')).toLowerCase(); });
    chapters.forEach(function (cat, i) {
      var btn = document.createElement('button');
      btn.textContent = (i + 1) + '  ' + cat;
      btn.onclick = function () {
        helpChapter = cat;
        $('helpSearch').value = '';
        renderHelp('');
      };
      $('helpNav').appendChild(btn);
    });
  }
  // Match a subsequence without requiring consecutive characters.
  function helpFuzzy(q, text) {
    var qi = 0;
    for (var i = 0; i < text.length && qi < q.length; i++) {
      if (text.charAt(i) === q.charAt(qi)) qi++;
    }
    return qi >= q.length;
  }
  function helpHighlight(text, tokens) {
    var out = escapeHtml(text);
    tokens.forEach(function (tk) {
      if (!tk) return;
      var re = new RegExp(tk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      out = out.replace(re, function (m) { return '<mark>' + m + '</mark>'; });
    });
    return out;
  }
  function renderHelp(query) {
    var list = $('helpList');
    var tokens = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    list.scrollTop = 0;
    $('helpNav').querySelectorAll('button').forEach(function (btn, i) {
      btn.setAttribute('aria-current', String(!tokens.length && chapters[i] === helpChapter));
    });
    var hits = [];
    HELP.forEach(function (e, i) {
      if (!tokens.length && e.cat !== helpChapter) return;
      var ok = tokens.every(function (tk) { return e._t.indexOf(tk) >= 0 || helpFuzzy(tk, e._t); });
      if (!ok) return;
      // Rank full title matches ahead of title keywords and body matches.
      var score = 0, tl = e.title.toLowerCase();
      if (tokens.length && tokens.join(' ') && tl.indexOf(tokens.join(' ')) >= 0) score += 4;
      tokens.forEach(function (tk) { if (tl.indexOf(tk) >= 0) score += 2; else if (e._t.includes(tk)) score++; });
      hits.push({ e: e, i: i, score: score });
    });
    hits.sort(function (a, b) { return b.score - a.score || a.i - b.i; });
    $('helpCount').textContent = tokens.length
      ? hits.length + ' / ' + HELP.length + (" " + L10n.t('entries'))
      : (chapters.indexOf(helpChapter) + 1) + ' / ' + chapters.length + (" " + L10n.t('chapters'));
    if (!hits.length) {
      list.innerHTML = ("<div class=\"help-empty\">" + L10n.t('no_matches') + "<br>" + L10n.t('try_cursor_import_receive_or_live') + "</div>");
      return;
    }
    list.innerHTML = hits.map(function (h) {
      var e = h.e;
      var title = tokens.length ? helpHighlight(e.title, tokens) : escapeHtml(e.title);
      return '<div class="help-item"><div class="help-cat">' + escapeHtml(e.cat) + '</div>' +
        '<div class="help-title">' + title + '</div>' +
        '<div class="help-body">' + e.body + '</div></div>';
    }).join('');
    list.scrollTop = 0;
  }
  function openHelp() {
    helpChapter = chapters[0];
    $('helpDialog').classList.remove('hidden');
    $('helpSearch').value = '';
    renderHelp('');
    setTimeout(function () { $('helpSearch').focus(); }, 0);
  }
  function closeHelp() {
    $('helpDialog').classList.add('hidden');
    $('btnAbout').focus();
  }
  function readFile(file, cb) {
    if (!file) return;
    var r = new FileReader();
    r.onload = function () {
      var buf = r.result, text = '';
      // Try strict UTF-8 first, then GBK for older databases.
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      } catch (e) {
        try { text = new TextDecoder('gbk').decode(buf); }
        catch (e2) { text = new TextDecoder('utf-8').decode(buf); }
      }
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
      cb(text, file.name);
    };
    r.onerror = function () { toast(() => L10n.t('cannot_read_file'), true); };
    r.readAsArrayBuffer(file);
    return r;
  }

  // A later log choice (including a saved trace or Demo) supersedes a
  // pending read. Other file inputs have independent readers.
  var pendingTraceRead = null, pendingTraceParse = null;
  var connectionCancelledImport = false;
  // Paged sources stay outside the in-memory trace list. File names are
  // display labels only. Only the latest import may commit its first page.
  var clpViewer = null, clpActive = false;
  function leaveClp() {
    if (!clpActive) return;
    clpActive = false;
    clpViewer.clear();
    $('clpHost').hidden = $('exitClp').hidden = true;
    document.body.classList.remove('clp-mode');
    if (view) view.resize();
  }
  async function readClp(file) {
    if (state.live.on || liveConnecting) {
      toast(() => L10n.t('disconnect_before_offline_clp_playback'), true);
      return;
    }
    if (!window.ClpPlayback) {
      toast(() => L10n.t('missing_clp_reader_check_clp_js'), true);
      return;
    }
    var job = pendingTraceParse = {}, button = $('cancelTraceImport');
    button.textContent = L10n.t('cancel_clp_import');
    button.classList.remove('hidden');
    try {
      var source = await window.ClpPlayback.prepare(file, job);
      if (pendingTraceParse !== job || state.live.on || liveConnecting) return;
      var host = $('clpHost');
      if (!clpViewer) clpViewer = window.ClpPlayback.create(host);
      stopPlayback(false);
      clpActive = true;
      host.hidden = $('exitClp').hidden = false;
      document.body.classList.add('clp-mode');
      clpViewer.commit(source);
      host.scrollTop = 0;
    } catch (err) {
      if (pendingTraceParse === job) toast(() => (L10n.t('clp_not_opened_current_log_kept') + " ") + L10n.errorText(err), true);
    } finally {
      if (pendingTraceParse === job) {
        pendingTraceParse = null;
        button.classList.add('hidden');
      }
    }
  }
  function cancelTraceRead() {
    var reading = pendingTraceRead && pendingTraceRead.readyState === FileReader.LOADING;
    var cancelled = !!(pendingTraceParse || reading);
    if (pendingTraceParse) {
      pendingTraceParse.cancelled = true;
      pendingTraceParse = null;
      $('cancelTraceImport').classList.add('hidden');
    }
    if (reading) pendingTraceRead.abort();
    return cancelled;
  }
  // FileReader's loadend fires while parsing is suspended. Keep a separate
  // identity until the entire trace is ready to replace the current one.
  async function parseLargeAsc(text, name, cb) {
    var job = {}, source = state.traceFrames, parsed;
    var button = $('cancelTraceImport'), tasks = new MessageChannel();
    pendingTraceParse = job;
    button.textContent = L10n.t('cancel_import_0');
    button.classList.remove('hidden');
    try {
      parsed = await Parsers.parseTraceAsync(text, name, async function (progress) {
        button.textContent = (L10n.t('cancel_import_2') + " ") + Math.floor(progress * 100) + '%';
        // Queue an ordinary task so input and animation can run between batches.
        await new Promise(function (resolve) {
          tasks.port1.onmessage = resolve;
          tasks.port2.postMessage(null);
        });
        return pendingTraceParse === job;
      });
    } catch (err) {
      if (pendingTraceParse === job) toast(() => L10n.t('log_parse_failed') + L10n.errorText(err), true);
    } finally {
      tasks.port1.close();
      tasks.port2.close();
      if (pendingTraceParse === job) {
        pendingTraceParse = null;
        button.classList.add('hidden');
      } else parsed = null;
    }
    if (parsed && source === state.traceFrames && !state.live.on && !liveConnecting) cb(parsed, name);
  }
  function readTraceFile(file, cb) {
    if (!file) return;
    if (state.live.on || liveConnecting) {
      toast(() => L10n.t('disconnect_the_bus_before_importing_a'), true);
      return;
    }
    cancelTraceRead();
    if (clpActive) clpViewer.interrupt();
    if (/\.clp$/i.test(file.name)) return readClp(file);
    var reader = pendingTraceRead = readFile(file, function (text, name) {
      if (state.live.on || liveConnecting) {
        toast(() => L10n.t('log_import_canceled_for_live_connection'), true);
        return;
      }
      if (/\.asc$/i.test(name) && text.length >= 256 * 1024)
        parseLargeAsc(text, name, cb);
      else {
        var parsed;
        try { parsed = Parsers.parseTrace(text, name); }
        catch (err) { toast(() => L10n.t('log_parse_failed') + L10n.errorText(err), true); return; }
        cb(parsed, name);
      }
    });
    reader.onloadend = function () {
      if (pendingTraceRead === reader) pendingTraceRead = null;
    };
  }

  /* Auto-fit imported content unless explicitly resized. */
  function setPanelW(id, w) {
    var el = $(id); if (!el) return;
    el.style.width = w + 'px'; el.style.flexBasis = w + 'px';
  }
  function autoFitWidths() {
    if (!state.db || !state.db.messages.length) return;
    var ctx = document.createElement('canvas').getContext('2d');
    ctx.font = '11px ' + getComputedStyle(document.body).fontFamily;

    // Use the longest message or signal name.
    if (!state.manualW.frames) {
      var maxName = '', maxSig = '';
      state.db.messages.forEach(function (m) {
        if (m.name.length > maxName.length) maxName = m.name;
        (m.signals || []).forEach(function (s) { if (s.name.length > maxSig.length) maxSig = s.name; });
      });
      var nameW = ctx.measureText(maxName).width;
      setPanelW('framePanel', Math.max(240, Math.min(460, 16 + 70 + nameW + 34 + 30 + 60)));
    }

    // Include selected signal names and source labels.
    if (!state.manualW.signals && state.selectedSigs.size) {
      var wSig = 0, wSrc = 0;
      state.selectedSigs.forEach(function (item) {
        wSig = Math.max(wSig, ctx.measureText(item.sig.name).width);
        wSrc = Math.max(wSrc, ctx.measureText((L10n.t('from') + " ") + hexId(item.msg.id) + ' · ' + item.msg.name).width);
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
      if (key) state.manualW[key] = true;   // Keep manual sizing on subsequent imports.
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
    $('exitClp').onclick = function () {
      cancelTraceRead();
      leaveClp();
      $('btnLoadTrace').focus();
    };
    document.addEventListener('visibilitychange', function () {
      if (clpActive) clpViewer.visibility();
    });
    $('btnLoadDbc').onclick = function () {
      if (clpActive) clpViewer.loadDb();
      else $('fileDbc').click();
    };
    var converter = $('convertDialog'), source = $('convertSource'), target = $('convertTarget'), job = 0;
    var trcVersion = $('trcVersion');
    target.onchange = function () {
      $('trcOutput').classList.toggle('hidden', target.value !== 'trc');
      L10n.notice($('convertNote'), '');
    };
    $('convertOpen').onclick = function () { closeDisplayMenus(); $('btnAbout').focus(); converter.showModal(); };
    converter.onclose = function () {
      job++;
      source.disabled = target.disabled = trcVersion.disabled = $('convertSave').disabled = false;
      source.value = '';
      L10n.notice($('convertNote'), '');
      trcVersion.value = '2.1';
      L10n.notice($('convertDetected'), () => L10n.t('auto_detect'));
    };
    source.onchange = async function () {
      var file = source.files[0], detected = $('convertDetected');
      L10n.notice(detected, () => L10n.t('auto_detect'));
      L10n.notice($('convertNote'), '');
      if (!file) return;
      target.value = /\.asc$/i.test(file.name) ? 'trc' : 'asc';
      target.onchange();
      try {
        var header = await file.slice(0, 16384).text();
        if (source.files[0] !== file) return;
        var fmt = Parsers.detectFormat(header, file.name);
        var v = fmt === 'trc' && /^\s*;\s*\$FILEVERSION\s*=\s*(\d+\.\d+)\s*$/im.exec(header);
        L10n.notice(detected, () => fmt === 'trc' ? 'PCAN TRC' + (v ? ' ' + v[1] : '') :
          fmt === 'asc' ? 'Vector ASC' : fmt === 'log' ? 'candump LOG' : L10n.t('unknown_2'));
      } catch (_) { if (source.files[0] === file) L10n.notice(detected, () => L10n.t('cannot_read_file_2')); }
    };
    $('convertSave').onclick = async function () {
      var file = source.files[0], note = $('convertNote'), id = ++job;
      if (!file || file.size > 48 * 1024 * 1024) { L10n.notice(note, () => L10n.t('choose_a_log_up_to_48')); return; }
      source.disabled = target.disabled = trcVersion.disabled = this.disabled = true;
      L10n.notice(note, () => L10n.t('reading'));
      try {
        var text = await file.text();
        if (job !== id) return;
        var result = await Parsers.convertTrace(text, file.name, target.value, async function (progress) {
          L10n.notice(note, () => (L10n.t('converting') + " ") + Math.floor(progress * 100) + '%');
          await new Promise(resolve => setTimeout(resolve, 0));
          return job === id;
        }, {
          trcVersion: trcVersion.value,
          confirmRx: () => window.confirm(L10n.t('trc_1_0_lacks_direction_and'))
        });
        if (!result || job !== id) return;
        var link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob(result.parts, {type:'text/plain'}));
        link.download = file.name.replace(/\.[^.]+$/, '') + '-converted.' + target.value;
        link.click();
        setTimeout(function () { URL.revokeObjectURL(link.href); }, 30000);
        const {count, formatNotice} = result;
        L10n.notice(note, () => (L10n.t('generated') + " ") + count + (" " + L10n.t('frames')) + (formatNotice() ? ' · ' + formatNotice() : ''));
      } catch (error) {
        if (job === id) L10n.notice(note, () => L10n.errorText(error));
      } finally {
        if (job === id) source.disabled = target.disabled = trcVersion.disabled = this.disabled = false;
      }
    };
    $('btnLoadTrace').onclick = function () { $('fileTrace').click(); };
    $('btnDemo').onclick = function () { closeDisplayMenus(); loadDemo(); };
    $('controlMode').onchange = function () { showControls(this.value); };
    $('otherMode').onclick = function () { showControls($('controlMode').value === 'play' ? 'record' : 'play'); };
    $('btnStart').onclick = function () {
      if (state.playing) stopPlayback(false, true);
      else startPlayback(paused ? state.mode : 'standard');
    };
    $('btnAnimate').onclick = function () { startPlayback('animate'); };
    $('btnStop').onclick = function () { stopPlayback(true); toast(() => L10n.t('stopped_and_returned_to_start')); };
    $('btnStep').onclick = stepPlayback;
    $('selSpeed').onchange = function () {
      if (this.value === 'all') { state.instant = true; state.speed = 1; toast(() => L10n.t('all_data_press_play_to_show')); }
      else { state.instant = false; state.speed = parseFloat(this.value); }
    };
    $('chkLoop').onchange = function () { state.loop = this.checked; };
    $('traceChannel').onchange = function () {
      switchTraceChannelByIndex(Number(this.value));
    };
    function readAnimateMs(el) {
      var v = parseInt(el.value, 10);
      if (!isFinite(v) || v < 1) v = 1;
      if (v > 10000) v = 10000;
      state.animateMs = v;
    }
    $('numAnimate').oninput = function () { readAnimateMs(this); };   // Update as the user types.
    $('numAnimate').onchange = function () { readAnimateMs(this); if (String(state.animateMs) !== this.value) this.value = state.animateMs; };
    function setFocusMode(on) {
      // Restore Graphics before entering full screen.
      if (on) {
        var R = state.right;
        var dirty = !R.selected.image || R.minimized.image || R.maximized;
        R.selected.image = true; R.minimized.image = false; R.maximized = null;
        if (dirty) applyRightLayout();
      }
      document.querySelector('.graphics-panel').classList.toggle('focused', on);
      document.body.classList.toggle('focus-mode', on);
      if (!on) setDrawer(null);
      var btn = $('btnFullscreen');
      btn.classList.toggle('active', on);
      btn.querySelector('.lbl').textContent = on ? L10n.t('exit_full_screen') : L10n.t('full_screen');
      requestAnimationFrame(function () { view.resize(); });
    }
    // Full-screen drawers allow signal selection.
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
    // Shared collapsed rail.
    function updateRail() {
      var f = $('framePanel').classList.contains('collapsed');
      var s = $('selectedPanel').classList.contains('collapsed');
      $('railFrames').classList.toggle('hidden', !f);
      $('railSignals').classList.toggle('hidden', !s);
      $('panelRail').classList.toggle('show', f || s);
    }
    function setCollapsed(which, on) {
      autoFolded.delete(which);
      var p = $(which === 'frames' ? 'framePanel' : 'selectedPanel');
      p.classList.toggle('collapsed', on);
      $(which === 'frames' ? 'resizer1' : 'resizer2').classList.toggle('hidden', on);
      updateRail();
      view.resize();
    }
    // Use the existing rail on compact screens. Restore only panels folded
    // by this breakpoint, and respect manual changes made while compact.
    var compact = window.matchMedia('(max-width: 1130px)');
    var autoFolded = new Set();
    function compactPanels() {
      if (document.body.classList.contains('focus-mode')) return;
      ['frames', 'signals'].forEach(function (which) {
        var panel = $(which === 'frames' ? 'framePanel' : 'selectedPanel');
        if (compact.matches && !panel.classList.contains('collapsed')) {
          setCollapsed(which, true);
          autoFolded.add(which);
        } else if (!compact.matches && autoFolded.delete(which)) {
          setCollapsed(which, false);
        }
      });
    }
    compact.addEventListener('change', compactPanels);
    compactPanels();
    $('railFrames').onclick = function () { setCollapsed('frames', false); };
    $('railSignals').onclick = function () { setCollapsed('signals', false); };
    // Collapse selected signals.
    $('btnCollapseSelected').onclick = function () {
      if (document.body.classList.contains('drawer-signals')) { setDrawer(null); return; }
      setCollapsed('signals', !$('selectedPanel').classList.contains('collapsed'));
    };
    // File chips open the imported file lists.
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
    // Graphics full screen hides the sidebars and title bar.
    $('btnFullscreen').onclick = function () { setFocusMode(!document.querySelector('.graphics-panel').classList.contains('focused')); };
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (!$('helpDialog').classList.contains('hidden')) { closeHelp(); return; }
      if ($('filterDialog').open) return;
      if (document.querySelector('.dd.open')) return;   // Close the menu before leaving full screen.
      if (document.querySelector('.graphics-panel').classList.contains('focused')) setFocusMode(false);
    });

    $('chipA').onclick = function () { view.toggleCursorMode('A'); };
    $('chipB').onclick = function () { view.toggleCursorMode('B'); };
    $('btnFit').onclick = function () { view.zoomReset(); };   // Reset both axes.
    $('btnZoomSelect').onclick = function () {
      view.setToolMode(view.toolMode === 'select' ? null : 'select');
      if (view.toolMode === 'select') toast(() => L10n.t('drag_boxes_to_zoom_click_again'));
    };
    $('btnFitX').onclick = function () { view.fitX(); };
    $('btnFitY').onclick = function () { view.fitY(); };
    // Keep title-bar and full-screen display options synchronized.
    function syncDisplayOpts() {
      var map = { grid: view.showGrid, follow: state.follow, enumAxis: view.showEnumAxis };
      Array.prototype.forEach.call(document.querySelectorAll('[data-opt]'), function (el) {
        var v = map[el.dataset.opt];
        if (v != null) el.checked = !!v;
      });
    }
    function setDisplayOpt(key, on) {
      if (key === 'grid') { view.showGrid = on; view.scheduleRender(); }
      else if (key === 'follow') state.follow = on;
      else if (key === 'enumAxis') {
        view.showEnumAxis = on;
        view.relayoutRanges();
        toast(() => on ? L10n.t('show_dbc_labels_on_the_y') : L10n.t('show_numeric_y_labels'));
      }
      syncDisplayOpts();
    }
    document.addEventListener('change', function (e) {
      var el = e.target;
      if (!el || !el.dataset || !el.dataset.opt) return;
      // Keep the menu open for successive changes.
      setDisplayOpt(el.dataset.opt, el.checked);
    });
    function closeDisplayMenu(d) {
      d.classList.remove('open');
      d.querySelector('.dd-btn').setAttribute('aria-expanded', 'false');
      var pop = d.querySelector('.dd-pop');
      if (pop) pop.classList.add('hidden');
    }
    function closeDisplayMenus() {
      Array.prototype.forEach.call(document.querySelectorAll('.dd.open'), closeDisplayMenu);
    }
    // Leave a short delay to cross the gap between button and menu.
    // Keep the panel open while the pointer remains inside.
    Array.prototype.forEach.call(document.querySelectorAll('.dd'), function (d) {
      if (d.id === 'ddFilterSchemes') return;   // Filter presets use outside clicks and explicit close.
      var leaveTimer = null;
      d.addEventListener('mousemove', function () { clearTimeout(leaveTimer); });
      d.addEventListener('mouseleave', function () {
        clearTimeout(leaveTimer);
        leaveTimer = setTimeout(function () {
          if (!d.querySelector('.dd-pop :focus-visible')) closeDisplayMenu(d);
        }, 220);
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('.dd-btn'), function (btn) {
      if (btn.closest('.dd').id === 'ddFilterSchemes') return;   // Filter presets have their own handler.
      btn.setAttribute('aria-expanded', 'false');
      btn.onkeydown = function (e) {
        if (e.key !== 'ArrowDown') return;
        e.preventDefault();
        if (!btn.closest('.dd').classList.contains('open')) btn.click();
        btn.closest('.dd').querySelector('.dd-pop :is(button,input,a)').focus();
      };
      btn.onclick = function (e) {
        e.stopPropagation();
        var dd = btn.closest('.dd'), pop = dd.querySelector('.dd-pop');
        var willOpen = pop.classList.contains('hidden');
        closeDisplayMenus();
        if (willOpen) { btn.setAttribute('aria-expanded', 'true'); pop.classList.remove('hidden'); dd.classList.add('open'); }
      };
    });
    document.addEventListener('mousedown', function (e) {
      if (!e.target.closest || !e.target.closest('.dd')) closeDisplayMenus();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      var open = document.querySelector('.dd.open .dd-btn');
      if (open) { closeDisplayMenus(); open.focus(); }
    });
    document.addEventListener('focusin', function (e) {
      var open = document.querySelector('.dd.open');
      if (open && !open.contains(e.target)) closeDisplayMenus();
    });
    $('ddLayoutPop').onclick = function (e) {
      var btn = e.target.closest('[data-preset]');
      if (!btn) return;
      var R = state.right;
      if (usesTabs() && R.tab) { R.selected[R.tab] = true; R.minimized[R.tab] = false; }
      if (btn.dataset.preset === 'auto') R.sizes = {};
      R.maximized = null;
      setPreset(btn.dataset.preset);
      saveLayout();
      closeDisplayMenus();
      $('btnLayout').focus();
      applyRightLayout();
      renderReceive();
    };
    syncDisplayOpts();
    $('btnHelp').onclick = function () { closeDisplayMenus(); openHelp(); };
    setupGuide();
    $('helpClose').onclick = closeHelp;
    // Retain the guide position when reopened.
    (function () {
      var modal = $('helpDialog'), box = modal.querySelector('.help-box'), head = box.querySelector('.modal-head');
      var dragging = false, sx = 0, sy = 0, tx = 0, ty = 0;
      head.addEventListener('mousedown', function (e) {
        if (e.target.closest('button')) return;
        var m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(box.style.transform || '');
        tx = m ? parseFloat(m[1]) : 0; ty = m ? parseFloat(m[2]) : 0;
        sx = e.clientX - tx; sy = e.clientY - ty;
        dragging = true;
        e.preventDefault();
      });
      document.addEventListener('mousemove', function (e) {
        if (!dragging) return;
        var maxX = Math.max(0, (window.innerWidth - box.offsetWidth) / 2);
        var maxY = Math.max(0, (window.innerHeight - box.offsetHeight) / 2);
        tx = Math.max(-maxX, Math.min(maxX, e.clientX - sx));
        ty = Math.max(-maxY, Math.min(maxY, e.clientY - sy));
        box.style.transform = 'translate(' + tx + 'px, ' + ty + 'px)';
      });
      document.addEventListener('mouseup', function () { dragging = false; });
    })();
    $('helpDialog').addEventListener('mousedown', function (e) {
      if (e.target.id === 'helpDialog') closeHelp();
    });
    $('helpSearch').addEventListener('input', function () { renderHelp(this.value); });
    $('helpSearch').addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.stopPropagation(); closeHelp(); }
    });
    $('btnRealBus').onclick = function () {
      if (clpActive) clpViewer.interrupt();
      openLiveDialog();
    };
    bindLiveDialogResize();
    if (!onCloudPage()) {
      var link = $('bridgeDownload');
      link.href = 'https://canoe-like.pages.dev/bridge.zip';
      link.title = L10n.t('download_bridge_from_the_official_site');
      link.rel = 'noreferrer';
    }
    $('liveClose').onclick = closeLiveDialog;
    $('liveDialog').addEventListener('mousedown', function (e) {
      if (e.target.id === 'liveDialog') closeLiveDialog();
    });
    $('liveConnect').onclick = connectLive;
    function recordCommand(event, command) {
      if (!event.isTrusted || !recordReady || disconnectTimer != null || !state.live.on) return;
      var ws = state.live.link.ws;
      if (!ws || ws.readyState !== 1) return;
      ws.send(JSON.stringify({cmd:'record_' + command}));
      recordingUI('BUSY', () => command === 'export' ? L10n.t('choose_a_local_save_location_stay') : L10n.t('processing_stay_connected'));
    }
    $('recordToggle').onclick = e => recordCommand(e,
      recordState === 'RECORDING' ? 'pause' : recordState === 'PAUSED' ? 'resume' : 'start');
    $('recordStop').onclick = e => recordCommand(e, 'stop');
    $('recordExport').onclick = e => recordCommand(e, 'export');
    try {
      var entries = JSON.parse(localStorage.getItem(historyKey));
      if (Array.isArray(entries)) exportsList = entries.filter(x => x && typeof x.path === 'string' &&
        Number.isInteger(x.count) && Number.isFinite(x.time)).slice(0, 10);
    } catch (_) {}
    displayExports();
    $('historyClose').onclick = function () { closeDisplayMenus(); $('historyButton').focus(); };
    $('historyList').onclick = async function (e) {
      var btn = e.target.closest('[data-copy-export]');
      if (!btn) return;
      var path = exportsList[btn.dataset.copyExport].path;
      try { await navigator.clipboard.writeText(path); toast(() => L10n.t('path_copied')); }
      catch (_) { window.prompt(L10n.t('copy_the_export_path'), path); }
    };
    $('grantRetry').onclick = function () { probeManager(); };
    $('lnkSetupHelp').onclick = function () { closeLiveDialog(); openHelp(); };
    $('btnDetectDevices').onclick = function () { detectLiveDevices(); };
    $('hwYes').onclick = function () { answerDemo(true); };
    $('hwNo').onclick = function () { answerDemo(false); };
    $('liveIface').onchange = function () { updateDeviceHint(false); };
    $('liveChannelChoices').addEventListener('change', function (e) {
      syncLiveChannelSelection();
      updateLiveChannelSummary();
      var row = e.target.closest ? e.target.closest('[data-live-channel-key]') : null;
      if (!row || e.target.type === 'checkbox') return;
      var customInput = row.querySelector('.live-channel-custom-rate');
      if (e.target.tagName === 'SELECT' && customInput) {
        customInput.classList.toggle('hidden', e.target.value !== 'custom');
        if (e.target.value === 'custom') { customInput.focus(); return; }
      }
      var rate = liveChannelRowBitrate(row);
      if (!rate) return;
      liveLastBitrate = rate;
      if (mgrOk) detectLiveDevices({ bitrate: rate });
    });
    // Custom bitrate typing: refresh the summary (with rate) live, without
    // re-probing devices on every keystroke (that stays on change/blur).
    $('liveChannelChoices').addEventListener('input', function () {
      syncLiveChannelSelection();
      updateLiveChannelSummary();
    });
    $('liveChannelDropdownBtn').addEventListener('click', function () {
      var panel = $('liveChannelPanel');
      var open = panel.hidden;
      panel.hidden = !open;
      this.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    document.addEventListener('mousedown', function (e) {
      var dd = $('liveChannelDropdown'), panel = $('liveChannelPanel');
      if (!dd || !panel || panel.hidden) return;
      if (!dd.contains(e.target)) {
        panel.hidden = true;
        $('liveChannelDropdownBtn').setAttribute('aria-expanded', 'false');
      }
    });
    $('liveChannelDropdown').addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      $('liveChannelPanel').hidden = true;
      $('liveChannelDropdownBtn').setAttribute('aria-expanded', 'false');
      $('liveChannelDropdownBtn').focus();
    });
    $('liveManualBitrate').onchange = function () {
      var custom = this.value === 'custom';
      $('liveManualCustomBitrate').classList.toggle('hidden', !custom);
      if (custom) { $('liveManualCustomBitrate').focus(); return; }
      try {
        var settings = manualBitrateSettings();
        if (mgrOk) detectLiveDevices(settings);
      } catch (e) { /* standard rates always parse */ }
    };
    $('liveManualCustomBitrate').onchange = function () {
      try {
        var settings = manualBitrateSettings();
        if (mgrOk) detectLiveDevices(settings);
      } catch (e) { /* reported on connect */ }
    };
    $('liveManualCustomBitrate').onkeydown = function (event) {
      if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); connectLive(); }
    };
    window.addEventListener('beforeunload', function () {
      if (liveManager) {
        try { navigator.sendBeacon(liveManager.base + '/api/bridge/stop',
          JSON.stringify({ ticket: liveManager.ticket })); } catch (e) {}
      }
    });
    bindAscExport();
    $('summaryOpen').onclick = function () {
      L10n.notice($('summaryNote'), '');
      $('summaryDialog').showModal();
    };
    $('summaryCopy').onclick = async function () {
      var field = $('summaryText');
      field.focus();
      field.select();
      try {
        await navigator.clipboard.writeText(field.value);
        L10n.notice($('summaryNote'), () => L10n.t('copied'));
      } catch (err) {
        L10n.notice($('summaryNote'), () => L10n.t('press_ctrl_c_or_c_to'));
      }
    };
    $('quickStop').onclick = txStopCycle;
    $('liveDisconnect').onclick = requestDisconnect;
    $('healthToggle').onclick = function () {
      var panel = $('busHealth');
      panel.hidden = !panel.hidden;
      this.setAttribute('aria-expanded', String(!panel.hidden));
      renderBusHealth(state.live);
      view.resize();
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
      var del = e.target.closest('.del-btn');
      if (del) { togglePick(del.dataset.del); return; }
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
      list.addEventListener('scroll', positionSigSplitter);   // Follow the signal rows when scrolling.
    })();
    setupResizer('resizer1', $('framePanel'), 200, 620, 'frames');
    setupResizer('resizer2', $('selectedPanel'), 190, 520, 'signals');

    $('fileDbc').addEventListener('change', function (e) {
      readFile(e.target.files[0], function (text, name) {
        var db = Parsers.parseDatabase(text, name);
        if (!db.messages.length) { toast(() => L10n.t('no_messages_found_check_the_dbc'), true); return; }
        var exists = state.dbs.some(function (x) { return x.name === name; });
        var entry = addDb(name, db), issues = db.issues || [];
        toast(() => (exists ? L10n.t('replaced_database') : L10n.t('imported_database')) + name +
          L10n.punct('(') + db.messages.length + (" " + L10n.t('messages_4') + " ") + db.signals.length + (" " + L10n.t('signals_3')) +
          (issues.length ? ' · ' + db.issues[0] : '') +
          (entry.txChange.stopped ? (" " + L10n.t('cyclic_tx_stopped_review_and_reselect')) :
            entry.txChange.invalidated ? (" " + L10n.t('tx_rows_deselected_review_and_reselect')) : ''),
          !!(issues.length || entry.txChange.stopped || entry.txChange.invalidated));
      });
      e.target.value = '';
    });
    $('cancelTraceImport').onclick = cancelTraceRead;
    $('fileTrace').addEventListener('change', function (e) {
      readTraceFile(e.target.files[0], function (parsed, name) {
        if (!parsed.frames.length) {
          toast(() => L10n.t('no_valid_frames') + parsed.meta.skipped + (" " + L10n.t('unknown_lines')) + parsed.meta.unsupported + (" " + L10n.t('unsupported_lines')), true);
          return;
        }
        var exists = state.traces.some(function (x) { return x.meta?.format !== 'live' && x.name === name; });
        if (state.live.on) disconnectLive();
        addTrace(name, parsed.frames, parsed.meta); autoFitWidths();
        toast(() => (exists ? L10n.t('replaced_log') : L10n.t('imported_log')) + name + L10n.punct('(') + parsed.frames.length + (" " + L10n.t('frames')) +
          (parsed.meta.skipped ? L10n.punct(';') + parsed.meta.skipped + (" " + L10n.t('unknown_lines_2')) : '') +
          (parsed.meta.unsupported ? L10n.punct(';') + parsed.meta.unsupported + (" " + L10n.t('unsupported_lines_2')) : '') + L10n.punct(')'),
          !!(parsed.meta.skipped || parsed.meta.unsupported));
      });
      e.target.value = '';
    });
  }

  /* ---------- right side: Image / Receive / Transmit ---------- */
  var rxIds = new WeakMap(), rxFrameById = new Map(), rxNextId = 1, rxExpanded = new Set(), rxLastRender = 0;
  var rxOverwrite = true, rxIdExpanded = new Set(), rxSort = '', rxNameRanks = new Map();
  var rxSource = null, rxLatest = new Map(), rxOrder = [], rxScanIndex = 0;
  var rxRowEls = new Map(), rxLastOrderLen = 0;   // Cache rows by ID to avoid repeated table queries.
  var rxChronEnd = 0, rxChronSource = null, rxTxTotal = 0;
  var rxFloor = 0, rxFloorSource = null;   // Clear boundary for this source.
  // Receive filter state.
  var RX_FILTER_STORE = 'canoeLike.rxFilters';
  var rxFilter = { schemes: [], active: '', selected: '' };
  var filterChecked = new Set(), filterActiveKeys = new Set(), filterSigs = new Map(), filterSigsDb = null;
  var filterExpanded = new Set(), filterHits = new Map();
  var rxFilterHeadOriginal = null, rxFilterRender = { source: null, start: 0, end: 0, rows: 0 };

    // Only one filter preset can be active at once.
    // State lives in the enclosing scope for the render and event handlers.
    function closeFilterSchemesMenu() {
      $('filterSchemesPop').classList.add('hidden');
      $('filterSchemesBtn').setAttribute('aria-expanded', 'false');
    }
    function saveRxFilterStore() {
      try {
        sessionStorage.setItem(RX_FILTER_STORE, JSON.stringify({
          schemes: rxFilter.schemes, active: rxFilter.active
        }));
      } catch (_) {}
    }
    function loadRxFilterStore() {
      try {
        var raw = sessionStorage.getItem(RX_FILTER_STORE);
        if (!raw) return;
        var data = JSON.parse(raw);
        if (!data || !Array.isArray(data.schemes)) return;
        // Validate persisted filters one key at a time.
        // Invalid keys would break signal lookup during startup
        // because syncFilterUI runs before the initial render.
        var seen = new Set(), schemes = [];
        data.schemes.forEach(function (s) {
          if (!s || typeof s.name !== 'string' || !s.name.trim() || !Array.isArray(s.keys)) return;
          if (seen.has(s.name)) return;
          var keys = [], keySeen = new Set();
          s.keys.forEach(function (key) {
            if (typeof key !== 'string' || keySeen.has(key)) return;
            var bar = key.indexOf('|');
            if (bar <= 0 || bar === key.length - 1) return;
            var id = Number(key.slice(0, bar));
            if (!Number.isSafeInteger(id) || id < 0) return;
            keySeen.add(key); keys.push(key);
          });
          seen.add(s.name);
          schemes.push({ name: s.name, keys: keys });
        });
        rxFilter.schemes = schemes;
        rxFilter.active = typeof data.active === 'string' &&
          schemes.some(function (s) { return s.name === data.active; }) ? data.active : '';
        rxFilter.selected = rxFilter.active;
      } catch (_) {
        rxFilter.schemes = []; rxFilter.active = ''; rxFilter.selected = '';
      }
    }
    function rxFilterScheme(name) {
      for (var i = 0; i < rxFilter.schemes.length; i++) if (rxFilter.schemes[i].name === name) return rxFilter.schemes[i];
      return null;
    }
    function nextFilterName() {
      var n = 1;
      while (rxFilterScheme(L10n.t('filter_2') + n)) n++;
      return L10n.t('filter_2') + n;
    }
    function buildFilterSigs() {
      filterSigs = new Map();
      var db = state.db;
      filterSigsDb = db;
      if (!db) return;
      filterActiveKeys.forEach(function (key) {
        if (typeof key !== 'string') return;   // Skip malformed keys without blocking startup.
        var bar = key.indexOf('|'), id = Number(key.slice(0, bar)), token = key.slice(bar + 1);
        if (!Number.isFinite(id)) return;
        var msg = null;
        for (var i = 0; i < db.messages.length; i++) if (db.messages[i].id === id) { msg = db.messages[i]; break; }
        if (!msg || !msg.signals) return;
        for (var j = 0; j < msg.signals.length; j++) {
          if (signalToken(msg.signals[j]) === token) {
            if (!filterSigs.has(id)) filterSigs.set(id, []);
            filterSigs.get(id).push(msg.signals[j]);
            break;
          }
        }
      });
    }
    function syncFilterUI() {
      var on = !!rxFilter.active, btn = $('rxFilter'), off = $('rxFilterOff');
      btn.classList.toggle('active', on);
      btn.textContent = on ? (L10n.t('filter_3') + " ") + rxFilter.active : L10n.t('filter');
      btn.title = on ? L10n.t('active_filter') + rxFilter.active + L10n.t('click_to_manage') : L10n.t('save_filters_and_show_only_selected');
      off.classList.toggle('hidden', !on);
      $('rxOverwriteWrap').classList.toggle('hidden', on);
      $('rxPager').classList.add('hidden');
      var head = $('rxList').closest('.rx-body').querySelector('.rx-head');
      if (head) {
        if (on) {
          if (!head.classList.contains('rx-head-filter')) {
            // Restore the original header nodes. Sorting and column resizing
            // depend on attached listeners, which a round trip through innerHTML
            // would discard when switching the filter off.
            if (!rxFilterHeadOriginal) rxFilterHeadOriginal = Array.prototype.slice.call(head.childNodes);
            head.classList.add('rx-head-filter');
            head.innerHTML =
              ("<span data-col=\"time\">" + L10n.t('time') + "<i class=\"col-resizer\" data-resize-col=\"rx:time\" title=\"" + L10n.t('resize_time_column_double_click_to') + "\"></i></span>") +
              ("<span data-col=\"channel\">" + L10n.t('channel_2') + "<i class=\"col-resizer\" data-resize-col=\"rx:channel\" title=\"" + L10n.t('resize_channel_column_double_click_to_2') + "\"></i></span>") +
              ("<span>" + L10n.t('signal_value') + "</span>");
          }
        } else if (rxFilterHeadOriginal && head.classList.contains('rx-head-filter')) {
          head.classList.remove('rx-head-filter');
          head.innerHTML = '';
          rxFilterHeadOriginal.forEach(function (node) { head.appendChild(node); });
        }
      }
      var sch = on ? rxFilterScheme(rxFilter.active) : null;
      filterActiveKeys = new Set(sch ? sch.keys : []);
      buildFilterSigs();
      rxFilterRender.source = null;
    }
    function renderFilterSchemes() {
      var box = $('filterSchemes');
      if (!rxFilter.schemes.length) {
        box.innerHTML = ("<div class=\"dd-item\" style=\"color:#8899a8;cursor:default\">" + L10n.t('no_saved_filters') + "</div>");
        $('filterSchemesLabel').textContent = L10n.t('filters');
        return;
      }
      $('filterSchemesLabel').textContent = (rxFilter.active ? rxFilter.active : L10n.t('filters')) + ' (' + rxFilter.schemes.length + ')';
      box.innerHTML = rxFilter.schemes.map(function (s) {
        var mark = s.name === rxFilter.active ? L10n.t('active') : (s.name === rxFilter.selected ? '✓' : '');
        return '<div class="dd-item filter-scheme-item" data-filter-name="' + escapeHtml(s.name) + '">' +
          '<span class="fn">' + escapeHtml(s.name) + '</span>' +
          '<span class="n">' + s.keys.length + (" " + L10n.t('signal') + "</span>") +
          (mark ? '<span class="on">' + mark + '</span>' : '') +
          ("<button class=\"filter-scheme-del\" type=\"button\" title=\"" + L10n.t('delete_filter') + " ") + escapeHtml(s.name) + '">×</button></div>';
      }).join('');
    }
    function renderFilterTree() {
      var db = state.db;
      if (!db || !db.messages.length) {
        $('filterTree').innerHTML = ("<div class=\"filter-empty\">" + L10n.t('no_dbc_sym_loaded') + "<br>" + L10n.t('import_a_database_above') + "</div>");
        return;
      }
      var q = $('filterSearch').value.trim().toLowerCase();
      filterHits = new Map();
      var wantId = null, hm = q.match(/^0x([0-9a-f]+)$/);
      if (hm) wantId = parseInt(hm[1], 16);
      var msgs = db.messages.filter(function (m) {
        var sigHits = [];
        if (q) (m.signals || []).forEach(function (s) {
          if (signalLabel(s).toLowerCase().indexOf(q) >= 0) sigHits.push(signalToken(s));
        });
        if (sigHits.length) filterHits.set(m.id, sigHits);
        return !q || (wantId != null && m.id % 0x80000000 === wantId) ||
          hexId(m.id).toLowerCase().indexOf(q) >= 0 ||
          (m.name || '').toLowerCase().indexOf(q) >= 0 || sigHits.length > 0;
      });
      if (!msgs.length) {
        $('filterTree').innerHTML = ("<div class=\"filter-empty\">" + L10n.t('no_matching_messages_or_signals') + "</div>");
        return;
      }
      var html = [];
      msgs.forEach(function (m) {
        var sigs = m.signals || [], hits = filterHits.get(m.id);
        var expanded = filterExpanded.has(m.id) || !!hits;
        var shown = hits ? sigs.filter(function (s) { return hits.indexOf(signalToken(s)) >= 0; }) : sigs;
        html.push('<div class="filter-block"><div class="filter-msg">' +
          '<button class="expand-btn" type="button" data-filter-exp="' + m.id + ("\" title=\"" + L10n.t('toggle_message_signals') + "\">") +
          (expanded ? '▾' : '▸') + '</button>' +
          '<span class="idc">' + highlight(hexId(m.id), q) + '</span>' +
          '<span class="nm">' + highlight(m.name || '', q) + '</span>' +
          '<span class="cnt">' + sigs.length + (" " + L10n.t('signal') + "</span></div>"));
        if (expanded) {
          if (shown.length) {
            var allOn = shown.every(function (s) { return filterChecked.has(sigKey(m.id, signalToken(s))); });
            html.push('<label class="filter-sigs-all"><input type="checkbox" data-filter-all="' + m.id + '"' +
              (allOn ? ' checked' : '') + ("> " + L10n.t('select_all_in_message') + "</label>"));
            html.push('<div class="filter-sigs">' + shown.map(function (s) {
              var key = sigKey(m.id, signalToken(s));
              var tip = s.name + L10n.punct('(') + s.length + ' bit' + L10n.punct(')') + '\n' +
                (L10n.t('start_bit') + " ") + s.startBit + ' · ' +
                (s.byteOrder === 'little' ? 'Intel' : 'Motorola') + (s.signed ? (" " + L10n.t('signed')) : (" " + L10n.t('unsigned'))) + '\n' +
                (L10n.t('factor') + " ") + s.factor + (" " + L10n.t('offset') + " ") + s.offset + '\n' +
                (L10n.t('range_2') + " ") + s.min + ' ~ ' + s.max + (s.unit ? ' ' + s.unit : '') +
                (s.comment ? ("\n" + L10n.t('comment')) + s.comment : '');
              return '<div class="filter-sig-row"><label class="filter-sig">' +
                '<input type="checkbox" data-filter-sig="' + escapeHtml(key) + '"' +
                (filterChecked.has(key) ? ' checked' : '') + '>' +
                '<span class="nm" data-tip="' + escapeHtml(tip) + '" data-tipkey="' + escapeHtml(key) + '">' +
                highlight(s.name, q) + '</span>' +
                (s.comment ? '<span class="sig-cmt">' + escapeHtml(s.comment) + '</span>' : '') +
                '</label></div>';
            }).join('') + '</div>');
          } else html.push(("<div class=\"filter-empty\" style=\"padding:4px 10px 8px 30px;text-align:left\">" + L10n.t('no_signals') + "</div>"));
        }
        html.push('</div>');
      });
      $('filterTree').innerHTML = html.join('');
    }
    function stopRxFilter() {
      if (!rxFilter.active) return;
      rxFilter.active = '';
      saveRxFilterStore();
      syncFilterUI();
      renderReceive(true);
      toast(() => L10n.t('filter_off_showing_all_frames'));
    }
    $('rxFilter').onclick = function () {
      var sch = (rxFilter.selected && rxFilterScheme(rxFilter.selected)) ||
        (rxFilter.active && rxFilterScheme(rxFilter.active));
      if (sch) {
        filterChecked = new Set(sch.keys);
        rxFilter.selected = sch.name;
        $('filterName').value = sch.name;
      } else {
        filterChecked = new Set();
        rxFilter.selected = '';
        $('filterName').value = nextFilterName();
      }
      $('filterSearch').value = '';
      renderFilterTree();
      renderFilterSchemes();
      $('filterDialog').showModal();
    };
    $('rxFilterOff').onclick = stopRxFilter;
    $('filterStop').onclick = stopRxFilter;
    $('filterCancel').onclick = function () { $('filterDialog').close(); };
    $('filterSearch').oninput = renderFilterTree;
    $('filterClear').onclick = function () { $('filterSearch').value = ''; renderFilterTree(); $('filterSearch').focus(); };
    $('filterTree').onclick = function (e) {
      var btn = e.target.closest && e.target.closest('[data-filter-exp]');
      if (!btn) return;
      var id = Number(btn.dataset.filterExp);
      if (filterExpanded.has(id)) filterExpanded.delete(id); else filterExpanded.add(id);
      renderFilterTree();
    };
    $('filterTree').onchange = function (e) {
      var el = e.target;
      if (!el || !el.dataset) return;
      if (el.dataset.filterAll != null) {
        var block = el.closest('.filter-block');
        if (!block) return;
        Array.prototype.forEach.call(block.querySelectorAll('.filter-sig input'), function (cb) {
          if (el.checked) filterChecked.add(cb.dataset.filterSig); else filterChecked.delete(cb.dataset.filterSig);
          cb.checked = el.checked;
        });
        return;
      }
      if (el.dataset.filterSig != null) {
        if (el.checked) filterChecked.add(el.dataset.filterSig); else filterChecked.delete(el.dataset.filterSig);
        var block2 = el.closest('.filter-block'), all = block2 && block2.querySelector('[data-filter-all]');
        if (all && block2) {
          var cbs = block2.querySelectorAll('.filter-sig input');
          all.checked = cbs.length > 0 && Array.prototype.every.call(cbs, function (c) { return c.checked; });
        }
      }
    };
    $('filterSchemesBtn').onclick = function (e) {
      e.stopPropagation();
      var pop = $('filterSchemesPop'), willOpen = pop.classList.contains('hidden');
      pop.classList.toggle('hidden', !willOpen);
      $('filterSchemesBtn').setAttribute('aria-expanded', String(willOpen));
    };
    if (document.addEventListener) document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if ($('filterDialog').open && !$('filterSchemesPop').classList.contains('hidden')) {
        closeFilterSchemesMenu();
        e.stopPropagation();
      }
    });
    if (document.addEventListener) document.addEventListener('mousedown', function (e) {
      if (!e.target.closest || !e.target.closest('#ddFilterSchemes')) closeFilterSchemesMenu();
    });
    $('filterSchemesClose').onclick = function () { closeFilterSchemesMenu(); $('filterSchemesBtn').focus(); };
    $('filterSchemes').onclick = function (e) {
      var item = e.target.closest && e.target.closest('.filter-scheme-item');
      if (!item) return;
      var name = item.dataset.filterName;
      if (e.target.closest('.filter-scheme-del')) {
        rxFilter.schemes = rxFilter.schemes.filter(function (s) { return s.name !== name; });
        if (rxFilter.selected === name) rxFilter.selected = '';
        var wasActive = rxFilter.active === name;
        if (wasActive) rxFilter.active = '';
        saveRxFilterStore();
        renderFilterSchemes();
        if (wasActive) { syncFilterUI(); renderReceive(true); }
        toast(() => L10n.t('deleted_filter') + name + '」');
        return;
      }
      var sch = rxFilterScheme(name);
      if (!sch) return;
      rxFilter.active = name;
      rxFilter.selected = name;
      filterChecked = new Set(sch.keys);
      $('filterName').value = name;
      saveRxFilterStore();
      syncFilterUI();
      renderFilterTree();
      renderFilterSchemes();
      renderReceive(true);
      closeFilterSchemesMenu();
      toast(() => L10n.t('switched_to_filter') + name + '」');
    };
    $('filterNew').onclick = function () {
      filterChecked = new Set();
      rxFilter.selected = '';
      $('filterName').value = nextFilterName();
      renderFilterTree();
      renderFilterSchemes();
    };
    $('filterOverwrite').onclick = function () {
      var target = rxFilter.selected && rxFilterScheme(rxFilter.selected);
      if (!target) return toast(() => L10n.t('select_a_filter_to_overwrite_first'), true);
      var name = $('filterName').value.trim() || target.name;
      if (name !== target.name && rxFilterScheme(name)) return toast(() => L10n.t('a_filter_already_exists') + name + '」', true);
      var prev = target.name;
      target.name = name;
      target.keys = Array.from(filterChecked);
      if (rxFilter.active === prev) rxFilter.active = name;
      rxFilter.selected = name;
      saveRxFilterStore();
      renderFilterSchemes();
      if (rxFilter.active) { syncFilterUI(); renderReceive(true); }
      toast(() => L10n.t('overwrote') + name + '」');
    };
    $('filterApply').onclick = function () {
      if (!filterChecked.size) return toast(() => L10n.t('select_at_least_one_signal'), true);
      var name = $('filterName').value.trim() || nextFilterName();
      var keys = Array.from(filterChecked);
      var sch = rxFilterScheme(name);
      if (sch) sch.keys = keys;
      else { sch = { name: name, keys: keys }; rxFilter.schemes.push(sch); }
      rxFilter.active = name;
      rxFilter.selected = name;
      saveRxFilterStore();
      renderFilterSchemes();
      syncFilterUI();
      $('filterDialog').close();
      renderReceive(true);
      toast(() => L10n.t('applied_filter') + name + L10n.t('showing_selected_values_only'));
    };
    // Drag the filter title independently of the resize handle.
    (function () {
      var dlg = $('filterDialog'), bar = $('filterDrag');
      var dragging = false, ox = 0, oy = 0;
      bar.addEventListener('mousedown', function (e) {
        if (e.target.closest('button')) return;
        var r = dlg.getBoundingClientRect();
        dlg.style.margin = '0';
        dlg.style.left = r.left + 'px';
        dlg.style.top = r.top + 'px';
        ox = e.clientX - r.left;
        oy = e.clientY - r.top;
        dragging = true;
        e.preventDefault();
      });
      if (document.addEventListener) {
        document.addEventListener('mousemove', function (e) {
          if (!dragging) return;
          dlg.style.left = Math.max(0, Math.min(window.innerWidth - 80, e.clientX - ox)) + 'px';
          dlg.style.top = Math.max(0, Math.min(window.innerHeight - 40, e.clientY - oy)) + 'px';
        });
        document.addEventListener('mouseup', function () { dragging = false; });
      }
      $('filterDialogClose').onclick = function () { dlg.close(); };
    })();
    loadRxFilterStore();
  function clampNum(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function rightCell(id) {
    return id === 'image' ? $('viewImage') : id === 'receive' ? $('viewReceive') : $('viewTransmit');
  }
  function rightVisible(id) {
    var R = state.right;
    return R.selected[id] && !R.minimized[id] && (!R.maximized || R.maximized === id);
  }
  function usesTabs() {
    var R = state.right;
    return R.compact && R.compact.matches && R.preset === 'auto';
  }
  function defaultImageShare() {
    return state.right.preset === 'stack' ? 1 / 3 : state.right.preset === 'side' ? 0.5 : 0.55;
  }
  function setPreset(key) {
    var R = state.right;
    R.preset = ['default', 'stack', 'side'].includes(key) ? key : 'auto';
    var sizes = R.sizes[R.preset] || [];
    R.imageH = Number.isFinite(sizes[0]) ? clampNum(sizes[0], .15, .85) : defaultImageShare();
    R.recvW = Number.isFinite(sizes[1]) ? clampNum(sizes[1], .15, .85) : .5;
    $('rightViews').dataset.layout = R.preset;
    function orient(el, horizontal) {
      el.classList.toggle('right-split-h', horizontal);
      el.classList.toggle('right-split-v', !horizontal);
      el.title = L10n.t('drag_to_resize_2') + (horizontal ? L10n.t('height') : L10n.t('width')) + L10n.t('double_click_to_reset');
    }
    orient($('rightSplitH'), R.preset !== 'side');
    orient($('rightSplitV'), R.preset === 'stack' || R.preset === 'side');
  }
  function saveLayout() {
    var R = state.right;
    R.sizes[R.preset] = [R.imageH, R.recvW];
    try { localStorage.setItem('canoe.layout', JSON.stringify({ preset: R.preset, sizes: R.sizes })); } catch (_) {}
  }
  function applyRightLayout() {
    var R = state.right, max = R.maximized;
    // Compact tabs use a temporary single pane. Keep desktop split sizes and selections.
    var tabs = usesTabs();
    var activeLayout = R.preset === 'auto' ? (tabs ? null : 'default') : R.preset;
    document.querySelectorAll('[data-preset]').forEach(function (btn) {
      btn.setAttribute('aria-pressed', String(btn.dataset.preset === activeLayout));
    });
    if (tabs) {
      max = R.tab || max || ['image', 'receive', 'transmit'].find(rightVisible) || 'image';
      R.tab = max;
    }
    var vis = {
      image: rightVisible('image'),
      receive: rightVisible('receive'),
      transmit: rightVisible('transmit')
    };
    // No right-side views selected.
    var anyView = tabs || R.selected.image || R.selected.receive || R.selected.transmit;
    $('rightPanel').classList.toggle('hidden', !anyView);
    document.querySelector('.workspace').classList.toggle('no-right', !anyView);
    if (!anyView) exitFocusForLayout();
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
      var inRail = !tabs && R.selected[id] && R.minimized[id];
      anyMinimized = anyMinimized || inRail;
      var btn = document.querySelector('[data-view-restore="' + id + '"]');
      if (btn) btn.classList.toggle('hidden', !inRail);
      var sw = document.querySelector('.view-switch[data-view="' + id + '"]');
      if (sw) {
        var active = tabs ? id === max : R.selected[id];
        sw.classList.toggle('active', active);
        sw.setAttribute('aria-pressed', String(active));
        sw.classList.toggle('minimized', inRail);
      }
    });
    $('rightRail').classList.toggle('hidden', !anyMinimized);
    if (view) requestAnimationFrame(function () { view.resize(); });
  }
  // Exit full screen if all views are deselected.
  function exitFocusForLayout() {
    var gp = $('rightPanel');
    if (!gp.classList.contains('focused')) return;
    gp.classList.remove('focused');
    document.body.classList.remove('focus-mode', 'drawer-frames', 'drawer-signals');
    var fb = $('btnFullscreen');
    if (fb) {
      fb.classList.remove('active');
      var lb = fb.querySelector('.lbl');
      if (lb) lb.textContent = L10n.t('full_screen');
    }
  }
  function visibleRightCount() {
    var n = 0;
    ['image', 'receive', 'transmit'].forEach(function (id) { if (rightVisible(id)) n++; });
    return n;
  }
  function toggleRightView(id) {
    var R = state.right;
    if (usesTabs()) {
      R.tab = id;
    } else if (R.maximized) {
      R.maximized = null;
      R.selected[id] = true;
      R.minimized[id] = false;
    } else if (!R.selected[id]) {
      R.selected[id] = true;
      R.minimized[id] = false;
    } else if (R.minimized[id]) {
      // A minimized view is selected. Clicking its switch restores it.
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
    var R = state.right;
    var prefs;
    try { prefs = JSON.parse(localStorage.getItem('canoe.layout')); } catch (_) {}
    R.sizes = prefs && prefs.sizes && typeof prefs.sizes === 'object' ? prefs.sizes : {};
    setPreset(prefs && prefs.preset);
    R.compact = window.matchMedia('(max-width: 1000px)');
    R.compact.addEventListener('change', function () {
      R.tab = null;
      applyRightLayout();
      renderReceive();
    });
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
          var r = el.parentElement.getBoundingClientRect();
          var ratio = el.classList.contains('right-split-h')
            ? (ev.clientY - r.top) / Math.max(1, r.height)
            : (ev.clientX - r.left) / Math.max(1, r.width);
          var share = clampNum(ratio, .15, .85);
          R[kind === 'h' ? 'imageH' : 'recvW'] = share;
          rightCell(kind === 'h' ? 'image' : 'receive').style.flexBasis = (share * 100).toFixed(2) + '%';
          if (view) view.resize();
        }
        function up() {
          saveLayout();
          el.classList.remove('active');
          document.removeEventListener('mousemove', move);
          document.removeEventListener('mouseup', up);
        }
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', up);
      });
      el.addEventListener('dblclick', function () {
        if (kind === 'h') R.imageH = defaultImageShare();
        else R.recvW = .5;
        saveLayout();
        applyRightLayout();
      });
    }
    bindSplit($('rightSplitH'), 'h');
    bindSplit($('rightSplitV'), 'v');
  }

  function frameRid(f) {
    if (!rxIds.has(f)) {
      var id = rxNextId++;
      rxIds.set(f, id);
    }
    var rid = rxIds.get(f);
    rxFrameById.set(rid, f);
    return rid;
  }
  // Order expanded Rx signals by physical layout even on short frames.
  function rxLayoutOrder(sigs) {
    return sigs.map(function (sig) {
      var bits = Parsers.signalBits(sig, Infinity) || [];
      // Compare occupied bits in layout order, bit 7 to bit 0.
      var first = bits.reduce(function (pos, bit) { return Math.min(pos, bit ^ 7); }, Infinity);
      return { sig: sig, first: first };
    }).sort(function (a, b) { return a.first - b.first; })
      .map(function (entry) { return entry.sig; });
  }
  function rxSigsHtml(frame, sigs) {
    return sigs.map(function (sig) {
      var v = Parsers.decodeSignal(sig, frame.data);
      return '<div class="rx-sig"><span class="rx-sig-name">' + escapeHtml(sig.name) +
        '</span><span class="sig-equals">=</span><span class="rx-sig-val">' +
        escapeHtml(Parsers.formatValue(sig, v, Parsers.decodeRawSignal(sig, frame.data))) + '</span></div>';
    }).join('');
  }
  function rxFrameName(msg, f) {
    if (f.rtr) return 'RTR · DLC ' + f.dlc;
    if (!msg) return f.fd ? 'CAN FD' : '';
    if (msg.blocked) return msg.name + ' ⚠';
    var fd = !!(f.fd || f.bus === 'CAN FD');
    if (msg.fd != null && msg.fd !== fd) return msg.name + (" " + L10n.t('frame_format_mismatch'));
    if (!msg.mux) return msg.name + (Parsers.messageRxLengthMatches(msg, f.data, fd) ? '' : (" " + L10n.t('length_mismatch')));
    var b = Parsers.muxBranch(msg, f.data);
    return msg.name + (b ? ' · ' + b.label + ' [Mux ' + b.value + ']' : (" " + L10n.t('unknown_selector_or_length')));
  }
  function rxIdRank(key, desc) {
    // The key's high bit marks an extended frame. Sort by the actual numeric ID,
    // putting standard before extended for equal IDs in either direction.
    var id = (key % 0x80000000) * 2, extended = key >= 0x80000000 ? 1 : 0;
    return (desc ? -id : id) + extended;
  }
  function rxIdOrderStyle(key) {
    return '--rx-asc:' + rxIdRank(key, false) + ';--rx-desc:' + rxIdRank(key, true);
  }
  function buildRxNameRanks(messages) {
    var names = Array.from(new Set(Array.from(messages, function (msg) { return msg.name; })
      .filter(function (name) { return typeof name === 'string' && name.trim(); })));
    var compare = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' }).compare;
    names.sort(compare);
    var ranks = new Map(), rank = 0;
    names.forEach(function (name, i) {
      // Equal names share a rank, so the browser keeps their original arrival order.
      if (i && compare(names[i - 1], name) !== 0) rank++;
      ranks.set(name, rank);
    });
    return ranks;
  }
  function rxRowOrderStyle(key, msg) {
    var rank = msg && rxNameRanks.get(msg.name);
    return rxIdOrderStyle(key) + (rank != null ? ';--rx-name-asc:' + rank + ';--rx-name-desc:' + (-rank) : '');
  }
  function nextRxSort(mode, column) {
    return mode === column + '-asc' ? column + '-desc' : mode === column + '-desc' ? '' : column + '-asc';
  }
  function toggleRxSort(column) {
    rxSort = nextRxSort(rxSort, column);
    var list = $('rxList');
    if (rxSort) list.dataset.rxSort = rxSort;
    else delete list.dataset.rxSort;
    if (rxPageCache) {
      renderReceive(true);
      if (rxSort || !$('rxFollow').checked) $('rxBody').scrollTop = 0;
    }
    renderRxSort();
  }
  function renderRxSort() {
    [['Id', 'ID'], ['Name', L10n.t('name')]].forEach(function (pair) {
      var button = $('rxSort' + pair[0]), key = pair[0].toLowerCase();
      var asc = rxSort === key + '-asc', desc = rxSort === key + '-desc';
      button.classList.toggle('active', asc || desc);
      button.textContent = pair[1] + (asc ? ' ▲' : desc ? ' ▼' : '');
      button.setAttribute('aria-label', pair[1] + L10n.punct(':') + (asc ? L10n.t('ascending') : desc ? L10n.t('descending') : L10n.t('original_order')) + L10n.t('click_to_change_order'));
    });
  }
  // A frame pin is independent of playback and A/B sample-and-hold cursors.
  var pinnedFrame = null, pinnedMatch = null;
  // A channel filter creates a new array but retains the source frame objects.
  // Weak keys let removed logs and their bookmarks be collected together.
  var marksByTrace = new WeakMap();
  function traceBookmarks() {
    var source = state.traceFrames;
    if (!marksByTrace.has(source)) marksByTrace.set(source, new Map());
    return marksByTrace.get(source);
  }
  function bookmarkTarget(mark) {
    if (state.live.on || !mark) return null;
    var f = state.traceFrames[mark.index];
    return f && traceBookmarks().get(f) === mark ? f : null;
  }
  function saveBookmark(f, label) {
    label = label.trim();
    if (!label || label.length > 24) return L10n.t('enter_1_24_characters');
    var match = traceMatch(f);
    if (match.error) return match.error;
    var marks = traceBookmarks();
    if (!marks.has(f) && marks.size >= 8) return L10n.t('delete_a_bookmark_first_limit_8');
    var index = state.traceFrames.indexOf(f);
    if (index < 0) return L10n.t('original_frame_not_in_this_log');
    marks.set(f, { index: index, label: label });
    return '';
  }
  function updateBookmarkButton() {
    var count = traceBookmarks().size;
    var button = $('bookmarkOpen');
    button.classList.toggle('hidden', !pinnedFrame && !count);
    button.textContent = count ? (L10n.t('bookmarks') + " ") + count : L10n.t('bookmark');
  }
  function jumpBookmark(mark) {
    var f = bookmarkTarget(mark);
    if (!f) { $('bookmarkNote').textContent = L10n.t('original_frame_not_in_this_log'); return; }
    var channel = f.channel == null ? 1 : f.channel;
    if (channel !== state.traceChannel) {
      // Preflight before changing filters, which resets playback and cursors.
      var signal = traceSignalMatch(f);
      if (signal.error) { $('bookmarkNote').textContent = signal.error; return; }
      var index = JSON.parse($('traceChannel').dataset.channels).indexOf(channel);
      if (index < 0) { $('bookmarkNote').textContent = L10n.t('original_channel_unavailable'); return; }
      switchTraceChannelByIndex(index);
    }
    var match = traceMatch(f);
    if (match.error) { $('bookmarkNote').textContent = match.error; return; }
    $('bookmarkDialog').close();
    showTracePin(f, match);
  }
  function renderBookmarks() {
    var marks = traceBookmarks(), current = marks.get(pinnedFrame);
    $('bookmarkForm').hidden = !pinnedFrame;
    $('bookmarkLabel').value = current ? current.label : '';
    $('bookmarkSave').textContent = current ? L10n.t('update_label') : L10n.t('save');
    $('bookmarkNote').textContent = pinnedFrame ? $('tracePinText').textContent : L10n.t('click_a_trace_timestamp_to_add');
    var list = $('bookmarkList');
    list.replaceChildren();
    marks.forEach(function (mark, f) {
      var row = document.createElement('li');
      var jump = document.createElement('button');
      var info = document.createElement('small');
      var remove = document.createElement('button');
      var other = (f.channel == null ? 1 : f.channel) !== state.traceChannel;
      jump.textContent = mark.label;
      info.textContent = rxChannelLabel(f) + ' · ' + hexId(Parsers.frameKey(f)) +
        ' · ' + f.time.toFixed(6) + (" " + L10n.t('s_source_frame')) + (mark.index + 1) +
        (other ? (" " + L10n.t('switch_channel_and_reset_playback')) : '');
      jump.appendChild(info);
      jump.onclick = function () { jumpBookmark(mark); };
      remove.textContent = L10n.t('delete');
      remove.setAttribute('aria-label', (L10n.t('delete_bookmark') + " ") + mark.label);
      remove.onclick = function () {
        marks.delete(f);
        updateBookmarkButton();
        renderBookmarks();
        $('bookmarkClose').focus();
      };
      row.append(jump, remove);
      list.appendChild(row);
    });
  }
  function bindBookmarks() {
    var dialog = $('bookmarkDialog');
    $('bookmarkOpen').onclick = function () {
      if (state.live.on) return;
      renderBookmarks();
      dialog.showModal();
      if (pinnedFrame) { $('bookmarkLabel').focus(); $('bookmarkLabel').select(); }
    };
    $('bookmarkForm').onsubmit = function (e) {
      e.preventDefault();
      var error = saveBookmark(pinnedFrame, $('bookmarkLabel').value);
      if (error) { $('bookmarkNote').textContent = error; return; }
      updateBookmarkButton();
      dialog.close();
    };
    $('bookmarkClose').onclick = function () { dialog.close(); };
    dialog.onkeydown = function (e) { if (e.key === 'Escape') e.stopPropagation(); };
    dialog.onclose = function () {
      if (dialog.open) return;
      $('bookmarkList').replaceChildren();
      $('bookmarkLabel').value = '';
      $('bookmarkNote').textContent = '';
    };
  }
  function traceMatch(f) {
    if (state.live.on || !f || !Number.isFinite(f.time))
      return { get error() { return L10n.t('only_offline_trace_frames_can_be'); } };
    var index = lowerBoundTime(state.frames, f.time);
    while (index < state.frames.length && state.frames[index].time === f.time && state.frames[index] !== f) index++;
    if (state.frames[index] !== f) return { get error() { return L10n.t('frame_no_longer_in_this_log'); } };
    if ((f.channel == null ? 1 : f.channel) !== state.traceChannel)
      return { get error() { return (L10n.t('graphics_uses_another_channel_select') + " ") + rxChannelLabel(f) + (" " + L10n.t('first')); } };
    var match = traceSignalMatch(f);
    match.index = index;
    return match;
  }
  function traceSignalMatch(f) {
    var key = Parsers.frameKey(f);
    for (var i = 0; i < state.activeSeries.length; i++) {
      var sig = state.activeSeries[i].sig;
      if (sig.messageId !== key) continue;
      var value = frameValue(sig, f);
      if (Number.isFinite(value)) return { sig: sig, value: value };
    }
    return { get error() { return L10n.t('no_matching_curve_select_a_signal'); } };
  }
  function traceAt(t) {
    if (state.live.on || !Number.isFinite(t)) return null;
    for (var i = upperBoundTime(state.frames, t) - 1; i >= 0; i--) {
      var f = state.frames[i];
      if ((f.channel == null ? 1 : f.channel) === state.traceChannel) return f;
    }
    return null;
  }
  function openTracePane(id) {
    var R = state.right;
    if (document.body.classList.contains('focus-mode')) exitFocusForLayout();
    if (usesTabs()) R.tab = id;
    else {
      R.selected[id] = true;
      R.minimized[id] = false;
      if (R.maximized !== id) R.maximized = null;
    }
    applyRightLayout();
  }
  function clearTracePin() {
    if (!pinnedFrame) return;
    pinnedFrame = pinnedMatch = null;
    updateBookmarkButton();
    view.traceTime = null;
    $('tracePin').classList.add('hidden');
    view.scheduleRender();
  }
  function locateWave(f) {
    if (state.live.on || (rxOverwrite && !rxFilter.active)) return;
    var match = traceMatch(f);
    if (match.error) return toast(() => match.error, true);
    showTracePin(f, match);
  }
  function renderTracePin(f, match) {
    var text = rxChannelLabel(f) + ' · ' + hexId(Parsers.frameKey(f)) + ' · #' + (match.index + 1) +
      ' · ' + f.time.toFixed(6) + ' s · ' + signalLabel(match.sig) + ' ' + Parsers.formatValue(match.sig, match.value);
    $('tracePinText').textContent = $('tracePinText').title = text;
  }
  function showTracePin(f, match) {
    pinnedFrame = f;
    updateBookmarkButton();
    var span = view.viewEnd - view.viewStart;
    if (f.time < view.viewStart || f.time > view.viewEnd) {
      view.viewStart = f.time - span / 2;
      view.viewEnd = view.viewStart + span;
    }
    view.traceTime = f.time;
    pinnedMatch = match;
    renderTracePin(f, match);
    $('tracePin').classList.remove('hidden');
    openTracePane('image');
    $('traceReturn').focus({ preventScroll: true });
    view.scheduleRender();
  }
  function locateRow(f) {
    if (state.live.on) return;
    if (rxOverwrite && !rxFilter.active) return toast(() => L10n.t('turn_off_by_id_in_receive'), true);
    if (!f) return toast(() => L10n.t('no_frame_for_this_channel_before'), true);
    var rid = rxIds.get(f);
    var row = rid && $('rxList').querySelector('[data-rid="' + rid + '"]');
    if (!row || rxChronSource !== state.frames || rxFrameById.get(rid) !== f)
      return toast(() => L10n.t('frame_outside_trace_check_progress_cleared'), true);
    openTracePane('receive');
    row.scrollIntoView({ block: 'center', inline: 'nearest' });
    row.querySelector('.trace-link').focus({ preventScroll: true });
  }
  function rxRowHtml(f) {
    var key = Parsers.frameKey(f), msg = state.msgById.get(key);
    var sigs = Parsers.activeSignals(msg, f.data, f.fd || f.bus === 'CAN FD');
    var rid = frameRid(f), open = rxExpanded.has(rid) && sigs.length > 0;
    var html = '<div class="rx-row' + (rxDir(f) === 'Tx' ? ' rx-row-tx' : '') +
      '" data-rid="' + rid + '" data-dir="' + rxDir(f) + '" data-channel-key="' +
      escapeHtml(f.channelKey || f.channelRaw || '') + '" style="' + rxRowOrderStyle(key, msg) + '">' +
      '<div class="rx-main">' + (state.live.on ? '<span class="rx-time">' + f.time.toFixed(3) + '</span>' :
        ("<button class=\"rx-time trace-link\" title=\"" + L10n.t('locate_on_plot') + " ") + f.time.toFixed(6) + (" s\" aria-label=\"" + L10n.t('locate_on_plot') + " ") +
        escapeHtml(rxChannelLabel(f)) + ' ' + f.time.toFixed(6) + ' s">' + f.time.toFixed(3) + '</button>') +
      '<span class="rx-channel" title="' + escapeHtml(rxChannelTitle(f)) + '">' +
      escapeHtml(rxChannelLabel(f)) + '</span>' + rxDirHtml(f) +
      '<span class="rx-toggle' + (sigs.length ? '' : ' empty') + '">' +
      (sigs.length ? (open ? '−' : '+') : '') + '</span>' +
      '<span class="rx-id">' + hexId(key) + '</span>' +
      '<span class="rx-name">' + escapeHtml(rxFrameName(msg, f)) + '</span>' +
      '<span class="rx-data">' + txBytesText(f.data || []) + '</span></div>';
    if (open) html += '<div class="rx-sigs">' + rxSigsHtml(f, rxLayoutOrder(sigs)) + '</div>';
    return html + '</div>';
  }
  function rxFrameEnd() {
    var all = state.frames || [];
    if (state.live.on) return all.length;
    if (state.stepIndex != null) return state.stepIndex + 1;
    // Show the entire log on initial import instead of limiting the list
    // to the first frame until playback starts.
    if (!state.playing && state.time <= state.firstTime + 1e-9) return all.length;
    var end = upperBoundTime(all, state.time);
    return end < 0 ? 0 : end;
  }
  function applyRxChannelFilter() {
    var list = $('rxList');
    if (!list || !list.querySelectorAll) return;
    var filter = state.live.on ? state.live.rxFilter : 'all';
    Array.prototype.forEach.call(list.querySelectorAll('.rx-row'), function (row) {
      var display = (filter === 'all' || row.dataset.channelKey === filter) ? '' : 'none';
      if (row.style.display !== display) row.style.display = display;
    });
  }
  function renderReceive(force) {
    var list = $('rxList');
    if (!list) return;
    // Keep frame rows stable under the pointer during playback.
    // Overwrite and filtered views already update incrementally.
    if (!force && !rxOverwrite && !rxFilter.active && list.matches(':hover')) return;
    var all = state.frames || [], end = rxFrameEnd();
    if (rxFilter.active) renderReceiveFilter(list, all, end, force);
    else if (rxOverwrite) {
      rxFrameById.clear(); rxExpanded.clear();
      renderReceiveOverwrite(list, all, end);
    } else renderReceiveFrames(list, all, end);
    if (state.live.on) {
      var selected = liveChannelByKey(state.live.rxFilter);
      var buses = selected ? [selected] : state.live.channels;
      var rx = 0, tx = 0, totalRx = 0, totalTx = 0;
      buses.forEach(function (ch) {
        rx += ch.rxWindow; tx += ch.txWindow;
        totalRx += ch.rxSeen; totalTx += ch.txSeen;
      });
      var prefix = rxFilter.active ? list.querySelectorAll('.rx-row').length + (" " + L10n.t('signal_values')) :
        rxOverwrite ? rxOrder.length + (" " + L10n.t('ids')) : list.querySelectorAll('.rx-row').length + (" " + L10n.t('rows_2'));
      if (selected && !rxFilter.active) prefix = selected.label + (rxPageCache ? ' · ' + rxPageCache.total + (" " + L10n.t('ids')) : '');
      $('rxMeta').textContent = prefix + (" " + L10n.t('buffered_rx') + " ") + rx + ' · TX ' + tx +
        (" " + L10n.t('total_rx_2') + " ") + totalRx + ' · TX ' + totalTx;
      $('rxMeta').title = L10n.t('page_counts_for_selected_channels_buffer');
    } else $('rxMeta').title = '';
    applyRxChannelFilter();
  }

  function filterRowHtml(f, sigs, fi) {
    var rid = frameRid(f), t = f.time.toFixed(3);
    return sigs.map(function (sig) {
      return '<div class="rx-row rx-row-filter" data-rid="' + rid + '" data-fi="' + fi +
        '" data-dir="' + rxDir(f) + '" data-channel-key="' +
        escapeHtml(f.channelKey || f.channelRaw || '') + '"><div class="rx-main">' +
        (state.live.on ? '<span class="rx-time" title="' + t + '">' + t + '</span>' :
          ("<button class=\"rx-time trace-link\" type=\"button\" title=\"" + L10n.t('locate_on_plot') + " ") + f.time.toFixed(6) +
          (" s\" aria-label=\"" + L10n.t('locate_on_plot') + " ") + escapeHtml(rxChannelLabel(f)) + ' ' + f.time.toFixed(6) + ' s">' + t + '</button>') +
        '<span class="rx-channel" title="' + escapeHtml(rxChannelTitle(f)) + '">' +
        escapeHtml(rxChannelLabel(f)) + '</span>' +
        '<span class="rx-sig-cell" title="' + escapeHtml(signalLabel(sig)) + '">' +
        '<span class="rx-sig-name">' + escapeHtml(signalLabel(sig)) + '</span>' +
        '<span class="rx-sig-eq">=</span>' +
        '<span class="rx-sig-val">' + escapeHtml(Parsers.formatValue(sig, Parsers.decodeSignal(sig, f.data), Parsers.decodeRawSignal(sig, f.data))) +
        '</span></span></div></div>';
    }).join('');
  }
  function filterFrameRows(f, fi) {
    var msg = state.msgById.get(Parsers.frameKey(f));
    if (!msg) return '';
    var wanted = filterSigs.get(msg.id);
    if (!wanted || !wanted.length) return '';
    var sigs = Parsers.activeSignals(msg, f.data, f.fd || f.bus === 'CAN FD');
    if (!sigs || !sigs.length) return '';
    var picked = wanted.map(function (ws) {
      for (var i = 0; i < sigs.length; i++) if (sigs[i] === ws) return ws;
      return null;
    }).filter(Boolean);
    return picked.length ? filterRowHtml(f, picked, fi) : '';
  }
  function renderReceiveFilter(list, all, end, force) {
    if (filterSigsDb !== state.db) buildFilterSigs();
    // Apply the clear boundary only to its original source to avoid
    // hiding a shorter log imported later.
    var floor = all === rxFloorSource ? rxFloor : 0;
    var start = Math.max(floor, end - state.rxLimit);
    // Rebuild after seeking backwards to remove later samples and
    // keep the visible count consistent with the time range.
    var rebuild = force || list.dataset.mode !== 'filter' || all !== rxFilterRender.source ||
      end < rxFilterRender.end ||
      start > rxFilterRender.end || start < rxFilterRender.start ||
      (start - rxFilterRender.end) > state.rxLimit;
    if (rebuild) {
      Array.prototype.forEach.call(list.querySelectorAll('.rx-row-filter'), function (row) {
        rxFrameById.delete(Number(row.dataset.rid));
      });
      list.innerHTML = '';
      list.dataset.mode = 'filter';
      rxFilterRender = { source: all, start: start, end: end, rows: 0 };
      var html = [];
      for (var i = start; i < end; i++) {
        var seg = filterFrameRows(all[i], i);
        if (seg) html.push(seg);
      }
      list.innerHTML = html.join('');
      rxFilterRender.rows = list.children.length;
    } else if (end > rxFilterRender.end) {
      var emptyHint = list.querySelector('.rx-empty');
      if (emptyHint) list.removeChild(emptyHint);
      var frag = document.createDocumentFragment(), tmp = document.createElement('div');
      for (var k = rxFilterRender.end; k < end; k++) {
        var seg2 = filterFrameRows(all[k], k);
        if (seg2) { tmp.innerHTML = seg2; while (tmp.firstChild) frag.appendChild(tmp.firstChild); }
      }
      list.appendChild(frag);
      rxFilterRender.end = end;
      while (list.firstChild && Number(list.firstChild.dataset.fi) < start) {
        var gone = list.firstChild;
        rxFrameById.delete(Number(gone.dataset.rid));
        list.removeChild(gone);
      }
      rxFilterRender.start = start;
      rxFilterRender.rows = list.children.length;
    }
    var shown = list.querySelectorAll('.rx-row-filter').length;
    $('rxMeta').textContent = shown + (" " + L10n.t('signal_values_2') + " ") + end + (" " + L10n.t('frames')) +
      (rxFilter.active ? ' · ' + rxFilter.active : '') +
      (!state.live.on && shown ? (" " + L10n.t('click_a_timestamp_to_locate_on')) : '');
    if (!shown) {
      list.innerHTML = ("<div class=\"rx-empty\">" + L10n.t('no_matching_signal_values') + "<br>" + L10n.t('edit_the_filter_or_disable_it') + "</div>");
    } else if (!rxSort && $('rxFollow').checked) {
      $('rxBody').scrollTop = $('rxBody').scrollHeight;   // rxBody owns scrolling.
    }
  }

  function renderReceiveFrames(list, all, end) {
    // Rebuild for large time jumps rather than appending every skipped row
    // and exhausting renderer memory.
    var rebuild = list.dataset.mode !== 'frame' || all !== rxChronSource ||
      end < rxChronEnd || (end - rxChronEnd) > state.rxLimit || list.querySelector('.rx-empty');
    if (rebuild) {
      rxFrameById.clear();
      list.innerHTML = '';
      list.dataset.mode = 'frame';
      rxChronSource = all;
      if (all !== rxFloorSource) rxFloor = 0;
      var start = Math.max(rxFloor, end - state.rxLimit);
      var html = [];
      for (var i = start; i < end; i++) html.push(rxRowHtml(all[i]));
      if (html.length) list.innerHTML = html.join('');
      rxExpanded.forEach(function (rid) { if (!rxFrameById.has(rid)) rxExpanded.delete(rid); });
      rxChronEnd = end;
    } else if (end > rxChronEnd) {
      // Append only new frames.
      var frag = document.createDocumentFragment();
      var tmp = document.createElement('div');
      // The incremental path obeys the same row limit.
      var from = Math.max(rxChronEnd, rxFloor, end - state.rxLimit);
      for (var k = from; k < end; k++) {
        tmp.innerHTML = rxRowHtml(all[k]);
        while (tmp.firstChild) frag.appendChild(tmp.firstChild);
      }
      list.appendChild(frag);
      rxChronEnd = end;
      while (list.children.length > state.rxLimit) {
        var rid = Number(list.firstChild.dataset.rid);
        rxFrameById.delete(rid); rxExpanded.delete(rid);
        list.removeChild(list.firstChild);
      }
    }
    var shown = list.children.length;
    var shownTx = list.querySelectorAll ? list.querySelectorAll('.rx-row[data-dir="Tx"]').length : 0;
    $('rxMeta').textContent = shown + ' / ' + end + (" " + L10n.t('frames')) + (!state.live.on && shown ? (" " + L10n.t('click_a_timestamp_to_locate_on')) : '') + (shownTx ? ' · TX ' + shownTx : '');
    if (!shown) {
      list.innerHTML = ("<div class=\"rx-empty\">" + L10n.t('no_frames_received') + "<br>" + L10n.t('play_a_log_or_connect_to') + "</div>");
    } else if (!rxSort && $('rxFollow').checked) {
      $('rxBody').scrollTop = $('rxBody').scrollHeight;   // rxBody owns scrolling.
    }
  }

  // Page only the DOM. The latest frame for every quiet ID stays in rxLatest.
  var RX_PAGE_SIZE = 256, rxPageIndex = 0, rxPageCache = null;
  function rxDisplayKeys(order, latest, filter, sort) {
    var keys = filter === 'all' ? order : order.filter(function (key) {
      var f = latest.get(key);
      return (f.channelKey || f.channelRaw) === filter;
    });
    if (!sort) return keys;
    // Use the same numeric ranks as the CSS order on small lists. Stable
    // sort preserves first arrival across directions, channels and pages.
    var desc = sort.endsWith('-desc'), byId = sort.startsWith('id-');
    return keys.map(function (key) {
      var id = Parsers.frameKey(latest.get(key));
      if (byId) return { key: key, rank: rxIdRank(id, desc) };
      var msg = state.msgById.get(id), rank = msg && rxNameRanks.get(msg.name);
      return { key: key, rank: rank == null ? 2147483647 : desc ? -rank : rank };
    }).sort(function (a, b) { return a.rank - b.rank; }).map(function (entry) { return entry.key; });
  }
  function rxPageKeys(list) {
    var filter = state.live.on ? state.live.rxFilter : 'all';
    var old = rxPageCache;
    var reset = !old || old.filter !== filter || old.sort !== rxSort || old.ranks !== rxNameRanks;
    if (reset || old.count !== rxOrder.length) {
      var keys = rxDisplayKeys(rxOrder, rxLatest, filter, rxSort);
      rxPageCache = { keys: keys, count: rxOrder.length, filter: filter, sort: rxSort,
        ranks: rxNameRanks, total: keys.length };
      if (reset) rxPageIndex = 0;
      var pages = Math.ceil(keys.length / RX_PAGE_SIZE);
      var select = $('rxPage');
      while (select.length > pages) select.remove(select.length - 1);
      while (select.length < pages) select.add(new Option((L10n.t('number') + " ") + (select.length + 1) + (" " + L10n.t('pages')), select.length));
      $('rxPager').classList.toggle('hidden', pages <= 1);
      if (!rxSort && $('rxFollow').checked && (reset || keys.length > old.total)) {
        rxPageIndex = Math.max(0, pages - 1);
        rxPageCache.scrollEnd = true;
      }
    }
    var cache = rxPageCache;
    var start = rxPageIndex * RX_PAGE_SIZE;
    if (cache.start !== start) {
      cache.start = start;
      cache.page = cache.keys.slice(start, start + RX_PAGE_SIZE);
      // Also drop detached nodes when the new page overlaps the old one.
      var i = 0, changed = false;
      rxRowEls.forEach(function (row, key) { if (cache.page[i++] !== key) changed = true; });
      if (changed) { list.replaceChildren(); rxRowEls.clear(); }
      if (cache.total > RX_PAGE_SIZE) {
        $('rxPage').selectedIndex = rxPageIndex;
        $('rxPrev').disabled = !start;
        $('rxNext').disabled = start + RX_PAGE_SIZE >= cache.total;
        $('rxRange').textContent = (start + 1) + '–' + (start + cache.page.length) + ' / ' + cache.total + (" " + L10n.t('ids'));
      }
    }
    return cache.page;
  }
  function changeRxPage(index) {
    if (!rxPageCache || index < 0 || index * RX_PAGE_SIZE >= rxPageCache.total) return;
    rxPageIndex = index;
    if (!rxSort && $('rxFollow').checked && index + 1 < $('rxPage').length) {
      $('rxFollow').checked = false;
      toast(() => L10n.t('follow_off_enable_follow_to_return'));
    }
    renderReceive(true);
    $('rxBody').scrollTop = 0;
  }
  function releaseReceiveRows() {
    if (rxPageCache) {
      rxPageCache = null;
      $('rxPage').replaceChildren();
      $('rxPager').classList.add('hidden');
    }
    // Removing the markup alone leaves detached rows and their frames in the map.
    rxRowEls.clear();
    rxLatest.clear();
    rxOrder = [];
    rxTxTotal = 0;
  }
  function renderReceiveOverwrite(list, all, end) {
    if (list.dataset.mode !== 'id') { list.innerHTML = ''; list.dataset.mode = 'id'; rxRowEls.clear(); }
    if (all !== rxSource || end < rxScanIndex) {
      rxSource = all;
      releaseReceiveRows();
      // Rescanning after a mode switch must respect the clear boundary.
      rxScanIndex = (all === rxFloorSource) ? rxFloor : 0;
      list.innerHTML = '';
    }
    // Scan new frames only, retaining the latest row per ID.
    for (var i = rxScanIndex; i < end; i++) {
      var f = all[i];
      // Same ID on two channels, or RX vs own TX, is separate rows.
      // Key on the raw channel identity, not the CANn display label:
      // distinct raw channels can share a short label and must not merge.
      var key = (f.channelRaw || f.channelLabel || f.channel || 1) + '|' + rxDir(f) + '|' + Parsers.frameKey(f);
      if (rxDir(f) === 'Tx') rxTxTotal += 1;
      if (!rxLatest.has(key)) rxOrder.push(key);
      rxLatest.set(key, f);
    }
    rxScanIndex = end;
    $('rxMeta').textContent = rxOrder.length + (" " + L10n.t('ids_2') + " ") + end + (" " + L10n.t('frames')) +
      (rxTxTotal ? ' · TX ' + rxTxTotal : '');
    if (!rxOrder.length) {
      list.innerHTML = ("<div class=\"rx-empty\">" + L10n.t('no_frames_received') + "<br>" + L10n.t('play_a_log_or_connect_to') + "</div>");
      return;
    }
    var empty = list.querySelector('.rx-empty');
    if (empty) empty.remove();
    var visible = rxOrder.length > RX_PAGE_SIZE ? rxPageKeys(list) : rxOrder;
    visible.forEach(function (key) {
      var f = rxLatest.get(key), id = Parsers.frameKey(f);
      var msg = state.msgById.get(id), expanded = rxIdExpanded.has(key);
      var row = rxRowEls.get(key);
      // Retain the last value of quiet IDs without rewriting their DOM every tick.
      if (row && row.parentNode === list && row.rxFrame === f &&
          row.rxMessage === msg && row.rxExpanded === expanded) return;
      var sigs = Parsers.activeSignals(msg, f.data, f.fd || f.bus === 'CAN FD');
      if (!row || row.parentNode !== list) {
        row = document.createElement('div');
        row.className = 'rx-row';
        row.dataset.rxId = id;
        row.dataset.rxKey = key;
        row.dataset.dir = rxDir(f);
        row.dataset.channelKey = f.channelKey || f.channelRaw || '';
        if (rxDir(f) === 'Tx') row.classList.add('rx-row-tx');
        row.style.cssText = rxRowOrderStyle(id, msg);
        row.innerHTML = '<div class="rx-main"><span class="rx-time"></span><span class="rx-channel"></span><span class="rx-dir"></span><span class="rx-toggle"></span>' +
          '<span class="rx-id">' + hexId(id) + '</span><span class="rx-name"></span><span class="rx-data"></span></div>';
        list.appendChild(row);
        rxRowEls.set(key, row);
      }
      row.rxFrame = f;
      row.rxMessage = msg;
      row.rxExpanded = expanded;
      var parts = row.querySelector('.rx-main').children;
      var open = expanded && sigs.length > 0;
      parts[0].textContent = f.time.toFixed(3);
      parts[1].textContent = rxChannelLabel(f);
      parts[1].title = rxChannelTitle(f);
      parts[2].className = 'rx-dir' + (rxDir(f) === 'Tx' ? ' rx-dir-tx' : '');
      parts[2].textContent = rxDir(f).toUpperCase();
      parts[2].title = rxDir(f) === 'Tx' ? L10n.t('local_tx_confirmed') : L10n.t('bus_rx');
      parts[3].className = 'rx-toggle' + (sigs.length ? '' : ' empty');
      parts[3].textContent = sigs.length ? (open ? '−' : '+') : '';
      parts[5].textContent = rxFrameName(msg, f);
      parts[6].textContent = txBytesText(f.data || []);
      var panel = row.querySelector('.rx-sigs');
      if (open) {
        sigs = rxLayoutOrder(sigs);
        if (!panel) {
          panel = document.createElement('div');
          panel.className = 'rx-sigs';
          row.appendChild(panel);
        }
        var layout = JSON.stringify(sigs.map(signalToken));
        if (layout !== panel.dataset.layout) {
          panel.dataset.layout = layout;
          panel.innerHTML = rxSigsHtml(f, sigs);
        }
      } else if (panel) {
        panel.remove();
        panel = null;
      }
      if (panel) {
        var vals = panel.querySelectorAll('.rx-sig-val');
        for (var k = 0; k < sigs.length; k++) {
          vals[k].textContent = Parsers.formatValue(sigs[k], Parsers.decodeSignal(sigs[k], f.data), Parsers.decodeRawSignal(sigs[k], f.data));
        }
      }
    });
    // Scroll only on new IDs. Setting scrollTop on every tick would
    // force layout and slow high-rate processing.
    if (rxPageCache && rxPageCache.scrollEnd) {
      $('rxBody').scrollTop = $('rxBody').scrollHeight;
      rxPageCache.scrollEnd = false;
    } else if (!rxPageCache && !rxSort && $('rxFollow').checked && rxOrder.length !== rxLastOrderLen) {
      $('rxBody').scrollTop = $('rxBody').scrollHeight;   // rxBody owns scrolling.
    }
    rxLastOrderLen = rxOrder.length;
  }

  function renderReceiveThrottled() {
    var now = performance.now();
    if (now - rxLastRender < 120) return;
    rxLastRender = now;
    renderReceive();
  }

  function txParseId(text) {
    var t = String(text || '').trim();
    var m = /^(?:(0x[0-9a-f]+)(x)?|(\d+))$/i.exec(t);
    if (!m) return NaN;
    var n = Number(m[1] || m[3]);
    return Number.isSafeInteger(n) && n <= 0x1FFFFFFF ? Parsers.messageKey(n, !!m[2] || n > 0x7FF) : NaN;
  }
  function txParseData(text) {
    var parts = String(text || '').trim().split(/[\s,]+/).filter(Boolean);
    if (parts.length > 8 || parts.some(function (x) { return !/^(?:0x)?[0-9a-f]{1,2}$/i.test(x); })) return null;
    return parts.map(function (x) { return parseInt(x, 16); });
  }
  // Only local validation errors carry a formatter. Driver text remains opaque.
  function txFrame(row) {
    var id = txParseId(row.idText), data = txParseData(row.dataText);
    if (!Number.isFinite(id)) throw L10n.error(() => L10n.t('enter_a_complete_id_from_0'));
    if (!data) throw L10n.error(() => L10n.t('enter_up_to_8_hex_bytes'));
    var msg = state.msgById.get(id);
    if (msg && msg.blocked) throw L10n.error(() => msg.blocked + L10n.t('cannot_transmit_this_message'));
    if (msg && msg.fd) throw L10n.error(() => L10n.t('can_fd_detected_only_classic_can'));
    if (msg && msg.frameFormatUnknown) throw L10n.error(() => L10n.t('unconfirmed_database_frame_format_transmission_blocked'));
    // When the database only has a low-ID extended definition, refuse to guess standard.
    if (!msg && id <= 0x7FF && state.msgById.has(Parsers.messageKey(id, true))) {
      throw L10n.error(() => L10n.t('extended_dbc_frame_append_x_e'));
    }
    if (msg && msg.mux) {
      if (row.muxSelection == null) throw L10n.error(() => L10n.t('expand_the_message_and_select_a'));
      var branch = Parsers.muxBranch(msg, data);
      if (!branch || branch.value !== row.muxSelection) throw L10n.error(() => L10n.t('selector_or_length_does_not_match'));
    } else if (msg && Number.isInteger(msg.dlc) && data.length !== msg.dlc) {
      throw L10n.error(() => L10n.t('data_length_differs_from_dbc_dlc') + msg.dlc + L10n.t('close_2'));
    }
    var chan = liveChannelByKey(row.channelKey) || (state.live.channels || [])[0] || null;
    return { id: id % 0x80000000, ext: id >= 0x80000000, data: data,
      channel: chan ? chan.index : 0,
      channel_key: row.channelKey || (chan ? chan.key : undefined),
      fd: false, brs: false };
  }
  function txMuxBranch(row, msg) {
    var branch = Parsers.muxBranch(msg, txParseData(row.dataText));
    return branch && branch.value === row.muxSelection ? branch : null;
  }
  function txChooseMux(row, key) {
    var msg = state.msgById.get(txParseId(row.idText));
    if (!msg || !msg.mux || !msg.mux.branches.has(key) || msg.fd) throw L10n.error(() => L10n.t('invalid_branch'));
    if (row.muxSelection === key && txMuxBranch(row, msg)) return;
    var data = Parsers.selectMuxPayload(msg, key, txParseData(row.dataText));
    txSetRowEnabled(row, false); // Changing the layout must not auto-send a partially configured branch.
    row.muxSelection = key;
    row.dataText = txBytesText(data);
  }
  function txPayloadForSignal(row, msg) {
    var data = txParseData(row.dataText);
    if (msg.fd) return null;
    if (msg.mux) return txMuxBranch(row, msg) ? data : null;
    if (!data || !Number.isInteger(msg.dlc) || msg.dlc < data.length || msg.dlc > 8) return null;
    while (data.length < msg.dlc) data.push(0);
    return data;
  }
  // Commit a complete payload at once. Keep the existing cycle deadline.
  function txCommitSignal(row, name, value) {
    Parsers.switchTxRowId(row, txParseId(row.idText));
    var msg = state.msgById.get(txParseId(row.idText));
    var branch = msg && msg.mux ? txMuxBranch(row, msg) : null;
    var options = msg && msg.mux ? (branch ? branch.signals : []) : (msg ? msg.signals : []);
    var sig = options.find(function (s) { return signalToken(s) === name; });
    if (!sig) throw L10n.error(() => L10n.t('signal_not_in_this_message_or'));
    var data = txPayloadForSignal(row, msg);
    if (!data) throw L10n.error(() => L10n.t('correct_data_or_check_dbc_dlc'));
    Parsers.encodeSignal(sig, sig.enum ? txResolveEnumInput(sig, value) : value, data, !!sig.enum);
    var dataText = txBytesText(data);
    var next = txFrame(Object.assign({}, row, { dataText: dataText }));
    var running = state.tx.cycle && state.tx.cycle.get(row);
    if (running) {
      var updated = Object.assign({}, running, { frame: next });
      if (!txBridgeCycle('upsert', { row: txCycleRow(updated) })) {
        txCycleConnectionLost(() => L10n.t('disconnected_changes_not_submitted'));
        throw L10n.error(() => L10n.t('cannot_update_cyclic_frame'));
      }
      updated.pendingRequest = state.live.link.cycleRequestId;
      state.tx.cycle.set(row, updated);
    }
    row.dataText = dataText;
    return sig;
  }
  // Enum editors accept a raw number, a label, or "label (value)"; the enum
  // table may be partial, so undefined numeric values are valid input.
  // Bitfield enums (fault codes): key 0 plus >=2 power-of-two keys. These
  // get a multi-select checkbox menu; ordinary enums stay single-select.
  function txResolveEnumInput(sig, value) {
    var text = String(value == null ? '' : value).trim();
    if (/^[+-]?\d+$/.test(text)) return text;
    var m = /^(.*?)\s*\(([+-]?\d+)\)$/.exec(text);
    if (m && sig.enum && Object.prototype.hasOwnProperty.call(sig.enum, m[2]) &&
        String(sig.enum[m[2]]).trim() === m[1].trim()) return m[2];
    // Accept combined bit labels or an item count with raw value in parentheses.
    if (m && Parsers.bitfieldKeys(sig)) return m[2];
    if (sig.enum) {
      var keys = Object.keys(sig.enum);
      for (var i = 0; i < keys.length; i++) {
        if (String(sig.enum[keys[i]]).trim() === text) return keys[i];
      }
      // Bitfield labels joined with '+'.
      var bits = Parsers.bitfieldKeys(sig);
      if (bits && text.indexOf('+') !== -1) {
        var parts = text.split('+').map(function (t) { return t.trim(); });
        var sum = 0n, ok = parts.length > 0;
        for (var j = 0; j < parts.length && ok; j++) {
          var found = null;
          for (var k = 0; k < bits.length; k++) {
            if (String(sig.enum[bits[k]]).trim() === parts[j]) { found = bits[k]; break; }
          }
          if (found === null) ok = false; else sum |= found;
        }
        if (ok) return String(sum);
      }
    }
    throw L10n.error(() => L10n.t('enter_a_number_or_choose_an'));
  }
  // Reserved enum entries (e.g. bitfield "Reserve (2048)") are hidden from
  // the dropdown only; the value stays sendable by typing the number.
  // Word-boundary-ish match so "preserved"/"reservoir" are not hidden.
  function txIsReservedLabel(label) {
    return /(?:^|[^a-z])reserve[ds]?(?:[^a-z]|$)|预留|保留/i.test(String(label || ''));
  }
  function txSignalDisplayText(sig, data) {
    var raw = txSignalText(sig, data);
    var bits = Parsers.bitfieldKeys(sig);
    if (bits && /^\d+$/.test(raw)) {
      var n = BigInt(raw);
      if (n === 0n) return String(sig.enum[0]).trim() + ' (0)';
      var sel = bits.filter(function (b) { return (n & b) !== 0n; });
      // Reserved bits are hidden from the menu; show the plain number
      // rather than a summary naming them. Value itself is untouched.
      if (sel.some(function (b) { return txIsReservedLabel(sig.enum[b]); })) return raw;
      var known = sel.reduce(function (a, b) { return a | b; }, 0n);
      if (sel.length && known === n) {
        if (sel.length === 1) return String(sig.enum[sel[0]]).trim() + ' (' + raw + ')';
        if (sel.length === 2) {
          return sel.map(function (b) { return String(sig.enum[b]).trim(); }).join('+') + ' (' + raw + ')';
        }
        return sel.length + (" " + L10n.t('items')) + raw + ')';
      }
      return raw;   // Unknown bits set: show the number, checkboxes still sync.
    }
    if (sig.enum && raw !== '' && Object.prototype.hasOwnProperty.call(sig.enum, raw)) {
      return String(sig.enum[raw]).trim() + ' (' + raw + ')';
    }
    return raw;
  }
  function txFindTxSig(row, name) {
    var msg = state.msgById.get(txParseId(row.idText));
    if (!msg) return null;
    var branch = msg.mux ? txMuxBranch(row, msg) : null;
    var sigs = msg.mux ? (branch ? branch.signals : []) : msg.signals;
    for (var i = 0; i < sigs.length; i++) {
      if (signalToken(sigs[i]) === name) return sigs[i];
    }
    return null;
  }
  // Sync bitfield checkbox states + input summary with the row's Data.
  function txSyncEnumChecks(panel, row) {
    if (!panel) return;
    var msg = state.msgById.get(txParseId(row.idText));
    if (!msg) return;
    var data = txPayloadForSignal(row, msg);
    Array.prototype.forEach.call(panel.querySelectorAll('.tx-enum-wrap'), function (wrap) {
      var inp = wrap.querySelector('input[data-sig]');
      var boxes = wrap.querySelectorAll('[data-tx-enum-bit]');
      if (!inp || !boxes.length) return;
      var sig = txFindTxSig(row, inp.dataset.sig);
      if (!sig) return;
      var raw = BigInt(txSignalText(sig, data) || 0);
      Array.prototype.forEach.call(boxes, function (box) {
        box.checked = (raw & BigInt(box.dataset.txEnumBit)) !== 0n;
      });
      if (inp !== document.activeElement) {
        inp.value = txSignalDisplayText(sig, data);
        var w = 2;
        for (var i = 0; i < inp.value.length; i++) w += inp.value.charCodeAt(i) > 255 ? 2 : 1;
        inp.style.width = Math.min(44, Math.max(12, w)) + 'ch';
      }
    });
  }
  function txSignalText(sig, data) {
    if (!data) return '';
    if (sig.enum || (!sig.float && sig.length > 32)) {
      var raw = Parsers.decodeRawSignal(sig, data);
      if (raw === null) return '';
      return sig.enum ? String(raw) : Parsers.wideSignalText(sig, raw);
    }
    var value = Parsers.decodeSignal(sig, data);
    // Do not prefill a rounded, unsafe wide value that could be sent back to the ECU.
    return Number.isFinite(value) && (sig.length <= 32 || Math.abs(value) <= Number.MAX_SAFE_INTEGER)
      ? String(value) : '';
  }
  function updateTxUI() {
    var on = !!state.live.on && disconnectTimer == null;
    txRefreshTxHint();
    ['txSendOnce', 'txCycle'].forEach(function (id) { $(id).disabled = !on; });
    if (!on && state.tx.cycle) txCancelCycle(false);
  }
  var txNextRid = 1, txExpanded = new Set();
  function txEnsureRid(row) { if (!row.rid) row.rid = txNextRid++; return row.rid; }
  function txRowByRid(rid) {
    for (var i = 0; i < state.tx.rows.length; i++) {
      if (state.tx.rows[i].rid === rid) return state.tx.rows[i];
    }
    return null;
  }
  // Transmit config auto-save: rows only (never the imported DBC/.sym), so a
  // refresh restores ID/Data/period/signal settings without downloading a
  // file. Cycle state is deliberately not saved: after a refresh nothing
  // transmits until the user starts it again.
  var TX_SAVE_KEY = 'canoe-like.tx.v1', txSaveTimer = 0;
  // One serialization for both localStorage auto-save and file export, so an
  // exported file imports back through exactly the restore validation.
  function txConfigObject() {
    return { v: 1, rows: state.tx.rows.map(function (row) {
      return {
        enabled: !!row.enabled, idText: row.idText || '', dataText: row.dataText || '',
        period: row.period == null ? '100' : String(row.period),
        muxSelection: row.muxSelection == null ? null : row.muxSelection,
        boundKey: Number.isFinite(row.boundKey) ? row.boundKey : null,
        dataByKey: row.dataByKey || null,
        channelKey: row.channelKey || '',
        expanded: txExpanded.has(row.rid)
      };
    }) };
  }
  function txSaveNow() {
    clearTimeout(txSaveTimer); txSaveTimer = 0;
    try {
      if (!state.tx.rows.length) { localStorage.removeItem(TX_SAVE_KEY); return; }
      localStorage.setItem(TX_SAVE_KEY, JSON.stringify(txConfigObject()));
    } catch (e) {
      if (!txSaveNow.warned) { txSaveNow.warned = true; toast(() => L10n.t('tx_auto_save_failed_changes_may'), true); }
    }
  }
  function txSaveSoon() {
    clearTimeout(txSaveTimer);
    txSaveTimer = setTimeout(txSaveNow, 300);
  }
  function txSavedText(v, max) { return typeof v === 'string' ? v.slice(0, max) : ''; }
  function txSavedMux(v) {
    return (typeof v === 'string' && v.length <= 32) || Number.isFinite(v) ? v : null;
  }
  // Validate + sanitize a config object; null when the shape is wrong, so a
  // bad import file is rejected before touching the current rows.
  function txRowsFromConfig(saved) {
    if (!saved || typeof saved !== 'object' || saved.v !== 1 || !Array.isArray(saved.rows)) return null;
    if (saved.rows.length > 512) return null;   // reject, never silently truncate
    if (saved.rows.some(function (r) { return !r || typeof r !== 'object' || Array.isArray(r); })) return null;
    return saved.rows.slice(0, 512).map(function (r) {
      var dataByKey = null;
      if (r.dataByKey && typeof r.dataByKey === 'object') {
        dataByKey = {};
        Object.keys(r.dataByKey).slice(0, 512).forEach(function (k) {
          var entry = r.dataByKey[k];
          if (!/^\d+$/.test(k) || !entry || typeof entry !== 'object') return;
          dataByKey[k] = { dataText: txSavedText(entry.dataText, 512), muxSelection: txSavedMux(entry.muxSelection) };
        });
      }
      var row = {
        enabled: !!r.enabled,
        idText: txSavedText(r.idText, 64), dataText: txSavedText(r.dataText, 512),
        period: txSavedText(r.period, 16) || '100',
        muxSelection: txSavedMux(r.muxSelection),
        boundKey: Number.isFinite(r.boundKey) ? r.boundKey : null,
        dataByKey: dataByKey,
        channelKey: txSavedText(r.channelKey, 96)
      };
      txEnsureRid(row);
      row.expandedSaved = !!r.expanded;
      return row;
    });
  }
  function txApplyConfigRows(rows) {
    state.tx.rows = rows;
    txExpanded.clear();
    rows.forEach(function (row) { if (row.expandedSaved) txExpanded.add(row.rid); });
  }
  function txParseConfigText(text) {
    var saved;
    try { saved = JSON.parse(text); } catch (e) { return null; }
    return txRowsFromConfig(saved);
  }
  function txRestoreSaved() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(TX_SAVE_KEY) || 'null'); } catch (e) { return; }
    // A newer page's config must survive an older page: leave it untouched.
    if (saved && typeof saved.v === 'number' && saved.v > 1) return;
    var rows = txRowsFromConfig(saved);
    if (rows) txApplyConfigRows(rows);
  }
  txRestoreSaved();
  // File export/import of the same config, for backup or another computer.
  // Import replaces rows and re-saves locally; cycle never auto-starts.
  function txExportConfig() {
    if (!state.tx.rows.length) { toast(() => L10n.t('no_tx_setup_to_export'), true); return; }
    var d = new Date(), pad = function (n) { return ('0' + n).slice(-2); };
    var name = 'canoe-like-tx-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.json';
    var url = URL.createObjectURL(new Blob([JSON.stringify(txConfigObject(), null, 2)], { type: 'application/json' }));
    var a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    toast(() => (L10n.t('tx_setup_exported') + " ") + name);
  }
  function txImportConfigFile(file) {
    readFile(file, function (text) {
      var rows = txParseConfigText(text);
      if (!rows) { toast(() => L10n.t('invalid_tx_json_or_over_512'), true); return; }
      if (state.tx.rows.length && !window.confirm((L10n.t('replace_current') + " ") + state.tx.rows.length + (" " + L10n.t('tx_rows')))) return;
      txPauseForEdit();
      txApplyConfigRows(rows);
      renderTx(); txSaveNow();
      toast(() => (L10n.t('imported') + " ") + rows.length + (" " + L10n.t('tx_rows_2')));
    });
  }
  // Flush a pending debounced save so an edit-then-refresh is not lost.
  if (window.addEventListener) window.addEventListener('beforeunload', function () { if (txSaveTimer) txSaveNow(); });
  if (document.addEventListener) document.addEventListener('visibilitychange', function () {
    if (document.hidden && txSaveTimer) txSaveNow();
  });
  function txBytesText(data) {
    return data.map(function (b) { return ('0' + (b & 255).toString(16).toUpperCase()).slice(-2); }).join(' ');
  }
  function txSigInputHtml(sig, value, rid, rawText) {
    var name = escapeHtml(signalToken(sig));
    var label = ' aria-label="' + escapeHtml(sig.name + (sig.unit ? L10n.punct('(') + sig.unit + L10n.punct(')') : '')) + '"';
    if (sig.enum) {
      // Custom menu, not <datalist>: browsers filter datalist options by the
      // input's current text, so a filled "label (value)" hides every option.
      var visibleKeys = Object.keys(sig.enum).filter(function (k) {
        return !txIsReservedLabel(sig.enum[k]);
      });
      var optTexts = visibleKeys.map(function (k) {
        return String(sig.enum[k]).trim() + ' (' + k + ')';
      });
      // Size the input to the longest option (CJK glyphs are double width)
      // so "label (value)" is never truncated; CSS clamps min/max.
      var optWidth = optTexts.concat([String(value)]).reduce(function (w, text) {
        var n = 0;
        for (var i = 0; i < text.length; i++) n += text.charCodeAt(i) > 255 ? 2 : 1;
        return Math.max(w, n);
      }, 0) + 2;
      var bits = Parsers.bitfieldKeys(sig);
      var menuHtml;
      if (bits) {
        // Multi-select: checkbox per fault bit, menu stays open while
        // toggling; the 0 entry clears every bit.
        var rawN = BigInt(rawText || 0);
        menuHtml = '<button type="button" class="tx-enum-opt" data-tx-enum-clear>' +
          escapeHtml(String(sig.enum[0]).trim() + ' (0)') + '</button>' +
          bits.filter(function (b) { return !txIsReservedLabel(sig.enum[b]); }).map(function (b) {
            var text = String(sig.enum[b]).trim() + ' (' + b + ')';
            return '<label class="tx-enum-opt tx-enum-check">' +
              '<input type="checkbox" data-tx-enum-bit="' + b + '"' +
              ((rawN & b) !== 0n ? ' checked' : '') + '>' +
              '<span>' + escapeHtml(text) + '</span></label>';
          }).join('');
      } else {
        menuHtml = optTexts.map(function (text) {
          return '<button type="button" class="tx-enum-opt" data-tx-enum-opt="' + escapeHtml(text) + '">' +
            escapeHtml(text) + '</button>';
        }).join('');
      }
      if (!menuHtml) menuHtml = ("<span class=\"tx-enum-opt tx-enum-empty\">" + L10n.t('no_labels_enter_a_number') + "</span>");
      return '<span class="tx-enum-wrap"><input type="text" class="tx-sig-input tx-enum-input" data-sig="' + name + '"' + label +
        ' value="' + escapeHtml(value) + '" autocomplete="off" style="width:' + optWidth + 'ch"' +
        ' title="' + (bits ? L10n.t('select_multiple_faults_or_enter_a') : L10n.t('choose_a_label_or_enter_any')) + '">' +
        ("<button type=\"button\" class=\"tx-enum-btn\" data-tx-enum-btn aria-label=\"" + L10n.t('show_options') + "\" title=\"" + L10n.t('show_all_enum_options') + "\">▾</button>") +
        '<span class="tx-enum-menu" hidden>' + menuHtml + '</span></span>';
    }
    var v = escapeHtml(value);
    return '<input type="number" step="any" class="tx-sig-input" data-sig="' + name +
      '"' + label + ' value="' + v + ("\" title=\"" + L10n.t('set_by_signal_name')) + (sig.unit ? L10n.punct('(') + escapeHtml(sig.unit) + L10n.punct(')') : '') + '">';
  }
  // Reserved signals have no editing value in Transmit; hide them from the
  // expanded editor only (receive parsing / signal selection unaffected).
  // Their bits stay as-is in Data since nothing rewrites them.
  function txIsReservedSignal(sig) {
    return /reserved|预留|保留/i.test(String(sig && sig.name || ''));
  }
  /* ---- Transmit observability ----
     Per-row runtime status (never saved in the config): cumulative frames
     the bridge confirmed, last confirmed time, cycle/error state. Single
     sends are credited by the bridge tx ack (row key echoed; FIFO fallback
     for old bridges). Periodic counts come from the bridge's own counters
     in stats (tx_stats_v1); without them the row says so instead of
     estimating. Status cells update in place, never a full re-render. */
  var txPendingAcks = [];
  function txStat(row) {
    if (!row.txStat) {
      row.txStat = { count: 0, lastAt: 0, state: '', mode: '', error: '', bridgeSent: null, bus: null };
    }
    return row.txStat;
  }
  function txClock(ms) {
    var d = new Date(ms), pad = function (n) { return ('0' + n).slice(-2); };
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function txBitrateText(rate) {
    if (rate % 1000000 === 0) return (rate / 1000000) + ' Mbit/s';
    if (rate % 1000 === 0) return (rate / 1000) + ' kbit/s';
    return rate + ' bit/s';
  }
  // Which bus frames go to, from the bridge status (interface/channel/
  // bitrate). The per-frame channel field is always 0: the session owns
  // exactly one bus, so this label is the destination for every row.
  // Short form for the toolbar/toasts: pcan / CAN1 @ 250 kbit/s. The full
  // form keeps the raw device channel (PCAN_USBBUS1) for hover titles.
  function txBusLabel(chan) { return txBusLabelForm(false, chan); }
  function txBusFullLabel(chan) { return txBusLabelForm(true, chan); }
  function txResolveChannel(chan) {
    if (chan && typeof chan === 'object') return chan;
    if (chan) return liveChannelByKey(chan);
    if ((state.live.channels || []).length) return state.live.channels[0];
    if (state.live.interface) {
      return normalizeLiveChannels([], {
        interface: state.live.interface, channel: state.live.channel,
        bitrate: state.live.bitrate
      })[0];
    }
    return null;
  }
  function txBusLabelForm(full, chanRef) {
    if (!state.live.on) return '';
    return formatTxTarget(txResolveChannel(chanRef), full);
  }
  function formatTxTarget(chan, full) {
    if (!chan) return '';
    if (chan.interface === 'demo') {
      return (full ? 'demo / ' + chan.channel : chan.label) + (" " + L10n.t('simulation_no_hardware'));
    }
    var d = deviceById(chan.interface);
    var label = (d && d.label) || chan.interface || L10n.t('bus');
    label += ' / ' + (full && chan.channel ? chan.channel : chan.label);
    if (chan.bitrate) label += ' @ ' + txBitrateText(chan.bitrate);
    else if (chan.interface === 'socketcan') label += L10n.t('system_bitrate');
    return label;
  }
  function txTarget(row) {
    return liveChannelByKey(row && row.channelKey) || (state.live.channels || [])[0];
  }
  // Options for a row's channel dropdown: connected buses first; before
  // connecting, detected buses (plus demo CAN1/CAN2) so a row can be
  // pre-assigned and the choice survives in the saved config.
  function txChannelOptions(row) {
    var out = [], seen = {};
    function add(chan) {
      if (!chan || seen[chan.key]) return;
      seen[chan.key] = true;
      out.push(chan);
    }
    (state.live.channels || []).forEach(add);
    if (!out.length && liveDevices) {
      liveDevices.forEach(function (d) {
        if (d.id !== 'demo' && !d.available) return;
        (d.channels && d.channels.length ? d.channels : (d.id === 'demo' ? ['demo1', 'demo2'] : []))
          .forEach(function (channel) {
            add(normalizeLiveChannels([{ interface: d.id, channel: channel }])[0]);
          });
      });
      // Re-label sequentially if detected short names collide.
      var labels = out.map(function (c) { return c.label; });
      if (labels.some(function (l, i) { return labels.indexOf(l) !== i; })) {
        out.forEach(function (c, i) { c.label = 'CAN' + (i + 1); });
      }
    }
    if (row && row.channelKey && !seen[row.channelKey]) {
      var parts = String(row.channelKey).split('|');
      add(normalizeLiveChannels([{
        key: row.channelKey, interface: parts[0] || 'demo',
        channel: parts.slice(1).join('|')
      }])[0]);
    }
    if (!out.length) {
      // Nothing detected/connected yet: one placeholder meaning "first
      // connected bus" (empty key), not a fake demo destination.
      out.push({ key: '', index: 0, interface: '', channel: '', bitrate: 0, label: 'CAN1' });
    }
    return out;
  }
  function txRefreshTxHint() {
    var stop = $('quickStop');
    var stopping = state.live.link && state.live.link.pendingStop != null;
    if (stop) stop.classList.toggle('hidden', !(state.live.on && (state.tx.cycle || stopping)));
    var hint = $('txHint');
    if (!hint) return;
    if (!state.live.on) {
      hint.title = hint.textContent = L10n.t('bus_disconnected_tx_disabled');
      hint.style.color = '#999';
      return;
    }
    var failed = state.live.channels.some(function (c) { return c.state === 'error'; });
    var text = (failed ? L10n.t('channel_status') : L10n.t('connected_2')) + state.live.channels.map(function (c) {
      return txBusLabel(c) + (c.state === 'error' ? (" " + L10n.t('disconnected_2')) : '');
    }).join(L10n.punct(';')) + L10n.t('select_per_row');
    if (state.tx.cycle) {
      text += (" " + L10n.t('cyclic_tx_active') + " ") + state.tx.cycle.size + (" " + L10n.t('entries'));
      if (!(state.live.link && state.live.link.supportsTxStats)) {
        text += L10n.t('update_bridge_zip_for_counts');
      }
    } else {
      text += stopping ? (" " + L10n.t('awaiting_stop_confirmation')) : (" " + L10n.t('cyclic_tx_off'));
    }
    hint.textContent = text;
    hint.title = failed ? text : text + '\n' + (state.live.channels || []).map(function (c) { return txBusFullLabel(c); }).join(L10n.punct(';'));
    hint.style.color = failed ? 'var(--red)' : 'var(--green)';
  }
  function txStatusInfo(row) {
    var st = txStat(row);
    var error = typeof st.error === 'function' ? st.error() : st.error;
    var cycling = !!(state.tx.cycle && state.tx.cycle.has(row));
    var period = cycling ? state.tx.cycle.get(row).period : 0;
    var text, cls = '';
    if (error && !cycling) {
      text = L10n.t('failed') + error;
      cls = 'tx-status-err';
    } else if (cycling) {
      cls = 'tx-status-cycle';
      text = (L10n.t('cyclic') + " ") + period + 'ms' +
        (st.bridgeSent == null ? (" " + L10n.t('waiting_for_bridge_count')) : (" " + L10n.t('sent') + " ") + st.count + (" " + L10n.t('frames'))) +
        (st.lastAt ? ' · ' + txClock(st.lastAt) : '');
    } else if (st.awaitingFinal) {
      cls = 'tx-status-pending';
      text = (L10n.t('final_count_unconfirmed_confirmed') + " ") + st.count + (" " + L10n.t('frames'));
    } else if (st.state === 'pending') {
      cls = 'tx-status-pending';
      text = L10n.t('sending_awaiting_confirmation') + (st.count ? (" " + L10n.t('sent') + " ") + st.count + (" " + L10n.t('frames')) : '');
    } else if (st.count) {
      cls = 'tx-status-ok';
      text = (st.mode === 'stopped' ? (L10n.t('stopped_3') + " ") : '✓ ') + (L10n.t('sent_2') + " ") + st.count + (" " + L10n.t('frames')) +
        (st.lastAt ? ' · ' + txClock(st.lastAt) : '');
    } else {
      text = L10n.t('not_sent');
    }
    var title = cycling ? L10n.t('cyclic_tx') + period + ' ms' + L10n.punct(')')
      : error ? L10n.t('send_failed') : L10n.t('tx_status');
    if (st.bus || cycling) {
      var target = st.bus || txTarget(row);
      var shortBus = formatTxTarget(target, false), fullBus = formatTxTarget(target, true);
      title += '\n' + L10n.t('target') + shortBus;
      if (fullBus && fullBus !== shortBus) title += L10n.punct('(') + fullBus + L10n.punct(')');
    }
    title += ("\n" + L10n.t('confirmed_tx_total')) + st.count + (" " + L10n.t('frames'));
    if (st.lastAt) title += ("\n" + L10n.t('last')) + txClock(st.lastAt);
    if (error) title += ("\n" + L10n.t('error_2')) + error;
    return { text: text, cls: cls, title: title, cycling: cycling };
  }
  function txRefreshRowStatus(row, flash) {
    var list = $('txList');
    if (!list || !list.querySelector) return;
    var el = list.querySelector('.tx-status[data-rid="' + txEnsureRid(row) + '"]');
    if (!el) return;
    var info = txStatusInfo(row);
    el.textContent = info.text;
    el.title = info.title;
    el.className = 'tx-status' + (info.cls ? ' ' + info.cls : '');
    if (flash && el.classList) {
      el.classList.remove('tx-status-flash');
      void el.offsetWidth;   // restart the flash animation
      el.classList.add('tx-status-flash');
    }
    var rowEl = el.closest && el.closest('.tx-row');
    if (rowEl && rowEl.classList) rowEl.classList.toggle('tx-cycle-on', info.cycling);
  }
  function txMarkError(row, message) {
    var st = txStat(row);
    st.error = message;
    st.state = 'error';
    txRefreshRowStatus(row);
  }
  function txMarkCycleRowsError(message) {
    if (!state.tx.cycle) return;
    state.tx.cycle.forEach(function (entry, row) { txMarkError(row, message); });
  }
  function txHandleTxAck(ack) {
    var idx = -1;
    if (ack.key != null) {
      for (var i = 0; i < txPendingAcks.length; i++) {
        if (txPendingAcks[i].key === ack.key) { idx = i; break; }
      }
    }
    if (ack.key != null && idx < 0) return; // FIFO is only for legacy unkeyed acks
    var pending = idx >= 0 ? txPendingAcks.splice(idx, 1)[0] : txPendingAcks.shift();
    var row = pending && pending.row;
    if (ack.ok) {
      if (row) {
        var st = txStat(row);
        st.count += 1;
        st.lastAt = Date.now();
        st.state = 'ok';
        st.mode = 'once';
        st.error = '';
        st.bus = txResolveChannel(liveChannelByKey(ack.channel_key || row.channelKey));
        txRefreshRowStatus(row, true);
      }
      if (!txPendingAcks.length) {
        const target = txResolveChannel(liveChannelByKey(ack.channel_key));
        toast(() => L10n.t('bridge_confirmed_tx_to') + ' ' + formatTxTarget(target, false));
      }
      return;
    }
    var message = ack.message ? () => wireText(ack) : () => L10n.t('unknown_error');
    if (row) txMarkError(row, message);
    if (state.tx.cycle) { txMarkCycleRowsError(message); txCancelCycle(); renderTx(); }
    toast(() => L10n.t('bridge_send_failed') + message(), true);
  }
  function txFailPendingAcks(message) {
    var pending = txPendingAcks;
    txPendingAcks = [];
    pending.forEach(function (item) { txMarkError(item.row, message); });
  }
  // Bridge-side periodic counters. The bridge counter resets on replace /
  // reconnect; credit only the delta so the page total stays cumulative.
  function txHandleCycleStats(list, final, requestId) {
    if (!Array.isArray(list)) return;
    list.forEach(function (item) {
      var row = txRowByRid(item.key);
      if (!row || (!final && !(state.tx.cycle && state.tx.cycle.has(row)))) return;
      var sent = Number(item.sent);
      if (!Number.isFinite(sent) || sent < 0) return;
      var st = txStat(row);
      if (item.generation != null) {
        if (st.generation != null && item.generation < st.generation) return;
        if (item.generation !== st.generation) st.generationSent = 0;
        if (sent < st.generationSent) return;
        st.count += sent - st.generationSent;
        st.generationSent = sent;
        st.generation = item.generation;
      } else if (st.bridgeSent == null) st.count += sent;
      else if (sent >= st.bridgeSent) st.count += sent - st.bridgeSent;
      else st.count += sent;   // bridge counter restarted
      if (item.last_sent_at) st.lastAt = item.last_sent_at * 1000;
      if (final) {
        // Credit an earlier run without confirming a later stop for the same row.
        if (st.stopRequest == null || requestId === st.stopRequest) {
          st.awaitingFinal = false;
          st.stopRequest = null;
        }
        txRefreshRowStatus(row);
        return;
      }
      // A pending restart can still receive the previous run's counts.
      if (state.tx.cycle.get(row).pendingRequest != null) return;
      st.bridgeSent = sent;
      st.mode = 'cycle';
      st.error = '';
      st.bus = txTarget(row);
      txRefreshRowStatus(row);
    });
  }
  // Header select-all: none / partial / all, colour-coded. Clicking when
  // not all enabled enables every row; clicking when all enabled disables
  // every row. Goes through txSetRowEnabled so a running cycle upserts /
  // removes rows exactly like manual toggling.
  function txSelectAllState() {
    var rows = state.tx.rows;
    if (!rows.length) return 'none';
    var on = rows.filter(function (row) { return row.enabled; }).length;
    return on === 0 ? 'none' : (on === rows.length ? 'all' : 'partial');
  }
  function txSyncSelectAll() {
    var btn = $('txSelectAll');
    if (!btn || !btn.classList) return;
    var st = txSelectAllState();
    btn.classList.toggle('all', st === 'all');
    btn.classList.toggle('partial', st === 'partial');
    btn.disabled = !state.tx.rows.length;
    btn.title = st === 'all' ? L10n.t('deselect_all_tx_rows') : L10n.t('select_all_tx_rows');
    if (btn.setAttribute) btn.setAttribute('aria-pressed', st === 'all' ? 'true' : 'false');
  }
  function txToggleSelectAll() {
    if (!state.tx.rows.length) return;
    var target = txSelectAllState() !== 'all';
    state.tx.rows.slice().forEach(function (row) { txSetRowEnabled(row, target); });
    renderTx();
    txSaveSoon();
  }
  function renderTx(languageOnly) {
    if (languageOnly !== true) txSaveSoon();   // every structural change re-renders; typing hooks save too
    var list = $('txList'), rows = state.tx.rows;
    $('txMeta').textContent = rows.length + (" " + L10n.t('messages'));
    txSyncSelectAll();
    if (!rows.length) {
      list.innerHTML = ("<div class=\"tx-empty\">" + L10n.t('no_tx_rows_yet') + "<br>" + L10n.t('click_add_and_enter_id_data') + "<br>" + L10n.t('tx_setups_are_saved_in_this') + "</div>");
      return;
    }
    list.innerHTML = rows.map(function (row, i) {
      var rid = txEnsureRid(row), msg = state.msgById.get(txParseId(row.idText));
      var branch = msg && msg.mux ? txMuxBranch(row, msg) : null;
      var sigs = !msg || msg.fd ? [] : (msg.mux ? (branch ? branch.signals : []) : msg.signals);
      var expandable = !!(msg && !msg.fd && (msg.mux || sigs.length));
      var open = txExpanded.has(rid) && expandable;
      var data = msg ? txPayloadForSignal(row, msg) : null;
      var html = '<div class="tx-row' + (state.tx.cycle && state.tx.cycle.has(row) ? ' tx-cycle-on' : '') + '">' +
        (expandable
          ? '<button class="tx-toggle" data-tx-toggle="' + rid + ("\" title=\"" + L10n.t('toggle_signal_editor') + "\">") + (open ? '−' : '+') + '</button>'
          : '<span class="tx-toggle-space"></span>') +
        '<input type="checkbox" data-field="enabled" data-idx="' + i + '"' + (row.enabled ? ' checked' : '') + (" title=\"" + L10n.t('enable_this_message') + "\">") +
        (function () {
          var opts = txChannelOptions(row);
          var current = row.channelKey || (opts[0] && opts[0].key) || '';
          return '<select class="tx-channel-in" data-field="channelKey" data-idx="' + i +
            ("\" title=\"" + L10n.t('destination_can_bus') + "\" aria-label=\"" + L10n.t('tx_channel') + "\">") +
            opts.map(function (c) {
              return '<option value="' + escapeHtml(c.key) + '"' +
                (c.key === current ? ' selected' : '') + ' title="' +
                escapeHtml(c.interface + ' / ' + c.channel + (c.bitrate ? ' (' + txBitrateText(c.bitrate) + ')' : '')) + '">' + escapeHtml(c.label) + '</option>';
            }).join('') + '</select>';
        })() +
        '<span class="tx-id-wrap"><input type="text" class="tx-id-in" data-field="idText" data-idx="' + i + '" value="' + escapeHtml(row.idText) + ("\" autocomplete=\"off\" title=\"" + L10n.t('id_0x123_or_291_append_x') + "\">") +
        '<span class="tx-id-menu" hidden></span></span>' +
        '<span class="tx-name" title="' + escapeHtml(msg ? (msg.blocked || msg.name) : L10n.t('id_not_in_dbc')) + '">' + escapeHtml(msg ? msg.name + (msg.blocked ? ' ⚠' : '') : '') + '</span>' +
        '<input type="text" class="tx-data-in" data-field="dataText" data-idx="' + i + '" value="' + escapeHtml(row.dataText) + ("\" title=\"" + L10n.t('hex_bytes_signal_edits_update_these') + "\">") +
        '<input type="text" class="tx-period-in" data-field="period" data-idx="' + i + '" value="' + escapeHtml(row.period) + ("\" title=\"" + L10n.t('period_in_ms_0_disables_cyclic') + "\">") +
        (function () {
          var info = txStatusInfo(row);
          return '<span class="tx-status' + (info.cls ? ' ' + info.cls : '') + '" data-rid="' + rid +
            '" title="' + escapeHtml(info.title) + '">' + escapeHtml(info.text) + '</span>';
        })() +
        '<button class="view-btn" data-del="' + i + ("\" title=\"" + L10n.t('delete_row') + "\">×</button></div>");
      if (open) {
        var muxHtml = '';
        if (msg.mux) {
          muxHtml = ("<div class=\"tx-sig-row\"><span class=\"tx-sig-name\">" + L10n.t('mux_branch') + "</span><span class=\"sig-equals\">=</span>") +
            ("<select class=\"tx-sig-input tx-mux-select\" data-tx-mux aria-label=\"" + L10n.t('mux_branch') + "\" title=\"" + L10n.t('changing_branch_stops_this_row_review') + "\">") +
            '<option value="" disabled' + (row.muxSelection == null ? ' selected' : '') + (">" + L10n.t('select_a_branch') + "</option>") +
            Array.from(msg.mux.branches.values(), function (b) {
              return '<option value="' + escapeHtml(b.value) + '"' + (b.value === row.muxSelection ? ' selected' : '') +
                '>' + escapeHtml(b.label + ' [Mux ' + b.value + ' · ' + b.dlc + ' B]') + '</option>';
            }).join('') + '</select></div>';
        }
        var visibleSigs = sigs.filter(function (sig) { return !txIsReservedSignal(sig); });
        html += '<div class="tx-sigs" data-rid="' + rid + '">' + muxHtml +
          (visibleSigs.length ? '' : ("<div class=\"tx-sig-row tx-sig-empty\">" + L10n.t('no_editable_signals_reserved_bits_only') + "</div>")) +
          visibleSigs.map(function (sig) {
          var v = txSignalDisplayText(sig, data);
          return '<div class="tx-sig-row"><span class="tx-sig-name" title="' + escapeHtml(sig.name) +
            (sig.unit ? ' / ' + escapeHtml(sig.unit) : '') + '">' + escapeHtml(sig.name) +
            '</span><span class="sig-equals">=</span>' + txSigInputHtml(sig, v, rid, txSignalText(sig, data)) +
            (sig.unit ? '<span class="tx-sig-unit">' + escapeHtml(sig.unit) + '</span>' : '') + '</div>';
        }).join('') + '</div>';
      }
      return html;
    }).join('');
  }
  function refreshTxSigInputs(rid, row) {
    var panel = document.querySelector('.tx-sigs[data-rid="' + rid + '"]');
    if (!panel) return;
    var msg = state.msgById.get(txParseId(row.idText));
    if (!msg) return;
    var data = txPayloadForSignal(row, msg);
    Array.prototype.forEach.call(panel.querySelectorAll('[data-sig]'), function (inp) {
      if (inp === document.activeElement) return;
      var sig = null;
      for (var i = 0; i < msg.signals.length; i++) {
        if (signalToken(msg.signals[i]) === inp.dataset.sig) { sig = msg.signals[i]; break; }
      }
      if (!sig) return;
      inp.value = txSignalDisplayText(sig, data);
    });
    txSyncEnumChecks(panel, row);
  }

  function txCloseEnumMenus(except) {
    Array.prototype.forEach.call(document.querySelectorAll('.tx-enum-menu'), function (menu) {
      if (menu !== except) menu.hidden = true;
    });
  }
  function txToggleEnumMenu(wrap, forceOpen) {
    if (!wrap) return;
    var menu = wrap.querySelector('.tx-enum-menu');
    if (!menu) return;
    var open = forceOpen ? true : menu.hidden;
    txCloseEnumMenus(menu);
    menu.hidden = !open;
  }

  // ID autocomplete from imported DBC/.sym messages; free-form IDs stay valid.
  function txIdCandidates(query) {
    var q = String(query || '').trim().toLowerCase();
    var qHex = q.replace(/^0x/, '').replace(/x$/, '');
    var out = [];
    state.msgById.forEach(function (msg) {
      if (out.length >= 50) return;
      var rawId = msg.id % 0x80000000;
      var hex = rawId.toString(16);
      if (!q || hex.indexOf(qHex) !== -1 || String(rawId).indexOf(q) !== -1 ||
          String(msg.name || '').toLowerCase().indexOf(q) !== -1) {
        out.push({ text: Parsers.idText(msg.id), name: msg.name || '' });
      }
    });
    return out;
  }
  function txCloseIdMenus(except) {
    Array.prototype.forEach.call(document.querySelectorAll('.tx-id-menu'), function (menu) {
      if (menu !== except) { menu.hidden = true; menu.innerHTML = ''; }
    });
  }
  function txShowIdMenu(inp, query) {
    var wrap = inp.closest('.tx-id-wrap');
    var menu = wrap && wrap.querySelector('.tx-id-menu');
    if (!menu) return;
    var cands = txIdCandidates(query);
    txCloseIdMenus(menu);
    txCloseEnumMenus();
    if (!cands.length) { menu.hidden = true; menu.innerHTML = ''; return; }
    menu.innerHTML = cands.map(function (c) {
      return '<button type="button" class="tx-id-opt" data-tx-id-opt="' + escapeHtml(c.text) + '">' +
        escapeHtml(c.text) + (c.name ? '  ' + escapeHtml(c.name) : '') + '</button>';
    }).join('');
    menu.hidden = false;
  }
  function txMoveIdActive(inp, delta) {
    var wrap = inp.closest('.tx-id-wrap');
    var menu = wrap && wrap.querySelector('.tx-id-menu');
    if (!menu || menu.hidden) { txShowIdMenu(inp, inp.value); return; }
    var opts = menu.querySelectorAll('.tx-id-opt');
    if (!opts.length) return;
    var cur = -1;
    for (var i = 0; i < opts.length; i++) if (opts[i].classList.contains('tx-id-opt-active')) cur = i;
    var next = cur < 0 ? (delta > 0 ? 0 : opts.length - 1)
      : Math.max(0, Math.min(opts.length - 1, cur + delta));
    for (var j = 0; j < opts.length; j++) opts[j].classList.toggle('tx-id-opt-active', j === next);
    opts[next].scrollIntoView({ block: 'nearest' });
  }
  function txPickId(inp, text) {
    inp.value = text;
    txCloseIdMenus();
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function txSendFrame(frame) {
    return !!(state.live.on && state.live.link && state.live.link.sendFrame(frame));
  }
  function txPrepareRow(row, periodic) {
    var period = 0;
    if (periodic) {
      var t = String(row.period).trim();
      if (!/^\d+$/.test(t) || !Number.isSafeInteger(Number(t)) || Number(t) > 2147483647) {
        throw L10n.error(() => L10n.t('period_must_be_an_integer_in'));
      }
      period = Number(t);
      if (period === 0) return null;
      if (period < 50) throw L10n.error(() => L10n.t('period_must_be_0_or_at'));
    }
    if (state.live.on && row.channelKey && !liveChannelByKey(row.channelKey)) {
      throw L10n.error(() => L10n.t('channel_offline') + row.channelKey + L10n.t('select_or_connect_a_channel'));
    }
    if (state.live.on && state.live.channels.length) {
      var target = liveChannelByKey(row.channelKey) || state.live.channels[0];
      if (target.state === 'error') throw L10n.error(() => L10n.t('channel_disconnected') + target.label);
    }
    return { row: row, frame: txFrame(row), period: period };
  }
  function txPreparedRows(periodic) {
    var rows = [];
    state.tx.rows.forEach(function (row, i) {
      if (!row.enabled) return;
      try {
        var checked = txPrepareRow(row, periodic);
        if (checked) rows.push(checked);
      } catch (e) {
        var err = L10n.error(() => L10n.t('tx_row') + ' ' + (i + 1) + ' ' + L10n.t('colon') +
          (e.format ? e.format() : e.message));
        err.txRow = row;
        throw err;
      }
    });
    return rows;
  }
  function txSendOnce() {
    if (disconnectTimer != null) return;
    var rows;
    try { rows = txPreparedRows(false); }
    catch (e) {
      if (e.txRow) txMarkError(e.txRow, e.format || e.message);
      toast(e.format || e.message, true);
      return;
    }
    if (!rows.length) { toast(() => L10n.t('no_tx_rows_enabled'), true); return; }
    if (!state.live.on) {
      rows.forEach(function (r) { txMarkError(r.row, () => L10n.t('bus_disconnected_nothing_sent')); });
      toast(() => L10n.t('bus_disconnected_sending_disabled'), true);
      return;
    }
    var n = 0;
    for (var i = 0; i < rows.length; i++) {
      var key = txEnsureRid(rows[i].row);
      if (!txSendFrame(Object.assign({}, rows[i].frame, { key: key }))) {
        for (var j = i; j < rows.length; j++) {
          txMarkError(rows[j].row, () => L10n.t('connection_unavailable_nothing_sent'));
        }
        break;
      }
      txPendingAcks.push({ row: rows[i].row, key: key, channelKey: rows[i].frame.channel_key });
      var st = txStat(rows[i].row);
      st.state = 'pending';
      st.mode = 'once';
      st.error = '';
      txRefreshRowStatus(rows[i].row);
      n++;
    }
    toast(() => n === rows.length
      ? (L10n.t('submitted') + " ") + n + (" " + L10n.t('frames_awaiting_confirmation'))
      : (L10n.t('connection_unavailable_submitted') + " ") + n + ' / ' + rows.length + (" " + L10n.t('frames')), n !== rows.length);
  }
  function txCycleRow(entry) {
    return { key: txEnsureRid(entry.row), period_ms: entry.period, frame: entry.frame };
  }
  function txBridgeCycle(command, payload) {
    var link = state.live.link;
    return !!(link && typeof link.sendCycle === 'function' && link.sendCycle(command, payload));
  }
  function txCycleConnectionLost(reason) {
    txMarkCycleRowsError(reason);
    txCancelCycle(false);
    if (state.live.on) disconnectLive();
    renderTx();
    toast(reason, true);
  }
  function txStartCycle() {
    if (disconnectTimer != null) return;
    if (state.tx.cycle) {
      const cycleSize = state.tx.cycle.size;
      toast(() => L10n.t('cyclic_tx_already_running') + cycleSize + (" " + L10n.t('entries')));
      return;
    }
    if (!state.live.on) { toast(() => L10n.t('connect_before_cyclic_tx'), true); return; }
    if (!state.live.link || !state.live.link.supportsCycle) {
      state.tx.rows.forEach(function (row) {
        if (row.enabled) txMarkError(row, () => L10n.t('update_bridge_zip_for_cyclic_tx'));
      });
      toast(() => L10n.t('local_cyclic_tx_requires_a_newer'), true);
      return;
    }
    var rows;
    try { rows = txPreparedRows(true); }
    catch (e) {
      if (e.txRow) txMarkError(e.txRow, e.format || e.message);
      toast(e.format || e.message, true);
      return;
    }
    if (!rows.length) { toast(() => L10n.t('no_enabled_cyclic_rows_period_0'), true); return; }
    if (rows.length > 256) { toast(() => L10n.t('maximum_256_cyclic_rows'), true); return; }
    if (!txBridgeCycle('replace', { rows: rows.map(txCycleRow) })) {
      rows.forEach(function (r) { txMarkError(r.row, () => L10n.t('cyclic_request_not_delivered')); });
      txCycleConnectionLost(() => L10n.t('disconnected_cyclic_request_not_delivered'));
      return;
    }
    state.tx.cycle = new Map(rows.map(function (r) { return [r.row, r]; }));
    rows.forEach(function (r) {
      r.pendingRequest = state.live.link.cycleRequestId;
      var st = txStat(r.row);
      st.stopRequest = null;
      st.awaitingFinal = false;
      st.bridgeSent = null;   // first bridge stats report credits from zero
      st.mode = 'cycle';
      st.error = '';
      st.bus = txTarget(r.row);
    });
    renderTx();
    txRefreshTxHint();
    toast(() => L10n.t('submitted_cyclic_setup') + rows.length + (" " + L10n.t('rows_awaiting_confirmation')));
  }
  function txSetRowEnabled(row, enabled) {
    var cycle = state.tx.cycle;
    if (row.enabled === enabled) return row.enabled;
    if (!cycle) { row.enabled = enabled; return enabled; }
    if (enabled) {
      var entry;
      try { entry = txPrepareRow(row, true); }
      catch (e) { txMarkError(row, e.format || e.message); toast(e.format || e.message, true); return false; }
      if (entry) {
        if (!txBridgeCycle('upsert', { row: txCycleRow(entry) })) {
          txMarkError(row, () => L10n.t('disconnected_cannot_update_cyclic_row'));
          txCycleConnectionLost(() => L10n.t('disconnected_cannot_update_cyclic_row'));
          return false;
        }
        entry.pendingRequest = state.live.link.cycleRequestId;
        cycle.set(row, entry);
        var st = txStat(row);
        st.awaitingFinal = false;
        st.stopRequest = null;
        st.bridgeSent = null;
        st.mode = 'cycle';
        st.error = '';
        st.bus = txTarget(row);
      }
    } else if (cycle.has(row)) {
      if (!txBridgeCycle('remove', { key: txEnsureRid(row) })) {
        txCycleConnectionLost(() => L10n.t('disconnected_row_stop_unconfirmed'));
      }
      cycle.delete(row);
      var stopped = txStat(row);
      if (!stopped.error) {
        stopped.mode = 'stopped';
        if (state.live.link && state.live.link.supportsTxStats) {
          stopped.awaitingFinal = true;
          stopped.stopRequest = state.live.link.cycleRequestId;
        }
      }
      stopped.bridgeSent = null;
    }
    row.enabled = enabled;
    if (!cycle.size) state.tx.cycle = null;
    txRefreshRowStatus(row);
    txRefreshTxHint();
    return enabled;
  }
  function txCancelCycle(notifyBridge) {
    var running = state.tx.cycle;
    state.tx.cycle = null;
    if (running) {
      running.forEach(function (entry, row) {
        var st = txStat(row);
        if (!st.error) st.mode = 'stopped';
        // LiveLink clears its capabilities before notifying us of a transport loss.
        if (!st.error && (!state.live.on || (state.live.link && state.live.link.supportsTxStats))) {
          st.awaitingFinal = true;
          st.stopRequest = null;
        }
        st.bridgeSent = null;
        txRefreshRowStatus(row);
      });
      txRefreshTxHint();
    }
    // Explicit Stop All must reach the bridge even if our local map is empty.
    if (notifyBridge === false || !state.live.on || (!running && notifyBridge !== true)) return true;
    if (txBridgeCycle('stop', {})) {
      state.live.link.pendingStop = state.live.link.cycleRequestId;
      txRefreshTxHint();
      if (running) running.forEach(function (entry, row) {
        txStat(row).stopRequest = state.live.link.cycleRequestId;
      });
      return true;
    }
    txCycleConnectionLost(() => L10n.t('disconnected_cyclic_stop_unconfirmed'));
    return false;
  }
  function txPauseForEdit() {
    if (!state.tx.cycle) return;
    if (!txCancelCycle()) return;
    $('txList').querySelectorAll('.tx-cycle-on').forEach(function (el) { el.classList.remove('tx-cycle-on'); });
    toast(() => L10n.t('tx_list_changed_requested_cyclic_stop'));
  }
  function txStopCycle() {
    if (!state.live.on || !state.live.link || !state.live.link.supportsCycle) return;
    var accepted = txCancelCycle(true);
    renderTx();
    if (accepted) toast(() => L10n.t('requested_cyclic_stop'));
  }
  /* Automatic view font size with manual overrides and reset. */
  function autoViewFont(w) {
    // Start at 10 px for 360 px panels, grow by 1 per 200 px up to 15.
    return clampNum(Math.round(10 + (w - 360) / 200), 10, 15);
  }
  function applyViewFont(kind) {
    var body = $(kind === 'rx' ? 'rxBody' : 'txBody');
    if (!body) return;
    var manual = state.uiFont[kind];
    var fs = manual || autoViewFont(body.clientWidth || 360);
    // Avoid redundant writes in ResizeObserver callbacks.
    var key = fs + (manual ? 'm' : 'a');
    if (body.dataset.fsKey !== key) {
      body.dataset.fsKey = key;
      body.dataset.fs = fs;
      body.style.setProperty('--vfs', fs + 'px');
    }
    var lab = document.querySelector('[data-fs-label="' + kind + '"]');
    if (lab) {
      lab.textContent = manual ? String(fs) : L10n.t('a');
      lab.classList.toggle('manual', !!manual);
      lab.title = manual
        ? (L10n.t('now') + " ") + fs + L10n.t('px_click_to_restore_auto_size')
        : (L10n.t('auto_font_size') + " ") + fs + L10n.t('px_click_a_a_to_adjust');
    }
  }
  function setViewFont(kind, act) {
    var body = $(kind === 'rx' ? 'rxBody' : 'txBody');
    if (!body) return;
    if (act === 'auto') state.uiFont[kind] = null;
    else {
      var cur = state.uiFont[kind] || autoViewFont(body.clientWidth || 360);
      state.uiFont[kind] = clampNum(cur + (act === '+' ? 1 : -1), 9, 20);
    }
    applyViewFont(kind);
  }
  function bindFontControls() {
    document.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[data-font]');
      if (!b) return;
      var parts = b.dataset.font.split(':');
      setViewFont(parts[0], parts[1]);
    });
    if (window.ResizeObserver) {
      var ro = new ResizeObserver(function (entries) {
        entries.forEach(function (en) {
          var kind = en.target.id === 'rxBody' ? 'rx' : 'tx';
          applyViewFont(kind);
        });
      });
      ['rxBody', 'txBody'].forEach(function (id) { var el = $(id); if (el) ro.observe(el); });
    }
    applyViewFont('rx'); applyViewFont('tx');
  }

  // Use measured widths because CSS variables can contain calc().
  function headWidth(viewSel, col) {
    return function () {
      var el = document.querySelector(viewSel + ' .rx-head span[data-col="' + col + '"], ' +
        viewSel + ' .tx-head span[data-col="' + col + '"]');
      return el ? el.offsetWidth : 0;
    };
  }
  var colSpecs = {
    'rx:time': { body: 'rxBody', css: '--rx-time-w', def: 62, min: 40, max: 200, dir: 1, measure: headWidth('#viewReceive', 'time') },
    'rx:channel': { body: 'rxBody', css: '--rx-channel-w', def: 46, min: 36, max: 240, dir: 1, measure: headWidth('#viewReceive', 'channel') },
    'rx:dir': { body: 'rxBody', css: '--rx-dir-w', def: 34, min: 28, max: 120, dir: 1, measure: headWidth('#viewReceive', 'dir') },
    'rx:id': { body: 'rxBody', css: '--rx-id-w', def: 84, min: 44, max: 240, dir: 1, measure: headWidth('#viewReceive', 'id') },
    'rx:name': { body: 'rxBody', css: '--rx-name-w', def: 110, min: 40, max: 380, dir: 1, measure: headWidth('#viewReceive', 'name') },
    // Data flexes until explicitly resized.
    'rx:data': {
      body: 'rxBody', css: '--rx-data-w', def: 160, min: 60, max: 1200, dir: 1, attr: 'data-dataw',
      measure: headWidth('#viewReceive', 'data')
    },
    'tx:id': { body: 'txBody', css: '--tx-id-w', def: 86, min: 54, max: 240, dir: 1, measure: headWidth('#viewTransmit', 'id') },
    'tx:name': { body: 'txBody', css: '--tx-name-w', def: 96, min: 40, max: 380, dir: 1, measure: headWidth('#viewTransmit', 'name') },
    'tx:period': {
      body: 'txBody', css: '--tx-period-w', def: 54, min: 38, max: 200, dir: -1,
      measure: function () {
        var el = document.querySelector('#viewTransmit .tx-head span:nth-child(6)');
        return el ? el.offsetWidth : 54;
      }
    }
  };
  // Dragged column widths persist in localStorage (one overwritten slot,
  // like the TX config); double-click reset removes that column's entry.
  var COL_WIDTH_KEY = 'canoe-like.colWidths.v1';
  function loadColWidths() {
    try {
      var saved = JSON.parse(localStorage.getItem(COL_WIDTH_KEY) || 'null');
      return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    } catch (err) { return {}; }
  }
  function saveColWidth(key, width) {
    try {
      var saved = loadColWidths();
      if (width == null) delete saved[key]; else saved[key] = Math.round(width);
      if (Object.keys(saved).length) localStorage.setItem(COL_WIDTH_KEY, JSON.stringify(saved));
      else localStorage.removeItem(COL_WIDTH_KEY);
    } catch (err) { /* private mode / quota: widths just do not persist */ }
  }
  function restoreColWidths() {
    var saved = loadColWidths();
    Object.keys(colSpecs).forEach(function (key) {
      var spec = colSpecs[key], body = $(spec.body), w = Number(saved[key]);
      if (!body || !body.style || !body.style.setProperty || !isFinite(w)) return;
      body.style.setProperty(spec.css, Math.round(clampNum(w, spec.min, spec.max)) + 'px');
      if (spec.attr && body.setAttribute) body.setAttribute(spec.attr, '');
    });
  }
  function bindColResizers() {
    restoreColWidths();
    document.addEventListener('mousedown', function (e) {
      var h = e.target.closest && e.target.closest('[data-resize-col]');
      if (!h) return;
      var spec = colSpecs[h.dataset.resizeCol];
      var body = spec && $(spec.body);
      if (!spec || !body) return;
      e.preventDefault();
      // Drag from actual widths, including font scaling.
      var cur = spec.measure ? spec.measure() : 0;
      if (!isFinite(cur) || !cur) cur = parseFloat(getComputedStyle(body).getPropertyValue(spec.css));
      if (!isFinite(cur) || !cur) cur = spec.def;
      var x0 = e.clientX, dragged = null;
      h.classList.add('active');
      document.body.style.cursor = 'col-resize';
      function move(ev) {
        var w = clampNum(cur + (ev.clientX - x0) * spec.dir, spec.min, spec.max);
        dragged = Math.round(w);
        body.style.setProperty(spec.css, dragged + 'px');
        if (spec.attr) body.setAttribute(spec.attr, '');
      }
      function up() {
        h.classList.remove('active');
        document.body.style.cursor = '';
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        if (dragged != null) saveColWidth(h.dataset.resizeCol, dragged);
      }
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    document.addEventListener('dblclick', function (e) {
      var h = e.target.closest && e.target.closest('[data-resize-col]');
      if (!h) return;
      var spec = colSpecs[h.dataset.resizeCol];
      var body = spec && $(spec.body);
      if (spec && body) {
        body.style.removeProperty(spec.css);
        if (spec.attr) body.removeAttribute(spec.attr);
        saveColWidth(h.dataset.resizeCol, null);
      }
    });
  }

  function bindRightViews() {
    bindRightLayout();
    bindColResizers();
    bindFontControls();
    applyRightLayout();
    $('rxChannelFilter').onchange = function () {
      if (state.live.on) {
        state.live.rxFilter = this.value;
        liveTick();
        renderReceive(true);
      } else {
        switchTraceChannelByIndex(Number(this.value));
      }
    };
    $('rxSortId').onclick = function () { toggleRxSort('id'); };
    $('rxSortName').onclick = function () { toggleRxSort('name'); };
    $('rxPrev').onclick = function () { changeRxPage(rxPageIndex - 1); };
    $('rxNext').onclick = function () { changeRxPage(rxPageIndex + 1); };
    $('rxPage').onchange = function () { changeRxPage(this.selectedIndex); };
    $('rxFollow').onchange = function () {
      if (this.checked && !rxSort && rxPageCache) {
        rxPageIndex = Math.max(0, $('rxPage').length - 1);
        rxPageCache.scrollEnd = true;
      }
      renderReceive();
    };
    bindBookmarks();
    $('traceReturn').onclick = function () { locateRow(pinnedFrame); };
    $('clearPin').onclick = clearTracePin;
    $('traceAtCursor').onclick = function () { locateRow(traceAt(view.cursorA)); };
    $('rxList').onclick = function (e) {
      var link = e.target.closest && e.target.closest('.trace-link');
      if (link) return locateWave(rxFrameById.get(Number(link.closest('.rx-row').dataset.rid)));
      var tog = e.target.closest && e.target.closest('.rx-toggle');
      if (!tog || tog.classList.contains('empty')) return;
      var row = tog.closest('.rx-row');
      if (!row) return;
      if (row.dataset.rxId != null) {
        var oid = parseInt(row.dataset.rxId, 10), msg = state.msgById.get(oid);
        var okey = row.dataset.rxKey || oid;
        if (!msg || !msg.signals.length) return;
        if (rxIdExpanded.has(okey)) rxIdExpanded.delete(okey); else rxIdExpanded.add(okey);
        renderReceive(true);
        return;
      }
      var rid = parseInt(row.dataset.rid, 10);
      var frame = rxFrameById.get(rid);
      var m = frame && state.msgById.get(Parsers.frameKey(frame));
      var sigs = frame && Parsers.activeSignals(m, frame.data, frame.fd || frame.bus === 'CAN FD');
      if (!sigs || !sigs.length) return;
      // Expand rows in place to avoid scroll jumps during playback.
      var panel = row.querySelector('.rx-sigs');
      var open;
      if (rxExpanded.has(rid)) { rxExpanded.delete(rid); open = false; }
      else { rxExpanded.add(rid); open = true; }
      if (open && !panel) {
        panel = document.createElement('div');
        panel.className = 'rx-sigs';
        panel.innerHTML = rxSigsHtml(frame, rxLayoutOrder(sigs));
        row.appendChild(panel);
      } else if (!open && panel) {
        panel.remove();
      }
      tog.textContent = open ? '−' : '+';
    };
    $('rxOverwrite').onchange = function () {
      rxOverwrite = this.checked;
      releaseReceiveRows();
      rxSource = null;
      $('rxList').innerHTML = '';
      renderReceive(true);
    };
    $('rxClear').onclick = function () {
      // Clear hides frames through the current index.
      // Active IDs return as new frames arrive. Silent rows stay hidden.
      var end = rxFrameEnd();
      rxFloor = end; rxFloorSource = state.frames || [];
      releaseReceiveRows();
      rxLastOrderLen = 0;
      rxIdExpanded.clear();
      rxSource = rxFloorSource; rxScanIndex = end;
      rxChronSource = rxFloorSource; rxChronEnd = end;
      $('rxList').innerHTML = '';
      rxFrameById.clear(); rxExpanded.clear();
      renderReceive(true);
    };
    $('rxLimit').onchange = function () {
      var v = parseInt(this.value, 10);
      state.rxLimit = clampNum(isFinite(v) ? v : 2000, 100, 10000);
      this.value = state.rxLimit;
      rxChronSource = null;   // Rebuild with the new limit.
      renderReceive(true);
    };
    $('txAdd').onclick = function () {
      txPauseForEdit();
      var row = { enabled: false, idText: '', dataText: '', period: '100',
        channelKey: (state.live.channels[0] || {}).key || '' };
      txEnsureRid(row);
      state.tx.rows.push(row);
      renderTx();
    };
    $('txRemove').onclick = function () {
      if (!state.tx.rows.length) return;
      txPauseForEdit();
      state.tx.rows.pop(); renderTx();
    };
    $('txClear').onclick = function () {
      if (!state.tx.rows.length) { txSaveNow(); return; }
      if (!window.confirm(L10n.t('clear_all_tx_rows_and_remove'))) return;
      txPauseForEdit();
      state.tx.rows = []; txExpanded.clear();
      renderTx(); txSaveNow();   // empty list removes the saved key at once
      toast(() => L10n.t('tx_setup_cleared'));
    };
    $('txExport').onclick = txExportConfig;
    $('txImport').onclick = function () { $('txImportFile').click(); };
    $('txImportFile').onchange = function () {
      var file = this.files && this.files[0];
      this.value = '';   // allow re-importing the same file
      if (file) txImportConfigFile(file);
    };
    $('txSelectAll').onclick = txToggleSelectAll;
    $('txSendOnce').onclick = txSendOnce;
    $('txCycle').onclick = txStartCycle;
    $('txStopCycle').onclick = txStopCycle;
    $('txList').addEventListener('input', function (e) {
      var check = e.target.closest && e.target.closest('input[data-field="enabled"]');
      if (check) {
        var checkedRow = state.tx.rows[parseInt(check.dataset.idx, 10)];
        if (!checkedRow) return;
        check.checked = txSetRowEnabled(checkedRow, check.checked);
        check.closest('.tx-row').classList.toggle('tx-cycle-on', !!(state.tx.cycle && state.tx.cycle.has(checkedRow)));
        txSyncSelectAll();
        txSaveSoon();
        return;
      }
      // Native checkbox input precedes change. Only direct raw fields
      // pause all schedules. Signal, mux and channel edits commit on change.
      var inp = e.target.closest && e.target.closest('input[data-field]');
      if (!inp) return;
      txPauseForEdit();
      var i = parseInt(inp.dataset.idx, 10), row = state.tx.rows[i];
      if (!row) return;
      row[inp.dataset.field] = inp.type === 'checkbox' ? inp.checked : inp.value;
      txSaveSoon();
      if (inp.dataset.field === 'idText') {
        txShowIdMenu(inp, inp.value);
        var m2 = state.msgById.get(txParseId(inp.value));
        var nm = inp.closest('.tx-row').querySelector('.tx-name');
        if (nm) nm.textContent = m2 ? m2.name : '';
      } else if (inp.dataset.field === 'dataText') {
        refreshTxSigInputs(row.rid, row);
      }
    });
    $('txList').addEventListener('focusin', function (e) {
      var idInp = e.target.closest && e.target.closest('.tx-id-in');
      if (idInp) txShowIdMenu(idInp, '');
    });
    $('txList').addEventListener('keydown', function (e) {
      var idInp = e.target.closest && e.target.closest('.tx-id-in');
      if (idInp && !e.isComposing) {
        var idMenu = idInp.closest('.tx-id-wrap').querySelector('.tx-id-menu');
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          txMoveIdActive(idInp, e.key === 'ArrowDown' ? 1 : -1);
          return;
        }
        if (e.key === 'Enter') {
          var active = idMenu && !idMenu.hidden && idMenu.querySelector('.tx-id-opt-active');
          e.preventDefault();
          if (active) txPickId(idInp, active.dataset.txIdOpt);
          else { txCloseIdMenus(); idInp.blur(); }
          return;
        }
        if (e.key === 'Escape') { txCloseIdMenus(); return; }
      }
      var inp = e.target.closest && e.target.closest('input[data-sig]');
      if (!inp) return;
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        inp.blur();   // Native change event commits numeric input exactly once.
      } else if (e.key === 'ArrowDown' && inp.classList.contains('tx-enum-input')) {
        e.preventDefault();
        txToggleEnumMenu(inp.closest('.tx-enum-wrap'), true);
      } else if (e.key === 'Escape') {
        txCloseEnumMenus();
      }
    });
    $('txList').addEventListener('change', function (e) {
      var chanInp = e.target.closest && e.target.closest('select[data-field="channelKey"]');
      if (chanInp) {
        var chanRow = state.tx.rows[parseInt(chanInp.dataset.idx, 10)];
        if (!chanRow) return;
        txPauseForEdit();
        chanRow.channelKey = chanInp.value;
        txSaveSoon();
        txRefreshRowStatus(chanRow);
        const chosenChannel = chanInp.options[chanInp.selectedIndex].textContent;
        toast(() => (L10n.t('tx_channel_changed_to') + " ") + chosenChannel);
        return;
      }
      var muxInp = e.target.closest && e.target.closest('[data-tx-mux]');
      if (muxInp) {
        var muxRow = txRowByRid(Number(muxInp.closest('.tx-sigs').dataset.rid));
        if (!muxRow) return;
        try {
          txChooseMux(muxRow, muxInp.value);
          toast(() => L10n.t('branch_selected_review_data_and_reselect'));
        } catch (err) { toast(err.format || err.message, true); }
        renderTx();
        return;
      }
      var bitBox = e.target.closest && e.target.closest('[data-tx-enum-bit]');
      if (bitBox) {
        var bPanel = bitBox.closest('.tx-sigs');
        var bRow = txRowByRid(parseInt(bPanel.dataset.rid, 10));
        var bWrap = bitBox.closest('.tx-enum-wrap');
        var bInp = bWrap.querySelector('input[data-sig]');
        if (!bRow || !bInp) return;
        var bSig = txFindTxSig(bRow, bInp.dataset.sig);
        var bMsg = state.msgById.get(txParseId(bRow.idText));
        if (!bSig) return;
        var cur = BigInt(txSignalText(bSig, txPayloadForSignal(bRow, bMsg)) || 0);
        var bit = BigInt(bitBox.dataset.txEnumBit);
        bInp.value = String(bitBox.checked ? (cur | bit) : (cur & ~bit));
        bInp.dispatchEvent(new Event('change', { bubbles: true }));
        txSyncEnumChecks(bPanel, bRow);   // menu stays open for more toggling
        return;
      }
      var sigInp = e.target.closest && e.target.closest('[data-sig]');
      if (sigInp) {
        var panel = sigInp.closest('.tx-sigs'), rid = parseInt(panel.dataset.rid, 10);
        var row = txRowByRid(rid);
        if (!row) return;
        try {
          txCommitSignal(row, sigInp.dataset.sig, sigInp.value);
          txSaveSoon();
          var idx = state.tx.rows.indexOf(row);
          var raw = document.querySelector('.tx-data-in[data-idx="' + idx + '"]');
          if (raw) raw.value = row.dataText;
          refreshTxSigInputs(rid, row);
        } catch (err) {
          var msg = state.msgById.get(txParseId(row.idText));
          var sig = msg && msg.signals.find(function (s) { return signalToken(s) === sigInp.dataset.sig; });
          var oldText = sig ? txSignalDisplayText(sig, txPayloadForSignal(row, msg)) : '';
          sigInp.value = oldText;
          toast(() => L10n.errorText(err) + L10n.t('original_data_kept'), true);
        }
        return;
      }
      var inp = e.target.closest && e.target.closest('[data-field="idText"]');
      if (inp) {
        var idRow = state.tx.rows[Number(inp.dataset.idx)];
        if (idRow) Parsers.switchTxRowId(idRow, txParseId(idRow.idText));
        setTimeout(function () { renderTx(); }, 0);
      }
      var rawInp = e.target.closest && e.target.closest('[data-field="dataText"]');
      var rawRow = rawInp && state.tx.rows[Number(rawInp.dataset.idx)];
      var rawMsg = rawRow && state.msgById.get(txParseId(rawRow.idText));
      if (rawMsg && rawMsg.mux) setTimeout(renderTx, 0);   // ID changes can add or remove a signal editor.
    });
    $('txList').addEventListener('click', function (e) {
      var enumBtn = e.target.closest && e.target.closest('[data-tx-enum-btn]');
      if (enumBtn) {
        txToggleEnumMenu(enumBtn.closest('.tx-enum-wrap'));
        return;
      }
      var enumClear = e.target.closest && e.target.closest('[data-tx-enum-clear]');
      if (enumClear) {
        var cWrap = enumClear.closest('.tx-enum-wrap');
        var cInp = cWrap.querySelector('input[data-sig]');
        var cPanel = enumClear.closest('.tx-sigs');
        var cRow = cPanel && txRowByRid(parseInt(cPanel.dataset.rid, 10));
        cInp.value = '0';
        cInp.dispatchEvent(new Event('change', { bubbles: true }));
        if (cRow) txSyncEnumChecks(cPanel, cRow);
        return;
      }
      var enumOpt = e.target.closest && e.target.closest('[data-tx-enum-opt]');
      if (enumOpt) {
        var wrap = enumOpt.closest('.tx-enum-wrap');
        var einp = wrap.querySelector('input[data-sig]');
        einp.value = enumOpt.dataset.txEnumOpt;
        txCloseEnumMenus();
        einp.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }
      var tog = e.target.closest && e.target.closest('[data-tx-toggle]');
      if (tog) {
        var trid = parseInt(tog.dataset.txToggle, 10);
        if (txExpanded.has(trid)) txExpanded.delete(trid); else txExpanded.add(trid);
        renderTx();
        return;
      }
      var btn = e.target.closest && e.target.closest('[data-del]');
      if (!btn) return;
      txPauseForEdit();
      state.tx.rows.splice(parseInt(btn.dataset.del, 10), 1);
      renderTx();
    });
    $('txList').addEventListener('mousedown', function (e) {
      var idOpt = e.target.closest && e.target.closest('[data-tx-id-opt]');
      if (!idOpt) return;
      e.preventDefault();
      var idInp = idOpt.closest('.tx-id-wrap').querySelector('.tx-id-in');
      txPickId(idInp, idOpt.dataset.txIdOpt);
    });
    document.addEventListener('click', function (e) {
      if (!(e.target.closest && e.target.closest('.tx-enum-wrap'))) txCloseEnumMenus();
      if (!(e.target.closest && e.target.closest('.tx-id-wrap'))) txCloseIdMenus();
    });
    updateTxUI(); renderReceive(); renderTx();
  }

  /* ---------- boot: empty by default ---------- */
  L10n.init();
  L10n.onChange(function () {
    applyTips();
    if (lastSummary) $('summaryText').value = sessionSummary(lastSummary, lastSummary.status, lastSummary.ended);
    $('btnFullscreen').querySelector('.lbl').textContent = document.body.classList.contains('focus-mode')
      ? L10n.t('exit_full_screen') : L10n.t('full_screen');
    for (const id of ['liveStatus','managerHint','convertDetected','convertNote','summaryNote','ascNote','hwConfirmText','toast']) {
      L10n.refreshNotice($(id));
    }
    if (pinnedFrame) renderTracePin(pinnedFrame, pinnedMatch);
    var menu = $('fileMenu');
    if (!menu.classList.contains('hidden')) {
      openFileMenu(menu.dataset.kind, $(menu.dataset.kind === 'db' ? 'chipDbc' : 'chipTrace'));
    }
    if ($('bookmarkDialog').open) {
      var draft = $('bookmarkLabel').value;
      renderBookmarks();
      $('bookmarkLabel').value = draft;
    }
    var channels = JSON.parse($('traceChannel').dataset.channels || '[]');
    updateRxChannelInfo(channels, state.traceFrames || []);
    if (!state.live.on && channels.length > 1) {
      var all = $('traceChannel').querySelector('option[value="-1"]');
      if (all) all.textContent = L10n.t('all_signals') + ' ' + state.traceLabels.get(channels[0]) + L10n.punct(')');
    }
    if ($('filterDialog').open) { renderFilterSchemes(); renderFilterTree(); }
    if (rxFilter.active) $('rxList').closest('.rx-body').querySelector('.rx-head').classList.remove('rx-head-filter');
    setupGuide();
    if (!$('helpDialog').classList.contains('hidden')) renderHelp($('helpSearch').value);
    databaseLabels(state.dbs[state.dbIndex]);
    refreshFileChips();
    // Footer/dynamic labels re-render immediately, even when the bus is
    // silent or no log is loaded; never wait for the next data refresh.
    $('statusMessages').textContent = L10n.t('messages_3') + (state.db ? state.db.messages.length : 0);
    if (state.live.on) {
      $('statusMode').textContent = $('statusPlay').textContent = L10n.t('live');
      updateLiveStatsBar();
      var liveWin = state.live.window || 10;
      $('beginInfo').textContent = L10n.t('start_2') + view.viewStart.toFixed(3);
      $('endInfo').textContent = L10n.t('end_2') + view.viewEnd.toFixed(3);
      $('divInfo').textContent = L10n.t('step_3') + (liveWin / 10).toFixed(3) + ' s';
      $('statusRange').textContent = L10n.t('window_duration') + liveWin + ' s';
    } else {
      $('statusMode').textContent = L10n.t('offline');
      if (state.frames.length) frameLabels(state.frames);
      else {
        $('beginInfo').textContent = L10n.t('start'); $('endInfo').textContent = L10n.t('end');
        $('divInfo').textContent = L10n.t('step_2'); $('statusFrames').textContent = L10n.t('frames_0');
        $('statusFrames').title = ''; $('statusRange').textContent = L10n.t('range');
      }
      renderPlaybackControls(state.playing, paused);
      if (showingAll) $('statusPlay').textContent = L10n.t('all_data');
    }
    showConnection(state.live.on ? state.live.channels : []);
    recordHint = L10n.t('run_canoe_like_bat_and_use');
    renderRecording(recordState, typeof recordingLabel === 'function' ? recordingLabel() : recordingLabel || '');
    refreshChannelLabels();
    if (liveDevices) {
      deviceOptions(false);
      updateLiveChannelSummary();
    } else {
      renderLiveChannelChoices();
    }
    if (location.hostname === '127.0.0.1' || location.hostname === 'localhost') {
      $('bridgeDownload').title = L10n.t('download_bridge_from_the_official_site');
    }
    displayExports();
    renderMsgList();
    renderSelected();
    syncFilterUI();
    if (!rxFilter.active) renderRxSort();
    $('rxList').dataset.mode = '';
    renderReceive(true);
    renderTx(true);
    updateTxUI();
    updateBookmarkButton();
    view.emptyText = state.frames.length ? L10n.t('expand_a_message_and_select_signals') : L10n.t('import_a_log_or_choose_help_2');
    view.scheduleRender();
  });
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
  loadRxFilterStore();
  syncFilterUI();
  window.addEventListener('resize', positionSigSplitter);
  renderMsgList(); renderSelected(); updatePlot(false);
  if (rxFilter.active) renderReceive(true);
  window.__cl = { state: state, get view() { return view; } };
})();
