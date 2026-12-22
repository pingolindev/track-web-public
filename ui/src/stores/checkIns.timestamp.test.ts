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

// The check-in timestamp, in both directions.
//
// Both phones seal epoch millis as a decimal string (CheckInRepository.kt,
// CheckInManager.swift). A web app that sealed `toISOString()` would write rows
// that open on every platform and are then misread: nothing errors, and a wrong
// date or an Invalid Date is shown.
//
// So these tests pin both sides:
//   1. What this app writes is the phone format.
//   2. What it reads still accepts the ISO rows older versions of it wrote,
//      which are in users' accounts.

const {
  apiGetMock,
  apiPostMock,
  ensureCircleKeyMock,
  deriveUserPseudonymMock,
  SELF_CIRCLE_ID,
  USER_ID,
  DEVICE_ID,
  CIRCLE_ID,
} = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  ensureCircleKeyMock: vi.fn(),
  deriveUserPseudonymMock: vi.fn(),
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
  USER_ID: '11111111-1111-1111-1111-111111111111',
  DEVICE_ID: '22222222-2222-2222-2222-222222222222',
  CIRCLE_ID: '33333333-3333-3333-3333-333333333333',
}));

const blob = (label: string) => ({ nonce: `${label}-nonce`, ciphertext: `${label}-ct` });

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: apiPostMock,
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
}));

/** Every plaintext handed to encryptDataV2, keyed by field tag. */
const sealed = new Map<string, string>();
/** Every location handed to encryptLocationV2, keyed by field tag. */
const sealedLocations = new Map<string, Record<string, unknown>>();
let timestampPlaintext = '1787458765476';

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  SELF_CIRCLE_ID,
  hasCircleKeyInUse: () => true,
  hasCircleKey: () => true,
  encryptDataV2: (_keyId: string, data: string, ctx: string) => {
    sealed.set(ctx, data);
    return blob(ctx);
  },
  encryptLocationV2: (_keyId: string, location: Record<string, unknown>, ctx: string) => {
    sealedLocations.set(ctx, location);
    return blob(ctx);
  },
  decryptDataV2: (_keyId: string, _blob: unknown, ctx: string) => {
    if (ctx === 'timestamp') return timestampPlaintext;
    if (ctx === 'location') return JSON.stringify({ latitude: 1, longitude: 2 });
    return 'decrypted';
  },
  deriveUserPseudonym: deriveUserPseudonymMock,
}));

vi.mock('../lib/circleKeyHeal', () => ({
  ensureCircleKey: ensureCircleKeyMock,
  awaitCircleKey: ensureCircleKeyMock,
  notOpenHere: () => "This circle isn't open in this browser yet. Try again once it opens.",
}));

vi.mock('./privacy', () => ({
  privacyStore: {
    // The posture read answers (a read that fails gives no fix).
    fetchSettings: vi.fn(async () => ({ sharingMode: 'exact', shareRealtime: true, bubbleEnabled: false, approximateRadiusMiles: 1 })),
    getSettings: () => ({
      sharingMode: 'exact',
      shareRealtime: true,
      bubbleEnabled: false,
      approximateRadiusMiles: 1,
    }),
    isPaused: () => false,
  },
}));

// The account's privacy zones are known here and hold none: the position goes as
// given (checkIns.privacyZones.test.ts has the zones).
vi.mock('./privacyZones', () => ({
  privacyZonesStore: {
    pointForCircle: async (lat: number, lng: number) => ({ lat, lng, accuracyM: null }),
  },
}));

import { checkInsStore } from './checkIns';
import { encodeLocation, decodeLocation } from '../lib/locationCodec';

const serverCheckIn = () => ({
  id: '44444444-4444-4444-4444-444444444444',
  circle_id: CIRCLE_ID,
  place_id: null,
  encrypted_location: null,
  encrypted_message: null,
  check_in_type: 'safe_arrival',
  encrypted_user_id: blob('user_id'),
  encrypted_device_id: blob('device_id'),
  day_bucket: 20_688,
  encrypted_timestamp: blob('timestamp'),
});

describe('check-in timestamp format', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sealed.clear();
    timestampPlaintext = '1787458765476';
    ensureCircleKeyMock.mockResolvedValue(true);
    deriveUserPseudonymMock.mockReturnValue('a'.repeat(32));
    apiPostMock.mockResolvedValue({ success: true, data: serverCheckIn() });
  });

  /** Write: what a phone will read back. */
  it('seals the timestamp as epoch millis, the way both phones do', async () => {
    await checkInsStore.createCheckIn({
      circleId: CIRCLE_ID,
      deviceId: DEVICE_ID,
      userId: USER_ID,
      checkInType: 'safe_arrival',
    });

    const plaintext = sealed.get('timestamp');
    expect(plaintext).toBeDefined();
    // Digits only. An ISO-8601 string here is what a phone reads as a wrong time.
    expect(plaintext).toMatch(/^\d+$/);
    // And it is a real, recent instant, not "0" or a year number.
    const ms = Number(plaintext);
    expect(Math.abs(ms - Date.now())).toBeLessThan(60_000);
  });

  /**
   * Write: the location envelope is the SDK's `Location` record, whose
   * `timestamp` is an `i64` (mobile-sdk types.rs), epoch millis as a number. An
   * ISO string there is a type error for the phone that reads it.
   *
   * The plaintext is the packed binary form (lib/locationCodec.ts), so this
   * runs the value through the real encoder and decoder: it pins both that the
   * store hands over a number and that the number survives the wire format the
   * phones will read.
   */
  it('puts a NUMBER in the SDK location envelope, not a date string', async () => {
    await checkInsStore.createCheckIn({
      circleId: CIRCLE_ID,
      deviceId: DEVICE_ID,
      userId: USER_ID,
      checkInType: 'safe_arrival',
      location: { lat: 51.5, lng: -0.1 },
    });

    const envelope = sealedLocations.get('location')!;
    expect(envelope).toBeDefined();
    expect(typeof envelope.timestamp).toBe('number');
    expect(Math.abs((envelope.timestamp as number) - Date.now())).toBeLessThan(60_000);

    // Through the real packed codec, which is what reaches the cipher.
    const decoded = decodeLocation(encodeLocation(envelope as never));
    expect(typeof decoded.timestamp).toBe('number');
    expect(Math.abs(decoded.timestamp - Date.now())).toBeLessThan(60_000);
    expect(decoded.latitude).toBeCloseTo(51.5, 6);
    expect(decoded.longitude).toBeCloseTo(-0.1, 6);
  });

  /** Read: the phone format, which `new Date(str)` turns into Invalid Date. */
  it('reads a phone-written epoch-millis timestamp', async () => {
    apiGetMock.mockResolvedValue({ success: true, data: [serverCheckIn()] });
    const [checkIn] = await checkInsStore.fetchCircleCheckIns(CIRCLE_ID);
    expect(checkIn.timestamp).not.toBeNull();
    expect(checkIn.timestamp!.getTime()).toBe(1787458765476);
  });

  /** Read: the rows this app itself wrote, which must not stop opening. */
  it('still reads the ISO timestamps this app used to write', async () => {
    timestampPlaintext = '2026-08-22T14:19:25.476Z';
    apiGetMock.mockResolvedValue({ success: true, data: [serverCheckIn()] });
    const [checkIn] = await checkInsStore.fetchCircleCheckIns(CIRCLE_ID);
    expect(checkIn.timestamp!.getTime()).toBe(Date.parse('2026-08-22T14:19:25.476Z'));
  });

  it('yields null rather than an Invalid Date when the plaintext is unusable', async () => {
    timestampPlaintext = 'not a timestamp';
    apiGetMock.mockResolvedValue({ success: true, data: [serverCheckIn()] });
    const [checkIn] = await checkInsStore.fetchCircleCheckIns(CIRCLE_ID);
    expect(checkIn.timestamp).toBeNull();
  });
});
