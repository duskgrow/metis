import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import {
  FileDiff,
  FileText,
  FolderTree,
  Maximize2,
  Minimize2,
  X,
} from "lucide-react";
import type { WorkStatus } from "../bridge/types";
import { useOptionalKeyboard } from "../keyboard/context";
import type { InspectorTab } from "./InspectorPane";
import {
  SegmentedControl,
  type SegmentedControlOption,
} from "./primitives/index";
import { WorkStatusMark } from "./WorkStatusMark";

export type RightDockPrimaryMode = "work" | "inspector";

export const RIGHT_DOCK_DEFAULT_WIDTH = 420;
export const RIGHT_DOCK_MIN_WIDTH = 340;
export const RIGHT_DOCK_MAX_WIDTH = 720;
const RIGHT_DOCK_WIDTH_STORAGE_KEY = "metis:right-dock:width";
const KEYBOARD_RESIZE_STEP = 24;
const NARROW_OVERLAY_BREAKPOINT = 1080;

export function clampRightDockWidth(
  width: number,
  windowWidth?: number,
): number {
  const viewport =
    typeof windowWidth === "number" && Number.isFinite(windowWidth)
      ? windowWidth
      : typeof window !== "undefined" && Number.isFinite(window.innerWidth)
        ? window.innerWidth
        : 1440;
  const maxAllowed = Math.max(
    RIGHT_DOCK_MIN_WIDTH,
    Math.min(RIGHT_DOCK_MAX_WIDTH, Math.round(viewport - 360)),
  );
  return Math.min(maxAllowed, Math.max(RIGHT_DOCK_MIN_WIDTH, Math.round(width)));
}

function loadRightDockWidth(): number {
  if (typeof window === "undefined") return RIGHT_DOCK_DEFAULT_WIDTH;
  try {
    const raw = window.localStorage.getItem(RIGHT_DOCK_WIDTH_STORAGE_KEY);
    if (!raw) return RIGHT_DOCK_DEFAULT_WIDTH;
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) return RIGHT_DOCK_DEFAULT_WIDTH;
    return clampRightDockWidth(parsed);
  } catch {
    return RIGHT_DOCK_DEFAULT_WIDTH;
  }
}

function saveRightDockWidth(width: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      RIGHT_DOCK_WIDTH_STORAGE_KEY,
      String(Math.round(width)),
    );
  } catch {
    // Ignore storage write failures in restricted environments
  }
}

export interface WorkbenchRightDockProps {
  readonly open: boolean;
  readonly hasWork: boolean;
  readonly workStatus?: WorkStatus;
  readonly activeMode: RightDockPrimaryMode;
  readonly onChangeMode: (mode: RightDockPrimaryMode) => void;
  /** Active inspector tab when rendered in unbound mode (or synced with embedded InspectorPane). */
  readonly inspectorTab: InspectorTab;
  readonly onChangeInspectorTab: (tab: InspectorTab) => void;
  readonly visibleInspectorTabs?: readonly InspectorTab[];
  readonly hasInspector?: boolean;
  readonly diffChangeCount?: number;
  readonly commentCount?: number;
  readonly artifactCount?: number;
  readonly hasUnreadArtifacts?: boolean;
  readonly fullWidth: boolean;
  readonly onToggleFullWidth: () => void;
  /** Optional handler when full-width icon is clicked in `work` mode (e.g. jump to L2 WorkItemHomeView). */
  readonly onExpandWork?: () => void;
  readonly onClose: () => void;
  readonly workContent?: ReactNode;
  readonly inspectorContent?: ReactNode;
  readonly keepInspectorMounted?: boolean;
  readonly ariaLabel?: string;
}

export function WorkbenchRightDock({
  open,
  hasWork,
  workStatus = "active",
  activeMode,
  onChangeMode,
  inspectorTab,
  onChangeInspectorTab,
  visibleInspectorTabs = ["diff", "files"],
  hasInspector = true,
  diffChangeCount = 0,
  commentCount = 0,
  artifactCount = 0,
  hasUnreadArtifacts = false,
  fullWidth,
  onToggleFullWidth,
  onExpandWork,
  onClose,
  workContent,
  inspectorContent,
  keepInspectorMounted = true,
  ariaLabel = "右侧工作台停靠栏",
}: WorkbenchRightDockProps) {
  const kb = useOptionalKeyboard();
  const isRegionActive = kb?.activeRegion === "inspector";
  const [width, setWidth] = useState<number>(() => loadRightDockWidth());
  const [dragging, setDragging] = useState(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() =>
    typeof window !== "undefined"
      ? window.innerWidth <= NARROW_OVERLAY_BREAKPOINT
      : false,
  );
  const widthRef = useRef(width);
  widthRef.current = width;
  const dragStartRef = useRef<{ x: number; width: number } | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => {
      setIsNarrowViewport(window.innerWidth <= NARROW_OVERLAY_BREAKPOINT);
      setWidth((prev) => clampRightDockWidth(prev, window.innerWidth));
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setDragging(false);
      dragStartRef.current = null;
    }
  }, [open]);

  // Close responsive floating overlay drawer on Escape (yielding to higher overlays like QuickSummonBar/modals/menus)
  useEffect(() => {
    if (!open || !isNarrowViewport) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        if (
          typeof document !== "undefined" &&
          document.querySelector(
            '[data-testid="quick-summon-bar"], .modal-backdrop, .cmdk-modal, .metis-select-menu, .metis-popover-panel, .popover-menu, .work-modal-backdrop, .shortcut-sheet',
          )
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, isNarrowViewport, onClose]);

  useEffect(() => {
    if (!dragging || !open) return;
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current;
      if (start) {
        const next = clampRightDockWidth(start.width + (start.x - e.clientX));
        widthRef.current = next;
        setWidth(next);
      }
    };
    const onUp = () => {
      saveRightDockWidth(widthRef.current);
      setDragging(false);
      dragStartRef.current = null;
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("blur", onUp);
    return () => {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", onUp);
    };
  }, [dragging, open]);

  const effectiveMode: RightDockPrimaryMode =
    hasWork && activeMode === "work" ? "work" : "inspector";

  const boundModeOptions = useMemo<
    readonly SegmentedControlOption<RightDockPrimaryMode>[]
  >(() => {
    const opts: SegmentedControlOption<RightDockPrimaryMode>[] = [
      {
        value: "work",
        label: "事项",
        icon: (
          <WorkStatusMark
            status={workStatus}
            size={11}
            pulse={false}
            decorative
          />
        ),
        testId: "right-dock-tab-work",
      },
    ];
    if (hasInspector) {
      const badgeCount =
        commentCount > 0
          ? commentCount
          : diffChangeCount > 0
            ? diffChangeCount
            : artifactCount > 0
              ? artifactCount
              : undefined;
      opts.push({
        value: "inspector",
        label: "文件与改动",
        ...(badgeCount !== undefined ? { badge: badgeCount } : {}),
        ...(hasUnreadArtifacts && effectiveMode !== "inspector"
          ? { dot: "unread" as const }
          : {}),
        testId: "right-dock-tab-inspector",
      });
    }
    return opts;
  }, [
    artifactCount,
    commentCount,
    diffChangeCount,
    effectiveMode,
    hasInspector,
    hasUnreadArtifacts,
    workStatus,
  ]);

  const unboundTabOptions = useMemo<
    readonly SegmentedControlOption<InspectorTab>[]
  >(() => {
    const out: SegmentedControlOption<InspectorTab>[] = [];
    for (const tab of visibleInspectorTabs) {
      if (tab === "diff") {
        out.push({
          value: "diff",
          label: "变更",
          icon: <FileDiff size={12} aria-hidden="true" />,
          ...(commentCount > 0 ? { badge: commentCount } : {}),
          title: "变更 (Diff)",
          testId: "inspector-tab-diff",
        });
      } else if (tab === "files") {
        out.push({
          value: "files",
          label: "文件",
          icon: <FolderTree size={12} aria-hidden="true" />,
          title: "文件 (Files)",
          testId: "inspector-tab-files",
        });
      } else if (tab === "artifacts") {
        out.push({
          value: "artifacts",
          label: "文档",
          icon: <FileText size={12} aria-hidden="true" />,
          ...(artifactCount > 0 ? { badge: artifactCount } : {}),
          ...(hasUnreadArtifacts && inspectorTab !== "artifacts"
            ? { dot: "unread" as const }
            : {}),
          title: "文档 (产物)",
          testId: "inspector-tab-artifacts",
        });
      }
    }
    return out;
  }, [
    artifactCount,
    commentCount,
    hasUnreadArtifacts,
    inspectorTab,
    visibleInspectorTabs,
  ]);

  if (!open) {
    return null;
  }

  const effectiveWidth = clampRightDockWidth(width);
  const effectiveFullWidth = fullWidth && effectiveMode === "inspector";
  const showResizer = !effectiveFullWidth && !isNarrowViewport;

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragStartRef.current = { x: e.clientX, width: effectiveWidth };
    setDragging(true);
  };

  const handleResizerDoubleClick = () => {
    const next = clampRightDockWidth(RIGHT_DOCK_DEFAULT_WIDTH);
    widthRef.current = next;
    setWidth(next);
    saveRightDockWidth(next);
  };

  const handleResizerKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    let delta = 0;
    if (e.key === "ArrowLeft") delta = KEYBOARD_RESIZE_STEP;
    else if (e.key === "ArrowRight") delta = -KEYBOARD_RESIZE_STEP;
    if (delta === 0) return;
    e.preventDefault();
    const next = clampRightDockWidth(effectiveWidth + delta);
    widthRef.current = next;
    setWidth(next);
    saveRightDockWidth(next);
  };

  const isWorkExpandAction =
    hasWork && effectiveMode === "work" && typeof onExpandWork === "function";
  const expandBtnLabel = isWorkExpandAction
    ? "打开完整事项主页"
    : effectiveFullWidth
      ? "退出全宽审阅"
      : "展开全宽审阅";

  const handleExpandClick = () => {
    if (isWorkExpandAction) {
      onExpandWork!();
    } else {
      onToggleFullWidth();
    }
  };

  return (
    <>
      {isNarrowViewport && !effectiveFullWidth && (
        <div
          className="workbench-right-dock-backdrop"
          aria-hidden="true"
          onClick={onClose}
          data-testid="workbench-right-dock-backdrop"
        />
      )}

      {showResizer && (
        <div
          className={`workbench-right-dock-resizer${dragging ? " dragging" : ""}`}
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="调整右侧停靠栏宽度"
          aria-valuemin={RIGHT_DOCK_MIN_WIDTH}
          aria-valuemax={RIGHT_DOCK_MAX_WIDTH}
          aria-valuenow={effectiveWidth}
          title="拖拽调整宽度，双击恢复默认 (420px)"
          data-testid="workbench-right-dock-resizer"
          onMouseDown={startResize}
          onDoubleClick={handleResizerDoubleClick}
          onKeyDown={handleResizerKeyDown}
        />
      )}

      <aside
        className={`workbench-right-dock${effectiveFullWidth ? " is-full-width" : ""}${
          isNarrowViewport ? " is-overlay" : ""
        }`}
        style={
          effectiveFullWidth || isNarrowViewport
            ? undefined
            : { width: effectiveWidth }
        }
        aria-label={ariaLabel}
        data-testid="workbench-right-dock"
        data-dock-mode={effectiveMode}
        data-full-width={effectiveFullWidth ? "true" : "false"}
        data-focus-region="inspector"
        data-region-active={isRegionActive ? "true" : undefined}
        tabIndex={-1}
      >
        <header
          className="workbench-right-dock-bar"
          data-testid="right-dock-tabs-bar"
        >
          <div className="workbench-right-dock-bar-left">
            {hasWork ? (
              <SegmentedControl
                size="sm"
                role="tablist"
                ariaLabel="右侧停靠栏视图"
                value={effectiveMode}
                options={boundModeOptions}
                onChange={onChangeMode}
                testId="right-dock-primary-segmented"
              />
            ) : (
              <SegmentedControl
                size="sm"
                role="tablist"
                ariaLabel="审阅面板视图"
                value={inspectorTab}
                options={unboundTabOptions}
                onChange={onChangeInspectorTab}
                testId="right-dock-inspector-segmented"
              />
            )}
          </div>

          <div
            className="workbench-right-dock-actions"
            data-testid="right-dock-actions"
          >
            <button
              type="button"
              className={`icon-btn icon-btn-sm workbench-right-dock-icon-btn${
                effectiveFullWidth ? " active" : ""
              }`}
              onClick={handleExpandClick}
              aria-label={expandBtnLabel}
              title={expandBtnLabel}
              data-testid="right-dock-fullwidth"
            >
              {effectiveFullWidth ? (
                <Minimize2 size={13} aria-hidden="true" />
              ) : (
                <Maximize2 size={13} aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-sm workbench-right-dock-icon-btn"
              onClick={onClose}
              aria-label="关闭右侧停靠栏"
              title="关闭 (Esc)"
              data-testid="right-dock-close"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="workbench-right-dock-body">
          {hasWork && effectiveMode === "work" && (
            <div
              className="workbench-right-dock-slot"
              data-testid="right-dock-slot-work"
            >
              {workContent}
            </div>
          )}

          {hasInspector &&
            (effectiveMode === "inspector" || keepInspectorMounted) && (
              <div
                className="workbench-right-dock-slot"
                style={
                  effectiveMode === "inspector" ? undefined : { display: "none" }
                }
                aria-hidden={effectiveMode !== "inspector" || undefined}
                data-testid="right-dock-slot-inspector"
              >
                {inspectorContent}
              </div>
            )}
        </div>
      </aside>
    </>
  );
}
