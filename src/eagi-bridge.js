'use strict';

/**
 * EAGI audio bridge — runs ON the Asterisk server.
 * Launched by dialplan: EAGI(node /voice-bot/src/eagi-bridge.js)
 *
 * fd 0 (stdin)  = raw PCM audio FROM Asterisk (caller)
 * fd 1 (stdout) = raw PCM audio TO Asterisk (playback)
 * fd 3          = AGI control channel (optional channel info)
 */

const fs = require('fs');
const WebSocket = require('ws');
const path = require('path');

// Load .env when present (Asterisk host may share the same tree)
try {
  require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
} catch (_) {
  /* dotenv optional on Asterisk box if env is exported */
}

const WSS_HOST = process.env.WSS_HOST || process.argv[2] || '127.0.0.1';
const WSS_PORT = process.env.WSS_PORT || process.argv[3] || '8080';
const WSS_URL = process.env.WSS_URL || `ws://${WSS_HOST}:${WSS_PORT}`;

let stopAudio = false;
let exiting = false;

function log(...args) {
  // Log to stderr so stdout stays pure PCM for Asterisk
  console.error(`[eagi-bridge]`, ...args);
}

// Binary mode for audio pipes
if (typeof process.stdin.setEncoding === 'function') {
  process.stdin.setEncoding(null);
}
process.stdin.resume();

let channel = process.env.AST_CHANNEL || process.env.CHANNEL || '';

// Read AGI environment from fd 3 if available (EAGI control channel)
function readAgiEnv() {
  return new Promise((resolve) => {
    let agiFd;
    try {
      // Linux EAGI exposes AGI protocol on fd 3
      if (fs.existsSync('/dev/fd/3')) {
        agiFd = fs.createReadStream('/dev/fd/3', { encoding: 'utf8' });
      } else {
        agiFd = fs.createReadStream('', { fd: 3, encoding: 'utf8' });
      }
    } catch (err) {
      log('fd 3 not available, using AST_CHANNEL env only');
      resolve();
      return;
    }

    let buf = '';
    const timeout = setTimeout(() => {
      try {
        agiFd.destroy();
      } catch (_) {}
      resolve();
    }, 500);

    agiFd.on('data', (chunk) => {
      buf += chunk;
      // AGI vars end with a blank line
      if (buf.includes('\n\n')) {
        clearTimeout(timeout);
        const lines = buf.split('\n');
        for (const line of lines) {
          const m = line.match(/^agi_channel:\s*(.+)$/i);
          if (m) channel = m[1].trim();
          const m2 = line.match(/^agi_uniqueid:\s*(.+)$/i);
          if (m2 && !channel) channel = m2[1].trim();
        }
        try {
          agiFd.destroy();
        } catch (_) {}
        resolve();
      }
    });

    agiFd.on('error', () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

async function main() {
  await readAgiEnv();

  log(`Connecting to ${WSS_URL} channel=${channel || 'unknown'}`);

  const ws = new WebSocket(WSS_URL);

  ws.on('open', () => {
    log('WSS connected');
    ws.send(
      JSON.stringify({
        event: 'call_start',
        channel: channel || 'unknown',
      })
    );
  });

  // Asterisk → WSS (caller audio for STT)
  process.stdin.on('data', (chunk) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(chunk);
    }
  });

  process.stdin.on('end', () => {
    log('stdin ended (call audio closed)');
    cleanup(ws, 0);
  });

  // WSS → Asterisk (playback) + control JSON
  ws.on('message', (data, isBinary) => {
    const binary = isBinary || Buffer.isBuffer(data);

    if (binary) {
      if (!stopAudio) {
        try {
          process.stdout.write(data);
        } catch (err) {
          log('stdout write error', err.message);
        }
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (_) {
      return;
    }

    if (msg.event === 'stop_audio') {
      stopAudio = true;
      log('stop_audio — pausing playback to stdout');
      // Brief pause then allow new audio
      setTimeout(() => {
        stopAudio = false;
      }, 50);
    } else if (msg.event === 'resume_audio') {
      stopAudio = false;
    } else if (msg.event === 'call_end') {
      log(`call_end disposition=${msg.disposition || 'unknown'}`);
      cleanup(ws, 0);
    }
  });

  ws.on('close', () => {
    log('WSS closed');
    cleanup(ws, 0);
  });

  ws.on('error', (err) => {
    log('WSS error', err.message);
    cleanup(ws, 1);
  });
}

function cleanup(ws, code) {
  if (exiting) return;
  exiting = true;
  try {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.close();
    }
  } catch (_) {}
  process.exit(code);
}

main().catch((err) => {
  log('fatal', err);
  process.exit(1);
});
