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
 * The one dialog element every modal renders inside its overlay. A bare `<div
 * class="modal">` has no dialog role and no name, leaves focus on the page
 * behind the backdrop, and closes on Escape only where MapView's own list
 * names the modal. Here:
 *
 * - `role="dialog"`, `aria-modal`, named by its title (`labelledBy`) or a label;
 * - on opening, focus moves into it (an `[autofocus]` / `[data-autofocus]`
 *   element, else the dialog itself), and goes back to what had it on closing;
 * - Tab and Shift+Tab stay inside (lib/dialogFocus);
 * - Escape calls `onEscape`, the same close its overlay uses, and goes no
 *   further, so MapView's page-wide Escape list never closes a second one. A
 *   dialog that wants an explicit answer passes none, and Escape there does
 *   nothing at all (the modal under it stays too), wherever focus is while
 *   it is open (lib/dialogFocus `swallowEscape`).
 *
 * The overlay stays each modal's own: when a backdrop click closes it, and
 * whether a drag that ends there counts, differs between them on purpose.
 */
import { JSX, onCleanup, onMount, splitProps } from 'solid-js';
import { FOCUSABLE, answerOnlyListeners, wrapFocus } from '../lib/dialogFocus';

export interface DialogProps extends JSX.HTMLAttributes<HTMLDivElement> {
  /** The id of the element that names the dialog, usually its title. */
  labelledBy?: string;
  /** Escape closes it; omit for a dialog that needs an explicit answer. */
  onEscape?: () => void;
}

export default function Dialog(props: DialogProps): JSX.Element {
  const [own, rest] = splitProps(props, ['labelledBy', 'onEscape', 'children', 'ref']);
  let el!: HTMLDivElement;
  let opener: Element | null = null;

  onMount(() => {
    opener = document.activeElement;
    const first = el.querySelector<HTMLElement>('[autofocus], [data-autofocus]');
    (first ?? el).focus({ preventScroll: true });
  });

  onCleanup(() => {
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
  });

  // No answer by Escape, from anywhere: a click on this dialog's backdrop
  // would leave focus on <body>, outside the handler below. And such a press
  // keeps focus where it was in the dialog. This dialog's own listeners, so
  // another open one never takes them away.
  if (!own.onEscape) {
    const guard = answerOnlyListeners((target) => el.contains(target as Node));
    onMount(() => guard.attach(document));
    onCleanup(() => guard.detach(document));
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      // Taken here either way: a dialog that wants an answer must not let
      // MapView's page-wide list close the modal under it (the notice opens
      // over "Create circle" and the invitations), leaving half a flow.
      e.stopPropagation();
      e.preventDefault();
      own.onEscape?.();
      return;
    }
    if (e.key !== 'Tab') return;
    const items = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((x) => x.getClientRects().length > 0);
    if (items.length === 0) {
      e.preventDefault();
      el.focus({ preventScroll: true });
      return;
    }
    const to = wrapFocus(items, document.activeElement as HTMLElement | null, e.shiftKey);
    if (to) {
      e.preventDefault();
      to.focus();
    }
  };

  return (
    <div
      {...rest}
      ref={(node) => {
        el = node;
        if (typeof own.ref === 'function') (own.ref as (n: HTMLDivElement) => void)(node);
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby={own.labelledBy}
      tabIndex={-1}
      on:keydown={onKeyDown}
      onClick={(e) => e.stopPropagation()}
    >
      {own.children}
    </div>
  );
}
