import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_SELF_PLUGIN_ID = "paseo-fleet-sync";
export const DEFAULT_REPO_REL_PATH = path.join(".config", "paseo", "sync-config");
export const DEFAULT_REPO_URL = "";
export const DEFAULT_AGENT_PROFILES_REPO_PATH = "settings/agent-profiles.json";
export const SNAPSHOT_SCHEMA_VERSION = 2;

/**
 * @param {string} [msg]
 */
function logInfo(msg) {
  console.log(`[paseo-fleet-sync] ${msg}`);
}

/**
 * Build an enriched PATH so GUI/systemd daemons can still find paseo, git, node, npm.
 * @param {string} homeDir
 */
export function buildEnrichedEnv(homeDir = os.homedir()) {
  const extraPaths = [
    "/Applications/Paseo.app/Contents/Resources/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(homeDir, ".local", "bin"),
    path.join(homeDir, ".nvm", "current", "bin"),
    path.dirname(process.execPath),
  ];

  // Include active nvm node version bins if present.
  const nvmVersionsDir = path.join(homeDir, ".nvm", "versions", "node");
  if (fs.existsSync(nvmVersionsDir)) {
    try {
      const versions = fs
        .readdirSync(nvmVersionsDir)
        .filter((d) => d.startsWith("v"))
        .sort()
        .reverse();
      for (const ver of versions.slice(0, 3)) {
        extraPaths.push(path.join(nvmVersionsDir, ver, "bin"));
      }
    } catch {
      // Ignore unreadable nvm directory.
    }
  }

  const currentPath = process.env.PATH || "";
  const seen = new Set();
  const merged = [];
  for (const p of [...currentPath.split(path.delimiter), ...extraPaths]) {
    if (p && !seen.has(p)) {
      seen.add(p);
      merged.push(p);
    }
  }
  return {
    ...process.env,
    PATH: merged.join(path.delimiter),
  };
}

/**
 * @param {string} bin
 * @param {string[]} args
 * @param {{ cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }} [opts]
 */
export async function runCmd(bin, args, opts = {}) {
  const timeout = opts.timeoutMs ?? 120_000;
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd: opts.cwd,
      env: opts.env,
      timeout,
      maxBuffer: 10 * 1024 * 1024,
    });
    return {
      ok: true,
      stdout: String(stdout ?? ""),
      stderr: String(stderr ?? ""),
    };
  } catch (err) {
    const e = /** @type {any} */ (err);
    const stderr = String(e?.stderr ?? "").trim();
    const stdout = String(e?.stdout ?? "").trim();
    const detail = stderr || stdout || e?.message || String(err);
    const wrapped = new Error(`Command failed: ${bin} ${args.join(" ")}\n${detail}`);
    /** @type {any} */ (wrapped).stdout = stdout;
    /** @type {any} */ (wrapped).stderr = stderr;
    /** @type {any} */ (wrapped).exitCode = e?.code;
    throw wrapped;
  }
}

/**
 * @param {string} homeDir
 * @param {string} [overrideCliPath]
 * @param {NodeJS.ProcessEnv} [env]
 */
export async function resolvePaseoCli(homeDir, overrideCliPath, env) {
  const trimmed = (overrideCliPath || "").trim();
  if (trimmed) {
    const expanded = expandHome(trimmed, homeDir);
    if (!fs.existsSync(expanded)) {
      throw new Error(`Configured Paseo CLI path does not exist: ${expanded}`);
    }
    return expanded;
  }

  const candidates = [
    path.join(path.dirname(process.execPath), "paseo"),
    "/Applications/Paseo.app/Contents/Resources/bin/paseo",
    "/opt/homebrew/bin/paseo",
    "/usr/local/bin/paseo",
    path.join(homeDir, ".local", "bin", "paseo"),
  ];

  // Try PATH lookup first via `which paseo` (POSIX) or `where paseo` (Windows).
  try {
    const lookupBin = process.platform === "win32" ? "where" : "which";
    const res = await runCmd(lookupBin, ["paseo"], { env, timeoutMs: 5000 });
    const first = res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (first && fs.existsSync(first)) {
      return first;
    }
  } catch {
    // Fall through to well-known paths.
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "Cannot find `paseo` CLI in PATH or standard locations. Set the absolute path in Fleet Sync settings.",
  );
}

/**
 * @param {string} rawPath
 * @param {string} homeDir
 */
export function expandHome(rawPath, homeDir = os.homedir()) {
  if (!rawPath) return rawPath;
  let result = rawPath.replaceAll("{{HOME}}", homeDir);
  if (result === "~") return homeDir;
  if (result.startsWith("~/") || result.startsWith("~\\")) {
    result = path.join(homeDir, result.slice(2));
  }
  return result;
}

/**
 * @param {string} raw
 */
export function normalizeVersion(raw) {
  return String(raw || "")
    .trim()
    .split(/\r?\n/)[0]
    .trim()
    .replace(/^v/i, "");
}

/**
 * Recursively sort object keys for deterministic JSON serialization and comparison.
 * @param {unknown} value
 * @returns {unknown}
 */
export function sortJsonDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortJsonDeep);
  }
  if (value !== null && typeof value === "object") {
    const sorted = /** @type {Record<string, unknown>} */ ({});
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortJsonDeep(/** @type {Record<string, unknown>} */ (value)[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * @param {string} content
 * @param {string} filePath
 */
export function canonicalizeContent(content, filePath) {
  if (filePath.endsWith(".json") || filePath.endsWith(".json.tmpl")) {
    try {
      const parsed = JSON.parse(content);
      return JSON.stringify(sortJsonDeep(parsed), null, 2) + "\n";
    } catch {
      return content.replace(/\r\n/g, "\n");
    }
  }
  return content.replace(/\r\n/g, "\n");
}

/**
 * @param {string} targetPath
 * @param {string} content
 */
/**
 * @param {string} targetPath
 * @param {string} content
 * @param {{ mode?: number }} [opts]
 */
export function writeFileAtomic(targetPath, content, opts = {}) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  let fileMode = typeof opts.mode === "number" ? opts.mode : null;
  if (fileMode === null && fs.existsSync(targetPath)) {
    try {
      fileMode = fs.statSync(targetPath).mode & 0o777;
    } catch {
      fileMode = null;
    }
  }
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, fileMode !== null ? { encoding: "utf8", mode: fileMode } : "utf8");
  if (fileMode !== null) {
    try {
      fs.chmodSync(tmpPath, fileMode);
    } catch {
      // Ignore chmod errors on platforms/filesystems that do not support POSIX modes.
    }
  }
  fs.renameSync(tmpPath, targetPath);
}

/**
 * @param {string} dir
 * @param {string} [baseDir]
 * @returns {string[]}
 */
export function walkFilesRel(dir, baseDir = dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFilesRel(full, baseDir));
    } else if (entry.isFile()) {
      results.push(path.relative(baseDir, full).split(path.sep).join("/"));
    }
  }
  return results.sort();
}

/**
 * @param {object} [opts]
 * @param {string} [opts.repoPath]
 * @param {string} [opts.repoUrl]
 * @param {string} [opts.cliPath]
 * @param {string} [opts.homeDir]
 * @param {string} [opts.paseoHome]
 * @param {string} [opts.stateDir]
 * @param {boolean} [opts.syncPluginRevisions]
 */
export function resolveRuntimeOptions(opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const paseoHome = opts.paseoHome || process.env.PASEO_HOME || path.join(homeDir, ".paseo");
  const repoPath = opts.repoPath?.trim()
    ? path.resolve(expandHome(opts.repoPath.trim(), homeDir))
    : path.join(homeDir, DEFAULT_REPO_REL_PATH);
  const repoUrl = (opts.repoUrl || "").trim() || DEFAULT_REPO_URL;
  const cliPath = (opts.cliPath || "").trim();
  const stateDir =
    opts.stateDir ||
    process.env.PASEO_SYNC_STATE ||
    path.join(homeDir, ".local", "state", "paseo-fleet-sync");
  const syncPluginRevisions = opts.syncPluginRevisions !== false;
  const syncAgentProfiles = opts.syncAgentProfiles !== false;
  return {
    homeDir,
    paseoHome,
    repoPath,
    repoUrl,
    cliPath,
    stateDir,
    syncPluginRevisions,
    syncAgentProfiles,
  };
}

/**
 * @param {string} paseoHome
 */
function readPluginsEnabled(paseoHome) {
  const configPath = path.join(paseoHome, "config.json");
  if (!fs.existsSync(configPath)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return data.pluginsEnabled === true;
  } catch {
    return false;
  }
}

/**
 * @param {string} cliPath
 * @param {NodeJS.ProcessEnv} env
 * @param {string} homeDir
 * @param {string} defaultPaseoHome
 */
async function checkHostHealth(cliPath, env, homeDir, defaultPaseoHome) {
  const base = {
    hostname: os.hostname(),
    homeDir,
    paseoHome: defaultPaseoHome,
    cliPath: null,
    cliVersion: null,
    daemonVersion: null,
    versionMismatch: false,
    pluginsEnabled: readPluginsEnabled(defaultPaseoHome),
    error: null,
  };

  let resolvedCli;
  try {
    resolvedCli = await resolvePaseoCli(homeDir, cliPath, env);
    base.cliPath = resolvedCli;
  } catch (err) {
    base.error = err instanceof Error ? err.message : String(err);
    return base;
  }

  try {
    const verRes = await runCmd(resolvedCli, ["--version"], { env, timeoutMs: 10_000 });
    base.cliVersion = normalizeVersion(verRes.stdout);
  } catch (err) {
    base.error = `Failed to read paseo CLI version: ${err instanceof Error ? err.message : String(err)}`;
    return base;
  }

  try {
    const statusRes = await runCmd(resolvedCli, ["daemon", "status", "--json"], {
      env,
      timeoutMs: 15_000,
    });
    const parsed = JSON.parse(statusRes.stdout);
    if (parsed.home) {
      base.paseoHome = parsed.home;
      base.pluginsEnabled = readPluginsEnabled(parsed.home);
    }
    if (parsed.hostname) {
      base.hostname = parsed.hostname;
    }
    base.daemonVersion = parsed.daemonVersion ? normalizeVersion(parsed.daemonVersion) : null;
  } catch (err) {
    base.error = `Failed to query paseo daemon status: ${err instanceof Error ? err.message : String(err)}`;
    return base;
  }

  if (base.cliVersion && base.daemonVersion && base.cliVersion !== base.daemonVersion) {
    base.versionMismatch = true;
  }

  return base;
}

/**
 * @param {string} repoPath
 * @param {string} repoUrl
 * @param {NodeJS.ProcessEnv} env
 * @param {boolean} doFetch
 */
async function inspectRepo(repoPath, repoUrl, env, doFetch) {
  const status = {
    repoPath,
    repoUrl,
    exists: fs.existsSync(repoPath),
    isGitRepo: false,
    branch: null,
    headCommit: null,
    remoteUrl: null,
    dirty: false,
    dirtyFiles: [],
    ahead: 0,
    behind: 0,
    hasManifest: false,
    manifestUpdatedAt: null,
    manifestUpdatedBy: null,
  };

  if (!status.exists) return status;

  const gitDir = path.join(repoPath, ".git");
  if (!fs.existsSync(gitDir)) return status;
  status.isGitRepo = true;

  if (doFetch) {
    try {
      await runCmd("git", ["-C", repoPath, "fetch", "--prune", "origin"], {
        env,
        timeoutMs: 30_000,
      });
    } catch (err) {
      logInfo(`git fetch warning: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  try {
    const branchRes = await runCmd("git", ["-C", repoPath, "rev-parse", "--abbrev-ref", "HEAD"], {
      env,
      timeoutMs: 10_000,
    });
    status.branch = branchRes.stdout.trim() || null;
  } catch {
    status.branch = null;
  }

  try {
    const headRes = await runCmd("git", ["-C", repoPath, "rev-parse", "--short", "HEAD"], {
      env,
      timeoutMs: 10_000,
    });
    status.headCommit = headRes.stdout.trim() || null;
  } catch {
    status.headCommit = null;
  }

  try {
    const remoteRes = await runCmd("git", ["-C", repoPath, "remote", "get-url", "origin"], {
      env,
      timeoutMs: 10_000,
    });
    status.remoteUrl = remoteRes.stdout.trim() || null;
  } catch {
    status.remoteUrl = null;
  }

  try {
    const porcelainRes = await runCmd("git", ["-C", repoPath, "status", "--porcelain"], {
      env,
      timeoutMs: 10_000,
    });
    const files = porcelainRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean);
    status.dirty = files.length > 0;
    status.dirtyFiles = files;
  } catch {
    // Keep defaults.
  }

  try {
    const abRes = await runCmd(
      "git",
      ["-C", repoPath, "rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
      { env, timeoutMs: 10_000 },
    );
    const [aheadStr, behindStr] = abRes.stdout.trim().split(/\s+/);
    status.ahead = Number.parseInt(aheadStr || "0", 10) || 0;
    status.behind = Number.parseInt(behindStr || "0", 10) || 0;
  } catch {
    // Upstream may not exist yet.
  }

  const manifestFile = path.join(repoPath, "manifest.json");
  if (fs.existsSync(manifestFile)) {
    status.hasManifest = true;
    try {
      const m = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
      status.manifestUpdatedAt = typeof m.updatedAt === "string" ? m.updatedAt : null;
      status.manifestUpdatedBy = typeof m.updatedBy === "string" ? m.updatedBy : null;
    } catch {
      // Malformed manifest will be surfaced in readManifest.
    }
  }

  return status;
}

/**
 * @param {string} repoPath
 */
export function readManifest(repoPath) {
  const manifestPath = path.join(repoPath, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Manifest file not found: ${manifestPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!raw || typeof raw !== "object" || raw.schemaVersion !== 1) {
    throw new Error(`Unsupported or invalid manifest.json in ${repoPath}`);
  }
  return raw;
}

/**
 * @param {string} cliPath
 * @param {NodeJS.ProcessEnv} env
 */
async function listInstalledPlugins(cliPath, env) {
  const res = await runCmd(cliPath, ["plugin", "ls", "--json"], { env, timeoutMs: 20_000 });
  const list = JSON.parse(res.stdout);
  if (!Array.isArray(list)) {
    throw new Error("Unexpected output from `paseo plugin ls --json`");
  }
  return list;
}

/**
 * Extract installed revision string from a `paseo plugin ls --json` entry.
 * @param {any} plugin
 */
function getInstalledRevision(plugin) {
  const rev = plugin?.installation?.currentRevision ?? plugin?.commit ?? null;
  return typeof rev === "string" && rev.trim() ? rev.trim() : null;
}

/**
 * Shorten a git commit hash for display while preserving semver strings.
 * @param {string | null | undefined} rev
 */
function shortRev(rev) {
  if (!rev) return "?";
  return /^[0-9a-f]{12,}$/i.test(rev) ? rev.slice(0, 8) : rev;
}

/**
 * Resolve a relative path strictly inside repoPath, rejecting absolute paths,
 * `..` traversal, and symlink escapes outside the repository root.
 * @param {string} repoPath
 * @param {string} relPath
 */
export function resolveRepoContainedPath(repoPath, relPath) {
  const cleaned = String(relPath || "").trim();
  if (!cleaned) {
    throw new Error("Repository relative path cannot be empty");
  }
  if (path.isAbsolute(cleaned) || /^[A-Za-z]:[\\/]/.test(cleaned)) {
    throw new Error(`Invalid repository path (must be relative): ${cleaned}`);
  }
  const normalized = path.posix.normalize(cleaned.replaceAll("\\", "/"));
  if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new Error(`Invalid repository path (escapes repo root): ${cleaned}`);
  }

  const resolvedRepo = fs.existsSync(repoPath)
    ? fs.realpathSync(repoPath)
    : path.resolve(repoPath);
  const candidate = path.resolve(resolvedRepo, normalized);
  const relFromRepo = path.relative(resolvedRepo, candidate);
  if (!relFromRepo || relFromRepo === ".." || relFromRepo.startsWith(`..${path.sep}`) || path.isAbsolute(relFromRepo)) {
    throw new Error(`Repository path escapes root: ${cleaned}`);
  }

  // Verify the deepest existing ancestor does not traverse through a symlink outside repoPath.
  let probe = candidate;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const realProbe = fs.realpathSync(probe);
    const probeRel = path.relative(resolvedRepo, realProbe);
    if (probeRel === ".." || probeRel.startsWith(`..${path.sep}`) || path.isAbsolute(probeRel)) {
      throw new Error(`Repository path traverses symlink outside root: ${cleaned}`);
    }
  }

  return candidate;
}

/**
 * Resolve selective agentProfiles sync configuration from manifest.json.
 * @param {any} manifest
 */
export function resolveAgentProfilesSpec(manifest) {
  const raw = manifest?.settings?.agentProfiles;
  const enabled = raw?.enabled !== false;
  const repoPath =
    typeof raw?.repoPath === "string" && raw.repoPath.trim()
      ? raw.repoPath.trim()
      : DEFAULT_AGENT_PROFILES_REPO_PATH;
  const mergeMode = raw?.mergeMode === "replace" ? "replace" : "merge-by-name";
  const excludeNames = Array.isArray(raw?.excludeNames)
    ? raw.excludeNames.map((n) => String(n).trim()).filter(Boolean)
    : [];
  return { enabled, repoPath, mergeMode, excludeNames };
}

/**
 * Normalize a Paseo agent profile for deterministic cross-host comparison & export.
 * Drops null/undefined/empty optional fields and sorts keys recursively.
 * @param {any} raw
 * @param {{ includeId?: boolean }} [opts]
 * @returns {Record<string, any> | null}
 */
export function normalizeAgentProfile(raw, opts = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  if (!name || !provider) return null;

  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    if (key === "id") continue;
    if (val === undefined || val === null) continue;
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!trimmed) continue;
      out[key] = trimmed;
      continue;
    }
    if (typeof val === "object" && !Array.isArray(val) && Object.keys(val).length === 0) {
      continue;
    }
    out[key] = val;
  }
  out.name = name;
  out.provider = provider;

  if (opts.includeId && typeof raw.id === "string" && raw.id.trim()) {
    out.id = raw.id.trim();
  }
  return /** @type {Record<string, any>} */ (sortJsonDeep(out));
}

/**
 * Generate a deterministic fallback profile ID when an imported profile has no ID.
 * @param {string} name
 */
function generateDeterministicProfileId(name) {
  const hash = createHash("sha256").update(name.trim().toLowerCase(), "utf8").digest("hex").slice(0, 12);
  return `agent_profile_sync_${hash}`;
}

/**
 * Read and strictly validate $PASEO_HOME/config.json.
 * Rejects malformed JSON, non-object root/daemon, or non-array daemon.agentProfiles.
 * @param {string} paseoHome
 * @param {{ requireExists?: boolean }} [opts]
 * @returns {{ cfgPath: string; exists: boolean; cfg: Record<string, any> | null; agentProfiles: any[] }}
 */
export function readPaseoConfigStrict(paseoHome, opts = {}) {
  const cfgPath = path.join(paseoHome, "config.json");
  if (!fs.existsSync(cfgPath)) {
    if (opts.requireExists) {
      throw new Error(`Paseo config.json not found at ${cfgPath}`);
    }
    return { cfgPath, exists: false, cfg: null, agentProfiles: [] };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  } catch (err) {
    throw new Error(
      `Failed to parse Paseo config.json at ${cfgPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid Paseo config.json at ${cfgPath}: root must be a JSON object`);
  }
  if (
    parsed.daemon !== undefined &&
    (parsed.daemon === null || typeof parsed.daemon !== "object" || Array.isArray(parsed.daemon))
  ) {
    throw new Error(`Invalid Paseo config.json at ${cfgPath}: daemon must be a JSON object`);
  }
  const rawProfiles = parsed.daemon?.agentProfiles;
  if (rawProfiles !== undefined && !Array.isArray(rawProfiles)) {
    throw new Error(
      `Invalid Paseo config.json at ${cfgPath}: daemon.agentProfiles must be an array`,
    );
  }
  return {
    cfgPath,
    exists: true,
    cfg: parsed,
    agentProfiles: Array.isArray(rawProfiles) ? rawProfiles : [],
  };
}

/**
 * Read daemon.agentProfiles from local $PASEO_HOME/config.json with strict validation.
 * @param {string} paseoHome
 * @param {{ requireExists?: boolean }} [opts]
 * @returns {any[]}
 */
export function readLocalAgentProfiles(paseoHome, opts = {}) {
  return readPaseoConfigStrict(paseoHome, opts).agentProfiles;
}

/**
 * Read synced agent profiles from the config repository (null if file does not exist yet).
 * @param {string} repoPath
 * @param {{ repoPath: string }} spec
 * @returns {Record<string, any>[] | null}
 */
export function readRepoAgentProfiles(repoPath, spec) {
  const filePath = resolveRepoContainedPath(repoPath, spec.repoPath);
  if (!fs.existsSync(filePath)) return null;
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.profiles) ? parsed.profiles : [];
  return list
    .map((p) => normalizeAgentProfile(p, { includeId: true }))
    .filter((p) => p !== null);
}

/**
 * Return sorted list of fields that differ between two normalized (ID-stripped) agent profiles.
 * @param {Record<string, any>} localNorm
 * @param {Record<string, any>} repoNorm
 * @returns {string[]}
 */
function diffAgentProfileFields(localNorm, repoNorm) {
  const keys = new Set([...Object.keys(localNorm), ...Object.keys(repoNorm)]);
  keys.delete("id");
  const changed = [];
  for (const key of [...keys].sort()) {
    if (JSON.stringify(localNorm[key] ?? null) !== JSON.stringify(repoNorm[key] ?? null)) {
      changed.push(key);
    }
  }
  return changed;
}

/**
 * Find an existing non-excluded local profile matching a repo profile
 * (case-insensitive name first, then exact ID fallback).
 * @param {any[]} localProfiles
 * @param {Record<string, any>} repoProfile
 * @param {Set<string>} excludedLower
 */
function findMatchingLocalProfileIndex(localProfiles, repoProfile, excludedLower = new Set()) {
  const repoId = typeof repoProfile.id === "string" ? repoProfile.id.trim() : "";
  const repoNameLower = String(repoProfile.name || "").trim().toLowerCase();
  const isExcludedEntry = (entry) => {
    const localName = typeof entry?.name === "string" ? entry.name.trim().toLowerCase() : "";
    return Boolean(localName && excludedLower.has(localName));
  };

  if (repoNameLower) {
    const byName = localProfiles.findIndex(
      (p) =>
        !isExcludedEntry(p) &&
        typeof p?.name === "string" &&
        p.name.trim().toLowerCase() === repoNameLower,
    );
    if (byName >= 0) return byName;
  }
  if (repoId) {
    return localProfiles.findIndex(
      (p) => !isExcludedEntry(p) && typeof p?.id === "string" && p.id.trim() === repoId,
    );
  }
  return -1;
}

/**
 * Merge repository agent profiles into a host's local daemon.agentProfiles array.
 * Preserves existing local profile IDs, excluded local profiles, and (in merge-by-name mode) local-only profiles.
 * @param {any[]} localRawProfiles
 * @param {Record<string, any>[]} repoProfiles
 * @param {{ mergeMode: string; excludeNames: string[] }} spec
 */
export function mergeAgentProfiles(localRawProfiles, repoProfiles, spec) {
  const excludedLower = new Set((spec.excludeNames ?? []).map((n) => n.toLowerCase()));
  const nextProfiles = localRawProfiles.map((p) =>
    p && typeof p === "object" ? { ...p } : p,
  );
  const touchedIndices = new Set();
  let changedCount = 0;

  for (const repoProfile of repoProfiles) {
    const repoNorm = normalizeAgentProfile(repoProfile, { includeId: false });
    if (!repoNorm) continue;
    const nameLower = String(repoNorm.name).toLowerCase();
    if (excludedLower.has(nameLower)) continue;

    const idx = findMatchingLocalProfileIndex(nextProfiles, repoProfile, excludedLower);
    if (idx >= 0) {
      touchedIndices.add(idx);
      const existing = nextProfiles[idx];
      const localNorm = normalizeAgentProfile(existing, { includeId: false });
      if (!localNorm || JSON.stringify(localNorm) !== JSON.stringify(repoNorm)) {
        const preservedId =
          typeof existing?.id === "string" && existing.id.trim()
            ? existing.id.trim()
            : typeof repoProfile.id === "string" && repoProfile.id.trim()
              ? repoProfile.id.trim()
              : generateDeterministicProfileId(repoNorm.name);
        nextProfiles[idx] = { id: preservedId, ...repoNorm };
        changedCount += 1;
      }
    } else {
      const assignedId =
        typeof repoProfile.id === "string" && repoProfile.id.trim()
          ? repoProfile.id.trim()
          : generateDeterministicProfileId(repoNorm.name);
      touchedIndices.add(nextProfiles.length);
      nextProfiles.push({ id: assignedId, ...repoNorm });
      changedCount += 1;
    }
  }

  if (spec.mergeMode === "replace") {
    const filtered = nextProfiles.filter((p, idx) => {
      if (touchedIndices.has(idx)) return true;
      const nameLower = typeof p?.name === "string" ? p.name.trim().toLowerCase() : "";
      return nameLower ? excludedLower.has(nameLower) : false;
    });
    if (filtered.length !== nextProfiles.length) {
      changedCount += nextProfiles.length - filtered.length;
    }
    return { nextProfiles: filtered, changedCount };
  }

  return { nextProfiles, changedCount };
}

/**
 * Build deterministic settings/agent-profiles.json payload from local profiles,
 * reusing existing repository IDs for matching profile names to prevent cross-host ID churn.
 * Keeps the first occurrence when duplicate case-insensitive names exist (matching import order).
 * @param {any[]} localRawProfiles
 * @param {Record<string, any>[] | null} existingRepoProfiles
 * @param {{ excludeNames: string[] }} spec
 */
export function buildExportedAgentProfilesPayload(localRawProfiles, existingRepoProfiles, spec) {
  const excludedLower = new Set((spec.excludeNames ?? []).map((n) => n.toLowerCase()));
  const repoIdByNameLower = new Map();
  for (const rp of existingRepoProfiles ?? []) {
    const nameLower = typeof rp?.name === "string" ? rp.name.trim().toLowerCase() : "";
    const id = typeof rp?.id === "string" ? rp.id.trim() : "";
    if (nameLower && id && !repoIdByNameLower.has(nameLower)) {
      repoIdByNameLower.set(nameLower, id);
    }
  }

  /** @type {Map<string, Record<string, any>>} */
  const byNameLower = new Map();
  for (const raw of localRawProfiles) {
    const norm = normalizeAgentProfile(raw, { includeId: true });
    if (!norm) continue;
    const nameLower = String(norm.name).toLowerCase();
    if (excludedLower.has(nameLower)) continue;
    if (byNameLower.has(nameLower)) {
      logInfo(`Skipping duplicate agentProfile name "${norm.name}" during export (keeping first entry)`);
      continue;
    }
    const stableId =
      repoIdByNameLower.get(nameLower) ||
      (typeof norm.id === "string" && norm.id.trim()
        ? norm.id.trim()
        : generateDeterministicProfileId(norm.name));
    byNameLower.set(nameLower, /** @type {Record<string, any>} */ (sortJsonDeep({ ...norm, id: stableId })));
  }

  const profiles = [...byNameLower.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, profile]) => profile);

  return {
    version: 1,
    profiles,
  };
}

/**
 * Return `dev:ino` identity for an existing path (following symlinks to the target file),
 * or `null` if the path cannot be stat'd. Used to prevent case-only rename deletion
 * on case-insensitive filesystems (e.g. macOS APFS).
 * @param {string} filePath
 * @returns {string | null}
 */
function getFileInodeKey(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

/**
 * Verify that `candidatePath` is a real non-symlink file strictly inside `rootDir`
 * with no symlink traversal escaping `rootDir`.
 * @param {string} rootDir
 * @param {string} candidatePath
 * @returns {boolean}
 */
function isRealFileStrictlyInside(rootDir, candidatePath) {
  try {
    if (!fs.existsSync(rootDir) || !fs.existsSync(candidatePath)) return false;
    const lst = fs.lstatSync(candidatePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
    const realRoot = fs.realpathSync(rootDir);
    const realTarget = fs.realpathSync(candidatePath);
    const rel = path.relative(realRoot, realTarget);
    return Boolean(rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

/**
 * Verify that `localPluginSettingsRoot/<pluginId>` is a real non-symlink directory
 * strictly contained inside `localPluginSettingsRoot`.
 * Used consistently across diffing, snapshotting, and exporting so a symlinked
 * plugin-settings directory can neither be deleted outside bounds nor exfiltrated.
 * @param {string} localPluginSettingsRoot
 * @param {string} pluginId
 * @returns {boolean}
 */
function isSafeLocalPluginSettingsDir(localPluginSettingsRoot, pluginId) {
  if (!pluginId || pluginId.includes("/") || pluginId.includes("\\") || pluginId === "." || pluginId === "..") {
    return false;
  }
  const localDir = path.join(localPluginSettingsRoot, pluginId);
  if (!fs.existsSync(localDir)) return false;
  try {
    const lst = fs.lstatSync(localDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
    const realRoot = fs.realpathSync(localPluginSettingsRoot);
    const realDir = fs.realpathSync(localDir);
    const rel = path.relative(realRoot, realDir);
    return Boolean(rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

/**
 * List all non-excluded repo-relative plugin-settings paths (`<pluginId>/<rel>`)
 * currently present in `repoPath/settings/plugin-settings` for enabled plugins in `manifest`.
 * Stored in `baseline.trackedPluginSettings` so remote deletions remain detectable even
 * across shallow clones or rewritten Git history.
 * @param {string} repoPath
 * @param {any} manifest
 * @returns {string[]}
 */
function listRepoTrackedPluginSettings(repoPath, manifest) {
  const selfId = manifest.selfPluginId || DEFAULT_SELF_PLUGIN_ID;
  const enabledList = Array.isArray(manifest.plugins?.enabled) ? manifest.plugins.enabled : [];
  const enabledIdSet = new Set(enabledList.map((p) => p?.id).filter((id) => id && id !== selfId));
  const excludePlugins = new Set([
    selfId,
    ...(manifest.settings?.pluginSettings?.excludePlugins ?? []),
  ]);
  const excludeFiles = new Set(manifest.settings?.pluginSettings?.excludeFiles ?? []);
  const repoPluginSettingsRoot = path.join(repoPath, "settings", "plugin-settings");
  const tracked = [];
  for (const rel of walkFilesRel(repoPluginSettingsRoot)) {
    const [pluginId, ...restParts] = rel.split("/");
    if (!pluginId || restParts.length === 0) continue;
    if (excludePlugins.has(pluginId)) continue;
    if (excludeFiles.has(rel)) continue;
    if (!enabledIdSet.has(pluginId)) continue;
    tracked.push(rel);
  }
  return tracked.sort();
}

/**
 * Return repo-relative plugin-settings paths (`<pluginId>/<rel>`) that were deleted
 * between `fromCommit` and `toCommit` in the config repository.
 * Uses `--no-renames` so renamed files are always reported as deleted at their old path.
 * Distinguishes:
 * - `no-baseline`: no baseline commit recorded yet (`!fromCommit`)
 * - `ok`: deletion set is authoritative (same commit, baseline tracked list, or git diff succeeded)
 * - `unavailable`: baseline exists but HEAD is missing or commit history is unreachable and no tracked list exists
 * @param {string} repoPath
 * @param {string | null | undefined} fromCommit
 * @param {string | null | undefined} toCommit
 * @param {NodeJS.ProcessEnv} env
 * @param {{ baselineTrackedPluginSettings?: string[] | null; manifest?: any }} [fallbackCtx]
 * @returns {Promise<{ status: "ok" | "no-baseline" | "unavailable"; deleted: Set<string>; reason?: string }>}
 */
export async function listDeletedRepoPluginSettings(repoPath, fromCommit, toCommit, env, fallbackCtx = {}) {
  /** @type {Set<string>} */
  const deleted = new Set();
  if (!fromCommit) {
    return { status: "no-baseline", deleted };
  }
  if (!toCommit) {
    return { status: "unavailable", deleted, reason: "Unable to resolve repository HEAD commit" };
  }
  if (fromCommit === toCommit) {
    return { status: "ok", deleted };
  }
  // Prefer the recorded baseline tracked file list when available: works even on shallow
  // clones or squashed/rebased histories with zero git subprocess dependency.
  if (Array.isArray(fallbackCtx.baselineTrackedPluginSettings) && fallbackCtx.manifest) {
    const currentRepoTracked = new Set(listRepoTrackedPluginSettings(repoPath, fallbackCtx.manifest));
    for (const rel of fallbackCtx.baselineTrackedPluginSettings) {
      if (typeof rel !== "string" || !rel) continue;
      if (!currentRepoTracked.has(rel)) {
        deleted.add(rel);
      }
    }
    return { status: "ok", deleted };
  }
  if (!fs.existsSync(path.join(repoPath, ".git"))) {
    return { status: "unavailable", deleted, reason: "Repository .git directory missing" };
  }

  try {
    await runCmd("git", ["-C", repoPath, "cat-file", "-e", `${fromCommit}^{commit}`], {
      env,
      timeoutMs: 10_000,
    });
    await runCmd("git", ["-C", repoPath, "cat-file", "-e", `${toCommit}^{commit}`], {
      env,
      timeoutMs: 10_000,
    });
  } catch (err) {
    return {
      status: "unavailable",
      deleted,
      reason: `Baseline commit ${fromCommit.slice(0, 8)} or HEAD ${toCommit.slice(0, 8)} is unreachable in git history (${err instanceof Error ? err.message : String(err)})`,
    };
  }

  try {
    const res = await runCmd(
      "git",
      [
        "-C",
        repoPath,
        "diff",
        "--no-renames",
        "--name-only",
        "--diff-filter=D",
        "-z",
        fromCommit,
        toCommit,
        "--",
        "settings/plugin-settings",
      ],
      { env, timeoutMs: 15_000 },
    );
    const prefix = "settings/plugin-settings/";
    // Git `-z` always emits POSIX `/` separators on all platforms; do NOT rewrite `\`
    // so POSIX filenames containing literal backslashes are never mis-mapped.
    for (const rawEntry of res.stdout.split("\0")) {
      if (!rawEntry || !rawEntry.startsWith(prefix)) continue;
      const rel = rawEntry.slice(prefix.length);
      const parts = rel.split("/");
      if (parts.length < 2) continue;
      if (parts.some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("."))) {
        continue;
      }
      deleted.add(rel);
    }
  } catch (err) {
    return {
      status: "unavailable",
      deleted,
      reason: `git diff failed while inspecting deleted plugin settings: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return { status: "ok", deleted };
}

/**
 * Compute desired plugin, setting, and agentProfile plans without mutating anything.
 * @param {any} manifest
 * @param {any[]} installedPlugins
 * @param {{ repoPath: string; paseoHome: string; homeDir: string; syncPluginRevisions?: boolean; syncAgentProfiles?: boolean; deletedRepoPluginSettings?: Iterable<string> }} ctx
 */
export function computeDiffPlans(manifest, installedPlugins, ctx) {
  const selfId = manifest.selfPluginId || DEFAULT_SELF_PLUGIN_ID;
  const syncPluginRevisions = ctx.syncPluginRevisions !== false;
  const byId = new Map(installedPlugins.map((p) => [p.id, p]));
  const managedIds = new Set([selfId]);

  const pluginPlan = [];
  const enabledList = Array.isArray(manifest.plugins?.enabled) ? manifest.plugins.enabled : [];
  const disabledList = Array.isArray(manifest.plugins?.disabled) ? manifest.plugins.disabled : [];

  for (const item of enabledList) {
    if (!item?.id || item.id === selfId) continue;
    managedIds.add(item.id);
    const current = byId.get(item.id);
    const currentKind = current?.installation?.identity?.kind ?? null;
    const currentRevision = getInstalledRevision(current);
    const desiredRevision =
      typeof item.revision === "string" && item.revision.trim() ? item.revision.trim() : null;
    const desiredIsGit =
      typeof item.installSpec === "string" &&
      (item.installSpec.startsWith("github:") || item.installSpec.startsWith("git:"));

    if (!current) {
      pluginPlan.push({
        id: item.id,
        desired: "enabled",
        action: "install",
        installSpec: item.installSpec ?? null,
        ref: item.ref ?? null,
        installed: false,
        currentEnabled: null,
        currentStatus: null,
        currentKind: null,
        currentRevision: null,
        desiredRevision,
        detail: `Install from ${item.installSpec}${item.ref ? ` (${item.ref})` : ""}`,
      });
    } else if (desiredIsGit && currentKind === "directory") {
      pluginPlan.push({
        id: item.id,
        desired: "enabled",
        action: "migrate-to-git",
        installSpec: item.installSpec ?? null,
        ref: item.ref ?? null,
        installed: true,
        currentEnabled: Boolean(current.enabled),
        currentStatus: current.status ?? null,
        currentKind,
        currentRevision,
        desiredRevision,
        detail: `Migrate local directory install to ${item.installSpec}${item.ref ? ` (${item.ref})` : ""}`,
      });
    } else if (!current.enabled) {
      pluginPlan.push({
        id: item.id,
        desired: "enabled",
        action: "enable",
        installSpec: item.installSpec ?? null,
        ref: item.ref ?? null,
        installed: true,
        currentEnabled: false,
        currentStatus: current.status ?? null,
        currentKind,
        currentRevision,
        desiredRevision,
        detail: "Enable installed plugin",
      });
    } else if (
      syncPluginRevisions &&
      desiredRevision &&
      currentRevision &&
      currentKind !== "directory" &&
      currentRevision !== desiredRevision
    ) {
      pluginPlan.push({
        id: item.id,
        desired: "enabled",
        action: "update",
        installSpec: item.installSpec ?? null,
        ref: item.ref ?? null,
        installed: true,
        currentEnabled: true,
        currentStatus: current.status ?? null,
        currentKind,
        currentRevision,
        desiredRevision,
        detail: `Update revision ${shortRev(currentRevision)} -> ${shortRev(desiredRevision)}`,
      });
    } else {
      pluginPlan.push({
        id: item.id,
        desired: "enabled",
        action: "ok",
        installSpec: item.installSpec ?? null,
        ref: item.ref ?? null,
        installed: true,
        currentEnabled: true,
        currentStatus: current.status ?? null,
        currentKind,
        currentRevision,
        desiredRevision,
        detail: `Running (${currentKind || "installed"}${currentRevision ? ` · ${shortRev(currentRevision)}` : ""})`,
      });
    }
  }

  // Track self plugin (paseo-fleet-sync) revision convergence when enabled.
  const desiredSelfRevision =
    typeof manifest.selfRevision === "string" && manifest.selfRevision.trim()
      ? manifest.selfRevision.trim()
      : null;
  const currentSelf = byId.get(selfId);
  if (syncPluginRevisions && desiredSelfRevision && currentSelf) {
    const currentSelfKind = currentSelf?.installation?.identity?.kind ?? null;
    const currentSelfRevision = getInstalledRevision(currentSelf);
    if (
      currentSelfKind !== "directory" &&
      currentSelfRevision &&
      currentSelfRevision !== desiredSelfRevision
    ) {
      pluginPlan.push({
        id: selfId,
        desired: "enabled",
        action: "update",
        installSpec: null,
        ref: null,
        installed: true,
        currentEnabled: Boolean(currentSelf.enabled),
        currentStatus: currentSelf.status ?? null,
        currentKind: currentSelfKind,
        currentRevision: currentSelfRevision,
        desiredRevision: desiredSelfRevision,
        detail: `Update Fleet Sync ${shortRev(currentSelfRevision)} -> ${shortRev(desiredSelfRevision)}`,
      });
    }
  }

  for (const id of disabledList) {
    if (!id || id === selfId || managedIds.has(id)) continue;
    managedIds.add(id);
    const current = byId.get(id);
    if (current && current.enabled) {
      pluginPlan.push({
        id,
        desired: "disabled",
        action: "disable",
        installSpec: null,
        ref: null,
        installed: true,
        currentEnabled: true,
        currentStatus: current.status ?? null,
        currentKind: current?.installation?.identity?.kind ?? null,
        currentRevision: getInstalledRevision(current),
        desiredRevision: null,
        detail: "Disable plugin on this host",
      });
    } else {
      pluginPlan.push({
        id,
        desired: "disabled",
        action: "ok",
        installSpec: null,
        ref: null,
        installed: Boolean(current),
        currentEnabled: current ? Boolean(current.enabled) : null,
        currentStatus: current?.status ?? null,
        currentKind: current?.installation?.identity?.kind ?? null,
        currentRevision: getInstalledRevision(current),
        desiredRevision: null,
        detail: current ? "Already disabled" : "Not installed (satisfies disabled)",
      });
    }
  }

  const extraInstalledPlugins = installedPlugins
    .filter((p) => !managedIds.has(p.id))
    .map((p) => ({
      id: p.id,
      enabled: Boolean(p.enabled),
      status: String(p.status ?? "unknown"),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  // Settings plan
  const settingsPlan = [];
  const excludePlugins = new Set([
    selfId,
    ...(manifest.settings?.pluginSettings?.excludePlugins ?? []),
  ]);
  const excludeFiles = new Set(manifest.settings?.pluginSettings?.excludeFiles ?? []);
  const enabledIdSet = new Set(enabledList.map((p) => p.id));

  const repoPluginSettingsRoot = path.join(ctx.repoPath, "settings", "plugin-settings");
  const localPluginSettingsRoot = path.join(ctx.paseoHome, "plugin-settings");
  const relFiles = walkFilesRel(repoPluginSettingsRoot);
  const repoTrackedRels = new Set();
  /** @type {Map<string, Set<string>>} */
  const repoTrackedLowerToInodes = new Map();

  for (const rel of relFiles) {
    const [pluginId, ...restParts] = rel.split("/");
    if (!pluginId || restParts.length === 0) continue;
    if (excludePlugins.has(pluginId)) continue;
    if (excludeFiles.has(rel)) continue;
    if (!enabledIdSet.has(pluginId)) continue;
    repoTrackedRels.add(rel);

    const repoFile = path.join(repoPluginSettingsRoot, rel);
    const targetFile = path.join(localPluginSettingsRoot, rel);
    const desiredRaw = fs.readFileSync(repoFile, "utf8");
    const desiredCanon = canonicalizeContent(desiredRaw, repoFile);

    if (!fs.existsSync(targetFile)) {
      settingsPlan.push({
        kind: "plugin-setting",
        pluginId,
        label: `plugin-settings/${rel}`,
        repoPath: `settings/plugin-settings/${rel}`,
        targetPath: targetFile,
        action: "create",
        summary: "Create missing plugin settings file",
      });
    } else {
      const inodeKey = getFileInodeKey(targetFile);
      if (inodeKey) {
        const lower = rel.toLowerCase();
        const set = repoTrackedLowerToInodes.get(lower) ?? new Set();
        set.add(inodeKey);
        repoTrackedLowerToInodes.set(lower, set);
      }
      const currentRaw = fs.readFileSync(targetFile, "utf8");
      const currentCanon = canonicalizeContent(currentRaw, targetFile);
      if (currentCanon !== desiredCanon) {
        settingsPlan.push({
          kind: "plugin-setting",
          pluginId,
          label: `plugin-settings/${rel}`,
          repoPath: `settings/plugin-settings/${rel}`,
          targetPath: targetFile,
          action: "update",
          summary: "Update plugin settings to match repository",
        });
      } else {
        settingsPlan.push({
          kind: "plugin-setting",
          pluginId,
          label: `plugin-settings/${rel}`,
          repoPath: `settings/plugin-settings/${rel}`,
          targetPath: targetFile,
          action: "ok",
          summary: "In sync",
        });
      }
    }
  }

  // Detect local plugin-settings files absent from the repository:
  // - If deleted in repo between baseline and HEAD (and strictly inside plugin-settings,
  //   not a case-only alias of a repo-tracked file on case-insensitive FS) -> mark "delete".
  // - Otherwise -> mark "local-only" (surfaces un-exported local additions instead of hiding them).
  const deletedRepoSettings = new Set(ctx.deletedRepoPluginSettings ?? []);
  for (const pluginId of [...enabledIdSet].sort()) {
    if (excludePlugins.has(pluginId)) continue;
    if (!isSafeLocalPluginSettingsDir(localPluginSettingsRoot, pluginId)) continue;
    const localDir = path.join(localPluginSettingsRoot, pluginId);
    for (const relInPlugin of walkFilesRel(localDir)) {
      const rel = `${pluginId}/${relInPlugin}`;
      if (excludeFiles.has(rel)) continue;
      if (repoTrackedRels.has(rel)) continue;
      const targetFile = path.join(localPluginSettingsRoot, rel);
      // On case-insensitive filesystems (e.g. macOS APFS), a case-only rename such as
      // Config.json -> config.json matches BOTH case-insensitively AND by inode.
      // Distinct-named hardlinks on case-sensitive FS (a.json vs b.json) do NOT match
      // case-insensitively and still propagate deletions cleanly.
      const localInode = getFileInodeKey(targetFile);
      const caseAliasInodes = repoTrackedLowerToInodes.get(rel.toLowerCase());
      if (localInode && caseAliasInodes?.has(localInode)) continue;
      if (deletedRepoSettings.has(rel) && isRealFileStrictlyInside(localPluginSettingsRoot, targetFile)) {
        settingsPlan.push({
          kind: "plugin-setting",
          pluginId,
          label: `plugin-settings/${rel}`,
          repoPath: `settings/plugin-settings/${rel}`,
          targetPath: targetFile,
          action: "delete",
          summary: "Remove plugin settings deleted in repository",
        });
      } else {
        settingsPlan.push({
          kind: "plugin-setting",
          pluginId,
          label: `plugin-settings/${rel}`,
          repoPath: `settings/plugin-settings/${rel}`,
          targetPath: targetFile,
          action: "local-only",
          summary: "Local-only plugin settings (not yet in repository)",
        });
      }
    }
  }

  const externalFiles = Array.isArray(manifest.settings?.externalFiles)
    ? manifest.settings.externalFiles
    : [];

  for (const ext of externalFiles) {
    if (!ext?.repoPath || !ext?.targetPath) continue;
    const repoFile = path.join(ctx.repoPath, ext.repoPath);
    if (!fs.existsSync(repoFile)) continue;
    const targetFile = expandHome(ext.targetPath, ctx.homeDir);
    let desiredRaw = fs.readFileSync(repoFile, "utf8");
    if (ext.templateHome) {
      desiredRaw = desiredRaw.replaceAll("{{HOME}}", ctx.homeDir);
    }
    const desiredCanon = canonicalizeContent(desiredRaw, targetFile);

    if (!fs.existsSync(targetFile)) {
      settingsPlan.push({
        kind: "external-file",
        pluginId: ext.pluginId || ext.id,
        label: ext.id || ext.repoPath,
        repoPath: ext.repoPath,
        targetPath: targetFile,
        action: "create",
        summary: `Create ${targetFile}`,
      });
    } else {
      const currentRaw = fs.readFileSync(targetFile, "utf8");
      const currentCanon = canonicalizeContent(currentRaw, targetFile);
      if (currentCanon !== desiredCanon) {
        settingsPlan.push({
          kind: "external-file",
          pluginId: ext.pluginId || ext.id,
          label: ext.id || ext.repoPath,
          repoPath: ext.repoPath,
          targetPath: targetFile,
          action: "update",
          summary: `Update ${targetFile}`,
        });
      } else {
        settingsPlan.push({
          kind: "external-file",
          pluginId: ext.pluginId || ext.id,
          label: ext.id || ext.repoPath,
          repoPath: ext.repoPath,
          targetPath: targetFile,
          action: "ok",
          summary: "In sync",
        });
      }
    }
  }

  // Selective agentProfiles plan (matches by name first then ID, ignores local ID differences)
  const agentProfilesPlan = [];
  const syncAgentProfiles = ctx.syncAgentProfiles !== false;
  const profilesSpec = resolveAgentProfilesSpec(manifest);
  if (syncAgentProfiles && profilesSpec.enabled) {
    const repoProfiles = readRepoAgentProfiles(ctx.repoPath, profilesSpec);
    if (repoProfiles !== null) {
      const localProfiles = readLocalAgentProfiles(ctx.paseoHome);
      const excludedLower = new Set(profilesSpec.excludeNames.map((n) => n.toLowerCase()));
      const matchedLocalIndices = new Set();
      for (const repoProfile of repoProfiles) {
        const repoNorm = normalizeAgentProfile(repoProfile, { includeId: false });
        if (!repoNorm) continue;
        if (excludedLower.has(String(repoNorm.name).toLowerCase())) continue;

        const idx = findMatchingLocalProfileIndex(localProfiles, repoProfile, excludedLower);
        const provider = String(repoNorm.provider);
        const model = typeof repoNorm.model === "string" ? repoNorm.model : null;
        if (idx < 0) {
          agentProfilesPlan.push({
            name: String(repoNorm.name),
            id: typeof repoProfile.id === "string" ? repoProfile.id : null,
            provider,
            model,
            action: "create",
            detail: `Create profile (${model ? `${provider}/${model}` : provider})`,
          });
        } else {
          matchedLocalIndices.add(idx);
          const existing = localProfiles[idx];
          const localNorm = normalizeAgentProfile(existing, { includeId: false });
          const changedFields = localNorm ? diffAgentProfileFields(localNorm, repoNorm) : ["all"];
          if (changedFields.length > 0) {
            agentProfilesPlan.push({
              name: String(repoNorm.name),
              id: typeof existing?.id === "string" ? existing.id : null,
              provider,
              model,
              action: "update",
              detail: `Update ${changedFields.join(", ")}`,
            });
          } else {
            agentProfilesPlan.push({
              name: String(repoNorm.name),
              id: typeof existing?.id === "string" ? existing.id : null,
              provider,
              model,
              action: "ok",
              detail: `In sync (${model ? `${provider}/${model}` : provider})`,
            });
          }
        }
      }

      if (profilesSpec.mergeMode === "replace") {
        for (let idx = 0; idx < localProfiles.length; idx += 1) {
          if (matchedLocalIndices.has(idx)) continue;
          const local = localProfiles[idx];
          const localNorm = normalizeAgentProfile(local, { includeId: false });
          if (!localNorm) continue;
          if (excludedLower.has(String(localNorm.name).toLowerCase())) continue;
          const provider = String(localNorm.provider);
          const model = typeof localNorm.model === "string" ? localNorm.model : null;
          agentProfilesPlan.push({
            name: String(localNorm.name),
            id: typeof local?.id === "string" ? local.id : null,
            provider,
            model,
            action: "delete",
            detail: "Remove profile not in repository (replace mode)",
          });
        }
      }
    }
  }

  return { pluginPlan, settingsPlan, agentProfilesPlan, extraInstalledPlugins };
}

/**
 * Compute a deterministic SHA-256 snapshot of the host's syncable plugin list,
 * optional installed revisions, and whitelisted settings.
 * Used as the 3-way baseline for safe mutual multi-host sync without echo loops or silent clobbering.
 * @param {any} manifest
 * @param {any[]} installedPlugins
 * @param {{ paseoHome: string; homeDir: string; syncPluginRevisions?: boolean; overrideSelfRevision?: string | null }} ctx
 */
/**
 * Check synchronously whether a directory-installed plugin lacks a configured git `origin` remote
 * and is not already tracked in `manifest.plugins.enabled`. Such local-only dev plugins cannot
 * yet be installed on other hosts and should be skipped rather than aborting Fleet Sync.
 * @param {any} plugin
 * @param {Map<string, any>} prevEnabledById
 */
export function isUnsyncableLocalDirectoryPlugin(plugin, prevEnabledById) {
  if (!plugin?.id) return false;
  if (prevEnabledById?.get(plugin.id)?.installSpec) return false;
  const identity = plugin.installation?.identity;
  if (identity?.kind !== "directory" || !identity?.path) return false;

  const dirPath = String(identity.path);
  const dotGit = path.join(dirPath, ".git");
  if (!fs.existsSync(dotGit)) return true;

  try {
    let gitConfigPath = path.join(dotGit, "config");
    const stat = fs.statSync(dotGit);
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGit, "utf8");
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (!match) return true;
      const gitDir = path.resolve(dirPath, match[1].trim());
      const commonDirFile = path.join(gitDir, "commondir");
      const resolvedGitDir = fs.existsSync(commonDirFile)
        ? path.resolve(gitDir, fs.readFileSync(commonDirFile, "utf8").trim())
        : gitDir;
      gitConfigPath = path.join(resolvedGitDir, "config");
    }
    if (!fs.existsSync(gitConfigPath)) return true;
    const cfg = fs.readFileSync(gitConfigPath, "utf8");
    const originSection = cfg.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/);
    if (!originSection) return true;
    const urlMatch = originSection[1].match(/^\s*url\s*=\s*(.+)$/m);
    return !urlMatch || !urlMatch[1].trim();
  } catch {
    return true;
  }
}

export function computeLocalSnapshot(manifest, installedPlugins, ctx) {
  const selfId = manifest.selfPluginId || DEFAULT_SELF_PLUGIN_ID;
  const syncPluginRevisions = ctx.syncPluginRevisions !== false;
  const syncAgentProfiles = ctx.syncAgentProfiles !== false;
  const repoTrackedOnly = Boolean(ctx.repoTrackedOnly && ctx.repoPath);
  const repoPluginSettingsRoot = repoTrackedOnly
    ? path.join(ctx.repoPath, "settings", "plugin-settings")
    : null;
  const prevEnabledById = new Map(
    (manifest.plugins?.enabled ?? []).map((p) => [p.id, p]),
  );
  const enabledIds = [];
  const disabledSet = new Set(manifest.plugins?.disabled ?? []);
  const enabledIdSet = new Set();
  /** @type {Record<string, string>} */
  const revisions = {};
  let selfRevision = null;

  for (const plugin of [...installedPlugins].sort((a, b) => a.id.localeCompare(b.id))) {
    if (!plugin?.id) continue;
    if (plugin.id === selfId) {
      selfRevision = getInstalledRevision(plugin);
      continue;
    }
    if (plugin.enabled) {
      if (isUnsyncableLocalDirectoryPlugin(plugin, prevEnabledById)) {
        continue;
      }
      if (repoTrackedOnly && !prevEnabledById.has(plugin.id)) {
        continue;
      }
      enabledIds.push(plugin.id);
      enabledIdSet.add(plugin.id);
      disabledSet.delete(plugin.id);
      if (syncPluginRevisions) {
        const rev = getInstalledRevision(plugin);
        if (rev) revisions[plugin.id] = rev;
      }
    } else {
      disabledSet.add(plugin.id);
    }
  }

  if (ctx.overrideSelfRevision !== undefined) {
    selfRevision = ctx.overrideSelfRevision;
  }

  const disabledIds = [...disabledSet]
    .filter((id) => id && id !== selfId && !enabledIdSet.has(id))
    .sort();

  const excludePlugins = new Set([
    selfId,
    ...(manifest.settings?.pluginSettings?.excludePlugins ?? []),
  ]);
  const excludeFiles = new Set(manifest.settings?.pluginSettings?.excludeFiles ?? []);

  /** @type {Record<string, string>} */
  const files = {};
  const localPluginSettingsRoot = path.join(ctx.paseoHome, "plugin-settings");

  for (const pluginId of enabledIds) {
    if (excludePlugins.has(pluginId)) continue;
    if (!isSafeLocalPluginSettingsDir(localPluginSettingsRoot, pluginId)) continue;
    const localDir = path.join(localPluginSettingsRoot, pluginId);
    for (const rel of walkFilesRel(localDir)) {
      const fullRel = `${pluginId}/${rel}`;
      if (excludeFiles.has(fullRel)) continue;
      if (
        repoPluginSettingsRoot &&
        !fs.existsSync(path.join(repoPluginSettingsRoot, fullRel))
      ) {
        continue;
      }
      const srcFile = path.join(localDir, rel);
      const canonical = canonicalizeContent(fs.readFileSync(srcFile, "utf8"), srcFile);
      files[`settings/plugin-settings/${fullRel}`] = createHash("sha256")
        .update(canonical, "utf8")
        .digest("hex");
    }
  }

  for (const ext of manifest.settings?.externalFiles ?? []) {
    if (!ext?.repoPath || !ext?.targetPath) continue;
    const localFile = expandHome(ext.targetPath, ctx.homeDir);
    if (!fs.existsSync(localFile)) continue;
    let raw = fs.readFileSync(localFile, "utf8");
    if (ext.templateHome) {
      raw = raw.replaceAll(ctx.homeDir, "{{HOME}}");
    }
    const canonical = canonicalizeContent(raw, ext.repoPath);
    files[ext.repoPath] = createHash("sha256").update(canonical, "utf8").digest("hex");
  }

  // Core snapshot (plugins + files) stays schema-compatible with existing v2 baselines.
  const snapshot = sortJsonDeep({
    plugins: {
      enabled: enabledIds,
      disabled: disabledIds,
      ...(syncPluginRevisions ? { revisions, selfRevision } : {}),
    },
    files,
  });
  const hash = createHash("sha256").update(JSON.stringify(snapshot), "utf8").digest("hex");

  // Compute an independent hash for daemon.agentProfiles so upgrading or toggling
  // syncAgentProfiles never invalidates a host's core plugins/settings baseline.
  let agentProfilesHash = null;
  let agentProfilesSnapshot = null;
  const profilesSpec = resolveAgentProfilesSpec(manifest);
  if (syncAgentProfiles && profilesSpec.enabled) {
    const excludedLower = new Set(profilesSpec.excludeNames.map((n) => n.toLowerCase()));
    const localProfiles = readLocalAgentProfiles(ctx.paseoHome);
    const seenNames = new Set();
    const normalized = [];
    for (const raw of localProfiles) {
      const norm = normalizeAgentProfile(raw, { includeId: false });
      if (!norm) continue;
      const nameLower = String(norm.name).toLowerCase();
      if (excludedLower.has(nameLower) || seenNames.has(nameLower)) continue;
      seenNames.add(nameLower);
      normalized.push(norm);
    }
    normalized.sort((a, b) => String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase()));
    agentProfilesSnapshot = normalized;
    agentProfilesHash = createHash("sha256")
      .update(JSON.stringify(agentProfilesSnapshot), "utf8")
      .digest("hex");
  }

  return { hash, snapshot, agentProfilesHash, agentProfilesSnapshot };
}

/**
 * Read persisted local sync state (baseline snapshot + last auto-sync metadata).
 * @param {string} stateDir
 */
export function readSyncState(stateDir) {
  const file = path.join(stateDir, "sync-state.json");
  if (!fs.existsSync(file)) {
    return {
      version: 1,
      baseline: null,
      pendingApplyCommit: null,
      pendingSelfRevision: null,
      pendingDaemonReload: false,
      pendingReloadPlugins: [],
      lastRunAt: null,
      lastOutcome: "idle",
      lastMessage: null,
      lastCommit: null,
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      version: 1,
      baseline: parsed.baseline ?? null,
      pendingApplyCommit: typeof parsed.pendingApplyCommit === "string" ? parsed.pendingApplyCommit : null,
      pendingSelfRevision: typeof parsed.pendingSelfRevision === "string" ? parsed.pendingSelfRevision : null,
      pendingDaemonReload: Boolean(parsed.pendingDaemonReload),
      pendingReloadPlugins: Array.isArray(parsed.pendingReloadPlugins)
        ? parsed.pendingReloadPlugins.filter((id) => typeof id === "string" && id.trim().length > 0)
        : [],
      lastRunAt: typeof parsed.lastRunAt === "string" ? parsed.lastRunAt : null,
      lastOutcome: typeof parsed.lastOutcome === "string" ? parsed.lastOutcome : "idle",
      lastMessage: typeof parsed.lastMessage === "string" ? parsed.lastMessage : null,
      lastCommit: typeof parsed.lastCommit === "string" ? parsed.lastCommit : null,
    };
  } catch {
    return {
      version: 1,
      baseline: null,
      pendingApplyCommit: null,
      pendingSelfRevision: null,
      pendingDaemonReload: false,
      pendingReloadPlugins: [],
      lastRunAt: null,
      lastOutcome: "idle",
      lastMessage: null,
      lastCommit: null,
    };
  }
}

/**
 * Persist local sync state atomically.
 * @param {string} stateDir
 * @param {ReturnType<typeof readSyncState>} state
 */
export function writeSyncState(stateDir, state) {
  const file = path.join(stateDir, "sync-state.json");
  writeFileAtomic(file, JSON.stringify(state, null, 2) + "\n");
}

/**
 * @param {string} repoPath
 * @param {NodeJS.ProcessEnv} env
 */
async function getFullHeadCommit(repoPath, env) {
  try {
    const res = await runCmd("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      env,
      timeoutMs: 10_000,
    });
    return res.stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * @param {string} repoPath
 * @param {string} hostname
 * @param {NodeJS.ProcessEnv} env
 */
async function getGitIdentityArgs(repoPath, hostname, env) {
  const args = [];
  let hasName = false;
  let hasEmail = false;
  try {
    const res = await runCmd("git", ["-C", repoPath, "config", "--get", "user.name"], {
      env,
      timeoutMs: 5_000,
    });
    hasName = Boolean(res.stdout.trim());
  } catch {
    hasName = false;
  }
  try {
    const res = await runCmd("git", ["-C", repoPath, "config", "--get", "user.email"], {
      env,
      timeoutMs: 5_000,
    });
    hasEmail = Boolean(res.stdout.trim());
  } catch {
    hasEmail = false;
  }
  const safeHost = (hostname || os.hostname() || "paseo-host").replace(/[^A-Za-z0-9._-]/g, "-");
  if (!hasName) {
    args.push("-c", `user.name=${safeHost}`);
  }
  if (!hasEmail) {
    args.push("-c", `user.email=${safeHost}@paseo-fleet-sync.local`);
  }
  return args;
}

/**
 * Record the current host state as the last synced baseline in sync-state.json.
 * Pass `meta.repoTrackedOnly = true` after `applySync` / `seed-baseline` so un-exported
 * local-only plugin settings or newly enabled plugins are NOT swallowed into the remote baseline.
 * @param {{ stateDir: string; repoPath: string; homeDir: string; syncPluginRevisions?: boolean; syncAgentProfiles?: boolean }} opts
 * @param {string} paseoHome
 * @param {NodeJS.ProcessEnv} env
 * @param {any} manifest
 * @param {any[]} installedPlugins
 * @param {{ lastOutcome?: string; lastMessage?: string | null; lastRunAt?: string; overrideSelfRevision?: string | null; pendingSelfRevision?: string | null; repoTrackedOnly?: boolean; clearPendingReloadPlugins?: boolean }} [meta]
 */
async function recordSyncBaseline(opts, paseoHome, env, manifest, installedPlugins, meta = {}) {
  const fullCommit = await getFullHeadCommit(opts.repoPath, env);
  const shortCommit = fullCommit ? fullCommit.slice(0, 7) : null;
  const syncPluginRevisions = opts.syncPluginRevisions !== false;
  const syncAgentProfiles = opts.syncAgentProfiles !== false;
  const { hash, agentProfilesHash } = computeLocalSnapshot(manifest, installedPlugins, {
    paseoHome,
    homeDir: opts.homeDir,
    repoPath: opts.repoPath,
    repoTrackedOnly: Boolean(meta.repoTrackedOnly),
    syncPluginRevisions,
    syncAgentProfiles,
    overrideSelfRevision: meta.overrideSelfRevision,
  });
  const trackedPluginSettings = listRepoTrackedPluginSettings(opts.repoPath, manifest);
  const prev = readSyncState(opts.stateDir);
  const now = new Date().toISOString();
  const next = {
    ...prev,
    baseline: {
      commit: fullCommit,
      shortCommit,
      snapshotVersion: SNAPSHOT_SCHEMA_VERSION,
      syncPluginRevisions,
      syncAgentProfiles,
      snapshotHash: hash,
      trackedPluginSettings,
      ...(agentProfilesHash ? { agentProfilesHash } : {}),
      recordedAt: now,
    },
    pendingApplyCommit: null,
    pendingDaemonReload: false,
    pendingReloadPlugins: meta.clearPendingReloadPlugins
      ? []
      : (prev.pendingReloadPlugins ?? []),
    pendingSelfRevision:
      meta.pendingSelfRevision !== undefined ? meta.pendingSelfRevision : null,
    lastRunAt: meta.lastRunAt ?? prev.lastRunAt,
    lastOutcome: meta.lastOutcome ?? prev.lastOutcome,
    lastMessage: meta.lastMessage !== undefined ? meta.lastMessage : prev.lastMessage,
    lastCommit: shortCommit ?? prev.lastCommit,
  };
  writeSyncState(opts.stateDir, next);
  return next;
}

/**
 * Inspect whether local plugins/settings (or agentProfiles) changed since the last synced baseline.
 * Keeps the core v2 plugins+settings baseline intact across upgrades or syncAgentProfiles toggles.
 * @param {string} stateDir
 * @param {any} manifest
 * @param {any[]} installedPlugins
 * @param {{ paseoHome: string; homeDir: string; syncPluginRevisions?: boolean; syncAgentProfiles?: boolean }} ctx
 */
export function evaluateLocalBaseline(stateDir, manifest, installedPlugins, ctx) {
  const syncPluginRevisions = ctx.syncPluginRevisions !== false;
  const syncAgentProfiles = ctx.syncAgentProfiles !== false;
  const profilesSpec = resolveAgentProfilesSpec(manifest);
  const profilesActive = syncAgentProfiles && profilesSpec.enabled;
  const syncState = readSyncState(stateDir);
  const current = computeLocalSnapshot(manifest, installedPlugins, {
    ...ctx,
    syncPluginRevisions,
    syncAgentProfiles,
  });
  const compatibleBaseline =
    Boolean(syncState.baseline?.snapshotHash) &&
    syncState.baseline?.snapshotVersion === SNAPSHOT_SCHEMA_VERSION &&
    Boolean(syncState.baseline?.syncPluginRevisions) === syncPluginRevisions;
  const coreChanged = compatibleBaseline
    ? current.hash !== syncState.baseline.snapshotHash
    : false;
  const hasProfilesBaseline =
    compatibleBaseline &&
    profilesActive &&
    typeof syncState.baseline?.agentProfilesHash === "string" &&
    syncState.baseline.agentProfilesHash.length > 0;
  const profilesChanged = hasProfilesBaseline
    ? current.agentProfilesHash !== syncState.baseline.agentProfilesHash
    : false;
  const profilesBaselinePending = compatibleBaseline && profilesActive && !hasProfilesBaseline;
  const localChanged = coreChanged || profilesChanged;
  return {
    syncState,
    current,
    hasBaseline: compatibleBaseline,
    coreChanged,
    profilesChanged,
    profilesBaselinePending,
    localChanged,
  };
}

/**
 * Build a git-safe env that never blocks on interactive SSH or terminal prompts.
 * @param {NodeJS.ProcessEnv} env
 */
function buildNonInteractiveGitEnv(env) {
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes",
  };
}

/**
 * Inspect declared external Git repositories (e.g. prompt-lib) without mutating them.
 * Never throws on individual repo network failures so one unreachable external repo
 * cannot break main Fleet Sync inspection.
 * @param {any} manifest
 * @param {{ homeDir: string; env: NodeJS.ProcessEnv; doFetch?: boolean }} ctx
 */
export async function inspectExternalGitRepos(manifest, ctx) {
  const specs = Array.isArray(manifest?.settings?.externalGitRepos)
    ? manifest.settings.externalGitRepos
    : [];
  const gitEnv = buildNonInteractiveGitEnv(ctx.env);
  const results = [];

  for (const spec of specs) {
    if (!spec?.id || !spec?.repoUrl || !spec?.targetPath) continue;
    const id = String(spec.id);
    const pluginId = typeof spec.pluginId === "string" && spec.pluginId.trim() ? spec.pluginId.trim() : null;
    const repoUrl = String(spec.repoUrl).trim();
    const desiredBranch =
      typeof spec.branch === "string" && spec.branch.trim() ? spec.branch.trim() : "main";
    const targetPath = expandHome(String(spec.targetPath), ctx.homeDir);

    const item = {
      id,
      pluginId,
      repoUrl,
      targetPath,
      branch: desiredBranch,
      exists: fs.existsSync(targetPath),
      isGitRepo: false,
      headCommit: null,
      dirty: false,
      ahead: 0,
      behind: 0,
      action: "ok",
      detail: "",
    };

    if (!item.exists) {
      item.action = "clone";
      item.detail = `Clone ${repoUrl} (${desiredBranch})`;
      results.push(item);
      continue;
    }

    let isDir = false;
    try {
      isDir = fs.lstatSync(targetPath).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      item.action = "skip";
      item.detail = `Skipped: target path exists and is not a directory (${targetPath})`;
      results.push(item);
      continue;
    }

    const gitDir = path.join(targetPath, ".git");
    if (!fs.existsSync(gitDir)) {
      let entries = [];
      try {
        entries = fs.readdirSync(targetPath);
      } catch {
        entries = ["?"];
      }
      if (entries.length === 0) {
        item.action = "clone";
        item.detail = `Clone ${repoUrl} into empty directory (${desiredBranch})`;
      } else {
        item.action = "skip";
        item.detail = `Skipped: directory is not empty and not a Git repo (${entries.length} item(s))`;
      }
      results.push(item);
      continue;
    }

    item.isGitRepo = true;

    if (ctx.doFetch) {
      try {
        await runCmd("git", ["-C", targetPath, "fetch", "--prune", "origin"], {
          env: gitEnv,
          timeoutMs: 30_000,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        item.action = "error";
        item.detail = `Fetch failed: ${msg.split(/\r?\n/)[0]}`;
        results.push(item);
        continue;
      }
    }

    try {
      const branchRes = await runCmd("git", ["-C", targetPath, "rev-parse", "--abbrev-ref", "HEAD"], {
        env: gitEnv,
        timeoutMs: 10_000,
      });
      item.branch = branchRes.stdout.trim() || desiredBranch;
    } catch {
      item.branch = desiredBranch;
    }

    try {
      const headRes = await runCmd("git", ["-C", targetPath, "rev-parse", "--short", "HEAD"], {
        env: gitEnv,
        timeoutMs: 10_000,
      });
      item.headCommit = headRes.stdout.trim() || null;
    } catch {
      item.headCommit = null;
    }

    let dirtyFiles = [];
    try {
      const porcelainRes = await runCmd("git", ["-C", targetPath, "status", "--porcelain"], {
        env: gitEnv,
        timeoutMs: 10_000,
      });
      dirtyFiles = porcelainRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter(Boolean);
      item.dirty = dirtyFiles.length > 0;
    } catch {
      item.dirty = false;
    }

    if (item.branch === "HEAD") {
      item.action = "skip";
      item.detail = `Skipped: detached HEAD${item.headCommit ? ` (${item.headCommit})` : ""}`;
      results.push(item);
      continue;
    }

    if (item.dirty) {
      item.action = "skip";
      item.detail = `Skipped: working tree has uncommitted changes (${dirtyFiles.length} file(s))`;
      results.push(item);
      continue;
    }

    // Handle unborn HEAD (empty `git init` with remote commits available).
    if (!item.headCommit) {
      let hasRemoteRef = false;
      try {
        await runCmd("git", ["-C", targetPath, "rev-parse", "--verify", "--quiet", `origin/${desiredBranch}`], {
          env: gitEnv,
          timeoutMs: 10_000,
        });
        hasRemoteRef = true;
      } catch {
        hasRemoteRef = false;
      }
      if (hasRemoteRef) {
        item.behind = 1;
        item.action = "pull";
        item.detail = `Pull initial branch origin/${desiredBranch}`;
      } else {
        item.action = "ok";
        item.detail = "Initialized empty repository (no remote commits yet)";
      }
      results.push(item);
      continue;
    }

    const remoteCompareRef = await resolveExternalRepoUpstreamRef(
      targetPath,
      desiredBranch,
      gitEnv,
    );
    if (remoteCompareRef) {
      try {
        const abRes = await runCmd(
          "git",
          ["-C", targetPath, "rev-list", "--left-right", "--count", `HEAD...${remoteCompareRef}`],
          { env: gitEnv, timeoutMs: 10_000 },
        );
        const [aheadStr, behindStr] = abRes.stdout.trim().split(/\s+/);
        item.ahead = Number.parseInt(aheadStr || "0", 10) || 0;
        item.behind = Number.parseInt(behindStr || "0", 10) || 0;
      } catch {
        // Keep 0/0 if comparison ref cannot be resolved.
      }
    }

    if (item.ahead > 0 && item.behind > 0) {
      item.action = "skip";
      item.detail = `Skipped: diverged from origin (ahead ${item.ahead}, behind ${item.behind})`;
    } else if (item.behind > 0) {
      item.action = "pull";
      item.detail = `Behind origin by ${item.behind} commit(s) (${item.branch} @ ${item.headCommit})`;
    } else if (item.ahead > 0) {
      item.action = "ok";
      item.detail = `Ahead of origin by ${item.ahead} commit(s) (${item.branch} @ ${item.headCommit})`;
    } else {
      item.action = "ok";
      item.detail = `Up to date (${item.branch} @ ${item.headCommit})`;
    }
    results.push(item);
  }

  return results;
}

/**
 * Resolve `@{upstream}` if configured, else `origin/<desiredBranch>` if present.
 * @param {string} targetPath
 * @param {string} desiredBranch
 * @param {NodeJS.ProcessEnv} gitEnv
 */
async function resolveExternalRepoUpstreamRef(targetPath, desiredBranch, gitEnv) {
  try {
    const up = await runCmd(
      "git",
      ["-C", targetPath, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
      { env: gitEnv, timeoutMs: 10_000 },
    );
    const ref = up.stdout.trim();
    if (ref) return ref;
  } catch {
    // No upstream configured yet; fall back to origin/<desiredBranch>.
  }
  try {
    await runCmd(
      "git",
      ["-C", targetPath, "rev-parse", "--verify", "--quiet", `origin/${desiredBranch}`],
      { env: gitEnv, timeoutMs: 10_000 },
    );
    return `origin/${desiredBranch}`;
  } catch {
    return null;
  }
}

/**
 * Safely converge declared external Git repositories:
 * - Clone when missing or target directory is empty.
 * - Fetch and fast-forward pull when working tree is clean and behind origin.
 * - Never overwrite dirty working trees, non-empty non-git directories, or diverged histories.
 * @param {any} manifest
 * @param {{ homeDir: string; env: NodeJS.ProcessEnv }} ctx
 */
export async function syncExternalGitRepos(manifest, ctx) {
  const specs = Array.isArray(manifest?.settings?.externalGitRepos)
    ? manifest.settings.externalGitRepos
    : [];
  if (specs.length === 0) {
    return {
      steps: [],
      changedCount: 0,
      errorCount: 0,
      changedSummaries: [],
      errorSummaries: [],
      pluginsToReload: [],
    };
  }

  const gitEnv = buildNonInteractiveGitEnv(ctx.env);
  const specById = new Map(specs.filter((s) => s?.id).map((s) => [String(s.id), s]));
  const inspected = await inspectExternalGitRepos(manifest, {
    homeDir: ctx.homeDir,
    env: gitEnv,
    doFetch: true,
  });

  const steps = [];
  const changedSummaries = [];
  const errorSummaries = [];
  const pluginsToReload = new Set();
  let changedCount = 0;
  let errorCount = 0;

  for (const item of inspected) {
    const spec = specById.get(item.id);
    const desiredBranch =
      typeof spec?.branch === "string" && spec.branch.trim() ? spec.branch.trim() : "main";

    if (item.action === "ok") {
      continue;
    }

    if (item.action === "skip") {
      steps.push({ step: `external-repo:${item.id}`, ok: true, detail: item.detail });
      continue;
    }

    if (item.action === "error") {
      errorCount += 1;
      errorSummaries.push(`${item.id}: ${item.detail}`);
      steps.push({ step: `external-repo:${item.id}`, ok: false, detail: item.detail });
      continue;
    }

    if (item.action === "clone") {
      try {
        fs.mkdirSync(path.dirname(item.targetPath), { recursive: true });
        logInfo(`Cloning external repo ${item.id} (${item.repoUrl}) -> ${item.targetPath}`);
        const cloneArgs = ["clone", "--branch", desiredBranch, item.repoUrl, item.targetPath];
        try {
          await runCmd("git", cloneArgs, { env: gitEnv, timeoutMs: 60_000 });
        } catch {
          // Fall back to default branch if desiredBranch is not yet on origin (e.g. empty remote).
          await runCmd("git", ["clone", item.repoUrl, item.targetPath], {
            env: gitEnv,
            timeoutMs: 60_000,
          });
        }
        let after = "";
        try {
          after = (
            await runCmd("git", ["-C", item.targetPath, "rev-parse", "--short", "HEAD"], {
              env: gitEnv,
              timeoutMs: 10_000,
            })
          ).stdout.trim();
        } catch {
          after = "empty";
        }
        const detail = `Cloned ${item.repoUrl} (${after})`;
        changedCount += 1;
        changedSummaries.push(`${item.id} (cloned ${after})`);
        steps.push({ step: `external-repo:${item.id}`, ok: true, detail });
        if (spec?.reloadPlugin && item.pluginId) {
          pluginsToReload.add(item.pluginId);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errorCount += 1;
        errorSummaries.push(`${item.id}: clone failed`);
        steps.push({ step: `external-repo:${item.id}`, ok: false, detail: `Clone failed: ${msg}` });
      }
      continue;
    }

    if (item.action === "pull") {
      try {
        // Re-check cleanliness immediately before mutating to avoid racing with the owning plugin.
        const porcelainRes = await runCmd("git", ["-C", item.targetPath, "status", "--porcelain"], {
          env: gitEnv,
          timeoutMs: 10_000,
        });
        if (porcelainRes.stdout.trim()) {
          steps.push({
            step: `external-repo:${item.id}`,
            ok: true,
            detail: "Skipped: working tree became dirty before pull",
          });
          continue;
        }

        const before = item.headCommit || "unborn";
        logInfo(`Fast-forward pulling external repo ${item.id} in ${item.targetPath}`);

        if (!item.headCommit) {
          await runCmd(
            "git",
            ["-C", item.targetPath, "checkout", "-B", desiredBranch, "--track", `origin/${desiredBranch}`],
            { env: gitEnv, timeoutMs: 30_000 },
          );
        } else {
          let hasTrackedUpstream = false;
          try {
            await runCmd(
              "git",
              ["-C", item.targetPath, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
              { env: gitEnv, timeoutMs: 10_000 },
            );
            hasTrackedUpstream = true;
          } catch {
            hasTrackedUpstream = false;
          }

          if (hasTrackedUpstream) {
            await runCmd("git", ["-C", item.targetPath, "merge", "--ff-only", "@{upstream}"], {
              env: gitEnv,
              timeoutMs: 30_000,
            });
          } else {
            await runCmd(
              "git",
              ["-C", item.targetPath, "merge", "--ff-only", `origin/${desiredBranch}`],
              { env: gitEnv, timeoutMs: 30_000 },
            );
            if (item.branch === desiredBranch) {
              try {
                await runCmd(
                  "git",
                  ["-C", item.targetPath, "branch", `--set-upstream-to=origin/${desiredBranch}`, desiredBranch],
                  { env: gitEnv, timeoutMs: 10_000 },
                );
              } catch {
                // Best-effort upstream tracking setup.
              }
            }
          }
        }

        const after = (
          await runCmd("git", ["-C", item.targetPath, "rev-parse", "--short", "HEAD"], {
            env: gitEnv,
            timeoutMs: 10_000,
          })
        ).stdout.trim();

        if (after && after !== before) {
          const detail = `Pulled ${before} -> ${after}`;
          changedCount += 1;
          changedSummaries.push(`${item.id} (${before} -> ${after})`);
          steps.push({ step: `external-repo:${item.id}`, ok: true, detail });
          if (spec?.reloadPlugin && item.pluginId) {
            pluginsToReload.add(item.pluginId);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errorCount += 1;
        errorSummaries.push(`${item.id}: pull failed`);
        steps.push({ step: `external-repo:${item.id}`, ok: false, detail: `Pull failed: ${msg}` });
      }
    }
  }

  return {
    steps,
    changedCount,
    errorCount,
    changedSummaries,
    errorSummaries,
    pluginsToReload: [...pluginsToReload],
  };
}

/**
 * Inspect current host, config repo, and pending sync diff.
 * Internal variant also returns the single authoritative `deletionCheck` so `applySync`
 * never runs a second inconsistent git history query.
 * @param {object} [rawOpts]
 * @param {boolean} [fetchRemote]
 */
async function inspectHostInternal(rawOpts = {}, fetchRemote = false) {
  const opts = resolveRuntimeOptions(rawOpts);
  const env = buildEnrichedEnv(opts.homeDir);

  const host = await checkHostHealth(opts.cliPath, env, opts.homeDir, opts.paseoHome);
  const repo = await inspectRepo(opts.repoPath, opts.repoUrl, env, fetchRemote);
  const syncState = readSyncState(opts.stateDir);

  let plugins = [];
  let settings = [];
  let agentProfiles = [];
  let externalGitRepos = [];
  let extraInstalledPlugins = [];
  let blockReason = null;
  let localChangesDetected = false;
  /** @type {{ status: "ok" | "no-baseline" | "unavailable"; deleted: Set<string>; reason?: string }} */
  let deletionCheck = { status: "no-baseline", deleted: new Set() };

  if (host.error) {
    blockReason = host.error;
  } else if (host.versionMismatch) {
    blockReason = `Paseo CLI (${host.cliVersion}) != running daemon (${host.daemonVersion}). Restart the Paseo daemon on ${host.hostname} before applying.`;
  } else if (!repo.exists || !repo.isGitRepo) {
    blockReason = `Sync config repository not initialized at ${repo.repoPath}. Click "Clone / Pull Repo" first.`;
  } else if (!repo.hasManifest) {
    blockReason = `manifest.json not found in ${repo.repoPath}.`;
  }

  if (!host.error && host.cliPath && repo.hasManifest) {
    try {
      const manifest = readManifest(opts.repoPath);
      const installed = await listInstalledPlugins(host.cliPath, env);
      const fullHead = await getFullHeadCommit(opts.repoPath, env);
      deletionCheck = await listDeletedRepoPluginSettings(
        opts.repoPath,
        syncState.baseline?.commit ?? null,
        fullHead,
        env,
        {
          baselineTrackedPluginSettings: syncState.baseline?.trackedPluginSettings ?? null,
          manifest,
        },
      );
      if (deletionCheck.status === "unavailable" && deletionCheck.reason) {
        logInfo(`Deleted plugin-settings history unavailable: ${deletionCheck.reason}`);
      }
      const computed = computeDiffPlans(manifest, installed, {
        repoPath: opts.repoPath,
        paseoHome: host.paseoHome,
        homeDir: opts.homeDir,
        syncPluginRevisions: opts.syncPluginRevisions,
        syncAgentProfiles: opts.syncAgentProfiles,
        deletedRepoPluginSettings: deletionCheck.deleted,
      });
      plugins = computed.pluginPlan;
      settings = computed.settingsPlan;
      agentProfiles = computed.agentProfilesPlan;
      extraInstalledPlugins = computed.extraInstalledPlugins;
      externalGitRepos = await inspectExternalGitRepos(manifest, {
        homeDir: opts.homeDir,
        env,
        doFetch: fetchRemote,
      });
      const baselineEval = evaluateLocalBaseline(opts.stateDir, manifest, installed, {
        paseoHome: host.paseoHome,
        homeDir: opts.homeDir,
        syncPluginRevisions: opts.syncPluginRevisions,
        syncAgentProfiles: opts.syncAgentProfiles,
      });
      localChangesDetected = baselineEval.localChanged;
    } catch (err) {
      blockReason = err instanceof Error ? err.message : String(err);
    }
  }

  const pendingChangesCount =
    plugins.filter((p) => p.action !== "ok").length +
    settings.filter((s) => s.action === "create" || s.action === "update" || s.action === "delete")
      .length +
    agentProfiles.filter((p) => p.action !== "ok").length +
    externalGitRepos.filter((r) => r.action === "clone" || r.action === "pull").length;

  return {
    deletionCheck,
    inspect: {
      checkedAt: new Date().toISOString(),
      host,
      repo,
      plugins,
      settings,
      agentProfiles,
      externalGitRepos,
      extraInstalledPlugins,
      pendingChangesCount,
      canApply: blockReason === null,
      blockReason,
      autoSync: {
        enabled: false,
        autoPullApply: true,
        autoExportPush: true,
        intervalMinutes: 15,
        running: false,
        lastRunAt: syncState.lastRunAt,
        nextRunAt: null,
        lastOutcome: syncState.lastOutcome,
        lastMessage: syncState.lastMessage,
        lastCommit: syncState.lastCommit,
        baselineCommit: syncState.baseline?.shortCommit ?? null,
        localChangesDetected,
      },
    },
  };
}

/**
 * Inspect current host, config repo, and pending sync diff.
 * @param {object} [rawOpts]
 * @param {boolean} [fetchRemote]
 */
export async function inspectHost(rawOpts = {}, fetchRemote = false) {
  const { inspect } = await inspectHostInternal(rawOpts, fetchRemote);
  return inspect;
}

/**
 * Clone the private config repo if missing, or fast-forward pull if clean.
 * @param {object} [rawOpts]
 */
export async function cloneOrPullRepo(rawOpts = {}) {
  const opts = resolveRuntimeOptions(rawOpts);
  const env = buildEnrichedEnv(opts.homeDir);

  let action = "up-to-date";
  let message = "";

  if (!fs.existsSync(opts.repoPath)) {
    if (!opts.repoUrl) {
      throw new Error(
        `Sync config repository does not exist at ${opts.repoPath} and no repoUrl is configured. Set repoUrl in Fleet Sync settings first.`,
      );
    }
    fs.mkdirSync(path.dirname(opts.repoPath), { recursive: true });
    logInfo(`Cloning ${opts.repoUrl} -> ${opts.repoPath}`);
    await runCmd("git", ["clone", opts.repoUrl, opts.repoPath], { env, timeoutMs: 60_000 });
    action = "cloned";
    message = `Cloned ${opts.repoUrl} to ${opts.repoPath}`;
  } else {
    if (!fs.existsSync(path.join(opts.repoPath, ".git"))) {
      throw new Error(`Directory exists but is not a Git repository: ${opts.repoPath}`);
    }
    const statusRes = await runCmd("git", ["-C", opts.repoPath, "status", "--porcelain"], {
      env,
      timeoutMs: 10_000,
    });
    if (statusRes.stdout.trim()) {
      throw new Error(
        `Sync config repository has uncommitted local changes at ${opts.repoPath}. Commit, stash, or revert them before pulling.`,
      );
    }
    const before = (
      await runCmd("git", ["-C", opts.repoPath, "rev-parse", "HEAD"], { env, timeoutMs: 10_000 })
    ).stdout.trim();
    logInfo(`Pulling (ff-only) in ${opts.repoPath}`);
    await runCmd("git", ["-C", opts.repoPath, "pull", "--ff-only"], { env, timeoutMs: 60_000 });
    const after = (
      await runCmd("git", ["-C", opts.repoPath, "rev-parse", "HEAD"], { env, timeoutMs: 10_000 })
    ).stdout.trim();
    action = before === after ? "up-to-date" : "pulled";
    message =
      action === "pulled"
        ? `Updated repository to ${after.slice(0, 8)}`
        : `Repository already up to date (${after.slice(0, 8)})`;
  }

  const inspect = await inspectHost(rawOpts, false);
  return {
    ok: true,
    action,
    commit: inspect.repo.headCommit,
    message,
    inspect,
  };
}

/**
 * Create a local backup before applying changes.
 * @param {string} stateDir
 * @param {string} hostname
 * @param {string} reason
 * @param {any[]} installedPlugins
 * @param {string[]} targetFilePaths
 * @param {any[] | null} [agentProfilesBackup]
 */
function createBackupSnapshot(
  stateDir,
  hostname,
  reason,
  installedPlugins,
  targetFilePaths,
  agentProfilesBackup = null,
) {
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const backupId = `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
  const backupDir = path.join(stateDir, "backups", backupId);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  const uniqueFiles = [...new Set(targetFilePaths)];
  const files = uniqueFiles.map((targetPath) => {
    if (fs.existsSync(targetPath)) {
      return {
        targetPath,
        existed: true,
        content: fs.readFileSync(targetPath, "utf8"),
      };
    }
    return {
      targetPath,
      existed: false,
      content: null,
    };
  });

  const plugins = installedPlugins.map((p) => ({
    id: p.id,
    enabled: Boolean(p.enabled),
  }));

  const payload = {
    id: backupId,
    createdAt: now.toISOString(),
    hostname,
    reason,
    files,
    plugins,
    ...(Array.isArray(agentProfilesBackup) ? { agentProfiles: agentProfilesBackup } : {}),
  };

  writeFileAtomic(path.join(backupDir, "backup.json"), JSON.stringify(payload, null, 2) + "\n", {
    mode: 0o600,
  });
  logInfo(
    `Created backup ${backupId} (${files.length} files, ${plugins.length} plugins${Array.isArray(agentProfilesBackup) ? `, ${agentProfilesBackup.length} profiles` : ""})`,
  );
  return backupId;
}

/**
 * List available local backups (newest first).
 * @param {object} [rawOpts]
 */
export function listBackups(rawOpts = {}) {
  const opts = resolveRuntimeOptions(rawOpts);
  const backupsRoot = path.join(opts.stateDir, "backups");
  if (!fs.existsSync(backupsRoot)) return [];

  const summaries = [];
  for (const entry of fs.readdirSync(backupsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(backupsRoot, entry.name, "backup.json");
    if (!fs.existsSync(file)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      summaries.push({
        id: data.id || entry.name,
        createdAt: data.createdAt || "",
        hostname: data.hostname || "",
        reason: data.reason || "",
        filesCount: Array.isArray(data.files) ? data.files.length : 0,
        pluginsCount: Array.isArray(data.plugins) ? data.plugins.length : 0,
      });
    } catch {
      // Ignore corrupt backup metadata.
    }
  }
  return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 30);
}

/**
 * Update a single installed plugin toward its desired revision, respecting Paseo's
 * rule that registry plugins only update to their reviewed registry pin.
 * @param {string} cliPath
 * @param {any} installedPlugin
 * @param {string | null | undefined} desiredRevision
 * @param {NodeJS.ProcessEnv} env
 */
async function updatePluginToDesiredRevision(cliPath, installedPlugin, desiredRevision, env) {
  const id = installedPlugin.id;
  const identity = installedPlugin.installation?.identity;
  const currentRev = getInstalledRevision(installedPlugin);

  if (identity?.registry) {
    const checkRes = await runCmd(cliPath, ["plugin", "update", id, "--check", "--json"], {
      env,
      timeoutMs: 60_000,
    });
    const parsed = JSON.parse(checkRes.stdout);
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!hasPluginUpdateAvailable(entry)) {
      return `Already at latest reviewed registry pin (${shortRev(currentRev)})`;
    }
    const targetRev = extractTargetRevision(entry);
    await runCmd(cliPath, ["plugin", "update", id, "--yes", "--json"], {
      env,
      timeoutMs: 180_000,
    });
    return `Updated registry plugin ${shortRev(currentRev)} -> ${shortRev(targetRev || desiredRevision)}`;
  }

  if (identity?.kind === "git" && desiredRevision) {
    await runCmd(cliPath, ["plugin", "update", id, "--ref", desiredRevision, "--yes", "--json"], {
      env,
      timeoutMs: 180_000,
    });
    return `Updated git plugin ${shortRev(currentRev)} -> ${shortRev(desiredRevision)}`;
  }

  if (identity?.kind === "npm" && desiredRevision) {
    await runCmd(
      cliPath,
      ["plugin", "update", id, "--version", desiredRevision, "--yes", "--json"],
      { env, timeoutMs: 180_000 },
    );
    return `Updated npm plugin ${shortRev(currentRev)} -> ${shortRev(desiredRevision)}`;
  }

  await runCmd(cliPath, ["plugin", "update", id, "--yes", "--json"], {
    env,
    timeoutMs: 180_000,
  });
  return `Updated plugin ${shortRev(currentRev)} -> ${shortRev(desiredRevision)}`;
}

/**
 * Apply manifest plugins and whitelisted settings to this host.
 * @param {object} [rawOpts]
 * @param {{ pullFirst?: boolean; detachedSelfUpdate?: boolean }} [applyOpts]
 */
export async function applySync(rawOpts = {}, applyOpts = {}) {
  const opts = resolveRuntimeOptions(rawOpts);
  const env = buildEnrichedEnv(opts.homeDir);
  const detachedSelfUpdate = applyOpts.detachedSelfUpdate !== false;
  const steps = [];

  if (applyOpts.pullFirst) {
    const pullRes = await cloneOrPullRepo(rawOpts);
    steps.push({ step: "git-pull", ok: true, detail: pullRes.message });
  }

  const { inspect: initial, deletionCheck: deletionHistoryCheck } = await inspectHostInternal(
    rawOpts,
    false,
  );
  if (!initial.canApply) {
    throw new Error(initial.blockReason || "Cannot apply sync on this host");
  }
  const cliPath = initial.host.cliPath;
  if (!cliPath) {
    throw new Error("Paseo CLI path could not be resolved");
  }

  const manifest = readManifest(opts.repoPath);
  const installedBefore = await listInstalledPlugins(cliPath, env);

  // Ensure pluginsEnabled is true in config.json.
  if (!initial.host.pluginsEnabled) {
    const cfgPath = path.join(initial.host.paseoHome, "config.json");
    if (!fs.existsSync(cfgPath)) {
      throw new Error(`Paseo config.json not found at ${cfgPath}`);
    }
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.pluginsEnabled = true;
    writeFileAtomic(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
    await runCmd(cliPath, ["reload", "--json"], { env, timeoutMs: 30_000 });
    steps.push({ step: "enable-plugins-globally", ok: true, detail: "Set pluginsEnabled=true and reloaded daemon" });
  }

  const pendingPlugins = initial.plugins.filter((p) => p.action !== "ok");
  const pendingSettings = initial.settings.filter(
    (s) => s.action === "create" || s.action === "update" || s.action === "delete",
  );
  const pendingAgentProfiles = (initial.agentProfiles ?? []).filter((p) => p.action !== "ok");
  const selfId = manifest.selfPluginId || DEFAULT_SELF_PLUGIN_ID;
  const syncStateBefore = readSyncState(opts.stateDir);
  // Only use repo-anchored baseline when deletion history was either verified or unnecessary.
  // If history between baseline and HEAD is unavailable (e.g. shallow clone on a pre-v0.5.2 baseline),
  // avoid auto-resurrecting potentially deleted remote files on the next push cycle.
  const canAnchorBaselineToRepo = deletionHistoryCheck.status !== "unavailable";
  if (!canAnchorBaselineToRepo) {
    logInfo(
      `Skipping repo-anchored baseline exclusion because deletion history is unavailable (${deletionHistoryCheck.reason || "unknown"})`,
    );
  }

  if (
    pendingPlugins.length === 0 &&
    pendingSettings.length === 0 &&
    pendingAgentProfiles.length === 0
  ) {
    if (syncStateBefore.pendingDaemonReload) {
      await runCmd(cliPath, ["reload", "--json"], { env, timeoutMs: 30_000 });
      steps.push({
        step: "daemon-reload",
        ok: true,
        detail: "Completed pending daemon reload after earlier config update",
      });
    }
    const extRes = await syncExternalGitRepos(manifest, { homeDir: opts.homeDir, env });
    steps.push(...extRes.steps);
    const pluginsToReload = new Set([
      ...(syncStateBefore.pendingReloadPlugins ?? []),
      ...extRes.pluginsToReload,
    ]);
    const reloadedPlugins = [];
    for (const pluginId of [...pluginsToReload].sort()) {
      if (pluginId === selfId) continue;
      const fromPending = (syncStateBefore.pendingReloadPlugins ?? []).includes(pluginId);
      logInfo(
        fromPending
          ? `Completing pending plugin reload for ${pluginId}`
          : `Reloading plugin ${pluginId} after external repo sync`,
      );
      await runCmd(cliPath, ["plugin", "reload", pluginId], { env, timeoutMs: 60_000 });
      reloadedPlugins.push(pluginId);
      steps.push({
        step: `reload:${pluginId}`,
        ok: true,
        detail: fromPending
          ? "Completed pending reload after interrupted settings apply"
          : "Reloaded after external repo update",
      });
    }
    const noopMsg =
      reloadedPlugins.length > 0
        ? `Synced to ${initial.repo.headCommit || "-"} (reloaded: ${reloadedPlugins.join(", ")})`
        : `Synced to ${initial.repo.headCommit || "-"}`;
    await recordSyncBaseline(opts, initial.host.paseoHome, env, manifest, installedBefore, {
      repoTrackedOnly: canAnchorBaselineToRepo,
      clearPendingReloadPlugins: true,
      lastRunAt: new Date().toISOString(),
      lastOutcome: "pulled-and-applied",
      lastMessage: noopMsg,
    });
    const refreshed = await inspectHost(rawOpts, false);
    if (steps.length === 0) {
      steps.push({ step: "noop", ok: true, detail: "Host is already in sync with repository" });
    }
    return {
      ok: true,
      backupId: null,
      steps,
      reloadedPlugins,
      inspect: refreshed,
    };
  }

  // Record pending apply commit so an interrupted apply can safely resume on next auto-sync tick.
  const targetApplyCommit = await getFullHeadCommit(opts.repoPath, env);
  if (targetApplyCommit) {
    const prevState = readSyncState(opts.stateDir);
    writeSyncState(opts.stateDir, {
      ...prevState,
      pendingApplyCommit: targetApplyCommit,
    });
  }

  // Gather files that may be modified or temporarily removed (during migrate-to-git).
  // Note: daemon.agentProfiles are backed up surgically in backup.agentProfiles rather than
  // copying the full config.json (protecting unrelated daemon fields and host settings on restore).
  const filesToBackup = pendingSettings.map((s) => s.targetPath);
  const agentProfilesBackup =
    pendingAgentProfiles.length > 0 && opts.syncAgentProfiles
      ? readLocalAgentProfiles(initial.host.paseoHome, { requireExists: true })
      : null;
  for (const p of pendingPlugins) {
    if (p.action === "migrate-to-git") {
      const dir = path.join(initial.host.paseoHome, "plugin-settings", p.id);
      for (const rel of walkFilesRel(dir)) {
        filesToBackup.push(path.join(dir, rel));
      }
    }
  }

  const backupId = createBackupSnapshot(
    opts.stateDir,
    initial.host.hostname,
    "apply-sync",
    installedBefore,
    filesToBackup,
    agentProfilesBackup,
  );
  steps.push({ step: "backup", ok: true, detail: `Backup created: ${backupId}` });

  const touchedPlugins = new Set(syncStateBefore.pendingReloadPlugins ?? []);
  const installedById = new Map(installedBefore.map((p) => [p.id, p]));
  let pendingSelfUpdateItem = null;

  // 1. Apply plugin install / enable / disable / migrate-to-git / update (defer self-update to the end)
  for (const item of pendingPlugins) {
    if (item.id === selfId && item.action === "update") {
      pendingSelfUpdateItem = item;
      continue;
    }
    if (item.action === "install") {
      if (!item.installSpec) {
        throw new Error(`Missing installSpec for plugin ${item.id}`);
      }
      const args = ["plugin", "install", item.installSpec, "--id", item.id];
      if (item.ref) args.push("--ref", item.ref);
      logInfo(`Installing plugin ${item.id}: ${args.join(" ")}`);
      await runCmd(cliPath, args, { env, timeoutMs: 180_000 });
      steps.push({ step: `install:${item.id}`, ok: true, detail: item.detail });
    } else if (item.action === "migrate-to-git") {
      if (!item.installSpec) {
        throw new Error(`Missing installSpec for migrating plugin ${item.id}`);
      }
      // Preserve any local settings before `paseo plugin remove` deletes them.
      const settingsDir = path.join(initial.host.paseoHome, "plugin-settings", item.id);
      const preserved = new Map();
      for (const rel of walkFilesRel(settingsDir)) {
        const full = path.join(settingsDir, rel);
        preserved.set(full, fs.readFileSync(full, "utf8"));
      }
      logInfo(`Migrating ${item.id} from local directory to ${item.installSpec}`);
      await runCmd(cliPath, ["plugin", "remove", item.id], { env, timeoutMs: 60_000 });
      const args = ["plugin", "install", item.installSpec, "--id", item.id];
      if (item.ref) args.push("--ref", item.ref);
      await runCmd(cliPath, args, { env, timeoutMs: 180_000 });
      for (const [full, content] of preserved.entries()) {
        writeFileAtomic(full, content);
      }
      if (preserved.size > 0) {
        touchedPlugins.add(item.id);
      }
      steps.push({ step: `migrate:${item.id}`, ok: true, detail: item.detail });
    } else if (item.action === "enable") {
      logInfo(`Enabling plugin ${item.id}`);
      await runCmd(cliPath, ["plugin", "enable", item.id], { env, timeoutMs: 60_000 });
      steps.push({ step: `enable:${item.id}`, ok: true, detail: item.detail });
    } else if (item.action === "disable") {
      logInfo(`Disabling plugin ${item.id}`);
      await runCmd(cliPath, ["plugin", "disable", item.id], { env, timeoutMs: 60_000 });
      steps.push({ step: `disable:${item.id}`, ok: true, detail: item.detail });
    } else if (item.action === "update") {
      const currentPlugin = installedById.get(item.id);
      if (currentPlugin) {
        logInfo(`Updating plugin ${item.id} to ${shortRev(item.desiredRevision)}`);
        const detail = await updatePluginToDesiredRevision(
          cliPath,
          currentPlugin,
          item.desiredRevision,
          env,
        );
        steps.push({ step: `update:${item.id}`, ok: true, detail });
      }
    }
  }

  // 2. Apply settings files
  const externalMap = new Map(
    (manifest.settings?.externalFiles ?? []).map((e) => [e.repoPath, e]),
  );
  const localPluginSettingsRoot = path.join(initial.host.paseoHome, "plugin-settings");
  /** @type {Map<string, Set<string>>} */
  const repoTrackedLowerToInodes = new Map();
  for (const s of initial.settings) {
    if (s.kind === "plugin-setting" && (s.action === "ok" || s.action === "create" || s.action === "update")) {
      const inodeKey = getFileInodeKey(s.targetPath);
      if (inodeKey) {
        const lower = s.label.toLowerCase();
        const set = repoTrackedLowerToInodes.get(lower) ?? new Set();
        set.add(inodeKey);
        repoTrackedLowerToInodes.set(lower, set);
      }
    }
  }

  const persistPendingReloadPlugin = (pluginId) => {
    if (!pluginId || pluginId === selfId) return;
    touchedPlugins.add(pluginId);
    const curState = readSyncState(opts.stateDir);
    const merged = [...new Set([...(curState.pendingReloadPlugins ?? []), pluginId])].sort();
    writeSyncState(opts.stateDir, {
      ...curState,
      pendingReloadPlugins: merged,
    });
  };

  for (const s of pendingSettings) {
    if (s.action === "delete") {
      if (!isRealFileStrictlyInside(localPluginSettingsRoot, s.targetPath)) {
        logInfo(`Skipping unsafe delete target outside plugin-settings: ${s.targetPath}`);
        continue;
      }
      const deleteInode = getFileInodeKey(s.targetPath);
      const caseAliasInodes = repoTrackedLowerToInodes.get(s.label.toLowerCase());
      if (deleteInode && caseAliasInodes?.has(deleteInode)) {
        logInfo(`Skipping case-aliased delete target still tracked by repository: ${s.targetPath}`);
        continue;
      }
      logInfo(`Removing setting ${s.label} (${s.targetPath})`);
      persistPendingReloadPlugin(s.pluginId);
      fs.unlinkSync(s.targetPath);
      steps.push({ step: `setting:${s.label}`, ok: true, detail: `delete ${s.targetPath}` });
      continue;
    }
    const repoFile = path.join(opts.repoPath, s.repoPath);
    let content = fs.readFileSync(repoFile, "utf8");
    const extSpec = externalMap.get(s.repoPath);
    if (extSpec?.templateHome) {
      content = content.replaceAll("{{HOME}}", opts.homeDir);
    }
    const formatted = canonicalizeContent(content, s.targetPath);
    logInfo(`Writing setting ${s.label} -> ${s.targetPath}`);
    persistPendingReloadPlugin(s.pluginId);
    writeFileAtomic(s.targetPath, formatted);
    const writtenInode = getFileInodeKey(s.targetPath);
    if (writtenInode && s.kind === "plugin-setting") {
      const lower = s.label.toLowerCase();
      const set = repoTrackedLowerToInodes.get(lower) ?? new Set();
      set.add(writtenInode);
      repoTrackedLowerToInodes.set(lower, set);
    }
    steps.push({ step: `setting:${s.label}`, ok: true, detail: `${s.action} ${s.targetPath}` });
  }

  // 2a. Apply selective daemon.agentProfiles merge into config.json and hot-reload daemon
  if (pendingAgentProfiles.length > 0 && opts.syncAgentProfiles) {
    const profilesSpec = resolveAgentProfilesSpec(manifest);
    const repoProfiles = readRepoAgentProfiles(opts.repoPath, profilesSpec);
    if (profilesSpec.enabled && repoProfiles !== null) {
      const { cfgPath, cfg, agentProfiles: existingProfiles } = readPaseoConfigStrict(
        initial.host.paseoHome,
        { requireExists: true },
      );
      if (!cfg) {
        throw new Error(`Paseo config.json not found at ${cfgPath}`);
      }
      if (cfg.daemon === undefined) {
        cfg.daemon = {};
      }
      const { nextProfiles, changedCount } = mergeAgentProfiles(
        existingProfiles,
        repoProfiles,
        profilesSpec,
      );
      if (changedCount > 0) {
        cfg.daemon.agentProfiles = nextProfiles;
        const preReloadState = readSyncState(opts.stateDir);
        writeSyncState(opts.stateDir, {
          ...preReloadState,
          pendingDaemonReload: true,
        });
        writeFileAtomic(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
        await runCmd(cliPath, ["reload", "--json"], { env, timeoutMs: 30_000 });
        const postReloadState = readSyncState(opts.stateDir);
        writeSyncState(opts.stateDir, {
          ...postReloadState,
          pendingDaemonReload: false,
        });
        const summary = pendingAgentProfiles
          .map((p) => `${p.action}:${p.name}`)
          .join(", ");
        logInfo(`Merged ${changedCount} agent profile(s) into ${cfgPath} and reloaded daemon`);
        steps.push({
          step: "agent-profiles",
          ok: true,
          detail: `Merged ${changedCount} profile(s) (${summary}) and reloaded daemon`,
        });
      }
    }
  } else if (syncStateBefore.pendingDaemonReload) {
    await runCmd(cliPath, ["reload", "--json"], { env, timeoutMs: 30_000 });
    const postReloadState = readSyncState(opts.stateDir);
    writeSyncState(opts.stateDir, {
      ...postReloadState,
      pendingDaemonReload: false,
    });
    steps.push({
      step: "daemon-reload",
      ok: true,
      detail: "Completed pending daemon reload after earlier config update",
    });
  }

  // 2b. Sync declared external Git repositories (clone missing / fast-forward pull clean repos)
  const extRes = await syncExternalGitRepos(manifest, { homeDir: opts.homeDir, env });
  steps.push(...extRes.steps);
  for (const pluginId of extRes.pluginsToReload) {
    touchedPlugins.add(pluginId);
  }

  // 3. Reload plugins whose settings changed
  const reloadedPlugins = [];
  const remainingReloads = new Set([...touchedPlugins].filter((id) => id && id !== selfId));
  for (const pluginId of [...remainingReloads].sort()) {
    logInfo(`Reloading plugin ${pluginId}`);
    await runCmd(cliPath, ["plugin", "reload", pluginId], { env, timeoutMs: 60_000 });
    reloadedPlugins.push(pluginId);
    remainingReloads.delete(pluginId);
    const curState = readSyncState(opts.stateDir);
    writeSyncState(opts.stateDir, {
      ...curState,
      pendingReloadPlugins: [...remainingReloads].sort(),
    });
    steps.push({ step: `reload:${pluginId}`, ok: true, detail: "Reloaded after settings update" });
  }

  // 4. Handle self plugin (paseo-fleet-sync) revision update last
  const applySummaryMsg =
    reloadedPlugins.length > 0
      ? `Synced to ${initial.repo.headCommit || "-"} (reloaded: ${reloadedPlugins.join(", ")})`
      : `Synced to ${initial.repo.headCommit || "-"}`;

  if (pendingSelfUpdateItem) {
    const desiredSelfRev = pendingSelfUpdateItem.desiredRevision || null;
    if (detachedSelfUpdate) {
      const installedNow = await listInstalledPlugins(cliPath, env);
      await recordSyncBaseline(opts, initial.host.paseoHome, env, manifest, installedNow, {
        repoTrackedOnly: canAnchorBaselineToRepo,
        clearPendingReloadPlugins: true,
        overrideSelfRevision: desiredSelfRev,
        pendingSelfRevision: desiredSelfRev,
        lastRunAt: new Date().toISOString(),
        lastOutcome: "pulled-and-applied",
        lastMessage: applySummaryMsg,
      });
      logInfo(`Scheduling detached self-update for ${selfId} -> ${shortRev(desiredSelfRev)}`);
      scheduleDetachedSelfUpdate(cliPath, selfId, env, desiredSelfRev);
      steps.push({
        step: `update:${selfId}`,
        ok: true,
        detail: `Scheduled detached self-update to ${shortRev(desiredSelfRev)}`,
      });
      const finalInspect = await inspectHost(rawOpts, false);
      return {
        ok: true,
        backupId,
        steps,
        reloadedPlugins,
        inspect: finalInspect,
      };
    }

    const currentSelf = installedById.get(selfId);
    if (currentSelf) {
      const detail = await updatePluginToDesiredRevision(
        cliPath,
        currentSelf,
        desiredSelfRev,
        env,
      );
      steps.push({ step: `update:${selfId}`, ok: true, detail });
    }
  }

  const installedAfter = await listInstalledPlugins(cliPath, env);
  await recordSyncBaseline(opts, initial.host.paseoHome, env, manifest, installedAfter, {
    repoTrackedOnly: canAnchorBaselineToRepo,
    clearPendingReloadPlugins: true,
    lastRunAt: new Date().toISOString(),
    lastOutcome: "pulled-and-applied",
    lastMessage: applySummaryMsg,
  });
  const finalInspect = await inspectHost(rawOpts, false);
  return {
    ok: true,
    backupId,
    steps,
    reloadedPlugins,
    inspect: finalInspect,
  };
}

/**
 * Derive a cross-host installSpec for an enabled plugin.
 * @param {any} plugin
 * @param {Map<string, any>} prevById
 * @param {NodeJS.ProcessEnv} env
 */
async function deriveInstallSpec(plugin, prevById, env) {
  const prev = prevById.get(plugin.id);
  if (prev?.installSpec) {
    return {
      id: plugin.id,
      installSpec: prev.installSpec,
      ...(prev.ref ? { ref: prev.ref } : {}),
    };
  }

  const identity = plugin.installation?.identity;
  if (identity?.registry?.id) {
    return {
      id: plugin.id,
      installSpec: identity.registry.id,
    };
  }
  if (identity?.kind === "git" && identity?.remote) {
    const ghMatch = String(identity.remote).match(
      /(?:github\.com[:/])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/,
    );
    return {
      id: plugin.id,
      installSpec: ghMatch ? `github:${ghMatch[1]}` : `git:${identity.remote}`,
      ref: "main",
    };
  }
  if (identity?.kind === "npm" && identity?.packageName) {
    return {
      id: plugin.id,
      installSpec: `npm:${identity.packageName}`,
    };
  }
  if (identity?.kind === "directory" && identity?.path) {
    let remote = "";
    try {
      const remoteRes = await runCmd("git", ["-C", identity.path, "remote", "get-url", "origin"], {
        env,
        timeoutMs: 10_000,
      });
      remote = remoteRes.stdout.trim();
    } catch {
      return null;
    }
    if (!remote) {
      return null;
    }
    const ghMatch = remote.match(
      /(?:github\.com[:/])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/,
    );
    if (!ghMatch) {
      throw new Error(
        `Local directory plugin "${plugin.id}" (${identity.path}) has non-GitHub origin "${remote}". Add its installSpec manually to manifest.json.`,
      );
    }
    let branch = "main";
    try {
      const b = await runCmd("git", ["-C", identity.path, "rev-parse", "--abbrev-ref", "HEAD"], {
        env,
        timeoutMs: 10_000,
      });
      if (b.stdout.trim() && b.stdout.trim() !== "HEAD") branch = b.stdout.trim();
    } catch {
      // Keep default main.
    }
    return {
      id: plugin.id,
      installSpec: `github:${ghMatch[1]}`,
      ref: branch,
    };
  }

  throw new Error(
    `Cannot derive cross-host installSpec for plugin "${plugin.id}". Add it manually to manifest.json.`,
  );
}

/**
 * Export current host's enabled/disabled plugins & whitelisted settings to the config repo,
 * optionally committing and pushing.
 * @param {object} [rawOpts]
 * @param {{ push?: boolean; commitMessage?: string; force?: boolean; rollbackOnPushFailure?: boolean }} [exportOpts]
 */
export async function exportAndPush(rawOpts = {}, exportOpts = {}) {
  const opts = resolveRuntimeOptions(rawOpts);
  const env = buildEnrichedEnv(opts.homeDir);
  const doPush = exportOpts.push !== false;
  const force = Boolean(exportOpts.force);
  const rollbackOnPushFailure = Boolean(exportOpts.rollbackOnPushFailure);

  const initial = await inspectHost(rawOpts, doPush);
  if (initial.host.error || !initial.host.cliPath) {
    throw new Error(initial.host.error || "Paseo CLI is unavailable");
  }
  if (!initial.repo.exists || !initial.repo.isGitRepo) {
    throw new Error(
      `Sync config repository does not exist at ${opts.repoPath}. Clone it first.`,
    );
  }

  // Guard against silently clobbering newer remote commits pushed by another host.
  if (doPush && initial.repo.behind > 0) {
    if (!force) {
      let remoteAuthor = "";
      try {
        const showRes = await runCmd(
          "git",
          ["-C", opts.repoPath, "show", "@{upstream}:manifest.json"],
          { env, timeoutMs: 10_000 },
        );
        const remoteManifest = JSON.parse(showRes.stdout);
        if (typeof remoteManifest.updatedBy === "string" && remoteManifest.updatedBy) {
          remoteAuthor = ` (latest by ${remoteManifest.updatedBy})`;
        }
      } catch {
        // Ignore if upstream manifest cannot be read.
      }
      throw new Error(
        `Remote has ${initial.repo.behind} newer commit(s)${remoteAuthor}. Pull & Apply first to avoid overwriting another host's changes, or use Force Export & Push to overwrite remote.`,
      );
    }
    if (initial.repo.dirty) {
      throw new Error(
        `Sync config repository has uncommitted local changes at ${opts.repoPath}. Clean it before force exporting.`,
      );
    }
    if (initial.repo.ahead > 0) {
      throw new Error(
        `Sync config repository has diverged (ahead ${initial.repo.ahead}, behind ${initial.repo.behind}). Resolve Git history manually in ${opts.repoPath}.`,
      );
    }
    logInfo(`Force export: fast-forwarding ${opts.repoPath} before writing local state`);
    await runCmd("git", ["-C", opts.repoPath, "pull", "--ff-only"], { env, timeoutMs: 60_000 });
  }

  const headBefore = await getFullHeadCommit(opts.repoPath, env);
  const cliPath = initial.host.cliPath;
  const installed = await listInstalledPlugins(cliPath, env);

  const hasManifestNow = fs.existsSync(path.join(opts.repoPath, "manifest.json"));
  const existingManifest = hasManifestNow
    ? readManifest(opts.repoPath)
    : {
        schemaVersion: 1,
        selfPluginId: DEFAULT_SELF_PLUGIN_ID,
        plugins: { enabled: [], disabled: [] },
        settings: {
          pluginSettings: {
            excludePlugins: [DEFAULT_SELF_PLUGIN_ID],
            excludeFiles: ["turn-speed/meter-state.json"],
          },
          externalFiles: [
            {
              id: "prompt-manager",
              pluginId: "paseo-prompt-manager",
              repoPath: "settings/external/prompt-manager.json.tmpl",
              targetPath: "{{HOME}}/.config/paseo/prompt-manager.json",
              templateHome: true,
            },
          ],
        },
      };

  const selfId = existingManifest.selfPluginId || DEFAULT_SELF_PLUGIN_ID;
  const prevEnabledById = new Map(
    (existingManifest.plugins?.enabled ?? []).map((p) => [p.id, p]),
  );

  const enabledEntries = [];
  const disabledSet = new Set(existingManifest.plugins?.disabled ?? []);
  const enabledIdSet = new Set();
  let selfRevision = null;

  for (const plugin of [...installed].sort((a, b) => a.id.localeCompare(b.id))) {
    if (plugin.id === selfId) {
      if (opts.syncPluginRevisions) {
        selfRevision = getInstalledRevision(plugin);
      }
      continue;
    }
    if (plugin.enabled) {
      const spec = await deriveInstallSpec(plugin, prevEnabledById, env);
      if (!spec) {
        logInfo(
          `Skipping local-only directory plugin "${plugin.id}" (${plugin.installation?.identity?.path || "unknown path"}): no git origin remote configured.`,
        );
        continue;
      }
      enabledIdSet.add(plugin.id);
      disabledSet.delete(plugin.id);
      const rev = opts.syncPluginRevisions ? getInstalledRevision(plugin) : null;
      enabledEntries.push(rev ? { ...spec, revision: rev } : spec);
    } else {
      disabledSet.add(plugin.id);
    }
  }

  const disabledEntries = [...disabledSet]
    .filter((id) => id && id !== selfId && !enabledIdSet.has(id))
    .sort();

  const profilesSpec = resolveAgentProfilesSpec(existingManifest);
  const nextSettings = {
    ...(existingManifest.settings ?? {}),
    ...(opts.syncAgentProfiles && profilesSpec.enabled
      ? {
          agentProfiles: {
            repoPath: profilesSpec.repoPath,
            mergeMode: profilesSpec.mergeMode,
            excludeNames: profilesSpec.excludeNames,
          },
        }
      : {}),
  };

  const nextManifestCore = {
    schemaVersion: 1,
    updatedAt: existingManifest.updatedAt || new Date().toISOString(),
    updatedBy: existingManifest.updatedBy || initial.host.hostname,
    selfPluginId: selfId,
    ...(selfRevision ? { selfRevision } : {}),
    plugins: {
      enabled: enabledEntries,
      disabled: disabledEntries,
    },
    settings: nextSettings,
  };

  // Write manifest (preserve updatedAt/updatedBy first to detect real changes cleanly).
  const manifestPath = path.join(opts.repoPath, "manifest.json");
  const prevManifestText = fs.existsSync(manifestPath)
    ? canonicalizeContent(fs.readFileSync(manifestPath, "utf8"), manifestPath)
    : "";
  const candidateManifestText = JSON.stringify(nextManifestCore, null, 2) + "\n";
  if (canonicalizeContent(candidateManifestText, manifestPath) !== prevManifestText) {
    nextManifestCore.updatedAt = new Date().toISOString();
    nextManifestCore.updatedBy = initial.host.hostname;
    writeFileAtomic(manifestPath, JSON.stringify(nextManifestCore, null, 2) + "\n");
  }

  // Export plugin-settings for all enabled plugins (except excluded plugins/files).
  const excludePlugins = new Set([
    selfId,
    ...(existingManifest.settings?.pluginSettings?.excludePlugins ?? []),
  ]);
  const excludeFiles = new Set(existingManifest.settings?.pluginSettings?.excludeFiles ?? []);

  const localPluginSettingsRoot = path.join(initial.host.paseoHome, "plugin-settings");
  const repoPluginSettingsRoot = path.join(opts.repoPath, "settings", "plugin-settings");

  for (const pluginId of [...enabledIdSet].sort()) {
    if (excludePlugins.has(pluginId)) continue;
    if (!isSafeLocalPluginSettingsDir(localPluginSettingsRoot, pluginId)) continue;
    const localDir = path.join(localPluginSettingsRoot, pluginId);
    const repoDir = path.join(repoPluginSettingsRoot, pluginId);
    const exportedRels = new Set();
    /** @type {Map<string, Set<string>>} */
    const exportedLowerToInodes = new Map();
    /** @type {Map<string, string>} */
    const existingRepoLowerToRel = new Map();
    if (fs.existsSync(repoDir)) {
      for (const existingRel of walkFilesRel(repoDir)) {
        existingRepoLowerToRel.set(existingRel.toLowerCase(), existingRel);
      }
    }

    for (const rel of walkFilesRel(localDir)) {
      const fullRel = `${pluginId}/${rel}`;
      if (excludeFiles.has(fullRel)) continue;
      // Preserve existing repository casing when a local file on a case-insensitive FS
      // differs only in case from an existing repo entry (prevents case-only churn/deletion).
      const targetRel = existingRepoLowerToRel.get(rel.toLowerCase()) ?? rel;
      exportedRels.add(targetRel);
      const srcFile = path.join(localDir, rel);
      const dstFile = path.join(repoDir, targetRel);
      const content = canonicalizeContent(fs.readFileSync(srcFile, "utf8"), srcFile);
      const prev = fs.existsSync(dstFile)
        ? canonicalizeContent(fs.readFileSync(dstFile, "utf8"), dstFile)
        : null;
      if (prev !== content) {
        writeFileAtomic(dstFile, content);
      }
      const dstInode = getFileInodeKey(dstFile);
      if (dstInode) {
        const lower = targetRel.toLowerCase();
        const set = exportedLowerToInodes.get(lower) ?? new Set();
        set.add(dstInode);
        exportedLowerToInodes.set(lower, set);
      }
    }

    // Remove stale files in repo for this enabled plugin if removed locally.
    if (fs.existsSync(repoDir)) {
      for (const rel of walkFilesRel(repoDir)) {
        if (exportedRels.has(rel)) continue;
        const candidateFile = path.join(repoDir, rel);
        const candidateInode = getFileInodeKey(candidateFile);
        if (candidateInode && exportedLowerToInodes.get(rel.toLowerCase())?.has(candidateInode)) {
          continue;
        }
        fs.unlinkSync(candidateFile);
      }
    }
  }

  // Export external files with {{HOME}} templating.
  for (const ext of existingManifest.settings?.externalFiles ?? []) {
    if (!ext?.repoPath || !ext?.targetPath) continue;
    const localFile = expandHome(ext.targetPath, opts.homeDir);
    if (!fs.existsSync(localFile)) continue;
    let raw = fs.readFileSync(localFile, "utf8");
    if (ext.templateHome) {
      raw = raw.replaceAll(opts.homeDir, "{{HOME}}");
    }
    const repoFile = path.join(opts.repoPath, ext.repoPath);
    const formatted = canonicalizeContent(raw, repoFile);
    const prev = fs.existsSync(repoFile)
      ? canonicalizeContent(fs.readFileSync(repoFile, "utf8"), repoFile)
      : null;
    if (prev !== formatted) {
      writeFileAtomic(repoFile, formatted);
    }
  }

  // Export selective daemon.agentProfiles (reusing repo IDs for matching names to avoid ID churn).
  if (opts.syncAgentProfiles && profilesSpec.enabled) {
    const localProfiles = readLocalAgentProfiles(initial.host.paseoHome, { requireExists: true });
    const existingRepoProfiles = readRepoAgentProfiles(opts.repoPath, profilesSpec);
    const payload = buildExportedAgentProfilesPayload(
      localProfiles,
      existingRepoProfiles,
      profilesSpec,
    );
    const repoProfilesFile = resolveRepoContainedPath(opts.repoPath, profilesSpec.repoPath);
    const formatted = canonicalizeContent(JSON.stringify(payload, null, 2) + "\n", repoProfilesFile);
    const prev = fs.existsSync(repoProfilesFile)
      ? canonicalizeContent(fs.readFileSync(repoProfilesFile, "utf8"), repoProfilesFile)
      : null;
    if (prev !== formatted) {
      writeFileAtomic(repoProfilesFile, formatted);
    }
  }

  // Check git status for real diffs.
  const statusRes = await runCmd("git", ["-C", opts.repoPath, "status", "--porcelain"], {
    env,
    timeoutMs: 10_000,
  });
  const changedFiles = statusRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (changedFiles.length === 0) {
    let pushedPending = false;
    if (doPush && initial.repo.ahead > 0) {
      logInfo(`Pushing ${initial.repo.ahead} pending local commit(s) from ${opts.repoPath}`);
      await runCmd("git", ["-C", opts.repoPath, "push"], { env, timeoutMs: 60_000 });
      pushedPending = true;
    }
    const hasUnpushed = !pushedPending && initial.repo.ahead > 0;
    const noChangeMsg = pushedPending
      ? `Pushed ${initial.repo.ahead} pending commit(s) to remote.`
      : hasUnpushed
        ? `No new changes to export (${initial.repo.ahead} local commit(s) pending push).`
        : "No changes to export; repository already matches this host.";
    await recordSyncBaseline(opts, initial.host.paseoHome, env, nextManifestCore, installed, {
      lastRunAt: new Date().toISOString(),
      lastOutcome: pushedPending ? "exported-and-pushed" : hasUnpushed ? "skipped" : "in-sync",
      lastMessage: noChangeMsg,
    });
    const inspectAfter = await inspectHost(rawOpts, false);
    return {
      ok: true,
      changedFiles: [],
      committed: false,
      pushed: pushedPending,
      commitHash: inspectAfter.repo.headCommit,
      message: pushedPending
        ? `Pushed ${initial.repo.ahead} pending commit(s) to remote (${inspectAfter.repo.headCommit}).`
        : "No changes to export; repository already matches this host.",
      inspect: inspectAfter,
    };
  }

  // Stamp updatedAt/updatedBy when settings changed even if manifest core did not.
  nextManifestCore.updatedAt = new Date().toISOString();
  nextManifestCore.updatedBy = initial.host.hostname;
  writeFileAtomic(manifestPath, JSON.stringify(nextManifestCore, null, 2) + "\n");

  const commitMsg =
    (exportOpts.commitMessage || "").trim() ||
    `sync(${initial.host.hostname}): update plugins and settings`;

  const identityArgs = await getGitIdentityArgs(opts.repoPath, initial.host.hostname, env);
  await runCmd("git", ["-C", opts.repoPath, "add", "-A"], { env, timeoutMs: 15_000 });
  await runCmd("git", ["-C", opts.repoPath, ...identityArgs, "commit", "-m", commitMsg], {
    env,
    timeoutMs: 15_000,
  });

  const commitHash = (
    await runCmd("git", ["-C", opts.repoPath, "rev-parse", "--short", "HEAD"], {
      env,
      timeoutMs: 10_000,
    })
  ).stdout.trim();

  let pushed = false;
  if (doPush) {
    try {
      logInfo(`Pushing ${commitHash} from ${opts.repoPath}`);
      await runCmd("git", ["-C", opts.repoPath, "push"], { env, timeoutMs: 60_000 });
      pushed = true;
    } catch (err) {
      if (rollbackOnPushFailure && headBefore) {
        logInfo(`Push failed during auto-export; resetting staging repo cleanly to ${headBefore.slice(0, 7)}`);
        try {
          await runCmd("git", ["-C", opts.repoPath, "reset", "--hard", headBefore], {
            env,
            timeoutMs: 15_000,
          });
          await runCmd("git", ["-C", opts.repoPath, "clean", "-fd"], {
            env,
            timeoutMs: 15_000,
          });
        } catch {
          // Best-effort cleanup.
        }
      }
      throw err;
    }
  }

  const exportDoneMsg = pushed
    ? `Committed ${commitHash} and pushed to remote.`
    : `Committed ${commitHash} locally (push skipped).`;
  await recordSyncBaseline(opts, initial.host.paseoHome, env, nextManifestCore, installed, {
    lastRunAt: new Date().toISOString(),
    lastOutcome: pushed ? "exported-and-pushed" : "skipped",
    lastMessage: exportDoneMsg,
  });
  const inspectAfter = await inspectHost(rawOpts, false);
  return {
    ok: true,
    changedFiles,
    committed: true,
    pushed,
    commitHash,
    message: exportDoneMsg,
    inspect: inspectAfter,
  };
}

/**
 * Restore files and plugin enabled/disabled states from a local backup snapshot.
 * @param {string} backupId
 * @param {object} [rawOpts]
 */
export async function restoreBackup(backupId, rawOpts = {}) {
  const opts = resolveRuntimeOptions(rawOpts);
  const env = buildEnrichedEnv(opts.homeDir);

  if (!/^[A-Za-z0-9._-]+$/.test(backupId)) {
    throw new Error(`Invalid backup ID: ${backupId}`);
  }
  const backupFile = path.join(opts.stateDir, "backups", backupId, "backup.json");
  if (!fs.existsSync(backupFile)) {
    throw new Error(`Backup not found: ${backupId}`);
  }

  const host = await checkHostHealth(opts.cliPath, env, opts.homeDir, opts.paseoHome);
  if (host.error || !host.cliPath) {
    throw new Error(host.error || "Paseo CLI is unavailable");
  }
  if (host.versionMismatch) {
    throw new Error(
      `Paseo CLI (${host.cliVersion}) != running daemon (${host.daemonVersion}). Restart daemon before restoring.`,
    );
  }

  const snapshot = JSON.parse(fs.readFileSync(backupFile, "utf8"));
  const restoredFiles = [];
  const touchedPlugins = new Set();
  const hostConfigPath = path.join(host.paseoHome, "config.json");
  let configRestored = false;

  for (const fileEntry of snapshot.files ?? []) {
    if (fileEntry.existed && typeof fileEntry.content === "string") {
      writeFileAtomic(fileEntry.targetPath, fileEntry.content);
      restoredFiles.push(`restored:${fileEntry.targetPath}`);
    } else if (!fileEntry.existed && fs.existsSync(fileEntry.targetPath)) {
      fs.unlinkSync(fileEntry.targetPath);
      restoredFiles.push(`removed:${fileEntry.targetPath}`);
    }
    if (path.resolve(fileEntry.targetPath) === path.resolve(hostConfigPath)) {
      configRestored = true;
    }
    const relFromSettings = path.relative(
      path.join(host.paseoHome, "plugin-settings"),
      fileEntry.targetPath,
    );
    if (!relFromSettings.startsWith("..")) {
      const pluginId = relFromSettings.split(path.sep)[0];
      if (pluginId) touchedPlugins.add(pluginId);
    }
    if (fileEntry.targetPath.endsWith("prompt-manager.json")) {
      touchedPlugins.add("paseo-prompt-manager");
    }
  }

  if (Array.isArray(snapshot.agentProfiles)) {
    const { cfgPath, cfg } = readPaseoConfigStrict(host.paseoHome, { requireExists: true });
    if (cfg) {
      if (cfg.daemon === undefined) {
        cfg.daemon = {};
      }
      cfg.daemon.agentProfiles = snapshot.agentProfiles;
      writeFileAtomic(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
      restoredFiles.push(`restored:daemon.agentProfiles (${snapshot.agentProfiles.length})`);
      configRestored = true;
    }
  }

  if (configRestored) {
    await runCmd(host.cliPath, ["reload", "--json"], { env, timeoutMs: 30_000 });
  }

  const currentPlugins = await listInstalledPlugins(host.cliPath, env);
  const currentById = new Map(currentPlugins.map((p) => [p.id, p]));
  const restoredPlugins = [];

  for (const snapPlugin of snapshot.plugins ?? []) {
    if (snapPlugin.id === DEFAULT_SELF_PLUGIN_ID) continue;
    const current = currentById.get(snapPlugin.id);
    if (!current) continue;
    if (Boolean(current.enabled) !== Boolean(snapPlugin.enabled)) {
      const action = snapPlugin.enabled ? "enable" : "disable";
      await runCmd(host.cliPath, ["plugin", action, snapPlugin.id], { env, timeoutMs: 60_000 });
      restoredPlugins.push(`${action}:${snapPlugin.id}`);
    }
  }

  const reloadedPlugins = [];
  for (const pluginId of [...touchedPlugins].sort()) {
    if (pluginId === DEFAULT_SELF_PLUGIN_ID) continue;
    const current = currentById.get(pluginId);
    if (current?.enabled) {
      await runCmd(host.cliPath, ["plugin", "reload", pluginId], { env, timeoutMs: 60_000 });
      reloadedPlugins.push(pluginId);
    }
  }

  if (fs.existsSync(path.join(opts.repoPath, "manifest.json"))) {
    try {
      const manifest = readManifest(opts.repoPath);
      const installedAfter = await listInstalledPlugins(host.cliPath, env);
      await recordSyncBaseline(opts, host.paseoHome, env, manifest, installedAfter);
    } catch {
      // Do not fail restore if baseline update fails.
    }
  }

  const inspectAfter = await inspectHost(rawOpts, false);
  return {
    ok: true,
    backupId,
    restoredFiles,
    restoredPlugins,
    reloadedPlugins,
    inspect: inspectAfter,
  };
}

/**
 * Persist auto-sync run outcome metadata without clobbering the saved baseline.
 * @param {string} stateDir
 * @param {{ outcome: string; message: string; commit?: string | null }} info
 */
function recordAutoSyncOutcome(stateDir, info) {
  const prev = readSyncState(stateDir);
  writeSyncState(stateDir, {
    ...prev,
    lastRunAt: new Date().toISOString(),
    lastOutcome: info.outcome,
    lastMessage: info.message,
    lastCommit: info.commit !== undefined ? info.commit : prev.lastCommit,
  });
}

/**
 * Pure 3-way mutual sync decision helper (exported for deterministic unit testing).
 * @param {{
 *   hasBaseline: boolean;
 *   localChanged: boolean;
 *   remoteChanged: boolean;
 *   localRepoAhead: boolean;
 *   pendingChangesCount: number;
 *   baselineCommitMatchesHead: boolean;
 *   resumingInterruptedApply: boolean;
 *   allowPullApply: boolean;
 *   allowExportPush: boolean;
 * }} input
 */
export function decideMutualSyncAction(input) {
  if (input.resumingInterruptedApply) {
    return input.allowPullApply
      ? { action: "pull-apply", pullFirst: input.remoteChanged, reason: "Resuming interrupted apply" }
      : { action: "skip", reason: "Interrupted apply pending, but auto-pull is disabled" };
  }

  if (!input.hasBaseline) {
    if (input.remoteChanged || input.pendingChangesCount > 0) {
      return input.allowPullApply
        ? { action: "pull-apply", pullFirst: input.remoteChanged, reason: "Initial convergence from repository" }
        : { action: "skip", reason: "Initial sync needed, but auto-pull is disabled" };
    }
    return { action: "seed-baseline", reason: "Initialized sync baseline (already in sync)" };
  }

  const repoAdvanced = input.remoteChanged || !input.baselineCommitMatchesHead;

  if (repoAdvanced && input.localChanged) {
    return {
      action: "conflict",
      reason:
        "Both this host and remote changed since the last sync. Resolve with Pull & Apply (keep remote) or Force Export & Push (keep local).",
    };
  }

  if (input.remoteChanged && !input.localChanged) {
    return input.allowPullApply
      ? { action: "pull-apply", pullFirst: true, reason: "Remote repository has newer commits" }
      : { action: "skip", reason: "Remote has newer commits (auto-pull disabled)" };
  }

  if (!input.baselineCommitMatchesHead && !input.localChanged) {
    if (input.pendingChangesCount > 0) {
      return input.allowPullApply
        ? { action: "pull-apply", pullFirst: false, reason: "Repository HEAD advanced ahead of host baseline" }
        : { action: "skip", reason: "Repository HEAD has unapplied changes (auto-pull disabled)" };
    }
    return { action: "seed-baseline", reason: "Repository HEAD already matches host; updated baseline" };
  }

  if (!repoAdvanced && (input.localChanged || input.localRepoAhead)) {
    return input.allowExportPush
      ? { action: "export-push", reason: "Local plugin or settings changes detected" }
      : { action: "skip", reason: "Local changes detected (auto-export disabled)" };
  }

  if (input.profilesBaselinePending) {
    if (input.pendingChangesCount > 0) {
      return input.allowPullApply
        ? { action: "pull-apply", pullFirst: false, reason: "Initial agentProfiles convergence from repository" }
        : { action: "skip", reason: "Initial agentProfiles sync needed, but auto-pull is disabled" };
    }
    return { action: "seed-baseline", reason: "Initialized agentProfiles baseline (already in sync)" };
  }

  return { action: "in-sync", reason: "Already in sync" };
}

/**
 * Run one smart mutual-sync cycle (safe 3-way baseline pull/apply or export/push).
 * @param {object} [rawOpts]
 * @param {{ allowPullApply?: boolean; allowExportPush?: boolean; detachedSelfUpdate?: boolean; reason?: string }} [cycleOpts]
 */
export async function runMutualSyncCycle(rawOpts = {}, cycleOpts = {}) {
  const opts = resolveRuntimeOptions(rawOpts);
  const env = buildEnrichedEnv(opts.homeDir);
  const allowPullApply = cycleOpts.allowPullApply !== false;
  const allowExportPush = cycleOpts.allowExportPush !== false;
  const detachedSelfUpdate = cycleOpts.detachedSelfUpdate !== false;
  const steps = [];

  try {
    let initial = await inspectHost(rawOpts, true);

    if (initial.host.error) {
      recordAutoSyncOutcome(opts.stateDir, { outcome: "skipped", message: initial.host.error });
      return {
        ok: true,
        outcome: "skipped",
        message: initial.host.error,
        commit: initial.repo.headCommit,
        steps,
        inspect: await inspectHost(rawOpts, false),
      };
    }

    if (initial.host.versionMismatch) {
      const msg = initial.blockReason || "CLI and daemon versions do not match";
      recordAutoSyncOutcome(opts.stateDir, { outcome: "skipped", message: msg });
      return {
        ok: true,
        outcome: "skipped",
        message: msg,
        commit: initial.repo.headCommit,
        steps,
        inspect: await inspectHost(rawOpts, false),
      };
    }

    // Bootstrap missing repo automatically when repoUrl is configured and auto-pull is allowed.
    if (!initial.repo.exists || !initial.repo.isGitRepo) {
      if (allowPullApply && opts.repoUrl) {
        const pullRes = await cloneOrPullRepo(rawOpts);
        steps.push({ step: "git-clone", ok: true, detail: pullRes.message });
        initial = pullRes.inspect;
      } else {
        const msg = initial.blockReason || "Sync repository not initialized";
        recordAutoSyncOutcome(opts.stateDir, { outcome: "skipped", message: msg });
        return {
          ok: true,
          outcome: "skipped",
          message: msg,
          commit: null,
          steps,
          inspect: await inspectHost(rawOpts, false),
        };
      }
    }

    if (initial.repo.dirty) {
      const msg = `Skipped auto-sync: working tree has uncommitted changes (${initial.repo.dirtyFiles.length} file(s)).`;
      recordAutoSyncOutcome(opts.stateDir, { outcome: "skipped", message: msg });
      return {
        ok: true,
        outcome: "skipped",
        message: msg,
        commit: initial.repo.headCommit,
        steps,
        inspect: await inspectHost(rawOpts, false),
      };
    }

    if (!initial.repo.hasManifest || !initial.host.cliPath) {
      const msg = initial.blockReason || "manifest.json missing or CLI unavailable";
      recordAutoSyncOutcome(opts.stateDir, { outcome: "skipped", message: msg });
      return {
        ok: true,
        outcome: "skipped",
        message: msg,
        commit: initial.repo.headCommit,
        steps,
        inspect: await inspectHost(rawOpts, false),
      };
    }

    const manifest = readManifest(opts.repoPath);
    const installed = await listInstalledPlugins(initial.host.cliPath, env);
    const fullHead = await getFullHeadCommit(opts.repoPath, env);
    const evalState = evaluateLocalBaseline(opts.stateDir, manifest, installed, {
      paseoHome: initial.host.paseoHome,
      homeDir: opts.homeDir,
      syncPluginRevisions: opts.syncPluginRevisions,
      syncAgentProfiles: opts.syncAgentProfiles,
    });

    const selfId = manifest.selfPluginId || DEFAULT_SELF_PLUGIN_ID;
    const currentSelf = installed.find((p) => p.id === selfId);
    const currentSelfRev = getInstalledRevision(currentSelf);
    const pendingSelfRetry = Boolean(
      opts.syncPluginRevisions &&
        evalState.syncState.pendingSelfRevision &&
        manifest.selfRevision === evalState.syncState.pendingSelfRevision &&
        currentSelfRev !== evalState.syncState.pendingSelfRevision,
    );

    const decision = decideMutualSyncAction({
      hasBaseline: evalState.hasBaseline,
      localChanged: evalState.localChanged,
      profilesBaselinePending: evalState.profilesBaselinePending,
      remoteChanged: initial.repo.behind > 0,
      localRepoAhead: initial.repo.ahead > 0,
      pendingChangesCount: initial.pendingChangesCount,
      baselineCommitMatchesHead:
        !fullHead || !evalState.syncState.baseline?.commit || evalState.syncState.baseline.commit === fullHead,
      resumingInterruptedApply:
        pendingSelfRetry ||
        Boolean(evalState.syncState.pendingDaemonReload) ||
        (evalState.syncState.pendingReloadPlugins?.length ?? 0) > 0 ||
        Boolean(
          evalState.syncState.pendingApplyCommit &&
            fullHead &&
            evalState.syncState.pendingApplyCommit === fullHead,
        ),
      allowPullApply,
      allowExportPush,
    });

    if (decision.action === "seed-baseline") {
      let extRes = null;
      if (allowPullApply) {
        extRes = await syncExternalGitRepos(manifest, { homeDir: opts.homeDir, env });
        steps.push(...extRes.steps);
        for (const pluginId of extRes.pluginsToReload) {
          if (pluginId === selfId) continue;
          await runCmd(initial.host.cliPath, ["plugin", "reload", pluginId], { env, timeoutMs: 60_000 });
          steps.push({ step: `reload:${pluginId}`, ok: true, detail: "Reloaded after external repo update" });
        }
      }
      const outcome = extRes && extRes.changedCount > 0 ? "pulled-and-applied" : "in-sync";
      const msg =
        extRes && extRes.changedCount > 0
          ? `${decision.reason}; synced external repos: ${extRes.changedSummaries.join(", ")}`
          : decision.reason;
      const seedDeletionCheck = await listDeletedRepoPluginSettings(
        opts.repoPath,
        evalState.syncState.baseline?.commit ?? null,
        fullHead,
        env,
        {
          baselineTrackedPluginSettings: evalState.syncState.baseline?.trackedPluginSettings ?? null,
          manifest,
        },
      );
      await recordSyncBaseline(opts, initial.host.paseoHome, env, manifest, installed, {
        repoTrackedOnly: seedDeletionCheck.status !== "unavailable",
        lastRunAt: new Date().toISOString(),
        lastOutcome: outcome,
        lastMessage: msg,
      });
      steps.push({ step: "baseline", ok: true, detail: decision.reason });
      const refreshed = await inspectHost(rawOpts, false);
      return {
        ok: true,
        outcome,
        message: msg,
        commit: refreshed.repo.headCommit,
        steps,
        inspect: refreshed,
      };
    }

    if (decision.action === "in-sync") {
      let extRes = null;
      if (allowPullApply) {
        extRes = await syncExternalGitRepos(manifest, { homeDir: opts.homeDir, env });
        steps.push(...extRes.steps);
        for (const pluginId of extRes.pluginsToReload) {
          if (pluginId === selfId) continue;
          await runCmd(initial.host.cliPath, ["plugin", "reload", pluginId], { env, timeoutMs: 60_000 });
          steps.push({ step: `reload:${pluginId}`, ok: true, detail: "Reloaded after external repo update" });
        }
      }
      const outcome = extRes && extRes.changedCount > 0 ? "pulled-and-applied" : "in-sync";
      let msg = decision.reason;
      if (extRes && extRes.changedCount > 0) {
        msg = `Synced external repos: ${extRes.changedSummaries.join(", ")}`;
      } else if (extRes && extRes.errorCount > 0) {
        msg = `${decision.reason} (external repo warning: ${extRes.errorSummaries.join("; ")})`;
      }
      recordAutoSyncOutcome(opts.stateDir, {
        outcome,
        message: msg,
        commit: initial.repo.headCommit,
      });
      const refreshed = await inspectHost(rawOpts, false);
      return {
        ok: true,
        outcome,
        message: msg,
        commit: refreshed.repo.headCommit,
        steps,
        inspect: refreshed,
      };
    }

    if (decision.action === "skip") {
      recordAutoSyncOutcome(opts.stateDir, {
        outcome: "skipped",
        message: decision.reason,
        commit: initial.repo.headCommit,
      });
      const refreshed = await inspectHost(rawOpts, false);
      return {
        ok: true,
        outcome: "skipped",
        message: decision.reason,
        commit: refreshed.repo.headCommit,
        steps,
        inspect: refreshed,
      };
    }

    if (decision.action === "conflict") {
      logInfo(`Conflict detected on ${initial.host.hostname}: ${decision.reason}`);
      recordAutoSyncOutcome(opts.stateDir, {
        outcome: "conflict",
        message: decision.reason,
        commit: initial.repo.headCommit,
      });
      const refreshed = await inspectHost(rawOpts, false);
      return {
        ok: true,
        outcome: "conflict",
        message: decision.reason,
        commit: refreshed.repo.headCommit,
        steps,
        inspect: refreshed,
      };
    }

    if (decision.action === "pull-apply") {
      logInfo(`Auto pull & apply on ${initial.host.hostname}: ${decision.reason}`);
      const applyRes = await applySync(rawOpts, {
        pullFirst: Boolean(decision.pullFirst),
        detachedSelfUpdate,
      });
      steps.push(...applyRes.steps);
      const msg =
        applyRes.reloadedPlugins.length > 0
          ? `Synced to ${applyRes.inspect.repo.headCommit || "-"} (reloaded: ${applyRes.reloadedPlugins.join(", ")})`
          : `Synced to ${applyRes.inspect.repo.headCommit || "-"}`;
      recordAutoSyncOutcome(opts.stateDir, {
        outcome: "pulled-and-applied",
        message: msg,
        commit: applyRes.inspect.repo.headCommit,
      });
      const refreshed = await inspectHost(rawOpts, false);
      return {
        ok: true,
        outcome: "pulled-and-applied",
        message: msg,
        commit: refreshed.repo.headCommit,
        steps,
        inspect: refreshed,
      };
    }

    if (decision.action === "export-push") {
      logInfo(`Auto export & push on ${initial.host.hostname}: ${decision.reason}`);
      const exportRes = await exportAndPush(rawOpts, {
        push: true,
        rollbackOnPushFailure: true,
      });
      steps.push({ step: "export-push", ok: true, detail: exportRes.message });
      let extRes = null;
      if (allowPullApply) {
        extRes = await syncExternalGitRepos(manifest, { homeDir: opts.homeDir, env });
        steps.push(...extRes.steps);
        for (const pluginId of extRes.pluginsToReload) {
          if (pluginId === selfId) continue;
          await runCmd(initial.host.cliPath, ["plugin", "reload", pluginId], { env, timeoutMs: 60_000 });
          steps.push({ step: `reload:${pluginId}`, ok: true, detail: "Reloaded after external repo update" });
        }
      }
      const outcome =
        exportRes.committed || exportRes.pushed
          ? "exported-and-pushed"
          : extRes && extRes.changedCount > 0
            ? "pulled-and-applied"
            : "in-sync";
      const msg =
        extRes && extRes.changedCount > 0
          ? `${exportRes.message} · Synced external repos: ${extRes.changedSummaries.join(", ")}`
          : exportRes.message;
      recordAutoSyncOutcome(opts.stateDir, {
        outcome,
        message: msg,
        commit: exportRes.commitHash,
      });
      const refreshed = await inspectHost(rawOpts, false);
      return {
        ok: true,
        outcome,
        message: msg,
        commit: refreshed.repo.headCommit,
        steps,
        inspect: refreshed,
      };
    }

    const fallbackMsg = "No action taken";
    recordAutoSyncOutcome(opts.stateDir, { outcome: "in-sync", message: fallbackMsg });
    return {
      ok: true,
      outcome: "in-sync",
      message: fallbackMsg,
      commit: initial.repo.headCommit,
      steps,
      inspect: await inspectHost(rawOpts, false),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logInfo(`Mutual sync cycle error: ${msg}`);
    recordAutoSyncOutcome(opts.stateDir, { outcome: "error", message: msg });
    const inspectAfter = await inspectHost(rawOpts, false);
    return {
      ok: false,
      outcome: "error",
      message: msg,
      commit: inspectAfter.repo.headCommit,
      steps,
      inspect: inspectAfter,
    };
  }
}

/**
 * Extract target revision string from a `paseo plugin update --check --json` entry.
 * @param {any} entry
 */
function extractTargetRevision(entry) {
  const target = entry?.target;
  if (!target || typeof target !== "object") return null;
  if (typeof target.commit === "string" && target.commit) return target.commit;
  if (typeof target.version === "string" && target.version) return target.version;
  return null;
}

/**
 * Determine whether a `paseo plugin update --check --json` entry indicates an update is available.
 * @param {any} entry
 */
export function hasPluginUpdateAvailable(entry) {
  const outcome = String(entry?.outcome || "").toLowerCase();
  if (outcome === "current" || outcome === "up-to-date" || outcome === "skipped") {
    return false;
  }
  const currentRev = entry?.current?.currentRevision ?? null;
  const targetRev = extractTargetRevision(entry);
  if (targetRev && currentRev && targetRev !== currentRev) {
    return true;
  }
  return outcome === "available" || outcome === "update" || outcome === "update-available";
}

/**
 * Schedule a detached self-update of paseo-fleet-sync so the RPC response finishes before reload.
 * @param {string} cliPath
 * @param {string} selfId
 * @param {NodeJS.ProcessEnv} env
 * @param {string | null} [targetRef]
 */
function scheduleDetachedSelfUpdate(cliPath, selfId, env, targetRef = null) {
  const args = ["plugin", "update", selfId];
  if (targetRef) {
    args.push("--ref", targetRef);
  }
  args.push("--yes");
  const script = [
    'const { spawn } = require("node:child_process");',
    "const cli = process.argv[1];",
    "const args = JSON.parse(process.argv[2]);",
    "setTimeout(() => {",
    '  const child = spawn(cli, args, { stdio: "ignore" });',
    "  child.unref();",
    "}, 1000);",
  ].join("\n");
  const launcher = spawn(process.execPath, ["-e", script, cliPath, JSON.stringify(args)], {
    detached: true,
    stdio: "ignore",
    env,
  });
  launcher.unref();
}

/**
 * Check or update all enabled managed plugins on this host.
 * @param {object} [rawOpts]
 * @param {{ checkOnly?: boolean; includeSelf?: boolean; detachedSelfUpdate?: boolean }} [updateOpts]
 */
export async function updateInstalledPlugins(rawOpts = {}, updateOpts = {}) {
  const opts = resolveRuntimeOptions(rawOpts);
  const env = buildEnrichedEnv(opts.homeDir);
  const checkOnly = Boolean(updateOpts.checkOnly);
  const includeSelf = updateOpts.includeSelf !== false;
  const detachedSelfUpdate = updateOpts.detachedSelfUpdate !== false;

  const host = await checkHostHealth(opts.cliPath, env, opts.homeDir, opts.paseoHome);
  if (host.error || !host.cliPath) {
    throw new Error(host.error || "Paseo CLI is unavailable");
  }
  if (host.versionMismatch) {
    throw new Error(
      `Paseo CLI (${host.cliVersion}) != running daemon (${host.daemonVersion}). Restart the Paseo daemon on ${host.hostname} before updating plugins.`,
    );
  }

  const selfId = fs.existsSync(path.join(opts.repoPath, "manifest.json"))
    ? readManifest(opts.repoPath).selfPluginId || DEFAULT_SELF_PLUGIN_ID
    : DEFAULT_SELF_PLUGIN_ID;

  const installed = await listInstalledPlugins(host.cliPath, env);
  const enabledById = new Map(
    installed.filter((p) => p.enabled).map((p) => [p.id, p]),
  );

  const checkRes = await runCmd(
    host.cliPath,
    ["plugin", "update", "--all", "--check", "--json"],
    { env, timeoutMs: 120_000 },
  );
  const entries = JSON.parse(checkRes.stdout);
  if (!Array.isArray(entries)) {
    throw new Error("Unexpected output from `paseo plugin update --all --check --json`");
  }

  const items = [];
  let updatedCount = 0;
  let availableCount = 0;
  let selfNeedsUpdate = false;

  for (const entry of entries) {
    const id = String(entry?.id || "");
    if (!id || !enabledById.has(id)) continue;
    const plugin = enabledById.get(id);
    const kind = plugin?.installation?.identity?.kind ?? null;
    const isSelf = id === selfId;
    const currentRevision = entry?.current?.currentRevision ?? null;
    const targetRevision = extractTargetRevision(entry);

    if (kind === "directory") {
      items.push({
        id,
        isSelf,
        status: "skipped",
        currentRevision,
        targetRevision,
        detail: "Local directory plugin (managed manually)",
      });
      continue;
    }

    if (!hasPluginUpdateAvailable(entry)) {
      items.push({
        id,
        isSelf,
        status: "current",
        currentRevision,
        targetRevision,
        detail: "Already up to date",
      });
      continue;
    }

    availableCount += 1;
    const revSummary = `${String(currentRevision || "?").slice(0, 8)} -> ${String(targetRevision || "?").slice(0, 8)}`;

    if (checkOnly) {
      items.push({
        id,
        isSelf,
        status: "available",
        currentRevision,
        targetRevision,
        detail: `Update available (${revSummary})`,
      });
      continue;
    }

    if (isSelf) {
      if (!includeSelf) {
        items.push({
          id,
          isSelf: true,
          status: "skipped",
          currentRevision,
          targetRevision,
          detail: `Self-update skipped (${revSummary})`,
        });
      } else {
        selfNeedsUpdate = true;
        items.push({
          id,
          isSelf: true,
          status: detachedSelfUpdate ? "scheduled" : "updated",
          currentRevision,
          targetRevision,
          detail: detachedSelfUpdate
            ? `Self-update scheduled (${revSummary})`
            : `Updated (${revSummary})`,
        });
      }
      continue;
    }

    try {
      logInfo(`Updating plugin ${id} (${revSummary})`);
      await runCmd(host.cliPath, ["plugin", "update", id, "--yes", "--json"], {
        env,
        timeoutMs: 180_000,
      });
      updatedCount += 1;
      items.push({
        id,
        isSelf: false,
        status: "updated",
        currentRevision,
        targetRevision,
        detail: `Updated (${revSummary})`,
      });
    } catch (err) {
      items.push({
        id,
        isSelf: false,
        status: "error",
        currentRevision,
        targetRevision,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let selfUpdateScheduled = false;
  if (!checkOnly && selfNeedsUpdate) {
    if (detachedSelfUpdate) {
      logInfo(`Scheduling detached self-update for ${selfId}`);
      scheduleDetachedSelfUpdate(host.cliPath, selfId, env);
      selfUpdateScheduled = true;
    } else {
      logInfo(`Updating self plugin ${selfId}`);
      await runCmd(host.cliPath, ["plugin", "update", selfId, "--yes", "--json"], {
        env,
        timeoutMs: 180_000,
      });
      updatedCount += 1;
    }
  }

  const inspectAfter = await inspectHost(rawOpts, false);
  const hasErrors = items.some((i) => i.status === "error");
  let message;
  if (checkOnly) {
    message =
      availableCount === 0
        ? "All enabled plugins are up to date."
        : `${availableCount} enabled plugin(s) have updates available.`;
  } else if (updatedCount === 0 && !selfUpdateScheduled && !hasErrors) {
    message = "All enabled plugins are already up to date.";
  } else {
    const parts = [];
    if (updatedCount > 0) parts.push(`Updated ${updatedCount} plugin(s)`);
    if (selfUpdateScheduled) parts.push("Fleet Sync self-update scheduled (reloading shortly)");
    if (hasErrors) parts.push("some plugins failed to update");
    message = parts.join("; ") + ".";
  }

  return {
    ok: !hasErrors,
    updatedCount,
    availableCount,
    selfUpdateScheduled,
    message,
    items,
    inspect: inspectAfter,
  };
}
