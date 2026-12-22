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
 * Pure decision logic for subscriber-side place alerts.
 *
 * The subscriber's browser already receives and decrypts every circle member's
 * location (MapView draws them from it), so it can evaluate those locations
 * against the user's own private, never-shared place entirely locally. No
 * crossing is routed through the blind server, no circle-key hash is computed,
 * no `place_shares` row and no wrapped place key are needed.
 *
 * This is a port of track-android `domain/placealerts/PlaceAlertRules.kt` and
 * track-ios `App/Domain/PlaceAlerts/PlaceAlertRules.swift`. Keep the three in
 * step: `ledgerId` is byte-identical across all of them on purpose, so one
 * crossing has one identity no matter which of the user's devices saw it.
 *
 * Deliberately free of Solid, DOM and store imports so the four
 * correctness rules can be tested directly:
 *
 *  1. Stateful, per member    -> reconcile() carries MemberPlaceState (in/out
 *     state + the timestamp of the last location already accounted for).
 *  2. Reconcile in time order -> reconcile() sorts oldest-to-newest and only
 *     classify() decides which transitions are recent enough to notify; older
 *     ones come back marked `silent`.
 *  3. Stamp with the real time -> every Crossing carries `crossedAt`, the
 *     member location's own timestamp, and the copy builders render from it.
 *  4. De-duplicate hard       -> Crossing.ledgerId is a deterministic identity
 *     for a crossing, stable across reloads, so the ledger can claim it exactly
 *     once ever.
 */

import { translate, type Translate } from './i18n/translate';

/** The words of a notification; English unless the caller passes its own `t`. */
const english: Translate = (key, params) => translate('en', key, params);

/** Target sentinel for a circle-wide alert (matches placeAlerts store + Android). */
export const CIRCLE_WIDE_TARGET = 'all';

/**
 * How far back a missed crossing may be and still raise a notification.
 *
 * Two hours covers the outages that produce catch-up batches (a laptop
 * asleep, a tab in the background through a commute, a short connectivity
 * drop) and is short enough that a crossing shown as "2h ago" is still worth
 * knowing. Anything older folds silently into history (a ledger row) instead
 * of a notification.
 */
export const STALENESS_WINDOW_MS = 2 * 60 * 60 * 1000;

/**
 * Lag below which a crossing is presented with no "ago" qualifier at all. Above
 * it the copy carries the real elapsed time, so a delayed alert never claims to
 * be live.
 */
export const LIVE_LAG_TOLERANCE_MS = 3 * 60 * 1000;

/**
 * How far apart the two paths' views of the same crossing may be and still be
 * treated as one event. The server-routed notification carries no crossing
 * timestamp, so cross-path de-duplication matches on (place, member,
 * transition) within a window rather than on an exact id.
 *
 * Sized for push latency and nothing else: the two paths see the same crossing
 * seconds apart, not minutes. It must stay well under the shortest realistic
 * gap between two genuine crossings of the same place, because anything inside
 * the window that matches the other path is treated as the same event.
 */
export const CROSS_PATH_DEDUPE_WINDOW_MS = 90 * 1000;

/** Mean Earth radius, matching the native BoundaryChecker (boundary.rs). */
const EARTH_RADIUS_METERS = 6_371_000;

/**
 * Extra distance beyond the radius a member must travel before an exit is
 * declared. 20% of the radius, floored at 20 m so small geofences still get a
 * usable buffer, capped at 100 m so a large one doesn't swallow genuine
 * departures.
 *
 * MUST match `exit_margin_meters` in mobile-sdk boundary.rs.
 */
const EXIT_MARGIN_FRACTION = 0.20;
const EXIT_MARGIN_MIN_M = 20;
const EXIT_MARGIN_MAX_M = 100;

/** A place's geofence as the local evaluator sees it. */
export interface PlaceGeofence {
  placeId: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
}

export type Transition = 'enter' | 'exit';

/** One detected in/out transition, stamped with when it actually happened. */
export interface Crossing {
  placeId: string;
  userId: string;
  transition: Transition;
  /** The member location's own timestamp in epoch ms, never "now". */
  crossedAt: number;
}

/**
 * Stable identity for a crossing. Keyed on (place, member, transition, crossing
 * time), never on a row id, so the same crossing re-derived after a reload, or
 * from an overlapping batch, collapses onto the same ledger row and can be
 * surfaced at most once, ever.
 *
 * Byte-identical to Android's `Crossing.ledgerId` and iOS's `Crossing.ledgerId`.
 * `crossedAt` is truncated to an integer because JS timestamps can carry a
 * fractional part that the other two platforms (Long / Int64) never would:
 * "…:1750000000000.5" would be a different id for the same crossing.
 */
export function ledgerId(crossing: Crossing): string {
  return `${crossing.placeId}:${crossing.userId}:${crossing.transition}:${Math.trunc(crossing.crossedAt)}`;
}

/**
 * Per-(place, member) reconciliation state. `lastLocationAt` is the watermark:
 * the timestamp of the newest location already folded into `isInside`.
 */
export interface MemberPlaceState {
  isInside: boolean;
  lastLocationAt: number;
}

export interface Reconciliation {
  state: MemberPlaceState;
  /** Transitions detected in this batch, oldest to newest. */
  crossings: Crossing[];
}

/** A single point handed to the evaluator (a decrypted member location). */
export interface Point {
  latitude: number;
  longitude: number;
  timestamp: number;
  /**
   * Reported horizontal accuracy in metres, or null/undefined when the sender did
   * not say. See `canResolve` for why it is read and what absent means.
   *
   * Absent is "unknown", not "perfect". A sender that omits the field (an older
   * client, or one whose platform gave no accuracy) would otherwise have its
   * watcher's alerts silently disabled, the silent loss this gate exists to avoid.
   * Unknown means evaluate.
   */
  accuracyMeters?: number | null;
  /**
   * `allow_alerts_on_me` as this member's own latest fix reported it, for the
   * circle the fix arrived on (`LocationResponse.allow_alerts_on_me`).
   *
   * Rides on the point for the same reason `accuracyMeters` does: it is an
   * instruction about this fix, and carrying it here means it can never be
   * staler than the fix it governs. `false` withholds consent; absent means
   * unknown, which permits (see `alertWatches`).
   */
  allowAlertsOnMe?: boolean | null;
  /**
   * The sender moved this fix to the center of one of its privacy zones (the
   * payload's `zone_locked`). See `canResolve`: such a fix resolves no ring.
   */
  zoneLocked?: boolean;
}

/** How a crossing (or a collapsed pair) should be presented. */
export type Surfacing =
  /** Arrived; `stillInside` means their latest known position is in the zone. */
  | { kind: 'arrival'; crossing: Crossing; stillInside: boolean }
  /** Left the place. */
  | { kind: 'departure'; crossing: Crossing }
  /**
   * A complete pass-through the subscriber missed: enter and exit landed in the
   * same catch-up batch. Collapsed into one past-framed entry rather than two
   * pings.
   */
  | { kind: 'passThrough'; enter: Crossing; exit: Crossing };

/** Every crossing a surfacing accounts for: all must be claimed in the ledger. */
export function surfacingCrossings(s: Surfacing): Crossing[] {
  return s.kind === 'passThrough' ? [s.enter, s.exit] : [s.crossing];
}

/** The crossing time the copy is stamped with / staleness is judged on. */
export function surfacingAt(s: Surfacing): number {
  return s.kind === 'passThrough' ? s.exit.crossedAt : s.crossing.crossedAt;
}

/**
 * A surfacing plus whether it may raise a notification.
 *
 * `silent` transitions still get a ledger row: they are "accounted for", just
 * not shown. That stops a reconnect flood while the same crossing still
 * surfaces at most once.
 */
export interface Decision {
  surfacing: Surfacing;
  silent: boolean;
}

/**
 * The subset of a PlaceAlert the rules need. Structural so the store's
 * `PlaceAlert` satisfies it without a conversion step.
 */
export interface AlertLike {
  circleId: string | null;
  /** `'all'` (or null) means circle-wide (see alertWatches). */
  targetUserId: string | null;
  alertOnArrival: boolean;
  alertOnDeparture: boolean;
  activeDays: string[] | null;
  activeStartTime: string | null;
  activeEndTime: string | null;
  isOvernight: boolean;
  isActive: boolean;
  /** RFC3339, as the API returns it. */
  expiresAt: string | null;
  /**
   * The target has switched off `allow_alerts_on_me` in the circle this alert's
   * consent is anchored to (`place_alerts.suppressed_by_target`). The server
   * computes it, so the anchor (the place's circle, else the subscription's) is
   * resolved in one place rather than re-derived per client, where the place's
   * circle is not always known.
   *
   * Absent means "this server does not report it", which is allowed, matching
   * every other consent gate: explicit denial denies, absence permits.
   */
  suppressedByTarget?: boolean | null;
}

const toRadians = (deg: number): number => (deg * Math.PI) / 180;

/**
 * Great-circle distance in metres. Same formula and Earth radius as the native
 * BoundaryChecker so the local evaluator and the legacy mover-side detector can
 * never disagree about whether a point is in the zone.
 */
export function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const lat1Rad = toRadians(lat1);
  const lat2Rad = toRadians(lat2);
  const deltaLat = toRadians(lat2 - lat1);
  const deltaLng = toRadians(lng2 - lng1);
  const sinLat = Math.sin(deltaLat / 2);
  const sinLng = Math.sin(deltaLng / 2);
  const a = sinLat * sinLat + Math.cos(lat1Rad) * Math.cos(lat2Rad) * sinLng * sinLng;
  return EARTH_RADIUS_METERS * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function exitMarginMeters(radiusMeters: number): number {
  return Math.min(EXIT_MARGIN_MAX_M, Math.max(EXIT_MARGIN_MIN_M, radiusMeters * EXIT_MARGIN_FRACTION));
}

/**
 * Whether a place whose centre went from `from` to `to` has moved: the shift is
 * more than the exit margin of its radius now. Within the margin nobody inside
 * the old ring can be judged outside the new one, so a re-save, a small drag and
 * GPS wobble are no move. A new radius alone never is.
 *
 * PARITY: the same rule on track-android and track-ios.
 */
export function countsAsMove(
  from: { lat: number; lng: number },
  to: { lat: number; lng: number },
  radiusMeters: number,
): boolean {
  return distanceMeters(from.lat, from.lng, to.lat, to.lng) > exitMarginMeters(radiusMeters);
}

const MOVED_AT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The moment from which fixes are judged against a moved place's new centre:
 * when the version that brought it was written (`writtenAt`, the timestamp in
 * the sealed location; every write sets it, so it is never before the move),
 * never later than `noticedAt` and at most a day before it. Not known: `noticedAt`.
 *
 * PARITY: the same rule on track-android and track-ios.
 */
export function movedAtFor(writtenAt: number | null | undefined, noticedAt: number): number {
  if (typeof writtenAt !== 'number' || !Number.isFinite(writtenAt)) return noticedAt;
  return Math.min(noticedAt, Math.max(noticedAt - MOVED_AT_MAX_AGE_MS, writtenAt));
}

/**
 * Whether a fix of this accuracy can say anything at all about this geofence.
 *
 * A fix whose own error exceeds the radius carries no information about the ring:
 * the true position is somewhere in a circle larger than the feature being
 * tested, so "inside" and "outside" are both consistent with the measurement. Any
 * alert fired from it is a guess, so there is no banner.
 *
 * This is deliberately a skip and not a widened margin. Widening only ever moves
 * the exit threshold (`isInside` keeps arrival at the true radius on purpose), so
 * on its own it would stop spurious departures while leaving spurious arrivals
 * untouched, and then hold them, because the same widened margin prevents the
 * exit that would clear them.
 *
 * Per-place, not global: the same 500 m fix is useless against a 100 m ring and
 * perfectly usable against a 2 km one, so only rings smaller than the fix's own
 * error go dark.
 *
 * It matters most with a bubble. A circle sharing "approximate" has its members'
 * coordinates snapped to a grid whose cell is the bubble radius, and the sender
 * floors the reported accuracy to that cell so it never advertises sub-cell
 * precision (track-android's `LocationRepository.motionFieldsFor`, track-ios's
 * `SDKLocationStreamer`). Bubbles are 1-25 miles and rings are 50-25000 m, so a
 * bubbled fix is usually far rougher than the ring it would be tested against.
 * Judged against the true ring as though it were exact, the snapped point gives a
 * stable wrong answer, because the grid is fixed rather than jittered: a member's
 * cell centre either sits inside the ring or it does not, and stays that way for
 * as long as they remain in that cell. That is a permanent false "arrived", or
 * permanent silence for someone who visits daily. Every client screens alike, or
 * the same privacy setting would act differently depending on the client the
 * watcher runs.
 *
 * PARITY: must stay identical to track-android's `PlaceAlertRules.canResolve` and
 * to track-ios's `PlaceAlertRules.canResolve`.
 *
 * Absent accuracy means unknown and evaluates (see `Point.accuracyMeters`).
 */
export function canResolve(
  geofence: PlaceGeofence,
  accuracyMeters: number | null | undefined,
  zoneLocked: boolean | undefined = false,
): boolean {
  // A fix moved to a privacy zone's center says where the zone is, not where the
  // member is, so it resolves no ring of any size: the member's state stays what
  // it was until a fix from outside the zone. (Rings smaller than the zone are
  // already out on accuracy; this covers the larger ones.)
  if (zoneLocked === true) return false;
  if (accuracyMeters === null || accuracyMeters === undefined) return true;
  // NaN/Infinity is unknown, not "infinitely rough". The other two platforms read
  // a typed optional and cannot land here; the web parses a JSON payload, so a
  // malformed field is reachable and `NaN <= radius` is false, which would turn a
  // bad number into a silently lost alert.
  if (!Number.isFinite(accuracyMeters)) return true;
  return accuracyMeters <= geofence.radiusMeters;
}

/**
 * Whether a point counts as inside the geofence, given what we believed a
 * moment ago.
 *
 * Asymmetric on purpose. You arrive at the true radius, but you must get clearly
 * clear of it before we call it a departure. A bare `distance <= radius` flips
 * on a single noisy fix, and because this feeds a state machine that costs the
 * user both a spurious departure and a spurious arrival when the next fix lands
 * back inside: two false alerts from one wobble.
 *
 * PARITY: must stay identical to `check_location` in mobile-sdk boundary.rs and
 * to the two mobile ports. The detectors judge the same fixes, so a margin on
 * one side only makes them disagree about whether someone is inside.
 *
 * @param wasInside what we believed before this fix; null/undefined when there
 *   is no prior state, in which case the plain radius applies.
 * @param accuracyMeters reported accuracy of this fix, widening the exit margin
 *   when the fix is rougher than the margin already allows for. A fix
 *   precise enough to be evaluated at all (`canResolve`) can still be
 *   rougher than a 20 m floor, and a departure declared on noise costs
 *   the user two false alerts. Only ever widens: `max` with the geometric
 *   margin, so a precise fix gets exactly the geometric margin.
 */
export function isInside(
  geofence: PlaceGeofence,
  latitude: number,
  longitude: number,
  wasInside: boolean | null | undefined,
  accuracyMeters?: number | null,
): boolean {
  const distance = distanceMeters(latitude, longitude, geofence.latitude, geofence.longitude);
  const radius = geofence.radiusMeters;
  if (wasInside !== true) return distance <= radius;
  const reported =
    accuracyMeters !== null && accuracyMeters !== undefined && Number.isFinite(accuracyMeters)
      ? accuracyMeters
      : 0;
  return distance <= radius + Math.max(exitMarginMeters(radius), reported);
}

/**
 * Fold a batch of a single member's locations into their state for one place,
 * walking oldest to newest.
 *
 * - Points at or before the watermark (`MemberPlaceState.lastLocationAt`) are
 *   already accounted for and are skipped, so an overlapping batch or a replayed
 *   page can never re-drive a transition.
 * - With no prior state the first point seeds the
 *   state and emits no crossing: a first-ever fix is
 *   not a transition. All detectors agree on this:
 *   starting from "outside" instead, a cold start
 *   inside a geofence would report an arrival that
 *   never happened. On the web every page load is a
 *   cold start, so a browser refresh while sitting
 *   inside a place must not announce an arrival.
 *
 * Returns null when the batch contributes nothing (all points already accounted
 * for), so the caller can skip the write entirely.
 */
export function reconcile(
  geofence: PlaceGeofence,
  userId: string,
  prior: MemberPlaceState | null,
  points: Point[],
): Reconciliation | null {
  const fresh = points
    .filter((p) => prior === null || p.timestamp > prior.lastLocationAt)
    .sort((a, b) => a.timestamp - b.timestamp);
  if (fresh.length === 0) return null;

  let state: MemberPlaceState | null = prior;
  const crossings: Crossing[] = [];

  for (const point of fresh) {
    const inside = isInside(
      geofence,
      point.latitude,
      point.longitude,
      state?.isInside,
      point.accuracyMeters,
    );
    const previous = state;
    if (previous !== null && inside !== previous.isInside) {
      crossings.push({
        placeId: geofence.placeId,
        userId,
        transition: inside ? 'enter' : 'exit',
        crossedAt: point.timestamp,
      });
    }
    state = { isInside: inside, lastLocationAt: point.timestamp };
  }

  return { state: state!, crossings };
}

/**
 * Turn the batch's transitions into presentation decisions.
 *
 * Transitions always alternate, so a consecutive (enter, exit) pair is a
 * complete pass-through and collapses into a single past-framed entry. A
 * trailing unpaired enter means they are still there. A leading exit means they
 * were already inside when the batch started.
 *
 * Staleness is judged on the most recent crossing the decision covers: a visit
 * that started three hours ago but ended five minutes ago is a recent miss and
 * still worth surfacing.
 */
export function classify(
  crossings: Crossing[],
  finalInside: boolean,
  now: number,
  stalenessWindowMs: number = STALENESS_WINDOW_MS,
): Decision[] {
  const ordered = [...crossings].sort((a, b) => a.crossedAt - b.crossedAt);
  const decisions: Decision[] = [];
  let i = 0;
  while (i < ordered.length) {
    const current = ordered[i];
    const next = i + 1 < ordered.length ? ordered[i + 1] : null;
    let surfacing: Surfacing;
    if (current.transition === 'enter' && next !== null && next.transition === 'exit') {
      i += 2;
      surfacing = { kind: 'passThrough', enter: current, exit: next };
    } else {
      i += 1;
      surfacing = current.transition === 'enter'
        ? { kind: 'arrival', crossing: current, stillInside: finalInside }
        : { kind: 'departure', crossing: current };
    }
    decisions.push({ surfacing, silent: now - surfacingAt(surfacing) > stalenessWindowMs });
  }
  return decisions;
}

/** Whether `alert` is a live subscription at the moment the crossing happened. */
export function isAlertLiveAt(alert: AlertLike, atMillis: number): boolean {
  if (!alert.isActive) return false;
  if (!alert.expiresAt) return true;
  const expiry = Date.parse(alert.expiresAt);
  // An unparseable expiry must not silently kill a live alert: an alert that
  // never fires is the failure to avoid.
  if (Number.isNaN(expiry)) return true;
  return atMillis <= expiry;
}

/**
 * Whether `alert` watches `userId`: an explicit target, or circle-wide.
 *
 * A circle-wide alert means "everyone in this circle", so it must be scoped to
 * the circle it is homed to. Without that scope it matches every member whose
 * location the browser happens to hold: an alert set for your family circle also
 * firing when a coworker from an unrelated work circle reaches your home. Those
 * locations are already decrypted here, so nothing leaks, but it is the wrong
 * set of people.
 *
 * @param targetIsInAlertCircle whether `userId` is a member of the alert's own
 *   circle, or null when the roster is unknown locally.
 *   Deliberately required with no default: a default
 *   would let a new call site silently over-match.
 *
 *   The null case has to stay apart. Treating "we haven't
 *   synced the roster yet" as "not a member" makes a
 *   correctly-configured alert silently never fire, which the
 *   user cannot tell apart from the feature being broken.
 */
export function alertWatches(
  alert: AlertLike,
  userId: string,
  targetIsInAlertCircle: boolean | null,
  /**
   * What the member's own latest fix said about `allow_alerts_on_me` in the
   * circle that fix arrived on (`LocationResponse.allow_alerts_on_me`).
   *
   * This is the never-stale half of the consent check. `alert.suppressedByTarget`
   * is authoritative about the anchor circle but only as fresh as the last alert
   * list refresh; this one rides on the location itself, so it closes the window
   * between the target flipping the switch and the subscriber re-fetching alerts.
   *
   * `false` withholds consent. `true`, `null` and `undefined` all permit: a
   * member with no privacy row at all is the default state, so reading absence
   * as denial would silently disable alerts for most members, and nobody could
   * tell that from a broken feature.
   */
  targetAllowsAlertsOnLatestFix?: boolean | null,
): boolean {
  // Consent first, and it beats every targeting rule below: a circle-wide alert
  // must not sweep up someone who has opted out just because it names nobody.
  if (alert.suppressedByTarget === true) return false;
  if (targetAllowsAlertsOnLatestFix === false) return false;
  // Circle-wide is `'all'` on the wire; a null target means the same thing and
  // is accepted too, matching iOS (whose model uses nil for circle-wide).
  const circleWide = alert.targetUserId === CIRCLE_WIDE_TARGET || alert.targetUserId === null;
  // An explicitly targeted alert names a person. Which circle's feed carried the
  // fix is irrelevant (it is the same person at the same place), and the backend
  // already verified that target shares the alert's circle.
  if (!circleWide) return alert.targetUserId === userId;
  // Circle-wide with no home circle: only reachable for rows created before the
  // backend required one, and for the "Just me"/self-routed alerts. Left
  // unscoped on purpose: silently matching nobody would turn such an alert into
  // one that never fires.
  if (!alert.circleId) return true;
  // Roster unknown -> do not scope, for the reason in the doc comment above.
  if (targetIsInAlertCircle === null) return true;
  return targetIsInAlertCircle;
}

/** Whether `alert` opted into the direction this surfacing represents. */
export function alertWantsSurfacing(alert: AlertLike, surfacing: Surfacing): boolean {
  switch (surfacing.kind) {
    case 'arrival': return alert.alertOnArrival;
    case 'departure': return alert.alertOnDeparture;
    // A pass-through is an arrival that has since ended, so an arrival-only
    // alert still wants it; a departure-only alert wants it for the exit half.
    // Either way it stays one entry, never two.
    case 'passThrough': return alert.alertOnArrival || alert.alertOnDeparture;
  }
}

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Minutes since midnight, or null when the value is absent/malformed. */
function parseTime(raw: string | null): number | null {
  if (!raw) return null;
  const parts = raw.trim().split(':');
  const hour = Number.parseInt(parts[0], 10);
  if (Number.isNaN(hour)) return null;
  const minute = parts.length > 1 ? Number.parseInt(parts[1], 10) : 0;
  const min = Number.isNaN(minute) ? 0 : minute;
  if (hour < 0 || hour > 23 || min < 0 || min > 59) return null;
  return hour * 60 + min;
}

/**
 * Whether the crossing falls inside the alert's active schedule, evaluated at
 * the real crossing time rather than "now": a catch-up batch must be judged
 * against the window that was in force when the member actually crossed.
 *
 * An overnight window (e.g. 22:00-06:00) belongs to the day it starts on, so a
 * 02:00 crossing is matched against the previous day's entry in `activeDays`.
 *
 * Uses the browser's local timezone, matching `ZoneId.systemDefault()` on
 * Android and `Calendar.current` on iOS.
 */
export function isWithinSchedule(alert: AlertLike, atMillis: number): boolean {
  const days = new Set(
    (alert.activeDays ?? [])
      .map((d) => d.trim().toLowerCase())
      .filter((d) => d.length > 0),
  );
  const start = parseTime(alert.activeStartTime);
  const end = parseTime(alert.activeEndTime);
  if (days.size === 0 && start === null && end === null) return true;

  const local = new Date(atMillis);
  const minutes = local.getHours() * 60 + local.getMinutes();

  // start > end also means overnight even if the flag was never set.
  const overnight = start !== null && end !== null && (alert.isOvernight || start > end);

  let inWindow: boolean;
  if (start === null && end === null) inWindow = true;
  else if (start !== null && end === null) inWindow = minutes >= start;
  else if (start === null && end !== null) inWindow = minutes <= end;
  else if (overnight) inWindow = minutes >= start! || minutes <= end!;
  else inWindow = minutes >= start! && minutes <= end!;

  if (!inWindow) return false;
  if (days.size === 0) return true;

  // For an overnight window, the small hours belong to the previous day's slot.
  const dow = local.getDay();
  const scheduleDay = overnight && end !== null && minutes <= end ? (dow + 6) % 7 : dow;
  return days.has(DAY_NAMES[scheduleDay]);
}

/** "5 minutes ago" / "2 hours ago", correctly singularised, in the words of `t`. */
export function agoLabel(elapsedMs: number, t: Translate = english): string {
  const minutes = Math.max(1, Math.floor(elapsedMs / 60_000));
  if (minutes < 60) return t(minutes === 1 ? 'placeAlerts.agoMinute' : 'placeAlerts.agoMinutes', { count: minutes });
  if (minutes < 1440) {
    const hours = Math.floor(minutes / 60);
    return t(hours === 1 ? 'placeAlerts.agoHour' : 'placeAlerts.agoHours', { count: hours });
  }
  const days = Math.floor(minutes / 1440);
  return t(days === 1 ? 'placeAlerts.agoDay' : 'placeAlerts.agoDays', { count: days });
}

function clockLabel(millis: number): string {
  const d = new Date(millis);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Notification body for a surfacing. Past crossings always carry their real
 * elapsed time or clock range and never live-sounding language; a
 * pass-through renders as a single "was at X" span, not two pings.
 *
 * @param isSelf true when the subject is the reader themselves ("You"), which
 *   has sentences of its own ("you are still there", not "you is still there";
 *   "you were at", not "you was at"), so `memberName` is not read for it.
 * @param t the words; English when omitted. The live lines are the bell's own
 *   (namedNotifications.arrived/left), so both say an arrival the same way.
 */
export function describe(
  surfacing: Surfacing,
  memberName: string,
  placeName: string,
  now: number,
  isSelf = false,
  t: Translate = english,
): string {
  const person = memberName;
  const place = placeName;
  switch (surfacing.kind) {
    case 'arrival': {
      const lag = now - surfacing.crossing.crossedAt;
      if (lag <= LIVE_LAG_TOLERANCE_MS) {
        return isSelf ? t('namedNotifications.youArrived', { place }) : t('namedNotifications.arrived', { person, place });
      }
      const ago = agoLabel(lag, t);
      if (surfacing.stillInside) {
        return isSelf
          ? t('placeAlerts.notifyYouArrivedAgoStill', { place, ago })
          : t('placeAlerts.notifyArrivedAgoStill', { person, place, ago });
      }
      return isSelf ? t('placeAlerts.notifyYouArrivedAgo', { place, ago }) : t('placeAlerts.notifyArrivedAgo', { person, place, ago });
    }
    case 'departure': {
      const lag = now - surfacing.crossing.crossedAt;
      if (lag <= LIVE_LAG_TOLERANCE_MS) {
        return isSelf ? t('namedNotifications.youLeft', { place }) : t('namedNotifications.left', { person, place });
      }
      const ago = agoLabel(lag, t);
      return isSelf ? t('placeAlerts.notifyYouLeftAgo', { place, ago }) : t('placeAlerts.notifyLeftAgo', { person, place, ago });
    }
    case 'passThrough': {
      const from = clockLabel(surfacing.enter.crossedAt);
      const to = clockLabel(surfacing.exit.crossedAt);
      return isSelf
        ? t('placeAlerts.notifyYouWereAt', { place, from, to })
        : t('placeAlerts.notifyWasAt', { person, place, from, to });
    }
  }
}

/** Notification title for a surfacing. */
export function titleFor(surfacing: Surfacing, t: Translate = english): string {
  switch (surfacing.kind) {
    case 'arrival': return t('namedNotifications.arrivalTitle');
    case 'departure': return t('namedNotifications.departureTitle');
    case 'passThrough': return t('placeAlerts.notifyVisitTitle');
  }
}
