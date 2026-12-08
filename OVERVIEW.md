# Fleet Sync

Fleet Sync keeps enabled plugins, disabled plugins, and whitelisted plugin settings synchronized mutually across multiple Paseo daemon hosts through your own private Git repository.

## How it works

Each Paseo daemon reads and writes the same declarative `manifest.json` and settings templates in your private Git repository. Client surfaces (desktop, web, and mobile) share a single console screen with Paseo's built-in host picker (accessible via Command Center or Settings > Plugins > Fleet Sync) so you can inspect, sync, export, update plugins, or roll back any connected host.

Each host stores a local 3-way sync baseline under `~/.local/state/paseo-fleet-sync/sync-state.json`. When background sync runs (30 seconds after daemon startup and on the configured interval):

- If only the remote repository has new commits, the host pulls fast-forward, creates a local backup, applies plugin and settings changes (including removing files deleted in the repository since the host's last baseline), and reloads only affected plugins.
- Local-only plugin settings files that do not yet exist in the repository are preserved on disk and excluded from the post-apply baseline (surfaced as `LOCAL ONLY`), so resolving a conflict with **Pull & Apply** never swallows newly created local configs and lets the next sync cycle push them to peer hosts.
- If only the local host has plugin or whitelisted settings changes since its last synced baseline, the host exports, commits, and pushes them to the private repository so other hosts pick them up automatically.
- If both the local host and the remote repository changed concurrently, automatic sync pauses and prompts you in the UI to either apply remote changes or force-push local changes.

When plugin revision syncing is enabled (default), Fleet Sync also records the installed revision of each enabled plugin (and Fleet Sync itself) in `manifest.json`. Upgrading a plugin on any host propagates that tested revision to peer hosts without blindly pulling unreviewed upstream code in the background. Local `{{HOME}}` placeholders in external settings files are expanded per host.

Fleet Sync can also selectively synchronize `daemon.agentProfiles` across hosts via `settings/agent-profiles.json` (`syncAgentProfiles`, default enabled): profiles are matched by ID or name (case-insensitive) and merged into each host's `config.json` without touching relay/provider/listen sections, preserving existing local profile IDs and host-only profiles (`merge-by-name`), followed by `paseo reload` without restarting the daemon.

Fleet Sync can also keep declared external Git repositories (`settings.externalGitRepos`, such as `paseo-prompt-manager`'s `prompt-lib`) converged across hosts: cloning into missing or empty directories on new hosts and fast-forward pulling clean repositories during background sync cycles without overwriting uncommitted local changes or diverged histories.

## Setup

1. Create a private Git repository containing `manifest.json` and your settings files, and ensure each participating host has Git read/write access to it.
2. Open Settings > Plugins > Fleet Sync on each host to configure the Git remote URL, optional local repo path (defaults to `~/.config/paseo/sync-config`), auto-pull and auto-push toggles, and check interval.
3. If your daemon runs in a GUI environment whose `PATH` does not include `paseo`, set the absolute CLI path in plugin settings.
4. Open Fleet Sync from the Command Center (`Open Fleet Sync`) or via Settings > Plugins > Fleet Sync, and run Sync Now or Pull & Apply to initialize the local baseline.

## Capabilities, data, and limits

- Reads local plugin status and writes files inside `$PASEO_HOME/plugin-settings/` and configured external template targets.
- Runs local `git` and `paseo` CLI commands as the daemon user.
- Sends configuration data only to the Git remote you configure.
- Refuses to apply changes or update plugins when the installed `paseo` CLI version differs from the running daemon version.
- Creates a local backup snapshot under `~/.local/state/paseo-fleet-sync/backups/` before applying changes.
- Never syncs `config.json` as a whole (only the optional `daemon.agentProfiles` subset is merged surgically when `syncAgentProfiles` is enabled), `hosts.json`, `daemon-keypair.json`, `plugin-data/`, or Fleet Sync's own host-specific settings.
