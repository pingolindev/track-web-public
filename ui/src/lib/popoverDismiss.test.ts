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

import { describe, it, expect } from 'vitest';
import { shouldDismissPopover } from './popoverDismiss';

/**
 * The predicate behind the map context menu's and the notification centre's
 * outside-press dismissal.
 *
 * The suite runs on `environment: 'node'` (vitest.config.ts) and jsdom is not a
 * dependency, so the element is a stub: `closest` walks self-then-ancestors and
 * matches a single class selector, which is exactly what the browser does and
 * the only selector shape this predicate is given. A stub that just returned
 * true/false would only be testing the test.
 */
type Node = { classes: string[]; parent: Node | null };

function el(classes: string[], parent: Node | null = null): Node & { closest: (s: string) => Node | null } {
  const node: Node = { classes, parent };
  return {
    ...node,
    closest(selector: string) {
      const wanted = selector.replace(/^\./, '');
      for (let cur: Node | null = node; cur; cur = cur.parent) {
        if (cur.classes.includes(wanted)) return cur;
      }
      return null;
    },
  };
}

describe('shouldDismissPopover', () => {
  it('keeps the popover open for a press inside it', () => {
    const menu = { classes: ['context-menu'], parent: null };
    const item = el(['context-menu-item'], menu);
    expect(shouldDismissPopover(item as unknown as Element, ['.context-menu'])).toBe(false);
  });

  it('dismisses for a press on an unrelated surface', () => {
    const sidebar = { classes: ['floating-sidebar'], parent: null };
    const row = el(['section-item-btn'], sidebar);
    expect(shouldDismissPopover(row as unknown as Element, ['.context-menu'])).toBe(true);
  });

  /** Leave the toggle out of the keep list and the bell dismisses on
   *  `pointerdown` then re-opens on the `click`, so it reads as dead. */
  it('keeps the popover open for a press on its own toggle', () => {
    const bell = { classes: ['notification-bell'], parent: null };
    const glyph = el([], bell);
    expect(
      shouldDismissPopover(glyph as unknown as Element, ['.notification-center', '.notification-bell'])
    ).toBe(false);
  });

  it('dismisses when the press lands on a dialog opened over the popover', () => {
    const overlay = { classes: ['modal-overlay'], parent: null };
    const modal = { classes: ['modal'], parent: overlay };
    const save = el(['btn', 'primary'], modal);
    expect(
      shouldDismissPopover(save as unknown as Element, ['.notification-center', '.notification-bell'])
    ).toBe(true);
  });

  it('dismisses when there is no target element at all', () => {
    expect(shouldDismissPopover(null, ['.context-menu'])).toBe(true);
  });

  it('matches any of several keep selectors, not just the first', () => {
    const panel = { classes: ['notification-center'], parent: null };
    const row = el(['notification-row'], panel);
    expect(
      shouldDismissPopover(row as unknown as Element, ['.notification-bell', '.notification-center'])
    ).toBe(false);
  });
});
