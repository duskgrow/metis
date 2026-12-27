import {
  sanitizeExternalElicitationUrl,
  type HostElicitationFieldSchema,
  type HostElicitationFormSchema,
} from "@metis/protocol/runtime";
import type { QuestionAnswerDraft } from "../bridge/ask-question-semantics";
import type { PendingQuestionOption } from "../bridge/types-session";

export type ElicitationFormValues = Record<string, unknown>;

export interface ElicitationFormValidationResult {
  readonly valid: boolean;
  readonly errors: Readonly<Record<string, string>>;
  readonly content: Readonly<Record<string, unknown>>;
}

export interface InspectedElicitationUrl {
  readonly safe: boolean;
  readonly url?: string;
  readonly origin?: string;
  readonly host?: string;
  readonly remainder?: string;
  readonly protocol?: "https:" | "http:";
  readonly isLocalhost: boolean;
  readonly reason?: string;
}

export function inspectElicitationUrl(
  rawUrl: string | undefined,
): InspectedElicitationUrl {
  const check = sanitizeExternalElicitationUrl(rawUrl ?? "");
  if (!check.safe || !check.url) {
    return {
      safe: false,
      isLocalhost: false,
      reason: check.reason ?? "无效的外部链接",
    };
  }
  const origin = check.origin ?? "";
  const remainder =
    origin && check.url.startsWith(origin)
      ? check.url.slice(origin.length)
      : "";
  return {
    safe: true,
    url: check.url,
    origin,
    host: check.host,
    remainder,
    protocol: check.protocol,
    isLocalhost: check.isLocalhost === true,
  };
}

export function buildInitialElicitationValues(
  schema?: HostElicitationFormSchema,
): ElicitationFormValues {
  const initial: ElicitationFormValues = {};
  if (!schema?.properties) return initial;
  for (const [key, field] of Object.entries(schema.properties)) {
    if (field.default !== undefined) {
      initial[key] = Array.isArray(field.default)
        ? [...field.default]
        : field.default;
      continue;
    }
    if (field.type === "boolean") {
      initial[key] = false;
    } else if (field.type === "array") {
      initial[key] = [];
    } else {
      initial[key] = "";
    }
  }
  return initial;
}

export function hasElicitationFormInput(
  schema: HostElicitationFormSchema | undefined,
  values: ElicitationFormValues,
): boolean {
  if (!schema?.properties) return false;
  const baseline = buildInitialElicitationValues(schema);
  for (const key of Object.keys(schema.properties)) {
    if (JSON.stringify(values[key] ?? null) !== JSON.stringify(baseline[key] ?? null)) {
      return true;
    }
  }
  return false;
}

function validateSingleField(
  field: HostElicitationFieldSchema,
  rawValue: unknown,
  isRequired: boolean,
): { readonly error?: string; readonly normalized?: unknown } {
  if (field.type === "boolean") {
    const boolVal = Boolean(rawValue);
    return { normalized: boolVal };
  }

  if (field.type === "array") {
    const arr = Array.isArray(rawValue)
      ? rawValue.filter((v): v is string => typeof v === "string")
      : [];
    if (isRequired && arr.length === 0) {
      return { error: "请至少选择一项" };
    }
    const allowed = field.items?.enum;
    if (allowed && allowed.length > 0) {
      const invalid = arr.find((item) => !allowed.includes(item));
      if (invalid !== undefined) {
        return { error: `包含无效选项：${invalid}` };
      }
    }
    return arr.length > 0 || isRequired ? { normalized: arr } : {};
  }

  if (field.type === "number" || field.type === "integer") {
    const strVal =
      typeof rawValue === "number"
        ? String(rawValue)
        : typeof rawValue === "string"
          ? rawValue.trim()
          : "";
    if (!strVal) {
      return isRequired ? { error: "此项为必填" } : {};
    }
    const parsed = Number(strVal);
    if (!Number.isFinite(parsed)) {
      return { error: "请输入有效数字" };
    }
    if (field.type === "integer" && !Number.isInteger(parsed)) {
      return { error: "请输入整数" };
    }
    if (field.minimum !== undefined && parsed < field.minimum) {
      return { error: `不能小于 ${field.minimum}` };
    }
    if (field.maximum !== undefined && parsed > field.maximum) {
      return { error: `不能大于 ${field.maximum}` };
    }
    return { normalized: parsed };
  }

  // string
  const text = typeof rawValue === "string" ? rawValue : "";
  const trimmed = field.format === "password" ? text : text.trim();
  if (!trimmed) {
    return isRequired ? { error: "此项为必填" } : {};
  }
  if (field.enum && field.enum.length > 0 && !field.enum.includes(trimmed)) {
    return { error: "请选择有效选项" };
  }
  if (field.minLength !== undefined && trimmed.length < field.minLength) {
    return { error: `长度至少为 ${field.minLength} 个字符` };
  }
  if (field.maxLength !== undefined && trimmed.length > field.maxLength) {
    return { error: `长度不能超过 ${field.maxLength} 个字符` };
  }
  if (field.format === "email") {
    const atIdx = trimmed.indexOf("@");
    if (atIdx <= 0 || atIdx >= trimmed.length - 1 || !trimmed.slice(atIdx + 1).includes(".")) {
      return { error: "请输入有效邮箱地址" };
    }
  } else if (field.format === "uri") {
    try {
      new URL(trimmed);
    } catch {
      return { error: "请输入有效 URL" };
    }
  }
  return { normalized: trimmed };
}

export function validateElicitationForm(
  schema: HostElicitationFormSchema | undefined,
  values: ElicitationFormValues,
): ElicitationFormValidationResult {
  const errors: Record<string, string> = {};
  const content: Record<string, unknown> = {};
  if (!schema?.properties) {
    return { valid: true, errors, content };
  }
  const requiredSet = new Set(schema.required ?? []);
  for (const [key, field] of Object.entries(schema.properties)) {
    const result = validateSingleField(field, values[key], requiredSet.has(key));
    if (result.error) {
      errors[key] = result.error;
    } else if (result.normalized !== undefined) {
      content[key] = result.normalized;
    }
  }
  return {
    valid: Object.keys(errors).length === 0,
    errors,
    content,
  };
}

/**
 * Orthogonal 3-state option toggle for AskUser choice cards:
 * - Multi-select: toggles `label` in `selected` without touching `custom`.
 * - Single-select: clicking an unselected option selects it while preserving
 *   `custom`; clicking an already-selected option deselects it (`selected: []`)
 *   so the user can submit a custom-only answer.
 */
export function applyQuestionOptionToggle(
  existing: QuestionAnswerDraft,
  label: string,
  isMultiSelect: boolean,
): QuestionAnswerDraft {
  const alreadySelected = existing.selected.includes(label);
  if (isMultiSelect) {
    const nextSelected = alreadySelected
      ? existing.selected.filter((item) => item !== label)
      : [...existing.selected, label];
    return {
      selected: nextSelected,
      custom: existing.custom,
    };
  }
  return {
    selected: alreadySelected ? [] : [label],
    custom: existing.custom,
  };
}

/**
 * Orthogonal custom/supplement text update: preserves `selected` in BOTH
 * single-select and multi-select modes.
 */
export function applyQuestionCustomInput(
  existing: QuestionAnswerDraft,
  custom: string,
): QuestionAnswerDraft {
  return {
    selected: existing.selected,
    custom,
  };
}

const COMPACT_TWO_COL_MAX_LABEL_LEN = 26;
const NARROW_SINGLE_COL_WIDTH_PX = 560;

/**
 * Adaptive layout selector for AskUser options:
 * Use a comfortable full-width single-column list when any option carries a
 * description (`detail`), has a label longer than 26 chars, has <= 1 option,
 * or the card container is narrower than 560px. Use a compact 2-column grid
 * only for short, detail-free options in wider viewports.
 */
export function shouldUseSingleColumnQuestionOptions(
  options: readonly PendingQuestionOption[],
  containerWidth?: number,
): boolean {
  if (options.length <= 1) return true;
  if (
    typeof containerWidth === "number" &&
    Number.isFinite(containerWidth) &&
    containerWidth > 0 &&
    containerWidth < NARROW_SINGLE_COL_WIDTH_PX
  ) {
    return true;
  }
  for (const opt of options) {
    if (opt.detail && opt.detail.trim().length > 0) return true;
    if (opt.label.trim().length > COMPACT_TWO_COL_MAX_LABEL_LEN) return true;
  }
  return false;
}

export function resolveQuestionCustomPlaceholder(
  hasOptions: boolean,
  selectedCount: number,
): string {
  if (!hasOptions) return "输入回答…";
  return selectedCount > 0
    ? "补充额外说明或约束（可选，将随所选方案一并发送）…"
    : "不选上方方案，直接输入自定义回答…";
}

export function resolveQuestionSubmitCopy(
  draft: QuestionAnswerDraft,
  isMultiSelect: boolean,
): { readonly label: string; readonly canSubmit: boolean } {
  const hasSelected = draft.selected.length > 0;
  const hasCustom = draft.custom.trim().length > 0;
  if (hasSelected && hasCustom) {
    return { label: "提交选择与补充", canSubmit: true };
  }
  if (hasSelected && !hasCustom) {
    return {
      label: isMultiSelect
        ? `提交选择 (${draft.selected.length})`
        : "提交选择",
      canSubmit: true,
    };
  }
  if (!hasSelected && hasCustom) {
    return { label: "提交自定义回答", canSubmit: true };
  }
  return { label: "提交选择", canSubmit: false };
}
