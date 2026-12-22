import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronRight } from "lucide-react";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface StreamScrollAnchorContextValue {
  readonly onDetachFromBottom: () => void;
}

export const StreamScrollAnchorContext =
  createContext<StreamScrollAnchorContextValue | null>(null);

/**
 * Tracks collapsible nesting depth. Only top-level blocks (`depth === 0`) may
 * stick to the top of the stream scrollport so nested blocks never collide
 * with their parent's sticky header.
 */
export const CollapsibleNestingContext = createContext<number>(0);

export type CollapsibleHeaderClickAction = "expand" | "scroll-top" | "collapse";

export function findScrollContainer(
  el: HTMLElement | null,
): HTMLElement | null {
  let cur: HTMLElement | null = el?.parentElement ?? null;
  while (cur) {
    if (
      cur.classList?.contains("thread-scroll") ||
      cur.classList?.contains("bridge-copilot-stream")
    ) {
      return cur;
    }
    if (
      typeof window !== "undefined" &&
      typeof window.getComputedStyle === "function"
    ) {
      const overflowY = window.getComputedStyle(cur).overflowY;
      if (
        overflowY === "auto" ||
        overflowY === "scroll" ||
        overflowY === "overlay"
      ) {
        return cur;
      }
    }
    cur = cur.parentElement;
  }
  return null;
}

/**
 * Returns true when the collapsible container's top edge has scrolled past the
 * scrollport's sticky pin line (`scrollerTop + stickyTopOffset - 2`).
 */
export function isHeaderStuck(
  containerTop: number,
  scrollerTop: number,
  stickyTopOffset = 0,
): boolean {
  return containerTop < scrollerTop + stickyTopOffset - 2;
}

/**
 * Two-step sticky header click model:
 * - Collapsed -> expand
 * - Expanded & stuck at scrollport top -> smoothly scroll back to block top
 * - Expanded & already visible at top -> collapse
 */
export function resolveHeaderClickAction(options: {
  readonly open: boolean;
  readonly stuck: boolean;
}): CollapsibleHeaderClickAction {
  if (!options.open) return "expand";
  if (options.stuck) return "scroll-top";
  return "collapse";
}

/**
 * Computes the synchronous `scrollTop` needed right after collapsing an
 * expanded block so the collapsed header stays cleanly anchored without
 * jarring viewport jumps:
 * - If the block's top had scrolled above the viewport (`wasAboveViewport`),
 *   lands the collapsed header at `scrollerTop + topPadding`.
 * - If the header was already visible in the viewport, compensates any delta
 *   between pre-collapse and post-collapse visual Y positions so it stays put.
 */
export function computeCollapseScrollTop(options: {
  readonly currentScrollTop: number;
  readonly preCollapseHeaderTop: number;
  readonly postCollapseHeaderTop: number;
  readonly scrollerTop: number;
  readonly wasAboveViewport: boolean;
  readonly topPadding?: number;
  readonly maxScrollTop?: number;
}): number {
  const {
    currentScrollTop,
    preCollapseHeaderTop,
    postCollapseHeaderTop,
    scrollerTop,
    wasAboveViewport,
    topPadding = 12,
    maxScrollTop,
  } = options;

  if (
    !Number.isFinite(currentScrollTop) ||
    !Number.isFinite(preCollapseHeaderTop) ||
    !Number.isFinite(postCollapseHeaderTop) ||
    !Number.isFinite(scrollerTop)
  ) {
    return Math.max(0, Number.isFinite(currentScrollTop) ? currentScrollTop : 0);
  }

  const desiredHeaderTop = wasAboveViewport
    ? scrollerTop + topPadding
    : preCollapseHeaderTop;
  const rawTarget = currentScrollTop + (postCollapseHeaderTop - desiredHeaderTop);
  const clampedLow = Math.max(0, rawTarget);
  if (maxScrollTop !== undefined && Number.isFinite(maxScrollTop)) {
    return Math.min(Math.max(0, maxScrollTop), clampedLow);
  }
  return clampedLow;
}

export interface CollapsibleSpineHeaderSlotProps {
  readonly open: boolean;
  readonly stuck: boolean;
  readonly canToggle: boolean;
  readonly isStickyEnabled: boolean;
  readonly onHeaderClick: () => void;
  readonly onCollapseClick: () => void;
  /**
   * Chevron icon (collapsed) or spacer (non-expandable) to render inside the
   * primary header trigger button. Returns `null` when `open && canToggle`,
   * because the dedicated one-click collapse chevron button is rendered as a
   * leading sibling in `.spine-header`.
   */
  readonly inlineChevron: ReactNode;
}

export interface CollapsibleSpineBlockProps {
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly canToggle?: boolean;
  /** Allow sticky header when expanded at top level (`nestingDepth === 0`). Default `true`. */
  readonly allowSticky?: boolean;
  /** Sticky `top` offset in pixels. Default `0`. */
  readonly stickyTopOffset?: number;
  /** Viewport top breathing room when scrolling back to top or anchoring collapse. Default `12`. */
  readonly topPadding?: number;
  /** Keep collapsed header `width: fit-content` (e.g. compact trace/reasoning/system bars). */
  readonly compactFit?: boolean;
  /** Root element className. */
  readonly className?: string;
  /** Header container className. */
  readonly headerClassName?: string;
  /** Expanded body container className. */
  readonly bodyClassName?: string;
  /** Root element `data-testid`. */
  readonly testId?: string;
  /** Expanded body `data-testid`. */
  readonly bodyTestId?: string;
  readonly dataToolKind?: string;
  readonly dataStatus?: string;
  readonly dataSubagentTone?: string;
  readonly collapseAriaLabel?: string;
  readonly collapseTitle?: string;
  readonly renderHeader: (slot: CollapsibleSpineHeaderSlotProps) => ReactNode;
  readonly children?: ReactNode;
}

interface PendingCollapseAnchor {
  readonly scroller: HTMLElement;
  readonly preCollapseHeaderTop: number;
  readonly wasAboveViewport: boolean;
}

const COLLAPSE_LOCATE_DURATION_MS = 850;

export function CollapsibleSpineBlock({
  open,
  onToggle,
  canToggle = true,
  allowSticky = true,
  stickyTopOffset = 0,
  topPadding = 12,
  compactFit = false,
  className,
  headerClassName,
  bodyClassName,
  testId,
  bodyTestId,
  dataToolKind,
  dataStatus,
  dataSubagentTone,
  collapseAriaLabel = "折叠",
  collapseTitle = "点击折叠",
  renderHeader,
  children,
}: CollapsibleSpineBlockProps) {
  const scrollAnchor = useContext(StreamScrollAnchorContext);
  const nestingDepth = useContext(CollapsibleNestingContext);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const pendingCollapseAnchorRef = useRef<PendingCollapseAnchor | null>(null);
  const locateTimerRef = useRef<number | undefined>(undefined);

  const [stuck, setStuck] = useState(false);
  const [justCollapsed, setJustCollapsed] = useState(false);

  const effectiveOpen = open && canToggle;
  const isStickyEnabled = effectiveOpen && allowSticky && nestingDepth === 0;

  useEffect(() => {
    return () => {
      if (locateTimerRef.current !== undefined && typeof window !== "undefined") {
        window.clearTimeout(locateTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isStickyEnabled) {
      setStuck(false);
      return;
    }
    const containerEl = containerRef.current;
    const scroller = findScrollContainer(containerEl);
    if (!scroller || !containerEl) {
      setStuck(false);
      return;
    }

    const syncStuck = () => {
      const el = containerRef.current;
      if (!el) return;
      const next = isHeaderStuck(
        el.getBoundingClientRect().top,
        scroller.getBoundingClientRect().top,
        stickyTopOffset,
      );
      setStuck((prev) => (prev === next ? prev : next));
    };

    syncStuck();
    scroller.addEventListener("scroll", syncStuck, { passive: true });
    if (typeof window !== "undefined") {
      window.addEventListener("resize", syncStuck, { passive: true });
    }
    return () => {
      scroller.removeEventListener("scroll", syncStuck);
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", syncStuck);
      }
    };
  }, [isStickyEnabled, stickyTopOffset]);

  const collapseImmediately = useCallback(() => {
    if (!canToggle || !open) return;
    scrollAnchor?.onDetachFromBottom();
    const containerEl = containerRef.current;
    const headerEl = headerRef.current;
    const scroller = findScrollContainer(containerEl);
    if (scroller && containerEl && headerEl) {
      const containerRect = containerEl.getBoundingClientRect();
      const headerRect = headerEl.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      pendingCollapseAnchorRef.current = {
        scroller,
        preCollapseHeaderTop: headerRect.top,
        wasAboveViewport: isHeaderStuck(
          containerRect.top,
          scrollerRect.top,
          stickyTopOffset,
        ),
      };
    } else {
      pendingCollapseAnchorRef.current = null;
    }
    onToggle();
  }, [canToggle, open, onToggle, scrollAnchor, stickyTopOffset]);

  const scrollToBlockTop = useCallback(() => {
    scrollAnchor?.onDetachFromBottom();
    const containerEl = containerRef.current;
    const scroller = findScrollContainer(containerEl);
    if (!scroller || !containerEl) return;
    const containerRect = containerEl.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    const maxScroll = Math.max(
      0,
      scroller.scrollHeight - scroller.clientHeight,
    );
    const targetTop = Math.min(
      maxScroll,
      Math.max(
        0,
        scroller.scrollTop + (containerRect.top - scrollerRect.top) - topPadding,
      ),
    );
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (typeof scroller.scrollTo === "function") {
      scroller.scrollTo({
        top: targetTop,
        behavior: prefersReducedMotion ? "auto" : "smooth",
      });
    } else {
      scroller.scrollTop = targetTop;
    }
  }, [scrollAnchor, topPadding]);

  const handleHeaderClick = useCallback(() => {
    if (!canToggle) return;
    let currentlyStuck = false;
    if (open && isStickyEnabled) {
      const containerEl = containerRef.current;
      const scroller = findScrollContainer(containerEl);
      if (scroller && containerEl) {
        currentlyStuck = isHeaderStuck(
          containerEl.getBoundingClientRect().top,
          scroller.getBoundingClientRect().top,
          stickyTopOffset,
        );
      }
    }
    const action = resolveHeaderClickAction({
      open,
      stuck: currentlyStuck,
    });
    if (action === "expand") {
      onToggle();
      return;
    }
    if (action === "scroll-top") {
      scrollToBlockTop();
      return;
    }
    collapseImmediately();
  }, [
    canToggle,
    collapseImmediately,
    isStickyEnabled,
    onToggle,
    open,
    scrollToBlockTop,
    stickyTopOffset,
  ]);

  useIsomorphicLayoutEffect(() => {
    if (effectiveOpen) {
      pendingCollapseAnchorRef.current = null;
      setJustCollapsed(false);
      if (locateTimerRef.current !== undefined && typeof window !== "undefined") {
        window.clearTimeout(locateTimerRef.current);
        locateTimerRef.current = undefined;
      }
      return;
    }
    const pending = pendingCollapseAnchorRef.current;
    if (!pending) return;
    pendingCollapseAnchorRef.current = null;

    const headerEl = headerRef.current;
    const { scroller, preCollapseHeaderTop, wasAboveViewport } = pending;
    if (scroller.isConnected && headerEl && headerEl.isConnected) {
      const postHeaderRect = headerEl.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const maxScroll = Math.max(
        0,
        scroller.scrollHeight - scroller.clientHeight,
      );
      const targetScrollTop = computeCollapseScrollTop({
        currentScrollTop: scroller.scrollTop,
        preCollapseHeaderTop,
        postCollapseHeaderTop: postHeaderRect.top,
        scrollerTop: scrollerRect.top,
        wasAboveViewport,
        topPadding,
        maxScrollTop: maxScroll,
      });
      if (Math.abs(targetScrollTop - scroller.scrollTop) > 0.5) {
        scroller.scrollTop = targetScrollTop;
      }
    }

    setJustCollapsed(true);
    if (typeof window !== "undefined") {
      if (locateTimerRef.current !== undefined) {
        window.clearTimeout(locateTimerRef.current);
      }
      locateTimerRef.current = window.setTimeout(() => {
        setJustCollapsed(false);
        locateTimerRef.current = undefined;
      }, COLLAPSE_LOCATE_DURATION_MS);
    }
  }, [effectiveOpen, topPadding]);

  const inlineChevron: ReactNode = !canToggle ? (
    <span className="tool-chevron-spacer" aria-hidden="true" />
  ) : effectiveOpen ? null : (
    <ChevronRight size={12} className="tool-chevron" aria-hidden="true" />
  );

  const rootClasses = [
    "spine-collapsible",
    effectiveOpen ? "open" : "",
    nestingDepth > 0 ? "is-nested-spine" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const headerClasses = [
    "spine-header",
    canToggle ? "is-interactive" : "",
    effectiveOpen ? "is-open" : "",
    compactFit ? "is-compact-fit" : "",
    isStickyEnabled ? "is-sticky" : "",
    isStickyEnabled && stuck ? "is-stuck" : "",
    justCollapsed ? "is-collapse-located" : "",
    headerClassName ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const bodyClasses = ["spine-body-shell", bodyClassName ?? ""]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      ref={containerRef}
      className={rootClasses}
      data-testid={testId}
      data-tool-kind={dataToolKind}
      data-status={dataStatus}
      data-subagent-tone={dataSubagentTone}
      data-spine-depth={nestingDepth}
      data-spine-sticky={isStickyEnabled ? "true" : undefined}
    >
      <div
        ref={headerRef}
        className={headerClasses}
        data-spine-sticky-header={isStickyEnabled ? "true" : undefined}
        data-spine-stuck={isStickyEnabled && stuck ? "true" : undefined}
      >
        {effectiveOpen && (
          <button
            type="button"
            className="spine-chevron-btn"
            aria-label={collapseAriaLabel}
            title={collapseTitle}
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              collapseImmediately();
            }}
          >
            <ChevronRight
              size={12}
              className="tool-chevron open"
              aria-hidden="true"
            />
          </button>
        )}
        {renderHeader({
          open: effectiveOpen,
          stuck: isStickyEnabled && stuck,
          canToggle,
          isStickyEnabled,
          onHeaderClick: handleHeaderClick,
          onCollapseClick: collapseImmediately,
          inlineChevron,
        })}
      </div>

      {effectiveOpen && (
        <div className={bodyClasses} data-testid={bodyTestId}>
          <button
            type="button"
            className="spine-collapse-rail"
            aria-label={collapseAriaLabel}
            title={collapseTitle}
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              collapseImmediately();
            }}
          />
          <CollapsibleNestingContext.Provider value={nestingDepth + 1}>
            {children}
          </CollapsibleNestingContext.Provider>
        </div>
      )}
    </div>
  );
}
