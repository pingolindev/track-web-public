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
 * What the browser says about its connection, for the place search.
 *
 * Metered: a big tile download nobody asked for waits for an unmetered
 * connection, the same rule in all three apps (Android gates the same load on
 * `isActiveNetworkMetered`). The web knows only where the browser says so,
 * through Chromium's Network Information API: Save-Data, or a cellular link.
 * Anywhere else it counts as unmetered.
 */

export interface ConnectionHints {
  saveData?: boolean;
  type?: string;
}

const browserNavigator = (): { connection?: ConnectionHints; onLine?: boolean } | undefined =>
  typeof navigator === 'undefined' ? undefined : (navigator as unknown as { connection?: ConnectionHints; onLine?: boolean });

export function onMeteredConnection(nav = browserNavigator()): boolean {
  const c = nav?.connection;
  return c?.saveData === true || c?.type === 'cellular';
}

/** The browser knows it is offline (it says nothing when it isn't sure). */
export function knownOffline(nav = browserNavigator()): boolean {
  return nav?.onLine === false;
}

/**
 * Run `fn` each time the browser comes back online; returns how to stop. A
 * search that couldn't run offline runs again by itself then, so nobody has
 * to repeat it. No-op without a window.
 */
export function onBackOnline(fn: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('online', fn);
  return () => window.removeEventListener('online', fn);
}
