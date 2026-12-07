# attachments（Composer 附件输入、草稿附件条与时间线图片/文件呈现）设计简报

- surface: `workbench`
- kind: `pattern`（新模式：Composer 附件入口与草稿附件条 + 时间线 `TimelineItem::User` 图片缩略图/文件卡与 Layer-4 图片预览弹窗）
- slug: `attachments`
- 范围边界：对接 Host `POST /api/session/uploadFileBinary`、`session/prompt` 多部分负载（`PromptPart`）、`commands/execute` 附件校验（`input.attachments`）、`imageLimits` 投影、持久 `user/message`（`image` / `file` 块与 `image/offload`）以及 `session/attachment` 鉴权回读；本简报不覆盖 `@` 文件引用补全、远端 URL 图片拉取或助手/工具 Markdown 图片放行。
- required states：`composer-drop-active`、`composer-uploading`、`composer-ready-mixed`、`composer-upload-failed`、`composer-limit-or-capability-rejected`、`composer-slash-attachments-rejected`、`queue-with-attachments-readonly`、`timeline-image-loading`、`timeline-image-ready-and-file`、`timeline-image-failed`、`timeline-image-offloaded`、`timeline-attachment-only`、`timeline-image-preview-dialog`、`offline`；次态校验：`1120×760` 最小窗口、`125%` / `150%` 文本缩放、`light` / `dark` 主题。

## 权威与正本裁决（`PROC-08`）

本简报以 `docs/workbench-experience.md`、`docs/workbench-component-contracts.md`、`docs/architecture.md`（本地安全边界）、ADR 0006、ADR 0017 与 `docs/design/catalog.toml` 为正本；组件只通过 `gpui-kit` 公开表面构建，样式只读 `tokens.metis.*` 与 `tokens.projected.*`（`TOK-01..04`），密度沿用所属 Composer / Timeline surface（`LAY-05`），不针对单控件独立切换密度。

- **安全边界裁决（针对 `docs/workbench-component-contracts.md` §6）**：
  - `AgentMarkdown` 继续严格拒绝**所有** Markdown 图片（`ImageSource::Custom(None)`，禁止从不可信的智能体/工具输出文本触发任何网络、本地文件或 `data:` 图片解码），原有安全边界与安全测试不作放宽。
  - 用户消息中的 `ImageBlock` 通过**完全独立、经本地 Host 鉴权的 `session/attachment` 通道**加载（仅按 `sha256` 寻址的 `ImageAttachmentRef`，仅解码 Host 归一化后的 8-bit sRGB 安全位图格式 PNG/JPEG/WebP/GIF，显式排除 SVG），**绝不经过 `AgentMarkdown`**，亦不接受任意外部 URI 或原始路径。
- **容器裁决**：
  - Composer 草稿附件条内嵌于输入卡片内部上方，遵守 ADR 0017 内容定高上限（`composer_layout_caps`），与 `ApprovalDock`、`QuestionDock` 及待执行队列共存时不压缩时间线低于最小阅读高度，亦不裁切固定 `Stats` 页脚；单一滚动所有者（`LAY-01`），零嵌套装饰卡片（`LAY-04`）。
  - 时间线用户附件直接呈现于右对齐 `TimelineItem::User` 气泡内，点击就绪缩略图打开居中 Layer-4 图片预览 `Dialog`（关闭时焦点回到触发缩略图，`STA-05`）。
- **语言裁决（`COPY-02`）**：本 surface chrome 沿用 Composer 与 Timeline 一致的英文动作与状态标签（对象 + 动词，`COPY-01`，如 `Attach file…`、`Remove attachment`、`Retry upload`、`Preview image…`、`Retry loading image`、`Close preview`、`Offloaded from context`，禁用 `OK` / `Yes`）；打开系统文件选择器与 Layer-4 图片预览弹窗的入口均带省略号 `…`（`COPY-04`）；单条 UI 文案不混排中英，文件名与 Host 错误原因经控制字符/双向控制符净化与长度封顶后展示。

## 1. Composer 附件入口、草稿附件条与诚实能力/上限校验

- **三类输入入口**：
  - **文件选择按钮**：Composer 工具栏提供可聚焦图标/动作按钮 `Attach file…`（带可访问名称与 `≥ 24×24` 命中区，`A11Y-01`、`A11Y-03`、`COPY-04`），调起原生文件选择器并将所选文件经 `upload_session_file_path` 后台暂存。
  - **拖拽 `ExternalPaths`**：将本地文件拖入 Composer 区域时，使用 `projected.ring` 与轻表面高亮提示投放区，投放后按文件类型进入预检与后台上传；拖拽进入/离开不抢占输入框焦点与选区（`STA-06`）。
  - **剪贴板粘贴**：在 Composer `Textarea` 粘贴图片字节（PNG/JPEG/WebP/GIF）或文件条目时自动提取并暂存为草稿附件，纯文本粘贴路径保持不变。
- **草稿附件条与高度共存（ADR 0017）**：
  - 草稿附件按 `SessionKey` 保存在本地（切换 Session 保留未发送草稿与已暂存附件，仅在提交被 Host 接受后清空）。
  - 单条附件清晰呈现四类状态：`Uploading`（加载指示器 + 文件名，上传进行中阻止重复/提前提交并保留草稿上下文，`STA-03`）、`Ready`（图片本地缩略图或文件芯片，含净化文件名与人类可读字节数）、`Failed`（非颜色警示图标 + 原因与恢复指引 + `Retry upload` + `Remove attachment`，`STA-08`、`COPY-03`），任意态均可随时 `Remove attachment`（`≥ 24×24`）。
  - 附件条采用紧凑横向折行/单行受限高度，纳入 `composer_layout_caps` 预算并与 `ApprovalDock` / `QuestionDock` 和平共存；队列滚动作用于独立队列容器，输入框与 `Stats` 页脚保持可见。
- **诚实上限、斜杠命令与队列编辑约束**：
  - **`imageLimits` 预检**：上传与提交前依据 `SessionProjection.image_limits` 校验允许 MIME 列表（`media_types`）、单图字节上限（`max_image_bytes`）、单条消息最大图片数（`max_images_per_message`）与单条消息图片总字节上限（`max_message_image_bytes`），并如实承接 Host 侧像素/宽高裁决（`max_image_pixels` / `max_image_dimension`）。
  - **斜杠命令 `input.attachments` 预检**：当草稿以 `/` 开头且带有草稿附件时，按 `CommandDescriptor::accepts_attachments()` 预检；不支持附件的命令在行内给出非颜色拒绝原因（`COPY-03`）并**完整保留草稿文本与全部附件**，绝不丢弃用户已上传内容。
  - **服务端能力与过期反馈**：遇到 `MODEL_DOES_NOT_SUPPORT_IMAGES`、`FILE_NOT_STAGED`、`ATTACHMENT_FILES_UNSUPPORTED`、`SUBAGENT_FILE_UNSUPPORTED` 等拒绝时，通过 `attachment_error_copy` 在 Composer 行内展示具体原因与下一步（切换视觉模型 / 移除图片 / 重新附加文件），保留草稿与附件供直接修正重试。
  - **含附件队列项显式不可原地编辑**：依据 `QueueItemProjection.has_attachments`（源于 `SessionQueuedItem::has_non_text_parts()`），含附件的待执行队列项在渲染层直接呈现为只读正文 + 附件计数标记，显式禁用原地文本编辑（避免用户输入后触发 `QUEUE_EDIT_NON_TEXT`），同时保留 `Steer` 与 `Remove` 动作（`STA-02`）。

## 2. 时间线 `TimelineItem::User` 附件呈现与 Layer-4 图片预览

- **图片缩略图与有界缓存**：
  - `TimelineItem::User` 直接携带投影后的 `attachments: Vec<UserAttachmentProjection>`（含 `Image { attachment, image_index, offloaded }` 与 `File(FileAttachmentRef)`）。
  - `Workbench` 维护按 `(SessionKey, attachment_id)` 索引的内存有界 LRU 图片缓存（上限 64 张解码位图）与在途请求去重表；缩略图按需触发 `request_attachment_image` 经 `session/attachment` 异步拉取与解码，失败时不自动死循环重试，仅响应用户显式点击 `Retry loading image`（`retry_attachment_image`）。
  - 四态呈现：`Loading`（保留近似比例占位区与加载提示，避免异步就绪引起时间线跳动，`DATA-01`）、`Ready`（呈现 8-bit sRGB 缩略图，可键盘聚焦并点击打开预览 `Preview image…`）、`Failed`（非颜色警示图标 + 有界原因 + `Retry loading image` 按钮，`STA-08`、`COPY-03`）；当 `offloaded == true` 时在缩略图上叠加非颜色 `Offloaded from context` 徽标，如实告知模型上下文已卸载该图，但人类时间线仍保留完整可查看图片。
- **Layer-4 居中图片预览弹窗**：
  - 激活就绪图片缩略图后打开居中模态预览 `Dialog`，自适应视口缩放完整图片并展示文件名、分辨率与大小元信息，提供 `Close preview`；按 `Escape` 或点击遮罩关闭弹窗并将焦点恢复至原缩略图（`STA-05`），不穿透关闭底层 `ReviewRail` / `JobsRail`。
- **文件附件卡片与纯附件消息**：
  - 文件附件在用户气泡内以紧凑单层只读卡片展示文件图标、净化后的文件名与人类可读大小（`B` / `KB` / `MB`），不套多层嵌套卡片（`LAY-04`）。
  - 当用户消息 `text` 为空且 `attachments` 非空（纯附件发送）时，用户气泡直接呈现附件区，**绝不伪造占位文本**（如 `[attachment]`），也不留空白文本占位行。

## 3. 状态矩阵与九态检查（`STA-01..08`、`COPY-01..04`）

| 业务状态                            | 呈现与交互契约                                                                                                                     |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ComposerDropActive`                | 拖入 `ExternalPaths` 时输入卡以 `projected.ring` 高亮提示投放区；不抢焦点与选区（`STA-06`）。                                      |
| `ComposerUploading`                 | 草稿附件条展示加载指示器、文件名与 `Remove attachment`；主发送动作置为加载/阻止提前提交，草稿文本保持可编辑（`STA-03`）。          |
| `ComposerReadyMixed`                | 草稿附件条同时展示就绪图片缩略图与文件芯片，每项可独立移除；支持纯附件或图文混排经 `SendParts` 发送。                              |
| `ComposerUploadFailed`              | 失败条目以非颜色错误图标 + 具体原因展示，提供 `Retry upload` 与 `Remove attachment`，不清空其余附件与文本（`STA-08`、`COPY-03`）。 |
| `ComposerLimitOrCapabilityRejected` | `imageLimits` 预检失败或服务端返回 `MODEL_DOES_NOT_SUPPORT_IMAGES` / `FILE_NOT_STAGED` 时行内说明原因与恢复路径，保留草稿与附件。  |
| `ComposerSlashAttachmentsRejected`  | 命令 `input.attachments` 不允许附件时阻止提交并说明原因，完整保留草稿命令行与附件供用户调整。                                      |
| `QueueWithAttachmentsReadonly`      | 含附件的待执行队列项展示只读正文 + 附件数量提示并禁用原地编辑，保留 `Steer` 与 `Remove`（`STA-02`）。                              |
| `TimelineImageLoading`              | 用户气泡内展示固定比例占位块与非颜色加载提示；加载完成原地替换不漂移滚动锚点（`DATA-01`、`STA-03`）。                              |
| `TimelineImageReadyAndFile`         | 展示清晰图片缩略图（可聚焦打开 `Preview image…`）与文件只读卡片（文件名 + 人类可读字节数）。                                       |
| `TimelineImageFailed`               | 展示非颜色错误图标、有界失败原因与 `Retry loading image` 按钮，不影响同气泡文字及其他附件阅读（`STA-08`、`COPY-03`）。             |
| `TimelineImageOffloaded`            | 缩略图附带非颜色 `Offloaded from context` 标识，提示模型窗口已卸载，点击仍可预览本地持久原图。                                     |
| `TimelineAttachmentOnly`            | `text` 为空且 `attachments` 非空的用户消息直接渲染附件，不伪造占位文字、不崩溃、无多余空行。                                       |
| `TimelineImagePreviewDialog`        | Layer-4 居中弹窗呈现完整图片、分辨率/大小元信息与 `Close preview`；`Escape` 关闭并恢复焦点到原缩略图（`STA-05`）。                 |
| `Offline`                           | 禁用新附件上传、提交与未缓存图片拉取并明确说明需待 Host 重连（`STA-04`）；已缓存缩略图、草稿文本与已加载历史保持可读。             |

- 九态声明（`STA-01`）：`rest` / `hover` / `pressed` 继承 `gpui-kit` 按钮、附件芯片与缩略图触发器；`open` 对应 Layer-4 图片预览 `Dialog` 展开态；`focus` 使用 `projected.ring` 焦点环覆盖 `Attach file…`、附件移除/重试、缩略图预览与弹窗关闭按钮（关闭后恢复焦点，`STA-05`，异步上传/解码完成不抢焦点，`STA-06`）；`selected` 为 N/A（附件条目无多选列表态，禁用左侧彩条/左边框，`STA-07`）；`disabled`（`Offline` 禁止上传/发送/拉取、上传中禁止提交、含附件队列项禁用编辑）与 `readonly`（时间线文件卡、只读队列预览、元信息标注）明确区分（`STA-02`、`TOK-06`）；`loading` 对应 `ComposerUploading` 与 `TimelineImageLoading`（保留上下文并阻止重复提交，`STA-03`）；`error` 对应 `ComposerUploadFailed`、`ComposerLimitOrCapabilityRejected`、`ComposerSlashAttachmentsRejected` 与 `TimelineImageFailed`（非颜色图标 + 原因 + 恢复指引，`STA-08`、`COPY-03`）。
- 最小窗口与缩放约束（`LAY-03`、`A11Y-01..04`）：所有可交互控件具可访问名称且命中区 `≥ 24×24`；在 `1120×760` 最小窗口与 `125%` / `150%` 文本缩放下，Composer 草稿附件条、工具栏按钮、时间线缩略图/文件卡与 Layer-4 预览弹窗合理折行或等比缩放，长文件名中间/尾部截断，无横向溢出、不裁剪主发送与 `Stats` 页脚。

## 4. 方案权衡与推荐结论

| 维度           | 方向 A：Composer 内联草稿附件条 + 独立 `session/attachment` 通道 + Layer-4 预览弹窗（推荐） | 方向 B：放开 `AgentMarkdown` 图片解码并把用户图片编码成 Markdown 渲染 | 方向 C：独立附件侧边抽屉集中管理草稿与历史附件              |
| -------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------- |
| 安全边界与诚实 | 零妥协守住 §6：不可信 Markdown 图片继续全拒，用户图片走鉴权 sha256 通道且仅解码安全位图     | 扩大不可信输入攻击面，模糊用户可信附件与模型输出文本的安全边界        | 安全边界清晰，但把附件剥离出所属消息语境                    |
| 阅读与输入连续 | 起草与预览均在主轴原位完成；纯附件与图文混排自然统一；ADR 0017 预算内与双 Dock 共存         | 难以表达 `offloaded`、上传中、重试与文件附件等结构化状态              | 窄窗 `1120×760` 下与 `ReviewRail` / `JobsRail` 争夺水平空间 |
| 性能与稳定性   | 有界 64 项 LRU + 在途去重 + 占位尺寸防跳动，切换 Session 与向上翻页保持锚点稳定             | 每次重排易重复解码内联大块 base64，放大内存峰值                       | 需额外同步抽屉选择态与时间线滚动位置，增加状态复杂度        |

**推荐结论：采用方向 A（Composer 内联草稿附件条 + 独立鉴权 `session/attachment` 通道与有界缓存 + 时间线原位呈现与 Layer-4 预览弹窗）**。它在严格维护 `AgentMarkdown` §6 零图片安全边界、ADR 0017 高度预算与零嵌套卡片（`LAY-04`）的前提下，完整覆盖本地多通道附件上传、诚实能力/上限预检、含附件队列防误编以及时间线缩略图/文件卡与离线卸载态呈现。
