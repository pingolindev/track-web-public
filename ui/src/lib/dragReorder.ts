/*
 * Copyright (c) 2026 Pingolin LLC
 * This file is part of Pingolin Track.
 *
 * Pingolin Track is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * Pingolin Track is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with Pingolin Track. If not, see <https://www.gnu.org/licenses/>.
 */

import { createSignal, onCleanup, type Accessor } from 'solid-js';

/**
 * Pointer-events drag-to-reorder for a list. Works on mouse, touch, and pen.
 *
 * Touch uses press-and-hold to grab (so a quick tap still selects and a vertical
 * swipe still scrolls the list); mouse begins on a small move. While dragging the
 * grabbed row follows the pointer, and the list reorders *live*: the instant the
 * dragged row's leading edge meets the next row's near edge it moves into that
 * slot and the other rows flip-animate out of the way, before the pointer is
 * released. On drop, `persist` saves the final order.
 *
 * The target slot is derived from the pointer's displacement from where the drag
 * began (a multiple of the row pitch), with hysteresis: it advances outward the
 * instant the dragged row's leading edge reaches the next row's edge (the
 * inter-row gap into the next slot), but only retreats back once the pointer
 * returns past that boundary by an extra margin, so a small wobble can't flip a
 * swap back and forth.
 *
 * Rows must carry a stable `data-flip-key` attribute; the same DOM nodes are
 * reused across reorders (Solid's keyed <For>), so the grabbed node and the
 * animating siblings keep their identities throughout the drag.
 */
export interface DragReorderConfig {
  /** The list container: rows are looked up inside it. */
  container: () => HTMLElement | undefined;
  /** Current row keys, top to bottom. Read live, so it must reflect `reorder`. */
  orderedKeys: () => string[];
  /** Live during-drag reorder: apply this order to the data (no animation, no persist). */
  reorder: (orderedKeys: string[]) => void;
  /** On drop: persist the final order. `originalKeys` is the order at drag start, for revert. */
  persist: (orderedKeys: string[], originalKeys: string[]) => void;
  /** Press-and-hold delay before a touch drag starts (default 250ms). */
  longPressMs?: number;
}

export interface DragReorder {
  /** Key of the row currently being dragged (for a `.dragging` class). */
  draggingKey: Accessor<string | null>;
  /** Wire to each row's `onPointerDown`, passing that row's key. */
  start: (e: PointerEvent, key: string) => void;
  /** Call first inside a row's click handler to swallow the click after a drag. */
  didDrag: () => boolean;
}

const FLIP_MS = 200;

const sameOrder = (a: string[], b: string[]) =>
  a.length === b.length && a.every((k, i) => k === b[i]);

export function createDragReorder(cfg: DragReorderConfig): DragReorder {
  const longPressMs = cfg.longPressMs ?? 250;
  const moveCancelPx = 8; // touch: moving this far before the hold fires = a scroll
  const mouseStartPx = 5; // mouse: moving past this starts the drag

  const [draggingKey, setDraggingKey] = createSignal<string | null>(null);

  let pointerId = -1;
  let startX = 0;
  let startY = 0;
  let pressKey: string | null = null;
  let holdTimer: number | undefined;
  let dragging = false;
  let dragged = false; // set when a drag actually begins; consumed to swallow the click
  let originalOrder: string[] = []; // order at drag start, for revert + persist comparison

  // Grabbed-row state. `grabEl` follows the pointer via a translateY transform;
  // `naturalTop` is its current flow-slot top (no transform), refreshed on every
  // swap; `grabOffsetY` is where in the row it was grabbed so it stays pinned to
  // the pointer; `pitch` is the slot-to-slot distance (row height + any gap);
  // `startIndex` is its index at grab time and `lastSteps` the committed offset.
  let grabEl: HTMLElement | null = null;
  let grabOffsetY = 0;
  let naturalTop = 0;
  let pitch = 0;
  // Displacement into the next slot at which a swap fires: the inter-row gap,
  // so the swap triggers the instant the dragged row's leading edge meets the
  // neighbor's near edge. Set per drag in begin(); a small floor avoids a
  // zero-movement swap when rows are touching.
  let swapOffset = 0;
  let startIndex = 0;
  let lastSteps = 0;

  const blockScroll = (e: TouchEvent) => e.preventDefault();

  const rows = (): HTMLElement[] => {
    const c = cfg.container();
    return c ? Array.from(c.querySelectorAll<HTMLElement>('[data-flip-key]')) : [];
  };

  // Pin the grabbed row under the pointer.
  const follow = (clientY: number) => {
    if (grabEl) grabEl.style.transform = `translateY(${clientY - grabOffsetY - naturalTop}px)`;
  };

  // Apply the new order to the data, then flip the *other* rows from their old
  // slots to their new ones. The grabbed row is left pinned to the pointer; we
  // just refresh its new flow-slot top so `follow` stays accurate.
  const reorderWithFlip = (ids: string[], clientY: number) => {
    const before = new Map<string, number>();
    for (const el of rows()) {
      if (el === grabEl) continue;
      if (el.dataset.flipKey) before.set(el.dataset.flipKey, el.getBoundingClientRect().top);
    }

    cfg.reorder(ids); // Solid flushes the reorder synchronously.

    if (grabEl) {
      grabEl.style.transform = '';
      naturalTop = grabEl.getBoundingClientRect().top;
      follow(clientY);
    }

    for (const el of rows()) {
      if (el === grabEl) continue;
      const key = el.dataset.flipKey;
      if (!key || !before.has(key)) continue;
      const dy = before.get(key)! - el.getBoundingClientRect().top;
      if (!dy) continue;
      el.style.transition = 'none';
      el.style.transform = `translateY(${dy}px)`;
    }
    requestAnimationFrame(() => {
      for (const el of rows()) {
        if (el === grabEl || !el.style.transform) continue;
        el.style.transition = `transform ${FLIP_MS}ms ease`;
        el.style.transform = '';
        el.addEventListener('transitionend', () => { el.style.transition = ''; }, { once: true });
      }
    });
  };

  // Release the grabbed row: settle it home (animated on a real drop, snapped on
  // cancel) and clear the styles we applied.
  const finishGrab = (animate: boolean) => {
    const el = grabEl;
    grabEl = null;
    if (!el) return;
    const clear = () => {
      el.style.transition = '';
      el.style.transform = '';
      el.style.zIndex = '';
      el.style.position = '';
      el.style.willChange = '';
    };
    const tf = el.style.transform;
    if (animate && tf && tf !== 'translateY(0px)') {
      el.style.transition = `transform ${FLIP_MS}ms ease`;
      el.style.transform = '';
      el.addEventListener('transitionend', clear, { once: true });
    } else {
      clear();
    }
  };

  const teardown = (animate: boolean) => {
    if (holdTimer !== undefined) {
      clearTimeout(holdTimer);
      holdTimer = undefined;
    }
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    window.removeEventListener('touchmove', blockScroll);
    if (dragging) document.body.style.userSelect = '';
    dragging = false;
    pressKey = null;
    setDraggingKey(null);
    finishGrab(animate);
  };

  const begin = () => {
    if (pressKey === null) return;
    const list = rows();
    grabEl = list.find((el) => el.dataset.flipKey === pressKey) ?? null;
    if (grabEl) {
      const r = grabEl.getBoundingClientRect();
      grabOffsetY = startY - r.top;
      naturalTop = r.top;
      const i = list.indexOf(grabEl);
      pitch = (i + 1 < list.length
        ? list[i + 1].getBoundingClientRect().top - r.top
        : i - 1 >= 0
          ? r.top - list[i - 1].getBoundingClientRect().top
          : r.height) || r.height;
      // The dragged row's edge meets the neighbor's edge after travelling the
      // inter-row gap (pitch minus the row's own height). 4px floor so touching
      // rows don't swap on a zero-distance move.
      swapOffset = Math.max(pitch - r.height, 4);
      grabEl.style.position = 'relative';
      grabEl.style.zIndex = '20';
      grabEl.style.willChange = 'transform';
    }
    dragging = true;
    dragged = true;
    originalOrder = [...cfg.orderedKeys()];
    startIndex = originalOrder.indexOf(pressKey);
    lastSteps = 0;
    setDraggingKey(pressKey);
    document.body.style.userSelect = 'none';
    // Started from a stationary hold, so the browser hasn't begun a pan yet:
    // blocking touchmove from here reliably stops the list scrolling mid-drag.
    window.addEventListener('touchmove', blockScroll, { passive: false });
  };

  const onMove = (e: PointerEvent) => {
    if (e.pointerId !== pointerId) return;
    if (!dragging) {
      const dist = Math.hypot(e.clientX - startX, e.clientY - startY);
      if (e.pointerType === 'mouse') {
        if (dist > mouseStartPx) begin();
        else return;
      } else if (dist > moveCancelPx) {
        teardown(false); // moved before the hold fired → it's a scroll, let go
        return;
      } else {
        return;
      }
    }
    const dragKey = draggingKey();
    if (!grabEl || !dragKey || pitch <= 0) return;
    follow(e.clientY);

    const dy = e.clientY - startY; // pointer displacement from where the drag began
    // Retreat margin (anti-jitter). Bounded by the swap offset so the small,
    // eager edge offset can't push the retreat boundary negative, which would
    // make a swap impossible to undo without dragging back past the start.
    const hyst = Math.min(pitch * 0.12, swapOffset * 0.6);
    const maxDown = originalOrder.length - 1 - startIndex;
    const maxUp = startIndex;
    let steps = lastSteps;
    // Retreat toward the start slot first, but only past the boundary that
    // triggered the swap plus the hysteresis margin.
    while (steps > 0 && dy <= (steps - 1) * pitch + swapOffset - hyst) steps--;
    while (steps < 0 && dy >= (steps + 1) * pitch - swapOffset + hyst) steps++;
    // Then advance outward the moment the dragged row's leading edge reaches the
    // next row's near edge (swapOffset into the next slot).
    while (steps >= 0 && steps < maxDown && dy >= steps * pitch + swapOffset) steps++;
    while (steps <= 0 && steps > -maxUp && dy <= steps * pitch - swapOffset) steps--;
    if (steps === lastSteps) return;
    lastSteps = steps;

    const ids = [...originalOrder];
    ids.splice(startIndex, 1);
    ids.splice(startIndex + steps, 0, dragKey);
    reorderWithFlip(ids, e.clientY);
  };

  const onUp = (e: PointerEvent) => {
    if (e.pointerId !== pointerId) return;
    const dropped = dragging && e.type === 'pointerup';
    if (dropped) {
      const final = cfg.orderedKeys();
      if (!sameOrder(final, originalOrder)) cfg.persist(final, originalOrder);
    }
    teardown(dropped);
  };

  const start = (e: PointerEvent, key: string) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    pointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    pressKey = key;
    dragged = false;
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    if (e.pointerType !== 'mouse') {
      holdTimer = window.setTimeout(begin, longPressMs);
    }
  };

  onCleanup(() => teardown(false));

  return {
    draggingKey,
    start,
    didDrag: () => {
      const v = dragged;
      dragged = false;
      return v;
    },
  };
}
