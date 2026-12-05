"""Fetch a bounded, reproducible public test slice (never user recordings)."""
import concurrent.futures
import hashlib
import json
from pathlib import Path
import sys
import requests

root = Path(sys.argv[1])
root.mkdir(parents=True, exist_ok=True)
specs = [
    ("zh", "carlot/AIShell", "default", "test", [0, 1500, 3500, 6000], "transcription"),
    ("en", "openslr/librispeech_asr", "clean", "test", [0, 600, 1300, 2100], "text"),
]
rows = []
for lang, repo, config, split, offsets, field in specs:
    for offset in offsets:
        response = requests.get("https://datasets-server.huggingface.co/rows", params={
            "dataset": repo, "config": config, "split": split, "offset": offset, "length": 5,
        }, timeout=30)
        response.raise_for_status()
        for item in response.json()["rows"]:
            row = item["row"]
            audio = row["audio"][0]
            suffix = ".flac" if "flac" in audio["type"] else ".wav"
            rows.append({"id": f"{lang}-{item['row_idx']:05}", "language": lang,
                "category": f"clean-{lang}", "source": repo, "split": split,
                "row": item["row_idx"], "reference": row[field],
                "audio": f"{lang}-{item['row_idx']:05}{suffix}", "url": audio["src"]})

def download(row):
    response = requests.get(row.pop("url"), timeout=45)
    response.raise_for_status()
    if len(response.content) > 4 * 1024 * 1024:
        raise ValueError("Test clip exceeds bounded download limit")
    (root / row["audio"]).write_bytes(response.content)
    row["sha256"] = hashlib.sha256(response.content).hexdigest()
    print(row["id"], len(response.content), flush=True)
    return row

with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
    rows = list(pool.map(download, rows))
(root / "manifest.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2))
print(json.dumps({"samples": len(rows), "bytes": sum((root / r["audio"]).stat().st_size for r in rows)}))
