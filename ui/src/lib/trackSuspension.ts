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
 * Pingolin suspended this account's Track access after a report: every Track
 * call answers 403 `track_suspended`, except its data export and its
 * notifications. App.tsx then shows TrackSuspended in place of the map. Track
 * answering anything else again lifts it. Track's calls are the page's own
 * `/api/` paths; auth and the others never speak for Track.
 */
import { createSignal } from 'solid-js';

const [suspended, setSuspended] = createSignal(false);

export const trackSuspended = suspended;

/** The two reads a suspended account still gets: they say nothing about the suspension. */
export function stillAllowed(url: string): boolean {
  const path = url.split('?')[0].replace(/\/+$/, '');
  return path === '/api/v1/export' || path === '/api/v1/notifications';
}

/** What one answer says: suspended, lifted, or nothing. */
export function noteTrackAnswer(url: string, status: number, errorCode: string | undefined): void {
  if (!url.startsWith('/api/')) return;
  if (status === 403 && errorCode === 'track_suspended') setSuspended(true);
  else if (status >= 200 && status < 300 && !stillAllowed(url)) setSuspended(false);
}

/** Signed out: nothing carries over to the next account. */
export function clearTrackSuspension(): void {
  setSuspended(false);
}
