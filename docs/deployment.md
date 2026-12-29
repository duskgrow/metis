# 多机部署与接入指南

Metis Server（含 Hub 模式）以单一自包含便携包 `metis-host-<os>-<arch>.tar.gz` 交付，内含匹配版本的 Node.js、裁剪后的运行时依赖与统一入口 `bin/metis`，无需在目标主机安装全局 Node、pnpm、源码或外部 runtime 目录。所有运行态数据位于 `METIS_HOME`（默认 `~/.metis`），包括运行时临时目录 `<METIS_HOME>/tmp`，不触碰宿主 `~/.dsh`。

本文覆盖发行通道、常驻部署、公网入口、SSH 接入与节点发现；组件边界见 [系统架构](architecture.md)，分发形态见 [ADR 0007](decisions/0007-distribution-and-isolated-bootstrapping.md)，隧道与节点生命周期的设计约束分别见 [ADR 0009](decisions/0009-outbound-tunnel-as-sole-hub-node-transport.md) 和 [ADR 0010](decisions/0010-node-lifecycle-classification-and-discovery.md)。

## 1. 发行通道与版本校验

GitHub Releases 是 Metis 无头服务端的发行通道，每个 Release 发布对应平台的 tarball 与统一的 `SHA256SUMS`：

| 通道    | 发布方式                                                                        | 版本格式                                        | 适用场景                 |
| ------- | ------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------ |
| 稳定版  | 推送 `vX.Y.Z` 标签，触发 `.github/workflows/release.yml`                        | `X.Y.Z`                                         | 固定版本的常驻部署       |
| Nightly | `.github/workflows/nightly.yml` 每天 04:00 UTC 检查，也可手动触发并选择 `force` | `X.Y.Z-nightly.YYYYMMDD.<短SHA>.<run>.<attempt>`（Git 标签带 `v` 前缀） | 跟踪 `main` 的预发布验证 |

两个工作流都通过 `package:host` 在对应平台原生构建 `linux-x64`、`win32-x64` 与 `darwin-arm64` 包。Nightly 仅在 `main` 比最新 Nightly Release 更新时发布；提交主题或正文带 `[skip-nightly]` 标记时不视为新工作，因此自动更新 flake pin 的提交不会触发后续 Nightly。Nightly 版本由 UTC 日期、构建源提交短 SHA 与工作流 `run_number.run_attempt` 组成：每个标签对应不可变的 Release 资产，构建源提交在构建前已知，不依赖之后的 flake pin 提交。手动 `force` 会跳过更新判定并创建新的不可变 Nightly，而不是覆盖既有标签或资产。

版本以根目录 `package.json` 的 `version` 为基础 SSOT；`scripts/gen-version.mjs` 在构建时生成 `apps/server/src/version.generated.ts`，发行标签可通过构建环境覆盖基础版本。因此 `bin/metis --version` 与包内 `manifest.json` 使用同一个发行版本。发布辅助逻辑位于 `scripts/nightly-check.mjs`、`scripts/publish-release.mjs` 与 `scripts/update-flake-pin.mjs`，发布脚本支持 `--dry-run`。

### 校验下载包

从同一个 Release 下载目标 tarball 和 `SHA256SUMS`，再校验所选文件。例如 Linux x64：

```bash
curl -fLO https://github.com/<owner>/<repo>/releases/download/<tag>/SHA256SUMS
curl -fLO https://github.com/<owner>/<repo>/releases/download/<tag>/metis-host-linux-x64.tar.gz
grep 'metis-host-linux-x64.tar.gz$' SHA256SUMS | sha256sum -c -
```

macOS 可将最后一行的 `sha256sum` 换成 `shasum -a 256`。校验失败时不要解包或运行。

## 2. 部署通道 A：Nix flake + NixOS 模块

仓库的 `flake.nix` 同时是 Metis 的**分发通道**，不是源码构建配方：

- `packages.metis-host`：固定到稳定版 Release；
- `packages.metis-host-nightly`：固定到某个 Nightly Release；
- `nixosModules.metis`（别名 `nixosModules.default`）：生成 `metis-hub` 与 `metis-server` 两个 systemd **用户**服务。

两个包都通过 `fetchzip` 获取官方 Release tarball 并校验 SRI hash，绝不从源码重建 JavaScript 栈。版本与各系统 hash 集中固定在 `flake.nix` 的 `metisHostChannels`；对应发布工作流成功上传 Release 资产后，会通过 `nix store prefetch-file --unpack --json` 计算解包后的目录树 hash，在独立分支提交 flake pin 更新并创建自动 squash 合并的 PR 写入 `main`（遵守 `main` 的分支规则）。Nightly Release 标签指向构建源提交，flake pin 更新是随后合并到 `main` 的独立提交；因此 flake 部署应锁定包含 pin 的 `main` 提交（例如通过 `flake.lock`），不要把 Nightly Release 标签直接作为 flake input。另外不能直接复用 `SHA256SUMS` 中的压缩包 SHA-256；手动刷新时，准确命令以 `flake.nix` 和 `nix/metis-host.nix` 内注释为准。

> 仓库内包使用 Metis 官方 GitHub Releases 坐标；稳定版与尚未固定 hash 的平台仍保留占位值。实际使用前请确认目标通道和平台已有真实固定值；也可以使用 `metis.lib.mkMetisHost` 为 fork、镜像或自定义版本/hash 构造包。

### NixOS 配置示例

在 flake inputs 中添加 `metis.url = "github:<owner>/<repo>";`，再将以下 `modules` 配置交给 `nixpkgs.lib.nixosSystem`（示例使用 `x86_64-linux`）：

```nix
modules = [
  metis.nixosModules.metis
  {
    services.metis = {
      enable = true;
      package = metis.packages.x86_64-linux.metis-host;
      # 文件内容：METIS_HUB_TOKEN=<cluster-token>
      # 权限 0600，所有者为运行服务的用户。
      hub.tokenFile = "/home/alice/.config/metis/hub.env";
    };
  }
];
```

`hub.enable` 与 `server.enable` 默认均为 `true`；Server 默认连接同机 `http://127.0.0.1:4780`，并复用 `hub.tokenFile`。若当前主机只运行受管 Server，可关闭 Hub 并指向远程入口：

```nix
services.metis = {
  enable = true;
  package = metis.packages.x86_64-linux.metis-host-nightly;
  hub.enable = false;
  server.hubUrl = "https://metis.example.com";
  server.tokenFile = "/home/alice/.config/metis/server.env";
};
```

模块通过 `EnvironmentFile` 注入 `METIS_HUB_TOKEN`，为 Server 设置 `METIS_NODE_KIND=persistent`，并以 `WantedBy=default.target` 启用用户服务。`metis-server` 单元同时将 `pkgs.git` 与 `pkgs.systemd` 纳入 `PATH`，配置 `OOMPolicy=continue` 以及 **`KillMode=mixed` + `TimeoutStopSec=45s`**：直接运行 `systemctl --user restart metis-server`（或 NixOS 重建切换）即可零额外命令触发双阶优雅重启——`systemd` 仅向主进程发送 `SIGTERM`（保留子 ACP 引擎进程以便收尾），`metis-server` 在默认 `25s` 排空窗（可通过 `METIS_DRAIN_TIMEOUT_MS` 在 `1000–300000` ms 间按需调优）内冻结新派单、等待短回合与在途 Git 合流原子落库，超期长任务自动清洁挂起为 `host_draining_parked` 并完整 `await dispose` 后退出，新进程启动即刻按 R0–R3 规则自动对账续跑。在支持用户态 cgroup v2 `memory` / `pids` 委派的 Linux 宿主机上，`MetisTerminalService` 自动通过 `systemd-run --user --scope` 将每条终端命令进程树隔离至 `metis-terminal.slice/metis-term-<taskId>.scope`（按主机有效物理内存动态计算单任务与聚合 slice 上限，默认 `MemorySwapMax=0` 禁止终端命令换页抖动，越界时仅触发局部 OOM 而不影响 `metis-server` 及其他会话；异常崩溃重启后自动安全清扫本切片中早于本实例启动的残留 `metis-term-*.scope`）。如需为重型构建任务覆写配额，可在宿主环境变量中配置 `METIS_TERMINAL_*`（如 `METIS_TERMINAL_TASK_MEMORY_MAX`、`METIS_TERMINAL_SLICE_MEMORY_MAX`、`METIS_TERMINAL_TASK_SWAP_MAX`、`METIS_TERMINAL_ISOLATION=off`）或写入 `<METIS_HOME>/host/env-settings.json` 的 `terminal` 字段（模型侧无法提权修改）。`services.metis.metisHome` 默认为 `%h/.metis`；其他监听地址、端口与节点身份选项见 `nix/modules/metis.nix`。

无头主机需要允许用户服务在未登录时继续运行：

```bash
sudo loginctl enable-linger alice
```

## 3. 部署通道 B：传统 tarball + systemd 用户单元

传统 tarball 面向通用 glibc Linux、macOS 与 Windows。NixOS 主机不能直接使用该通道：包内预构建 Node 需要 ELF patching 才能运行，必须使用上述 Nix flake 通道，由 `autoPatchelfHook` 自动处理预构建二进制。

仓库提供两份可直接复制的模板：

- `templates/systemd/metis-hub.service`
- `templates/systemd/metis-server.service`

它们同样使用 `EnvironmentFile` 注入 token、默认 `METIS_HOME=%h/.metis`，并将 Server 标记为 `persistent`。模板约定的安装根目录是 `~/.local/share/metis/current`；安装到其他位置时调整 `ExecStart`。

```bash
# 1. 解包已校验的发行包（以 Linux x64 为例）
mkdir -p ~/.local/share/metis
tar -xzf metis-host-linux-x64.tar.gz -C ~/.local/share/metis
mv ~/.local/share/metis/metis-host-linux-x64 ~/.local/share/metis/current

# 2. 从仓库复制用户单元
mkdir -p ~/.config/systemd/user
cp templates/systemd/metis-*.service ~/.config/systemd/user/

# 3. 创建权限为 0600 的 ~/.config/metis/hub.env：
#    METIS_HUB_TOKEN=<cluster-token>

# 4. 启动 Hub 与 Server
systemctl --user daemon-reload
systemctl --user enable --now metis-hub metis-server
sudo loginctl enable-linger "$USER"
```

两个模板默认让 Server 连接同机 Hub。若 Hub 在另一台主机，将 `metis-server.service` 中的 `METIS_HUB_URL` 改为 Hub 的 HTTPS 入口，并在 `EnvironmentFile` 中配置相同的 `METIS_HUB_TOKEN`；Server 仍只需监听 `127.0.0.1`，无需开放入站端口。仅运行 Server 时，不要启用 `metis-hub.service`。`metis-server.service` 内置 `KillMode=mixed` 与 `TimeoutStopSec=45s`，直接执行 `systemctl --user restart metis-server` 即可完成默认 `25s` 优雅排空、长任务清洁挂起与重启后自动续跑（可在单元中取消注释 `METIS_DRAIN_TIMEOUT_MS` 调优排空窗，或经 Owner API `GET/POST /api/metis/runtime/drain` 主动探测与触发排空；若 Hub 代理重启切换较慢，可按需通过 `METIS_HUB_RECONNECT_HOLD_MS` 调整默认 `10s` 重连挂起窗）。在具备 cgroup v2 `memory` / `pids` 委派的 `systemd --user` 宿主机上，Server 会自动启用与 NixOS 模块一致的两级 `metis-terminal.slice` / 瞬态 `.scope` 隔离（默认禁用终端子进程 Swap），可在 `metis-server.service` 中取消注释 `METIS_TERMINAL_*` 环境变量或编辑 `<METIS_HOME>/host/env-settings.json` 调整配额；无委派环境自动静默回退至进程组隔离。

首次接入前，先用同一发行包导入 Desktop / Mobile 等客户端的 Ed25519 公钥。`--pubkey -` 可从标准输入读取 PEM，无需单独维护公钥文件（Desktop 的“设置 → 身份”可直接复制包含公钥的完整配对命令）：

```bash
~/.local/share/metis/current/bin/metis pair \
  --device-id desktop-win --label "Windows Desktop" --pubkey - <<'EOF'
-----BEGIN PUBLIC KEY-----
...
-----END PUBLIC KEY-----
EOF
```

也可以继续使用 `--pubkey win.pub` 从文件读取；`--device-id` 必须与客户端配置中的设备 ID 一致。Desktop 首次初始化时自动生成类似 MAC 的随机唯一设备 ID（`metis-xx:xx:xx:xx:xx:xx`），可通过 `METIS_DEVICE_ID` 环境变量为全新配置指定自定义 ID。

需要从源码自行构建便携包时，在目标架构主机执行：

```bash
pnpm run build
pnpm run package:host      # 产出 dist/release/metis-host-<os>-<arch>.tar.gz
pnpm run package:desktop   # 产出 dist/release/metis-desktop-<os>-<arch>.tar.gz
```

便携包仅按根目录 `.node-version` 固定的 Node 版本验证；不要用任意系统 Node 替换包内 Node，否则可能破坏 `node-addon-require-builtin` 原生插件启动钩子。

Desktop 便携包内置 Electron 运行时与无头主机依赖，目标机无需 Node 或源码：解压后直接运行根目录的 `metis-desktop`（Windows 为 `metis-desktop.exe`）。需要为其他目标架构打包时可在构建机交叉组装并追加 `-- --platform <linux|win32> --arch <arch>`；Linux 目标仍依赖系统桌面动态库（如 GTK/NSS）。当前便携包未包含安装器、代码签名与可执行文件图标替换。

## 4. Hub 公网接入与节点连接方向

**Hub 是网格唯一的公网入口。** 配置 `--hub-url https://metis.example.com` 后，Server 主动建立到 `wss://metis.example.com/metis/tunnel` 的持久出站 WSS 隧道，并用 `METIS_HUB_TOKEN` 完成节点握手。Hub 的 HTTP 请求与客户端 WebSocket Upgrade 都通过这条隧道转发到节点本地监听端口；Hub 不会回拨节点。

因此：

- 公网只需暴露 Hub 的 HTTPS / WSS 入口；
- 受管 Server 只需能够**出站**访问 Hub，无需公网 IP、入站防火墙放行或额外的节点隧道；
- 节点可以使用任意本地端口，发现机制不依赖固定端口（见下文 presence 文件）。

### 接入层通用要求

Hub 默认仅监听 `127.0.0.1:4780`。以下示例均假设公网入口为 `https://metis.example.com`，并满足四项条件：

1. 对外提供 HTTPS（443）与 WSS；
2. 将所有路径（包括 `/metis/tunnel`）转发到 `http://127.0.0.1:4780`；
3. 透传原始 `Host`、`Upgrade` / `Connection` 请求头，并允许长连接；
4. 不剥离上游 `Set-Cookie`，不改写 `/nodes/<nodeId>/` 路径前缀。

### 配方 A：Cloudflare Tunnel（无公网 IP 的 Hub 主机）

```yaml
tunnel: <your-tunnel-id>
credentials-file: /etc/cloudflared/<your-tunnel-id>.json

ingress:
    - hostname: metis.example.com
      service: http://127.0.0.1:4780
    - service: http_status:404
```

可选叠加 Cloudflare Access 作为外层纵深防御；Metis Hub 自身的 Ed25519 门禁始终生效。

临时演练可运行 `cloudflared tunnel --url http://127.0.0.1:4780 --protocol http2`，零配置获取 `trycloudflare.com` 临时公网 URL；Quick Tunnel 仅限演练，不用于生产。默认 QUIC 传输在部分网络可能失败，因此显式使用 `--protocol http2`；频繁重建若返回 429，请退避约 45 秒。

### 配方 B：Caddy（公网 Hub 自动 HTTPS）

```caddyfile
metis.example.com {
    reverse_proxy 127.0.0.1:4780
}
```

Caddy 自动签发并续期证书，默认处理 WebSocket 与 `Host` 透传。

### 配方 C（可选兜底）：FRP / Rathole 暴露 Hub

默认部署**不需要**为每个节点配置 FRP / Rathole。只有当你偏好使用自建公网中转来暴露 Hub 时，才使用本配方：

1. 在 Hub 所在主机运行 `frpc` / `rathole` 客户端，将本地 `127.0.0.1:4780` 映射到公网中转机的回环端口（例如 `127.0.0.1:14780`）；
2. 在公网中转机使用 Caddy 或 Nginx 终结 HTTPS，并反向代理到 `127.0.0.1:14780`；所有 Server 仍只主动连接该 Hub 入口。

Nginx 需要显式开启 HTTP/1.1 与 WebSocket 头转发：

```nginx
location / {
    proxy_pass http://127.0.0.1:14780;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
}
```

### 配方 D：纯局域网或 Tailscale

仅在家庭局域网或 Tailscale 私网内使用 Hub 时，无需公网域名：

- **Tailscale Serve**：在 Hub 主机执行 `tailscale serve https / http://127.0.0.1:4780`，提供私网 HTTPS 入口；
- **纯局域网**：启动 Hub 时指定 `METIS_HUB_HOST=<局域网 IP>`，客户端与 Server 使用该内网 Hub 地址。跨不可信网络仍应使用 HTTPS / WSS。

## 5. Desktop 通过 SSH 接入临时节点

SSH 接入适合尚未部署常驻 Server、但可以通过 SSH 登录的远程主机。该能力不经过 Hub：Desktop 建立 SSH 本地端口转发后，`client-core` 像连接内嵌私有节点一样连接转发端点。

### 前提与入口

- Desktop 使用系统 `ssh` 命令以及用户自己的 `~/.ssh/config` / ssh-agent，不引入第三方 SSH 依赖；Windows 需安装或启用 **OpenSSH Client**。
- 远程目标 v1 支持 Linux / macOS。首次自举还需要远程存在 `curl` 或 `wget`，以及 `sha256sum` 或 `shasum`。
- NixOS 目标目前不支持 SSH 自举：自举下载相同的通用 tarball，未修改的包内 Node 与传统 tarball 一样受 ELF 解释器限制而无法直接运行；NixOS 常驻节点请使用 Nix flake 通道。
- 在 Desktop 打开 **设置 → 节点 → SSH 节点**，填写 host，以及可选的 user、SSH port、identity file。连接中与失败状态会显示在表单或节点列表中。

### 探测、复用与自举

Desktop 按以下顺序探测，规则由 [ADR 0010](decisions/0010-node-lifecycle-classification-and-discovery.md) 定义：

1. `~/.metis/host/server.json` 指向存活且健康的 `persistent` 节点，并且当前 Desktop 公钥已授权：通过 `ssh -L` 复用该节点；不会终止它。
2. `~/.metis/nodes/ssh-<deviceId>/host/server.json` 指向本 Desktop 拥有的存活 `ephemeral` 节点：恢复连接。
3. `private`、属于其他 Desktop、文件缺失、pid 已退出或候选不可用：跳过并自举本 Desktop 的临时节点；存活但未授权当前 Desktop 的常驻节点也不会被修改。

自举过程如下：

1. 将匹配版本的发行运行时缓存到远程 `~/.metis/runtime/<version>/`，下载后按 Release 的 `SHA256SUMS` 校验；已有可执行缓存时不重复下载。
2. 使用 `METIS_HOME=~/.metis/nodes/ssh-<deviceId>/`，自动授权当前 Desktop 公钥，并在远程随机回环端口前台运行：

    ```bash
    bin/metis server --host 127.0.0.1 --port <random> \
      --node-kind ephemeral --owner-device-id <deviceId>
    ```

3. 在同一个 SSH 会话中建立 `ssh -L 127.0.0.1:<local-port>:127.0.0.1:<remote-port>`，本地同样使用随机回环端口。

新自举的 Server 在带强制 PTY 的 SSH 会话前台运行；持有会话关闭时发送 `SIGHUP`，触发优雅退出与 presence 清理。Desktop 退出或移除对应书签会关闭自己持有的 SSH 会话。SSH 书签会持久化 host / user / port / identity file（旧书签会按 `SSH [user@]host` 名称与稳定 id 尽量恢复），Desktop 重启后自动重建 SSH 会话；会话意外断开时按退避自动重连，节点列表中的“重连”也会强制重建该 SSH 转发。

v1 仅提供 Desktop 能力，不注册 Hub、不提供 Mobile 入口；远程目标不包含 Windows。

### 命令行手动使用

在已完成 `pnpm run build` 的仓库中，可使用 `scripts/ssh-node.mjs`：

```bash
# 只打印计划，不读取身份或运行 SSH
node scripts/ssh-node.mjs --host <host> --dry-run

# 实际探测并输出 reuse / recover / bootstrap 决策
node scripts/ssh-node.mjs --host <host> --probe-only

# 建立连接；进程存活期间保持 SSH 会话
node scripts/ssh-node.mjs --host <host> --user <user> --identity-file <path>
```

默认从 `https://github.com/duskgrow/metis/releases/download` 获取发行包。可用 `--release-base <url>` 或 `METIS_RELEASE_BASE_URL` 覆盖下载基址，用 `--release-version <version>` 选择其他发行版本。完整参数见 `node scripts/ssh-node.mjs --help`。

## 6. Presence 文件与节点发现

每个 Metis Server 在 HTTP 监听成功后，原子写入 `<METIS_HOME>/host/server.json`，优雅退出时删除。异常退出可能留下旧文件，因此发现方还会校验 pid，并在复用常驻节点前请求 `/metis/health`；**不需要扫描或约定固定端口**。

节点连接 Hub（使用隧道）时会创建 `<METIS_HOME>/node-identity.json`；不连接 Hub 的纯 SSH 临时节点不会创建该文件，这是预期行为，不是故障。

文件包含以下字段：

| 字段                   | 含义                                                    |
| ---------------------- | ------------------------------------------------------- |
| `nodeId`               | 节点标识                                                |
| `pid`、`port`          | 当前进程与实际监听端口                                  |
| `kind`                 | `persistent`、`private` 或 `ephemeral`                  |
| `ownerDeviceId`        | 私有 / 临时节点所属 Desktop；`persistent` 固定为 `null` |
| `hubUrl`               | 已配置的 Hub 地址，未配置时为 `null`                    |
| `version`、`startedAt` | Metis 版本与本次启动时间                                |

三类节点的语义如下：

| `kind`       | 生命周期                         | 默认状态位置                     |
| ------------ | -------------------------------- | -------------------------------- |
| `persistent` | 由 systemd 用户服务等独立托管    | `~/.metis/`                      |
| `private`    | 跟随 Desktop 内嵌进程            | Desktop 自己的 `METIS_HOME/`     |
| `ephemeral`  | 跟随 SSH 会话与 Desktop 使用过程 | `~/.metis/nodes/ssh-<deviceId>/` |

启动方可通过 `--node-kind` / `--owner-device-id` 或 `METIS_NODE_KIND` / `METIS_OWNER_DEVICE_ID` 显式指定分类；未指定时 `kind` 默认为 `persistent`，节点不会自行猜测身份。

默认 SSH 发现只扫描 `~/.metis/host/server.json` 与 `~/.metis/nodes/ssh-<本机 deviceId>/host/server.json`。自定义 `METIS_HOME` 的部署仍会在各自状态根写 presence，但**不在默认 SSH 自动发现范围内**；这是当前明确的边界。

同机运行 Desktop 与常驻 `metis-server` 时，Desktop 启动本机节点前会先探测当前 `<METIS_HOME>/host/server.json`（校验 `pid` 存活并请求 `/metis/health`）：若检测到同一 `METIS_HOME` 下已有健康运行中的本地 `metis-server`（如 `persistent` 常驻节点），则自动复用该实例而不再拉起第二个内嵌 `private` Server，退出时也不会终止该外部实例或改动其 `server.json`；若该节点同时注册到了同一个 Hub，Desktop 会按 `nodeId` 对 Hub 节点列表去重，避免本机重复显示。仅在未检测到存活实例（或该实例已停止并触发重连）时，Desktop 才回退拉起内嵌 `private` Server。`host/server.json` 的写入与清理均按 `pid` 校验归属：不会覆盖或删除仍存活实例的 presence；若记录中的 `pid` 仍存活但 `/metis/health` 瞬时失败，Desktop 会保持错误态并退避重试，拒绝在同 `METIS_HOME` 上另起第二个 Server。
