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
    this.supportsMultiChannel = false;
    this.cycleRequestId = 0;
    this.helloTimer = null;
  }

  LiveLink.prototype.open = function (url) {
    var self = this;
    this.close();
    var ws;
    try { ws = new WebSocket(url); }
    catch (e) {
      if (this.h.onError) this.h.onError(L10n.t('invalid_address') + url);
      return this;
    }
    this.ws = ws;
    this.state = 'connecting';

    ws.onopen = function () {
      self.state = 'open';
      if (self.h.onOpen) self.h.onOpen();
    };
    this.helloTimer = setTimeout(function () {
      if (self.ws === ws && self.h.onError) self.h.onError(L10n.t('bridge_not_responding_start_the_bridge'));
    }, 10000);
    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.message && msg.type !== 'record') msg.message = L10n.diagnostic(msg.message, msg.code, msg.args);
      if (msg.type === 'tx_cycle' && Array.isArray(msg.rejected)) {
        for (const row of msg.rejected) row.message = L10n.diagnostic(row.message);
      }
      if (msg.type === 'record' && self.ws === ws && self.h.onRecord) self.h.onRecord(msg);
      else if (msg.type === 'frames' && self.h.onFrames) self.h.onFrames(msg.items);
      else if (msg.type === 'status' && self.h.onStatus) self.h.onStatus(msg);
      else if (msg.type === 'stats' && self.h.onStats) self.h.onStats(msg);
      else if (msg.type === 'tx' && self.h.onTx) self.h.onTx(msg);
      else if (msg.type === 'tx_cycle' && self.h.onCycleAck) self.h.onCycleAck(msg);
      else if (msg.type === 'tx_cycle_late' && self.h.onCycleLate) self.h.onCycleLate(msg);
      else if (msg.type === 'tx_cycle_error' && self.h.onCycleError) self.h.onCycleError(msg);
      else if (msg.type === 'hello') {
        clearTimeout(self.helloTimer);
        self.helloTimer = null;
        if (!Array.isArray(msg.capabilities) || !msg.capabilities.includes('session_owner_v1')) {
          if (self.h.onError) self.h.onError(L10n.t('outdated_bridge_download_bridge_zip_and'));
          return;
        }
        var wantsCustom = self.cfg && (self.cfg.customBitrate ||
          (Array.isArray(self.cfg.channels) && self.cfg.channels.some(function (c) { return c.customBitrate; })));
        if (wantsCustom && !msg.capabilities.includes('custom_bitrate_v1')) {
          if (self.h.onError) self.h.onError(L10n.t('custom_bitrate_requires_an_updated_bridge'));
          return;
        }
        self.supportsCycle = msg.capabilities.includes('tx_cycle_v1');
        self.supportsTxStats = msg.capabilities.includes('tx_stats_v1');
        self.supportsBusStats = msg.capabilities.includes('bus_stats_v1');
        self.supportsMultiChannel = msg.capabilities.includes('multi_channel_v1');
        if (self.h.onHello) self.h.onHello(msg);
        if (self.cfg) self.start(self.cfg);
      }
    };
    ws.onerror = function () {
      if (self.h.onError) self.h.onError(L10n.t('cannot_reach_bridge') + url + L10n.t('run_bridge_can_bridge_py_first'));
    };
    ws.onclose = function () {
      clearTimeout(self.helloTimer);
      self.helloTimer = null;
      self.ws = null;
      self.supportsCycle = false;
      self.supportsTxStats = false;
      self.supportsBusStats = false;
      self.supportsMultiChannel = false;
      self.state = 'closed';
      if (self.h.onClose) self.h.onClose();
    };
    return this;
  };

  LiveLink.prototype.start = function (cfg) {
    this.cfg = cfg;
    if (this.ws && this.ws.readyState === 1) {
      var channels = Array.isArray(cfg.channels) ? cfg.channels : null;
      var msg = { cmd: 'start', interface: cfg.interface, channel: cfg.channel, bitrate: cfg.bitrate };
      if (channels && channels.length) {
        if (this.supportsMultiChannel) {
          msg.channels = channels.map(function (c) {
            return { key: c.key, interface: c.interface, channel: c.channel, bitrate: c.bitrate };
          });
        } else if (channels.length > 1) {
          // Old bridge: degrade to the first selected bus, said plainly,
          // instead of silently pretending every channel is connected.
          msg.interface = channels[0].interface;
          msg.channel = channels[0].channel;
          msg.bitrate = channels[0].bitrate;
          if (this.h.onNotice) {
            this.h.onNotice(L10n.t('legacy_bridge_connected_to_the_first'));
          }
        }
      }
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
        channel_key: frame.channel_key || frame.channelKey || undefined,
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
    this.supportsMultiChannel = false;
    this.state = 'closed';
  };

  global.LiveLink = LiveLink;
})(window);
