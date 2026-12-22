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

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { notificationCopy } from '../lib/notificationCopy';
import { translate, type Translate } from '../lib/i18n/translate';

// A place alert names its place on the web once this page holds
// the place:
// - the bell and the toasts look a place the row's lookup missed up again at
//   render, so the row is named the moment the places hold it, after a reload
//   too, and is not looked up again;
// - a place alert about a place this page doesn't hold reads the places again
//   first: at most once a minute, only once the self key is in and not while
//   the page's own read is out; a place that still isn't there is "a place".
//
// The real wiring (configureNamedNotifications), notifications store, facts and
// copy; the stores they join are stand-ins, and the API a table, as in
// notifications.named.test.ts. Fresh modules for each test: the once-a-minute
// read is module state.

const h = vi.hoisted(() => ({
  ME: '11111111-1111-1111-1111-111111111111',
  MAYA: '22222222-2222-2222-2222-222222222222',
  apiGet: vi.fn(),
  selfKey: true,
  /** The places this page holds: `placesStore.places()`. */
  held: [] as Array<{ id: string; name: string }>,
  /** What a read of the places list would open now. */
  listed: [] as Array<{ id: string; name: string }>,
  /** The page's own read of the places is out (`placesStore.isLoading()`). */
  loading: false,
  /** Reads of the places list by `placesStore.rereadPlaces`. */
  reads: 0,
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: h.apiGet,
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
}));
vi.mock('./places', () => ({
  placesStore: {
    places: () => h.held,
    isLoading: () => h.loading,
    rereadPlaces: async () => {
      h.reads++;
      h.held = [...h.listed];
    },
  },
}));
vi.mock('../lib/crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  hasSelfKey: () => h.selfKey,
  decryptDataV2: () => null,
  decryptDataV2Opened: () => null,
  getActiveKeyVersion: () => 1,
}));
vi.mock('../lib/circleKeyHeal', () => ({ importCircleKeysFromServer: async () => ({ lookupOk: true }) }));
vi.mock('./auth', () => ({ authStore: { user: () => ({ id: h.ME }) } }));
vi.mock('./circles', () => ({
  circlesStore: {
    resolveMemberName: async (_circleId: string, userId: string) => (userId === h.MAYA ? 'Maya' : null),
    memberName: (_circleId: string, userId: string) => (userId === h.MAYA ? 'Maya' : null),
    memberNameAnywhere: (userId: string) => (userId === h.MAYA ? 'Maya' : null),
    isMemberOfCircle: () => true,
  },
}));
vi.mock('./needsAttention', () => ({
  configureNeedsAttention: () => {},
  needsAttentionStore: {
    alerts: () => [],
    raiserOf: async () => null,
    refresh: async () => {},
    close: () => {},
    holds: () => false,
  },
}));
vi.mock('./ownershipClaims', () => ({ ownershipClaimsStore: { claimFor: () => null, refresh: async () => {} } }));
vi.mock('./pendingChanges', () => ({ knownCircleName: () => 'Family' }));
vi.mock('./placeAlertEvaluator', () => ({ claimServerPlaceCrossing: () => true }));
// The real lookup, counted: "not looked up again" is no second call for the row.
vi.mock('../lib/notificationFacts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/notificationFacts')>();
  return { ...real, namedFacts: vi.fn(real.namedFacts) };
});

const POLL_INTERVAL_MS = 30000;
const CIRCLE = '33333333-3333-3333-3333-333333333333';
const HOME = '77777777-7777-7777-7777-777777777777';
const GYM = '88888888-8888-8888-8888-888888888888';
const GONE = '99999999-9999-9999-9999-999999999999';

/** A place alert's row, word for word (see lib/notificationCopy.test.ts for where it comes from). */
const placeAlertRow = (id: string, placeId: string, title = 'Member arrived at a place') => ({
  id,
  circle_id: CIRCLE,
  notification_type: 'place_alert',
  title,
  body: null,
  metadata: { place_alert_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', place_id: placeId, target_user_id: h.MAYA, event_type_hash: 'h' },
  is_read: false,
  created_at: '2026-10-14T10:00:00Z',
});

let table: object[] = [];
const unread = () => table.filter((n) => !(n as { is_read: boolean }).is_read).length;

let store: typeof import('./notifications').notificationsStore;
let lookups: Mock;

const t: Translate = (key, params) => translate('en', key, params);
/** What the bell says for row `id`, as it renders it. */
function bell(id: string): string | null | undefined {
  const n = store.notifications().find((r) => r.id === id);
  if (!n) throw new Error(`no row ${id} in the bell`);
  return notificationCopy(t, n, store.factsFor(n)).body;
}
/** What row `id`'s toast says, as it renders it; undefined when it has none. */
function toast(id: string): string | null | undefined {
  const shown = store.toastQueue().find((q) => q.notification.id === id);
  return shown && notificationCopy(t, shown.notification, store.factsFor(shown.notification)).body;
}
/** How many times row `id`'s facts were looked up. */
const lookedUp = (id: string) => lookups.mock.calls.filter(([row]) => row.id === id).length;

/** Let `rows` arrive on the next poll. */
async function nextPoll(rows: object[]) {
  table = [...rows, ...table];
  await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal('window', {
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: number) => clearInterval(id),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: number) => clearTimeout(id),
  });
  vi.useFakeTimers();
  table = [];
  h.selfKey = true;
  h.held = [];
  h.listed = [];
  h.loading = false;
  h.reads = 0;
  h.apiGet.mockReset();
  h.apiGet.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/v1/notifications/unread-count')) return { success: true, data: { count: unread() } };
    if (url.startsWith('/api/v1/notifications?')) return { success: true, data: { notifications: table, unread_count: unread() } };
    throw new Error(`unexpected GET ${url}`);
  });
  ({ notificationsStore: store } = await import('./notifications'));
  (await import('./namedNotifications')).configureNamedNotifications();
  lookups = vi.mocked((await import('../lib/notificationFacts')).namedFacts);
  lookups.mockClear();
});

afterEach(() => {
  store.destroy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a place the lookup missed is named once the page holds it, at render', () => {
  it('the toast and the bell name it the moment the places hold it, and the row is not looked up again', async () => {
    // The page can't open the place yet (its circle's key is still on its
    // way, say), so the read the miss brings finds it missing too.
    await store.init();
    await nextPoll([placeAlertRow('row-1', HOME)]);

    expect(h.reads).toBe(1);
    expect(toast('row-1')).toBe('Maya arrived at a place');
    expect(bell('row-1')).toBe('Maya arrived at a place');

    // The page reads its places, the key in (MapView's own read).
    h.held = [{ id: HOME, name: 'Home' }];

    expect(toast('row-1')).toBe('Maya arrived at Home');
    expect(bell('row-1')).toBe('Maya arrived at Home');
    expect(lookedUp('row-1')).toBe(1);
    expect(h.reads).toBe(1);
  });

  it('after a reload: rows are named before the keys and the places are in, and name the place once they are', async () => {
    h.listed = [{ id: HOME, name: 'Home' }];
    // The bell's first fetch after a reload runs before the keys are in.
    h.selfKey = false;
    table = [{ ...placeAlertRow('old', HOME, 'Member left a place'), is_read: true }];

    await store.init();
    await vi.advanceTimersByTimeAsync(0);
    expect(bell('old')).toBe('Maya left a place');

    // The keys are in and the page's own read of the places is out
    // (MapView's fetchCircles) when a new row comes in.
    h.selfKey = true;
    h.loading = true;
    await nextPoll([placeAlertRow('new', HOME)]);
    expect(toast('new')).toBe('Maya arrived at a place');

    // Nothing read the places but the page itself: before the self key there
    // is nothing to open, and the page's own read brings the place.
    expect(h.reads).toBe(0);

    // That read lands.
    h.loading = false;
    h.held = [{ id: HOME, name: 'Home' }];

    expect(bell('old')).toBe('Maya left Home');
    expect(toast('new')).toBe('Maya arrived at Home');
    expect(bell('new')).toBe('Maya arrived at Home');
    expect(lookedUp('old')).toBe(1);
    expect(lookedUp('new')).toBe(1);
  });
});

describe('a place alert about a place this page doesn\'t hold reads the places again first', () => {
  it('at most once a minute: a miss within the minute is "a place" until a later read; a held place reads nothing', async () => {
    // Home was made in another tab after this page read its places.
    h.listed = [{ id: HOME, name: 'Home' }];
    await store.init();

    await nextPoll([placeAlertRow('a', HOME)]);
    expect(h.reads).toBe(1);
    expect(toast('a')).toBe('Maya arrived at Home'); // named before its toast shows

    // Thirty seconds on: the gym, made since that read, and Home again.
    h.listed = [{ id: HOME, name: 'Home' }, { id: GYM, name: 'Gym' }];
    await nextPoll([placeAlertRow('b', GYM), placeAlertRow('c', HOME, 'Member left a place')]);
    expect(h.reads).toBe(1);
    expect(toast('b')).toBe('Maya arrived at a place');
    expect(toast('c')).toBe('Maya left Home');

    // A minute after the read, the next miss reads again; the bell's earlier row follows.
    await nextPoll([placeAlertRow('d', GYM, 'Member left a place')]);
    expect(h.reads).toBe(2);
    expect(toast('d')).toBe('Maya left Gym');
    expect(bell('b')).toBe('Maya arrived at Gym');
    expect(lookedUp('b')).toBe(1);
  });

  it('a place that isn\'t there after the read stays "a place", in the toast and the bell', async () => {
    // GONE was deleted (or is one this account can't open); the page holds Home.
    h.listed = [{ id: HOME, name: 'Home' }];
    await store.init();

    await nextPoll([placeAlertRow('gone-1', GONE, 'Member left a place')]);
    expect(h.reads).toBe(1);
    expect(toast('gone-1')).toBe('Maya left a place');

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await nextPoll([placeAlertRow('gone-2', GONE, 'Member left a place')]);
    expect(h.reads).toBe(2);
    expect(toast('gone-2')).toBe('Maya left a place');
    expect(bell('gone-1')).toBe('Maya left a place');
    expect(bell('gone-2')).toBe('Maya left a place');
  });
});
