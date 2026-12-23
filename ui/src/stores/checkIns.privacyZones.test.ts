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

// Privacy zones on the web's one location write, a check-in's position: inside
// one of the account's zones a circle gets the zone's center, with the zone's
// size as the accuracy, as both phones send it; the circle's bubble applies on
// top. While the zones aren't known in this tab no position goes, and the
// check-in itself still does. No screen passes a position today; this keeps
// the path safe for the one that will.

const { apiGetMock, apiPostMock, awaitCircleKeyMock, fetchSettingsMock, CIRCLE_ID, USER_ID, DEVICE_ID } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  awaitCircleKeyMock: vi.fn(),
  fetchSettingsMock: vi.fn(),
  CIRCLE_ID: '33333333-3333-3333-3333-333333333333',
  USER_ID: '11111111-1111-1111-1111-111111111111',
  DEVICE_ID: '22222222-2222-2222-2222-222222222222',
}));

const blob = (label: string) => ({ nonce: `${label}-nonce`, ciphertext: `${label}-ct` });

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: apiPostMock,
  apiPut: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
}));

/** Every location handed to encryptLocationV2, with the key it was sealed for. */
const sealedLocations: { keyId: string; location: Record<string, unknown> }[] = [];

// The zones list "opens" to its own ciphertext.
vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
  hasSelfKey: () => true,
  hasCircleKeyInUse: () => true,
  hasCircleKey: () => true,
  encryptDataV2: (_keyId: string, _data: string, ctx: string) => blob(ctx),
  encryptLocationV2: (keyId: string, location: Record<string, unknown>, ctx: string) => {
    sealedLocations.push({ keyId, location });
    return blob(ctx);
  },
  decryptDataV2: (_keyId: string, sealed: { ciphertext: string }) => sealed.ciphertext,
  decryptDataV2Opened: (_keyId: string, sealed: { ciphertext: string }) => ({ text: sealed.ciphertext, keyVersion: 1 }),
  isCurrentKeyVersion: (_keyId: string, version: number) => version === 1,
  deriveUserPseudonym: () => 'a'.repeat(32),
}));

vi.mock('../lib/circleKeyHeal', () => ({
  ensureCircleKey: awaitCircleKeyMock,
  awaitCircleKey: awaitCircleKeyMock,
  notOpenHere: () => '',
}));

vi.mock('./privacy', () => ({
  privacyStore: { fetchSettings: fetchSettingsMock, getSettings: () => null, isPaused: () => false },
}));

import { checkInsStore } from './checkIns';
import { privacyZonesStore } from './privacyZones';

const HOME = { id: '0f1e2d3c-0000-4000-8000-000000000001', name: 'Home', lat: 52.52, lng: 13.405, radius_m: 500 };
const IN_HOME = { lat: 52.5212, lng: 13.4061 };
const AWAY = { lat: 48.1, lng: 11.5 };

const zonesServed = (zones: unknown[]) => {
  apiGetMock.mockImplementation(async (url: string) =>
    url === '/api/v1/users/me/privacy-zones'
      ? { success: true, data: { revision: 1, nonce: 'n', ciphertext: JSON.stringify({ format: 1, revision: 1, zones }) } }
      : { success: false, error: 'unexpected' });
};
const exact = { sharingMode: 'exact', shareRealtime: true, bubbleEnabled: false, approximateRadiusMiles: 1 };
const send = (location: { lat: number; lng: number }) =>
  checkInsStore.createCheckIn({ circleId: CIRCLE_ID, deviceId: DEVICE_ID, userId: USER_ID, checkInType: 'safe_arrival', location });
/** A personal check-in: no circle. */
const sendPersonal = (location: { lat: number; lng: number }) =>
  checkInsStore.createCheckIn({ deviceId: DEVICE_ID, userId: USER_ID, checkInType: 'safe_arrival', location });
const posted = () => apiPostMock.mock.calls.at(-1)?.[1] as Record<string, unknown> | undefined;

describe('a check-in position and the privacy zones', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    privacyZonesStore.reset();
    sealedLocations.length = 0;
    awaitCircleKeyMock.mockResolvedValue(true);
    fetchSettingsMock.mockResolvedValue(exact);
    apiPostMock.mockResolvedValue({ success: true, data: {} });
  });

  it('inside a zone: the circle gets its center, with its size as the accuracy', async () => {
    zonesServed([HOME]);
    await send(IN_HOME);
    expect(sealedLocations).toHaveLength(1);
    expect(sealedLocations[0].location).toMatchObject({ latitude: HOME.lat, longitude: HOME.lng, accuracy: 500 });
  });

  it('outside every zone: the position itself', async () => {
    zonesServed([HOME]);
    await send(AWAY);
    expect(sealedLocations[0].location).toMatchObject({ latitude: AWAY.lat, longitude: AWAY.lng, accuracy: null });
  });

  it('zones not known in this tab: the check-in goes, with NO position', async () => {
    apiGetMock.mockResolvedValue({ success: false, error: 'offline' });
    await send(IN_HOME);
    expect(apiPostMock).toHaveBeenCalledTimes(1);
    expect(sealedLocations).toEqual([]);
    expect(posted()?.encrypted_location ?? null).toBeNull();
  });

  it('a list that doesn\'t open is not "no zones": no position either', async () => {
    apiGetMock.mockResolvedValue({ success: true, data: { revision: 1, nonce: 'n', ciphertext: 'not a list' } });
    await send(IN_HOME);
    expect(sealedLocations).toEqual([]);
  });

  it('an approximate circle blurs the zone\'s center, never the position', async () => {
    zonesServed([HOME]);
    fetchSettingsMock.mockResolvedValue({ ...exact, sharingMode: 'approximate', bubbleEnabled: true, approximateRadiusMiles: 5 });
    await send(IN_HOME);
    const p = sealedLocations[0].location;
    const radius = 5 * 1609.344;
    const cellLat = radius / 111320;
    expect(p.latitude).toBeCloseTo(Math.round(HOME.lat / cellLat) * cellLat, 9);
    expect(p.accuracy).toBe(500);
  });

  it('a personal check-in is the person\'s own: exact, and the zones are not asked', async () => {
    zonesServed([HOME]);
    await sendPersonal(IN_HOME);
    expect(apiGetMock.mock.calls.map((c) => c[0])).not.toContain('/api/v1/users/me/privacy-zones');
    expect(sealedLocations[0]).toMatchObject({ keyId: '00000000-0000-0000-0000-000000000000', location: { latitude: IN_HOME.lat, longitude: IN_HOME.lng } });
  });
});
