# Paseo Fleet Sync (`paseo-fleet-sync`)

Synchronize Paseo enabled/disabled plugins and whitelisted plugin settings mutually across multiple hosts via a private Git repository.

Works both as a **native Paseo plugin** (desktop / web / mobile with host picker) and as a **zero-dependency standalone CLI** (`node server/cli.mjs`) for bootstrapping or emergency recovery.

## Features

- **Automatic mutual multi-host sync (3-way baseline)**:
  - Runs 30 seconds after daemon startup and on a configurable interval (`5` / `15` / `30` / `60` minutes, independently toggleable for **Auto Pull & Apply** and **Auto Export & Push**).
  - Tracks a deterministic SHA-256 baseline snapshot per host (`~/.local/state/paseo-fleet-sync/sync-state.json`):
    - **Only remote changed** → fast-forward pulls, backs up, applies changes, and reloads affected plugins.
    - **Only local changed** → exports local plugin/settings changes, commits (with automatic fallback git identity if unset), and pushes so every peer host receives them automatically.
    - **Both changed concurrently** → pauses auto-sync and surfaces a conflict banner with one-click **Keep Remote** or **Keep Local (Force Export & Push)** resolution.
    - **Push failure rollback** → resets the staging repo cleanly to `HEAD` on auto-push network errors so the working tree never diverges.
- **Plugin convergence & revision propagation**:
  - Ensures every plugin in `manifest.plugins.enabled` is installed and enabled (and migrates local directory installs to Git when declared as `github:` / `git:`).
  - Tracks installed plugin revisions (`syncPluginRevisions`, default enabled): whenever you upgrade a plugin on any host, its tested commit/version is exported to `manifest.json` and automatically propagated to peer hosts (pinning direct Git/npm plugins to that exact revision and updating registry plugins to their reviewed registry pin). Also supports detached self-updates for `paseo-fleet-sync`.
  - Ensures every plugin in `manifest.plugins.disabled` is disabled if present (and never installs missing disabled plugins).
  - Includes a manual **Update All Plugins** action (`fleet.update-plugins` / `update-plugins`) that updates all enabled managed plugins and safely schedules detached self-updates for `paseo-fleet-sync`.
- **Settings, selective Agent Profiles, & external Git repo sync**:
  - Syncs `$PASEO_HOME/plugin-settings/<plugin-id>/*.json` for enabled plugins with canonical JSON diffing, explicit `excludePlugins` / `excludeFiles` filters, repo-anchored baselines (so `Pull & Apply` preserves un-exported `local-only` settings files for the next push instead of swallowing them), and Git-tracked remote deletion propagation (backed up before removal).
  - Selectively syncs `daemon.agentProfiles` via `settings/agent-profiles.json` (`syncAgentProfiles`, default enabled): merges by profile name while preserving local profile IDs and host-only profiles, supports `excludeNames`, backs up `config.json` before patching, and hot-reloads via `paseo reload` without restarting the daemon (never syncs full `config.json`).
  - Syncs external plugin configs (such as `~/.config/paseo/prompt-manager.json`) with `{{HOME}}` templating.
  - Syncs declared external Git repositories (`settings.externalGitRepos`, such as `~/.config/paseo/prompt-lib` for `paseo-prompt-manager`): automatically clones missing or empty directories on new hosts and fast-forward pulls clean repos on every startup/interval cycle, while safely skipping dirty working trees, non-empty non-Git directories, or diverged histories.
- **Safety first**:
  - Blocks apply and plugin updates if `paseo --version` differs from the running daemon's `daemonVersion`.
  - Refuses to pull over a dirty working tree (`git pull --ff-only`).
  - Creates a local backup snapshot before every apply and supports one-click restore.
  - Only reloads plugins whose settings actually changed.

## Standalone CLI Usage

```bash
node server/cli.mjs inspect [--fetch]
node server/cli.mjs sync [--no-pull] [--no-push]
node server/cli.mjs pull
node server/cli.mjs apply [--pull]
node server/cli.mjs export [--no-push] [--force] [-m "<message>"]
node server/cli.mjs update-plugins [--check] [--no-self]
node server/cli.mjs backups
node server/cli.mjs restore <backupId>
```
