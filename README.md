# Paseo Fleet Sync (`paseo-fleet-sync`)

Synchronize Paseo enabled/disabled plugins and whitelisted plugin settings across multiple hosts via a private Git repository.

Works both as a **native Paseo plugin** (desktop / web / mobile with host picker) and as a **zero-dependency standalone CLI** (`node server/cli.mjs`) for bootstrapping or emergency recovery.

## Features

- **Plugin convergence (no version pinning)**:
  - Ensures every plugin in `manifest.plugins.enabled` is installed and enabled (and migrates local directory installs to Git when declared as `github:` / `git:`).
  - Ensures every plugin in `manifest.plugins.disabled` is disabled if present (and never installs missing disabled plugins).
  - Always excludes `paseo-fleet-sync` itself.
- **Settings sync**:
  - Syncs `$PASEO_HOME/plugin-settings/<plugin-id>/*.json` for enabled plugins with canonical JSON diffing and explicit `excludePlugins` / `excludeFiles` filters.
  - Syncs external plugin configs (such as `~/.config/paseo/prompt-manager.json`) with `{{HOME}}` templating.
- **Safety first**:
  - Blocks apply if `paseo --version` differs from the running daemon's `daemonVersion`.
  - Refuses to pull over a dirty working tree (`git pull --ff-only`).
  - Creates a local backup snapshot before every apply and supports one-click restore.
  - Only reloads plugins whose settings actually changed.

## Standalone CLI Usage

```bash
node server/cli.mjs inspect [--fetch]
node server/cli.mjs pull
node server/cli.mjs apply --pull
node server/cli.mjs export
node server/cli.mjs backups
node server/cli.mjs restore <backupId>
```
