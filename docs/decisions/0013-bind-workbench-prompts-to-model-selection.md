# 0013. 在 Host 领取提示词时绑定模型选择

- 状态：已取代（见 [ADR 0023](0023-adopt-shared-session-model-and-host-queue.md)）
- 日期：2026-11-27

## 背景

模型目录由 Harness 提供。其模型选择接口修改 Session 的选择，提示词接口则将消息提交给 Agent inbox。在客户端先选择再发送时，两次调用之间其他操作可能改变 Session 的路由，导致提示词由另一模型处理。

## 决策

增设仅供 Host 所有者调用的 Workbench 文本提示词接口，使用 dsh 的 Session 控制器完成接收和请求去重。Metis 扩展在同一次提交中校验模型与 Effort，并以请求标识关联选项。Agent 领取对应消息时，扩展通过公开的 inbox 事件设置路由，在步骤开始前核验实际选择。无法核验时停止当前轮次。

## 影响

Workbench 的本地队列在收到 Host 接收回执后移除条目。路由绑定随活动 Agent 存续，恢复时缺少绑定的旧消息会被阻止执行。后续支持跨设备提交与自动重连时，需要一并验收丢失回执和运行时恢复。

实现和回归测试见 [Host 提示词接口](../../packages/metis-host/src/prompt.ts)与 [Host 测试](../../packages/metis-host/test/host.test.js)。
