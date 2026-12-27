import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useRegisterOverlay } from "../../keyboard/context";

export interface AnchoredPopoverPosition {
  readonly left: number;
  readonly width: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly maxHeight: number;
  readonly resolvedPlacement: "down" | "up";
}

export interface AnchoredPopoverPositionOptions {
  readonly placement?: "down" | "up";
  readonly align?: "start" | "end";
  readonly minWidth?: number;
  readonly maxWidth?: number;
  readonly matchAnchorWidth?: boolean;
  readonly gap?: number;
  readonly margin?: number;
  readonly anchorEl?: HTMLElement | null;
  readonly active?: boolean;
}

export interface PortalDismissOptions {
  readonly anchorEl?: HTMLElement | null;
  readonly active?: boolean;
  readonly closeOnEscape?: boolean;
  readonly closeOnOutsideClick?: boolean;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
}

export interface AnchoredPopoverProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly anchorEl?: HTMLElement | null;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly placement?: "down" | "up";
  readonly align?: "start" | "end";
  readonly minWidth?: number;
  readonly maxWidth?: number;
  readonly matchAnchorWidth?: boolean;
  readonly gap?: number;
  readonly margin?: number;
  readonly zIndex?: number;
  readonly registerOverlay?: boolean;
  readonly closeOnEscape?: boolean;
  readonly closeOnOutsideClick?: boolean;
  readonly id?: string;
  readonly role?: string;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly ariaLabel?: string;
  readonly ariaLabelledBy?: string;
  readonly testId?: string;
  readonly popoverRef?: RefObject<HTMLDivElement | null>;
  readonly children: ReactNode;
}

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

function nodeContains(
  parent: Node | null | undefined,
  target: Node | null,
): boolean {
  if (!parent || !target) return false;
  if (parent === target) return true;
  if (typeof parent.contains === "function") {
    return parent.contains(target);
  }
  let cur: Node | null = target;
  while (cur) {
    if (cur === parent) return true;
    cur = cur.parentNode;
  }
  return false;
}

function readAnchorRect(el: HTMLElement | null | undefined): DOMRect | null {
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  return el.getBoundingClientRect();
}

export function useAnchoredPopoverPosition(
  anchorRef: RefObject<HTMLElement | null> | undefined,
  placementOrOptions: "down" | "up" | AnchoredPopoverPositionOptions = "down",
): AnchoredPopoverPosition {
  const isLegacyString = typeof placementOrOptions === "string";
  const placement: "down" | "up" = isLegacyString
    ? placementOrOptions
    : (placementOrOptions.placement ?? "down");
  const align: "start" | "end" = isLegacyString
    ? "start"
    : (placementOrOptions.align ?? "start");
  const minWidth = isLegacyString ? 220 : (placementOrOptions.minWidth ?? 180);
  const maxWidth = isLegacyString ? 320 : (placementOrOptions.maxWidth ?? 360);
  const matchAnchorWidth = isLegacyString
    ? false
    : Boolean(placementOrOptions.matchAnchorWidth);
  const gap = isLegacyString ? 6 : (placementOrOptions.gap ?? 6);
  const margin = isLegacyString ? 12 : (placementOrOptions.margin ?? 12);
  const anchorEl = isLegacyString ? undefined : placementOrOptions.anchorEl;
  const active = isLegacyString ? true : (placementOrOptions.active ?? true);

  const compute = useCallback((): AnchoredPopoverPosition => {
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 720;
    const targetEl = anchorEl ?? anchorRef?.current ?? null;
    const rect = readAnchorRect(targetEl);

    const viewportCap = Math.max(160, vw - margin * 2);
    const resolvedMaxWidth = Math.min(maxWidth, viewportCap);
    const resolvedMinWidth = Math.min(minWidth, resolvedMaxWidth);

    let width: number;
    if (isLegacyString) {
      width = Math.min(320, Math.max(220, vw - margin * 2));
    } else if (matchAnchorWidth && rect && rect.width > 0) {
      width = Math.min(
        resolvedMaxWidth,
        Math.max(resolvedMinWidth, Math.round(rect.width)),
      );
    } else {
      width = resolvedMinWidth;
    }

    if (!rect) {
      return {
        left: margin,
        top: 50,
        width,
        maxHeight: Math.max(160, vh - 62),
        resolvedPlacement: placement,
      };
    }

    const rawLeft = align === "end" ? rect.right - width : rect.left;
    const left = Math.max(margin, Math.min(rawLeft, vw - width - margin));
    const spaceBelow = vh - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;

    if (placement === "up") {
      if (spaceAbove >= 160 || spaceAbove >= spaceBelow) {
        return {
          left,
          width,
          bottom: vh - rect.top + gap,
          maxHeight: Math.max(140, spaceAbove),
          resolvedPlacement: "up",
        };
      }
      return {
        left,
        width,
        top: rect.bottom + gap,
        maxHeight: Math.max(140, spaceBelow),
        resolvedPlacement: "down",
      };
    }

    if (spaceBelow >= 180 || spaceBelow >= spaceAbove) {
      return {
        left,
        width,
        top: rect.bottom + gap,
        maxHeight: Math.max(140, spaceBelow),
        resolvedPlacement: "down",
      };
    }
    return {
      left,
      width,
      bottom: vh - rect.top + gap,
      maxHeight: Math.max(140, spaceAbove),
      resolvedPlacement: "up",
    };
  }, [
    anchorEl,
    anchorRef,
    align,
    gap,
    isLegacyString,
    margin,
    matchAnchorWidth,
    maxWidth,
    minWidth,
    placement,
  ]);

  const [pos, setPos] = useState<AnchoredPopoverPosition>(compute);

  useIsomorphicLayoutEffect(() => {
    if (!active) return;
    const update = () => {
      const next = compute();
      setPos((prev) =>
        prev.left === next.left &&
        prev.width === next.width &&
        prev.top === next.top &&
        prev.bottom === next.bottom &&
        prev.maxHeight === next.maxHeight &&
        prev.resolvedPlacement === next.resolvedPlacement
          ? prev
          : next,
      );
    };
    update();
    if (typeof window === "undefined") return;
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [active, compute]);

  return pos;
}

export function usePortalDismiss(
  popoverRef: RefObject<HTMLElement | null>,
  anchorRef: RefObject<HTMLElement | null> | undefined,
  onClose: () => void,
  options?: PortalDismissOptions,
): void {
  const active = options?.active ?? true;
  const closeOnEscape = options?.closeOnEscape ?? true;
  const closeOnOutsideClick = options?.closeOnOutsideClick ?? true;
  const anchorEl = options?.anchorEl;
  const returnFocusRef = options?.returnFocusRef;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!active || typeof window === "undefined") return;

    const onPointerDown = (e: MouseEvent) => {
      if (!closeOnOutsideClick) return;
      const target = e.target as Node | null;
      if (!target) return;
      if (nodeContains(popoverRef.current, target)) return;
      if (nodeContains(anchorEl ?? anchorRef?.current, target)) return;
      onCloseRef.current();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!closeOnEscape) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        returnFocusRef?.current?.focus();
      }
    };

    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [
    active,
    anchorEl,
    anchorRef,
    closeOnEscape,
    closeOnOutsideClick,
    popoverRef,
    returnFocusRef,
  ]);
}

export function AnchoredPopover({
  open,
  onClose,
  anchorRef,
  anchorEl,
  returnFocusRef,
  placement = "down",
  align = "start",
  minWidth = 180,
  maxWidth = 360,
  matchAnchorWidth = false,
  gap = 6,
  margin = 12,
  zIndex = 80,
  registerOverlay = true,
  closeOnEscape = true,
  closeOnOutsideClick = true,
  id,
  role,
  className,
  style,
  ariaLabel,
  ariaLabelledBy,
  testId,
  popoverRef: externalPopoverRef,
  children,
}: AnchoredPopoverProps) {
  const internalRef = useRef<HTMLDivElement | null>(null);
  const resolvedRef = externalPopoverRef ?? internalRef;
  const setPopoverNode = useCallback(
    (node: HTMLDivElement | null) => {
      internalRef.current = node;
      if (externalPopoverRef && "current" in externalPopoverRef) {
        (externalPopoverRef as { current: HTMLDivElement | null }).current =
          node;
      }
    },
    [externalPopoverRef],
  );

  useRegisterOverlay(open && registerOverlay);

  const pos = useAnchoredPopoverPosition(anchorRef, {
    placement,
    align,
    minWidth,
    maxWidth,
    matchAnchorWidth,
    gap,
    margin,
    anchorEl,
    active: open,
  });

  usePortalDismiss(resolvedRef, anchorRef, onClose, {
    anchorEl,
    active: open,
    closeOnEscape,
    closeOnOutsideClick,
    returnFocusRef,
  });

  if (!open || typeof document === "undefined" || !document.body) {
    return null;
  }

  const resolvedStyle: CSSProperties = {
    position: "fixed",
    left: `${pos.left}px`,
    ...(pos.top !== undefined ? { top: `${pos.top}px` } : {}),
    ...(pos.bottom !== undefined ? { bottom: `${pos.bottom}px` } : {}),
    ...(matchAnchorWidth
      ? { width: `${pos.width}px` }
      : { minWidth: `${pos.width}px` }),
    maxWidth: `${Math.max(pos.width, maxWidth)}px`,
    maxHeight: `${pos.maxHeight}px`,
    zIndex,
    ...style,
  };

  return createPortal(
    <div
      ref={setPopoverNode}
      id={id}
      role={role}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      data-testid={testId}
      data-placement={pos.resolvedPlacement}
      className={`metis-anchored-popover${className ? ` ${className}` : ""}`}
      style={resolvedStyle}
    >
      {children}
    </div>,
    document.body,
  );
}
