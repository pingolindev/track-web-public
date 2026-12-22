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

// `user_pseudonym` on the check-in wire.
//
// `POST /api/v1/check-ins` declares `user_pseudonym` as a bare `String` with no
// serde default, so a check-in without it is rejected with `422 missing field
// user_pseudonym`. The matching read is quieter: `GET /api/v1/check-ins`
// without the parameter answers `200 []` rather than an error, so the feed
// would show "no check-ins yet".
//
// These tests pin two things:
//
//  1. The field is present on the POST and on the GET query string.
//  2. Its domain follows the key the payload is sealed under: the per-circle
//     key for a circle check-in, the self key for a personal one. The server
//     authorizes a circle check-in against `circle_member_pseudonyms` and the
//     personal feed against `user_self_keys`; crossing the two 403s.

const {
  apiGetMock,
  apiPostMock,
  ensureCircleKeyMock,
  deriveUserPseudonymMock,
  SELF_CIRCLE_ID,
  USER_ID,
  DEVICE_ID,
  CIRCLE_ID,
  CIRCLE_PSEUDONYM,
  SELF_PSEUDONYM,
} = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  ensureCircleKeyMock: vi.fn(),
  deriveUserPseudonymMock: vi.fn(),
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
  USER_ID: '11111111-1111-1111-1111-111111111111',
  DEVICE_ID: '22222222-2222-2222-2222-222222222222',
  CIRCLE_ID: '33333333-3333-3333-3333-333333333333',
  CIRCLE_PSEUDONYM: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  SELF_PSEUDONYM: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
}));

const blob = (label: string) => ({ nonce: `${label}-nonce`, ciphertext: `${label}-ct` });

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: apiPostMock,
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
}));

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  SELF_CIRCLE_ID,
  hasCircleKeyInUse: () => true,
  hasCircleKey: () => true,
  encryptDataV2: (_keyId: string, _data: string, ctx: string) => blob(ctx),
  decryptDataV2: () => '{}',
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
    getSettings: () => ({ sharingMode: 'exact', shareRealtime: true, bubbleEnabled: false, approximateRadiusMiles: 1 }),
    isPaused: () => false,
  },
}));

import { checkInsStore } from './checkIns';

/** The server's response shape; decryption is mocked, only routing matters here. */
const serverCheckIn = (circleId: string | null) => ({
  id: '44444444-4444-4444-4444-444444444444',
  circle_id: circleId,
  place_id: null,
  encrypted_location: null,
  encrypted_message: null,
  check_in_type: 'safe_arrival',
  encrypted_user_id: blob('user_id'),
  encrypted_device_id: blob('device_id'),
  day_bucket: 20_000,
  encrypted_timestamp: blob('timestamp'),
});

describe('check-in user_pseudonym', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ensureCircleKeyMock.mockResolvedValue(true);
    deriveUserPseudonymMock.mockImplementation((keyId: string) =>
      keyId === SELF_CIRCLE_ID ? SELF_PSEUDONYM : CIRCLE_PSEUDONYM,
    );
  });

  it('sends user_pseudonym on a circle check-in, derived from the CIRCLE key', async () => {
    apiPostMock.mockResolvedValue({ success: true, data: serverCheckIn(CIRCLE_ID) });

    await checkInsStore.createCheckIn({
      circleId: CIRCLE_ID,
      deviceId: DEVICE_ID,
      userId: USER_ID,
      checkInType: 'safe_arrival',
    });

    expect(apiPostMock).toHaveBeenCalledTimes(1);
    const [path, body] = apiPostMock.mock.calls[0];
    expect(path).toBe('/api/v1/check-ins');
    // Presence: its absence is the 422.
    expect(body).toHaveProperty('user_pseudonym');
    // Domain: the circle key, matching track-android's deriveUserPseudonym(circleId, userId).
    expect(body.user_pseudonym).toBe(CIRCLE_PSEUDONYM);
    expect(deriveUserPseudonymMock).toHaveBeenCalledWith(CIRCLE_ID, USER_ID);
  });

  it('sends user_pseudonym on a personal check-in, derived from the SELF key', async () => {
    apiPostMock.mockResolvedValue({ success: true, data: serverCheckIn(null) });

    await checkInsStore.createCheckIn({
      deviceId: DEVICE_ID,
      userId: USER_ID,
      checkInType: 'safe_arrival',
    });

    const [, body] = apiPostMock.mock.calls[0];
    expect(body.user_pseudonym).toBe(SELF_PSEUDONYM);
    expect(deriveUserPseudonymMock).toHaveBeenCalledWith(SELF_CIRCLE_ID, USER_ID);
  });

  it('refuses to send rather than POST without a pseudonym when derivation fails', async () => {
    deriveUserPseudonymMock.mockReturnValue(null);

    const result = await checkInsStore.createCheckIn({
      deviceId: DEVICE_ID,
      userId: USER_ID,
      checkInType: 'safe_arrival',
    });

    expect(result).toBeNull();
    // A POST here is a guaranteed 422: better to say so than to send it.
    expect(apiPostMock).not.toHaveBeenCalled();
  });

  it('passes user_pseudonym on the personal feed GET', async () => {
    apiGetMock.mockResolvedValue({ success: true, data: [serverCheckIn(null)] });

    await checkInsStore.fetchMyCheckIns(50, USER_ID);

    expect(apiGetMock).toHaveBeenCalledTimes(1);
    const url: string = apiGetMock.mock.calls[0][0];
    // Without this the server returns 200 [] and the feed looks empty.
    expect(url).toContain(`user_pseudonym=${SELF_PSEUDONYM}`);
    // The feed's domain is user_self_keys: a circle pseudonym here is a 403.
    expect(deriveUserPseudonymMock).toHaveBeenCalledWith(SELF_CIRCLE_ID, USER_ID);
  });

  it('does not fetch the personal feed at all without a user id', async () => {
    const result = await checkInsStore.fetchMyCheckIns(50, null);

    expect(result).toEqual([]);
    // Without a user id it could only send the parameterless request
    // that returns an empty list.
    expect(apiGetMock).not.toHaveBeenCalled();
    expect(checkInsStore.error()).toBeTruthy();
  });

  it('reads a circle feed by circle id, with no pseudonym in the query', async () => {
    apiGetMock.mockResolvedValue({ success: true, data: [serverCheckIn(CIRCLE_ID)] });

    await checkInsStore.fetchCircleCheckIns(CIRCLE_ID);

    const url: string = apiGetMock.mock.calls[0][0];
    expect(url).toContain(`/api/v1/circles/${CIRCLE_ID}/check-ins`);
    // That route authorizes on membership; a pseudonym would be meaningless there.
    expect(url).not.toContain('user_pseudonym');
  });
});
