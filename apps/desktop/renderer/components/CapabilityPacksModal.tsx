import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, Package, Trash2, X } from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type { CapabilityPackDto, CapabilityPackId } from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";
import {
  DEFAULT_CAPABILITY_PACKS,
  formatPackSlotLabel,
} from "./bridge-view-utils";

export interface CapabilityPacksModalProps {
  readonly open: boolean;
  readonly nodeId: string;
  readonly packs: readonly CapabilityPackDto[];
  readonly onClose: () => void;
  readonly onPacksChanged?: (packs: readonly CapabilityPackDto[]) => void;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

const PACK_DISPLAY_NAME: Readonly<Record<CapabilityPackId, string>> = {
  code_workspace: "代码工作区",
  spaced_review: "间隔复习",
  recurring_habits: "周期习惯",
};

const PACK_DISPLAY_DESC: Readonly<Record<CapabilityPackId, string>> = {
  code_workspace:
    "在事项主页中关联代码目录、浏览文件、查看改动对比，并支持直接编辑保存。",
  spaced_review:
    "为学习与知识类事项增加记忆复习评分（忘了 / 有点难 / 记住了 / 很熟），到期温和提醒。",
  recurring_habits:
    "为周期性习惯事项增加每日打卡条（今天完成 / 今天跳过），保留连胜记录且无逾期压力。",
};

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter((el) => {
    if (el.hasAttribute("disabled")) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    return true;
  });
}

export function CapabilityPacksModal({
  open,
  nodeId,
  packs,
  onClose,
  onPacksChanged,
}: CapabilityPacksModalProps) {
  useRegisterOverlay(open);

  const { bridge } = useMetisBridge();
  const titleId = useId();
  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const nodeIdRef = useRef(nodeId);
  nodeIdRef.current = nodeId;

  const [busyPackId, setBusyPackId] = useState<CapabilityPackId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localPacks, setLocalPacks] = useState<
    readonly CapabilityPackDto[] | null
  >(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setLocalPacks(null);
    setError(null);
    setBusyPackId(null);
  }, [nodeId, open, packs]);

  useEffect(() => {
    if (!open) return;
    closeBtnRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!busyPackId) onClose();
        return;
      }
      if (e.key === "Tab") {
        const container = modalRef.current;
        if (!container) return;
        const focusables = getFocusableElements(container);
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active =
          typeof document !== "undefined"
            ? (document.activeElement as HTMLElement | null)
            : null;
        const inside = Boolean(active && container.contains(active));
        if (e.shiftKey) {
          if (!inside || active === first) {
            e.preventDefault();
            last.focus();
          }
        } else if (!inside || active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [busyPackId, onClose, open]);

  const effectivePacks = useMemo(() => {
    const source =
      localPacks && localPacks.length > 0
        ? localPacks
        : packs.length > 0
          ? packs
          : DEFAULT_CAPABILITY_PACKS;
    const byId = new Map<CapabilityPackId, CapabilityPackDto>();
    for (const p of DEFAULT_CAPABILITY_PACKS) byId.set(p.id, p);
    for (const p of source) byId.set(p.id, p);
    return (
      ["code_workspace", "spaced_review", "recurring_habits"] as const
    ).map((id) => byId.get(id)!);
  }, [localPacks, packs]);

  if (!open) return null;

  const handleTogglePack = async (pack: CapabilityPackDto) => {
    const targetNodeId = nodeIdRef.current;
    if (!targetNodeId || busyPackId) return;
    if (!bridge.mutateWorkPack) {
      setError("当前节点暂不支持切换能力包");
      return;
    }
    const action = pack.installed ? "uninstall" : "install";
    setBusyPackId(pack.id);
    setError(null);
    try {
      const res = await bridge.mutateWorkPack(targetNodeId, {
        action,
        packId: pack.id,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok || !res.data) {
        setError(res.error ?? "更新能力包状态失败");
        return;
      }
      setLocalPacks(res.data.installedPacks);
      onPacksChanged?.(res.data.installedPacks);
    } catch (err) {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setError(err instanceof Error ? err.message : "更新能力包状态失败");
      }
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyPackId(null);
      }
    }
  };

  return (
    <div
      className="work-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busyPackId) onClose();
      }}
    >
      <div
        ref={modalRef}
        className="bridge-packs-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="capability-packs-modal"
      >
        <div className="work-modal-header">
          <div className="work-modal-title-row">
            <Package size={16} className="bridge-packs-icon" aria-hidden="true" />
            <h3 id={titleId} className="work-modal-title">
              内置能力包（按需添加，未来支持独立插件）
            </h3>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="work-icon-btn"
            disabled={Boolean(busyPackId)}
            onClick={() => {
              if (!busyPackId) onClose();
            }}
            aria-label="关闭能力包窗口"
            title="关闭 (Esc)"
          >
            <X size={14} />
          </button>
        </div>

        <div className="work-modal-body">
          <p className="bridge-packs-intro">
            保持事项账本与事项主页清爽。默认仅启用代码工作区，其他能力随时按需开启或移除。
          </p>

          {error && <div className="work-inline-error">{error}</div>}

          <div className="bridge-packs-list">
            {effectivePacks.map((pack) => {
              const isBusy = busyPackId === pack.id;
              return (
                <div
                  key={pack.id}
                  className={`bridge-pack-card ${pack.installed ? "is-installed" : ""}`}
                  data-testid={`capability-pack-${pack.id}`}
                >
                  <div className="bridge-pack-main">
                    <div className="bridge-pack-head">
                      <span className="bridge-pack-name">
                        {PACK_DISPLAY_NAME[pack.id] ?? pack.name}
                      </span>
                      {pack.installed && (
                        <span className="bridge-pack-badge">
                          <Check size={10} aria-hidden="true" />
                          <span>已启用</span>
                        </span>
                      )}
                      {pack.defaultInstalled && (
                        <span className="bridge-pack-default">默认开启</span>
                      )}
                    </div>
                    <div className="bridge-pack-desc">
                      {PACK_DISPLAY_DESC[pack.id] ?? pack.description}
                    </div>
                    {pack.slots.length > 0 && (
                      <div className="bridge-pack-slots">
                        {pack.slots.map((slot) => (
                          <span key={slot} className="bridge-pack-slot-chip">
                            {formatPackSlotLabel(slot)}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="bridge-pack-action">
                    <button
                      type="button"
                      className={`work-btn work-btn-sm ${
                        pack.installed
                          ? "work-btn-secondary"
                          : "work-btn-primary"
                      }`}
                      disabled={Boolean(busyPackId)}
                      onClick={() => void handleTogglePack(pack)}
                      data-testid={`pack-toggle-${pack.id}`}
                    >
                      {pack.installed ? (
                        <>
                          <Trash2 size={12} aria-hidden="true" />
                          <span>{isBusy ? "处理中…" : "移除"}</span>
                        </>
                      ) : (
                        <span>{isBusy ? "处理中…" : "+ 添加"}</span>
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="work-modal-footer">
          <button
            type="button"
            className="work-btn work-btn-secondary"
            disabled={Boolean(busyPackId)}
            onClick={() => {
              if (!busyPackId) onClose();
            }}
          >
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
