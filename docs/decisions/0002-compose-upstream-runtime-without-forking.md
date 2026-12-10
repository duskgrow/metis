# 0002. 以组合方式复用底层智能体运行时而非维护分叉

- 状态：已接受
- 日期：2026-12-09

## 背景

Metis 的核心价值在于跨主机、多终端（Desktop / TUI / Mobile）的产品体验与统一安全边界，而非从零重写底层模型调用、工具沙箱、会话日志持久化与审批引擎。DeepSeek Harness（DSH）已提供可扩展的 Cordis 插件体系、profile 启动入口与事件流，但它自身定位为单机运行时。如果直接 fork DSH 源码改造，每次上游更新都会带来沉重的合并成本。

## 决策

不 fork 上游运行时，而是将 DSH 作为固定版本的底层执行底座，通过三项硬边界完成解耦：

1. **版本单一事实源**：所有上游运行时包版本统一锁定在根目录 `pnpm-workspace.yaml` 的 `catalog:` 中；
2. **唯一适配层**：所有对上游启动入口与运行契约的引用收口在 `packages/dsh-adapter`，业务包与应用层不得直接散落依赖上游内部细节；
3. **组合叠加扩展**：Metis 自有能力以独立 Bundle（`@metis/agent-base`、`@metis/agent-server`、`@metis/ui-web-plugins`）叠加在应用自有 profile 之上，并由 `scripts/verify-dsh-contract.ts` 在每次 CI 中检查版本锁定与清单一致性。

## 影响

Metis 可以在保留独立产品架构与品牌叙事的同时，持续吸收上游运行时在模型适配、工具执行与沙箱隔离方面的演进；代价是必须严格维护 `packages/dsh-adapter` 契约门禁，并在升级上游时先跑完契约与真实冒烟测试。
