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

import { createSignal, createUniqueId, For, onCleanup, onMount, Show, JSX } from 'solid-js';
import { Portal } from 'solid-js/web';
import { useT } from '../lib/i18n';

interface InfoPopoverProps {
  /** Heading inside the disclosure and the context named by the trigger. */
  title: string;
  /** One or more paragraphs shown inside the disclosure. */
  text: string | string[];
  /** Complete, translated accessible name for the trigger button. */
  ariaLabel: string;
}

/**
 * (i) button that opens reference copy without giving every explanation a
 * permanent row in a settings form. A short explanation opens as a popover;
 * longer copy, and every disclosure on a phone-width viewport, opens as a
 * bottom sheet so it can scroll without running off the bottom of the screen.
 *
 * The popover is rendered through a Portal so it can escape ancestors with
 * `overflow: hidden` (e.g., the floating sidebar) and not get clipped by the
 * map underneath. Positioned from the trigger's bounding rect and clamped to
 * every viewport edge.
 *
 * The trigger names its topic rather than every button saying "More info".
 * `aria-controls` points at the disclosure; the disclosure is a non-modal
 * dialog named by its visible heading. Escape closes it and returns focus to
 * the trigger. Clicking outside also dismisses, and resizing dismisses so a
 * docked sheet never survives into a different layout.
 */
export function InfoPopover(props: InfoPopoverProps): JSX.Element {
  const t = useT();
  const [open, setOpen] = createSignal(false);
  const [sheet, setSheet] = createSignal(false);
  const [positioned, setPositioned] = createSignal(false);
  const [position, setPosition] = createSignal({ top: 0, left: 0 });
  let buttonRef: HTMLButtonElement | undefined;
  let popoverRef: HTMLDivElement | undefined;
  let positionFrame: number | undefined;
  const panelId = createUniqueId();
  const titleId = createUniqueId();
  const bodyId = createUniqueId();

  const POPOVER_MAX_WIDTH = 320;
  const VIEWPORT_MARGIN = 8;
  const SHEET_BREAKPOINT = 600;
  const LONG_COPY = 280;

  const paragraphs = () => Array.isArray(props.text) ? props.text : [props.text];

  const computePosition = () => {
    if (!buttonRef || !popoverRef || sheet()) return;
    const rect = buttonRef.getBoundingClientRect();
    const panel = popoverRef.getBoundingClientRect();
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - panel.width - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - panel.height - VIEWPORT_MARGIN);
    const left = Math.min(Math.max(rect.left, VIEWPORT_MARGIN), maxLeft);
    const below = rect.bottom + 6;
    const above = rect.top - panel.height - 6;
    const top = Math.min(Math.max(below <= maxTop ? below : above, VIEWPORT_MARGIN), maxTop);
    setPosition({ top, left });
    setPositioned(true);
  };

  const handleDocClick = (e: MouseEvent) => {
    if (!open()) return;
    if (e.target instanceof Node) {
      if (buttonRef?.contains(e.target)) return;
      if (popoverRef?.contains(e.target)) return;
    }
    setOpen(false);
  };

  const handleEsc = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !open()) return;
    // Capture phase: while a settings modal is open, Escape closes this
    // disclosure first rather than the whole form behind it.
    e.preventDefault();
    e.stopPropagation();
    closeAndRestoreFocus();
  };

  const handleScroll = (e: Event) => {
    if (!open()) return;
    if (e.target instanceof Node && popoverRef?.contains(e.target)) return;
    setOpen(false);
  };

  const handleResize = () => {
    if (open()) setOpen(false);
  };

  const closeAndRestoreFocus = () => {
    setOpen(false);
    buttonRef?.focus({ preventScroll: true });
  };

  const openDisclosure = () => {
    // Long copy opens as a bottom sheet (which scrolls), short copy as a popover.
    // Measure the normalised text's characters: `props.text.length` is the
    // paragraph count for array input, so a long multi-paragraph disclosure (e.g.
    // the per-category notification note, 3 paragraphs) would wrongly stay a
    // popover on viewports wider than SHEET_BREAKPOINT.
    const copyLength = paragraphs().reduce((total, paragraph) => total + paragraph.length, 0);
    const isSheet = copyLength > LONG_COPY || window.innerWidth <= SHEET_BREAKPOINT;
    setSheet(isSheet);
    setPositioned(false);
    setOpen(true);
    positionFrame = window.requestAnimationFrame(() => {
      computePosition();
      popoverRef?.focus({ preventScroll: true });
    });
  };

  onMount(() => {
    document.addEventListener('click', handleDocClick);
    document.addEventListener('keydown', handleEsc, true);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleResize);
  });
  onCleanup(() => {
    if (positionFrame !== undefined) window.cancelAnimationFrame(positionFrame);
    document.removeEventListener('click', handleDocClick);
    document.removeEventListener('keydown', handleEsc, true);
    window.removeEventListener('scroll', handleScroll, true);
    window.removeEventListener('resize', handleResize);
  });

  return (
    <>
      <button
        type="button"
        class="info-popover-button"
        ref={buttonRef}
        aria-label={props.ariaLabel}
        aria-expanded={open()}
        aria-controls={panelId}
        aria-haspopup="dialog"
        onClick={(e) => {
          e.stopPropagation();
          if (open()) setOpen(false);
          else openDisclosure();
        }}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="16" x2="12" y2="12" />
          <line x1="12" y1="8" x2="12.01" y2="8" />
        </svg>
      </button>
      <Show when={open()}>
        <Portal>
          <div
            id={panelId}
            ref={popoverRef}
            classList={{ 'info-popover': true, 'is-sheet': sheet() }}
            role="dialog"
            aria-modal="false"
            aria-labelledby={titleId}
            aria-describedby={bodyId}
            tabIndex={-1}
            style={sheet() ? undefined : {
              position: 'fixed',
              top: `${position().top}px`,
              left: `${position().left}px`,
              'max-width': `${POPOVER_MAX_WIDTH}px`,
              visibility: positioned() ? 'visible' : 'hidden',
            }}
          >
            <div class="info-popover-heading">
              <strong id={titleId}>{props.title}</strong>
              <button
                type="button"
                class="info-popover-close"
                aria-label={t('common.close')}
                onClick={closeAndRestoreFocus}
              >
                ×
              </button>
            </div>
            <div id={bodyId} class="info-popover-body">
              <For each={paragraphs()}>{(paragraph) => <p>{paragraph}</p>}</For>
            </div>
          </div>
        </Portal>
      </Show>
    </>
  );
}
