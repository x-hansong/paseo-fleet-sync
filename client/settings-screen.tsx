import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { type FleetSyncLanguage, fleetSyncSettings } from "../shared/settings";
import { useFleetSyncI18n } from "./i18n";

export function FleetSyncSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const state = useSettings(fleetSyncSettings);
  const { t } = useFleetSyncI18n();
  const toast = useToast();
  const colors = theme.colors;

  const [repoUrl, setRepoUrl] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [cliPath, setCliPath] = useState("");
  const [initialized, setInitialized] = useState(false);

  useEffect(() => {
    if (state.status === "ready" && !initialized) {
      setRepoUrl(state.values.repoUrl);
      setRepoPath(state.values.repoPath);
      setCliPath(state.values.cliPath);
      setInitialized(true);
    }
  }, [state, initialized]);

  if (state.status === "loading") {
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
        <Loading />
      </View>
    );
  }

  if (state.status !== "ready") {
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0, padding: 20 }}>
        <Text style={{ color: colors.statusDanger, fontSize: 13 }}>{state.error}</Text>
      </View>
    );
  }

  const values = state.values;
  const revision = state.revision;

  const saveAll = async (overrideLang?: FleetSyncLanguage) => {
    const ok = await state.save(
      {
        repoUrl: repoUrl.trim(),
        repoPath: repoPath.trim(),
        cliPath: cliPath.trim(),
        language: overrideLang ?? values.language,
      },
      revision,
    );
    if (ok) {
      toast.show(t("savedToast"));
    } else {
      toast.error(t("saveFailedToast"));
    }
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 24,
        gap: 20,
        maxWidth: 760,
        width: "100%",
        alignSelf: "center",
      }}
    >
      <SettingsSection title={t("settingsSectionRepo")}>
        <SettingsCard>
          <SettingsInput
            label={t("repoUrlLabel")}
            hint={t("repoUrlHint")}
            initialValue={values.repoUrl}
            placeholder="git@github.com:owner/paseo-sync-config.git"
            disabled={state.saving}
            onChangeText={setRepoUrl}
          />
          <SettingsInput
            label={t("repoPathLabel")}
            hint={t("repoPathHint")}
            initialValue={values.repoPath}
            placeholder="~/.config/paseo/sync-config"
            disabled={state.saving}
            onChangeText={setRepoPath}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settingsSectionEnv")}>
        <SettingsCard>
          <SettingsInput
            label={t("cliPathLabel")}
            hint={t("cliPathHint")}
            initialValue={values.cliPath}
            placeholder="/Applications/Paseo.app/Contents/Resources/bin/paseo"
            disabled={state.saving}
            onChangeText={setCliPath}
          />
          <SettingsSelect<FleetSyncLanguage>
            label={t("languageLabel")}
            hint={t("languageHint")}
            value={values.language}
            disabled={state.saving}
            options={[
              { label: "Auto / 中文", value: "auto" },
              { label: "简体中文", value: "zh-CN" },
              { label: "English", value: "en" },
            ]}
            onValueChange={(language) => {
              void saveAll(language);
            }}
          />
          <SettingsAction
            label={t("saveBtn")}
            actionLabel={t("saveBtn")}
            disabled={state.saving}
            onPress={() => {
              void saveAll();
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
