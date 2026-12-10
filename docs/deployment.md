# 多机部署与接入指南

Metis 无头服务端以**单一自包含便携包**（`metis-host-<os>-<arch>.tar.gz`）交付，内含匹配版本的 Node.js、裁剪后的运行时依赖以及统一入口 `bin/metis`，不需要在受管主机上额外安装全局 Node、pnpm、源码或外部 runtime 目录。所有运行态数据严格隔离在 `METIS_HOME`（默认 `~/.metis`）内，不触碰宿主 `~/.dsh`。

架构原则与三段链路安全模型见 [系统架构](architecture.md)。

## 1. 构建与使用自包含无头包

在目标架构主机上构建便携包：

```bash
pnpm run build
pnpm run package:host   # 产出 dist/release/metis-host-<os>-<arch>.tar.gz
```

解包后只有一个命令入口 `bin/metis`：

```bash
# 导入客户端（Desktop / 手机）的 Ed25519 公钥
bin/metis pair --device-id desktop-win --label "Windows Desktop" --pubkey win.pub

# 启动多主机网关（默认 127.0.0.1:4780）
bin/metis hub --node-secret "<cluster-token>"

# 启动受管主机节点并注册到 Hub（默认 127.0.0.1:4790）
bin/metis server --hub-url http://127.0.0.1:4780 --hub-token "<cluster-token>" --trusted-host metis.example.com
```

在 NixOS 等声明式系统上，推荐将服务交由系统配置（例如 `systemd.user.services`）声明式管理，`ExecStart` 直接指向发行包内的 `bin/metis hub` 与 `bin/metis server`，与开发源码目录完全隔离。

## 2. 外网接入层通用要求

Metis Hub 默认仅监听本机回环地址（`127.0.0.1:4780`），本身提供完整的 Ed25519 设备鉴权与会话隔离。以下接入示例均假设对外入口域名为 `https://metis.example.com`，Metis Hub 监听 `127.0.0.1:4780`。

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
