# Fleet Sync

Fleet Sync keeps enabled plugins, disabled plugins, and plugin settings synchronized across multiple Paseo daemon hosts through your own private Git repository.

## How it works

Each Paseo daemon reads and applies the same declarative `manifest.json` and settings templates from your private Git repository. Client surfaces (desktop, web, and mobile) share a single sidebar screen with Paseo's built-in host picker so you can inspect, apply, export, or roll back any connected host.

The plugin does not pin plugin versions; it ensures listed enabled plugins are installed and enabled, listed disabled plugins are disabled, and whitelisted plugin settings are synchronized. Local `{{HOME}}` placeholders in external settings files are expanded per host.

## Setup

1. Create a private Git repository containing `manifest.json` and your settings files.
2. Open Settings > Plugins > Fleet Sync on each host and set the Git remote URL (SSH or HTTPS) and optional local path (defaults to `~/.config/paseo/sync-config`).
3. If your daemon runs in a GUI environment whose `PATH` does not include `paseo`, set the absolute CLI path in plugin settings.
4. Open Fleet Sync from the sidebar, click Clone / Pull Repo, review the diff, and apply.

## Capabilities, data, and limits

- Reads local plugin status and writes files inside `$PASEO_HOME/plugin-settings/` and configured external template targets.
- Runs local `git` and `paseo` CLI commands as the daemon user.
- Sends configuration data only to the Git remote you configure.
- Refuses to apply changes when the installed `paseo` CLI version differs from the running daemon version.
- Creates a local backup snapshot under `~/.local/state/paseo-fleet-sync/backups/` before applying changes.
- Never syncs `config.json` as a whole, `hosts.json`, `daemon-keypair.json`, `plugin-data/`, or Fleet Sync's own host-specific settings.
