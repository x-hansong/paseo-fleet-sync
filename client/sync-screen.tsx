import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type AgentProfilePlanItem,
  type AutoSyncOutcome,
  type ExternalGitRepoPlanItem,
  type InspectResult,
  type PluginPlanItem,
  type SettingPlanItem,
  applyRpc,
  cloneOrPullRpc,
  exportAndPushRpc,
  inspectRpc,
  listBackupsRpc,
  restoreBackupRpc,
  syncNowRpc,
  updatePluginsRpc,
} from "../shared/contracts";
import { type MessageKey, useFleetSyncI18n } from "./i18n";

function ActionButton({
  label,
  onPress,
  disabled,
  primary,
  danger,
  colors,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
  danger?: boolean;
  colors: PluginScreenProps["theme"]["colors"];
}) {
  const borderColor = primary
    ? colors.accent
    : danger
      ? colors.statusDanger
      : colors.border;
  const backgroundColor = primary ? colors.accent : colors.surface2;
  const textColor = primary
    ? colors.accentForeground
    : danger
      ? colors.statusDanger
      : colors.foreground;

  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderRadius: 8,
        borderWidth: 1,
        borderColor,
        backgroundColor,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text
        style={{
          color: textColor,
          fontSize: 13,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function StatusBadge({
  text,
  tone,
  colors,
}: {
  text: string;
  tone: "ok" | "warn" | "danger" | "accent";
  colors: PluginScreenProps["theme"]["colors"];
}) {
  const color =
    tone === "danger"
      ? colors.statusDanger
      : tone === "warn"
        ? colors.statusWarning
        : tone === "accent"
          ? colors.accent
          : colors.foregroundMuted;
  return (
    <View
      style={{
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: color,
        backgroundColor: colors.surface2,
      }}
    >
      <Text style={{ color, fontSize: 11, fontWeight: "600" }}>{text}</Text>
    </View>
  );
}

function pluginTone(item: PluginPlanItem): "ok" | "warn" | "accent" {
  if (item.action === "ok") return "ok";
  if (item.action === "disable" || item.action === "migrate-to-git") return "warn";
  return "accent";
}

function settingTone(item: SettingPlanItem): "ok" | "warn" | "accent" {
  if (item.action === "delete" || item.action === "local-only") return "warn";
  return item.action === "ok" ? "ok" : "accent";
}

function settingActionLabelKey(action: SettingPlanItem["action"]): MessageKey {
  switch (action) {
    case "create":
      return "settingActionCreate";
    case "update":
      return "settingActionUpdate";
    case "delete":
      return "settingActionDelete";
    case "local-only":
      return "settingActionLocalOnly";
    default:
      return "settingActionOk";
  }
}

function profileTone(item: AgentProfilePlanItem): "ok" | "warn" | "accent" {
  if (item.action === "delete") return "warn";
  return item.action === "ok" ? "ok" : "accent";
}

function profileActionLabelKey(action: AgentProfilePlanItem["action"]): MessageKey {
  switch (action) {
    case "create":
      return "profileActionCreate";
    case "update":
      return "profileActionUpdate";
    case "delete":
      return "profileActionDelete";
    default:
      return "profileActionOk";
  }
}

function formatProfileDetail(
  item: AgentProfilePlanItem,
  t: (key: MessageKey) => string,
): string {
  if (item.action === "ok") return t("profileDetailOk");
  if (item.action === "create") return t("profileDetailCreate");
  if (item.action === "delete") return t("profileDetailDelete");
  const match = item.detail.match(/^Update\s+(.+)$/i);
  if (match) {
    return `${t("profileDetailUpdatePrefix")}${match[1]}`;
  }
  return item.detail;
}

function externalRepoTone(item: ExternalGitRepoPlanItem): "ok" | "warn" | "danger" | "accent" {
  if (item.action === "error") return "danger";
  if (item.action === "skip") return "warn";
  if (item.action === "clone" || item.action === "pull") return "accent";
  return "ok";
}

function outcomeTone(outcome: AutoSyncOutcome): "ok" | "warn" | "danger" | "accent" {
  if (outcome === "conflict" || outcome === "error") return "danger";
  if (outcome === "skipped") return "warn";
  if (outcome === "pulled-and-applied" || outcome === "exported-and-pushed") return "accent";
  return "ok";
}

function outcomeLabelKey(outcome: AutoSyncOutcome): MessageKey {
  switch (outcome) {
    case "in-sync":
      return "outcomeInSync";
    case "pulled-and-applied":
      return "outcomePulled";
    case "exported-and-pushed":
      return "outcomeExported";
    case "conflict":
      return "outcomeConflict";
    case "skipped":
      return "outcomeSkipped";
    case "error":
      return "outcomeError";
    default:
      return "outcomeIdle";
  }
}

function formatShortTime(iso: string | null): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return iso;
  }
}

export function createFleetSyncScreen(openSettings: () => void) {
  return function FleetSyncScreen({ theme, layout }: PluginScreenProps) {
    const colors = theme.colors;
    const { t } = useFleetSyncI18n();
    const toast = useToast();
    const queryClient = useQueryClient();

    const inspectCall = useRpc(inspectRpc);
    const cloneOrPullCall = useRpc(cloneOrPullRpc);
    const applyCall = useRpc(applyRpc);
    const exportCall = useRpc(exportAndPushRpc);
    const syncNowCall = useRpc(syncNowRpc);
    const updatePluginsCall = useRpc(updatePluginsRpc);
    const listBackupsCall = useRpc(listBackupsRpc);
    const restoreCall = useRpc(restoreBackupRpc);

    const [lastLogs, setLastLogs] = useState<string[]>([]);
    const [lastError, setLastError] = useState<string | null>(null);

    const inspectQuery = useQuery({
      queryKey: ["fleet-sync", "inspect"],
      queryFn: () => inspectCall({ fetch: false }),
    });

    const backupsQuery = useQuery({
      queryKey: ["fleet-sync", "backups"],
      queryFn: () => listBackupsCall({}),
    });

    const updateInspectCache = (next: InspectResult) => {
      queryClient.setQueryData(["fleet-sync", "inspect"], next);
      void queryClient.invalidateQueries({ queryKey: ["fleet-sync", "backups"] });
    };

    const syncNowMutation = useMutation({
      mutationFn: () => syncNowCall({}),
      onSuccess: (res) => {
        setLastError(res.ok ? null : res.message);
        setLastLogs([
          `[${res.outcome}] ${res.message}`,
          ...res.steps.map((s) => `[${s.ok ? "OK" : "FAIL"}] ${s.step}: ${s.detail}`),
        ]);
        updateInspectCache(res.inspect);
        if (res.ok) {
          toast.show(t("syncNowDone"));
        } else {
          toast.error(res.message);
        }
      },
      onError: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        setLastError(msg);
        toast.error(msg);
      },
    });

    const refreshMutation = useMutation({
      mutationFn: () => inspectCall({ fetch: true }),
      onSuccess: (res) => {
        setLastError(null);
        updateInspectCache(res);
      },
      onError: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        setLastError(msg);
        toast.error(msg);
      },
    });

    const pullMutation = useMutation({
      mutationFn: () => cloneOrPullCall({}),
      onSuccess: (res) => {
        setLastError(null);
        setLastLogs([res.message]);
        updateInspectCache(res.inspect);
        toast.show(t("pullDone"));
      },
      onError: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        setLastError(msg);
        toast.error(msg);
      },
    });

    const applyMutation = useMutation({
      mutationFn: (pullFirst: boolean) => applyCall({ pullFirst }),
      onSuccess: (res) => {
        setLastError(null);
        setLastLogs(
          res.steps.map((s) => `[${s.ok ? "OK" : "FAIL"}] ${s.step}: ${s.detail}`),
        );
        updateInspectCache(res.inspect);
        toast.show(t("applyDone"));
      },
      onError: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        setLastError(msg);
        toast.error(msg);
      },
    });

    const exportMutation = useMutation({
      mutationFn: (force: boolean) => exportCall({ push: true, force }),
      onSuccess: (res) => {
        setLastError(null);
        setLastLogs([res.message, ...res.changedFiles.map((f) => `  ${f}`)]);
        updateInspectCache(res.inspect);
        toast.show(t("exportDone"));
      },
      onError: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        setLastError(msg);
        toast.error(msg);
      },
    });

    const updatePluginsMutation = useMutation({
      mutationFn: () => updatePluginsCall({ checkOnly: false, includeSelf: true }),
      onSuccess: (res) => {
        setLastError(res.ok ? null : res.message);
        setLastLogs([
          res.message,
          ...res.items.map((item) => `[${item.status.toUpperCase()}] ${item.id}: ${item.detail}`),
        ]);
        updateInspectCache(res.inspect);
        if (res.ok) {
          toast.show(t("updatePluginsDone"));
        } else {
          toast.error(res.message);
        }
      },
      onError: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        setLastError(msg);
        toast.error(msg);
      },
    });

    const restoreMutation = useMutation({
      mutationFn: (backupId: string) => restoreCall({ backupId }),
      onSuccess: (res) => {
        setLastError(null);
        setLastLogs([
          `Restored backup ${res.backupId}`,
          ...res.restoredFiles,
          ...res.restoredPlugins,
        ]);
        updateInspectCache(res.inspect);
        toast.show(t("restoreDone"));
      },
      onError: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        setLastError(msg);
        toast.error(msg);
      },
    });

    const busy =
      syncNowMutation.isPending ||
      refreshMutation.isPending ||
      pullMutation.isPending ||
      applyMutation.isPending ||
      exportMutation.isPending ||
      updatePluginsMutation.isPending ||
      restoreMutation.isPending;

    if (inspectQuery.isPending) {
      return (
        <View style={{ flex: 1, backgroundColor: colors.surface0, justifyContent: "center" }}>
          <Loading />
        </View>
      );
    }

    if (inspectQuery.isError) {
      return (
        <View style={{ flex: 1, backgroundColor: colors.surface0, padding: 24, gap: 12 }}>
          <Text style={{ color: colors.statusDanger, fontSize: 14, fontWeight: "600" }}>
            {inspectQuery.error instanceof Error
              ? inspectQuery.error.message
              : String(inspectQuery.error)}
          </Text>
          <View style={{ flexDirection: "row", gap: 10 }}>
            <ActionButton
              label={t("refresh")}
              onPress={() => void inspectQuery.refetch()}
              colors={colors}
            />
            <ActionButton label={t("openSettings")} onPress={openSettings} colors={colors} />
          </View>
        </View>
      );
    }

    const data = inspectQuery.data;
    const autoSync = data.autoSync;
    const backups = backupsQuery.data?.backups ?? [];
    const hasConflict =
      autoSync?.lastOutcome === "conflict" ||
      (data.repo.behind > 0 && Boolean(autoSync?.localChangesDetected));
    const hasLocalOnlySettings = data.settings.some((s) => s.action === "local-only");
    const hasPendingLocalPush = Boolean(autoSync?.localChangesDetected) || hasLocalOnlySettings;

    const cardStyle = {
      backgroundColor: colors.surface1,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.border,
      padding: layout.compact ? 12 : 16,
      gap: 10,
    };

    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: colors.surface0 }}
        contentContainerStyle={{
          padding: layout.compact ? 14 : 24,
          gap: 16,
          maxWidth: 920,
          width: "100%",
          alignSelf: "center",
        }}
      >
        {/* Header & Primary Actions */}
        <View style={{ gap: 6 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 8,
            }}
          >
            <View style={{ gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: 20, fontWeight: "700" }}>
                {t("title")}
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>
                {t("subtitle")}
              </Text>
            </View>
            <StatusBadge
              text={
                data.pendingChangesCount > 0
                  ? `${data.pendingChangesCount} ${t("pendingChanges")}`
                  : hasPendingLocalPush
                    ? t("localChangesBadge")
                    : t("inSync")
              }
              tone={
                data.pendingChangesCount > 0
                  ? "accent"
                  : hasPendingLocalPush
                    ? "warn"
                    : "ok"
              }
              colors={colors}
            />
          </View>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
            <ActionButton
              label={t("syncNow")}
              primary
              disabled={busy || data.host.versionMismatch || Boolean(data.host.error)}
              onPress={() => syncNowMutation.mutate()}
              colors={colors}
            />
            <ActionButton
              label={t("pullAndApply")}
              disabled={busy || data.host.versionMismatch || Boolean(data.host.error)}
              onPress={() => applyMutation.mutate(true)}
              colors={colors}
            />
            <ActionButton
              label={t("exportAndPush")}
              disabled={busy || !data.repo.isGitRepo || Boolean(data.host.error)}
              onPress={() => exportMutation.mutate(false)}
              colors={colors}
            />
            <ActionButton
              label={t("updateAllPlugins")}
              disabled={busy || data.host.versionMismatch || Boolean(data.host.error)}
              onPress={() => updatePluginsMutation.mutate()}
              colors={colors}
            />
            <ActionButton
              label={t("cloneOrPull")}
              disabled={busy}
              onPress={() => pullMutation.mutate()}
              colors={colors}
            />
            <ActionButton
              label={t("refresh")}
              disabled={busy}
              onPress={() => refreshMutation.mutate()}
              colors={colors}
            />
            <ActionButton
              label={t("openSettings")}
              disabled={busy}
              onPress={openSettings}
              colors={colors}
            />
          </View>
        </View>

        {/* Conflict Resolution Banner */}
        {hasConflict && (
          <View
            style={{
              backgroundColor: colors.surface1,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: colors.statusWarning,
              padding: 14,
              gap: 10,
            }}
          >
            <Text style={{ color: colors.statusWarning, fontSize: 14, fontWeight: "700" }}>
              {t("conflictTitle")}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {t("conflictHint")}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <ActionButton
                label={t("useRemoteBtn")}
                primary
                disabled={busy || data.host.versionMismatch || Boolean(data.host.error)}
                onPress={() => applyMutation.mutate(true)}
                colors={colors}
              />
              <ActionButton
                label={t("overwriteRemoteBtn")}
                danger
                disabled={busy || !data.repo.isGitRepo || Boolean(data.host.error)}
                onPress={() => exportMutation.mutate(true)}
                colors={colors}
              />
            </View>
          </View>
        )}

        {/* Block / Error Banner */}
        {(data.blockReason || lastError) && (
          <View
            style={{
              backgroundColor: colors.surface1,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: colors.statusDanger,
              padding: 12,
              gap: 6,
            }}
          >
            {data.blockReason ? (
              <Text style={{ color: colors.statusDanger, fontSize: 13 }}>{data.blockReason}</Text>
            ) : null}
            {lastError ? (
              <Text style={{ color: colors.statusDanger, fontSize: 12 }}>{lastError}</Text>
            ) : null}
          </View>
        )}

        {/* Auto Mutual Sync Card */}
        {autoSync && (
          <View style={cardStyle}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 8,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>
                {t("autoSyncCard")}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                <StatusBadge
                  text={autoSync.autoPullApply ? t("autoPullOn") : t("autoPullOff")}
                  tone={autoSync.autoPullApply ? "accent" : "ok"}
                  colors={colors}
                />
                <StatusBadge
                  text={autoSync.autoExportPush ? t("autoPushOn") : t("autoPushOff")}
                  tone={autoSync.autoExportPush ? "accent" : "ok"}
                  colors={colors}
                />
                <StatusBadge
                  text={`${autoSync.intervalMinutes} ${t("intervalUnit")}`}
                  tone="ok"
                  colors={colors}
                />
                <StatusBadge
                  text={t(outcomeLabelKey(autoSync.lastOutcome))}
                  tone={outcomeTone(autoSync.lastOutcome)}
                  colors={colors}
                />
              </View>
            </View>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {[
                `${t("lastRunLabel")}: ${autoSync.lastRunAt ? formatShortTime(autoSync.lastRunAt) : t("neverRun")}`,
                autoSync.nextRunAt
                  ? `${t("nextRunLabel")}: ${formatShortTime(autoSync.nextRunAt)}`
                  : "",
                autoSync.baselineCommit
                  ? `${t("baselineLabel")}: ${autoSync.baselineCommit}`
                  : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
            {autoSync.lastMessage ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                {autoSync.lastMessage}
              </Text>
            ) : null}
            {autoSync.localChangesDetected ? (
              <Text style={{ color: colors.statusWarning, fontSize: 12 }}>
                {t("localChangesHint")}
              </Text>
            ) : null}
          </View>
        )}

        {/* Host & Repo Status Cards */}
        <View
          style={{
            flexDirection: layout.compact ? "column" : "row",
            gap: 12,
          }}
        >
          <View style={[cardStyle, { flex: 1 }]}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>
                {t("hostCard")}: {data.host.hostname}
              </Text>
              <StatusBadge
                text={data.host.versionMismatch ? t("versionMismatch") : t("versionOk")}
                tone={data.host.versionMismatch ? "danger" : "ok"}
                colors={colors}
              />
            </View>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              CLI {data.host.cliVersion || "?"} · Daemon {data.host.daemonVersion || "?"}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              PASEO_HOME: {data.host.paseoHome}
            </Text>
          </View>

          <View style={[cardStyle, { flex: 1 }]}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>
                {t("repoCard")}
              </Text>
              <StatusBadge
                text={
                  data.repo.isGitRepo
                    ? `${data.repo.branch || "main"} @ ${data.repo.headCommit || "-"}`
                    : t("uninitialized")
                }
                tone={data.repo.dirty ? "warn" : "ok"}
                colors={colors}
              />
            </View>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {data.repo.repoPath}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {data.repo.remoteUrl || data.repo.repoUrl}
            </Text>
            {(data.repo.behind > 0 || data.repo.ahead > 0 || data.repo.dirty) && (
              <Text style={{ color: colors.statusWarning, fontSize: 12 }}>
                {[
                  data.repo.behind > 0 ? `${t("behindHint")} ${data.repo.behind}` : "",
                  data.repo.ahead > 0 ? `${t("aheadHint")} ${data.repo.ahead}` : "",
                  data.repo.dirty ? t("dirtyWarning") : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            )}
          </View>
        </View>

        {/* Last Action Logs */}
        {lastLogs.length > 0 && (
          <View style={cardStyle}>
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>
              {t("lastResult")}
            </Text>
            {lastLogs.map((line, idx) => (
              <Text key={idx} style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                {line}
              </Text>
            ))}
          </View>
        )}

        {/* Plugin Convergence Plan */}
        <View style={cardStyle}>
          <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "700" }}>
            {t("pluginsSection")} ({data.plugins.length})
          </Text>
          {data.plugins.map((item) => (
            <View
              key={item.id}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingVertical: 6,
                borderTopWidth: 1,
                borderTopColor: colors.border,
                gap: 10,
              }}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  {item.id}
                </Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                  {item.detail}
                </Text>
              </View>
              <StatusBadge
                text={item.action === "ok" ? item.desired.toUpperCase() : item.action.toUpperCase()}
                tone={pluginTone(item)}
                colors={colors}
              />
            </View>
          ))}
        </View>

        {/* Settings Sync Plan */}
        <View style={cardStyle}>
          <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "700" }}>
            {t("settingsSection")} ({data.settings.length})
          </Text>
          {data.settings.map((item) => (
            <View
              key={item.repoPath}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingVertical: 6,
                borderTopWidth: 1,
                borderTopColor: colors.border,
                gap: 10,
              }}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  {item.label}
                </Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                  {item.targetPath}
                </Text>
                {item.action === "delete" ? (
                  <Text style={{ color: colors.statusWarning, fontSize: 12 }}>
                    {t("settingDetailDelete")}
                  </Text>
                ) : item.action === "local-only" ? (
                  <Text style={{ color: colors.statusWarning, fontSize: 12 }}>
                    {t("settingDetailLocalOnly")}
                  </Text>
                ) : null}
              </View>
              <StatusBadge
                text={t(settingActionLabelKey(item.action))}
                tone={settingTone(item)}
                colors={colors}
              />
            </View>
          ))}
        </View>

        {/* Agent Profiles Sync Plan */}
        {data.agentProfiles && data.agentProfiles.length > 0 && (
          <View style={cardStyle}>
            <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "700" }}>
              {t("agentProfilesSection")} ({data.agentProfiles.length})
            </Text>
            {data.agentProfiles.map((item) => (
              <View
                key={item.name}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingVertical: 6,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                  gap: 10,
                }}
              >
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                    {item.name}
                  </Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                    {item.model ? `${item.provider}/${item.model}` : item.provider} ·{" "}
                    {formatProfileDetail(item, t)}
                  </Text>
                </View>
                <StatusBadge
                  text={t(profileActionLabelKey(item.action))}
                  tone={profileTone(item)}
                  colors={colors}
                />
              </View>
            ))}
          </View>
        )}

        {/* External Git Repos */}
        {data.externalGitRepos && data.externalGitRepos.length > 0 && (
          <View style={cardStyle}>
            <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "700" }}>
              {t("externalReposSection")} ({data.externalGitRepos.length})
            </Text>
            {data.externalGitRepos.map((item) => (
              <View
                key={item.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingVertical: 6,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                  gap: 10,
                }}
              >
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                    {item.id}
                  </Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                    {item.targetPath}
                  </Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                    {item.detail}
                  </Text>
                </View>
                <StatusBadge
                  text={item.action.toUpperCase()}
                  tone={externalRepoTone(item)}
                  colors={colors}
                />
              </View>
            ))}
          </View>
        )}

        {/* Extra Unmanaged Plugins */}
        {data.extraInstalledPlugins.length > 0 && (
          <View style={cardStyle}>
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>
              {t("extraSection")} ({data.extraInstalledPlugins.length})
            </Text>
            {data.extraInstalledPlugins.map((p) => (
              <Text key={p.id} style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                • {p.id} ({p.enabled ? "enabled" : "disabled"}, {p.status})
              </Text>
            ))}
          </View>
        )}

        {/* Recent Local Backups */}
        <View style={cardStyle}>
          <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>
            {t("backupsSection")}
          </Text>
          {backups.length === 0 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("noBackups")}</Text>
          ) : (
            backups.slice(0, 5).map((b) => (
              <View
                key={b.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingVertical: 6,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                  gap: 10,
                }}
              >
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
                    {b.id}
                  </Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                    {b.createdAt} · {b.filesCount} files · {b.pluginsCount} plugins
                  </Text>
                </View>
                <ActionButton
                  label={t("restore")}
                  disabled={busy}
                  onPress={() => restoreMutation.mutate(b.id)}
                  colors={colors}
                />
              </View>
            ))
          )}
        </View>
      </ScrollView>
    );
  };
}
