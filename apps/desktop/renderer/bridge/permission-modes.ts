import type { PermissionMode } from "./types";

const MODES: readonly PermissionMode[] = [
  "plan",
  "default",
  "auto-edit",
  "full-access",
];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim().toLowerCase() : undefined;

export function normalizePermissionMode(
  value: unknown,
): PermissionMode | undefined {
  const lower = str(value);
  if (!lower) return undefined;
  return MODES.find((mode) => mode === lower);
}

/**
 * Map DSH permission preset names (including legacy upstream names that may
 * still be recorded in older Session logs) to Metis permission modes.
 */
export function mapDshPermissionPreset(
  value: unknown,
): PermissionMode | undefined {
  const lower = str(value);
  if (!lower) return undefined;
  switch (lower) {
    case "plan":
    case "read-only":
      return "plan";
    case "default":
    case "workspace-write":
      return "default";
    case "auto-edit":
      return "auto-edit";
    case "full-access":
    case "danger-full-access":
      return "full-access";
    default:
      return undefined;
  }
}

/** Map an ACP engine's `mode` config-option value to a Metis permission mode. */
export function mapAcpModeValue(value: unknown): PermissionMode | undefined {
  const lower = str(value);
  if (!lower) return undefined;
  switch (lower) {
    case "plan":
      return "plan";
    case "default":
    case "ask":
    case "standard":
      return "default";
    case "accept-edits":
    case "acceptedits":
    case "accept_edits":
    case "auto-edit":
    case "auto_edit":
      return "auto-edit";
    case "auto":
    case "full-access":
    case "full_access":
    case "danger-full-access":
    case "danger_full_access":
    case "bypasspermissions":
    case "yolo":
      return "full-access";
    default:
      return undefined;
  }
}

export function findAcpModeConfigOption(
  options: unknown[],
): Record<string, unknown> | undefined {
  for (const option of options) {
    if (!isRecord(option)) continue;
    const id = str(option.id);
    const category = str(option.category);
    if (
      id === "mode" ||
      id === "permission_mode" ||
      id === "approval_mode" ||
      category === "mode"
    ) {
      return option;
    }
  }
  return undefined;
}

export function mapAcpConfigOptionsToMode(
  options: unknown,
): PermissionMode | undefined {
  if (!Array.isArray(options)) return undefined;
  const modeOption = findAcpModeConfigOption(options);
  return modeOption ? mapAcpModeValue(modeOption.currentValue) : undefined;
}
