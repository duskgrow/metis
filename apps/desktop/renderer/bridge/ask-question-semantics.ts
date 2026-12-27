import type {
  HostElicitationFieldSchema,
  HostElicitationFormSchema,
} from "@metis/protocol/runtime";
import type {
  AcpElicitationFieldMapping,
  PendingQuestion,
  PendingQuestionItem,
  PendingQuestionOption,
} from "./types-session";

/**
 * Pure 3-state semantic answer encoding & parsing helpers for Metis AskUser
 * (DSH `AskUserQuestion` and ACP `elicitation` choice questions).
 *
 * Guarantees unambiguous model-readable encoding across all three legal states:
 *   - State A (`preset_only`): preset option(s) selected, no supplement text
 *   - State B (`preset_with_supplement`): preset option(s) selected + custom supplement
 *   - State C (`custom_only`): no preset option selected, custom free-text only
 */

export type SemanticQuestionAnswerKind =
  | "preset_only"
  | "preset_with_supplement"
  | "custom_only"
  | "empty";

export interface QuestionAnswerDraft {
  readonly selected: readonly string[];
  readonly custom: string;
}

export interface QuestionItemLike {
  readonly id: string;
  readonly question?: string;
  readonly header?: string;
  readonly multiSelect?: boolean;
  readonly options?: readonly {
    readonly key?: string;
    readonly label: string;
    readonly detail?: string;
  }[];
}

export interface StructuredSemanticQuestionAnswer {
  readonly kind: SemanticQuestionAnswerKind;
  readonly selected: readonly string[];
  readonly custom?: string;
}

export interface FormattedSemanticQuestionAnswer {
  readonly questionId: string;
  readonly question?: string;
  readonly header?: string;
  readonly kind: SemanticQuestionAnswerKind;
  readonly selected: readonly string[];
  readonly custom?: string;
  /** Unambiguous model-readable semantic string explicitly encoding State A / B / C. */
  readonly modelText: string;
  /** Structured receipt payload safe to persist & render without brittle string splitting. */
  readonly structured: StructuredSemanticQuestionAnswer;
}

export interface MultiQuestionSemanticPayload {
  readonly answers: readonly FormattedSemanticQuestionAnswer[];
  readonly answersById: Readonly<Record<string, FormattedSemanticQuestionAnswer>>;
  readonly summaryText: string;
}

const SUPPLEMENT_GUIDANCE =
  "（请以所选选项为基础，同时结合并满足用户的补充说明）";
const CUSTOM_ONLY_GUIDANCE =
  "（用户未采纳任何预设选项，请直接按此自定义要求执行）";

const SEMANTIC_SELECTED_RE = /^\[Selected Options?\]:\s*(.+)$/i;
const SEMANTIC_SUPPLEMENT_RE =
  /^\[Additional User Supplement \/ Constraint\]:\s*(.+)$/i;
const SEMANTIC_CUSTOM_ONLY_RE =
  /^\[Custom Answer\s*[—-]\s*No Preset Option Selected\]:\s*(.+)$/i;

function normalizeSelectedList(raw: readonly string[] | undefined): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function stripGuidanceSuffix(text: string, suffix: string): string {
  const trimmed = text.trim();
  if (trimmed.endsWith(suffix)) {
    return trimmed.slice(0, trimmed.length - suffix.length).trim();
  }
  return trimmed;
}

/**
 * Format a single question's 3-state answer draft into an unambiguous
 * model-readable payload plus structured `{ kind, selected, custom }` metadata.
 */
export function formatSemanticQuestionAnswer(
  item: QuestionItemLike,
  draft: QuestionAnswerDraft,
): FormattedSemanticQuestionAnswer {
  const selected = normalizeSelectedList(draft.selected);
  const custom = typeof draft.custom === "string" ? draft.custom.trim() : "";

  const questionId = item.id.trim() || "question";
  const question = item.question?.trim() || undefined;
  const header = item.header?.trim() || undefined;

  if (selected.length === 0 && !custom) {
    return {
      questionId,
      ...(question ? { question } : {}),
      ...(header ? { header } : {}),
      kind: "empty",
      selected: [],
      modelText: "",
      structured: { kind: "empty", selected: [] },
    };
  }

  const tag = selected.length > 1 ? "[Selected Options]" : "[Selected Option]";
  const chosenText = selected.join(", ");

  if (selected.length > 0 && !custom) {
    const modelText = `${tag}: ${chosenText}`;
    return {
      questionId,
      ...(question ? { question } : {}),
      ...(header ? { header } : {}),
      kind: "preset_only",
      selected,
      modelText,
      structured: { kind: "preset_only", selected },
    };
  }

  if (selected.length > 0 && custom) {
    const modelText =
      `${tag}: ${chosenText}\n` +
      `[Additional User Supplement / Constraint]: ${custom}${SUPPLEMENT_GUIDANCE}`;
    return {
      questionId,
      ...(question ? { question } : {}),
      ...(header ? { header } : {}),
      kind: "preset_with_supplement",
      selected,
      custom,
      modelText,
      structured: {
        kind: "preset_with_supplement",
        selected,
        custom,
      },
    };
  }

  const modelText = `[Custom Answer — No Preset Option Selected]: ${custom}${CUSTOM_ONLY_GUIDANCE}`;
  return {
    questionId,
    ...(question ? { question } : {}),
    ...(header ? { header } : {}),
    kind: "custom_only",
    selected: [],
    custom,
    modelText,
    structured: {
      kind: "custom_only",
      selected: [],
      custom,
    },
  };
}

/**
 * Format a multi-question set of drafts into per-question semantic payloads plus
 * a combined summary string suitable for single-string DSH/ACP answer channels.
 */
export function formatMultiQuestionSemanticPayload(
  items: readonly QuestionItemLike[],
  draftsById: Readonly<Record<string, QuestionAnswerDraft>>,
): MultiQuestionSemanticPayload {
  const answers: FormattedSemanticQuestionAnswer[] = [];
  const answersById: Record<string, FormattedSemanticQuestionAnswer> = {};

  for (const item of items) {
    const draft = draftsById[item.id] ?? { selected: [], custom: "" };
    const formatted = formatSemanticQuestionAnswer(item, draft);
    answers.push(formatted);
    answersById[formatted.questionId] = formatted;
  }

  const nonEmpty = answers.filter((a) => a.kind !== "empty");
  let summaryText = "";
  if (nonEmpty.length === 1 && items.length <= 1) {
    summaryText = nonEmpty[0]!.modelText;
  } else if (nonEmpty.length > 0) {
    summaryText = nonEmpty
      .map((a, idx) => {
        const label = a.header || a.question || a.questionId;
        return `Q${idx + 1} (${label}):\n${a.modelText}`;
      })
      .join("\n\n");
  }

  return {
    answers,
    answersById,
    summaryText,
  };
}

/**
 * Parse a semantic 3-state model answer string back into structured
 * `{ kind, selected, custom }` fields (returns `null` for plain/unstructured text).
 */
export function parseSemanticQuestionAnswerText(
  rawText: string,
): StructuredSemanticQuestionAnswer | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/u);
  const firstLine = lines[0]?.trim() ?? "";

  const customOnlyMatch = SEMANTIC_CUSTOM_ONLY_RE.exec(firstLine);
  if (customOnlyMatch?.[1]) {
    const rest = [customOnlyMatch[1], ...lines.slice(1)].join("\n");
    const custom = stripGuidanceSuffix(rest, CUSTOM_ONLY_GUIDANCE);
    if (!custom) return null;
    return {
      kind: "custom_only",
      selected: [],
      custom,
    };
  }

  const selectedMatch = SEMANTIC_SELECTED_RE.exec(firstLine);
  if (selectedMatch?.[1]) {
    const isPlural = /^\[Selected Options\]:/i.test(firstLine);
    const rawChosen = selectedMatch[1].trim();
    const selected = isPlural
      ? normalizeSelectedList(rawChosen.split(/\s*,\s*/u))
      : rawChosen
        ? [rawChosen]
        : [];
    const secondLine = lines[1]?.trim() ?? "";
    const suppMatch = SEMANTIC_SUPPLEMENT_RE.exec(secondLine);
    if (suppMatch?.[1]) {
      const rest = [suppMatch[1], ...lines.slice(2)].join("\n");
      const custom = stripGuidanceSuffix(rest, SUPPLEMENT_GUIDANCE);
      if (selected.length > 0 && custom) {
        return {
          kind: "preset_with_supplement",
          selected,
          custom,
        };
      }
    }
    if (selected.length > 0) {
      return {
        kind: "preset_only",
        selected,
      };
    }
  }

  return null;
}

export interface ExtractedElicitationChoiceQuestions {
  readonly questions: PendingQuestionItem[];
  readonly acpFieldMap: AcpElicitationFieldMapping[];
}

const SYNTHETIC_OTHER_ENUM_RE =
  /^(?:other|其他|其它)(?:\s*[\(（][^()（）]*[\)）])?$/i;
const FORBIDDEN_CHOICE_FORM_FORMAT_RE =
  /^(?:password|secret|uri|url|email|date|date-time|time|hostname|ipv4|ipv6|uuid)$/i;
const FORBIDDEN_CHOICE_FIELD_NAME_RE =
  /(?:password|passwd|secret|token|api[_-]?key|credential)/i;
const GENERIC_SINGLE_OTHER_FIELD_RE =
  /^(?:other|other_text|other_answer|other_value|custom|custom_answer|custom_text|custom_option|supplement|note|notes|details|detail|explanation|free_text|freeform|additional|additional_notes|specify)$/i;

function isSyntheticOtherLabel(value: string, displayName?: string): boolean {
  if (SYNTHETIC_OTHER_ENUM_RE.test(value.trim())) return true;
  if (displayName && SYNTHETIC_OTHER_ENUM_RE.test(displayName.trim())) {
    return true;
  }
  return false;
}

function matchesPairedOtherFieldName(
  freeFieldName: string,
  choiceFieldName: string,
): boolean {
  const freeLower = freeFieldName.toLowerCase();
  const choiceLower = choiceFieldName.toLowerCase();
  const suffixes = [
    "_other",
    "other",
    "_custom",
    "custom",
    "_detail",
    "detail",
    "_details",
    "details",
    "_note",
    "note",
    "_notes",
    "notes",
    "_supplement",
    "supplement",
    "_explanation",
    "explanation",
    "_text",
    "text",
  ];
  for (const suffix of suffixes) {
    if (freeLower === `${choiceLower}${suffix}`) return true;
  }
  return false;
}

/**
 * Inspect an ACP `elicitation/create` JSON Schema (`mode: "form"`) and lift it
 * into structured `mode: "choice"` questions + `acpFieldMap` when it strictly
 * represents one or more choice questions (with optional paired `"other"` /
 * supplement text fields) and zero heterogeneous non-choice inputs
 * (`password`, `uri`, `number`, `integer`, `boolean`, or unpaired text fields).
 */
export function tryExtractChoiceQuestionsFromElicitationSchema(
  schema: HostElicitationFormSchema | undefined,
  message?: string,
): ExtractedElicitationChoiceQuestions | null {
  if (!schema || schema.type !== "object" || !schema.properties) {
    return null;
  }
  const entries = Object.entries(schema.properties);
  if (entries.length === 0) return null;

  interface CandidateChoiceField {
    readonly fieldName: string;
    readonly field: HostElicitationFieldSchema;
    readonly isMultiSelect: boolean;
    readonly rawEnumValues: readonly string[];
    readonly rawEnumNames?: readonly string[];
  }

  const choiceFields: CandidateChoiceField[] = [];
  const freeTextFields: Array<{
    readonly fieldName: string;
    readonly field: HostElicitationFieldSchema;
  }> = [];

  for (const [fieldName, field] of entries) {
    if (!field || typeof field !== "object") return null;
    if (
      field.type === "number" ||
      field.type === "integer" ||
      field.type === "boolean"
    ) {
      return null;
    }
    if (
      typeof field.format === "string" &&
      FORBIDDEN_CHOICE_FORM_FORMAT_RE.test(field.format.trim())
    ) {
      return null;
    }
    if (FORBIDDEN_CHOICE_FIELD_NAME_RE.test(fieldName)) {
      return null;
    }

    if (
      field.type === "string" &&
      Array.isArray(field.enum) &&
      field.enum.length > 0
    ) {
      const enumVals = field.enum
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim());
      if (enumVals.length === 0) return null;
      choiceFields.push({
        fieldName,
        field,
        isMultiSelect: false,
        rawEnumValues: enumVals,
        ...(Array.isArray(field.enumNames)
          ? { rawEnumNames: field.enumNames }
          : {}),
      });
      continue;
    }

    if (
      field.type === "array" &&
      Array.isArray(field.items?.enum) &&
      field.items.enum.length > 0
    ) {
      const enumVals = field.items.enum
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim());
      if (enumVals.length === 0) return null;
      choiceFields.push({
        fieldName,
        field,
        isMultiSelect: true,
        rawEnumValues: enumVals,
        ...(Array.isArray(field.items.enumNames)
          ? { rawEnumNames: field.items.enumNames }
          : {}),
      });
      continue;
    }

    if (field.type === "string") {
      freeTextFields.push({ fieldName, field });
      continue;
    }

    return null;
  }

  if (choiceFields.length === 0) return null;

  const otherFieldByChoice = new Map<string, string>();
  for (const free of freeTextFields) {
    let matchedChoice: string | undefined;
    for (const cf of choiceFields) {
      if (matchesPairedOtherFieldName(free.fieldName, cf.fieldName)) {
        matchedChoice = cf.fieldName;
        break;
      }
    }
    if (
      !matchedChoice &&
      choiceFields.length === 1 &&
      GENERIC_SINGLE_OTHER_FIELD_RE.test(free.fieldName)
    ) {
      matchedChoice = choiceFields[0]!.fieldName;
    }
    if (!matchedChoice || otherFieldByChoice.has(matchedChoice)) {
      return null;
    }
    otherFieldByChoice.set(matchedChoice, free.fieldName);
  }

  const questions: PendingQuestionItem[] = [];
  const acpFieldMap: AcpElicitationFieldMapping[] = [];
  const trimmedMsg = message?.trim() || undefined;

  for (const cf of choiceFields) {
    let otherEnumValue: string | undefined;
    const options: PendingQuestionOption[] = [];

    for (let i = 0; i < cf.rawEnumValues.length; i += 1) {
      const rawVal = cf.rawEnumValues[i]!;
      const rawDisplay =
        typeof cf.rawEnumNames?.[i] === "string" &&
        cf.rawEnumNames[i]!.trim().length > 0
          ? cf.rawEnumNames[i]!.trim()
          : undefined;
      if (isSyntheticOtherLabel(rawVal, rawDisplay)) {
        if (otherEnumValue === undefined) {
          otherEnumValue = rawVal;
        }
        continue;
      }
      options.push({
        key: rawVal,
        label: rawDisplay ?? rawVal,
        detail: "",
      });
    }

    if (options.length === 0) return null;

    const fieldTitle = cf.field.title?.trim() || undefined;
    const fieldDesc = cf.field.description?.trim() || undefined;
    const questionText =
      fieldDesc ||
      fieldTitle ||
      (choiceFields.length === 1 ? trimmedMsg : undefined) ||
      cf.fieldName;
    const header = fieldTitle || (choiceFields.length > 1 ? cf.fieldName : undefined);
    const otherField = otherFieldByChoice.get(cf.fieldName);

    questions.push({
      id: cf.fieldName,
      question: questionText,
      ...(header ? { header } : {}),
      options,
      ...(cf.isMultiSelect ? { multiSelect: true } : {}),
    });

    acpFieldMap.push({
      questionId: cf.fieldName,
      choiceField: cf.fieldName,
      ...(otherField ? { otherField } : {}),
      isMultiSelect: cf.isMultiSelect,
      ...(otherEnumValue !== undefined ? { otherEnumValue } : {}),
      rawEnumValues: [...cf.rawEnumValues],
    });
  }

  return { questions, acpFieldMap };
}

function mapSelectedLabelsToEnumValues(
  selected: readonly string[],
  questionItem: PendingQuestionItem | undefined,
  rawEnumValues: readonly string[],
): string[] {
  if (selected.length === 0) return [];
  const labelToKey = new Map<string, string>();
  if (questionItem) {
    for (const opt of questionItem.options) {
      labelToKey.set(opt.label, opt.key);
      labelToKey.set(opt.key, opt.key);
    }
  }
  const enumSet = new Set(rawEnumValues);
  return selected.map((sel) => {
    const mapped = labelToKey.get(sel);
    if (mapped && (enumSet.size === 0 || enumSet.has(mapped))) {
      return mapped;
    }
    return sel;
  });
}

/**
 * Build an ACP `elicitation` response `content` object from structured 3-state
 * AskUser answers, round-tripping `acpFieldMap` schema fields accurately when
 * the request was lifted from an ACP form schema.
 */
function tryParseStructuredJsonAnswers(
  rawText: string,
  question?: PendingQuestion | null,
): {
  readonly answers: readonly FormattedSemanticQuestionAnswer[];
  readonly summary?: string;
} | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (!Array.isArray(rec.answers)) return null;
    const rawItems = rec.answers.filter(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === "object" && !Array.isArray(entry)),
    );
    if (rawItems.length === 0) return null;

    const metaQuestions = question?.questions ?? [];
    const fieldMap = question?.acpFieldMap ?? [];
    const formatted: FormattedSemanticQuestionAnswer[] = [];

    for (let idx = 0; idx < rawItems.length; idx += 1) {
      const entry = rawItems[idx]!;
      const rawId =
        typeof entry.questionId === "string" && entry.questionId.trim()
          ? entry.questionId.trim()
          : typeof entry.id === "string" && entry.id.trim()
            ? entry.id.trim()
            : undefined;
      const matchedQuestion =
        (rawId ? metaQuestions.find((q) => q.id === rawId) : undefined) ??
        metaQuestions[idx];
      const matchedField =
        (rawId
          ? fieldMap.find(
              (f) => f.questionId === rawId || f.choiceField === rawId,
            )
          : undefined) ?? fieldMap[idx];
      const resolvedId =
        matchedField?.questionId ??
        matchedQuestion?.id ??
        rawId ??
        question?.id ??
        `question_${idx + 1}`;
      const selected = Array.isArray(entry.selected)
        ? entry.selected.filter((v): v is string => typeof v === "string")
        : [];
      const custom = typeof entry.custom === "string" ? entry.custom : "";
      const built = formatSemanticQuestionAnswer(
        {
          id: resolvedId,
          header: matchedQuestion?.header,
          question: matchedQuestion?.question ?? question?.prompt,
          multiSelect: matchedQuestion?.multiSelect,
        },
        { selected, custom },
      );
      if (built.kind !== "empty") {
        formatted.push(built);
      }
    }

    if (formatted.length === 0) return null;
    const summary =
      typeof rec.summary === "string" && rec.summary.trim()
        ? rec.summary.trim()
        : undefined;
    return { answers: formatted, ...(summary ? { summary } : {}) };
  } catch {
    return null;
  }
}

export function buildAcpElicitationChoiceContent(params: {
  readonly question?: PendingQuestion | null;
  readonly answers?: readonly FormattedSemanticQuestionAnswer[];
  readonly fallbackAnswerText?: string;
}): Record<string, unknown> {
  const question = params.question ?? undefined;
  const providedAnswers = (params.answers ?? []).filter(
    (a) => a.kind !== "empty",
  );

  let effectiveAnswers: readonly FormattedSemanticQuestionAnswer[] =
    providedAnswers;
  let parsedJsonSummary: string | undefined;
  let fallbackWasStructuredJson = false;

  if (effectiveAnswers.length === 0 && params.fallbackAnswerText?.trim()) {
    const parsedJson = tryParseStructuredJsonAnswers(
      params.fallbackAnswerText,
      question,
    );
    if (parsedJson) {
      effectiveAnswers = parsedJson.answers;
      parsedJsonSummary = parsedJson.summary;
      fallbackWasStructuredJson = true;
    } else {
      const parsed = parseSemanticQuestionAnswerText(params.fallbackAnswerText);
      const firstId =
        question?.acpFieldMap?.[0]?.questionId ??
        question?.questions?.[0]?.id ??
        question?.id ??
        "question";
      if (parsed && parsed.kind !== "empty") {
        effectiveAnswers = [
          {
            questionId: firstId,
            kind: parsed.kind,
            selected: parsed.selected,
            ...(parsed.custom ? { custom: parsed.custom } : {}),
            modelText: params.fallbackAnswerText.trim(),
            structured: parsed,
          },
        ];
      } else {
        effectiveAnswers = [
          formatSemanticQuestionAnswer(
            { id: firstId, question: question?.prompt },
            { selected: [], custom: params.fallbackAnswerText.trim() },
          ),
        ];
      }
    }
  } else if (params.fallbackAnswerText?.trim()) {
    const parsedJson = tryParseStructuredJsonAnswers(
      params.fallbackAnswerText,
      question,
    );
    if (parsedJson) {
      parsedJsonSummary = parsedJson.summary;
      fallbackWasStructuredJson = true;
    }
  }

  const summary =
    parsedJsonSummary ||
    (!fallbackWasStructuredJson && params.fallbackAnswerText?.trim()) ||
    (effectiveAnswers.length === 1
      ? effectiveAnswers[0]!.modelText
      : effectiveAnswers
          .map((a, idx) => {
            const label = a.header || a.question || a.questionId;
            return `Q${idx + 1} (${label}):\n${a.modelText}`;
          })
          .join("\n\n"));

  const structuredList = effectiveAnswers.map((a) => ({
    questionId: a.questionId,
    kind: a.kind,
    selected: [...a.selected],
    ...(a.custom ? { custom: a.custom } : {}),
    modelText: a.modelText,
  }));

  const fieldMap = question?.acpFieldMap;
  if (fieldMap && fieldMap.length > 0) {
    const content: Record<string, unknown> = {};
    const byId = new Map<string, FormattedSemanticQuestionAnswer>();
    for (const ans of effectiveAnswers) {
      byId.set(ans.questionId, ans);
    }

    for (let idx = 0; idx < fieldMap.length; idx += 1) {
      const mapping = fieldMap[idx]!;
      const ans =
        byId.get(mapping.questionId) ??
        (fieldMap.length === 1 ? effectiveAnswers[0] : effectiveAnswers[idx]);
      if (!ans || ans.kind === "empty") continue;

      const qItem = question?.questions?.find(
        (q) => q.id === mapping.questionId,
      );
      const enumVals = mapSelectedLabelsToEnumValues(
        ans.selected,
        qItem,
        mapping.rawEnumValues,
      );

      if (ans.kind === "preset_only") {
        content[mapping.choiceField] = mapping.isMultiSelect
          ? enumVals
          : enumVals[0];
      } else if (ans.kind === "preset_with_supplement") {
        content[mapping.choiceField] = mapping.isMultiSelect
          ? enumVals
          : enumVals[0];
        if (mapping.otherField) {
          content[mapping.otherField] = ans.custom ?? "";
        } else if (ans.custom) {
          content[`${mapping.choiceField}_supplement`] = ans.custom;
        }
      } else if (ans.kind === "custom_only") {
        const customText = ans.custom ?? "";
        if (mapping.otherEnumValue !== undefined) {
          content[mapping.choiceField] = mapping.isMultiSelect
            ? [mapping.otherEnumValue]
            : mapping.otherEnumValue;
          if (mapping.otherField) {
            content[mapping.otherField] = customText;
          } else {
            content[`${mapping.choiceField}_custom`] = customText;
          }
        } else if (mapping.otherField) {
          content[mapping.otherField] = customText;
        } else {
          content[mapping.choiceField] = mapping.isMultiSelect
            ? [customText]
            : customText;
        }
      }
    }

    if (summary) {
      content.summary = summary;
    }
    if (structuredList.length > 0) {
      content.answers = structuredList;
    }
    return content;
  }

  return {
    answer: summary,
    ...(summary ? { summary } : {}),
    ...(structuredList.length > 0 ? { answers: structuredList } : {}),
  };
}
