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
 * The records read: every circle's refresh records above what this browser
 * already holds, and the heads of its active members, in one call: paged,
 * the same map continuing it.
 *
 * The server is not trusted with anything here, only asked. A reply that
 * doesn't hold together is no answer (the caller keeps what it holds and asks
 * again later), never a partial truth:
 *  - every record is above the circle's `since` and above the one before it,
 *    in version order, each once;
 *  - every record and signature decodes from hex, at the lengths the format
 *    allows; heads are 69 bytes with 64-byte signatures;
 *  - heads come only with a circle's last page (`complete`);
 *  - a page that says `more` but moves nothing on is a loop, and ends it.
 * What the records say is checked by the verification; this reads.
 */

import { apiPost, apiPut, isApiSuccess, type ApiResponse } from './apiClient';
import { HEAD_LEN, MAX_VERSION } from './refreshRecord';
import { canonicalIdOrNull, namesPersonalSlot } from './canonicalId';

/** A record as served: its wire and its signature. */
export interface ServedRecord {
  version: number;
  wire: Uint8Array;
  signature: Uint8Array;
  /** The signature's ML-DSA half, when its signer made one. */
  signatureMldsa?: Uint8Array;
}

/** A member's head as served. */
export interface ServedHead {
  userId: string;
  head: Uint8Array;
  signature: Uint8Array;
  /** The signature's ML-DSA half, when its signer made one. */
  signatureMldsa?: Uint8Array;
}

export interface CircleRecords {
  circleId: string;
  /** Above `since`, oldest first. */
  records: ServedRecord[];
  heads: ServedHead[];
}

export type RecordsRead = { ok: true; circles: CircleRecords[] } | { ok: false };

interface WireReply {
  circles?: Array<{
    circle_id?: unknown;
    records?: Array<{ version?: unknown; record?: unknown; signature?: unknown; signature_mldsa?: unknown }>;
    heads?: Array<{ user_id?: unknown; head?: unknown; signature?: unknown; signature_mldsa?: unknown }>;
    complete?: unknown;
  }>;
  more?: unknown;
}

/** The most pages one read follows (100 records each): far above any real circle. */
export const MAX_PAGES = 50;
/** The largest wire: a transition naming 200 members. */
const MAX_WIRE_LEN = 103 + 66 * 200 + 64;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An ML-DSA-65 signature's length. */
const MLDSA_LEN = 3309;

function bytesOf(hex: unknown, min: number, max: number): Uint8Array | null {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null;
  const n = hex.length / 2;
  if (n < min || n > max) return null;
  return Uint8Array.from({ length: n }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

/**
 * Read every circle's records above `since` (a circle it doesn't name: from 0),
 * following the pages to the end. `post` is the API call (tests replace it).
 */
export async function readRefreshRecords(
  since: Record<string, number>,
  post: (url: string, body: unknown) => Promise<ApiResponse<WireReply>> = (url, body) => apiPost<WireReply>(url, body),
): Promise<RecordsRead> {
  const map: Record<string, number> = {};
  for (const [c, v] of Object.entries(since)) map[c.toLowerCase()] = v;
  const got = new Map<string, CircleRecords>();
  const done = new Set<string>();

  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await post('/api/v1/circles/refresh-records', { since: map });
    if (!isApiSuccess(res) || !res.data || !Array.isArray(res.data.circles)) return { ok: false };
    let moved = false;
    for (const c of res.data.circles) {
      const circleId = typeof c.circle_id === 'string' ? c.circle_id.toLowerCase() : '';
      if (!UUID_RE.test(circleId) || !Array.isArray(c.records) || !Array.isArray(c.heads)) return { ok: false };
      // The personal key's slot is no circle, and the server lists only circles
      // the account is an active member of: an entry naming it is dropped, the
      // rest of the reply taken.
      if (namesPersonalSlot(circleId)) {
        console.warn('[refresh] the records read named the personal key\'s slot as a circle: that entry is dropped');
        continue;
      }
      const entry = got.get(circleId) ?? { circleId, records: [], heads: [] };
      let floor = entry.records.length ? entry.records[entry.records.length - 1].version : (map[circleId] ?? 0);
      for (const r of c.records) {
        const version = r.version;
        if (typeof version !== 'number' || !Number.isInteger(version) || version <= floor || version > MAX_VERSION) return { ok: false };
        const wire = bytesOf(r.record, 103 + 32, MAX_WIRE_LEN);
        const signature = bytesOf(r.signature, 64, 64);
        // A half is 3309 bytes, or absent; anything else refuses the read, as a bad signature does.
        const signatureMldsa = r.signature_mldsa == null ? undefined : bytesOf(r.signature_mldsa, MLDSA_LEN, MLDSA_LEN);
        if (!wire || !signature || signatureMldsa === null) return { ok: false };
        entry.records.push({ version, wire, signature, ...(signatureMldsa ? { signatureMldsa } : {}) });
        floor = version;
        moved = true;
      }
      if (c.complete === true) {
        // Every page lists every circle; a complete one carries its heads each
        // time, and the newest page's are the ones that stand.
        const heads: ServedHead[] = [];
        for (const h of c.heads) {
          // Canonical, as this account's own id is.
          const userId = canonicalIdOrNull(h.user_id) ?? '';
          const head = bytesOf(h.head, HEAD_LEN, HEAD_LEN);
          const signature = bytesOf(h.signature, 64, 64);
          const signatureMldsa = h.signature_mldsa == null ? undefined : bytesOf(h.signature_mldsa, MLDSA_LEN, MLDSA_LEN);
          if (!UUID_RE.test(userId) || !head || !signature || signatureMldsa === null) return { ok: false };
          heads.push({ userId, head, signature, ...(signatureMldsa ? { signatureMldsa } : {}) });
        }
        entry.heads = heads;
        done.add(circleId);
      } else if (c.heads.length > 0) {
        return { ok: false };
      } else {
        done.delete(circleId);
      }
      got.set(circleId, entry);
    }
    if (res.data.more !== true) {
      // The last page: every circle it lists is complete.
      if ([...got.keys()].some((c) => !done.has(c))) return { ok: false };
      return { ok: true, circles: [...got.values()] };
    }
    if (!moved) return { ok: false };
    for (const [c, entry] of got) {
      if (entry.records.length) map[c] = entry.records[entry.records.length - 1].version;
    }
  }
  return { ok: false };
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Publish this account's head for a circle: true when the server answered (it
 * stored the head, or keeps a newer one or this very one); false on anything
 * else, and the next import tries again.
 */
export async function putOwnHead(
  circleId: string,
  head: Uint8Array,
  signature: Uint8Array,
  put: (url: string, body: unknown) => Promise<ApiResponse<{ stored: boolean }>> = (url, body) => apiPut<{ stored: boolean }>(url, body),
  signatureMldsa?: Uint8Array,
): Promise<boolean> {
  const res = await put(`/api/v1/circles/${circleId}/head`, {
    head: toHex(head), signature: toHex(signature), ...(signatureMldsa ? { signature_mldsa: toHex(signatureMldsa) } : {}),
  });
  if (!isApiSuccess(res)) {
    console.warn(`[refresh] circle ${circleId}: this account's head wasn't published (${res.status ?? 'no answer'} ${res.errorCode ?? ''}); the next import tries again`);
    return false;
  }
  return true;
}
