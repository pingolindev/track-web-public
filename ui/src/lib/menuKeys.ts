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
 * Where a key takes focus in an open menu (the circle's "More" menu): the
 * index of the item to focus, 'close' (Escape and Tab close it, and focus goes
 * back to the button that opened it), or null for a key the menu leaves alone.
 * Arrows wrap; from no item, Down goes to the first and Up to the last. Pure,
 * so the rules are tested without a DOM.
 */
export function menuKeyMove(key: string, current: number, count: number): number | 'close' | null {
  if (key === 'Escape' || key === 'Tab') return 'close';
  if (count === 0) return null;
  switch (key) {
    case 'ArrowDown':
      return current < 0 || current >= count - 1 ? 0 : current + 1;
    case 'ArrowUp':
      return current <= 0 ? count - 1 : current - 1;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}
