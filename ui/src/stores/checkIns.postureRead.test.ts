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

// A check-in with a position reads the circle's privacy posture first (paused:
// no position; approximate: coarsened before sealing). When that read fails, the
// store's defaults (exact, sharing) must not stand in for it, or the check-in
// would seal an exact point for a circle that may be approximate or paused. The
// server drops positions only while paused; it can't coarsen what it can't read.
// A posture that can't be read gives no position, as a paused one does: the
// check-in itself still goes.

const { apiPostMock, ensureCircleKeyMock, deriveUserPseudonymMock, fetchSettingsMock, CIRCLE_ID, USER_ID, DEVICE_ID } = vi.hoisted(() => ({
  apiPostMock: vi.fn(),
  ensureCircleKeyMock: vi.fn(),
  deriveUserPseudonymMock: vi.fn(),
  fetchSettingsMock: vi.fn(),
  CIRCLE_ID: '33333333-3333-3333-3333-333333333333',
  USER_ID: '11111111-1111-1111-1111-111111111111',
  DEVICE_ID: '22222222-2222-2222-2222-222222222222',
}));

const blob = (label: string) => ({ nonce: `${label}-nonce`, ciphertext: `${label}-ct` });

vi.mock('../lib/apiClient', () => ({
  apiGet: vi.fn(),
  apiPost: apiPostMock,
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
}));

/** Every location handed to encryptLocationV2. */
const sealedLocations: Record<string, unknown>[] = [];

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
  hasCircleKeyInUse: () => true,
  hasCircleKey: () => true,
  encryptDataV2: (_keyId: string, _data: string, ctx: string) => blob(ctx),
  encryptLocationV2: (_keyId: string, location: Record<string, unknown>, ctx: string) => {
    sealedLocations.push(location);
    return blob(ctx);
  },
  decryptDataV2: () => 'decrypted',
  deriveUserPseudonym: deriveUserPseudonymMock,
}));

vi.mock('../lib/circleKeyHeal', () => ({
  ensureCircleKey: ensureCircleKeyMock,
  awaitCircleKey: ensureCircleKeyMock,
  notOpenHere: () => "This circle isn't open in this browser yet.",
}));

vi.mock('./privacy', () => ({
  privacyStore: {
    fetchSettings: fetchSettingsMock,
    // What the store answers for a circle it hasn't read: the defaults. The
    // check-in must not consult it.
    getSettings: () => ({ sharingMode: 'exact', shareRealtime: true, bubbleEnabled: false, approximateRadiusMiles: 1 }),
    isPaused: () => false,
  },
}));

// The account's privacy zones are known here and hold none: these cases are about
// the posture (checkIns.privacyZones.test.ts has the zones).
vi.mock('./privacyZones', () => ({
  privacyZonesStore: {
    pointForCircle: async (lat: number, lng: number) => ({ lat, lng, accuracyM: null }),
  },
}));

import { checkInsStore } from './checkIns';

const APPLE_PARK = { lat: 37.3349, lng: -122.009 };
const posture = (over: Record<string, unknown> = {}) => ({
  sharingMode: 'exact', shareRealtime: true, bubbleEnabled: false, approximateRadiusMiles: 1, ...over,
});
const send = () => checkInsStore.createCheckIn({
  circleId: CIRCLE_ID,
  deviceId: DEVICE_ID,
  userId: USER_ID,
  checkInType: 'safe_arrival',
  location: APPLE_PARK,
});
const posted = () => apiPostMock.mock.calls.at(-1)?.[1] as Record<string, unknown> | undefined;

describe('a check-in reads the circle\'s posture, and fails closed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sealedLocations.length = 0;
    ensureCircleKeyMock.mockResolvedValue(true);
    deriveUserPseudonymMock.mockReturnValue('a'.repeat(32));
    apiPostMock.mockResolvedValue({ success: true, data: {} });
  });

  it('a posture that can\'t be read: the check-in goes, with NO position', async () => {
    fetchSettingsMock.mockResolvedValue(null);

    await send();

    expect(fetchSettingsMock).toHaveBeenCalledWith(CIRCLE_ID);
    expect(apiPostMock).toHaveBeenCalledTimes(1);
    expect(sealedLocations).toEqual([]);
    expect(posted()?.encrypted_location ?? null).toBeNull();
  });

  it('control: a posture read as exact sends the exact point', async () => {
    fetchSettingsMock.mockResolvedValue(posture());

    await send();

    expect(sealedLocations).toHaveLength(1);
    expect(sealedLocations[0].latitude).toBe(APPLE_PARK.lat);
    expect(sealedLocations[0].longitude).toBe(APPLE_PARK.lng);
  });

  it('a posture read as approximate is coarsened, never exact', async () => {
    fetchSettingsMock.mockResolvedValue(posture({ sharingMode: 'approximate', bubbleEnabled: true, approximateRadiusMiles: 5 }));

    await send();

    expect(sealedLocations).toHaveLength(1);
    const p = sealedLocations[0];
    expect(p.latitude === APPLE_PARK.lat && p.longitude === APPLE_PARK.lng).toBe(false);
  });

  it('a posture read as paused, or real-time off, sends no position', async () => {
    fetchSettingsMock.mockResolvedValue(posture({ sharingMode: 'paused' }));
    await send();
    fetchSettingsMock.mockResolvedValue(posture({ shareRealtime: false }));
    await send();

    expect(apiPostMock).toHaveBeenCalledTimes(2);
    expect(sealedLocations).toEqual([]);
  });
});
