import { compareItemIds } from "./rules.js";
import type { ArtifactRecord, DeliveryRecord, HandoffEntry, ItemState, Space, WorkBatch, WorkItem } from "./types.js";

export const EXPORT_SCHEMA_VERSION = 1;

export interface SpaceExportSnapshot {
  exportedAt: string;
  space: Space;
  batches: WorkBatch[];
  items: WorkItem[];
  handoffs: HandoffEntry[];
  deliveries: DeliveryRecord[];
  artifacts: ArtifactRecord[];
}

export interface SpaceJsonExport {
  schemaVersion: number;
  exportedAt: string;
  space: Space;
  batches: WorkBatch[];
  items: WorkItem[];
  handoffs: HandoffEntry[];
  deliveries: DeliveryRecord[];
  artifacts: ArtifactRecord[];
}

const MARKDOWN_STATE_SECTIONS: ReadonlyArray<{
  state: ItemState;
  heading: string;
}> = [
  { state: "review", heading: "待验收 (review)" },
  { state: "in_progress", heading: "进行中 (in_progress)" },
  { state: "todo", heading: "待办 (todo)" },
  { state: "inbox", heading: "收件箱 (inbox)" },
  { state: "done", heading: "已完成 (done)" },
  { state: "deferred", heading: "已延后 (deferred)" },
  { state: "dropped", heading: "已放弃 (dropped)" },
];

export function exportSpaceJson(snapshot: SpaceExportSnapshot): string {
  const batches = [...snapshot.batches].sort((a, b) => compareItemIds(a.id, b.id));
  const items = [...snapshot.items].sort((a, b) => compareItemIds(a.id, b.id));
  const handoffs = [...snapshot.handoffs].sort((a, b) => {
    const itemCmp = compareItemIds(a.itemId, b.itemId);
    if (itemCmp !== 0) {
      return itemCmp;
    }
    if (a.createdAt !== b.createdAt) {
      return a.createdAt < b.createdAt ? -1 : 1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const deliveries = [...snapshot.deliveries].sort((a, b) => {
    const itemCmp = compareItemIds(a.itemId, b.itemId);
    if (itemCmp !== 0) {
      return itemCmp;
    }
    if (a.attempt !== b.attempt) {
      return a.attempt - b.attempt;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const artifacts = [...snapshot.artifacts].sort((a, b) => {
    const itemCmp = compareItemIds(a.itemId, b.itemId);
    if (itemCmp !== 0) {
      return itemCmp;
    }
    if (a.createdAt !== b.createdAt) {
      return a.createdAt < b.createdAt ? -1 : 1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const payload: SpaceJsonExport = {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    exportedAt: snapshot.exportedAt,
    space: snapshot.space,
    batches,
    items,
    handoffs,
    deliveries,
    artifacts,
  };

  return `${JSON.stringify(payload, null, 2)}\n`;
}

function indexLatestHandoffs(
  handoffs: readonly HandoffEntry[],
): Map<string, HandoffEntry> {
  const latest = new Map<string, HandoffEntry>();
  for (const entry of handoffs) {
    const prev = latest.get(entry.itemId);
    if (
      prev === undefined
      || entry.createdAt > prev.createdAt
      || (entry.createdAt === prev.createdAt && entry.id > prev.id)
    ) {
      latest.set(entry.itemId, entry);
    }
  }
  return latest;
}

function indexLatestDeliveries(
  deliveries: readonly DeliveryRecord[],
): Map<string, DeliveryRecord> {
  const latest = new Map<string, DeliveryRecord>();
  for (const record of deliveries) {
    const prev = latest.get(record.itemId);
    if (
      prev === undefined
      || record.attempt > prev.attempt
      || (record.attempt === prev.attempt && record.createdAt > prev.createdAt)
    ) {
      latest.set(record.itemId, record);
    }
  }
  return latest;
}

function formatSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function renderItemLines(
  item: WorkItem,
  latestHandoff: HandoffEntry | undefined,
  latestDelivery: DeliveryRecord | undefined,
  indent: string,
): string[] {
  const lines: string[] = [];
  const metaParts: string[] = [item.kind, item.state];
  if (item.intent.priority !== undefined) {
    metaParts.push(item.intent.priority);
  }
  if (item.intent.tags.length > 0) {
    metaParts.push(`tags: ${item.intent.tags.join(", ")}`);
  }
  if (item.dependsOn.length > 0) {
    metaParts.push(`dependsOn: ${item.dependsOn.join(", ")}`);
  }

  lines.push(
    `${indent}- **${item.id}** ${formatSingleLine(item.intent.title)} \`[${metaParts.join(" | ")}]\``,
  );

  const detailIndent = `${indent}  `;
  if (item.intent.why.trim().length > 0) {
    lines.push(`${detailIndent}- **Why**: ${formatSingleLine(item.intent.why)}`);
  }
  if (item.intent.goal.trim().length > 0) {
    lines.push(
      `${detailIndent}- **Goal**: ${formatSingleLine(item.intent.goal)}`,
    );
  }
  if (item.stateReason !== null && item.stateReason.trim().length > 0) {
    lines.push(
      `${detailIndent}- **原因**: ${formatSingleLine(item.stateReason)}`,
    );
  }
  if (latestHandoff !== undefined) {
    const handoffParts = [formatSingleLine(latestHandoff.summary)];
    if (
      latestHandoff.nextStep !== null
      && latestHandoff.nextStep.trim().length > 0
    ) {
      handoffParts.push(`下一步: ${formatSingleLine(latestHandoff.nextStep)}`);
    }
    lines.push(
      `${detailIndent}- **最新交接** (${latestHandoff.actor}, ${latestHandoff.createdAt}): ${handoffParts.join("；")}`,
    );
  }
  if (latestDelivery !== undefined) {
    lines.push(
      `${detailIndent}- **最新交付 #${latestDelivery.attempt}** (${latestDelivery.status}): ${
        formatSingleLine(latestDelivery.summary)
      }`,
    );
    if (latestDelivery.howToExperience.trim().length > 0) {
      lines.push(
        `${detailIndent}- **如何感受**: ${formatSingleLine(latestDelivery.howToExperience)}`,
      );
    }
  }

  return lines;
}

export function exportSpaceMarkdown(snapshot: SpaceExportSnapshot): string {
  const lines: string[] = [];
  const sortedItems = [...snapshot.items].sort((a, b) => compareItemIds(a.id, b.id));
  const sortedBatches = [...snapshot.batches].sort((a, b) => compareItemIds(a.id, b.id));
  const latestHandoffs = indexLatestHandoffs(snapshot.handoffs);
  const latestDeliveries = indexLatestDeliveries(snapshot.deliveries);

  const childrenByParent = new Map<string, WorkItem[]>();
  const itemIds = new Set(sortedItems.map((item) => item.id));
  for (const item of sortedItems) {
    if (item.parentId !== null && itemIds.has(item.parentId)) {
      const list = childrenByParent.get(item.parentId);
      if (list) {
        list.push(item);
      } else {
        childrenByParent.set(item.parentId, [item]);
      }
    }
  }

  lines.push(`# Work Space: ${snapshot.space.name}`);
  lines.push("");
  lines.push(`- **Space ID**: \`${snapshot.space.id}\``);
  lines.push(`- **Kind**: \`${snapshot.space.kind}\``);
  if (snapshot.space.rootPath !== null) {
    lines.push(`- **Root Path**: \`${snapshot.space.rootPath}\``);
  }
  if (snapshot.space.integrationBranch !== null) {
    lines.push(
      `- **Integration Branch**: \`${snapshot.space.integrationBranch}\``,
    );
  }
  lines.push(`- **Exported At**: ${snapshot.exportedAt}`);
  lines.push(`- **Total Items**: ${sortedItems.length}`);
  lines.push("");

  if (sortedBatches.length > 0) {
    lines.push("## 批次 (Batches)");
    lines.push("");
    for (const batch of sortedBatches) {
      lines.push(
        `- **${batch.id}** ${formatSingleLine(batch.title)} \`[${batch.state}]\``,
      );
      if (batch.rationale.trim().length > 0) {
        lines.push(`  - **理由**: ${formatSingleLine(batch.rationale)}`);
      }
      if (batch.sharedApproach.trim().length > 0) {
        lines.push(
          `  - **共同方案**: ${formatSingleLine(batch.sharedApproach)}`,
        );
      }
    }
    lines.push("");
  }

  for (const section of MARKDOWN_STATE_SECTIONS) {
    const topLevelInSection = sortedItems.filter(
      (item) =>
        item.state === section.state
        && (item.parentId === null || !itemIds.has(item.parentId)),
    );
    const orphanChildrenInSection = sortedItems.filter((item) => {
      if (item.state !== section.state || item.parentId === null) {
        return false;
      }
      const parent = sortedItems.find((p) => p.id === item.parentId);
      return parent !== undefined && parent.state !== section.state;
    });

    if (
      topLevelInSection.length === 0
      && orphanChildrenInSection.length === 0
    ) {
      continue;
    }

    lines.push(`## ${section.heading}`);
    lines.push("");

    for (const item of topLevelInSection) {
      lines.push(
        ...renderItemLines(
          item,
          latestHandoffs.get(item.id),
          latestDeliveries.get(item.id),
          "",
        ),
      );
      const children = childrenByParent.get(item.id) ?? [];
      for (const child of children) {
        lines.push(
          ...renderItemLines(
            child,
            latestHandoffs.get(child.id),
            latestDeliveries.get(child.id),
            "  ",
          ),
        );
      }
    }

    if (orphanChildrenInSection.length > 0) {
      for (const child of orphanChildrenInSection) {
        const rendered = renderItemLines(
          child,
          latestHandoffs.get(child.id),
          latestDeliveries.get(child.id),
          "",
        );
        if (rendered[0] !== undefined && child.parentId !== null) {
          rendered[0] = `${rendered[0]} _(parent: ${child.parentId})_`;
        }
        lines.push(...rendered);
      }
    }

    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
