import {
  sanitizeExternalElicitationUrl,
  type HostElicitationFieldSchema,
  type HostElicitationFormSchema,
} from "@metis/protocol/runtime";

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
