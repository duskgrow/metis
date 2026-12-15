# 0010. 节点生命周期分类与统一发现

- 状态：已接受
- 日期：2026-12-15

## 背景

同一台主机上可能并存三种节点：systemd 用户服务托管的常驻节点、Desktop 内嵌的私有节点（[ADR 0007](./0007-distribution-and-isolated-bootstrapping.md)）、以及 SSH 临时自举的临时节点。SSH 自举前需要判断"远程是否已有可用节点"，若探测依赖固定端口（如 4790），部署换端口即失效；同时节点状态目录若散落在 `~` 下（如 `~/.metis-ssh/`、`~/.cache/`），既破坏 [ADR 0006](./0006-single-state-root-metis-home.md) 的单根约定，也增加清理负担。

## 决策

### 1. 节点分三类，状态统一收纳在 `~/.metis` 单根下

| 种类 | 生命周期 | 状态目录 |
|---|---|---|
| `persistent` | systemd 用户服务常驻 | `~/.metis/host/`（现状） |
| `private` | 跟随 Desktop 进程 | Desktop 自身的 `METIS_HOME/host/` |
| `ephemeral` | 跟随 SSH 会话，Desktop 关闭即退出 | `~/.metis/nodes/ssh-<deviceId>/` |

SSH 自举的运行时缓存统一为 `~/.metis/runtime/<version>/`，只读共享，不使用 `~/.cache`。

### 2. presence 文件：发现与判定不依赖端口

每个节点在 listen 成功后向 `<METIS_HOME>/host/server.json` 原子写入运行信息，优雅退出时删除：

```json
{
  "nodeId": "...",
  "pid": 1234,
  "port": 4790,
  "kind": "persistent | private | ephemeral",
  "ownerDeviceId": null,
  "hubUrl": null,
  "version": "0.1.0",
  "startedAt": "..."
}
```

`kind` 由启动方显式传入，节点不自猜身份；`ownerDeviceId` 仅 `private` 与 `ephemeral` 填写。

### 3. SSH 自举探测规则

| 探测发现（按顺序） | 处置 |
|---|---|
| `~/.metis/host/server.json` 且 `kind=persistent`、pid 存活、探活成功 | 检查本 Desktop 公钥是否已授权 → 授权则直连复用；未授权则自举 |
| `~/.metis/nodes/ssh-<本机 deviceId>/host/server.json` 且存活 | 恢复连接（同 Desktop 多窗口去重 / 异常退出残留恢复） |
| `kind=private` 或 `ownerDeviceId` 非本机 | 跳过（他人独占），自举自己的 `ephemeral` |
| 文件缺失 / pid 已死 / 探活失败 | 自举 `ephemeral` |

### 4. SSH 临时节点 v1 形态

- Desktop 持有 SSH 连接：远程存在已授权的 `persistent` 节点则经 `ssh -L` 本地端口转发直连；否则推送发行 tarball 自举 `ephemeral` 节点（状态目录见上）。
- 数据面走 SSH 本地转发，`client-core` 直连本地转发端口，与直连内置本地节点完全同构；不注册 Hub（SSH 为桌面端能力，多 Desktop 各自独立）。将来若接入 Hub，由 [ADR 0009](./0009-outbound-tunnel-as-sole-hub-node-transport.md) 的隧道自然覆盖其跨 NAT 传输。
- 生命周期跟随 SSH 会话：会话断开即 lifeline 消失，节点自退；残留 presence 文件由 pid 校验兜底。

## 影响

- 单根目录、单一发现机制（presence 文件）取代端口约定，部署换端口不再影响探测；三类节点互不误连。
- `Metis Server` launcher 增加 presence 文件写入/删除与 `kind` 参数；Desktop 增加 SSH 自举与探测流程；`docs/deployment.md` 增加 SSH 接入章节。
- 边界：探测仅覆盖默认 `~/.metis` 与其下 `nodes/`，自定义 `METIS_HOME` 的部署不在探测范围（文档化）。
