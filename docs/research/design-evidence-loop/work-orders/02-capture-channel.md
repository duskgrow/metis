# 工单 02 · PR-2：原生采集通道

> 依赖：PR-1 合入。
> 目标：让「看到某个具体状态」变成一条命令，并且可复现。
> 类型：dev-only 工具。**不改变产品行为、不新增公开 API。**

## 1. 硬约束（先看，违反会返工）

1. **不要新建 `examples/ui_probe.rs`。** UI 在 bin crate（`crates/metis/src/workbench/`）的私有模块里，example 是独立 crate，拿不到 `pub(super)` / `pub(crate)`。
2. 用**隐藏子命令** `__design-probe`，沿用 `main.rs` 里 `__dsh-watchdog` 的模式：`#[command(hide = true)]`。
3. 用 **feature gate**：`design-probe`，默认关闭；关闭时产物二进制与现在完全一致。
4. 不改 `Workbench` 的公开行为；需要暴露给 probe 的构造器，用 `pub(crate)`，不要 `pub`。
5. Windows 上**明确失败**（退出码 2 + 提示 WSL2 / CI artifact），不要用 `PrintWindow` 之类的假截图。

## 2. 步骤

### 2.1 抽出可复用的预览状态

现在 `open_preview(cx, WorkbenchProjection)` 与 `preview()` / `pending_preview()` / `queued_preview()` / `host_filter_projection()` 在测试里。做法：

- 新建 `crates/metis/src/workbench/preview.rs`；
- 把 fixture 构造与 `open_preview` 移进去，签名不变；
- 模块 gates：`#[cfg(any(test, feature = "design-probe"))]`；
- 测试改为 `use super::preview::*`，**断言一行都不许改**；
- 若 fixture 依赖 `#[cfg(test)]` 的 helper，一起搬，保持行为。

验收这一小步：`cargo nextest run -p metis workbench_` 仍全绿，且 diff 只包含移动与 use 调整。

### 2.2 隐藏子命令

`crates/metis/Cargo.toml`：

```toml
[features]
design-probe = ["gpui-kit/test-support"]
```

> `elements()` / `TestQueryExt` 需要 `gpui-kit/test-support`。把它挂在 feature 上，默认不编译。
> 如果确认 `elements()` 只能在 `TestAppContext` 里用，退回：按 surface 的已知 ID 列表逐个 `find` 导出 role/label/bounds。**不要为了使它能用而改产品 API。**

`src/design_probe.rs`：

```rust
#[derive(clap::Args)]
pub struct DesignProbeArgs {
    #[arg(long)] pub state: String,      // pending | decided | stale | offline | ...
    #[arg(long, default_value = "1440x900")] pub size: String,
    #[arg(long, default_value = "dark")] pub theme: String,
    #[arg(long, default_value = "1.0")] pub scale: f32,
    #[arg(long)] pub out: PathBuf,
    #[arg(long)] pub emit_json: bool,
}
```

行为：

1. 解析 size，`open_window` 用显式 `WindowBounds`，`show: false`、`focus: false`；
2. 选 fixture，构造 `Workbench`（走 `preview.rs` 的路径）；
3. `window.render_frame(cx)`；
4. `--emit-json` 时向 stdout 打一行 `{"type":"ready","pid":...,"size":[...]}`，然后**阻塞等待**（外部截图 / 或收到 SIGTERM）；
5. 同时写 `elements.json` 与 `bounds.txt` 到 `--out`；
6. 不要在这里做视觉判断，只负责「把状态摆出来 + 把结构导出来」。

### 2.3 截图后端

按平台分三条路，接口一致：

- **Linux**：复用 `scripts/smoke-native-editor.mjs` 的隔离装置（headless Sway、`WLR_BACKENDS=headless`、`WLR_RENDERER=pixman`、lavapipe、`grim`）。新建 `scripts/design-capture.mjs`：
  - 启动 probe；
  - 等 `ready`；
  - `grim -t png -o HEADLESS-1 <out>/shot.png`；
  - `SIGTERM`；
  - 读 `elements.json` 与 `meta.json`，校验。
- **macOS**：probe 内用 `capture_screenshot` 直接写 PNG（若当前 gpui-kit 版本可用）；否则同样走外部截图。
- **Windows**：`eprintln!` 说明原因，退出码 2。

固定项（决定确定性）：

- `--scale 1.0`，窗口尺寸显式；
- 主题固定，进入后 `Theme::update` 把 `motion` 时长置 0、`cursor_blink = false`；
- 字体用仓库已有 assets，不依赖系统字体回退；
- 渲染两帧再截（第一帧可能只有布局）。

### 2.4 xtask：`status / new / capture`

`crates/xtask/src/design/`：

```
mod.rs      # 子命令分发
state.rs    # 阶段、工件、哈希、续跑
status.rs
new.rs
capture.rs
```

`state.json`（放 `target/design/runs/<slug>/`）：

```json
{
  "schema": 1,
  "slug": "approval-dock",
  "phase": "captured",
  "surface": "approval",
  "kind": "pattern",
  "commit": "827d958",
  "required_states": ["pending", "decided", "stale", "offline"],
  "artifacts": {
    "brief": {"path": "brief.md", "sha256": "…"},
    "capture": {"path": "states/index.json", "sha256": "…"}
  }
}
```

规则：

- `capture` 校验前序工件存在且哈希匹配，否则拒绝并打印 `missing:` / `run:`；
- `capture --all-states` 遍历 `required_states`；
- `capture --state stale` 只重采一个；
- 采完做确定性自检：连续两次，PNG 全字节相同；不同则失败并保留两次产物；
- `status` 输出 `phase` / `next` / `why` 三段。

### 2.5 基线

用这套工具对当前 `main` 采六个状态，存 `target/design/baseline/`（**不进仓库**），并在 PR 描述里贴两张图（默认 + 待审批）与一条确定性结论。

## 3. 验收命令与期望

执行者必须真的跑，并把输出贴进 PR：

```bash
# 1) 干净构建
cargo build -p metis --features design-probe

# 2) 从零建 run
cargo xtask design new approval-dock --surface approval --kind pattern
cargo xtask design capture --all-states

# 3) 确定性
sha256sum target/design/runs/approval-dock/states/pending/shot-1.png \
          target/design/runs/approval-dock/states/pending/shot-2.png
# 期望：两行哈希相同

# 4) 元素树
python -c "import json;d=json.load(open('.../elements.json'));print(len(d))"
# 期望：> 0，且包含 Allow once / Reject

# 5) 续跑
rm target/design/runs/approval-dock/state.json
cargo xtask design status
# 期望：根据已存在工件推断阶段，不崩

# 6) Windows
metis __design-probe --state pending --out x
# 期望：退出码 2，提示 WSL2 / CI artifact
```

## 4. 检查点（S1 / S2）

- [ ] 六状态齐全；两次 capture diff = 0
- [ ] 干净环境从 `new` 到 `capture` 成功
- [ ] 删 `state.json` 后 `status` 能续跑
- [ ] `elements.json` 覆盖所有可交互元素（与 `find_all_by_role` 对得上）
- [ ] 失败信息含 `missing:` 与 `run:`
- [ ] Windows 明确失败，不产假图

## 5. 禁止

- 改产品 UI、改语义、加公开 API；
- 引入新的截图依赖前先问（gpui-kit 已有能力优先）；
- 用系统截图工具代替隔离渲染（不可复现）；
- 把 `target/design` 提交进仓库。

## 6. PR 描述模板

```markdown
## What

Add a dev-only `__design-probe` subcommand and `xtask design status/new/capture`.

## Scope

Feature-gated (`design-probe`), no product behavior change, no public API.

## Evidence

- states: pending, decided, stale, offline
- determinism: sha256 equal across two runs
- elements: NN controls, includes Allow once / Reject
- baseline: target/design/baseline (not committed)

## Platform

- Linux: headless Sway + grim
- macOS: capture_screenshot / external
- Windows: exit 2 (documented)
```
