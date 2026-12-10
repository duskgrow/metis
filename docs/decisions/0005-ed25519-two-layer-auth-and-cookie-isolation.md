# 0005. 两层自洽 Ed25519 设备鉴权与按节点 Cookie 隔离

- 状态：已接受
- 日期：2026-12-09

## 背景

Metis Hub 需要能够在不依赖外层网关（例如不开启 Cloudflare Access）的情况下安全暴露在公网，同时解决两项现实问题：

1. 底层主机运行时每次进程重启都会生成新的随机内存启动令牌，若客户端直接依赖静态令牌，每次重启机器都会导致桌面端、TUI 和手机端全部掉线；
2. 单域名路径路由下（`/nodes/<nodeId>/*`），多台主机如果都签发 `Path=/` 的会话 Cookie，会在同一浏览器或桌面端相互覆盖。

## 决策

以同一份 `authorized_devices.json`（Ed25519 公钥白名单，类比 SSH `authorized_keys`）建立两层自洽认证边界：

1. **Hub 外层门禁**：客户端用设备私钥签名绑定目标 `Host`、时间戳（±60 秒）与一次性 `nonce` 的登录请求，Hub 验签后签发 `HttpOnly; SameSite=Strict` 的 HMAC 会话 Cookie（`metis-hub-session`），并在每次请求校验时实时检查设备吊销状态。
2. **节点内层零分叉会话交换**：客户端向 `POST /metis/auth/exchange` 提交 Ed25519 签名请求，`@metis/agent-server` 验签并防重放后在进程内读取实时启动令牌，委托底层运行时原生接口签发浏览器或 API 会话 Cookie。
3. **反向代理 Cookie 隔离**：Hub 转发请求至上游前剥离 `metis-hub-session`，并在响应返回客户端前将上游 `Set-Cookie` 的 `Path` 重写为 `/nodes/<nodeId>/`。

## 影响

即使挂在裸反向代理之后，未配对设备也无法读取节点列表或任何静态资源；受管主机重启后所有客户端均可无感自动续签；单域名同时操作多台主机不会产生 Cookie 串扰。
