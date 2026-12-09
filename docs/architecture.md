# Metis 架构

Metis 是面向个人开发者的多主机智能体工作台。用户可以从一台设备操作多台主机上的智能体，并在另一台设备上继续会话、查看任务和处理审批。编辑器用于修改代码和审查智能体的改动。

## 一个应用，两种发布包

主机以系统 Git 为前置条件，其余运行组件随 Metis 提供。本地工作台自动接入已有 Host，或在没有 Host 时准备私有运行时；常驻 Host 可由系统服务或显式命令管理。Harness 等内部组件不需要用户分别启动。

同一代码库提供两种发布包：

- **Metis 无显示运行包**包含 Node.js、DeepSeek Harness（dsh）和 Metis 扩展，面向无显示主机，不引入图形界面、编辑器、Tree-sitter 或桌面系统库。
- **Metis 工作台**包含相同的扩展 dsh 运行时，并提供图形界面、代码编辑和差异审查。

工作台直接连接扩展后的 dsh，使用 Harness 与 Metis 扩展提供的主机能力。

## 主机与设备

```mermaid
flowchart TD
    A[设备上的 Metis] --> B[主机一]
    A --> C[主机二]
    D[另一台设备上的 Metis] --> B
    D --> C
    B --> E[项目与智能体状态]
    C --> F[项目与智能体状态]
```

项目文件和智能体状态保存在各自的主机。跨设备继续工作，实际上是另一台设备重新接入原主机，而不是把运行中的会话迁移或复制到别处。

编辑器随工作台提供。未保存的文本保留在当前设备，智能体的会话、任务和审批则由主机持续保存。

## 主机运行时

扩展 dsh 直接承担主机服务。Metis 的私有 Node.js Host 通过 dsh 公开的 profile 启动入口装配 Harness、认证、客户端通信和 Metis 扩展，不承载 Web 前端。Harness 负责智能体会话、任务、审批、事件和历史；Metis 扩展负责项目文件、Git 操作以及主机、项目与会话之间的映射。工作台使用 Rust，统一管理这些组件的版本与启动。

工作台直接复用 Harness 原生的 Session 级模型选择与 Host 托管提示词队列：从 Harness 读取模型目录并通过 `session/selectModel` 更新 Session 共享模型与 Effort，通过 `session/prompt`（`queue` / `steer`）、`session/updateQueue` 与 `session/observeState` 提交、编辑、移除和观察待执行提示词；设备仅保留本地未提交草稿与编辑基线。参见 [ADR 0023](decisions/0023-adopt-shared-session-model-and-host-queue.md)。

同一个 `METIS_HOME` 同时只有一个 Host。同一 OS 用户在规范化后的同一状态根上只运行一个桌面实例；再次启动只在现有桌面新增窗口，不同状态根使用独立的桌面进程。所有窗口共享当前 Host，每个已接入的 Session 独立订阅事件并保有自己的连接状态。

desktop forwarding 的 release 兼容性独立于 Host attach。现有桌面与新桌面的 release 不同，forwarding 会立即报告独立的不兼容错误；即使 Host 的 protocol 相同，也不能绕过这个错误。

Node.js Host 通过私有 ready 控制通道报告 `protocol=1`；supervisor 校验该值，Metis 再将已校验的协议随连接信息发布到 `connection.json`。文件中的 `version` 仅作为 release 诊断信息，不参与 Host attach 的兼容性判断。桌面要求 Host 的 `protocol` 与自身支持值精确相等，因此 protocol 相同而 release 不同的 Host 仍可接入。

桌面启动时先读取 `METIS_HOME/host/connection.json` 并检查 `METIS_HOME/host.lock`。锁已被持有但连接信息尚未就绪等瞬时未 ready 状态，只在启动超时内有界重试；锁空闲时才启动一个桌面私有 Host。如果私有 Host 未赢得锁，桌面重新发现并接入持锁者，不启动第二个 Host。已持锁 Host 的旧版连接文件缺少 `protocol`，或 `protocol` 值不受支持时，桌面立即报告包含处理方法的可操作错误，不作为瞬时状态重试。认证成功后仍复查连接快照与 `host.lock`，只有快照保持一致且锁仍被持有才算 attach；连接文件变化、接入失败或锁状态变化会触发重新发现。

旧 desktop 及其 private Host 由 owner 关闭旧 desktop 来退出，然后才能重新启动新 desktop；新 desktop 不会终止旧 desktop 或其 private Host。旧 service 则由 owner 在桌面外依次执行 `metis service install` 和 `metis service restart`：前者让 unit 指向当前可执行文件，后者重启 service Host。桌面不调用服务管理器，不自动升级或停止活动 agent，也不做 drain。Linux 人工升级步骤见 [Linux 用户服务](host-service.md#人工升级)。

Metis 的唯一状态根是 `METIS_HOME`，默认为 `~/.metis`：

```
~/.metis/
  config.toml                           Metis 自有用户级配置（不含模型 Provider）
  credentials.yaml                      Host 凭据（API Key 等，0600）
  sessions/                             按项目归档的会话历史
  host/                                 唯一的 Host home（含 dsh 运行时状态）
    connection.json                     当前 Host 的连接地址与认证入口
    host-profile/cordis.patch.yml       持久化的 dsh 插件与多 Provider 模型配置
    storages/                           持久 Host 存储（工作区元数据等）
    cache/                              可随时清理的临时缓存
  host.lock                             所有 Host 启动方式共用的独占锁
  work/                                 工作账本（`packages/metis-host/src/work-core/`）
    ledger.db                           SQLite WAL + FTS5 工作账本数据库
    artifacts/                          内容寻址托管交付产物
```

多 Provider 模型配置、热更新与 API Key 凭据管理见[模型与多 Provider 配置](models.md)。

Host 进程在启动 dsh 前获取 `host.lock`，获锁后先删除残留的 `connection.json`，就绪后原子发布新文件。正常停止时，Host 在仍持锁的情况下删除自己的连接文件，再释放锁；异常退出由操作系统释放锁。不同的 `METIS_HOME` 是隔离的开发、测试或生产实例，可以并存；同一状态根下的常驻 Host 与桌面私有 Host 共用 `host/`，不会同时运行。

关闭非最后一个窗口只结束该窗口的客户端传输，不停止共享 Host；关闭最后一个窗口即退出桌面。桌面正常退出或崩溃时，仅由它启动的私有 Host 及其本地智能体随之停止，异常退出由 Rust 监督层回收进程树；再次启动可以复用同一状态根中的配置、凭据、历史与 Host 存储。桌面接入的常驻 Host 不受客户端断开或桌面退出影响。

无显示运行包通过 `bin/metis host` 启动常驻 Host。常驻服务以桌面同一 OS 用户运行，由 systemd、launchd、Windows 登录任务或显式 CLI 管理，桌面不安装或启动服务。Host 就绪后，标准输出仅发布 `host/connection.json` 的路径，不输出认证参数；该文件在 Unix 上仅当前用户可读写。SIGINT 与 SIGTERM 均进入同一应用级清理流程。

Host 接入与私有回退、系统服务安装和远程接入的交付顺序见[产品范围与里程碑](product-scope.md)，设计依据见 [ADR 0021](decisions/0021-host-service-and-attach.md)。

Harness 重启后的历史恢复与运行状态恢复范围，见[集成调研](research/deepseek-harness.md)。发行依赖裁剪和 Linux 可移植性依据见[架构决策记录 0012](decisions/0012-package-portable-headless-host.md)。

## 本地安全边界

无论由桌面启动的私有 Host 还是常驻服务 Host，本地安全边界一致：

- **仅回环监听与强制认证**：Host 只监听本地回环地址（`127.0.0.1` / `::1`），并拒绝通过 `host-profile/cordis.patch.yml` 或 `$DSH_HOME/cordis.patch.yml` 改成非回环地址、关闭客户端认证或重定向凭据路径；`webserver`、`connection` 与 `credentials` 亦不可通过 `settings/*` 在线修改。所有 HTTP RPC 与 WebSocket 连接都要求通过 `/connect?token=...` 交换有效会话 Cookie，未认证请求、伪造 Cookie、无效令牌以及未认证或身份不匹配的 `METIS_STOP` 控制请求都会被拒绝。
- **禁用运行时插件管理**：Host 内置配置（`@metis/host-builtin`）显式禁用 `plugin-manager` 与 `tool-plugin-manager`，启动时校验用户与全局 patch 不得重新启用二者或挂载 `@deepseek-ai/dsh-plugin-manager`，并禁止暴露 `pluginManager/*` 读写 RPC，防止客户端或智能体在线修改 profile 装配以绕过本地安全边界。
- **仅当前用户可访问的本地状态**：`METIS_HOME/host.lock`、`METIS_HOME/host/connection.json`、`METIS_HOME/credentials.yaml`、`desktop.lock` 与 `desktop.json` 在 Unix 上限定为 `0600` 常规文件（对符号链接或放宽权限 fail-closed），在 Windows 上限定为仅当前用户可访问的 ACL。同一机器上的其他本地 OS 用户不能读取连接凭据或接入该 Host。
- **项目目录边界**：Metis 的项目文件读写与 Git 读取限定在已打开的项目根目录内，拒绝路径穿越、绝对路径和逃逸项目根的符号链接。读取 Git 状态与补丁时不继承启动环境的 Git 覆盖项，并禁用文件监视器、外部 Diff 与内容过滤器。
- **日志与诊断脱敏**：启动输出、标准错误、控制通道和客户端远程错误都会对认证 URL、启动令牌、Cookie、Bearer 头和 API Key 脱敏；`metis host` 标准输出只打印 `connection.json` 的路径。
- **沙箱边界**：Metis 本地扩展（`ProjectService`、`GitService` 等）与 `danger-full-access` 模式不提供进程沙箱，Host 及未受沙箱约束的本地工具进程仍以当前 OS 用户身份运行。智能体工具执行隔离由 `dsh-sandbox-local` 依据当前会话的 Host 权限预设尽力实施，且受限于主机操作系统与运行时条件；Metis 界面仅展示 Host 投影的策略预设，不代表操作系统沙箱运行时的实际健康状态，仍应只打开并授权信任的目录与操作。
- **生命周期停止边界**：私有 Host 仅随其所属桌面退出而停止；常驻服务 Host 不随桌面关闭而停止，只由系统服务管理器或同一用户显式执行 `metis host stop` 停止。

## 网络功能

多主机发现、设备注册、连接中继和偏好同步属于 Metis 的网络能力，可以由独立的网络服务承担。它们融入连接流程，不构成用户需要单独理解的另一款产品。

主机接口需要客户端认证。认证客户端代表主机用户选择要打开的项目目录，后续项目文件与 Git 操作限定在这些已打开的项目中。读取 Git 状态和补丁时，Host 不继承启动环境的 Git 覆盖项，并禁用文件监视器、外部 Diff 和内容过滤器。Git 仍读取仓库元数据，这些限制不构成沙箱；只打开信任的目录。

本地使用与远程使用共用相同的主机会话模型；本地机器只是其中一台主机。

## 编辑器

编辑器服务于智能体工作流程，覆盖代码查看、文件修改和差异审查。界面技术、文本模型和写入协调属于实现细节，由相应模块和代码说明。

产品交付顺序见[产品范围与里程碑](product-scope.md)。
