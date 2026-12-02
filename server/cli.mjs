#!/usr/bin/env node
import {
  applySync,
  cloneOrPullRepo,
  exportAndPush,
  inspectHost,
  listBackups,
  restoreBackup,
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
    } else if (token === "--no-push") {
      flags.push = false;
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
  inspect [--fetch]                 Show host status, repo status, and pending diff
  pull                              Clone config repo if missing, or git pull --ff-only
  apply [--pull]                    Backup, converge plugins & settings, reload changed plugins
  export [--no-push] [-m <msg>]     Export current host plugins & settings to repo and push
  backups                           List local backup snapshots
  restore <backupId>                Restore settings and plugin enabled states from backup

Options:
  --repo <path>                     Local sync config repo path (default: ~/.config/paseo/sync-config)
  --url <git-url>                   Git remote URL when cloning
  --cli <path>                      Explicit path to paseo CLI binary
  --paseo-home <path>               Override PASEO_HOME
  --json                            Print raw JSON output
`);
}

function printInspect(res) {
  console.log(`Host:   ${res.host.hostname} (CLI ${res.host.cliVersion || "?"} / Daemon ${res.host.daemonVersion || "?"})`);
  console.log(`Home:   ${res.host.paseoHome}`);
  console.log(`Repo:   ${res.repo.repoPath} (${res.repo.branch || "uninitialized"} @ ${res.repo.headCommit || "-"})`);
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
    console.log(`  [${tag.padEnd(6)}] ${s.label} — ${s.summary}`);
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
    const res = await applySync(opts, { pullFirst: flags.pullFirst });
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
