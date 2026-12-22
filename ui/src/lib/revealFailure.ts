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
 * Bring a dialog's first failure message into view. A save that leaves the
 * place dialog open says why at the end of its form, below Place Visibility,
 * and a dialog scrolled to its alerts would show only "Create" turning into
 * "Save", with the words out of view.
 *
 * The least scroll that shows it (`block: 'nearest'`), smooth unless the
 * person asked for reduced motion. Focus stays where it is: the message is a
 * role="alert", which announces itself.
 */

/** The part of an element this needs (a fake in tests). */
export interface Revealable {
  scrollIntoView(options: ScrollIntoViewOptions): void;
}

/** Where the message is looked for: the dialog. */
export interface FailureRoot {
  querySelector(selectors: string): Revealable | null;
}

/** Scroll the first element `selector` finds under `root` into view; it, or null when there is none. */
export function revealFirstFailure(root: FailureRoot | null | undefined, selector: string, reduceMotion: boolean): Revealable | null {
  const el = root?.querySelector(selector) ?? null;
  el?.scrollIntoView({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
  return el;
}

/** Whether the person asked for reduced motion; false where that can't be read. */
export function prefersReducedMotion(
  win: { matchMedia?: (query: string) => { matches: boolean } } | undefined = typeof window === 'undefined' ? undefined : window,
): boolean {
  try {
    return win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  } catch {
    return false;
  }
}
