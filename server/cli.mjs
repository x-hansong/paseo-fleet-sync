#!/usr/bin/env node
import {
  applySync,
  cloneOrPullRepo,
  exportAndPush,
  inspectHost,
  listBackups,
  restoreBackup,
  runMutualSyncCycle,
  updateInstalledPlugins,
} from "./sync-core.mjs";

function parseArgs(argv) {
  const args = [...argv];
  const command = args.shift() || "inspect";
  const opts = {};
  const flags = {
    json: false,
    fetch: false,
    pullFirst: false,
    push: true,
    allowPull: true,
    allowPush: true,
    force: false,
    checkOnly: false,
    includeSelf: true,
    commitMessage: "",
    backupId: "",
  };

  while (args.length > 0) {
    const token = args.shift();
    if (token === "--repo") {
      opts.repoPath = args.shift();
    } else if (token === "--url") {
      opts.repoUrl = args.shift();
    } else if (token === "--cli") {
      opts.cliPath = args.shift();
    } else if (token === "--paseo-home") {
      opts.paseoHome = args.shift();
    } else if (token === "--json") {
      flags.json = true;
    } else if (token === "--fetch") {
      flags.fetch = true;
    } else if (token === "--pull") {
      flags.pullFirst = true;
    } else if (token === "--no-pull") {
      flags.allowPull = false;
    } else if (token === "--no-push") {
      flags.push = false;
      flags.allowPush = false;
    } else if (token === "--force") {
      flags.force = true;
    } else if (token === "--check") {
      flags.checkOnly = true;
    } else if (token === "--no-self") {
      flags.includeSelf = false;
    } else if (token === "--no-revisions") {
      opts.syncPluginRevisions = false;
    } else if (token === "--no-profiles") {
      opts.syncAgentProfiles = false;
    } else if (token === "--message" || token === "-m") {
      flags.commitMessage = args.shift() || "";
    } else if (token === "--help" || token === "-h") {
      return { command: "help", opts, flags };
    } else if (!token.startsWith("-") && !flags.backupId) {
      flags.backupId = token;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return { command, opts, flags };
}

function printHelp() {
  console.log(`paseo-fleet-sync CLI

Usage:
  node server/cli.mjs <command> [options]

Commands:
  inspect [--fetch]                     Show host status, repo status, and pending diff
  sync [--no-pull] [--no-push]          Run one 3-way mutual sync cycle (safe pull/apply or export/push)
  pull                                  Clone config repo if missing, or git pull --ff-only
  apply [--pull]                        Backup, converge plugins & settings, reload changed plugins
  export [--no-push] [--force] [-m msg] Export current host plugins & settings to repo and push
  update-plugins [--check] [--no-self]  Check or update all enabled managed plugins on this host
  backups                               List local backup snapshots
  restore <backupId>                    Restore settings and plugin enabled states from backup

Options:
  --repo <path>                         Local sync config repo path (default: ~/.config/paseo/sync-config)
  --url <git-url>                       Git remote URL when cloning
  --cli <path>                          Explicit path to paseo CLI binary
  --paseo-home <path>                   Override PASEO_HOME
  --no-revisions                        Skip plugin revision tracking/convergence
  --no-profiles                         Skip selective daemon.agentProfiles sync
  --json                                Print raw JSON output
`);
}

function printInspect(res) {
  console.log(`Host:   ${res.host.hostname} (CLI ${res.host.cliVersion || "?"} / Daemon ${res.host.daemonVersion || "?"})`);
  console.log(`Home:   ${res.host.paseoHome}`);
  console.log(`Repo:   ${res.repo.repoPath} (${res.repo.branch || "uninitialized"} @ ${res.repo.headCommit || "-"})`);
  if (res.autoSync) {
    console.log(
      `Sync:   baseline=${res.autoSync.baselineCommit || "-"} localChanged=${res.autoSync.localChangesDetected} lastOutcome=${res.autoSync.lastOutcome}`,
    );
  }
  if (res.repo.dirty) {
    console.log(`Dirty:  ${res.repo.dirtyFiles.join(", ")}`);
  }
  if (res.blockReason) {
    console.log(`BLOCK:  ${res.blockReason}`);
  }
  console.log(`\nPlugins (${res.plugins.length}):`);
  for (const p of res.plugins) {
    const tag = p.action === "ok" ? "OK" : p.action.toUpperCase();
    console.log(`  [${tag.padEnd(14)}] ${p.id} (${p.desired}) — ${p.detail}`);
  }
  console.log(`\nSettings (${res.settings.length}):`);
  for (const s of res.settings) {
    const tag = s.action === "ok" ? "OK" : s.action.toUpperCase();
    console.log(`  [${tag.padEnd(10)}] ${s.label} — ${s.summary}`);
  }
  if (Array.isArray(res.agentProfiles) && res.agentProfiles.length > 0) {
    console.log(`\nAgent Profiles (${res.agentProfiles.length}):`);
    for (const p of res.agentProfiles) {
      const tag = p.action === "ok" ? "OK" : p.action.toUpperCase();
      console.log(`  [${tag.padEnd(6)}] ${p.name} (${p.model ? `${p.provider}/${p.model}` : p.provider}) — ${p.detail}`);
    }
  }
  if (Array.isArray(res.externalGitRepos) && res.externalGitRepos.length > 0) {
    console.log(`\nExternal Git Repos (${res.externalGitRepos.length}):`);
    for (const r of res.externalGitRepos) {
      const tag = r.action === "ok" ? "OK" : r.action.toUpperCase();
      console.log(`  [${tag.padEnd(6)}] ${r.id} (${r.targetPath}) — ${r.detail}`);
    }
  }
  console.log(`\nPending changes: ${res.pendingChangesCount}`);
}

async function main() {
  const { command, opts, flags } = parseArgs(process.argv.slice(2));
  if (command === "help") {
    printHelp();
    return;
  }

  if (command === "inspect" || command === "diff") {
    const res = await inspectHost(opts, flags.fetch);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      printInspect(res);
    }
    return;
  }

  if (command === "sync") {
    const res = await runMutualSyncCycle(opts, {
      allowPullApply: flags.allowPull,
      allowExportPush: flags.allowPush,
      detachedSelfUpdate: false,
      reason: "cli",
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[${res.outcome}] ${res.message}`);
      for (const step of res.steps) {
        console.log(`  [${step.ok ? "OK" : "FAIL"}] ${step.step}: ${step.detail}`);
      }
      console.log(`Pending changes: ${res.inspect.pendingChangesCount}`);
    }
    if (!res.ok) process.exit(1);
    return;
  }

  if (command === "pull") {
    const res = await cloneOrPullRepo(opts);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.message);
      printInspect(res.inspect);
    }
    return;
  }

  if (command === "apply") {
    const res = await applySync(opts, {
      pullFirst: flags.pullFirst,
      detachedSelfUpdate: false,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      for (const step of res.steps) {
        console.log(`  [${step.ok ? "OK" : "FAIL"}] ${step.step}: ${step.detail}`);
      }
      if (res.backupId) {
        console.log(`Backup ID: ${res.backupId}`);
      }
      console.log(`Pending changes after apply: ${res.inspect.pendingChangesCount}`);
    }
    return;
  }

  if (command === "export") {
    const res = await exportAndPush(opts, {
      push: flags.push,
      force: flags.force,
      commitMessage: flags.commitMessage,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.message);
      if (res.changedFiles.length > 0) {
        console.log("Changed files:");
        for (const f of res.changedFiles) console.log(`  ${f}`);
      }
    }
    return;
  }

  if (command === "update-plugins") {
    const res = await updateInstalledPlugins(opts, {
      checkOnly: flags.checkOnly,
      includeSelf: flags.includeSelf,
      detachedSelfUpdate: false,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.message);
      for (const item of res.items) {
        console.log(`  [${item.status.toUpperCase().padEnd(9)}] ${item.id} — ${item.detail}`);
      }
    }
    if (!res.ok) process.exit(1);
    return;
  }

  if (command === "backups") {
    const backups = listBackups(opts);
    if (flags.json) {
      console.log(JSON.stringify(backups, null, 2));
    } else if (backups.length === 0) {
      console.log("No local backups found.");
    } else {
      for (const b of backups) {
        console.log(
          `${b.id}  ${b.createdAt}  host=${b.hostname}  files=${b.filesCount}  plugins=${b.pluginsCount}`,
        );
      }
    }
    return;
  }

  if (command === "restore") {
    if (!flags.backupId) {
      throw new Error("Usage: node server/cli.mjs restore <backupId>");
    }
    const res = await restoreBackup(flags.backupId, opts);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Restored backup ${res.backupId}`);
      for (const f of res.restoredFiles) console.log(`  ${f}`);
      for (const p of res.restoredPlugins) console.log(`  ${p}`);
    }
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
