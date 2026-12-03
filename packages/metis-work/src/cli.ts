/**
 * Reference client over the host-side store.
 *
 * `just` is the entry point. This is a debug and offline client; the agent
 * contract is the dsh tools, and nothing here is a project quality gate.
 */

import {
  cardView,
  checkpointWork,
  type CheckSpec,
  claimWork,
  closeWork,
  decideWork,
  deleteWork,
  ensureStore,
  evaluate,
  type Inbox,
  inbox,
  proposeWork,
  readCycle,
  releaseWork,
  type StoreOptions,
  storePaths,
  submitWork,
  validate,
  type WorkState,
} from "./index.js";
import { ShellRunner } from "./runner.js";
import type { Decision, ItemView } from "./types.js";

const BOOLEAN_FLAGS = new Set(["--help", "--owner"]);

interface Arguments {
  command: string;
  positional: string[];
  flags: Map<string, string>;
}

function parseArguments(argv: readonly string[]): Arguments {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string;
    if (argument.startsWith("--")) {
      const equals = argument.indexOf("=");
      if (equals > 0) {
        flags.set(argument.slice(0, equals), argument.slice(equals + 1));
        continue;
      }
      const next = argv[index + 1];
      if (!BOOLEAN_FLAGS.has(argument) && next !== undefined && !next.startsWith("--")) {
        flags.set(argument, next);
        index += 1;
      } else {
        flags.set(argument, "true");
      }
      continue;
    }
    positional.push(argument);
  }
  return { command: positional[0] ?? "help", positional, flags };
}

function flag(args: Arguments, name: string): string | undefined {
  const value = args.flags.get(name);
  return value === "true" ? undefined : value;
}

function has(args: Arguments, name: string): boolean {
  return args.flags.has(name);
}

function itemId(args: Arguments): string {
  const value = args.positional[1];
  if (value === undefined) {
    throw new Error("usage: <command> <id>");
  }
  return value;
}

function actor(args: Arguments): string {
  return flag(args, "--actor") ?? process.env["METIS_ACTOR"] ?? "agent";
}

function storeOptions(args: Arguments): StoreOptions {
  const storeRoot = flag(args, "--store-root");
  return storeRoot === undefined ? {} : { storeRoot };
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function listFlag(args: Arguments, name: string): string[] {
  const value = flag(args, name);
  if (value === undefined) return [];
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function checkText(check: CheckSpec | null): string {
  if (check === null) return "（未定义）";
  switch (check.kind) {
    case "cmd":
      return `cmd: ${check.run ?? ""}`;
    case "file":
      return `file: ${check.path ?? ""}`;
    case "grep":
      return `grep: ${check.pattern ?? ""} in ${check.path ?? ""}`;
    case "demo":
      return `demo: ${check.script ?? "由 owner 附 artifact 签收"}`;
  }
}

function nextAction(view: Inbox): string {
  if (view.cycle.cycle === null) {
    return "创建 cycle：选 1–5 个 accepted 条目。";
  }
  if (view.decide.length > 0) {
    return `下一步只做一件事：决定 ${view.decide[0]?.item.id}（accept / defer / drop）。`;
  }
  if (view.blocking.length > 0) {
    const blocked = view.blocking[0];
    return `解决阻塞：${blocked?.item.id} 依赖 ${blocked?.blockedBy.join(", ")}。`;
  }
  const verified = view.active.find((entry) => entry.phase === "verified");
  if (verified !== undefined) {
    return `${verified.item.id} 已验收通过；合入后执行 close 结单。`;
  }
  const submitted = view.active.find((entry) => entry.phase === "submitted");
  if (submitted !== undefined) {
    return `等待 ${submitted.item.id} runner 返回结果（submitted）。`;
  }
  const rejected = view.active.find((entry) => entry.phase === "rejected");
  if (rejected !== undefined) {
    return `${rejected.item.id} 被 runner 打回；修复后重新 submit。`;
  }
  const active = view.active.find((entry) => entry.phase === "claimed" || entry.phase === "checkpointed");
  if (active !== undefined) {
    return `${active.item.id} 进行中；一次一个 checkpoint，然后 submit。`;
  }
  const ready = view.active.find((entry) => entry.phase === "ready");
  if (ready !== undefined) {
    return `认领 ${ready.item.id}：work claim ${ready.item.id}。`;
  }
  return "没有需要你的事。";
}

function formatStatus(state: WorkState, view: Inbox): string {
  const lines = [`Metis Work — ${today()}`, ""];
  lines.push(`Store: ${state.store}`);
  lines.push(`Integration: ${state.integration ?? "（未找到集成分支）"}`);
  lines.push(
    `Cycle: ${state.cycle.cycle?.id ?? "（无）"} ${state.cycle.done.length}/${state.cycle.cycle?.ids.length ?? 0} done`,
  );
  lines.push(
    `Items: ${state.summary.total} · proposed ${state.summary.byDecision.proposed} · accepted ${state.summary.byDecision.accepted} · deferred ${state.summary.byDecision.deferred} · dropped ${state.summary.byDecision.dropped}`,
  );
  lines.push(
    `Phases: ready ${state.summary.byPhase.ready} · claimed ${state.summary.byPhase.claimed} · submitted ${state.summary.byPhase.submitted} · rejected ${state.summary.byPhase.rejected} · verified ${state.summary.byPhase.verified} · done ${state.summary.byPhase.done}`,
  );
  lines.push("");
  lines.push(`Next: ${nextAction(view)}`);
  return lines.join("\n");
}

function formatInbox(view: Inbox): string {
  const lines = [`Metis 收件箱 — ${today()}`, ""];
  lines.push(`需要你决策 (${view.decide.length})`);
  const decisions = view.decide.slice(0, 6);
  for (const entry of decisions) {
    lines.push(
      `  ${entry.item.id.padEnd(6)} ${entry.item.title}    → accept / defer / drop`,
    );
  }
  if (view.decide.length > decisions.length) {
    lines.push(`  … 另有 ${view.decide.length - decisions.length} 条`);
  }
  lines.push("");
  lines.push(`进行中 (${view.active.length})`);
  for (const entry of view.active) {
    lines.push(
      `  ${entry.item.id.padEnd(6)} [${entry.phase}] ${entry.item.title}  (check: ${entry.checkState})`,
    );
  }
  lines.push("");
  lines.push(`阻塞 (${view.blocking.length})`);
  for (const entry of view.blocking) {
    lines.push(`  ${entry.item.id.padEnd(6)} ← ${entry.blockedBy.join(", ")}`);
  }
  lines.push("");
  lines.push(`已完成 (${view.done.length})`);
  for (const entry of view.done) {
    lines.push(`  ${entry.item.id.padEnd(6)} ${entry.item.title}`);
  }
  lines.push("");
  lines.push(
    `可留到下轮 (${view.later.length})   过期未分诊 (${view.stale.length})`,
  );
  return lines.join("\n");
}

function formatCard(entry: ItemView): string {
  const card = cardView(entry);
  return [
    `# ${card.id} — ${card.title}`,
    "",
    `Phase: ${card.phase} | Decision: ${card.decision} | Area: ${card.area} | Severity: ${card.severity ?? "—"}`,
    `Owner: ${card.owner} | Exit: ${card.exit ?? "（未定义）"}`,
    `Check: ${checkText(card.check ?? null)}`,
    `Depends: ${card.dependsOn.join(", ") || "（无）"}${
      card.blockedBy.length > 0
        ? ` | Blocked by: ${card.blockedBy.join(", ")}`
        : ""
    }`,
    `Writes: ${card.writes.join(", ") || "（不限）"}`,
    `Review: ${card.reviewFiles ?? "—"} files / ${card.reviewLines ?? "—"} lines (${
      card.gate.over ? `OVER ${card.gate.reason}` : card.gate.reason
    })`,
    `Submission: ${
      card.submission === null
        ? "（无）"
        : `attempt ${card.submission.attempt} ${
          card.submission.rejected === null
            ? "pending"
            : card.submission.rejected
            ? "rejected"
            : "passed"
        }`
    }`,
    `Receipt: ${
      card.receipt === null
        ? "（无）"
        : `${card.receipt.commit.slice(0, 12)} via ${card.receipt.via}`
    }`,
    `Closed: ${
      card.closure === null
        ? "（未结单）"
        : `${card.closure.at}${card.closure.ref === null ? "" : ` (${card.closure.ref})`}`
    }`,
    "",
    `Status: ${card.instruction}`,
  ].join("\n");
}

function formatBrief(state: WorkState, view: Inbox): string {
  const lines = [`# Work brief — ${today()}`, ""];
  lines.push(
    `Cycle ${state.cycle.cycle?.id ?? "（无）"}: ${state.cycle.done.length}/${state.cycle.cycle?.ids.length ?? 0} done`,
  );
  lines.push(
    "Rule: only `accepted` items are work; cite item ids or say unknown.",
  );
  lines.push(`Next: ${nextAction(view)}`);
  if (view.active.length > 0) {
    lines.push("");
    lines.push("## Active");
    for (const entry of view.active) {
      lines.push(`- ${entry.item.id} [${entry.phase}] ${entry.item.title}`);
    }
  }
  return lines.join("\n");
}

function run(args: Arguments, root: string): void {
  const options = storeOptions(args);
  const state = (): WorkState => evaluate(root, options);
  switch (args.command) {
    case "init": {
      const paths = ensureStore(root, options);
      console.log(`store ready: ${paths.directory}`);
      return;
    }
    case "status": {
      const current = state();
      process.stdout.write(`${formatStatus(current, inbox(current))}\n`);
      return;
    }
    case "inbox": {
      const current = state();
      process.stdout.write(`${formatInbox(inbox(current))}\n`);
      return;
    }
    case "card": {
      const id = itemId(args);
      const current = state();
      const entry = current.items.find((value) => value.item.id === id);
      if (entry === undefined) {
        throw new Error(`work item "${id}" not found`);
      }
      process.stdout.write(`${formatCard(entry)}\n`);
      return;
    }
    case "brief": {
      const current = state();
      process.stdout.write(`${formatBrief(current, inbox(current))}\n`);
      return;
    }
    case "check": {
      const result = validate(root, options);
      for (const problem of result.problems) {
        process.stderr.write(`${problem.level}: ${problem.message}\n`);
      }
      if (result.errors > 0) {
        process.exitCode = 1;
        return;
      }
      const current = state();
      process.stdout.write(`store ok (${current.summary.total} items)\n`);
      return;
    }
    case "claim": {
      const id = itemId(args);
      const session = flag(args, "--session");
      const worktree = flag(args, "--worktree");
      const ttl = flag(args, "--ttl-hours");
      const claim = claimWork(root, id, {
        actor: actor(args),
        ...options,
        ...(session === undefined ? {} : { session }),
        ...(worktree === undefined ? {} : { worktree }),
        ...(ttl === undefined ? {} : { ttlHours: Number(ttl) }),
      });
      console.log(
        `${id} claimed by ${claim.actor} until ${new Date(claim.leaseUntil).toISOString()}`,
      );
      return;
    }
    case "checkpoint": {
      const id = itemId(args);
      const demo = flag(args, "--demo");
      const note = flag(args, "--note");
      const result = checkpointWork(root, id, {
        actor: actor(args),
        ...options,
        ...(demo === undefined ? {} : { demo }),
        ...(note === undefined ? {} : { note }),
      });
      console.log(
        `checkpoint recorded: ${result.checkpoint.files} files / ${result.checkpoint.lines} lines · gate: ${
          result.over ? `OVER (${result.reason})` : result.reason
        }`,
      );
      return;
    }
    case "submit": {
      const id = itemId(args);
      const artifact = flag(args, "--artifact");
      const result = submitWork(root, id, {
        actor: actor(args),
        runner: new ShellRunner(),
        ...options,
        ...(artifact === undefined ? {} : { artifact }),
      });
      console.log(
        `${result.ok ? "ok" : "fail"} ${id}: ${result.phase} (attempt ${result.attempt})\n${result.detail}`,
      );
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case "release": {
      const id = itemId(args);
      const reason = flag(args, "--reason");
      const released = releaseWork(root, id, {
        ...options,
        ...(reason === undefined ? {} : { reason }),
      });
      console.log(released ? `${id} released` : `${id} had no live claim`);
      return;
    }
    case "close": {
      if (!has(args, "--owner") && process.env["METIS_WORK_OWNER"] !== "1") {
        throw new Error("owner action: pass --owner");
      }
      const id = itemId(args);
      const ref = flag(args, "--ref");
      const note = flag(args, "--note");
      const closure = closeWork(root, id, {
        ...options,
        ...(ref === undefined ? {} : { ref }),
        ...(note === undefined ? {} : { note }),
      });
      console.log(
        `${id} closed${closure.ref === null ? "" : ` (${closure.ref})`}`,
      );
      return;
    }
    case "delete": {
      if (!has(args, "--owner") && process.env["METIS_WORK_OWNER"] !== "1") {
        throw new Error("owner action: pass --owner");
      }
      const id = itemId(args);
      const removed = deleteWork(root, id, options);
      console.log(removed ? `${id} deleted` : `${id} not found`);
      return;
    }
    case "decide": {
      if (!has(args, "--owner") && process.env["METIS_WORK_OWNER"] !== "1") {
        throw new Error("owner action: pass --owner");
      }
      const id = itemId(args);
      const raw = args.positional[2];
      if (raw === undefined) {
        throw new Error("usage: decide <id> <accept|defer|drop> [reason]");
      }
      const mapped: Decision = raw === "accept"
        ? "accepted"
        : raw === "defer"
        ? "deferred"
        : raw === "drop"
        ? "dropped"
        : (raw as Decision);
      const positionalReason = args.positional.slice(3).join(" ");
      const reason = flag(args, "--reason")
        ?? (positionalReason === "" ? undefined : positionalReason);
      const item = decideWork(root, id, mapped, reason, options);
      console.log(
        `${item.id} → ${item.decision}${item.reason === undefined ? "" : ` (${item.reason})`}`,
      );
      return;
    }
    case "propose": {
      const title = flag(args, "--title");
      const area = flag(args, "--area");
      const severity = flag(args, "--severity");
      const exit = flag(args, "--exit");
      const checkRun = flag(args, "--check-run");
      if (title === undefined || area === undefined) {
        throw new Error(
          "usage: propose --title <t> --area <a> [--severity P1] [--exit e] [--check-run c] [--writes a,b] [--evidence p]",
        );
      }
      const item = proposeWork(root, {
        title,
        area,
        ...(severity === undefined ? {} : { severity }),
        ...(exit === undefined ? {} : { exit }),
        ...(checkRun === undefined
          ? {}
          : { check: { kind: "cmd" as const, run: checkRun } }),
        evidence: listFlag(args, "--evidence"),
        writes: listFlag(args, "--writes"),
      }, options);
      console.log(`${item.id} proposed`);
      return;
    }
    case "cycle": {
      const cycle = readCycle(root, options.storeRoot);
      if (cycle === null) {
        console.log("no cycle");
        return;
      }
      console.log(
        `${cycle.id} (${cycle.horizon}): ${cycle.ids.join(", ") || "（空）"}`,
      );
      return;
    }
    case "store": {
      console.log(storePaths(root, options.storeRoot).directory);
      return;
    }
    case "help":
      process.stdout.write(helpText());
      return;
    default:
      throw new Error(`unknown command: ${args.command}`);
  }
}

function helpText(): string {
  return `${
    [
      "usage: metis-work <command> [options]",
      "",
      "  init                    create the store skeleton",
      "  status                  cycle, phases and the next action",
      "  inbox                   one screen: decide / active / blocked / done",
      "  card <id>               one self-contained card",
      "  brief                   agent session brief",
      "  check                   structural store validation",
      "  claim <id> [--actor a] [--session s] [--worktree p] [--ttl-hours n]",
      "  checkpoint <id> [--demo s] [--note s]",
      "  submit <id> [--artifact p]",
      "  close <id> [--ref r] [--note s] --owner",
      "  delete <id> --owner",
      "  release <id> [--reason s]",
      "  decide <id> <accept|defer|drop> [reason] --owner",
      "  propose --title t --area a [--severity S] [--exit e] [--check-run c] [--writes a,b] [--evidence p]",
      "  cycle | store",
    ].join("\n")
  }\n`;
}

function repositoryRoot(): string {
  const result = process.cwd();
  return result;
}

const parsed = parseArguments(process.argv.slice(2));
if (has(parsed, "--help")) {
  process.stdout.write(helpText());
} else {
  try {
    run(parsed, repositoryRoot());
  } catch (error: unknown) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
