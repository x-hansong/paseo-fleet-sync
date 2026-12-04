import type { AutoSyncStatus, InspectResult } from "../shared/contracts";
import {
  DEFAULT_FLEET_SYNC_SETTINGS,
  type FleetSyncSettings,
} from "../shared/settings";
import { type RuntimeSyncOptions, runMutualSyncCycle } from "./sync-core.mjs";

export interface SettingsStore {
  read(): Promise<
    | { status: "ready"; values: FleetSyncSettings }
    | { status: Exclude<string, "ready">; values?: undefined }
  >;
  subscribe(
    listener: (
      state:
        | { status: "ready"; values: FleetSyncSettings }
        | { status: Exclude<string, "ready">; values?: undefined },
    ) => void | Promise<void>,
  ): () => void | Promise<void>;
}

const STARTUP_DELAY_MS = 30_000;

export function toRuntimeOptions(values: FleetSyncSettings): RuntimeSyncOptions {
  return {
    repoPath: values.repoPath || undefined,
    repoUrl: values.repoUrl || undefined,
    cliPath: values.cliPath || undefined,
    syncPluginRevisions: values.syncPluginRevisions,
    syncAgentProfiles: values.syncAgentProfiles,
  };
}

export class FleetSyncScheduler {
  private readonly settings: SettingsStore;
  private currentValues: FleetSyncSettings = DEFAULT_FLEET_SYNC_SETTINGS;
  private disposed = false;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private nextRunAt: string | null = null;
  private activeOperation: Promise<unknown> | null = null;
  private running = false;
  private unsubscribeSettings: (() => void | Promise<void>) | null = null;

  constructor(settings: SettingsStore) {
    this.settings = settings;
  }

  async readSettings(): Promise<FleetSyncSettings> {
    const state = await this.settings.read();
    const values =
      state.status === "ready" && state.values ? state.values : DEFAULT_FLEET_SYNC_SETTINGS;
    this.currentValues = values;
    return values;
  }

  /**
   * Serialize all mutating sync operations so manual RPCs and background ticks never collide.
   */
  async withLock<T>(task: () => Promise<T>): Promise<T> {
    while (this.activeOperation) {
      try {
        await this.activeOperation;
      } catch {
        // Previous operation failed; proceed with next queued task.
      }
    }
    this.running = true;
    const promise = (async () => {
      try {
        return await task();
      } finally {
        this.running = false;
        this.activeOperation = null;
      }
    })();
    this.activeOperation = promise;
    return promise;
  }

  isBusy(): boolean {
    return this.activeOperation !== null;
  }

  start(): void {
    void this.init();
  }

  private async init(): Promise<void> {
    if (this.disposed) return;
    try {
      const initial = await this.readSettings();
      this.rearmTimers(initial, true);
    } catch (err) {
      console.error(
        `[paseo-fleet-sync] Failed to read initial settings for scheduler: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.rearmTimers(DEFAULT_FLEET_SYNC_SETTINGS, true);
    }

    if (this.disposed) return;
    this.unsubscribeSettings = this.settings.subscribe((state) => {
      if (this.disposed) return;
      if (state.status === "ready" && state.values) {
        const prev = this.currentValues;
        this.currentValues = state.values;
        const scheduleChanged =
          prev.autoPullApply !== state.values.autoPullApply ||
          prev.autoExportPush !== state.values.autoExportPush ||
          prev.autoSyncIntervalMinutes !== state.values.autoSyncIntervalMinutes;
        if (scheduleChanged) {
          this.rearmTimers(state.values, false);
        }
      }
    });
  }

  private clearTimers(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    this.nextRunAt = null;
  }

  private rearmTimers(values: FleetSyncSettings, includeStartupRun: boolean): void {
    this.clearTimers();
    if (this.disposed) return;

    const enabled = values.autoPullApply || values.autoExportPush;
    if (!enabled) {
      console.log("[paseo-fleet-sync] Background auto-sync is disabled.");
      return;
    }

    const intervalMinutes = Number.parseInt(values.autoSyncIntervalMinutes, 10) || 15;
    const intervalMs = Math.max(1, intervalMinutes) * 60_000;

    console.log(
      `[paseo-fleet-sync] Background auto-sync armed (pull=${values.autoPullApply}, push=${values.autoExportPush}, every ${intervalMinutes}m).`,
    );

    if (includeStartupRun) {
      this.nextRunAt = new Date(Date.now() + STARTUP_DELAY_MS).toISOString();
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null;
        void this.runBackgroundTick("startup", intervalMs);
      }, STARTUP_DELAY_MS);
    } else {
      this.nextRunAt = new Date(Date.now() + intervalMs).toISOString();
    }

    this.intervalTimer = setInterval(() => {
      void this.runBackgroundTick("interval", intervalMs);
    }, intervalMs);
  }

  private async runBackgroundTick(reason: string, intervalMs: number): Promise<void> {
    if (this.disposed) return;
    this.nextRunAt = new Date(Date.now() + intervalMs).toISOString();

    if (this.isBusy()) {
      console.log(`[paseo-fleet-sync] Skipping ${reason} auto-sync tick: another sync is active.`);
      return;
    }

    const values = await this.readSettings();
    if (!values.autoPullApply && !values.autoExportPush) {
      return;
    }

    await this.withLock(async () => {
      const res = await runMutualSyncCycle(toRuntimeOptions(values), {
        allowPullApply: values.autoPullApply,
        allowExportPush: values.autoExportPush,
        reason,
      });
      console.log(
        `[paseo-fleet-sync] Auto-sync (${reason}) -> ${res.outcome}: ${res.message}`,
      );
    });
  }

  decorateInspect(inspect: InspectResult, values?: FleetSyncSettings): InspectResult {
    const cfg = values ?? this.currentValues;
    const intervalMinutes = Number.parseInt(cfg.autoSyncIntervalMinutes, 10) || 15;
    const base = inspect.autoSync;
    const autoSync: AutoSyncStatus = {
      enabled: cfg.autoPullApply || cfg.autoExportPush,
      autoPullApply: cfg.autoPullApply,
      autoExportPush: cfg.autoExportPush,
      intervalMinutes,
      running: this.running,
      lastRunAt: base?.lastRunAt ?? null,
      nextRunAt: this.nextRunAt,
      lastOutcome: base?.lastOutcome ?? "idle",
      lastMessage: base?.lastMessage ?? null,
      lastCommit: base?.lastCommit ?? null,
      baselineCommit: base?.baselineCommit ?? null,
      localChangesDetected: base?.localChangesDetected ?? false,
    };
    return {
      ...inspect,
      autoSync,
    };
  }

  async stop(): Promise<void> {
    this.disposed = true;
    this.clearTimers();
    if (this.unsubscribeSettings) {
      const unsub = this.unsubscribeSettings;
      this.unsubscribeSettings = null;
      await unsub();
    }
  }
}
