import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serverConfig } from "./config.js";

export class PathPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathPolicyError";
  }
}

/** A readable path that the web console must never serve, whatever the project root settings. */
export class ProtectedPathError extends PathPolicyError {
  constructor(readonly reason: string) {
    super("出于安全原因，该文件不能通过网页读取或发送。");
    this.name = "ProtectedPathError";
  }
}

/** Uploads stored under another member's folder. */
export class UploadOwnerError extends PathPolicyError {
  constructor() {
    super("只能打开自己上传的附件。");
    this.name = "UploadOwnerError";
  }
}

export interface ProtectedPathRules {
  /** Everything at or below these paths is refused. */
  deniedTrees: string[];
  /** Direct children whose name contains ".sqlite" are refused (main service databases). */
  sqliteDirectories: string[];
  /** Below these roots, files whose name contains ".sqlite" are refused at any depth (account runtimes). */
  runtimeRoots: string[];
}

/** Refused by file name anywhere, before and after symbolic links are resolved. */
export const PROTECTED_FILE_NAMES: ReadonlySet<string> = new Set(["session-secret", "auth.json", ".credentials.json"]);
const PRIVATE_KEY_NAME = /^id_(?:rsa|ed25519|ecdsa|dsa)/;

function uniquePaths(values: Array<string | null | undefined>): string[] {
  const result = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    const resolved = path.resolve(value);
    result.add(resolved);
    // Compare against the real location too: the checked file path is a realpath.
    try { result.add(fs.realpathSync(resolved)); } catch { /* not present on this host */ }
  }
  return [...result];
}

function envPathList(name: string): string[] {
  return (process.env[name] ?? "").split(":").map((item) => item.trim()).filter((item) => path.isAbsolute(item));
}

/**
 * Protected locations of this deployment, derived from the service configuration:
 * <pool>/data/auth (member store, session secret), the credential staging area,
 * the shared provider-key/config directories, the service databases and each
 * account runtime's databases. CODEX_WEB_PROTECTED_PATHS (colon separated) adds trees.
 */
export function defaultProtectedPathRules(): ProtectedPathRules {
  const home = os.homedir();
  const dataDir = path.resolve(serverConfig.dataDir);
  // Production layout: <pool>/data/backend. Elsewhere only dataDir itself is known.
  const poolDataDir = path.basename(dataDir) === "backend" ? path.dirname(dataDir) : null;
  const poolFile = serverConfig.accountPoolFile ? path.resolve(serverConfig.accountPoolFile) : null;
  const poolRoot = poolFile ? path.dirname(poolFile) : poolDataDir ? path.dirname(poolDataDir) : null;
  const codexHome = process.env.CODEX_HOME?.trim();
  const codexHomeParent = codexHome && path.basename(path.dirname(path.resolve(codexHome))) === "account-pool"
    ? path.dirname(path.resolve(codexHome)) : null;
  return {
    deniedTrees: uniquePaths([
      poolDataDir && path.join(poolDataDir, "auth"),
      serverConfig.authUsersFile ? path.dirname(path.resolve(serverConfig.authUsersFile)) : path.join(dataDir, "auth-users.json"),
      path.join(dataDir, "device-authorizations"),
      poolRoot && path.join(poolRoot, "config"),
      poolFile,
      path.join(home, ".ssh"),
      path.join(home, "codex_zerotier_remote", "config"),
      "/proc", "/sys", "/dev",
      ...envPathList("CODEX_WEB_PROTECTED_PATHS")
    ]),
    sqliteDirectories: uniquePaths([dataDir, poolDataDir && path.join(poolDataDir, "reclaude")]),
    runtimeRoots: uniquePaths([path.join(home, "codex_zerotier_remote", "runtime", "account-pool"), codexHomeParent])
  };
}

let cachedRules: ProtectedPathRules | null = null;
function currentProtectedPathRules(): ProtectedPathRules {
  cachedRules ??= defaultProtectedPathRules();
  return cachedRules;
}

/** For tests and configuration reloads. */
export function resetProtectedPathRules(rules: ProtectedPathRules | null = null): void {
  cachedRules = rules;
}

/** Realpath of the deepest existing ancestor plus the remaining segments. */
function canonicalPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  const rest: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

function pathReason(filePath: string, rules: ProtectedPathRules): string | null {
  const base = path.basename(filePath);
  if (PROTECTED_FILE_NAMES.has(base)) return "credential-file";
  if (PRIVATE_KEY_NAME.test(base)) return "private-key";
  if (base.startsWith(".env")) return "environment-file";
  if (filePath.split(path.sep).includes(".ssh")) return "ssh-directory";
  if (rules.deniedTrees.some((tree) => isInsideRoot(filePath, tree))) return "protected-directory";
  if (base.includes(".sqlite")) {
    if (rules.sqliteDirectories.includes(path.dirname(filePath))) return "service-database";
    if (rules.runtimeRoots.some((root) => isInsideRoot(filePath, root))) return "runtime-database";
  }
  return null;
}

/**
 * Why a path must not be served, or null. Both the requested (lexical) path and
 * its realpath are checked, so a symbolic link or "../" cannot reach a protected
 * file under an innocent name, and a link named like a secret is refused too.
 */
export function protectedPathReason(filePath: string, rules: ProtectedPathRules = currentProtectedPathRules()): string | null {
  const lexical = path.resolve(filePath);
  return pathReason(lexical, rules) ?? pathReason(canonicalPath(lexical), rules);
}

export function assertNotProtectedPath(filePath: string, rules?: ProtectedPathRules): void {
  const reason = protectedPathReason(filePath, rules);
  if (reason) throw new ProtectedPathError(reason);
}

export function resolveProjectPath(
  inputPath: string,
  allowedRoot = serverConfig.projectRoot,
  options: { allowOutsideRoot?: boolean } = {}
): string {
  if (!inputPath || typeof inputPath !== "string") {
    throw new PathPolicyError("Project path is required.");
  }

  const resolved = path.resolve(inputPath);
  if (options.allowOutsideRoot) {
    return resolved;
  }

  const root = path.resolve(allowedRoot);
  const relative = path.relative(root, resolved);

  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    return resolved;
  }

  throw new PathPolicyError(`Project path must stay under ${root}.`);
}

export function ensureProjectDirectory(
  inputPath: string,
  options: { create?: boolean; allowedRoot?: string; allowOutsideRoot?: boolean } = {}
): string {
  const rootPath = resolveProjectPath(inputPath, options.allowedRoot, { allowOutsideRoot: options.allowOutsideRoot });

  if (!fs.existsSync(rootPath)) {
    if (!options.create) {
      throw new PathPolicyError("Project directory does not exist.");
    }
    fs.mkdirSync(rootPath, { recursive: true });
  }

  const stat = fs.statSync(rootPath);
  if (!stat.isDirectory()) {
    throw new PathPolicyError("Project path must be a directory.");
  }

  return rootPath;
}

export interface ProjectFilePath {
  filePath: string;
  relativePath: string;
  line: number | null;
}

function normalizeLegacyUploadRoot(root: string): string | null {
  if (!root || !path.isAbsolute(root)) {
    return null;
  }
  if (!fs.existsSync(root)) {
    return null;
  }
  try {
    return fs.realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

function isAllowedLegacyUploadPath(filePath: string, legacyRoots: string[] = []): boolean {
  const normalized = path.resolve(filePath);
  const normalizedRoots = legacyRoots
    .map(normalizeLegacyUploadRoot)
    .filter((value): value is string => Boolean(value));

  return normalizedRoots.some((root) => {
    const withSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    return normalized === root || normalized.startsWith(withSep);
  });
}

function isInsideRoot(filePath: string, rootPath: string): boolean {
  const relative = path.relative(rootPath, filePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeLegacyUploadRoots(legacyRoots: string[] = []): string[] {
  const normalized = legacyRoots
    .map(normalizeLegacyUploadRoot)
    .filter((value): value is string => Boolean(value));
  return Array.from(new Set(normalized));
}

function legacyPathCandidatesFromMissingPath(missingAbsolutePath: string, legacyRoots: string[]): string[] {
  const candidates = new Set<string>();
  const absoluteTarget = path.resolve(missingAbsolutePath);
  for (const root of legacyRoots) {
    const relative = path.relative(root, absoluteTarget);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      continue;
    }
    const parts = relative.split(path.sep).filter(Boolean);
    if (parts.length <= 1) {
      candidates.add(absoluteTarget);
      continue;
    }

    for (let start = 1; start < parts.length; start += 1) {
      const candidate = path.join(root, ...parts.slice(start));
      candidates.add(candidate);
    }
  }
  return Array.from(candidates);
}

function collectNamedFileCandidates(root: string, fileName: string, maxDepth = 6): string[] {
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  const visited = new Set<string>();
  const results: string[] = [];

  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    const normalizedDir = path.resolve(dir);
    if (visited.has(normalizedDir) || depth > maxDepth) {
      continue;
    }
    visited.add(normalizedDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(normalizedDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const child = path.join(normalizedDir, entry.name);
      if (entry.name === "." || entry.name === "..") {
        continue;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        stack.push({ dir: child, depth: depth + 1 });
        continue;
      }
      if (entry.isFile() && entry.name === fileName) {
        results.push(child);
      }
    }
  }

  return results;
}

const legacyFileResolveCache = new Map<string, string | null>();
function cacheKeyForLegacyFile(
  missingAbsolutePath: string,
  legacyRoots: string[]
): string {
  const normalizedMissing = path.resolve(missingAbsolutePath);
  return `${normalizedMissing}::${legacyRoots.join("|")}`;
}

function resolveByLegacyUploadRoots(
  missingAbsolutePath: string,
  legacyRoots: string[] = [],
  requiredOwner?: string
): string | null {
  const normalizedLegacyRoots = normalizeLegacyUploadRoots(normalizeLegacyUploadRoots(legacyRoots).flatMap((root) => {
    const relative = path.relative(root, path.resolve(missingAbsolutePath));
    if (relative.startsWith("..") || path.isAbsolute(relative)) return [];
    const [owner, ...rest] = relative.split(path.sep).filter(Boolean);
    // Uploads are stored as root/user/timestamp/file. Recovery may search one
    // owner's old folders, but must never substitute another user's file, and a
    // restricted requester may only recover from their own folder.
    if (requiredOwner !== undefined && owner !== requiredOwner) return [];
    return owner && rest.length >= 2 ? [path.join(root, owner)] : [];
  }));
  if (!normalizedLegacyRoots.length) {
    return null;
  }

  const cacheKey = cacheKeyForLegacyFile(missingAbsolutePath, normalizedLegacyRoots);
  const cached = legacyFileResolveCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const basename = path.basename(missingAbsolutePath);
  const migratedCandidates = legacyPathCandidatesFromMissingPath(missingAbsolutePath, normalizedLegacyRoots).map((candidate) => path.resolve(candidate));
  for (const candidate of migratedCandidates) {
    if (fs.existsSync(candidate)) {
      legacyFileResolveCache.set(cacheKey, candidate);
      return candidate;
    }
  }

  for (const root of normalizedLegacyRoots) {
    const candidate = path.join(root, basename);
    if (fs.existsSync(candidate)) {
      legacyFileResolveCache.set(cacheKey, candidate);
      return candidate;
    }
  }

  const candidateSets = normalizedLegacyRoots.flatMap((root) =>
    collectNamedFileCandidates(root, basename).map((candidate) => ({
      candidate,
      stat: fs.statSync(candidate)
    }))
  );

  const best = candidateSets
    .sort((left, right) => right.stat.mtimeMs - left.stat.mtimeMs)[0];
  const resolved = best?.candidate ?? null;
  legacyFileResolveCache.set(cacheKey, resolved);
  return resolved;
}

/**
 * Upload folders are root/<user>/<timestamp>/<file>. A restricted requester may
 * open files only in their own folder (plus explicitly shared legacy folders).
 */
export interface UploadOwnerRestriction {
  owner: string;
  roots: string[];
  sharedFolders?: readonly string[];
}

export function assertUploadOwner(filePath: string, restriction: UploadOwnerRestriction): void {
  const real = canonicalPath(filePath);
  for (const root of normalizeLegacyUploadRoots(restriction.roots)) {
    if (!isInsideRoot(real, root)) continue;
    const [folder] = path.relative(root, real).split(path.sep).filter(Boolean);
    if (!folder || (folder !== restriction.owner && !(restriction.sharedFolders ?? []).includes(folder))) {
      throw new UploadOwnerError();
    }
  }
}

function decodeLocalFileInput(inputPath: string): { target: string; line: number | null } {
  let target = inputPath.trim();
  let line: number | null = null;

  const hashLine = target.match(/#L(\d+)(?:-L?\d+)?$/i);
  if (hashLine) {
    line = Number(hashLine[1]);
    target = target.slice(0, -hashLine[0].length);
  }

  if (/^file:\/\//i.test(target)) {
    target = fileURLToPath(target);
  } else if (/^https?:\/\//i.test(target)) {
    const parsed = new URL(target);
    target = safeDecodeURIComponent(parsed.pathname);
  } else {
    target = safeDecodeURIComponent(target);
  }

  const colonLine = target.match(/:(\d+)$/);
  if (colonLine && !fs.existsSync(target)) {
    line ??= Number(colonLine[1]);
    target = target.slice(0, -colonLine[0].length);
  }

  return { target, line };
}

export function resolveProjectFilePath(
  projectRoot: string,
  inputPath: string,
  options: {
    mustExist?: boolean;
    allowedRoot?: string;
    allowOutsideRoot?: boolean;
    allowLegacyUploadRoots?: string[];
    /** Omit for administrators; members only reach their own upload folder. */
    uploadOwner?: UploadOwnerRestriction;
    /**
     * "create" resolves a new server-chosen upload target; every other use reads
     * or sends an existing file and is subject to the protected-path rules.
     */
    purpose?: "read" | "create";
    protectedRules?: ProtectedPathRules;
  } = {}
): ProjectFilePath {
  const mustExist = options.mustExist ?? true;
  const rootPath = fs.realpathSync(
    ensureProjectDirectory(projectRoot, { allowedRoot: options.allowedRoot, allowOutsideRoot: options.allowOutsideRoot })
  );
  const { target, line } = decodeLocalFileInput(inputPath);
  if (!target) {
    throw new PathPolicyError("File path is required.");
  }

  let candidate = path.isAbsolute(target) ? path.resolve(target) : path.resolve(rootPath, target);
  const reading = options.purpose !== "create";
  // Refuse before any existence probe or legacy search, so the answer does not
  // depend on whether a protected file exists.
  if (reading) assertNotProtectedPath(candidate, options.protectedRules);
  if (mustExist && !fs.existsSync(candidate)) {
    const fallback = resolveByLegacyUploadRoots(candidate, options.allowLegacyUploadRoots, options.uploadOwner?.owner);
    if (!fallback) {
      throw new PathPolicyError("File does not exist.");
    }
    candidate = fallback;
  }

  const filePath = fs.existsSync(candidate) ? fs.realpathSync(candidate) : candidate;
  // Independent of allowOutsideRoot: checked on the realpath, so neither "../"
  // nor a symbolic link (inside or outside the project) can reach these files.
  if (reading) assertNotProtectedPath(filePath, options.protectedRules);
  if (options.uploadOwner) assertUploadOwner(filePath, options.uploadOwner);
  const insideRoot = isInsideRoot(filePath, rootPath);
  const isLegacyUploadPath = isAllowedLegacyUploadPath(filePath, options.allowLegacyUploadRoots);
  if (!insideRoot && !options.allowOutsideRoot && !isLegacyUploadPath) {
    throw new PathPolicyError("File path must stay inside the selected project.");
  }

  return {
    filePath,
    relativePath: insideRoot ? path.relative(rootPath, filePath) : filePath,
    line
  };
}
