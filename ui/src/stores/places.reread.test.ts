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

// Reads of the places list (stores/places.ts):
// - the list read again unasked, for a notification about a place this page
//   hasn't read yet (`rereadPlaces`, stores/namedNotifications.ts), sets the
//   list and nothing else. The error is the edit form's and a restore's,
//   so a read in the background neither clears nor sets it, and a failed read
//   keeps the list;
// - latest-started wins among the reads of the list: one that lands after a
//   newer one has set it is ignored, so a read that started before a place
//   was made can't drop it (the create's own read started later).

const h = vi.hoisted(() => ({
  SELF: '00000000-0000-0000-0000-000000000000',
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: h.apiGet,
  apiPost: h.apiPost,
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  isTransientFailure: (r: { success?: boolean; status?: number }) =>
    !r.success && (r.status === undefined || r.status === 0 || r.status === 429 || r.status >= 500),
  formatApiError: (e: unknown) => String(e),
  withRetries: (f: () => unknown) => f(),
}));

vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  SELF_CIRCLE_ID: h.SELF,
  PENDING_CHANGE_SEAL: 'pc',
  PENDING_NOTICE_SEAL: 'pn',
  sealWithPersonalKey: () => { throw new Error('not used'); },
  openWithPersonalKeys: () => null,
  hasCircleKeyInUse: () => true,
  hasCircleKey: () => true,
  encryptDataV2: () => { throw new Error('not used'); },
  // A row's name is its sealed name's ciphertext here; every place is at one point.
  decryptDataV2: (_k: string, blob: { ciphertext: string }, tag: string) =>
    (tag === 'location' ? JSON.stringify({ lat: 1, lng: 2 }) : blob.ciphertext),
  computeEventTypeHash: () => { throw new Error('not used'); },
  // A new place's seals (createPlace); a place in a reply is opened above.
  wrapPlaceKey: () => ({ wrappedKey: 'w'.repeat(96), wrappedKeyNonce: 'n'.repeat(48) }),
  generatePlaceKey: () => 'k'.repeat(64),
  unwrapPlaceKey: () => { throw new Error('not used'); },
  encryptWithPlaceKeyV2: () => ({ nonce: 'n', ciphertext: 'c' }),
  decryptWithPlaceKeyV2: () => { throw new Error('not used'); },
}));

vi.mock('../lib/circleKeyHeal', () => ({
  awaitCircleKey: async () => true,
  ensureCircleKey: async () => true,
  CIRCLE_NOT_OPEN_HERE: 'not open here',
  PERSONAL_NOT_OPEN_HERE: 'personal not open here',
  notOpenHere: () => 'not open here',
}));

vi.mock('./auth', () => ({
  authStore: { user: () => ({ id: '11111111-1111-4111-8111-111111111111' }) },
}));

import { placesStore } from './places';

const HOME = '77777777-7777-4777-8777-777777777777';
const GYM = '88888888-8888-4888-8888-888888888888';

/** A personal place in the list reply (sealed under the self key). */
const row = (id: string, name: string) => ({
  id,
  circle_id: null,
  encrypted_name: { nonce: 'n', ciphertext: name },
  encrypted_location: { nonce: 'n', ciphertext: 'point' },
  radius_meters: 100,
  icon: null,
  color: null,
  created_day_bucket: 0,
  updated_day_bucket: 0,
});
const ok = <T,>(data: T) => ({ success: true, data });
const fail = (status: number) => ({ success: false, error: 'server words', status });
const names = () => placesStore.places().map((p) => p.name);

/** A reply that comes when the test says. */
function later() {
  let answer!: (reply: unknown) => void;
  const reply = new Promise((resolve) => { answer = resolve; });
  return { reply, answer };
}

/** The two reads of the whole list. */
const reads: Array<[string, () => Promise<unknown>]> = [
  ['fetchPlaces', () => placesStore.fetchPlaces()],
  ['rereadPlaces', () => placesStore.rereadPlaces()],
];

beforeEach(() => {
  h.apiGet.mockReset();
  h.apiPost.mockReset();
  placesStore.clearPlaces();
  placesStore.clearErrors();
});

describe('rereadPlaces', () => {
  it('sets the list, and leaves the answer the edit form shows as it was', async () => {
    h.apiGet.mockResolvedValueOnce(ok([row(HOME, 'Home')]));
    await placesStore.fetchPlaces();
    h.apiGet.mockResolvedValueOnce(fail(500));
    await placesStore.fetchPlaces();
    const shown = placesStore.error();
    expect(shown).toBeTruthy();

    h.apiGet.mockResolvedValueOnce(ok([row(HOME, 'Home'), row(GYM, 'Gym')]));
    await placesStore.rereadPlaces();

    expect(h.apiGet).toHaveBeenLastCalledWith('/api/v1/places');
    expect(names()).toEqual(['Home', 'Gym']);
    expect(placesStore.error()).toBe(shown);
  });

  it('a failed read keeps the list, and sets no error', async () => {
    h.apiGet.mockResolvedValueOnce(ok([row(HOME, 'Home')]));
    await placesStore.fetchPlaces();
    expect(placesStore.error()).toBeNull();

    h.apiGet.mockResolvedValueOnce(fail(503));
    await placesStore.rereadPlaces();

    expect(names()).toEqual(['Home']);
    expect(placesStore.error()).toBeNull();
  });
});

describe('latest-started wins among the reads of the list', () => {
  for (const [olderName, older] of reads) {
    for (const [newerName, newer] of reads) {
      it(`an older read (${olderName}) that lands after a newer one (${newerName}) set the list is ignored`, async () => {
        const late = later();
        h.apiGet.mockReturnValueOnce(late.reply).mockResolvedValueOnce(ok([row(HOME, 'Home'), row(GYM, 'Gym')]));
        const first = older();
        await newer();
        expect(names()).toEqual(['Home', 'Gym']);

        late.answer(ok([row(HOME, 'Home')]));
        await first;
        expect(names()).toEqual(['Home', 'Gym']);
      });
    }
  }

  it('an older read that lands first sets the list, and the newer one sets it after', async () => {
    const first = later();
    const second = later();
    h.apiGet.mockReturnValueOnce(first.reply).mockReturnValueOnce(second.reply);
    const older = placesStore.fetchPlaces();
    const newer = placesStore.fetchPlaces();

    first.answer(ok([row(HOME, 'Home')]));
    expect(await older).toHaveLength(1);
    expect(names()).toEqual(['Home']);

    second.answer(ok([row(HOME, 'Home'), row(GYM, 'Gym')]));
    await newer;
    expect(names()).toEqual(['Home', 'Gym']);
  });

  it('an older read answers with the list the newer one set', async () => {
    const late = later();
    h.apiGet.mockReturnValueOnce(late.reply).mockResolvedValueOnce(ok([row(HOME, 'Home'), row(GYM, 'Gym')]));
    const older = placesStore.fetchPlaces();
    await placesStore.fetchPlaces();

    late.answer(ok([row(HOME, 'Home')]));
    expect((await older).map((p) => p.name)).toEqual(['Home', 'Gym']);
  });

  it('an older read that fails after a newer one set the list sets no error', async () => {
    const late = later();
    h.apiGet.mockReturnValueOnce(late.reply).mockResolvedValueOnce(ok([row(HOME, 'Home')]));
    const older = placesStore.fetchPlaces();
    await placesStore.fetchPlaces();

    late.answer(fail(503));
    await older;
    expect(names()).toEqual(['Home']);
    expect(placesStore.error()).toBeNull();
  });

  for (const [earlierName, earlier] of reads) {
    it(`a read (${earlierName}) that started before a place was made can't drop it: the create's own read started later`, async () => {
      // A read is out (a circle switch's, or a notification's) when the place is made.
      const late = later();
      h.apiGet.mockReturnValueOnce(late.reply);
      const before = earlier();

      h.apiPost.mockResolvedValueOnce(ok(GYM));
      h.apiGet.mockResolvedValueOnce(ok([row(HOME, 'Home'), row(GYM, 'Gym')]));
      expect(await placesStore.createPlace({ name: 'Gym', lat: 1, lng: 2, radiusMeters: 100 })).toBe(GYM);
      expect(names()).toEqual(['Home', 'Gym']);

      late.answer(ok([row(HOME, 'Home')]));
      await before;
      expect(names()).toEqual(['Home', 'Gym']);
    });
  }
});
