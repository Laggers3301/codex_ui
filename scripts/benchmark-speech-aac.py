"""Check speech-only AAC upload size and recognition on public test fixtures."""
import io
import json
from pathlib import Path
import ssl
import subprocess
import sys
import time
import urllib.request
import wave
import imageio_ffmpeg

root = Path(sys.argv[1])
context = ssl.create_default_context(cafile=str(root / "private/server.crt"))
token = (root / "private/worker-token").read_text().strip()
for name, repeat in [("asr_zh_16k.wav", 1), ("asr_zh_16k.wav", 10), ("asr_en_16k.wav", 3)]:
    with wave.open(str(root / "samples" / name), "rb") as source:
        rate = source.getframerate()
        pcm = source.readframes(source.getnframes()) * repeat
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as target:
        target.setnchannels(1)
        target.setsampwidth(2)
        target.setframerate(rate)
        target.writeframes(pcm)
    encoded = subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-v", "error", "-i", "pipe:0", "-ac", "1", "-c:a", "aac", "-b:a", "64k", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"], input=buffer.getvalue(), capture_output=True, check=True, timeout=20).stdout
    started = time.monotonic()
    request = urllib.request.Request("https://127.0.0.1:4593/transcribe", data=encoded, headers={"X-Speech-Token": token}, method="POST")
    with urllib.request.urlopen(request, context=context, timeout=60) as response:
        result = json.load(response)
    print(json.dumps({"fixture": name, "repeat": repeat, "pcmBytes": len(pcm), "aacBytes": len(encoded), "roundTripMs": round((time.monotonic()-started)*1000), **result}, ensure_ascii=False), flush=True)
