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
 * Who and where a notification row is about, as this browser can name
 * them. The copy itself is `notificationCopy.ts`.
 *
 * The rules:
 * - Names come only from this browser's own decryption: the rosters it confirmed
 *   and opened, the places it opened. Never from plaintext a server sends.
 * - Only confirmed members are named. On a miss the circle's roster is read
 *   again once, then "A member". A member who left stays unnamed.
 * - A place this browser can't open is "a place", with no extra fetch, except a
 *   place alert's: its place may simply not be read yet (made or shared since
 *   the page read the places), so the places may be read again first
 *   (`placeAlertPlaceName`, at most once a minute;
 *   stores/namedNotifications.ts).
 *
 * What each row says about whom, from its metadata (the server's writers):
 * - `place_alert`: `target_user_id` (the person who crossed), `place_id`, and
 *   when they crossed, sealed: `encrypted_occurred_at` + `occurred_at_nonce` (hex).
 * - `check_in`: the check-in's own sealed `encrypted_user_id` + `user_id_nonce`
 *   (hex), and `place_id` when it has one.
 * - `member_joined`: `joined_user_id`.
 * - `circle_ownership_claim`: `claim_id`, whose claimant the circle's claim names.
 * - `circle_ownership_transferred`: `new_owner_id`.
 * - `sos_alert`, `sos_resolved`: `sos_id`, whose sealed raiser the alert names;
 *   the raiser's own `sos_resolved` row also has `closed_by` when someone else
 *   closed it (nobody else's row has that key).
 * - `sos_acknowledged` (the raiser's row only): `acknowledged_by`, who is
 *   responding.
 * Ids only, never names; an older row may have none.
 */
import { canonicalIdOrNull, sameId } from './canonicalId';
import { parseDecryptedTimestamp } from './decryptedTimestamp';
import type { NamedFacts, NotificationRow } from './notificationCopy';

export interface FactDeps {
  /** The reader: a row about them says "You". */
  currentUserId(): string | null;
  /** The name this browser opened for a member of a circle, reading its roster again once on a miss. */
  resolveMemberName(circleId: string, userId: string): Promise<string | null>;
  /** The name from whichever circle names them, for a row that names no circle. */
  memberNameAnywhere(userId: string): string | null;
  /** A place this browser opened; null when it can't (no fetch). */
  placeName(placeId: string): string | null;
  /**
   * A place alert's place: the one this browser holds, or after its places are
   * read again (bounded) when it holds none by that id. Without it, `placeName`.
   */
  placeAlertPlaceName?(placeId: string): Promise<string | null>;
  /** A circle's name as this browser opened it. */
  circleName(circleId: string): string | null;
  /** Open a sealed user id (field tag "user_id") with the circle's key; null when it won't. */
  openUserId(circleId: string, blob: { nonce: string; ciphertext: string }): string | null;
  /** Open a crossing's sealed time (field tag "occurred_at") with the circle's keys; null when it won't. */
  openOccurredAt?(circleId: string, blob: { nonce: string; ciphertext: string }): string | null;
  /** Who asked in "needs attention" alert `sosId`, opened here; null when unknown. */
  raiserOf(sosId: string): Promise<string | null>;
  /** The claimant of claim `claimId` on `circleId`, when this browser can read it. */
  claimantOf(circleId: string, claimId: string): Promise<string | null>;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/**
 * A row's time, for ordering rows: the instant (`Date.parse`, milliseconds),
 * then what the server wrote below a millisecond. Compared as numbers, not as
 * text: the server writes 0, 3 or 6 decimal places, and as text "…:05Z" sorts
 * after "…:05.123456Z". An unreadable time sorts first.
 */
function timeKey(createdAt: string | undefined): [number, number] {
  const ms = createdAt ? Date.parse(createdAt) : NaN;
  if (Number.isNaN(ms)) return [-Infinity, 0];
  const fraction = /\.(\d+)/.exec(createdAt ?? '')?.[1] ?? '';
  return [ms, Number(fraction.slice(3, 9).padEnd(6, '0'))];
}

/**
 * The people who responded to `row`'s alert before `row` did (as the phones
 * count it): distinct `acknowledged_by` on the same alert's earlier
 * `sos_acknowledged` rows, by time (`timeKey`) then id, among `rows` (the
 * bell's). Someone this browser can't name still counts; the row's own
 * responder never does. 0 for any other row.
 */
export function earlierResponders(
  row: NotificationRow & { createdAt?: string },
  rows: ReadonlyArray<NotificationRow & { createdAt?: string }>,
): number {
  if (row.notificationType !== 'sos_acknowledged') return 0;
  const alert = canonicalIdOrNull(row.metadata?.sos_id);
  const self = canonicalIdOrNull(row.metadata?.acknowledged_by);
  if (!alert || !self) return 0;
  const mine = timeKey(row.createdAt);
  const before = (r: { createdAt?: string; id: string }) => {
    const [ms, sub] = timeKey(r.createdAt);
    if (ms !== mine[0]) return ms < mine[0];
    if (sub !== mine[1]) return sub < mine[1];
    return r.id < row.id;
  };
  const others = new Set<string>();
  for (const r of rows) {
    if (r.notificationType !== 'sos_acknowledged' || r.id === row.id || !before(r)) continue;
    if (!sameId(r.metadata?.sos_id, alert)) continue;
    const who = canonicalIdOrNull(r.metadata?.acknowledged_by);
    if (who && who !== self) others.add(who);
  }
  return others.size;
}

function safely<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

/**
 * The facts `row`'s copy needs, or null for a type with nothing to name. Never
 * throws: what can't be found is null, and the copy says so generically.
 */
export async function namedFacts(row: NotificationRow, deps: FactDeps): Promise<NamedFacts | null> {
  const meta = row.metadata ?? {};
  const circleId = row.circleId ?? null;
  /** The person's name and id; an id that isn't a UUID names nobody. */
  const person = async (raw: string | null): Promise<Pick<NamedFacts, 'person' | 'personId' | 'isSelf'>> => {
    const userId = canonicalIdOrNull(raw);
    if (!userId) return { person: null, personId: null };
    if (sameId(userId, safely(() => deps.currentUserId()))) return { person: null, personId: userId, isSelf: true };
    try {
      const name = circleId ? await deps.resolveMemberName(circleId, userId) : deps.memberNameAnywhere(userId);
      return { person: name, personId: userId };
    } catch {
      return { person: null, personId: userId };
    }
  };
  const place = (placeId: string | null): string | null => {
    if (!placeId) return null;
    try {
      return deps.placeName(placeId);
    } catch {
      return null;
    }
  };
  const placeAlertPlace = async (placeId: string | null): Promise<string | null> => {
    if (!placeId || !deps.placeAlertPlaceName) return place(placeId);
    try {
      return await deps.placeAlertPlaceName(placeId);
    } catch {
      return null;
    }
  };
  const circle = (): string | null => {
    if (!circleId) return null;
    try {
      return deps.circleName(circleId);
    } catch {
      return null;
    }
  };

  /** When the crossing happened; no key at all for a row that carries no sealed time. */
  const crossing = (): Pick<NamedFacts, 'crossedAt'> => {
    const nonce = str(meta.occurred_at_nonce);
    const ciphertext = str(meta.encrypted_occurred_at);
    if (!circleId || !nonce || !ciphertext) return {};
    const at = parseDecryptedTimestamp(safely(() => deps.openOccurredAt?.(circleId, { nonce, ciphertext })))?.getTime();
    return { crossedAt: at && at > 0 ? at : null };
  };

  switch (row.notificationType) {
    case 'place_alert':
      return {
        ...(await person(str(meta.target_user_id))),
        place: await placeAlertPlace(str(meta.place_id)),
        ...crossing(),
      };
    case 'check_in': {
      const nonce = str(meta.user_id_nonce);
      const ciphertext = str(meta.encrypted_user_id);
      let userId: string | null = null;
      if (circleId && nonce && ciphertext) {
        try {
          userId = deps.openUserId(circleId, { nonce, ciphertext });
        } catch {
          userId = null;
        }
      }
      return { ...(await person(userId)), place: place(str(meta.place_id)) };
    }
    case 'member_joined':
      return { ...(await person(str(meta.joined_user_id))), circle: circle() };
    case 'circle_ownership_claim': {
      const claimId = str(meta.claim_id);
      let claimant: string | null = null;
      if (circleId && claimId) {
        try {
          claimant = await deps.claimantOf(circleId, claimId);
        } catch {
          claimant = null;
        }
      }
      return { ...(await person(claimant)), circle: circle() };
    }
    case 'circle_ownership_transferred':
      return { ...(await person(str(meta.new_owner_id))), circle: circle() };
    case 'sos_acknowledged':
      return { ...(await person(str(meta.acknowledged_by))), circle: circle() };
    case 'sos_alert':
    case 'sos_resolved': {
      const sosId = str(meta.sos_id);
      let raiser: string | null = null;
      if (sosId) {
        try {
          raiser = await deps.raiserOf(sosId);
        } catch {
          raiser = null;
        }
      }
      const about = { ...(await person(raiser)), circle: circle() };
      if (row.notificationType !== 'sos_resolved') return about;
      const closer = await person(str(meta.closed_by));
      return { ...about, closer: closer.person ?? null, closerId: closer.personId ?? null, closerIsSelf: closer.isSelf === true };
    }
    default:
      return null;
  }
}
