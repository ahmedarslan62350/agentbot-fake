'use strict';

/**
 * Verify Deepgram API key (REST) + live WebSocket connectivity.
 * Uses the same live options as src/pipeline/stt.js.
 *
 * Usage (from voice-bot root):
 *   node scripts/verify-deepgram.js
 *   npm run verify:deepgram
 *
 * Usage (from scripts/):
 *   node ./verify-deepgram.js
 */

const path = require('path');
const WebSocket = require('ws');
const { createClient, LiveTranscriptionEvents } = require('@deepgram/sdk');

const config = require(path.join(__dirname, '..', 'src', 'config'));

const TIMEOUT_MS = 15000;

const LIVE_OPTIONS = {
  model: 'nova-3',
  language: 'en-US',
  encoding: 'linear16',
  sample_rate: 8000,
  channels: 1,
  interim_results: false,
  vad_events: true,
};

function formatErr(err) {
  if (err == null) return String(err);
  if (typeof err === 'string') return err;
  if (err instanceof Error) {
    return err.stack || `${err.name}: ${err.message}`;
  }
  // Deepgram / ws often wrap: { message, error, type, ... }
  const nested = err.error;
  const parts = [];
  if (err.message) parts.push(String(err.message));
  if (nested instanceof Error) {
    parts.push(nested.stack || `${nested.name}: ${nested.message}`);
  } else if (nested != null && nested !== err.message) {
    parts.push(typeof nested === 'string' ? nested : JSON.stringify(nested));
  }
  if (err.code) parts.push(`code=${err.code}`);
  if (err.type) parts.push(`type=${err.type}`);
  if (parts.length) return parts.join('\n');
  try {
    return JSON.stringify(err);
  } catch (_) {
    return String(err);
  }
}

async function verifyApiKey(deepgram) {
  console.log('1/2 Checking API key (REST)...');
  const { result, error } = await deepgram.manage.getProjects();
  if (error) throw new Error(formatErr(error));
  const names = (result?.projects || []).map((p) => p.name).join(', ') || '(none)';
  console.log(`   OK: authenticated — projects: ${names}`);
}

function verifyLiveSdk(deepgram) {
  return new Promise((resolve, reject) => {
    console.log('2/2 Opening live WebSocket via SDK (nova-3, 8 kHz linear16)...');

    let settled = false;
    let connection;

    const done = (ok, message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (connection) {
          if (typeof connection.requestClose === 'function') connection.requestClose();
          else if (typeof connection.finish === 'function') connection.finish();
        }
      } catch (_) {
        /* ignore */
      }
      if (ok) resolve(message);
      else reject(new Error(message));
    };

    const timer = setTimeout(() => {
      done(false, `timed out after ${TIMEOUT_MS}ms waiting for Deepgram Open`);
    }, TIMEOUT_MS);

    try {
      connection = deepgram.listen.live(LIVE_OPTIONS);
      // Passing websocket.client skips setupConnection inside connect() — call it here
      if (typeof connection.setupConnection === 'function') {
        connection.setupConnection();
      }
    } catch (err) {
      done(false, `could not open live connection — ${formatErr(err)}`);
      return;
    }

    connection.on(LiveTranscriptionEvents.Open, () => {
      done(true, 'OK: Deepgram live WebSocket connected');
    });

    connection.on(LiveTranscriptionEvents.Error, (err) => {
      done(false, `Deepgram live error — ${formatErr(err)}`);
    });

    connection.on(LiveTranscriptionEvents.Close, (event) => {
      const code = event?.code != null ? ` code=${event.code}` : '';
      const reason = event?.reason ? ` reason=${event.reason}` : '';
      done(false, `Deepgram closed before Open${code}${reason}`);
    });
  });
}

/** Raw `ws` fallback with dg-error / status diagnostics. */
function verifyRawWebSocket() {
  return new Promise((resolve, reject) => {
    console.log('   Retrying with raw ws client...');
    const params = new URLSearchParams({
      model: LIVE_OPTIONS.model,
      language: LIVE_OPTIONS.language,
      encoding: LIVE_OPTIONS.encoding,
      sample_rate: String(LIVE_OPTIONS.sample_rate),
      channels: String(LIVE_OPTIONS.channels),
      interim_results: String(LIVE_OPTIONS.interim_results),
      vad_events: String(LIVE_OPTIONS.vad_events),
    });
    const url = `wss://api.deepgram.com/v1/listen?${params}`;

    let settled = false;
    const done = (ok, message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch (_) {
        /* ignore */
      }
      if (ok) resolve(message);
      else reject(new Error(message));
    };

    const timer = setTimeout(() => {
      done(false, `raw ws timed out after ${TIMEOUT_MS}ms`);
    }, TIMEOUT_MS);

    const socket = new WebSocket(url, {
      headers: { Authorization: `Token ${config.DEEPGRAM_API_KEY}` },
    });

    socket.on('open', () => {
      done(true, 'OK: raw ws WebSocket connected');
    });

    socket.on('unexpected-response', (_req, res) => {
      const dgError = res.headers['dg-error'];
      const dgReq = res.headers['dg-request-id'];
      done(
        false,
        `raw ws unexpected HTTP ${res.statusCode}` +
          (dgError ? ` dg-error=${dgError}` : '') +
          (dgReq ? ` dg-request-id=${dgReq}` : '')
      );
    });

    socket.on('error', (err) => {
      done(false, `raw ws error — ${formatErr(err)}`);
    });

    socket.on('close', (code, reason) => {
      done(
        false,
        `raw ws closed before open code=${code} reason=${reason && reason.toString()}`
      );
    });
  });
}

async function main() {
  console.log(`Node ${process.version} | cwd=${process.cwd()}`);

  if (!config.DEEPGRAM_API_KEY) {
    console.error('FAIL: DEEPGRAM_API_KEY is missing in .env');
    process.exit(1);
  }

  const deepgram = createClient(config.DEEPGRAM_API_KEY, {
    global: { websocket: { client: WebSocket } },
  });

  try {
    await verifyApiKey(deepgram);
  } catch (err) {
    console.error(`FAIL: REST auth — ${formatErr(err)}`);
    process.exit(1);
  }

  try {
    const liveMsg = await verifyLiveSdk(deepgram);
    console.log(`   ${liveMsg}`);
    console.log('\nDeepgram connection verified.');
    process.exit(0);
  } catch (err) {
    console.error(`   FAIL (SDK): ${err.message || formatErr(err)}`);
    try {
      const rawMsg = await verifyRawWebSocket();
      console.log(`   ${rawMsg}`);
      console.log('\nDeepgram connection verified (raw ws).');
      process.exit(0);
    } catch (rawErr) {
      console.error(`FAIL: ${rawErr.message || formatErr(rawErr)}`);
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(`FAIL: ${formatErr(err)}`);
  process.exit(1);
});
