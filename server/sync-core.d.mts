import type {
  AutoSyncOutcome,
  BackupSummary,
  ExternalGitRepoPlanItem,
  InspectResult,
  PluginUpdateItem,
} from "../shared/contracts";

export interface RuntimeSyncOptions {
  repoPath?: string;
  repoUrl?: string;
  cliPath?: string;
  homeDir?: string;
  paseoHome?: string;
  stateDir?: string;
  syncPluginRevisions?: boolean;
  syncAgentProfiles?: boolean;
}

export function inspectExternalGitRepos(
  manifest: unknown,
  ctx: { homeDir: string; env: NodeJS.ProcessEnv; doFetch?: boolean },
): Promise<ExternalGitRepoPlanItem[]>;

export function syncExternalGitRepos(
  manifest: unknown,
  ctx: { homeDir: string; env: NodeJS.ProcessEnv },
): Promise<{
  steps: Array<{ step: string; ok: boolean; detail: string }>;
  changedCount: number;
  errorCount: number;
  changedSummaries: string[];
  errorSummaries: string[];
  pluginsToReload: string[];
}>;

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
  applyOpts?: { pullFirst?: boolean; detachedSelfUpdate?: boolean },
): Promise<{
  ok: boolean;
  backupId: string | null;
  steps: Array<{ step: string; ok: boolean; detail: string }>;
  reloadedPlugins: string[];
  inspect: InspectResult;
}>;

export function exportAndPush(
  rawOpts?: RuntimeSyncOptions,
  exportOpts?: {
    push?: boolean;
    commitMessage?: string;
    force?: boolean;
    rollbackOnPushFailure?: boolean;
  },
): Promise<{
  ok: boolean;
  changedFiles: string[];
  committed: boolean;
  pushed: boolean;
  commitHash: string | null;
  message: string;
  inspect: InspectResult;
}>;

export function runMutualSyncCycle(
  rawOpts?: RuntimeSyncOptions,
  cycleOpts?: {
    allowPullApply?: boolean;
    allowExportPush?: boolean;
    detachedSelfUpdate?: boolean;
    reason?: string;
  },
): Promise<{
  ok: boolean;
  outcome: AutoSyncOutcome;
  message: string;
  commit: string | null;
  steps: Array<{ step: string; ok: boolean; detail: string }>;
  inspect: InspectResult;
}>;

export function updateInstalledPlugins(
  rawOpts?: RuntimeSyncOptions,
  updateOpts?: {
    checkOnly?: boolean;
    includeSelf?: boolean;
    detachedSelfUpdate?: boolean;
  },
): Promise<{
  ok: boolean;
  updatedCount: number;
  availableCount: number;
  selfUpdateScheduled: boolean;
  message: string;
  items: PluginUpdateItem[];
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
