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

// Replay/reorder guard for member locations (locations.ts::fetchLatestLocations).
//
// A member's location is E2E-encrypted; the payload `timestamp` is sealed inside
// the AEAD, so a malicious/compromised server can't forge it, but it can replay
// or reorder an old sealed envelope. The store rejects any decrypted member
// location whose authenticated timestamp is <= the last one we accepted for that
// member, so a stale replay can't move a displayed marker backward.
//
// We mock the two modules locations.ts imports (crypto + apiClient) so the test
// drives the real store logic without touching libsodium or the network. The
// decrypt mocks are identity functions: the synthetic ciphertext string is the
// plaintext JSON, so we control the decrypted payload (and thus its timestamp)
// directly from each test.

const SELF_ID = '00000000-0000-0000-0000-000000000000';
// Member ids are UUIDs: the decoder drops a row whose user id is not one.
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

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

/** Build a synthetic /locations/latest row. `tsMs === null` => no authenticated
 *  timestamp in the payload (the coarse `new Date()` fallback path). */
const locOf = (userId: string, lat: number, lng: number, tsMs: number | null) => ({
  user_id: userId,
  encrypted_payload: {
    nonce: 'n',
    ciphertext: JSON.stringify(tsMs === null ? { lat, lng } : { lat, lng, timestamp: tsMs }),
  },
});

/** Feed one poll of /locations/latest and await the store update. */
const pushLatest = (
  circleId: string,
  ...locs: ReturnType<typeof locOf>[]
) => {
  apiGetMock.mockResolvedValueOnce({ success: true, data: { locations: locs } });
  return locationsStore.fetchLatestLocations(circleId);
};

const ts = (userId: string) =>
  locationsStore.memberLocations().get(userId)?.timestamp.getTime();
const at = (userId: string) => {
  const l = locationsStore.memberLocations().get(userId);
  return l ? { lat: l.lat, lng: l.lng } : undefined;
};

describe('member-location replay/reorder guard', () => {
  beforeEach(() => {
    apiGetMock.mockReset();
    locationsStore.clearLocations(); // resets memberLocations and the guard map
  });

  it('accepts a first-seen member location', async () => {
    await pushLatest('c1', locOf(A, 10, 20, 1000));
    expect(ts(A)).toBe(1000);
  });

  it('accepts a strictly newer authenticated timestamp', async () => {
    await pushLatest('c1', locOf(A, 10, 20, 1000));
    await pushLatest('c1', locOf(A, 11, 21, 2000));
    expect(ts(A)).toBe(2000);
    expect(at(A)).toEqual({ lat: 11, lng: 21 });
  });

  it('DROPS a replayed older envelope and keeps the last good position', async () => {
    await pushLatest('c1', locOf(A, 11, 21, 2000));
    await pushLatest('c1', locOf(A, 99, 99, 1500)); // stale replay
    expect(ts(A)).toBe(2000);                       // marker did not move back in time
    expect(at(A)).toEqual({ lat: 11, lng: 21 });    // nor back in space
  });

  it('DROPS an equal-timestamp reorder (<= is rejected)', async () => {
    await pushLatest('c1', locOf(A, 11, 21, 2000));
    await pushLatest('c1', locOf(A, 55, 55, 2000)); // same ts, different position
    expect(at(A)).toEqual({ lat: 11, lng: 21 });    // kept the accepted one
  });

  it('guards each member independently: a stale replay for one does not block a genuine newer update for another', async () => {
    await pushLatest('c1', locOf(A, 1, 1, 2000), locOf(B, 2, 2, 2000));
    await pushLatest('c1', locOf(A, 8, 8, 1000), locOf(B, 3, 3, 3000)); // A replay, B newer
    expect(ts(A)).toBe(2000);           // A: stale replay dropped, carried forward
    expect(at(A)).toEqual({ lat: 1, lng: 1 });
    expect(ts(B)).toBe(3000);           // B: legitimate newer update accepted
    expect(at(B)).toEqual({ lat: 3, lng: 3 });
  });

  it('per-circle keying: the SAME authenticated timestamp for a member is ACCEPTED in a second circle (no cross-circle false-drop)', async () => {
    // A member's same physical update is re-encrypted independently per circle,
    // so its authenticated timestamp is identical across circles. Keying the
    // guard per (circle, user) makes viewing it in a second circle a first-seen
    // accept, not a replay drop. Distinct positions make the accept observable:
    // a global-per-user key would hit newTs == lastTs, drop c2's decrypt, and
    // carry c1's position forward instead. This asserts we show c2's value.
    await pushLatest('c1', locOf(A, 10, 20, 2000));
    expect(ts(A)).toBe(2000);
    expect(at(A)).toEqual({ lat: 10, lng: 20 });
    await pushLatest('c2', locOf(A, 55, 66, 2000)); // second circle, same ts
    expect(ts(A)).toBe(2000);                       // accepted, not dropped as a replay
    expect(at(A)).toEqual({ lat: 55, lng: 66 });    // c2's value, not c1 carried forward
  });

  it('per-circle keying still guards WITHIN a circle: an older replay in the same circle is dropped', async () => {
    // The per-circle key must not weaken the intra-circle guard.
    await pushLatest('c2', locOf(A, 10, 20, 2000));
    await pushLatest('c2', locOf(A, 99, 99, 1500)); // stale replay, same circle
    expect(ts(A)).toBe(2000);
    expect(at(A)).toEqual({ lat: 10, lng: 20 });
  });

  it('does NOT guard the unauthenticated new Date() fallback (no payload timestamp)', async () => {
    await pushLatest('c1', locOf(A, 11, 21, 2000));
    await pushLatest('c1', locOf(A, 33, 34, null)); // no authenticated ts -> not a replay vector
    expect(at(A)).toEqual({ lat: 33, lng: 34 });    // accepted despite following a higher ts
  });

  it('does NOT guard self (SELF_CIRCLE_ID is exempt)', async () => {
    // A personal row is the account's own ('self'), whatever id the server attaches.
    await pushLatest(SELF_ID, locOf(A, 11, 21, 2000));
    await pushLatest(SELF_ID, locOf(A, 33, 34, 1000)); // older, but self is never guarded
    expect(ts('self')).toBe(1000);
    expect(at('self')).toEqual({ lat: 33, lng: 34 });
  });

  it('clearLocations() resets the guard so a following session is not blocked', async () => {
    await pushLatest('c1', locOf(A, 1, 1, 2000));
    locationsStore.clearLocations();
    await pushLatest('c1', locOf(A, 9, 9, 1000)); // < 2000, but guard was cleared -> first-seen accept
    expect(ts(A)).toBe(1000);
    expect(at(A)).toEqual({ lat: 9, lng: 9 });
  });
});

// The discrete decrypt path (MapView.fetchMembers on circle-select / member-remove /
// manual refresh) must NOT bypass the guard. It calls the same exported helper as
// the poll path, so both share one per-(circle,user) high-water map. These tests
// exercise that helper directly (it's exactly what fetchMembers invokes).
describe('shared replay guard helper (acceptMemberLocation)', () => {
  // acceptMemberLocation also feeds subscriber-side place-alert evaluation, so
  // the decrypted point is part of its signature (see the store's comment:
  // accepting and evaluating are deliberately one call). These tests are about
  // the guard, so they pass a fixed point and assert only the accept/reject
  // decision: with no alerts configured the evaluation arm is a no-op.
  const accept = (
    circleId: string,
    userId: string,
    authTsMs: number | null | undefined,
  ): boolean => locationsStore.acceptMemberLocation(circleId, userId, authTsMs, {
    lat: 0,
    lng: 0,
    timestampMs: typeof authTsMs === 'number' && Number.isFinite(authTsMs) ? authTsMs : 0,
  });

  beforeEach(() => {
    apiGetMock.mockReset();
    locationsStore.clearLocations();
  });

  it('accepts first-seen, rejects <= per (circle,user), and advances the high-water', () => {
    expect(accept('c1', A, 2000)).toBe(true);  // first-seen
    expect(accept('c1', A, 2000)).toBe(false); // equal -> drop
    expect(accept('c1', A, 1500)).toBe(false); // older -> drop
    expect(accept('c1', A, 2500)).toBe(true);  // newer -> accept + advance
    expect(accept('c1', A, 2500)).toBe(false); // now equal to 2500 -> drop
  });

  it('accepts the unauthenticated fallback (null/undefined) and self without guarding', () => {
    accept('c1', A, 3000); // establish a high-water
    expect(accept('c1', A, null)).toBe(true);      // fallback exempt
    expect(accept('c1', A, undefined)).toBe(true); // fallback exempt
    expect(accept('c1', A, NaN)).toBe(true);       // non-finite exempt
    expect(accept('c1', 'self', 1)).toBe(true);      // self user exempt
    expect(accept(SELF_ID, A, 1)).toBe(true);      // self circle exempt
  });

  it('accepts the same authenticated timestamp in a second circle (per-circle keying)', () => {
    expect(accept('c1', A, 2000)).toBe(true);
    expect(accept('c2', A, 2000)).toBe(true); // second circle, same ts -> accept
  });

  it('shares state with the poll path in BOTH directions', async () => {
    // Discrete path accepts A@2000 in c1...
    expect(accept('c1', A, 2000)).toBe(true);
    // ...so the guarded poll path drops a replayed A@1500 (shared high-water).
    await pushLatest('c1', locOf(A, 9, 9, 1500));
    expect(at(A)).toEqual({ lat: 0, lng: 0 }); // dropped; carried the point the guard accepted
    expect(ts(A)).toBe(2000);                  // ...at its accepted timestamp, not the replay's

    // Conversely, the poll accepting a newer ts makes the discrete helper drop an older replay.
    await pushLatest('c1', locOf(A, 11, 21, 3000));
    expect(ts(A)).toBe(3000);
    expect(accept('c1', A, 2999)).toBe(false); // helper sees the poll's high-water
    expect(accept('c1', A, 3001)).toBe(true);
  });

  it('clearLocations() resets the shared high-water for the helper too', () => {
    expect(accept('c1', A, 2000)).toBe(true);
    expect(accept('c1', A, 2000)).toBe(false);
    locationsStore.clearLocations();
    expect(accept('c1', A, 2000)).toBe(true); // first-seen again
  });
});

// Both paths read /locations/latest and fire together on circle-select, so they
// routinely decrypt the same envelope: whichever lands first accepts it and
// advances the shared high-water, and the other gets `authTsMs <= lastTs`, a
// drop. That drop means "we already have this exact point", never "this member
// has no location", so the loser must still be able to show the member.
// Otherwise the member has no coordinates on the rebuilt list until the next
// poll: no map marker, and left out of the fit-to-members zoom.
describe('losing the accept race must not erase the member', () => {
  const acceptAt = (circleId: string, userId: string, tsMs: number, lat: number, lng: number) =>
    locationsStore.acceptMemberLocation(circleId, userId, tsMs, { lat, lng, timestampMs: tsMs });

  beforeEach(() => {
    apiGetMock.mockReset();
    locationsStore.clearLocations();
  });

  it('poll loses: the store still displays the member the discrete path accepted', async () => {
    // MapView.fetchMembers decrypts first and accepts...
    expect(acceptAt('c1', A, 2000, 10, 20)).toBe(true);
    // ...then the store's own poll decrypts the same envelope and is dropped.
    // `prev` is empty (first load), so it holds nothing to carry forward.
    await pushLatest('c1', locOf(A, 10, 20, 2000));
    expect(at(A)).toEqual({ lat: 10, lng: 20 });
    expect(ts(A)).toBe(2000);
  });

  it('discrete path loses: it can recover the point the poll accepted', async () => {
    await pushLatest('c1', locOf(A, 11, 21, 3000));            // poll wins the race
    expect(acceptAt('c1', A, 3000, 11, 21)).toBe(false);        // fetchMembers is dropped
    // The carried point is whatever was accepted, accuracy included. `null` here
    // because the fixture payload carries none, and null means unknown, the value
    // place-alert evaluation reads to decide whether a fix can judge a ring at all
    // (placeAlertRules.canResolve). It must not silently become a number. The zone
    // mark rides along the same way (false: this fixture is no zone fix).
    expect(locationsStore.lastAcceptedLocation('c1', A))        // ...and recovers this
      .toEqual({ lat: 11, lng: 21, timestampMs: 3000, accuracyMeters: null, zoneLocked: false });
  });

  it('a dropped replay does NOT overwrite the accepted point', () => {
    expect(acceptAt('c1', A, 2000, 10, 20)).toBe(true);
    expect(acceptAt('c1', A, 1500, 99, 99)).toBe(false); // stale replay
    expect(locationsStore.lastAcceptedLocation('c1', A))
      .toEqual({ lat: 10, lng: 20, timestampMs: 2000 });  // still the accepted one
  });

  it('is keyed per (circle, user) like the high-water it shadows', () => {
    acceptAt('c1', A, 2000, 10, 20);
    expect(locationsStore.lastAcceptedLocation('c2', A)).toBeUndefined();
    expect(locationsStore.lastAcceptedLocation('c1', B)).toBeUndefined();
  });

  it('clearLocations() drops the accepted points (decrypted coordinates, per-session)', () => {
    acceptAt('c1', A, 2000, 10, 20);
    expect(locationsStore.lastAcceptedLocation('c1', A)).toBeDefined();
    locationsStore.clearLocations();
    expect(locationsStore.lastAcceptedLocation('c1', A)).toBeUndefined();
  });
});
