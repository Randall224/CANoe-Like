/* live.js — 实时总线客户端（连接本机 can_bridge.py 的 WebSocket 服务） */
(function (global) {
  'use strict';

  function LiveLink(handlers) {
    this.h = handlers || {};
    this.ws = null;
    this.cfg = null;
    this.state = 'idle';
  }

  LiveLink.prototype.open = function (url) {
    var self = this;
    this.close();
    var ws;
    try { ws = new WebSocket(url); }
    catch (e) {
      if (this.h.onError) this.h.onError('地址无效：' + url);
      return this;
    }
    this.ws = ws;
    this.state = 'connecting';

    ws.onopen = function () {
      self.state = 'open';
      if (self.h.onOpen) self.h.onOpen();
      if (self.cfg) self.start(self.cfg);   // 连上就按上次配置启动
    };
    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === 'frames' && self.h.onFrames) self.h.onFrames(msg.items);
      else if (msg.type === 'status' && self.h.onStatus) self.h.onStatus(msg);
      else if (msg.type === 'stats' && self.h.onStats) self.h.onStats(msg);
      else if (msg.type === 'tx' && self.h.onTx) self.h.onTx(msg);
      else if (msg.type === 'hello' && self.h.onHello) self.h.onHello(msg);
    };
    ws.onerror = function () {
      if (self.h.onError) self.h.onError('连不上桥接服务：' + url + '（先运行 bridge/can_bridge.py）');
    };
    ws.onclose = function () {
      self.ws = null;
      self.state = 'closed';
      if (self.h.onClose) self.h.onClose();
    };
    return this;
  };

  LiveLink.prototype.start = function (cfg) {
    this.cfg = cfg;
    if (this.ws && this.ws.readyState === 1) {
      var msg = { cmd: 'start', interface: cfg.interface, channel: cfg.channel, bitrate: cfg.bitrate };
      if (cfg.demoRate) msg.demo_rate = cfg.demoRate;
      this.ws.send(JSON.stringify(msg));
    }
  };

  LiveLink.prototype.stop = function () {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify({ cmd: 'stop' }));
  };

  LiveLink.prototype.sendFrame = function (frame) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify({
        cmd: 'tx', id: frame.id, ext: !!frame.ext,
        data: frame.data || [], channel: frame.channel || 0
      }));
      return true;
    } catch (err) {
      return false;
    }
  };

  LiveLink.prototype.close = function () {
    if (this.ws) {
      try { this.ws.onclose = null; this.ws.close(); } catch (e) { /* ignore */ }
      this.ws = null;
    }
    this.state = 'closed';
  };

  global.LiveLink = LiveLink;
})(window);
