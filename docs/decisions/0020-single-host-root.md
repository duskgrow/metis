# 0020. 宿主数据放在单一根 `~/.metis`

- 状态：已接受（单一宿主根 `~/.metis` 与 `METIS_HOME` 约定继续生效；其中 `work/` 内部目录结构已由 [ADR 0024](0024-redesign-work-ledger.md) 修订为 `work/ledger.db` 与 `work/artifacts/`）
- 日期：2026-12-01

## 背景

Metis 在用户机器上写三类数据：账本（`@metis/work`）、workbench 会话运行目录（Rust 侧）、
用户级配置。它们原本落在两个不同的根：Rust 硬编码 `~/.metis/workbench-runs`，TypeScript
按 XDG 链算到 `~/.local/state/metis`，而 `~/.config/metis` 的分支已经写好但还没有调用者。

XDG Base Directory 与 dotdir home 都是通行做法。前者按生命周期拆分目录，服务发行版打包；
后者按产品聚合目录，服务「找到、备份、清空」三个动作。Metis 是跨三平台分发的单一产品，
发行版打包的收益用不上，而 `LOCALAPPDATA` 这类平台特判是纯成本。账本又属于权威数据，按
XDG 归到 `state`（可丢弃）本来就勉强。

真正不可接受的是混用：同一个产品在两套世界观下各写各的，找东西要在两个根之间来回。

## 决策

宿主上只有一个根，`~/.metis`，内部按语义分子目录：

```
~/.metis/
  config.toml        用户级配置，唯一手编的文件
  work/<projectKey>/ 账本：items、receipts、cycle、events
  runs/              workbench 会话运行目录
  cache/             可以随时删除的中间产物
```

- `METIS_HOME` 是唯一的整体覆盖入口；`METIS_STATE_HOME`、`XDG_STATE_HOME`、
  `METIS_CONFIG_HOME`、`XDG_CONFIG_HOME`、`LOCALAPPDATA` 不再参与定位。
- 账本目录由 `work/<projectKey>` 决定，`projectKey` 仍是 git common directory 的哈希，
  与根的位置无关，所以迁根只需移动 `work/` 子树。
- 运行态路径只来自用户级配置与环境变量。项目级配置不能把租约指向仓库，否则两个机器会
  争抢同一个文件。

## 后果

- 排查、备份、清理都只有一个入口；卸载是删掉 `~/.metis` 和可执行文件。
- 放弃 XDG 重定向。设了 `XDG_STATE_HOME` 的用户需要改用 `METIS_HOME`。
- 迁移是移动 `work/` 子树。`projectKey` 不依赖根的位置，卡片和回执原样认领。
- 新旧两个根并存期间，旧根不会被读取，也不会被自动删除。
