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
 * Tests for the pure subscriber-side place-alert rules.
 *
 * These mirror track-android `PlaceAlertRulesTest` and track-ios
 * `PlaceAlertRulesTests`: the four correctness rules (placeAlertRules.ts) are
 * the same on all three platforms, and `ledgerId` is asserted byte-for-byte so
 * a crossing keeps one identity across a user's devices.
 */
import { describe, it, expect } from 'vitest';
import {
  CIRCLE_WIDE_TARGET,
  CROSS_PATH_DEDUPE_WINDOW_MS,
  LIVE_LAG_TOLERANCE_MS,
  STALENESS_WINDOW_MS,
  agoLabel,
  alertWantsSurfacing,
  alertWatches,
  canResolve,
  classify,
  describe as describeSurfacing,
  distanceMeters,
  exitMarginMeters,
  isAlertLiveAt,
  isInside,
  isWithinSchedule,
  ledgerId,
  reconcile,
  surfacingAt,
  surfacingCrossings,
  titleFor,
  type AlertLike,
  type Crossing,
  type MemberPlaceState,
  type PlaceGeofence,
  type Point,
} from './placeAlertRules';
import { translate, type Translate } from './i18n/translate';

const HOME: PlaceGeofence = {
  placeId: 'place-1',
  latitude: 37.7699,
  longitude: -122.4469,
  radiusMeters: 150,
};

/** A point `metres` due east of the geofence centre. */
function eastOf(metres: number, timestamp: number): Point {
  const degPerMetreLng = 1 / (111_320 * Math.cos((HOME.latitude * Math.PI) / 180));
  return {
    latitude: HOME.latitude,
    longitude: HOME.longitude + metres * degPerMetreLng,
    timestamp,
  };
}

const alert = (over: Partial<AlertLike> = {}): AlertLike => ({
  circleId: 'circle-1',
  targetUserId: CIRCLE_WIDE_TARGET,
  alertOnArrival: true,
  alertOnDeparture: true,
  activeDays: null,
  activeStartTime: null,
  activeEndTime: null,
  isOvernight: false,
  isActive: true,
  expiresAt: null,
  ...over,
});

describe('geometry', () => {
  it('measures great-circle distance in metres', () => {
    expect(distanceMeters(HOME.latitude, HOME.longitude, HOME.latitude, HOME.longitude)).toBe(0);
    // ~1 km east: within 1% of the constructed distance.
    const p = eastOf(1000, 0);
    const d = distanceMeters(HOME.latitude, HOME.longitude, p.latitude, p.longitude);
    expect(d).toBeGreaterThan(990);
    expect(d).toBeLessThan(1010);
  });

  it('clamps the exit margin to [20, 100] m at 20% of the radius', () => {
    expect(exitMarginMeters(50)).toBe(20);    // floor
    expect(exitMarginMeters(150)).toBe(30);   // 20%
    expect(exitMarginMeters(1000)).toBe(100); // cap
  });

  it('is ASYMMETRIC: arrive at the radius, leave only past radius + margin', () => {
    const justOutside = eastOf(160, 0); // radius 150, margin 30 -> hysteresis band
    // Not yet inside when we believed they were outside...
    expect(isInside(HOME, justOutside.latitude, justOutside.longitude, false)).toBe(false);
    // ...but still inside when we believed they were inside (no flap on one noisy fix).
    expect(isInside(HOME, justOutside.latitude, justOutside.longitude, true)).toBe(true);
    // Clear of the margin -> genuinely outside either way.
    const wellOutside = eastOf(200, 0);
    expect(isInside(HOME, wellOutside.latitude, wellOutside.longitude, true)).toBe(false);
  });

  it('applies the plain radius when there is no prior belief', () => {
    expect(isInside(HOME, eastOf(140, 0).latitude, eastOf(140, 0).longitude, null)).toBe(true);
    expect(isInside(HOME, eastOf(160, 0).latitude, eastOf(160, 0).longitude, null)).toBe(false);
  });
});

/**
 * As in track-android's `PlaceAlertRulesTest`, so all three platforms are held
 * to the same expectations. The main case is a member sharing an approximate
 * (bubble) location: the sender snaps the coordinate to a grid cell and floors
 * the reported accuracy to that cell, and a snapped point judged without the
 * accuracy would be tested against the true ring.
 */
describe('canResolve — a fix rougher than the ring decides nothing', () => {
  const ring = (radiusMeters: number): PlaceGeofence => ({ ...HOME, radiusMeters });

  it('a fix moved to a privacy zone\'s center resolves no ring, whatever its size or accuracy', () => {
    expect(canResolve(ring(25000), 500, true)).toBe(false);
    expect(canResolve(ring(100), 5, true)).toBe(false);
    expect(canResolve(ring(100), null, true)).toBe(false);
    // No mark: the accuracy rule alone.
    expect(canResolve(ring(2000), 500, false)).toBe(true);
    expect(canResolve(ring(2000), 500, undefined)).toBe(true);
  });

  it('rejects a fix whose own error exceeds the radius', () => {
    expect(canResolve(ring(100), 500)).toBe(false);
    expect(canResolve(ring(100), 100.001)).toBe(false);
  });

  it('accepts a fix at or inside the radius', () => {
    expect(canResolve(ring(100), 100)).toBe(true);
    expect(canResolve(ring(100), 12)).toBe(true);
  });

  it('is PER-PLACE, so a coarse fix still judges a large ring', () => {
    expect(canResolve(ring(100), 500)).toBe(false);
    expect(canResolve(ring(2000), 500)).toBe(true);
  });

  it('treats absent accuracy as UNKNOWN and evaluates', () => {
    // A sender that omits accuracy must not have its watcher's alerts silently
    // disabled, the silent loss this gate exists to prevent.
    expect(canResolve(ring(50), null)).toBe(true);
    expect(canResolve(ring(50), undefined)).toBe(true);
  });

  it('treats a non-finite accuracy as UNKNOWN, not as infinitely rough', () => {
    // Web-only: this client parses a JSON payload, so a malformed field is
    // reachable here in a way it is not on the typed mobile clients. `NaN <=
    // radius` is false, which would silently disable the alert.
    expect(canResolve(ring(50), NaN)).toBe(true);
    expect(canResolve(ring(50), Infinity)).toBe(true);
  });

  it('goes dark on an ordinary ring for the SMALLEST bubble, but not on a huge one', () => {
    // The numbers in use: bubbles are 1-25 miles
    // (LocationRepository.METERS_PER_MILE), the alert dialog's smallest ring is
    // 100 m, and places top out at 25 km. So bubble mode silences an ordinary
    // place, and does not silence a ring bigger than the bubble.
    const oneMile = 1609.344;
    expect(canResolve(ring(100), oneMile)).toBe(false);
    expect(canResolve(ring(150), oneMile)).toBe(false);
    expect(canResolve(ring(5000), oneMile)).toBe(true);
  });

  it('widens the exit margin for a rough-but-usable fix instead of departing', () => {
    // 120 m accuracy is usable against a 150 m ring, but far rougher than the
    // 30 m geometric margin. At 200 m out we are past radius+30 but inside
    // radius+120: no departure.
    const p = eastOf(200, 0);
    expect(isInside(HOME, p.latitude, p.longitude, true, 120)).toBe(true);
    expect(isInside(HOME, p.latitude, p.longitude, true, 5)).toBe(false);
  });

  it('only ever WIDENS — a precise fix behaves exactly as before', () => {
    for (const d of [10, 149, 175, 179, 181, 400]) {
      const p = eastOf(d, 0);
      expect(isInside(HOME, p.latitude, p.longitude, true, 0)).toBe(
        isInside(HOME, p.latitude, p.longitude, true),
      );
    }
  });

  it('does NOT move ARRIVAL — you still arrive at the true radius', () => {
    // Deliberately asymmetric: widening arrival would make people arrive early,
    // a worse failure than flapping.
    const p = eastOf(200, 0);
    expect(isInside(HOME, p.latitude, p.longitude, false, 140)).toBe(false);
  });
});

describe('reconcile — Rules 1 and 2', () => {
  it('PRIMES on the first observation and emits no crossing', () => {
    // The reload case: a browser refresh while sitting inside a place must not
    // announce an arrival. The mobile SDK does the same.
    const r = reconcile(HOME, 'u1', null, [eastOf(10, 1000)]);
    expect(r).not.toBeNull();
    expect(r!.crossings).toEqual([]);
    expect(r!.state).toEqual<MemberPlaceState>({ isInside: true, lastLocationAt: 1000 });
  });

  it('detects an enter against prior state', () => {
    const prior: MemberPlaceState = { isInside: false, lastLocationAt: 500 };
    const r = reconcile(HOME, 'u1', prior, [eastOf(10, 1000)]);
    expect(r!.crossings).toHaveLength(1);
    expect(r!.crossings[0]).toMatchObject({ transition: 'enter', crossedAt: 1000, userId: 'u1' });
    expect(r!.state.isInside).toBe(true);
  });

  it('skips points at or before the watermark (overlapping batch cannot re-drive)', () => {
    const prior: MemberPlaceState = { isInside: false, lastLocationAt: 1000 };
    expect(reconcile(HOME, 'u1', prior, [eastOf(10, 900), eastOf(10, 1000)])).toBeNull();
  });

  it('walks a batch oldest-to-newest regardless of input order', () => {
    const prior: MemberPlaceState = { isInside: false, lastLocationAt: 0 };
    const r = reconcile(HOME, 'u1', prior, [
      eastOf(500, 3000), // out
      eastOf(10, 2000),  // in
    ]);
    expect(r!.crossings.map((c) => c.transition)).toEqual(['enter', 'exit']);
    expect(r!.crossings.map((c) => c.crossedAt)).toEqual([2000, 3000]);
    expect(r!.state).toEqual<MemberPlaceState>({ isInside: false, lastLocationAt: 3000 });
  });

  it('does not emit a crossing for a fix inside the hysteresis band', () => {
    const prior: MemberPlaceState = { isInside: true, lastLocationAt: 1000 };
    const r = reconcile(HOME, 'u1', prior, [eastOf(160, 2000)]);
    expect(r!.crossings).toEqual([]);
    expect(r!.state.isInside).toBe(true);
  });
});

describe('ledgerId — Rule 4 cross-platform identity', () => {
  it('is byte-identical to the Android/iOS form', () => {
    const c: Crossing = { placeId: 'p', userId: 'u', transition: 'enter', crossedAt: 1750000000000 };
    expect(ledgerId(c)).toBe('p:u:enter:1750000000000');
  });

  it('truncates a fractional JS timestamp so it cannot diverge from Long/Int64', () => {
    const c: Crossing = { placeId: 'p', userId: 'u', transition: 'exit', crossedAt: 1750000000000.7 };
    expect(ledgerId(c)).toBe('p:u:exit:1750000000000');
  });
});

describe('classify — presentation decisions', () => {
  const enter = (at: number): Crossing => ({ placeId: 'p', userId: 'u', transition: 'enter', crossedAt: at });
  const exit = (at: number): Crossing => ({ placeId: 'p', userId: 'u', transition: 'exit', crossedAt: at });

  it('collapses a missed enter+exit pair into ONE pass-through', () => {
    const now = 10_000_000;
    const d = classify([enter(now - 3000), exit(now - 1000)], false, now);
    expect(d).toHaveLength(1);
    expect(d[0].surfacing.kind).toBe('passThrough');
    expect(surfacingCrossings(d[0].surfacing)).toHaveLength(2);
    expect(surfacingAt(d[0].surfacing)).toBe(now - 1000); // stamped with the exit
  });

  it('reports a trailing enter as an arrival that is still inside', () => {
    const now = 10_000_000;
    const d = classify([enter(now - 1000)], true, now);
    expect(d[0].surfacing).toMatchObject({ kind: 'arrival', stillInside: true });
  });

  it('marks anything older than the staleness window silent', () => {
    const now = 10_000_000;
    const old = classify([enter(now - STALENESS_WINDOW_MS - 1)], false, now);
    expect(old[0].silent).toBe(true);
    const fresh = classify([enter(now - 1000)], true, now);
    expect(fresh[0].silent).toBe(false);
  });

  it('judges a pass-through on its MOST RECENT crossing', () => {
    // Started 3 h ago (stale) but ended 5 min ago: a recent miss, still worth showing.
    const now = 10_000_000;
    const d = classify([enter(now - 3 * 60 * 60 * 1000), exit(now - 5 * 60 * 1000)], false, now);
    expect(d[0].silent).toBe(false);
  });
});

describe('alertWatches — who an alert covers', () => {
  it('matches an explicitly targeted member regardless of which circle carried the fix', () => {
    const a = alert({ targetUserId: 'u1' });
    expect(alertWatches(a, 'u1', null)).toBe(true);
    expect(alertWatches(a, 'u2', true)).toBe(false);
  });

  it('scopes a circle-wide alert to its own circle when the roster is KNOWN', () => {
    const a = alert({ targetUserId: CIRCLE_WIDE_TARGET, circleId: 'circle-1' });
    expect(alertWatches(a, 'u1', true)).toBe(true);
    expect(alertWatches(a, 'u1', false)).toBe(false);
  });

  it('does NOT scope when the roster is unknown — absence of knowledge is not knowledge of absence', () => {
    const a = alert({ targetUserId: CIRCLE_WIDE_TARGET, circleId: 'circle-1' });
    expect(alertWatches(a, 'u1', null)).toBe(true);
  });

  it('treats a circle-less alert as unscoped (the "Just me" / legacy row case)', () => {
    expect(alertWatches(alert({ circleId: null }), 'anyone', false)).toBe(true);
  });

  it('accepts a null target as circle-wide too (iOS models it that way)', () => {
    expect(alertWatches(alert({ targetUserId: null, circleId: null }), 'u9', null)).toBe(true);
  });
});

describe('allow_alerts_on_me — consent is checked on every evaluation', () => {
  const target = 'member-1';

  it('blocks an explicitly targeted alert the server marked suppressed', () => {
    const a = alert({ targetUserId: target, suppressedByTarget: true });
    expect(alertWatches(a, target, true)).toBe(false);
  });

  it('blocks on the per-fix flag before the alert list has caught up', () => {
    // The target flips the switch, and the subscriber's cached alert list still
    // says suppressedByTarget=false until its next fetch. The location itself
    // carries the fresh posture, so it wins immediately.
    const a = alert({ targetUserId: target, suppressedByTarget: false });
    expect(alertWatches(a, target, true, false)).toBe(false);
  });

  it('CONSENT BEATS TARGETING: a circle-wide alert cannot sweep up an opted-out member', () => {
    // Circle-wide alerts name nobody, so a consent check wired into the target
    // branch alone would let them through.
    const a = alert({ targetUserId: CIRCLE_WIDE_TARGET, circleId: 'circle-1' });
    expect(alertWatches(a, target, true, false)).toBe(false);
    expect(alertWatches(a, target, true, true)).toBe(true);
  });

  it('ABSENCE PERMITS — unknown consent must not silently disable alerts', () => {
    // Most members have no privacy_settings row at all (it is written
    // best-effort outside the join transaction), and an older backend omits the
    // field entirely. Reading either as denial would turn the feature off for
    // most members, and nobody could tell a silently disabled alert from a
    // broken one.
    const a = alert({ targetUserId: target });
    expect(alertWatches(a, target, true)).toBe(true);
    expect(alertWatches(a, target, true, undefined)).toBe(true);
    expect(alertWatches(a, target, true, null)).toBe(true);
    expect(alertWatches(a, target, true, true)).toBe(true);
    expect(alertWatches(alert({ targetUserId: target, suppressedByTarget: undefined }), target, true)).toBe(true);
  });

  it('only an explicit true suppresses — a falsy-but-not-false value still fires', () => {
    expect(alertWatches(alert({ targetUserId: target, suppressedByTarget: null }), target, true)).toBe(true);
    expect(alertWatches(alert({ targetUserId: target, suppressedByTarget: false }), target, true)).toBe(true);
  });
});

describe('direction and liveness', () => {
  const arrival = { kind: 'arrival', crossing: { placeId: 'p', userId: 'u', transition: 'enter', crossedAt: 1 }, stillInside: true } as const;
  const departure = { kind: 'departure', crossing: { placeId: 'p', userId: 'u', transition: 'exit', crossedAt: 1 } } as const;
  const passThrough = {
    kind: 'passThrough',
    enter: { placeId: 'p', userId: 'u', transition: 'enter', crossedAt: 1 },
    exit: { placeId: 'p', userId: 'u', transition: 'exit', crossedAt: 2 },
  } as const;

  it('honours the alert direction', () => {
    expect(alertWantsSurfacing(alert({ alertOnArrival: true, alertOnDeparture: false }), arrival)).toBe(true);
    expect(alertWantsSurfacing(alert({ alertOnArrival: true, alertOnDeparture: false }), departure)).toBe(false);
  });

  it('gives a pass-through to either direction, as ONE entry', () => {
    expect(alertWantsSurfacing(alert({ alertOnArrival: true, alertOnDeparture: false }), passThrough)).toBe(true);
    expect(alertWantsSurfacing(alert({ alertOnArrival: false, alertOnDeparture: true }), passThrough)).toBe(true);
    expect(alertWantsSurfacing(alert({ alertOnArrival: false, alertOnDeparture: false }), passThrough)).toBe(false);
  });

  it('respects is_active and expiry, judged at the CROSSING time', () => {
    expect(isAlertLiveAt(alert({ isActive: false }), 1000)).toBe(false);
    const expiring = alert({ expiresAt: new Date(5000).toISOString() });
    expect(isAlertLiveAt(expiring, 4000)).toBe(true);
    expect(isAlertLiveAt(expiring, 6000)).toBe(false);
  });

  it('treats an unparseable expiry as live rather than silently killing the alert', () => {
    expect(isAlertLiveAt(alert({ expiresAt: 'not-a-date' }), Date.now())).toBe(true);
  });
});

describe('isWithinSchedule — judged at the crossing time, in local time', () => {
  // 2026-07-20 is a Monday.
  const mondayAt = (h: number, m = 0) => new Date(2026, 6, 20, h, m).getTime();
  const tuesdayAt = (h: number, m = 0) => new Date(2026, 6, 21, h, m).getTime();

  it('is unrestricted when no days and no window are set', () => {
    expect(isWithinSchedule(alert(), mondayAt(3))).toBe(true);
  });

  it('applies a same-day window', () => {
    const a = alert({ activeStartTime: '08:00', activeEndTime: '18:00' });
    expect(isWithinSchedule(a, mondayAt(9))).toBe(true);
    expect(isWithinSchedule(a, mondayAt(19))).toBe(false);
  });

  it('applies the day list', () => {
    const a = alert({ activeDays: ['monday'] });
    expect(isWithinSchedule(a, mondayAt(9))).toBe(true);
    expect(isWithinSchedule(a, tuesdayAt(9))).toBe(false);
  });

  it('treats start > end as overnight even without the flag', () => {
    const a = alert({ activeStartTime: '22:00', activeEndTime: '06:00' });
    expect(isWithinSchedule(a, mondayAt(23))).toBe(true);
    expect(isWithinSchedule(a, mondayAt(2))).toBe(true);
    expect(isWithinSchedule(a, mondayAt(12))).toBe(false);
  });

  it('attributes the small hours of an overnight window to the day it STARTED on', () => {
    // Monday 22:00-06:00 covers Tuesday 02:00, but not Monday 02:00.
    const a = alert({ activeDays: ['monday'], activeStartTime: '22:00', activeEndTime: '06:00' });
    expect(isWithinSchedule(a, tuesdayAt(2))).toBe(true);
    expect(isWithinSchedule(a, mondayAt(2))).toBe(false);
    expect(isWithinSchedule(a, mondayAt(23))).toBe(true);
  });

  it('handles an open-ended window', () => {
    expect(isWithinSchedule(alert({ activeStartTime: '20:00' }), mondayAt(21))).toBe(true);
    expect(isWithinSchedule(alert({ activeStartTime: '20:00' }), mondayAt(19))).toBe(false);
    expect(isWithinSchedule(alert({ activeEndTime: '10:00' }), mondayAt(9))).toBe(true);
  });

  it('ignores a malformed time rather than dropping the alert', () => {
    expect(isWithinSchedule(alert({ activeStartTime: '99:99' }), mondayAt(9))).toBe(true);
  });
});

describe('copy — Rule 3, never live-sounding language for a past event', () => {
  const now = 10_000_000;
  const arrivalAt = (at: number, stillInside = true) =>
    ({ kind: 'arrival', crossing: { placeId: 'p', userId: 'u', transition: 'enter', crossedAt: at }, stillInside }) as const;

  it('renders a fresh arrival with no "ago" qualifier', () => {
    expect(describeSurfacing(arrivalAt(now - 1000), 'Sam', 'Home', now)).toBe('Sam arrived at Home');
  });

  it('carries the real elapsed time once past the live tolerance', () => {
    const at = now - (LIVE_LAG_TOLERANCE_MS + 60_000);
    expect(describeSurfacing(arrivalAt(at, false), 'Sam', 'Home', now)).toBe('Sam arrived at Home 4 minutes ago');
  });

  it('uses a second-person verb for the reader themselves', () => {
    const at = now - 30 * 60 * 1000;
    expect(describeSurfacing(arrivalAt(at, true), 'You', 'Home', now, true))
      .toBe('You arrived at Home 30 minutes ago and are still there');
    expect(describeSurfacing(arrivalAt(at, true), 'Sam', 'Home', now, false))
      .toBe('Sam arrived at Home 30 minutes ago and is still there');
  });

  it('renders a pass-through as one span, not two pings', () => {
    const enterAt = new Date(2026, 6, 20, 15, 14).getTime();
    const exitAt = new Date(2026, 6, 20, 15, 40).getTime();
    const s = { kind: 'passThrough', enter: { placeId: 'p', userId: 'u', transition: 'enter', crossedAt: enterAt }, exit: { placeId: 'p', userId: 'u', transition: 'exit', crossedAt: exitAt } } as const;
    expect(describeSurfacing(s, 'Sam', 'Home', exitAt + 1000)).toBe('Sam was at Home, 15:14-15:40');
    // The reader has a sentence of their own: "You were at", not "You was at".
    expect(describeSurfacing(s, 'You', 'Home', exitAt + 1000, true)).toBe('You were at Home, 15:14-15:40');
    expect(titleFor(s)).toBe('Visit');
  });

  it('singularises the ago label', () => {
    expect(agoLabel(60_000)).toBe('1 minute ago');
    expect(agoLabel(120_000)).toBe('2 minutes ago');
    expect(agoLabel(60 * 60_000)).toBe('1 hour ago');
    expect(agoLabel(25 * 60 * 60_000)).toBe('1 day ago');
    expect(agoLabel(0)).toBe('1 minute ago'); // never "0 minutes ago"
  });
});

describe('constants stay in step with the other platforms', () => {
  it('matches Android/iOS values', () => {
    expect(STALENESS_WINDOW_MS).toBe(2 * 60 * 60 * 1000);
    expect(LIVE_LAG_TOLERANCE_MS).toBe(3 * 60 * 1000);
    expect(CROSS_PATH_DEDUPE_WINDOW_MS).toBe(90 * 1000);
    expect(CIRCLE_WIDE_TARGET).toBe('all');
  });
});

describe('the notification in every language', () => {
  // Each kind, for a member and for the reader, through each locale: a whole
  // sentence (nothing left as "{place}"), the place in it, the member's name
  // only when it is about a member, and one/other for "… ago".
  const now = 10_000_000;
  const late = now - (LIVE_LAG_TOLERANCE_MS + 60_000);
  const arrival = (at: number, stillInside: boolean) =>
    ({ kind: 'arrival', crossing: { placeId: 'p', userId: 'u', transition: 'enter', crossedAt: at }, stillInside }) as const;
  const departure = (at: number) =>
    ({ kind: 'departure', crossing: { placeId: 'p', userId: 'u', transition: 'exit', crossedAt: at } }) as const;
  const pass = {
    kind: 'passThrough',
    enter: { placeId: 'p', userId: 'u', transition: 'enter', crossedAt: now - 3_600_000 },
    exit: { placeId: 'p', userId: 'u', transition: 'exit', crossedAt: now - 1_800_000 },
  } as const;
  const kinds = [arrival(now - 1000, true), arrival(late, true), arrival(late, false), departure(now - 1000), departure(late), pass];
  for (const lang of ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh']) {
    it(lang, () => {
      const t: Translate = (key, params) => translate(lang, key, params);
      for (const s of kinds) {
        for (const isSelf of [false, true]) {
          const line = describeSurfacing(s, 'Sam', 'Home', now, isSelf, t);
          const at = `${lang} ${s.kind} ${isSelf ? 'self' : 'member'}`;
          expect(line, at).not.toMatch(/\{\w+\}/);
          expect(line, at).toContain('Home');
          expect(line.includes('Sam'), at).toBe(!isSelf);
          expect(line, at).not.toBe(describeSurfacing(s, isSelf ? 'You' : 'Sam', 'Home', now, isSelf));
        }
        expect(titleFor(s, t), `${lang} ${s.kind} title`).not.toBe(titleFor(s));
      }
      expect(agoLabel(60_000, t)).toBe(translate(lang, 'placeAlerts.agoMinute', { count: 1 }));
      expect(agoLabel(120_000, t)).toBe(translate(lang, 'placeAlerts.agoMinutes', { count: 2 }));
      expect(agoLabel(3 * 86_400_000, t)).toBe(translate(lang, 'placeAlerts.agoDays', { count: 3 }));
    });
  }
});
