"""Sequential candidate evaluation on one non-production GPU; failures remain explicit."""
import json
import os
from pathlib import Path
import subprocess
import sys

root = Path(sys.argv[1])
for key in list(os.environ):
    if key.lower().endswith("_proxy"):
        os.environ.pop(key)
os.environ.update(NO_PROXY="*", HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", OMP_NUM_THREADS="4")
for engine in (sys.argv[2:] or ["sense", "fun", "glm", "whisper"]):
    with (root / f"{engine}.log").open("w") as log:
        try:
            result = subprocess.run([str(root / "venv/bin/python"), str(root / "asr-eval-run.py"),
                "--engine", engine, "--model", str(root / "models" / engine),
                "--suite", str(root / "samples/suite.json"), "--output", str(root / f"{engine}.jsonl")],
                stdout=log, stderr=subprocess.STDOUT, timeout=600, cwd=root)
            print(json.dumps({"engine": engine, "exit_code": result.returncode}), flush=True)
        except subprocess.TimeoutExpired:
            print(json.dumps({"engine": engine, "error":"timeout"}), flush=True)
