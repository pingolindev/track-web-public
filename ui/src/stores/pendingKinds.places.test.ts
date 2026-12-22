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
 * The kept "share a destination", "I've arrived" and "share a place" changes on the web, through
 * the store functions the buttons call:
 *  - queued, not refused: behind the circle, each keeps a change with the
 *    right inputs, and seals, wraps or sends nothing while behind;
 *  - runs when current: the runner carries it out through the same function,
 *    once, with the change's id as the request id where the route takes one;
 *  - the re-checks and the lines shown for these kinds.
 */

const h = vi.hoisted(() => ({
  ACCOUNT: '11111111-1111-4111-8111-111111111111',
  CIRCLE: 'c1c1c1c1-0000-4000-8000-000000000001',
  SELF: '00000000-0000-0000-0000-000000000000',
  current: new Set<string>(),
  sealedPlain: [] as Array<[string, string]>,
  wraps: [] as string[],
  /** The key version in use per circle: a wrap says which it was made under. */
  versions: new Map<string, number>(),
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: h.apiGet,
  apiPost: h.apiPost,
  apiPut: h.apiPut,
  apiDelete: h.apiDelete,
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
  sealWithPersonalKey: () => { throw new Error('the test seals with its own'); },
  openWithPersonalKeys: () => null,
  hasCircleKeyInUse: (id: string) => id === h.SELF || h.current.has(id),
  hasCircleKey: () => true,
  // Every seal, wrap and keyed hash is recorded when it is asked for, even one
  // that then fails for want of the key: "nothing while behind" means not tried.
  encryptDataV2: (keyId: string, data: string, tag: string) => {
    h.sealedPlain.push([tag, data]);
    if (keyId !== h.SELF && !h.current.has(keyId)) throw new Error(`Circle key not found: ${keyId}`);
    return { nonce: `${tag}-n`, ciphertext: `${tag}-c` };
  },
  decryptDataV2: (_k: string, _b: unknown, tag: string) => (tag === 'location' ? JSON.stringify({ latitude: 1, longitude: 2 }) : 'Gym'),
  computeEventTypeHash: (keyId: string) => {
    h.sealedPlain.push(['event_type_hash', keyId]);
    if (!h.current.has(keyId)) throw new Error('Circle key not found');
    return 'ab'.repeat(32);
  },
  wrapPlaceKey: (target: string) => {
    h.wraps.push(target);
    if (!h.current.has(target)) throw new Error('Target key not found');
    return { wrappedKey: `v${h.versions.get(target) ?? 1}`.padEnd(96, 'w'), wrappedKeyNonce: 'n'.repeat(48) };
  },
  generatePlaceKey: () => 'k'.repeat(64),
  unwrapPlaceKey: () => 'k'.repeat(64),
  encryptWithPlaceKeyV2: () => ({ nonce: 'n', ciphertext: 'c' }),
  decryptWithPlaceKeyV2: (_k: string, _b: unknown, tag: string) => (tag === 'location' ? JSON.stringify({ latitude: 1, longitude: 2 }) : 'Gym'),
}));

vi.mock('../lib/circleKeyHeal', () => ({
  awaitCircleKey: async (id: string) => h.current.has(id) || id === h.SELF,
  ensureCircleKey: async (id: string) => h.current.has(id),
  CIRCLE_NOT_OPEN_HERE: 'not open here',
  PERSONAL_NOT_OPEN_HERE: 'personal not open here',
  notOpenHere: () => 'not open here',
}));

vi.mock('./auth', () => ({
  authStore: { user: () => ({ id: h.ACCOUNT }) },
}));

import { destinationsStore } from './destinations';
import { placesStore } from './places';
import { KEPT, pendingChangesStore, __setPendingChangesOnForTests, noteCircleList } from './pendingChanges';
import { MemoryPendingStorage } from '../lib/pending/storage';
import { LOOK_AFTER_SEND_MS, lookedForUntil } from '../lib/pending/model';
import { renderLine } from '../lib/pending/lines';
import { translate } from '../lib/i18n/translate';
import type { Sealer } from '../lib/pending/records';

const plainSealer: Sealer = {
  seal: (domain, bind, plaintext) => ({ nonce: 'n', ciphertext: JSON.stringify({ ad: [domain, bind.account, bind.id, bind.extra], p: plaintext }) }),
  open: (domain, bind, sealed) => {
    const o = JSON.parse(sealed.ciphertext);
    return JSON.stringify(o.ad) === JSON.stringify([domain, bind.account, bind.id, bind.extra]) ? o.p : null;
  },
};

let storage: MemoryPendingStorage;
const kept = async () => pendingChangesStore.__engine.load(h.ACCOUNT);
const notices = async () => (await pendingChangesStore.__engine.notices(h.ACCOUNT)).map((n) => n.line.key);
const run = () => pendingChangesStore.__engine.runAll();
/** Run the runner at `at` (the clock faked for it): a maybe-sent change's window is in time. */
const runAt = async (at: number) => {
  vi.useFakeTimers({ now: at, toFake: ['Date'] });
  try {
    await run();
  } finally {
    vi.useRealTimers();
  }
};
/** When the one kept change's last send can no longer land. */
const landsBy = async () => {
  const [c] = await kept();
  expect(typeof c.marks.sentAt).toBe('number');
  return c.marks.sentAt! + LOOK_AFTER_SEND_MS;
};
const ok = <T,>(data: T) => ({ success: true, data });
const fail = (status: number, errorCode?: string) => ({ success: false, error: 'server words', status, errorCode });

beforeEach(() => {
  storage = new MemoryPendingStorage();
  pendingChangesStore.__setStorageForTests(storage, plainSealer);
  __setPendingChangesOnForTests(true);
  noteCircleList([h.CIRCLE]);
  h.current.clear();
  h.sealedPlain.length = 0;
  h.wraps.length = 0;
  h.versions.clear();
  for (const m of [h.apiGet, h.apiPost, h.apiPut, h.apiDelete]) m.mockReset();
});

describe('share a destination', () => {
  const params = { circleId: h.CIRCLE, userId: h.ACCOUNT, name: 'Gym', location: { lat: 51.5, lng: -0.12 }, notifyArrival: false };

  it('behind: kept with its inputs, nothing sealed or sent; current: sent once, with the change as its request id', async () => {
    expect(await destinationsStore.createDestination(params)).toBe(KEPT);
    expect(h.sealedPlain).toEqual([]);
    expect(h.apiPost).not.toHaveBeenCalled();
    const [c] = await kept();
    expect(c.kind).toBe('destination');
    expect(c.inputs).toMatchObject({ name: 'Gym', location: { lat: 51.5, lng: -0.12 }, notifyArrival: false });

    await run(); // still behind: nothing
    expect(h.apiPost).not.toHaveBeenCalled();

    h.current.add(h.CIRCLE);
    h.apiPost.mockResolvedValue(ok('dest-1'));
    await run();
    expect(h.apiPost).toHaveBeenCalledTimes(1);
    const [url, body] = h.apiPost.mock.calls[0];
    expect(url).toBe('/api/v1/destinations');
    expect(body.client_request_id).toBe(c.id);
    expect(h.sealedPlain.map(([tag]) => tag)).toEqual(['user_id', 'destination', 'dest_name']);
    expect(await kept()).toEqual([]);
  });

  it('a lost answer: the resend carries the same request id', async () => {
    await destinationsStore.createDestination(params);
    h.current.add(h.CIRCLE);
    h.apiPost.mockResolvedValueOnce(fail(503)).mockResolvedValueOnce(ok('dest-1'));
    await run();
    const [c] = await kept();
    expect(c.lastOutcome).toBe('unanswered');
    await storage.update(h.ACCOUNT, c.id, (cur) => (cur ? { put: { ...cur, nextAttemptAt: 0 } } : null));
    await run();
    expect(h.apiPost.mock.calls.map(([, b]) => b.client_request_id)).toEqual([c.id, c.id]);
    expect(await kept()).toEqual([]);
  });

  it('the free plan\'s limit: dropped with the "limit" line, never the server\'s words', async () => {
    await destinationsStore.createDestination(params);
    h.current.add(h.CIRCLE);
    h.apiPost.mockResolvedValue({ ...fail(402, 'quota_destinations_exceeded'), quota: { resource: 'destinations', is_count_limit: true, current: 3, limit: 3, tier: 'free' } });
    await run();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.limitReached']);
  });

  it('with the switch off, it is refused as today', async () => {
    __setPendingChangesOnForTests(false);
    expect(await destinationsStore.createDestination(params)).toBeNull();
    expect(destinationsStore.error()).toBe('not open here');
    expect(await kept()).toEqual([]);
  });
});

describe('"I\'ve arrived"', () => {
  const DEST = 'd1d1d1d1-0000-4000-8000-000000000001';

  it('keeps the time the person tapped, and sends that time, sealed, once current', async () => {
    const tapped = Date.now() - 60 * 60 * 1000;
    expect(await destinationsStore.reportArrival(DEST, h.CIRCLE, h.ACCOUNT, undefined, tapped)).toBe(KEPT);
    expect(h.sealedPlain).toEqual([]);
    const [c] = await kept();
    expect(c.inputs.arrivedAt).toBe(tapped);

    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValue(ok([{ id: DEST, circle_id: h.CIRCLE, status: 'active' }]));
    h.apiPost.mockResolvedValue(ok({ destination_id: DEST, event_id: 'e', notifications_sent: 1 }));
    await run();
    expect(h.apiPost.mock.calls[0][0]).toBe(`/api/v1/destinations/${DEST}/arrive`);
    expect(h.sealedPlain).toContainEqual(['occurred_at', String(tapped)]);
    expect(await kept()).toEqual([]);
  });

  it('the destination is gone: the "deleted" line; after its own lost answer, done quietly', async () => {
    await destinationsStore.reportArrival(DEST, h.CIRCLE, h.ACCOUNT);
    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValue(ok([]));
    await run();
    expect(await notices()).toEqual(['pending.deletedDestination']);

    await pendingChangesStore.dismissNotice((await pendingChangesStore.__engine.notices(h.ACCOUNT))[0].id);
    h.current.delete(h.CIRCLE);
    await destinationsStore.reportArrival(DEST, h.CIRCLE, h.ACCOUNT);
    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValueOnce(ok([{ id: DEST, circle_id: h.CIRCLE, status: 'active' }])).mockResolvedValue(ok([]));
    h.apiPost.mockResolvedValueOnce(fail(504));
    await run();
    const [c] = await kept();
    await storage.update(h.ACCOUNT, c.id, (cur) => (cur ? { put: { ...cur, nextAttemptAt: 0 } } : null));
    await run();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual([]);
  });

  it('two hours on, it is dropped with the "too long" line and never sent', async () => {
    await destinationsStore.reportArrival(DEST, h.CIRCLE, h.ACCOUNT);
    const [c] = await kept();
    vi.useFakeTimers({ now: c.createdAt + 2 * 60 * 60 * 1000 + 1, toFake: ['Date'] });
    try {
      h.current.add(h.CIRCLE);
      await run();
    } finally {
      vi.useRealTimers();
    }
    expect(h.apiPost).not.toHaveBeenCalled();
    expect(await notices()).toEqual(['pending.tooOld']);
  });
});

describe('share a place with a circle', () => {
  const PLACE = 'p1p1p1p1-0000-4000-8000-000000000001';
  const row = (shared: string[] = []) => ({
    id: PLACE, circle_id: null, encrypted_name: { nonce: 'n', ciphertext: 'c' }, encrypted_location: { nonce: 'n', ciphertext: 'c' },
    radius_meters: 100, icon: null, color: null, created_day_bucket: 1, updated_day_bucket: 1, shared_circles: shared,
    wrapped_key: 'aa', wrapped_key_nonce: 'bb',
  });

  it('behind: kept, nothing wrapped; current: re-checked, wrapped and shared once', async () => {
    expect(await placesStore.shareWithCircle(PLACE, h.CIRCLE)).toBe(KEPT);
    expect(h.wraps).toEqual([]);
    expect(h.apiPost).not.toHaveBeenCalled();

    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValue(ok([row()]));
    h.apiPost.mockResolvedValue(ok(undefined));
    await run();
    expect(h.wraps).toEqual([h.CIRCLE]);
    expect(h.apiPost.mock.calls.map(([u]) => u)).toEqual([`/api/v1/places/${PLACE}/share`]);
    expect(await kept()).toEqual([]);
  });

  it('already shared from elsewhere: done, with the "already" line; the place deleted: the "deleted" line', async () => {
    await placesStore.shareWithCircle(PLACE, h.CIRCLE);
    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValue(ok([row([h.CIRCLE])]));
    await run();
    expect(await notices()).toEqual(['pending.alreadyShared']);
    expect(h.apiPost).not.toHaveBeenCalled();

    h.current.delete(h.CIRCLE);
    await placesStore.shareWithCircle(PLACE, h.CIRCLE);
    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValue(ok([]));
    await run();
    expect(await notices()).toEqual(['pending.alreadyShared', 'pending.deletedPlace']);
  });

  it('a lost answer, then unshared on another device: NOT shared again — the "wasn\'t done" line', async () => {
    await placesStore.shareWithCircle(PLACE, h.CIRCLE);
    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValue(ok([row()]));
    h.apiPost.mockResolvedValueOnce(fail(504)); // it went out; its answer was lost
    await run();
    const [c] = await kept();
    expect(c.marks.sent).toBe(true);
    await storage.update(h.ACCOUNT, c.id, (cur) => (cur ? { put: { ...cur, nextAttemptAt: 0 } } : null));
    // The place is not shared now: the person may have unshared it elsewhere,
    // or the lost request may still be landing: no line yet.
    await run();
    expect(await kept()).toHaveLength(1);
    expect(await notices()).toEqual([]);
    // A moment before a request of it can no longer land: still no line.
    const end = await landsBy();
    await runAt(end - 1);
    expect(await notices()).toEqual([]);
    // Then its "wasn't done" line, and it was never sent again.
    await runAt(end);
    expect(h.apiPost).toHaveBeenCalledTimes(1);
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.notDone']);
  });

  it('…one that never went out is shared as before', async () => {
    await placesStore.shareWithCircle(PLACE, h.CIRCLE);
    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValue(ok([row()]));
    h.apiPost.mockResolvedValue(ok(undefined));
    await run();
    expect(h.apiPost.mock.calls.map(([u]) => u)).toEqual([`/api/v1/places/${PLACE}/share`]);
    expect(await notices()).toEqual([]);
  });

  it('missing from one whole read, there in the next: not "deleted" — a second whole look first (follow-up 2)', async () => {
    await placesStore.shareWithCircle(PLACE, h.CIRCLE);
    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValueOnce(ok([])).mockResolvedValue(ok([row()]));
    h.apiPost.mockResolvedValue(ok(undefined));
    await run();
    expect(await notices()).toEqual([]);
    expect(h.apiPost.mock.calls.map(([u]) => u)).toEqual([`/api/v1/places/${PLACE}/share`]);
  });

  it('the places can\'t be read whole (a page fails): it waits, nothing "deleted"', async () => {
    await placesStore.shareWithCircle(PLACE, h.CIRCLE);
    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValue(fail(503));
    await run();
    expect(await kept()).toHaveLength(1);
    expect(await notices()).toEqual([]);
  });

  it('a 404 at send is not "deleted": it waits, and the next re-check decides from the whole list', async () => {
    await placesStore.shareWithCircle(PLACE, h.CIRCLE);
    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValue(ok([row()]));
    h.apiPost.mockResolvedValueOnce(fail(404));
    await run();
    const [c] = await kept();
    expect(c.state).toBe('waiting');
    expect(await notices()).toEqual([]);
    // Refused outright: it never went out, so it is shared once the list still shows the place.
    expect(c.marks.sent).toBe(false);
    await storage.update(h.ACCOUNT, c.id, (cur) => (cur ? { put: { ...cur, nextAttemptAt: 0 } } : null));
    h.apiPost.mockResolvedValue(ok(undefined));
    await run();
    expect(h.apiPost).toHaveBeenCalledTimes(2);
    expect(await kept()).toEqual([]);
  });
});

describe('shareNotDone: a new place\'s share from its save is tried again by itself, then kept, and never sent again once it may have gone out', () => {
  const PLACE = 'p1p1p1p1-0000-4000-8000-000000000001';
  const row = (shared: string[] = []) => ({
    id: PLACE, circle_id: null, encrypted_name: { nonce: 'n', ciphertext: 'c' }, encrypted_location: { nonce: 'n', ciphertext: 'c' },
    radius_meters: 100, icon: null, color: null, created_day_bucket: 1, updated_day_bucket: 1, shared_circles: shared,
    wrapped_key: 'aa', wrapped_key_nonce: 'bb',
  });
  /** The key version each share request's wrap was made under, in order. */
  const wrapsSent = () => h.apiPost.mock.calls
    .filter(([u]) => String(u).endsWith('/share'))
    .map(([, b]) => String((b as { wrapped_key: string }).wrapped_key).slice(0, 2));

  it('unanswered: tried again at 2 s and 5 s, each try wrapped from the key in use then (the circle rotated between)', async () => {
    vi.useFakeTimers();
    try {
      h.current.add(h.CIRCLE);
      h.versions.set(h.CIRCLE, 1);
      h.apiGet.mockResolvedValue(ok([row()]));
      const t0 = Date.now();
      const at: number[] = [];
      h.apiPost
        .mockImplementationOnce(async () => { at.push(Date.now() - t0); h.versions.set(h.CIRCLE, 2); return fail(503); })
        .mockImplementationOnce(async () => { at.push(Date.now() - t0); return fail(429); })
        .mockImplementationOnce(async () => { at.push(Date.now() - t0); return ok(undefined); });
      const saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(await saved).toBe(true);
      expect(at).toEqual([0, 2_000, 7_000]);
      // Never a wrap made before the rotation: the second and third are the new key's.
      expect(wrapsSent()).toEqual(['v1', 'v2', 'v2']);
      expect(await kept()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Every try aborted: the tries never write the store's error, during the waits between them or
  // after. The dialog shows that error in its "not saved" box, an alert (PlaceEditModal: `<Show
  // when={placesStore.error()}>`), so the browser's own "Failed to fetch" would stand there. The
  // save's line says it, and only it; an error from before stays.
  for (const [what, answer, outcome] of [
    ['no answer at all', { success: false, error: 'Failed to fetch' }, 'unanswered'],
    ['a 504', { ...fail(504), error: 'Gateway Timeout' }, 'unanswered'],
    ['a refusal', { ...fail(422), error: 'Unprocessable' }, 'refused'],
  ] as const) {
    it(`${what}: said by the save's own line; the store's error is as it was before the tries`, async () => {
      for (const before of [null, 'an error from before']) {
        placesStore.clearErrors();
        if (before) {
          h.apiGet.mockResolvedValueOnce({ success: false, error: before, status: 500 });
          await placesStore.fetchPlaces().catch(() => []);
        }
        const had = placesStore.error();
        if (before) expect(had).toContain(before);
        vi.useFakeTimers();
        try {
          h.current.add(h.CIRCLE);
          h.apiGet.mockResolvedValue(ok([row()]));
          h.apiPost.mockResolvedValue(answer);
          const saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
          // In the waits: after the first try (2 s to the next), and after the second (5 s to the third).
          await vi.advanceTimersByTimeAsync(1_000);
          expect(placesStore.error(), 'in the first wait').toBe(had);
          await vi.advanceTimersByTimeAsync(3_000);
          expect(placesStore.error(), 'in the second wait').toBe(had);
          await vi.advanceTimersByTimeAsync(3_000);
          expect(await saved).toBe(outcome);
        } finally {
          vi.useRealTimers();
        }
        expect(placesStore.error()).toBe(had);
        expect(placesStore.error() ?? '').not.toContain(answer.error);
      }
    });
  }

  it('the waits are real: an unanswered first try is tried again at 2 s (the pin above reads inside them)', async () => {
    vi.useFakeTimers();
    try {
      h.current.add(h.CIRCLE);
      h.apiGet.mockResolvedValue(ok([row()]));
      h.apiPost.mockResolvedValue({ success: false, error: 'Failed to fetch' });
      const saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.apiPost).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(h.apiPost).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(h.apiPost).toHaveBeenCalledTimes(3);
      expect(await saved).toBe('unanswered');
    } finally {
      vi.useRealTimers();
    }
  });

  // The runner's own tries are never the store's error either: no one tapped anything, and a dialog
  // open meanwhile (PlaceEditModal's `<Show when={placesStore.error()}>`) would show a kept share's
  // refusal in the server's words. The runner says how the kept share ended, in its own lines.
  for (const [what, answer] of [
    ['a refusal', { ...fail(422), error: 'Unprocessable' }],
    ['no answer at all', { success: false, error: 'Failed to fetch' }],
    ['a 504', { ...fail(504), error: 'Gateway Timeout' }],
  ] as const) {
    for (const before of [null, 'an error from before']) {
      it(`a kept share the runner carries out, met with ${what}: the store's error is as it was${before ? ' (one from before stays)' : ''}`, async () => {
        placesStore.clearErrors();
        // The place in the list, as the open dialog had it: the run reads it there, and only its own answer is judged.
        h.apiGet.mockResolvedValueOnce(ok([row()]));
        await placesStore.fetchPlaces();
        if (before) {
          h.apiGet.mockResolvedValueOnce({ success: false, error: before, status: 500 });
          await placesStore.fetchPlaces().catch(() => []);
        }
        const had = placesStore.error();
        if (before) expect(had).toContain(before);
        expect(await placesStore.shareWithCircle(PLACE, h.CIRCLE)).toBe(KEPT);
        h.current.add(h.CIRCLE);
        h.apiGet.mockResolvedValue(ok([row()]));
        h.apiPost.mockResolvedValue(answer);
        await run();
        expect(h.apiPost).toHaveBeenCalledTimes(1);
        expect(placesStore.error()).toBe(had);
        expect(placesStore.error() ?? '').not.toContain(answer.error);
      });
    }
  }

  it('a share from the place\'s own Share button (its one try) still says a refusal through the store, as today', async () => {
    placesStore.clearErrors();
    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValue(ok([row()]));
    h.apiPost.mockResolvedValue({ ...fail(422), error: 'Unprocessable' });
    expect(await placesStore.shareWithCircle(PLACE, h.CIRCLE)).toBe('refused');
    expect(placesStore.error()).toContain('Unprocessable');
  });

  it('a refusal no retry changes is tried once, and is "refused"', async () => {
    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValue(ok([row()]));
    h.apiPost.mockResolvedValue(fail(403));
    expect(await placesStore.shareFromSave(PLACE, h.CIRCLE)).toBe('refused');
    expect(h.apiPost).toHaveBeenCalledTimes(1);
    expect(await kept()).toEqual([]);
  });

  for (const stored of [true, false]) {
    it(`three unanswered tries: kept as maybe sent; then ${stored ? 'confirmed, with no line' : 'dropped with its line'}, never sent again`, async () => {
      vi.useFakeTimers();
      let saved: Promise<unknown>;
      try {
        h.current.add(h.CIRCLE);
        h.apiGet.mockResolvedValue(ok([row()]));
        h.apiPost.mockResolvedValue(fail(504));
        saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
        await vi.advanceTimersByTimeAsync(7_000);
        expect(await saved).toBe('unanswered');
      } finally {
        vi.useRealTimers();
      }
      expect(h.apiPost).toHaveBeenCalledTimes(3);
      const [c] = await kept();
      expect(c.kind).toBe('sharePlace');
      expect(c.marks.sent).toBe(true);
      expect(typeof c.marks.sentAt).toBe('number');
      h.apiGet.mockResolvedValue(ok([row(stored ? [h.CIRCLE] : [])]));
      await run();
      // Stored: done at once. Not there: the last try may still be landing, so no line yet.
      expect(await kept()).toHaveLength(stored ? 0 : 1);
      expect(await notices()).toEqual([]);
      if (!stored) {
        await runAt(await landsBy());
        expect(await kept()).toEqual([]);
        expect(await notices()).toEqual(['pending.notDone']);
      }
      expect(h.apiPost).toHaveBeenCalledTimes(3);
    });
  }

  it('kept by its save as maybe sent (three unanswered tries), then cancelled: "Cancelled, but sharing Gym may already have gone out…"', async () => {
    vi.useFakeTimers();
    try {
      h.current.add(h.CIRCLE);
      h.apiGet.mockResolvedValue(ok([row()]));
      h.apiPost.mockResolvedValue(fail(504));
      const saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(await saved).toBe('unanswered');
    } finally {
      vi.useRealTimers();
    }
    const [c] = await kept();
    // The runner never ran it: only the dialog's tries say it may have gone out.
    expect(c.lastOutcome).toBeUndefined();
    await pendingChangesStore.cancel(c.id);
    expect(await kept()).toEqual([]);
    const [n] = await pendingChangesStore.__engine.notices(h.ACCOUNT);
    expect(renderLine((key, p) => translate('en', key, p), n.line)).toBe(
      'Cancelled, but sharing Gym may already have gone out. If it did, it shows as usual.',
    );
    expect(h.apiPost).toHaveBeenCalledTimes(3);
  });

  it('a refusal after an unanswered try: no more tries, kept as maybe sent and said as unanswered, never "not shared"', async () => {
    vi.useFakeTimers();
    try {
      h.current.add(h.CIRCLE);
      // The first try stored it; its answer was lost.
      h.apiGet.mockResolvedValue(ok([row([h.CIRCLE])]));
      h.apiPost.mockResolvedValueOnce(fail(503)).mockResolvedValue(fail(403));
      const saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(await saved).toBe('unanswered');
    } finally {
      vi.useRealTimers();
    }
    expect(h.apiPost).toHaveBeenCalledTimes(2);
    // Kept as maybe sent: the runner (kicked meanwhile, or now) confirms it, with no line; never sent again.
    await run();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual([]);
    expect(h.apiPost).toHaveBeenCalledTimes(2);
  });

  it('too many waiting in the circle after an unanswered try: "unknown", nothing said as not shared', async () => {
    // 20 shares of other places already wait in this circle: no room for another. Queued
    // straight into the runner's store, so no pass is kicked to run them meanwhile.
    for (let i = 0; i < 20; i++) {
      const placeId = `f0f0f0f0-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`;
      expect((await pendingChangesStore.__engine.queue({ circleId: h.CIRCLE, kind: 'sharePlace', inputs: { placeId } })).status).toBe('queued');
    }
    vi.useFakeTimers();
    try {
      h.current.add(h.CIRCLE);
      h.apiGet.mockResolvedValue(ok([row()]));
      // Sent, its answer lost; then this page is behind the circle again.
      h.apiPost.mockImplementationOnce(async () => { h.current.delete(h.CIRCLE); return fail(503); });
      const saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(await saved).toBe('unknown');
    } finally {
      vi.useRealTimers();
    }
    expect(h.apiPost).toHaveBeenCalledTimes(1);
    expect((await kept()).filter((c) => c.inputs.placeId === PLACE)).toEqual([]);
  });

  it('behind and not keepable after an unanswered try: "unknown", never Save\'s ask', async () => {
    vi.useFakeTimers();
    try {
      h.current.add(h.CIRCLE);
      h.apiGet.mockResolvedValue(ok([row()]));
      // Sent, its answer lost; then behind, with nothing keepable here any more.
      h.apiPost.mockImplementationOnce(async () => { h.current.delete(h.CIRCLE); __setPendingChangesOnForTests(false); return fail(503); });
      const saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(await saved).toBe('unknown');
    } finally {
      vi.useRealTimers();
      __setPendingChangesOnForTests(true);
    }
    expect(h.apiPost).toHaveBeenCalledTimes(1);
  });

  it('unanswered, and then it can\'t be kept: "unknown", said as neither shared nor not shared', async () => {
    vi.useFakeTimers();
    try {
      h.current.add(h.CIRCLE);
      h.apiGet.mockResolvedValue(ok([row()]));
      // The switch goes off meanwhile: nothing can be kept here any more.
      h.apiPost.mockImplementationOnce(async () => { __setPendingChangesOnForTests(false); return fail(503); }).mockResolvedValue(fail(503));
      const saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(await saved).toBe('unknown');
    } finally {
      vi.useRealTimers();
      __setPendingChangesOnForTests(true);
    }
    expect(h.apiPost).toHaveBeenCalledTimes(3);
    expect(await kept()).toEqual([]);
  });

  it('only the limiter answered (429, before anything is stored): tried again, never marked; Save is the person\'s', async () => {
    vi.useFakeTimers();
    try {
      h.current.add(h.CIRCLE);
      h.apiGet.mockResolvedValue(ok([row()]));
      h.apiPost.mockResolvedValue(fail(429));
      const saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(await saved).toBe('notKept');
    } finally {
      vi.useRealTimers();
    }
    expect(h.apiPost).toHaveBeenCalledTimes(3);
    expect(await kept()).toEqual([]);
  });

  it('an unanswered try marks it, and a later 429 never takes the mark back', async () => {
    vi.useFakeTimers();
    try {
      h.current.add(h.CIRCLE);
      h.apiGet.mockResolvedValue(ok([row()]));
      h.apiPost.mockResolvedValueOnce(fail(503)).mockResolvedValue(fail(429));
      const saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(await saved).toBe('unanswered');
    } finally {
      vi.useRealTimers();
    }
    const [c] = await kept();
    expect(c.marks.sent).toBe(true);
  });

  it('the dialog closed after an unanswered try: no more tries; kept as maybe sent, so never sent again', async () => {
    vi.useFakeTimers();
    try {
      h.current.add(h.CIRCLE);
      h.apiGet.mockResolvedValue(ok([row()]));
      h.apiPost.mockResolvedValue(fail(504));
      let open = true;
      const saved = placesStore.shareFromSave(PLACE, h.CIRCLE, () => open);
      await vi.advanceTimersByTimeAsync(1_000);
      open = false;
      await vi.advanceTimersByTimeAsync(7_000);
      expect(await saved).toBe('unanswered');
    } finally {
      vi.useRealTimers();
    }
    // Kept as maybe sent: the runner (kicked meanwhile, or now) finds it not shared
    // and, once its request can no longer land, drops it with its line. Kept
    // unmarked, it would be sent a second time.
    await run();
    await runAt(await landsBy());
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.notDone']);
    expect(h.apiPost).toHaveBeenCalledTimes(1);
  });

  it('the circle leaves a whole list between tries: no more tries; kept as maybe sent, and the runner drops it with the gone line', async () => {
    vi.useFakeTimers();
    try {
      h.current.add(h.CIRCLE);
      h.apiGet.mockResolvedValue(ok([row()]));
      h.apiPost.mockImplementationOnce(async () => { noteCircleList([]); return fail(503); });
      const saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(await saved).toBe('unanswered');
    } finally {
      vi.useRealTimers();
    }
    // Kept as maybe sent; the runner (kicked meanwhile, or now) drops it with the gone line.
    await run();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.circleGone']);
    expect(h.apiPost).toHaveBeenCalledTimes(1);
  });

  it('…gone before anything may have gone out: "refused", nothing kept', async () => {
    vi.useFakeTimers();
    try {
      h.current.add(h.CIRCLE);
      h.apiGet.mockResolvedValue(ok([row()]));
      h.apiPost.mockImplementationOnce(async () => { noteCircleList([]); return fail(429); });
      const saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(await saved).toBe('refused');
    } finally {
      vi.useRealTimers();
    }
    expect(await kept()).toEqual([]);
  });

  it('behind on the first try: kept as any share is, unmarked (nothing went out)', async () => {
    expect(await placesStore.shareFromSave(PLACE, h.CIRCLE)).toBe(KEPT);
    const [c] = await kept();
    expect(c.marks.sent ?? false).toBe(false);
    expect(h.apiPost).not.toHaveBeenCalled();
  });

  it('behind on a try after an unanswered one: kept, kept as maybe sent, and said as unanswered', async () => {
    vi.useFakeTimers();
    try {
      h.current.add(h.CIRCLE);
      h.apiGet.mockResolvedValue(ok([row()]));
      h.apiPost.mockImplementationOnce(async () => { h.current.delete(h.CIRCLE); return fail(503); });
      const saved = placesStore.shareFromSave(PLACE, h.CIRCLE);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await saved).toBe('unanswered');
    } finally {
      vi.useRealTimers();
    }
    const [c] = await kept();
    expect(c.marks.sent).toBe(true);
    expect(h.apiPost).toHaveBeenCalledTimes(1);
  });
});

describe('a durable write that fails sends nothing', () => {
  it('a destination: "may have gone out" can\'t be saved → the destination is not sent', async () => {
    await destinationsStore.createDestination({ circleId: h.CIRCLE, userId: h.ACCOUNT, name: 'Gym', location: { lat: 1, lng: 2 } });
    h.current.add(h.CIRCLE);
    const real = storage.update.bind(storage);
    let failed = false;
    storage.update = async (account, id, fn) => {
      const cur = (await storage.getChange(account, id));
      // The mark-running write goes; the next one on a running change (the mark) fails, once.
      if (cur?.state === 'running' && !failed) {
        failed = true;
        throw new Error('QuotaExceededError');
      }
      return real(account, id, fn);
    };
    await run();
    storage.update = real;
    expect(h.apiPost).not.toHaveBeenCalled();
    expect((await kept())[0].state).toBe('waiting');
  });
});

/**
 * At the age limit: a change that may have gone out is looked at through its re-check, never told
 * "wasn't done" without it. Otherwise a sharePlace whose first try landed, in a browser closed for
 * a week, would end as "Sharing X wasn't done" while the circle sees X.
 */
describe('at its age limit, a share or an arrival that may have gone out is looked at first', () => {
  const PLACE = 'p1p1p1p1-0000-4000-8000-000000000001';
  const DEST = 'd1d1d1d1-0000-4000-8000-000000000001';
  const row = (shared: string[]) => ({
    id: PLACE, circle_id: null, encrypted_name: { nonce: 'n', ciphertext: 'c' }, encrypted_location: { nonce: 'n', ciphertext: 'c' },
    radius_meters: 100, icon: null, color: null, created_day_bucket: 1, updated_day_bucket: 1, shared_circles: shared,
    wrapped_key: 'aa', wrapped_key_nonce: 'bb',
  });

  for (const found of [true, false]) {
    const what = found ? 'found done: done, no line' : 'not there: "took too long"';

    it(`sharePlace, ${what}, never shared again`, async () => {
      await pendingChangesStore.__engine.queue({ circleId: h.CIRCLE, kind: 'sharePlace', inputs: { placeId: PLACE, labels: { place: 'Gym', circle: 'Family' } }, sent: true });
      const [c] = await kept();
      h.current.add(h.CIRCLE);
      h.apiGet.mockResolvedValue(ok([row(found ? [h.CIRCLE] : [])]));
      await runAt(c.expiresAt);
      expect(await kept()).toEqual([]);
      expect(await notices()).toEqual(found ? [] : ['pending.tooOld']);
      expect(h.apiPost).not.toHaveBeenCalled();
    });

    it(`arrived, ${what}, never sent again`, async () => {
      await destinationsStore.reportArrival(DEST, h.CIRCLE, h.ACCOUNT);
      h.current.add(h.CIRCLE);
      h.apiGet.mockResolvedValue(ok([{ id: DEST, circle_id: h.CIRCLE, status: 'active' }]));
      h.apiPost.mockResolvedValueOnce(fail(504));
      await run();
      const [c] = await kept();
      expect(c.marks.sent).toBe(true);
      // It landed: the destination is no longer active. It didn't: still active.
      h.apiGet.mockResolvedValue(ok(found ? [] : [{ id: DEST, circle_id: h.CIRCLE, status: 'active' }]));
      await runAt(c.expiresAt);
      expect(await kept()).toEqual([]);
      expect(await notices()).toEqual(found ? [] : ['pending.tooOld']);
      expect(h.apiPost).toHaveBeenCalledTimes(1);
    });
  }

  it('arrived, the destinations can\'t be read: kept with no line until 2 hours past its limit (`lookedForUntil`); still unanswered then, "may have gone out", never sent again', async () => {
    await destinationsStore.reportArrival(DEST, h.CIRCLE, h.ACCOUNT);
    h.current.add(h.CIRCLE);
    h.apiGet.mockResolvedValue(ok([{ id: DEST, circle_id: h.CIRCLE, status: 'active' }]));
    h.apiPost.mockResolvedValueOnce(fail(504));
    await run();
    const [c] = await kept();
    h.apiGet.mockResolvedValue(fail(503));
    const until = lookedForUntil(c);
    expect(until).toBe(c.expiresAt + 2 * 60 * 60 * 1000);
    await runAt(c.expiresAt);
    await runAt(Math.max(until - 60_000, (await kept())[0].nextAttemptAt));
    expect(await kept()).toHaveLength(1);
    expect(await notices()).toEqual([]);
    await runAt(Math.max(until, (await kept())[0].nextAttemptAt));
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.tooOldMayHaveGone']);
    expect(h.apiPost).toHaveBeenCalledTimes(1);
  });

  it('a share re-tapped past its limit while its look can\'t answer: the tap replaces it, under a new id, with no line', async () => {
    await pendingChangesStore.__engine.queue({ circleId: h.CIRCLE, kind: 'sharePlace', inputs: { placeId: PLACE, labels: { place: 'Gym', circle: 'Family' } }, sent: true });
    const [old] = await kept();
    h.apiGet.mockResolvedValue(fail(503)); // the places can't be read: no look answers
    await runAt(old.expiresAt);
    expect(await kept()).toHaveLength(1);
    // Still behind; the person shares the place again.
    vi.useFakeTimers({ now: old.expiresAt + 60_000, toFake: ['Date'] });
    try {
      expect(await placesStore.shareWithCircle(PLACE, h.CIRCLE)).toBe(KEPT);
    } finally {
      vi.useRealTimers();
    }
    const [c] = await kept();
    expect(c.id).not.toBe(old.id);
    expect(c.marks.sent).toBeUndefined();
    expect(c.expiresAt).toBe(old.expiresAt + 60_000 + 7 * 24 * 60 * 60 * 1000);
    expect(await notices()).toEqual([]);
    expect(h.apiPost).not.toHaveBeenCalled();
  });
});

describe('at its age limit, a destination that may have gone out "may have gone out": its list holds active ones only', () => {
  const params = { circleId: h.CIRCLE, userId: h.ACCOUNT, name: 'Gym', location: { lat: 51.5, lng: -0.12 }, notifyArrival: false };

  it('a destination sent with its answer lost: at its limit "Your destination may have gone out…", never "wasn\'t done", never sent again', async () => {
    expect(await destinationsStore.createDestination(params)).toBe(KEPT);
    h.current.add(h.CIRCLE);
    h.apiPost.mockResolvedValueOnce(fail(504));
    await run();
    const [c] = await kept();
    expect(c.marks.sent).toBe(true);
    await runAt(c.expiresAt);
    expect(await kept()).toEqual([]);
    const [n] = await pendingChangesStore.__engine.notices(h.ACCOUNT);
    expect(n.line.key).toBe('pending.tooOldMayHaveGone');
    expect(renderLine((key, p) => translate('en', key, p), n.line)).toBe(
      'Your destination may have gone out: this browser took too long to find out. If it did, it shows as usual.',
    );
    expect(h.apiPost).toHaveBeenCalledTimes(1);
  });

  it('a destination that never went out: at its limit "took too long", as before', async () => {
    expect(await destinationsStore.createDestination(params)).toBe(KEPT);
    const [c] = await kept();
    await runAt(c.expiresAt);
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.tooOld']);
    expect(h.apiPost).not.toHaveBeenCalled();
  });
});

describe('a run never touches its store\'s error or limit: one from before stays', () => {
  // A background run (the runner's) must not clear a failure the person is reading in an open
  // dialog, nor put the server's words there. Each kind is kept while behind, then its store is
  // given an error (and a limit) from before, both the person's own, and its run meets a lost
  // answer, a refusal, or a success whose list read fails. The store must hold exactly what it
  // held.
  const PLACE = 'p1p1p1p1-0000-4000-8000-000000000001';
  const DEST = 'd1d1d1d1-0000-4000-8000-000000000001';
  const params = { circleId: h.CIRCLE, userId: h.ACCOUNT, name: 'Gym', location: { lat: 51.5, lng: -0.12 }, notifyArrival: false };
  const quota = (limit: number) => ({ ...fail(402, 'quota_destinations_exceeded'), quota: { resource: 'destinations', is_count_limit: true, current: limit, limit, tier: 'free' } });
  const row = () => ({
    id: PLACE, circle_id: null, encrypted_name: { nonce: 'n', ciphertext: 'c' }, encrypted_location: { nonce: 'n', ciphertext: 'c' },
    radius_meters: 100, icon: null, color: null, created_day_bucket: 1, updated_day_bucket: 1, shared_circles: [] as string[],
    wrapped_key: 'aa', wrapped_key_nonce: 'bb',
  });
  const held = (s: { error: () => string | null; limitError: () => unknown }) => ({ error: s.error(), limit: s.limitError() });
  /** The destinations store, current: a refusal for a limit, then a failed read; what it holds then. */
  const destinationsBefore = async () => {
    h.current.add(h.CIRCLE);
    h.apiPost.mockResolvedValueOnce(quota(3));
    expect(await destinationsStore.createDestination({ ...params, name: 'Pool' })).toBeNull();
    h.apiGet.mockResolvedValueOnce({ success: false, error: 'the list failed before', status: 500 });
    await destinationsStore.fetchCircleDestinations(h.CIRCLE);
    const before = held(destinationsStore);
    expect(before.error).toContain('the list failed before');
    expect(before.limit).toMatchObject({ quota: { limit: 3 } });
    return before;
  };

  for (const [what, answer] of [['a lost answer', fail(504)], ['a refusal for another limit', quota(5)]] as const) {
    it(`createDestination, ${what}: the store's error and limit as they were`, async () => {
      expect(await destinationsStore.createDestination(params)).toBe(KEPT);
      const before = await destinationsBefore();
      h.apiPost.mockResolvedValueOnce(answer);
      await run();
      expect(h.apiPost).toHaveBeenCalledTimes(2);
      expect(held(destinationsStore)).toEqual(before);
    });
  }

  for (const [what, answer] of [['a lost answer', fail(504)], ['a refusal', fail(422)]] as const) {
    it(`reportArrival, ${what}: the store's error and limit as they were`, async () => {
      await destinationsStore.reportArrival(DEST, h.CIRCLE, h.ACCOUNT);
      expect(await kept()).toHaveLength(1);
      const before = await destinationsBefore();
      h.apiGet.mockResolvedValue(ok([{ id: DEST, circle_id: h.CIRCLE, status: 'active' }]));
      h.apiPost.mockResolvedValueOnce(answer);
      await run();
      expect(h.apiPost).toHaveBeenCalledTimes(2);
      expect(held(destinationsStore)).toEqual(before);
    });
  }

  it('shareWithCircle, done, its list then read and failing: the store\'s error as it was', async () => {
    placesStore.clearErrors();
    h.apiGet.mockResolvedValueOnce(ok([row()]));
    await placesStore.fetchPlaces();
    expect(await placesStore.shareWithCircle(PLACE, h.CIRCLE)).toBe(KEPT);
    h.apiGet.mockResolvedValueOnce({ success: false, error: 'the list failed before', status: 500 });
    await placesStore.fetchPlaces();
    const before = held(placesStore);
    expect(before.error).toContain('the list failed before');
    h.current.add(h.CIRCLE);
    let shared = false;
    h.apiGet.mockImplementation(async () => (shared ? Promise.reject(new Error('the list failed after')) : ok([row()])));
    h.apiPost.mockImplementationOnce(async () => {
      shared = true;
      return ok(undefined);
    });
    await run();
    expect(h.apiPost).toHaveBeenCalledTimes(1);
    expect(await kept()).toEqual([]);
    expect(held(placesStore)).toEqual(before);
  });
});
