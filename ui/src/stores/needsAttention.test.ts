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

// "Needs attention" on the web: the banner, Acknowledge, View on map and the
// `?sos=` link, and the receivers' rules the web needs before it may open an
// alert at all (the same as on both apps): current or sticky, else no alarm
// and no name; a field that won't open gets one key read, and "can't check" is
// never "hidden" after a failed read; older than a day by its sealed time: no
// alarm.
//
// The alerts are the server's SOSResponse JSON, field for field. The circle's
// keys are a fake that says which version opened what; the location's opened
// text is the real packed-location JSON (lib/locationCodec), which is what
// lib/crypto's plaintextToString hands back for one.

const { apiGetMock, apiPostMock } = vi.hoisted(() => ({ apiGetMock: vi.fn(), apiPostMock: vi.fn() }));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: apiPostMock,
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
}));

import {
  configureNeedsAttention,
  judgeAttention,
  MAX_ALARM_AGE_MS,
  markerFromLocationText,
  needsAttentionStore,
  PENDING_GIVES_UP_MS,
  pointFromLocationJson,
  type AttentionAlert,
  type AttentionApi,
} from './needsAttention';
import { encodeLocation, packedLocationToJson } from '../lib/locationCodec';

const NOW = Date.UTC(2026, 9, 14, 15, 0, 0);
const CIRCLE = '33333333-3333-3333-3333-333333333333';
const ME = '11111111-1111-1111-1111-111111111111';
const MAYA = '22222222-2222-2222-2222-222222222222';
const SOS_1 = 'a0000000-0000-0000-0000-000000000001';
const SOS_2 = 'a0000000-0000-0000-0000-000000000002';
const SOS_3 = 'a0000000-0000-0000-0000-000000000003';
// Apple Park: a fixture point nowhere near anyone's home.
const APPLE_PARK = { latitude: 37.3349, longitude: -122.009 };

/**
 * The fake circle keys: a blob's ciphertext says which version sealed it and
 * what it holds ("v1:<text>"); one this browser has no key for is "v9:…" when
 * v9 isn't held, and garbage is "x".
 */
let held = new Set([1]);
let active: number | null = 1;
let shown: boolean | null = true;
const readKeys = vi.fn(async () => true);

const sealed = (version: number, text: string) => ({ nonce: `nonce-${version}-${text.length}`, ciphertext: `v${version}:${text}` });
const locationText = (at: number) => packedLocationToJson(encodeLocation({ ...APPLE_PARK, timestamp: at }));
/** A fix as the phones seal it for an SOS: its own capture time and accuracy. */
const fixText = (at: number, more: { accuracy?: number | null; latitude?: number } = {}) =>
  packedLocationToJson(encodeLocation({ ...APPLE_PARK, timestamp: at, ...more }));
/** The two markers, byte for byte, as the phones seal them. */
const PENDING = '{"position":"pending"}';
const UNAVAIL = '{"position":"unavail"}';

/** An alert as GET /api/v1/sos/active serves it. */
function alert(id: string, opts: {
  version?: number; raiser?: string; askedAt?: number; status?: string;
  acknowledged?: boolean; dismissed?: boolean; userBlob?: { nonce: string; ciphertext: string };
  /** The opened position field: a packed position's JSON or a marker. Default: a fix taken when they asked. */
  location?: string;
} = {}): AttentionApi {
  const v = opts.version ?? 1;
  const askedAt = opts.askedAt ?? NOW - 60_000;
  return {
    id,
    circle_id: CIRCLE,
    encrypted_location: sealed(v, opts.location ?? locationText(askedAt)),
    encrypted_device_state: null,
    status: opts.status ?? 'active',
    encrypted_user_id: opts.userBlob ?? sealed(v, opts.raiser ?? MAYA),
    encrypted_device_id: sealed(v, 'device-1'),
    day_bucket: Math.floor(askedAt / 86_400_000),
    encrypted_timestamp: sealed(v, String(askedAt)),
    resolved_day_bucket: null,
    acknowledged_by_me: opts.acknowledged ?? false,
    dismissed_by_me: opts.dismissed ?? false,
    dismissed_at: opts.dismissed ? '2026-10-14T14:00:00+00:00' : null,
    acknowledgment_count: opts.acknowledged ? 1 : 0,
  };
}

let active_list: AttentionApi[] = [];
let listFails = false;
const byId = new Map<string, AttentionApi>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  needsAttentionStore.clear();
  held = new Set([1]);
  active = 1;
  shown = true;
  active_list = [];
  listFails = false;
  byId.clear();
  readKeys.mockReset();
  readKeys.mockResolvedValue(true);
  apiGetMock.mockReset();
  apiPostMock.mockReset();
  apiGetMock.mockImplementation(async (url: string) => {
    if (url === '/api/v1/sos/active') return listFails ? { success: false, error: 'Network error' } : { success: true, data: active_list };
    const m = url.match(/^\/api\/v1\/sos\/([0-9a-f-]+)$/);
    if (m && byId.has(m[1])) return { success: true, data: byId.get(m[1]) };
    return { success: false, status: 404, error: 'Not found' };
  });
  storage = memoryStorage();
  configureNeedsAttention(deps());
});

/** The browser's localStorage, as far as the store uses it. */
function memoryStorage(): Storage & { dump(): Record<string, string> } {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); },
    clear: () => m.clear(),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    get length() { return m.size; },
    dump: () => Object.fromEntries(m),
  };
}

let storage: ReturnType<typeof memoryStorage>;

function deps() {
  return {
    currentUserId: () => ME,
    openField: (_circle: string, blob: { nonce: string; ciphertext: string }) => {
      const m = blob.ciphertext.match(/^v(\d+):(.*)$/s);
      if (!m || !held.has(Number(m[1]))) return null;
      return { text: m[2], keyVersion: Number(m[1]) };
    },
    activeVersion: () => active,
    isShownMember: () => shown,
    readKeys,
    warmName: () => {},
    storage: () => storage as Storage,
  };
}

/** The page loaded again: a fresh store, the same browser storage. */
async function reload() {
  vi.resetModules();
  const page = await import('./needsAttention');
  page.configureNeedsAttention(deps());
  return page.needsAttentionStore;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the banner: current, recent alerts nobody here has answered', () => {
  it('a current alert under a day old is on the banner: who asked, when, and where', async () => {
    active_list = [alert(SOS_1)];

    await needsAttentionStore.refresh();

    const [shownAlert] = needsAttentionStore.showing();
    expect(shownAlert).toMatchObject({
      id: SOS_1,
      circleId: CIRCLE,
      raiserId: MAYA,
      askedAt: NOW - 60_000,
      verdict: 'alarming',
    });
    expect(shownAlert.point?.lat).toBeCloseTo(APPLE_PARK.latitude, 6);
    expect(shownAlert.point?.lng).toBeCloseTo(APPLE_PARK.longitude, 6);
    expect(needsAttentionStore.holds(SOS_1)).toBe(true);
    expect(readKeys, 'everything opened: no key read').not.toHaveBeenCalled();
  });

  it('not on the banner once acknowledged or dismissed here, nor for my own alert', async () => {
    active_list = [
      alert(SOS_1, { acknowledged: true }),
      alert(SOS_2, { dismissed: true }),
      alert(SOS_3, { raiser: ME }),
    ];

    await needsAttentionStore.refresh();

    expect(needsAttentionStore.alerts().map((a) => a.verdict)).toEqual(['alarming', 'alarming', 'alarming']);
    expect(needsAttentionStore.showing()).toEqual([]);
  });

  it('older than a day by its own sealed time: genuine, no alarm, and its row needs no toast', async () => {
    active_list = [alert(SOS_1, { askedAt: NOW - MAX_ALARM_AGE_MS - 1 })];

    await needsAttentionStore.refresh();

    expect(needsAttentionStore.alerts()[0].verdict).toBe('quiet');
    expect(needsAttentionStore.showing()).toEqual([]);
    expect(needsAttentionStore.holds(SOS_1)).toBe(true);
  });

  it('a failed read keeps what is shown: a network error never takes a live alert off the screen', async () => {
    active_list = [alert(SOS_1)];
    await needsAttentionStore.refresh();
    listFails = true;

    await needsAttentionStore.refresh();

    expect(needsAttentionStore.showing().map((a) => a.id)).toEqual([SOS_1]);
  });

  it('an alert that did not change keeps its object across reads (the banner row is not rebuilt and re-announced)', async () => {
    active_list = [alert(SOS_1)];
    await needsAttentionStore.refresh();
    const first = needsAttentionStore.showing()[0];

    await needsAttentionStore.refresh();

    expect(needsAttentionStore.showing()[0]).toBe(first);
  });

  it('gone when it leaves the active list', async () => {
    active_list = [alert(SOS_1)];
    await needsAttentionStore.refresh();
    active_list = [];

    await needsAttentionStore.refresh();

    expect(needsAttentionStore.showing()).toEqual([]);
  });

  it('a "resolved" row closes it at once, and a read that still lists it does not bring it back', async () => {
    active_list = [alert(SOS_1), alert(SOS_2)];
    await needsAttentionStore.refresh();

    needsAttentionStore.close(SOS_1.toUpperCase());
    expect(needsAttentionStore.showing().map((a) => a.id)).toEqual([SOS_2]);

    await needsAttentionStore.refresh();
    expect(needsAttentionStore.showing().map((a) => a.id)).toEqual([SOS_2]);
  });
});

describe('the receivers\' rules: no alarm and no name without them', () => {
  it('opened only under a key older than the one in use: history, never an alarm, never named, no place', async () => {
    active = 2;
    held = new Set([1, 2]);
    active_list = [alert(SOS_1, { version: 1 })];

    await needsAttentionStore.refresh();

    expect(needsAttentionStore.alerts()[0]).toMatchObject({ verdict: 'hidden', raiserId: null, point: null, askedAt: null });
    expect(needsAttentionStore.showing()).toEqual([]);
    expect(readKeys, 'nothing newer to fetch: it opened').not.toHaveBeenCalled();
  });

  it('sticky: seen current on this page, it stays an alarm after the circle moves on while the raiser is shown', async () => {
    active_list = [alert(SOS_1, { version: 1 })];
    await needsAttentionStore.refresh();
    expect(needsAttentionStore.showing().map((a) => a.id)).toEqual([SOS_1]);

    // Another member rotates: v2 is in use here now; the alert is the same payload, under v1.
    held = new Set([1, 2]);
    active = 2;
    await needsAttentionStore.refresh();
    expect(needsAttentionStore.showing()[0]).toMatchObject({ id: SOS_1, verdict: 'alarming', raiserId: MAYA });

    // A roster pass shows the raiser gone: no longer sticky, and never again.
    shown = false;
    await needsAttentionStore.refresh();
    expect(needsAttentionStore.alerts()[0]).toMatchObject({ verdict: 'hidden', raiserId: null });
    shown = true;
    await needsAttentionStore.refresh();
    expect(needsAttentionStore.alerts()[0].verdict, 'the roster ending is one way').toBe('hidden');
  });

  it('a payload never seen current is not sticky, whatever else matches', async () => {
    active_list = [alert(SOS_1, { version: 1 })];
    await needsAttentionStore.refresh();
    held = new Set([1, 2]);
    active = 2;
    // Same alert id, different sealed bytes (a reseal under the old key).
    active_list = [{ ...alert(SOS_1, { version: 1 }), encrypted_device_id: sealed(1, 'device-2') }];

    await needsAttentionStore.refresh();

    expect(needsAttentionStore.alerts()[0].verdict).toBe('hidden');
  });

  it('sealed under a key not here yet: ONE key read, then judged again — and alarming once the key is here', async () => {
    active_list = [alert(SOS_1, { version: 2 })];
    readKeys.mockImplementation(async () => {
      // The read brings v2, and v2 is in use from then on.
      held = new Set([1, 2]);
      active = 2;
      return true;
    });

    await needsAttentionStore.refresh();

    expect(readKeys).toHaveBeenCalledTimes(1);
    expect(needsAttentionStore.showing()[0]).toMatchObject({ id: SOS_1, verdict: 'alarming', raiserId: MAYA });
  });

  it('a key read that failed leaves it "can\'t check", never hidden: unnamed, off the banner, and its row still toasts', async () => {
    active_list = [alert(SOS_1, { version: 2 })];
    readKeys.mockResolvedValue(false);

    await needsAttentionStore.refresh();

    expect(needsAttentionStore.alerts()[0]).toMatchObject({ verdict: 'cantCheck', raiserId: null, point: null });
    expect(needsAttentionStore.showing()).toEqual([]);
    expect(needsAttentionStore.holds(SOS_1), 'the phones still ring, in generic words').toBe(false);
    expect(await needsAttentionStore.raiserOf(SOS_1)).toBeNull();
  });

  it('still behind after the read (no key in use here): can\'t check', async () => {
    active = null;
    active_list = [alert(SOS_1, { version: 1 })];

    await needsAttentionStore.refresh();

    expect(readKeys).toHaveBeenCalledTimes(1);
    expect(needsAttentionStore.alerts()[0].verdict).toBe('cantCheck');
  });

  it('the keys answered, nothing is behind, and it still will not open: the rules stand (hidden)', async () => {
    active_list = [alert(SOS_1, { userBlob: { nonce: 'n', ciphertext: 'x' } })];

    await needsAttentionStore.refresh();

    expect(readKeys).toHaveBeenCalledTimes(1);
    expect(needsAttentionStore.alerts()[0]).toMatchObject({ verdict: 'hidden', raiserId: null });
    expect(needsAttentionStore.holds(SOS_1)).toBe(true);
  });

  it('judgeAttention, the table', () => {
    const base = { active: true, current: true, sticky: false, unopened: false, behind: false, keysRead: null, askedAt: NOW - 1000 };
    expect(judgeAttention(base, NOW)).toBe('alarming');
    expect(judgeAttention({ ...base, active: false }, NOW)).toBe('ended');
    expect(judgeAttention({ ...base, askedAt: null }, NOW)).toBe('hidden');
    expect(judgeAttention({ ...base, askedAt: NOW - MAX_ALARM_AGE_MS }, NOW)).toBe('alarming');
    expect(judgeAttention({ ...base, askedAt: NOW - MAX_ALARM_AGE_MS - 1 }, NOW)).toBe('quiet');
    expect(judgeAttention({ ...base, current: false, sticky: true }, NOW)).toBe('alarming');
    expect(judgeAttention({ ...base, current: false }, NOW)).toBe('hidden');
    expect(judgeAttention({ ...base, current: false, unopened: true }, NOW)).toBe('cantCheck');
    expect(judgeAttention({ ...base, current: false, unopened: true, keysRead: false }, NOW)).toBe('cantCheck');
    expect(judgeAttention({ ...base, current: false, unopened: true, keysRead: true }, NOW)).toBe('hidden');
    expect(judgeAttention({ ...base, current: false, behind: true, keysRead: true }, NOW)).toBe('cantCheck');
  });
});

describe('Acknowledge', () => {
  it('posts to /api/v1/sos/{id}/acknowledge and takes it off the banner at once', async () => {
    active_list = [alert(SOS_1)];
    await needsAttentionStore.refresh();
    apiPostMock.mockResolvedValue({ success: true, data: { ...alert(SOS_1), acknowledged_by_me: true, acknowledgment_count: 1 } });

    expect(await needsAttentionStore.acknowledge(SOS_1)).toBe(true);

    expect(apiPostMock).toHaveBeenCalledWith(`/api/v1/sos/${SOS_1}/acknowledge`, {});
    expect(needsAttentionStore.showing()).toEqual([]);

    // A read sent before the answer, still saying "not acknowledged", doesn't bring it back.
    await needsAttentionStore.refresh();
    expect(needsAttentionStore.showing()).toEqual([]);
  });

  it('a failed acknowledge keeps it on the banner and says so', async () => {
    active_list = [alert(SOS_1)];
    await needsAttentionStore.refresh();
    apiPostMock.mockResolvedValue({ success: false, error: 'Network error' });

    expect(await needsAttentionStore.acknowledge(SOS_1)).toBe(false);

    expect(needsAttentionStore.showing().map((a) => a.id)).toEqual([SOS_1]);
    expect(needsAttentionStore.failedFor(SOS_1)).toBe(true);
  });
});

describe('who asked, for the bell', () => {
  it('from the active list, else read by id once per alert; a resolved alert still names who asked', async () => {
    const resolved = alert(SOS_2, { status: 'resolved' });
    byId.set(SOS_2, resolved);

    const [a, b] = await Promise.all([needsAttentionStore.raiserOf(SOS_2), needsAttentionStore.raiserOf(SOS_2)]);

    expect([a, b]).toEqual([MAYA, MAYA]);
    expect(apiGetMock.mock.calls.filter(([url]) => url === `/api/v1/sos/${SOS_2}`)).toHaveLength(1);
    expect((await needsAttentionStore.find(SOS_2))?.verdict).toBe('ended');
  });

  it('an answer that names nobody is not kept: once the circle\'s key is in, the next lookup names who asked', async () => {
    // Sealed under v2 while this page holds only v1: read before the key is in.
    byId.set(SOS_2, alert(SOS_2, { version: 2, status: 'resolved' }));
    expect(await needsAttentionStore.raiserOf(SOS_2)).toBeNull();

    held = new Set([1, 2]);
    active = 2;

    expect(await needsAttentionStore.raiserOf(SOS_2)).toBe(MAYA);
    expect(apiGetMock.mock.calls.filter(([url]) => url === `/api/v1/sos/${SOS_2}`)).toHaveLength(2);
    // Found now: kept, not read a third time.
    expect(await needsAttentionStore.raiserOf(SOS_2)).toBe(MAYA);
    expect(apiGetMock.mock.calls.filter(([url]) => url === `/api/v1/sos/${SOS_2}`)).toHaveLength(2);
  });

  it('one the rules don\'t allow (history, under an older key) names nobody', async () => {
    held = new Set([1, 2]);
    active = 2;
    byId.set(SOS_3, alert(SOS_3, { version: 1, status: 'resolved' }));

    expect(await needsAttentionStore.raiserOf(SOS_3)).toBeNull();
  });
});

describe('the ?sos= link the service worker opens', () => {
  it('asked for once, then taken off the address; the rest of it kept', () => {
    const replaceState = vi.fn();
    const id = needsAttentionStore.takeLink(
      { search: `?circle=${CIRCLE}&sos=${SOS_1.toUpperCase()}`, pathname: '/', hash: '' },
      { replaceState, state: null },
    );

    expect(id).toBe(SOS_1);
    expect(needsAttentionStore.focusRequested()).toBe(SOS_1);
    expect(replaceState).toHaveBeenCalledWith(null, '', `/?circle=${CIRCLE}`);
  });

  it('nothing to take without one, and a garbage id asks for nothing', () => {
    const replaceState = vi.fn();
    expect(needsAttentionStore.takeLink({ search: '?circle=x', pathname: '/', hash: '' }, { replaceState, state: null })).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
    expect(needsAttentionStore.takeLink({ search: '?sos=not-an-id', pathname: '/', hash: '#m' }, { replaceState, state: null })).toBeNull();
    expect(replaceState).toHaveBeenCalledWith(null, '', '/#m');
    expect(needsAttentionStore.focusRequested()).toBeNull();
  });
});

describe('the position: last known, sending, unavailable, updated', () => {
  it('an older raiser\'s alert reads as before: the fix\'s own time is the time they asked', async () => {
    active_list = [alert(SOS_1)];

    await needsAttentionStore.refresh();

    const [a] = needsAttentionStore.showing();
    expect(a.point?.fixAt).toBe(a.askedAt);
    expect(a.marker).toBeNull();
  });

  it('a fix taken before they asked keeps its own time and accuracy (their last known location)', async () => {
    active_list = [alert(SOS_1, { location: fixText(NOW - 3_600_000, { accuracy: 250 }) })];

    await needsAttentionStore.refresh();

    const [a] = needsAttentionStore.showing();
    expect(a).toMatchObject({ askedAt: NOW - 60_000, verdict: 'alarming', marker: null });
    expect(a.point).toMatchObject({ fixAt: NOW - 3_600_000, accuracy: 250 });
  });

  it('a marker opens: on the banner, named, with no point (no View on map, no pin) and no key read', async () => {
    active_list = [alert(SOS_1, { location: PENDING }), alert(SOS_2, { location: UNAVAIL })];

    await needsAttentionStore.refresh();

    expect(needsAttentionStore.showing().map((a) => [a.id, a.verdict, a.raiserId, a.marker, a.point]))
      .toEqual([[SOS_1, 'alarming', MAYA, 'pending', null], [SOS_2, 'alarming', MAYA, 'unavail', null]]);
    expect(needsAttentionStore.holds(SOS_1)).toBe(true);
    expect(readKeys).not.toHaveBeenCalled();
  });

  it('a marker counts toward current: seen current here, it stays an alarm after the circle rotates', async () => {
    active_list = [alert(SOS_1, { location: PENDING })];
    await needsAttentionStore.refresh();
    held = new Set([1, 2]);
    active = 2;

    await needsAttentionStore.refresh();

    expect(needsAttentionStore.showing().map((a) => [a.verdict, a.marker])).toEqual([['alarming', 'pending']]);
  });

  it('a marker under a key older than the one in use is history, as a point is', async () => {
    held = new Set([1, 2]);
    active = 2;
    active_list = [alert(SOS_1, { location: UNAVAIL })];

    await needsAttentionStore.refresh();

    expect(needsAttentionStore.alerts().map((a) => [a.verdict, a.marker, a.raiserId])).toEqual([['hidden', null, null]]);
  });

  it('garbage in the position field is still unopened: one key read, then hidden, as before', async () => {
    active_list = [alert(SOS_1, { location: '{"somethingElse":true}' })];

    await needsAttentionStore.refresh();

    expect(readKeys).toHaveBeenCalledTimes(1);
    expect(needsAttentionStore.alerts().map((a) => [a.verdict, a.point, a.marker])).toEqual([['hidden', null, null]]);
  });

  it('still sending from 12 minutes after they asked (10 + 2): "unavail", counted from the alert\'s own time', async () => {
    expect(PENDING_GIVES_UP_MS).toBe(12 * 60_000);
    active_list = [
      alert(SOS_1, { location: PENDING, askedAt: NOW - PENDING_GIVES_UP_MS + 1 }),
      alert(SOS_2, { location: PENDING, askedAt: NOW - PENDING_GIVES_UP_MS }),
    ];

    await needsAttentionStore.refresh();
    expect(needsAttentionStore.showing().map((a) => a.marker)).toEqual(['pending', 'unavail']);

    // The next 30 s read: the first one's window is over too.
    vi.setSystemTime(NOW + 30_000);
    await needsAttentionStore.refresh();
    expect(needsAttentionStore.showing().map((a) => a.marker)).toEqual(['unavail', 'unavail']);
  });

  it('a raiser behind on nothing, a browser behind on keys: the update opens after ONE bounded key read, no new toast', async () => {
    active_list = [alert(SOS_1, { location: PENDING })];
    await needsAttentionStore.refresh();
    const heard: AttentionAlert[] = [];
    const stop = needsAttentionStore.onLocationUpdated((a) => heard.push(a));
    // The circle rotated; the raiser's phone sealed the fix under v2, which this browser hasn't read yet.
    active_list = [alert(SOS_1, { version: 2, location: fixText(NOW - 20_000) })];
    readKeys.mockImplementation(async () => {
      held = new Set([1, 2]);
      active = 2;
      return true;
    });

    await needsAttentionStore.refresh();

    stop();
    expect(readKeys).toHaveBeenCalledTimes(1);
    expect(needsAttentionStore.showing().map((a) => [a.id, a.verdict, a.marker, a.point?.fixAt]))
      .toEqual([[SOS_1, 'alarming', null, NOW - 20_000]]);
    expect(heard, 'not acknowledged here: its banner row says it, no toast').toEqual([]);
  });

  it('an update changes the alert, never its id: the banner\'s row (keyed by id) is not rebuilt', async () => {
    active_list = [alert(SOS_1, { location: PENDING })];
    await needsAttentionStore.refresh();
    const before = needsAttentionStore.showing()[0];
    active_list = [alert(SOS_1, { location: fixText(NOW - 30_000, { accuracy: 20 }) })];

    await needsAttentionStore.refresh();

    const after = needsAttentionStore.showing()[0];
    expect(after.id).toBe(before.id);
    expect(after).not.toBe(before);
    expect([after.marker, after.point?.fixAt, after.point?.accuracy]).toEqual([null, NOW - 30_000, 20]);
  });
});

describe('a newer position for an alert acknowledged here (the quiet toast)', () => {
  let heard: AttentionAlert[];
  let stop: () => void;

  beforeEach(() => {
    heard = [];
    stop = needsAttentionStore.onLocationUpdated((a) => heard.push(a));
    apiPostMock.mockResolvedValue({ success: true, data: {} });
  });

  afterEach(() => stop());

  it('heard once per newer position: a fix where there was a marker, then another fix', async () => {
    active_list = [alert(SOS_1, { location: PENDING })];
    await needsAttentionStore.refresh();
    await needsAttentionStore.acknowledge(SOS_1);

    active_list = [alert(SOS_1, { location: fixText(NOW - 30_000, { accuracy: 300 }) })];
    await needsAttentionStore.refresh();
    await needsAttentionStore.refresh();
    expect(heard.map((a) => [a.id, a.point?.fixAt])).toEqual([[SOS_1, NOW - 30_000]]);

    active_list = [alert(SOS_1, { location: fixText(NOW, { accuracy: 15, latitude: 37.3352 }) })];
    await needsAttentionStore.refresh();
    expect(heard.map((a) => [a.id, a.point?.fixAt, a.point?.accuracy])).toEqual([[SOS_1, NOW - 30_000, 300], [SOS_1, NOW, 15]]);
    expect(needsAttentionStore.showing(), 'acknowledged: off the banner').toEqual([]);
  });

  it('not heard for the same position sealed again (a key rotation\'s reseal), nor for one only opened again', async () => {
    active_list = [alert(SOS_1)];
    await needsAttentionStore.refresh();
    await needsAttentionStore.acknowledge(SOS_1);

    // Sealed again under a newer key, the same position: nothing new to see.
    held = new Set([1, 2]);
    active = 2;
    active_list = [alert(SOS_1, { version: 2 })];
    await needsAttentionStore.refresh();
    // Unreadable for a while (a key not here yet, and the read failed), then readable again.
    held = new Set([1, 2]);
    active_list = [alert(SOS_1, { version: 3 })];
    readKeys.mockResolvedValue(false);
    await needsAttentionStore.refresh();
    expect(needsAttentionStore.alerts()[0].verdict).toBe('cantCheck');
    held = new Set([1, 2, 3]);
    active = 3;
    await needsAttentionStore.refresh();
    expect(needsAttentionStore.alerts()[0].verdict).toBe('alarming');

    expect(heard).toEqual([]);
  });

  it('not heard for an alert acknowledged elsewhere, nor for one nobody here answered (its banner row says it)', async () => {
    active_list = [alert(SOS_1, { acknowledged: true, location: PENDING }), alert(SOS_2, { location: PENDING })];
    await needsAttentionStore.refresh();
    active_list = [
      alert(SOS_1, { acknowledged: true, location: fixText(NOW) }),
      alert(SOS_2, { location: fixText(NOW) }),
    ];

    await needsAttentionStore.refresh();

    expect(heard).toEqual([]);
    expect(needsAttentionStore.showing().map((a) => a.id)).toEqual([SOS_2]);
  });

  it('not heard once stopped, nor after a sign-out', async () => {
    active_list = [alert(SOS_1, { location: PENDING })];
    await needsAttentionStore.refresh();
    await needsAttentionStore.acknowledge(SOS_1);
    needsAttentionStore.clear();
    active_list = [alert(SOS_1, { location: fixText(NOW) })];
    await needsAttentionStore.refresh();
    expect(heard, 'sign-out forgets what was acknowledged here').toEqual([]);

    await needsAttentionStore.acknowledge(SOS_1);
    stop();
    active_list = [alert(SOS_1, { location: fixText(NOW + 60_000) })];
    await needsAttentionStore.refresh();
    expect(heard).toEqual([]);
  });
});

describe('the opened location', () => {
  it('reads the packed location\'s JSON as lib/crypto hands it back, with the fix\'s own time and accuracy', () => {
    const p = pointFromLocationJson(fixText(NOW - 600_000, { accuracy: 350 }));
    expect(p?.lat).toBeCloseTo(APPLE_PARK.latitude, 6);
    expect(p?.lng).toBeCloseTo(APPLE_PARK.longitude, 6);
    expect(p?.fixAt).toBe(NOW - 600_000);
    expect(p?.accuracy).toBe(350);
  });

  it('no accuracy, or one that is not a distance, is unknown; a time that is not one is none', () => {
    expect(pointFromLocationJson(fixText(NOW))?.accuracy).toBeNull();
    expect(pointFromLocationJson('{"latitude": 1, "longitude": 2, "timestamp": 5, "accuracy": null}')).toEqual({ lat: 1, lng: 2, fixAt: 5, accuracy: null });
    expect(pointFromLocationJson('{"latitude": 1, "longitude": 2, "timestamp": "5", "accuracy": -1}')).toEqual({ lat: 1, lng: 2, fixAt: null, accuracy: null });
    expect(pointFromLocationJson('{"latitude": 1, "longitude": 2}')).toEqual({ lat: 1, lng: 2, fixAt: null, accuracy: null });
  });

  it('a marker is not a point, and a point is not a marker', () => {
    expect(pointFromLocationJson(PENDING)).toBeNull();
    expect(pointFromLocationJson(UNAVAIL)).toBeNull();
    expect(markerFromLocationText(PENDING)).toBe('pending');
    expect(markerFromLocationText(UNAVAIL)).toBe('unavail');
    expect(markerFromLocationText(fixText(NOW))).toBeNull();
  });

  it('the markers are 22 bytes, like a packed position with accuracy: the server can\'t tell them apart', () => {
    const packed = encodeLocation({ ...APPLE_PARK, timestamp: NOW, accuracy: 12 });
    for (const marker of [PENDING, UNAVAIL]) {
      expect(new TextEncoder().encode(marker).length).toBe(22);
      expect(packed.length).toBe(22);
    }
  });

  it('only those exact bytes are a marker: anything else in the field stays unopened, as before', () => {
    for (const text of [`${PENDING} `, ` ${PENDING}`, `${UNAVAIL}\n`, '{ "position":"pending"}', '{"position": "pending"}',
      '{"position":"Pending"}', '{"position":"unavailable"}', '{"position":"pending","x":1}', '{"pending":true}',
      '{"unavailable":true}  ', 'x', '{}', 'null', '[]', 'constructor', '__proto__', 'toString']) {
      expect(markerFromLocationText(text), JSON.stringify(text)).toBeNull();
    }
  });

  it('refuses anything that is not a point on the globe', () => {
    expect(pointFromLocationJson('not json')).toBeNull();
    expect(pointFromLocationJson('{"latitude": 91, "longitude": 0}')).toBeNull();
    expect(pointFromLocationJson('{"latitude": "x", "longitude": 0}')).toBeNull();
    expect(pointFromLocationJson('null')).toBeNull();
  });
});

describe('the marks are kept across a reload', () => {
  it('rotated and reloaded before anyone answered: the alert still holds, by its kept mark', async () => {
    active_list = [alert(SOS_1, { version: 1 })];
    await needsAttentionStore.refresh();
    expect(needsAttentionStore.showing().map((a) => a.id)).toEqual([SOS_1]);

    // Another member leaves, the key rotates, and the page loads again.
    held = new Set([1, 2]);
    active = 2;
    const page = await reload();
    await page.refresh();

    expect(page.showing()[0]).toMatchObject({ id: SOS_1, verdict: 'alarming', raiserId: MAYA, askedAt: NOW - 60_000 });
    expect(page.holds(SOS_1)).toBe(true);
    // Its facts are the fields opened under the older key; the mark keeps no who or where.
    expect(JSON.stringify(storage.dump())).not.toContain(MAYA);
  });

  it('without the kept mark the same alert would be history: what the mark is for', async () => {
    active_list = [alert(SOS_1, { version: 1 })];
    await needsAttentionStore.refresh();
    held = new Set([1, 2]);
    active = 2;
    storage = memoryStorage();

    const page = await reload();
    await page.refresh();

    expect(page.alerts()[0].verdict).toBe('hidden');
  });

  it('a resolved one stays closed after a reload, whatever the server still lists', async () => {
    active_list = [alert(SOS_1), alert(SOS_2)];
    await needsAttentionStore.refresh();
    needsAttentionStore.close(SOS_1);

    const page = await reload();
    await page.refresh();

    expect(page.showing().map((a) => a.id)).toEqual([SOS_2]);
  });

  it('a raiser shown gone stays so after a reload: never sticky again', async () => {
    active_list = [alert(SOS_1, { version: 1 })];
    await needsAttentionStore.refresh();
    held = new Set([1, 2]);
    active = 2;
    shown = false;
    await needsAttentionStore.refresh();
    expect(needsAttentionStore.alerts()[0].verdict).toBe('hidden');

    shown = true;
    const page = await reload();
    await page.refresh();

    expect(page.alerts()[0].verdict).toBe('hidden');
  });

  it('another account signed in on this page reads none of them', async () => {
    active_list = [alert(SOS_1, { version: 1 })];
    await needsAttentionStore.refresh();
    held = new Set([1, 2]);
    active = 2;
    const other = '33333333-0000-0000-0000-000000000009';
    configureNeedsAttention({ ...deps(), currentUserId: () => other });

    await needsAttentionStore.refresh();

    expect(needsAttentionStore.alerts()[0].verdict, "ME's mark makes nothing sticky for another account").toBe('hidden');
    expect(Object.keys(storage.dump())).toEqual([`pingolin.attention_marks.${ME}`]);
  });

  it('each account keeps its own, and sign-out drops them', async () => {
    active_list = [alert(SOS_1, { version: 1 })];
    await needsAttentionStore.refresh();
    expect(Object.keys(storage.dump())).toEqual([`pingolin.attention_marks.${ME}`]);

    needsAttentionStore.clear();

    expect(storage.dump()).toEqual({});
  });

  it('storage that can\'t be used leaves the marks in memory, as before', async () => {
    const refusing: Storage = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('quota'); },
      removeItem: () => { throw new Error('denied'); },
      clear: () => {},
      key: () => null,
      length: 0,
    };
    configureNeedsAttention({ ...deps(), storage: () => refusing });
    active_list = [alert(SOS_1, { version: 1 })];
    await needsAttentionStore.refresh();
    held = new Set([1, 2]);
    active = 2;

    await needsAttentionStore.refresh();

    expect(needsAttentionStore.showing().map((a) => a.id), 'sticky on this page still').toEqual([SOS_1]);
    expect(() => needsAttentionStore.clear()).not.toThrow();
  });
});

it('clear() forgets everything, the sticky marks too', async () => {
  active_list = [alert(SOS_1, { version: 1 })];
  await needsAttentionStore.refresh();
  needsAttentionStore.clear();
  expect(needsAttentionStore.alerts()).toEqual([]);

  held = new Set([1, 2]);
  active = 2;
  await needsAttentionStore.refresh();
  expect(needsAttentionStore.alerts()[0].verdict, 'a forgotten mark makes nothing sticky').toBe('hidden');
});
