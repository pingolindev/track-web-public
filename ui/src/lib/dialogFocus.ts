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
 * What keeps keyboard focus inside an open dialog. Pure, so the rules are
 * tested without a DOM; components/Dialog.tsx applies them.
 */

/** What can take focus inside a dialog, in document order. */
export const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/**
 * A dialog that wants an explicit answer (it has no `onEscape`) takes Escape
 * from the whole page while it is open: listened for on `document` in the
 * capture phase, it runs before any page-wide handler and the key goes no
 * further. Focus can leave the dialog (a click on its backdrop puts it on
 * <body>), and MapView's page-wide list would then close the modal under it.
 * Every other key passes untouched.
 */
export function swallowEscape(e: Pick<KeyboardEvent, 'key' | 'stopPropagation' | 'preventDefault'>): void {
  if (e.key !== 'Escape') return;
  e.stopPropagation();
  e.preventDefault();
}

/**
 * The same dialog keeps focus where it is when a press lands outside it (its
 * backdrop): a mouse or touch press there would otherwise move focus to
 * <body>, and a keyboard user who clicked by mistake would lose their place.
 * `inside`: whether the press's target is in the dialog. The click itself
 * still happens; only the focus move is held back.
 */
export function holdFocusOnOutsidePress(e: Pick<MouseEvent, 'preventDefault'>, inside: boolean): void {
  if (!inside) e.preventDefault();
}

/**
 * One answer-wanting dialog's two page-wide listeners, its own functions: the
 * browser keeps one registration per (type, function, capture), so with one
 * shared function two such dialogs open at once (the notice over a membership
 * question) would share it, and the first to close would take it away from the
 * other. Both in the capture phase on `document`. `inside`: whether a press's
 * target is in this dialog.
 */
export function answerOnlyListeners(inside: (target: EventTarget | null) => boolean): {
  attach: (doc: Pick<EventTarget, 'addEventListener'>) => void;
  detach: (doc: Pick<EventTarget, 'removeEventListener'>) => void;
} {
  const onKey = (e: Event) => swallowEscape(e as KeyboardEvent);
  const onPress = (e: Event) => holdFocusOnOutsidePress(e as MouseEvent, inside(e.target));
  return {
    attach: (doc) => {
      doc.addEventListener('keydown', onKey, true);
      doc.addEventListener('mousedown', onPress, true);
    },
    detach: (doc) => {
      doc.removeEventListener('keydown', onKey, true);
      doc.removeEventListener('mousedown', onPress, true);
    },
  };
}

/**
 * Where Tab (or Shift+Tab) must send focus so it stays in the dialog, or null
 * when the browser's own move stays inside: from the last item Tab wraps to the
 * first, from the first item (or from the dialog itself, which holds focus when
 * it opens) Shift+Tab wraps to the last. Focus that has got outside the dialog
 * is brought back to its first item (Shift+Tab: its last).
 */
export function wrapFocus<T>(items: readonly T[], active: T | null, shift: boolean): T | null {
  if (items.length === 0) return null;
  const first = items[0];
  const last = items[items.length - 1];
  const at = active === null ? -1 : items.indexOf(active);
  if (at === -1) return shift ? last : first;
  if (shift && at === 0) return last;
  if (!shift && at === items.length - 1) return first;
  return null;
}
