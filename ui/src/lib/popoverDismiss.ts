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

/**
 * Should a pointer press somewhere on the page close an open popover?
 *
 * A MapLibre `click` on the canvas is not enough to close the map's context
 * menu. Without this, pressing anything the map does not own (a sidebar row,
 * a dialog, the notification bell) would leave the menu floating over
 * whatever opened next and under the modal overlay. The notification centre
 * has the same need: it would survive every modal that opened behind it.
 *
 * The rule is the ordinary popover one: a press outside the popover, and
 * outside whatever control toggles it, dismisses it. It is a pure predicate so
 * it can be tested without a DOM event loop. `keepSelectors` must include the
 * toggle itself, or pressing the toggle to close would dismiss on
 * `pointerdown` and re-open on the `click` that follows.
 */
export function shouldDismissPopover(
  target: Element | null,
  keepSelectors: string[]
): boolean {
  // No target means the press did not land on an element this document owns
  // (a press on the scrollbar, or a synthetic event). Nothing to keep open for.
  if (!target) return true;
  return !keepSelectors.some((selector) => target.closest(selector));
}
