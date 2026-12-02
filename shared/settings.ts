import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const fleetSyncLanguageSchema = z.enum(["auto", "zh-CN", "en"]);
export type FleetSyncLanguage = z.output<typeof fleetSyncLanguageSchema>;

export const fleetSyncSettingsSchema = z.object({
  /** Local clone path of the private sync config repo. Empty uses ~/.config/paseo/sync-config. */
  repoPath: z.string().catch(""),
  /** Remote Git URL for cloning when repoPath does not exist yet. */
  repoUrl: z.string().catch(""),
  /** Optional absolute path to the paseo CLI binary. Empty auto-detects. */
  cliPath: z.string().catch(""),
  /** UI language override. */
  language: fleetSyncLanguageSchema.catch("auto"),
});

export type FleetSyncSettings = z.output<typeof fleetSyncSettingsSchema>;

export const DEFAULT_FLEET_SYNC_SETTINGS: FleetSyncSettings = fleetSyncSettingsSchema.parse({});

export const fleetSyncSettings = defineSettings({
  id: "fleet-sync",
  scope: "host",
  version: 1,
  schema: fleetSyncSettingsSchema,
});
