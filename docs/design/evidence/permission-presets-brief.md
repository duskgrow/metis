# permission-presets（Composer 权限预设选择器与高风险确认）设计简报

- surface: `workbench`
- kind: `pattern`（新模式：Composer 工具栏 Host 投影驱动权限预设选择器 + 高风险预设显式确认 `Dialog`）
- slug: `permission-presets`
- 范围边界：对接 `@deepseek-ai/dsh-permission-presets`，消费 Host 级 `permissionPresets/catalog` 与 Session 级 `permissions` 投影，经 `/permission <preset>` 切换当前 Session 权限预设；本简报不涉及跨 Session 默认值设置页。
- required states：`hidden`（Host 不支持或缺少 `permissions` 投影）、`ready`、`custom`（只读展示且允许切回可选预设）、`unknown`（未知预设优雅回退）、`switching`、`offline`、`error`、`confirming-risk`（`danger-full-access` 与动态 `auto`）；次态校验：`1120×760` 最小窗口、`125%` / `150%` 文本缩放、`light` / `dark` 主题。

## 权威与正本裁决（`PROC-08`）

本简报以 `docs/workbench-experience.md`、`docs/workbench-component-contracts.md`、`docs/architecture.md`（本地安全边界）、ADR 0017 与 `docs/design/catalog.toml` 为正本；组件只通过 `gpui-kit` 公开表面构建，样式只读 `tokens.metis.*` 与 `tokens.projected.*`（`TOK-01..04`）。

- **容器裁决**：选择器复用 `composer-toolbar` 左侧原占位槽位（与右侧 `ModelEffortControl` 同源的触发器 + `Popover` 列表语法，零嵌套卡片，`LAY-04`）；仅当目标预设会削弱或绕过逐次人工审批（`danger-full-access` 及动态 `auto`）时，弹出四层容器中的 **Layer 4 居中模态 `Dialog`** 进行显式风险确认，低风险切换直达不弹框。
- **语言裁决（`COPY-02`）**：本 surface chrome 沿用 Composer 工具栏与 `ApprovalDock` 一致的英文标签（对象 + 动词，`COPY-01`，如 `Enable Full Access`、`Enable Auto Review`、`Retry loading permissions`、`Cancel`，禁用 `OK` / `Yes`）；单条 UI 文案不混排中英，Host 返回的预设 `name` 与 `description` 作为协议数据按原样展示。

## 1. 信息架构、可见性与回退规则

- **Host 权威与无能力隐藏**：权限预设状态由 Host `permissionPresets/catalog` 与 Session `permissions` 投影共同决定，移除客户端硬编码 `Ask each time`。当 `PermissionCatalogState::Unsupported` 或 Session 缺少 `permissions` 投影（`selection == None`）时，选择器静默隐藏，不渲染假标签或禁用占位符。
- **标签与列表映射**：
  - 正常已知预设：触发器展示目录中对应项的 `name`（Host 省略时由解析层回退到 `value`），下拉列表严格按 Host `options` 顺序呈现 `name` + 可选一句话 `description`；当前命中项以 `projected.selection` 表面填充与非颜色勾选标记表达，禁用左侧彩条/左边框（`STA-07`）。
  - `custom`（派生只读态）：Host 有效沙箱/审批参数不匹配任何预设时，触发器显示 `Custom` 并以只读语义标识（与 `disabled` 视觉区分，`STA-02`）；`custom` 绝不作为下拉目标项，也不允许客户端派发 `/permission custom`，但用户仍可直接打开菜单切换到目录中任意可选预设。
  - 未知预设（前向兼容）：若 Host 投影返回当前目录中未列出的预设键，触发器按原始键名优雅回退展示（不崩溃、不静默改写），下拉菜单仍列出所有可选目录预设供用户显式切换。
- **多客户端与目录热同步**：任一客户端切换权限后，经 `session/observeProjections` 推送的 `permissions` 投影立即刷新当前标签与选中态；收到 `permission-presets/catalog-changed` 或重连恢复时刷新目录（例如动态 `auto` 出现或下线），并在 `auto` 下线时自动关闭针对它的未决确认框。

## 2. 高风险确认 `Dialog`（`danger-full-access` 与动态 `auto`）

- **触发条件**：仅当用户选择 `danger-full-access` 或动态 `auto`（且其并非当前已生效预设）时打开居中确认 `Dialog`，**不预先派发** `/permission <preset>`；从高风险切回 `read-only` / `workspace-write` 等低风险预设直接提交，不增加多余摩擦。
- **确认内容与动作**：`Dialog` 显式展示目标预设名称、Host 说明及本地安全边界提示（明确工具进程以当前 OS 用户身份运行、降低或跳过逐次审批门槛，详见 `docs/architecture.md`），提供带风险语义的对象 + 动词主动作（非颜色警示图标 + 明确动词标签，`STA-08`、`COPY-01`）与次动作 `Cancel`。确认前要求勾选显式风险知情复选框（`permission-confirm-ack`），未勾选时主动作按钮与 `Enter` 确认均保持禁用。
- **失效关闭与焦点恢复（`STA-05`、`STA-06`）**：打开确认框时压入 `FocusScope::Overlay("permission-confirm")`；按 `Escape` 或 `Cancel` 不发送命令并恢复焦点至权限触发器，且不关闭底层 `ReviewRail` / `JobsRail`。若确认框打开期间发生 Session 切换、断连、代际变更、目录移除目标预设或他端已切至目标预设，确认框自动失效关闭。

## 3. 状态矩阵与九态检查（`STA-01`、`STA-02`、`STA-03`、`STA-04`、`STA-08`、`COPY-03`）

| 业务状态         | 呈现与交互契约                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `Hidden`         | `PermissionCatalogState::Unsupported` 或 `selection == None`；静默隐藏控件。                                                          |
| `Loading`        | 已有 `selection` 但目录加载中；保留当前预设标签只读显示，禁用切换直至目录就绪。                                                       |
| `Ready`          | 触发器显示当前预设名；点击或键盘打开列表切换预设。                                                                                    |
| `Custom`         | 触发器显示 `Custom`（只读派生标签）；不可选回 `custom`，可切换至目录中任意可选预设。                                                  |
| `Unknown`        | 触发器回退显示原始预设键；列表无选中项，可切换至目录中任意可选预设。                                                                  |
| `Switching`      | 保留当前预设上下文不清空，以非颜色文字/加载线索提示切换中，禁用触发器阻止重复提交，待 Host 投影确认（`STA-03`）。                     |
| `Offline`        | 保留最后已知预设标签，禁用触发器并以可见文字说明需待 Host 重连后切换（`STA-04`）。                                                    |
| `Error`          | 切换被 Host 拒绝或目录加载失败时，保留原生效预设，行内以非颜色线索说明原因与恢复路径（重试或重新选择），无技术码与道歉（`COPY-03`）。 |
| `ConfirmingRisk` | 居中 Layer 4 `Dialog` 显式确认 `danger-full-access` / `auto`；确认后派发命令，取消不产生副作用。                                      |

- 九态声明（`STA-01`）：`rest` / `hover` / `pressed` / `focus` 继承 `gpui-kit` 触发器与 `projected.ring`；`open` 对应预设菜单展开态（`aria_expanded`）；`selected` 用 `projected.selection` + 勾选图标（无左边框，`STA-07`）；`disabled`（`Offline` / `Switching` / `Loading`）与 `readonly`（`Custom` 派生标识）视觉与可交互性明确区分（`STA-02`、`TOK-06`）；`loading` 对应 `Loading` / `Switching`；`error` 对应切换失败与目录加载失败。
- 非抢焦点与缩放（`STA-06`、`LAY-03`、`A11Y-01`、`A11Y-03`、`A11Y-04`）：异步投影同步、目录刷新或他端切换不抢走 Composer 输入、选区与滚动；所有按钮与菜单项具可访问名称且命中区 `≥ 24×24`，在 `1120×760` 与 `125%` / `150%` 缩放下不横向溢出、不遮挡主操作。

## 4. 方案权衡与推荐结论

| 维度           | 方向 A：Composer 工具栏选择器 + 高风险确认 `Dialog`（推荐） | 方向 B：Composer 内联分段切换条 + 行内警告条 | 方向 C：Session Header 菜单 + 右侧权限详情 `Sheet` |
| -------------- | ----------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------- |
| 空间与扩展性   | 单触发器占宽稳定，兼容任意 Host 扩展预设与 `1120×760`/150%  | 4+ 预设或长名称下严重挤压模型与发送区        | 与模型/提交操作分离，高频微调路径变长              |
| 风险边界清晰度 | 低风险 1 步直达，高风险经居中 `Dialog` 明确告知安全边界     | 行内警告易与普通状态混淆或挤压时间线高度     | 为单次预设切换引入整页 `Sheet` 过重                |
| 语法一致性     | 与右侧 `ModelEffortControl` 同源，复用既有工具栏位置        | 在 Composer 底部引入新分段组件，增加视觉噪声 | 偏离 Composer 本地发送前核对的心智模型             |

**推荐结论：采用方向 A（Composer 工具栏权限预设选择器 + 高风险 Layer 4 确认 `Dialog`）**。它在不增加工具栏高度与卡片层级（`LAY-04`、`LAY-05`）的前提下直接替换旧 `Ask each time` 占位，兼顾自定义/未知预设扩展性与 `1120×760` / `150%` 缩放稳定性，并将模态确认严格收敛到 `danger-full-access` 与动态 `auto` 两类高风险边界。
