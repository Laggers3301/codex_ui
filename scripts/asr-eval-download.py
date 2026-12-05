"""Download official candidate checkpoints directly on the GPU host, never via pool proxy."""
import concurrent.futures
import json
import os
from pathlib import Path
import sys

for key in list(os.environ):
    if key.lower().endswith("_proxy"):
        os.environ.pop(key)
os.environ["NO_PROXY"] = "*"
from modelscope import snapshot_download

root = Path(sys.argv[1])
candidates = [
    ("glm", "ZhipuAI/GLM-ASR-Nano-2512", None),
    ("fun", "FunAudioLLM/Fun-ASR-Nano-2512", None),
    ("sense", "iic/SenseVoiceSmall", None),
    ("whisper", "AI-ModelScope/whisper-large-v3", ["pytorch_model*", "model.fp32*", "*.h5", "*.msgpack"]),
]

def download(item):
    name, repo, ignore = item
    path = snapshot_download(repo, local_dir=str(root / "models" / name), ignore_patterns=ignore)
    print(json.dumps({"event": "downloaded", "engine": name, "repo": repo, "path": path}), flush=True)

with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
    list(pool.map(download, candidates))
