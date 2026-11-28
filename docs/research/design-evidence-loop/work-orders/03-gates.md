# 工单 03 · PR-3：把规则变成门

> 依赖：PR-1（catalog / dispositions）合入。
> 目标：让「漏掉一条规则」变成构建失败，而不是 review 时想不起来。
> 类型：工具 + CI。不改界面。

## 1. 产出

1. `design/checks.toml`：把 catalog 里的 `enforced_by` 映射到真实实现；
2. `xtask design lint`：四条硬规则先上；
3. `xtask design coverage`：五类完整性检查；
4. `xtask design selftest`：12 个注入，证明门会响；
5. `justfile` 与 CI 接入。

## 2. 实现顺序

### 2.1 `design/checks.toml`

没有它，`coverage` 只能靠猜 `enforced_by` 指向什么。

```toml
[checks."design-lint/raw-color"]
kind = "lint"
impl = "crates/xtask/src/design/lint/raw_color.rs"

[checks."workbench-test/focus-restore"]
kind = "test"
name = "focus_returns_to_trigger_after_overlay"

[checks."design-capture/bounds-spine"]
kind = "capture"
impl = "crates/xtask/src/design/check/bounds_spine.rs"
```

`kind` 取值：`lint | test | capture | golden | ci`。
`coverage` 解析时：lint/capture 校验文件存在；test 校验测试名在 `crates/metis` 的 `#[gpui_kit::test]` / `#[test]` 中出现。

### 2.2 四条硬 lint

先只做这四条，全部针对 `crates/metis/src/workbench/**`：

| ID                             | 规则           | 判定                                                       |
| ------------------------------ | -------------- | ---------------------------------------------------------- |
| `design-lint/raw-color`        | 裸颜色         | 出现 `rgb(` / `hsla(` / `0x` 颜色字面量；`theme.rs` 白名单 |
| `design-lint/px-literal`       | 裸像素         | 出现 `px(` 且不在 allowlist；`text_size(px(` 单独报        |
| `design-lint/a11y-name`        | 图标按钮无名称 | `.icon(` 链上没有 `.aria_label` / `.label(` / `.tooltip(`  |
| `design-lint/theme-write-path` | 主题写路径     | 出现 `Theme::global_mut`                                   |

实现建议：

- `xtask` 里已经有 Rust 代码，优先用 `syn` 做语法级扫描（只解析、不编译宏展开）；
- 若依赖策略（`deny.toml`）不允许新增 `syn`，退回带行号的正则，并在 `design/README.md` 注明「启发式，可能误报」；
- 每条输出：`file:line  RULE-ID  message` + 建议替代；
- 退出码：有 error → 1；只有 warning → 0（首版）。

**上线策略**：第一周以 `--report` 模式跑，记录现有代码的基线数量；把基线逐条登记进 `design/lint-allow.toml`（owner + expires），再切阻断。禁止为了变绿而写万能 allowlist。

### 2.3 `coverage` 五查

1. `sources.lock.toml` 的每个 section 都有 disposition；
2. 每条 `adopt/adapt` 至少指向一条存在的规则；
3. 每条规则的 `enforced_by` 都能在 `design/checks.toml` 解析，且实现存在；
4. 每条 `prose` 规则有 `review_checkpoint`；
5. 每条 `reject` 有非空 `why`。

输出失败时按「文件 / 条目 / 缺什么 / 怎么补」四段打印，不要只给一个总数。

### 2.4 `selftest` 12 个注入

```text
design/fixtures/defects/
  01-raw-color.patch
  02-px-literal.patch
  03-icon-without-name.patch
  04-double-scroll.patch
  05-selection-left-bar.patch
  06-disabled-equals-readonly.patch
  07-focus-not-restored.patch
  08-stale-still-actionable.patch
  09-bilingual-copy.patch
  10-one-pixel-drift.patch
  11-transparent-loading.patch
  12-golden-updated-without-evidence.patch
```

机制：

- `git worktree add --detach <tmp> HEAD`；
- `git apply` 单个 patch；
- 跑**对应的那条**检查（不是全量），断言非零退出且输出含预期规则 ID；
- 记录 `caught / 12`，低于 10 直接失败；
- 全程不碰主工作树，结束 `git worktree remove --force`。

注意：05 / 10 / 11 属于视觉类，PR-3 阶段允许用「结构断言 + 人工 checkpoint」代替，但必须在 `checks.toml` 标 `kind = "golden"` 并写 `pending: PR-4`，不能假装已自动捕获。

### 2.5 CI 接入

`justfile`：

```make
design-lint:
    cargo run -q -p xtask -- design lint --report

design-coverage:
    cargo run -q -p xtask -- design coverage

design-selftest:
    cargo run -q -p xtask -- design selftest

ci: lint test doc deny agent-check design-lint design-coverage design-selftest
```

要求：

- 三条都 < 60s，纯静态，不需要 GPU / 显示；
- Windows 作业同样跑这三条（`git worktree` 在 Windows runner 可用）；
- 失败信息必须能直接定位到文件与规则，不要只输出「coverage failed」。

## 3. 验收命令与期望

```bash
# 基线
cargo run -q -p xtask -- design lint --report
# 期望：输出每条规则的命中数；退出码 0

# 故意写坏：在 workbench 里加一行 rgb(0x123456)
cargo run -q -p xtask -- design lint
# 期望：退出码 1，报 TOK-01

# 删一条 disposition
cargo run -q -p xtask -- design coverage
# 期望：退出码 1，指出 source/section

# 注入
cargo run -q -p xtask -- design selftest
# 期望：caught >= 10/12；未捕获项必须列出原因

# 全量
just ci
# 期望：全绿（未注入状态）
```

## 4. 检查点（S3）

- [ ] 12 个注入里自动捕获 ≥10，剩余项有明确归属（PR-4 golden / 人工）
- [ ] 删任意 disposition → coverage 红
- [ ] 任意裸颜色 → lint 红
- [ ] `enforced_by` 指向不存在的实现 → coverage 红
- [ ] prose 规则缺 checkpoint → coverage 红
- [ ] 未注入时 `just ci` 全绿
- [ ] allowlist 每条有 owner + expires，过期即失败
- [ ] Windows 作业通过

## 5. 禁止

- 用「忽略整个目录」代替 allowlist；
- 让 lint 依赖编译产物或 GPU；
- 把 `selftest` 写成只校验 patch 能应用；
- 为了让 CI 绿而删规则（要删规则得单独提 PR，并说明为什么它不再成立）。

## 6. PR 描述模板

```markdown
## What

Add `design lint` (4 rules), `design coverage`, `design selftest` (12 defects), wired into `just ci`.

## Baseline

- raw-color: N hits (allowlisted, owners listed)
- px-literal: N hits
- a11y-name: N hits

## Evidence

- selftest: 11/12 automatic, 1 deferred to PR-4 (golden)
- coverage: 0 orphans, 0 unresolvable checks
- `just ci`: green on linux/macos/windows

## Not done

- golden pixel checks (PR-4)
```
