# 模型与多 Provider 配置

本文说明 Metis 如何在不引入账号登录系统的前提下，复用 DeepSeek Harness（dsh）原生的多 Provider 配置与热更新能力，同时支持 OpenAI、Anthropic、Google Gemini、任意 OpenAI 兼容接口以及 DeepSeek API Key。

## 配置与凭据归属

Metis 直接使用 dsh 原生的配置层与凭据存储，不在 `METIS_HOME/config.toml` 中另建一套 Provider 配置格式：

- **Provider 与默认模型配置**：保存在 `METIS_HOME/host/host-profile/cordis.patch.yml`，由 dsh 的 `config-editor` 与 `settings/*` 接口读写，修改后立即热更新生效，并在重启后保留。
- **API Key 凭据**：保存在 `METIS_HOME/credentials.yaml`（Unix 上为 `0600`，Windows 上仅当前用户可访问），由 dsh 的 `credentials-local` 与 `credentials/*` 接口管理；配置文件中只引用环境变量名（`apiKeyEnv`），不保存明文密钥。
- **仅 API Key 鉴权**：Metis Host 默认禁用 `deepseek-account` 与 `llm-deepseek-account`，不提供也不依赖 DeepSeek 账号登录；DeepSeek 官方接口通过 `llm-deepseek` 的 API Key 路径访问。
- **私有与常驻 Host 共享**：同一 `METIS_HOME` 下的桌面私有 Host 与常驻服务 Host 共用同一份 `host/host-profile/cordis.patch.yml` 和 `credentials.yaml`，切换启动方式无需重复配置，也不会向项目目录写入任何配置。

## 支持的 Provider 路径

Metis 复用了 dsh 内置的两类模型适配器：

- **`llm-pi-ai`**：支持内置目录中的主流 Provider（如 `openai`、`anthropic`、`google` 等），也支持声明自定义 OpenAI 兼容网关（指定 `api: openai-completions`、`baseURL` 与模型列表）。
- **`llm-deepseek`**：DeepSeek 官方 API Key 路径（路由名为 `deepseek-official`，默认读取 `DEEPSEEK_API_KEY`）。
- **`agent-default-model`**：保存新建会话的默认模型路由（`provider`、`model` 及可选 `reasoningEffort`）。

客户端可以通过 Host 的 `settings/describe`、`settings/update`、`settings/mutate`、`credentials/describe`、`credentials/set`、`credentials/unset` 与 `llm/listConfigurableProviders` 接口在线读写配置；写入后 `session/modelCatalog` 立即返回最新的模型目录与默认选择，无需重启 Host。

## 工作台模型设置界面

桌面工作台提供内置的模型与 Provider 设置面板，用于查看和配置当前 Host 的 API Key、自定义网关与默认模型，无需手改配置文件。

- **打开入口**：Session 顶栏的 `Models…` 按钮始终可用（即使尚未打开任何 Session 或 Host 处于离线状态，也可打开查看现状）；Composer 的模型菜单在目录为空时提供 `Configure models…`，已有可用模型时在菜单底部提供 `Manage models…`。
- **布局与范围**：面板以右侧双栏分栏 `Sheet` 呈现——左栏包含 `Default Model`、按需出现的 `Issues (N)`、已配置/已就绪的 `Providers` 列表及底部 `+ Add provider`，右栏直接呈现所选对象的配置表单与粘性操作栏（`Discard` 与 `Save changes` / `Enable provider` / `Create provider`）。面板仅支持 **API Key 鉴权**，不提供账号登录或 OAuth。
- **Schema 驱动能力**：导航条目与表单字段由 Host 的 `llm/listConfigurableProviders`、`settings/describe`、`credentials/describe` 与 `session/modelCatalog` 通用驱动，覆盖 `llm-pi-ai`、`llm-deepseek`、`agent-default-model` 以及其他遵循相同 schema 约定的 Provider 命名空间：
  - 左栏 `Providers` 仅展示已在配置中声明（含根级内置单例）、已在模型目录激活或存在错误的 Provider；未启用的支持 API Key 的内置目录预设统一收在 `+ Add provider` 的 `Built-in catalog` 分段中（纯 OAuth 预设不会出现在目录或自定义新增流程中；若用户已在 `cordis.patch.yml` 中配置了纯 OAuth 预设，仍在左栏可见且可移除，并在详情页给出仅支持 API Key 的明确提示），可按名称、ID、默认端点或端点环境变量（`baseURLEnv`）实时过滤并在同页直接配置启用；
  - `+ Add provider` 保持一级切换，在同一视图内提供 `Built-in catalog (N)` 与 `Custom provider` 两种模式；已启用的字典容器条目（无论来自内置预设还是自定义网关）均可在详情页底部通过 `Remove provider` 从 Host 配置移除，并同步清理仅由该条目使用的已存 API Key（环境变量与被其他 Provider 共用的密钥不会被删除；内置预设移除后回到 `Built-in catalog`）；
  - Provider 详情页头部直接展示来源标识（`Built-in` / `Catalog preset` / `Custom`）、所属命名空间与当前/默认端点地址（当 `baseURL` 与默认端点均未提供但声明了 `baseURLEnv` 时展示 `Endpoint env`），次级参数（含可覆写的 `Base URL` 与凭据变量名）收在可折叠的 `Advanced` 区中；
  - API Key 凭据按显式 `apiKeyEnv`、schema 默认值、过滤后的 `nativeAuth.env`（如 `google` → `GEMINI_API_KEY`、`huggingface` → `HF_TOKEN`）与路由派生名的顺序解析；已存凭据以只读脱敏摘要呈现并提供 `Replace key` / `Clear key`，支持多环境变量的 Provider 在凭据区附带轻量环境回退提示，录入时采用掩码密码输入框（不回填已存明文），支持行内 `Save key` / `Enable provider` 按钮或按 `Enter` 直接提交（替换密钥时按 `Escape` 先退出替换并清空草稿，再次按 `Escape` 关闭面板）；
  - 支持点击 `Discover models` 在线拉取可用模型并在行内显示失败原因；
  - 在 `Default Model` 视图可设置新建会话的默认模型与 `reasoningEffort`；保存后立即广播热刷新所有活动 Session 与窗口的 `ModelCatalog`，无需重连 Host。
- **状态与安全边界**：Host 离线、启动中或配置为只读时，面板顶部展示状态说明并禁用所有写操作；并发修改触发 `expectedRevision` 冲突时保留当前表单并提供 `Reload latest` 重新拉取快照；切换存在未保存草稿的左栏项前会提示 `Keep editing` 或 `Discard & switch`。密钥输入绝不写入日志，在 `design_probe` 导出的 `elements.json` 中强制输出为 `null`，在输入框内拦截 `Undo` / `Redo`，并在保存、放弃、清除密钥、切换导航项或关闭面板时立即清空草稿与撤销历史。界面回归验收入口为 `just test`（单测定位：`cargo nextest run -p metis models_settings_` 与 `cargo nextest run -p metis --features design-probe --bin metis design_probe::tests::models_settings_`）。

## 最小配置示例

如果需要在无界面主机上直接准备配置，可以编辑 `METIS_HOME/host/host-profile/cordis.patch.yml`（或通过 `settings/update` 写入同等结构）：

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
      providers:
          openai:
              apiKeyEnv: OPENAI_API_KEY
          anthropic:
              apiKeyEnv: ANTHROPIC_API_KEY
          google:
              apiKeyEnv: GEMINI_API_KEY
          my-gateway:
              displayName: My OpenAI-Compatible Gateway
              apiKeyEnv: MY_GATEWAY_API_KEY
              api: openai-completions
              baseURL: https://gateway.example.com/v1
              models:
                  - id: my-model
                    name: My Model
                    contextWindow: 131072
                    maxTokens: 16384
- id: llm-deepseek
  name: "@deepseek-ai/dsh-llm-deepseek-api-key"
  config:
      apiKeyEnv: DEEPSEEK_API_KEY
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
      provider: openai
      model: gpt-4.1
```

对应的密钥通过 `credentials/set` 写入 `METIS_HOME/credentials.yaml`（或在启动环境中导出同名环境变量作为回退；已保存在 `credentials.yaml` 中的键优先级高于环境变量）：

```yaml
version: 1
refs:
    OPENAI_API_KEY: sk-...
    ANTHROPIC_API_KEY: sk-ant-...
    GEMINI_API_KEY: AIza...
    MY_GATEWAY_API_KEY: sk-...
    DEEPSEEK_API_KEY: sk-...
```

安全边界约束（回环监听、认证与凭据文件路径）在 Host 启动前对所有配置层统一校验，`host-profile/cordis.patch.yml` 与 `$DSH_HOME/cordis.patch.yml` 都不能放宽这些限制，且 `webserver`、`connection`、`credentials` 不可通过 `settings/*` 在线修改。详见[Metis 架构](architecture.md#本地安全边界)。

## 真实模型验收

默认 `just ci` 不依赖任何外部 API Key 或网络。需要端到端验证真实模型的流式输出、会话持久化、工具审批与取消链路时，运行按需入口 `just real-model-smoke`：

- **`METIS_REAL_MODEL_PROVIDER`**（必填）：Provider 标识（如 `openai`、`anthropic`、`google`、`deepseek-official` 或自定义 OpenAI 兼容 Provider ID）；不会默认回退到 DeepSeek。
- **`METIS_REAL_MODEL_ID`**（必填）：模型 ID（如 `gpt-4o-mini`、`claude-3-5-haiku-latest`、`gemini-2.5-flash`、`deepseek-chat`）。
- **API Key**（必填）：显式提供 `METIS_REAL_MODEL_API_KEY`，或省略它以读取内置 Provider 对应的标准环境变量（`openai` → `OPENAI_API_KEY`、`anthropic` → `ANTHROPIC_API_KEY`、`google` → `GEMINI_API_KEY`、`deepseek-official` → `DEEPSEEK_API_KEY`）；也可设置 `METIS_REAL_MODEL_API_KEY_ENV` 指定自定义凭据环境变量名。
- **`METIS_REAL_MODEL_BASE_URL`**（内置 Provider 可选，自定义 OpenAI 兼容 Provider 必填）：网关地址。
- **`METIS_REAL_MODEL_API`**（`llm-pi-ai` 可选）：线协议类型，自定义 Provider 默认为 `openai-completions`。

常用命令示例：

```sh
# OpenAI
METIS_REAL_MODEL_PROVIDER=openai METIS_REAL_MODEL_ID=gpt-4o-mini OPENAI_API_KEY=... just real-model-smoke

# Anthropic
METIS_REAL_MODEL_PROVIDER=anthropic METIS_REAL_MODEL_ID=claude-3-5-haiku-latest ANTHROPIC_API_KEY=... just real-model-smoke

# Google Gemini
METIS_REAL_MODEL_PROVIDER=google METIS_REAL_MODEL_ID=gemini-2.5-flash GEMINI_API_KEY=... just real-model-smoke

# 自定义 OpenAI 兼容网关
METIS_REAL_MODEL_PROVIDER=my-gateway METIS_REAL_MODEL_ID=my-model \
  METIS_REAL_MODEL_BASE_URL=https://gateway.example.com/v1 \
  METIS_REAL_MODEL_API_KEY=... just real-model-smoke

# DeepSeek API Key
METIS_REAL_MODEL_PROVIDER=deepseek-official METIS_REAL_MODEL_ID=deepseek-chat DEEPSEEK_API_KEY=... just real-model-smoke
```

测试在独立临时 Host 中通过 `credentials/set` 与 `settings/update` 注入配置，不会把明文密钥写入 `cordis.patch.yml` 或日志；运行前会打印当前 `provider` 与 `model` 摘要。当必填环境变量缺失时，命令会输出缺失项与上述用法示例并安全跳过（退出码为 `0`）。
