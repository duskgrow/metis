/**
 * Pure scroll-follow state machine for ConversationPane.
 *
 * Prevents streaming auto-scroll from fighting user upward scrolling via wheel,
 * touch, scrollbar drag, or keyboard navigation, while re-engaging smoothly when
 * the user scrolls back to the bottom or explicitly triggers Jump-to-Bottom / Send.
 */

export const REATTACH_BOTTOM_THRESHOLD = 16;
export const JUMP_BUTTON_THRESHOLD = 120;

export interface ScrollMetrics {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

export interface ScrollFollowState {
  stickToBottom: boolean;
  showJumpBottom: boolean;
  lastScrollTop: number;
  lastScrollHeight: number;
  /** Exact scrollTop produced by our latest programmatic snapToBottom, or null. */
  pendingProgrammaticTarget: number | null;
  /** True while an explicit smooth jump-to-bottom animation is travelling downward. */
  smoothJumpingToBottom: boolean;
  /** Last recorded touch clientY for detecting touch drag direction. */
  lastTouchY: number | null;
  /** True while a pointer is pressed inside the scroll container (e.g., dragging scrollbar). */
  pointerDragging: boolean;
}

export function createScrollFollowState(): ScrollFollowState {
  return {
    stickToBottom: true,
    showJumpBottom: false,
    lastScrollTop: 0,
    lastScrollHeight: 0,
    pendingProgrammaticTarget: null,
    smoothJumpingToBottom: false,
    lastTouchY: null,
    pointerDragging: false,
  };
}

export function maxScrollTop(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.clientHeight);
}

export function distanceFromBottom(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
}

export function isUpwardScrollKey(key: string, shiftKey: boolean): boolean {
  return (
    key === "ArrowUp" ||
    key === "PageUp" ||
    key === "Home" ||
    (key === " " && shiftKey)
  );
}

/**
 * Record an immediate programmatic snap to the bottom.
 * Call after setting `el.scrollTop = el.scrollHeight` with the resulting metrics.
 */
export function onProgrammaticSnap(
  state: ScrollFollowState,
  metrics: ScrollMetrics,
): ScrollFollowState {
  const target = metrics.scrollTop;
  state.lastScrollTop = target;
  state.lastScrollHeight = metrics.scrollHeight;
  state.pendingProgrammaticTarget = target;
  state.smoothJumpingToBottom = false;
  state.showJumpBottom = false;
  return state;
}

/**
 * Re-enable bottom-sticking explicitly (session switch or user sending a message).
 */
export function onForceStickToBottom(
  state: ScrollFollowState,
): ScrollFollowState {
  state.stickToBottom = true;
  state.showJumpBottom = false;
  state.smoothJumpingToBottom = false;
  return state;
}

/**
 * Begin an explicit smooth jump-to-bottom triggered by the user.
 */
export function onJumpToBottom(state: ScrollFollowState): ScrollFollowState {
  state.stickToBottom = true;
  state.showJumpBottom = false;
  state.pendingProgrammaticTarget = null;
  state.smoothJumpingToBottom = true;
  return state;
}

/**
 * Detach from bottom explicitly (e.g. jump-to-message or turn-rail navigation).
 */
export function onDetachFromBottom(
  state: ScrollFollowState,
): ScrollFollowState {
  state.stickToBottom = false;
  state.pendingProgrammaticTarget = null;
  state.smoothJumpingToBottom = false;
  return state;
}

/**
 * Handle a wheel gesture on the scroll container.
 * Any upward wheel immediately detaches before the async scroll event or next stream chunk.
 */
export function onWheel(
  state: ScrollFollowState,
  deltaY: number,
  metrics?: ScrollMetrics,
): ScrollFollowState {
  state.pendingProgrammaticTarget = null;
  if (deltaY < 0) {
    state.stickToBottom = false;
    state.smoothJumpingToBottom = false;
    if (metrics && distanceFromBottom(metrics) > JUMP_BUTTON_THRESHOLD) {
      state.showJumpBottom = true;
    }
  } else if (deltaY > 0) {
    state.smoothJumpingToBottom = false;
    if (metrics && distanceFromBottom(metrics) <= REATTACH_BOTTOM_THRESHOLD) {
      state.stickToBottom = true;
      state.showJumpBottom = false;
    }
  }
  return state;
}

export function onTouchStart(
  state: ScrollFollowState,
  clientY: number,
): ScrollFollowState {
  state.pendingProgrammaticTarget = null;
  state.smoothJumpingToBottom = false;
  state.lastTouchY = clientY;
  return state;
}

/**
 * Handle touch movement. Dragging the finger downward (`clientY > lastTouchY`)
 * scrolls content upward, so immediately detach from bottom.
 */
export function onTouchMove(
  state: ScrollFollowState,
  clientY: number,
  metrics?: ScrollMetrics,
): ScrollFollowState {
  if (state.lastTouchY !== null && clientY > state.lastTouchY + 1) {
    state.stickToBottom = false;
    state.pendingProgrammaticTarget = null;
    state.smoothJumpingToBottom = false;
    if (metrics && distanceFromBottom(metrics) > JUMP_BUTTON_THRESHOLD) {
      state.showJumpBottom = true;
    }
  }
  state.lastTouchY = clientY;
  return state;
}

export function onTouchEnd(state: ScrollFollowState): ScrollFollowState {
  state.lastTouchY = null;
  return state;
}

/**
 * Handle pointerdown inside the scroll container (including scrollbar track/thumb).
 * Disarms programmatic scroll suppression and, on scrollbar hits, immediately detaches.
 */
export function onPointerDown(
  state: ScrollFollowState,
  opts?: { readonly isScrollbarHit?: boolean },
): ScrollFollowState {
  state.pendingProgrammaticTarget = null;
  state.smoothJumpingToBottom = false;
  state.pointerDragging = true;
  if (opts?.isScrollbarHit) {
    state.stickToBottom = false;
  }
  return state;
}

export function onPointerUp(state: ScrollFollowState): ScrollFollowState {
  state.pointerDragging = false;
  return state;
}

/**
 * Handle upward keyboard navigation inside the scroll container.
 */
export function onKeyDown(
  state: ScrollFollowState,
  key: string,
  shiftKey = false,
): boolean {
  if (!isUpwardScrollKey(key, shiftKey)) return false;
  state.stickToBottom = false;
  state.pendingProgrammaticTarget = null;
  state.smoothJumpingToBottom = false;
  return true;
}

/**
 * Handle a DOM scroll event on the scroll container.
 */
export function onScroll(
  state: ScrollFollowState,
  metrics: ScrollMetrics,
): ScrollFollowState {
  const dist = distanceFromBottom(metrics);
  const prevScrollTop = state.lastScrollTop;
  const prevScrollHeight = state.lastScrollHeight;
  const movedUp = metrics.scrollTop < prevScrollTop - 1;
  const movedDown = metrics.scrollTop > prevScrollTop + 1;
  state.lastScrollTop = metrics.scrollTop;
  state.lastScrollHeight = metrics.scrollHeight;

  // Browser clamping scrollTop downward when content shrinks (e.g. collapsing a block)
  // while already pinned at the bottom is NOT a user upward scroll.
  const isHeightShrinkBottomClamp =
    movedUp &&
    state.stickToBottom &&
    !state.pointerDragging &&
    metrics.scrollHeight < prevScrollHeight &&
    dist <= 2;

  if (movedUp && !isHeightShrinkBottomClamp) {
    state.stickToBottom = false;
    state.pendingProgrammaticTarget = null;
    state.smoothJumpingToBottom = false;
    state.showJumpBottom = dist > JUMP_BUTTON_THRESHOLD;
    return state;
  }

  if (isHeightShrinkBottomClamp) {
    state.pendingProgrammaticTarget = null;
    state.showJumpBottom = false;
    return state;
  }

  // Exact match check for our latest programmatic snap.
  if (state.pendingProgrammaticTarget !== null) {
    const matched =
      Math.abs(metrics.scrollTop - state.pendingProgrammaticTarget) <= 2;
    state.pendingProgrammaticTarget = null;
    if (matched) {
      state.showJumpBottom =
        !state.stickToBottom && dist > JUMP_BUTTON_THRESHOLD;
      return state;
    }
  }

  // Smooth jump-to-bottom animation progressing downward.
  if (state.smoothJumpingToBottom) {
    if (dist <= REATTACH_BOTTOM_THRESHOLD) {
      state.smoothJumpingToBottom = false;
      state.stickToBottom = true;
      state.showJumpBottom = false;
    } else {
      state.showJumpBottom = false;
    }
    return state;
  }

  // Only re-engage sticking when not moving upward and scrolled very close to bottom (<= 16px).
  if (dist <= REATTACH_BOTTOM_THRESHOLD) {
    if (state.stickToBottom || movedDown) {
      state.stickToBottom = true;
    }
  } else {
    state.stickToBottom = false;
  }

  state.showJumpBottom =
    !state.stickToBottom && dist > JUMP_BUTTON_THRESHOLD;
  return state;
}

/**
 * Decide whether a content/resize growth event should snap to bottom,
 * and compute the updated jump-to-bottom button visibility.
 */
export function onContentGrowth(
  state: ScrollFollowState,
  metrics: ScrollMetrics,
): { readonly shouldSnap: boolean; readonly showJumpBottom: boolean } {
  if (state.stickToBottom && !state.pointerDragging) {
    state.showJumpBottom = false;
    return { shouldSnap: true, showJumpBottom: false };
  }
  const show = distanceFromBottom(metrics) > JUMP_BUTTON_THRESHOLD;
  state.showJumpBottom = show;
  return { shouldSnap: false, showJumpBottom: show };
}
