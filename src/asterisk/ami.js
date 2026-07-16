'use strict';

const Ami = require('asterisk-manager');
const config = require('../config');
const { info, error } = require('../logger');

/**
 * Persistent Asterisk AMI client — reconnects on drop.
 */
class AsteriskAMI {
  constructor() {
    this.host = config.ASTERISK_AMI_HOST;
    this.port = config.ASTERISK_AMI_PORT;
    this.user = config.ASTERISK_AMI_USER;
    this.secret = config.ASTERISK_AMI_SECRET;
    this.ami = null;
    this._connected = false;
    this._reconnectTimer = null;
    this._intentionalClose = false;
  }

  connect() {
    this._intentionalClose = false;

    if (this.ami) {
      try {
        this.ami.disconnect();
      } catch (_) {
        /* ignore */
      }
      this.ami = null;
    }

    info(`[AMI] Connecting to ${this.host}:${this.port}...`);

    this.ami = new Ami(
      this.port,
      this.host,
      this.user,
      this.secret,
      true // events
    );

    this.ami.keepConnected();

    this.ami.on('connect', () => {
      this._connected = true;
      info('[AMI] Connected');
    });

    this.ami.on('close', () => {
      this._connected = false;
      info('[AMI] Connection closed');
      if (!this._intentionalClose) {
        this._scheduleReconnect();
      }
    });

    this.ami.on('error', (err) => {
      this._connected = false;
      error('[AMI] Error', err);
      if (!this._intentionalClose) {
        this._scheduleReconnect();
      }
    });

    if (config.DEBUG_AMI) {
      this.ami.on('managerevent', (evt) => {
        info(`[AMI] event ${evt.event || 'unknown'} ${JSON.stringify(evt)}`);
      });
    }
  }

  /**
   * Redirect a live channel to a human agent extension/queue.
   * @param {string} channel
   * @param {string} targetExtension
   * @param {string} context
   * @returns {Promise<object>}
   */
  transferCall(channel, targetExtension, context) {
    return this._action({
      action: 'Redirect',
      channel,
      exten: targetExtension,
      context,
      priority: 1,
    });
  }

  /**
   * @param {string} channel
   * @returns {Promise<object>}
   */
  hangup(channel) {
    return this._action({
      action: 'Hangup',
      channel,
    });
  }

  disconnect() {
    this._intentionalClose = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this.ami) {
      try {
        this.ami.disconnect();
      } catch (err) {
        error('[AMI] disconnect error', err);
      }
      this.ami = null;
    }
    this._connected = false;
  }

  get connected() {
    return this._connected;
  }

  _action(params) {
    return new Promise((resolve, reject) => {
      if (!this.ami) {
        reject(new Error('AMI not connected'));
        return;
      }
      this.ami.action(params, (err, res) => {
        if (err) {
          error(`[AMI] action ${params.action} failed`, err);
          reject(err);
          return;
        }
        info(`[AMI] ${params.action} ok: ${JSON.stringify(res)}`);
        resolve(res);
      });
    });
  }

  _scheduleReconnect() {
    if (this._intentionalClose || this._reconnectTimer) return;
    info('[AMI] Reconnecting in 3s...');
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.connect();
    }, 3000);
  }
}

module.exports = { AsteriskAMI };
