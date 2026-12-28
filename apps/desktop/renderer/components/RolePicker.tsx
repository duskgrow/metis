import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, Lock, Settings2, Shield } from "lucide-react";
import {
  METIS_BUILTIN_ROLE_LABELS,
  formatMetisRoleLabel,
  resolveMetisRoleArchetype,
} from "@metis/protocol/roles";
import type { MetisRoleSpec, MetisSandboxLevel } from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";
import {
  formatRoleCostTierShortLabel,
  formatRoleStageShortTag,
  formatSandboxLabel,
} from "./role-display-utils";

export const FALLBACK_DEFAULT_ROLE: MetisRoleSpec = {
  schemaVersion: 1,
  id: "orchestrator",
  name: METIS_BUILTIN_ROLE_LABELS.orchestrator!,
  description: "默认任务主控与工程编排角色，支持读写工作区与按需审批",
  source: "builtin",
  isDefault: true,
  capabilities: ["fs.read", "fs.write", "terminal.exec", "search.code"],
  permissions: {
    sandbox: "workspace-write",
    onAsk: "prompt",
  },
  prompt: "",
};

export function formatSandboxBadge(sandbox: MetisSandboxLevel): string {
  return formatSandboxLabel(sandbox);
}

export interface RolePickerProps {
  readonly roles: readonly MetisRoleSpec[];
  readonly activeRoleId: string;
  readonly displayName: string;
  readonly isLocked: boolean;
  readonly disabled?: boolean;
  readonly pulse?: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSelectRole: (roleId: string) => void;
  readonly onOpenRoleSettings?: () => void;
  readonly onReturnFocus?: () => void;
}

export function RolePicker({
  roles,
  activeRoleId,
  displayName,
  isLocked,
  disabled = false,
  pulse = false,
  open,
  onOpenChange,
  onSelectRole,
  onOpenRoleSettings,
  onReturnFocus,
}: RolePickerProps) {
  const [hiIdx, setHiIdx] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const rolesRef = useRef(roles);
  rolesRef.current = roles;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const onReturnFocusRef = useRef(onReturnFocus);
  onReturnFocusRef.current = onReturnFocus;

  useRegisterOverlay(open);

  const activeRole = roles.find((r) => r.id === activeRoleId);
  const activeSandbox: MetisSandboxLevel =
    activeRole?.permissions.sandbox ?? "workspace-write";
  const sandboxLabel = formatSandboxBadge(activeSandbox);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    if (!isLocked) {
      const curIdx = rolesRef.current.findIndex((r) => r.id === activeRoleId);
      setHiIdx(curIdx >= 0 ? curIdx : 0);
    }
    const timer = window.setTimeout(() => {
      popoverRef.current?.focus();
    }, 0);
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onOpenChangeRef.current(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      if (
        document.querySelector(".modal-backdrop") ||
        (e.target instanceof Element &&
          e.target.closest('[role="dialog"][aria-modal="true"]'))
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onOpenChangeRef.current(false);
      onReturnFocusRef.current?.();
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, isLocked, activeRoleId]);

  const clampedIdx =
    roles.length === 0 ? -1 : Math.min(Math.max(0, hiIdx), roles.length - 1);

  const closeAndFocus = () => {
    onOpenChange(false);
    onReturnFocus?.();
  };

  const commitRole = (roleId: string) => {
    onSelectRole(roleId);
    closeAndFocus();
  };

  const onSelectableKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeAndFocus();
      return;
    }
    if (roles.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHiIdx((i) => (i < 0 ? 0 : (i + 1) % roles.length));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setHiIdx((i) => (i < 0 ? roles.length - 1 : (i - 1 + roles.length) % roles.length));
      return;
    }
    if (e.key === "Home") {
      e.preventDefault();
      setHiIdx(0);
      return;
    }
    if (e.key === "End") {
      e.preventDefault();
      setHiIdx(roles.length - 1);
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      if (
        e.target instanceof Element &&
        e.target.closest('[data-testid="role-picker-manage"]')
      ) {
        return;
      }
      const target = clampedIdx >= 0 ? roles[clampedIdx] : undefined;
      if (!target) return;
      e.preventDefault();
      commitRole(target.id);
    }
  };

  const effectiveDisplayName =
    displayName?.trim() || formatMetisRoleLabel(activeRoleId, roles);

  const triggerTitle = isLocked
    ? `角色：${effectiveDisplayName}（${sandboxLabel} · 会话创建后已锁定，点击查看详情）`
    : roles.length > 1
      ? `角色：${effectiveDisplayName}（${sandboxLabel} · ⇧Tab 切换）`
      : `角色：${effectiveDisplayName}（${sandboxLabel}）`;

  const hasSemanticDot =
    activeSandbox === "read-only" || activeSandbox === "unrestricted";

  return (
    <div className="pop-anchor" ref={rootRef}>
      <button
        type="button"
        className={`composer-chip role-chip${isLocked ? " is-locked" : ""}${pulse ? " role-pulse" : ""}${activeSandbox === "unrestricted" ? " is-unrestricted" : ""}`}
        disabled={!isLocked && disabled}
        onClick={() => onOpenChange(!open)}
        title={triggerTitle}
        aria-label={triggerTitle}
        aria-haspopup={isLocked ? "dialog" : "listbox"}
        aria-expanded={open}
        data-testid="role-picker-trigger"
        data-role-id={activeRoleId}
        data-role-locked={isLocked ? "true" : "false"}
      >
        {hasSemanticDot ? (
          <span
            className={`role-chip-dot sandbox-${activeSandbox}`}
            aria-hidden="true"
          />
        ) : (
          <Shield size={12} className="role-chip-icon" aria-hidden="true" />
        )}
        <span className="role-chip-label">{effectiveDisplayName}</span>
        {isLocked ? (
          <Lock size={11} className="role-chip-lock" aria-hidden="true" />
        ) : (
          <ChevronDown size={11} className="mep-chevron" aria-hidden="true" />
        )}
      </button>

      {open && !isLocked && (
        <div
          ref={popoverRef}
          tabIndex={-1}
          className="popover-menu role-popover"
          data-testid="role-picker-popover"
          onKeyDown={onSelectableKeyDown}
        >
          <div className="popover-label role-popover-head">
            <span>选择角色</span>
            {roles.length > 1 && <span className="kbd mono">⇧Tab</span>}
          </div>
          <div
            className="role-popover-list"
            role="listbox"
            aria-label="选择会话角色"
          >
            {roles.map((role, idx) => {
              const selected = role.id === activeRoleId;
              const highlighted = idx === clampedIdx;
              const archetype = resolveMetisRoleArchetype(role);
              const stageShort = formatRoleStageShortTag(archetype);
              const costShort = formatRoleCostTierShortLabel(role.dispatch?.costTier);
              return (
                <button
                  key={role.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`popover-item role-option${highlighted ? " active" : ""}`}
                  data-testid={`role-option-${role.id}`}
                  onMouseEnter={() => setHiIdx(idx)}
                  onClick={() => commitRole(role.id)}
                >
                  <span className="role-option-main">
                    <span className="role-option-head">
                      <span className="role-option-label">
                        {formatMetisRoleLabel(role.id, role.name)}
                      </span>
                      <span className="role-stage-micro" data-archetype={archetype}>
                        {stageShort}
                      </span>
                      {costShort && (
                        <span className="role-cost-micro" data-cost-tier={role.dispatch?.costTier}>
                          {costShort}
                        </span>
                      )}
                      <span
                        className={`role-sandbox-badge sandbox-${role.permissions.sandbox}`}
                      >
                        {formatSandboxBadge(role.permissions.sandbox)}
                      </span>
                    </span>
                    {role.description && (
                      <span className="role-option-desc">
                        {role.description}
                      </span>
                    )}
                  </span>
                  {selected && (
                    <Check
                      size={12}
                      className="effort-option-check"
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </div>
          {onOpenRoleSettings && (
            <>
              <div className="popover-sep" />
              <button
                type="button"
                className="popover-item role-manage-link"
                data-testid="role-picker-manage"
                onClick={() => {
                  onOpenChange(false);
                  onOpenRoleSettings();
                }}
              >
                <Settings2 size={12} aria-hidden="true" />
                <span>管理角色...</span>
              </button>
            </>
          )}
        </div>
      )}

      {open && isLocked && (
        <div
          ref={popoverRef}
          tabIndex={-1}
          role="dialog"
          aria-label="当前会话角色"
          className="popover-menu role-popover role-popover-readonly"
          data-testid="role-picker-popover"
        >
          <div className="session-options-head">
            <span className="session-options-title">{effectiveDisplayName}</span>
            <span className={`role-sandbox-badge sandbox-${activeSandbox}`}>
              {sandboxLabel}
            </span>
          </div>
          {activeRole?.description && (
            <p className="role-readonly-desc">{activeRole.description}</p>
          )}
          <div className="role-readonly-note">
            <Lock size={11} aria-hidden="true" />
            <span>角色在会话创建时锁定，新建会话可切换</span>
          </div>
          {onOpenRoleSettings && (
            <>
              <div className="popover-sep" />
              <button
                type="button"
                className="popover-item role-manage-link"
                data-testid="role-picker-manage"
                onClick={() => {
                  onOpenChange(false);
                  onOpenRoleSettings();
                }}
              >
                <Settings2 size={12} aria-hidden="true" />
                <span>管理角色...</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
