'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const config = require('../config');
const { error, info } = require('../logger');

/** Standard PCM WAV header size (44 bytes) — Asterisk EAGI expects raw PCM. */
const WAV_HEADER_SIZE = 44;

/**
 * Streams pre-recorded WAV (8kHz 16-bit mono PCM) to Asterisk / EAGI bridge.
 * highWaterMark 320 = exactly one 20ms frame at 8kHz 16-bit mono.
 */
class AudioPlayer extends EventEmitter {
  /**
   * @param {NodeJS.WritableStream | ((chunk: Buffer) => void)} destination
   *   stdout stream or a custom write function (e.g. WebSocket binary send)
   */
  constructor(destination) {
    super();
    this._writeChunk =
      typeof destination === 'function'
        ? destination
        : (chunk) => destination.write(chunk);
    this.currentStream = null;
    this.isPlaying = false;
    this._playStartedAt = 0;
    this._stopping = false;
  }

  /**
   * @param {string} filename  basename without .wav (e.g. "intro")
   */
  play(filename) {
    // Replace current playback without emitting interrupt/done (new play owns lifecycle)
    this._halt(false);

    const base = filename.replace(/\.wav$/i, '');
    const filePath = path.join(config.RECORDINGS_DIR, `${base}.wav`);

    if (!fs.existsSync(filePath)) {
      error(`Recording not found: ${filePath}`);
      this.isPlaying = false;
      process.nextTick(() => this.emit('done', { filename: base, interrupted: false }));
      return;
    }

    this._stopping = false;
    this.currentStream = fs.createReadStream(filePath, {
      highWaterMark: 320,
      start: WAV_HEADER_SIZE,
    });
    this.isPlaying = true;
    this._playStartedAt = Date.now();

    this.currentStream.on('data', (chunk) => {
      if (this.isPlaying) {
        this._writeChunk(chunk);
      }
    });

    this.currentStream.on('end', () => {
      if (this._stopping) return;
      this.isPlaying = false;
      this.currentStream = null;
      this.emit('done', { filename: base, interrupted: false });
    });

    this.currentStream.on('error', (err) => {
      // destroy() often emits ERR_STREAM_PREMATURE_CLOSE — ignore when intentional
      if (this._stopping) return;
      error(`Audio stream error for ${base}.wav`, err);
      this.isPlaying = false;
      this.currentStream = null;
      this.emit('done', { filename: base, interrupted: false, error: true });
    });
  }

  /** Caller barge-in — stop playback and notify listeners. */
  stop() {
    this._halt(true);
  }

  /**
   * @param {boolean} emitEvents  true when interrupted by caller speech
   */
  _halt(emitEvents) {
    if (this.isPlaying && this.currentStream) {
      const elapsed = Date.now() - this._playStartedAt;
      this._stopping = true;
      this.isPlaying = false;
      const stream = this.currentStream;
      this.currentStream = null;
      stream.destroy();
      try {
        this._writeChunk(Buffer.alloc(0));
      } catch (_) {
        /* ignore flush errors on closed socket */
      }
      if (emitEvents) {
        info(`⚠️ Interruption — audio stopped`);
        this.emit('interrupted', { elapsedMs: elapsed });
        this.emit('done', { interrupted: true, elapsedMs: elapsed });
      }
    }
  }
}

module.exports = { AudioPlayer };
