import { WorkError } from "./errors.js";
import type {
  ItemIntent,
  ItemKind,
  ItemPriority,
  ItemRef,
  ItemRefKind,
  ItemState,
  ReviewPolicy,
  WorkItem,
  WorkLease,
} from "./types.js";

const VALID_REVIEW_POLICIES: ReadonlySet<ReviewPolicy> = new Set([
  "auto",
  "human",
]);

const VALID_REF_KINDS: ReadonlySet<ItemRefKind> = new Set([
  "file",
  "doc",
  "url",
  "item",
  "commit",
]);

const VALID_PRIORITIES: ReadonlySet<ItemPriority> = new Set([
  "p0",
  "p1",
  "p2",
  "p3",
]);

export const ALLOWED_TRANSITIONS: Readonly<
  Record<ItemState, ReadonlySet<ItemState>>
> = {
  inbox: new Set<ItemState>(["todo", "deferred", "dropped"]),
  deferred: new Set<ItemState>(["inbox", "todo", "dropped"]),
  dropped: new Set<ItemState>(["inbox", "todo"]),
  todo: new Set<ItemState>(["in_progress", "deferred", "dropped", "inbox"]),
  in_progress: new Set<ItemState>([
    "todo",
    "review",
    "done",
    "deferred",
    "dropped",
  ]),
  review: new Set<ItemState>(["done", "todo", "in_progress"]),
  // Reopening a done card is an explicit transition back to todo, never directly to in_progress.
  done: new Set<ItemState>(["todo"]),
};

const APPROVED_PARENT_STATES: ReadonlySet<ItemState> = new Set([
  "todo",
  "in_progress",
  "review",
  "done",
]);

const NATURAL_ID_RE = /^([A-Za-z]+)-(\d+)$/;

export function assertNonEmptyText(value: string, fieldName: string): string {
  if (typeof value !== "string") {
    throw new WorkError(
      "work/invalid-input",
      `${fieldName} must be a string`,
      { field: fieldName },
    );
  }
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new WorkError(
      "work/invalid-input",
      `${fieldName} must not be empty`,
      { field: fieldName },
    );
  }
  return normalized;
}

function normalizeOptionalText(value: string, fieldName: string): string {
  if (typeof value !== "string") {
    throw new WorkError(
      "work/invalid-input",
      `${fieldName} must be a string`,
      { field: fieldName },
    );
  }
  return value.trim();
}

function normalizeRef(ref: ItemRef, index: number): ItemRef {
  if (!VALID_REF_KINDS.has(ref.kind)) {
    throw new WorkError(
      "work/invalid-input",
      `Invalid ref kind at refs[${index}]: ${String(ref.kind)}`,
      { field: `refs[${index}].kind`, value: ref.kind },
    );
  }
  const target = assertNonEmptyText(ref.target, `refs[${index}].target`);
  if (ref.label !== undefined) {
    const label = normalizeOptionalText(ref.label, `refs[${index}].label`);
    if (label.length > 0) {
      return { kind: ref.kind, target, label };
    }
  }
  return { kind: ref.kind, target };
}

function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (let i = 0; i < tags.length; i += 1) {
    const raw = tags[i];
    if (typeof raw !== "string") {
      throw new WorkError(
        "work/invalid-input",
        `tags[${i}] must be a string`,
        { field: `tags[${i}]` },
      );
    }
    const tag = raw.trim();
    if (tag.length === 0 || seen.has(tag)) {
      continue;
    }
    seen.add(tag);
    normalized.push(tag);
  }
  return normalized;
}

export function assertValidIntent(intent: ItemIntent): ItemIntent {
  const title = assertNonEmptyText(intent.title, "intent.title");
  const why = normalizeOptionalText(intent.why, "intent.why");
  const goal = normalizeOptionalText(intent.goal, "intent.goal");

  if (!VALID_REVIEW_POLICIES.has(intent.reviewPolicy)) {
    throw new WorkError(
      "work/invalid-input",
      `Invalid reviewPolicy: ${String(intent.reviewPolicy)}`,
      { field: "intent.reviewPolicy", value: intent.reviewPolicy },
    );
  }

  if (
    intent.priority !== undefined && !VALID_PRIORITIES.has(intent.priority)
  ) {
    throw new WorkError(
      "work/invalid-input",
      `Invalid priority: ${String(intent.priority)}`,
      { field: "intent.priority", value: intent.priority },
    );
  }

  const refs = intent.refs.map((ref, index) => normalizeRef(ref, index));
  const tags = normalizeTags(intent.tags);

  const normalized: ItemIntent = {
    title,
    why,
    goal,
    reviewPolicy: intent.reviewPolicy,
    refs,
    tags,
  };
  if (intent.priority !== undefined) {
    normalized.priority = intent.priority;
  }
  return normalized;
}

export function assertHierarchyValid(
  itemsById: ReadonlyMap<string, WorkItem>,
  itemId: string,
  kind: ItemKind,
  parentId: string | null,
  spaceId?: string,
): void {
  const existing = itemsById.get(itemId);
  const effectiveSpaceId = spaceId ?? existing?.spaceId;

  let hasChildren = false;
  for (const candidate of itemsById.values()) {
    if (candidate.parentId === itemId) {
      hasChildren = true;
      break;
    }
  }

  if (hasChildren && (kind !== "goal" || parentId !== null)) {
    throw new WorkError(
      "work/hierarchy-violation",
      `Item ${itemId} has child tasks and must remain a top-level goal`,
      { itemId, kind, parentId },
    );
  }

  if (parentId === null) {
    return;
  }

  if (kind !== "task") {
    throw new WorkError(
      "work/hierarchy-violation",
      `Only task items may have a parentId (got kind=${kind} for ${itemId})`,
      { itemId, kind, parentId },
    );
  }

  if (parentId === itemId) {
    throw new WorkError(
      "work/hierarchy-violation",
      `Item ${itemId} cannot be its own parent`,
      { itemId, parentId },
    );
  }

  const parent = itemsById.get(parentId);
  if (!parent) {
    throw new WorkError(
      "work/not-found",
      `Parent item ${parentId} does not exist`,
      { itemId, parentId },
    );
  }

  if (effectiveSpaceId !== undefined && parent.spaceId !== effectiveSpaceId) {
    throw new WorkError(
      "work/hierarchy-violation",
      `Parent ${parentId} belongs to a different space (${parent.spaceId} != ${effectiveSpaceId})`,
      {
        itemId,
        parentId,
        itemSpaceId: effectiveSpaceId,
        parentSpaceId: parent.spaceId,
      },
    );
  }

  if (parent.kind !== "goal" || parent.parentId !== null) {
    throw new WorkError(
      "work/hierarchy-violation",
      `Parent ${parentId} must be a top-level goal (two-level tree cap)`,
      {
        itemId,
        parentId,
        parentKind: parent.kind,
        parentParentId: parent.parentId,
      },
    );
  }
}

export function assertNoDependencyCycle(
  itemsById: ReadonlyMap<string, WorkItem>,
  itemId: string,
  dependsOn: readonly string[],
  spaceId?: string,
): void {
  const effectiveSpaceId = spaceId ?? itemsById.get(itemId)?.spaceId;

  for (const depId of dependsOn) {
    if (depId === itemId) {
      throw new WorkError(
        "work/dependency-cycle",
        `Item ${itemId} cannot depend on itself`,
        { itemId, cycle: [itemId, itemId] },
      );
    }

    const dep = itemsById.get(depId);
    if (!dep) {
      throw new WorkError(
        "work/not-found",
        `Dependency ${depId} does not exist`,
        { itemId, dependencyId: depId },
      );
    }

    if (effectiveSpaceId !== undefined && dep.spaceId !== effectiveSpaceId) {
      throw new WorkError(
        "work/invalid-input",
        `Dependency ${depId} belongs to a different space (${dep.spaceId} != ${effectiveSpaceId})`,
        {
          itemId,
          dependencyId: depId,
          itemSpaceId: effectiveSpaceId,
          dependencySpaceId: dep.spaceId,
        },
      );
    }
  }

  // Walk upstream from each proposed dependency; reaching itemId closes a cycle.
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const trail: string[] = [itemId];

  const dfs = (currentId: string): void => {
    if (currentId === itemId) {
      throw new WorkError(
        "work/dependency-cycle",
        `Dependency cycle detected: ${[...trail, itemId].join(" -> ")}`,
        { itemId, cycle: [...trail, itemId] },
      );
    }
    if (visited.has(currentId) || visiting.has(currentId)) {
      return;
    }

    visiting.add(currentId);
    trail.push(currentId);

    const node = itemsById.get(currentId);
    if (node) {
      for (const nextId of node.dependsOn) {
        dfs(nextId);
      }
    }

    trail.pop();
    visiting.delete(currentId);
    visited.add(currentId);
  };

  for (const depId of dependsOn) {
    dfs(depId);
  }
}

export function computeBlockedBy(
  itemsById: ReadonlyMap<string, WorkItem>,
  item: Pick<WorkItem, "dependsOn">,
): string[] {
  const blocked: string[] = [];
  const seen = new Set<string>();

  for (const depId of item.dependsOn) {
    if (seen.has(depId)) {
      continue;
    }
    seen.add(depId);

    const dep = itemsById.get(depId);
    // Deleted or completed upstream items no longer gate readiness.
    if (dep !== undefined && dep.state !== "done") {
      blocked.push(depId);
    }
  }

  return blocked;
}

export function isTransitionAllowed(from: ItemState, to: ItemState): boolean {
  return ALLOWED_TRANSITIONS[from].has(to);
}

export function assertTransitionAllowed(from: ItemState, to: ItemState): void {
  if (!isTransitionAllowed(from, to)) {
    throw new WorkError(
      "work/invalid-transition",
      `Transition from "${from}" to "${to}" is not allowed`,
      { from, to },
    );
  }
}

/**
 * Tasks split under an already-approved Goal inherit approval and enter `todo`;
 * out-of-scope discoveries or children of unapproved Goals enter `inbox`.
 */
export function resolveChildTaskInitialState(
  parent: Pick<WorkItem, "state">,
  outOfScope = false,
): "todo" | "inbox" {
  if (outOfScope) {
    return "inbox";
  }
  return APPROVED_PARENT_STATES.has(parent.state) ? "todo" : "inbox";
}

export function isLeaseActive(
  lease: WorkLease | null,
  nowIso: string,
): boolean {
  if (lease === null) {
    return false;
  }
  const expiresAtMs = Date.parse(lease.expiresAt);
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(expiresAtMs) || Number.isNaN(nowMs)) {
    return false;
  }
  return expiresAtMs > nowMs;
}

export function compareItemIds(a: string, b: string): number {
  const matchA = NATURAL_ID_RE.exec(a);
  const matchB = NATURAL_ID_RE.exec(b);

  if (matchA !== null && matchB !== null) {
    const prefixA = matchA[1] ?? "";
    const prefixB = matchB[1] ?? "";
    if (prefixA !== prefixB) {
      return prefixA < prefixB ? -1 : 1;
    }
    const numA = Number(matchA[2]);
    const numB = Number(matchB[2]);
    if (numA !== numB) {
      return numA - numB;
    }
  }

  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}
