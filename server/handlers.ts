import {
  DEFAULT_FLEET_SYNC_SETTINGS,
  type FleetSyncSettings,
} from "../shared/settings";
import {
  type RuntimeSyncOptions,
  applySync,
  cloneOrPullRepo,
  exportAndPush,
  inspectHost,
  listBackups,
  restoreBackup,
} from "./sync-core.mjs";

export interface SettingsReader {
  read(): Promise<
    | { status: "ready"; values: FleetSyncSettings }
    | { status: Exclude<string, "ready">; values?: undefined }
  >;
}

async function resolveSettingsOptions(settings: SettingsReader): Promise<RuntimeSyncOptions> {
  const state = await settings.read();
  const values: FleetSyncSettings =
    state.status === "ready" && state.values ? state.values : DEFAULT_FLEET_SYNC_SETTINGS;
  return {
    repoPath: values.repoPath || undefined,
    repoUrl: values.repoUrl || undefined,
    cliPath: values.cliPath || undefined,
  };
}

export async function handleInspect(
  input: { fetch?: boolean },
  settings: SettingsReader,
) {
  const opts = await resolveSettingsOptions(settings);
  return inspectHost(opts, Boolean(input.fetch));
}

export async function handleCloneOrPull(settings: SettingsReader) {
  const opts = await resolveSettingsOptions(settings);
  return cloneOrPullRepo(opts);
}

export async function handleApply(
  input: { pullFirst?: boolean },
  settings: SettingsReader,
) {
  const opts = await resolveSettingsOptions(settings);
  return applySync(opts, { pullFirst: Boolean(input.pullFirst) });
}

export async function handleExportAndPush(
  input: { push?: boolean; commitMessage?: string },
  settings: SettingsReader,
) {
  const opts = await resolveSettingsOptions(settings);
  return exportAndPush(opts, {
    push: input.push,
    commitMessage: input.commitMessage,
  });
}

export async function handleListBackups(settings: SettingsReader) {
  const opts = await resolveSettingsOptions(settings);
  return { backups: listBackups(opts) };
}

export async function handleRestoreBackup(
  input: { backupId: string },
  settings: SettingsReader,
) {
  const opts = await resolveSettingsOptions(settings);
  return restoreBackup(input.backupId, opts);
}
