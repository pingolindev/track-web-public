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
 * Put a clickable map marker within a keyboard's reach.
 *
 * MapLibre leaves a custom marker element to the app: it never adds, changes or
 * removes a tabindex the app sets, and adds none of its own to a marker without a
 * popup. Ours are plain divs with click listeners, so without this a keyboard or
 * switch user could not reach a member, a place or a destination on the map.
 *
 * The marker joins the Tab order as a button, and Enter or Space does exactly
 * what a click does: the key is turned into a click on the element, so the
 * marker's own click listener runs and nothing is handled twice. The key is kept
 * from the map, whose keyboard handler would otherwise read it too. Name the
 * marker separately (aria-label); a button needs one.
 */
export function makeMarkerKeyboardReachable(el: Pick<HTMLElement, 'tabIndex' | 'setAttribute' | 'addEventListener' | 'click'>): void {
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    el.click();
  });
}
