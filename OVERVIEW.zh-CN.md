# 多机同步（Fleet Sync）

Fleet Sync 通过你自己的私有 Git 仓库，在多台 Paseo Daemon 主机之间自动互相收敛已启用插件、已禁用插件、白名单插件设置、外部 Git 仓库以及可选的 Agent Profiles。

## 工作原理

每台 Paseo 主机读写私有 Git 仓库中同一份声明式 `manifest.json` 与配置模板。桌面端、Web 端与移动端共享同一个同步控制台界面（可通过命令面板搜索 `Open Fleet Sync` 或在 **Settings → Plugins → Fleet Sync** 打开），配合 Paseo 内置的主机切换器即可查看、同步、导出、批量更新插件或恢复任一在线主机的备份。

每台主机都会在 `~/.local/state/paseo-fleet-sync/sync-state.json` 维护本地三方同步基线。当后台自动同步触发（Daemon 启动 30 秒后及后续按设定间隔执行）时：

- **仅远端有新提交**：自动执行 `git pull --ff-only`、创建本地备份、收敛插件与设置（包括先备份再清理远端相对上次基线已删除的配置文件），并仅重载受影响的插件。
- **未入仓的本机新增配置保护**：尚未进入仓库的本机插件配置文件会在界面标为「仅本机」，执行「拉取并同步本机」时保留在磁盘且不会被吞入远端基线，下一轮同步即可自动推送给其他主机。
- **仅本机相对基线有变更**：自动导出本机插件启停、白名单设置或 Profile 改动，提交并推送到私有仓库，让其他主机自动接收。
- **本机与远端并发改动**：自动同步立即暂停，并在界面弹出冲突提示，由你选择「采用远端（拉取并应用）」或「采用本机（覆盖推送）」。

开启插件代码版本同步（默认开启）后，Fleet Sync 会在 `manifest.json` 中记录每个已启用插件（以及 Fleet Sync 自身）的已安装版本。在任意一台主机升级插件后，经过验证的版本会自动同步到其他主机，避免后台盲目拉取未经验证的上游代码。外部配置文件模板中的 `{{HOME}}` 占位符会按目标主机目录自动展开。

开启选择性 Agent Profiles 同步（`syncAgentProfiles`，默认开启）后，Fleet Sync 通过仓库中的 `settings/agent-profiles.json` 跨主机同步 `daemon.agentProfiles`：按 Profile 名称（不区分大小写，辅以 ID 兜底）合并进各主机的 `config.json`，不触碰 `listen`、`relay`、`cors`、`providers` 等其他字段，保留目标机已有本地 ID 与独占 Profile（`merge-by-name`），支持 `excludeNames` 排除项，并在写入后自动执行 `paseo reload` 热重载而无需重启 Daemon。

Fleet Sync 还可收敛声明的外部 Git 仓库（`settings.externalGitRepos`，例如 `paseo-prompt-manager` 使用的 `prompt-lib`）：在新主机上自动克隆缺失或空目录，在后续同步周期对干净工作区执行 fast-forward 拉取，遇到未提交改动或分叉历史时安全跳过、绝不覆盖。

## 配置说明

1. 准备一个包含 `manifest.json` 与配置文件的私有 Git 仓库，确保参与同步的各台主机均具备 Git 读写权限。
2. 在每台主机的 **Settings → Plugins → Fleet Sync** 中配置仓库 Git 地址、可选本地仓库路径（默认 `~/.config/paseo/sync-config`）、自动拉取/推送开关、插件版本同步开关、Agent Profiles 同步开关以及检查间隔。
3. 若 Daemon 运行在 `PATH` 不包含 `paseo` 的 GUI 环境中，请在插件设置中填写 `paseo` CLI 的绝对路径。
4. 通过命令面板或插件设置打开同步控制台，点击「立即智能同步」或「拉取并同步本机」完成首次基线初始化。

## 数据读写与边界限制

- 读取本机插件状态，并读写 `$PASEO_HOME/plugin-settings/`、已配置的外部模板目标文件，以及（开启 `syncAgentProfiles` 时）仅针对 `config.json` 内的 `daemon.agentProfiles` 字段执行局部合并。
- 以 Daemon 当前用户身份调用本机 `git` 与 `paseo` CLI 命令。
- 仅向你配置的私有 Git 远端传输配置数据，不连接任何第三方服务。
- 若本机 `paseo` CLI 版本与正在运行的 Daemon 版本不一致，会拒绝执行应用或插件更新以防不兼容。
- 每次应用变更前均会在 `~/.local/state/paseo-fleet-sync/backups/` 创建 `0600` 权限的本地备份快照（其中 Agent Profiles 独立备份，恢复时只回滚 `daemon.agentProfiles` 而不会回滚其他配置）。
- 绝不同步整份 `config.json`、`hosts.json`、`daemon-keypair.json`、`plugin-data/` 或 Fleet Sync 自身的主机专属设置。
