"""Comparable batch-one accuracy/latency measurement; candidates stay off production."""
import argparse
import json
from pathlib import Path
import time
import re
import unicodedata
import soundfile as sf
import torch

parser = argparse.ArgumentParser()
parser.add_argument("--engine", choices=["qwen", "glm", "whisper", "fun", "sense"], required=True)
parser.add_argument("--model", required=True)
parser.add_argument("--suite", required=True)
parser.add_argument("--output", required=True)
args = parser.parse_args()
torch.set_num_threads(4)
torch.cuda.set_per_process_memory_fraction(.25, 0)
root = Path(args.suite).parent
rows = json.loads(Path(args.suite).read_text())
started = time.perf_counter()
if args.engine == "qwen":
    from qwen_asr import Qwen3ASRModel
    model = Qwen3ASRModel.from_pretrained(args.model, dtype=torch.bfloat16, device_map="cuda:0", max_inference_batch_size=1, max_new_tokens=1024)
    def transcribe(path):
        return model.transcribe(audio=str(path), language=None)[0].text
elif args.engine in ["sense", "fun"]:
    from funasr import AutoModel
    from funasr.utils.postprocess_utils import rich_transcription_postprocess
    model = AutoModel(model=args.model, device="cuda:0", disable_update=True, disable_pbar=True)
    def transcribe(path):
        result = model.generate(input=str(path), cache={}, language=None if args.engine == "fun" else "auto", use_itn=True, batch_size=1,
            disable_pbar=True, max_new_tokens=1024)
        return rich_transcription_postprocess(result[0]["text"]).strip()
elif args.engine == "glm":
    from transformers import AutoProcessor, GlmAsrForConditionalGeneration
    processor = AutoProcessor.from_pretrained(args.model, local_files_only=True)
    model = GlmAsrForConditionalGeneration.from_pretrained(args.model, dtype=torch.bfloat16, device_map="cuda:0", local_files_only=True).eval()
    def transcribe(path):
        messages = [{"role":"user", "content":[{"type":"audio", "url":str(path)},
            {"type":"text", "text":"Please transcribe this audio into text"}]}]
        inputs = processor.apply_chat_template(messages, tokenize=True, add_generation_prompt=True,
            return_dict=True, return_tensors="pt").to("cuda:0", dtype=torch.bfloat16)
        with torch.inference_mode():
            outputs = model.generate(**inputs, max_new_tokens=1024, do_sample=False)
        return processor.batch_decode(outputs[:,inputs.input_ids.shape[1]:], skip_special_tokens=True)[0].strip()
else:
    from transformers import AutoProcessor, WhisperForConditionalGeneration
    import librosa
    processor = AutoProcessor.from_pretrained(args.model, local_files_only=True)
    model = WhisperForConditionalGeneration.from_pretrained(args.model, torch_dtype=torch.float16,
        local_files_only=True).to("cuda:0").eval()
    def transcribe(path):
        data, rate = sf.read(path, dtype="float32")
        if rate != 16000:
            data = librosa.resample(data, orig_sr=rate, target_sr=16000)
        inputs = processor(data, sampling_rate=16000, return_tensors="pt", truncation=False,
            padding="max_length", return_attention_mask=True).to("cuda:0", dtype=torch.float16)
        with torch.inference_mode():
            outputs = model.generate(**inputs, task="transcribe", max_new_tokens=440,
                do_sample=False, return_timestamps=True, condition_on_prev_tokens=False)
        return processor.batch_decode(outputs, skip_special_tokens=True)[0].strip()
torch.cuda.synchronize()
print(json.dumps({"event":"loaded", "engine":args.engine, "seconds":round(time.perf_counter()-started,3)}), flush=True)
transcribe(root / rows[0]["audio"])
torch.cuda.synchronize()
with Path(args.output).open("w") as out:
    for row in rows:
        torch.cuda.reset_peak_memory_stats()
        start = time.perf_counter()
        result = dict(row, engine=args.engine)
        try:
            result["text"] = transcribe(root / row["audio"])
            torch.cuda.synchronize()
        except Exception as error:
            result["error"] = str(error)
        result.update(seconds=round(time.perf_counter()-start,4),
            audio_seconds=round(sf.info(root / row['audio']).duration,4),
            peak_gpu_mib=round(torch.cuda.max_memory_allocated()/1048576))
        out.write(json.dumps(result, ensure_ascii=False)+"\n")
        out.flush()
        print(json.dumps({k:result[k] for k in ["id","engine","seconds"]} | {"error":result.get("error")}), flush=True)
