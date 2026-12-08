import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const pluginActionSchema = z.enum([
  "ok",
  "install",
  "enable",
  "disable",
  "migrate-to-git",
  "update",
]);

export const pluginPlanItemSchema = z.object({
  id: z.string(),
  desired: z.enum(["enabled", "disabled"]),
  action: pluginActionSchema,
  installSpec: z.string().nullable(),
  ref: z.string().nullable(),
  installed: z.boolean(),
  currentEnabled: z.boolean().nullable(),
  currentStatus: z.string().nullable(),
  currentKind: z.string().nullable(),
  currentRevision: z.string().nullable().optional(),
  desiredRevision: z.string().nullable().optional(),
  detail: z.string(),
});

export const settingActionSchema = z.enum(["ok", "create", "update", "delete", "local-only"]);

export const agentProfileActionSchema = z.enum(["ok", "create", "update", "delete"]);

export const agentProfilePlanItemSchema = z.object({
  name: z.string(),
  id: z.string().nullable(),
  provider: z.string(),
  model: z.string().nullable(),
  action: agentProfileActionSchema,
  detail: z.string(),
});

export const settingPlanItemSchema = z.object({
  kind: z.enum(["plugin-setting", "external-file"]),
  pluginId: z.string(),
  label: z.string(),
  repoPath: z.string(),
  targetPath: z.string(),
  action: settingActionSchema,
  summary: z.string(),
});

export const externalGitRepoActionSchema = z.enum(["ok", "clone", "pull", "skip", "error"]);

export const externalGitRepoPlanItemSchema = z.object({
  id: z.string(),
  pluginId: z.string().nullable(),
  repoUrl: z.string(),
  targetPath: z.string(),
  branch: z.string().nullable(),
  exists: z.boolean(),
  isGitRepo: z.boolean(),
  headCommit: z.string().nullable(),
  dirty: z.boolean(),
  ahead: z.number().int(),
  behind: z.number().int(),
  action: externalGitRepoActionSchema,
  detail: z.string(),
});

export const repoStatusSchema = z.object({
  repoPath: z.string(),
  repoUrl: z.string(),
  exists: z.boolean(),
  isGitRepo: z.boolean(),
  branch: z.string().nullable(),
  headCommit: z.string().nullable(),
  remoteUrl: z.string().nullable(),
  dirty: z.boolean(),
  dirtyFiles: z.array(z.string()),
  ahead: z.number().int(),
  behind: z.number().int(),
  hasManifest: z.boolean(),
  manifestUpdatedAt: z.string().nullable(),
  manifestUpdatedBy: z.string().nullable(),
});

export const hostHealthSchema = z.object({
  hostname: z.string(),
  homeDir: z.string(),
  paseoHome: z.string(),
  cliPath: z.string().nullable(),
  cliVersion: z.string().nullable(),
  daemonVersion: z.string().nullable(),
  versionMismatch: z.boolean(),
  pluginsEnabled: z.boolean(),
  error: z.string().nullable(),
});

export const autoSyncOutcomeSchema = z.enum([
  "idle",
  "in-sync",
  "pulled-and-applied",
  "exported-and-pushed",
  "conflict",
  "skipped",
  "error",
]);

export type AutoSyncOutcome = z.output<typeof autoSyncOutcomeSchema>;

export const autoSyncStatusSchema = z.object({
  enabled: z.boolean(),
  autoPullApply: z.boolean(),
  autoExportPush: z.boolean(),
  intervalMinutes: z.number().int(),
  running: z.boolean(),
  lastRunAt: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  lastOutcome: autoSyncOutcomeSchema,
  lastMessage: z.string().nullable(),
  lastCommit: z.string().nullable(),
  baselineCommit: z.string().nullable(),
  localChangesDetected: z.boolean(),
});

export type AutoSyncStatus = z.output<typeof autoSyncStatusSchema>;

export const inspectResultSchema = z.object({
  checkedAt: z.string(),
  host: hostHealthSchema,
  repo: repoStatusSchema,
  plugins: z.array(pluginPlanItemSchema),
  settings: z.array(settingPlanItemSchema),
  agentProfiles: z.array(agentProfilePlanItemSchema).optional(),
  externalGitRepos: z.array(externalGitRepoPlanItemSchema).optional(),
  extraInstalledPlugins: z.array(
    z.object({
      id: z.string(),
      enabled: z.boolean(),
      status: z.string(),
    }),
  ),
  pendingChangesCount: z.number().int(),
  canApply: z.boolean(),
  blockReason: z.string().nullable(),
  autoSync: autoSyncStatusSchema.optional(),
});

export type InspectResult = z.output<typeof inspectResultSchema>;
export type PluginPlanItem = z.output<typeof pluginPlanItemSchema>;
export type SettingPlanItem = z.output<typeof settingPlanItemSchema>;
export type AgentProfilePlanItem = z.output<typeof agentProfilePlanItemSchema>;
export type ExternalGitRepoPlanItem = z.output<typeof externalGitRepoPlanItemSchema>;

export const stepLogSchema = z.object({
  step: z.string(),
  ok: z.boolean(),
  detail: z.string(),
});

export const backupSummarySchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  hostname: z.string(),
  reason: z.string(),
  filesCount: z.number().int(),
  pluginsCount: z.number().int(),
});

export type BackupSummary = z.output<typeof backupSummarySchema>;

export const pluginUpdateItemSchema = z.object({
  id: z.string(),
  isSelf: z.boolean(),
  status: z.enum(["current", "available", "updated", "scheduled", "skipped", "error"]),
  currentRevision: z.string().nullable(),
  targetRevision: z.string().nullable(),
  detail: z.string(),
});

export type PluginUpdateItem = z.output<typeof pluginUpdateItemSchema>;

export const inspectRpc = defineRpc({
  name: "fleet.inspect",
  input: z.object({
    fetch: z.boolean().optional(),
  }),
  output: inspectResultSchema,
});

export const cloneOrPullRpc = defineRpc({
  name: "fleet.pull",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    action: z.enum(["cloned", "pulled", "up-to-date"]),
    commit: z.string().nullable(),
    message: z.string(),
    inspect: inspectResultSchema,
  }),
});

export const applyRpc = defineRpc({
  name: "fleet.apply",
  input: z.object({
    pullFirst: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    backupId: z.string().nullable(),
    steps: z.array(stepLogSchema),
    reloadedPlugins: z.array(z.string()),
    inspect: inspectResultSchema,
  }),
});

export const exportAndPushRpc = defineRpc({
  name: "fleet.export",
  input: z.object({
    push: z.boolean().optional(),
    commitMessage: z.string().optional(),
    force: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    changedFiles: z.array(z.string()),
    committed: z.boolean(),
    pushed: z.boolean(),
    commitHash: z.string().nullable(),
    message: z.string(),
    inspect: inspectResultSchema,
  }),
});

export const syncNowRpc = defineRpc({
  name: "fleet.sync",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    outcome: autoSyncOutcomeSchema,
    message: z.string(),
    commit: z.string().nullable(),
    steps: z.array(stepLogSchema),
    inspect: inspectResultSchema,
  }),
});

export const updatePluginsRpc = defineRpc({
  name: "fleet.update-plugins",
  input: z.object({
    checkOnly: z.boolean().optional(),
    includeSelf: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    updatedCount: z.number().int(),
    availableCount: z.number().int(),
    selfUpdateScheduled: z.boolean(),
    message: z.string(),
    items: z.array(pluginUpdateItemSchema),
    inspect: inspectResultSchema,
  }),
});

export const listBackupsRpc = defineRpc({
  name: "fleet.backups",
  input: z.object({}),
  output: z.object({
    backups: z.array(backupSummarySchema),
  }),
});

export const restoreBackupRpc = defineRpc({
  name: "fleet.restore",
  input: z.object({
    backupId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    backupId: z.string(),
    restoredFiles: z.array(z.string()),
    restoredPlugins: z.array(z.string()),
    reloadedPlugins: z.array(z.string()),
    inspect: inspectResultSchema,
  }),
});
