import { type FleetSyncScheduler, toRuntimeOptions } from "./scheduler";
import {
  applySync,
  cloneOrPullRepo,
  exportAndPush,
  inspectHost,
  listBackups,
  restoreBackup,
  runMutualSyncCycle,
  updateInstalledPlugins,
} from "./sync-core.mjs";

export async function handleInspect(
  input: { fetch?: boolean },
  scheduler: FleetSyncScheduler,
) {
  const values = await scheduler.readSettings();
  const res = await inspectHost(toRuntimeOptions(values), Boolean(input.fetch));
  return scheduler.decorateInspect(res, values);
}

export async function handleCloneOrPull(scheduler: FleetSyncScheduler) {
  return scheduler.withLock(async () => {
    const values = await scheduler.readSettings();
    const res = await cloneOrPullRepo(toRuntimeOptions(values));
    return {
      ...res,
      inspect: scheduler.decorateInspect(res.inspect, values),
    };
  });
}

export async function handleApply(
  input: { pullFirst?: boolean },
  scheduler: FleetSyncScheduler,
) {
  return scheduler.withLock(async () => {
    const values = await scheduler.readSettings();
    const res = await applySync(toRuntimeOptions(values), {
      pullFirst: Boolean(input.pullFirst),
    });
    return {
      ...res,
      inspect: scheduler.decorateInspect(res.inspect, values),
    };
  });
}

export async function handleExportAndPush(
  input: { push?: boolean; commitMessage?: string; force?: boolean },
  scheduler: FleetSyncScheduler,
) {
  return scheduler.withLock(async () => {
    const values = await scheduler.readSettings();
    const res = await exportAndPush(toRuntimeOptions(values), {
      push: input.push,
      commitMessage: input.commitMessage,
      force: Boolean(input.force),
    });
    return {
      ...res,
      inspect: scheduler.decorateInspect(res.inspect, values),
    };
  });
}

export async function handleSyncNow(scheduler: FleetSyncScheduler) {
  return scheduler.withLock(async () => {
    const values = await scheduler.readSettings();
    const res = await runMutualSyncCycle(toRuntimeOptions(values), {
      allowPullApply: true,
      allowExportPush: true,
      reason: "manual",
    });
    return {
      ...res,
      inspect: scheduler.decorateInspect(res.inspect, values),
    };
  });
}

export async function handleUpdatePlugins(
  input: { checkOnly?: boolean; includeSelf?: boolean },
  scheduler: FleetSyncScheduler,
) {
  return scheduler.withLock(async () => {
    const values = await scheduler.readSettings();
    const res = await updateInstalledPlugins(toRuntimeOptions(values), {
      checkOnly: Boolean(input.checkOnly),
      includeSelf: input.includeSelf !== false,
      detachedSelfUpdate: true,
    });
    return {
      ...res,
      inspect: scheduler.decorateInspect(res.inspect, values),
    };
  });
}

export async function handleListBackups(scheduler: FleetSyncScheduler) {
  const values = await scheduler.readSettings();
  return { backups: listBackups(toRuntimeOptions(values)) };
}

export async function handleRestoreBackup(
  input: { backupId: string },
  scheduler: FleetSyncScheduler,
) {
  return scheduler.withLock(async () => {
    const values = await scheduler.readSettings();
    const res = await restoreBackup(input.backupId, toRuntimeOptions(values));
    return {
      ...res,
      inspect: scheduler.decorateInspect(res.inspect, values),
    };
  });
}
