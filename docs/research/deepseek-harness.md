# DeepSeek Harness 外部运行时集成调研

本文记录 Metis 所依赖的底层运行时 DeepSeek Harness（以下简称 DSH）的公开接入契约、当前实测验证结论以及已知限制。

调研与验证基线：

- 底层运行时版本：`0.2.2-rc.5`（版本锁定唯一事实源见根目录 [pnpm-workspace.yaml](../../pnpm-workspace.yaml)）
- 终端发行形态参考：`ccch1mneyyy/dsh-TUI`（独立宿主与便携发行思路）

## 实测验证记录

### 2026-12-09：真实运行时引导与零分叉令牌交换（Windows x64 / Node.js 24.21.0）

- 通过 `packages/dsh-adapter` 动态解析本地已安装 DSH 运行时的公开入口 `@deepseek-ai/dsh/profile-boot`（`runProfile`）与 `@deepseek-ai/dsh-app-boot`（`loadProfileDirectory`、`loadLayeredEnv`），以应用自有 profile 目录装配 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`、`@metis/agent-base`、`@metis/agent-server` 与 `@metis/ui-web-plugins`。
- 验证结果：
  - `@metis/agent-server` 成功在 DSH 原生 WebServer 上挂载 `GET /metis/health` 与 `POST /metis/auth/exchange`；
  - 进程内通过公开 `ctx.connection.authenticatedUrl()` 读取实时 `launchToken`，并委托 `ctx.connection.authorizeIndex()` / `ctx.connection.authorizeConnect()` 签发原生浏览器与 API 会话 Cookie，不需要 fork 或修改上游源码；
  - 自动化冒烟脚本 `scripts/smoke-real-dsh.mjs` 全链路验证通过。

### 2026-12-09：Metis Desktop 托管私有 Server 与节点视图隔离（Windows x64 / Electron 36.9.5）

- 验证结果：
  - `PrivateLocalServerManager` 通过 `ELECTRON_RUN_AS_NODE=1` 拉起独立 `@metis/server` 子进程，监听 `127.0.0.1:0`，解析就绪输出并自动向本地节点授权 Desktop 自身的 Ed25519 设备公钥；
  - 独立 `electron@36.9.5` 配合隔离的 `userData` 目录（`$METIS_HOME/electron-data`）与按节点划分的 Chromium 分区（`persist:metis-node-<nodeId>`）成功启动并渲染完整会话界面；
  - 自动化冒烟脚本 `scripts/smoke-desktop-local.mjs` 在本机终端实测通过。

### 2026-12-10：Linux x64（NixOS）无头生产部署与跨公网握手实测

- 环境：Linux x64（NixOS）、`@deepseek-ai/dsh@0.2.2-rc.5`（pnpm 安装）、`systemd --user` 常驻托管 `metis-hub`（`127.0.0.1:4780`）与 `metis-server`（`127.0.0.1:4790`）。
- 实测结论：
  - **Linux x64 Node 补丁版本敏感**：NixOS 下的 Node.js `24.21.0` 在 `runProfile` 加载阶段触发 `node-addon-require-builtin` 失败（`Unsupported/no-getter`）；切换为官方预编译布局的 Node.js **`24.18.0`** 后启动完全正常。
  - **pnpm 软链解析边界**：pnpm 安装的 `node_modules/@deepseek-ai/dsh` 为软链接，调用 `createRequire` 前必须对其做 `realpathSync` 才能正确解析兄弟依赖 `@deepseek-ai/dsh-app-boot`（已在 `packages/dsh-adapter` 修复）。
  - **跨公网端到端验证通过**：Windows 本机 Metis Desktop 使用真实 Ed25519 设备私钥，经 SSH 端口转发隧道接入 `nix-home` 的 Hub，完整走通 `POST /api/hub/auth/login` → `GET /api/hub/nodes`（发现 `nix-home` 在线）→ `GET /nodes/nix-home/metis/health` → `POST /nodes/nix-home/metis/auth/exchange` 换取浏览器会话 Cookie。

## 已知平台限制与工程约束

1. **Windows 不可复用已打包的宿主桌面可执行文件充当 Electron 壳**：已打包 DSH 桌面程序内置的 `resources/app.asar` 会覆盖外部 `appDir` 参数并争夺同一份 Chromium GPU 缓存；Metis Desktop 必须使用独立 `electron` 依赖并显式设置独立的 `userData` 路径。
2. **Windows NTFS Junction 清理边界**：`ensureMetisServerProfile` 在测试与本地开发阶段会向临时 profile 的 `node_modules/@metis/*` 写入 NTFS Junction。Node.js 的递归 `rmSync` 在特定环境下可能穿透 Junction 删除工作区源码包；所有清理逻辑必须先调用 `unlinkMetisProfileLinks` 或使用 `scripts/safe-rm.mjs` 的 `safeRemoveTree`。
3. **Windows 沙箱内下载可执行文件的完整性级别**：在受限沙箱内安装 Electron 二进制时，Windows 可能给可执行文件打上 `Low Mandatory Level` 标签，导致正常终端启动时触发 Chromium 沙箱崩溃或目录创建 `EPERM`。正常开发环境下安装或使用 `icacls ... /setintegritylevel Medium /T` 修复后恢复正常。
4. **Electron 精确版本锁定与原生 ABI 探针**：`@deepseek-ai/dsh@0.2.2-rc.5` 依赖的 `node-addon-require-builtin@0.1.10` 对 Electron 按精确版本号校验 V8/Node 运行时指纹（支持 `43.0.0`、`44.0.0`、`44.7.0`、`44.11.5`、`45.0.0-alpha.6`）。为保持 Metis Desktop 单一运行时自包含、不依赖外部 Node.js，根目录 [pnpm-workspace.yaml](../../pnpm-workspace.yaml) 将 `electron` 精确锁定为 `44.11.5`（禁止 `^`/`~` 浮动范围，由 `pnpm run verify:contract` 强制校验）；同时通过 `apps/desktop/test/electron-runtime.test.ts` 在 `pnpm run test` / 三平台 CI 中以 `ELECTRON_RUN_AS_NODE=1` 实时探活 `node-addon-require-builtin`，并由 `pnpm run smoke:desktop` 剥离宿主 `DSH_*` 环境变量后直接使用项目自带 Electron 拉起真实本机私有 Server。
5. **上游公开接口演进风险**：DSH 仍处于 `0.2.x` 预发布迭代期。Metis 仅允许在 `packages/dsh-adapter` 内引用上游运行时加载接口，并通过 `scripts/verify-dsh-contract.ts` 在每次构建与 CI 中核验版本锁定与 Bundle 声明一致性。

## 待补充验证项

- 干净 Linux（Ubuntu 24.04）与 macOS 环境下的无头 Server 独立便携打包验证；
- 多客户端并发订阅、断线重连与主机重启后的完整状态恢复测试矩阵（配合 M3 TUI 与 M4 Mobile 一起补齐）。
