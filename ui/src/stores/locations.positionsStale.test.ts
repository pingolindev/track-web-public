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

import { describe, it, expect, vi } from 'vitest';
import { join } from 'path';

// When the positions read fails (offline, a 5xx, the 403 a circle answers
// while it waits for a member's app to finish updating it), markers and
// "last seen" just age, which reads as "they stopped sharing". So the store
// notes the circle whose last read failed, until a read of it works again,
// and the member list says so. The mocks are
// locations.replayGuard.test.ts's.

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
  // Identity decrypts: the "ciphertext" carries the plaintext JSON verbatim.
  decryptData: (_c: string, p: { ciphertext: string }) => p.ciphertext,
  decryptDataV2: (_c: string, p: { ciphertext: string }) => p.ciphertext,
  envelopeDecryptData: (_c: string, p: { ciphertext: string }) => p.ciphertext,
  decryptWithSessionKey: (_c: string, _id: string, p: { ciphertext: string }) => p.ciphertext,
  // Sender-binding: the readers derive the attributed sender's pseudonym per
  // circle-key version and try the v3 form, which the phone apps write, before the
  // older ones. These mocks always miss v3, so every payload opens as an older one
  // and senderVerified stays false (not asserted by these tests).
  tryDecryptLocationV3: () => null,
  tryDecryptLocationV3WithSessionKey: () => null,
  tryEnvelopeDecryptLocationV3: () => null,
  // The shared decoder's readers: identity again, every part opened under the
  // version sealed under (current), so these tests stay on the guard.
  openLocationPayload: (_c: string, p: { ciphertext: string }) => ({ json: p.ciphertext, keyVersion: 1, senderVerified: false }),
  decryptDataV2Opened: (_c: string, p: { ciphertext: string }) => ({ text: p.ciphertext, keyVersion: 1 }),
  isCurrentKeyVersion: () => true,
  // Inlined literal (not the SELF_ID const): this factory is hoisted above the
  // top-level declarations, so it can't reference them.
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
}));

// Imported after the mocks are registered (vi.mock is hoisted above this line).
import { locationsStore } from './locations';
import { readCode } from '../lib/readCode.fixture';

const C1 = 'c1c1c1c1-0000-4000-8000-000000000001';
const C2 = 'c2c2c2c2-0000-4000-8000-000000000002';

describe('a failed positions read is noted until a read works', () => {
  it('a refused read (a 503, a 403) or no answer marks the circle; the next good read clears it', async () => {
    apiGetMock.mockResolvedValueOnce({ success: false, error: 'Service Unavailable', status: 503 });
    await locationsStore.fetchLatestLocations(C1);
    expect(locationsStore.positionsFailedFor()).toBe(C1);
    apiGetMock.mockResolvedValueOnce({ success: true, data: { locations: [] } });
    await locationsStore.fetchLatestLocations(C1);
    expect(locationsStore.positionsFailedFor()).toBeNull();
    apiGetMock.mockRejectedValueOnce(new Error('Failed to fetch'));
    await locationsStore.fetchLatestLocations(C1);
    expect(locationsStore.positionsFailedFor()).toBe(C1);
    apiGetMock.mockResolvedValueOnce({ success: false, error: 'This circle is paused…', status: 403 });
    await locationsStore.fetchLatestLocations(C1);
    expect(locationsStore.positionsFailedFor()).toBe(C1);
  });

  it('a good read of another circle does not clear it; the roster read notes its half too', () => {
    locationsStore.notePositionsRead(C1, false);
    locationsStore.notePositionsRead(C2, true);
    expect(locationsStore.positionsFailedFor()).toBe(C1);
    locationsStore.notePositionsRead(C1, true);
    expect(locationsStore.positionsFailedFor()).toBeNull();
  });

  it('the map page notes the roster read\'s positions and shows the line for the open circle (source)', () => {
    const map = readCode(join(__dirname, '..', 'pages', 'MapView.tsx'));
    expect(map).toContain('locationsStore.notePositionsRead(circleId, locationsOk);');
    expect(map).toContain('locationsStore.notePositionsRead(circleId, false);');
    expect(map).toContain('<Show when={!!selectedCircle() && locationsStore.positionsFailedFor() === selectedCircle()}>');
    expect(map).toContain("{t('circles.positionsStale')}");
  });
});
