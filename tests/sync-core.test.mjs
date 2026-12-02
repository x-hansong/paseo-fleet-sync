import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  canonicalizeContent,
  computeDiffPlans,
  expandHome,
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
