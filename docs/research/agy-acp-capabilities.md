# Google Antigravity（`agy acp`）能力基线、限制机制与 MCP 适配约束

> **校准基线**：`agy 1.6.2`（`2026-12-23`，Linux x64）
> **关联资产**：驱动声明 [drivers.ts](../../packages/acp-runtime/src/drivers.ts) · 历史基线 [agy-1.5.30.json](../../packages/acp-runtime/test/fixtures/agy-1.5.30.json) · 当前基线 [agy-1.6.2.json](../../packages/acp-runtime/test/fixtures/agy-1.6.2.json) · 自维护探针 [probe-agy-acp.mjs](../../scripts/probe-agy-acp.mjs)
> **文档边界**：本文专门沉淀 `agy acp` 的协议能力、工具作用域、限制边界、MCP 线协议与升级回归流程；多引擎总览与订阅合规框架见 [多引擎 ACP 运行时与订阅额度调研](./acp-multi-engine.md)，架构权衡见 [ADR 0006](../decisions/0006-single-state-root-metis-home.md) 与 [ADR 0008](../decisions/0008-multi-engine-acp-runtime.md)。

---

## 1. 协议握手与能力矩阵

### 1.1 ACP v1 / v2 协商行为

- **v2 请求仍降级为 v1**：向 `agy 1.6.2` 发送 `initialize(protocolVersion: 2)` 会降级返回 `protocolVersion: 1`，并且由于 v2 请求体使用 `capabilities.auth.terminal: {}` 而非 v1 的 `clientCapabilities.auth.terminal: true`，返回的 `authMethods` 会缺失 `terminal-login`（仅剩 `oauth-personal`、`gemini-api-key`、`agent-platform` 3 项）。
- **重连 v1 恢复完整能力**：`packages/acp-runtime` 的 `AcpClient.connectWithNegotiation` 在检测到 v2→v1 降级且缺少 `terminal` 登录方式时，会自动以 v1 原生载荷重连，恢复包含 `terminal-login`（`type: "terminal"`, `args: ["--login"]`）在内的全部 4 项 `authMethods`。
- **`agentCapabilities` 与 `_meta.antigravity`**：
  - 标准能力：`loadSession: true`、`promptCapabilities`（`image` / `audio` / `embeddedContext` 均为 `true`）、`mcpCapabilities.http: true`、`auth.logout: {}`、`sessionCapabilities`（`resume` / `close` / `load` / `list` / `additionalDirectories` / `fork`）。
  - 厂商扩展 `_meta.antigravity`：`tier: true`、`systemPrompt.append: true`、`autoReview: true`、`turnUsage: true`。
  - `session/new` 返回 `models`、`modes`（`default` / `accept-edits` / `auto` / `plan`）、`configOptions`（`model` / `thought_level` / `mode`）与 `_meta.antigravity.tier`，并在建会话后推送 `usage_update`（1M 上下文窗口 `1,048,576`；Claude 模型报 `1,000,000` 并隐藏 `xhigh` 思考档）与 `available_commands_update`（14 个内置命令与用户 `~/.agents/skills/`）。

### 1.2 RPC 支持矩阵（`agy 1.6.2`）

| RPC 方法 | 支持状态 | 备注 |
| :--- | :--- | :--- |
| `initialize` | 支持（v1） | 发送 v2 降级为 v1，需按 v1 重连以获得 `terminal-login` |
| `session/new` | 支持 | 支持 `cwd`、`additionalDirectories`、`mcpServers` 与 `_meta.antigravity` |
| `session/list` | 支持 | 返回当前宿主可见会话清单 |
| `session/resume` | 支持 | 需一并重挂 `cwd`、`additionalDirectories` 与 `mcpServers` |
| `session/fork` | 支持 | 支持从已有会话分叉出独立 `sessionId` |
| `session/close` | 支持 | 关闭并释放单个会话 |
| `auth/status` | 不支持（`-32601`） | 通过 `agy usage --json` 侧车与首轮响应信号判定登录/资格状态 |
| `session/options` | 不支持（`-32601`） | 通过 `session/new` 返回的 `configOptions` 与 `agy models` 获取 |
| `session/rewind` | 不支持（`-32601`） | 暂未实现协议级回退 |
| `quota/status` | 不支持（`-32601`） | 仍以只读 `agy usage --json` 侧车采集，与 Quotas RFD 结构对齐 |

### 1.3 `1.5.30 → 1.6.2` 关键演进要点

- **单进程多会话与 `acp-cwd/` 隔离**：默认 `agy acp` 单进程可承载多会话（两会话约 `260MB` RSS，避免 `--process-per-session` 每会话约 `450MB` 开销）；Metis 共享进程改为在 `$METIS_HOME/acp-cwd/` 空目录启动，防止 `$HOME` 或 `/tmp` 泄漏入 `workspacePaths`。
- **MCP 默认懒加载（`1.5.26+`）**：`session/new` 挂载的 MCP 默认通过 `call_mcp_tool` 懒加载暴露，避免热加载挤爆定制化上下文预算；需要热加载时通过 `_meta.antigravity.eagerMcpServers` 或工具级 `_meta["antigravity/alwaysLoad"]` 显式声明。
- **自定义 `--agent` 配额回滚（`2026-11-30`）**：服务端已将自定义 `--agent` 的历史 `4×` 配额倍率回滚为 **`1.000×`**，不再存在配额惩罚。
- **权限、工具与多模态增强（`1.6.0–1.6.2`）**：`auto` 模式下 `readOnlyHint: true`（且非破坏性）MCP 工具免弹窗；`read_file` 原生支持 PDF/Office/音视频多模态读取；`1.6.2` 新增单轮最多 16 个并行安全工具调用，并修复 `PreToolUse` Hook `overwrite` 参数同步反映到 ACP 事件与审批弹窗；模型目录扩展至 `gemini-4-neon`/`carbon`/`helium`/`hydrogen`、`Orchestrator` 及 `claude-opus-5-5`/`claude-sonnet-5-5`。
- **驱动基线同步**：[drivers.ts](../../packages/acp-runtime/src/drivers.ts) 中 `AGY_DRIVER.minRecommendedVersion` 与 `lastVerifiedVersion` 已对齐至 `1.6.2`。

---

## 2. 工具全集与作用域分层（82 项）

`agy -p --output-format stream-json` 输出的 `init.tools` 是静态历史 `CORTEX_STEP_TYPE_*` 表（60 项），既遗漏了 5 个走 `GENERIC` step 的主力工具与动态工具，又混入了子代理、条件工具、App/IDE 专属与已下线条目。按真实作用域去重拉平后，全部 **82 项**具名条目分为以下 5 类（`15 + 28 + 13 + 9 + 17 = 82`，另含外部 MCP / 宿主 IDE MCP / GenAI 服务端动态工具族）：

### A 类：主会话默认直接声明工具（15 项，跨模型与跨模式恒定）

实测横跨 `gemini-4-neon`、`gemini-4-hydrogen`、`claude-sonnet-5-5` 以及 `mode: plan` 时，主会话默认声明给模型的内置工具始终固定为以下 15 项（`mode: plan` 不修改 tool schema，仅向 `<USER_REQUEST>` 拼接 `/plan `）：

| 类别 | 工具名 | `default` 模式审批行为 | `PreToolUse` 拦截 | `--agent` Schema 移除 |
| :--- | :--- | :--- | :--- | :--- |
| 文件 | `read_file`、`write_file`、`edit_file` | `read_file` 工作区内常免问；写/改均弹 `request_permission` | 支持 | 支持 |
| 命令执行 | `run_command` | 弹权限（临时目录存在已知绕过报告） | 支持 | 支持 |
| 后台任务 | `manage_task` | **不弹权限** | 支持 | **不可移除（必然泄漏）** |
| 定时调度 | `schedule` | 无静态权限资源 | 支持 | 支持 |
| 联网搜索 | `search_web` | 无静态权限资源 | 支持 | 支持 |
| 交互与进度 | `ask_question`、`update_steps` | `ask_question` 走 `request_permission`；`update_steps` 无弹窗 | 支持 | 支持 |
| 子代理与编排 | `define_subagent`、`invoke_subagent`、`manage_subagents`、`send_message`、`run_workflow`、`swarm` | `manage_subagents(list)` 与 `swarm(status)` 等不弹权限 | 支持 | 支持 |

### B 类：子代理专属与动态激活工具（28 项，另含外部 Chrome DevTools MCP 动态工具）

| 入口 / 子代理 | 工具名 | ACP 线协议可见性 | Hook 拦截与说明 |
| :--- | :--- | :--- | :--- |
| **`image-generator` 子代理** / 自定义 `--agent` | **`generate_image`**（+ `read_file`、`send_message`） | 走默认子代理时**不可见**且不发 `request_permission`；在自定义 `--agent` 中显式声明 `tools: [read_file, generate_image]` 时直接作为主工具暴露，ACP 完全可见 | 可经 `additionalDirectories` 注入的 `PreToolUse` Hook **直接穿透拦截 `generate_image`**，或在父层快拒 `invoke_subagent(TypeName="image-generator")`；注意不可直接传 `--agent image-generator`（会回退默认 agent） |
| `self` 子代理 | A 类 15 工具去掉 `ask_question` / `update_steps`（13 项）+ 继承 MCP | 子工具不发主 ACP 事件，靠 `agy-brain` 轨迹读取 | 独立 `hooks.json` 生效 |
| `research` 子代理 | `read_file`（只读沙箱）、`search_web`、`send_message` | 同上 | 独立 `hooks.json` 生效 |
| `/swarm`（首次 `swarm add` 后动态注入） | **`post_message`**、**`read_board`**、**`swarm_wait`**（+ Worker 侧精简 `swarm`） | 同上 | 独立 `hooks.json` 生效；plugin 内置 Hook 在 Worker 中被跳过，Worker 自动剥离 `subagents`/`send_message`/plugins/MCP |
| `run_workflow` 子代理 | **`finish`**（亦在 `--json-schema` / SDK `response_schema` 时进入主代理） | 同上 | 独立 `hooks.json` 生效 |
| CLI/ACP `/browser` 子代理 | Chrome DevTools MCP 工具（`navigate_page`、`evaluate_script`、`take_screenshot` 等） | 走 MCP 机制 | 经由 MCP Hook 链路 |
| App 内置浏览器 / 旧 CDP 子代理（23 项） | `browser_click_element`、`browser_drag_pixel_to_pixel`、`browser_get_dom`、`browser_get_network_request`、`browser_input`、`browser_list_network_requests`、`browser_mouse_down`、`browser_mouse_up`、`browser_move_mouse`、`browser_press_key`、`browser_refresh_page`、`browser_resize_window`、`browser_scroll`、`browser_scroll_dom`、`browser_select_option`、`capture_browser_console_logs`、`capture_browser_screenshot`、`click_browser_pixel`、`execute_browser_javascript`、`list_browser_pages`、`open_browser_url`、`read_browser_page`、`wait_5_seconds` | 默认 `agy acp` 不暴露 | 仅 Antigravity App 内置浏览器或旧版 CDP 子代理使用 |

### C 类：按条件或配置激活工具（13 项，另含宿主 IDE MCP 与 GenAI 服务端动态工具）

- **MCP 链路**：`call_mcp_tool`（`1.5.26+` 懒加载入口）、`mcp_<server>_<tool>`（热加载入口）、`list_resources` / `read_resource`（挂载任意 MCP 即暴露，且在 `--agent` `tools: []` 下仍随之出现）、宿主 IDE MCP 工具（`--ide-mcp-port`）。
- **插件与权限扩展**：`ask_custom_permission`、`ask_permission`、`list_permissions`、`list_plugin_accounts`、`search_marketplace`。
- **SDK / 内部模式**：`read_url_content`（CLI `1.4.3` 已从主代理移除）、`skill_search`、`tool_search`、`create_file` 及 GenAI 服务端工具（默认 `agy acp` 不暴露）。

### D 类：App / IDE 专属工具（9 项，CLI/ACP 不暴露）

`delete_knowledge`、`notebook_edit`、`notebook_execution`、`browser_subagent`（旧版直调入口）、`code_search`、`view_file_outline`、`view_code_item`、`notify_user`、`task_boundary`。

### E 类：已下线 / 弃用条目（17 项，确认无法恢复）

- **目录与搜索旧工具**：`grep_search`、`find_by_name`、`list_dir` 自 CLI `1.2.7` 下线；`1.6.2` 实测即使在自定义 `--agent` 的 `tools:` 中显式声明，也会被内核 `registry.go` 直接丢弃（`deprecated and has no effect`），确认无法通过配置恢复。
- **其余历史别名与内部旧名**：`view_file`（→`read_file`）、`write_to_file`（→`write_file`）、`replace_file_content` / `multi_replace_file_content` / `sed_file`（→`edit_file`）、`command_status` / `send_command_input`（→`manage_task`）、`manage_inbox`、`wait`（→`schedule`）、`manage_swarm`、`list_directory`、`search_directory`、`find_file`、`start_subagent`。

---

## 3. 能力限制、零污染隔离与压缩边界

### 3.1 `$METIS_HOME` 零污染隔离方案

- **共享进程空启动目录**：Metis 将共享 `agy acp` 进程的启动工作目录固定在 `$METIS_HOME/acp-cwd/` 空目录（见 [ADR 0006](../decisions/0006-single-state-root-metis-home.md)），确保宿主的 `$HOME` 或 `/tmp` 不会被 `agy` 并入 `workspacePaths`。
- **`additionalDirectories` 零污染注入**：将 Metis 托管的 `.agents/hooks.json` 与 `.agents/agents/<profile>/agent.md` 存放在 `$METIS_HOME` 内部受管目录中，仅在 `session/new` 时通过 `additionalDirectories`（使用 `--agent` 时配合进程级 `--add-dir`）注入。
- **不污染宿主与 OAuth 共享**：该模式既不改动用户 Git 仓库的 `.agents/`，也不触碰 `~/.gemini/config/`，同时完整复用用户已有的 Google OAuth 登录态；脱离 Metis 直接运行原生 `agy` 零影响。相比之下，改写 `--gemini-dir` / `--app-data-dir` 在无桌面 Keyring 的 Linux 环境会导致 OAuth 失效（`-32000`），且混用假 `--gemini-dir` 与真 `--app-data-dir` 存在误删 `plugin_data` 风险（`#1875`），仅适合 API Key / ADC 场景。

### 3.2 `--agent` Schema 级裁切与上下文压缩实测

- **配额与 Token 收益**：官方已于 `2026-11-30` 将自定义 `--agent` 配额倍率回滚为 **`1.000×`**。实测（`gemini-4-hydrogen` / `low`）默认会话首轮输入 `15,850` token；仅保留 `tools: [read_file]` 降至 `8,618`（`-7,232`）；叠加 `excludeDefaultComponents: true` + `tools: []` 进一步降至 **`879`**（`-14,971`）。只要不附加 `inheritCustomizations: false`，`session/new` 的 `mcpServers` 与 `eagerMcpServers` 完整保留。
- **端到端生图实测（`tools: [read_file, generate_image]`）**：自定义 `--agent` 显式声明 `generate_image` 后，模型可在主会话直接调用 Nano Banana 成功生成 `1024×1024` JPEG，直接复用订阅自带生图配额且彻底剥离 `invoke_subagent`；ACP 线协议可完整观测该 `tool_call`，但 `tool_call_update` 不携带 `rawOutput`，生成文件落盘在 `~/.gemini/antigravity-cli/brain/<sessionId>/`，需由 Metis 侧车产物适配器读取呈现。
- **自动压缩保留 vs 手动 `/compact` 边界**：
  - **自动压缩可用**：实测在 `AGY_CLI_AUTO_COMPACT_OVERRIDE=15000` 下，`--agent` 正常触发 `pre-invocation hook: context summarization` 并生成 `SYSTEM / CHECKPOINT` 摘要，将上下文从 `19,563` 压至 `9,987` token 且完整保留关键记忆。
  - **已知局限**：`1.6.2` 仍未修复 `#1472`——`--agent` 会缺失手动 `/compact` 与其余 10 个内置斜杠命令（向其发送 `"/compact"` 会当作普通文本交给模型，而默认 `agy acp` 下手动 `"/compact"` 正常触发 `CHECKPOINT`）；此外 `manage_task` 为唯一无法在 Schema 层移除的必然泄漏工具（挂载 MCP 时还会伴随 `list_resources`/`read_resource`）。
- **Metis 当前策略**：`AgyRoleCompiler` 按规范化内置工具集签名派生 `metis-profile-<hash8>`（零工具侧车保持独立 `metis-sidecar`）合并同工具集 `--agent` 共享进程池，`agent.md` 仅声明规范化工具集元数据以保证跨角色字节一致，而角色系统提示词（`_meta.antigravity.systemPrompt.append`）、`eagerMcpServers` 与 `<policiesDir>/<driverSessionId>.json` `PreToolUse` 策略继续按会话独立隔离（含拦死 `manage_task`），并通过平台级摘要交接补偿手动 `/compact`；同时针对多会话共享进程下的 `ask_question`（`ui.ask_user`）闭合 `_meta` 会话提取、唯一活跃回合回退路由、`pendingElicitations` 先写后唤醒及答案选项问答卡桥接。

### 3.3 `PreToolUse` / `PostToolUse` 纵深拦截

- **全覆盖与子代理穿透**：经 `additionalDirectories` 注入的 `PreToolUse` Hook 可拦截 100% 工具调用（包含 `manage_task`、`call_mcp_tool`、`/swarm` 及实测穿透内置 `image-generator` 子代理硬拦截 `generate_image`），搭配 `_meta.antigravity.systemPrompt.append` 软引导可显著降低模型误调被禁工具。
- **按会话关联（`rootConversationId`）**：Hook 从 `stdin` 读取的 `rootConversationId` 在主会话与所有子代理中均指向同一个父 ACP `sessionId`，可在共享单进程下按会话精准匹配策略、避免跨会话串扰。
- **fail-open 必做兜底**：`agy 1.5.25+` 对用户/工作区 Hook 崩溃或超时采用 fail-open 放行策略；因此 Metis 托管的 Hook 脚本必须在最外层包裹 `try/catch`，任何解析或运行异常均显式向 `stdout` 输出 `{"decision":"deny","reason":"..."}` 并 `exit(0)`，将策略边界收口为 fail-closed。

### 3.4 已证实无效或不可单独依赖的手段

| 手段 | `agy 1.6.2` 实测结论 |
| :--- | :--- |
| `_meta.agy.disabledTools` / `_meta.antigravity.disabledTools` / `disableBuiltInTools` | **无效**：仍静默忽略（仅早期独立 IDE 扩展支持过） |
| `--include-default-customizations=false`、CLI `--tools` / `--settings` / `--mode` | **无效**：不移除内置工具或标志不存在 |
| `clientCapabilities.fs` / `clientCapabilities.terminal` 开关 | **无效**：不改变 `agy` 声明给模型的内置工具集 |
| `settings.json` `permissions.deny` | **覆盖不全**：仅覆盖 7 个静态命名空间，无法拦截 `search_web`/`swarm`/`schedule`/`invoke_subagent`/`generate_image`，且 `deny read_file(*)` 会破坏懒加载 MCP（`#2623`） |
| 被动拒绝 `session/request_permission` | **漏拦截严重**：`manage_task`、`swarm(status)`、`manage_subagents(list)`、`search_web` 及子代理内部 `generate_image` 均不发权限请求，只能作二次人工审批 |
| `agy conversations compact <id>` | **非 LLM 上下文压缩**：仅对空闲超过 10 分钟的会话执行磁盘存储压缩，不能替代对话摘要压缩 |

---

## 4. MCP 线协议与 Metis 适配约束

1. **启动握手必须兼容 `server/discover`**：`agy acp` 连接每个 stdio MCP 时先发送 `server/discover`（`2026-07-28`），收到 `-32601 Method not found` 后才进入标准 MCP `initialize`（`2025-11-25`）→ `notifications/initialized` → `tools/list`。Metis 托管 MCP 必须干净返回 `-32601` 且不可断开连接。
2. **默认懒加载（`call_mcp_tool`）与按需热加载**：`1.5.26+` 默认懒加载暴露为 `call_mcp_tool`（ACP `kind: "execute"`, `args: { ServerName, ToolName, Arguments }`）；通过 `_meta.antigravity.eagerMcpServers` 或工具级 `_meta["antigravity/alwaysLoad"]: true` 开启热加载。事件归一化与权限判定必须识别 `call_mcp_tool`，避免将其误判为 Shell 命令。
3. **单下划线命名与 64 字符硬上限**：热加载工具名固定为单下划线拼接的 **`mcp_<server>_<tool>`**，严格校验 `^[a-zA-Z0-9_-]{1,64}$`。Metis 自研 MCP server 名必须使用短连字符格式（例如 `metis`、`metis-work`），**严禁包含 `_`**（防止解析歧义），且避免与用户 `~/.gemini/config/mcp_config.json` 中已有名称冲突（防止触发 `<name>_<8hex>` 双倍挂载）。
4. **20,000-token 共享预算与 12 KiB 护栏**：热加载（`eagerMcpServers` / `alwaysLoad`）工具与定制项共享 **20,000-token** 预算，超限会被直接丢弃而非回退懒加载（`#2228`）。`AGY_DRIVER` 保留 `12 KiB`（`DEFAULT_AGY_MCP_SCHEMA_BUDGET_BYTES`）预算护栏以保护上下文空间。
5. **`tools/call` `_meta` 会话上下文**：`agy` 每次调用 MCP 工具都会在 `_meta` 自动注入 `antigravity.google/conversation_id`、`antigravity.google/root_conversation_id`、`antigravity.google/artifacts_dir` 与 `progressToken`，可供 Metis MCP 做按会话路由与审计；热加载入参会被 `agy` 临时附加 `toolSummary` 并在转发前剥离。
6. **10,240 B（10 KiB）输出落盘悬崖**：超过 10 KiB 的 MCP 文本输出会被中部截断并落盘至 `<artifacts_dir>/.system_generated/steps/<N>/output.txt`（`mcpMaxOutputBytes` 在 `1.6.2` 仍未支持）。若未来禁用内置 `read_file`，须同步采用 MCP 分页（单次 `<= 9.5 KiB`）、`PreToolUse` 放行步骤输出目录读取或由 Metis 读取 MCP 回读该目录。
7. **Go RE2 正则限制**：`agy` 内核使用 Go RE2 校验 Schema，MCP `inputSchema.pattern` 严禁使用前瞻/后瞻（如 `(?!...)`）或 `\uXXXX` 转义（`#1327` / `#2446`）。
8. **`readOnlyHint` 权限差异**：`default` 模式下即使 MCP 工具声明 `readOnlyHint: true` 且 `PreToolUse` 返回 `allow`，仍会弹 `session/request_permission`；`auto` 模式下 `readOnlyHint: true`（且非 `destructiveHint: true`）自动免弹窗。
9. **ACP v2 `type: 'stdio'` 与 `session/resume` 重挂**：当协商协议版本 `>= 2` 时，stdio MCP 配置项必须显式携带 `type: 'stdio'`（v1 省略该字段）；调用 `session/resume` 或空闲回收后重建会话时，必须重新挂载 `mcpServers` 与 `additionalDirectories` 以维持工具与 Hook 一致性。

---

## 5. 自维护探针与升级回归流程

为应对 `agy` 高频更新，仓库内置零第三方依赖的探针脚本 [probe-agy-acp.mjs](../../scripts/probe-agy-acp.mjs)，通过根命令 **`pnpm run probe:agy`** 运行：

| 模式 / 参数 | 额度消耗 | 校验内容与用途 |
| :--- | :--- | :--- |
| `pnpm run probe:agy`（默认 Tier 0） | **0 额度**（约 2–3 秒） | 采集 `agy --version`、`agy acp --help` 标志、`agy models`、`agy usage --json`；在隔离空目录启动两轮 `agy acp` 校验 `initialize`（v2 优先 & v1 优先）、RPC 支持矩阵、内联模拟 stdio MCP 握手序列（`server/discover`→`-32601`→`initialize`→`tools/list`）、`session/list` / `close` / `resume` / `fork` 与内置斜杠命令子集，自动与 [agy-1.6.2.json](../../packages/acp-runtime/test/fixtures/agy-1.6.2.json) 做结构 Diff（忽略个人 `~/.agents/skills/*`） |
| `pnpm run probe:agy -- --live`（Tier 1） | 极小额度（`gemini-4-hydrogen` + `low`） | 额外实测：默认模型声明工具全集、`_meta.antigravity.systemPrompt.append`、`_meta.*.disabledTools`、`--agent`（`tools: [read_file, generate_image]`）Schema 裁切与 `/compact`、`additionalDirectories` `PreToolUse` Hook 拦截及 10 KiB MCP 输出落盘行为 |
| `--strict` | 同上 | 将版本变更（`info`）与新增能力（`additive`）也视为漂移失败（退出码 `1`）；默认仅破坏性漂移返回 `1`，缺失二进制或致命错误返回 `2` |
| `--json` / `--fixture <path>` / `--agy <cmd>` / `--timeout <ms>` | 同上 | 输出结构化脱敏 JSON、指定对比基线、覆盖二进制路径或超时 |
| `--write-fixture <path>` | 同上 | 将本次探测结果经全量脱敏（剥离真实 UUID、宿主路径、邮箱、令牌与个人技能）后按基线 Schema 写出 |

**升级 `agy` 后的标准回归流程**：

1. 运行 `pnpm run probe:agy` 零额度校验现有基线；若无破坏性漂移且有版本/能力更新，按需运行 `pnpm run probe:agy -- --live` 复测核心不变量。
2. 如确需提升基线版本，执行 `pnpm run probe:agy -- --write-fixture packages/acp-runtime/test/fixtures/agy-<ver>.json` 生成脱敏新基线（提交前经 `pnpm run check:secrets` 复核）。
3. 同步更新 [drivers.ts](../../packages/acp-runtime/src/drivers.ts) 中的 `lastVerifiedVersion`（必要时调整 `minRecommendedVersion`）与本文顶部基线日期及差异条目。
4. 运行 `pnpm run ci`（覆盖 `probe-agy-acp.test.mjs`、`check:docs`、`check:secrets` 与全量单测）。
