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
 * What the "Your Location" panel should show, and why.
 *
 * `fetchPersonalLocation` reports each way it can fail: a missing self key, a
 * non-2xx, a payload that doesn't decrypt. Returning without a word would leave
 * the panel on the last fix it ever read, mirrored into
 * `sessionStorage['pingolin_personal_location']` and so kept across reloads,
 * while the same user's row in the circle member list below it is current.
 *
 * There are two copies of your position. The phone sends
 * each fix once per target: one envelope per circle, plus
 * one to the nil "self" circle. The member list decrypts
 * the circle copy with the circle key; this panel decrypts
 * the self copy with the self key. They are not redundant:
 *   - with no circles there is no member row, and the self copy is all there is;
 *   - the self copy is always exact, while a circle in
 *     approximate/bubble mode is coarsened before encryption
 *     (`coarsenRadiusMeters = if (isSelfTarget) 0.0 else coarsenRadiusMetersFor(...)`);
 *   - a paused or realtime-off circle is sent nothing at all; self is exempt;
 *   - personal history is built from the self copy.
 *
 * But when the self copy cannot be read, the circle copy is right there and
 * decrypts, as the member row shows. So prefer the self copy, and fall back to
 * the circle copy rather than showing a stale reading with an apology. The map
 * does the same for your own marker (it skips your circle row only `if
 * (isCurrentUser && personalLocation())`).
 *
 * Pure so the choice is testable without standing up the map component.
 */

import { sameId } from './canonicalId';

/** Result of the most recent personal-location poll. */
export type PersonalLocationHealth =
  /** Newest fix fetched and decrypted. */
  | 'ok'
  /** No self key loaded in this browser, so the poll never ran. */
  | 'no-key'
  /** Request failed or answered non-2xx. */
  | 'unreachable'
  /** The server served a fix and none of it would decrypt with our self key. */
  | 'undecryptable'
  /**
   * The fix served opens, but only under a personal key this account has since
   * replaced (by a key sealed alone, or a reset): history, never shown as
   * current. Nothing is broken: the phone that sent it seals the next fix under
   * the key in use once it has adopted it, and the server wakes the account's
   * phones when the key changes.
   */
  | 'previous-key'
  /**
   * This browser had no self key, minted one, and the server refused to store
   * it: `409 key_self_key_in_use`, meaning a self key is already there with data
   * under it. Nothing was installed locally and nothing on the server changed
   * (see lib/selfKeyPublish). Sibling of 'undecryptable' rather than of
   * 'no-key': the account's personal key exists and works, this browser just
   * does not have it, and the remedy is the same: the device that holds it
   * re-publishes. 'no-key' would send the user to sign out and back in, which
   * cannot help.
   */
  | 'key-refused'
  /** Server holds no personal fix for this account yet. */
  | 'empty';

export interface Reading {
  lat: number;
  lng: number;
  timestamp: Date;
}

/** The same position as read out of one of the user's circles. */
export interface CircleReading extends Reading {
  circleName?: string;
  /** That circle is in approximate mode, so this point was coarsened on the phone, before it was sent. */
  approximate: boolean;
}

export interface SelfReadingChoice {
  reading: Reading;
  source: 'personal' | 'circle';
  /** Showing a reading the last poll did not confirm. Never true for 'circle'. */
  stale: boolean;
  /**
   * The reading is genuine and confirmed, but older than the live window: the
   * phone has not reported since. A confirmed fix and a current fix are not the
   * same thing: `stale` only means "unconfirmed", so without this a date weeks
   * old would sit under a green Live range with nothing on the row saying so.
   */
  aged: boolean;
  /** Only meaningful for 'circle': the point is deliberately blurred. */
  approximate: boolean;
  circleName?: string;
}

/**
 * How recent a fix has to be to count as current: 30 minutes. Shared with the
 * map's live dot, the member rows and the locations store, so "live" means one
 * thing on the whole page, and the same as on the phones (Android
 * `LiveWindow.LIVE_WINDOW_MS`, iOS `MemberPalette.staleThresholdMs`). A still
 * phone checks in every 15 minutes at most, so a live one never reads as gone
 * between two check-ins.
 */
export const LIVE_WINDOW_MS = 30 * 60 * 1000;

/** What a member row needs for its position to follow a reading. */
export interface RosterRowPosition {
  id: string;
  isOnline: boolean;
  lat?: number;
  lng?: number;
  locationTimestamp?: Date;
}

/**
 * Keep my row in the member list on the personal feed's reading.
 *
 * My row is the personal reading, never a circle row, and the circle poll
 * drops every row naming me, so nothing else moves it once the roster is
 * built. A rebuild that read `personalLocation()` once would leave the row
 * ageing while "Your Location" above it kept refreshing, which reads as the
 * circle no longer receiving the phone.
 *
 * Returns the same array when my row already carries the reading, so a signal
 * setter can hand it back without notifying anyone.
 */
export function followOwnReading<M extends RosterRowPosition>(
  rows: M[],
  me: string | null | undefined,
  own: Reading | null,
  now: number,
  liveWindowMs: number = LIVE_WINDOW_MS,
): M[] {
  if (!own || !me) return rows;
  const at = own.timestamp.getTime();
  const isOnline = now - at < liveWindowMs;
  let moved = false;
  const next = rows.map((row) => {
    if (!sameId(row.id, me)) return row;
    if (row.lat === own.lat && row.lng === own.lng
      && row.locationTimestamp?.getTime() === at && row.isOnline === isOnline) return row;
    moved = true;
    return { ...row, lat: own.lat, lng: own.lng, locationTimestamp: own.timestamp, isOnline };
  });
  return moved ? next : rows;
}

/**
 * Pick the position to show.
 *
 * Order matters: a confirmed circle reading beats an unconfirmed personal one,
 * because the circle copy came back decrypted on this very poll while the
 * personal one is whatever we last managed to open, possibly hours old.
 *
 * `now` and `liveWindowMs` decide `aged`; callers pass the clock so the choice
 * stays pure and re-evaluates on their own tick.
 */
export function chooseSelfReading(opts: {
  personal: Reading | null;
  health: PersonalLocationHealth;
  circle: CircleReading | null;
  now?: number;
  liveWindowMs?: number;
}): SelfReadingChoice | null {
  const { personal, health, circle } = opts;
  const now = opts.now ?? Date.now();
  const liveWindowMs = opts.liveWindowMs ?? LIVE_WINDOW_MS;
  const agedAt = (r: Reading) => now - r.timestamp.getTime() >= liveWindowMs;

  if (health === 'ok' && personal) {
    return {
      reading: personal, source: 'personal', stale: false, aged: agedAt(personal), approximate: false,
    };
  }
  if (circle) {
    return {
      reading: circle,
      source: 'circle',
      stale: false,
      aged: agedAt(circle),
      approximate: circle.approximate,
      circleName: circle.circleName,
    };
  }
  if (personal) {
    return {
      reading: personal, source: 'personal', stale: true, aged: agedAt(personal), approximate: false,
    };
  }
  return null;
}

export interface PersonalPanelState {
  /** i18n key for the line explaining the state, or null when all is well. */
  noticeKey: string | null;
  /** i18n key for a second line telling the user what to do, or null. */
  hintKey: string | null;
  /** 'warning' for something informational, 'error' for something needing action. */
  severity: 'none' | 'warning' | 'error';
}

const QUIET: PersonalPanelState = { noticeKey: null, hintKey: null, severity: 'none' };
const NOT_UPDATING: PersonalPanelState = {
  noticeKey: 'sidebar.personalNotUpdating', hintKey: null, severity: 'warning',
};

/**
 * The explanation to show under the reading.
 *
 * @param health    outcome of the most recent poll
 * @param hasFix    whether any position is on screen
 * @param fellBack  true when that position came from a circle instead of the
 *                  self copy, which changes the message from "we cannot show
 *                  you your position" to "your personal record is the part
 *                  that is broken", and demotes it from error to warning.
 * @param aged      the fix on screen is older than the live window: the poll
 *                  is fine, the phone has simply not reported since. Says so,
 *                  because a bare date under a green "Live" reads as current.
 */
export function personalPanelState(
  health: PersonalLocationHealth,
  hasFix: boolean,
  fellBack = false,
  aged = false,
): PersonalPanelState {
  switch (health) {
    case 'ok':
      return hasFix && aged ? NOT_UPDATING : QUIET;

    case 'undecryptable':
      // Heals by itself: this page reports that it cannot use its copy (POST
      // /users/me/self-key/unreadable), the account's phones are woken and the
      // one holding the key the data is under re-publishes it, and the page
      // adopts that copy on its own clock, taking only our own signed copy of
      // the data key (circleKeyHeal, crypto selfKeyMayReplace).
      return fellBack
        ? {
            noticeKey: 'sidebar.personalFallback',
            hintKey: 'sidebar.personalFallbackHint',
            severity: 'warning',
          }
        : {
            noticeKey: 'sidebar.personalUndecryptable',
            hintKey: 'sidebar.personalUndecryptableHint',
            severity: 'error',
          };

    case 'previous-key':
      // Waiting, not broken: the newest fix predates the personal key in use.
      // Its position is history and stays off screen; a circle's position, if
      // one is shown, is current.
      return { noticeKey: 'sidebar.personalAwaitingPhone', hintKey: null, severity: 'warning' };

    case 'key-refused':
      // The same situation as 'undecryptable' from the user's side (their
      // personal key lives on another device), so the fallback line is the same
      // line. What differs is the primary case: nothing here is broken, since
      // the server refusing to replace the key is what keeps the history
      // readable.
      return fellBack
        ? {
            noticeKey: 'sidebar.personalFallback',
            hintKey: 'sidebar.personalFallbackHint',
            severity: 'warning',
          }
        : {
            noticeKey: 'sidebar.personalKeyRefused',
            hintKey: 'sidebar.personalKeyRefusedHint',
            severity: 'error',
          };

    case 'no-key':
      return fellBack
        ? {
            noticeKey: 'sidebar.personalFallback',
            hintKey: 'sidebar.personalNoKeyHint',
            severity: 'warning',
          }
        : {
            noticeKey: 'sidebar.personalNoKey',
            hintKey: 'sidebar.personalNoKeyHint',
            severity: 'error',
          };

    case 'unreachable':
    case 'empty':
      // Transient, or simply nothing recorded yet. Only worth saying anything
      // about when an unconfirmed position is on screen that the user might
      // otherwise read as current; a circle fallback is current, and an empty
      // panel already says enough on its own.
      return hasFix && !fellBack ? NOT_UPDATING : QUIET;
  }
}

/**
 * Whether a member's live position may be joined onto the end of their history
 * trail.
 *
 * The trail's dots come from the history rows; the line comes from those rows
 * plus the live position, appended when the range ends at "now". If the live
 * fix is outside the range (a member whose circle copy stopped updating days
 * ago), the line would run straight from today's trail to wherever they were
 * last seen: a journey they never made, ending at no dot, because dots are
 * only built from the history rows.
 *
 * So the segment is refused unless the live fix belongs in the window being
 * shown.
 */
export function livePositionJoinsTrail(opts: {
  showingLive: boolean;
  hasCoordinates: boolean;
  liveTimestamp: Date | null | undefined;
  rangeStart: Date | null | undefined;
  now?: number;
}): boolean {
  const { showingLive, hasCoordinates, liveTimestamp, rangeStart } = opts;
  const now = opts.now ?? Date.now();
  if (!showingLive || !hasCoordinates) return false;
  // No timestamp means we cannot place the fix in time, so we cannot claim it
  // continues the trail.
  if (!liveTimestamp) return false;
  const t = liveTimestamp.getTime();
  if (t > now) return false;
  return rangeStart ? t >= rangeStart.getTime() : true;
}

/**
 * Whether a member's own trail should be skipped because the personal trail
 * already draws that same person.
 *
 * `members()` includes the viewer, so without this the map draws your
 * circle-key copy as a member trail (purple) and your self-key copy as the
 * personal trail (green): one journey from two sources. The circle copy holds
 * fewer points, so its line cuts straight across the gaps between them, which
 * reads as somebody else travelling through places they never went.
 *
 * The personal trail wins because it is the denser record of the same fixes.
 * When it will not render (filtered to somebody else, or absent), the member
 * copy is the only trail there is and must stay.
 */
export function memberTrailIsRedundant(opts: {
  memberId: string;
  viewerId: string | null | undefined;
  filterMemberId: string | null | undefined;
  personalHistoryCount: number;
}): boolean {
  const { memberId, viewerId, filterMemberId, personalHistoryCount } = opts;
  if (!viewerId || memberId !== viewerId) return false;
  if (personalHistoryCount <= 0) return false;
  // Filtering to another member suppresses the personal trail, so the member
  // copy is not redundant there, but that filter also excludes the viewer, so
  // this branch only matters for a filter pointing at the viewer.
  if (filterMemberId != null && filterMemberId !== viewerId) return false;
  return true;
}
