# AI Voice Bot Backend

Production Node.js backend for an outbound AI voice bot on VICIdial/Asterisk.

**Stack:** EAGI audio bridge → WebSocket orchestrator → Deepgram STT → Groq Llama 3.3 70B → pre-recorded WAV playback → Asterisk AMI transfer.

```
Asterisk (EAGI)  ←→  eagi-bridge.js  ←WSS→  wss-server.js
                                              ├─ Deepgram (STT + SpeechStarted)
                                              ├─ Groq (PLAY:/DISPOSITION: tags)
                                              ├─ AudioPlayer (8kHz WAV chunks)
                                              └─ AMI (Redirect / Hangup)
```

## Requirements

- Node.js 18+
- Asterisk with EAGI support (same datacenter as this host recommended)
- Deepgram API key
- Groq API key
- AMI credentials on the Asterisk box

## Setup

```bash
cd voice-bot
cp .env .env.local   # optional; edit .env directly
npm install
npm run verify:deepgram
```

Edit `.env`:

```
GROQ_API_KEY=gsk_...
DEEPGRAM_API_KEY=...
ASTERISK_AMI_HOST=127.0.0.1
ASTERISK_AMI_PORT=5038
ASTERISK_AMI_USER=admin
ASTERISK_AMI_SECRET=yourpassword
WSS_PORT=8080
WSS_HOST=127.0.0.1
RECORDINGS_DIR=/voice-bot/src/recordings/
TRANSFER_EXTENSION=1000
TRANSFER_CONTEXT=from-internal
```

On the Asterisk host, set `WSS_HOST` to the IP of the machine running `wss-server.js` (or `127.0.0.1` if co-located).

### Production VICIdial (auto-answer any call)

For the full real-environment guide — AMI, dialplan `9001`, VICIdial Survey → EAGI, inbound DIDs, systemd, firewall, and go-live checklist — see:

**[VICIDIAL-SETUP.md](./VICIDIAL-SETUP.md)**

## Recordings (required)

All files under `src/recordings/` must be **8 kHz, 16-bit, mono PCM WAV**:

| File | When played |
|------|-------------|
| `intro.wav` | Call start |
| `confirm_dsl.wav` | Confirm DSL |
| `ask_speed.wav` | Ask about speed |
| `pitch.wav` | Upgrade pitch |
| `ask_details.wav` | Collect details |
| `confirm_details.wav` | Confirm details |
| `transfer.wav` | Before agent transfer |
| `not_interested.wav` | Soft close |
| `callback.wav` | Callback request |
| `dnc.wav` | Do-not-call |

Convert with ffmpeg:

```bash
ffmpeg -i input.wav -ar 8000 -ac 1 -acodec pcm_s16le output.wav
```

The audio player skips the 44-byte WAV header and streams raw PCM in **320-byte** frames (20 ms @ 8 kHz 16-bit mono) so Asterisk stays smooth.

## Run

**On the app/Hetzner host** (orchestrator):

```bash
npm start
# → node src/wss-server.js  (listens on WSS_PORT)
```

**On Asterisk** — dialplan launches the bridge (do not start it manually in production):

```ini
[ai-voice-bot]
exten => 9001,1,Answer()
 same => n,EAGI(/usr/bin/node,/voice-bot/src/eagi-bridge.js)
 same => n,Hangup()
```

Point the VICIdial campaign **Survey Xfer Exten** (or inbound DID) to `9001`. Full dialplan + campaign steps: [VICIDIAL-SETUP.md](./VICIDIAL-SETUP.md). Sample file: `src/asterisk/dialplan.conf`.

Ensure the Asterisk process can run `node` and reach `ws://WSS_HOST:WSS_PORT`. Export env for EAGI if needed:

```bash
export WSS_HOST=10.0.0.5
export WSS_PORT=8080
```

## Call flow

1. VICIdial dials → dialplan `EAGI` starts `eagi-bridge.js`
2. Bridge opens WSS, sends `{ event: 'call_start', channel }`
3. Server plays `intro.wav` immediately
4. Caller audio (stdin PCM) → Deepgram; `SpeechStarted` stops playback (barge-in)
5. Final transcript → Groq → one tag (`PLAY:*` or `DISPOSITION:*`)
6. `PLAY:transfer` / `DISPOSITION:TRANSFERRED` → play `transfer.wav` → AMI `Redirect` to `1000@from-internal`
7. Other dispositions play the matching WAV, then `{ event: 'call_end' }` and close

## Logging

```
[CALL SIP/xxx-0001] USER: yeah I have DSL
[CALL SIP/xxx-0001] LLM TAG: PLAY:ask_speed  (180ms)
[CALL SIP/xxx-0001] PLAYING: ask_speed.wav
[CALL SIP/xxx-0001] INTERRUPTED at 1200ms
[CALL SIP/xxx-0001] DISPOSITION: TRANSFERRED
```

Set `DEBUG_AMI=true` to log all AMI events.

## Technical notes

| Constraint | Detail |
|------------|--------|
| Audio format | 8 kHz / 16-bit / mono end-to-end (Asterisk ↔ Deepgram) |
| Frame size | `highWaterMark: 320` bytes |
| EAGI fds | fd 0 = audio in, fd 1 = audio out, fd 3 = AGI control |
| LLM | `llama-3.3-70b-versatile`, `max_tokens: 20`, history last 10 turns |
| Race guard | `isProcessing` blocks overlapping LLM calls |
| AMI | Persistent connection with reconnect |

## Project layout

```
voice-bot/
├── src/
│   ├── eagi-bridge.js      # Runs on Asterisk
│   ├── wss-server.js       # Orchestrator
│   ├── config.js
│   ├── logger.js
│   ├── pipeline/
│   │   ├── stt.js
│   │   ├── llm.js
│   │   ├── audio-player.js
│   │   └── vad.js
│   ├── asterisk/
│   │   ├── ami.js
│   │   └── dialplan.conf
│   └── recordings/
├── scripts/
│   └── verify-deepgram.js
├── .env
├── package.json
├── README.md
└── VICIDIAL-SETUP.md       # Full VICIdial production setup
```

## Out of scope (for now)

- Dashboard / admin UI
- Database call logging
- Billing / minute tracking
- Multi-tenant
- Live TTS (Cartesia) — pre-recorded WAV only
- HTTPS REST API — WSS only
