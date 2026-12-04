import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  canonicalizeContent,
  computeDiffPlans,
  computeLocalSnapshot,
  decideMutualSyncAction,
  expandHome,
  hasPluginUpdateAvailable,
  inspectExternalGitRepos,
  isUnsyncableLocalDirectoryPlugin,
  syncExternalGitRepos,
} from "../server/sync-core.mjs";

test("expandHome expands {{HOME}} and leading tilde", () => {
  assert.equal(expandHome("{{HOME}}/.config/paseo/x.json", "/Users/alice"), "/Users/alice/.config/paseo/x.json");
  assert.equal(expandHome("~/foo/bar", "/home/bob"), "/home/bob/foo/bar");
});

test("canonicalizeContent normalizes JSON key order and whitespace", () => {
  const a = canonicalizeContent('{"b":1,"a":{"y":2,"x":3}}', "test.json");
  const b = canonicalizeContent('{\n  "a": {\n    "x": 3,\n    "y": 2\n  },\n  "b": 1\n}\n', "test.json");
  assert.equal(a, b);
});

test("computeDiffPlans computes install, enable, disable, migrate-to-git, and settings diffs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-fleet-sync-test-"));
  const homeDir = path.join(tmp, "home");
  const paseoHome = path.join(homeDir, ".paseo");
  const repoPath = path.join(tmp, "repo");

  fs.mkdirSync(path.join(repoPath, "settings", "plugin-settings", "better-paseo"), { recursive: true });
  fs.mkdirSync(path.join(repoPath, "settings", "plugin-settings", "turn-speed"), { recursive: true });
  fs.mkdirSync(path.join(repoPath, "settings", "external"), { recursive: true });
  fs.mkdirSync(path.join(paseoHome, "plugin-settings", "better-paseo"), { recursive: true });

  fs.writeFileSync(
    path.join(repoPath, "settings", "plugin-settings", "better-paseo", "presentation.json"),
    JSON.stringify({ version: 1, values: { a: 1, b: 2 } }),
  );
  // Excluded runtime file should never appear in settings plan.
  fs.writeFileSync(
    path.join(repoPath, "settings", "plugin-settings", "turn-speed", "meter-state.json"),
    JSON.stringify({ version: 1, values: { calibration: {} } }),
  );
  fs.writeFileSync(
    path.join(repoPath, "settings", "external", "prompt-manager.json.tmpl"),
    JSON.stringify({ directory: "{{HOME}}/.config/paseo/prompt-lib", gitEnabled: true }),
  );
  // Existing local better-paseo config has identical content with different key order -> ok.
  fs.writeFileSync(
    path.join(paseoHome, "plugin-settings", "better-paseo", "presentation.json"),
    JSON.stringify({ values: { b: 2, a: 1 }, version: 1 }),
  );

  const manifest = {
    schemaVersion: 1,
    selfPluginId: "paseo-fleet-sync",
    plugins: {
      enabled: [
        { id: "better-paseo", installSpec: "roundreddot/better-paseo" },
        { id: "paseo-ref-fork", installSpec: "github:x-hansong/paseo-ref-fork", ref: "main" },
        { id: "skills", installSpec: "gpambrozio/skills" },
      ],
      disabled: ["paseo-cafe", "spaces"],
    },
    settings: {
      pluginSettings: {
        excludePlugins: ["paseo-fleet-sync"],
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

  const installed = [
    { id: "better-paseo", enabled: false, status: "disabled", installation: { identity: { kind: "git" } } },
    { id: "paseo-ref-fork", enabled: true, status: "running", installation: { identity: { kind: "directory" } } },
    { id: "paseo-cafe", enabled: true, status: "running", installation: { identity: { kind: "npm" } } },
    { id: "paseo-fleet-sync", enabled: true, status: "running", installation: { identity: { kind: "git" } } },
  ];

  const { pluginPlan, settingsPlan } = computeDiffPlans(manifest, installed, {
    repoPath,
    paseoHome,
    homeDir,
  });

  const byId = Object.fromEntries(pluginPlan.map((p) => [p.id, p.action]));
  assert.equal(byId["better-paseo"], "enable");
  assert.equal(byId["paseo-ref-fork"], "migrate-to-git");
  assert.equal(byId["skills"], "install");
  assert.equal(byId["paseo-cafe"], "disable");
  assert.equal(byId["spaces"], "ok");

  const sByLabel = Object.fromEntries(settingsPlan.map((s) => [s.label, s.action]));
  assert.equal(sByLabel["plugin-settings/better-paseo/presentation.json"], "ok");
  assert.equal(sByLabel["prompt-manager"], "create");
  assert.equal(sByLabel["plugin-settings/turn-speed/meter-state.json"], undefined);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("computeLocalSnapshot is deterministic across hosts, key order, excluded files, and {{HOME}}", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-fleet-sync-snap-"));
  const homeA = path.join(tmp, "home-a");
  const homeB = path.join(tmp, "home-b");
  const paseoA = path.join(homeA, ".paseo");
  const paseoB = path.join(homeB, ".paseo");

  fs.mkdirSync(path.join(paseoA, "plugin-settings", "better-paseo"), { recursive: true });
  fs.mkdirSync(path.join(paseoA, "plugin-settings", "turn-speed"), { recursive: true });
  fs.mkdirSync(path.join(paseoA, "plugin-settings", "paseo-fleet-sync"), { recursive: true });
  fs.mkdirSync(path.join(homeA, ".config", "paseo"), { recursive: true });

  fs.mkdirSync(path.join(paseoB, "plugin-settings", "better-paseo"), { recursive: true });
  fs.mkdirSync(path.join(paseoB, "plugin-settings", "turn-speed"), { recursive: true });
  fs.mkdirSync(path.join(paseoB, "plugin-settings", "paseo-fleet-sync"), { recursive: true });
  fs.mkdirSync(path.join(homeB, ".config", "paseo"), { recursive: true });

  fs.writeFileSync(
    path.join(paseoA, "plugin-settings", "better-paseo", "presentation.json"),
    JSON.stringify({ version: 1, values: { a: 1, b: true } }),
  );
  fs.writeFileSync(
    path.join(paseoB, "plugin-settings", "better-paseo", "presentation.json"),
    JSON.stringify({ values: { b: true, a: 1 }, version: 1 }),
  );
  // Excluded files differ across hosts -> must not change snapshot hash.
  fs.writeFileSync(
    path.join(paseoA, "plugin-settings", "turn-speed", "meter-state.json"),
    JSON.stringify({ tokPerSec: 120 }),
  );
  fs.writeFileSync(
    path.join(paseoB, "plugin-settings", "turn-speed", "meter-state.json"),
    JSON.stringify({ tokPerSec: 45 }),
  );
  fs.writeFileSync(
    path.join(paseoA, "plugin-settings", "paseo-fleet-sync", "fleet-sync.json"),
    JSON.stringify({ repoUrl: "git@github.com:a/b.git" }),
  );
  fs.writeFileSync(
    path.join(paseoB, "plugin-settings", "paseo-fleet-sync", "fleet-sync.json"),
    JSON.stringify({ repoUrl: "https://github.com/a/b.git" }),
  );
  // External templated file has different HOME paths -> should normalize identically.
  fs.writeFileSync(
    path.join(homeA, ".config", "paseo", "prompt-manager.json"),
    JSON.stringify({ directory: `${homeA}/.config/paseo/prompt-lib`, syncMode: "changes" }),
  );
  fs.writeFileSync(
    path.join(homeB, ".config", "paseo", "prompt-manager.json"),
    JSON.stringify({ syncMode: "changes", directory: `${homeB}/.config/paseo/prompt-lib` }),
  );

  const manifest = {
    schemaVersion: 1,
    selfPluginId: "paseo-fleet-sync",
    plugins: {
      enabled: [
        { id: "better-paseo", installSpec: "roundreddot/better-paseo" },
        { id: "turn-speed", installSpec: "drenalol/turn-speed" },
      ],
      disabled: ["paseo-cafe", "spaces"],
    },
    settings: {
      pluginSettings: {
        excludePlugins: ["paseo-fleet-sync"],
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

  // Host A has paseo-cafe installed & disabled; Host B does not have it installed at all.
  const installedA = [
    { id: "better-paseo", enabled: true },
    { id: "turn-speed", enabled: true },
    { id: "paseo-cafe", enabled: false },
    { id: "paseo-fleet-sync", enabled: true },
  ];
  const installedB = [
    { id: "turn-speed", enabled: true },
    { id: "better-paseo", enabled: true },
    { id: "paseo-fleet-sync", enabled: true },
  ];

  const snapA = computeLocalSnapshot(manifest, installedA, { paseoHome: paseoA, homeDir: homeA });
  const snapB = computeLocalSnapshot(manifest, installedB, { paseoHome: paseoB, homeDir: homeB });
  assert.equal(snapA.hash, snapB.hash);

  // Changing a synced setting on Host B changes the snapshot hash.
  fs.writeFileSync(
    path.join(paseoB, "plugin-settings", "better-paseo", "presentation.json"),
    JSON.stringify({ version: 1, values: { a: 2, b: true } }),
  );
  const snapBModified = computeLocalSnapshot(manifest, installedB, {
    paseoHome: paseoB,
    homeDir: homeB,
  });
  assert.notEqual(snapA.hash, snapBModified.hash);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("decideMutualSyncAction enforces safe 3-way mutual sync rules", () => {
  // Unseeded host that is already in sync -> seed baseline, never blind push.
  assert.equal(
    decideMutualSyncAction({
      hasBaseline: false,
      localChanged: false,
      remoteChanged: false,
      localRepoAhead: false,
      pendingChangesCount: 0,
      baselineCommitMatchesHead: true,
      resumingInterruptedApply: false,
      allowPullApply: true,
      allowExportPush: true,
    }).action,
    "seed-baseline",
  );

  // Unseeded host with pending differences -> pull & apply from repo, never overwrite fleet.
  assert.equal(
    decideMutualSyncAction({
      hasBaseline: false,
      localChanged: false,
      remoteChanged: true,
      localRepoAhead: false,
      pendingChangesCount: 2,
      baselineCommitMatchesHead: true,
      resumingInterruptedApply: false,
      allowPullApply: true,
      allowExportPush: true,
    }).action,
    "pull-apply",
  );

  // Only remote changed -> pull & apply.
  assert.equal(
    decideMutualSyncAction({
      hasBaseline: true,
      localChanged: false,
      remoteChanged: true,
      localRepoAhead: false,
      pendingChangesCount: 0,
      baselineCommitMatchesHead: true,
      resumingInterruptedApply: false,
      allowPullApply: true,
      allowExportPush: true,
    }).action,
    "pull-apply",
  );

  // Only local changed -> export & push.
  assert.equal(
    decideMutualSyncAction({
      hasBaseline: true,
      localChanged: true,
      remoteChanged: false,
      localRepoAhead: false,
      pendingChangesCount: 1,
      baselineCommitMatchesHead: true,
      resumingInterruptedApply: false,
      allowPullApply: true,
      allowExportPush: true,
    }).action,
    "export-push",
  );

  // Local changed while autoExportPush is off -> skip (never overwrite local edits!).
  assert.equal(
    decideMutualSyncAction({
      hasBaseline: true,
      localChanged: true,
      remoteChanged: false,
      localRepoAhead: false,
      pendingChangesCount: 1,
      baselineCommitMatchesHead: true,
      resumingInterruptedApply: false,
      allowPullApply: true,
      allowExportPush: false,
    }).action,
    "skip",
  );

  // Both remote and local changed -> conflict!
  assert.equal(
    decideMutualSyncAction({
      hasBaseline: true,
      localChanged: true,
      remoteChanged: true,
      localRepoAhead: false,
      pendingChangesCount: 1,
      baselineCommitMatchesHead: true,
      resumingInterruptedApply: false,
      allowPullApply: true,
      allowExportPush: true,
    }).action,
    "conflict",
  );

  // Interrupted apply resumes cleanly instead of flagging false conflict.
  assert.equal(
    decideMutualSyncAction({
      hasBaseline: true,
      localChanged: true,
      remoteChanged: false,
      localRepoAhead: false,
      pendingChangesCount: 2,
      baselineCommitMatchesHead: false,
      resumingInterruptedApply: true,
      allowPullApply: true,
      allowExportPush: true,
    }).action,
    "pull-apply",
  );

  // Everything unchanged -> in-sync.
  assert.equal(
    decideMutualSyncAction({
      hasBaseline: true,
      localChanged: false,
      remoteChanged: false,
      localRepoAhead: false,
      pendingChangesCount: 0,
      baselineCommitMatchesHead: true,
      resumingInterruptedApply: false,
      allowPullApply: true,
      allowExportPush: true,
    }).action,
    "in-sync",
  );
});

test("hasPluginUpdateAvailable detects git and npm update outcomes accurately", () => {
  assert.equal(
    hasPluginUpdateAvailable({
      outcome: "current",
      current: { currentRevision: "aaa" },
      target: { kind: "git", commit: "aaa" },
    }),
    false,
  );
  assert.equal(
    hasPluginUpdateAvailable({
      outcome: "available",
      current: { currentRevision: "aaa" },
      target: { kind: "git", commit: "bbb" },
    }),
    true,
  );
  assert.equal(
    hasPluginUpdateAvailable({
      outcome: "update",
      current: { currentRevision: "1.4.2" },
      target: { kind: "npm", version: "1.5.0" },
    }),
    true,
  );
  assert.equal(
    hasPluginUpdateAvailable({
      outcome: "skipped",
      current: { currentRevision: "aaa" },
      target: { kind: "git", commit: "bbb" },
    }),
    false,
  );
});

test("computeDiffPlans and computeLocalSnapshot track plugin revisions when syncPluginRevisions is enabled", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-fleet-sync-rev-"));
  const homeDir = path.join(tmp, "home");
  const paseoHome = path.join(homeDir, ".paseo");
  const repoPath = path.join(tmp, "repo");
  fs.mkdirSync(repoPath, { recursive: true });
  fs.mkdirSync(paseoHome, { recursive: true });

  const manifest = {
    schemaVersion: 1,
    selfPluginId: "paseo-fleet-sync",
    selfRevision: "2222222222222222222222222222222222222222",
    plugins: {
      enabled: [
        {
          id: "paseo-ref-fork",
          installSpec: "github:x-hansong/paseo-ref-fork",
          ref: "main",
          revision: "f9c89e59a544e43cfaf1545acfd982ff49e46169",
        },
        {
          id: "better-paseo",
          installSpec: "roundreddot/better-paseo",
          revision: "f0b9e27467cde184cc67ecfa31747f6250eaf6d3",
        },
      ],
      disabled: [],
    },
    settings: {
      pluginSettings: { excludePlugins: ["paseo-fleet-sync"], excludeFiles: [] },
      externalFiles: [],
    },
  };

  const installedOld = [
    {
      id: "paseo-ref-fork",
      enabled: true,
      status: "running",
      installation: {
        identity: { kind: "git" },
        currentRevision: "364458417d56aea2ab659e88326dd8cedd9f9c2a",
      },
    },
    {
      id: "better-paseo",
      enabled: true,
      status: "running",
      installation: {
        identity: { kind: "git", registry: { id: "roundreddot/better-paseo" } },
        currentRevision: "f0b9e27467cde184cc67ecfa31747f6250eaf6d3",
      },
    },
    {
      id: "paseo-fleet-sync",
      enabled: true,
      status: "running",
      installation: {
        identity: { kind: "git" },
        currentRevision: "1111111111111111111111111111111111111111",
      },
    },
  ];

  // With syncPluginRevisions=true: both paseo-ref-fork and paseo-fleet-sync show action="update".
  const diffEnabled = computeDiffPlans(manifest, installedOld, {
    repoPath,
    paseoHome,
    homeDir,
    syncPluginRevisions: true,
  });
  const byId = Object.fromEntries(diffEnabled.pluginPlan.map((p) => [p.id, p.action]));
  assert.equal(byId["paseo-ref-fork"], "update");
  assert.equal(byId["better-paseo"], "ok");
  assert.equal(byId["paseo-fleet-sync"], "update");

  // With syncPluginRevisions=false: revisions are ignored.
  const diffDisabled = computeDiffPlans(manifest, installedOld, {
    repoPath,
    paseoHome,
    homeDir,
    syncPluginRevisions: false,
  });
  const byIdOff = Object.fromEntries(diffDisabled.pluginPlan.map((p) => [p.id, p.action]));
  assert.equal(byIdOff["paseo-ref-fork"], "ok");
  assert.equal(byIdOff["paseo-fleet-sync"], undefined);

  // Snapshot changes when a plugin's installed revision changes (with syncPluginRevisions=true).
  const installedNew = installedOld.map((p) =>
    p.id === "paseo-ref-fork"
      ? {
          ...p,
          installation: {
            ...p.installation,
            currentRevision: "f9c89e59a544e43cfaf1545acfd982ff49e46169",
          },
        }
      : p,
  );
  const snapOld = computeLocalSnapshot(manifest, installedOld, {
    paseoHome,
    homeDir,
    syncPluginRevisions: true,
  });
  const snapNew = computeLocalSnapshot(manifest, installedNew, {
    paseoHome,
    homeDir,
    syncPluginRevisions: true,
  });
  assert.notEqual(snapOld.hash, snapNew.hash);

  // Snapshot ignores revision changes when syncPluginRevisions=false.
  const snapOldOff = computeLocalSnapshot(manifest, installedOld, {
    paseoHome,
    homeDir,
    syncPluginRevisions: false,
  });
  const snapNewOff = computeLocalSnapshot(manifest, installedNew, {
    paseoHome,
    homeDir,
    syncPluginRevisions: false,
  });
  assert.equal(snapOldOff.hash, snapNewOff.hash);

  fs.rmSync(tmp, { recursive: true, force: true });
});

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

test("externalGitRepos clones missing/empty dirs, fast-forward pulls updates, and safely skips dirty/non-empty/diverged", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-fleet-sync-extrepo-"));
  const bareRemote = path.join(tmp, "prompts-remote.git");
  const writerDir = path.join(tmp, "writer");
  const homeMissing = path.join(tmp, "home-missing");
  const homeEmpty = path.join(tmp, "home-empty");
  const homeNonEmpty = path.join(tmp, "home-non-empty");

  try {
    // 1. Set up a bare remote with one initial commit on main.
    runGit(["init", "--bare", "--initial-branch=main", bareRemote], tmp);
    runGit(["clone", bareRemote, writerDir], tmp);
    runGit(["checkout", "-B", "main"], writerDir);
    fs.writeFileSync(path.join(writerDir, "a.md"), "# Prompt A\n");
    runGit(["add", "a.md"], writerDir);
    runGit(["commit", "-m", "init prompt a"], writerDir);
    runGit(["push", "-u", "origin", "main"], writerDir);

    const makeManifest = (reloadPlugin = false) => ({
      schemaVersion: 1,
      selfPluginId: "paseo-fleet-sync",
      plugins: { enabled: [], disabled: [] },
      settings: {
        externalGitRepos: [
          {
            id: "prompt-lib",
            pluginId: "paseo-prompt-manager",
            repoUrl: bareRemote,
            targetPath: "{{HOME}}/.config/paseo/prompt-lib",
            branch: "main",
            reloadPlugin,
          },
        ],
      },
    });

    // 2. Missing target directory -> inspect shows "clone", sync clones it.
    fs.mkdirSync(homeMissing, { recursive: true });
    const missingPlan = await inspectExternalGitRepos(makeManifest(false), {
      homeDir: homeMissing,
      env: process.env,
      doFetch: true,
    });
    assert.equal(missingPlan.length, 1);
    assert.equal(missingPlan[0].action, "clone");

    const cloneRes = await syncExternalGitRepos(makeManifest(false), {
      homeDir: homeMissing,
      env: process.env,
    });
    assert.equal(cloneRes.changedCount, 1);
    assert.equal(cloneRes.errorCount, 0);
    assert.deepEqual(cloneRes.pluginsToReload, []);
    assert.equal(
      fs.readFileSync(path.join(homeMissing, ".config", "paseo", "prompt-lib", "a.md"), "utf8"),
      "# Prompt A\n",
    );

    // 3. Existing empty directory -> inspect shows "clone", sync clones into it.
    const emptyTarget = path.join(homeEmpty, ".config", "paseo", "prompt-lib");
    fs.mkdirSync(emptyTarget, { recursive: true });
    const emptyPlan = await inspectExternalGitRepos(makeManifest(true), {
      homeDir: homeEmpty,
      env: process.env,
      doFetch: true,
    });
    assert.equal(emptyPlan[0].action, "clone");
    const emptyCloneRes = await syncExternalGitRepos(makeManifest(true), {
      homeDir: homeEmpty,
      env: process.env,
    });
    assert.equal(emptyCloneRes.changedCount, 1);
    assert.deepEqual(emptyCloneRes.pluginsToReload, ["paseo-prompt-manager"]);
    assert.equal(fs.existsSync(path.join(emptyTarget, "a.md")), true);

    // 4. Push a second commit from writer -> clean host pulls fast-forward.
    fs.writeFileSync(path.join(writerDir, "b.md"), "# Prompt B\n");
    runGit(["add", "b.md"], writerDir);
    runGit(["commit", "-m", "add prompt b"], writerDir);
    runGit(["push", "origin", "main"], writerDir);

    const behindPlan = await inspectExternalGitRepos(makeManifest(false), {
      homeDir: homeMissing,
      env: process.env,
      doFetch: true,
    });
    assert.equal(behindPlan[0].action, "pull");
    assert.equal(behindPlan[0].behind, 1);

    const pullRes = await syncExternalGitRepos(makeManifest(false), {
      homeDir: homeMissing,
      env: process.env,
    });
    assert.equal(pullRes.changedCount, 1);
    assert.equal(
      fs.readFileSync(path.join(homeMissing, ".config", "paseo", "prompt-lib", "b.md"), "utf8"),
      "# Prompt B\n",
    );

    // After pull, inspecting again reports "ok".
    const okPlan = await inspectExternalGitRepos(makeManifest(false), {
      homeDir: homeMissing,
      env: process.env,
      doFetch: true,
    });
    assert.equal(okPlan[0].action, "ok");

    // 5. Dirty working tree -> safely skipped without losing local edits.
    const dirtyTarget = path.join(homeEmpty, ".config", "paseo", "prompt-lib");
    fs.writeFileSync(path.join(dirtyTarget, "draft.md"), "# Unsaved draft\n");
    const dirtyRes = await syncExternalGitRepos(makeManifest(false), {
      homeDir: homeEmpty,
      env: process.env,
    });
    assert.equal(dirtyRes.changedCount, 0);
    assert.equal(dirtyRes.errorCount, 0);
    assert.match(dirtyRes.steps[0].detail, /uncommitted changes/);
    assert.equal(fs.existsSync(path.join(dirtyTarget, "draft.md")), true);
    assert.equal(fs.existsSync(path.join(dirtyTarget, "b.md")), false);

    // 6. Diverged local commit -> safely skipped.
    fs.unlinkSync(path.join(dirtyTarget, "draft.md"));
    fs.writeFileSync(path.join(dirtyTarget, "local-only.md"), "# Local\n");
    runGit(["add", "local-only.md"], dirtyTarget);
    runGit(["commit", "-m", "local commit"], dirtyTarget);
    const divergedPlan = await inspectExternalGitRepos(makeManifest(false), {
      homeDir: homeEmpty,
      env: process.env,
      doFetch: true,
    });
    assert.equal(divergedPlan[0].action, "skip");
    assert.equal(divergedPlan[0].ahead, 1);
    assert.equal(divergedPlan[0].behind, 1);

    // 7. Non-empty non-git directory -> safely skipped.
    const nonEmptyTarget = path.join(homeNonEmpty, ".config", "paseo", "prompt-lib");
    fs.mkdirSync(nonEmptyTarget, { recursive: true });
    fs.writeFileSync(path.join(nonEmptyTarget, "manual.md"), "# Manual\n");
    const nonEmptyPlan = await inspectExternalGitRepos(makeManifest(false), {
      homeDir: homeNonEmpty,
      env: process.env,
      doFetch: true,
    });
    assert.equal(nonEmptyPlan[0].action, "skip");
    assert.equal(fs.readFileSync(path.join(nonEmptyTarget, "manual.md"), "utf8"), "# Manual\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("local directory plugins without origin remote are skipped cleanly until origin or manifest spec exists", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-fleet-sync-localdev-"));
  const homeDir = path.join(tmp, "home");
  const paseoHome = path.join(homeDir, ".paseo");
  const devPluginDir = path.join(tmp, "dev-plugin");
  fs.mkdirSync(paseoHome, { recursive: true });
  fs.mkdirSync(devPluginDir, { recursive: true });

  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: devPluginDir, stdio: "pipe" });

    const devPlugin = {
      id: "dev-local-plugin",
      enabled: true,
      status: "running",
      installation: { identity: { kind: "directory", path: devPluginDir } },
    };
    const manifest = {
      schemaVersion: 1,
      selfPluginId: "paseo-fleet-sync",
      plugins: { enabled: [], disabled: [] },
      settings: { pluginSettings: { excludePlugins: ["paseo-fleet-sync"], excludeFiles: [] }, externalFiles: [] },
    };

    // 1. No origin remote and not in manifest -> skipped cleanly.
    assert.equal(isUnsyncableLocalDirectoryPlugin(devPlugin, new Map()), true);
    const snapBefore = computeLocalSnapshot(manifest, [devPlugin], { paseoHome, homeDir });
    assert.deepEqual(snapBefore.snapshot.plugins.enabled, []);

    // 2. Explicitly listed in manifest.plugins.enabled -> not skipped.
    const prevMap = new Map([["dev-local-plugin", { id: "dev-local-plugin", installSpec: "github:me/dev-plugin" }]]);
    assert.equal(isUnsyncableLocalDirectoryPlugin(devPlugin, prevMap), false);

    // 3. Once origin remote is added -> included automatically.
    execFileSync("git", ["remote", "add", "origin", "git@github.com:me/dev-plugin.git"], {
      cwd: devPluginDir,
      stdio: "pipe",
    });
    assert.equal(isUnsyncableLocalDirectoryPlugin(devPlugin, new Map()), false);
    const snapAfter = computeLocalSnapshot(manifest, [devPlugin], { paseoHome, homeDir });
    assert.deepEqual(snapAfter.snapshot.plugins.enabled, ["dev-local-plugin"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
