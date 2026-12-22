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
 * The open map's refresh rhythm: every 30 s while the tab is visible, at once
 * when it becomes visible again, and nothing while it is hidden. What must
 * still happen with nobody looking runs at a slower rate while hidden instead
 * (`hiddenIntervalMs`; the membership poll).
 *
 * There is no "Location polling" setting: an open map always refreshes.
 * Nobody looks at a hidden tab, so it costs nothing there; whoever does look
 * sees positions, and why somebody's is not updating, at most 30 s old.
 */

export const VISIBLE_REFRESH_MS = 30_000;
/** The places list, read again on the open map: how late it may find that a place was moved elsewhere. */
export const PLACES_REFRESH_MS = 120_000;

/** What this needs of `document`; a test passes its own. */
export interface VisibilitySource {
  readonly visibilityState: string;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface VisibleRefreshOptions {
  intervalMs?: number;
  /**
   * While the tab is hidden, refresh every this many ms instead of never.
   * Becoming visible still refreshes at once and returns to `intervalMs`.
   */
  hiddenIntervalMs?: number;
  /** Refresh at once when started in a visible tab (default true). */
  immediate?: boolean;
  /** Defaults to the page's `document`; with none (a test runner), always visible. */
  doc?: VisibilitySource;
}

/**
 * Run `refresh` every `intervalMs` while the tab is visible, at once whenever
 * it becomes visible again (the interval then counts from there), and while it
 * is hidden never, or every `hiddenIntervalMs` when one is given (counted from
 * when it was hidden). Returns the function that stops it.
 */
export function refreshWhileVisible(refresh: () => void, options: VisibleRefreshOptions = {}): () => void {
  const intervalMs = options.intervalMs ?? VISIBLE_REFRESH_MS;
  const hiddenIntervalMs = options.hiddenIntervalMs;
  const doc: VisibilitySource | undefined =
    options.doc ?? (globalThis as { document?: VisibilitySource }).document;
  const visible = () => !doc || doc.visibilityState === 'visible';

  let timer: ReturnType<typeof setInterval> | null = null;
  // At the rate for the tab as it is now; hidden, only with a hidden rate.
  const arm = () => {
    if (timer !== null) return;
    if (visible()) timer = setInterval(refresh, intervalMs);
    else if (hiddenIntervalMs !== undefined) timer = setInterval(refresh, hiddenIntervalMs);
  };
  const disarm = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
  const onVisibilityChange = () => {
    disarm();
    if (visible()) refresh();
    arm();
  };

  doc?.addEventListener('visibilitychange', onVisibilityChange);
  if (visible() && (options.immediate ?? true)) refresh();
  arm();
  return () => {
    doc?.removeEventListener('visibilitychange', onVisibilityChange);
    disarm();
  };
}
