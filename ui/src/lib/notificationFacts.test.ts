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
import { earlierResponders, namedFacts, type FactDeps } from './notificationFacts';
import type { NotificationRow } from './notificationCopy';

// Names in notifications: which person, place and circle each row is about,
// from the row's own metadata (the server's writers, quoted in
// notificationCopy.test.ts), and named only through what this browser opened.

const CIRCLE = '33333333-3333-3333-3333-333333333333';
const ME = '11111111-1111-1111-1111-111111111111';
const MAYA = '22222222-2222-2222-2222-222222222222';
const PLACE = '77777777-7777-7777-7777-777777777777';

function deps(over: Partial<FactDeps> = {}): FactDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    currentUserId: () => ME,
    resolveMemberName: vi.fn(async (circleId: string, userId: string) => {
      calls.push(`name ${circleId} ${userId}`);
      return userId === MAYA ? 'Maya' : null;
    }),
    memberNameAnywhere: vi.fn((userId: string) => (userId === MAYA ? 'Maya (any circle)' : null)),
    placeName: vi.fn((placeId: string) => (placeId === PLACE ? 'Home' : null)),
    circleName: vi.fn((circleId: string) => (circleId === CIRCLE ? 'Family' : null)),
    openUserId: vi.fn((circleId: string, blob: { nonce: string; ciphertext: string }) => {
      calls.push(`open ${circleId} ${blob.nonce} ${blob.ciphertext}`);
      return blob.ciphertext === 'sealed-maya' ? MAYA : null;
    }),
    raiserOf: vi.fn(async (sosId: string) => (sosId === 'sos-1' ? MAYA : null)),
    claimantOf: vi.fn(async (circleId: string, claimId: string) => (claimId === 'claim-1' && circleId === CIRCLE ? MAYA : null)),
    ...over,
  };
}

const row = (notificationType: string, metadata: Record<string, unknown>): NotificationRow => ({
  id: 'n1', circleId: CIRCLE, notificationType, title: 't', body: 'b', metadata,
});

describe('namedFacts', () => {
  it('place alert: the member who crossed (target_user_id) in the row\'s circle, and the place', async () => {
    const d = deps();
    const facts = await namedFacts(row('place_alert', { place_alert_id: 'x', place_id: PLACE, target_user_id: MAYA, event_type_hash: 'h' }), d);
    expect(facts).toEqual({ person: 'Maya', personId: MAYA, place: 'Home' });
    expect(d.calls).toEqual([`name ${CIRCLE} ${MAYA}`]);
  });

  it('place alert: its place is asked through placeAlertPlaceName when wired (the places read again), never a check-in\'s', async () => {
    const GYM = '88888888-8888-8888-8888-888888888888';
    const placeAlertPlaceName = vi.fn(async (placeId: string) => (placeId === GYM ? 'Gym' : null));
    const d = deps({ placeAlertPlaceName });
    expect(await namedFacts(row('place_alert', { place_alert_id: 'x', place_id: GYM, target_user_id: MAYA, event_type_hash: 'h' }), d))
      .toEqual({ person: 'Maya', personId: MAYA, place: 'Gym' });
    expect(placeAlertPlaceName).toHaveBeenCalledWith(GYM);

    placeAlertPlaceName.mockClear();
    expect(await namedFacts(row('check_in', {
      check_in_id: 'ci', place_id: GYM, encrypted_user_id: 'sealed-maya', user_id_nonce: 'n',
    }), d)).toEqual({ person: 'Maya', personId: MAYA, place: null });
    expect(placeAlertPlaceName).not.toHaveBeenCalled();

    // A failed read names no place, and the row is still named.
    const failing = deps({ placeAlertPlaceName: async () => { throw new Error('offline'); } });
    expect(await namedFacts(row('place_alert', { place_alert_id: 'x', place_id: GYM, target_user_id: MAYA, event_type_hash: 'h' }), failing))
      .toEqual({ person: 'Maya', personId: MAYA, place: null });
  });

  it('place alert: when it happened is the row\'s sealed time, opened with its circle\'s key', async () => {
    const at = Date.parse('2026-12-22T15:02:00Z');
    const sealed = { place_id: PLACE, target_user_id: MAYA, encrypted_occurred_at: 'sealed-time', occurred_at_nonce: 'time-nonce' };
    const openOccurredAt = vi.fn((): string | null => String(at));
    expect(await namedFacts(row('place_alert', sealed), deps({ openOccurredAt })))
      .toEqual({ person: 'Maya', personId: MAYA, place: 'Home', crossedAt: at });
    expect(openOccurredAt).toHaveBeenCalledWith(CIRCLE, { nonce: 'time-nonce', ciphertext: 'sealed-time' });

    // One that doesn't open, or opens to no time, says so, and the row is still named.
    const unreadable: Array<() => string | null> = [
      () => null, () => '', () => 'soon', () => '0', () => '-5', () => { throw new Error('no key'); },
    ];
    for (const open of unreadable) {
      expect(await namedFacts(row('place_alert', sealed), deps({ openOccurredAt: open })))
        .toEqual({ person: 'Maya', personId: MAYA, place: 'Home', crossedAt: null });
    }
    // A row with no sealed time has nothing to open.
    openOccurredAt.mockClear();
    expect(await namedFacts(row('place_alert', { place_id: PLACE, target_user_id: MAYA }), deps({ openOccurredAt })))
      .toEqual({ person: 'Maya', personId: MAYA, place: 'Home' });
    expect(openOccurredAt).not.toHaveBeenCalled();
  });

  it('check-in: who checked in comes from the check-in\'s own sealed id (hex), opened with the circle\'s key', async () => {
    const d = deps();
    const facts = await namedFacts(row('check_in', {
      check_in_id: 'ci', place_id: PLACE, encrypted_user_id: 'sealed-maya', user_id_nonce: 'nonce-hex',
    }), d);
    expect(facts).toEqual({ person: 'Maya', personId: MAYA, place: 'Home' });
    expect(d.calls[0]).toBe(`open ${CIRCLE} nonce-hex sealed-maya`);
    // A check-in with no place has no place_id key at all, rather than a
    // null.
    expect(await namedFacts(row('check_in', { check_in_id: 'ci', encrypted_user_id: 'sealed-maya', user_id_nonce: 'n' }), deps()))
      .toEqual({ person: 'Maya', personId: MAYA, place: null });
    // An older row ('{}' metadata) names nobody, and opens nothing.
    const old = deps();
    expect(await namedFacts(row('check_in', {}), old)).toEqual({ person: null, personId: null, place: null });
    expect(old.openUserId).not.toHaveBeenCalled();
  });

  it('a sealed id that will not open names nobody, and never throws', async () => {
    const d = deps({ openUserId: vi.fn(() => { throw new Error('bad AAD'); }) });
    expect(await namedFacts(row('check_in', { encrypted_user_id: 'x', user_id_nonce: 'y' }), d))
      .toEqual({ person: null, personId: null, place: null });
  });

  it('member joined, ownership claim and transfer, needs attention: the right person each time, with the circle', async () => {
    expect(await namedFacts(row('member_joined', { joined_user_id: MAYA, send_location: true }), deps()))
      .toEqual({ person: 'Maya', personId: MAYA, circle: 'Family' });
    expect(await namedFacts(row('circle_ownership_claim', { claim_id: 'claim-1', resolves_at: '2026-10-17T14:00:00+00:00' }), deps()))
      .toEqual({ person: 'Maya', personId: MAYA, circle: 'Family' });
    expect(await namedFacts(row('circle_ownership_transferred', { claim_id: 'claim-1', new_owner_id: MAYA }), deps()))
      .toEqual({ person: 'Maya', personId: MAYA, circle: 'Family' });
    expect(await namedFacts(row('sos_alert', { sos_id: 'sos-1', circle_id: CIRCLE }), deps()))
      .toEqual({ person: 'Maya', personId: MAYA, circle: 'Family' });
    expect(await namedFacts(row('sos_resolved', { sos_id: 'sos-1', circle_id: CIRCLE }), deps()))
      .toEqual({ person: 'Maya', personId: MAYA, circle: 'Family', closer: null, closerId: null, closerIsSelf: false });
  });

  // The person who asked learns who is responding and who closed it. The
  // metadata: lowercase UUIDs, ids only; an older row has neither key.
  it('responding (sos_acknowledged, the raiser\'s row): the person in acknowledged_by, from this circle\'s confirmed roster', async () => {
    const d = deps();
    expect(await namedFacts(row('sos_acknowledged', { sos_id: 'sos-1', circle_id: CIRCLE, acknowledged_by: MAYA }), d))
      .toEqual({ person: 'Maya', personId: MAYA, circle: 'Family' });
    expect(d.calls).toEqual([`name ${CIRCLE} ${MAYA}`]);
    const stranger = '44444444-4444-4444-4444-444444444444';
    expect(await namedFacts(row('sos_acknowledged', { sos_id: 'sos-1', circle_id: CIRCLE, acknowledged_by: stranger }), deps()))
      .toEqual({ person: null, personId: stranger, circle: 'Family' });
    // An older row: nobody to name, and the copy keeps the server's words.
    expect(await namedFacts(row('sos_acknowledged', { sos_id: 'sos-1', circle_id: CIRCLE }), deps()))
      .toEqual({ person: null, personId: null, circle: 'Family' });
  });

  it('closed (sos_resolved): the asker\'s row says who closed it (closed_by), from the roster; everyone else\'s says nothing new', async () => {
    const BEN = '55555555-5555-5555-5555-555555555555';
    // The reader asked (raiserOf names them), an admin closed it: the only row with closed_by.
    const mine = deps({ raiserOf: vi.fn(async () => ME), resolveMemberName: vi.fn(async (_c: string, userId: string) => (userId === BEN ? 'Ben' : null)) });
    expect(await namedFacts(row('sos_resolved', { sos_id: 'sos-1', circle_id: CIRCLE, closed_by: BEN.toUpperCase() }), mine))
      .toEqual({ person: null, personId: ME, isSelf: true, circle: 'Family', closer: 'Ben', closerId: BEN, closerIsSelf: false });
    // Another member's row: {sos_id, circle_id} only.
    expect(await namedFacts(row('sos_resolved', { sos_id: 'sos-1', circle_id: CIRCLE }), deps()))
      .toEqual({ person: 'Maya', personId: MAYA, circle: 'Family', closer: null, closerId: null, closerIsSelf: false });
  });

  it('the reader is "you", not a name', async () => {
    const d = deps();
    expect(await namedFacts(row('circle_ownership_transferred', { new_owner_id: ME.toUpperCase() }), d))
      .toEqual({ person: null, personId: ME, isSelf: true, circle: 'Family' });
    expect(d.resolveMemberName).not.toHaveBeenCalled();
  });

  it('someone this browser cannot name stays unnamed (the copy says "A member"), the place "a place"', async () => {
    const stranger = '44444444-4444-4444-4444-444444444444';
    expect(await namedFacts(row('place_alert', { place_id: '99999999-9999-9999-9999-999999999999', target_user_id: stranger }), deps()))
      .toEqual({ person: null, personId: stranger, place: null });
    // An id that isn't a UUID names nobody, and asks nothing.
    const d = deps();
    expect(await namedFacts(row('member_joined', { joined_user_id: 'not-an-id' }), d)).toEqual({ person: null, personId: null, circle: 'Family' });
    expect(d.resolveMemberName).not.toHaveBeenCalled();
  });

  it('a row naming no circle looks the person up in every circle', async () => {
    const d = deps();
    expect(await namedFacts({ ...row('place_alert', { place_id: PLACE, target_user_id: MAYA }), circleId: undefined }, d))
      .toEqual({ person: 'Maya (any circle)', personId: MAYA, place: 'Home' });
    expect(d.resolveMemberName).not.toHaveBeenCalled();
  });

  it('a failing lookup is "not nameable", never an error', async () => {
    const d = deps({
      resolveMemberName: vi.fn(async () => { throw new Error('network'); }),
      raiserOf: vi.fn(async () => { throw new Error('network'); }),
      claimantOf: vi.fn(async () => { throw new Error('network'); }),
      circleName: vi.fn(() => { throw new Error('boom'); }),
    });
    expect(await namedFacts(row('place_alert', { target_user_id: MAYA }), d)).toEqual({ person: null, personId: MAYA, place: null });
    expect(await namedFacts(row('sos_alert', { sos_id: 'sos-1' }), d)).toEqual({ person: null, personId: null, circle: null });
    expect(await namedFacts(row('circle_ownership_claim', { claim_id: 'claim-1' }), d)).toEqual({ person: null, personId: null, circle: null });
  });

  it('types with nothing to name get no facts', async () => {
    expect(await namedFacts(row('circle_invite', { invitation_id: 'i' }), deps())).toBeNull();
  });
});

/**
 * Counted as the phones count: the people who responded to the same alert
 * before a row, distinct, by created_at then id; someone this browser can't
 * name still counts, the row's own responder never does.
 */
describe('earlierResponders', () => {
  const ALERT = '32162662-6a12-4c71-be95-9f88171aed27';
  const OTHER_ALERT = '42162662-6a12-4c71-be95-9f88171aed27';
  const A = '339661a0-9a37-4988-b3a5-bd6a112c8b8c';
  const B = '55555555-5555-5555-5555-555555555555';
  const X = '44444444-4444-4444-4444-444444444444';
  const ack = (id: string, at: string, by: string, sosId = ALERT) => ({
    id, circleId: CIRCLE, notificationType: 'sos_acknowledged', title: 'Someone is responding', body: 'b',
    metadata: { sos_id: sosId, circle_id: CIRCLE, acknowledged_by: by }, createdAt: at,
  });
  const a = ack('r1', '2026-10-14T20:39:21.845429Z', A);
  const b = ack('r2', '2026-10-14T20:40:01.000000Z', B);
  const x = ack('r3', '2026-10-14T20:40:30.000000Z', X);

  it('counts the distinct people before this row on the same alert', () => {
    const rows = [x, b, a];
    expect(earlierResponders(a, rows)).toBe(0);
    expect(earlierResponders(b, rows)).toBe(1);
    expect(earlierResponders(x, rows)).toBe(2);
    // Two earlier rows of one person are one person.
    const bAgain = ack('r2b', '2026-10-14T20:40:10.000000Z', B);
    expect(earlierResponders(x, [x, bAgain, b, a])).toBe(2);
  });

  it('a tie on the time goes by id; another alert, the same person again and other rows never count', () => {
    const tied = ack('r0', a.createdAt, B);
    expect(earlierResponders(a, [a, tied])).toBe(1);
    expect(earlierResponders(tied, [a, tied])).toBe(0);
    const elsewhere = ack('r9', '2026-10-14T20:30:00Z', B, OTHER_ALERT);
    const againA = ack('r8', '2026-10-14T20:35:00Z', A.toUpperCase());
    const resolved = { ...b, id: 'r7', notificationType: 'sos_resolved', createdAt: '2026-10-14T20:00:00Z' };
    expect(earlierResponders(a, [a, elsewhere, againA, resolved])).toBe(0);
    expect(earlierResponders({ ...resolved, createdAt: '2026-10-14T21:00:00Z' }, [a, b])).toBe(0);
  });

  it('times are compared as instants, not text: 0, 3 or 6 decimals in the same second', () => {
    // As text, "…:05Z" sorts after "…:05.123456Z" ('Z' > '.'): the earliest would count the others.
    const whole = ack('r-whole', '2026-10-14T20:40:05Z', A);
    const milli = ack('r-milli', '2026-10-14T20:40:05.123Z', B);
    const micro = ack('r-micro', '2026-10-14T20:40:05.123456Z', X);
    const rows = [micro, milli, whole];
    expect(earlierResponders(whole, rows)).toBe(0);
    expect(earlierResponders(milli, rows)).toBe(1);
    expect(earlierResponders(micro, rows)).toBe(2);
    // Below a millisecond, the server's digits still order them; the same instant goes by id.
    const microEarlier = ack('r-z', '2026-10-14T20:40:05.123001Z', A);
    expect(earlierResponders(micro, [microEarlier, micro])).toBe(1);
    expect(earlierResponders(microEarlier, [microEarlier, micro])).toBe(0);
    // Another way of writing the same instant (an offset) is the same instant.
    const offset = ack('r-a', '2026-10-14T22:40:05.123+02:00', A);
    expect(earlierResponders(milli, [offset, milli])).toBe(1);
  });

  it('a row without acknowledged_by (an older row) counts nobody, and is counted by nobody', () => {
    const old = { ...a, id: 'r5', metadata: { sos_id: ALERT, circle_id: CIRCLE } };
    expect(earlierResponders(old, [a, b, old])).toBe(0);
    expect(earlierResponders(b, [old, b])).toBe(0);
  });
});

