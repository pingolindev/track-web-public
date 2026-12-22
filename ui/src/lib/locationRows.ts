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
 * One decoder for a location row, used by the store's poll
 * (stores/locations) and the map's discrete refresh (pages/MapView), so the
 * rules can't differ between the two paths:
 *
 * - A circle row naming me, by its plain or its sealed user id, in any
 *   spelling, is dropped before its payload is opened. Every co-member holds
 *   the circle key, so any of them (with the server's attribution) can write
 *   one; this browser's own position is the personal feed alone. A user id
 *   that is no UUID is dropped too, and counted.
 * - The payload, the sealed user id and the sealed timestamp each say which
 *   key version opened them, and the row is current only if every one of them
 *   used is the version this browser seals under. Anything else is history:
 *   never live, never a "last seen", never place-alert input. There is no
 *   grace window after a rotation: v(n-1) is exactly what a member that
 *   rotation removed holds.
 * - The row's plain `sharing_mode` and `approximate_radius_miles` say whether
 *   the member's position is an area rather than a point
 *   (lib/approximateLocation).
 *
 * Durable config (places, place keys, alert rules, names) keeps its own
 * policy; this is for live data only.
 */

import { AS_SENT, rowSharing, type RowSharing } from './approximateLocation';
import { canonicalIdOrNull, sameId } from './canonicalId';
import {
  SELF_CIRCLE_ID,
  decryptDataV2Opened,
  hasSessionKey,
  isCurrentKeyVersion,
  openLocationPayload,
  type EncryptedData,
} from './crypto';


/** The fields of a /locations row the decoder reads. */
export interface LocationRow {
  user_id?: string;
  encrypted_user_id?: EncryptedData;
  encrypted_payload?: {
    nonce: string;
    ciphertext: string;
    key_id?: string;
    wrapped_msg_key?: string;
    wrapped_msg_key_nonce?: string;
  };
  encrypted_timestamp?: EncryptedData;
  allow_alerts_on_me?: boolean;
  /** "exact" | "approximate" | "paused" (a lapsed pause); absent from an older server. */
  sharing_mode?: string;
  /** Under "approximate": the member's radius ±20 %, drawn afresh for every response. */
  approximate_radius_miles?: number;
}

/** A row that opened. */
export interface DecodedLocation {
  /** Canonical; the literal 'self' for a personal row. */
  userId: string;
  lat: number;
  lng: number;
  timestampMs: number;
  /** The time came out of an AEAD (in the payload, or the sealed field); otherwise it is this browser's clock. */
  timestampAuthenticated: boolean;
  accuracy: number | null;
  allowAlertsOnMe: boolean | undefined;
  /**
   * The sender moved this fix to the center of one of its privacy zones (the
   * payload's `zone_locked`). A place alert lets it change nothing; the map shows
   * it as sent.
   */
  zoneLocked: boolean;
  /** Every part used opened under the version this browser seals under. */
  current: boolean;
  senderVerified: boolean;
  /**
   * How the server says to show this member's position (lib/approximateLocation):
   * an area while they share an approximate location. Always as sent for the
   * personal feed, which is this account's own.
   */
  sharing: RowSharing;
}

export type DecodeResult =
  | { kind: 'row'; row: DecodedLocation }
  /** 'me': a circle row naming this account (not a fault). 'not-a-uuid': counted. 'unreadable': nothing opens it. */
  | { kind: 'drop'; reason: 'me' | 'not-a-uuid' | 'no-user' | 'unreadable' };

/** Fetch the session key a "s:" row names, into `circleId`'s cache (the caller's GET). */
export type SessionKeyFetch = (circleId: string, sessionKeyId: string) => Promise<unknown>;

const drop = (reason: 'me' | 'not-a-uuid' | 'no-user' | 'unreadable'): DecodeResult => ({ kind: 'drop', reason });

/**
 * Decode one row of `circleId`'s feed. `me` is this account; the personal
 * feed (SELF_CIRCLE_ID) carries no user id and is never dropped as "me".
 */
export async function decodeLocationRow(
  circleId: string,
  row: LocationRow,
  me: string | null,
  fetchSessionKey: SessionKeyFetch,
): Promise<DecodeResult> {
  const personal = circleId === SELF_CIRCLE_ID;
  const payload = row.encrypted_payload;
  if (!payload) return drop('unreadable');

  let userId = 'self';
  let versions: number[] = [];
  if (!personal) {
    const plain = typeof row.user_id === 'string' && row.user_id !== '' ? row.user_id : null;
    let sealed: { text: string; keyVersion: number } | null = null;
    if (row.encrypted_user_id) {
      try {
        sealed = decryptDataV2Opened(circleId, row.encrypted_user_id, 'user_id');
      } catch {
        sealed = null;
      }
    }
    // Before anything else opens: a row naming me is never mine.
    if (me && (sameId(plain, me) || sameId(sealed?.text, me))) return drop('me');
    const named = plain ?? sealed?.text ?? null;
    if (named === null) return drop('no-user');
    const canonical = canonicalIdOrNull(named);
    if (canonical === null) return drop('not-a-uuid');
    userId = canonical;
    if (plain === null && sealed) versions = [sealed.keyVersion];
  }

  if (payload.key_id && payload.key_id.startsWith('s:') && !hasSessionKey(circleId, payload.key_id)) {
    await fetchSessionKey(circleId, payload.key_id).catch(() => undefined);
  }
  // Bound for v3 by the member's id: a server that relabels the row derives
  // another pseudonym, fails the tag under every version and falls back to the
  // legacy read (senderVerified false). The personal feed is single-user.
  let opened;
  try {
    opened = openLocationPayload(circleId, payload, personal ? null : userId);
  } catch {
    opened = null;
  }
  if (!opened) return drop('unreadable');

  let decrypted: Record<string, unknown>;
  try {
    decrypted = JSON.parse(opened.json);
  } catch {
    return drop('unreadable');
  }
  const lat = typeof decrypted.lat === 'number' ? decrypted.lat : decrypted.latitude;
  const lng = typeof decrypted.lng === 'number' ? decrypted.lng : decrypted.longitude;
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return drop('unreadable');
  }
  versions = [...versions, opened.keyVersion];

  // The time is authenticated only out of an AEAD: in the payload (its version
  // is the payload's), or the separately sealed field (its own version).
  let timestampMs = Date.now();
  let timestampAuthenticated = false;
  if (decrypted.timestamp !== undefined && decrypted.timestamp !== null && decrypted.timestamp !== '') {
    const t = new Date(decrypted.timestamp as string | number).getTime();
    if (Number.isFinite(t)) {
      timestampMs = t;
      timestampAuthenticated = true;
    }
  } else if (row.encrypted_timestamp) {
    try {
      const sealed = decryptDataV2Opened(circleId, row.encrypted_timestamp, 'timestamp');
      const t = parseInt(sealed.text, 10);
      if (Number.isFinite(t)) {
        timestampMs = t;
        timestampAuthenticated = true;
        versions = [...versions, sealed.keyVersion];
      }
    } catch {
      /* the browser's clock, unauthenticated */
    }
  }

  const accuracy = typeof decrypted.accuracy === 'number' && Number.isFinite(decrypted.accuracy)
    ? decrypted.accuracy
    : null;
  const allowAlertsOnMe = typeof row.allow_alerts_on_me === 'boolean' ? row.allow_alerts_on_me : undefined;
  return {
    kind: 'row',
    row: {
      userId,
      lat,
      lng,
      timestampMs,
      timestampAuthenticated,
      accuracy,
      allowAlertsOnMe,
      zoneLocked: decrypted.zone_locked === true,
      current: versions.every((v) => isCurrentKeyVersion(circleId, v)),
      senderVerified: opened.senderVerified,
      sharing: personal ? AS_SENT : rowSharing(row),
    },
  };
}

/**
 * Tally what one load's decode dropped or read as history: counts only, never
 * an id or a position.
 */
export function tallyLine(where: string, counts: { notAUuid: number; history: number; future: number }): string | null {
  const parts = [
    counts.notAUuid ? `${counts.notAUuid} row(s) whose user id is no UUID dropped` : '',
    counts.history ? `${counts.history} row(s) opened only under a key version this browser doesn't seal under: history, not live` : '',
    counts.future ? `${counts.future} fix(es) timed beyond the clock skew not taken` : '',
  ].filter(Boolean);
  return parts.length ? `[locations] ${where}: ${parts.join('; ')}` : null;
}
