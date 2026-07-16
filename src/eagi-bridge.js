'use strict';

/**
 * EAGI audio bridge — runs ON the Asterisk server.
 * Launched by dialplan: EAGI(/usr/bin/node,/voice-bot/src/eagi-bridge.js)
 *
 * Optional args: host, port   OR   host:port
 *   EAGI(/usr/bin/node,/voice-bot/src/eagi-bridge.js,127.0.0.1,8080)
 *   EAGI(/usr/bin/node,/voice-bot/src/eagi-bridge.js,127.0.0.1:8080)
 *
 * fd 0 (stdin)  = raw PCM audio FROM Asterisk (caller)
 * fd 1 (stdout) = raw PCM audio TO Asterisk (playback)
 * fd 3          = AGI control channel (optional channel info)
 */

const fs = require('fs');
const WebSocket = require('ws');
const path = require('path');

try {
  require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
} catch (_) {
  /* optional */
}

function resolveWssUrl() {
  if (process.env.WSS_URL) return process.env.WSS_URL;

  let host = process.env.WSS_HOST || process.argv[2] || '127.0.0.1';
  let port = process.env.WSS_PORT || process.argv[3] || '8080';

  // Dialplan often passes a single "127.0.0.1:8080" arg
  if (host.includes(':') && !process.argv[3] && !process.env.WSS_PORT) {
    const idx = host.lastIndexOf(':');
    port = host.slice(idx + 1);
    host = host.slice(0, idx);
  }

  // Guard against accidental "host:port:port"
  if (host.includes(':')) {
    const idx = host.lastIndexOf(':');
    const maybePort = host.slice(idx + 1);
    if (/^\d+$/.test(maybePort)) {
      port = maybePort;
      host = host.slice(0, idx);
    }
  }

  return `ws://${host}:${port}`;
}

const WSS_URL = resolveWssUrl();

let stopAudio = false;
let exiting = false;

function log(...args) {
  console.error(`[eagi-bridge]`, ...args);
}

if (typeof process.stdin.setEncoding === 'function') {
  process.stdin.setEncoding(null);
}
process.stdin.resume();

let channel = process.env.AST_CHANNEL || process.env.CHANNEL || '';

function readAgiEnv() {
  return new Promise((resolve) => {
    let agiFd;
    try {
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

  process.stdin.on('data', (chunk) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(chunk, { binary: true });
    }
  });

  process.stdin.on('end', () => {
    log('stdin ended (call audio closed)');
    cleanup(ws, 0);
  });

  ws.on('message', (data, isBinary) => {
    // Trust isBinary only — text frames may still be Buffers in Node
    if (isBinary) {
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
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      msg = JSON.parse(text);
    } catch (_) {
      return;
    }

    if (msg.event === 'stop_audio') {
      stopAudio = true;
      log('stop_audio — pausing playback to stdout');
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
