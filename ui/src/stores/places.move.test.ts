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
import { join } from 'path';

// Moving a place (track-ios, track-android and here, one set of rules):
// - each page finds a move by itself, on any read of the list: the centre went
//   further than the exit margin of the place's radius;
// - from then on nobody is judged by the old ring: what was believed about each
//   person there is forgotten, and a fix from before the move is not used;
// - someone with an active alert on another person's place is told once;
// - a save sends the centre as this page holds it, unless another spot was
//   chosen, and the address only when the place moves.
//
// The real store, evaluator, rules and ledger; the API and the crypto are
// stand-ins (a sealed field is its own text).

const h = vi.hoisted(() => ({
  ME: '11111111-1111-4111-8111-111111111111',
  apiGet: vi.fn(),
  apiPut: vi.fn(),
  apiPost: vi.fn(),
  behind: false,
  kept: [] as Array<{ inputs: { fields: Record<string, unknown> } }>,
  alerts: [] as unknown[],
  toast: vi.fn(),
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: h.apiGet,
  apiPost: h.apiPost,
  apiPut: h.apiPut,
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  isTransientFailure: () => false,
  formatApiError: (e: unknown) => String(e),
  withRetries: (f: () => unknown) => f(),
}));
vi.mock('../lib/crypto', () => {
  const seal = (_k: string, text: string) => ({ nonce: 'n', ciphertext: text });
  const open = (_k: string, blob: { ciphertext: string }) => blob.ciphertext;
  return {
    SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
    PENDING_CHANGE_SEAL: 'pc',
    PENDING_NOTICE_SEAL: 'pn',
    hasCircleKeyInUse: () => true,
    hasCircleKey: () => true,
    encryptDataV2: seal,
    decryptDataV2: open,
    encryptWithPlaceKeyV2: seal,
    decryptWithPlaceKeyV2: open,
    unwrapPlaceKey: () => 'k',
    wrapPlaceKey: () => ({ wrappedKey: 'w', wrappedKeyNonce: 'n' }),
    generatePlaceKey: () => 'k',
  };
});
vi.mock('../lib/circleKeyHeal', () => ({
  awaitCircleKey: async () => !h.behind,
  ensureCircleKey: async () => true,
  CIRCLE_NOT_OPEN_HERE: '',
  PERSONAL_NOT_OPEN_HERE: '',
  notOpenHere: () => '',
}));
vi.mock('./auth', () => ({ authStore: { user: () => ({ id: h.ME }) } }));
vi.mock('./pendingChanges', () => ({
  KEPT: 'kept',
  catchUpDelays: () => [],
  circleLabel: () => 'Family',
  circleListState: () => 'here',
  keepInstead: async (change: { inputs: { fields: Record<string, unknown> } }) => { h.kept.push(change); return { kept: change }; },
  registerPendingKind: () => {},
  tooManyText: () => '',
}));
vi.mock('./placeAlerts', () => ({ placeAlertsStore: { alerts: () => h.alerts } }));
vi.mock('./notifications', () => ({ notificationsStore: { showToast: h.toast } }));

import { placesStore } from './places';
import { announceMovedPlace, configureEvaluator, evaluateLocation, evaluateSelfLocation } from './placeAlertEvaluator';
import { clearLedger, memberState } from '../lib/placeAlertLedger';
import { readCode } from '../lib/readCode.fixture';

const HOME = '77777777-7777-4777-8777-777777777777';
const CIRCLE = 'cccccccc-3333-4333-8333-cccccccccccc';
const MAYA = '22222222-2222-4222-8222-222222222222';
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const MIN = 60_000;

/** `m` metres north of a point on the equator, where a degree is the same both ways. */
const north = (m: number) => (m / 6_371_000) * (180 / Math.PI);
const A = { lat: 0, lng: 10 };
const B = { lat: north(5_000), lng: 10 };

type Over = Partial<{ lat: number; lng: number; at: number | null; radius: number; mine: boolean; name: string; circle: string | null; address: string }>;
/** Home as the server lists it: radius 150, so a margin of 30 m. */
const home = (over: Over = {}) => ({
  id: HOME,
  circle_id: over.circle ?? null,
  encrypted_name: { nonce: 'n', ciphertext: over.name ?? 'Home' },
  encrypted_address: { nonce: 'n', ciphertext: over.address ?? '1 Old Street' },
  encrypted_location: {
    nonce: 'n',
    ciphertext: JSON.stringify({
      latitude: over.lat ?? A.lat, longitude: over.lng ?? A.lng, ...(over.at === null ? {} : { timestamp: over.at ?? NOW - 60 * MIN }),
    }),
  },
  radius_meters: over.radius ?? 150,
  icon: null,
  color: null,
  created_day_bucket: 0,
  updated_day_bucket: 0,
  is_owner: over.mine ?? false,
  ...(over.circle ? {} : { wrapped_key: 'w', wrapped_key_nonce: 'n' }),
});
const ok = <T,>(data: T) => ({ success: true, data });
/** One read of the list, answered with `rows`. */
const read = async (...rows: unknown[]) => {
  h.apiGet.mockResolvedValueOnce(ok(rows));
  await placesStore.rereadPlaces();
};
const alertOnHome = (over: object = {}) => ({
  id: 'a1', placeId: HOME, circleId: null, targetUserId: null, alertOnArrival: true, alertOnDeparture: true,
  activeDays: null, activeStartTime: null, activeEndTime: null, isOvernight: false, notifyPush: true, isActive: true,
  expiresAt: null, ...over,
});
/** Maya's fix at `p`, at the clock's time or `at`. */
const fix = (p: { lat: number; lng: number }, at = Date.now()) =>
  evaluateLocation(MAYA, { latitude: p.lat, longitude: p.lng, timestamp: at, accuracyMeters: 8 });
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
/** The titles of what was shown, and forgets them. */
const shown = async () => {
  await flush();
  const titles = h.toast.mock.calls.map((c) => c[0] as string);
  h.toast.mockClear();
  return titles;
};
/** What the last save sent. */
const sent = () => {
  const body = h.apiPut.mock.calls.at(-1)![1] as Record<string, { ciphertext: string } | undefined>;
  const spot = JSON.parse(body.encrypted_location!.ciphertext) as { latitude: number; longitude: number; timestamp: number };
  return { lat: spot.latitude, lng: spot.longitude, address: body.encrypted_address?.ciphertext, at: spot.timestamp };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  h.apiGet.mockReset();
  h.apiPut.mockReset();
  h.apiPost.mockReset();
  h.apiPost.mockResolvedValue(ok(null));
  h.apiPut.mockResolvedValue(ok(null));
  h.toast.mockReset();
  h.alerts = [alertOnHome()];
  h.behind = false;
  h.kept = [];
  placesStore.clearPlaces();
  placesStore.clearErrors();
  clearLedger();
  configureEvaluator({ currentUserId: () => h.ME, displayNameFor: () => 'Maya', isMemberOfCircle: () => true });
  placesStore.onPlaceMoved(announceMovedPlace);
});
afterEach(() => { vi.useRealTimers(); });

describe('nobody "leaves" a place that moved away from them', () => {
  it('in the old ring when it moved: no departure there, and an arrival at the new spot', async () => {
    await read(home());
    fix(A);
    expect(memberState(HOME, MAYA)).toMatchObject({ isInside: true });

    vi.setSystemTime(NOW + 2 * MIN);
    await read(home({ ...B, at: NOW + 1 * MIN }));
    expect(memberState(HOME, MAYA), 'forgotten').toBeNull();
    expect(await shown()).toEqual(['Place moved']);

    vi.setSystemTime(NOW + 3 * MIN);
    fix(A);
    expect(await shown(), 'the first fix after the move says nothing').toEqual([]);
    vi.setSystemTime(NOW + 10 * MIN);
    fix(B);
    expect(await shown()).toEqual(['Arrival']);
  });

  it('a fix from before the move is never judged by the new ring, however late it comes', async () => {
    await read(home());
    vi.setSystemTime(NOW + 10 * MIN);
    await read(home({ ...B, at: NOW + 5 * MIN }));
    fix(A, NOW + 4 * MIN);
    fix(A, NOW + 5 * MIN);
    expect(memberState(HOME, MAYA)).toBeNull();
    // One from between the move and this page noticing is.
    fix(A, NOW + 6 * MIN);
    expect(memberState(HOME, MAYA)).toMatchObject({ isInside: false, lastLocationAt: NOW + 6 * MIN });
  });

  it('the time of the move: no time in the row, or one ahead of this clock, is now; an old one is a day ago', async () => {
    const day = 24 * 60 * MIN;
    for (const [at, first] of [[null, NOW], [NOW + 60 * MIN, NOW], [NOW - 3 * day, NOW - day]] as const) {
      placesStore.clearPlaces();
      clearLedger();
      await read(home({ at: NOW - 10 * day }));
      await read(home({ ...B, at }));
      fix(A, first);
      expect(memberState(HOME, MAYA), `written ${at}`).toBeNull();
      fix(A, first + 1);
      expect(memberState(HOME, MAYA), `written ${at}`).not.toBeNull();
    }
  });

  it('my own alert about myself forgets it too', async () => {
    h.alerts = [alertOnHome({ targetUserId: h.ME })];
    await read(home({ mine: true }));
    const mine = (p: { lat: number; lng: number }) => evaluateSelfLocation({ latitude: p.lat, longitude: p.lng, timestamp: Date.now(), accuracyMeters: 8 });
    mine(A);
    vi.setSystemTime(NOW + 2 * MIN);
    await read(home({ ...B, at: NOW + 1 * MIN, mine: true }));
    vi.setSystemTime(NOW + 3 * MIN);
    mine(A);
    expect(await shown()).toEqual([]);
  });

  it('a place that was missing from a read and comes back elsewhere has moved', async () => {
    await read(home());
    fix(A);
    await read();
    await read(home({ ...B, at: NOW }));
    expect(memberState(HOME, MAYA)).toBeNull();
  });
});

describe('what is not a move', () => {
  it('a shift within the margin, a new radius, a new name, a place met for the first time', async () => {
    await read(home());
    expect(await shown()).toEqual([]);
    fix(A);
    const believed = memberState(HOME, MAYA);
    await read(home({ lat: north(29) }));
    await read(home({ lat: north(29), radius: 5_000 }));
    await read(home({ lat: north(29), radius: 5_000, name: 'Mum\'s' }));
    expect(memberState(HOME, MAYA)).toEqual(believed);
    expect(await shown()).toEqual([]);
  });

  it('just past the margin is one', async () => {
    await read(home());
    fix(A);
    await read(home({ lat: north(31) }));
    expect(memberState(HOME, MAYA)).toBeNull();
  });

  it('a read that changed nothing leaves the list as it is, so nothing is drawn again', async () => {
    await read(home());
    const before = placesStore.places();
    await read(home());
    expect(placesStore.places()).toBe(before);
  });
});

describe('the notice', () => {
  it('names the place, once per move, with the same tag in every tab', async () => {
    await read(home());
    await read(home({ ...B, at: NOW }));
    await flush();
    expect(h.toast.mock.calls).toEqual([['Place moved', 'Home was moved. Your alert follows it.', 'place_alert']]);
    await read(home({ ...B, at: NOW }));
    await flush();
    expect(h.toast).toHaveBeenCalledTimes(1);
  });

  it('not for its owner, nor without an active alert on it', async () => {
    for (const [mine, alerts] of [
      [true, [alertOnHome()]],
      [false, []],
      [false, [alertOnHome({ isActive: false })]],
      [false, [alertOnHome({ expiresAt: new Date(NOW - 1).toISOString() })]],
      [false, [alertOnHome({ placeId: 'another' })]],
    ] as const) {
      h.alerts = [...alerts];
      placesStore.clearPlaces();
      await read(home({ mine }));
      await read(home({ ...B, at: NOW, mine }));
      expect(await shown()).toEqual([]);
    }
  });
});

describe('what a save sends', () => {
  const edit = { name: 'Home 2' };
  /** The list as the save's own read finds it, then as the read after the save does ("fails": it can't be read). */
  const serverHas = (before: unknown, after: unknown | 'fails' = before) => {
    h.apiGet.mockResolvedValueOnce(ok([before]));
    h.apiGet.mockResolvedValueOnce(after === 'fails' ? { success: false, error: 'x', status: 500 } : ok([after]));
  };

  it('a rename from a stale page: the centre the server has now, and no address, and the page has forgotten the old ring', async () => {
    await read(home({ mine: true }));
    fix(A);
    // Moved, and made larger, on another device; this page has not read the list since.
    const moved = { ...B, at: NOW, mine: true, address: '2 New Street', radius: 400 };
    serverHas(home(moved), home({ ...moved, name: 'Home 2' }));
    expect(await placesStore.updatePlace(HOME, edit)).toBe(true);
    expect(sent()).toEqual({ ...B, address: undefined, at: NOW });
    expect((h.apiPut.mock.calls[0][1] as { radius_meters: number }).radius_meters).toBe(400);
    expect(memberState(HOME, MAYA)).toBeNull();
  });

  it('nothing goes out when the places cannot be read first, and the dialog has words to show', async () => {
    await read(home({ mine: true }));
    h.apiGet.mockResolvedValueOnce({ success: false, error: 'x', status: 500 });
    expect(await placesStore.updatePlace(HOME, edit)).toBe(false);
    expect(h.apiPut).not.toHaveBeenCalled();
    expect(placesStore.error()).toBeTruthy();
    expect(placesStore.places()[0].name).toBe('Home');
  });

  it('a move: the new centre and its address, "" when it has none, so the old one does not stay', async () => {
    for (const address of ['2 New Street', '', undefined]) {
      placesStore.clearPlaces();
      await read(home({ mine: true }));
      serverHas(home({ mine: true }), home({ ...B, at: NOW, mine: true }));
      await placesStore.updatePlace(HOME, { ...edit, ...B, address });
      expect(sent()).toEqual({ ...B, address: address ?? '', at: NOW });
    }
  });

  it('within the margin: where they put it; an address picked in the search goes with it, the map\'s line does not', async () => {
    const near = { lat: north(20), lng: A.lng };
    for (const pickedOnMap of [false, true]) {
      placesStore.clearPlaces();
      await read(home({ mine: true }));
      serverHas(home({ mine: true }), home({ ...near, at: NOW, mine: true }));
      await placesStore.updatePlace(HOME, { ...edit, ...near, address: '3 Next Door', pickedOnMap });
      expect(sent()).toEqual({ ...near, address: pickedOnMap ? undefined : '3 Next Door', at: NOW });
    }
  });

  it('the page that saved the move applies it at once, even when it cannot read the list after', async () => {
    await read(home({ mine: true }));
    fix(A);
    serverHas(home({ mine: true }), 'fails');
    await placesStore.updatePlace(HOME, { ...edit, ...B, address: '' });
    expect(placesStore.places()[0]).toMatchObject({ ...B, name: 'Home 2', address: '' });
    expect(memberState(HOME, MAYA)).toBeNull();
    vi.setSystemTime(NOW + MIN);
    fix(A);
    expect(await shown()).toEqual([]);
  });

  it('a read that started before the save and lands after it does not put the place back', async () => {
    await read(home({ mine: true }));
    let answer!: (r: unknown) => void;
    let early!: Promise<void>;
    h.apiPut.mockImplementationOnce(async () => {
      // Out while the save is: started after the save's own read, answered from before the save.
      h.apiGet.mockReturnValueOnce(new Promise((r) => { answer = r; }));
      early = placesStore.rereadPlaces();
      h.apiGet.mockResolvedValueOnce({ success: false, error: 'x', status: 500 });
      return ok(null);
    });
    h.apiGet.mockResolvedValueOnce(ok([home({ mine: true })]));
    await placesStore.updatePlace(HOME, { ...edit, ...B, address: '' });
    answer(ok([home({ mine: true })]));
    await early;
    expect(placesStore.places()[0]).toMatchObject(B);
  });

  it('a waiting edit\'s re-check that started before the save does not put the place back either', async () => {
    await read(home({ mine: true }));
    const started = placesStore.beginRead();
    serverHas(home({ mine: true }), 'fails');
    await placesStore.updatePlace(HOME, { ...edit, ...B, address: '' });
    expect(placesStore.readPlaceRow(home({ mine: true }), started)).toMatchObject(A);
    expect(placesStore.places()[0]).toMatchObject(B);
  });

  it('sharing an older place seals it again as the server has it, not as a stale page does', async () => {
    await read(home({ mine: true, circle: CIRCLE }));
    h.apiGet.mockResolvedValue(ok([home({ ...B, at: NOW, mine: true, circle: CIRCLE })]));
    expect(await placesStore.shareWithCircle(HOME, CIRCLE)).toBe(true);
    const [url, body] = h.apiPost.mock.calls[0] as [string, { encrypted_location: { ciphertext: string } }];
    expect(url).toContain('/migrate-to-envelope');
    expect(JSON.parse(body.encrypted_location.ciphertext)).toMatchObject({ latitude: B.lat, longitude: B.lng });
  });

  it('nor is it shared when the places cannot be read first', async () => {
    await read(home({ mine: true, circle: CIRCLE }));
    h.apiGet.mockResolvedValue({ success: false, error: 'x', status: 500 });
    expect(await placesStore.shareWithCircle(HOME, CIRCLE)).toBe(false);
    expect(h.apiPost).not.toHaveBeenCalled();
    expect(placesStore.error()).toBeTruthy();
  });

  it('an older circle place while its key is not here: the move is kept with its address, a rename without either', async () => {
    const circle = { circleId: CIRCLE, userId: h.ME };
    await read(home({ mine: true, circle: CIRCLE }));
    h.behind = true;
    expect(await placesStore.updatePlace(HOME, { ...edit, ...circle, ...B, address: '2 New Street' })).toBe('kept');
    expect(h.kept[0].inputs.fields).toEqual({ name: 'Home 2', lat: B.lat, address: '2 New Street' });
    expect(await placesStore.updatePlace(HOME, { ...edit, ...circle })).toBe('kept');
    expect(h.kept[1].inputs.fields).toEqual({ name: 'Home 2' });
    // Moved to a spot with no address: the old one is cleared when it is saved.
    expect(await placesStore.updatePlace(HOME, { ...edit, ...circle, ...B })).toBe('kept');
    expect(h.kept[2].inputs.fields).toMatchObject({ lat: B.lat, address: '' });
    // The same words as before are kept too: left out, the move would clear them.
    expect(await placesStore.updatePlace(HOME, { ...edit, ...circle, ...B, address: '1 Old Street' })).toBe('kept');
    expect(h.kept[3].inputs.fields).toMatchObject({ lat: B.lat, address: '1 Old Street' });
  });
});

describe('the pages (source)', () => {
  const src = (...p: string[]) => readCode(join(__dirname, '..', ...p));

  it('the open map reads the places again every two minutes while visible, and at once when it becomes so', () => {
    const map = src('pages', 'MapView.tsx');
    const at = map.indexOf('const stopPlacesRefresh = refreshWhileVisible(() => {');
    expect(at).toBeGreaterThan(-1);
    const effect = map.slice(at, map.indexOf('onCleanup(stopPlacesRefresh);', at));
    expect(effect).toContain('placesStore.rereadPlaces()');
    expect(effect).toContain('{ intervalMs: PLACES_REFRESH_MS, immediate: false }');
    expect(src('lib', 'visibleRefresh.ts')).toContain('export const PLACES_REFRESH_MS = 120_000;');
  });

  it('App tells the evaluator of a move', () => {
    expect(src('App.tsx')).toContain('placesStore.onPlaceMoved(announceMovedPlace);');
  });

  it('only the owner sees the search and the map step in "Edit place", and a save carries a spot only when one was chosen', () => {
    const dialog = src('components', 'PlaceEditModal.tsx');
    expect(dialog).toContain('const canMove = (): boolean => props.editingPlace?.isOwner === true;');
    expect(dialog).toContain('<Show when={canMove()}>\n                <div class="form-group" data-testid="place-move">\n                  <spotSearch.Search />');
    expect(dialog).toContain('newSpot() !== null ||');
    expect(dialog).not.toMatch(/const params = \{[^}]*\blat:/);
  });
});
