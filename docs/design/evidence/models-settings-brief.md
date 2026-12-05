# models-settings 设计简报与三变体评审

- surface: `workbench`
- kind: `pattern`（新模式：工作台首个 Host 级设置浮层，引入跨入口唤起、一级分栏导航、schema 驱动表单与写只读密钥契约）
- slug: `models-settings`
- required states（采集阶段）: `empty`（无可用模型 / 首次配置）、`configured`（多 Provider + 默认模型已就绪）、`error`（Provider 失败原因 / 冲突 / 只读）、`offline`（Host 离线或启动中）
- 次态校验: `1120×760` 最小窗口、`125%` / `150%` 文本缩放、`light` / `dark` 主题

## 权威与正本裁决

本简报以 `docs/workbench-experience.md`、`docs/workbench-component-contracts.md`、`docs/models.md` 与 `docs/design/catalog.toml` 为正本；组件只通过 `gpui-kit` 0.11.0 公开表面构建，样式只读 `tokens.metis.*` 与 `tokens.projected.*`。

当前工作台 chrome（`Review Diff`、`Stop`、`Use Light`、Composer 工具栏与模型菜单）统一为英文，产品说明与设计文档为中文。在全局语言裁决落地前，本 surface 沿用英文 chrome 以满足单 surface 语言一致（`COPY-02`）；除用户输入与数据字段外不在同一文案中混排中英。

## 1. 任务与现状问题

维护者在桌面工作台需要完成四项高频/首启任务：查看当前 Host 可配置的模型 Provider、录入或轮换 API Key、增删自定义 OpenAI 兼容网关并发现可用模型、设置新建会话的默认模型路由。

现状缺口：

- Host 层配置与凭据桥接（`describe_host_settings`、`update_host_settings`、`mutate_host_settings`、`describe_host_credentials`、`set_host_credential`、`unset_host_credential`、`list_configurable_providers`、`discover_host_models`）已就绪，但工作台尚未提供配置入口与设置界面。
- Composer 空目录时，`ModelEffortControl` 只展示不可点击的静态提示（`No available models` / `Configure a provider and API key`），用户无法直接进入配置。
- `session-header` 缺少 Host 级模型设置入口；无 Session 打开时也无法配置模型。

范围边界：**仅 API Key 鉴权**，不提供账号登录或 OAuth；全部字段与操作由 `llm/listConfigurableProviders`、`settings/describe`（Schemastery `{ uid, refs }` schema）、`credentials/describe` 与 `session/modelCatalog` 通用驱动，不写针对具体 Provider 的特化表单分支。保存成功后复用 Host 层的 `notify_model_catalog_refresh` 与 `broadcast_local_model_catalog_refresh` 热刷新所有会话与窗口的模型目录，无需重连。

## 2. 标杆调研（Benchmark Synthesis）

针对维护者反馈（**取消多级点击钻取，改为一级平铺分栏**），调研五款桌面/Agent 标杆产品的 Models / Settings 交互机制，明确借鉴与规避项：

| 标杆产品                               | 借鉴机制（Adopted）                                                                                                                                                                                                                                                                                                                                         | 规避模式（Rejected）                                                                                                                 |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **Linear**                             | 一级双栏设置骨架（左导航退后、右表单前进）；依靠表面层级（`navigation_surface` vs `background`）与 `1px` hairline 分隔而非嵌套圆角卡片；减少装饰图标，保持高信息密度而无压迫感；粘性页眉/页脚与严格对齐脊柱。                                                                                                                                               | 紫色品牌强调覆盖控件、过低对比度的微型标签、网页式大留白导致表单过度拉长。                                                           |
| **DeepSeek Harness (`dsh` Models UI)** | 合并 provider 目录 + settings + credentials 单快照视图；**已存密钥显示为只读脱敏摘要 + `Replace key` / `Clear key`**（绝不回填明文，不要求首屏手填环境变量名）；`Models` 展开 + `Discover models` 搜索选择器（等宽原始模型 ID）；`baseURL` / 协议 / `retryPolicy` 等收入折叠 `Advanced`；Provider ID 不可原位重命名；保存失败行内标红并自动展开含错折叠区。 | 在单一纵向列表中原地展开大编辑卡片（多 Provider 时产生滚动跳动与视野割裂）；账号登录行（`deepseek-account`）与独立首次引导弹窗。     |
| **Cherry Studio (`Model Services`)**   | 经典一级双栏 Master-Detail：左栏列出所有 Provider 及清晰就绪/状态标记、底部固定 `+ Add provider`；右栏直出 API Key、端点、模型列表与拉取模型选择器（模型名下方展示真实 API ID 防止同名版本混淆），1 次点击切换零钻取。                                                                                                                                      | 多 Key 逗号轮换输入框复杂度、与真实目录状态脱节的本地“启用开关”、卡片套卡片的厚重边框。                                              |
| **Zed (`Agent Settings` · GPUI 原生)** | 从 Agent 面板直接唤起设置；平铺内表面零阴影，仅顶层浮层使用阴影；清晰区分 Host 级 Provider 配置与会话级模型选择；原生键盘路径流畅。                                                                                                                                                                                                                         | 仅在 UI 暴露 API Key 而把模型参数与自定义配置推回手改 `settings.json`（Zed 社区高票痛点，Metis 用通用 schema 表单 + 模型发现补齐）。 |
| **Cursor / OpenCode Desktop**          | 网关缺失/被拒 API Key 立即在对应位置展示显式诊断而非静默失败；自定义 Provider 表单支持创建前一次完成地址、协议、密钥录入与模型拉取（单遍创建，无需先保存再重进）。                                                                                                                                                                                          | Cursor 将 `API Keys` 藏在 Models 页最底部折叠区（对纯 API Key 用户摩擦过大）；跨所有 Provider 堆砌上百行无分组的模型开关墙。         |

## 3. 代表内容、Schema 映射与状态

### 数据来源与通用 Schema 映射

- `llm/listConfigurableProviders` 返回 `ConfigurableProvider { provider, display_name, settings_ns, settings_path, declared, default_base_url, native_auth, base_url_env, error }`：`llm-deepseek` 的 `settings_path` 为 `[]`（根对象），`llm-pi-ai` 内置与自定义 Provider 的 `settings_path` 为 `["providers", "<id>"]`（`dict` 容器项）。
- `settings/describe` 返回 `SettingsNamespaceView { ns, schema, value, base, user, revision }`。通用 schema 遍历器按节点类型映射控件：
  - `meta.role == "credential-ref"`：单一 **API key** 字段，不要求用户手填环境变量名，按显式 `apiKeyEnv` → schema 默认值 → 过滤后的 `nativeAuth.env`（剔除 `baseURLEnv` 与含 `oauth` 项）→ `<ROUTE>_API_KEY` 派生名解析。已存密钥呈只读脱敏摘要（`masked` 或 `••••••••`）+ `Replace key` / `Clear key`；未存密钥时显示密码输入框（带显隐眼标）与主凭据变量名，多环境变量 Provider 附带轻量环境回退提示。纯 OAuth 预设（`nativeAuth.oauth == true` 且无可用非 OAuth 环境变量）不出现在 `Built-in catalog` 与自定义新增流程中；若已在配置中声明，则在左栏保留可移除入口，并在凭据区展示仅支持 API Key 的提示而非虚构密码框。当 `baseURL` 与 `defaultBaseURL` 均缺失而 `baseURLEnv` 非空时，在目录行、详情头部（`Endpoint env`）、过滤搜索与 `Base URL` 占位文本中直接呈现环境变量名。
  - `array(object)`（如 `models`）：展开展示单行摘要（等宽原始 `id` + 可选显示名），点击展开编辑容量/输入模态/推理级别，配 `Discover models` 搜索多选器（单遍发现并更新草稿）。
  - `union(const)` / `string` / `number` / `natural` / `boolean`：核心字段按顺序排布；`baseURL`、自定义 `api` 协议、凭据变量名及其他次级标量/枚举 schema 字段收入折叠 `Advanced` 区（`Disclosure`）；嵌套对象字段（如 `retryPolicy` 等非标量结构）不在首版表单展开，保存时按原始 JSON 原样无损保留。
  - `dict` 容器（如 `llm-pi-ai.providers`）：支持 `+ Add provider`（`SettingsPathOp::Set`）与用户层条目的 `Remove provider`（`SettingsPathOp::Unset`）；已建 Provider 的 `provider` ID 呈只读等宽标识，不可原位重命名。
- `agent-default-model` 由其 schema（`provider`、`model`、可选 `reasoningEffort`）与实时 `ModelCatalog` 共同驱动；目录为空时退化为显式引导而非伪造可选项。

### 必达状态与九态检查（`STA-01`）

| 状态         | 必须传达                                                                                                               |
| ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `empty`      | 无可用模型时的明确引导、默认模型未就绪说明、左栏可直接点选内置 Provider 或 `+ Add provider` 录入 API Key               |
| `configured` | 左栏展示 Provider 清单与非颜色状态词（`Ready` / `Env` / `Key missing`），右栏展示只读脱敏凭据摘要、模型列表与默认路由  |
| `error`      | `ConfigurableProvider.error`、`ModelCatalog.failures`、发现失败、`RevisionConflict` 与 `ReadOnly` 的行内诊断与恢复动作 |
| `offline`    | Host 离线或启动中时仍可打开查看现状说明，全部写操作禁用并用文字说明原因                                                |

交互控件九态声明：

- `rest` / `hover` / `pressed` / `focus`：沿用 `gpui-kit` `Button` / `Input` / `Select` 语义 token 与 `projected.ring` 焦点环。
- `open`：浮层打开压入 `FocusScope::Overlay("models-settings")` 并启用焦点陷阱；触发器与下拉菜单显示打开态。
- `selected`：左栏选中行使用 `projected.selection` 表面填充与前景权重，禁用左侧彩条或左边框（`STA-07`）。
- `disabled`：Offline、`writable == false`（ReadOnly）或无未保存变更时禁用写动作，并配可见文字说明；`readonly` 字段（如已存密钥摘要、只读 `provider` ID）保持可聚焦/可读，视觉与 `disabled` 区分（`STA-02`）。
- `loading`：加载、保存或 `Discover models` 时保留当前表单上下文不白屏，主动作切为进行态（`Saving…` / `Discovering…`）并阻止重复提交（`STA-03`）。
- `error`：校验错误、RPC 拒绝、发现失败与 `RevisionConflict` 在对应字段或操作栏展示原因与下一步（如 `Reload latest`），不出现技术码或道歉词；自动展开含错折叠区；状态同时带文字/图形线索，不只靠颜色（`STA-08`、`COPY-03`）。

## 4. 三个一级平铺变体与评审结论

工作台现有浮层只有 `PopupMenu`（轻量单选）与 `ReviewRail`（Worktree 级代码审查列），均无法承载 Host 级配置表单。以下三个变体**全部消除多级钻取（零 `← All providers` 往返）**，共享同一套语义 token 与数据契约，在 **容器与空间模型、分栏结构、信息密度、切换路径** 四轴上形成真实差异：

### 变体 A：右侧宽抽屉 `Sheet` · 一级双栏分栏（推荐）

- **容器与布局**：右侧滑入 `Sheet`（宽 `min(820px, viewport - 48px)`，通高占满视口）。
  - 固定顶栏：标题 `Models` + Host 状态标识（`Connected` / `Offline` / `Read-only`）+ 关闭 `×`。
  - 主体非滚动双栏容器（`flex_1`、`min_h_0`、`overflow_hidden`）：
    - **左栏（`224px`，`metis.navigation_surface`，右缘 `1px border_subtle`）**：顶部固定 `Default Model`（含当前路由副标题）与按需出现的 `Issues (N)` 跳转行；中部为可独立滚动的已配置 `Providers` 清单（包含根级单例、已在 Host 配置写入、由环境变量/凭据或目录激活或报错的 Provider，每行含名称 + 状态词 `Ready` / `Env` / `Key missing` / `Error`，不把未启用的几十个休眠目录预设直接倾倒进左栏）；底部固定 `+ Add provider` 动作行。
    - **右栏（`flex_1`，`projected.background`）**：1 次点击直出对应内容——选中 `Default Model` 时展示默认路由选择与全局失败诊断直达入口；选中任意 Provider 时在头部直出来源标识（`Built-in` / `Catalog preset` / `Custom`）、命名空间与当前/默认端点，下方直出凭据、模型列表、`Discover models`、折叠 `Advanced` 与删除区；选中 `+ Add provider` 时在一级视图内提供 `Built-in catalog (N)`（含搜索过滤、可见默认端点的预设列表与同页就地配置区，零嵌套滚动）与 `Custom provider` 分段切换。右栏底部设粘性操作栏（`Discard` + `Save changes` / `Enable provider` / `Create provider` 及非字段错误条）。
- **层级与密度**：中密度（`density_gap = 8px`）；继承 `ReviewRail` 右侧抽屉空间语法，保留左侧会话上下文，且通高为长模型列表提供最大纵向空间。
- **代价**：较窄单列抽屉宽约 200px，在 `1120×760` 下左留白约 `300px`（仍可见侧栏/对话脉络）。

### 变体 B：居中模态 `Dialog` · 一级双栏分栏（Linear / Cherry Studio 风格）

- **容器与布局**：居中 `Dialog`（宽 `min(860px, viewport - 64px)`、高 `min(680px, viewport - 72px)`，遮罩压暗背景，`ModalSurface` 阴影）。内部采用与变体 A 同构的一级左右双栏（左 `236px` `navigation_surface` + 右 `flex_1` 约 `624px` 表单画布 + 右栏粘性操作栏）。
- **层级与密度**：中密度，居中聚焦强、视野对称；若未来 Host 设置扩展出 General / Shortcuts 等多分组，居中模态框架扩展性自然。
- **代价**：高度受限于模态上限（`900px` 视口下比通高抽屉少约 `220px` 纵向可视区），配置含多模型的自定义网关时更早触发滚动；居中遮罩完全覆盖当前会话与 Composer 上下文。

### 变体 C：右侧紧凑 `Sheet` · 顶部平铺切换条（Zed / Cursor 风格）

- **容器与布局**：右侧 `Sheet`（宽 `min(620px, viewport - 48px)`，通高），单列单一滚动区，无左右分栏、亦无多级钻取。顶部固定精简 `Default Model` 行与横向平铺的 Provider 切换条（`Default` | `DeepSeek` | `OpenAI` | … | `+ Add`），下方紧接所选对象的完整表单。
- **层级与密度**：中高密度、占地最窄（`1440px` 视口下保留 `820px` 会话区），整个浮层仅一个纵向滚动容器。
- **代价**：当 Provider 达到 5 个以上（内置 + 多自定义网关）时，顶部横向切换条换行或横向截断，无法稳定对齐展示每个 Provider 的 `Key missing` / `Error` 状态，扫描效率与多 Provider 核对体验明显弱于双栏。

### 三变体对比与评审结论

| 维度              | 变体 A（右侧双栏 `Sheet` · 推荐） | 变体 B（居中双栏 `Dialog`）    | 变体 C（右侧顶部切换 `Sheet`） |
| ----------------- | --------------------------------- | ------------------------------ | ------------------------------ |
| 导航层级          | 一级直达（零钻取，1 步切换）      | 一级直达（零钻取，1 步切换）   | 一级直达（零钻取，1 步切换）   |
| 空间语法一致性    | 与 `ReviewRail` 一致，保留左脉络  | 经典独立设置弹窗，遮挡主阅读轴 | 与 `ReviewRail` 一致，占地最窄 |
| 纵向空间（900px） | 通高 `900px`（表单可视区最大）    | 上限 `680px`（少约 `220px`）   | 通高 `900px`（顶部切换占高）   |
| 多 Provider 扫描  | 极佳（垂直列表 + 状态列齐平）     | 极佳（垂直列表 + 状态列齐平）  | 较弱（5+ Provider 易换行拥挤） |
| 1120×760 & 150%   | 820px 双栏直出，零断点重构        | 860px 双栏直出，零断点重构     | 单列直出，但顶部条 150% 增高   |
| `LAY-01` 滚动卫生 | 兄弟双区各 1 滚动者（零嵌套）     | 兄弟双区各 1 滚动者（零嵌套）  | 全浮层单滚动者（零嵌套）       |

**已批准选择：变体 A（右侧宽抽屉 `Sheet` · 一级双栏分栏）**。理由：① 直接保留右侧抽屉与 `ReviewRail` 一致的空间语法及左侧对话上下文，同时彻底消除多级钻取，所有核心对象（`Default Model`、各 Provider、`+ Add provider`）全部一级 1 步直达；② 通高布局比居中弹窗多出近 `220px` 纵向可视空间，更适合承载 `API Key` + `Models` + `Advanced` 表单；③ 左侧固定 `224px` 导航栏 + 右侧 `~595px` 单列画布在 `1440×900` 与 `1120×760`（含 `150%` 缩放）下保持同一套稳定骨架，无需维护窄窗降级分支。同时将面板本体 `ModelsSettingsPanel` 与外层 `Sheet` 容器及传输层解耦，确保未来演进到完整 App Preferences / `Dialog` 时可直接复用内容组件。

### 变体 A 结构线框与几何 / `LAY-01` 校验

```text
+------------------------------------------------------------------------------+
| Models                                        [Connected]                [x] | <- 固定顶栏 (48-56px)
+------------------------+-----------------------------------------------------+
| [Default Model]        | OpenAI                                    `openai`  |
|  gpt-4.1 · medium      | --------------------------------------------------- |
| [Issues (1)]  (按需)   | API KEY                                             |
| ---------------------- |  sk-••••••9a2f        [Replace key]  [Clear key]   |
| PROVIDERS              |                                                     |
|  DeepSeek        Ready | MODELS                           [Discover models]  |
| >OpenAI          Ready |  > gpt-4.1                        GPT-4.1           |
|  Anthropic Key missing |  > o3                             o3 · reasoning    |
|  My Gateway      Error |  + Add model                                        |
|  Google        Not set |                                                     |
|  (仅此列表独立纵向滚动) | > Advanced (Base URL, API key variable, …)          |
|                        |                                                     |
|                        | [Remove provider]  (仅用户层条目可见)               |
| ---------------------- +-----------------------------------------------------+
| [+ Add provider]       |                       [Discard]    [Save changes]   | <- 右栏粘性底栏
+------------------------+-----------------------------------------------------+
  <- 224px 左导航栏 ->     <------------- flex_1 右详情画布 (~595px) ---------->
  (navigation_surface)                     (projected.background)
```

- **视口与缩放几何（`LAY-03`、`A11Y-04`）**：
  - `1440×900`：`Sheet` 宽 `820px`（左留 `620px` 会话区）= 左栏 `224px` + `1px` 分隔线 + 右栏 `595px`。
  - `1120×760`（最小窗口）：`Sheet` 宽 `min(820, 1120 - 48) = 820px`（左留 `300px`）= 左栏 `224px` + 右栏 `595px`。
  - `125%` / `150%` 文本缩放：顶栏、左栏行高与底栏高度按文本缩放自适应（命中区恒 `≥ 24×24`，`A11Y-03`）；左栏名称单行截断并保留可见状态词；右栏 `595px` 内所有表单行与按钮组支持自动换行，模型行 `id` 与显示名在窄宽/大字号下自动纵向堆叠，无横向滚动、无文本重叠、主操作始终固定于粘性底栏可见。
- **`LAY-01` 滚动所有权合规**：`catalog.toml` 与 `scroll_owner.rs` 禁止**同一语义区域/同一函数内嵌套纵向滚动**。实现中外层 `Sheet` 主体容器显式禁用自身滚动（`flex_1`、`min_h_0`、`overflow_hidden`），将滚动权交给两个**平级兄弟语义区域**的独立渲染函数：`render_nav_rail`（仅中部 `Providers` 列表 1 个 `overflow_y_scroll()`，顶部 `Default Model` 与底部 `+ Add provider` 固定）与 `render_detail_pane`（仅表单正文 1 个 `overflow_y_scroll()`，底部操作栏固定）。与工作台主 Shell（左 Sidebar + 右 Timeline）保持完全一致的零嵌套滚动契约。

## 5. 行为、键盘、草稿隔离与安全边界

- **入口与文案（`COPY-01`、`COPY-04`）**：
  - 顶栏 `session-header` 动作行新增 `Models…` 按钮（独立 `FocusHandle`，无 Session 或 Offline 时同样可用）。
  - Composer `ModelEffortControl` 空目录时将静态提示替换为可点击项 `Configure models…`；非空目录底部附 `Manage models…` 快捷项。内部按钮统一对象加动词（`Save changes`、`Create provider`、`Replace key`、`Clear key`、`Discover models`、`Remove provider`、`Reload latest`）。
- **Escape 与焦点恢复（`STA-05`、`A11Y-02`）**：打开浮层向 `FocusReducer` 压入 `FocusScope::Overlay("models-settings")`，显式记录 Shell 触发焦点（顶栏 `Models…` 或 Composer `model-effort` 触发器，而非短生命周期 `PopupMenu`）。左栏支持 `Up` / `Down` / `Enter` 键盘切换，`Tab` 顺序为顶栏 → 左栏 → 右栏表单 → 右栏底栏；按 `Escape` 先清密钥草稿并仅关闭最上层浮层（不穿透关闭 `ReviewRail`），焦点恢复至触发点。
- **一级切换的草稿隔离**：当前表单无改动时，点击左栏任意项 1 步即时切换；存在未保存改动（尤其含未保存 API Key 草稿）时，点击其他左栏项在右栏顶部呈现轻量行内确认条（`Unsaved changes — Discard & switch` / `Keep editing`），绝不静默丢弃或串味到另一 Provider。
- **密钥零泄露契约**：
  - 输入态采用 `InputState::new(window, cx).masked(true)` + `Input::new(&state).mask_toggle().content_type(InputContentType::Password)`，`gpui-kit` 0.11.0 保证无障碍树与 `elements.json` 中 `value` 恒为 `None`；已存密钥仅以只读脱敏摘要呈现，从不读回明文。
  - **撤销栈清空**：在关闭、保存、放弃或切换左栏项时强制执行 `set_masked(true)` + `set_value("", ...)`（清空 `undo_manager`）并销毁草稿实体，同时在密钥输入框拦截 `Undo` / `Redo` 动作。
  - 错误提示、tracing 日志与 `ModelDiscoveryRequest` 均复用 `client.rs` / `HostConfigError` 脱敏边界，绝不记录密钥明文。

## 6. Token、密度与减法检查

- **表面与边界（`TOK-01..04`、`LAY-04`）**：左导航栏读 `metis.navigation_surface`，右详情区读 `projected.background`，等宽标识/只读摘要读 `metis.code_surface`，外框与分栏/区块分隔读 `projected.border` / `metis.border_subtle`，选中态读 `projected.selection`。区块仅以标题 + `1px border_subtle` + 间距组织，**零嵌套圆角卡片**；不新增裸颜色、裸像素或 `cx.theme()` 直读。
- **整区密度（`LAY-05`）**：整块 surface 统一采用中密度（`density_gap = 8px`；区块间距大于标签与控件间距），兼顾左栏多 Provider 扫读效率与右栏密钥/表单输入的冷静呼吸感，不在单屏混用两套密度。

## 7. 决策记录与验证状态

- **维护者拍板结论**：选定 **变体 A（右侧宽抽屉 `Sheet` · 一级双栏分栏）**，并要求内容面板 `ModelsSettingsPanel` 与外层 `Sheet` 容器解耦，以便后续收敛至完整应用偏好设置时直接复用。四层容器语义分层（主区核心工作流 / 右侧非阻塞 `Rail` 伴随检查器 / 右侧 `Sheet` 工作流内领域配置 / 居中 `Dialog` 或独立 Preferences 视图）已同步沉淀至 `docs/workbench-experience.md` 与 `docs/workbench-component-contracts.md`。
- **当前落地与验收入口**：
  - `ModelsSettingsPanel`、顶栏 `Models…` 与 Composer 菜单双入口、通用 Schemastery 表单引擎、密钥安全与 `design_probe` `PasswordInput` 脱敏、`Escape` 焦点恢复与 `docs/models.md` 用户文档均已落地，自动化回归门为 `just models-settings-smoke`。
  - 后续视觉采集、盲评与 `cargo xtask design promote` 仍按 `workbench-ui` 闭环执行（由工具自动更新 `golden/`、`index.toml` 与 `docs/design/ledger.md`，不手工编辑）。
