# 0006. 宿主持久化状态收敛至单一状态根 `METIS_HOME`

- 状态：已接受
- 日期：2026-12-10

## 背景

Metis 产品矩阵在单台个人主机上同时包含配置、设备密钥、白名单、桌面浏览器分区与 Server 运行时目录。如果分别按各平台 XDG、`LOCALAPPDATA`、`Application Support` 分散存放，排查、备份、卸载以及在同一台机器上隔离运行开发实例与生产实例都会变得繁琐且容易出错。

## 决策

所有 Metis 运行时与客户端持久化状态统一收敛至单一状态根 `METIS_HOME`（默认 `~/.metis`），内部按语义划分子目录与文件：

- `authorized_devices.json`：受管主机与 Hub 共享的已配对设备公钥白名单；
- `desktop-config.json`：Metis Desktop 设备身份与连接配置（权限限制为仅当前用户可读写）；
- `electron-data/`：桌面端隔离的浏览器分区与视图存储；
- `host/`：隔离的底层主机运行时根目录（启动前强制覆盖 `DSH_HOME=$METIS_HOME/host` 并剥离父进程残留的 `DSH_*` 运行态变量，确保 Metis 绝不读写宿主的 `~/.dsh`），内部包含 `profile/`、`sessions/`、`storages/`、`cache/`、`host/server.json`（监听 `host`/`port`/pid 等节点运行发现信息，优雅退出时删除）、`host/permissions.json`（宿主级全局权限基线红线配置）、`host/env-settings.json`（按需懒创建、`0o600` 权限的宿主 Shell 与 `direnv` 环境配置）、`host/fast-model.json`（按需懒创建、`0o600` 权限的双槽 L1 `FastDecisionPort` 快模型配置，严禁落盘明文 API Key，仅记录环境变量名 `apiKeyEnvVar` 或宿主凭证仓引用 `credentialRef`，见 [ADR 0015](./0015-metis-chief-v2-work-os-control-plane.md)）与 `host/cli-device.json`（`0o600` 权限的无头主机本机专属 CLI Ed25519 鉴权凭证，供 `metis work` 在线签名调用宿主 HTTP API）；
- `tmp/`：隔离的私有运行时临时目录（启动前强制覆盖 `TMPDIR` / `TEMP` / `TMP`），其中 `tmp/terminal/` 按需懒创建并存放受管终端任务的完整输出日志（易失文件，随会话关闭或服务释放自动清理）；
- `roles/`：用户自定义与覆写内置的声明式角色定义目录（Markdown + YAML frontmatter `MetisRoleSpec`）；
- `sessions-meta.json`：跨引擎会话的被动角色、策略与父子委派谱系元数据（`roleId`、`onAsk`、`cwd`、`origin`（`'user' | 'subagent' | 'sidecar'`）、`parentSessionId`、`subagentMode`、`delegationDepth`、`workId` 与 Work OS DSH 策略，绝不存储密钥；服务端临时授权 `Session Grants` 仅为内存态易失授权，不落盘）；
- `artifacts/`：按需懒创建的会话级 `metis-file` 产物存储目录（按会话隔离为 `artifacts/<session-slug>/` 并维护 `manifest.json`，用于持久化跨引擎委派镜像产物、独立会话 `report_artifact` 直写及 Work 绑定双写镜像，以 `metis://session/artifacts/<slot>` 虚拟寻址；原子 `0600` 写入并强制 canonical 路径围栏，会话永久删除时自动清理，见 [ADR 0019](./0019-metis-home-virtual-artifacts-and-four-layer-deliverables.md)）；
- `agents/`：隔离的 Metis 代理扩展目录（强制覆盖 `DSH_AGENTS_HOME=$METIS_HOME/agents`）；
- `workspace/`：全新环境的默认工作区目录（仅在工作区注册表与历史会话均为空时自动初始化，不迁改已有用户的历史工作区）；
- `worktrees/`：Metis 托管创建的 Git Worktree 根目录（按仓库与分支目录隔离存放，独立维护各 Worktree 的工作目录与 `HEAD`）；
- `acp-engines.json`：按需启用的外部 ACP 智能体引擎配置（[ADR 0008](./0008-multi-engine-acp-runtime.md)，未启用时不存在）；
- `acp-sessions/`：持久化的外部 ACP 智能体引擎会话元数据与对话记录（支持跨 Server 重启保留，以及归档、只读回看、恢复与永久删除）；
- `acp-cwd/`：共享外部 ACP 引擎进程（如 `agy acp`）的专属空启动目录，避免将 `$HOME` 或系统临时目录泄漏进引擎的 `workspacePaths`；
- `acp-overlay/`：外部 ACP 引擎会话覆盖配置目录（按角色与策略按需叠加）；
- `runtime/agy-policies/`：外部 Agy 引擎运行时策略目录；
- `hub/`：Metis Hub 持久状态目录（含 `0600` 权限的 `session-secret` 会话签名密钥与节点公钥固定记录，避免 Hub 重启导致已有客户端会话失效）；
- `cache/sessions/`：Desktop 会话历史只读本地缓存（按哈希键隔离存储已提交消息前缀，受单主机条数与总容量上限约束，损坏时 fail-closed 自动清理）；
- `drafts/`：Desktop 按 `(hostId, draftKey)` 持久化的未发送输入草稿（含正文、行内原子节点、附件元数据与 Diff 批注，受总条数与总容量上限约束并 fail-closed 校验），其中图片与二进制附件按 SHA-256 内容寻址去重外置存放在 `drafts/blobs/` 下；
- `work/`：Metis Work OS 唯一持久化状态根（[ADR 0012](./0012-metis-work-os-kernel.md)、[ADR 0015](./0015-metis-chief-v2-work-os-control-plane.md)、[ADR 0016](./0016-work-os-v2-autonomous-engine-and-macro-micro-workbench.md)、[ADR 0019](./0019-metis-home-virtual-artifacts-and-four-layer-deliverables.md)），包含 `ledger.sqlite`（SQLite Schema v4 + WAL + FTS5 trigram，含 1:N 执行租约表 `execution_leases`、多模态 `artifacts` 与正交隔离的 `sidecar_threads` / `sidecar_messages` 便签表）、`packs.json`（按需启停的内置能力包状态）、`artifacts/`（二进制安全内容寻址不可变制品仓 CAS，以 `metis://work/<workId>/artifact/<artId>` 虚拟寻址，严禁向用户仓库 `.metis/**` 写入过程文档）、`scratch/`（无工作区正式 Work Run 执行隔离目录）与 `sidecar/`；
- `work/sidecar/`：`engine_reuse` 瞬态只读便签推理会话专属内部隔离目录（`0o700` 权限，[ADR 0015](./0015-metis-chief-v2-work-os-control-plane.md)），强制施加零工具只读硬沙箱、跳过项目 `.envrc`/`direnv` 且每轮推理结束物理销毁会话，严禁与无工作区正式 Work Run 使用的 `work/scratch/` 混用。

开发与测试场景只需设置独立的 `METIS_HOME` 即可实现完全隔离，不读取也不污染用户的默认 `~/.metis`。

## 影响

用户备份、迁移、重置或双开开发/生产环境都只需操作一个目录；所有新增组件在引入持久化文件时必须落在 `METIS_HOME` 之下，不得额外引入平台特判目录。
