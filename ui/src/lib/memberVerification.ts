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
 * Device-local "I compared this member's safety number out of band" marker.
 *
 * Mirrors track-android's `MemberVerificationStore` (a `member_verification`
 * SharedPreferences file) and track-ios's `MemberVerificationStore`
 * (prefix-namespaced UserDefaults keys).
 *
 * Kept per viewing account, for the keys that were compared:
 * `pingolin.member_verified_by.<viewer>` holds, per `<circle>:<member>`
 * (canonical ids), the sharing and signing keys the viewer compared and the
 * epoch-second they ticked the box. A tick shows only while those keys are
 * still the member's pinned keys and the keys on screen, so it never vouches
 * for keys the viewer didn't compare: an approved key change, a pin forgotten
 * and made again, and another account signed in on this browser all show no
 * tick. Kept across a sign-out, as the pins are; the account's erasure takes
 * it (the forget route).
 *
 * The ticks an older build kept (`pingolin.member_verified.<circle>.<member>`)
 * name no viewer and no keys, so they go unread: a lost tick is the safe side.
 */
import { canonicalIdOrNull } from './canonicalId';

/** An older build's ticks: no viewer, no keys. Dropped when ticks are read. */
export const LEGACY_PREFIX = 'pingolin.member_verified.';
/** One viewing account's ticks. */
export const VIEWER_PREFIX = 'pingolin.member_verified_by.';

/** The keys a viewer compared (hex, as the pins keep them). */
export interface ComparedKeys {
  sharing: string;
  signing: string;
}

interface Tick extends ComparedKeys {
  /** Epoch seconds, as the android/ios stores record it. */
  at: number;
}

/**
 * localStorage throws (rather than returning null) in a partitioned or
 * storage-blocked context (Safari private browsing, an embedded frame with
 * third-party storage denied). A verification marker is a nicety, so every
 * accessor degrades to "not verified" instead of taking the modal down with it.
 */
function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** Where `viewer`'s ticks are kept (a canonical id). */
const ticksKey = (viewer: string): string => `${VIEWER_PREFIX}${viewer}`;

const keyHex = (h: unknown): string | null =>
  typeof h === 'string' && /^[0-9a-fA-F]{64}$/.test(h) ? h.toLowerCase() : null;

const entryOf = (circleId: string, userId: string): string | null => {
  const circle = canonicalIdOrNull(circleId);
  const member = canonicalIdOrNull(userId);
  return circle && member ? `${circle}:${member}` : null;
};

function sweepLegacy(storage: Storage): void {
  const legacy: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k && k.startsWith(LEGACY_PREFIX)) legacy.push(k);
  }
  for (const k of legacy) storage.removeItem(k);
}

/** The viewer's ticks as kept; an entry that doesn't hold together reads as none. */
function readTicks(storage: Storage, viewer: string): Record<string, Tick> {
  sweepLegacy(storage);
  const raw = storage.getItem(ticksKey(viewer));
  const parsed: unknown = raw ? JSON.parse(raw) : {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const ticks: Record<string, Tick> = {};
  for (const [entry, value] of Object.entries(parsed as Record<string, { sharing?: unknown; signing?: unknown; at?: unknown }>)) {
    const sharing = keyHex(value?.sharing);
    const signing = keyHex(value?.signing);
    const at = Number(value?.at);
    if (sharing && signing && Number.isFinite(at) && at > 0) ticks[entry] = { sharing, signing, at };
  }
  return ticks;
}

/** The keys `viewer` compared for the member, and when; null when there is no tick. */
export function verifiedTick(viewer: string | null | undefined, circleId: string, userId: string): Tick | null {
  try {
    const storage = safeStorage();
    const who = canonicalIdOrNull(viewer);
    const entry = entryOf(circleId, userId);
    if (!storage || !who || !entry) return null;
    return readTicks(storage, who)[entry] ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether the tick shows: `viewer` compared exactly these keys, and every one
 * of `now` (the member's pinned keys, the keys on screen) is still them. None
 * given, or one unknown, shows none.
 */
export function isVerified(
  viewer: string | null | undefined,
  circleId: string,
  userId: string,
  ...now: Array<ComparedKeys | null | undefined>
): boolean {
  const tick = verifiedTick(viewer, circleId, userId);
  if (!tick || now.length === 0) return false;
  return now.every((k) => keyHex(k?.sharing) === tick.sharing && keyHex(k?.signing) === tick.signing);
}

function writeTicks(viewer: string | null | undefined, change: (ticks: Record<string, Tick>) => void): void {
  try {
    const storage = safeStorage();
    const who = canonicalIdOrNull(viewer);
    if (!storage || !who) return;
    const ticks = readTicks(storage, who);
    change(ticks);
    if (Object.keys(ticks).length) storage.setItem(ticksKey(who), JSON.stringify(ticks));
    else storage.removeItem(ticksKey(who));
  } catch { /* storage blocked: the tick just doesn't persist */ }
}

/** `viewer` compared `keys` for the member, now. */
export function setVerified(viewer: string | null | undefined, circleId: string, userId: string, keys: ComparedKeys): void {
  const entry = entryOf(circleId, userId);
  const sharing = keyHex(keys.sharing);
  const signing = keyHex(keys.signing);
  if (!entry || !sharing || !signing) return;
  writeTicks(viewer, (ticks) => {
    ticks[entry] = { sharing, signing, at: Math.floor(Date.now() / 1000) };
  });
}

/** Drop `viewer`'s tick for the member (e.g. after their pin changes). */
export function clearVerified(viewer: string | null | undefined, circleId: string, userId: string): void {
  const entry = entryOf(circleId, userId);
  if (!entry) return;
  writeTicks(viewer, (ticks) => {
    delete ticks[entry];
  });
}

/** Every tick of `viewer` (the account's erasure); no other viewer's. */
export function forgetViewerTicks(viewer: string | null | undefined): void {
  try {
    const who = canonicalIdOrNull(viewer);
    if (who) safeStorage()?.removeItem(ticksKey(who));
  } catch { /* ignore */ }
}
