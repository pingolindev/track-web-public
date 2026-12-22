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
 * The kept place and alert changes on the web, through the store functions the dialogs
 * call (`updatePlace`, `createAlert`, `createCircleWideAlert`,
 * `createSafetyRule`, `updateRule`, `createInactivityAlert`):
 *  - queued, not refused: behind the circle each keeps a change with its
 *    inputs, and seals, hashes and sends nothing while behind;
 *  - runs when current, once, through the same function, with the change's
 *    id as `client_request_id` on the creates;
 *  - the re-checks and the lines shown for these kinds;
 *  - a new alert on a personal place waits for the
 *    alert's circle, not the personal key.
 */

const h = vi.hoisted(() => ({
  ACCOUNT: '11111111-1111-4111-8111-111111111111',
  MEMBER: '33333333-3333-4333-8333-333333333333',
  CIRCLE: 'c1c1c1c1-0000-4000-8000-000000000001',
  SELF: '00000000-0000-0000-0000-000000000000',
  current: new Set<string>(),
  /** Runs after each wait for a circle's key: a test's way to make the circle fall behind mid-save. */
  afterAwait: null as null | (() => void),
  /** Every seal and keyed hash, recorded when asked for (even one that then fails). */
  sealed: [] as Array<[string, string]>,
  hashed: [] as string[],
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
}));

/** "Ciphertext" that the fake decrypt reads back: `enc:` + the plaintext. */
const seal = (keyId: string, data: string, tag: string) => {
  h.sealed.push([tag, data]);
  if (keyId !== h.SELF && !h.current.has(keyId)) throw new Error(`Circle key not found: ${keyId}`);
  return { nonce: `${tag}-n`, ciphertext: `enc:${data}` };
};
const open = (blob: { ciphertext: string }) => (blob.ciphertext.startsWith('enc:') ? blob.ciphertext.slice(4) : '');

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
  hasAuthoritativeSigningKey: () => true,
  encryptDataV2: (keyId: string, data: string, tag: string) => seal(keyId, data, tag),
  decryptDataV2: (_k: string, blob: { ciphertext: string }) => open(blob),
  encryptData: (keyId: string, data: string) => seal(keyId, data, 'v1'),
  decryptData: (_k: string, blob: { ciphertext: string }) => open(blob),
  encryptWithPlaceKeyV2: (_pk: string, data: string, tag: string) => {
    h.sealed.push([tag, data]);
    return { nonce: `${tag}-n`, ciphertext: `enc:${data}` };
  },
  decryptWithPlaceKeyV2: (_pk: string, blob: { ciphertext: string }) => open(blob),
  unwrapPlaceKey: () => 'k'.repeat(64),
  wrapPlaceKey: () => ({ wrappedKey: 'w'.repeat(96), wrappedKeyNonce: 'n'.repeat(48) }),
  generatePlaceKey: () => 'k'.repeat(64),
  computeEventTypeHash: (keyId: string, event: string) => {
    h.hashed.push(`${keyId}:${event}`);
    if (!h.current.has(keyId)) throw new Error('Circle key not found');
    return `${event}-hash`;
  },
  deriveUserPseudonym: () => 'pseudonym',
}));

vi.mock('../lib/circleKeyHeal', () => ({
  awaitCircleKey: async (id: string) => {
    const held = id === h.SELF || h.current.has(id);
    h.afterAwait?.();
    return held;
  },
  ensureCircleKey: async (id: string) => h.current.has(id),
  CIRCLE_NOT_OPEN_HERE: 'not open here',
  PERSONAL_NOT_OPEN_HERE: 'personal not open here',
  notOpenHere: () => 'not open here',
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: h.apiGet,
  apiPost: h.apiPost,
  apiPut: h.apiPut,
  apiDelete: h.apiDelete,
  apiFetch: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  isTransientFailure: (r: { success?: boolean; status?: number }) =>
    !r.success && (r.status === undefined || r.status === 0 || r.status === 429 || r.status >= 500),
  formatApiError: (e: unknown) => String(e),
  withRetries: (f: () => unknown) => f(),
}));

vi.mock('./auth', () => ({
  authStore: { user: () => ({ id: h.ACCOUNT, email: 'me@example.com' }), keysLoaded: () => true },
}));

import { placesStore, readPlaceRows } from './places';
import { placeAlertsStore, refusalReason } from './placeAlerts';
import { alertsStore } from './alerts';
import { KEPT, pendingChangesStore, __setPendingChangesOnForTests, noteCircleList } from './pendingChanges';
import { MemoryPendingStorage } from '../lib/pending/storage';
import type { Sealer } from '../lib/pending/records';
import type { PendingChange } from '../lib/pending/model';
import { rulePushes } from '../lib/alertRuleDelivery';

const { ACCOUNT, MEMBER, CIRCLE } = h;
const PLACE = 'p1p1p1p1-0000-4000-8000-000000000001';

const plainSealer: Sealer = {
  seal: (domain, bind, plaintext) => ({ nonce: 'n', ciphertext: JSON.stringify({ ad: [domain, bind.account, bind.id, bind.extra], p: plaintext }) }),
  open: (domain, bind, sealed) => {
    const o = JSON.parse(sealed.ciphertext);
    return JSON.stringify(o.ad) === JSON.stringify([domain, bind.account, bind.id, bind.extra]) ? o.p : null;
  },
};

let storage: MemoryPendingStorage;
const kept = async (): Promise<PendingChange[]> => pendingChangesStore.__engine.load(ACCOUNT);
const notices = async () => (await pendingChangesStore.__engine.notices(ACCOUNT)).map((n) => n.line.key);
const run = () => pendingChangesStore.__engine.runAll();
const ok = <T,>(data: T) => ({ success: true, data });
const fail = (status: number, errorCode?: string) => ({ success: false, error: 'server words', status, errorCode });
const enc = (v: string) => ({ nonce: 'n', ciphertext: `enc:${v}` });

/** What the server lists: places, place alerts, rules, members. */
const server = {
  places: [] as Array<Record<string, unknown>>,
  placeAlerts: [] as Array<Record<string, unknown>>,
  rules: [] as Array<Record<string, unknown>>,
  inactivity: [] as Array<Record<string, unknown>>,
  members: [ACCOUNT, MEMBER],
};
/** An older place owned by the circle (circle-key direct), as the server lists it. */
const circlePlace = (name = 'Gym', notes = 'bring a towel') => ({
  id: PLACE, circle_id: CIRCLE, encrypted_name: enc(name), encrypted_notes: enc(notes),
  encrypted_location: enc(JSON.stringify({ latitude: 51.5, longitude: -0.12 })),
  radius_meters: 150, icon: 'gym', color: '#123456', created_day_bucket: 1, updated_day_bucket: 1, shared_circles: [],
});
/** One of this person's own places (a key of its own), shared with `shared`. */
const personalPlace = (shared: string[]) => ({
  id: PLACE, circle_id: null, encrypted_name: enc('Home'), encrypted_location: enc(JSON.stringify({ latitude: 1, longitude: 2 })),
  radius_meters: 100, icon: null, color: null, created_day_bucket: 1, updated_day_bucket: 1, shared_circles: shared,
  wrapped_key: 'aa', wrapped_key_nonce: 'bb',
});

beforeEach(async () => {
  storage = new MemoryPendingStorage();
  pendingChangesStore.__setStorageForTests(storage, plainSealer);
  __setPendingChangesOnForTests(true);
  noteCircleList([CIRCLE]);
  h.current.clear();
  h.sealed.length = 0;
  h.hashed.length = 0;
  server.places = [];
  server.placeAlerts = [];
  server.rules = [];
  server.inactivity = [];
  server.members = [ACCOUNT, MEMBER];
  h.afterAwait = null;
  for (const m of [h.apiGet, h.apiPost, h.apiPut, h.apiDelete]) m.mockReset();
  h.apiGet.mockImplementation(async (url: string) => {
    const path = url.split('?')[0];
    if (path === '/api/v1/places') return ok(server.places);
    if (path === '/api/v1/place-alerts') return ok(server.placeAlerts);
    if (path === '/api/v1/alert-rules') return ok({ items: server.rules, next_cursor: null, has_more: false });
    if (path === '/api/v1/inactivity-alerts') return ok(server.inactivity);
    if (url.startsWith(`/api/v1/circles/${CIRCLE}/members`)) {
      return ok({ items: server.members.map((id) => ({ user_id: id, role: id === ACCOUNT ? 'owner' : 'member' })), has_more: false });
    }
    return ok([]);
  });
  h.apiPost.mockResolvedValue(ok('new-id'));
  h.apiPut.mockResolvedValue(ok(undefined));
});

afterEach(() => {
  __setPendingChangesOnForTests(null);
});

/** The places the dialogs read, as this browser last read them (with every key it holds). */
const readPlaces = async (row: Record<string, unknown>) => {
  server.places = [row];
  await placesStore.fetchPlaces();
  h.sealed.length = 0;
};

describe('edit an older circle-owned place', () => {
  const edit = { name: 'Gym', lat: 51.5, lng: -0.12, radiusMeters: 150, address: '', notes: 'no towel', icon: 'gym', color: '#123456', circleId: CIRCLE, userId: ACCOUNT };

  it('behind: only what changed is kept, with the place as shown; nothing sealed or sent', async () => {
    h.current.add(CIRCLE);
    await readPlaces(circlePlace());
    h.current.delete(CIRCLE);
    expect(await placesStore.updatePlace(PLACE, edit)).toBe(KEPT);
    expect(h.sealed).toEqual([]);
    expect(h.apiPut).not.toHaveBeenCalled();
    const [c] = await kept();
    expect(c).toMatchObject({ kind: 'editPlace', circleId: CIRCLE, inputs: { placeId: PLACE, fields: { notes: 'no towel' } } });
    expect(c.seen).toMatchObject({ name: 'Gym', notes: 'bring a towel', radiusMeters: 150 });
  });

  it('current and unchanged: saved once, the change laid over the place as it is', async () => {
    h.current.add(CIRCLE);
    await readPlaces(circlePlace());
    h.current.delete(CIRCLE);
    await placesStore.updatePlace(PLACE, edit);
    h.current.add(CIRCLE);
    await run();
    expect(h.apiPut).toHaveBeenCalledTimes(1);
    const [url, body] = h.apiPut.mock.calls[0];
    expect(url).toBe(`/api/v1/places/${PLACE}`);
    expect(body.encrypted_notes).toEqual({ nonce: 'notes-n', ciphertext: 'enc:no towel' });
    expect(body.encrypted_name).toEqual({ nonce: 'name-n', ciphertext: 'enc:Gym' });
    expect(await kept()).toEqual([]);
  });

  it('run: the places are read again just before the save, and only what the edit changed is laid over them', async () => {
    h.current.add(CIRCLE);
    await readPlaces(circlePlace());
    h.current.delete(CIRCLE);
    await placesStore.updatePlace(PLACE, edit);
    // Moved on another device between the re-check's read and the save's own.
    const moved = { ...circlePlace(), encrypted_location: enc(JSON.stringify({ latitude: 52.5, longitude: 13.4 })) };
    let reads = 0;
    const table = h.apiGet.getMockImplementation()!;
    h.apiGet.mockImplementation(async (url: string) => {
      if (url.split('?')[0] === '/api/v1/places') return ok([reads++ === 0 ? circlePlace() : moved]);
      return table(url);
    });
    h.current.add(CIRCLE);
    await run();
    const [, body] = h.apiPut.mock.calls[0];
    expect(JSON.parse(body.encrypted_location.ciphertext.slice('enc:'.length))).toMatchObject({ latitude: 52.5, longitude: 13.4 });
    expect(body.encrypted_address).toBeUndefined();
    expect(body.encrypted_notes).toEqual({ nonce: 'notes-n', ciphertext: 'enc:no towel' });
  });

  it('two edits while behind keep what each changed: both go out, the first is not undone by the second', async () => {
    h.current.add(CIRCLE);
    await readPlaces(circlePlace());
    h.current.delete(CIRCLE);
    await placesStore.updatePlace(PLACE, edit);
    // The dialog, opened again, still shows the place as it was: only the name changes this time.
    await placesStore.updatePlace(PLACE, { ...edit, name: 'Gym (new)', notes: 'bring a towel' });
    const all = await kept();
    expect(all).toHaveLength(1);
    expect(all[0].inputs.fields).toEqual({ notes: 'no towel', name: 'Gym (new)' });
    h.current.add(CIRCLE);
    await run();
    const [, body] = h.apiPut.mock.calls[0];
    expect(body.encrypted_name).toEqual({ nonce: 'name-n', ciphertext: 'enc:Gym (new)' });
    expect(body.encrypted_notes).toEqual({ nonce: 'notes-n', ciphertext: 'enc:no towel' });
  });

  it('changed on another device meanwhile: the "changed on another device" line, nothing sent; deleted: the "deleted" line', async () => {
    h.current.add(CIRCLE);
    await readPlaces(circlePlace());
    h.current.delete(CIRCLE);
    await placesStore.updatePlace(PLACE, edit);
    server.places = [circlePlace('Gym', 'lockers downstairs')];
    h.current.add(CIRCLE);
    await run();
    expect(h.apiPut).not.toHaveBeenCalled();
    expect(await notices()).toEqual(['pending.placeChangedMeanwhile']);

    await readPlaces(circlePlace());
    h.current.delete(CIRCLE);
    await placesStore.updatePlace(PLACE, edit);
    server.places = [];
    h.current.add(CIRCLE);
    await run();
    expect(await notices()).toEqual(['pending.placeChangedMeanwhile', 'pending.deletedPlace']);
  });
});

describe('a new place alert', () => {
  const alertParams = { placeId: PLACE, targetUserId: MEMBER, targetName: 'Sam', alertOnArrival: true, alertOnDeparture: false, isRecurring: true };

  it('a personal place shared with a circle this browser is behind on: kept — no alert without its circle and hash', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    expect(await placeAlertsStore.createAlert(alertParams)).toBe(KEPT);
    expect(h.hashed).toEqual([]);
    expect(h.sealed).toEqual([]);
    expect(h.apiPost).not.toHaveBeenCalled();
    const [c] = await kept();
    expect(c).toMatchObject({ kind: 'placeAlert', circleId: CIRCLE, inputs: { placeId: PLACE, targetUserId: MEMBER, alertOnArrival: true } });
  });

  it('current: created once, routed through the circle and hashed under its key, with the change as its request id', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    await placeAlertsStore.createAlert(alertParams);
    const [c] = await kept();
    h.current.add(CIRCLE);
    await run();
    const posts = h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/place-alerts');
    expect(posts).toHaveLength(1);
    expect(posts[0][1]).toMatchObject({ circle_id: CIRCLE, client_request_id: c.id, arrival_hash: 'arrival-hash', enter_type_hash: 'enter-hash' });
    expect(await kept()).toEqual([]);
  });

  it('the member left: the "no longer in the circle" line; an identical alert already there: done quietly; the place unshared: the "deleted" line', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    await placeAlertsStore.createAlert(alertParams);
    server.members = [ACCOUNT];
    h.current.add(CIRCLE);
    await run();
    expect(await notices()).toEqual(['pending.memberLeft']);

    h.current.delete(CIRCLE);
    await placeAlertsStore.createAlert(alertParams);
    server.members = [ACCOUNT, MEMBER];
    server.placeAlerts = [{
      id: 'a1', place_id: PLACE, user_id: ACCOUNT, circle_id: CIRCLE, encrypted_target_user_id: enc(MEMBER),
      alert_on_arrival: true, alert_on_departure: false, active_days: null, active_start_time: null, active_end_time: null,
      is_overnight: false, notify_push: true, notify_email: false, notify_sms: false, is_recurring: true, is_active: true,
      expires_at: null, day_bucket: 1,
    }];
    h.current.add(CIRCLE);
    await run();
    expect(await kept()).toEqual([]);
    expect(h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/place-alerts')).toEqual([]);
    expect(await notices()).toEqual(['pending.memberLeft']);

    h.current.delete(CIRCLE);
    await placeAlertsStore.createAlert(alertParams);
    server.places = [personalPlace([])];
    h.current.add(CIRCLE);
    await run();
    expect(await notices()).toEqual(['pending.memberLeft', 'pending.deletedPlace']);
  });

  it('a circle-wide alert on a new place whose one share is kept too: the alert is kept in that circle and goes out after the share', async () => {
    await readPlaces(personalPlace([]));
    expect(await placesStore.shareWithCircle(PLACE, CIRCLE)).toBe(KEPT);
    expect(await placeAlertsStore.createCircleWideAlert({ placeId: PLACE, alertOnArrival: true, alertOnDeparture: true })).toBe(KEPT);
    expect((await kept()).map((c) => [c.kind, c.circleId])).toEqual([['sharePlace', CIRCLE], ['circlePlaceAlert', CIRCLE]]);

    h.current.add(CIRCLE);
    const order: string[] = [];
    h.apiPost.mockImplementation(async (url: string) => {
      order.push(url);
      if (url === `/api/v1/places/${PLACE}/share`) server.places = [personalPlace([CIRCLE])];
      return ok('new-id');
    });
    await run();
    expect(order).toEqual([`/api/v1/places/${PLACE}/share`, '/api/v1/place-alerts']);
    const body = h.apiPost.mock.calls[1][1];
    expect(body).toMatchObject({ circle_id: CIRCLE, target_user_id: null, departure_hash: 'departure-hash' });
    expect(await kept()).toEqual([]);
  });

  it('a limit: the "limit" line, never the server\'s words', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    await placeAlertsStore.createCircleWideAlert({ placeId: PLACE, alertOnArrival: true, alertOnDeparture: false });
    h.current.add(CIRCLE);
    h.apiPost.mockResolvedValue({ ...fail(402, 'quota_place_alerts_exceeded'), quota: { resource: 'place_alerts', is_count_limit: true, current: 5, limit: 5, tier: 'free' } });
    await run();
    const all = await pendingChangesStore.__engine.notices(ACCOUNT);
    expect(all.map((n) => n.line.key)).toEqual(['pending.limitReached']);
    expect(JSON.stringify(all)).not.toContain('server words');
  });

  it('with the switch off, it is refused as today', async () => {
    __setPendingChangesOnForTests(false);
    await readPlaces(personalPlace([CIRCLE]));
    expect(await placeAlertsStore.createAlert(alertParams)).toBeNull();
    expect(placeAlertsStore.error()).toBe('not open here');
    expect(await kept()).toEqual([]);
  });
});

describe('the place dialog\'s alert save: a kept create never lets it delete what it replaces', () => {
  const alertRow = (id: string, target: string | null) => ({
    id, place_id: PLACE, user_id: ACCOUNT, circle_id: CIRCLE, encrypted_target_user_id: enc(target ?? 'all'),
    alert_on_arrival: true, alert_on_departure: false, active_days: null, active_start_time: null, active_end_time: null,
    is_overnight: false, notify_push: true, notify_email: false, notify_sms: false, is_recurring: true, is_active: true,
    expires_at: null, day_bucket: 1,
  });
  const deletes = () => h.apiDelete.mock.calls.map(([u]) => u);

  it('replacing the alerts while behind their circle: nothing deleted, nothing kept — refused as before; the current alerts stay', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    h.apiDelete.mockResolvedValue(ok(undefined));
    const outcome = await placeAlertsStore.saveAlertsForPlace(PLACE, {
      remove: ['a1'],
      create: [{ targetUserId: MEMBER, targetName: 'Sam', alertOnArrival: true, alertOnDeparture: false, isRecurring: true }],
    });
    expect(outcome).toBe('behind');
    expect(deletes()).toEqual([]);
    expect(await kept()).toEqual([]);
    expect(h.apiPost).not.toHaveBeenCalled();
  });

  it('…current: the old ones go, then the new ones are made — never kept', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    h.current.add(CIRCLE);
    h.apiDelete.mockResolvedValue(ok(undefined));
    const outcome = await placeAlertsStore.saveAlertsForPlace(PLACE, {
      remove: ['a1'],
      create: [{ alertOnArrival: true, alertOnDeparture: true, isRecurring: true }],
    });
    expect(outcome).toBe('done');
    expect(deletes()).toEqual(['/api/v1/place-alerts/a1']);
    expect(h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/place-alerts')).toHaveLength(1);
    expect(await kept()).toEqual([]);
  });

  it('…the replacements are made FIRST: if one fails, the old alerts stay (an alert twice, never none)', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    h.current.add(CIRCLE);
    h.apiDelete.mockResolvedValue(ok(undefined));
    h.apiPost.mockResolvedValue(fail(500));
    const outcome = await placeAlertsStore.saveAlertsForPlace(PLACE, {
      remove: ['a1'],
      create: [{ alertOnArrival: true, alertOnDeparture: true, isRecurring: true }],
    });
    expect(outcome).toBe('failed');
    expect(deletes()).toEqual([]);
  });

  it('…and if the circle falls behind right after the check, the replacements are refused, never kept, and nothing is deleted', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    h.current.add(CIRCLE);
    h.apiDelete.mockResolvedValue(ok(undefined));
    h.afterAwait = () => {
      h.afterAwait = null;
      h.current.delete(CIRCLE); // a rotation's key is on its way the moment the save checked
    };
    const outcome = await placeAlertsStore.saveAlertsForPlace(PLACE, {
      remove: ['a1'],
      create: [{ alertOnArrival: true, alertOnDeparture: true, isRecurring: true }],
    });
    expect(outcome).toBe('failed');
    expect(await kept()).toEqual([]);
    expect(deletes()).toEqual([]);
  });

  it('only new alerts, behind: kept; if one of them can\'t be, the ones this save kept go with it', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, {
      remove: [],
      create: [{ targetUserId: MEMBER, alertOnArrival: true, alertOnDeparture: false }],
    })).toBe('kept');
    expect(await kept()).toHaveLength(1);
    // 19 more waiting fill the circle's 20: of two new ones, the second can't be kept.
    for (let i = 0; i < 18; i++) await placesStore.shareWithCircle(`${PLACE.slice(0, -2)}${String(i).padStart(2, '0')}`, CIRCLE);
    expect(await kept()).toHaveLength(19);
    const outcome = await placeAlertsStore.saveAlertsForPlace(PLACE, {
      remove: [],
      create: [
        { targetUserId: MEMBER, alertOnArrival: false, alertOnDeparture: true },
        { targetUserId: ACCOUNT, alertOnArrival: false, alertOnDeparture: true },
      ],
    });
    expect(outcome).toBe('tooMany');
    expect(await kept()).toHaveLength(19);
    expect(h.apiPost).not.toHaveBeenCalled();
    expect(deletes()).toEqual([]);
  });

  it('two per-person alerts, switched to one for the whole circle while behind → both stay, nothing kept; once current, the same save replaces them', async () => {
    server.placeAlerts = [alertRow('a1', MEMBER), alertRow('a2', ACCOUNT)];
    h.current.add(CIRCLE);
    await readPlaces(personalPlace([CIRCLE]));
    await placeAlertsStore.fetchAlerts();
    h.current.delete(CIRCLE);
    h.apiDelete.mockResolvedValue(ok(undefined));
    const save = () => placeAlertsStore.saveAlertsForPlace(PLACE, {
      remove: placeAlertsStore.getAlertsForPlace(PLACE).map((a) => a.id),
      create: [{ alertOnArrival: true, alertOnDeparture: false, isRecurring: true }],
    });
    expect(await save()).toBe('behind');
    expect(deletes()).toEqual([]);
    expect(h.apiPost).not.toHaveBeenCalled();
    expect(await kept()).toEqual([]);
    expect(placeAlertsStore.getAlertsForPlace(PLACE).map((a) => a.id).sort()).toEqual(['a1', 'a2']);

    h.current.add(CIRCLE);
    expect(await save()).toBe('done');
    expect(deletes().sort()).toEqual(['/api/v1/place-alerts/a1', '/api/v1/place-alerts/a2']);
    const creates = h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/place-alerts');
    expect(creates).toHaveLength(1);
    expect(creates[0][1]).toMatchObject({ target_user_id: null, circle_id: CIRCLE });
  });
});

/**
 * The place dialog's "Alert me when members enter or leave" opens on
 * hasAlertsForPlace, the rule the place's bell uses: your alerts for the place,
 * made (on or paused) or kept to go out. The place's alerts_enabled is anyone's
 * active alert, so it would tick the box for another member's alert and untick
 * it for a paused one of yours. Turning the alerts off takes the kept ones too.
 */
describe('one rule for "you have alerts for this place": the bell and the dialog\'s box', () => {
  const OTHER_PLACE = 'p2p2p2p2-0000-4000-8000-000000000002';
  const alertRow = (id: string, isActive: boolean, placeId = PLACE) => ({
    id, place_id: placeId, user_id: ACCOUNT, circle_id: CIRCLE, encrypted_target_user_id: enc('all'),
    alert_on_arrival: true, alert_on_departure: false, active_days: null, active_start_time: null, active_end_time: null,
    is_overnight: false, notify_push: true, notify_email: false, notify_sms: false, is_recurring: true, is_active: isActive,
    expires_at: null, day_bucket: 1,
  });
  // The stores are this page's singletons: start from no alerts, and a kept
  // list read from this test's (fresh) storage.
  beforeEach(async () => {
    placeAlertsStore.clearAlerts();
    await pendingChangesStore.refresh();
  });
  const keepOne = async () => {
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, {
      remove: [],
      create: [{ alertOnArrival: true, alertOnDeparture: false, isRecurring: true }],
    })).toBe('kept');
    await pendingChangesStore.refresh();
  };

  it('none: no. Yours, on or PAUSED: yes. Only for another place: no', async () => {
    h.current.add(CIRCLE);
    await readPlaces(personalPlace([CIRCLE]));
    server.placeAlerts = [];
    await placeAlertsStore.fetchAlerts();
    expect(placeAlertsStore.hasAlertsForPlace(PLACE)).toBe(false);
    server.placeAlerts = [alertRow('a1', true)];
    await placeAlertsStore.fetchAlerts();
    expect(placeAlertsStore.hasAlertsForPlace(PLACE)).toBe(true);
    // Paused with the list's Disable: still yours, so the box stays ticked.
    server.placeAlerts = [alertRow('a1', false)];
    await placeAlertsStore.fetchAlerts();
    expect(placeAlertsStore.hasAlertsForPlace(PLACE)).toBe(true);
    server.placeAlerts = [alertRow('a2', true, OTHER_PLACE)];
    await placeAlertsStore.fetchAlerts();
    expect(placeAlertsStore.hasAlertsForPlace(PLACE)).toBe(false);
  });

  it('a new alert kept to go out counts too', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    await keepOne();
    expect(placeAlertsStore.hasAlertsForPlace(PLACE)).toBe(true);
    expect(placeAlertsStore.hasAlertsForPlace(OTHER_PLACE)).toBe(false);
  });

  it('turning the place\'s alerts off cancels the ones kept for it: none goes out later, and the box opens unticked', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    await keepOne();
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: [], create: [] })).toBe('done');
    expect(await kept()).toEqual([]);
    await pendingChangesStore.refresh();
    expect(placeAlertsStore.hasAlertsForPlace(PLACE)).toBe(false);
    h.current.add(CIRCLE);
    await run();
    expect(h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/place-alerts')).toHaveLength(0);
  });

  it('…with one made as well: both go', async () => {
    h.current.add(CIRCLE);
    await readPlaces(personalPlace([CIRCLE]));
    server.placeAlerts = [alertRow('a1', true)];
    await placeAlertsStore.fetchAlerts();
    h.current.delete(CIRCLE);
    await keepOne();
    h.apiDelete.mockResolvedValue(ok(undefined));
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: ['a1'], create: [] })).toBe('done');
    expect(h.apiDelete.mock.calls.map(([u]) => u)).toEqual(['/api/v1/place-alerts/a1']);
    expect(await kept()).toEqual([]);
    await pendingChangesStore.refresh();
    expect(placeAlertsStore.hasAlertsForPlace(PLACE)).toBe(false);
  });

  it('…but one already being sent can\'t be stopped: a failed turn-off, which the dialog says, not "saved"', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    await keepOne();
    const [c] = await kept();
    await storage.update(ACCOUNT, c.id, (cur) => (cur ? { put: { ...cur, state: 'running' } } : null));
    await pendingChangesStore.refresh();
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: [], create: [] })).toBe('failed');
    expect(placeAlertsStore.removalFailed()).toBe('off');
  });
});

describe('"left" and "deleted" only from lists read whole', () => {
  const alertParams = { placeId: PLACE, targetUserId: MEMBER, targetName: 'Sam', alertOnArrival: true, alertOnDeparture: false, isRecurring: true };

  it('a member the server lists but this browser doesn\'t show (hidden here) is still in the circle: not "left"', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    await placeAlertsStore.createAlert(alertParams);
    // The server's roster lists them (nothing here confirms them: they would be hidden in the member list).
    server.members = [ACCOUNT, MEMBER];
    h.current.add(CIRCLE);
    await run();
    expect(await notices()).toEqual([]);
    expect(h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/place-alerts')).toHaveLength(1);
  });

  it('a roster that never loaded: it waits, nothing "left"', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    await placeAlertsStore.createAlert(alertParams);
    h.current.add(CIRCLE);
    const real = h.apiGet.getMockImplementation()!;
    h.apiGet.mockImplementation(async (url: string) => (url.startsWith(`/api/v1/circles/${CIRCLE}/members`) ? fail(503) : real(url)));
    await run();
    expect(await kept()).toHaveLength(1);
    expect(await notices()).toEqual([]);
  });

  it('a places refresh that failed: it waits, nothing "deleted"', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    await placeAlertsStore.createAlert(alertParams);
    h.current.add(CIRCLE);
    const real = h.apiGet.getMockImplementation()!;
    h.apiGet.mockImplementation(async (url: string) => (url.startsWith('/api/v1/places') ? fail(502) : real(url)));
    await run();
    expect(await kept()).toHaveLength(1);
    expect(await notices()).toEqual([]);
  });

  it('a place deleted while the pages are read shifts the rest: the one at the page boundary is still seen', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    await placeAlertsStore.createAlert(alertParams);
    h.current.add(CIRCLE);
    // 100 others, then ours at index 100. Right after the first page is read,
    // one of the first page's places is deleted: ours moves to index 99.
    const others = Array.from({ length: 100 }, (_, i) => ({ ...personalPlace([]), id: `f0f0f0f0-0000-4000-8000-${String(i).padStart(12, '0')}` }));
    let rows = [...others, personalPlace([CIRCLE])];
    const real = h.apiGet.getMockImplementation()!;
    h.apiGet.mockImplementation(async (url: string) => {
      if (!url.startsWith('/api/v1/places')) return real(url);
      const q = new URLSearchParams(url.split('?')[1] ?? '');
      const offset = Number(q.get('offset') ?? 0);
      const limit = Number(q.get('limit') ?? 50);
      const page = rows.slice(offset, offset + limit);
      if (offset === 0) rows = rows.slice(1);
      return ok(page);
    });
    await run();
    expect(await notices()).toEqual([]);
    expect(h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/place-alerts')).toHaveLength(1);
  });

  it('one whole read already sees the place at a page boundary when another is deleted mid-read: the pages overlap', async () => {
    const others = Array.from({ length: 100 }, (_, i) => ({ ...personalPlace([]), id: `f0f0f0f0-0000-4000-8000-${String(i).padStart(12, '0')}` }));
    let rows = [...others, personalPlace([CIRCLE])];
    h.apiGet.mockImplementation(async (url: string) => {
      const q = new URLSearchParams(url.split('?')[1] ?? '');
      const offset = Number(q.get('offset') ?? 0);
      const page = rows.slice(offset, offset + Number(q.get('limit') ?? 50));
      if (offset === 0) rows = rows.slice(1);
      return ok(page);
    });
    const all = await readPlaceRows();
    expect(all?.some((r) => r.id === PLACE)).toBe(true);
    expect(new Set(all?.map((r) => r.id)).size).toBe(all?.length);
  });

  it('a place on the list\'s SECOND page is still there: not "deleted"', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    await placeAlertsStore.createAlert(alertParams);
    h.current.add(CIRCLE);
    const filler = Array.from({ length: 100 }, (_, i) => ({ ...personalPlace([]), id: `f0f0f0f0-0000-4000-8000-${String(i).padStart(12, '0')}` }));
    const real = h.apiGet.getMockImplementation()!;
    h.apiGet.mockImplementation(async (url: string) => {
      if (!url.startsWith('/api/v1/places')) return real(url);
      return ok(url.includes('offset=0') ? filler : [personalPlace([CIRCLE])]);
    });
    await run();
    expect(await notices()).toEqual([]);
    expect(h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/place-alerts')).toHaveLength(1);
  });
});

describe('alert rules', () => {
  const battery = { circleId: CIRCLE, targetUserId: MEMBER, targetName: 'Sam', ruleType: 'low_battery' as const, conditions: { threshold: 15 }, notifyPush: true, notifyEmail: false };
  const ruleRow = (threshold: number, extra: Record<string, unknown> = {}) => ({
    id: 'r1', user_id: ACCOUNT, circle_id: CIRCLE, rule_type: 'low_battery', is_active: true, notify_push: true, notify_email: false,
    notify_sms: false, cooldown_minutes: 30, encrypted_conditions: enc(JSON.stringify({ threshold })), conditions: {},
    encrypted_target_user_id: enc(MEMBER), day_bucket: 1, ...extra,
  });

  it('a battery alert behind: kept, nothing sealed; current: created once with the change as its request id', async () => {
    expect(await alertsStore.createSafetyRule(battery)).toBe(KEPT);
    expect(h.sealed).toEqual([]);
    expect(h.apiPost).not.toHaveBeenCalled();
    const [c] = await kept();
    expect(c).toMatchObject({ kind: 'batteryAlert', inputs: { targetUserId: MEMBER, ruleType: 'low_battery', conditions: { threshold: 15 } } });
    h.current.add(CIRCLE);
    await run();
    const posts = h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/alert-rules');
    expect(posts).toHaveLength(1);
    expect(posts[0][1]).toMatchObject({ circle_id: CIRCLE, client_request_id: c.id, conditions: {} });
    expect(await kept()).toEqual([]);
  });

  it('a battery alert: an identical rule already there: done quietly; the member left: the "no longer in the circle" line', async () => {
    await alertsStore.createSafetyRule(battery);
    server.rules = [ruleRow(15)];
    h.current.add(CIRCLE);
    await run();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual([]);
    expect(h.apiPost).not.toHaveBeenCalled();

    h.current.delete(CIRCLE);
    await alertsStore.createSafetyRule(battery);
    server.rules = [];
    server.members = [ACCOUNT];
    h.current.add(CIRCLE);
    await run();
    expect(await notices()).toEqual(['pending.memberLeft']);
  });

  it('an alert change behind: only the changed threshold is kept, with the rule as seen; current and unchanged: laid over it, once', async () => {
    h.current.add(CIRCLE);
    server.rules = [ruleRow(20)];
    await alertsStore.fetchRules();
    h.current.delete(CIRCLE);
    h.sealed.length = 0;
    const res = await alertsStore.updateRule('r1', { ...battery, conditions: { threshold: 10 }, notifySms: false });
    expect(res).toBe(KEPT);
    expect(h.sealed).toEqual([]);
    const [c] = await kept();
    expect(c).toMatchObject({ kind: 'alertChange', inputs: { ruleId: 'r1', fields: { conditions: { threshold: 10 } } } });
    expect((c.inputs.fields as Record<string, unknown>).notifyPush).toBeUndefined();
    expect(c.seen).toMatchObject({ targetUserId: MEMBER, conditions: { threshold: 20 }, notifyEmail: false });

    h.current.add(CIRCLE);
    await run();
    expect(h.apiPut).toHaveBeenCalledTimes(1);
    const [url, body] = h.apiPut.mock.calls[0];
    expect(url).toBe('/api/v1/alert-rules/r1');
    expect(body).toMatchObject({ notify_email: false, encrypted_conditions: { ciphertext: `enc:${JSON.stringify({ threshold: 10 })}` } });
    expect(await kept()).toEqual([]);
  });

  it('an alert change: changed on another device after it was kept: never overwritten, and the line says so in its alert form', async () => {
    h.current.add(CIRCLE);
    server.rules = [ruleRow(20)];
    await alertsStore.fetchRules();
    h.current.delete(CIRCLE);
    await alertsStore.updateRule('r1', { ...battery, conditions: { threshold: 10 }, notifySms: false });
    server.rules = [ruleRow(20, { notify_email: true })];
    h.current.add(CIRCLE);
    await run();
    expect(h.apiPut).not.toHaveBeenCalled();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(['pending.alertChangedMeanwhile']);
  });

  it('an alert change: already what the change would make it (made on another device too): done, no request', async () => {
    h.current.add(CIRCLE);
    server.rules = [ruleRow(20)];
    await alertsStore.fetchRules();
    h.current.delete(CIRCLE);
    await alertsStore.updateRule('r1', { ...battery, conditions: { threshold: 10 }, notifySms: false });
    server.rules = [ruleRow(10)];
    h.current.add(CIRCLE);
    await run();
    expect(h.apiPut).not.toHaveBeenCalled();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual([]);
  });

  it('an alert change: a rule on the list\'s SECOND page is still there: not "deleted"', async () => {
    h.current.add(CIRCLE);
    server.rules = [ruleRow(20)];
    await alertsStore.fetchRules();
    h.current.delete(CIRCLE);
    await alertsStore.updateRule('r1', { ...battery, conditions: { threshold: 10 }, notifySms: false });
    h.current.add(CIRCLE);
    const real = h.apiGet.getMockImplementation()!;
    h.apiGet.mockImplementation(async (url: string) => {
      if (!url.startsWith('/api/v1/alert-rules')) return real(url);
      return url.includes('cursor=')
        ? ok({ items: [ruleRow(20)], next_cursor: null, has_more: false })
        : ok({ items: [ruleRow(30, { id: 'r0' })], next_cursor: 'page-2', has_more: true });
    });
    await run();
    expect(await notices()).toEqual([]);
    expect(h.apiPut).toHaveBeenCalledTimes(1);
  });

  it('an alert change: a rule list that can\'t be read whole says nothing: it waits', async () => {
    h.current.add(CIRCLE);
    server.rules = [ruleRow(20)];
    await alertsStore.fetchRules();
    h.current.delete(CIRCLE);
    await alertsStore.updateRule('r1', { ...battery, conditions: { threshold: 10 }, notifySms: false });
    h.current.add(CIRCLE);
    const real = h.apiGet.getMockImplementation()!;
    h.apiGet.mockImplementation(async (url: string) => (url.startsWith('/api/v1/alert-rules') ? fail(503) : real(url)));
    await run();
    expect(await kept()).toHaveLength(1);
    expect(await notices()).toEqual([]);
    expect(h.apiPut).not.toHaveBeenCalled();
  });

  it('an alert change: the rule deleted meanwhile: the "deleted" line ("the alert was deleted"), nothing sent', async () => {
    h.current.add(CIRCLE);
    server.rules = [ruleRow(20)];
    await alertsStore.fetchRules();
    h.current.delete(CIRCLE);
    await alertsStore.updateRule('r1', { ...battery, conditions: { threshold: 10 }, notifySms: false });
    server.rules = [];
    h.current.add(CIRCLE);
    await run();
    expect(h.apiPut).not.toHaveBeenCalled();
    expect(await notices()).toEqual(['pending.deletedAlert']);
  });

  it('an inactivity alert behind: kept instead of "Not done"; current: created once with the change as its request id', async () => {
    const params = { circleId: CIRCLE, targetUserId: MEMBER, targetName: 'Sam', timeoutMinutes: 120, isSelfAlert: false, notifyPush: true };
    expect(await alertsStore.createInactivityAlert(params)).toBe(KEPT);
    expect(alertsStore.error()).toBeNull();
    expect(h.sealed).toEqual([]);
    const [c] = await kept();
    h.current.add(CIRCLE);
    await run();
    const posts = h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/inactivity-alerts');
    expect(posts).toHaveLength(1);
    expect(posts[0][1]).toMatchObject({ circle_id: CIRCLE, client_request_id: c.id, timeout_minutes: 120 });
    expect(await kept()).toEqual([]);
  });

  it('a check-in rule: sent as one, never with back online; a kept one goes out as one too', async () => {
    h.current.add(CIRCLE);
    const params = {
      circleId: CIRCLE, targetUserId: MEMBER, timeoutMinutes: 720, isSelfAlert: false, notifyPush: true,
      notifyOnReturn: true, watches: 'check_in' as const,
    };
    await alertsStore.createInactivityAlert(params);
    let posts = h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/inactivity-alerts');
    expect(posts).toHaveLength(1);
    expect(posts[0][1]).toMatchObject({ watches: 'check_in', notify_on_return: false, timeout_minutes: 720 });

    h.apiPost.mockClear();
    h.current.delete(CIRCLE);
    expect(await alertsStore.createInactivityAlert(params)).toBe(KEPT);
    const [c] = await kept();
    expect(c.inputs).toMatchObject({ watches: 'check_in' });
    h.current.add(CIRCLE);
    await run();
    posts = h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/inactivity-alerts');
    expect(posts).toHaveLength(1);
    expect(posts[0][1]).toMatchObject({ watches: 'check_in', client_request_id: c.id });
  });

  it('a location rule says so, and both reads ask for check-in rules (the server leaves them out otherwise)', async () => {
    h.current.add(CIRCLE);
    await alertsStore.createInactivityAlert({ circleId: CIRCLE, targetUserId: MEMBER, timeoutMinutes: 120, isSelfAlert: false, notifyPush: true });
    const [post] = h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/inactivity-alerts');
    expect(post[1]).toMatchObject({ watches: 'location' });

    h.apiGet.mockClear();
    await alertsStore.fetchRules();
    await alertsStore.readRulesNow();
    const reads = h.apiGet.mock.calls.map(([u]) => u as string).filter((u) => u.startsWith('/api/v1/inactivity-alerts'));
    expect(reads.length).toBeGreaterThanOrEqual(2);
    for (const u of reads) expect(new URLSearchParams(u.split('?')[1]).get('include_check_in')).toBe('true');
  });

  it('a kept check-in rule is not "already there" because a location rule like it is', async () => {
    server.inactivity = [{
      id: 'i1', user_id: ACCOUNT, circle_id: CIRCLE, encrypted_target_user_id: { nonce: 'n', ciphertext: `enc:${MEMBER}` },
      timeout_hours: 12, is_self_alert: false, notify_push: true, notify_email: false, notify_on_return: false,
      cooldown_minutes: 60, is_active: true, day_bucket: 20000, watches: 'location',
    }];
    expect(await alertsStore.createInactivityAlert({
      circleId: CIRCLE, targetUserId: MEMBER, timeoutMinutes: 720, isSelfAlert: false, notifyPush: true, watches: 'check_in',
    })).toBe(KEPT);
    h.current.add(CIRCLE);
    await run();
    const posts = h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/inactivity-alerts');
    expect(posts).toHaveLength(1);
    expect(posts[0][1]).toMatchObject({ watches: 'check_in' });
  });

  it('an inactivity alert with the switch off: the "Not done" line, as today', async () => {
    __setPendingChangesOnForTests(false);
    const res = await alertsStore.createInactivityAlert({ circleId: CIRCLE, targetUserId: MEMBER, timeoutMinutes: 120, isSelfAlert: false, notifyPush: true });
    expect(res).toBeNull();
    expect(alertsStore.error()).toBe("Not done: this browser is still waiting to sync this circle's settings from another member.");
    expect(await kept()).toEqual([]);
  });

  it('a create whose earlier answer was lost is sent again with the SAME request id; its row gone (409): done', async () => {
    await alertsStore.createSafetyRule(battery);
    h.current.add(CIRCLE);
    h.apiPost.mockResolvedValueOnce(fail(504)).mockResolvedValueOnce(fail(409, 'request_already_done'));
    await run();
    const [c] = await kept();
    expect(c.lastOutcome).toBe('unanswered');
    await storage.update(ACCOUNT, c.id, (cur) => (cur ? { put: { ...cur, nextAttemptAt: 0 } } : null));
    await run();
    const ids = h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/alert-rules').map(([, b]) => b.client_request_id);
    expect(ids).toEqual([c.id, c.id]);
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual([]);
  });
});

/**
 * Low-battery and inactivity rules send no e-mail, and the editors have no
 * Email box. The request still says `notify_email: false` on a new rule (the
 * server requires the key and refuses a create without it), and a rule saved
 * with e-mail only is edited and saved as push, so it keeps notifying.
 */
describe('alert rules carry no e-mail choice', () => {
  const ruleRow = (extra: Record<string, unknown> = {}) => ({
    id: 'r1', user_id: ACCOUNT, circle_id: CIRCLE, rule_type: 'low_battery', is_active: true, notify_push: true, notify_email: false,
    notify_sms: false, cooldown_minutes: 30, encrypted_conditions: enc(JSON.stringify({ threshold: 20 })), conditions: {},
    encrypted_target_user_id: enc(MEMBER), day_bucket: 1, ...extra,
  });
  // What the editor sends now (SafetyRulesModal: `notifyEmail: false`).
  const fromEditor = { circleId: CIRCLE, targetUserId: MEMBER, targetName: 'Sam', ruleType: 'low_battery' as const, conditions: { threshold: 15 }, notifyPush: true, notifyEmail: false };

  it('a new low-battery rule says notify_email: false, from the editor and even when a caller leaves it out', async () => {
    h.current.add(CIRCLE);
    await alertsStore.createSafetyRule(fromEditor);
    const { notifyEmail: _dropped, ...withoutEmail } = fromEditor;
    await alertsStore.createSafetyRule(withoutEmail);
    const posts = h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/alert-rules');
    expect(posts).toHaveLength(2);
    for (const [, body] of posts) {
      expect(body).toHaveProperty('notify_email', false);
      expect(body).toHaveProperty('notify_push', true);
    }
  });

  it('a rule saved with e-mail only is saved as push by the editor: push true, e-mail false', async () => {
    h.current.add(CIRCLE);
    server.rules = [ruleRow({ notify_push: false, notify_email: true })];
    await alertsStore.fetchRules();
    const shown = alertsStore.safetyRules().find((r) => r.id === 'r1')!;
    expect(shown).toMatchObject({ notifyPush: false, notifyEmail: true });
    // The editor opens it with Push on (rulePushes), and sends no e-mail choice.
    expect(rulePushes(shown)).toBe(true);
    await alertsStore.updateRule('r1', { ...fromEditor, notifyPush: rulePushes(shown), notifyEmail: false, notifySms: false });
    expect(h.apiPut).toHaveBeenCalledTimes(1);
    const [url, body] = h.apiPut.mock.calls[0];
    expect(url).toBe('/api/v1/alert-rules/r1');
    expect(body).toMatchObject({ notify_push: true, notify_email: false });
  });
});

/**
 * A new place, not shared with any circle, with "Alert me when … enter or
 * leave" for one member and "Alert circle" chosen in the dialog. The place has
 * no circle yet, and without one the server refuses the alert: 400 "A
 * circle_id is required for an alert that targets anyone other than yourself".
 * So the dialog passes its chosen circle, and a refusal comes back as 'failed'
 * for the dialog to say so.
 */
describe('the dialog\'s chosen circle reaches a new place\'s alert', () => {
  const memberAlert = { targetUserId: MEMBER, targetName: 'Sam', alertOnArrival: true, alertOnDeparture: true, isRecurring: true };
  const alertPosts = () => h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/place-alerts');

  it('a member alert on a new, unshared place goes out for the chosen circle, hashed under its key', async () => {
    await readPlaces(personalPlace([]));
    h.current.add(CIRCLE);
    const outcome = await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: [], circleId: CIRCLE, create: [memberAlert] });
    expect(outcome).toBe('done');
    const posts = alertPosts();
    expect(posts).toHaveLength(1);
    expect(posts[0][1]).toMatchObject({ place_id: PLACE, circle_id: CIRCLE, arrival_hash: 'arrival-hash', enter_type_hash: 'enter-hash' });
  });

  it('a circle-wide alert takes the chosen circle too', async () => {
    await readPlaces(personalPlace([]));
    h.current.add(CIRCLE);
    await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: [], circleId: CIRCLE, create: [{ alertOnArrival: true, alertOnDeparture: false, isRecurring: true }] });
    expect(alertPosts()[0][1]).toMatchObject({ circle_id: CIRCLE });
  });

  it('without a chosen circle, an unshared place\'s member alert names none (what the server refused)', async () => {
    await readPlaces(personalPlace([]));
    h.current.add(CIRCLE);
    await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: [], create: [memberAlert] });
    expect(alertPosts()[0][1].circle_id).toBeUndefined();
  });

  it('a refusal (400) is "failed", with the reason kept for the dialog', async () => {
    await readPlaces(personalPlace([]));
    h.current.add(CIRCLE);
    h.apiPost.mockResolvedValue(fail(400));
    const outcome = await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: [], circleId: CIRCLE, create: [memberAlert] });
    expect(outcome).toBe('failed');
    expect(placeAlertsStore.error()).toBeTruthy();
    expect(await kept()).toEqual([]);
  });

  it('behind the chosen circle: kept for that circle, not refused', async () => {
    await readPlaces(personalPlace([]));
    const outcome = await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: [], circleId: CIRCLE, create: [memberAlert] });
    expect(outcome).toBe('kept');
    const [c] = await kept();
    expect(c).toMatchObject({ kind: 'placeAlert', circleId: CIRCLE, inputs: { placeId: PLACE, targetUserId: MEMBER } });
  });
});

/**
 * A place dialog's save and its alerts:
 * - a save stopped by one refused target removes the alerts it had already
 *   made (the old alerts of a replace stay), so "Save again" doesn't leave
 *   a copy per retry, and it says
 *   who couldn't be watched and why;
 * - a refused DELETE is not a saved save;
 * - a circle place's own circle wins over the dialog's, which the
 *   server would refuse.
 * The server is a small stateful stand-in: POST /place-alerts makes an alert
 * unless its target has turned alerts about them off (the server's own 403),
 * DELETE removes one, GET lists them.
 */
describe('a refused save leaves nothing new behind, and says why', () => {
  const OPTED_OUT = '44444444-4444-4444-8444-444444444444';
  const both = [
    { targetUserId: MEMBER, targetName: 'Sam', alertOnArrival: true, alertOnDeparture: true, isRecurring: true },
    { targetUserId: OPTED_OUT, targetName: 'Kim', alertOnArrival: true, alertOnDeparture: true, isRecurring: true },
  ];
  const row = (id: string, target: string) => ({
    id, place_id: PLACE, user_id: ACCOUNT, circle_id: CIRCLE, encrypted_target_user_id: enc(target),
    alert_on_arrival: true, alert_on_departure: true, active_days: null, active_start_time: null, active_end_time: null,
    is_overnight: false, notify_push: true, notify_email: false, notify_sms: false, is_recurring: true, is_active: true,
    expires_at: null, day_bucket: 1,
  });
  const copiesFor = (target: string) => server.placeAlerts.filter((a) => open(a.encrypted_target_user_id as { ciphertext: string }) === target).length;
  let most = 0;
  let next = 0;
  const serve = (deleteWorks = true) => {
    h.apiPost.mockImplementation(async (url: string, body: Record<string, unknown>) => {
      if (url !== '/api/v1/place-alerts') return ok('new-id');
      const target = open(body.encrypted_target_user_id as { ciphertext: string });
      if (target === OPTED_OUT) {
        return { success: false, status: 403, errorCode: 'alert_recipient_opted_out', error: 'This person does not allow alerts on their movements in this circle' };
      }
      const id = `made-${++next}`;
      server.placeAlerts = [...server.placeAlerts, row(id, target)];
      most = Math.max(most, copiesFor(MEMBER));
      return ok(id);
    });
    h.apiDelete.mockImplementation(async (url: string) => {
      if (!deleteWorks) return fail(500);
      const id = url.split('/').pop();
      server.placeAlerts = server.placeAlerts.filter((a) => a.id !== id);
      return ok(undefined);
    });
  };
  beforeEach(() => {
    most = 0;
    next = 0;
  });

  it('two targets, the second refused, Save twice: never more than one copy, and none left behind', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    h.current.add(CIRCLE);
    serve();
    for (let attempt = 0; attempt < 2; attempt++) {
      const outcome = await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: [], circleId: CIRCLE, create: both });
      expect(outcome).toBe('failed');
      expect(copiesFor(MEMBER), `after save ${attempt + 1}`).toBe(0);
    }
    expect(most).toBeLessThanOrEqual(1);
    expect(placeAlertsStore.saveRefusal()).toEqual({ targetUserId: OPTED_OUT, reason: 'optedOut' });
    expect(placeAlertsStore.error()).toBeTruthy();
  });

  it('a replace refused part-way: what it made goes, the old alert stays, so the place still raises it', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    h.current.add(CIRCLE);
    server.placeAlerts = [row('old-1', MEMBER)];
    await placeAlertsStore.fetchAlerts();
    serve();
    const outcome = await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: ['old-1'], circleId: CIRCLE, create: both });
    expect(outcome).toBe('failed');
    expect(server.placeAlerts.map((a) => a.id)).toEqual(['old-1']);
    expect(most).toBeLessThanOrEqual(2); // the old one and the new one, for a moment, never more
    expect(placeAlertsStore.saveRefusal()?.reason).toBe('optedOut');
  });

  it('a removal the server refuses is a failed save, alone or after a replace', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    h.current.add(CIRCLE);
    server.placeAlerts = [row('old-1', MEMBER)];
    await placeAlertsStore.fetchAlerts();
    serve(false);
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: ['old-1'], create: [] })).toBe('failed');
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: ['old-1'], circleId: CIRCLE, create: [both[0]] })).toBe('failed');
  });

  it('a CIRCLE place\'s alert is for its own circle, whatever circle the dialog names', async () => {
    const OTHER = 'c2c2c2c2-0000-4000-8000-000000000002';
    await readPlaces(circlePlace());
    h.current.add(CIRCLE);
    h.current.add(OTHER);
    serve();
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: [], circleId: OTHER, create: [both[0]] })).toBe('done');
    const post = h.apiPost.mock.calls.filter(([u]) => u === '/api/v1/place-alerts')[0][1];
    expect(post).toMatchObject({ circle_id: CIRCLE });
    expect(h.hashed.every((x) => x.startsWith(`${CIRCLE}:`))).toBe(true);
  });
});

describe('the refusals that trying again can\'t change, in the server\'s own words', () => {
  it('turned off alerts about them; not in a circle with you; not in the chosen one; anything else', () => {
    expect(refusalReason({ status: 403, errorCode: 'alert_recipient_opted_out', message: 'This person does not allow alerts on their movements in this circle' })).toBe('optedOut');
    expect(refusalReason({ status: 403, message: 'Target user must be in a shared circle' })).toBe('notInCircle');
    expect(refusalReason({ status: 400, message: "Chosen circle is not a valid home for this place — you and the person you're watching must both be members of it" })).toBe('notInCircle');
    expect(refusalReason({ status: 500, message: 'Failed to create alert' })).toBe('other');
    expect(refusalReason({ status: 402, errorCode: 'quota_place_alerts_exceeded' })).toBe('other');
    expect(refusalReason(null)).toBe('other');
  });
});

/** Each save's words come from that save. */
describe('a save never wears an earlier save\'s refusal', () => {
  const OPTED_OUT = '44444444-4444-4444-8444-444444444444';
  const sam = { targetUserId: MEMBER, targetName: 'Sam', alertOnArrival: true, alertOnDeparture: true, isRecurring: true };
  const kim = { targetUserId: OPTED_OUT, targetName: 'Kim', alertOnArrival: true, alertOnDeparture: true, isRecurring: true };
  const row = (id: string, target: string) => ({
    id, place_id: PLACE, user_id: ACCOUNT, circle_id: CIRCLE, encrypted_target_user_id: enc(target),
    alert_on_arrival: true, alert_on_departure: true, active_days: null, active_start_time: null, active_end_time: null,
    is_overnight: false, notify_push: true, notify_email: false, notify_sms: false, is_recurring: true, is_active: true,
    expires_at: null, day_bucket: 1,
  });
  const refuseKim = () => h.apiPost.mockImplementation(async (url: string, body: Record<string, unknown>) => {
    if (url !== '/api/v1/place-alerts') return ok('new-id');
    if (open(body.encrypted_target_user_id as { ciphertext: string }) === OPTED_OUT) {
      return { success: false, status: 403, errorCode: 'alert_recipient_opted_out', error: 'This person does not allow alerts on their movements in this circle' };
    }
    return ok('made-1');
  });

  it('an UPDATE is a save of its own: the earlier refusal is gone before it runs', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    h.current.add(CIRCLE);
    refuseKim();
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: [], circleId: CIRCLE, create: [kim] })).toBe('failed');
    expect(placeAlertsStore.saveRefusal()?.reason).toBe('optedOut');
    h.apiPut.mockResolvedValue(fail(500));
    const updated = await placeAlertsStore.updateAlert('a1', {
      alertOnArrival: true, alertOnDeparture: false, activeDays: null, activeStartTime: null, activeEndTime: null,
      notifyPush: true, notifyEmail: false, notifySms: false, isRecurring: true, isActive: true, expiresAt: null,
    });
    expect(updated).toBe(false);
    expect(placeAlertsStore.saveRefusal()).toBeNull();
  });

  it('a create the GATE refuses doesn\'t carry the previous create\'s server answer', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    h.current.add(CIRCLE);
    refuseKim();
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: [], circleId: CIRCLE, create: [kim] })).toBe('failed');
    expect(placeAlertsStore.saveRefusal()?.reason).toBe('optedOut');
    // A replace that passes the save's own check, then the circle falls behind
    // before the create: the create's gate refuses, before any request.
    server.placeAlerts = [row('old-1', MEMBER)];
    await placeAlertsStore.fetchAlerts();
    h.afterAwait = () => {
      h.afterAwait = null;
      h.current.delete(CIRCLE);
    };
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: ['old-1'], circleId: CIRCLE, create: [sam] })).toBe('failed');
    expect(placeAlertsStore.saveRefusal()).toEqual({ targetUserId: MEMBER, reason: 'other' });
  });

  it('which removal failed: alerts being turned off, or the old ones a change replaced', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    h.current.add(CIRCLE);
    server.placeAlerts = [row('old-1', MEMBER)];
    await placeAlertsStore.fetchAlerts();
    h.apiDelete.mockResolvedValue(fail(500));
    h.apiPost.mockResolvedValue(ok('made-1'));
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: ['old-1'], create: [] })).toBe('failed');
    expect(placeAlertsStore.removalFailed()).toBe('off');
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: ['old-1'], circleId: CIRCLE, create: [sam] })).toBe('failed');
    expect(placeAlertsStore.removalFailed()).toBe('replaced');
    placeAlertsStore.clearSaveOutcome();
    expect(placeAlertsStore.removalFailed()).toBeNull();
  });

  it('a new save forgets an earlier plan limit, so a 402 can\'t stand in for that save\'s own failure', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    h.current.add(CIRCLE);
    h.apiPost.mockResolvedValue({ ...fail(402, 'quota_place_alerts_exceeded'), quota: { resource: 'place_alerts', is_count_limit: true, current: 2, limit: 2, tier: 'free' } });
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: [], circleId: CIRCLE, create: [sam] })).toBe('failed');
    expect(placeAlertsStore.limitError()?.errorCode).toBe('quota_place_alerts_exceeded');
    // The dialog's next save: turning the place's alerts off, which the server refuses.
    placeAlertsStore.clearSaveOutcome();
    expect(placeAlertsStore.limitError()).toBeNull();
    server.placeAlerts = [row('old-1', MEMBER)];
    await placeAlertsStore.fetchAlerts();
    h.apiDelete.mockResolvedValue(fail(500));
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: ['old-1'], create: [] })).toBe('failed');
    expect(placeAlertsStore.removalFailed()).toBe('off');
    expect(placeAlertsStore.limitError()).toBeNull();
  });

  it('an opted-out refusal is not a plan limit: the dialog says why in its own words, not with the Upgrade prompt', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    h.current.add(CIRCLE);
    refuseKim();
    placeAlertsStore.clearSaveOutcome();
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: [], circleId: CIRCLE, create: [sam, kim] })).toBe('failed');
    // PlaceEditModal shows the Upgrade prompt only `when={w() === 'failed' &&
    // placeAlertsStore.limitError()}`; otherwise `refusalWords()`, from this refusal.
    expect(placeAlertsStore.limitError()).toBeNull();
    expect(placeAlertsStore.saveRefusal()).toEqual({ targetUserId: OPTED_OUT, reason: 'optedOut' });
  });

  it('an alert already gone (404, deleted elsewhere) is removed, not a failed removal', async () => {
    await readPlaces(personalPlace([CIRCLE]));
    h.current.add(CIRCLE);
    server.placeAlerts = [row('old-1', MEMBER)];
    await placeAlertsStore.fetchAlerts();
    h.apiDelete.mockResolvedValue(fail(404));
    expect(await placeAlertsStore.deleteAlert('old-1')).toBe(true);
    expect(placeAlertsStore.alerts().map((a) => a.id)).toEqual([]);

    // In a save: turning the alerts off finds them gone already, and that is a save.
    await placeAlertsStore.fetchAlerts();
    placeAlertsStore.clearSaveOutcome();
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: ['old-1'], create: [] })).toBe('done');
    expect(placeAlertsStore.removalFailed()).toBeNull();

    // Any other refusal is still a failed removal.
    h.apiDelete.mockResolvedValue(fail(403));
    expect(await placeAlertsStore.deleteAlert('old-1')).toBe(false);
  });
});

/**
 * Choosing only another "Alert circle" for a personal place's alerts counts as
 * a change, and is saved as a replace (lib/placeAlertCircle; PlaceEditModal
 * pins in placeDialogSave.sources.test): the new alert made in the chosen
 * circle, the old one removed only after, and kept when the new one is
 * refused.
 */
describe('a place\'s alerts moved to another circle', () => {
  const OTHER = 'c2c2c2c2-0000-4000-8000-000000000002';
  const sam = { targetUserId: MEMBER, targetName: 'Sam', alertOnArrival: true, alertOnDeparture: true, isRecurring: true };
  const row = (id: string, circle: string, target: string | null) => ({
    id, place_id: PLACE, user_id: ACCOUNT, circle_id: circle, encrypted_target_user_id: target ? enc(target) : null,
    alert_on_arrival: true, alert_on_departure: true, active_days: null, active_start_time: null, active_end_time: null,
    is_overnight: false, notify_push: true, notify_email: false, notify_sms: false, is_recurring: true, is_active: true,
    expires_at: null, day_bucket: 1,
  });
  let order: string[] = [];
  /** A stand-in server that keeps its alerts, and refuses a circle Sam isn't in when `samIn` says so. */
  const serve = (samIn: string[]) => {
    order = [];
    h.apiPost.mockImplementation(async (url: string, body: Record<string, unknown>) => {
      if (url !== '/api/v1/place-alerts') return ok('new-id');
      const circle = String(body.circle_id);
      const target = body.encrypted_target_user_id ? open(body.encrypted_target_user_id as { ciphertext: string }) : null;
      order.push(`POST ${circle.slice(0, 8)}`);
      if (target && !samIn.includes(circle)) {
        return { success: false, status: 400, error: "Chosen circle is not a valid home for this place — you and the person you're watching must both be members of it" };
      }
      const id = `made-${order.length}`;
      server.placeAlerts = [...server.placeAlerts, row(id, circle, target)];
      return ok(id);
    });
    h.apiDelete.mockImplementation(async (url: string) => {
      const id = url.split('/').pop()!;
      order.push(`DELETE ${id}`);
      server.placeAlerts = server.placeAlerts.filter((a) => a.id !== id);
      return ok(undefined);
    });
  };
  const alertsNow = () => server.placeAlerts.map((a) => `${a.id}@${String(a.circle_id).slice(0, 8)}`);

  it('a member alert: made in the chosen circle, then the old one removed', async () => {
    await readPlaces(personalPlace([CIRCLE, OTHER]));
    h.current.add(CIRCLE);
    h.current.add(OTHER);
    server.placeAlerts = [row('old-1', CIRCLE, MEMBER)];
    await placeAlertsStore.fetchAlerts();
    serve([CIRCLE, OTHER]);
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: ['old-1'], circleId: OTHER, create: [sam] })).toBe('done');
    expect(order).toEqual(['POST c2c2c2c2', 'DELETE old-1']);
    expect(alertsNow()).toEqual(['made-1@c2c2c2c2']);
  });

  it('a circle-wide alert the same way', async () => {
    await readPlaces(personalPlace([CIRCLE, OTHER]));
    h.current.add(CIRCLE);
    h.current.add(OTHER);
    server.placeAlerts = [row('old-cw', CIRCLE, null)];
    await placeAlertsStore.fetchAlerts();
    serve([CIRCLE, OTHER]);
    const outcome = await placeAlertsStore.saveAlertsForPlace(PLACE, {
      remove: ['old-cw'], circleId: OTHER, create: [{ alertOnArrival: true, alertOnDeparture: true, isRecurring: true }],
    });
    expect(outcome).toBe('done');
    expect(order).toEqual(['POST c2c2c2c2', 'DELETE old-cw']);
    expect(alertsNow()).toEqual(['made-1@c2c2c2c2']);
  });

  it('refused in the chosen circle: the old alert stays and the words say why', async () => {
    await readPlaces(personalPlace([CIRCLE, OTHER]));
    h.current.add(CIRCLE);
    h.current.add(OTHER);
    server.placeAlerts = [row('old-1', CIRCLE, MEMBER)];
    await placeAlertsStore.fetchAlerts();
    serve([CIRCLE]);
    placeAlertsStore.clearSaveOutcome();
    expect(await placeAlertsStore.saveAlertsForPlace(PLACE, { remove: ['old-1'], circleId: OTHER, create: [sam] })).toBe('failed');
    expect(order).toEqual(['POST c2c2c2c2']);
    expect(alertsNow()).toEqual(['old-1@c1c1c1c1']);
    expect(placeAlertsStore.saveRefusal()).toEqual({ targetUserId: MEMBER, reason: 'notInCircle' });
    expect(placeAlertsStore.limitError()).toBeNull();
  });
});

/**
 * At its age limit, an unsigned change that may have gone out is looked at through its re-check,
 * never told "wasn't done" without it. Each kind: kept while behind, sent once with its answer lost
 * (so marked maybe sent), then the runner at its age limit, its window long over: found done →
 * done, no line; not there → "this browser took too long"; and nothing is sent again either way.
 */
describe('at its age limit, a change of these kinds that may have gone out is looked at first', () => {
  const runAt = async (at: number) => {
    vi.useFakeTimers({ now: at, toFake: ['Date'] });
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
  };
  /** Current now; its one send's answer is lost: kept, marked maybe sent. */
  const sentAndLost = async (lose: () => void) => {
    h.current.add(CIRCLE);
    lose();
    await run();
    const [c] = await kept();
    expect(c.marks.sent).toBe(true);
    return c;
  };
  const expectAtLimit = async (c: PendingChange, found: boolean, sends: () => number) => {
    const before = sends();
    await runAt(c.expiresAt);
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual(found ? [] : ['pending.tooOld']);
    expect(sends()).toBe(before);
  };
  const battery = { circleId: CIRCLE, targetUserId: MEMBER, targetName: 'Sam', ruleType: 'low_battery' as const, conditions: { threshold: 15 }, notifyPush: true, notifyEmail: false };
  const ruleRow = (threshold: number) => ({
    id: 'r1', user_id: ACCOUNT, circle_id: CIRCLE, rule_type: 'low_battery', is_active: true, notify_push: true, notify_email: false,
    notify_sms: false, cooldown_minutes: 30, encrypted_conditions: enc(JSON.stringify({ threshold })), conditions: {},
    encrypted_target_user_id: enc(MEMBER), day_bucket: 1,
  });
  const placeAlertRow = (target: string | null) => ({
    id: 'a1', place_id: PLACE, user_id: ACCOUNT, circle_id: CIRCLE, ...(target ? { encrypted_target_user_id: enc(target) } : {}),
    alert_on_arrival: true, alert_on_departure: false, active_days: null, active_start_time: null, active_end_time: null,
    is_overnight: false, notify_push: true, notify_email: false, notify_sms: false, is_recurring: true, is_active: true,
    expires_at: null, day_bucket: 1,
  });
  const posts = (url: string) => () => h.apiPost.mock.calls.filter(([u]) => u === url).length;

  for (const found of [true, false]) {
    const what = found ? 'found done: done, no line' : 'not there: "took too long"';

    it(`editPlace, ${what}`, async () => {
      h.current.add(CIRCLE);
      await readPlaces(circlePlace());
      h.current.delete(CIRCLE);
      await placesStore.updatePlace(PLACE, { name: 'Gym', lat: 51.5, lng: -0.12, radiusMeters: 150, address: '', notes: 'no towel', icon: 'gym', color: '#123456', circleId: CIRCLE, userId: ACCOUNT });
      const c = await sentAndLost(() => h.apiPut.mockResolvedValueOnce(fail(504)));
      server.places = [found ? circlePlace('Gym', 'no towel') : circlePlace()];
      await expectAtLimit(c, found, () => h.apiPut.mock.calls.length);
    });

    it(`placeAlert, ${what}`, async () => {
      await readPlaces(personalPlace([CIRCLE]));
      await placeAlertsStore.createAlert({ placeId: PLACE, targetUserId: MEMBER, targetName: 'Sam', alertOnArrival: true, alertOnDeparture: false, isRecurring: true });
      const c = await sentAndLost(() => h.apiPost.mockResolvedValueOnce(fail(504)));
      server.placeAlerts = found ? [placeAlertRow(MEMBER)] : [];
      await expectAtLimit(c, found, posts('/api/v1/place-alerts'));
    });

    it(`circlePlaceAlert, ${what}`, async () => {
      await readPlaces(personalPlace([CIRCLE]));
      await placeAlertsStore.createCircleWideAlert({ placeId: PLACE, alertOnArrival: true, alertOnDeparture: false });
      const c = await sentAndLost(() => h.apiPost.mockResolvedValueOnce(fail(504)));
      server.placeAlerts = found ? [placeAlertRow(null)] : [];
      await expectAtLimit(c, found, posts('/api/v1/place-alerts'));
    });

    it(`batteryAlert, ${what}`, async () => {
      await alertsStore.createSafetyRule(battery);
      const c = await sentAndLost(() => h.apiPost.mockResolvedValueOnce(fail(504)));
      server.rules = found ? [ruleRow(15)] : [];
      await expectAtLimit(c, found, posts('/api/v1/alert-rules'));
    });

    it(`alertChange, ${what}`, async () => {
      h.current.add(CIRCLE);
      server.rules = [ruleRow(20)];
      await alertsStore.fetchRules();
      h.current.delete(CIRCLE);
      await alertsStore.updateRule('r1', { ...battery, conditions: { threshold: 10 }, notifySms: false });
      const c = await sentAndLost(() => h.apiPut.mockResolvedValueOnce(fail(504)));
      server.rules = [ruleRow(found ? 10 : 20)];
      await expectAtLimit(c, found, () => h.apiPut.mock.calls.length);
    });

    it(`inactivityAlert, ${what}`, async () => {
      await alertsStore.createInactivityAlert({ circleId: CIRCLE, targetUserId: MEMBER, targetName: 'Sam', timeoutMinutes: 120, isSelfAlert: false, notifyPush: true });
      const c = await sentAndLost(() => h.apiPost.mockResolvedValueOnce(fail(504)));
      server.inactivity = found ? [{
        id: 'i1', user_id: ACCOUNT, circle_id: CIRCLE, encrypted_target_user_id: enc(MEMBER), timeout_hours: 2, is_self_alert: false,
        notify_push: true, notify_email: false, notify_on_return: false, cooldown_minutes: 60, is_active: true, day_bucket: 1,
      }] : [];
      await expectAtLimit(c, found, posts('/api/v1/inactivity-alerts'));
    });
  }

  it('editPlace, not at its limit: an edit of its own that landed (answer lost) is done, not "changed on another device"', async () => {
    h.current.add(CIRCLE);
    await readPlaces(circlePlace());
    h.current.delete(CIRCLE);
    await placesStore.updatePlace(PLACE, { name: 'Gym', lat: 51.5, lng: -0.12, radiusMeters: 150, address: '', notes: 'no towel', icon: 'gym', color: '#123456', circleId: CIRCLE, userId: ACCOUNT });
    const c = await sentAndLost(() => h.apiPut.mockResolvedValueOnce(fail(504)));
    server.places = [circlePlace('Gym', 'no towel')];
    await storage.update(ACCOUNT, c.id, (cur) => (cur ? { put: { ...cur, nextAttemptAt: 0 } } : null));
    await run();
    expect(await kept()).toEqual([]);
    expect(await notices()).toEqual([]);
    expect(h.apiPut).toHaveBeenCalledTimes(1);
  });
});

describe('a run never touches its store\'s error or limit: one from before stays', () => {
  // A background run (the runner's) must not clear a failure the person is reading in an open
  // dialog, nor put the server's words there: in an alert's dialog a cleared failure reads as
  // "saved", and the alert doesn't exist. Each kind below is kept while behind, then its store is
  // given an error and a limit from before (a refusal for a limit and a failed list read, both the
  // person's own), and its run meets a lost answer, a refusal for another limit, or a success whose
  // list read fails. The store must hold exactly what it held.
  const quota = (resource: string, limit: number) => ({ ...fail(402, `quota_${resource}_exceeded`), quota: { resource, is_count_limit: true, current: limit, limit, tier: 'free' } });
  const edit = { name: 'Gym', lat: 51.5, lng: -0.12, radiusMeters: 150, address: '', notes: 'no towel', icon: 'gym', color: '#123456', circleId: CIRCLE, userId: ACCOUNT };
  const alertParams = { placeId: PLACE, targetUserId: MEMBER, targetName: 'Sam', alertOnArrival: true, alertOnDeparture: false, isRecurring: true };
  const wide = { placeId: PLACE, alertOnArrival: true, alertOnDeparture: false };
  const battery = { circleId: CIRCLE, targetUserId: MEMBER, targetName: 'Sam', ruleType: 'low_battery' as const, conditions: { threshold: 15 }, notifyPush: true, notifyEmail: false };
  const inactivity = { circleId: CIRCLE, targetUserId: MEMBER, targetName: 'Sam', timeoutMinutes: 120, isSelfAlert: false, notifyPush: true };
  const ruleRow = (threshold: number) => ({
    id: 'r1', user_id: ACCOUNT, circle_id: CIRCLE, rule_type: 'low_battery', is_active: true, notify_push: true, notify_email: false,
    notify_sms: false, cooldown_minutes: 30, encrypted_conditions: enc(JSON.stringify({ threshold })), conditions: {},
    encrypted_target_user_id: enc(MEMBER), day_bucket: 1,
  });
  type Store = { error: () => string | null; limitError: () => unknown };
  const held = (s: Store) => ({ error: s.error(), limit: s.limitError() });
  /** The next read of `path` throws, as a list read that fails outright (with its own words, to tell them apart). */
  const failNextRead = (path: string, words = 'the list failed before') => {
    const base = h.apiGet.getMockImplementation()!;
    h.apiGet.mockImplementation(async (url: string, ...rest: unknown[]) => {
      if (url.split('?')[0] === path) {
        h.apiGet.mockImplementation(base);
        throw new Error(words);
      }
      return base(url, ...rest);
    });
  };

  interface Kind {
    name: string;
    store: Store;
    /** Kept while behind (it may read what it shows first). */
    keep: () => Promise<unknown>;
    /** The person's own call, current, refused for a limit: the store's limit from before. */
    refused: () => Promise<unknown>;
    /** The request the run sends, and the list its success reads again. */
    request: typeof h.apiPost;
    resource: string;
    list: string;
  }
  const KINDS: Kind[] = [
    {
      name: 'editPlace (updatePlace)', store: placesStore, request: h.apiPut, resource: 'places', list: '/api/v1/places',
      keep: async () => {
        h.current.add(CIRCLE);
        await readPlaces(circlePlace());
        h.current.delete(CIRCLE);
        expect(await placesStore.updatePlace(PLACE, edit)).toBe(KEPT);
      },
      refused: () => placesStore.updatePlace(PLACE, { ...edit, notes: 'refused now' }),
    },
    {
      name: 'placeAlert (createAlert)', store: placeAlertsStore, request: h.apiPost, resource: 'place_alerts', list: '/api/v1/place-alerts',
      keep: async () => {
        await readPlaces(personalPlace([CIRCLE]));
        expect(await placeAlertsStore.createAlert(alertParams)).toBe(KEPT);
      },
      refused: () => placeAlertsStore.createAlert({ ...alertParams, alertOnDeparture: true }),
    },
    {
      name: 'circlePlaceAlert (createCircleWideAlert)', store: placeAlertsStore, request: h.apiPost, resource: 'place_alerts', list: '/api/v1/place-alerts',
      keep: async () => {
        await readPlaces(personalPlace([CIRCLE]));
        expect(await placeAlertsStore.createCircleWideAlert(wide)).toBe(KEPT);
      },
      refused: () => placeAlertsStore.createCircleWideAlert({ ...wide, alertOnDeparture: true }),
    },
    {
      name: 'batteryAlert (createSafetyRule)', store: alertsStore, request: h.apiPost, resource: 'alert_rules', list: '/api/v1/alert-rules',
      keep: async () => {
        expect(await alertsStore.createSafetyRule(battery)).toBe(KEPT);
      },
      refused: () => alertsStore.createSafetyRule({ ...battery, conditions: { threshold: 25 } }),
    },
    {
      name: 'alertChange (updateRule)', store: alertsStore, request: h.apiPut, resource: 'alert_rules', list: '/api/v1/alert-rules',
      keep: async () => {
        h.current.add(CIRCLE);
        server.rules = [ruleRow(20)];
        await alertsStore.fetchRules();
        h.current.delete(CIRCLE);
        expect(await alertsStore.updateRule('r1', { ...battery, conditions: { threshold: 10 }, notifySms: false })).toBe(KEPT);
      },
      refused: () => alertsStore.updateRule('r1', { ...battery, conditions: { threshold: 30 }, notifySms: false }),
    },
    {
      name: 'inactivityAlert (createInactivityAlert)', store: alertsStore, request: h.apiPost, resource: 'alert_rules', list: '/api/v1/inactivity-alerts',
      keep: async () => {
        expect(await alertsStore.createInactivityAlert(inactivity)).toBe(KEPT);
      },
      refused: () => alertsStore.createInactivityAlert({ ...inactivity, timeoutMinutes: 240 }),
    },
  ];

  /** Kept; then, current, the store's error and limit from before; returns what it holds. */
  const keptWithBefore = async (k: Kind) => {
    await k.keep();
    h.current.add(CIRCLE);
    k.request.mockResolvedValueOnce(quota(k.resource, 3));
    await k.refused();
    failNextRead(k.list);
    await (k.store === placesStore ? placesStore.fetchPlaces() : k.store === placeAlertsStore ? placeAlertsStore.fetchAlerts() : alertsStore.fetchRules());
    const before = held(k.store);
    expect(before.error).toContain('the list failed before');
    expect(before.limit).toMatchObject({ quota: { limit: 3 } });
    return before;
  };

  for (const k of KINDS) {
    it(`${k.name}, a lost answer: its store's error and limit as they were`, async () => {
      const before = await keptWithBefore(k);
      const sent = k.request.mock.calls.length;
      k.request.mockResolvedValueOnce(fail(504));
      await run();
      expect(k.request.mock.calls.length).toBe(sent + 1);
      expect(held(k.store)).toEqual(before);
      expect(await kept()).toHaveLength(1);
    });

    it(`${k.name}, a refusal for another limit: its store's error and limit as they were (the runner's line says it)`, async () => {
      const before = await keptWithBefore(k);
      k.request.mockResolvedValueOnce(quota(k.resource, 9));
      await run();
      expect(held(k.store)).toEqual(before);
      // Dropped with the runner's own line (the limit's, or "wasn't done", by kind), never
      // through the store.
      expect(await kept()).toEqual([]);
      expect(await notices()).toHaveLength(1);
    });

    it(`${k.name}, done, its list then read and failing: its store's error and limit as they were`, async () => {
      const before = await keptWithBefore(k);
      k.request.mockImplementationOnce(async () => {
        // Its own words: a read that clears the store and writes its failure must not look like one that didn't.
        failNextRead(k.list, 'the list failed after');
        return ok(k.request === h.apiPut ? undefined : 'new-id');
      });
      await run();
      expect(await kept()).toEqual([]);
      expect(held(k.store)).toEqual(before);
    });
  }

  it('updateRule refused for a run (an inactivity alert can\'t be updated): the run is told, the store isn\'t', async () => {
    failNextRead('/api/v1/alert-rules');
    await alertsStore.fetchRules();
    const before = held(alertsStore);
    expect(before.error).toContain('the list failed before');
    const ctx: { requestId: string; result?: unknown } = { requestId: 'r-1' };
    expect(await alertsStore.updateRule('r1', { ...battery, ruleType: 'inactivity' as never, cooldownMinutes: 30, notifySms: false }, ctx as never)).toBe(false);
    expect(ctx.result).toEqual({ status: 'permanent' });
    expect(held(alertsStore)).toEqual(before);
  });
});
