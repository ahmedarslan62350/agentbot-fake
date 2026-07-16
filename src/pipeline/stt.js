'use strict';

const WebSocket = require('ws');
const { createClient, LiveTranscriptionEvents } = require('@deepgram/sdk');
const config = require('../config');
const { error, info } = require('../logger');

/**
 * Deepgram live STT over WebSocket.
 * Expects 8kHz 16-bit linear PCM (same as Asterisk EAGI).
 */
class DeepgramSTT {
  /**
   * @param {(text: string) => void} onTranscript
   * @param {() => void} onSpeechStarted
   */
  constructor(onTranscript, onSpeechStarted) {
    this.onTranscript = onTranscript;
    this.onSpeechStarted = onSpeechStarted;
    this.connection = null;
    this._intentionalClose = false;
    this._reconnectTimer = null;
    this._keepAliveTimer = null;
    // Explicit `ws` client — more reliable than Node's native WebSocket on servers
    this.deepgram = createClient(config.DEEPGRAM_API_KEY, {
      global: { websocket: { client: WebSocket } },
    });
  }

  connect() {
    this._intentionalClose = false;

    // Drop previous connection listeners before replacing
    if (this.connection) {
      try {
        this.connection.removeAllListeners();
      } catch (_) {}
      this.connection = null;
    }

    try {
      this.connection = this.deepgram.listen.live({
        model: 'nova-3',
        language: 'en-US',
        encoding: 'linear16',
        sample_rate: 8000,
        channels: 1,
        interim_results: false,
        vad_events: true,
      });
      if (typeof this.connection.setupConnection === 'function') {
        this.connection.setupConnection();
      }
    } catch (err) {
      error('Deepgram connect failed', err);
      this._scheduleReconnect();
      return;
    }

    this.connection.on(LiveTranscriptionEvents.Open, () => {
      info('[STT] Deepgram connected');
      this._startKeepAlive();
    });

    this.connection.on(LiveTranscriptionEvents.SpeechStarted, () => {
      if (typeof this.onSpeechStarted === 'function') {
        this.onSpeechStarted();
      }
    });

    this.connection.on(LiveTranscriptionEvents.Transcript, (data) => {
      try {
        const transcript =
          data?.channel?.alternatives?.[0]?.transcript || '';
        if (transcript.trim() && typeof this.onTranscript === 'function') {
          this.onTranscript(transcript.trim());
        }
      } catch (err) {
        error('Deepgram Results parse error', err);
      }
    });

    this.connection.on(LiveTranscriptionEvents.Error, (err) => {
      error('Deepgram error', err);
    });

    this.connection.on(LiveTranscriptionEvents.Close, () => {
      this._stopKeepAlive();
      info('[STT] Deepgram connection closed');
      if (!this._intentionalClose) {
        this._scheduleReconnect();
      }
    });
  }

  /**
   * @param {Buffer} audioChunk
   */
  send(audioChunk) {
    if (this._intentionalClose || !this.connection || !audioChunk || audioChunk.length === 0) {
      return;
    }
    try {
      if (typeof this.connection.send === 'function') {
        this.connection.send(audioChunk);
      }
    } catch (err) {
      error('Deepgram send failed', err);
    }
  }

  disconnect() {
    this._intentionalClose = true;
    this._stopKeepAlive();
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this.connection) {
      try {
        this.connection.removeAllListeners();
      } catch (_) {}
      try {
        if (typeof this.connection.requestClose === 'function') {
          this.connection.requestClose();
        } else if (typeof this.connection.finish === 'function') {
          this.connection.finish();
        }
      } catch (err) {
        error('Deepgram disconnect error', err);
      }
      this.connection = null;
    }
  }

  _startKeepAlive() {
    this._stopKeepAlive();
    this._keepAliveTimer = setInterval(() => {
      if (this._intentionalClose || !this.connection) return;
      try {
        if (typeof this.connection.keepAlive === 'function') {
          this.connection.keepAlive();
        }
      } catch (_) {}
    }, 5000);
  }

  _stopKeepAlive() {
    if (this._keepAliveTimer) {
      clearInterval(this._keepAliveTimer);
      this._keepAliveTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this._intentionalClose || this._reconnectTimer) return;
    info('[STT] Reconnecting to Deepgram in 2s...');
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._intentionalClose) this.connect();
    }, 2000);
  }
}

module.exports = { DeepgramSTT };
