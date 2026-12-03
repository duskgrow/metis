# 0021. 统一 `METIS_HOME`，接入共享 Host

- 状态：已接受
- 日期：2026-12-02

## 背景

ADR 0010 让本地工作台的每个界面使用独立的私有 Host，ADR 0020 又将这些运行目录归到
`METIS_HOME/runs/`。每次启动都更换 Host home，使多窗口不能共享会话、凭据与历史，也让桌面
无法接入已经常驻运行的 Host。

桌面需要两种同样简单的体验：已有 Host 时直接接入，没有 Host 时仍能一次启动并开始工作。
常驻服务与桌面私有 Host 的生命周期可以不同，但它们不能同时写同一个 Host home，也不能因
启动方式不同而形成两份用户数据。

## 决策

### 一个状态根，一个 Host home

`stateRoot = METIS_HOME`；未设置 `METIS_HOME` 时，状态根为 `~/.metis`。用户配置、Host 配置
与凭据、会话历史和账本都保存在这个根目录中：

```
~/.metis/                 或 METIS_HOME 指定的目录
  config.toml             用户级配置
  credentials.yaml        Host 凭据
  sessions/               按项目归档的会话历史
  host/                   唯一的 Host home（含 dsh 运行时状态）
    connection.json       当前 Host 的连接地址与认证入口
    storages/             持久 Host 存储（工作区元数据等）
    cache/                可随时清理的临时缓存
  host.lock               常驻 Host 与桌面私有 Host 共用的独占锁
  work/<projectKey>/      工作账本
```

不再创建 `runs/`，也不再按窗口或按启动分配 Host home。无论 Host 由系统服务、显式 CLI 还是
桌面启动，同一个 `METIS_HOME` 都使用 `METIS_HOME/host`。不同的 `METIS_HOME` 是彼此隔离的
开发、测试或生产实例，拥有各自的 Host、锁和数据，可以同时运行。

### 启动与接入互斥

Host 进程必须在启动 dsh 前获取 `METIS_HOME/host.lock`，并持有到退出。获锁后先删除残留的
`connection.json`，再启动 dsh；就绪后原子发布新的连接文件。正常停止时，Host 在仍持有锁的
情况下删除自己的连接文件，然后释放锁；进程异常退出时由操作系统释放锁。锁表示 Host 的
所有权，`connection.json` 只提供当前连接信息，残留文件不能证明 Host 仍在运行。

同一 OS 用户在规范化后的同一个 `METIS_HOME` 上只运行一个桌面实例。再次启动同一实例只在
现有桌面中新增窗口，所有窗口共享当前 Host；不同状态根使用独立的桌面进程，可以并存。

桌面启动时先读取 `METIS_HOME/host/connection.json` 并检查 `METIS_HOME/host.lock`，然后按
以下规则重复发现，直到认证接入成功或得到有界启动结果：

- 已有 Host 持有锁且连接信息可用时，桌面尝试接入该 Host，不启动新的 dsh。只有认证接入实际
  成功才算 attach；连接文件变化或接入失败时，重新读取连接文件与锁。
- 只有锁空闲时，桌面才启动一个由桌面拥有的私有 Host。Host 启动时获取同一把锁，以此串行化
  并发启动；如果私有 Host 未赢得锁，桌面重新发现并接入持锁者。
- 锁已被持有但连接信息尚未就绪时，桌面进行有界等待，不启动第二个 Host。等待期间锁变为
  空闲时，重新进入私有 Host 回退；超时则报告启动错误。

桌面不安装或启动系统服务。常驻 Host 服务由 systemd、launchd、Windows 登录任务或显式 CLI
管理；显式 CLI 与系统服务同样遵守唯一 Host home 和独占锁。

### 关闭语义

关闭非最后一个窗口只结束该窗口的客户端传输，不停止共享 Host。关闭最后一个窗口即退出
桌面，适用以下桌面退出规则。

桌面正常退出或崩溃时，由它启动的私有 Host 及其本地智能体必须停止；Rust 监督层负责回收
异常退出后的进程树。再次启动时，如果锁仍空闲，可以创建新的私有 Host，但继续使用同一个
状态根中的配置、凭据、历史与 Host 存储。

桌面接入已有 Host 时，退出桌面只断开客户端，不停止该 Host。常驻 Host 的生命周期独立于
桌面，只能由它的服务管理器或显式 CLI 管理。

### 分阶段交付

1. **Phase 1：attach + private fallback。** 统一状态根与 Host home，落地共享独占锁、桌面
   单实例多窗口、已有 Host 接入、私有 Host 回退及上述关闭语义。显式 CLI 启动的常驻 Host
   使用同一约定，但不提供系统服务安装。
2. **Phase 2：service install。** 提供以桌面同一 OS 用户运行的 systemd 用户服务、launchd
   用户代理和 Windows 登录任务。Metis 提供服务定义与安装入口，运行状态由原生服务管理器
   持有；桌面只接入服务，不承担服务的启动或停止。
3. **Phase 3：remote。** 将相同的 Host 身份、认证与接入模型扩展到远程主机，完成多主机
   操作和跨设备接续。

## 与既有决策的关系

本决策取代 ADR 0010 中“每个界面使用私有 Host、每次打开工作台创建独立运行时”的安排；
扩展 Harness 作为唯一主机运行时、公开插件边界和两种发布包的决定不变。ADR 0011 的 profile
装配、认证和 Rust 监督边界也不变。

ADR 0020 的单一 `METIS_HOME` 与账本映射继续有效，可清理缓存归位于 `METIS_HOME/host/cache/`，
持久 Host 存储位于 `METIS_HOME/host/storages/`，`runs/` 被移除并替换为稳定的 `METIS_HOME/host`。

## 影响

- 多窗口和多次桌面启动可以共享同一 Host 身份与持久状态；常驻 Host 与桌面私有 Host 不再
  产生分裂的数据目录。
- 接入还是启动由同一状态根下的连接文件与独占锁决定，服务与桌面私有 Host 不会并发写入
  同一 Host home。
- 备份、迁移和清理仍以整个 `METIS_HOME` 为单位。需要隔离实例时，必须设置不同的
  `METIS_HOME`，而不是为单次运行选择另一个 Host home。
