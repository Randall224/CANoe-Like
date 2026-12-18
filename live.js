/* live.js — 实时总线客户端（连接本机 can_bridge.py 的 WebSocket 服务） */
(function (global) {
  'use strict';

  function LiveLink(handlers) {
    this.h = handlers || {};
    this.ws = null;
    this.cfg = null;
    this.state = 'idle';
    this.supportsCycle = false;
    this.supportsTxStats = false;
    this.supportsBusStats = false;
    this.cycleRequestId = 0;
    this.helloTimer = null;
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
    };
    this.helloTimer = setTimeout(function () {
      if (self.ws === ws && self.h.onError) self.h.onError('桥接未响应，请确认桥接程序已启动');
    }, 10000);
    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === 'frames' && self.h.onFrames) self.h.onFrames(msg.items);
      else if (msg.type === 'status' && self.h.onStatus) self.h.onStatus(msg);
      else if (msg.type === 'stats' && self.h.onStats) self.h.onStats(msg);
      else if (msg.type === 'tx' && self.h.onTx) self.h.onTx(msg);
      else if (msg.type === 'tx_cycle' && self.h.onCycleAck) self.h.onCycleAck(msg);
      else if (msg.type === 'tx_cycle_error' && self.h.onCycleError) self.h.onCycleError(msg);
      else if (msg.type === 'hello') {
        clearTimeout(self.helloTimer);
        self.helloTimer = null;
        if (!Array.isArray(msg.capabilities) || !msg.capabilities.includes('session_owner_v1')) {
          if (self.h.onError) self.h.onError('桥接版本过旧，请重新下载 bridge.zip 并重启');
          return;
        }
        if (self.cfg && self.cfg.customBitrate && !msg.capabilities.includes('custom_bitrate_v1')) {
          if (self.h.onError) self.h.onError('自定义波特率需要新版 bridge.zip，请更新并重启桥接');
          return;
        }
        self.supportsCycle = msg.capabilities.includes('tx_cycle_v1');
        self.supportsTxStats = msg.capabilities.includes('tx_stats_v1');
        self.supportsBusStats = msg.capabilities.includes('bus_stats_v1');
        if (self.h.onHello) self.h.onHello(msg);
        if (self.cfg) self.start(self.cfg);
      }
    };
    ws.onerror = function () {
      if (self.h.onError) self.h.onError('连不上桥接服务：' + url + '（先运行 bridge/can_bridge.py）');
    };
    ws.onclose = function () {
      clearTimeout(self.helloTimer);
      self.helloTimer = null;
      self.ws = null;
      self.supportsCycle = false;
      self.supportsTxStats = false;
      self.supportsBusStats = false;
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
      if (cfg.ticket) msg.ticket = cfg.ticket;
      this.ws.send(JSON.stringify(msg));
    }
  };

  LiveLink.prototype.stop = function () {
    if (this.ws && this.ws.readyState === 1) {
      try { this.ws.send(JSON.stringify({ cmd: 'stop' })); } catch (err) { /* close still stops the session */ }
    }
  };

  LiveLink.prototype.sendFrame = function (frame) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      var msg = {
        cmd: 'tx', id: frame.id, ext: !!frame.ext,
        data: frame.data || [], channel: frame.channel || 0,
        fd: frame.fd === true, brs: frame.brs === true
      };
      // Row key rides along so the ack can be credited to the exact
      // Transmit row even when two rows share one CAN ID. Old bridges
      // ignore the extra field and ack without it (page falls back FIFO).
      if (frame.key != null) msg.key = frame.key;
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch (err) {
      return false;
    }
  };

  LiveLink.prototype.sendCycle = function (command, payload) {
    if (!this.supportsCycle || !this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify(Object.assign({}, payload, {
        cmd: 'tx_cycle_' + command,
        request_id: ++this.cycleRequestId
      })));
      return true;
    } catch (err) {
      return false;
    }
  };

  LiveLink.prototype.close = function () {
    clearTimeout(this.helloTimer);
    this.helloTimer = null;
    if (this.ws) {
      try { this.ws.onopen = this.ws.onmessage = this.ws.onerror = this.ws.onclose = null; this.ws.close(); } catch (e) { /* ignore */ }
      this.ws = null;
    }
    this.supportsCycle = false;
    this.supportsTxStats = false;
    this.supportsBusStats = false;
    this.state = 'closed';
  };

  global.LiveLink = LiveLink;
})(window);
