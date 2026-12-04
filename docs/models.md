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
