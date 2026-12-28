# 开发与贡献指南

## 环境与依赖

- Node.js 版本锁定在 [.node-version](./.node-version)，pnpm 版本锁定在 [package.json](./package.json) 的 `packageManager`；
- Linux / macOS（Nix 用户）可直接运行 `nix develop` 或 `direnv allow` 进入预配置的开发环境（自动提供官方构建的 Node.js、pnpm 与本地 git hooks；Linux 下额外通过 `NIX_LD_LIBRARY_PATH` 补齐 `pnpm-workspace.yaml` 锁定版 Electron 所需的动态库并导出 `METIS_PLAYWRIGHT_BROWSER` 供 `verify:ui` 使用，未启用 `programs.nix-ld` 的 NixOS 主机可改用 `nix develop .#fhs`）；
- 共享第三方依赖与底层运行时版本统一声明在 [pnpm-workspace.yaml](./pnpm-workspace.yaml) 的 `catalog:` 中，成员包使用 `"catalog:"` 引用；
- 不要手工编辑 `pnpm-lock.yaml`，统一通过 `pnpm install` 更新；需要运行构建脚本的依赖须在 `onlyBuiltDependencies` 中显式声明。

## 常用命令

仓库以根目录 `package.json` 的 `pnpm run` 为唯一命令入口：

```bash
pnpm install --frozen-lockfile
pnpm run ci             # 完整本地质量门禁（包含 lint 与 verify:ui；非短路跑完全部检查并输出汇总表）
pnpm run ci:checks      # 仅静态检查（Node 版本、运行时契约、文档链接、密钥扫描）
pnpm run ci:workspace   # 构建、TypeScript 类型检查与全部测试
pnpm run lint           # Desktop 渲染层 ESLint（React Hooks 规则，已纳入本地 ci，不进入 GitHub CI）
pnpm run verify:ui      # Desktop 渲染层多 fixture UI 冒烟与截图（含 hydrating fixture，已纳入本地 ci，不进入 GitHub CI）
pnpm run package:host   # 构建自包含无头主机发行包（dist/release/metis-host-<os>-<arch>.tar.gz）
pnpm run package:desktop # 构建自包含桌面发行包（dist/release/metis-desktop-<os>-<arch>.tar.gz）
pnpm run smoke:server   # 真实主机运行冒烟测试
pnpm run smoke:desktop  # Desktop 私有本地 Server 冒烟测试
```

## 提交规范

仓库采用轻量 commitlint 约定（合并策略为 squash merge，PR 标题与正文直接落地为 commit message）：

```text
type(scope): subject
```

- `type`：`feat | fix | docs | style | refactor | perf | test | build | ci | chore | revert`
- `scope`：可选，小写模块或产品名（如 `desktop`、`hub`、`server`、`tui`、`mobile`、`protocol`、`docs`、`ci`）
- `subject`：**纯英文 ASCII**，不超过 100 字符，末尾不加句号
- 正文（body）：与标题空一行，**支持中文或英文**，自由使用段落与列表，不要残留 PR 模板的 HTML 注释或 AI 署名 trailer

本地校验命令：

```bash
printf '%s\n\n%s\n' "$TITLE" "$BODY" | pnpm run check:commit -- -
```

## 快速验证金字塔

按改动面选择最快的验证层级，不要每次改代码都走完整打包流程：

1. **秒级（单包逻辑与门禁）**：针对改动包运行单测（如 `pnpm --filter @metis/hub test`）或 `pnpm run ci:checks`；完整本地门禁 `pnpm run ci` 会额外运行 `lint` 与 `verify:ui`。
2. **十秒级（多机链路隔离联调）**：运行 `pnpm run dev:stack`，在隔离目录 `.metis-dev` 下同时拉起开发态 Hub（默认 `127.0.0.1:4781`）与一个自动注册的开发态本地 Server，零风险验证登录、代理与切换，绝不触碰生产 `~/.metis`。
3. **分钟级（真实运行时与发版前验收）**：运行 `pnpm run smoke:server` 与 `pnpm run smoke:desktop` 校验真实运行时冷启动与 Desktop 托管进程回收。

## 远程分机自举开发工作流

如果在远程 Linux 主机上主力开发 Metis，同时在 Windows 机器上通过 Metis Desktop 连接该 Linux 节点工作，遵守 **生产/开发双实例物理隔离**（详见 [ADR 0007](./docs/decisions/0007-distribution-and-isolated-bootstrapping.md)）：

- **生产实例常驻不动**：Linux 上的正式 `Metis Server` 与 Windows 上的日常主力 `Metis Desktop` 使用各自默认 `~/.metis` 与正式端口（`:4780`），从独立安装目录运行；不要让正在协助开发的生产 Server 直接覆写重启自身运行的 `dist/`。
- **开发实例隔离验证**：在仓库目录中修改代码后，通过自定义 `METIS_HOME`（如 `.metis-dev`）和开发端口（`:4781`）启动开发态验证；验证稳定后再显式升级生产实例。
- **按平台分工调试界面**：协议、Server、Hub、TUI、Mobile PWA 与 Web 插件均可在远程 Linux 直接开发并通过端口转发实时预览；涉及 Windows 原生窗口壳（`apps/desktop` 边框与布局）时，在 Windows 本机节点直接执行 `pnpm run dev:desktop`（默认隔离至 `.metis-dev/desktop`，绝不触碰 `~/.metis`；如需连指定目录可传 `METIS_HOME=...` 或 `-- --dev-home <dir>`，确需直连生产目录才显式传 `-- --prod-home`）。

## 测试与平台注意

- 单元测试尽量把时间、随机数与文件系统路径作为参数注入，保持可复现；测试与开发运行务必通过自定义 `METIS_HOME` 隔离，不要读写宿主默认 `~/.metis`。
- Windows 下清理可能包含 NTFS Junction（如临时 profile 内的 `node_modules/@metis/*`）的目录时，必须使用 [scripts/safe-rm.mjs](./scripts/safe-rm.mjs) 的 `safeRemoveTree`，避免递归删除穿透到工作区源码。
- 代码或文档中如刻意写入示例密钥，须在同一行附带 `pr-guard:allow` 标记；`pnpm run check:secrets` 会在 CI 与本地拦截未标记的潜在凭据泄露。

## 文档职责分工

每份文档维护单一权威职责，不跨文件重复抄写：

- `README.md`：产品门面与快速开始；
- `CONTRIBUTING.md`：开发流程与工程门禁；
- `docs/product-scope.md`：产品矩阵边界与里程碑；
- `docs/architecture.md`：当前架构、拓扑、状态归属与安全边界；
- `docs/deployment.md`：外网与局域网部署接入配方；
- `docs/work-system.md`：内置跨项目 Work 任务能力设计；
- `docs/design/guide.md`：Metis 界面设计与交互基线；
- `docs/decisions/`：架构决策记录（ADR，只记录“为什么”）；
- `docs/research/`：外部运行时的带日期调研与平台验证结论。

行为、命令或配置变更须在同一变更中同步更新对应文档，并保证 `pnpm run check:docs` 通过。

## CI 说明

| Workflow / Job | 职责 |
| --- | --- |
| `ci.yml` → `checks` | 执行 `pnpm run ci:checks`（Node 版本、运行时契约、文档/Skill 链接、密钥扫描） |
| `ci.yml` → `workspace (ubuntu / macos / windows)` | 三平台并行执行 `pnpm run ci:workspace`（构建、类型检查、单元测试） |
| `commits.yml` → `conventional commits` | 校验 PR 标题（英文 Conventional Commit）与正文 |
| `pr-guard.yml` → `pr guard` | 对 PR 改动执行密钥泄露扫描 |

`pnpm run lint` 与 `pnpm run verify:ui` 已纳入本地 `pnpm run ci`，但不会进入 GitHub CI：`ci.yml` 只调用 `ci:checks` 与 `ci:workspace`。
