import type { BackupSummary, InspectResult } from "../shared/contracts";

export interface RuntimeSyncOptions {
  repoPath?: string;
  repoUrl?: string;
  cliPath?: string;
  homeDir?: string;
  paseoHome?: string;
  stateDir?: string;
}

export function inspectHost(
  rawOpts?: RuntimeSyncOptions,
  fetchRemote?: boolean,
): Promise<InspectResult>;

export function cloneOrPullRepo(rawOpts?: RuntimeSyncOptions): Promise<{
  ok: boolean;
  action: "cloned" | "pulled" | "up-to-date";
  commit: string | null;
  message: string;
  inspect: InspectResult;
}>;

export function applySync(
  rawOpts?: RuntimeSyncOptions,
  applyOpts?: { pullFirst?: boolean },
): Promise<{
  ok: boolean;
  backupId: string | null;
  steps: Array<{ step: string; ok: boolean; detail: string }>;
  reloadedPlugins: string[];
  inspect: InspectResult;
}>;

export function exportAndPush(
  rawOpts?: RuntimeSyncOptions,
  exportOpts?: { push?: boolean; commitMessage?: string },
): Promise<{
  ok: boolean;
  changedFiles: string[];
  committed: boolean;
  pushed: boolean;
  commitHash: string | null;
  message: string;
  inspect: InspectResult;
}>;

export function listBackups(rawOpts?: RuntimeSyncOptions): BackupSummary[];

export function restoreBackup(
  backupId: string,
  rawOpts?: RuntimeSyncOptions,
): Promise<{
  ok: boolean;
  backupId: string;
  restoredFiles: string[];
  restoredPlugins: string[];
  reloadedPlugins: string[];
  inspect: InspectResult;
}>;
