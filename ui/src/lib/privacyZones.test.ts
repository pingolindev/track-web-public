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
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  EARTH_RADIUS_M, MAX_NAME, MAX_ZONES,
  chooseZone, decodeZoneList, deleteZone, encodeZoneList, isValidZoneList, lockZone, lockedAccuracyM,
  newZoneId, upsertZone, wrapLongitude, zoneCoordinate, zoneRadius, zoneRing, zoneSizeText, zonePixelRadius, zoneZoom, distanceM,
  type PrivacyZone,
} from './privacyZones';

/**
 * The lock rule's answers (zone-rule-vectors.json), copied here byte for
 * byte and pinned, as track-android PrivacyZoneRuleVectorsTest and track-ios
 * pin the same file.
 */
const FILE = readFileSync(join(__dirname, 'zone-rule-vectors.json'));
const VECTORS = JSON.parse(FILE.toString('utf8'));

type RawZone = { id: string; name: string; lat: number; lng: number; radius_m: number };
type Fix = { lat: number; lng: number; accuracy_m: number | null };
type Expect = { zone_id: string; lat: number; lng: number; accuracy_m: number } | null;

const zones = (raw: RawZone[]): PrivacyZone[] => raw.map((z) => ({ id: z.id, name: z.name, lat: z.lat, lng: z.lng, radiusM: z.radius_m }));

function check(name: string, zone: PrivacyZone | null, fix: Fix, expected: Expect) {
  if (expected === null) {
    expect(zone, name).toBeNull();
    return;
  }
  expect(zone?.id, name).toBe(expected.zone_id);
  expect(zone!.lat, name).toBe(expected.lat);
  expect(zone!.lng, name).toBe(expected.lng);
  expect(lockedAccuracyM(zone!, fix.accuracy_m), name).toBe(expected.accuracy_m);
}

describe('the privacy zone rule (zone_rule.py vectors)', () => {
  it('the vectors are the ones zone_rule.py writes', () => {
    expect(createHash('sha256').update(FILE).digest('hex')).toBe('1674a296a46415f3b05530e8aecc9d6b9dfde42febf5a0cda7d1bd10af7bcb6e');
    expect(VECTORS.earth_radius_m).toBe(EARTH_RADIUS_M);
  });

  it('every single fix locks as the rule says', () => {
    expect(VECTORS.singles.length).toBeGreaterThanOrEqual(18);
    for (const c of VECTORS.singles as { name: string; zones: RawZone[]; locked_before: string | null; fix: Fix; expect: Expect }[]) {
      check(c.name, lockZone(zones(c.zones), c.fix.lat, c.fix.lng, c.locked_before), c.fix, c.expect);
    }
  });

  it('a live stream carries its lock from fix to fix', () => {
    expect(VECTORS.walks.length).toBeGreaterThanOrEqual(2);
    for (const w of VECTORS.walks as { name: string; zones: RawZone[]; steps: { fix: Fix; expect: Expect }[] }[]) {
      let locked: string | null = null;
      w.steps.forEach((step, i) => {
        const zone = lockZone(zones(w.zones), step.fix.lat, step.fix.lng, locked);
        check(`${w.name} step ${i}`, zone, step.fix, step.expect);
        locked = zone?.id ?? null;
      });
    }
  });

  it('without a lock before, the choice alone is the stateless answer a check-in gets', () => {
    for (const c of VECTORS.singles as { name: string; zones: RawZone[]; locked_before: string | null; fix: Fix; expect: Expect }[]) {
      if (c.locked_before !== null) continue;
      check(c.name, chooseZone(zones(c.zones), c.fix.lat, c.fix.lng), c.fix, c.expect);
    }
  });
});

const HOME: PrivacyZone = { id: '0f1e2d3c-0000-4000-8000-000000000001', name: 'Home', lat: 52.52, lng: 13.405, radiusM: 500 };
const OFFICE: PrivacyZone = { id: '0f1e2d3c-0000-4000-8000-000000000002', name: '', lat: 52.53, lng: 13.38, radiusM: 200 };

describe('the sealed list (format 1)', () => {
  it('round-trips, with the phones\' field names', () => {
    const json = encodeZoneList({ revision: 3, zones: [HOME, OFFICE] });
    expect(JSON.parse(json)).toEqual({
      format: 1,
      revision: 3,
      zones: [
        { id: HOME.id, name: 'Home', lat: 52.52, lng: 13.405, radius_m: 500 },
        { id: OFFICE.id, name: '', lat: 52.53, lng: 13.38, radius_m: 200 },
      ],
    });
    expect(decodeZoneList(json)).toEqual({ revision: 3, zones: [HOME, OFFICE] });
  });

  it('reads what Android writes: a missing or null name is an empty one', () => {
    const json = JSON.stringify({ format: 1, revision: 1, zones: [{ id: HOME.id, lat: 52.52, lng: 13.405, radius_m: 500 }, { id: OFFICE.id, name: null, lat: 52.53, lng: 13.38, radius_m: 200 }] });
    expect(decodeZoneList(json)?.zones.map((z) => z.name)).toEqual(['', '']);
  });

  it('an empty list is a list', () => {
    expect(decodeZoneList(JSON.stringify({ format: 1, revision: 2, zones: [] }))).toEqual({ revision: 2, zones: [] });
  });

  const base = { format: 1, revision: 1, zones: [{ id: HOME.id, name: 'Home', lat: 52.52, lng: 13.405, radius_m: 500 }] };
  const withZone = (over: Record<string, unknown>) => JSON.stringify({ ...base, zones: [{ ...base.zones[0], ...over }] });

  it('anything it can\'t read in full is unreadable (null), never an empty list', () => {
    const unreadable = [
      'not json',
      'null',
      '[]',
      JSON.stringify({ ...base, format: 2 }),
      JSON.stringify({ ...base, format: '1' }),
      JSON.stringify({ ...base, revision: 0 }),
      JSON.stringify({ ...base, revision: 1.5 }),
      JSON.stringify({ ...base, revision: '1' }),
      JSON.stringify({ format: 1, revision: 1 }),
      JSON.stringify({ ...base, zones: Array.from({ length: MAX_ZONES + 1 }, (_, i) => ({ ...base.zones[0], id: `0f1e2d3c-0000-4000-8000-${String(i).padStart(12, '0')}` })) }),
      withZone({ id: HOME.id.toUpperCase() }),
      withZone({ id: 'home' }),
      withZone({ name: 'x'.repeat(MAX_NAME + 1) }),
      withZone({ name: 7 }),
      withZone({ lat: 91 }),
      withZone({ lng: -180.5 }),
      withZone({ lat: '52.52' }),
      withZone({ radius_m: 199 }),
      withZone({ radius_m: 5001 }),
      withZone({ radius_m: 500.5 }),
      JSON.stringify({ ...base, zones: [base.zones[0], base.zones[0]] }),
      JSON.stringify({ ...base, zones: ['zone'] }),
    ];
    for (const json of unreadable) expect(decodeZoneList(json), json.slice(0, 80)).toBeNull();
  });

  it('a name is counted as Android counts it, in UTF-16 units', () => {
    // 30 flags are 30 characters to the eye and 120 units: Android refuses the list, so the web may not write it.
    const flags = '🇩🇪'.repeat(30);
    expect(isValidZoneList([{ ...HOME, name: flags }])).toBe(false);
    expect(isValidZoneList([{ ...HOME, name: 'x'.repeat(MAX_NAME) }])).toBe(true);
  });

  it('edits: a zone replaces the one of its id, or goes at the end; a delete takes its id out', () => {
    const moved = { ...HOME, lat: 52.521 };
    expect(upsertZone([HOME, OFFICE], moved)).toEqual([moved, OFFICE]);
    expect(upsertZone([HOME], OFFICE)).toEqual([HOME, OFFICE]);
    expect(deleteZone([HOME, OFFICE], HOME.id)).toEqual([OFFICE]);
    expect(deleteZone([OFFICE], HOME.id)).toEqual([OFFICE]);
  });

  it('a new zone\'s id is a lowercase UUID, a size stays on the step and in range, a coordinate keeps 7 decimals', () => {
    expect(newZoneId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(zoneRadius(520)).toBe(500);
    expect(zoneRadius(530)).toBe(550);
    expect(zoneRadius(10)).toBe(200);
    expect(zoneRadius(99999)).toBe(5000);
    expect(zoneCoordinate(52.123456789)).toBe(52.1234568);
  });

  it('a longitude from a map panned past the 180th meridian is brought back', () => {
    expect([13.4, 190, -190, 540, -180, 180].map(wrapLongitude)).toEqual([13.4, -170, 170, -180, -180, 180]);
  });

  it('the editor\'s map shows the whole circle: 60% of the view\'s shorter side', () => {
    for (const [lat, radius] of [[37.65, 200], [37.65, 750], [52.52, 5000], [-33.9, 1250]]) {
      const zoom = zoneZoom(lat, radius, 260);
      expect(zonePixelRadius(lat, radius, zoom)).toBeCloseTo(0.3 * 260, 6);
    }
    // One zoom level closer doubles it.
    expect(zonePixelRadius(37.65, 500, 15) / zonePixelRadius(37.65, 500, 14)).toBeCloseTo(2, 9);
  });

  it('a size reads in metres, then in kilometres to the 50 m step', () => {
    expect([200, 950, 1000, 1250, 1500, 5000].map(zoneSizeText)).toEqual(['200 m', '950 m', '1 km', '1.25 km', '1.5 km', '5 km']);
  });

  it('the ring drawn on the map is the zone\'s edge', () => {
    const ring = zoneRing(HOME.lat, HOME.lng, HOME.radiusM);
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    for (const [lng, lat] of ring) expect(Math.abs(distanceM(HOME.lat, HOME.lng, lat, lng) - HOME.radiusM)).toBeLessThan(0.01);
  });
});
