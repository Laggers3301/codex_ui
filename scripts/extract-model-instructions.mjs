#!/usr/bin/env node
// Extract one model's instructions template from a Codex models_cache.json, e.g. to pin the
// connected-prose template that gpt-6.2 used before 2026-12-04 (identical to gpt-6.1-terra's):
//   node scripts/extract-model-instructions.mjs <CODEX_HOME> gpt-6.1-terra <output.md>
// Then set CODEX_WEB_MODEL_INSTRUCTIONS_FILE=<output.md> for the backend and restart it.
import fs from "node:fs";
import path from "node:path";
const [home, slug, output] = process.argv.slice(2);
if (!home || !slug || !output) throw new Error("usage: extract-model-instructions.mjs <CODEX_HOME> <model-slug> <output.md>");
const cache = JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8"));
const model = (cache.models ?? []).find((entry) => entry.slug === slug);
const template = model?.instructions_template ?? model?.model_messages?.instructions_template;
if (typeof template !== "string" || !template.startsWith("You are Codex")) throw new Error(`no instructions template for ${slug}`);
fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
fs.writeFileSync(output, template, { mode: 0o600 });
console.log(JSON.stringify({ slug, bytes: Buffer.byteLength(template), output, fetchedAt: cache.fetched_at ?? null }));
