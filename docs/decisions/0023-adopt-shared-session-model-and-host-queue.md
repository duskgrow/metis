# 0023. 采用 Session 级共享模型选择与 Host 原生提示词队列

- 状态：已接受
- 日期：2026-12-06

## 背景

[ADR 0013](0013-bind-workbench-prompts-to-model-selection.md) 在 Host 侧增加了 Metis 专有的 `WorkbenchPromptService`（`workbench/prompt`），并在工作台客户端维护设备本地提示词队列与每条提示词的模型选择绑定。随着多设备接入与上游 `d-sh` 原生能力成熟，这套自研胶水层暴露出明显限制：

- 本地队列只存在于单台设备内存中，其他设备、Web 端或 CLI 无法看到、编辑或协同处理待执行提示词；客户端断开时排队内容也会失去 Host 侧连续性。
- `workbench/prompt` 强制要求 Session 空闲才能接收提交，屏蔽了 `d-sh` 原生的运行中排队（`queue`）与转向（`steer`）能力。
- 每次提交都在扩展中维护 `WeakMap` 绑定与 inbox/pre-step 钩子，既增加维护面，又与上游 Session 级模型选择语义分叉。

上游 `d-sh` 已经完整提供 Session 级模型选择（`session/selectModel` 与 `modelSelection` 投影）和 Host 托管队列（`session/prompt` 支持 `queue | steer` 与 `requestId` 去重、`session/updateQueue` 支持 `edit | remove | steer`、`session/observeState` 实时推送 `queue`）。优先复用上游 Harness 能力而非维护 Metis 专有胶水层，可以让多客户端与 Host 保持单一事实源。

## 决策

1. **退役 `WorkbenchPromptService` 与设备本地提示词队列。** 删除 Metis Host 的 `workbench/prompt` 接口，移除设备本地待发队列的权威状态，由 `d-sh` 原生接口统一承担：
   - 模型与 Effort 通过 `session/selectModel` 写入 Session 级共享状态，并通过 `modelSelection` 投影同步到所有客户端。
   - 提示词提交直接调用 `session/prompt`（`mode: "queue" | "steer"`），待执行条目的修改与移除调用 `session/updateQueue`，实时队列状态通过 `session/observeState` 订阅。
2. **确立五项轻量客户端多端护栏。** 在不侵入上游 Host 协议的前提下，工作台客户端通过以下护栏处理共享模型与多端并发：
   - **共享模型同步与切换提示**：模型选择由 `modelSelection` 投影驱动并与所有客户端共享；当 Session 正在运行或 Host 队列非空时切换模型，界面给出明确提示，说明新选择将作用于该 Session 后续步骤/轮次。
   - **并发编辑冲突保护**：开始编辑某条待执行队列项时记录编辑基线；若 `session/observeState` 推来远端改动则与基线比对并提醒冲突，不静默覆盖；若提交编辑返回 `session/queue-item-not-found`（条目已被执行或被他端移除），将当前编辑内容恢复到草稿区避免丢失。
   - **显式队列暂停态与停止语义**：在 `session/cancel`（保留 inbox，即 `keepInbox: true`）或 Host 崩溃恢复后，若出现 `active && !running && !queue.is_empty()`，界面显式呈现「队列已暂停」状态，并明确区分停止当前轮次与清空待执行队列，不隐式自动重放。
   - **安全的 `requestId` 纪律**：同一 `requestId` 仅用于尚未收到 Host 确认的传输层重试；当条目因 Host 优雅关闭被取消而需要用户重新发送时，必须生成新的 `requestId`，因为 `d-sh` 的 `hasPromptRequest` 会永久记录已写入日志的 `rpcId`。
   - **客户端来源标记**：客户端在提交时使用 `metis:<deviceId>:<uuid>` 前缀构造 `requestId`，在不修改服务端协议的情况下，通过 `rpcId` 区分本机与远端客户端提交的队列条目。

## 影响

正向：

- Host 成为提示词队列与 Session 模型选择的唯一事实源，多端接入可直接共享排队、转向与模型切换状态。
- 移除了 Metis 专有的 `workbench/prompt` RPC 和 inbox 钩子胶水层，降低随上游 `d-sh` 演进的维护与回归成本。
- 工作台原生支持运行中 `queue` 与 `steer`，并可在队列条目尚未被 Agent 领取前在线编辑或移除。

代价：

- 模型选择从单条提示词绑定变为 Session 级共享状态，并发操作同一 Session 的多端需要依赖界面提示与投影同步保持一致。
- 客户端需要维护编辑基线、暂停态识别与 `requestId` 重发生成规则，以覆盖并发修改与重启边界。
