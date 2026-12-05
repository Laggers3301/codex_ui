// Model catalog -> public model profiles (moved verbatim from routes.ts).
import { newConversationDefaults } from "../shared/newConversationDefaults.js";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { ultrafastDisabled } from "./serviceTier.js";
import { defaults, serverConfig } from "./config.js";
import type { ReasoningEffort } from "./routeSchemas.js";
import { asRecord } from "./routeUtils.js";

const fallbackCodexModels: Array<{
  slug: string;
  displayName: string;
  priority: number;
  efforts: ReasoningEffort[];
}> = [
  { slug: newConversationDefaults.model, displayName: "GPT-6.2 Sol", priority: 0, efforts: [newConversationDefaults.reasoningEffort] },
  { slug: "gpt-6-astra", displayName: "GPT-6-Astra", priority: 1, efforts: ["ultra", "max", "xhigh", "high", "medium", "low"] },
  { slug: "gpt-6.1-sol", displayName: "GPT-6.1-Sol", priority: 1.5, efforts: ["max", "xhigh", "high", "medium", "low"] },
  { slug: "gpt-6.1-terra", displayName: "GPT-6.1-Terra", priority: 1.75, efforts: ["max", "xhigh", "high", "medium", "low"] },
  { slug: "gpt-6-sol", displayName: "GPT-6-Sol", priority: 2, efforts: ["ultra", "max", "xhigh", "high", "medium", "low"] },
  { slug: "gpt-6-luna", displayName: "GPT-6-Luna", priority: 3, efforts: ["max", "xhigh", "high", "medium", "low"] },
  { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", priority: 4, efforts: ["ultra", "max", "xhigh", "high", "medium", "low"] },
  { slug: "gpt-5.6-terra", displayName: "GPT-5.6-Terra", priority: 7, efforts: ["ultra", "max", "xhigh", "high", "medium", "low"] },
  { slug: "gpt-5.6-luna", displayName: "GPT-5.6-Luna", priority: 8, efforts: ["max", "xhigh", "high", "medium", "low"] }
];

const effortLabels: Record<ReasoningEffort, string> = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
  ultra: "ultra"
};

const effortOrder: Record<ReasoningEffort, number> = {
  ultra: 0,
  max: 1,
  xhigh: 2,
  high: 3,
  medium: 4,
  low: 5
};

const hiddenChatGptCodexModels = new Set([
  "gpt-5.3-codex-spark",
  "gpt-5.4",
  "gpt-5.4-mini"
]);

export type PublicModelProfile = {
  id: string;
  label: string;
  model: string;
  effort: ReasoningEffort;
  displayName: string;
  priority: number;
  ultrafastAccounts?: string[];
};

let modelCatalogCache: { key: string; expiresAt: number; data: PublicModelProfile[] } | null = null;

export function invalidateModelCatalogCache(): void {
  modelCatalogCache = null;
}

function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max" || value === "ultra";
}

function profilesForModel(model: { slug: string; displayName: string; priority: number }, efforts: ReasoningEffort[]): PublicModelProfile[] {
  // Keep accepting `ultra` on existing/persisted threads for backwards
  // compatibility, but do not advertise it as a selectable UI profile.
  return efforts.filter((effort) => effort !== "ultra").map((effort) => ({
    id: `${model.slug}:${effort}`,
    label: `${model.displayName} ${effort}`,
    model: model.slug,
    effort,
    displayName: model.displayName,
    priority: model.priority
  }));
}

function fallbackModelProfiles(): PublicModelProfile[] {
  return fallbackCodexModels.flatMap((model) => profilesForModel(model, model.efforts));
}

export function modelProfilesFromCatalog(catalog: unknown, accountId?: string): PublicModelProfile[] {
  const models = Array.isArray(asRecord(catalog).models) ? (asRecord(catalog).models as unknown[]) : [];
  const profiles = models.flatMap((entry) => {
    const record = asRecord(entry);
    const slug = typeof record.slug === "string" ? record.slug.trim() : "";
    const displayName = typeof record.display_name === "string" ? record.display_name.trim() : slug;
    const visibility = typeof record.visibility === "string" ? record.visibility : "";
    const shellType = typeof record.shell_type === "string" ? record.shell_type : "";
    // Codex requires integer priorities in its catalog. Keep the web picker
    // ordering independent so GPT-6.1 Sol stays between Astra and Sol.
    const priority = slug === "gpt-6.1-sol"
      ? 1.5
      : slug === "gpt-6.1-terra" ? 1.75
      : typeof record.priority === "number" ? record.priority : 999;
    // Codex 0.153 switched current models (including GPT-6 Astra) from the
    // legacy shell_command transport to unified_exec.  Both transports are
    // valid model-picker entries; rejecting the newer value silently replaced
    // the whole live catalog with our stale fallback list.
    if (
      !slug
      || hiddenChatGptCodexModels.has(slug)
      || visibility !== "list"
      || (shellType !== "shell_command" && shellType !== "unified_exec")
    ) {
      return [];
    }

    const rawLevels = Array.isArray(record.supported_reasoning_levels) ? record.supported_reasoning_levels : [];
    const efforts = rawLevels
      .map((level) => asRecord(level).effort)
      .filter(isReasoningEffort);
    const uniqueEfforts = Array.from(new Set(efforts.length ? efforts : [defaults.reasoningEffort]));
    const ultrafast = Array.isArray(record.additional_speed_tiers) && record.additional_speed_tiers.includes("ultrafast")
      || Array.isArray(record.service_tiers) && record.service_tiers.some(tier => asRecord(tier).id === "ultrafast");
    return profilesForModel({ slug, displayName, priority }, uniqueEfforts).map(profile => ({
      ...profile, ...(ultrafast && accountId && !ultrafastDisabled() ? { ultrafastAccounts: [accountId] } : {})
    }));
  });

  return orderGptByVersion(profiles.sort((left, right) => left.priority - right.priority || effortOrder[left.effort] - effortOrder[right.effort] || left.label.localeCompare(right.label)));
}

const gptTierRank: Record<string, number> = { astra: 0, sol: 1, terra: 2, luna: 3 };
function gptSlugOrder(slug: string): { version: number[]; tier: number } | null {
  const match = /^gpt-(\d+(?:\.\d+)*)-([a-z]+)$/.exec(slug);
  return match ? { version: match[1].split(".").map(Number), tier: gptTierRank[match[2]] ?? 9 } : null;
}

/**
 * GPT models list newest version first, and within a version the most capable tier first (Astra, Sol, Terra,
 * Luna), instead of following the catalog's priority numbers, which could leave 6.2 Astra below 6.1 Terra.
 * Non-GPT entries keep their positions; each model keeps its own effort order.
 */
export function orderGptByVersion<T extends { model: string }>(profiles: T[]): T[] {
  const gpt = profiles.filter(profile => gptSlugOrder(profile.model));
  const ordered = [...gpt].sort((left, right) => {
    const a = gptSlugOrder(left.model)!, b = gptSlugOrder(right.model)!;
    for (let i = 0; i < Math.max(a.version.length, b.version.length); i++) {
      const diff = (b.version[i] ?? 0) - (a.version[i] ?? 0);
      if (diff) return diff;
    }
    return a.tier - b.tier;
  });
  let next = 0;
  return profiles.map(profile => gptSlugOrder(profile.model) ? ordered[next++] : profile);
}

export function mergeModelProfiles(profiles: PublicModelProfile[]): PublicModelProfile[] {
  // A model available on any installed pool runtime must not disappear just
  // because the default account is busy and still uses an older catalog.
  // Keep first-source presentation and retain per-account routing validation.
  const unique = new Map<string, PublicModelProfile>();
  for (const profile of profiles) {
    const previous = unique.get(profile.id);
    if (!previous) unique.set(profile.id, profile);
    else if (profile.ultrafastAccounts?.length) unique.set(profile.id, {
      ...previous, ultrafastAccounts: [...new Set([...(previous.ultrafastAccounts ?? []), ...profile.ultrafastAccounts])]
    });
  }
  return orderGptByVersion([...unique.values()].sort((left, right) => left.priority - right.priority || effortOrder[left.effort] - effortOrder[right.effort] || left.label.localeCompare(right.label)));
}

export function listModelProfiles(poolSources: readonly { id: string; catalogPath: string }[] = []): PublicModelProfile[] {
  const now = Date.now();
  const key = JSON.stringify(poolSources.map(source => {
    try { return [source.id, source.catalogPath, fs.statSync(source.catalogPath).mtimeMs]; }
    catch { return [source.id, source.catalogPath]; }
  }));
  if (modelCatalogCache && modelCatalogCache.key === key && modelCatalogCache.expiresAt > now) {
    return modelCatalogCache.data;
  }

  const profiles: PublicModelProfile[] = [];
  let debugAvailable = false;
  // Account-local sources own availability and removals. A separate CLI probe
  // pinned to an old catalog would resurrect retired models after discovery.
  if (!poolSources.length) try {
    const debugArgs = ["debug", "models"];
    const configuredCodexHome = process.env.CODEX_HOME?.trim();
    if (configuredCodexHome) {
      const configuredCatalog = path.join(configuredCodexHome, "model-catalog-gpt-5.6-sol-long-context.json");
      if (fs.existsSync(configuredCatalog)) {
        // Codex 0.153 does not consistently apply model_catalog_json from the
        // config file to `debug models`; pass the same catalog explicitly that
        // the account-pool app-server processes use.
        debugArgs.push("-c", `model_catalog_json=${JSON.stringify(configuredCatalog)}`);
      }
    }
    const stdout = execFileSync(serverConfig.codexBin, debugArgs, {
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
      env: process.env
    });
    profiles.push(...modelProfilesFromCatalog(JSON.parse(stdout)));
    debugAvailable = true;
  } catch {
    // Installed pool/provider catalogs remain usable if the default CLI probe
    // fails. Do not replace valid catalogs from other accounts with a fallback.
  }
  const sources = [...poolSources, ...(process.env.CODEX_WEB_EXTRA_MODEL_CATALOGS ?? "").split(path.delimiter).filter(Boolean).map(catalogPath => ({ id: "", catalogPath }))];
  for (const { id, catalogPath } of sources) {
    try {
      if (fs.statSync(catalogPath).size > 2 * 1024 * 1024) throw new Error("Model catalog exceeds byte budget");
      profiles.push(...modelProfilesFromCatalog(JSON.parse(fs.readFileSync(catalogPath, "utf8")), id || undefined));
    } catch (error) {
      console.warn(`Unable to read extra model catalog ${catalogPath}:`, error);
    }
  }
  modelCatalogCache = { key, expiresAt: now + (debugAvailable ? 5 * 60 * 1000 : 60 * 1000), data: profiles.length ? mergeModelProfiles(profiles) : fallbackModelProfiles() };
  return modelCatalogCache.data;
}
