import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  applyRpc,
  cloneOrPullRpc,
  exportAndPushRpc,
  inspectRpc,
  listBackupsRpc,
  restoreBackupRpc,
  syncNowRpc,
  updatePluginsRpc,
} from "./shared/contracts";
import { fleetSyncSettings } from "./shared/settings";
import {
  handleApply,
  handleCloneOrPull,
  handleExportAndPush,
  handleInspect,
  handleListBackups,
  handleRestoreBackup,
  handleSyncNow,
  handleUpdatePlugins,
} from "./server/handlers";
import { FleetSyncScheduler } from "./server/scheduler";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(fleetSyncSettings);
  const scheduler = new FleetSyncScheduler(settings);
  scheduler.start();

  server.handle(inspectRpc, (input) => handleInspect(input, scheduler));
  server.handle(cloneOrPullRpc, () => handleCloneOrPull(scheduler));
  server.handle(applyRpc, (input) => handleApply(input, scheduler));
  server.handle(exportAndPushRpc, (input) => handleExportAndPush(input, scheduler));
  server.handle(syncNowRpc, () => handleSyncNow(scheduler));
  server.handle(updatePluginsRpc, (input) => handleUpdatePlugins(input, scheduler));
  server.handle(listBackupsRpc, () => handleListBackups(scheduler));
  server.handle(restoreBackupRpc, (input) => handleRestoreBackup(input, scheduler));

  return () => scheduler.stop();
}
