import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  applyRpc,
  cloneOrPullRpc,
  exportAndPushRpc,
  inspectRpc,
  listBackupsRpc,
  restoreBackupRpc,
} from "./shared/contracts";
import { fleetSyncSettings } from "./shared/settings";
import {
  handleApply,
  handleCloneOrPull,
  handleExportAndPush,
  handleInspect,
  handleListBackups,
  handleRestoreBackup,
} from "./server/handlers";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(fleetSyncSettings);

  server.handle(inspectRpc, (input) => handleInspect(input, settings));
  server.handle(cloneOrPullRpc, () => handleCloneOrPull(settings));
  server.handle(applyRpc, (input) => handleApply(input, settings));
  server.handle(exportAndPushRpc, (input) => handleExportAndPush(input, settings));
  server.handle(listBackupsRpc, () => handleListBackups(settings));
  server.handle(restoreBackupRpc, (input) => handleRestoreBackup(input, settings));

  return () => {};
}
