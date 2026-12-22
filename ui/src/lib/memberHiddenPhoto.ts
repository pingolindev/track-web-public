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
 * "Hide photo": the members whose picture this account doesn't want to see.
 *
 * Kept per viewing account, like the safety-number ticks (lib/memberVerification):
 * `pingolin.member_hidden_photo.<viewer>` holds, per member (canonical ids), the
 * epoch second they were hidden at. A member is hidden in every circle. Kept
 * across a sign-out; the account's erasure takes it (the forget route).
 */
import { canonicalIdOrNull } from './canonicalId';

/** One viewing account's hidden members: `<prefix>.<viewer>` (lib/localState PER_ACCOUNT_PREFIXES). */
export const HIDDEN_PHOTO_PREFIX = 'pingolin.member_hidden_photo';

/** localStorage, or null where the browser blocks it. */
function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

const storageKey = (viewer: string): string => `${HIDDEN_PHOTO_PREFIX}.${viewer}`;

/** What couldn't be kept (storage blocked or full) holds until the page is left. */
const here = new Map<string, boolean>();
const hereKey = (viewer: string, member: string): string => `${viewer}:${member}`;

/** The viewer's hidden members as kept; an entry that doesn't hold together reads as none. */
function readHidden(storage: Storage, viewer: string): Record<string, number> {
  const raw = storage.getItem(storageKey(viewer));
  const parsed: unknown = raw ? JSON.parse(raw) : {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const hidden: Record<string, number> = {};
  for (const [member, at] of Object.entries(parsed as Record<string, unknown>)) {
    const id = canonicalIdOrNull(member);
    if (id && typeof at === 'number' && Number.isFinite(at) && at > 0) hidden[id] = at;
  }
  return hidden;
}

/** Whether `viewer` hid `member`'s picture on this browser. */
export function isPhotoHidden(viewer: string | null | undefined, member: string | null | undefined): boolean {
  const who = canonicalIdOrNull(viewer);
  const id = canonicalIdOrNull(member);
  if (!who || !id) return false;
  const unkept = here.get(hereKey(who, id));
  if (unkept !== undefined) return unkept;
  try {
    const storage = safeStorage();
    return !!storage && readHidden(storage, who)[id] !== undefined;
  } catch {
    return false;
  }
}

/** Hide `member`'s picture from `viewer`, or show it again. */
export function setPhotoHidden(viewer: string | null | undefined, member: string | null | undefined, hide: boolean): void {
  const who = canonicalIdOrNull(viewer);
  const id = canonicalIdOrNull(member);
  if (!who || !id) return;
  try {
    const storage = safeStorage();
    if (!storage) throw new Error('no storage');
    let hidden: Record<string, number> = {};
    try {
      hidden = readHidden(storage, who);
    } catch { /* what is kept doesn't read: it starts over */ }
    if (hide) hidden[id] = Math.floor(Date.now() / 1000);
    else delete hidden[id];
    if (Object.keys(hidden).length) storage.setItem(storageKey(who), JSON.stringify(hidden));
    else storage.removeItem(storageKey(who));
    here.delete(hereKey(who, id));
  } catch {
    here.set(hereKey(who, id), hide);
  }
}
