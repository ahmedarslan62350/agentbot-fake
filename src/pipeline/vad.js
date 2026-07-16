'use strict';

const { info } = require('../logger');

/**
 * Optional local VAD fallback when Deepgram SpeechStarted is delayed.
 * Uses a simple energy-based detector so the bot works without native
 * Silero bindings. Swap in @ricky0123/vad-node if you need ML VAD later.
 *
 * @param {() => void} onSpeechStart
 * @param {() => void} [onSpeechEnd]
 * @returns {{ feed: (chunk: Buffer) => void, destroy: () => void }}
 */
function createVAD(onSpeechStart, onSpeechEnd) {
  // 8kHz 16-bit mono: RMS threshold tuned for telephony
  const ENERGY_THRESHOLD = 500;
  const SPEECH_FRAMES = 3; // ~60ms at 20ms/frame
  const SILENCE_FRAMES = 15; // ~300ms

  let speechFrames = 0;
  let silenceFrames = 0;
  let inSpeech = false;
  let destroyed = false;

  function feed(chunk) {
    if (destroyed || !chunk || chunk.length < 2) return;

    let sum = 0;
    const samples = Math.floor(chunk.length / 2);
    for (let i = 0; i < samples; i++) {
      const sample = chunk.readInt16LE(i * 2);
      sum += sample * sample;
    }
    const rms = Math.sqrt(sum / samples);

    if (rms >= ENERGY_THRESHOLD) {
      speechFrames += 1;
      silenceFrames = 0;
      if (!inSpeech && speechFrames >= SPEECH_FRAMES) {
        inSpeech = true;
        if (typeof onSpeechStart === 'function') onSpeechStart();
      }
    } else {
      silenceFrames += 1;
      speechFrames = 0;
      if (inSpeech && silenceFrames >= SILENCE_FRAMES) {
        inSpeech = false;
        if (typeof onSpeechEnd === 'function') onSpeechEnd();
      }
    }
  }

  function destroy() {
    destroyed = true;
  }

  info('[VAD] Local energy VAD ready (fallback)');
  return { feed, destroy };
}

/**
 * Attempt to load @ricky0123/vad-node; fall back to energy VAD.
 */
async function createVadPreferMl(onSpeechStart, onSpeechEnd) {
  try {
    // Optional dependency — not installed by default
    require.resolve('@ricky0123/vad-node');
    info('[VAD] @ricky0123/vad-node detected — using energy VAD adapter (wire ML if needed)');
  } catch (_) {
    /* package not present */
  }
  return createVAD(onSpeechStart, onSpeechEnd);
}

module.exports = { createVAD, createVadPreferMl };
