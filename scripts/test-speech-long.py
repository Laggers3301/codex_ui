"""Exercise the loopback worker with public fixtures, not user recordings."""
import io
import json
import re
import ssl
import time
import urllib.request
from pathlib import Path
import numpy as np
import soundfile as sf
from qwen_asr.inference.utils import split_audio_into_chunks

root = Path('/data0/gyj/codex-stt-lab-20261006')
samples = root / 'evaluation/samples'
private = root / 'private'
context = ssl.create_default_context(cafile=str(private / 'server.crt'))
token = (private / 'worker-token').read_text().strip()

def run(wav, label):
    audio = io.BytesIO()
    sf.write(audio, wav, 16000, format='FLAC', subtype='PCM_16')
    req = urllib.request.Request('https://127.0.0.1:4593/transcribe', data=audio.getvalue(),
        headers={'X-Speech-Token': token, 'Content-Type': 'application/octet-stream'})
    start = time.monotonic()
    with urllib.request.urlopen(req, context=context, timeout=180) as response:
        result = json.load(response)
    assert result['text'].strip()
    print(json.dumps({'label': label, 'duration': result['durationSeconds'],
        'wallMs': round((time.monotonic()-start)*1000), 'chars': len(result['text']),
        'segments': result['segments'], 'timings': result['timings']}), flush=True)
    return result

parts = []
references = []
rows = [json.loads(line) for line in (root / 'evaluation/qwen.jsonl').read_text().splitlines()]
rows = [row for row in rows if row['category'] == 'clean-zh']
length = 0
while length < 300 * 16000:
    row = rows[len(references) % len(rows)]
    wav, sr = sf.read(samples / row['audio'], dtype='float32')
    assert sr == 16000
    parts.extend([wav, np.zeros(5600, dtype=np.float32)])
    references.append(row['reference'])
    length += len(wav) + 5600
wav = np.concatenate(parts)
segments = split_audio_into_chunks(wav, 16000, 30, search_expand_sec=3)
assert np.array_equal(np.concatenate([part for part, _ in segments]), wav), 'No missing/duplicated audio at boundaries'
result = run(wav, 'five-minute-public-Chinese')
normalize = lambda text: re.sub(r'[^\u4e00-\u9fffA-Za-z0-9]', '', text).replace('馀', '余')
assert len(result['text']) > 512, 'Long output was not capped at old 512-token budget'
assert normalize(references[-1]) in normalize(result['text'][-120:]), 'End of long audio must be transcribed'
longer = np.concatenate([wav, wav[:-len(parts[-2])-len(parts[-1])]])
assert len(longer) <= 600 * 16000
result = run(longer, 'near-ten-minute-public-Chinese')
assert result['durationSeconds'] > 590 and len(result['text']) > 1000
short, sr = sf.read(samples / 'phone-8s.wav', dtype='float32')
assert sr == 16000
for i in range(3):
    run(short, f'consecutive-short-{i+1}')
print('PASS: full waveform preserved, long tail present, consecutive dictation succeeds')
