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

// Names in notifications on the web, the store's half:
// - every row with someone to name is named before its toast shows, so a toast
//   never changes its words under the reader;
// - a place crossing this page already showed from a position it opened gets
//   no second toast from the server's row (the cross-path claim covers the
//   toast path too), and the bell still lists it;
// - a "needs attention" row brings the banner up to date first, and gets no
//   5 s toast when the banner holds the alert (the banner stays until it is
//   answered), but still toasts when the banner could not read it.
//
// The real store and the real place-alert claim; the API is a table, as in
// notifications.pollCollapse.test.ts.

const { apiGetMock } = vi.hoisted(() => ({ apiGetMock: vi.fn() }));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
}));
// The evaluator's own inputs, which these tests don't use.
vi.mock('./places', () => ({ placesStore: { places: () => [] } }));
vi.mock('./placeAlerts', () => ({ placeAlertsStore: { alerts: () => [] } }));

import { configureNotifications, notificationsStore, type Notification } from './notifications';
import { claimServerPlaceCrossing } from './placeAlertEvaluator';
import { alreadySurfacedNearby, claim, clearLedger } from '../lib/placeAlertLedger';
import { notificationCopy, type NamedFacts } from '../lib/notificationCopy';
import { namedFacts } from '../lib/notificationFacts';
import { translate, type Translate } from '../lib/i18n/translate';

const POLL_INTERVAL_MS = 30000;
const CIRCLE = '33333333-3333-3333-3333-333333333333';
const MAYA = '22222222-2222-2222-2222-222222222222';
const PLACE = '77777777-7777-7777-7777-777777777777';

/** Server rows, word for word (see lib/notificationCopy.test.ts for where each comes from). */
const placeAlertRow = (id: string, title = 'Member arrived at a place') => ({
  id,
  circle_id: CIRCLE,
  notification_type: 'place_alert',
  title,
  body: null,
  metadata: { place_alert_id: '99999999-9999-9999-9999-999999999999', place_id: PLACE, target_user_id: MAYA, event_type_hash: 'h' },
  is_read: false,
  created_at: '2026-10-14T10:00:00Z',
});
const sosRow = (id: string, type: 'sos_alert' | 'sos_resolved', sosId: string) => ({
  id,
  circle_id: CIRCLE,
  notification_type: type,
  title: type === 'sos_alert' ? 'Someone needs attention' : 'Alert resolved',
  body: type === 'sos_alert'
    ? 'A circle member asked their circle to check on them'
    : 'A circle member marked the request to check on them resolved',
  metadata: { sos_id: sosId, circle_id: CIRCLE },
  is_read: false,
  created_at: '2026-10-14T10:00:00Z',
});

let table: object[] = [];
const unread = () => table.filter((n) => !(n as { is_read: boolean }).is_read).length;

function installApi() {
  apiGetMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/v1/notifications/unread-count')) return { success: true, data: { count: unread() } };
    if (url.startsWith('/api/v1/notifications?')) return { success: true, data: { notifications: table, unread_count: unread() } };
    throw new Error(`unexpected GET ${url}`);
  });
}

/** Start with an empty bell, then let `rows` arrive on the next poll. */
async function arrive(rows: object[]) {
  await notificationsStore.init();
  table = [...rows, ...table];
  await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
}

const toastIds = () => notificationsStore.toastQueue().map((t) => t.notification.id);

beforeEach(() => {
  vi.stubGlobal('window', {
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: number) => clearInterval(id),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: number) => clearTimeout(id),
  });
  vi.useFakeTimers();
  table = [];
  apiGetMock.mockReset();
  installApi();
  clearLedger();
  configureNotifications({
    resolveFacts: async () => null,
    attentionFactsNow: undefined,
    nameNow: undefined,
    claimPlaceCrossing: claimServerPlaceCrossing,
    onAttentionRows: undefined,
    holdsAttention: undefined,
    onTick: undefined,
  });
});

afterEach(() => {
  notificationsStore.destroy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clearLedger();
});

describe('a place crossing is not toasted twice (the cross-path claim on the toast path)', () => {
  it('no toast for a crossing this page already showed from a position it opened; the bell keeps the row', async () => {
    const now = Date.now();
    // The local evaluator surfaced Maya arriving at the place a moment ago.
    expect(claim({ placeId: PLACE, userId: MAYA, transition: 'enter', crossedAt: now }, 'local', now, false)).toBe(true);

    await arrive([placeAlertRow('row-1')]);

    expect(notificationsStore.notifications().map((n) => n.id)).toEqual(['row-1']);
    expect(toastIds(), 'the same crossing, toasted a second time from the server row').toEqual([]);
  });

  it('a crossing nothing here showed is toasted, and claimed, so the local path does not raise it again', async () => {
    await arrive([placeAlertRow('row-1')]);

    expect(toastIds()).toEqual(['row-1']);
    expect(alreadySurfacedNearby(PLACE, MAYA, 'enter', 'server', Date.now(), 60_000)).toBe(true);
  });

  it('the direction comes from the row: a local arrival does not swallow a departure', async () => {
    const now = Date.now();
    claim({ placeId: PLACE, userId: MAYA, transition: 'enter', crossedAt: now }, 'local', now, false);

    await arrive([placeAlertRow('row-2', 'Member left a place')]);

    expect(toastIds()).toEqual(['row-2']);
  });
});

describe('rows are named before their toast shows', () => {
  it('the toast appears only once its names are in, so it never changes words under the reader', async () => {
    let release: (facts: NamedFacts) => void = () => {};
    configureNotifications({
      resolveFacts: () => new Promise<NamedFacts>((resolve) => { release = resolve; }),
    });

    await notificationsStore.init();
    table = [placeAlertRow('row-1')];
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

    // The bell already has it; the toast waits for the names.
    expect(notificationsStore.notifications().map((n) => n.id)).toEqual(['row-1']);
    expect(toastIds()).toEqual([]);

    release({ person: 'Maya', personId: MAYA, place: 'Home' });
    await vi.advanceTimersByTimeAsync(0);

    expect(toastIds()).toEqual(['row-1']);
    const shown = notificationsStore.toastQueue()[0].notification;
    expect(notificationsStore.factsFor(shown)).toEqual({ person: 'Maya', personId: MAYA, place: 'Home' });
  });

  it('a failed lookup still toasts (in generic words), and never loses the row', async () => {
    configureNotifications({ resolveFacts: async () => { throw new Error('network'); } });

    await arrive([placeAlertRow('row-1')]);

    expect(toastIds()).toEqual(['row-1']);
    expect(notificationsStore.factsFor(notificationsStore.notifications()[0])).toBeUndefined();
  });

  it('the rows already there at the first fetch are named for the bell (and not toasted)', async () => {
    const asked: string[] = [];
    configureNotifications({
      resolveFacts: async (n: Notification) => { asked.push(n.id); return { person: 'Maya', personId: MAYA }; },
    });
    table = [{ ...placeAlertRow('old'), is_read: true }];

    await notificationsStore.init();
    await vi.advanceTimersByTimeAsync(0);

    expect(asked).toEqual(['old']);
    expect(notificationsStore.factsFor(notificationsStore.notifications()[0])?.person).toBe('Maya');
    expect(toastIds()).toEqual([]);
  });

  it('someone unnamed when the row came in is named once a later roster pass names them', async () => {
    let rosterKnows = false;
    configureNotifications({
      resolveFacts: async () => ({ person: null, personId: MAYA, place: 'Home' }),
      nameNow: (circleId, userId) => (rosterKnows && circleId === CIRCLE && userId === MAYA ? 'Maya' : null),
    });
    await arrive([placeAlertRow('row-1')]);
    const n = notificationsStore.notifications()[0];

    expect(notificationsStore.factsFor(n)?.person).toBeNull();
    rosterKnows = true;
    expect(notificationsStore.factsFor(n)?.person).toBe('Maya');
  });
});

describe('"needs attention" rows and the banner', () => {
  it('the banner is brought up to date first, and an alert it holds gets no 5 s toast', async () => {
    const events: string[] = [];
    configureNotifications({
      onAttentionRows: async (rows) => { events.push(`banner:${rows.map((r) => r.id).join(',')}`); },
      holdsAttention: (sosId) => { events.push(`holds:${sosId}`); return sosId === 'sos-1'; },
    });

    await arrive([sosRow('row-sos', 'sos_alert', 'sos-1')]);

    expect(events).toEqual(['banner:row-sos', 'holds:sos-1']);
    expect(toastIds()).toEqual([]);
    expect(notificationsStore.notifications().map((n) => n.id)).toEqual(['row-sos']);
  });

  it('an alert the banner could not read (a failed read, one already over) still toasts', async () => {
    configureNotifications({
      onAttentionRows: async () => { throw new Error('network'); },
      holdsAttention: () => false,
    });

    await arrive([sosRow('row-sos', 'sos_alert', 'sos-1')]);

    expect(toastIds()).toEqual(['row-sos']);
  });

  it('a needs-attention row toasts straight after the banner read: no other row\'s slow lookup holds it back', async () => {
    let release: (facts: NamedFacts) => void = () => {};
    configureNotifications({
      // The place alert's names wait on a roster read that takes its time.
      resolveFacts: (n: Notification) => (n.notificationType === 'place_alert'
        ? new Promise<NamedFacts>((resolve) => { release = resolve; })
        : Promise.resolve(null)),
      attentionFactsNow: () => ({ person: null, personId: null, circle: 'Family' }),
      onAttentionRows: async () => {},
      // The banner can't check it: its row is the alarm here.
      holdsAttention: () => false,
    });

    await arrive([sosRow('row-sos', 'sos_alert', 'sos-1'), placeAlertRow('row-pa')]);

    expect(toastIds(), 'the needs-attention toast did not wait').toEqual(['row-sos']);
    const shown = notificationsStore.toastQueue()[0].notification;
    expect(notificationsStore.factsFor(shown), 'named from what the page holds, before it shows')
      .toEqual({ person: null, personId: null, circle: 'Family' });

    release({ person: 'Maya', personId: MAYA, place: 'Home' });
    await vi.advanceTimersByTimeAsync(0);
    expect(toastIds()).toEqual(['row-pa', 'row-sos']);
  });

  it('a resolved row reaches the banner too', async () => {
    const seen: Notification[][] = [];
    configureNotifications({ onAttentionRows: async (rows) => { seen.push(rows); } });

    await arrive([sosRow('row-res', 'sos_resolved', 'sos-1'), placeAlertRow('row-pa')]);

    expect(seen.map((rows) => rows.map((r) => r.id))).toEqual([['row-res']]);
  });

  it('the banner reads the active alerts at start and on every 30 s poll', async () => {
    const ticks: number[] = [];
    configureNotifications({ onTick: () => { ticks.push(Date.now()); } });

    await notificationsStore.init();
    expect(ticks).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    expect(ticks).toHaveLength(3);
  });
});

/**
 * The person who asked for a check sees who is responding, and who closed it,
 * in the words the phones use: each row names its own responder, with how many
 * others responded to the same alert before it, "{name} and {n} others are
 * responding"; a row's words never change when later ones arrive. The three
 * rows are word for word what the server's own handler writes; the rest are
 * copies of them with another id, time and person. The real facts, copy and
 * store.
 */
describe('who is responding, and who closed it (decision 13), on the server\'s own rows', () => {
  // GET /api/v1/notifications items (an owner resolved it).
  const ACK = JSON.parse('{"body":"A circle member acknowledged your request to check on you","circle_id":"3f732f98-6e9d-45e2-a971-30f72e786cb1","created_at":"2026-10-14T20:39:21.845429Z","created_day_bucket":20740,"id":"37a1ae94-afdb-4043-b41a-776076058ef8","is_read":false,"metadata":{"acknowledged_by":"339661a0-9a37-4988-b3a5-bd6a112c8b8c","circle_id":"3f732f98-6e9d-45e2-a971-30f72e786cb1","sos_id":"32162662-6a12-4c71-be95-9f88171aed27"},"notification_type":"sos_acknowledged","title":"Someone is responding"}');
  const RESOLVED_ASKER = JSON.parse('{"body":"A circle member marked the request to check on them resolved","circle_id":"3f732f98-6e9d-45e2-a971-30f72e786cb1","created_at":"2026-10-14T20:39:22.659969Z","created_day_bucket":20740,"id":"8e09fc14-59aa-429e-9dd4-28adfee0ce08","is_read":false,"metadata":{"circle_id":"3f732f98-6e9d-45e2-a971-30f72e786cb1","closed_by":"9b3a161c-c1b1-4790-91a4-12b76f597f1a","sos_id":"32162662-6a12-4c71-be95-9f88171aed27"},"notification_type":"sos_resolved","title":"Alert resolved"}');
  const RESOLVED_OTHER = JSON.parse('{"body":"A circle member marked the request to check on them resolved","circle_id":"3f732f98-6e9d-45e2-a971-30f72e786cb1","created_at":"2026-10-14T20:39:22.659969Z","created_day_bucket":20740,"id":"5207c992-acf1-4b37-8754-76bf02d87abe","is_read":false,"metadata":{"circle_id":"3f732f98-6e9d-45e2-a971-30f72e786cb1","sos_id":"32162662-6a12-4c71-be95-9f88171aed27"},"notification_type":"sos_resolved","title":"Alert resolved"}');
  const C = '3f732f98-6e9d-45e2-a971-30f72e786cb1';
  const OLIVIA = '339661a0-9a37-4988-b3a5-bd6a112c8b8c';
  const ADA = '9b3a161c-c1b1-4790-91a4-12b76f597f1a';
  const BEN = '55555555-5555-5555-5555-555555555555';
  const STRANGER = '44444444-4444-4444-4444-444444444444';
  const ASKER = '66666666-6666-6666-6666-666666666666';
  const READER_OTHER = '77777777-7777-4777-8777-777777777777';
  const another = (id: string, at: string, by: string) => ({ ...ACK, id, created_at: at, metadata: { ...ACK.metadata, acknowledged_by: by } });
  const names: Record<string, string> = { [OLIVIA]: 'Olivia', [ADA]: 'Ada', [BEN]: 'Ben', [ASKER]: 'Asker' };
  const t: Translate = (key, params) => translate('en', key, params);
  const words = (n: Notification) => notificationCopy(t, n, notificationsStore.factsFor(n));
  const bell = () => Object.fromEntries(notificationsStore.notifications().map((n) => [n.id, words(n).title]));
  const toasts = () => notificationsStore.toastQueue().map((toast) => words(toast.notification).title);

  const readAs = (me: string) => configureNotifications({
    resolveFacts: (n) => namedFacts(n, {
      currentUserId: () => me,
      resolveMemberName: async (circleId, userId) => (circleId === C ? names[userId] ?? null : null),
      memberNameAnywhere: () => null,
      placeName: () => null,
      circleName: () => 'Family',
      openUserId: () => null,
      raiserOf: async () => ASKER,
      claimantOf: async () => null,
    }),
    nameNow: undefined,
  });

  it('one responder: "{name} is responding", and the body says who', async () => {
    readAs(ASKER);
    await arrive([ACK]);
    const row = notificationsStore.notifications()[0];
    expect(words(row)).toEqual({ title: 'Olivia is responding', body: 'Olivia acknowledged your request to check on you' });
    expect(toasts()).toEqual(['Olivia is responding']);
  });

  it('a later responder: "{name} and 1 other are responding"; the earlier row keeps its words', async () => {
    readAs(ASKER);
    await arrive([ACK]);
    table = [another('a2', '2026-10-14T20:40:01.000000Z', BEN), ...table];
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(bell()).toEqual({ a2: 'Ben and 1 other are responding', [ACK.id]: 'Olivia is responding' });
    expect(toasts()).toEqual(['Ben and 1 other are responding']);
  });

  it('read together: each row its own toast, counting only the ones before it; one this browser can\'t name still counts', async () => {
    readAs(ASKER);
    await arrive([
      another('a3', '2026-10-14T20:40:30.000000Z', STRANGER),
      another('a2', '2026-10-14T20:40:01.000000Z', BEN),
      ACK,
    ]);
    expect(bell()).toEqual({
      a3: 'Someone and 2 others are responding',
      a2: 'Ben and 1 other are responding',
      [ACK.id]: 'Olivia is responding',
    });
    expect(toasts().sort()).toEqual(['Ben and 1 other are responding', 'Olivia is responding', 'Someone and 2 others are responding']);
    // Unnamed: the server's own body.
    const a3 = notificationsStore.notifications().find((n) => n.id === 'a3')!;
    expect(words(a3).body).toBe(ACK.body);
  });

  it('closed: the asker\'s row says who ("{name} closed the alert"); another member\'s row is as before', async () => {
    readAs(ASKER);
    await arrive([RESOLVED_ASKER]);
    expect(words(notificationsStore.notifications()[0])).toEqual({ title: 'Alert resolved', body: 'Ada closed the alert' });
    notificationsStore.destroy();
    table = [];
    readAs(READER_OTHER);
    await arrive([RESOLVED_OTHER]);
    expect(words(notificationsStore.notifications()[0])).toEqual({ title: 'Alert resolved', body: 'The request to check on Asker was marked resolved.' });
  });

  it('who closed it, unnamed at first, is named from the rosters as soon as the page holds them', async () => {
    let rosterHasAda = false;
    configureNotifications({
      resolveFacts: async () => ({ person: null, personId: ASKER, isSelf: true, circle: 'Family', closer: null, closerId: ADA, closerIsSelf: false }),
      nameNow: (_circle, userId) => (rosterHasAda && userId === ADA ? 'Ada' : null),
    });
    await arrive([RESOLVED_ASKER]);
    const n = notificationsStore.notifications()[0];
    expect(words(n).body).toBe('Someone closed the alert');
    rosterHasAda = true;
    expect(words(n).body).toBe('Ada closed the alert');
  });
});

/**
 * An invitation that arrives while Track web is open shows in the bell, and
 * must be possible to accept without a reload. So a new invitation row tells
 * the page to read its received invitations again;
 * pages/MapView.receivedInvites.test.ts pins the page's half.
 */
describe('a new invitation row reads the received invitations again', () => {
  const inviteRow = (id: string, at = '2026-10-14T21:23:29Z') => ({
    id,
    circle_id: null,
    notification_type: 'circle_invite',
    title: 'Circle Invite',
    body: "You've been invited to join a circle",
    metadata: {},
    is_read: false,
    created_at: at,
  });

  it('a new one, once; not the rows the first fetch found, not again on the next poll, not for other types', async () => {
    const seen: string[][] = [];
    configureNotifications({ onInvitationRows: (rows) => { seen.push(rows.map((r) => r.id)); } });
    table = [inviteRow('old-invite', '2026-10-14T20:00:00Z')];
    await notificationsStore.init();
    expect(seen, 'the first fetch: what is there is not news').toEqual([]);

    table = [inviteRow('new-invite'), placeAlertRow('pa-1'), ...table];
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(seen).toEqual([['new-invite']]);

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(seen, 'the same rows on the next poll').toEqual([['new-invite']]);
    configureNotifications({ onInvitationRows: undefined });
  });

  it('a page that throws while reading them does not break the bell', async () => {
    configureNotifications({ onInvitationRows: () => { throw new Error('boom'); } });
    await notificationsStore.init();
    table = [inviteRow('new-invite'), ...table];
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(notificationsStore.notifications().map((n) => n.id)).toEqual(['new-invite']);
    configureNotifications({ onInvitationRows: undefined });
  });
});

/**
 * After the owner refuses a claim, the claimant's open page must stop showing
 * "You asked to take over this circle … 14 days left", and a new claim must
 * reach an owner's open page at once. The server writes the claimant a
 * `circle_ownership_refused` row; a new takeover row tells the page to read
 * that circle's claim again. pages/MapView.ownershipRows.test.ts pins the
 * page's half.
 */
describe('a new takeover row reads that circle\'s claim again', () => {
  const takeoverRow = (id: string, type: string, at = '2026-10-19T02:00:00Z') => ({
    id,
    circle_id: CIRCLE,
    notification_type: type,
    title: type === 'circle_ownership_refused' ? 'Your request to take over was refused' : 'Someone asked to take over your circle',
    body: type === 'circle_ownership_refused' ? 'The owner refused your request to take over this circle. It stays theirs.' : null,
    metadata: { claim_id: '55555555-5555-5555-5555-555555555555' },
    is_read: false,
    created_at: at,
  });

  it('asked, refused or handed over: once, with the circle; not what the first fetch found, not again, not for other types', async () => {
    const seen: string[][] = [];
    configureNotifications({ onOwnershipRows: (rows) => { seen.push(rows.map((r) => `${r.id}@${r.circleId}`)); } });
    table = [takeoverRow('old-claim', 'circle_ownership_claim', '2026-10-18T20:00:00Z')];
    await notificationsStore.init();
    expect(seen, 'the first fetch: what is there is not news').toEqual([]);

    table = [
      takeoverRow('refused', 'circle_ownership_refused'),
      takeoverRow('claim', 'circle_ownership_claim'),
      takeoverRow('handed', 'circle_ownership_transferred'),
      placeAlertRow('pa-1'),
      ...table,
    ];
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(seen).toEqual([[`refused@${CIRCLE}`, `claim@${CIRCLE}`, `handed@${CIRCLE}`]]);

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(seen, 'the same rows on the next poll').toEqual([[`refused@${CIRCLE}`, `claim@${CIRCLE}`, `handed@${CIRCLE}`]]);
    configureNotifications({ onOwnershipRows: undefined });
  });

  it('a page that throws while reading them does not break the bell', async () => {
    configureNotifications({ onOwnershipRows: () => { throw new Error('boom'); } });
    await notificationsStore.init();
    table = [takeoverRow('refused', 'circle_ownership_refused'), ...table];
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(notificationsStore.notifications().map((n) => n.id)).toEqual(['refused']);
    configureNotifications({ onOwnershipRows: undefined });
  });
});

describe('a row named while the page was still loading is named once it can be', () => {
  // After a reload the one lookup of a check-in's or a needs-attention row's
  // names can run before the circle's key and name are in. The rows are looked
  // up again, or they would stay "A member checked in."
  const checkInRow = (id: string) => ({
    id,
    circle_id: CIRCLE,
    notification_type: 'check_in',
    title: 'Check-in',
    body: 'A circle member has checked in.',
    metadata: { check_in_id: '88888888-8888-8888-8888-888888888888', encrypted_user_id: 'aa', user_id_nonce: 'bb' },
    is_read: false,
    created_at: '2026-10-14T10:00:00Z',
  });
  const SOS = '44444444-4444-4444-4444-444444444444';

  async function load(rows: object[], resolve: (n: Notification) => NamedFacts) {
    const asked: string[] = [];
    configureNotifications({ resolveFacts: async (n) => { asked.push(n.id); return resolve(n); } });
    table = rows;
    await notificationsStore.init();
    await vi.advanceTimersByTimeAsync(0);
    return asked;
  }
  const row = (id: string) => notificationsStore.notifications().find((n) => n.id === id)!;

  it('a check-in looked up before the key: named after the circle list is read, with no reload', async () => {
    let keyIn = false;
    await load([checkInRow('row-c')], () => (keyIn ? { person: 'Maya', personId: MAYA } : { person: null, personId: null }));
    expect(notificationsStore.factsFor(row('row-c'))).toMatchObject({ person: null, personId: null });

    keyIn = true;
    await notificationsStore.nameAgain();

    expect(notificationsStore.factsFor(row('row-c'))).toMatchObject({ person: 'Maya', personId: MAYA });
  });

  it('a needs-attention row looked up before the circle\'s name: its circle after the list is read', async () => {
    let namesIn = false;
    await load([sosRow('row-s', 'sos_alert', SOS)], () => ({ person: 'Maya', personId: MAYA, circle: namesIn ? 'Family' : null }));
    expect(notificationsStore.factsFor(row('row-s'))?.circle ?? null).toBeNull();

    namesIn = true;
    await notificationsStore.nameAgain();

    expect(notificationsStore.factsFor(row('row-s'))).toMatchObject({ person: 'Maya', circle: 'Family' });
  });

  it('a complete row is never looked up again; one that is still short is, each time the list is read', async () => {
    const asked = await load([sosRow('row-done', 'sos_alert', SOS), checkInRow('row-short')], (n) => (
      n.id === 'row-done' ? { person: 'Maya', personId: MAYA, circle: 'Family' } : { person: null, personId: null }
    ));
    expect(asked.sort()).toEqual(['row-done', 'row-short']);

    await notificationsStore.nameAgain();
    await notificationsStore.nameAgain();

    expect(asked.filter((id) => id === 'row-done'), 'a complete row looked up again').toHaveLength(1);
    expect(asked.filter((id) => id === 'row-short')).toHaveLength(3);
  });

  it('a second answer that fills nothing more leaves the row as it was', async () => {
    let second = false;
    await load([sosRow('row-s', 'sos_alert', SOS)], () => (second ? { person: null, personId: null, circle: null } : { person: 'Maya', personId: MAYA, circle: null }));

    second = true;
    await notificationsStore.nameAgain();

    expect(notificationsStore.factsFor(row('row-s'))).toMatchObject({ person: 'Maya', personId: MAYA });
  });

  it('a crossing whose time opens only once the keys are in: its time then, and nothing it had is lost', async () => {
    const crossedAt = Date.parse('2026-10-14T09:00:00Z');
    let keyIn = false;
    const asked = await load([placeAlertRow('row-late')], () => (
      keyIn
        ? { person: null, personId: MAYA, place: null, crossedAt }
        : { person: 'Maya', personId: MAYA, place: 'Home', crossedAt: null }
    ));
    expect(notificationsStore.factsFor(row('row-late'))?.crossedAt ?? null).toBeNull();

    keyIn = true;
    await notificationsStore.nameAgain();
    expect(notificationsStore.factsFor(row('row-late'))).toMatchObject({ person: 'Maya', place: 'Home', crossedAt });

    // Complete now: never looked up again.
    const before = asked.length;
    await notificationsStore.nameAgain();
    expect(asked).toHaveLength(before);
  });

  it('a crossing told late keeps the place in the list the server gave it', async () => {
    const early = Date.parse('2026-10-14T01:00:00Z');
    await load([placeAlertRow('row-late'), checkInRow('row-check')], (n) => (
      n.id === 'row-late' ? { person: 'Maya', personId: MAYA, crossedAt: early } : { person: 'Maya', personId: MAYA }
    ));
    expect(notificationsStore.notifications().map((n) => n.id)).toEqual(['row-late', 'row-check']);
  });
});
