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

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * History and replay rules in the locations store: a history row (opened
 * under a key version this browser doesn't seal under) is never live, never a
 * "last seen", never alert input and never the guard's high-water; a fix
 * timed beyond the clock skew isn't taken, and a high-water beyond it is read
 * as none; the guard is keyed by canonical ids; a row naming this account is
 * never a member location nor alert input.
 *
 * The crypto is a stand-in: a field's `nonce` names the version that opens it
 * (`v2`), its `ciphertext` carries the plaintext; this browser seals under v2.
 */

const { apiGetMock, evaluator, sealing } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  sealing: { version: 2 },
  evaluator: {
    evaluateLocation: vi.fn(),
    evaluateSelfLocation: vi.fn(),
  },
}));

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
  isCurrentKeyVersion: (_c: string, v: number) => v === sealing.version,
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
}));

vi.mock('./placeAlertEvaluator', () => ({
  evaluateLocation: evaluator.evaluateLocation,
  evaluateSelfLocation: evaluator.evaluateSelfLocation,
  clearPlaceAlertState: () => {},
  signedInUserId: () => 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
}));

import { locationsStore } from './locations';

const ME = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const A = 'cccccccc-3333-4333-8333-cccccccccccc';
const CIRCLE = 'dddddddd-4444-4444-8444-dddddddddddd';
const MINUTE = 60_000;

const locOf = (userId: string, lat: number, tsMs: number, v = 2) => ({
  user_id: userId,
  encrypted_payload: { nonce: `v${v}`, ciphertext: JSON.stringify({ lat, lng: lat, timestamp: tsMs }) },
});
const pushLatest = (circleId: string, ...locs: ReturnType<typeof locOf>[]) => {
  apiGetMock.mockResolvedValueOnce({ success: true, data: { locations: locs } });
  return locationsStore.fetchLatestLocations(circleId);
};
const shown = (userId: string) => {
  const l = locationsStore.memberLocations().get(userId);
  return l ? { lat: l.lat, ts: l.timestamp.getTime() } : undefined;
};
const point = (tsMs: number) => ({ lat: 1, lng: 1, timestampMs: tsMs });

beforeEach(() => {
  sealing.version = 2;
  apiGetMock.mockReset();
  vi.clearAllMocks();
  locationsStore.clearLocations();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('location rows in the locations store', () => {
  it('a HISTORY row doesn\'t move the marker, isn\'t alert input and doesn\'t advance the guard; the point before stays', async () => {
    await pushLatest(CIRCLE, locOf(A, 10, 1000));
    expect(shown(A)).toEqual({ lat: 10, ts: 1000 });
    expect(evaluator.evaluateLocation).toHaveBeenCalledTimes(1);

    await pushLatest(CIRCLE, locOf(A, 99, 2000, 1)); // opened only under v1: history
    expect(shown(A), 'the point accepted before stays').toEqual({ lat: 10, ts: 1000 });
    expect(evaluator.evaluateLocation).toHaveBeenCalledTimes(1);

    // The history row didn't advance the high-water to 2000.
    await pushLatest(CIRCLE, locOf(A, 15, 1500));
    expect(shown(A)).toEqual({ lat: 15, ts: 1500 });
    expect(evaluator.evaluateLocation).toHaveBeenCalledTimes(2);
  });

  it('a fix timed beyond the clock skew isn\'t taken, and holds nothing back: a later genuine one is', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const now = Date.now();
    await pushLatest(CIRCLE, locOf(A, 50, now + 11 * MINUTE));
    expect(shown(A)).toBeUndefined();
    expect(evaluator.evaluateLocation).not.toHaveBeenCalled();
    expect(warn.mock.calls.some(([l]) => String(l).includes('1 fix(es) timed beyond the clock skew'))).toBe(true);
    await pushLatest(CIRCLE, locOf(A, 20, now));
    expect(shown(A)).toEqual({ lat: 20, ts: now });
    expect(locationsStore.acceptMemberLocation(CIRCLE, A, now + 11 * MINUTE, point(now + 11 * MINUTE))).toBe(false);
    warn.mockRestore();
  });

  it('a high-water beyond the clock skew is READ as none (one kept from before the bound)', () => {
    vi.useFakeTimers();
    const t0 = Date.UTC(2026, 8, 30, 3, 0, 0);
    vi.setSystemTime(t0);
    expect(locationsStore.acceptMemberLocation(CIRCLE, A, t0 + 5 * MINUTE, point(t0 + 5 * MINUTE))).toBe(true);
    // The clock goes back: that high-water is now beyond now + the skew.
    vi.setSystemTime(t0 - 6 * MINUTE);
    expect(locationsStore.acceptMemberLocation(CIRCLE, A, t0 - 6 * MINUTE + 1000, point(t0 - 6 * MINUTE + 1000))).toBe(true);
  });

  it('a re-spelled member id doesn\'t restart the guard, nor lose the carried point', async () => {
    await pushLatest(CIRCLE, locOf(A, 10, 2000));
    await pushLatest(CIRCLE, locOf(A.toUpperCase(), 99, 1500));
    expect(shown(A), 'the replay under another spelling is dropped').toEqual({ lat: 10, ts: 2000 });
    expect(locationsStore.acceptMemberLocation(CIRCLE, A.toUpperCase(), 1500, point(1500))).toBe(false);
    expect(locationsStore.acceptMemberLocation(CIRCLE.toUpperCase(), A, 1500, point(1500))).toBe(false);
    expect(locationsStore.lastAcceptedLocation(CIRCLE, A.replace(/-/g, ''))).toBeDefined();
  });

  it('a row naming ME is never a member location nor alert input, and the guard refuses me outright', async () => {
    await pushLatest(CIRCLE, locOf(ME, 10, 1000), locOf(ME.toUpperCase(), 11, 1100));
    expect(locationsStore.memberLocations().size).toBe(0);
    expect(evaluator.evaluateLocation).not.toHaveBeenCalled();
    expect(locationsStore.acceptMemberLocation(CIRCLE, ME, 1000, point(1000))).toBe(false);
    expect(locationsStore.acceptMemberLocation(CIRCLE, ME.toUpperCase(), 1000, point(1000))).toBe(false);
    expect(evaluator.evaluateLocation).not.toHaveBeenCalled();
  });

  it('the personal feed: only a row under the personal key in use becomes "Your Location" and self alert input', async () => {
    apiGetMock.mockResolvedValueOnce({ success: true, data: { locations: [locOf(ME, 40, 3000, 1)] } });
    expect(await locationsStore.fetchPersonalLocation()).toBeNull();
    expect(locationsStore.personalLocation()).toBeNull();
    expect(evaluator.evaluateSelfLocation).not.toHaveBeenCalled();
    apiGetMock.mockResolvedValueOnce({ success: true, data: { locations: [locOf(ME, 41, 4000)] } });
    expect(await locationsStore.fetchPersonalLocation()).toMatchObject({ lat: 41, lng: 41 });
    expect(evaluator.evaluateSelfLocation).toHaveBeenCalledTimes(1);
  });
});
