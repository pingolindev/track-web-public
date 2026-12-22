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

import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Approximate locations in the store: each member location carries the area the
 * map draws instead of a pin while they share an approximate location: 1.25 ×
 * the radius the server sends, the largest seen while they stay approximate,
 * forgotten when they stop, whichever point ends up shown for them.
 *
 * The responses are the server's own JSON text (its `LocationResponse` inside
 * an `ApiResponse`), parsed here the way the app's fetch parses it, not objects
 * built from the app's own type. The crypto is a stand-in, as in
 * locations.rowRules.test.ts: a field's `nonce` names the key version that
 * opens it, its `ciphertext` carries the plaintext.
 */

const { apiGetMock } = vi.hoisted(() => ({ apiGetMock: vi.fn() }));

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  hasCircleKeyInUse: () => true,
  hasCircleKey: () => true,
  hasSessionKey: () => true,
  importSessionKey: () => {},
  openLocationPayload: (_c: string, p: { nonce: string; ciphertext: string }) =>
    ({ json: p.ciphertext, keyVersion: Number(p.nonce.slice(1)), senderVerified: false }),
  decryptDataV2Opened: (_c: string, p: { nonce: string; ciphertext: string }) =>
    ({ text: p.ciphertext, keyVersion: Number(p.nonce.slice(1)) }),
  isCurrentKeyVersion: (_c: string, v: number) => v === 2,
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
}));

vi.mock('./placeAlertEvaluator', () => ({
  evaluateLocation: () => {},
  evaluateSelfLocation: () => {},
  clearPlaceAlertState: () => {},
  signedInUserId: () => 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
}));

import { locationsStore } from './locations';
import { snapToSendersGrid } from '../lib/approximateLocation';

const A = 'cccccccc-3333-4333-8333-cccccccccccc';
const B = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';
const CIRCLE = 'dddddddd-4444-4444-8444-dddddddddddd';
const OTHER = 'ffffffff-6666-4666-8666-ffffffffffff';
const MILE = 1609.344;

/** One row as the server writes it; `privacy` is what follows the payload ('' = an older server). */
const row = (userId: string, lat: number, tsMs: number, privacy: string, v = 2) =>
  `{"user_id":"${userId}","encrypted_user_id":null,"encrypted_device_id":null,"day_bucket":20740,` +
  `"encrypted_payload":{"nonce":"v${v}","ciphertext":${JSON.stringify(JSON.stringify({ lat, lng: -122.009, timestamp: tsMs }))},"key_id":"${v}"}` +
  `${privacy}}`;
const approx = (miles?: number) =>
  `,"sharing_mode":"approximate"${miles === undefined ? '' : `,"approximate_radius_miles":${miles}`},"allow_alerts_on_me":true`;
const EXACT = ',"sharing_mode":"exact","allow_alerts_on_me":true';

const latest = (circleId: string, ...rows: string[]) => {
  apiGetMock.mockResolvedValueOnce(JSON.parse(`{"success":true,"data":{"locations":[${rows.join(',')}]}}`));
  return locationsStore.fetchLatestLocations(circleId);
};
/** The area held for a member, in miles of the drawn radius (null: a pin). */
const areaMiles = (userId: string) => {
  const r = locationsStore.memberLocations().get(userId)?.areaRadiusMeters;
  return r == null ? r : Math.round((r / MILE) * 1000) / 1000;
};

beforeEach(() => {
  apiGetMock.mockReset();
  locationsStore.clearLocations();
});

describe('the area a member location carries', () => {
  it('approximate with a radius: an area of 1.25 × it; exact, and a row from an older server: a pin', async () => {
    await latest(CIRCLE, row(A, 37.34, 1000, approx(3)), row(B, 37.35, 1000, EXACT));
    expect(areaMiles(A)).toBe(3.75);
    expect(areaMiles(B)).toBeNull();
    await latest(CIRCLE, row(A, 37.34, 2000, ''), row(B, 37.35, 2000, ''));
    expect(areaMiles(A)).toBeNull();
    expect(areaMiles(B)).toBeNull();
  });

  it('approximate without a radius: the senders\' default of 1 mile', async () => {
    await latest(CIRCLE, row(A, 37.34, 1000, approx()));
    expect(areaMiles(A)).toBe(1.25);
  });

  it('the point is the one that arrived, never moved', async () => {
    await latest(CIRCLE, row(A, 37.3422166, 1000, approx(1)));
    expect(locationsStore.memberLocations().get(A)).toMatchObject({ lat: 37.3422166, lng: -122.009 });
  });

  it('keeps the largest radius seen, so the area keeps its size as the jitter changes', async () => {
    const sizes: (number | null | undefined)[] = [];
    for (const [i, miles] of [5, 4, 6, 5, 4].entries()) {
      await latest(CIRCLE, row(A, 37.34, 1000 + i, approx(miles)));
      sizes.push(areaMiles(A));
    }
    expect(sizes).toEqual([6.25, 6.25, 7.5, 7.5, 7.5]);
  });

  it('forgets it when they stop being approximate; a later approximate row starts again', async () => {
    await latest(CIRCLE, row(A, 37.34, 1000, approx(6)));
    await latest(CIRCLE, row(A, 37.34, 2000, EXACT));
    expect(areaMiles(A)).toBeNull();
    await latest(CIRCLE, row(A, 37.34, 3000, approx(2)));
    expect(areaMiles(A)).toBe(2.5);
  });

  it('a point carried forward (a replay, or a history row) still takes this row\'s word on how to show them', async () => {
    // 37.3422166: what a 1-mile phone sends, so it is shown as it came.
    await latest(CIRCLE, row(A, 37.3422166, 2000, EXACT));
    // The same envelope again, now that they are approximate: the guard drops
    // it and the point before is carried, as an area.
    await latest(CIRCLE, row(A, 37.3422166, 2000, approx(2)));
    expect(locationsStore.memberLocations().get(A)).toMatchObject({ lat: 37.3422166, timestamp: new Date(2000) });
    expect(areaMiles(A)).toBe(2.5);
    // Opened only under an older key version: history, the point before stays.
    await latest(CIRCLE, row(A, 99, 3000, approx(3), 1));
    expect(locationsStore.memberLocations().get(A)).toMatchObject({ lat: 37.3422166 });
    expect(areaMiles(A)).toBe(3.75);
  });

  it('per circle: approximate in one circle, a pin in another', async () => {
    await latest(CIRCLE, row(A, 37.34, 1000, approx(10)));
    expect(areaMiles(A)).toBe(12.5);
    await latest(OTHER, row(A, 37.34, 1000, EXACT));
    expect(areaMiles(A)).toBeNull();
    await latest(CIRCLE, row(A, 37.34, 2000, approx(8)));
    expect(areaMiles(A), 'the other circle\'s exact row forgot nothing here').toBe(12.5);
  });

  it('the map\'s own refresh (fetchMembers) shares the same memory, keyed canonically', () => {
    expect(locationsStore.approximateArea(CIRCLE, A, { approximate: true, radiusMiles: 4 })! / MILE).toBe(5);
    expect(locationsStore.approximateArea(CIRCLE.toUpperCase(), A.toUpperCase(), { approximate: true, radiusMiles: 3 })! / MILE).toBe(5);
    expect(locationsStore.approximateArea(CIRCLE, A, { approximate: false })).toBeNull();
  });

  it('a sign-out forgets who was approximate, and how widely', async () => {
    await latest(CIRCLE, row(A, 37.34, 1000, approx(10)));
    locationsStore.clearLocations();
    await latest(CIRCLE, row(A, 37.34, 2000, approx(1)));
    expect(areaMiles(A)).toBe(1.25);
  });
});

/**
 * The point at the area's centre is never one no phone snapped.
 * 37.3353,-122.009 is a precise point; a 1-mile
 * phone sends 37.3422166,-122.004673 for it.
 */
describe('AMENDMENT 1: the point the store holds for an approximate member', () => {
  const PRECISE = 37.3353;
  const shownLat = (userId: string) => locationsStore.memberLocations().get(userId)?.lat;

  it('a precise fix labelled approximate (a page that never saw them exact) is held snapped, never as it came', async () => {
    await latest(CIRCLE, row(A, PRECISE, 1000, approx(1)));
    expect(shownLat(A)).not.toBe(PRECISE);
    expect(shownLat(A)).toBeCloseTo(snapToSendersGrid(PRECISE, -122.009, 1).lat, 9);
  });

  it('the switch: their last exact fix, labelled approximate on the next response, is snapped, and stays put', async () => {
    await latest(CIRCLE, row(A, PRECISE, 1000, EXACT));
    expect(shownLat(A), 'exact: as it came').toBe(PRECISE);
    // The same envelope (the guard drops it and carries the point shown), now approximate.
    await latest(CIRCLE, row(A, PRECISE, 1000, approx(2)));
    const snapped = snapToSendersGrid(PRECISE, -122.009, 2);
    expect(locationsStore.memberLocations().get(A)).toMatchObject({ lat: snapped.lat, lng: snapped.lng, timestamp: new Date(1000) });
    // Another response, another radius: the point held for that fix doesn't move.
    await latest(CIRCLE, row(A, PRECISE, 1000, approx(3)));
    expect(locationsStore.memberLocations().get(A)).toMatchObject({ lat: snapped.lat, lng: snapped.lng });
  });

  it('a point a phone snapped is shown exactly as it came', async () => {
    await latest(CIRCLE, row(A, 37.3422166, 1000, approx(1)));
    expect(shownLat(A)).toBe(37.3422166);
  });

  it('the map\'s own refresh, carrying the guard\'s memory of the fix as it came, gets the same snapped point', async () => {
    await latest(CIRCLE, row(A, PRECISE, 1000, approx(2)));
    const shown = locationsStore.memberLocations().get(A)!;
    // fetchMembers decodes the same envelope, its guard drops it, and it carries
    // lastAcceptedLocation (the point as it came) under its own response's radius.
    const raw = locationsStore.lastAcceptedLocation(CIRCLE, A)!;
    expect(raw.lat).toBe(PRECISE);
    expect(locationsStore.approximatePoint(CIRCLE, A, { lat: raw.lat, lng: raw.lng, timestampMs: raw.timestampMs }, { approximate: true, radiusMiles: 3 }))
      .toEqual({ lat: shown.lat, lng: shown.lng });
  });
});
