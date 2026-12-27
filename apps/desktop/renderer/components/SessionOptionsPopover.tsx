import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, RotateCcw, SlidersHorizontal } from "lucide-react";
import {
  countNonDefaultConfigOptions,
  isConfigOptionNonDefault,
  partitionSessionConfigOptions,
} from "@metis/client-core/config-options";
import type { HostSessionConfigOption } from "@metis/protocol/runtime";
import { useRegisterOverlay } from "../keyboard/context";
import { MetisSelect } from "./primitives/index";

export interface SessionOptionsPopoverProps {
  readonly sessionId: string;
  readonly configOptions?: readonly HostSessionConfigOption[];
  readonly disabled?: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onUpdateOption?: (
    configId: string,
    value: string | boolean,
  ) => Promise<{ ok: boolean; error?: string } | void> | void;
  readonly onReturnFocus?: () => void;
  readonly shortcutHint?: string;
}

export function SessionOptionsPopover({
  sessionId,
  configOptions,
  disabled = false,
  open,
  onOpenChange,
  onUpdateOption,
  onReturnFocus,
  shortcutHint = "g o",
}: SessionOptionsPopoverProps) {
  const extra = useMemo(
    () => partitionSessionConfigOptions(configOptions).extra,
    [configOptions],
  );
  const nonDefaultCount = useMemo(
    () => countNonDefaultConfigOptions(extra),
    [extra],
  );
  const resettableOptions = useMemo(
    () =>
      extra.filter(
        (opt) =>
          opt.defaultValue !== undefined && isConfigOptionNonDefault(opt),
      ),
    [extra],
  );

  const [savingById, setSavingById] = useState<Record<string, boolean>>({});
  const [errorsById, setErrorsById] = useState<Record<string, string>>({});
  const [resetting, setResetting] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useRegisterOverlay(open && extra.length > 0);

  // Reset inline error states when switching sessions
  useEffect(() => {
    setSavingById({});
    setErrorsById({});
    setResetting(false);
  }, [sessionId]);

  // Listen to `g o` chord toggle event
  useEffect(() => {
    if (extra.length === 0 || typeof window === "undefined") return;
    const onToggle = () => {
      onOpenChange(!openRef.current);
    };
    window.addEventListener("metis:session-options-toggle", onToggle);
    return () => {
      window.removeEventListener("metis:session-options-toggle", onToggle);
    };
  }, [extra.length, onOpenChange]);

  // Close on Escape (IME-safe) and return focus to composer
  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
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
      onOpenChange(false);
      onReturnFocus?.();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, onOpenChange, onReturnFocus]);

  if (extra.length === 0) return null;

  const applyOption = async (configId: string, nextValue: string | boolean) => {
    if (disabled || savingById[configId]) return;
    const targetSessionId = sessionId;
    setSavingById((prev) => ({ ...prev, [configId]: true }));
    setErrorsById((prev) => {
      if (!prev[configId]) return prev;
      const copy = { ...prev };
      delete copy[configId];
      return copy;
    });
    try {
      const res = await onUpdateOption?.(configId, nextValue);
      if (sessionIdRef.current !== targetSessionId) return;
      if (res && typeof res === "object" && "ok" in res && !res.ok) {
        setErrorsById((prev) => ({
          ...prev,
          [configId]: res.error || "更新选项失败",
        }));
      }
    } catch (err) {
      if (sessionIdRef.current !== targetSessionId) return;
      setErrorsById((prev) => ({
        ...prev,
        [configId]: err instanceof Error ? err.message : "更新选项失败",
      }));
    } finally {
      if (sessionIdRef.current === targetSessionId) {
        setSavingById((prev) => {
          const copy = { ...prev };
          delete copy[configId];
          return copy;
        });
      }
    }
  };

  const handleResetAll = async () => {
    if (disabled || resetting || resettableOptions.length === 0) return;
    setResetting(true);
    try {
      for (const opt of resettableOptions) {
        if (opt.defaultValue !== undefined) {
          await applyOption(opt.id, opt.defaultValue);
        }
      }
    } finally {
      setResetting(false);
    }
  };

  const triggerLabel =
    nonDefaultCount > 0
      ? `会话选项（${nonDefaultCount} 项已修改，${shortcutHint}）`
      : `会话选项（${shortcutHint}）`;

  return (
    <div
      className="pop-anchor session-options-anchor"
      data-testid="session-options-anchor"
    >
      <button
        type="button"
        className={`composer-chip session-options-trigger${open ? " active" : ""}${nonDefaultCount > 0 ? " has-overrides" : ""}`}
        onClick={() => onOpenChange(!open)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={triggerLabel}
        title={triggerLabel}
        data-testid="session-options-trigger"
      >
        <SlidersHorizontal
          size={13}
          className="session-options-icon"
          aria-hidden="true"
        />
        {nonDefaultCount > 0 && (
          <span
            className="session-options-badge tnum"
            data-testid="session-options-badge"
          >
            {nonDefaultCount}
          </span>
        )}
      </button>

      {open && (
        <div
          ref={popoverRef}
          className="popover-menu align-right session-options-popover"
          role="dialog"
          aria-label="会话选项"
          data-testid="session-options-popover"
        >
          <div className="session-options-head">
            <span className="session-options-title">会话选项</span>
            <div className="session-options-head-right">
              {resettableOptions.length > 0 && (
                <button
                  type="button"
                  className="session-options-reset-btn"
                  disabled={disabled || resetting}
                  onClick={() => void handleResetAll()}
                  title="重置已修改选项为默认值"
                  data-testid="session-options-reset-btn"
                >
                  <RotateCcw size={11} aria-hidden="true" />
                  <span>重置</span>
                </button>
              )}
              <kbd className="session-options-kbd mono">{shortcutHint}</kbd>
            </div>
          </div>

          <div className="session-options-list">
            {extra.map((opt) => {
              const saving = Boolean(savingById[opt.id]);
              const error = errorsById[opt.id];
              const isModified = isConfigOptionNonDefault(opt);
              const choices = opt.options ?? [];

              return (
                <div
                  key={opt.id}
                  className={`session-option-row${isModified ? " is-modified" : ""}`}
                  data-option-id={opt.id}
                >
                  {opt.type === "boolean" ? (
                    <div className="session-option-bool-line">
                      <div className="session-option-copy">
                        <span className="session-option-name">
                          {opt.name}
                          {saving && (
                            <Loader2
                              size={11}
                              className="session-option-spin"
                              aria-hidden="true"
                            />
                          )}
                        </span>
                        {opt.description && (
                          <span className="session-option-desc">
                            {opt.description}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={opt.currentValue === true}
                        aria-label={opt.name}
                        disabled={disabled || saving}
                        className={`elicitation-switch${opt.currentValue === true ? " is-on" : ""}`}
                        onClick={() =>
                          void applyOption(opt.id, opt.currentValue !== true)
                        }
                        data-testid={`session-option-switch-${opt.id}`}
                      >
                        <span className="elicitation-switch-thumb" />
                      </button>
                    </div>
                  ) : (
                    <div className="session-option-select-block">
                      <div className="session-option-copy">
                        <span className="session-option-name">
                          {opt.name}
                          {saving && (
                            <Loader2
                              size={11}
                              className="session-option-spin"
                              aria-hidden="true"
                            />
                          )}
                        </span>
                        {opt.description && (
                          <span className="session-option-desc">
                            {opt.description}
                          </span>
                        )}
                      </div>
                      {choices.length > 0 && choices.length <= 3 ? (
                        <div
                          className="session-option-segments"
                          role="radiogroup"
                          aria-label={opt.name}
                          data-testid={`session-option-segments-${opt.id}`}
                        >
                          {choices.map((choice) => {
                            const active =
                              String(opt.currentValue) === choice.value;
                            return (
                              <button
                                key={choice.value}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                disabled={disabled || saving}
                                title={choice.description ?? choice.name}
                                className={`session-option-seg${active ? " active" : ""}`}
                                onClick={() => {
                                  if (!active) {
                                    void applyOption(opt.id, choice.value);
                                  }
                                }}
                              >
                                {choice.name}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <MetisSelect
                          className="session-option-select"
                          aria-label={opt.name}
                          size="sm"
                          value={String(opt.currentValue)}
                          disabled={disabled || saving}
                          options={choices.map((choice) => ({
                            value: choice.value,
                            label: choice.name,
                            ...(choice.description
                              ? { description: choice.description }
                              : {}),
                          }))}
                          onChange={(nextVal) => void applyOption(opt.id, nextVal)}
                          data-testid={`session-option-select-${opt.id}`}
                        />
                      )}
                    </div>
                  )}

                  {error && (
                    <div className="session-option-error" role="alert">
                      {error}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {disabled && (
            <div
              className="session-options-footnote"
              data-testid="session-options-offline-note"
            >
              主机离线，暂无法修改会话选项
            </div>
          )}
        </div>
      )}
    </div>
  );
}
