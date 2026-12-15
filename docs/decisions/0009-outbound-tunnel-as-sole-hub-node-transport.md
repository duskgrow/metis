# 0009. 以出站 WebSocket 反向隧道作为 Hub 与节点间的唯一传输

- 状态：已接受
- 日期：2026-12-15

## 背景

Hub 是网格中唯一暴露公网的入口（[ADR 0003](./0003-hub-spoke-single-domain-path-routing.md)），受管节点则可能藏在任意 NAT 之后。现有数据面由 Hub 按节点心跳上报的 `upstreamUrl` **回拨**节点（`apps/hub/src/proxy.ts`），节点与 Hub 不同网段时必然断裂；此前只能依赖配方 C（FRP/Rathole）等用户自建旁路，与"零配置多机"的产品承诺相悖。[product-scope](../product-scope.md) M5 已预留"出站 WSS 反向隧道"，本决策将其提前，并进一步收敛为**唯一**传输。

## 决策

### 1. 隧道为唯一传输，Hub 永不回拨

- 节点启动后向 `wss://<hub>/metis/tunnel` 发起出站 WebSocket 升级，携带节点鉴权与注册信息；连接常驻，断线后指数退避重连，重复连接由 Hub 顶替旧连接。
- Hub 维护 `nodeId → 活隧道` 映射：握手成功即节点在线，连接关闭（叠加短暂宽限）即节点离线，取代基于轮询心跳的在线判定。
- 所有 Hub → 节点流量（HTTP 请求与 WebSocket 升级）一律经隧道多路复用转发；Hub 不再对外发起任何到节点的连接。
- 删除 `upstreamUrl` 字段与回拨代理的拨号分支，`validateUpstreamUrl` 等 SSRF 守卫随之移除——Hub 不再对外拨号，攻击面随代码净减收敛。

### 2. 多路复用选型：现成 yamux，不自研帧协议

- 流多路复用采用 `@libp2p/yamux`（v8，活跃维护、经 libp2p 生态长期检验），WebSocket 与字节流之间用 `it-ws` 适配。
- 曾考虑 Node 内置 HTTP/2 出站连接（零新增依赖），但传统 nginx 等上游 HTTP/2 代理支持参差，而 WSS 升级已由 [deployment](../deployment.md) 的接入层四项条件强制保证；选 WSS 换取对任意 ingress 的普适性。

### 3. 数据面约定

- 每个客户端请求在隧道上开一条 yamux 流：Hub 侧编码原始请求（沿用现有 Cookie 过滤与路径 Scope 逻辑，见 [ADR 0005](./0005-ed25519-two-layer-auth-and-cookie-isolation.md)），节点侧解码后转发到本地 webServer。
- 客户端 WebSocket 升级映射为流内 upgrade 请求，嵌套 WS 与普通 HTTP 共用同一套流转发，不区分处理。
- 空闲保活使用 WS ping/pong，周期小于常见代理空闲超时（如 Cloudflare 100s）。

## 影响

- 正面："只暴露 Hub 一个公网节点"在任何 NAT 拓扑下成立，节点零网络配置；每节点常驻成本仅为一条空闲 WSS 连接；Hub 移除全部出站拨号代码与 SSRF 守卫，攻击面收敛。
- 代价：Hub 与 agent-server 各需实现隧道端点与多路复用转发；现有基于 `upstreamUrl` 回拨的 hub/server 测试需迁移为隧道模型；`docs/deployment.md` 中配方 C（FRP/Rathole）从必要降级为可选兜底，文档随之更新。
