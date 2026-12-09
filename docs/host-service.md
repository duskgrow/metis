# Linux 用户服务

`metis service` 通过 `systemd --user` 管理当前 Linux 用户的常驻 Host。用户无需启动桌面即可让 Host 接受认证客户端连接，也无需使用 root 管理这个服务。共享 Host home 和桌面接入的总体边界见 [Metis 架构](architecture.md)；本文说明 Linux 服务的操作、状态和人工验收方法。

## 安装与操作

服务管理命令如下：

```sh
metis service install
metis service status
metis service start
metis service stop
metis service restart
metis service upgrade <SOURCE> [--detach] [--drain] [--drain-timeout <SEC>] [--force]
metis service rollback [--detach] [--force]
metis service uninstall
```

状态根默认为 `~/.metis`，也可以由 `METIS_HOME` 或 `--home <PATH>` 指定。`--home` 位于子命令之前，例如 `metis service --home <PATH> install`。安装和状态查询使用所选状态根；生命周期命令始终管理当前用户唯一的 `metis.service`，不会按状态根创建多个 unit。

### install

`install` 创建并规范化 `METIS_HOME`，然后写入 `${XDG_CONFIG_HOME}/systemd/user/metis.service`；未设置绝对 `XDG_CONFIG_HOME` 时，路径为 `~/.config/systemd/user/metis.service`。unit 中的 `ExecStart` 使用当前 `metis` 可执行文件的绝对路径并附加 `host` 子命令，`Environment=METIS_HOME=...` 使用规范化后的状态根。

unit 只包含运行路径和服务策略，不写入认证地址、令牌或其他凭据。Host 的认证连接信息发布在 `METIS_HOME/host/connection.json`，该文件在 Unix 上的权限为 `0600`，不要把它复制到终端、日志或问题报告中。

写入 unit 后，`install` 执行 `systemctl --user daemon-reload` 和 `systemctl --user enable metis.service`。它只启用登录启动，不会隐式启动服务；需要立即运行时，继续执行 `metis service start`。

### start、stop、restart 与 uninstall

- `start` 和 `restart` 调用对应的 `systemctl --user` 操作，并轮询认证探针等待 `host.ready=true` 且 `host.mode=service`（`restart` 同时确认 `(pid, instance)` 已切换）；超时返回诊断错误。
- `stop` 调用 `systemctl --user stop metis.service`。
- `uninstall` 执行 `systemctl --user disable --now metis.service`，删除这个 unit 文件并重新加载用户服务管理器。
- `stop`、`restart` 和 `uninstall` 只操作 `metis.service`，不会调用 `metis host stop`，也不会停止同一状态根下由桌面拥有的 private Host。
- `uninstall` 不删除 `METIS_HOME`，其中的配置、凭据、会话与历史等 durable 数据都会保留。

服务的标准输出和标准错误都进入 journald。可使用 `journalctl --user-unit=metis.service` 查看日志，使用 `systemctl --user status metis.service` 查看服务管理器持有的进程状态。

## 登录、桌面与 Host 所有权

unit 的启用目标是 `default.target`，因此用户服务管理器会在登录后按启用状态启动它。`install` 不配置 lingering：登录自启不表示注销后仍继续运行。注销时是否保留用户服务取决于系统的用户会话与 lingering 配置；需要注销后继续运行时，应单独配置并验收 lingering。

桌面发现 service Host 后，只通过认证连接 attach，不安装、启动、停止或重启这个 unit。关闭桌面只断开客户端，不停止 service Host。没有 Host 持锁时，桌面可以启动自己的 private Host；这个私有运行时与 service unit 的生命周期彼此独立。

同一个 `METIS_HOME` 的 service 和 private Host 共用 `host.lock`，先到先得：

- service 已持锁时，桌面接入现有 Host。
- service 停止并释放锁后，桌面可以用 private Host 接管同一个 Host home 和 durable 数据。
- private Host 持锁时，service 不删除其连接信息，也不抢占所有权。unit 内的 `metis host` 遇到锁冲突会以退出码 `75` 结束，systemd 不会因这个退出码自动重启。
- private Host 退出后，service 不会因先前的锁冲突而自动抢回；需要显式执行 `metis service start` 或 `metis service restart`。

其他异常退出由 `Restart=on-failure` 处理，systemd 在等待 5 秒后重新启动 Host。启动限速为 60 秒内最多 5 次；达到限制后，systemd 停止继续重启并将 unit 留在失败状态。锁冲突的退出码 `75` 被排除在自动重启之外。

## 安全边界

常驻服务以当前普通用户的 `systemd --user` 身份运行，适用与私有 Host 相同的本地安全边界（仅回环监听、强制认证、敏感状态文件 `0600` 与 fail-closed 权限检查、日志脱敏和项目目录边界），详见 [Metis 架构](architecture.md#本地安全边界)。

服务方式需要额外注意两点：

- unit 只保存可执行路径和规范化 `METIS_HOME`，不包含任何认证 URL 或令牌；journald 日志同样对认证信息、Cookie 和 API Key 脱敏。
- 常驻服务不构成沙箱：无桌面期间由该服务启动的智能体与工具进程仍以当前 OS 用户权限运行，且桌面不会代为停止服务——停止或重启只能由当前用户通过 `metis service stop` / `restart` 或 `metis host stop` 执行。

## 状态判读

`metis service status` 分别报告服务管理器、Host 与最近一次升级的观察结果：

```text
unit.active=active
unit.enabled=enabled
unit.execStart={ path=/home/user/.metis/releases/.../bin/metis ; ... }
host.discovery=found
host.ready=true
host.mode=service
host.version=0.1.0
host.buildId=a1b2c3d4e5f6
host.pid=12345
host.startedAt=2026-12-09T05:00:00Z
```

- `unit.active`、`unit.enabled` 和 `unit.execStart` 来自 `systemctl --user` 查询，反映 unit 的活动状态、启用状态与当前 `ExecStart`。
- `host.discovery` 为 `not-found`、`found` 或 `invalid`，表示是否发现可用的连接元数据。
- `host.ready=true` 表示认证客户端已经连接成功，并且连接元数据与 Host 锁在复查时仍然匹配。仅仅存在 `connection.json` 或 unit 为 active 都不代表 Host ready。
- `host.mode` 为 `service`、`private` 或 `none`，表示当前发现的 Host 所有权模式。Host 处于 ready 时同时输出 `host.version`、`host.buildId`、`host.pid` 和 `host.startedAt`；未 ready 时可能另有 `host.detail`，给出不包含认证参数的简短诊断。
- 若存在 `METIS_HOME/host/last-upgrade.json`，还会输出 `upgrade.id`、`upgrade.status`、`upgrade.startedAt` 等最近一次升级或回滚摘要。

这些字段不是原子快照。启动、停止、重启和 service/private 交接期间，状态可能在查询之间或输出之后变化；例如 unit 已 active 但 Host 尚未 ready，或 unit 不活跃而 private Host 已 ready。遇到瞬时状态时应重新查询，并结合 `systemctl --user status` 与 journald 证据判断。

## 版本化升级与回滚

`metis service upgrade <SOURCE>` 支持从打包产物（`.tar.gz` / `.tgz`）或已解压的发布目录执行原子版本化部署、账本热备、会话无缝恢复和失败自动回滚：

```sh
metis service upgrade ./metis-headless-0.2.0-x86_64-unknown-linux-musl.tar.gz
metis service upgrade ./metis-headless-0.2.0.tar.gz --drain --drain-timeout 60
metis service upgrade ./metis-headless-0.2.0.tar.gz --detach
metis service rollback
```

- **校验与暂存**：先通过 `tar -tzf` / `tar -tvzf` 校验归档（拒绝绝对路径、`..` 穿越、越界符号链接及特殊文件类型），解压并验证 `bin/metis`、`bin/node` 与 `lib/metis-host/(lib/)host.js` 后原子提交到 `METIS_HOME/releases/<release-id>/`，`ExecStart` 直接指向目标版本的绝对二进制路径。
- **并发互斥与状态文件**：`METIS_HOME/host/` 下的 `upgrade.lock`、`deployment.json` 与 `last-upgrade.json` 均以 `0600` 权限管理。首次从非版本化 unit 升级时，会自动记录原有 `ExecStart` 作为 `previous` 以支持回滚。
- **活跃会话处理与 `--drain`**：默认情况下，升级前会调用运行中 Host 的 `metis/prepareRestart` 持久化当前活跃会话与排队提示，新 Host 启动后自动恢复继续执行。传入 `--drain` 时会轮询 `metis/hostActivity` 等待 Host 变为空闲（默认超时 60 秒）；超时且未传 `--force` 时中止升级并输出当前活跃工作摘要。
- **WAL 安全账本热备**：若存在 `METIS_HOME/work/ledger.db`，在重启前通过 `node:sqlite` 执行 `PRAGMA busy_timeout = 5000; VACUUM INTO ?` 生成独立热备到 `METIS_HOME/work/backups/ledger-<ts>.db`（权限 `0600`），仅保留最新 10 份。
- **后台独立执行（`--detach`）**：同步完成校验和暂存并写入 `running` 状态后，通过 `systemd-run --user --unit=metis-upgrade-<id> --service-type=oneshot --no-block` 在独立 cgroup 中执行切换，因此即使在活跃智能体会话内部触发也能在 `metis.service` 重启期间继续完成。可通过 `metis service status` 与 `journalctl --user-unit=metis-upgrade-<id>` 查看进度。
- **健康检查与自动回滚**：切换 unit 并重启后等待新 Host 达到 `ready` 且匹配新的 `(pid, instance)` 及 `release.json` 中的 `buildId`。若超时或启动失败，自动恢复旧 unit、重启并等待旧 Host 恢复 ready，同时将 `last-upgrade.json` 标记为 `rolled_back`。成功后保留 `current`、`previous` 及最新 3 个版本目录。
- **手动回滚**：`metis service rollback [--detach] [--force]` 切换回 `deployment.json` 记录的 `previous` 版本。桌面不会代为调用服务升级或回滚；Host attach 的 protocol 与 release 兼容规则以及 private Host 处理方式见 [Metis 架构](architecture.md)。

### 人工升级

若从源码或非打包路径直接替换当前可执行文件，也可依次执行 `metis service install` 与 `metis service restart` 更新 `ExecStart` 并重启 service Host。

## 远程桌面接入（SSH）

在另一台设备上可通过 OpenSSH 本地端口转发将工作台直接接入远端常驻 Host，无需暴露非回环端口：

```sh
metis --remote <TARGET> [--remote-home <PATH>] [--project <PATH>]
```

- `--remote <TARGET>`：OpenSSH 目标主机（如 `dev@linux` 或 `~/.ssh/config` 别名）。工作台探测远端 `<remote-home>/host/connection.json` 并通过 `ssh -N -L` 建立回环转发；关闭窗口仅退出本地转发进程，不影响远端 Host。
- `--remote-home <PATH>`：可选，指定远端 `METIS_HOME`（默认 `$HOME/.metis`）。
- `--project <PATH>`：可选，冷启动时在远端 Host 直接打开指定绝对 POSIX 目录。省略时工作台直接连入远端目录与工作账本，并按目标主机隔离的本地恢复文件自动恢复上次会话，或在侧边栏中打开远端项目。

### Windows 客户端平滑更新

Windows 允许重命名仍在运行的 `.exe`，因此可直接通过 `scripts/update-metis-windows.ps1` 执行 Rename-Aside 平滑替换，无需先关闭正在运行的窗口：

```powershell
.\scripts\update-metis-windows.ps1 -SourcePath .\metis-x86_64-pc-windows-msvc.zip
.\scripts\update-metis-windows.ps1 -SourcePath .\metis.exe -TargetExe "$env:LOCALAPPDATA\Metis\bin\metis.exe"
```

脚本会在目标同目录暂存新二进制，将旧 `metis.exe` 重命名为 `metis.exe.old.<PID>` 后切入新文件，并在切入失败时自动回滚；支持传入 `-DryRun` 预演步骤。若旧进程仍占用 `.old` 备份，重启 Metis 切换到新版本后，新进程会在启动时自动清理同目录下的残留 `metis.exe.old*` 文件。

## Ubuntu 24.04 人工验收

以下步骤用于在干净 Ubuntu 24.04 上人工验收，不表示这些步骤已经执行。全程使用同一个普通用户，不使用 `sudo`，并预装系统 Git。将完整 Metis 运行包放在当前用户可写的位置；下面的 `METIS` 示例指向包内的 `bin/metis`：

```sh
export METIS="$HOME/metis/bin/metis"
export METIS_HOME="$HOME/.metis"
export XDG_CONFIG_HOME="$HOME/.config"
export UNIT="$XDG_CONFIG_HOME/systemd/user/metis.service"
test -x "$METIS"
systemctl --user show-environment >/dev/null
```

### 1. 安装、启动并在无桌面时确认 ready

先不要启动 Metis 桌面。执行：

```sh
"$METIS" service install
systemctl --user is-enabled metis.service
systemctl --user is-active metis.service
systemctl --user cat metis.service
```

预期 unit 为 enabled 但尚未 active，`is-active` 返回非零是安装未隐式启动的证据。检查 unit 中的可执行文件为绝对路径、`METIS_HOME` 为规范化路径，并确认没有认证地址或令牌。

启动并收集状态、权限和日志证据：

```sh
"$METIS" service start
systemctl --user status metis.service --no-pager
"$METIS" service status
stat -c '%a %U:%G %n' "$METIS_HOME/host/connection.json"
journalctl --user-unit=metis.service -n 50 --no-pager
```

等待启动完成后，预期 `unit.active=active`、`unit.enabled=enabled`、`host.discovery=found`、`host.ready=true`、`host.mode=service`。`connection.json` 的权限应为 `600`，所有者为当前用户。此时尚未启动桌面，ready 结果证明 service Host 可以独立提供认证接入。

### 2. 注销后重新登录

记录 `loginctl show-user "$USER" --property=Linger`，然后正常注销并重新登录为同一用户。重新登录后执行：

```sh
systemctl --user status metis.service --no-pager
"$METIS" service status
```

等待登录启动完成后，预期 enabled unit 再次 active，Host 为 `service` 且 ready。若 `Linger=no` 且注销的是最后一个用户会话，服务可以在注销期间停止；验收目标是重新登录后的自动启动，而不是把注销期间持续运行归因于 `install`。

### 3. 客户端 attach 与桌面退出

在 service Host ready 时记录主进程：

```sh
service_pid_before="$(systemctl --user show metis.service --property=MainPID --value)"
```

从同一用户、同一 `METIS_HOME` 启动 Metis 桌面，打开一个项目并确认客户端能够正常工作。然后执行：

```sh
service_pid_after="$(systemctl --user show metis.service --property=MainPID --value)"
test "$service_pid_after" = "$service_pid_before"
"$METIS" service status
```

预期 MainPID 不变，`host.mode=service` 且 ready，说明桌面接入现有 Host 而没有另起 service。关闭桌面后再次运行上述状态命令，预期 MainPID 仍不变、unit 仍 active、Host 仍 ready。

### 4. 显式 restart 与异常退出恢复

先记录 MainPID，执行 `"$METIS" service restart`，等待 ready 后确认 MainPID 已更换且 `host.mode=service`。然后对 unit 主进程制造一次异常退出：

```sh
old_pid="$(systemctl --user show metis.service --property=MainPID --value)"
old_restarts="$(systemctl --user show metis.service --property=NRestarts --value)"
kill -KILL "$old_pid"
sleep 6
systemctl --user status metis.service --no-pager
new_pid="$(systemctl --user show metis.service --property=MainPID --value)"
new_restarts="$(systemctl --user show metis.service --property=NRestarts --value)"
printf 'MainPID: %s -> %s; NRestarts: %s -> %s\n' "$old_pid" "$new_pid" "$old_restarts" "$new_restarts"
test "$new_pid" != "$old_pid"
test "$new_restarts" -gt "$old_restarts"
"$METIS" service status
stat -c '%a %U:%G %n' "$METIS_HOME/host/connection.json"
```

等待 Host 就绪后，预期出现新的 MainPID，`NRestarts` 增加，Host 恢复为 ready 的 `service`，新连接文件权限仍为 `600`。`systemctl --user status` 和 journald 应能解释上一次失败及本次重启。

### 5. private 接管与锁冲突不形成重启循环

先停止 service，再启动桌面，让桌面在锁空闲时创建 private Host：

```sh
"$METIS" service stop
```

启动桌面并确认项目可用后执行：

```sh
"$METIS" service status
restarts_before="$(systemctl --user show metis.service --property=NRestarts --value)"
```

预期 unit 不活跃，但 `host.discovery=found`、`host.ready=true`、`host.mode=private`。保持桌面运行，尝试启动 service：

```sh
"$METIS" service start
sleep 12
systemctl --user status metis.service --no-pager
systemctl --user show metis.service --property=ActiveState --property=SubState --property=Result --property=ExecMainStatus --property=NRestarts
restarts_after="$(systemctl --user show metis.service --property=NRestarts --value)"
test "$restarts_after" = "$restarts_before"
"$METIS" service status
```

`metis service start` 可能报告 `systemctl` 操作失败。关键证据是 unit 主进程状态记录退出码 `75`，等待超过一个重启间隔后 `NRestarts` 仍不增加，同时 Host 仍是 ready 的 `private`，桌面继续可用。

此时执行 `"$METIS" service stop`，再次确认 private Host 仍 ready，以证明 service 的 stop 不会停止桌面私有 Host。随后关闭桌面，等待 private Host 退出；`metis service status` 应变为未发现 ready Host，service 不应自动抢回。最后显式执行 `"$METIS" service start`，确认 service 能重新获锁并恢复 ready。

### 6. stop、uninstall 与 durable 数据保留

在 service 已恢复 ready 后，放置一个仅用于本次干净环境验收的 durable 标记，然后停止并卸载：

```sh
printf 'preserve\n' > "$METIS_HOME/acceptance-durable-marker"
"$METIS" service stop
systemctl --user status metis.service --no-pager
"$METIS" service status
test ! -e "$METIS_HOME/host/connection.json"
test -f "$METIS_HOME/acceptance-durable-marker"
"$METIS" service uninstall
test ! -e "$UNIT"
test -d "$METIS_HOME/host"
test -f "$METIS_HOME/acceptance-durable-marker"
systemctl --user status metis.service --no-pager
```

停止后预期 unit 不活跃、连接文件已移除、durable 标记仍在。卸载后预期 unit 文件不存在，最后的 `systemctl --user status` 报告找不到 unit 并返回非零；`METIS_HOME`、Host home 和 durable 标记仍然保留。
