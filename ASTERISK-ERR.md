# Asterisk Errors & First Inbound Test

Quick reference for Asterisk 11 (VICIdial) when bringing the AI bot online.  
**First goal:** place one **inbound** call that hits `9001` — no VICIdial dialer required.

---

## Your inbound test log (decoded)

Example symptoms from a successful DID → `9001` attempt:

```
Newexten … context=ai-voice-bot extension=9001 … EAGI
[WSS] New EAGI bridge connection
[CALL pending] PLAYING: intro.wav      ← BUG: never got call_start
[STT] Deepgram connected
HangupRequest cause=18
SessionTimeout source=RTPTimeout
[STT] Deepgram connection closed / Reconnecting…  (loop)
```

### What was good

| Step | Status |
|------|--------|
| DID hit `trunkinbound` → `agi-DID_route.agi` | OK |
| Routed to `ai-voice-bot` / `9001` | OK |
| `Answer()` → channel Up | OK |
| EAGI started + WSS connected | OK |
| Deepgram socket opened | OK |

### Bugs that were fixed in code

1. **`[CALL pending]` / no `call started`**  
   Node `ws` delivers text as `Buffer`. Old code used `isBinary \|\| Buffer.isBuffer(data)`, so **`call_start` JSON was treated as audio** and never parsed.  
   **Fix:** trust `isBinary` only (`wss-server.js` + `eagi-bridge.js`).

2. **Deepgram reconnect forever after hangup**  
   Session/WS not torn down → Deepgram idle-closes ~10s → reconnect loop.  
   **Fix:** AMI `Hangup` / `HangupRequest` / `SessionTimeout` closes session; STT `disconnect()` stops reconnect; keepalive while live.

3. **EAGI arg `127.0.0.1:8080`**  
   Prefer two args or let `.env` set `WSS_HOST` / `WSS_PORT`. Bridge now also parses `host:port`.

### Dialplan EAGI line (recommended)

```ini
same => n,EAGI(/root/.nvm/versions/node/v24.18.0/bin/node,/root/voice-bot/src/eagi-bridge.js,127.0.0.1,8080)
```

Not a single `127.0.0.1:8080` arg (works now, but two args are clearer).

### `HangupRequest cause=18` + `SessionTimeout RTPTimeout`

| Event | Meaning |
|-------|---------|
| cause **18** | No user responding (often far-end gave up) |
| **RTPTimeout** | Asterisk got **no RTP** for `rtptimeout` seconds |

So signaling worked, but **media (audio) was missing or one-way**. Caller may have heard silence even though the bot “played” `intro.wav` into EAGI.

Check on Asterisk:

```bash
asterisk -rx "sip show settings" | grep -iE "extern|localnet|nat|rtp"
asterisk -rx "rtp set debug on"   # then place one test call
# confirm UDP RTP ports open both ways (usually 10000–20000)
```

Typical VICIdial NAT fix in `sip.conf` / trunk:

```ini
externip=<your-public-IP>
localnet=10.0.0.0/8
localnet=192.168.0.0/16
nat=force_rport,comedia
```

### After pulling the fix — expected good logs

```
[WSS] New EAGI bridge connection
[CALL SIP/sigma_i-00000000] call started
[CALL SIP/sigma_i-00000000] PLAYING: intro.wav
[STT] Deepgram connected
[CALL SIP/sigma_i-00000000] USER: hello
…
[CALL SIP/sigma_i-00000000] session end disposition=…
```

Set `DEBUG_AMI=false` in `.env` so AMI event spam does not hide these lines.

Restart after deploy:

```bash
cd ~/voice-bot
# sync updated src/
npm start
```

---

## Error: `Serious Network Trouble; __sip_xmit returns error for pkt data`

### Log line

```
ERROR[…]: chan_sip.c:4205 __sip_reliable_xmit: Serious Network Trouble; __sip_xmit returns error for pkt data
```

### What it means

Asterisk tried to **send a SIP packet** (INVITE / OPTIONS / REGISTER reply / retransmit) and the OS socket `sendto()` failed. This is a **network / SIP peer / bind** problem — **not** Deepgram, Groq, EAGI, or the Node bot.

Common causes on VICIdial boxes:

| Cause | Typical trigger |
|-------|-----------------|
| Peer host unreachable | Wrong IP, dead carrier, VPN down |
| No route / interface down | `eth0` misconfigured, public IP changed |
| Bad `externip` / NAT | SIP sends to wrong public address |
| Firewall / iptables | Outbound UDP 5060 (or RTP) blocked |
| Peer `host=` empty / `0.0.0.0` | Trunk misconfigured in `sip.conf` / carriers |
| DNS failure | `host=sip.provider.com` does not resolve |
| sendcron / qualify probes | Background OPTIONS to a dead peer (noise in logs) |

The `Manager 'sendcron' logged on/off` lines are **normal** VICIdial cron AMI activity. They are unrelated to this SIP error.

### Fix checklist (run on Asterisk host)

```bash
# 1) SIP / network overview
asterisk -rx "sip show peers"
asterisk -rx "sip show settings"
asterisk -rx "sip show registry"

# 2) Find UNREACHABLE / UNKNOWN peers — those often spam this error
asterisk -rx "sip show peers" | grep -iE "unreach|unknown|force"

# 3) Host networking
ip addr
ip route
ping -c 2 <carrier-or-peer-ip>
nc -u -v -z <peer-ip> 5060

# 4) Bind / NAT (chan_sip)
grep -E "^(bindaddr|udpbindaddr|externip|localnet|nat|externhost)" /etc/asterisk/sip.conf /etc/asterisk/sip-vicidial.conf 2>/dev/null
```

**If a trunk/peer is dead and you are only testing inbound locally**, temporarily disable qualify or the bad peer so logs stay clean:

```ini
; in that peer / trunk
qualify=no
; or comment out the peer until the carrier is fixed
```

Then:

```bash
asterisk -rx "sip reload"
```

### Does this block inbound AI bot testing?

**Only if** the call path uses that broken SIP peer.

- Softphone / local SIP extension → Asterisk on the same LAN: usually **fine**; ignore carrier noise.  
- Public DID via broken trunk: inbound **will fail** until the trunk routes.

For the **1st test**, use a **local SIP phone** (section below) so you do not depend on the carrier.

---

## First test: inbound call → AI bot (no VICIdial dialer)

### A. Dialplan (once)

Ensure this exists and is included (see `src/asterisk/dialplan.conf`):

```ini
[ai-voice-bot]
exten => 9001,1,NoOp(AI Voice Bot ${CHANNEL})
 same => n,Answer()
 same => n,Wait(0.3)
 same => n,Set(CHANNEL(audioreadformat)=slin)
 same => n,Set(CHANNEL(audiowriteformat)=slin)
 same => n,EAGI(/usr/bin/node,/voice-bot/src/eagi-bridge.js)
 same => n,Hangup()
```

```bash
which node
asterisk -rx "dialplan reload"
asterisk -rx "dialplan show ai-voice-bot"
asterisk -rx "core show application EAGI"
```

### B. Start WSS bot

```bash
cd /voice-bot
# .env: WSS_HOST=127.0.0.1  WSS_PORT=8080
node src/wss-server.js
# expect: [WSS] Listening on port 8080
```

### C. Call extension 9001 from a local SIP phone

**Option 1 — phone already registered to this Asterisk**

From the phone’s dialplan context, dial **`9001`**.  
If `9001` is only in `[ai-voice-bot]`, either:

- set the phone’s context to `ai-voice-bot`, or  
- add a jump from your phone context:

```ini
[from-internal]
exten => 9001,1,Goto(ai-voice-bot,9001,1)
```

**Option 2 — originate from CLI (no softphone UI)**

```bash
# Replace SIP/1001 with a registered peer from: sip show peers
asterisk -rx "channel originate SIP/1001 extension 9001@ai-voice-bot"
```

Asterisk calls `1001`; when you answer, you are put into `9001` (Answer + EAGI).

**Option 3 — Local channel (no SIP phone)**

Useful only to confirm dialplan/EAGI start (no real audio path):

```bash
asterisk -rx "channel originate Local/9001@ai-voice-bot application Wait 30"
```

Check full log for `EAGI` / `[eagi-bridge]`. Prefer Option 1 or 2 for hearing `intro.wav`.

### D. What success looks like

**Asterisk CLI (`asterisk -rvvv`):**

```
-- Executing [9001@ai-voice-bot:1] NoOp(...)
-- Executing Answer
-- Launched EAGI Application /usr/bin/node ...
```

**WSS console:**

```
[WSS] New EAGI bridge connection
[CALL …] call started
[CALL …] PLAYING: intro.wav
```

**EAGI (stderr / Asterisk log):**

```
[eagi-bridge] Connecting to ws://127.0.0.1:8080 ...
[eagi-bridge] WSS connected
```

You should hear `intro.wav` on the phone.

---

## If inbound test fails (bot side)

| Symptom | Check |
|---------|--------|
| No EAGI line in CLI | Dialplan not loaded / wrong context |
| EAGI starts then exits | `node` path, permissions, `WSS_HOST` |
| EAGI OK, no WSS log | Firewall / wrong port / WSS not running |
| WSS OK, silence | Missing WAV / wrong `RECORDINGS_DIR` / audio format not `slin` |
| Still only SIP network errors | Fix peer/trunk (top of this file); use local SIP peer for test |

```bash
# EAGI can reach WSS?
nc -vz 127.0.0.1 8080

# Asterisk user can run node + read bridge
sudo -u asterisk /usr/bin/node -v
sudo -u asterisk test -r /voice-bot/src/eagi-bridge.js && echo ok
```

---

## Inbound DID later (after local test works)

Only after local `9001` works:

1. Fix carrier / SIP trunk until `sip show peers` is **OK** (no constant `__sip_xmit` errors).  
2. Route DID → `9001@ai-voice-bot` (VICIdial Inbound DID or dialplan `[ai-inbound]`).  
3. See **VICIDIAL-SETUP.md** §8.

---

## Related docs

| File | Use |
|------|-----|
| `VICIDIAL-SETUP.md` | Full VICIdial outbound/inbound production |
| `src/asterisk/dialplan.conf` | Dialplan sample |
| `README.md` | Bot overview |
| `scripts/verify-deepgram.js` | STT API check (`npm run verify:deepgram`) |
