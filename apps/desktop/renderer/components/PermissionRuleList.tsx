import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Lock, ShieldAlert, Trash2 } from "lucide-react";
import type { MetisCapabilityId, MetisPermissionRule } from "../bridge/types";
import { MetisSelect } from "./primitives/index";
import {
  EFFECT_OPTIONS,
  MATCH_FIELD_OPTIONS,
  defaultMatchFieldForCapability,
  editableRowToRule,
  effectPillModifier,
  formatCapabilityLabel,
  formatEffectLabel,
  formatPreservedMatchExtras,
  formatRuleMatchSummary,
  getCapabilityOptionsForRule,
  type EditableRuleRow,
  type RuleMatchField,
} from "./role-display-utils";

const PROTECTED_CONFIG_WRITE_OPS = [
  "write_role",
  "write_permissions",
  "write_env",
  "write_skill",
] as const;

function configOpPatternMatches(pattern: string, op: string): boolean {
  const norm = pattern.trim().toLowerCase();
  if (!norm) return false;
  if (norm === "*") return true;
  const escaped = norm.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(op.toLowerCase());
}

function ruleCoversConfigWriteOp(
  rule: Pick<MetisPermissionRule, "capability" | "effect" | "match">,
  op: (typeof PROTECTED_CONFIG_WRITE_OPS)[number],
): boolean {
  if (rule.capability !== "metis.config") return false;
  if (rule.effect !== "ask_strict" && rule.effect !== "deny") return false;
  const ops = rule.match?.configOps;
  if (!ops || ops.length === 0) return true;
  return ops.some((pat) => configOpPatternMatches(pat, op));
}

/**
 * Returns row keys whose removal or downgrade below `ask_strict`/`deny` would
 * leave at least one protected `metis.config` write op uncovered by other rows.
 */
export function getEssentialConfigRedlineKeys(
  rows: readonly EditableRuleRow[],
): ReadonlySet<string> {
  const previews = rows.map((row) => ({
    key: row.key,
    rule: editableRowToRule(row),
  }));
  const essential = new Set<string>();
  for (const op of PROTECTED_CONFIG_WRITE_OPS) {
    let soleKey: string | null = null;
    let count = 0;
    for (const entry of previews) {
      if (ruleCoversConfigWriteOp(entry.rule, op)) {
        count += 1;
        soleKey = entry.key;
        if (count > 1) break;
      }
    }
    if (count === 1 && soleKey !== null) {
      essential.add(soleKey);
    }
  }
  return essential;
}

export function isEssentialConfigRedlineRow(
  rows: readonly EditableRuleRow[],
  targetKey: string,
): boolean {
  return getEssentialConfigRedlineKeys(rows).has(targetKey);
}

export interface PermissionRuleListProps {
  readonly rows: readonly EditableRuleRow[];
  readonly readOnly?: boolean;
  readonly showProtectedLock?: boolean;
  readonly emptyText: string;
  readonly autoExpandKey?: string | null;
  readonly onUpdate: (key: string, patch: Partial<EditableRuleRow>) => void;
  readonly onRemove: (key: string) => void;
  readonly ariaPrefix?: string;
}

export function PermissionRuleSummaryList({ rules }: { readonly rules: readonly MetisPermissionRule[] }) {
  return (
    <div className="st-list">
      {rules.map((rule, idx) => {
        const isRedline = rule.effect === "deny" || rule.effect === "ask_strict";
        const matchSummary = formatRuleMatchSummary(rule);
        return (
          <div key={`${rule.capability}-${rule.effect}-${idx}`} className="st-rule-row st-rule-row-readonly">
            <span className={`st-pill ${effectPillModifier(rule.effect)}`}>
              {isRedline && <ShieldAlert size={10} aria-hidden="true" />}
              <span>{formatEffectLabel(rule.effect)}</span>
            </span>
            <span className="st-rule-cap" title={rule.capability}>{formatCapabilityLabel(rule.capability)}</span>
            <span className="st-rule-match mono" title={matchSummary}>{matchSummary}</span>
            {rule.reason && <span className="st-rule-reason" title={rule.reason}>{rule.reason}</span>}
          </div>
        );
      })}
    </div>
  );
}

export function PermissionRuleList({
  rows,
  readOnly = false,
  showProtectedLock = false,
  emptyText,
  autoExpandKey,
  onUpdate,
  onRemove,
  ariaPrefix = "规则",
}: PermissionRuleListProps) {
  const [expandedKey, setExpandedKey] = useState<string | null>(() => autoExpandKey ?? null);

  useEffect(() => {
    if (autoExpandKey) setExpandedKey(autoExpandKey);
  }, [autoExpandKey]);

  if (rows.length === 0) return <div className="st-muted">{emptyText}</div>;

  const essentialRedlineKeys = showProtectedLock
    ? getEssentialConfigRedlineKeys(rows)
    : null;

  return (
    <div className="st-list">
      {rows.map((row) => {
        const previewRule = editableRowToRule(row);
        const isExpanded = expandedKey === row.key;
        const isRedline = row.effect === "deny" || row.effect === "ask_strict";
        const isProtected = Boolean(essentialRedlineKeys?.has(row.key));
        const lockConfigFields = isProtected;
        const matchSummary = formatRuleMatchSummary(previewRule);
        const preservedExtras = formatPreservedMatchExtras(row);
        const activeMatch = MATCH_FIELD_OPTIONS.find((m) => m.id === row.matchField) ?? MATCH_FIELD_OPTIONS[0]!;
        const toggleExpand = () => setExpandedKey((cur) => (cur === row.key ? null : row.key));

        return (
          <div
            key={row.key}
            className={`st-rule-item ${isExpanded ? "expanded" : ""}`}
            data-protected-redline={isProtected ? "true" : undefined}
          >
            <div className="st-rule-row">
              <button type="button" className="st-rule-summary" aria-expanded={isExpanded} onClick={toggleExpand}>
                <span className={`st-pill ${effectPillModifier(row.effect)}`}>
                  {isRedline && <ShieldAlert size={10} aria-hidden="true" />}
                  <span>{formatEffectLabel(row.effect)}</span>
                </span>
                <span className="st-rule-cap" title={row.capability}>{formatCapabilityLabel(row.capability)}</span>
                <span className="st-rule-match mono" title={matchSummary}>{matchSummary}</span>
                {row.reason && <span className="st-rule-reason" title={row.reason}>{row.reason}</span>}
              </button>
              <div className="st-row-ctrl">
                {isProtected && (
                  <span
                    className="st-pill danger"
                    data-testid="baseline-protected-redline-badge"
                    title="内置配置写入安全红线不可删除，且不可降级到严格确认以下"
                  >
                    <Lock size={10} aria-hidden="true" />
                    <span>安全红线</span>
                  </span>
                )}
                <button type="button" className="st-ghost-btn" aria-expanded={isExpanded} onClick={toggleExpand}>
                  <span>{isExpanded ? "收起" : "编辑"}</span>
                  {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  disabled={readOnly || isProtected}
                  title={isProtected ? "安全红线规则不可删除" : "移除规则"}
                  aria-label={`移除${ariaPrefix} ${formatCapabilityLabel(row.capability)}`}
                  onClick={() => onRemove(row.key)}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>

            {isExpanded && (
              <div className="st-rule-drawer">
                <div className="st-field-grid">
                  <label className="st-field-label">能力</label>
                  <MetisSelect
                    className="st-select st-field-grow"
                    aria-label={`${ariaPrefix}能力`}
                    size="sm"
                    disabled={readOnly || lockConfigFields}
                    value={row.capability}
                    options={getCapabilityOptionsForRule(row.capability).map((c) => ({
                      value: c.id as MetisCapabilityId,
                      label: c.label === c.id ? c.id : `${c.label} (${c.id})`,
                    }))}
                    onChange={(nextCap) => {
                      onUpdate(row.key, {
                        capability: nextCap,
                        matchField: defaultMatchFieldForCapability(nextCap),
                      });
                    }}
                  />

                  <span className="st-field-label">权限效果</span>
                  <div className="st-seg" role="group" aria-label={`${ariaPrefix}权限效果`}>
                    {EFFECT_OPTIONS.map((eff) => {
                      const blocked = isProtected && (eff.id === "allow" || eff.id === "ask");
                      return (
                        <button
                          key={eff.id}
                          type="button"
                          disabled={readOnly || blocked}
                          title={blocked ? "安全红线不可降级到严格确认以下" : undefined}
                          className={row.effect === eff.id ? "active" : ""}
                          onClick={() => onUpdate(row.key, { effect: eff.id })}
                        >
                          {eff.label}
                        </button>
                      );
                    })}
                  </div>

                  <label className="st-field-label">匹配条件</label>
                  <div className="st-inline-form st-field-grow">
                    <MetisSelect
                      className="st-select st-rule-match-select"
                      aria-label={`${ariaPrefix}匹配类型`}
                      size="sm"
                      minMenuWidth={132}
                      disabled={readOnly || lockConfigFields}
                      value={row.matchField}
                      options={MATCH_FIELD_OPTIONS.map((opt) => ({
                        value: opt.id as RuleMatchField,
                        label: opt.label,
                      }))}
                      onChange={(nextField) => onUpdate(row.key, { matchField: nextField })}
                    />
                    <input
                      type="text"
                      className="st-input st-input-grow mono"
                      aria-label={`${ariaPrefix}匹配模式`}
                      disabled={readOnly || lockConfigFields}
                      value={row.patternText}
                      placeholder={activeMatch.placeholder}
                      onChange={(e) => onUpdate(row.key, { patternText: e.target.value })}
                    />
                  </div>

                  {preservedExtras && (
                    <>
                      <span className="st-field-label">附加条件</span>
                      <span className="st-row-desc mono">{preservedExtras}</span>
                    </>
                  )}

                  <label className="st-field-label">规则说明</label>
                  <input
                    type="text"
                    className="st-input st-field-grow"
                    aria-label={`${ariaPrefix}说明`}
                    disabled={readOnly}
                    value={row.reason}
                    placeholder="简短说明此规则的用途（可选）"
                    onChange={(e) => onUpdate(row.key, { reason: e.target.value })}
                  />
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
