# Place pre-recorded WAV files here (8 kHz, 16-bit, mono PCM).

Required files:
- intro.wav
- confirm_dsl.wav
- ask_speed.wav
- pitch.wav
- ask_details.wav
- confirm_details.wav
- transfer.wav
- not_interested.wav
- callback.wav
- dnc.wav

Convert any recording with:

```bash
ffmpeg -i input.wav -ar 8000 -ac 1 -acodec pcm_s16le output.wav
```
