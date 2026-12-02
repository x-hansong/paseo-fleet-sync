import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_SELF_PLUGIN_ID = "paseo-fleet-sync";
export const DEFAULT_REPO_REL_PATH = path.join(".config", "paseo", "sync-config");
export const DEFAULT_REPO_URL = "";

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
  return { homeDir, paseoHome, repoPath, repoUrl, cliPath, stateDir };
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
 * Compute desired plugin and setting plans without mutating anything.
 * @param {any} manifest
 * @param {any[]} installedPlugins
 * @param {{ repoPath: string; paseoHome: string; homeDir: string }} ctx
 */
export function computeDiffPlans(manifest, installedPlugins, ctx) {
  const selfId = manifest.selfPluginId || DEFAULT_SELF_PLUGIN_ID;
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
        detail: "Enable installed plugin",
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
        detail: `Running (${currentKind || "installed"})`,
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
 * Inspect current host, config repo, and pending sync diff.
 * @param {object} [rawOpts]
 * @param {boolean} [fetchRemote]
 */
export async function inspectHost(rawOpts = {}, fetchRemote = false) {
  const opts = resolveRuntimeOptions(rawOpts);
  const env = buildEnrichedEnv(opts.homeDir);

  const host = await checkHostHealth(opts.cliPath, env, opts.homeDir, opts.paseoHome);
  const repo = await inspectRepo(opts.repoPath, opts.repoUrl, env, fetchRemote);

  let plugins = [];
  let settings = [];
  let extraInstalledPlugins = [];
  let blockReason = null;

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
      });
      plugins = computed.pluginPlan;
      settings = computed.settingsPlan;
      extraInstalledPlugins = computed.extraInstalledPlugins;
    } catch (err) {
      blockReason = err instanceof Error ? err.message : String(err);
    }
  }

  const pendingChangesCount =
    plugins.filter((p) => p.action !== "ok").length +
    settings.filter((s) => s.action !== "ok").length;

  return {
    checkedAt: new Date().toISOString(),
    host,
    repo,
    plugins,
    settings,
    extraInstalledPlugins,
    pendingChangesCount,
    canApply: blockReason === null,
    blockReason,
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
 * Apply manifest plugins and whitelisted settings to this host.
 * @param {object} [rawOpts]
 * @param {{ pullFirst?: boolean }} [applyOpts]
 */
export async function applySync(rawOpts = {}, applyOpts = {}) {
  const opts = resolveRuntimeOptions(rawOpts);
  const env = buildEnrichedEnv(opts.homeDir);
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

  if (pendingPlugins.length === 0 && pendingSettings.length === 0) {
    steps.push({ step: "noop", ok: true, detail: "Host is already in sync with repository" });
    return {
      ok: true,
      backupId: null,
      steps,
      reloadedPlugins: [],
      inspect: initial,
    };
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

  // 1. Apply plugin install / enable / disable / migrate-to-git
  for (const item of pendingPlugins) {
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

  // 3. Reload plugins whose settings changed
  const reloadedPlugins = [];
  for (const pluginId of [...touchedPlugins].sort()) {
    if (pluginId === (manifest.selfPluginId || DEFAULT_SELF_PLUGIN_ID)) continue;
    logInfo(`Reloading plugin ${pluginId}`);
    await runCmd(cliPath, ["plugin", "reload", pluginId], { env, timeoutMs: 60_000 });
    reloadedPlugins.push(pluginId);
    steps.push({ step: `reload:${pluginId}`, ok: true, detail: "Reloaded after settings update" });
  }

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
    const remoteRes = await runCmd("git", ["-C", identity.path, "remote", "get-url", "origin"], {
      env,
      timeoutMs: 10_000,
    });
    const remote = remoteRes.stdout.trim();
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
 * @param {{ push?: boolean; commitMessage?: string }} [exportOpts]
 */
export async function exportAndPush(rawOpts = {}, exportOpts = {}) {
  const opts = resolveRuntimeOptions(rawOpts);
  const env = buildEnrichedEnv(opts.homeDir);

  const initial = await inspectHost(rawOpts, false);
  if (initial.host.error || !initial.host.cliPath) {
    throw new Error(initial.host.error || "Paseo CLI is unavailable");
  }
  if (!initial.repo.exists || !initial.repo.isGitRepo) {
    throw new Error(
      `Sync config repository does not exist at ${opts.repoPath}. Clone it first.`,
    );
  }

  const cliPath = initial.host.cliPath;
  const installed = await listInstalledPlugins(cliPath, env);

  const existingManifest = initial.repo.hasManifest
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

  for (const plugin of [...installed].sort((a, b) => a.id.localeCompare(b.id))) {
    if (plugin.id === selfId) continue;
    if (plugin.enabled) {
      enabledIdSet.add(plugin.id);
      disabledSet.delete(plugin.id);
      enabledEntries.push(await deriveInstallSpec(plugin, prevEnabledById, env));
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
    const inspectAfter = await inspectHost(rawOpts, false);
    return {
      ok: true,
      changedFiles: [],
      committed: false,
      pushed: false,
      commitHash: inspectAfter.repo.headCommit,
      message: "No changes to export; repository already matches this host.",
      inspect: inspectAfter,
    };
  }

  // Stamp updatedAt/updatedBy when settings changed even if manifest core did not.
  nextManifestCore.updatedAt = new Date().toISOString();
  nextManifestCore.updatedBy = initial.host.hostname;
  writeFileAtomic(manifestPath, JSON.stringify(nextManifestCore, null, 2) + "\n");

  const doPush = exportOpts.push !== false;
  const commitMsg =
    (exportOpts.commitMessage || "").trim() ||
    `sync(${initial.host.hostname}): update plugins and settings`;

  await runCmd("git", ["-C", opts.repoPath, "add", "-A"], { env, timeoutMs: 15_000 });
  await runCmd("git", ["-C", opts.repoPath, "commit", "-m", commitMsg], {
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
    logInfo(`Pushing ${commitHash} from ${opts.repoPath}`);
    await runCmd("git", ["-C", opts.repoPath, "push"], { env, timeoutMs: 60_000 });
    pushed = true;
  }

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
