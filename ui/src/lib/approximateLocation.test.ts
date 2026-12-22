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

import { describe, it, expect } from 'vitest';
import {
  AREA_FACTOR,
  AS_SENT,
  METERS_PER_MILE,
  approximateAreaOf,
  areaBounds,
  areaRadiusMeters,
  createApproximateAreas,
  fitPointsOf,
  onSendersGrid,
  rowSharing,
  snapToSendersGrid,
} from './approximateLocation';
import { haversineDistance } from './distance';

/**
 * A member sharing an approximate location is an area on the map, 1.25 × the
 * radius the server sends, the largest seen while they stay approximate, and
 * nothing finer than it anywhere.
 */

const MILE = METERS_PER_MILE;

/**
 * Rows exactly as track-backend writes them (routes/locations.rs
 * `LocationResponse`): `sharing_mode` and `approximate_radius_miles` are
 * skipped when None, so "absent" is a missing key, never a null.
 */
const wireRow = (extra: string) => JSON.parse(
  `{"user_id":"bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb","encrypted_user_id":null,"encrypted_device_id":null,` +
  `"day_bucket":20740,"encrypted_payload":{"nonce":"n","ciphertext":"c","key_id":"2"}${extra}}`,
);

describe('reading the two fields off a /locations/latest row', () => {
  it('"approximate" with its radius, "approximate" without one, "exact", and an older server with neither', () => {
    expect(rowSharing(wireRow(',"sharing_mode":"approximate","approximate_radius_miles":3,"allow_alerts_on_me":true')))
      .toEqual({ approximate: true, radiusMiles: 3 });
    expect(rowSharing(wireRow(',"sharing_mode":"approximate","allow_alerts_on_me":true')))
      .toEqual({ approximate: true, radiusMiles: null });
    expect(rowSharing(wireRow(',"sharing_mode":"exact","allow_alerts_on_me":true'))).toEqual(AS_SENT);
    expect(rowSharing(wireRow(''))).toEqual(AS_SENT);
  });

  it('a lapsed pause ("paused") is left as it is shown today', () => {
    expect(rowSharing(wireRow(',"sharing_mode":"paused"'))).toEqual(AS_SENT);
  });

  it('only the server\'s spelling counts: a radius under another name is no radius', () => {
    // `sharing_radius_miles` is a name the server never sends.
    expect(rowSharing(wireRow(',"sharing_mode":"approximate","sharing_radius_miles":5')))
      .toEqual({ approximate: true, radiusMiles: null });
    expect(rowSharing(wireRow(',"sharingMode":"approximate","approximateRadiusMiles":5'))).toEqual(AS_SENT);
  });

  it('a radius that is no positive number is read as none', () => {
    for (const r of ['0', '-2', '"3"', 'null', 'true']) {
      expect(rowSharing(wireRow(`,"sharing_mode":"approximate","approximate_radius_miles":${r}`)), r)
        .toEqual({ approximate: true, radiusMiles: null });
    }
  });
});

describe('the area: 1.25 × the radius, the largest seen while they stay approximate', () => {
  it('is 1.25 × the radius, in metres', () => {
    expect(AREA_FACTOR).toBe(1.25);
    expect(areaRadiusMeters(1)).toBeCloseTo(1.25 * MILE, 6);
    expect(areaRadiusMeters(4)).toBeCloseTo(5 * MILE, 6);
  });

  it('stays inside the server\'s own bounds for the radius (1 to 25 miles)', () => {
    expect(areaRadiusMeters(0.2)).toBeCloseTo(1.25 * MILE, 6);
    expect(areaRadiusMeters(400)).toBeCloseTo(1.25 * 25 * MILE, 6);
  });

  it('a row with no radius is the senders\' default, 1 mile', () => {
    const areas = createApproximateAreas();
    expect(areas.areaFor('c:a', { approximate: true, radiusMiles: null })).toBeCloseTo(1.25 * MILE, 6);
  });

  it('keeps the LARGEST radius seen, so the area does not change size with each response\'s jitter', () => {
    const areas = createApproximateAreas();
    const seen = [5, 4, 6, 5, 4].map((r) => areas.areaFor('c:a', { approximate: true, radiusMiles: r }));
    expect(seen.map((m) => m! / MILE)).toEqual([6.25, 6.25, 7.5, 7.5, 7.5]);
  });

  it('forgets it when a row says they are not approximate; a later approximate row starts again', () => {
    const areas = createApproximateAreas();
    areas.areaFor('c:a', { approximate: true, radiusMiles: 6 });
    expect(areas.areaFor('c:a', AS_SENT)).toBeNull();
    expect(areas.areaFor('c:a', { approximate: true, radiusMiles: 2 })! / MILE).toBe(2.5);
  });

  it('per member and per circle: the same person can be approximate in one circle and exact in another', () => {
    const areas = createApproximateAreas();
    areas.areaFor('c1:a', { approximate: true, radiusMiles: 10 });
    expect(areas.areaFor('c2:a', { approximate: true, radiusMiles: 1 })! / MILE).toBe(1.25);
    expect(areas.areaFor('c1:b', { approximate: true, radiusMiles: 1 })! / MILE).toBe(1.25);
    expect(areas.areaFor('c2:a', AS_SENT)).toBeNull();
    expect(areas.areaFor('c1:a', { approximate: true, radiusMiles: 9 })! / MILE).toBe(12.5);
  });

  it('a sign-out forgets everyone', () => {
    const areas = createApproximateAreas();
    areas.areaFor('c:a', { approximate: true, radiusMiles: 10 });
    areas.clear();
    expect(areas.areaFor('c:a', { approximate: true, radiusMiles: 1 })! / MILE).toBe(1.25);
  });

  /**
   * The person is within 0.71 × r of the point that arrives: their phone snaps
   * to the nearest corner of a grid whose cell is r (Android
   * LocationRepository.coarsenLocation, iOS LocationCoarsener). The radius on
   * the wire is round(r × (1 ± 0.2)), clamped to 1..25 (calculate_privacy_radius).
   * Even the smallest of those, on the first response seen, gives an area that
   * holds them.
   */
  it('covers the person for every radius 1..25 miles, from the smallest radius the server can send', () => {
    for (let r = 1; r <= 25; r++) {
      const smallest = Math.min(25, Math.max(1, Math.round(r * 0.8)));
      const area = createApproximateAreas().areaFor('c:a', { approximate: true, radiusMiles: smallest })!;
      expect(area, `r = ${r}`).toBeGreaterThanOrEqual((r * MILE) / Math.SQRT2);
    }
  });
});

describe('area or pin, for the member the map holds', () => {
  const at = { id: 'a', lat: 37.3349, lng: -122.009 };

  it('an area only with a position and a radius; a pin otherwise', () => {
    expect(approximateAreaOf({ ...at, areaRadiusMeters: 2000 }, false)).toBe(2000);
    expect(approximateAreaOf({ ...at, areaRadiusMeters: null }, false)).toBeNull();
    expect(approximateAreaOf({ ...at }, false)).toBeNull();
    expect(approximateAreaOf({ id: 'a', areaRadiusMeters: 2000 }, false)).toBeNull();
    expect(approximateAreaOf({ ...at, lat: Number.NaN, areaRadiusMeters: 2000 }, false)).toBeNull();
  });

  it('never for your own entry: it is your own reading', () => {
    expect(approximateAreaOf({ ...at, areaRadiusMeters: 2000 }, true)).toBeNull();
    expect(fitPointsOf({ ...at, areaRadiusMeters: 2000 }, true)).toEqual([[at.lng, at.lat]]);
  });

  it('"center on all members" fits a pin by its point and an area by its corners', () => {
    expect(fitPointsOf({ ...at }, false)).toEqual([[at.lng, at.lat]]);
    expect(fitPointsOf({ ...at, areaRadiusMeters: 2000 }, false)).toEqual(areaBounds(at.lat, at.lng, 2000));
    expect(fitPointsOf({ id: 'a' }, false)).toEqual([]);
  });
});

describe('the area\'s bounds', () => {
  /** A point `meters` from (lat, lng) on `bearing`, on the same sphere the map draws circles on. */
  const destination = (lat: number, lng: number, meters: number, bearing: number): [number, number] => {
    const R = 6_371_000;
    const d = meters / R;
    const p1 = (lat * Math.PI) / 180;
    const l1 = (lng * Math.PI) / 180;
    const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(bearing));
    const l2 = l1 + Math.atan2(Math.sin(bearing) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    return [(l2 * 180) / Math.PI, (p2 * 180) / Math.PI];
  };

  it('hold the whole circle, and no more than it', () => {
    for (const [lat, lng, meters] of [[37.3349, -122.009, 1.25 * MILE], [51.5, -0.12, 31.25 * MILE], [-33.9, 151.2, 2.5 * MILE]]) {
      const [[w, s], [e, n]] = areaBounds(lat, lng, meters);
      const ring = Array.from({ length: 720 }, (_, i) => destination(lat, lng, meters, (i * Math.PI) / 360));
      for (const [x, y] of ring) {
        expect(x).toBeGreaterThanOrEqual(w - 1e-9);
        expect(x).toBeLessThanOrEqual(e + 1e-9);
        expect(y).toBeGreaterThanOrEqual(s - 1e-9);
        expect(y).toBeLessThanOrEqual(n + 1e-9);
      }
      expect(Math.min(...ring.map(([x]) => x))).toBeCloseTo(w, 4);
      expect(Math.max(...ring.map(([x]) => x))).toBeCloseTo(e, 4);
      expect(Math.min(...ring.map(([, y]) => y))).toBeCloseTo(s, 4);
      expect(Math.max(...ring.map(([, y]) => y))).toBeCloseTo(n, 4);
    }
  });

  it('span every longitude around a pole, and stop at it', () => {
    expect(areaBounds(89.99, 10, 5 * MILE)).toEqual([[-180, expect.any(Number)], [180, 90]]);
  });

  it('run past ±180 where the area crosses that meridian, rather than cutting it off', () => {
    const [[w], [e]] = areaBounds(10, 179.99, 5 * MILE);
    expect(w).toBeLessThan(179.99);
    expect(e).toBeGreaterThan(180);
  });
});

/**
 * Right after a member switches to approximate, the server labels their last
 * stored fix "approximate", and it may be the precise one sent while they
 * were exact. A point labelled approximate is drawn as it came only if a
 * sender snapped it; otherwise it is snapped here once and kept for that
 * fix.
 */
describe('AMENDMENT 1: never an area centred on a point no phone snapped', () => {
  const MILES = Array.from({ length: 25 }, (_, i) => i + 1);

  /** track-android LocationRepository.coarsenLocation, transcribed (iOS LocationCoarsener is the same). */
  const androidCoarsen = (lat: number, lng: number, radiusMeters: number): [number, number] => {
    const cellLatDeg = radiusMeters / 111320.0;
    const snappedLat = Math.round(lat / cellLatDeg) * cellLatDeg;
    const metersPerDegLng = 111320.0 * Math.cos((lat * Math.PI) / 180);
    if (Math.abs(metersPerDegLng) < 1.0) return [snappedLat, lng];
    const cellLngDeg = radiusMeters / metersPerDegLng;
    return [snappedLat, Math.round(lng / cellLngDeg) * cellLngDeg];
  };
  /** The payload carries degrees × 1e7 as an integer (lib/locationCodec, mobile-sdk location_codec). */
  const packed = (deg: number) => Math.round(deg * 1e7) / 1e7;
  /** What a phone sharing `miles` sends for a person at (lat, lng). */
  const sentBy = (lat: number, lng: number, miles: number) => {
    const [y, x] = androidCoarsen(lat, lng, miles * MILE);
    return { lat: packed(y), lng: packed(x) };
  };
  const PEOPLE: [number, number][] = [[37.3353, -122.009], [-33.8688, 151.2093], [51.5072, -0.1276], [0.0004, 0.0009], [64.1466, -21.9426]];
  const approximately = (miles: number | null) => ({ approximate: true as const, radiusMiles: miles });
  /** Deterministic stand-in for random latitudes, so the rate below is the same on every run. */
  const lcg = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  it('every point a phone sends, for every whole-mile radius, is on a sender\'s grid', () => {
    for (const [lat, lng] of PEOPLE) {
      for (const miles of MILES) expect(onSendersGrid(sentBy(lat, lng, miles).lat), `${lat} at ${miles} mi`).toBe(true);
    }
  });

  it('a precise point is on none, but for a rare chance (about 5e-4)', () => {
    const next = lcg(20261014);
    let passed = 0;
    for (let i = 0; i < 20000; i++) if (onSendersGrid(packed(-80 + 160 * next()))) passed++;
    expect(passed).toBeLessThan(40);
  });

  it('a point a phone snapped is drawn EXACTLY as it came, whatever radius the row reports', () => {
    for (const [lat, lng] of PEOPLE) {
      for (const miles of MILES) {
        const sent = sentBy(lat, lng, miles);
        for (const reported of [Math.max(1, Math.round(miles * 0.8)), miles, Math.min(25, Math.round(miles * 1.2))]) {
          const shown = createApproximateAreas().pointFor('c:a', { ...sent, timestampMs: 1 }, approximately(reported));
          expect(shown).toEqual(sent);
        }
      }
    }
  });

  it('a precise point labelled approximate is moved onto the grid of the reported radius, at most 0.71 of it away (a cold start too)', () => {
    for (const [lat, lng] of PEOPLE) {
      for (const reported of [1, 2, 5, 25]) {
        // A page that never saw them sharing their exact location: a fresh memory.
        const shown = createApproximateAreas().pointFor('c:a', { lat, lng, timestampMs: 1 }, approximately(reported));
        expect(shown).not.toEqual({ lat, lng });
        expect(shown).toEqual(snapToSendersGrid(lat, lng, reported));
        expect(onSendersGrid(shown.lat)).toBe(true);
        const [y, x] = androidCoarsen(lat, lng, reported * MILE);
        expect(shown.lat).toBeCloseTo(y, 9);
        expect(shown.lng).toBeCloseTo(x, 9);
        expect(haversineDistance(lat, lng, shown.lat, shown.lng)).toBeLessThanOrEqual(reported * MILE * 0.71 * 1.01);
      }
    }
  });

  it('no radius on the row: the senders\' default of 1 mile', () => {
    const [lat, lng] = PEOPLE[0];
    expect(createApproximateAreas().pointFor('c:a', { lat, lng, timestampMs: 1 }, approximately(null)))
      .toEqual(snapToSendersGrid(lat, lng, 1));
  });

  it('the snapped point is kept for that fix: a later response with another radius doesn\'t move it', () => {
    const [lat, lng] = PEOPLE[0];
    const areas = createApproximateAreas();
    const first = areas.pointFor('c:a', { lat, lng, timestampMs: 5000 }, approximately(4));
    for (const reported of [3, 5, 4, 1]) {
      expect(areas.pointFor('c:a', { lat, lng, timestampMs: 5000 }, approximately(reported))).toEqual(first);
      // The point shown before, carried forward, stays where it is too.
      expect(areas.pointFor('c:a', { ...first, timestampMs: 5000 }, approximately(reported))).toEqual(first);
    }
    // A new fix that no phone snapped either: snapped afresh, with the radius on its row.
    expect(areas.pointFor('c:a', { lat: lat + 0.001, lng, timestampMs: 6000 }, approximately(3)))
      .toEqual(snapToSendersGrid(lat + 0.001, lng, 3));
  });

  it('exact again: the point as it came, and the snap made here is forgotten', () => {
    const [lat, lng] = PEOPLE[0];
    const areas = createApproximateAreas();
    areas.pointFor('c:a', { lat, lng, timestampMs: 5000 }, approximately(4));
    expect(areas.pointFor('c:a', { lat, lng, timestampMs: 7000 }, AS_SENT)).toEqual({ lat, lng });
    expect(areas.pointFor('c:a', { lat, lng, timestampMs: 5000 }, approximately(2))).toEqual(snapToSendersGrid(lat, lng, 2));
  });

  it('the area still holds the person after a snap made here', () => {
    for (const [lat, lng] of PEOPLE) {
      for (const reported of MILES) {
        const areas = createApproximateAreas();
        const shown = areas.pointFor('c:a', { lat, lng, timestampMs: 1 }, approximately(reported));
        const area = areas.areaFor('c:a', approximately(reported))!;
        expect(haversineDistance(lat, lng, shown.lat, shown.lng)).toBeLessThan(area);
      }
    }
  });

  /**
   * Accepted: a fix their phone snapped under an older, larger radius, after
   * they reduced it, is on a grid, so it is drawn as it came, with the
   * smaller area, and they may be outside that area until their next fix.
   * Still a coarse point: nothing finer is shown.
   */
  it('accepted: a fix snapped under an older, larger radius is drawn as it came with the smaller area', () => {
    const [lat, lng] = PEOPLE[0];
    const sent = sentBy(lat, lng, 10);
    const areas = createApproximateAreas();
    expect(areas.pointFor('c:a', { ...sent, timestampMs: 1 }, approximately(2))).toEqual(sent);
    const area = areas.areaFor('c:a', approximately(2))!;
    expect(area / MILE).toBe(2.5);
    expect(haversineDistance(lat, lng, sent.lat, sent.lng)).toBeLessThanOrEqual(10 * MILE * 0.71 * 1.01);
  });
});
