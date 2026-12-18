import assert from "node:assert/strict";
import test from "node:test";
import {
  createScrollFollowState,
  onContentGrowth,
  onForceStickToBottom,
  onJumpToBottom,
  onKeyDown,
  onPointerDown,
  onPointerUp,
  onProgrammaticSnap,
  onScroll,
  onTouchEnd,
  onTouchMove,
  onTouchStart,
  onWheel,
} from "../renderer/components/scroll-follow.ts";

test("16ms streaming chunks do not pull back after a small (<48px) upward wheel delta", () => {
  const state = createScrollFollowState();
  const clientHeight = 600;
  let scrollHeight = 2000;
  let scrollTop = 1400; // at bottom (dist = 0)

  // Initial snap
  onProgrammaticSnap(state, { scrollTop, scrollHeight, clientHeight });
  assert.equal(state.stickToBottom, true);

  // Simulate steady 16ms streaming chunks sticking to bottom
  for (let i = 0; i < 3; i += 1) {
    scrollHeight += 40;
    const growth = onContentGrowth(state, {
      scrollTop,
      scrollHeight,
      clientHeight,
    });
    assert.equal(growth.shouldSnap, true);
    scrollTop = scrollHeight - clientHeight;
    onProgrammaticSnap(state, { scrollTop, scrollHeight, clientHeight });
    onScroll(state, { scrollTop, scrollHeight, clientHeight });
    assert.equal(state.stickToBottom, true);
  }

  // User wheels up gently by only 20px (< 48px old threshold)
  onWheel(state, -20, { scrollTop, scrollHeight, clientHeight });
  assert.equal(state.stickToBottom, false);

  // Streaming chunk arrives BEFORE browser fires async scroll event!
  scrollHeight += 40;
  const growthBeforeScroll = onContentGrowth(state, {
    scrollTop,
    scrollHeight,
    clientHeight,
  });
  assert.equal(
    growthBeforeScroll.shouldSnap,
    false,
    "Must not snap back before async scroll event fires",
  );

  // Browser now delivers the 20px upward scroll (scrollTop drops by 20)
  scrollTop -= 20;
  onScroll(state, { scrollTop, scrollHeight, clientHeight });
  assert.equal(state.stickToBottom, false);

  // Subsequent 16ms streaming chunks must NEVER pull back; once dist > 120, show jump button
  for (let i = 0; i < 5; i += 1) {
    scrollHeight += 40;
    const g = onContentGrowth(state, { scrollTop, scrollHeight, clientHeight });
    assert.equal(g.shouldSnap, false);
  }
  assert.equal(state.stickToBottom, false);
  assert.equal(state.showJumpBottom, true);
});

test("tiny upward scroll (10px, within 16px of bottom) still detaches and stays detached", () => {
  const state = createScrollFollowState();
  const clientHeight = 600;
  let scrollHeight = 2000;
  let scrollTop = 1400;

  onProgrammaticSnap(state, { scrollTop, scrollHeight, clientHeight });
  onWheel(state, -10, { scrollTop, scrollHeight, clientHeight });
  scrollTop = 1390; // dist = 10 <= 16
  onScroll(state, { scrollTop, scrollHeight, clientHeight });
  assert.equal(state.stickToBottom, false);

  // Next streaming chunk must NOT snap back
  scrollHeight += 30;
  const g = onContentGrowth(state, { scrollTop, scrollHeight, clientHeight });
  assert.equal(g.shouldSnap, false);
});

test("scrollbar pointerdown + drag upward detaches cleanly during streaming", () => {
  const state = createScrollFollowState();
  const clientHeight = 600;
  let scrollHeight = 2400;
  let scrollTop = 1800;

  onProgrammaticSnap(state, { scrollTop, scrollHeight, clientHeight });

  // Pointer hits scrollbar thumb/track
  onPointerDown(state, { isScrollbarHit: true });
  assert.equal(state.stickToBottom, false);
  assert.equal(state.pointerDragging, true);

  // Chunk arrives while dragging scrollbar
  scrollHeight += 60;
  assert.equal(
    onContentGrowth(state, { scrollTop, scrollHeight, clientHeight }).shouldSnap,
    false,
  );

  // User drags scrollbar upward
  scrollTop = 1500;
  onScroll(state, { scrollTop, scrollHeight, clientHeight });
  onPointerUp(state);

  assert.equal(state.stickToBottom, false);
  assert.equal(state.showJumpBottom, true);
  assert.equal(
    onContentGrowth(state, { scrollTop, scrollHeight: scrollHeight + 40, clientHeight })
      .shouldSnap,
    false,
  );
});

test("pointerdown inside container without scrollbar hit pauses snap while held and detaches on upward scroll", () => {
  const state = createScrollFollowState();
  const clientHeight = 600;
  let scrollHeight = 2400;
  let scrollTop = 1800;

  onProgrammaticSnap(state, { scrollTop, scrollHeight, clientHeight });
  onPointerDown(state, { isScrollbarHit: false });
  // While pointer held, don't yank scroll position out from under drag/selection
  scrollHeight += 40;
  assert.equal(
    onContentGrowth(state, { scrollTop, scrollHeight, clientHeight }).shouldSnap,
    false,
  );

  // User drags upward
  scrollTop = 1720;
  onScroll(state, { scrollTop, scrollHeight, clientHeight });
  onPointerUp(state);
  assert.equal(state.stickToBottom, false);
});

test("touch drag downward (scrolling content upward) immediately detaches", () => {
  const state = createScrollFollowState();
  const clientHeight = 600;
  const scrollHeight = 2400;
  const scrollTop = 1800;

  onProgrammaticSnap(state, { scrollTop, scrollHeight, clientHeight });
  onTouchStart(state, 300);
  // Finger moves down (300 -> 340) => content scrolls up
  onTouchMove(state, 340, { scrollTop, scrollHeight, clientHeight });
  assert.equal(state.stickToBottom, false);
  onTouchEnd(state);
  assert.equal(state.lastTouchY, null);
});

test("keyboard upward navigation (PageUp, ArrowUp, Home, Shift+Space) immediately detaches", () => {
  for (const [key, shiftKey] of [
    ["PageUp", false],
    ["ArrowUp", false],
    ["Home", false],
    [" ", true],
  ] as const) {
    const state = createScrollFollowState();
    onProgrammaticSnap(state, {
      scrollTop: 1400,
      scrollHeight: 2000,
      clientHeight: 600,
    });
    assert.equal(onKeyDown(state, key, shiftKey), true);
    assert.equal(state.stickToBottom, false);
  }

  // Space without Shift (scrolls down) does not detach
  const state = createScrollFollowState();
  assert.equal(onKeyDown(state, " ", false), false);
  assert.equal(state.stickToBottom, true);
});

test("scrolling back down within 16px of bottom re-engages sticking", () => {
  const state = createScrollFollowState();
  const clientHeight = 600;
  const scrollHeight = 2000;
  let scrollTop = 1400;

  onProgrammaticSnap(state, { scrollTop, scrollHeight, clientHeight });
  onWheel(state, -200);
  scrollTop = 1100; // dist = 300
  onScroll(state, { scrollTop, scrollHeight, clientHeight });
  assert.equal(state.stickToBottom, false);
  assert.equal(state.showJumpBottom, true);

  // Scroll downward partway (dist = 40 > 16) -> still detached
  scrollTop = 1360;
  onScroll(state, { scrollTop, scrollHeight, clientHeight });
  assert.equal(state.stickToBottom, false);
  assert.equal(state.showJumpBottom, false);

  // Scroll downward into bottom zone (dist = 10 <= 16) -> re-engages!
  scrollTop = 1390;
  onScroll(state, { scrollTop, scrollHeight, clientHeight });
  assert.equal(state.stickToBottom, true);
  assert.equal(state.showJumpBottom, false);
});

test("handleJumpToBottom re-engages sticking, hides button, and can still be interrupted by wheel up", () => {
  const state = createScrollFollowState();
  const clientHeight = 600;
  const scrollHeight = 3000;

  onProgrammaticSnap(state, {
    scrollTop: 2400,
    scrollHeight,
    clientHeight,
  });
  onWheel(state, -500);
  onScroll(state, { scrollTop: 1000, scrollHeight, clientHeight });
  assert.equal(state.stickToBottom, false);
  assert.equal(state.showJumpBottom, true);

  // User clicks Jump to Bottom
  onJumpToBottom(state);
  assert.equal(state.stickToBottom, true);
  assert.equal(state.showJumpBottom, false);

  // Mid-animation downward progress stays hidden and sticking
  onScroll(state, { scrollTop: 1600, scrollHeight, clientHeight });
  assert.equal(state.stickToBottom, true);
  assert.equal(state.showJumpBottom, false);

  // Reaching bottom finishes smooth jump
  onScroll(state, { scrollTop: 2395, scrollHeight, clientHeight });
  assert.equal(state.smoothJumpingToBottom, false);
  assert.equal(state.stickToBottom, true);

  // Now test interruption mid-jump
  onWheel(state, -400);
  onScroll(state, { scrollTop: 1200, scrollHeight, clientHeight });
  onJumpToBottom(state);
  onScroll(state, { scrollTop: 1600, scrollHeight, clientHeight });
  // User wheels up mid-jump
  onWheel(state, -30, { scrollTop: 1600, scrollHeight, clientHeight });
  assert.equal(state.stickToBottom, false);
  assert.equal(state.smoothJumpingToBottom, false);
  assert.equal(state.showJumpBottom, true);
});

test("collapsing a block while pinned at bottom does not falsely detach", () => {
  const state = createScrollFollowState();
  const clientHeight = 600;
  // At bottom with scrollHeight=2400, scrollTop=1800
  onProgrammaticSnap(state, {
    scrollTop: 1800,
    scrollHeight: 2400,
    clientHeight,
  });

  // Content shrinks to 2000; browser clamps scrollTop to 1400 (dist === 0)
  onScroll(state, {
    scrollTop: 1400,
    scrollHeight: 2000,
    clientHeight,
  });
  assert.equal(state.stickToBottom, true);
  assert.equal(state.showJumpBottom, false);
});

test("onForceStickToBottom explicitly re-engages sticking for send / session switch", () => {
  const state = createScrollFollowState();
  onWheel(state, -100);
  assert.equal(state.stickToBottom, false);

  onForceStickToBottom(state);
  assert.equal(state.stickToBottom, true);
  assert.equal(state.showJumpBottom, false);
});

test("downward wheel while already at bottom re-attaches without waiting for a scroll event", () => {
  const state = createScrollFollowState();
  const metrics = { scrollTop: 1400, scrollHeight: 2000, clientHeight: 600 };
  onKeyDown(state, "ArrowUp");
  assert.equal(state.stickToBottom, false);

  onWheel(state, 40, metrics);
  assert.equal(state.stickToBottom, true);
  assert.equal(state.showJumpBottom, false);
});
