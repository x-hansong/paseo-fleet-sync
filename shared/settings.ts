import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const fleetSyncLanguageSchema = z.enum(["auto", "zh-CN", "en"]);
export type FleetSyncLanguage = z.output<typeof fleetSyncLanguageSchema>;

export const autoSyncIntervalSchema = z.enum(["5", "15", "30", "60"]);
export type AutoSyncInterval = z.output<typeof autoSyncIntervalSchema>;

export const fleetSyncSettingsSchema = z.object({
  /** Local clone path of the private sync config repo. Empty uses ~/.config/paseo/sync-config. */
  repoPath: z.string().catch(""),
  /** Remote Git URL for cloning when repoPath does not exist yet. */
  repoUrl: z.string().catch(""),
  /** Optional absolute path to the paseo CLI binary. Empty auto-detects. */
  cliPath: z.string().catch(""),
  /** UI language override. */
  language: fleetSyncLanguageSchema.catch("auto"),
  /** Automatically fetch, pull, and apply when remote has newer commits and local has no conflict. */
  autoPullApply: z.boolean().catch(true),
  /** Automatically export, commit, and push when this host changes since the last synced baseline. */
  autoExportPush: z.boolean().catch(true),
  /** Track and sync installed plugin revisions across hosts (upgrade once, converge everywhere). */
  syncPluginRevisions: z.boolean().catch(true),
  /** Selectively sync daemon.agentProfiles across hosts by profile name (without syncing full config.json). */
  syncAgentProfiles: z.boolean().catch(true),
  /** Background auto-sync check interval in minutes. */
  autoSyncIntervalMinutes: autoSyncIntervalSchema.catch("15"),
});

export type FleetSyncSettings = z.output<typeof fleetSyncSettingsSchema>;

export const DEFAULT_FLEET_SYNC_SETTINGS: FleetSyncSettings = fleetSyncSettingsSchema.parse({});

export const fleetSyncSettings = defineSettings({
  id: "fleet-sync",
  scope: "host",
  version: 1,
  schema: fleetSyncSettingsSchema,
});
