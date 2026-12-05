"""Install one narrowly scoped key, without changing existing SSH credentials."""
import base64
import os
from pathlib import Path
import subprocess
import sys

key = base64.b64decode(sys.argv[1]).decode().strip()
if not key.startswith("ssh-ed25519 ") or "\n" in key:
    raise ValueError("Expected a single Ed25519 public key")
directory = Path.home() / ".ssh"
directory.mkdir(exist_ok=True, mode=0o700)
target = directory / "authorized_keys"
original = target.read_text() if target.exists() else ""
if key.split()[1] not in original:
    with target.open("a") as stream:
        if original and not original.endswith("\n"):
            stream.write("\n")
        stream.write('restrict,port-forwarding,permitopen="127.0.0.1:4593",command="/usr/bin/false" ' + key + "\n")
    os.chmod(target, 0o600)
private = Path("/data0/gyj/codex-stt-lab-20261006/private")
subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(private / "server.key"), "-out", str(private / "server.crt"), "-days", "365", "-subj", "/CN=codex-stt", "-addext", "subjectAltName=IP:115.190.117.87,IP:127.0.0.1"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
os.chmod(private / "server.key", 0o600)
print("Restricted speech key and TLS certificate installed")
unit = Path("/etc/systemd/system/codex-qwen-stt.service")
unit.write_text("""[Unit]
Description=Bounded Qwen Chinese/English dictation worker
After=network.target
StartLimitIntervalSec=0
[Service]
Type=simple
Environment=CUDA_VISIBLE_DEVICES=GPU-69ed6e63-920c-198c-1901-5dc3783bb9ed
Environment=HF_HUB_OFFLINE=1
Environment=OMP_NUM_THREADS=8
Environment=CODEX_STT_HOST=127.0.0.1
Environment=CODEX_STT_MODEL_DIR=/data0/gyj/codex-stt-lab-20261006/models/Qwen3-ASR-1.7B
Environment=CODEX_STT_PRIVATE_DIR=/data0/gyj/codex-stt-lab-20261006/private
ExecStart=/data0/gyj/codex-stt-lab-20261006/qwen-venv/bin/python /data0/gyj/codex-stt-lab-20261006/speech-worker.py
Restart=always
RestartSec=10
MemoryMax=12G
CPUQuota=400%
TasksMax=256
LimitCORE=0
UMask=0077
[Install]
WantedBy=multi-user.target
""")
subprocess.run(["systemctl", "stop", "codex-qwen-stt"], check=True)
subprocess.run(["systemctl", "daemon-reload"], check=True)
subprocess.run(["systemctl", "enable", "--now", "codex-qwen-stt"], check=True)
