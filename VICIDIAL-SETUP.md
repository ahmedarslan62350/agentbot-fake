# VICIdial + Asterisk — Full Setup Guide

End-to-end guide to run this AI voice bot in a **real VICIdial** environment so answered calls are **automatically handled by the bot** (no human agent until a qualified transfer).

---

## What you get

When a lead answers (outbound) or a DID rings (inbound):

1. Asterisk **Answer()**s the call  
2. **EAGI** starts `eagi-bridge.js`  
3. Bridge connects to `wss-server.js`  
4. Bot plays `intro.wav`, listens via Deepgram, decides via Groq  
5. Qualified leads are **AMI Redirect**’d to a human queue  

```
VICIdial dialer / inbound DID
        │
        ▼
 Asterisk dialplan  →  Answer()  →  EAGI(node …/eagi-bridge.js)
                                        │
                                        │  ws://WSS_HOST:WSS_PORT
                                        ▼
                                  wss-server.js
                                   ├─ Deepgram STT
                                   ├─ Groq LLM (PLAY:/DISPOSITION:)
                                   ├─ WAV playback
                                   └─ AMI Redirect → agent queue
```

---

## 0. Topology (recommended)

| Role | Where it runs | Process |
|------|----------------|---------|
| VICIdial + Asterisk | VICIdial server | dialplan + EAGI |
| EAGI bridge | **Same box as Asterisk** | launched by dialplan (not manually) |
| Orchestrator | Same box *or* nearby app host | `npm start` → `wss-server.js` |
| Human agents | VICIdial agent phones / queue | receive transfers only |

Same datacenter (low latency) is strongly preferred for audio.

**Example IPs used below** (replace with yours):

| Host | IP | Notes |
|------|-----|--------|
| Asterisk / VICIdial | `10.0.0.10` | EAGI runs here |
| Voice-bot WSS | `10.0.0.10` or `10.0.0.20` | `wss-server.js` |
| Transfer queue | ext `1000` @ `from-internal` | human agents |

---

## 1. Prerequisites

On the **Asterisk/VICIdial** host:

- Root / sudo access  
- Asterisk with **EAGI** support (`core show application EAGI`)  
- **Node.js 18+** installed system-wide (`node -v`)  
- Outbound internet from the WSS host to Deepgram + Groq  
- `ffmpeg` (to convert recordings)

On the **WSS** host (can be the same machine):

- This `voice-bot` repo  
- Valid `DEEPGRAM_API_KEY` and `GROQ_API_KEY`

---

## 2. Install voice-bot

```bash
# On the machine that will run wss-server (often the Asterisk box)
cd /opt   # or /usr/share, /home/bot — pick one and stay consistent
git clone <your-repo-url> FrontierBot
cd FrontierBot/voice-bot
npm install
```

If EAGI and WSS share one box, keep the tree at a fixed path Asterisk can execute, e.g.:

```bash
sudo mkdir -p /voice-bot
sudo cp -a /opt/FrontierBot/voice-bot/. /voice-bot/
cd /voice-bot && npm install
```

Dialplan in this guide uses `/voice-bot/src/eagi-bridge.js`. Change the path if yours differs.

---

## 3. Configure `.env`

```bash
cd /voice-bot   # or your install path
nano .env
```

```env
GROQ_API_KEY=gsk_...
DEEPGRAM_API_KEY=...

# AMI — must reach the Asterisk manager interface
ASTERISK_AMI_HOST=127.0.0.1
ASTERISK_AMI_PORT=5038
ASTERISK_AMI_USER=aibot
ASTERISK_AMI_SECRET=StrongPasswordHere

# WSS orchestrator
WSS_HOST=127.0.0.1
WSS_PORT=8080

# Absolute path on the WSS host
RECORDINGS_DIR=/voice-bot/src/recordings/

# Where qualified calls go (human agents)
TRANSFER_EXTENSION=1000
TRANSFER_CONTEXT=from-internal

DEBUG_AMI=false
```

**If WSS runs on a different host than Asterisk:**

| Variable | Set on | Value |
|----------|--------|--------|
| `WSS_HOST` | Asterisk env / `.env` used by EAGI | IP of WSS host (e.g. `10.0.0.20`) |
| `ASTERISK_AMI_HOST` | WSS `.env` | IP of Asterisk (e.g. `10.0.0.10`) |
| AMI `permit` | Asterisk `manager.conf` | allow WSS host IP |

Verify Deepgram before going live:

```bash
cd /voice-bot
npm run verify:deepgram
```

---

## 4. Recordings (required)

All files under `RECORDINGS_DIR` must be **8 kHz / 16-bit / mono PCM WAV**:

| File | Purpose |
|------|---------|
| `intro.wav` | Played immediately on answer |
| `confirm_dsl.wav` | Confirm DSL |
| `ask_speed.wav` | Ask about speed |
| `pitch.wav` | Upgrade pitch |
| `ask_details.wav` | Collect details |
| `confirm_details.wav` | Confirm details |
| `transfer.wav` | Before agent transfer |
| `not_interested.wav` | Soft close |
| `callback.wav` | Callback |
| `dnc.wav` | Do-not-call |

```bash
ffmpeg -i input.wav -ar 8000 -ac 1 -acodec pcm_s16le /voice-bot/src/recordings/intro.wav
```

Replace every placeholder WAV before production traffic.

---

## 5. Asterisk AMI user

Edit `/etc/asterisk/manager.conf` (or `manager_custom.conf`):

```ini
[general]
enabled = yes
port = 5038
bindaddr = 0.0.0.0

[aibot]
secret = StrongPasswordHere
deny = 0.0.0.0/0.0.0.0
permit = 127.0.0.1/255.255.255.255
; If WSS is remote, also permit that host:
; permit = 10.0.0.20/255.255.255.255
read = system,call,agent
write = system,call,agent
writetimeout = 5000
```

Reload:

```bash
asterisk -rx "manager reload"
asterisk -rx "manager show user aibot"
```

Match `ASTERISK_AMI_USER` / `ASTERISK_AMI_SECRET` in `.env`.

---

## 6. Dialplan — auto-answer into the bot

Create `/etc/asterisk/extensions_aibot.conf` (or append to your custom include):

```ini
; ============================================================
; AI Voice Bot — auto-answer any call that lands here
; ============================================================

[ai-voice-bot]
; Named extension used by VICIdial Survey Xfer / custom routing
exten => 9001,1,NoOp(AI Voice Bot start ${CHANNEL})
 same => n,Answer()
 same => n,Wait(0.3)
 ; EAGI audio is signed linear PCM (matches Deepgram 8 kHz linear16)
 same => n,Set(CHANNEL(audioreadformat)=slin)
 same => n,Set(CHANNEL(audiowriteformat)=slin)
 same => n,EAGI(/usr/bin/node,/voice-bot/src/eagi-bridge.js)
 same => n,Hangup()

; Catch-all — auto-answer ANY extension dialed in this context
exten => _X.,1,Goto(ai-voice-bot,9001,1)
exten => s,1,Goto(ai-voice-bot,9001,1)

; Human transfer target (AMI Redirect lands here)
[from-internal]
exten => 1000,1,NoOp(AI bot transfer → agents)
 same => n,Queue(sales_agents,tT,,,300)
 same => n,Hangup()
```

**Important:** Confirm the real `node` path:

```bash
which node
# e.g. /usr/bin/node  or  /usr/local/bin/node
```

Use that full path in `EAGI(...)`.

Include the file from the main dialplan (VICIdial usually already includes custom files). Prefer a **custom** include so upgrades don’t wipe it:

```bash
# Often already present — verify:
grep -n "extensions_custom\|extensions_aibot" /etc/asterisk/extensions.conf
```

If needed, add to `/etc/asterisk/extensions_custom.conf`:

```ini
#include "extensions_aibot.conf"
```

Reload dialplan:

```bash
asterisk -rx "dialplan reload"
asterisk -rx "dialplan show ai-voice-bot"
asterisk -rx "core show application EAGI"
```

You should see context `ai-voice-bot` and application `EAGI`.

### Environment for EAGI (WSS address)

Asterisk’s environment often does **not** load `/voice-bot/.env`. Export for the Asterisk service **or** hardcode in dialplan.

**Option A — env file for systemd Asterisk** (preferred):

```bash
sudo mkdir -p /etc/asterisk/aibot
sudo tee /etc/asterisk/aibot/eagi.env >/dev/null <<'EOF'
WSS_HOST=127.0.0.1
WSS_PORT=8080
EOF
```

If your Asterisk unit supports `EnvironmentFile=`, add:

```ini
EnvironmentFile=/etc/asterisk/aibot/eagi.env
```

**Option B — pass host/port as EAGI args** (supported by `eagi-bridge.js`):

```ini
same => n,EAGI(/usr/bin/node,/voice-bot/src/eagi-bridge.js,10.0.0.20,8080)
```

**Option C — absolute WS URL:**

```bash
export WSS_URL=ws://10.0.0.20:8080
```

Ensure the Asterisk user can:

```bash
# as root
sudo -u asterisk /usr/bin/node -e "console.log('ok')"
sudo -u asterisk test -r /voice-bot/src/eagi-bridge.js && echo readable
```

---

## 7. VICIdial — outbound: auto-handle answered calls

Goal: VICIdial dials the lead → customer answers → call goes **straight to extension `9001`** (AI bot), not to a live agent.

### 7.1 Carrier / trunk

Admin → **Carriers** — confirm an outbound carrier works with a manual dial first.

### 7.2 List + hopper

Admin → **Lists** — create/load a list.  
Admin → **Campaigns** → Hopper — ensure leads are loaded (`NEW` status).

### 7.3 Campaign (Survey → custom extension)

Admin → **Campaigns** → Add/Modify campaign:

| Setting | Recommended value | Why |
|---------|-------------------|-----|
| Campaign ID | e.g. `AIBOT` | any unique ID |
| Dial Method | `RATIO` (start simple) | predictable pacing |
| Auto Dial Level | start `1.0`–`1.2` | raise only after stable |
| Carrier to use | your trunk | required |
| Local Call Time | your window | compliance |
| Survey First | **Y** | answered call hits survey path first |
| Survey Method | **EXTEN** | send to dialplan extension |
| Survey Xfer Exten | **9001** | our `ai-voice-bot` EAGI |
| Survey Opt In Audio | blank / short silence | bot plays `intro.wav` itself |
| Get Call Launch | `NONE` | no agent script popup needed |
| Number of Lines | match your caps | don’t over-dial |
| Drop Percentage / Safe Harbor | per your compliance rules | required for outbound |

> UI labels vary slightly by VICIdial version (`Survey Xfer Extension`, `Survey Extension`, etc.). The value must be the dialplan exten that runs **Answer + EAGI** (`9001` above).

### 7.4 Disable human agents for this campaign (agentless)

For a pure AI campaign:

- Do **not** log agents into this campaign, **or**
- Use a dedicated campaign that never routes to `Local/…@agents`

The bot owns the call until AMI transfer to `1000@from-internal`.

### 7.5 AMD (optional but recommended)

If AMD is enabled on the campaign:

- **Human** → continue to Survey / `9001`  
- **Machine / Fax** → hangup or leave message (do **not** send to EAGI)

Wrong AMD settings will send voicemail to the bot and burn Deepgram/Groq minutes.

### 7.6 Start dialing

1. Start `wss-server` (section 9)  
2. Activate campaign / hopper  
3. Place a test lead with **your** mobile number  
4. Answer the phone — you should hear `intro.wav` within ~1 second  

---

## 8. VICIdial — inbound: auto-accept any call

To auto-answer **inbound** DIDs with the bot:

### 8.1 Dialplan for DID

```ini
[ai-inbound]
exten => _X.,1,NoOp(Inbound DID ${EXTEN} → AI bot)
 same => n,Goto(ai-voice-bot,9001,1)
```

Point the trunk/`from-pstn` (or VICIdial DID route) into `ai-inbound`.

### 8.2 VICIdial Inbound DID

Admin → **Inbound** → **DIDs**:

| Field | Value |
|-------|--------|
| DID Extension | your number |
| DID Route | `EXTEN` or Custom dialplan |
| Extension | `9001` |
| Context | `ai-voice-bot` |

(Exact field names vary; the call must land on `9001@ai-voice-bot`.)

Any call to that DID is Answer()’d and handled by the bot automatically.

---

## 9. Run the orchestrator (systemd)

On the WSS host:

```bash
sudo tee /etc/systemd/system/voice-bot-wss.service >/dev/null <<'EOF'
[Unit]
Description=AI Voice Bot WSS Orchestrator
After=network.target

[Service]
Type=simple
WorkingDirectory=/voice-bot
EnvironmentFile=/voice-bot/.env
ExecStart=/usr/bin/node /voice-bot/src/wss-server.js
Restart=always
RestartSec=2
User=root
# Prefer a dedicated user in production:
# User=voicebot

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now voice-bot-wss
sudo systemctl status voice-bot-wss
journalctl -u voice-bot-wss -f
```

Expected log lines:

```
[WSS] Listening on port 8080
[AMI] Connected
```

**Do not** start `eagi-bridge.js` manually in production — Asterisk launches it per call.

---

## 10. Firewall

| Source | Dest | Port | Purpose |
|--------|------|------|---------|
| Asterisk host | WSS host | `8080/tcp` | EAGI → WSS |
| WSS host | Asterisk | `5038/tcp` | AMI |
| WSS host | Internet | `443/tcp` | Deepgram + Groq |

```bash
# Example on WSS host (firewalld)
firewall-cmd --add-port=8080/tcp --permanent
firewall-cmd --reload
```

If WSS is on Asterisk itself, only localhost is required for WSS; still open AMI locally.

---

## 11. Human transfer queue

When the bot decides `PLAY:transfer` / `DISPOSITION:TRANSFERRED`:

1. Plays `transfer.wav`  
2. AMI `Redirect` → `TRANSFER_EXTENSION` @ `TRANSFER_CONTEXT` (default `1000@from-internal`)  
3. Agents in `Queue(sales_agents)` receive the caller  

Create that queue in Asterisk/FreePBX/VICIdial and log agents into it. Align:

```env
TRANSFER_EXTENSION=1000
TRANSFER_CONTEXT=from-internal
```

with the real queue extension/context.

---

## 12. Go-live checklist

- [ ] `node -v` ≥ 18 on Asterisk host  
- [ ] `npm run verify:deepgram` OK  
- [ ] All 10 WAVs present, 8 kHz mono PCM  
- [ ] `systemctl status voice-bot-wss` active; AMI connected  
- [ ] `dialplan show ai-voice-bot` shows `9001` + EAGI  
- [ ] `core show application EAGI` exists  
- [ ] AMI user `aibot` can connect from WSS host  
- [ ] Asterisk can read `/voice-bot/src/eagi-bridge.js` and run `node`  
- [ ] `WSS_HOST` reachable from Asterisk (`nc -vz WSS_HOST 8080`)  
- [ ] VICIdial campaign Survey → Exten `9001`  
- [ ] Test call to your mobile hears `intro.wav`  
- [ ] Speak a reply → Deepgram transcript appears in WSS logs  
- [ ] Force a transfer path → call lands on agent queue  

---

## 13. Call flow (runtime)

1. VICIdial dials lead (or inbound DID hits dialplan)  
2. Customer answers → dialplan `Answer()` → `EAGI(node …/eagi-bridge.js)`  
3. Bridge opens `ws://WSS_HOST:WSS_PORT`, sends `{ event: "call_start", channel }`  
4. Server plays `intro.wav` immediately  
5. Caller PCM (stdin) → Deepgram; `SpeechStarted` stops playback (barge-in)  
6. Final transcript → Groq → one tag (`PLAY:*` or `DISPOSITION:*`)  
7. `PLAY:transfer` / `DISPOSITION:TRANSFERRED` → `transfer.wav` → AMI Redirect  
8. Other dispositions play matching WAV → `{ event: "call_end" }` → hangup  

---

## 14. Logging & debugging

**WSS logs**

```bash
journalctl -u voice-bot-wss -f
```

```
[CALL SIP/trunk-0001] call started
[CALL SIP/trunk-0001] PLAYING: intro.wav
[CALL SIP/trunk-0001] USER: yeah I have DSL
[CALL SIP/trunk-0001] LLM TAG: PLAY:ask_speed  (180ms)
```

**EAGI logs** (Asterisk full log / console)

```
[eagi-bridge] Connecting to ws://127.0.0.1:8080 channel=SIP/...
[eagi-bridge] WSS connected
```

**Asterisk live**

```bash
asterisk -rvvv
# place test call, watch EAGI start / Hangup
```

**Common failures**

| Symptom | Likely cause |
|---------|----------------|
| Ring then silence | WSS down, or wrong `WSS_HOST` |
| EAGI fails immediately | bad `node` path, permissions, missing `ws` module |
| No `[AMI] Connected` | wrong secret / `permit` / port |
| Intro never plays | missing/wrong WAV path `RECORDINGS_DIR` |
| Transfer does nothing | wrong channel name, or queue/context mismatch |
| Bot on voicemail | AMD not filtering machines |

---

## 15. Quick test without VICIdial dialer

From Asterisk CLI (with a registered SIP phone):

```bash
asterisk -rx "channel originate SIP/1001 extension 9001@ai-voice-bot"
```

Or dial `9001` from a phone in a context that can reach `ai-voice-bot`.

---

## 16. Security notes

- Do not commit real `.env` keys  
- Restrict AMI `permit=` to WSS IPs only  
- Bind WSS to private interface when possible (`127.0.0.1` if co-located)  
- Run systemd as a non-root user once paths/permissions are solid  
- Rate-limit campaign dial level until STT/LLM latency is stable  

---

## Related files in this repo

| File | Role |
|------|------|
| `src/wss-server.js` | Orchestrator |
| `src/eagi-bridge.js` | Asterisk EAGI audio bridge |
| `src/asterisk/ami.js` | AMI Redirect / Hangup |
| `src/asterisk/dialplan.conf` | Short dialplan sample |
| `scripts/verify-deepgram.js` | Deepgram connectivity check |
| `README.md` | Project overview |

After this guide is applied, **any call that enters `ai-voice-bot` (exten `9001`)** is answered and handled by the AI automatically until disposition or agent transfer.

---

## Related: Asterisk SIP errors & first inbound test

If you see `Serious Network Trouble; __sip_xmit returns error for pkt data`, or you only want a **local inbound** test before VICIdial dialing, see:

**[ASTERISK-ERR.md](./ASTERISK-ERR.md)**
