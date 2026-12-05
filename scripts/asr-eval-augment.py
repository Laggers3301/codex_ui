"""Deterministic acoustic stress checks, not real whisper/noisy-meeting evaluation."""
import json
from pathlib import Path
import sys
import numpy as np
import soundfile as sf
import librosa

root = Path(sys.argv[1])
rows = json.loads((root / "manifest.json").read_text())
rng = np.random.default_rng(20261006)
def read(row):
    data, rate = sf.read(root / row["audio"], dtype="float32")
    if data.ndim > 1:
        data = data.mean(axis=1)
    return librosa.resample(data, orig_sr=rate, target_sr=16000) if rate != 16000 else data

def add(id_, audio, reference, category, language):
    sf.write(root / f"{id_}.wav", audio, 16000)
    rows.append({"id": id_, "audio": f"{id_}.wav", "reference": reference,
        "category": category, "language": language, "source": "synthetic transformation of public clips"})

for lang in ["zh", "en"]:
    originals = [row for row in rows if row["category"] == f"clean-{lang}"]
    # One sample per source block rather than four consecutive sentences.
    for row in originals[::5]:
        data = read(row)
        noise = rng.normal(size=len(data)).astype("float32")
        noise *= np.sqrt(np.mean(data**2) / (10 * np.mean(noise**2)))
        add(f"noise-{row['id']}", np.clip(data + noise, -.99, .99), row["reference"], f"noise10db-{lang}", lang)
        add(f"quiet-{row['id']}", data * .05, row["reference"], f"attenuated-{lang}", lang)
    selected = originals[:8]
    audio = np.concatenate([np.concatenate([read(row), np.zeros(4000, dtype="float32")]) for row in selected])
    add(f"long-{lang}", audio, " ".join(row["reference"] for row in selected), f"long-{lang}", lang)
for i in range(2):
    zh = [r for r in rows if r["category"] == "clean-zh"][i*5]
    en = [r for r in rows if r["category"] == "clean-en"][i*5]
    add(f"mixed-{i}", np.concatenate([read(zh), np.zeros(4000), read(en)]),
        zh["reference"] + " " + en["reference"], "mixed", "mixed")
add("silence", np.zeros(48000), "", "nonspeech", "none")
add("noise-only", rng.normal(0, .01, 48000), "", "nonspeech", "none")
(root / "suite.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2))
print(json.dumps({"samples": len(rows), "seconds": round(sum(sf.info(root / r['audio']).duration for r in rows), 2)}))
