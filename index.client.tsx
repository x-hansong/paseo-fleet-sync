import type {
  PluginClientContext,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { FleetSyncSettingsScreen } from "./client/settings-screen";
import { createFleetSyncScreen } from "./client/sync-screen";

function FleetSyncSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="RefreshCw"
      active={currentScreen?.screenId === "fleet-sync"}
      onPress={() => openScreen({ screenId: "fleet-sync" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];

  cleanups.push(
    client.addScreen({
      id: "fleet-sync",
      title: "Fleet Sync",
      Component: createFleetSyncScreen(() =>
        client.openSettings("fleet-sync-settings"),
      ),
    }),
  );

  cleanups.push(
    client.addSidebarHeaderItem({
      id: "fleet-sync-nav",
      title: "Fleet Sync",
      Component: FleetSyncSidebarItem,
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: "fleet-sync-settings",
      title: "Fleet Sync",
      icon: "RefreshCw",
      Component: FleetSyncSettingsScreen,
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-fleet-sync",
      title: "Open Fleet Sync",
      icon: "RefreshCw",
      keywords: ["sync", "fleet", "plugins", "settings", "多机同步", "同步"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "fleet-sync" });
      },
    }),
  );

  return () => {
    for (const remove of cleanups) {
      remove();
    }
  };
}
