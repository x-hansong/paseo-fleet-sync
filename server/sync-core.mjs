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
export function writeFileAtomic(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, "utf8");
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
  return { homeDir, paseoHome, repoPath, repoUrl, cliPath, stateDir, syncPluginRevisions };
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
 * Compute desired plugin and setting plans without mutating anything.
 * @param {any} manifest
 * @param {any[]} installedPlugins
 * @param {{ repoPath: string; paseoHome: string; homeDir: string; syncPluginRevisions?: boolean }} ctx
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
  const relFiles = walkFilesRel(repoPluginSettingsRoot);

  for (const rel of relFiles) {
    const [pluginId, ...restParts] = rel.split("/");
    if (!pluginId || restParts.length === 0) continue;
    if (excludePlugins.has(pluginId)) continue;
    if (excludeFiles.has(rel)) continue;
    if (!enabledIdSet.has(pluginId)) continue;

    const repoFile = path.join(repoPluginSettingsRoot, rel);
    const targetFile = path.join(ctx.paseoHome, "plugin-settings", rel);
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

  return { pluginPlan, settingsPlan, extraInstalledPlugins };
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
    const localDir = path.join(localPluginSettingsRoot, pluginId);
    for (const rel of walkFilesRel(localDir)) {
      const fullRel = `${pluginId}/${rel}`;
      if (excludeFiles.has(fullRel)) continue;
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

  const snapshot = sortJsonDeep({
    plugins: {
      enabled: enabledIds,
      disabled: disabledIds,
      ...(syncPluginRevisions ? { revisions, selfRevision } : {}),
    },
    files,
  });
  const hash = createHash("sha256").update(JSON.stringify(snapshot), "utf8").digest("hex");
  return { hash, snapshot };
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
 * @param {{ stateDir: string; repoPath: string; homeDir: string; syncPluginRevisions?: boolean }} opts
 * @param {string} paseoHome
 * @param {NodeJS.ProcessEnv} env
 * @param {any} manifest
 * @param {any[]} installedPlugins
 * @param {{ lastOutcome?: string; lastMessage?: string | null; lastRunAt?: string; overrideSelfRevision?: string | null; pendingSelfRevision?: string | null }} [meta]
 */
async function recordSyncBaseline(opts, paseoHome, env, manifest, installedPlugins, meta = {}) {
  const fullCommit = await getFullHeadCommit(opts.repoPath, env);
  const shortCommit = fullCommit ? fullCommit.slice(0, 7) : null;
  const syncPluginRevisions = opts.syncPluginRevisions !== false;
  const { hash } = computeLocalSnapshot(manifest, installedPlugins, {
    paseoHome,
    homeDir: opts.homeDir,
    syncPluginRevisions,
    overrideSelfRevision: meta.overrideSelfRevision,
  });
  const prev = readSyncState(opts.stateDir);
  const now = new Date().toISOString();
  const next = {
    ...prev,
    baseline: {
      commit: fullCommit,
      shortCommit,
      snapshotVersion: SNAPSHOT_SCHEMA_VERSION,
      syncPluginRevisions,
      snapshotHash: hash,
      recordedAt: now,
    },
    pendingApplyCommit: null,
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
 * Inspect whether local plugins/settings changed since the last synced baseline.
 * @param {string} stateDir
 * @param {any} manifest
 * @param {any[]} installedPlugins
 * @param {{ paseoHome: string; homeDir: string; syncPluginRevisions?: boolean }} ctx
 */
export function evaluateLocalBaseline(stateDir, manifest, installedPlugins, ctx) {
  const syncPluginRevisions = ctx.syncPluginRevisions !== false;
  const syncState = readSyncState(stateDir);
  const current = computeLocalSnapshot(manifest, installedPlugins, {
    ...ctx,
    syncPluginRevisions,
  });
  const compatibleBaseline =
    Boolean(syncState.baseline?.snapshotHash) &&
    syncState.baseline?.snapshotVersion === SNAPSHOT_SCHEMA_VERSION &&
    Boolean(syncState.baseline?.syncPluginRevisions) === syncPluginRevisions;
  const localChanged = compatibleBaseline
    ? current.hash !== syncState.baseline.snapshotHash
    : false;
  return {
    syncState,
    current,
    hasBaseline: compatibleBaseline,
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
 * @param {object} [rawOpts]
 * @param {boolean} [fetchRemote]
 */
export async function inspectHost(rawOpts = {}, fetchRemote = false) {
  const opts = resolveRuntimeOptions(rawOpts);
  const env = buildEnrichedEnv(opts.homeDir);

  const host = await checkHostHealth(opts.cliPath, env, opts.homeDir, opts.paseoHome);
  const repo = await inspectRepo(opts.repoPath, opts.repoUrl, env, fetchRemote);
  const syncState = readSyncState(opts.stateDir);

  let plugins = [];
  let settings = [];
  let externalGitRepos = [];
  let extraInstalledPlugins = [];
  let blockReason = null;
  let localChangesDetected = false;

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
      const computed = computeDiffPlans(manifest, installed, {
        repoPath: opts.repoPath,
        paseoHome: host.paseoHome,
        homeDir: opts.homeDir,
        syncPluginRevisions: opts.syncPluginRevisions,
      });
      plugins = computed.pluginPlan;
      settings = computed.settingsPlan;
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
      });
      localChangesDetected = baselineEval.localChanged;
    } catch (err) {
      blockReason = err instanceof Error ? err.message : String(err);
    }
  }

  const pendingChangesCount =
    plugins.filter((p) => p.action !== "ok").length +
    settings.filter((s) => s.action !== "ok").length +
    externalGitRepos.filter((r) => r.action === "clone" || r.action === "pull").length;

  return {
    checkedAt: new Date().toISOString(),
    host,
    repo,
    plugins,
    settings,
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
  };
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
 */
function createBackupSnapshot(stateDir, hostname, reason, installedPlugins, targetFilePaths) {
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const backupId = `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
  const backupDir = path.join(stateDir, "backups", backupId);
  fs.mkdirSync(backupDir, { recursive: true });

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
  };

  writeFileAtomic(path.join(backupDir, "backup.json"), JSON.stringify(payload, null, 2) + "\n");
  logInfo(`Created backup ${backupId} (${files.length} files, ${plugins.length} plugins)`);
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

  const initial = await inspectHost(rawOpts, false);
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
  const pendingSettings = initial.settings.filter((s) => s.action !== "ok");
  const selfId = manifest.selfPluginId || DEFAULT_SELF_PLUGIN_ID;

  if (pendingPlugins.length === 0 && pendingSettings.length === 0) {
    const extRes = await syncExternalGitRepos(manifest, { homeDir: opts.homeDir, env });
    steps.push(...extRes.steps);
    const reloadedPlugins = [];
    for (const pluginId of [...extRes.pluginsToReload].sort()) {
      if (pluginId === selfId) continue;
      logInfo(`Reloading plugin ${pluginId} after external repo sync`);
      await runCmd(cliPath, ["plugin", "reload", pluginId], { env, timeoutMs: 60_000 });
      reloadedPlugins.push(pluginId);
      steps.push({ step: `reload:${pluginId}`, ok: true, detail: "Reloaded after external repo update" });
    }
    await recordSyncBaseline(opts, initial.host.paseoHome, env, manifest, installedBefore);
    const refreshed = await inspectHost(rawOpts, false);
    if (extRes.steps.length === 0) {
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
  const filesToBackup = pendingSettings.map((s) => s.targetPath);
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
  );
  steps.push({ step: "backup", ok: true, detail: `Backup created: ${backupId}` });

  const touchedPlugins = new Set();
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

  for (const s of pendingSettings) {
    const repoFile = path.join(opts.repoPath, s.repoPath);
    let content = fs.readFileSync(repoFile, "utf8");
    const extSpec = externalMap.get(s.repoPath);
    if (extSpec?.templateHome) {
      content = content.replaceAll("{{HOME}}", opts.homeDir);
    }
    const formatted = canonicalizeContent(content, s.targetPath);
    logInfo(`Writing setting ${s.label} -> ${s.targetPath}`);
    writeFileAtomic(s.targetPath, formatted);
    touchedPlugins.add(s.pluginId);
    steps.push({ step: `setting:${s.label}`, ok: true, detail: `${s.action} ${s.targetPath}` });
  }

  // 2b. Sync declared external Git repositories (clone missing / fast-forward pull clean repos)
  const extRes = await syncExternalGitRepos(manifest, { homeDir: opts.homeDir, env });
  steps.push(...extRes.steps);
  for (const pluginId of extRes.pluginsToReload) {
    touchedPlugins.add(pluginId);
  }

  // 3. Reload plugins whose settings changed
  const reloadedPlugins = [];
  for (const pluginId of [...touchedPlugins].sort()) {
    if (pluginId === selfId) continue;
    logInfo(`Reloading plugin ${pluginId}`);
    await runCmd(cliPath, ["plugin", "reload", pluginId], { env, timeoutMs: 60_000 });
    reloadedPlugins.push(pluginId);
    steps.push({ step: `reload:${pluginId}`, ok: true, detail: "Reloaded after settings update" });
  }

  // 4. Handle self plugin (paseo-fleet-sync) revision update last
  if (pendingSelfUpdateItem) {
    const desiredSelfRev = pendingSelfUpdateItem.desiredRevision || null;
    if (detachedSelfUpdate) {
      const installedNow = await listInstalledPlugins(cliPath, env);
      await recordSyncBaseline(opts, initial.host.paseoHome, env, manifest, installedNow, {
        overrideSelfRevision: desiredSelfRev,
        pendingSelfRevision: desiredSelfRev,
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
  await recordSyncBaseline(opts, initial.host.paseoHome, env, manifest, installedAfter);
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
    settings: existingManifest.settings,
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
    const localDir = path.join(localPluginSettingsRoot, pluginId);
    const repoDir = path.join(repoPluginSettingsRoot, pluginId);
    const exportedRels = new Set();

    for (const rel of walkFilesRel(localDir)) {
      const fullRel = `${pluginId}/${rel}`;
      if (excludeFiles.has(fullRel)) continue;
      exportedRels.add(rel);
      const srcFile = path.join(localDir, rel);
      const dstFile = path.join(repoDir, rel);
      const content = canonicalizeContent(fs.readFileSync(srcFile, "utf8"), srcFile);
      const prev = fs.existsSync(dstFile)
        ? canonicalizeContent(fs.readFileSync(dstFile, "utf8"), dstFile)
        : null;
      if (prev !== content) {
        writeFileAtomic(dstFile, content);
      }
    }

    // Remove stale files in repo for this enabled plugin if removed locally.
    if (fs.existsSync(repoDir)) {
      for (const rel of walkFilesRel(repoDir)) {
        if (!exportedRels.has(rel)) {
          fs.unlinkSync(path.join(repoDir, rel));
        }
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
    await recordSyncBaseline(opts, initial.host.paseoHome, env, nextManifestCore, installed);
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

  await recordSyncBaseline(opts, initial.host.paseoHome, env, nextManifestCore, installed);
  const inspectAfter = await inspectHost(rawOpts, false);
  return {
    ok: true,
    changedFiles,
    committed: true,
    pushed,
    commitHash,
    message: pushed
      ? `Committed ${commitHash} and pushed to remote.`
      : `Committed ${commitHash} locally (push skipped).`,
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

  for (const fileEntry of snapshot.files ?? []) {
    if (fileEntry.existed && typeof fileEntry.content === "string") {
      writeFileAtomic(fileEntry.targetPath, fileEntry.content);
      restoredFiles.push(`restored:${fileEntry.targetPath}`);
    } else if (!fileEntry.existed && fs.existsSync(fileEntry.targetPath)) {
      fs.unlinkSync(fileEntry.targetPath);
      restoredFiles.push(`removed:${fileEntry.targetPath}`);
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

  if (input.remoteChanged && input.localChanged) {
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

  if (!input.remoteChanged && (input.localChanged || input.localRepoAhead)) {
    return input.allowExportPush
      ? { action: "export-push", reason: "Local plugin or settings changes detected" }
      : { action: "skip", reason: "Local changes detected (auto-export disabled)" };
  }

  if (!input.baselineCommitMatchesHead && input.pendingChangesCount > 0) {
    return input.allowPullApply
      ? { action: "pull-apply", pullFirst: false, reason: "Repository HEAD advanced ahead of host baseline" }
      : { action: "skip", reason: "Repository HEAD has unapplied changes (auto-pull disabled)" };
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
      remoteChanged: initial.repo.behind > 0,
      localRepoAhead: initial.repo.ahead > 0,
      pendingChangesCount: initial.pendingChangesCount,
      baselineCommitMatchesHead:
        !fullHead || !evalState.syncState.baseline?.commit || evalState.syncState.baseline.commit === fullHead,
      resumingInterruptedApply:
        pendingSelfRetry ||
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
      await recordSyncBaseline(opts, initial.host.paseoHome, env, manifest, installed, {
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
