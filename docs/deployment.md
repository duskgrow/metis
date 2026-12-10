# 多机部署与接入指南

Metis Hub 默认仅监听本机回环地址（`127.0.0.1:4780`），本身提供完整的 Ed25519 设备鉴权与会话隔离。外网或跨网段访问通过可插拔的接入层完成，更换接入方式不需要修改 Metis 代码。

架构原则与安全边界见 [系统架构](architecture.md)。以下示例均假设对外入口域名为 `https://metis.example.com`，Metis Hub 监听 `127.0.0.1:4780`。

## 接入层通用要求

无论采用哪种接入方式，只需满足四项标准条件：

1. 对外提供 HTTPS（443）与 WSS；
2. 将所有路径转发到 Metis Hub 的 `http://127.0.0.1:4780`；
3. 透传原始 `Host` 请求头（Hub 登录签名与它绑定）以及 `Upgrade` / `Connection` 头以支持 WebSocket；
4. 不要剥离上游返回的 `Set-Cookie` 头或改写 `/nodes/<nodeId>/` 路径前缀。

## 配方 A：Cloudflare Tunnel（无公网 IP 家庭主机推荐）

适用于没有公网 IP、希望手机无需 VPN 直接访问家中多台主机的场景。

```yaml
tunnel: <your-tunnel-id>
credentials-file: /etc/cloudflared/<your-tunnel-id>.json

ingress:
  - hostname: metis.example.com
    service: http://127.0.0.1:4780
  - service: http_status:404
```

可选在 Cloudflare Zero Trust 叠加 Cloudflare Access（Passkey / 邮箱 OTP / Service Token）作为外层纵深防御；即使不启用 Cloudflare Access，Metis Hub 自身的 Ed25519 门禁依然阻断所有未认证访问。

## 配方 B：Caddy（公网服务器自动 HTTPS）

适用于拥有公网 IP 或云主机的场景，Caddy 自动签发并续期 TLS 证书，默认正确处理 WebSocket 与 `Host` 透传：

```caddyfile
metis.example.com {
    reverse_proxy 127.0.0.1:4780
}
```

## 配方 C：FRP / Rathole（内网穿透至自建公网中转）

1. 在家中常开主机运行 `frpc` / `rathole` 客户端，将本地 `127.0.0.1:4780` 映射到公网中转机的本机回环端口（例如 `127.0.0.1:14780`）；
2. 在公网中转机上使用 Caddy 或 Nginx 终结 HTTPS 并将流量反向代理到 `127.0.0.1:14780`。

若使用 Nginx，需要显式开启 HTTP/1.1 与 WebSocket 头转发：

```nginx
location / {
    proxy_pass http://127.0.0.1:14780;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
}
```

## 配方 D：纯局域网或 Tailscale

仅在家庭局域网或 Tailscale 私网内使用时，无需配置公网域名：

- **Tailscale Serve**：在运行 Hub 的主机执行 `tailscale serve https / http://127.0.0.1:4780`，直接获得私网 HTTPS 入口；
- **纯局域网**：启动 Hub 时指定 `METIS_HUB_HOST=<局域网 IP>`，并在客户端中填写对应内网地址。
