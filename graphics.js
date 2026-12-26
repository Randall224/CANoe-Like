/* graphics.js — canvas signal plot with cursors */
(function (global) {
  'use strict';

  var PALETTE = ['#b800b8', '#0a6ebd', '#2b7a2b', '#d06a00', '#7b2fbe', '#00838f', '#c62828', '#4e5f70', '#9c27b0', '#00897b'];

  function lowerBound(points, t) {
    var lo = 0, hi = points.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (points[mid].t < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  // Same rule as the signal cards: include the sample at t, and use
  // the last arrival if several samples share its timestamp.
  function upperBound(points, t) {
    var lo = 0, hi = points.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (points[mid].t <= t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  function niceStep(span, target) {
    if (!(span > 0)) return 1;
    var raw = span / Math.max(1, target);
    var pow = Math.pow(10, Math.floor(Math.log10(raw)));
    var n = raw / pow;
    var mult = n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10;
    return mult * pow;
  }

  function fmtTime(t, span) {
    var d = span < 2 ? 4 : span < 20 ? 3 : span < 200 ? 2 : 1;
    return Number(t).toFixed(d);
  }

  function GraphicsView(canvas, callbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.cb = callbacks || {};
    this.series = [];
    this.viewStart = 0;
    this.viewEnd = 1;
    this.cursorA = null;
    this.cursorB = null;
    this.cursorMode = null;
    this.toolMode = null;
    this.selectStart = null;
    this.hoverX = null;
    this.currentTime = null;
    this.showGrid = true;
    this.showEnumAxis = true;
    this.dragCursor = null;
    this.panStart = null;
    this.margin = { left: 78, right: 16, top: 12, bottom: 28 };
    this.width = 0; this.height = 0;
    this._raf = 0;
    this._bind();
    this.resize();
  }

  GraphicsView.prototype._bind = function () {
    var self = this, c = this.canvas;
    c.addEventListener('mousedown', function (e) {
      var x = self._x(e);
      self._downX = x;
      if (x < self.margin.left || x > self.width - self.margin.right) return;
      // Middle drag pans. Leave other buttons for selection and cursors.
      if (e.button === 1) {
        self.panStart = { x: x, start: self.viewStart, end: self.viewEnd };
        e.preventDefault();
        return;
      }
      if (e.button !== 0) { e.preventDefault(); return; }
      var xa = self.cursorA == null ? -9999 : self.timeToX(self.cursorA);
      var xb = self.cursorB == null ? -9999 : self.timeToX(self.cursorB);
      if (self.cursorMode === 'A') {
        self.dragCursor = 'A';
        self.setCursor('A', self.clampCursor(self.xToTime(x)));
      } else if (self.cursorMode === 'B') {
        if (Math.abs(x - xb) <= Math.abs(x - xa)) { self.dragCursor = 'B'; self.setCursor('B', self.clampCursor(self.xToTime(x))); }
        else { self.dragCursor = 'A'; self.setCursor('A', self.clampCursor(self.xToTime(x))); }
      } else if (self.toolMode === 'select') {
        var r0 = c.getBoundingClientRect();
        self.selectStart = {
          x: Math.max(self.margin.left, Math.min(self.width - self.margin.right, x)),
          y: Math.max(self.margin.top, Math.min(self.height - self.margin.bottom, e.clientY - r0.top))
        };
      }
      e.preventDefault();
    });
    // Preserve the default context menu.
    c.addEventListener('auxclick', function (e) { if (e.button === 1) e.preventDefault(); });
    c.addEventListener('mousemove', function (e) {
      var x = self._x(e), r = c.getBoundingClientRect();
      self.hoverX = x;
      self.hoverY = e.clientY - r.top;
      if (self.dragCursor) {
        var t = self.clampCursor(self.xToTime(x));
        if (self.dragCursor === 'A') self.cursorA = t; else self.cursorB = t;
        if (self.cb.onCursor) self.cb.onCursor(self.cursorA, self.cursorB, self.cursorMode);
      } else if (self.panStart) {
        var span = self.panStart.end - self.panStart.start;
        var dt = -(x - self.panStart.x) / self._plotW() * span;
        self.viewStart = self.panStart.start + dt;
        self.viewEnd = self.panStart.end + dt;
        self.clampCursors();
      }
      var inPlot = self.hasData && x >= self.margin.left && x <= self.width - self.margin.right;
      if (self.cb.onHover) self.cb.onHover(inPlot ? self.xToTime(x) : null, x);
      self.scheduleRender();
    });
    var stop = function (e) {
      if (self.toolMode === 'select' && self.selectStart && e) {
        var r = c.getBoundingClientRect();
        var x2 = Math.max(self.margin.left, Math.min(self.width - self.margin.right, e.clientX - r.left));
        var y2 = Math.max(self.margin.top, Math.min(self.height - self.margin.bottom, e.clientY - r.top));
        var x1 = self.selectStart.x, y1 = self.selectStart.y;
        if (Math.abs(x2 - x1) > 4) {
          var t1 = self.xToTime(Math.min(x1, x2));
          var t2 = self.xToTime(Math.max(x1, x2));
          self.viewStart = t1; self.viewEnd = t2;
        }
        if (Math.abs(y2 - y1) > 4) self.zoomYRange(Math.min(y1, y2), Math.max(y1, y2));
        self.clampCursors();
        // Keep box zoom active for repeated selections.
      }
      self.dragCursor = null; self.panStart = null; self.selectStart = null;
    };
    c.addEventListener('mouseup', stop);
    c.addEventListener('mouseleave', function () { stop(null); self.hoverX = null; self.hoverY = null; self.scheduleRender(); if (self.cb.onHover) self.cb.onHover(null, null); });
    c.addEventListener('dblclick', function () { self.fitAll(); });
    c.addEventListener('wheel', function (e) {
      e.preventDefault();
      var x = self._x(e);
      var t = self.xToTime(x);
      var factor = e.deltaY > 0 ? 1.18 : 1 / 1.18;
      self.zoomAround(t, factor);
    }, { passive: false });
    window.addEventListener('resize', function () { self.resize(); });
    if (global.ResizeObserver) {
      new ResizeObserver(function () { self.resize(); }).observe(c.parentElement);
    }
  };

  GraphicsView.prototype._x = function (e) {
    var r = this.canvas.getBoundingClientRect();
    return e.clientX - r.left;
  };
  GraphicsView.prototype._plotW = function () { return Math.max(1, this.width - this.margin.left - this.margin.right); };
  GraphicsView.prototype._plotH = function () { return Math.max(1, this.height - this.margin.top - this.margin.bottom); };
  GraphicsView.prototype.timeToX = function (t) {
    return this.margin.left + (t - this.viewStart) / (this.viewEnd - this.viewStart) * this._plotW();
  };
  GraphicsView.prototype.xToTime = function (x) {
    return this.viewStart + (x - this.margin.left) / this._plotW() * (this.viewEnd - this.viewStart);
  };
  GraphicsView.prototype.clampCursor = function (t) {
    var span = this.viewEnd - this.viewStart;
    var inset = span * 0.01;
    return Math.max(this.viewStart + inset, Math.min(this.viewEnd - inset, t));
  };
  GraphicsView.prototype.zoomAround = function (t, factor) {
    var span = (this.viewEnd - this.viewStart) * factor;
    span = Math.max(1e-6, Math.min(span, 1e12));
    var ratio = (t - this.viewStart) / (this.viewEnd - this.viewStart);
    this.viewStart = t - ratio * span;
    this.viewEnd = this.viewStart + span;
    this.clampCursors();
    this.scheduleRender();
  };
  GraphicsView.prototype.clampCursors = function () {
    if (this.cursorA != null) this.cursorA = this.clampCursor(this.cursorA);
    if (this.cursorB != null) this.cursorB = this.clampCursor(this.cursorB);
    if (this.cb.onCursor) this.cb.onCursor(this.cursorA, this.cursorB, this.cursorMode);
  };
  GraphicsView.prototype.setToolMode = function (mode) {
    this.toolMode = mode;
    if (this.cb.onToolMode) this.cb.onToolMode(mode);
    this.scheduleRender();
  };
  GraphicsView.prototype.fitX = function () {
    if (!this.series.length) return;
    var lo = Infinity, hi = -Infinity;
    this.series.forEach(function (sr) {
      if (!sr.points.length) return;
      lo = Math.min(lo, sr.points[0].t); hi = Math.max(hi, sr.points[sr.points.length - 1].t);
    });
    if (!isFinite(lo)) return;
    if (hi - lo < 1e-9) hi = lo + 1;
    var pad = (hi - lo) * 0.02;
    this.viewStart = lo - pad; this.viewEnd = hi + pad;
    this.clampCursors(); this.scheduleRender();
  };
  GraphicsView.prototype.fitY = function () {
    if (!this.series.length) return;
    var self = this;
    this.series.forEach(function (sr, i) {
      if (sr.cat) return; // Preserve categorical ticks.
      var pts = sr.points;
      if (!pts.length) return;
      var idx0 = Math.max(0, lowerBound(pts, self.viewStart) - 1);
      var idx1 = Math.min(pts.length, upperBound(pts, self.viewEnd) + 1);
      var mn = Infinity, mx = -Infinity;
      for (var k = idx0; k < idx1; k++) { if (pts[k].v < mn) mn = pts[k].v; if (pts[k].v > mx) mx = pts[k].v; }
      if (!isFinite(mn)) return;
      var pad = (mx - mn) * 0.08 || 1;
      sr.min = mn - pad; sr.max = mx + pad;
    });
    this.scheduleRender();
  };
  // Map selected pixels to each intersected lane's Y range.
  GraphicsView.prototype.zoomYRange = function (yTop, yBot) {
    if (!this.series.length) return;
    var T = this.margin.top, B = this.height - this.margin.bottom;
    var laneH = (B - T) / this.series.length;
    this.series.forEach(function (sr, i) {
      if (sr.cat) return; // Do not alter categorical tick spacing.
      var y0 = T + i * laneH;
      var laneTop = y0 + 10, laneBot = y0 + laneH - 8;
      if (yBot < laneTop || yTop > laneBot) return;
      var a = Math.max(laneTop, Math.min(laneBot, yTop));
      var b = Math.max(laneTop, Math.min(laneBot, yBot));
      if (b - a < 2) return;
      var span = sr.max - sr.min;
      if (!(span > 0)) return;
      var valAt = function (y) { return sr.min + (laneBot - y) / (laneBot - laneTop) * span; };
      var hi = valAt(a), lo = valAt(b);
      if (!(hi - lo > 1e-9)) return;
      sr.min = lo; sr.max = hi;
    });
    this.scheduleRender();
  };
  GraphicsView.prototype.zoomReset = function () {
    this.relayoutRanges();
    this.fitAll();
  };
  GraphicsView.prototype.fitAll = function () {
    if (!this.series.length) return;
    var lo = Infinity, hi = -Infinity;
    this.series.forEach(function (sr) {
      if (!sr.points.length) return;
      lo = Math.min(lo, sr.points[0].t);
      hi = Math.max(hi, sr.points[sr.points.length - 1].t);
    });
    if (!isFinite(lo)) return;
    if (hi - lo < 1e-9) { hi = lo + 1; }
    var pad = (hi - lo) * 0.02;
    this.viewStart = lo - pad; this.viewEnd = hi + pad;
    this.clampCursors();
    this.scheduleRender();
  };
  // Use enum labels only for a small set of recognized values.
  // Otherwise keep the numeric scale.
  GraphicsView.prototype._enumLevels = function (sr) {
    var sig = sr.sig;
    if (!sig || !sig.enum) return null;
    if (!Object.keys(sig.enum).length) return null;
    var pts = sr.points, seen = Object.create(null), vals = [];
    for (var i = 0; i < pts.length; i++) {
      var v = pts[i].v;
      if (!isFinite(v)) return null;
      var r = v;
      if (seen[r] === undefined) {
        seen[r] = 1; vals.push(r);
        if (vals.length > 16) return null;
      }
    }
    if (!vals.length) return null;
    var hit = 0;
    vals.forEach(function (x) { if (window.Parsers.enumText(sig, x) !== null) hit++; });
    if (!hit) return null;
    vals.sort(function (a, b) { return a - b; });
    return vals;
  };
  GraphicsView.prototype.enumLabel = function (sr, v) {
    return sr.sig && window.Parsers.enumText(sr.sig, v) !== null ? window.Parsers.formatValue(sr.sig, v) : String(v);
  };
  // Recompute each range, padding categorical endpoints by half a step.
  GraphicsView.prototype.relayoutRanges = function () {
    var self = this;
    this.series.forEach(function (sr) {
      sr.cat = self.showEnumAxis ? self._enumLevels(sr) : null;
      if (sr.cat) {
        var lo = sr.cat[0] - 0.5, hi = sr.cat[sr.cat.length - 1] + 0.5;
        if (hi - lo < 1) { var c = (lo + hi) / 2; lo = c - 0.5; hi = c + 0.5; }
        sr.min = lo; sr.max = hi;
      } else if (sr.flat) {
        var c = sr.rawMin, half = Math.max(0.5, Math.abs(c) * 0.15);
        sr.min = c - half; sr.max = c + half;
      } else {
        var pad = (sr.rawMax - sr.rawMin) * 0.08 || 0.5;
        sr.min = sr.rawMin - pad; sr.max = sr.rawMax + pad;
      }
    });
    this.scheduleRender();
  };
  GraphicsView.prototype.setData = function (series, keepView) {
    var oldStart = this.viewStart, oldEnd = this.viewEnd;
    var hadData = !!this.series.length;
    this.series = series.map(function (sr, i) {
      var min = Infinity, max = -Infinity;
      sr.points.forEach(function (p) { if (p.v < min) min = p.v; if (p.v > max) max = p.v; });
      if (!isFinite(min)) { min = 0; max = 1; }
      var flat = Math.abs(max - min) < 1e-9;   // Center constant signals.
      return {
        get name() { return sr.name; }, sig: sr.sig, points: sr.points,
        color: sr.color || PALETTE[i % PALETTE.length],
        dataMin: min, dataMax: max, rawMin: min, rawMax: max, flat: flat,
        min: min, max: max, cat: null
      };
    });
    this.relayoutRanges();
    if (keepView && hadData && series.length) {
      this.viewStart = oldStart; this.viewEnd = oldEnd;
      this.scheduleRender();
    } else {
      this.fitAll();
    }
  };
  GraphicsView.prototype.setCursor = function (which, t) {
    if (which === 'A') this.cursorA = t; else this.cursorB = t;
    if (this.cb.onCursor) this.cb.onCursor(this.cursorA, this.cursorB, this.cursorMode);
    this.scheduleRender();
  };
  GraphicsView.prototype.toggleCursorMode = function (mode) {
    var was = this.cursorMode;
    this.cursorMode = (was === mode) ? null : mode;
    this.cursorA = null; this.cursorB = null;
    if (this.cursorMode === 'A') {
      this.cursorA = (this.viewStart + this.viewEnd) / 2;
    } else if (this.cursorMode === 'B') {
      var span = this.viewEnd - this.viewStart;
      this.cursorA = this.viewStart + span * 0.35;
      this.cursorB = this.viewStart + span * 0.65;
    }
    if (this.cb.onCursor) this.cb.onCursor(this.cursorA, this.cursorB, this.cursorMode);
    this.scheduleRender();
  };
  GraphicsView.prototype.clearCursors = function () {
    this.cursorMode = null; this.cursorA = null; this.cursorB = null;
    if (this.cb.onCursor) this.cb.onCursor(null, null, null);
    this.scheduleRender();
  };
  GraphicsView.prototype.setCurrentTime = function (t) { this.currentTime = t; this.scheduleRender(); };
  GraphicsView.prototype.scheduleRender = function () {
    var self = this;
    if (this._raf) return;
    this._raf = requestAnimationFrame(function () { self._raf = 0; self.render(); });
  };
  GraphicsView.prototype.resize = function () {
    var r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    var dpr = global.devicePixelRatio || 1;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.width = r.width; this.height = r.height;
    this.render();
  };

  GraphicsView.prototype.render = function () {
    var ctx = this.ctx, W = this.width, H = this.height;
    if (!W || !H) return;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);
    var span = this.viewEnd - this.viewStart;

    if (!this.series.length) {
      ctx.fillStyle = '#9a9a9a'; ctx.font = '13px ' + getComputedStyle(document.body).fontFamily;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(this.emptyText || L10n.t('import_a_log_or_choose_help'), W / 2, H / 2 - 8);
      ctx.font = '11px ' + getComputedStyle(document.body).fontFamily;
      ctx.fillText(L10n.t('logs_asc_trc_log_txt_databases'), W / 2, H / 2 + 14);
      return;
    }

    var self = this;
    var n = this.series.length;
    // Reserve room for longer enum labels.
    var needW = 46;
    if (this.showEnumAxis) {
      ctx.font = '10px Consolas, monospace';
      this.series.forEach(function (sr) {
        if (!sr.cat) return;
        sr.cat.forEach(function (v) {
          var w = ctx.measureText(self.enumLabel(sr, v)).width;
          if (w > needW) needW = w;
        });
      });
    }
    this.margin.left = Math.max(78, Math.min(220, Math.ceil(needW) + 12));

    var L = this.margin.left, R = W - this.margin.right;
    var T = this.margin.top, B = H - this.margin.bottom;
    var PW = R - L, PH = B - T;
    var laneH = PH / n;
    var hoverLane = -1;
    if (this.hoverY != null && this.hoverY >= T && this.hoverY <= B) {
      hoverLane = Math.min(n - 1, Math.max(0, Math.floor((this.hoverY - T) / laneH)));
    }

    // lanes
    this.series.forEach(function (sr, i) {
      var y0 = T + i * laneH;
      if (i % 2 === 1) { ctx.fillStyle = '#f8f8f8'; ctx.fillRect(L, y0, PW, laneH); }
      if (i === hoverLane && self.cursorMode) { ctx.fillStyle = 'rgba(10,110,189,.05)'; ctx.fillRect(L, y0, PW, laneH); }
      // Use separate dividers for the plot and the axis margins.
      if (i > 0) {
        var sy = Math.round(y0) + 0.5;
        ctx.lineWidth = 1;
        ctx.strokeStyle = '#000000';
        ctx.beginPath(); ctx.moveTo(L, sy); ctx.lineTo(R, sy); ctx.stroke();
        ctx.strokeStyle = '#e2e2e2';
        ctx.beginPath(); ctx.moveTo(0, sy); ctx.lineTo(L, sy); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(R, sy); ctx.lineTo(W, sy); ctx.stroke();
      }

      if (!sr.points.length) {
        ctx.fillStyle = sr.color; ctx.font = '11px ' + getComputedStyle(document.body).fontFamily;
        ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        ctx.fillText(sr.name, L + 6, y0 + 3);
        ctx.fillStyle = '#bcbcbc'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(L10n.t('no_samples_in_this_log'), L + PW / 2, y0 + laneH / 2 + 6);
        return;
      }

      var top = y0 + 10, bot = y0 + laneH - 8;
      var valToY = function (v) { return bot - (v - sr.min) / (sr.max - sr.min) * (bot - top); };

      // Draw horizontal grid and ticks, with labels on categorical axes.
      var ticks;
      if (sr.cat) {
        ticks = [];
        for (var ci = sr.cat.length - 1; ci >= 0; ci--) {
          var cv = sr.cat[ci];
          ticks.push({ v: cv, text: self.enumLabel(sr, cv), named: !!(sr.sig && window.Parsers.enumText(sr.sig, cv) !== null) });
        }
      } else {
        var mid = (sr.max + sr.min) / 2;
        ticks = [sr.max, mid, sr.min].map(function (v, k) {
          return { v: v, text: Number(v).toFixed(Math.abs(v) < 10 ? 1 : 0), named: k === 2 };
        });
      }
      var lastLabelY = -99;
      ticks.forEach(function (tk) {
        var y = valToY(tk.v);
        if (y < y0 + 1 || y > y0 + laneH - 1) return;
        if (self.showGrid) {
          ctx.strokeStyle = sr.cat ? '#e6e6e6' : (tk.named ? '#dcdcdc' : '#eeeeee');
          ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(L, Math.round(y) + 0.5); ctx.lineTo(R, Math.round(y) + 0.5); ctx.stroke();
        }
        if (Math.abs(y - lastLabelY) < 11) return;  // Thin dense labels.
        lastLabelY = y;
        ctx.font = '10px Consolas, monospace';
        ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
        ctx.fillStyle = sr.cat ? (tk.named ? '#4a4a4a' : '#a2a2a2') : '#777';
        ctx.fillText(tk.text, L - 6, y);
      });

      // signal name label
      ctx.fillStyle = sr.color; ctx.font = '11px ' + getComputedStyle(document.body).fontFamily;
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.fillText(sr.name, L + 6, y0 + 3);

      // curve
      var pts = sr.points;
      if (pts.length) {
        // clip to this lane so Y-zoomed values never spill into neighbours
        ctx.save();
        ctx.beginPath(); ctx.rect(L, y0, PW, laneH); ctx.clip();
        var i0 = Math.max(0, lowerBound(pts, self.viewStart) - 1);
        var i1 = Math.min(pts.length, upperBound(pts, self.viewEnd) + 1);
        var count = i1 - i0;
        // Project the actual time range of the data after zooming.
        var xFrom = Math.max(L, self.timeToX(pts[0].t));
        var xTo = Math.min(R, self.timeToX(pts[pts.length - 1].t));
        ctx.strokeStyle = sr.color; ctx.lineWidth = 1.4; ctx.lineJoin = 'round';
        ctx.beginPath();
        if (xTo < xFrom) {
          // No visible samples.
        } else if (xTo - xFrom < 1) {
          // A subpixel series is represented by one vertical stroke.
          var yAll = valToY(pts[0].v);
          ctx.moveTo(xFrom, yAll); ctx.lineTo(xFrom, yAll + 1);
        } else if (count > 2 * (xTo - xFrom)) {
          // Preserve min and max in each dense pixel column.
          var lastY = null;
          for (var px = Math.floor(xFrom); px <= Math.ceil(xTo); px++) {
            var t0 = self.xToTime(px), t1 = self.xToTime(px + 1);
            var a = Math.max(i0, lowerBound(pts, t0));
            var b = Math.min(i1, lowerBound(pts, t1));
            if (b > a) {
              var mn = Infinity, mx = -Infinity;
              for (var k = a; k < b; k++) { var vv = pts[k].v; if (vv < mn) mn = vv; if (vv > mx) mx = vv; }
              var yHi = valToY(mx), yLo = valToY(mn);
              var yFirst = valToY(pts[a].v), yLast = valToY(pts[b - 1].v);
              if (lastY != null) { ctx.moveTo(px - 1, lastY); ctx.lineTo(px, yFirst); }
              if (yLo === yHi) yLo = yHi + 1;   // Give flat segments one pixel of height.
              ctx.moveTo(px, yHi); ctx.lineTo(px, yLo);
              lastY = yLast;
            } else if (lastY != null) {
              ctx.moveTo(px - 1, lastY); ctx.lineTo(px, lastY);   // Hold the last sample across empty columns.
            }
          }
        } else {
          for (var j = i0; j < i1; j++) {
            var x = self.timeToX(pts[j].t), y = valToY(pts[j].v);
            if (j === i0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
          }
        }
        ctx.stroke();

        // Show the sample marker only in the hovered lane.
        if (i === hoverLane) {
          var marks = [];
          if (self.cursorMode === 'A' && self.cursorA != null) marks.push({ t: self.cursorA, c: '#d81b60' });
          if (self.cursorMode === 'B') {
            if (self.cursorA != null) marks.push({ t: self.cursorA, c: '#d81b60' });
            if (self.cursorB != null) marks.push({ t: self.cursorB, c: '#00838f' });
          }
          marks.forEach(function (mk) {
            var idx = upperBound(pts, mk.t);
            if (idx > 0 && idx <= pts.length) {
              var p = pts[idx - 1];
              var px = self.timeToX(mk.t), py = valToY(p.v);
              if (px < L || px > R || py < y0 || py > y0 + laneH) return;
              ctx.fillStyle = '#fff'; ctx.strokeStyle = mk.c; ctx.lineWidth = 1.5;
              ctx.beginPath(); ctx.arc(px, py, 3.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
            }
          });
        }
        ctx.restore();
      }
    });

    // time axis
    ctx.strokeStyle = '#cfcfcf'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(L, Math.round(B) + 0.5); ctx.lineTo(R, Math.round(B) + 0.5); ctx.stroke();
    var step = niceStep(span, Math.max(3, Math.floor(PW / 110)));
    var first = Math.ceil(self.viewStart / step) * step;
    ctx.font = '10px Consolas, monospace'; ctx.textBaseline = 'top';
    for (var tv = first; tv <= self.viewEnd + step * 1e-6; tv += step) {
      var x = self.timeToX(tv);
      if (x < L - 1 || x > R + 1) continue;
      ctx.strokeStyle = '#e0e0e0';
      ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, T); ctx.lineTo(Math.round(x) + 0.5, B + 4); ctx.stroke();
      ctx.fillStyle = '#666'; ctx.textAlign = 'center';
      ctx.fillText(fmtTime(tv, span), x, B + 6);
    }
    ctx.fillStyle = '#999'; ctx.textAlign = 'right'; ctx.fillText('[s]', R, B + 6);

    // vertical markers
    function marker(t, color, label) {
      if (t == null) return;
      var x = self.timeToX(t);
      if (x < L || x > R) return;
      ctx.strokeStyle = color; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, T); ctx.lineTo(Math.round(x) + 0.5, B); ctx.stroke();
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.moveTo(x - 5, T); ctx.lineTo(x + 5, T); ctx.lineTo(x, T + 7); ctx.closePath(); ctx.fill();
      if (label) {
        ctx.font = '10px Consolas, monospace'; ctx.textAlign = x > R - 80 ? 'right' : 'left'; ctx.textBaseline = 'top';
        ctx.fillText(label, x > R - 80 ? x - 6 : x + 6, T + 2);
      }
    }
    if (this.currentTime != null) marker(this.currentTime, '#b06b00', null);
    marker(this.cursorA, '#d81b60', 'A ' + fmtTime(this.cursorA, span));
    marker(this.cursorB, '#00838f', 'B ' + fmtTime(this.cursorB, span));

    marker(this.traceTime, '#6441bc', null);

    // Enable hover readout only with an active cursor.
    if (this.cursorMode && this.hoverX != null && this.hoverX >= L && this.hoverX <= R) {
      var ht = this.xToTime(this.hoverX);
      var lines = ['t = ' + fmtTime(ht, span) + ' s'];
      var lane = Math.floor((self.hoverY - T) / laneH);
      if (lane >= 0 && lane < self.series.length) {
        var sr = self.series[lane];
        var idx = upperBound(sr.points, ht);
        var v = idx > 0 ? sr.points[idx - 1].v : null;
        var txt = v == null ? '--' : (self.cb.formatValue ? self.cb.formatValue(sr.sig, v) : Number(v).toFixed(2));
        lines.push(sr.name + ': ' + txt);
      }
      ctx.font = '11px Consolas, monospace';
      var tw = 0;
      lines.forEach(function (ln) { tw = Math.max(tw, ctx.measureText(ln).width); });
      tw += 14;
      var th = lines.length * 15 + 8;
      var tx = this.hoverX + 12 + tw > R ? this.hoverX - 12 - tw : this.hoverX + 12;
      var ty = T + 8;
      ctx.fillStyle = 'rgba(255,255,255,.96)'; ctx.strokeStyle = '#bbb';
      ctx.fillRect(tx, ty, tw, th); ctx.strokeRect(tx, ty, tw, th);
      ctx.fillStyle = '#333'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      lines.forEach(function (ln, i) { ctx.fillText(ln, tx + 7, ty + 5 + i * 15); });
    }

    // area selection rectangle (arbitrary rect: time + vertical range)
    if (this.toolMode === 'select' && this.selectStart && this.hoverX != null) {
      var sx = Math.max(L, Math.min(R, this.selectStart.x));
      var ex = Math.max(L, Math.min(R, this.hoverX));
      var sy = Math.max(T, Math.min(B, this.selectStart.y == null ? T : this.selectStart.y));
      var ey = Math.max(T, Math.min(B, this.hoverY == null ? B : this.hoverY));
      ctx.fillStyle = 'rgba(10,110,189,.10)';
      ctx.strokeStyle = '#0a6ebd'; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
      ctx.fillRect(Math.min(sx, ex), Math.min(sy, ey), Math.abs(ex - sx), Math.abs(ey - sy));
      ctx.strokeRect(Math.min(sx, ex), Math.min(sy, ey), Math.abs(ex - sx), Math.abs(ey - sy));
      ctx.setLineDash([]);
    }
  };

  GraphicsView.sampleAt = function (series, t) {
    if (t == null) return [];
    return series.map(function (sr) {
      var idx = upperBound(sr.points, t);
      var v = idx > 0 ? sr.points[idx - 1].v : null;
      return { name: sr.name, value: v, sig: sr.sig };
    });
  };

  global.GraphicsView = GraphicsView;
})(window);
