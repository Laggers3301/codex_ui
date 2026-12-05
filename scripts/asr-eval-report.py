"""Comparable micro CER/WER, per-category, with explicit errors and small-sample limits."""
import collections
import json
from pathlib import Path
import statistics
import sys
import unicodedata
import re
import cn2an
from opencc import OpenCC
from transformers.models.whisper.english_normalizer import EnglishTextNormalizer

root = Path(sys.argv[1])
chinese = OpenCC("t2s")
english = EnglishTextNormalizer({})
def units(text, lang, normalize_numbers=True):
    if lang == "en": return english(text).split()
    text = chinese.convert(unicodedata.normalize("NFKC", text)).lower().replace("馀", "余")
    text = re.sub(r"\s+", "", text) if lang == "zh" else text
    if normalize_numbers:
        text = cn2an.transform(text, "cn2an")
    return [c for c in text if unicodedata.category(c)[0] not in "PZS"]
def distance(a, b):
    previous = list(range(len(b)+1))
    for i, x in enumerate(a, 1):
        current = [i]
        for j, y in enumerate(b, 1):
            current.append(min(current[-1]+1, previous[j]+1, previous[j-1]+(x != y)))
        previous = current
    return previous[-1]

results = {}
all_rows = {}
for name in ["qwen", "sense", "fun", "glm", "whisper"]:
    file = root / f"{name}.jsonl"
    if not file.exists():
        results[name] = {"error": "candidate did not complete"}; continue
    rows = [json.loads(line) for line in file.read_text().splitlines()]
    all_rows[name] = rows
    groups = collections.defaultdict(list)
    for row in rows:
        row["edits"] = distance(units(row["reference"], row["language"]), units(row.get("text", ""), row["language"]))
        row["units"] = len(units(row["reference"], row["language"]))
        row["strict_edits"] = distance(units(row["reference"], row["language"], False), units(row.get("text", ""), row["language"], False))
        row["strict_units"] = len(units(row["reference"], row["language"], False))
        groups[row["category"]].append(row)
    stats = {}
    for category, group in groups.items():
        denominator = sum(r["units"] for r in group)
        stats[category] = {"count":len(group), "errors":sum(bool(r.get("error")) for r in group),
            "error_pct":round(100*sum(r["edits"] for r in group)/denominator,2) if denominator else None,
            "strict_error_pct":round(100*sum(r["strict_edits"] for r in group)/sum(r["strict_units"] for r in group),2) if denominator else None,
            "median_s":round(statistics.median(r["seconds"] for r in group),3),
            "max_s":round(max(r["seconds"] for r in group),3),
            "hallucinated":sum(bool(units(r.get("text", ""), "mixed")) for r in group) if not denominator else None}
    results[name] = {"count":len(rows), "peak_gpu_mib":max(r["peak_gpu_mib"] for r in rows), "categories":stats}
    (root / f"{name}-scored.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2))
# Oracle is an upper bound requiring the reference; NOT an implementable router.
oracle = {}
if len(all_rows) == 5:
    by_id = {name:{r["id"]:r for r in rows} for name,rows in all_rows.items()}
    for category in ["clean-zh", "clean-en", "noise10db-zh", "noise10db-en", "mixed"]:
        selected = [r for r in all_rows["qwen"] if r["category"] == category]
        minimum = sum(min(by_id[name][r["id"]]["edits"] for name in by_id) for r in selected)
        denominator = sum(r["units"] for r in selected)
        oracle[category] = round(100*minimum/denominator,2)
output = {"scope":"40 real labeled public clips + 22 derived stress/silence tests; not a full benchmark or real phone latency test",
    "normalization":"Chinese: NFKC, traditional-to-simplified, 馀/余 orthography, whitespace removed, cn2an number normalization, punctuation stripped, character edits; strict_error_pct omits number normalization. English: Whisper English normalizer, word edits. Mixed: character edits with number normalization.",
    "results":results, "oracle_only_not_router":oracle}
(root / "comparison.json").write_text(json.dumps(output, ensure_ascii=False, indent=2))
print(json.dumps(output, ensure_ascii=False, indent=2))
