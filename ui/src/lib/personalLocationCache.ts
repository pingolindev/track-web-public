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
 * The person's own last location, decrypted, kept in this tab (sessionStorage,
 * never at rest in localStorage) so a reload shows it at once; it is cheap to
 * read again from the API. It is kept with the account it is of, and read back
 * only for that account: another account signed in on this tab never sees it.
 * One written by an older build, with no account, is dropped unread.
 */
import { canonicalIdOrNull } from './canonicalId';

export const PERSONAL_LOCATION_KEY = 'pingolin_personal_location';

export interface PersonalLocation {
  lat: number;
  lng: number;
  timestamp: Date;
}

const forget = (): void => {
  try { sessionStorage.removeItem(PERSONAL_LOCATION_KEY); } catch { /* ignore */ }
};

export function readPersonalLocation(account: string | null | undefined): PersonalLocation | null {
  const me = canonicalIdOrNull(account);
  let cached: string | null = null;
  try {
    cached = sessionStorage.getItem(PERSONAL_LOCATION_KEY);
  } catch {
    return null;
  }
  if (!cached || !me) return null;
  try {
    const parsed = JSON.parse(cached);
    const lat = typeof parsed?.lat === 'number' && isFinite(parsed.lat) ? parsed.lat : NaN;
    const lng = typeof parsed?.lng === 'number' && isFinite(parsed.lng) ? parsed.lng : NaN;
    if (parsed?.account === me && !isNaN(lat) && !isNaN(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      return { lat, lng, timestamp: new Date(parsed.timestamp) };
    }
  } catch { /* unreadable: dropped below */ }
  forget();
  return null;
}

export function writePersonalLocation(account: string | null | undefined, loc: PersonalLocation): void {
  const me = canonicalIdOrNull(account);
  if (!me) return;
  try {
    sessionStorage.setItem(PERSONAL_LOCATION_KEY, JSON.stringify({
      account: me,
      lat: loc.lat,
      lng: loc.lng,
      timestamp: loc.timestamp.toISOString(),
    }));
  } catch {
    // Ignore storage errors
  }
}
