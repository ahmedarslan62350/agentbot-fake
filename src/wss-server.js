'use strict';

const { WebSocketServer } = require('ws');
const config = require('./config');
const { log, info, error } = require('./logger');
const { AudioPlayer } = require('./pipeline/audio-player');
const { DeepgramSTT } = require('./pipeline/stt');
const llm = require('./pipeline/llm');
const { AsteriskAMI } = require('./asterisk/ami');

const ami = new AsteriskAMI();
ami.connect();

const wss = new WebSocketServer({ port: config.WSS_PORT });

info(`[WSS] Listening on port ${config.WSS_PORT}`);

wss.on('connection', (ws) => {
  info('[WSS] New EAGI bridge connection');

  const session = {
    ws,
    channel: null,
    conversationHistory: [],
    audioPlayer: null,
    stt: null,
    isProcessing: false,
    disposition: null,
    closed: false,
  };

  function wsSendAudio(chunk) {
    if (session.closed || ws.readyState !== ws.OPEN) return;
    if (chunk && chunk.length > 0) {
      ws.send(chunk, { binary: true });
    }
  }

  function wsSendJson(obj) {
    if (session.closed || ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify(obj));
  }

  function channelId() {
    return session.channel || 'pending';
  }

  session.audioPlayer = new AudioPlayer(wsSendAudio);

  session.audioPlayer.on('interrupted', ({ elapsedMs }) => {
    log(channelId(), `INTERRUPTED at ${elapsedMs}ms`);
    wsSendJson({ event: 'stop_audio' });
  });

  const onSpeechStarted = () => {
    if (session.audioPlayer.isPlaying) {
      session.audioPlayer.stop();
    }
    session.isProcessing = false;
  };

  const onTranscript = async (text) => {
    if (session.closed) return;
    if (session.isProcessing) return;

    session.isProcessing = true;
    log(channelId(), `USER: ${text}`);

    session.conversationHistory.push({ role: 'user', content: text });

    const t0 = Date.now();
    const tag = await llm.getResponse(session.conversationHistory);
    const llmMs = Date.now() - t0;

    log(channelId(), `LLM TAG: ${tag}  (${llmMs}ms)`);
    session.conversationHistory.push({ role: 'assistant', content: tag });

    try {
      await handleTag(session, tag, wsSendJson);
    } catch (err) {
      error(`[CALL ${channelId()}] handleTag failed`, err);
    } finally {
      session.isProcessing = false;
    }
  };

  session.stt = new DeepgramSTT(onTranscript, onSpeechStarted);
  session.stt.connect();

  // Kick off script with intro after a short settle
  setTimeout(() => {
    if (!session.closed) {
      playAndMaybeContinue(session, 'intro');
    }
  }, 300);

  ws.on('message', (data, isBinary) => {
    if (session.closed) return;

    const binary = isBinary || Buffer.isBuffer(data);

    if (binary) {
      session.stt.send(data);
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (_) {
      return;
    }

    if (msg.event === 'call_start') {
      session.channel = msg.channel || 'unknown';
      log(session.channel, 'call started');
    } else if (msg.event === 'stop_generation') {
      session.audioPlayer.stop();
      wsSendJson({ event: 'stop_audio' });
    }
  });

  ws.on('close', () => {
    cleanupSession(session);
  });

  ws.on('error', (err) => {
    error(`[CALL ${channelId()}] WS error`, err);
    cleanupSession(session);
  });
});

/**
 * @param {object} session
 * @param {string} tag
 * @param {(obj: object) => void} wsSendJson
 */
async function handleTag(session, tag, wsSendJson) {
  if (tag.startsWith('PLAY:')) {
    const filename = tag.slice(5);
    log(session.channel || 'pending', `PLAYING: ${filename}.wav`);

    if (filename === 'transfer') {
      await playThen(session, 'transfer', async () => {
        await doTransfer(session);
        endCall(session, 'TRANSFERRED', wsSendJson);
      });
      return;
    }

    playAndMaybeContinue(session, filename);
    return;
  }

  if (tag === 'DISPOSITION:TRANSFERRED') {
    log(session.channel || 'pending', 'DISPOSITION: TRANSFERRED');
    await playThen(session, 'transfer', async () => {
      await doTransfer(session);
      endCall(session, 'TRANSFERRED', wsSendJson);
    });
    return;
  }

  if (tag === 'DISPOSITION:NOT_INTERESTED') {
    log(session.channel || 'pending', 'DISPOSITION: NOT_INTERESTED');
    await playThen(session, 'not_interested', () => {
      endCall(session, 'NOT_INTERESTED', wsSendJson);
    });
    return;
  }

  if (tag === 'DISPOSITION:CALLBACK') {
    log(session.channel || 'pending', 'DISPOSITION: CALLBACK');
    await playThen(session, 'callback', () => {
      endCall(session, 'CALLBACK', wsSendJson);
    });
    return;
  }

  if (tag === 'DISPOSITION:DNC') {
    log(session.channel || 'pending', 'DISPOSITION: DNC');
    await playThen(session, 'dnc', () => {
      endCall(session, 'DNC', wsSendJson);
    });
    return;
  }

  error(`Unknown tag: ${tag}`);
}

function playAndMaybeContinue(session, filename) {
  log(session.channel || 'pending', `PLAYING: ${filename}.wav`);
  session.audioPlayer.play(filename);
}

/**
 * Play a file and run callback on natural completion (not interrupt).
 */
function playThen(session, filename, onDone) {
  return new Promise((resolve) => {
    log(session.channel || 'pending', `PLAYING: ${filename}.wav`);

    const onDoneEvt = async (result) => {
      session.audioPlayer.off('done', onDoneEvt);
      if (result && result.interrupted) {
        resolve();
        return;
      }
      try {
        await onDone();
      } catch (err) {
        error('playThen callback failed', err);
      }
      resolve();
    };

    session.audioPlayer.once('done', onDoneEvt);
    session.audioPlayer.play(filename);
  });
}

async function doTransfer(session) {
  if (!session.channel || session.channel === 'unknown') {
    error('Cannot transfer — no Asterisk channel on session');
    return;
  }
  try {
    await ami.transferCall(
      session.channel,
      config.TRANSFER_EXTENSION,
      config.TRANSFER_CONTEXT
    );
    log(session.channel, 'DISPOSITION: TRANSFERRED');
  } catch (err) {
    error('AMI transfer failed', err);
  }
}

function endCall(session, disposition, wsSendJson) {
  session.disposition = disposition;
  try {
    wsSendJson({ event: 'call_end', disposition });
  } catch (_) {}
  setTimeout(() => {
    if (session.ws && session.ws.readyState === session.ws.OPEN) {
      session.ws.close();
    }
  }, 200);
}

function cleanupSession(session) {
  if (session.closed) return;
  session.closed = true;
  log(
    session.channel || 'pending',
    `session end disposition=${session.disposition || 'NONE'}`
  );
  try {
    session.audioPlayer.stop();
  } catch (_) {}
  try {
    session.stt.disconnect();
  } catch (_) {}
}

process.on('SIGINT', () => {
  info('[WSS] Shutting down...');
  ami.disconnect();
  wss.close();
  process.exit(0);
});
