---
status: accepted
---

# 将 Colab 插件改为通用 SSH 网关并与 SSH 远端彻底解耦

旧版 Colab 插件把连接藏在私有 `~/.ssh/agy-max-colab.conf` 中，并在 `ssh-remote` 插件与远端环境里硬绑定 Antigravity 专属窗口、远端 OAuth 凭据与 Drive 强制挂载，导致每次宿主升级容易回归，且 Codex、DioCode、终端等其他 SSH 客户端无法直接复用。我们决定将 Colab 插件重定位为与 Antigravity 宿主和 `ssh-remote` 完全解耦的「通用远程 GPU 算力台」：开机后在远端启动独立 `sshd` 并经本机固定端口转发暴露标准 `ssh -p <port> root@127.0.0.1` 与随机密码，供同一台电脑上的 SSH 客户端接入。

## Considered Options

- **公网穿透作为默认传输（frp / ngrok / cloudflared）**：支持跨设备直连，但引入自建中转或第三方账号门槛、额外延迟与公网 SSH 暴露面。改为先落零门槛的本机端口转发，同时在架构上抽象出传输层接口，预留未来公网穿透扩展。
- **在 `ssh-remote` 中保留 Colab 特判或「一键添加」跨插件调用**：能省去一次复制粘贴，但会维持两个插件之间的隐式耦合。选择彻底零耦合，让 `ssh-remote` 只做纯 SSH，Colab 面板只提供标准 SSH 命令与密码复制（终端用户应分别输入命令和密码）。
- **拉起脱离 Antigravity 生命周期的独立常驻守护进程**：关闭 Antigravity 后外部客户端不会断连，但脱离进程的存活状态、代理桥接回收与僵尸进程治理复杂度显著上升。选择让本地端口转发随 Antigravity 后台存活，退出只停转发不关云端机器，重开后自动接回。
- **每次开机分配随机端口与随机主机指纹，或直接改写用户 `~/.ssh/config`**：前者会让 AGY、Codex、DioCode 每次换卡都改配置并触发 `known_hosts` 冲突；后者容易与用户自己的 SSH 配置管理工具（如 `agy-ssh-connect`、`codex-ssh-connect`）争夺 Host 块。选择每台主机绑定固定本地端口与持久化主机密钥，且默认不修改 `~/.ssh/config`。
- **长期保存登录密码（明文或钥匙串）**：增加凭据保存与钥匙串弹窗负担。选择每次开机（及重启重接时）刷新高强度随机密码不落盘，并通过自动同步恢复 `/root/.ssh/authorized_keys` 让已配过免密的客户端无感续连。

## Consequences

- **传输抽象与本机端口转发**：继续复用经 Colab 内核校验主机密钥的唯一官方 `ControlMaster` 隧道绕开 Colab 单连接 HTTP 429 限制，通过 `ssh -L 127.0.0.1:<固定端口>:127.0.0.1:<远端隔离端口>` 仅在回环地址暴露标准 SSH 入口。转发层抽象为独立传输接口，未来接入公网穿透时无需改动主机管理与远端 `sshd` 逻辑。
- **远端隔离 `sshd` 与双认证**：不改动 Colab 自带 2222 端口的 `sshd`，在运行时内启动独立 `sshd` 实例，同时开启随机密码认证与公钥认证，完整兼容 `ssh-copy-id` 以及 Antigravity、Codex、Claude Code、DioCode、终端等标准客户端。
- **固定端口与稳定主机身份**：每台 Colab 主机绑定固定本地端口（端口若被本机其他进程占用则明确报错提醒修改，绝不静默换端口）与持久化 Ed25519 主机密钥（开机时经校验通道下发给远端隔离 `sshd`），减少换卡重开后外部客户端遇到 `REMOTE HOST IDENTIFICATION HAS CHANGED` 的情况。
- **临时密码与公钥自动恢复**：每次开机生成随机密码，不写入磁盘；退出 Antigravity 只停止本地转发、不关闭云端运行时，重开 Antigravity 自动重新接通运行中主机的固定端口并刷新远端随机密码，面板同时提供手动「重置密码」。每分钟巡检与手动释放前将远端 `/root/.ssh/authorized_keys` 中的合法公钥同步回本机，下次重开机自动回填，并提供「清空已保存公钥」操作。
- **彻底剥离 AGY 专属耦合**：移除 `ssh-remote` 中所有 Colab 专属逻辑，移除 `colab` 与 `ssh-remote` 之间的跨插件调用；移除「记住远端 Antigravity 登录」（`keepSignIn`）、`~/.gemini/antigravity/brain` 软链、`.bashrc` 自动 `cd` 注入及强制 `/content/.agy-colab-venv` 与 `requirements.txt` 安装，保持远端为干净的原生 Colab Linux 环境。
- **Google Drive 改为可选项并支持中途补挂**：每台主机可选「不挂载 / 官方 Google Drive / 独立 rclone Drive」。选择不挂载时开机直接吐出 SSH 入口且无浏览器弹窗；运行中可在面板随时补挂 Drive（挂载后仅提供干净的 `~/workspace` 软链）。凡本次运行时挂载过 Drive，释放前仍沿用 ADR-0001 的严格刷盘与卸载确认。
- **通用空闲自动释放**：开启自动释放时不再依赖 Antigravity 窗口状态，改为检测远端无任何活跃 SSH 客户端连接、无新增后台进程且无 GPU 作业，连续满足 30 分钟后才释放；默认关闭。
- **平台与旧配置迁移**：首期以 macOS 为实机验收目标，实现上避免写死 macOS 专属 API 以便后续扩展至 Windows 与 Linux。升级时自动迁移旧版 `colab-hosts.json`，保留主机名、GPU、大内存与 Drive 配置并顺序分配固定端口（从 `24101` 起），忽略废弃字段。
