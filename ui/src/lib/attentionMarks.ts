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
 * What this browser remembers about "needs attention" alerts, per account and
 * across reloads (track-android `SosMarks` and iOS `SOSAlarmMarks` do the
 * same):
 * - `seen`: the payload hashes it saw current, per alert. This is what keeps an
 *   alert sticky after the circle's key rotates: its fields then open only
 *   under the older key, and without the mark a reload would hide a genuine,
 *   unanswered alert the phones are still ringing.
 * - `ended`: alerts a "resolved" row closed. Never shown again, whatever a
 *   server lists later.
 * - `rosterEnded`: alerts whose raiser a roster showed gone after they were
 *   seen current. Never sticky again.
 *
 * Ids and hashes only, never who or where. An entry is kept for a day after
 * the alert's sealed time (after that it never alarms anyway), and the whole
 * set goes at sign-out. Storage that can't be read or written leaves the marks
 * in memory.
 */
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { canonicalIdOrNull } from './canonicalId';

/** An alert older than this by its sealed time never alarms (track-android SosMarks.MAX_SOS_ALARM_AGE_MS, iOS). */
export const MAX_ALARM_AGE_MS = 86_400_000;

/** `<prefix>.<account id>` in localStorage (lib/localState PER_ACCOUNT_PREFIXES). */
export const ATTENTION_MARKS_PREFIX = 'pingolin.attention_marks';

/** Payload hashes kept per alert, the newest: each reseal adds one (track-android SosMarks.MAX_HASHES). */
export const MAX_HASHES = 16;

export interface AttentionMarks {
  /** Alert id → the payload hashes seen current, and the newest sealed time (ms) among them. */
  seen: Record<string, { hashes: string[]; at: number }>;
  /** Alert id → when it was marked (ms): its sealed time where known. */
  ended: Record<string, number>;
  rosterEnded: Record<string, number>;
}

export function emptyMarks(): AttentionMarks {
  return { seen: {}, ended: {}, rosterEnded: {} };
}

/**
 * An alert's payload as served: SHA-256 over each sealed field, nonce then
 * ciphertext, each prefixed with its UTF-8 length (4 bytes, big-endian), in
 * hex; the raiser id, position, time and device id in that order. The same
 * hash as track-android `SosJudge.payloadHash` and iOS. A reseal gives new
 * bytes, so a new hash.
 */
export function payloadHash(fields: Array<{ nonce: string; ciphertext: string } | null | undefined>): string {
  const hash = sha256.create();
  for (const field of fields) {
    for (const part of [field?.nonce ?? '', field?.ciphertext ?? '']) {
      const bytes = utf8ToBytes(part);
      const length = new Uint8Array(4);
      new DataView(length.buffer).setUint32(0, bytes.length, false);
      hash.update(length);
      hash.update(bytes);
    }
  }
  return bytesToHex(hash.digest());
}

const key = (account: string): string => `${ATTENTION_MARKS_PREFIX}.${account}`;
const HASH = /^[0-9a-f]{64}$/;
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** The marks younger than a day at `now`; everything else goes. */
export function pruneMarks(marks: AttentionMarks, now: number): AttentionMarks {
  const fresh = (at: number) => now - at <= MAX_ALARM_AGE_MS;
  const out = emptyMarks();
  for (const [id, entry] of Object.entries(marks.seen)) if (fresh(entry.at)) out.seen[id] = entry;
  for (const [id, at] of Object.entries(marks.ended)) if (fresh(at)) out.ended[id] = at;
  for (const [id, at] of Object.entries(marks.rosterEnded)) if (fresh(at)) out.rosterEnded[id] = at;
  return out;
}

/**
 * The account's marks as stored, pruned. Anything that doesn't read as marks
 * (no storage, a parse error, another shape) is none: what is in memory then is
 * all there is.
 */
export function readMarks(storage: Storage | null, account: string, now: number): AttentionMarks {
  const marks = emptyMarks();
  let raw: string | null = null;
  try {
    raw = storage?.getItem(key(account)) ?? null;
  } catch {
    return marks;
  }
  if (!raw) return marks;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return marks;
  }
  if (!parsed || typeof parsed !== 'object') return marks;
  const p = parsed as Record<string, unknown>;
  const ids = (v: unknown): Array<[string, unknown]> =>
    v && typeof v === 'object' ? Object.entries(v as Record<string, unknown>) : [];
  for (const [id, entry] of ids(p.seen)) {
    const canonical = canonicalIdOrNull(id);
    if (!canonical || !entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const hashes = Array.isArray(e.hashes) ? e.hashes.filter((h): h is string => typeof h === 'string' && HASH.test(h)) : [];
    if (hashes.length > 0 && isTime(e.at)) marks.seen[canonical] = { hashes: hashes.slice(-MAX_HASHES), at: e.at };
  }
  for (const [id, at] of ids(p.ended)) {
    const canonical = canonicalIdOrNull(id);
    if (canonical && isTime(at)) marks.ended[canonical] = at;
  }
  for (const [id, at] of ids(p.rosterEnded)) {
    const canonical = canonicalIdOrNull(id);
    if (canonical && isTime(at)) marks.rosterEnded[canonical] = at;
  }
  return pruneMarks(marks, now);
}

/** Keep the account's marks. A write that fails leaves them in memory only. */
export function writeMarks(storage: Storage | null, account: string, marks: AttentionMarks): void {
  try {
    storage?.setItem(key(account), JSON.stringify(marks));
  } catch {
    // Full or unavailable storage: in memory only.
  }
}

/** Forget the account's marks (sign-out). */
export function removeMarks(storage: Storage | null, account: string): void {
  try {
    storage?.removeItem(key(account));
  } catch {
    // Nothing to remove from storage that can't be reached.
  }
}
