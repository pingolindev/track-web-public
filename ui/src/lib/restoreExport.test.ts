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

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resolve } from 'path';
import { readCode } from './readCode.fixture';

/**
 * Restoring a Track export.
 *
 * These cover what a restore decides: not creating garbage from rows the file
 * couldn't decrypt, reading a 409 as "already there" rather than a failure, and
 * saying out loud what a restore does not bring back.
 */

const createPlace = vi.fn();
const error = vi.fn(() => null as string | null);
const errorCode = vi.fn(() => null as string | null);
const clearErrors = vi.fn();
const fetchPlaces = vi.fn();
/** The account's privacy rows on the server, per circle: a live row, or undefined (none). */
const livePrivacy = new Map<string, unknown>();
/** Circles whose privacy read answers "not found" although the row exists: a lagging replica. */
const replicaLag = new Set<string>();
const places = vi.fn(() => [] as any[]);
const createAlert = vi.fn();
const fetchAlerts = vi.fn();
const alerts = vi.fn(() => [] as any[]);
const updateSettings = vi.fn();
const apiPut = vi.fn();
const apiPost = vi.fn();
/** Only `/api/v1/quota`, for the free-tier retention warning. Defaults to
 *  premium so the tests that predate it see no extra note. */
const apiGet = vi.fn(async (..._a: any[]) => ({ success: true, data: { tier: 'premium', history_days: 365 } }));
const fetchRules = vi.fn();
const safetyRules = vi.fn(() => [] as any[]);
const inactivityAlerts = vi.fn(() => [] as any[]);
const createSafetyRule = vi.fn();
const createInactivityAlert = vi.fn();
const decryptData = vi.fn((b: any) => b?.ciphertext ?? null);
const hasCircleKeyInUse = vi.fn(() => true);
const hasCircleKey = vi.fn(() => true);

vi.mock('../stores/places', () => ({
  placesStore: {
    createPlace: (...a: any[]) => createPlace(...a),
    error: () => error(),
    errorCode: () => errorCode(),
    clearErrors: () => clearErrors(),
    fetchPlaces: () => fetchPlaces(),
    places: () => places(),
  },
}));
vi.mock('../stores/placeAlerts', () => ({
  placeAlertsStore: {
    createAlert: (...a: any[]) => createAlert(...a),
    fetchAlerts: (...a: any[]) => fetchAlerts(...a),
    alerts: () => alerts(),
  },
}));
vi.mock('../stores/privacy', () => ({
  privacyStore: { updateSettings: (...a: any[]) => updateSettings(...a) },
}));
vi.mock('./apiClient', () => ({
  apiGet: (...a: any[]) => apiGet(...a),
  apiPut: (...a: any[]) => apiPut(...a),
  apiPost: (...a: any[]) => apiPost(...a),
  isApiSuccess: (r: any) => r?.success === true,
}));
vi.mock('../stores/alerts', async (importActual) => ({
  // The real reading of a row's schedule: the restore must hand back what the export carried.
  scheduleOf: (await importActual<typeof import('../stores/alerts')>()).scheduleOf,
  alertsStore: {
    fetchRules: (...a: any[]) => fetchRules(...a),
    safetyRules: () => safetyRules(),
    inactivityAlerts: () => inactivityAlerts(),
    createSafetyRule: (...a: any[]) => createSafetyRule(...a),
    createInactivityAlert: (...a: any[]) => createInactivityAlert(...a),
  },
}));
vi.mock('./crypto', () => ({
  // The writers' rule: nothing is kept here, so nobody is held to seals or to pairs.
  memberHeldToSeals: () => false,
  ownHeldToPairs: () => false,
  thisAccountHeldToPairs: () => false,
  PAIR_NOT_MADE: 'This account signs only with both halves, and the second could not be made',
  encryptDataV2: (_c: string, plaintext: string) => ({ nonce: 'n', ciphertext: plaintext }),
  // The export has the target encrypted, so restore has to decrypt it
  // first. Identity "decrypt": the ciphertext IS the plaintext.
  decryptData: (_c: string, b: any) => decryptData(b),
  hasCircleKeyInUse: (_id: string) => hasCircleKeyInUse(),
  hasCircleKey: (_id: string) => hasCircleKey(),
  SELF_CIRCLE_ID: '00000000-0000-0000-0000-000000000000',
}));

const {
  readTrackExport, restoreTrackPlaces, restoreTrackSettings, trackExportWarnings,
  buildExportedLocationRows, buildExportedCheckInRows, isPersonalHistoryRow,
} = await import('./restoreExport');

/** The real flow: places, then settings. */
const restoreAll = async (file: any) =>
  restoreTrackSettings(file, await restoreTrackPlaces(file));

const PLACE_ID = '11111111-1111-4111-8111-111111111111';

const fileWith = (places: any[], extra: Record<string, unknown> = {}) => ({
  export: { product: 'pingolin-track', format_version: '1.1', is_complete: true },
  places,
  ...extra,
});

const goodPlace = {
  id: PLACE_ID,
  circle_id: null,
  name: 'Home',
  location: { latitude: 51.5, longitude: -0.12 },
  radius_meters: 150,
};

beforeEach(() => {
  for (const m of [createPlace, error, errorCode, clearErrors, fetchPlaces, places, createAlert, fetchAlerts, alerts, updateSettings, apiPut,
                   fetchRules, safetyRules, inactivityAlerts, createSafetyRule, createInactivityAlert,
                   decryptData, hasCircleKeyInUse, hasCircleKey, apiPost, apiGet]) m.mockReset();
  apiPost.mockResolvedValue({ success: true, data: { restored: 0, already_present: 0, skipped: 0 } });
  // The quota, and the account's live privacy rows (none unless a test keeps one).
  livePrivacy.clear();
  replicaLag.clear();
  apiGet.mockImplementation((async (path: string) => {
    const m = /^\/api\/v1\/privacy\/circles\/(.+)$/.exec(path);
    if (m) {
      const row = replicaLag.has(m[1]) ? undefined : livePrivacy.get(m[1]);
      return row === undefined ? { success: false, error: 'Privacy settings not found' } : { success: true, data: row };
    }
    return { success: true, data: { tier: 'premium', history_days: 365 } };
  }) as any);
  fetchPlaces.mockResolvedValue([]);
  errorCode.mockReturnValue(null);
  fetchRules.mockResolvedValue(undefined);
  safetyRules.mockReturnValue([]);
  inactivityAlerts.mockReturnValue([]);
  createSafetyRule.mockResolvedValue('rule-1');
  createInactivityAlert.mockResolvedValue('inact-1');
  decryptData.mockImplementation((b: any) => b?.ciphertext ?? null);
  hasCircleKeyInUse.mockReturnValue(true);
  hasCircleKey.mockReturnValue(true);
  error.mockReturnValue(null);
  createPlace.mockResolvedValue(PLACE_ID);
  places.mockReturnValue([{ id: PLACE_ID }]);
  alerts.mockReturnValue([]);
  fetchAlerts.mockResolvedValue(undefined);
  createAlert.mockResolvedValue('alert-1');
  // The page's privacy store: a plain upsert of the values it is given.
  updateSettings.mockImplementation((async (id: string, s: any) => {
    livePrivacy.set(id, {
      sharing_mode: s.sharingMode, share_realtime: s.shareRealtime, share_history: s.shareHistory,
      share_battery: s.shareBattery, allow_alerts_on_me: s.allowAlertsOnMe,
    });
    return { success: true };
  }) as any);
  // The server's privacy PUT: with ?create_only=true it inserts only where
  // there is no row and says whether it did; without the flag it upserts and
  // answers null.
  apiPut.mockImplementation((async (path: string, body: any) => {
    const m = /^\/api\/v1\/privacy\/circles\/([^?]+)(\?create_only=true)?$/.exec(path);
    if (!m) return { success: true };
    if (m[2]) {
      if (livePrivacy.has(m[1])) return { success: true, data: { written: false } };
      livePrivacy.set(m[1], body);
      return { success: true, data: { written: true } };
    }
    livePrivacy.set(m[1], body);
    return { success: true, data: null };
  }) as any);
});

/** The privacy PUTs a restore sent, as [path, body]. */
const privacyPuts = () => apiPut.mock.calls.filter(([path]) => String(path).startsWith('/api/v1/privacy/'));

describe('reading a track export', () => {
  it('accepts a file the downloader wrote', () => {
    const r = readTrackExport(JSON.stringify(fileWith([goodPlace])));
    expect(r.ok).toBe(true);
  });

  it('accepts an older export that predates the envelope', () => {
    // Files written before the `export` block still have metadata and places,
    // and refusing them would strand exactly the users who backed up earliest.
    const r = readTrackExport(JSON.stringify({ metadata: { user_id: 'u' }, places: [] }));
    expect(r.ok).toBe(true);
  });

  it('refuses a file that is not a track export', () => {
    // Silently finding zero places in someone's Note backup is worse than
    // telling them they picked the wrong file.
    const r = readTrackExport(JSON.stringify({ format: 'pingolin-note-backup', notes: [] }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/isn't a Pingolin Track export/i);
  });

  it('reports unreadable JSON instead of throwing', () => {
    const r = readTrackExport('{ not json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/couldn't read that file/i);
  });

  it('surfaces an incomplete export before anything is restored', () => {
    const warnings = trackExportWarnings(
      fileWith([], { export: { product: 'pingolin-track', is_complete: false, incomplete_reason: 'stopped early' } }) as any,
    );
    expect(warnings[0]).toBe('stopped early');
  });
});

describe('restoring places', () => {
  it('restores a place and preserves its id', async () => {
    const s = await restoreTrackPlaces(fileWith([goodPlace]) as any);
    expect(s.placesRestored).toBe(1);
    // The id is what makes a second restore a no-op instead of a duplicate.
    expect(createPlace).toHaveBeenCalledWith(expect.objectContaining({
      id: PLACE_ID, name: 'Home', lat: 51.5, lng: -0.12, radiusMeters: 150,
    }));
  });

  it('counts a 409 as already there, not as a failure', async () => {
    createPlace.mockResolvedValue(null);
    error.mockReturnValue('A place with that id already exists');
    const s = await restoreTrackPlaces(fileWith([goodPlace]) as any);
    // A clean second restore must not read as a total failure.
    expect(s.placesAlreadyPresent).toBe(1);
    expect(s.placesSkipped).toBe(0);
    expect(s.placesRestored).toBe(0);
  });

  it('counts any other failure as skipped', async () => {
    createPlace.mockResolvedValue(null);
    error.mockReturnValue('Place limit reached (2). Upgrade to create unlimited places.');
    const s = await restoreTrackPlaces(fileWith([goodPlace]) as any);
    expect(s.placesSkipped).toBe(1);
    expect(s.placesAlreadyPresent).toBe(0);
  });

  it('never restores a place the export read only with its own key (`key_unverified`): the server\'s word is not made this account\'s own', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const s = await restoreTrackPlaces(fileWith([{ ...goodPlace, id: undefined, key_unverified: true }, goodPlace]) as any);
      expect(createPlace).toHaveBeenCalledTimes(1);
      expect(createPlace).toHaveBeenCalledWith(expect.objectContaining({ id: PLACE_ID }));
      expect(s.placesUnverified).toBe(1);
      expect(s.placesRestored).toBe(1);
      expect(s.placesSkipped, 'not one of the unreadable places the notes speak of').toBe(0);
      expect(warn).toHaveBeenCalledWith('[restore] 1 place(s) in the file were read only with the export\'s own key: not restored');
    } finally {
      warn.mockRestore();
    }
  });

  it('skips a place the export could not decrypt, rather than creating garbage', async () => {
    // The downloader writes this placeholder rather than failing the export, so
    // it is exactly what a backup taken without the circle key looks like.
    const undecryptable = { ...goodPlace, name: '[encrypted - key unavailable]', location: null };
    const s = await restoreTrackPlaces(fileWith([undecryptable]) as any);
    expect(createPlace).not.toHaveBeenCalled();
    expect(s.placesSkipped).toBe(1);
    expect(s.notes.some(n => /couldn't be restored/i.test(n))).toBe(true);
  });

  it('skips a place with no usable coordinates', async () => {
    const noCoords = { ...goodPlace, location: { latitude: 'x', longitude: null } };
    const s = await restoreTrackPlaces(fileWith([noCoords]) as any);
    expect(createPlace).not.toHaveBeenCalled();
    expect(s.placesSkipped).toBe(1);
  });

  it('drops a malformed id rather than sending one the server would reject', async () => {
    await restoreTrackPlaces(fileWith([{ ...goodPlace, id: 'not-a-uuid' }]) as any);
    // Losing idempotence for one row beats a 400 that loses the place.
    expect(createPlace).toHaveBeenCalledWith(expect.not.objectContaining({ id: expect.anything() }));
  });

  it('restores a circle place as a personal one and says so', async () => {
    const s = await restoreTrackPlaces(fileWith([{ ...goodPlace, circle_id: 'c1' }]) as any);
    expect(s.placesRestored).toBe(1);
    // Re-creating it inside the circle needs that circle to still exist AND
    // this device to hold its key. A visible personal place the user can
    // re-share beats an unreadable circle one.
    expect(createPlace).toHaveBeenCalledWith(expect.not.objectContaining({ circleId: expect.anything() }));
    expect(s.notes.some(n => /personal places/i.test(n))).toBe(true);
  });

  it('defaults a missing radius rather than skipping the place', async () => {
    const { radius_meters, ...noRadius } = goodPlace;
    await restoreTrackPlaces(fileWith([noRadius]) as any);
    expect(createPlace).toHaveBeenCalledWith(expect.objectContaining({ radiusMeters: 100 }));
  });

  it('always says what a restore does not bring back', async () => {
    const s = await restoreAll(fileWith([goodPlace]));
    // A restore that returns quietly invites the assumption that everything
    // came back. Memberships and check-ins never do.
    expect(s.notes.some(n => /memberships and check-ins are not restored/i.test(n))).toBe(true);
  });
});

describe('restoring settings', () => {
  const alertRow = {
    place_id: PLACE_ID, circle_id: 'c1', target_user_id: 'u1',
    alert_on_arrival: true, alert_on_departure: false,
  };

  it('restores a place alert, re-deriving its hashes rather than replaying them', async () => {
    const s = await restoreAll(fileWith([goodPlace], { alerts: [alertRow] }));
    expect(s.alertsRestored).toBe(1);
    // createAlert derives the match hashes from the current circle key. The
    // exported ones are keyed to the version that was live when the backup was
    // written, so after a rotation they would match nothing and the alert would
    // exist while never firing.
    expect(createAlert).toHaveBeenCalledWith(expect.objectContaining({
      placeId: PLACE_ID, circleId: 'c1', targetUserId: 'u1',
      alertOnArrival: true, alertOnDeparture: false,
    }));
    const sent = createAlert.mock.calls[0][0];
    expect(sent.enter_type_hash).toBeUndefined();
    expect(sent.arrival_hash).toBeUndefined();
  });

  it('skips an alert whose place is not here, since it could never fire', async () => {
    places.mockReturnValue([]); // the place was not restored
    const s = await restoreAll(fileWith([], { alerts: [alertRow] }));
    expect(createAlert).not.toHaveBeenCalled();
    expect(s.alertsSkipped).toBe(1);
  });

  it('does not add an alert that already exists for the same place and target', async () => {
    // Natural-key dedupe: these endpoints mint their own ids, so a second
    // restore has to recognise its own work some other way.
    //
    // The store hands back decrypted alerts as `placeId` / `targetUserId`, not
    // the file's `place_id` / `target_user_id`: fed the wrong shape, this test
    // would pass while a real second restore duplicated every alert.
    alerts.mockReturnValue([{ placeId: PLACE_ID, targetUserId: 'u1' }]);
    const s = await restoreAll(fileWith([goodPlace], { alerts: [alertRow] }));
    expect(createAlert).not.toHaveBeenCalled();
    expect(s.alertsSkipped).toBe(1);
  });

  it('recognises a circle-wide alert it already restored', async () => {
    // The file writes `target_user_id: null` for circle-wide; the store hands
    // back the decrypted sentinel "all" for the same alert. Compare them raw
    // and every circle-wide alert is re-created on every restore, and a
    // duplicated alert fires twice.
    alerts.mockReturnValue([{ placeId: PLACE_ID, targetUserId: 'all' }]);
    const s = await restoreAll(fileWith([goodPlace], {
      alerts: [{ ...alertRow, target_user_id: null }],
    }));
    expect(createAlert).not.toHaveBeenCalled();
    expect(s.alertsSkipped).toBe(1);
  });

  it('restores per-circle privacy settings', async () => {
    const s = await restoreAll(fileWith([], {
      privacy: [{ circle_id: 'c1', sharing_mode: 'approximate', share_realtime: true, share_history: false }],
    }));
    expect(s.privacyRestored).toBe(1);
    expect(apiPut).toHaveBeenCalledWith('/api/v1/privacy/circles/c1?create_only=true', expect.objectContaining({
      sharing_mode: 'approximate', share_realtime: true, share_history: false,
    }));
  });

  it('reports a circle it can no longer write to, rather than failing the restore', async () => {
    apiPut.mockResolvedValue({ success: false, error: 'Not a member of this circle', status: 403 });
    const s = await restoreAll(fileWith([], {
      privacy: [{ circle_id: 'gone', sharing_mode: 'exact', share_realtime: true, share_history: true }],
    }));
    expect(privacyPuts()).toHaveLength(1);
    expect(s.privacySkipped).toBe(1);
    expect(s.notes.some(n => /no longer in/i.test(n))).toBe(true);
  });

  it('restores notification preferences', async () => {
    const s = await restoreAll(fileWith([], {
      preferences: { notifications: { push_enabled: true, email_enabled: false } },
    }));
    expect(s.preferencesRestored).toBe(true);
    expect(apiPut).toHaveBeenCalledWith('/api/v1/notifications/preferences',
      { push_enabled: true, email_enabled: false });
  });

  it('does NOT write back the encrypted geocoding blob', async () => {
    // It is sealed under a key this account may no longer hold; restoring it
    // would leave a setting that never decrypts.
    await restoreAll(fileWith([], { preferences: { encrypted_geocoding: { nonce: 'aa', ciphertext: 'bb' } } }));
    expect(apiPut).not.toHaveBeenCalled();
  });

  const TARGET = '77777777-7777-4777-8777-777777777777';
  const blob = (v: string) => ({ nonce: 'n', ciphertext: v });

  it('decrypts the target and recreates a condition rule', async () => {
    const s = await restoreAll(fileWith([], {
      alert_rules: [{
        circle_id: 'c1', encrypted_target_user_id: blob(TARGET),
        rule_type: 'low_battery', conditions: { battery_below: 15 }, notify_push: true,
      }],
    }));
    expect(s.rulesRestored).toBe(1);
    // The plaintext target is what the create endpoint needs for its consent
    // check; everything downstream (re-encrypting, deriving the pseudonym) is
    // left to the store so a restored rule is built like a hand-made one.
    expect(createSafetyRule).toHaveBeenCalledWith(expect.objectContaining({
      circleId: 'c1', targetUserId: TARGET, ruleType: 'low_battery',
      conditions: { battery_below: 15 },
    }));
  });

  it('recreates an inactivity rule, converting the exported hours back to minutes', async () => {
    const s = await restoreAll(fileWith([], {
      inactivity_alerts: [{ circle_id: 'c1', encrypted_target_user_id: blob(TARGET), timeout_hours: 6 }],
    }));
    expect(s.rulesRestored).toBe(1);
    // The export carries hours (the column the server writes); the create
    // endpoint takes minutes and rounds back up to hours, so this round-trips.
    expect(createInactivityAlert).toHaveBeenCalledWith(expect.objectContaining({
      circleId: 'c1', targetUserId: TARGET, timeoutMinutes: 360,
      watches: 'location',
    }));
  });

  it('recreates a scheduled check-in rule with its schedule', async () => {
    const s = await restoreAll(fileWith([], {
      inactivity_alerts: [{
        circle_id: 'c1', encrypted_target_user_id: blob(TARGET), timeout_hours: 1, watches: 'check_in',
        check_in_mode: 'scheduled', schedule_days: 31, schedule_due_minute: 600, schedule_tz: 'Europe/Berlin',
        schedule_tz_follows_phone: false,
      }],
    }));
    expect(s.rulesRestored).toBe(1);
    expect(createInactivityAlert).toHaveBeenCalledWith(expect.objectContaining({
      watches: 'check_in', checkInMode: 'scheduled',
      schedule: { days: 31, dueMinute: 600, fromMinute: null, tz: 'Europe/Berlin', followsPhone: false },
    }));
  });

  it('recreates a check-in rule as a check-in rule', async () => {
    const s = await restoreAll(fileWith([], {
      inactivity_alerts: [{
        circle_id: 'c1', encrypted_target_user_id: blob(TARGET), timeout_hours: 12, watches: 'check_in',
      }],
    }));
    expect(s.rulesRestored).toBe(1);
    expect(createInactivityAlert).toHaveBeenCalledWith(expect.objectContaining({
      circleId: 'c1', targetUserId: TARGET, timeoutMinutes: 720, watches: 'check_in',
    }));
  });

  it('skips a rule whose circle key is gone, and explains why', async () => {
    // The ordinary case for a circle the user has left: without the key there
    // is no way to learn who the rule watched. Leaving erases every version,
    // so no key at all is held, in use or older.
    hasCircleKeyInUse.mockReturnValue(false);
    hasCircleKey.mockReturnValue(false);
    const s = await restoreAll(fileWith([], {
      alert_rules: [{ circle_id: 'gone', encrypted_target_user_id: blob(TARGET), rule_type: 'offline' }],
    }));
    expect(createSafetyRule).not.toHaveBeenCalled();
    expect(s.rulesSkipped).toBe(1);
    expect(s.notes.some(n => /no longer in/i.test(n))).toBe(true);
  });

  it('skips a rule whose decrypted target is not a user id', async () => {
    decryptData.mockReturnValue('not-a-uuid');
    const s = await restoreAll(fileWith([], {
      alert_rules: [{ circle_id: 'c1', encrypted_target_user_id: blob('junk'), rule_type: 'offline' }],
    }));
    expect(createSafetyRule).not.toHaveBeenCalled();
    expect(s.rulesSkipped).toBe(1);
  });

  it('does not add a rule that already exists for the same circle and type', async () => {
    safetyRules.mockReturnValue([{ circle_id: 'c1', rule_type: 'low_battery' }]);
    const s = await restoreAll(fileWith([], {
      alert_rules: [{ circle_id: 'c1', encrypted_target_user_id: blob(TARGET), rule_type: 'low_battery' }],
    }));
    expect(createSafetyRule).not.toHaveBeenCalled();
    expect(s.rulesSkipped).toBe(1);
  });

  it('ignores an unknown rule type rather than sending one the server rejects', async () => {
    const s = await restoreAll(fileWith([], {
      alert_rules: [{ circle_id: 'c1', encrypted_target_user_id: blob(TARGET), rule_type: 'telepathy' }],
    }));
    expect(createSafetyRule).not.toHaveBeenCalled();
    expect(s.rulesSkipped).toBe(1);
  });

  const point = (circleId: string | null) => ({
    circle_id: circleId,
    day_bucket: 20000,
    inserted_at_ms: 1_700_000_000_000,
    key_id: 'k1',
    location: { latitude: 51.5, longitude: -0.12 },
  });

  it('restores personal history, re-sealing each point under the current key', async () => {
    apiPost.mockResolvedValue({ success: true, data: { restored: 1, already_present: 0, skipped: 0 } });
    const s = await restoreAll(fileWith([], { locations: [point(null)] }));
    expect(s.historyRestored).toBe(1);
    // The export decrypted every point on the way out, so the file has no
    // ciphertext left to replay: each one is sealed again before it is sent.
    const body = apiPost.mock.calls[0][1];
    expect(apiPost).toHaveBeenCalledWith('/api/v1/locations/restore', expect.anything());
    expect(body.locations[0].inserted_at_ms).toBe(1_700_000_000_000);
    expect(body.locations[0].encrypted_payload).toContain('51.5');
  });

  it('refuses to send circle history, and says why', async () => {
    const s = await restoreAll(fileWith([], { locations: [point('c1'), point('c1'), point(null)] }));
    expect(s.historySkippedCircle).toBe(2);
    // Backdating into a circle would let one member fabricate a past that
    // other members read as recorded fact. The skip is stated, not silently dropped.
    expect(s.notes.some(n => /Only your personal history can be put back/i.test(n))).toBe(true);
    // Only the personal point was sent.
    expect(apiPost.mock.calls[0][1].locations).toHaveLength(1);
  });

  it('sends an empty source key for a backup written before row_key existed', async () => {
    apiPost.mockResolvedValue({ success: true, data: { restored: 1, already_present: 0, skipped: 0 } });
    // The server reads an empty key as "cannot dedupe, insert", never as "assume
    // duplicate, drop". Dropping a real point is worse than a duplicate.
    await restoreAll(fileWith([], { locations: [point(NIL)] }));
    expect(apiPost.mock.calls[0][1].locations[0].row_key).toBe('');
  });

  it('skips a point the export could not decrypt rather than re-sealing a placeholder', async () => {
    const undecryptable = { ...point(null), location: { raw: '[encrypted - key unavailable]' } };
    await restoreAll(fileWith([], { locations: [undecryptable] }));
    expect(apiPost).not.toHaveBeenCalled();
  });

  // The nil "self" circle, exactly as the server stringifies it. Personal
  // history is NOT sent with an empty circle_id, and a reader that expects
  // one would put back zero points.
  const NIL = '00000000-0000-0000-0000-000000000000';

  it('restores personal history carrying the NIL circle id the server actually sends', async () => {
    apiPost.mockResolvedValue({ success: true, data: { restored: 1, already_present: 0, skipped: 0 } });
    const s = await restoreAll(fileWith([], { locations: [point(NIL)] }));
    expect(s.historyRestored).toBe(1);
    expect(s.historySkippedCircle).toBe(0);
  });

  it('still refuses a real circle when personal rows carry the nil one', async () => {
    apiPost.mockResolvedValue({ success: true, data: { restored: 1, already_present: 0, skipped: 0 } });
    const s = await restoreAll(fileWith([], {
      locations: [point(NIL), point('7c9e6679-7425-40de-944b-e07fc1f90ae7')],
    }));
    expect(s.historySkippedCircle).toBe(1);
    expect(apiPost.mock.calls[0][1].locations).toHaveLength(1);
  });

  it('classifies every spelling of "no circle" without ever taking a real one', () => {
    for (const personal of [undefined, null, '', 'self', NIL, NIL.toUpperCase(), NIL.replace(/-/g, '')]) {
      expect(isPersonalHistoryRow(personal)).toBe(true);
    }
    for (const shared of ['7c9e6679-7425-40de-944b-e07fc1f90ae7', 'c1', '00000000-0000-0000-0000-000000000001']) {
      expect(isPersonalHistoryRow(shared)).toBe(false);
    }
  });

  // Round trip. The writer and the reader can each be self-consistent while
  // the pair is broken, and only running both halves catches that. So this
  // starts from a row shaped like `LocationExport` on the wire.
  it('restores history from a file this app WROTE, end to end', async () => {
    apiPost.mockResolvedValue({ success: true, data: { restored: 2, already_present: 0, skipped: 0 } });

    const serverRow = (circleId: string) => ({
      device_pseudonym: 'dp-abc',
      circle_id: circleId,
      day_bucket: 20000,
      encrypted_payload: { nonce: 'n', ciphertext: '{"latitude":51.5,"longitude":-0.12}', key_id: 'k1' },
      encrypted_timestamp: { nonce: 'n', ciphertext: '2026-08-01T00:00:00Z' },
      key_id: 'k1',
      inserted_at_ms: 1_700_000_000_000,
      row_key: 'RK',
    });

    // The writer, with the modal's decrypt helpers stood in for.
    const written = buildExportedLocationRows(
      [serverRow(NIL), serverRow(NIL), serverRow('7c9e6679-7425-40de-944b-e07fc1f90ae7')],
      { point: (_c, e) => JSON.parse(e.ciphertext), timestamp: (_c, e) => e.ciphertext },
    );
    // A written row the restore path cannot use would be lost.
    expect(written[0].inserted_at_ms).toBe(1_700_000_000_000);
    // And the identifier that makes restoring this file twice a no-op. Re-sealing
    // gives every point a fresh nonce, so the server cannot recognise a repeat
    // from the ciphertext; without this the second restore doubles the history.
    expect(written[0].row_key).toBe('RK');

    // Serialised and re-read, because that is what a backup file is.
    const file = JSON.parse(JSON.stringify(fileWith([], { locations: written })));
    const s = await restoreAll(file);

    expect(s.historyRestored).toBe(2);
    expect(s.historySkippedCircle).toBe(1);
    const sent = apiPost.mock.calls[0][1].locations;
    expect(sent).toHaveLength(2);
    expect(sent[0].inserted_at_ms).toBe(1_700_000_000_000);
    expect(sent[0].row_key).toBe('RK');
    expect(sent[0].encrypted_payload).toContain('51.5');
  });

  // Older files. Some backups carry no `inserted_at_ms`, and the server
  // refuses a row without one. The field is a server pagination cursor
  // whose only job on this path is ordering, and every such file carries
  // the point's own time, so it can be derived. These pin that it is, and
  // that the derivation never invents a time newer than the truth.
  describe('a backup written before inserted_at_ms existed', () => {
    /** A row as older web backups have it: no inserted_at_ms, no
     *  row_key, and the decrypted timestamp as a decimal-ms string. */
    const legacy = (extra: any = {}) => ({
      circle_id: NIL,
      day_bucket: 20000,
      key_id: 'k1',
      location: { latitude: 51.5, longitude: -0.12 },
      ...extra,
    });
    const MIDNIGHT = 20000 * 86_400_000;

    it('restores it, instead of silently putting back nothing', async () => {
      apiPost.mockResolvedValue({ success: true, data: { restored: 1, already_present: 0, skipped: 0 } });
      const s = await restoreAll(fileWith([], { locations: [legacy()] }));
      expect(s.historyRestored).toBe(1);
      expect(s.historyUnrecoverable).toBe(0);
      expect(apiPost.mock.calls[0][1].locations).toHaveLength(1);
    });

    it('uses the point\'s own time when the file has it, to the millisecond', async () => {
      const own = MIDNIGHT + 3_600_000; // 01:00 UTC that day
      // Web writes it as a decimal string (the plaintext of encrypted_timestamp).
      await restoreAll(fileWith([], { locations: [legacy({ timestamp: String(own) })] }));
      expect(apiPost.mock.calls[0][1].locations[0].inserted_at_ms).toBe(own);
    });

    it('reads the phones\' NUMBER timestamp too, not just the web\'s string', async () => {
      const own = MIDNIGHT + 7_200_000;
      // Android DecryptedLocation.timestamp is Long?, iOS Int64?: a JSON number.
      await restoreAll(fileWith([], { locations: [legacy({ timestamp: own })] }));
      expect(apiPost.mock.calls[0][1].locations[0].inserted_at_ms).toBe(own);
    });

    it('falls back to midnight of the day bucket when there is no time at all', async () => {
      await restoreAll(fileWith([], { locations: [legacy()] }));
      // The same conversion track-ingest uses for an E2EE row.
      expect(apiPost.mock.calls[0][1].locations[0].inserted_at_ms).toBe(MIDNIGHT);
    });

    it('refuses a timestamp outside its own day rather than trusting it', async () => {
      // Seconds where millis were meant: ~1000x too small. Honouring it would
      // date the point to 1970, and the same class of mistake in the other
      // direction would let a restored point win argMax and hijack the map's
      // "latest" position.
      const asSeconds = Math.floor((MIDNIGHT + 3_600_000) / 1000);
      await restoreAll(fileWith([], { locations: [legacy({ timestamp: asSeconds })] }));
      expect(apiPost.mock.calls[0][1].locations[0].inserted_at_ms).toBe(MIDNIGHT);
    });

    it('never derives a time NEWER than the day the point belongs to', async () => {
      // The one property that makes this safe: too old only loses an argMax,
      // too new hijacks "latest". A tomorrow-stamped row falls back.
      await restoreAll(fileWith([], { locations: [legacy({ timestamp: MIDNIGHT + 86_400_000 })] }));
      const sent = apiPost.mock.calls[0][1].locations[0].inserted_at_ms;
      expect(sent).toBeLessThan(MIDNIGHT + 86_400_000);
    });

    it('reads an all-digit string as a NUMBER, not as a year', async () => {
      // Date.parse('1728000000000') is a valid date in the year 1728000000000.
      // Getting this order wrong yields a plausible-looking wrong millennium.
      const own = MIDNIGHT + 60_000;
      await restoreAll(fileWith([], { locations: [legacy({ timestamp: String(own) })] }));
      expect(apiPost.mock.calls[0][1].locations[0].inserted_at_ms).toBe(own);
    });

    it('still sends no row_key, so the server inserts rather than assuming a duplicate', async () => {
      await restoreAll(fileWith([], { locations: [legacy()] }));
      // Synthesising one would risk colliding with a real cityHash64 and
      // dropping a genuine point. A duplicate on a second restore is the
      // lesser loss.
      expect(apiPost.mock.calls[0][1].locations[0].row_key).toBe('');
    });

    it('counts and explains a point it genuinely cannot recover', async () => {
      // No day bucket: no partition, no TTL, and no floor to derive a time from.
      const s = await restoreAll(fileWith([], {
        locations: [legacy(), legacy({ day_bucket: undefined })],
      }));
      expect(s.historyUnrecoverable).toBe(1);
      expect(s.notes.some(n => /couldn't be read and were not restored/i.test(n))).toBe(true);
      // Not "re-export from this device": someone restoring a backup often no
      // longer has the account it came from.
      expect(s.notes.some(n => /re-export/i.test(n))).toBe(false);
      // The recoverable one still went.
      expect(apiPost.mock.calls[0][1].locations).toHaveLength(1);
    });

    it('counts an undecryptable placeholder as unrecoverable instead of dropping it silently', async () => {
      const s = await restoreAll(fileWith([], {
        locations: [legacy({ location: { raw: '[unavailable]' } })],
      }));
      expect(s.historyUnrecoverable).toBe(1);
      expect(s.notes.some(n => /couldn't be read and were not restored/i.test(n))).toBe(true);
    });
  });

  // The reaper deletes these points three days after the restore reports
  // success, so the restore has to say so.
  describe('the free-tier retention warning', () => {
    const oldPoint = (bucketsAgo: number) => ({
      circle_id: NIL,
      day_bucket: Math.floor(Date.now() / 86_400_000) - bucketsAgo,
      key_id: 'k1',
      location: { latitude: 51.5, longitude: -0.12 },
    });

    it('warns when a free-tier account restores history older than its window', async () => {
      apiPost.mockResolvedValue({ success: true, data: { restored: 1, already_present: 0, skipped: 0 } });
      apiGet.mockResolvedValue({ success: true, data: { tier: 'free', history_days: 2 } } as any);
      const s = await restoreAll(fileWith([], { locations: [oldPoint(30)] }));
      expect(s.historyRestored).toBe(1);
      expect(s.notes.some(n => /will be deleted again/i.test(n))).toBe(true);
    });

    it('stays quiet for a premium account', async () => {
      apiPost.mockResolvedValue({ success: true, data: { restored: 1, already_present: 0, skipped: 0 } });
      apiGet.mockResolvedValue({ success: true, data: { tier: 'premium', history_days: 365 } } as any);
      // Older than premium's own window, so the age check cannot be what
      // silences this: only the tier can. With 30 days here the test would
      // pass whether or not the tier was read.
      const s = await restoreAll(fileWith([], { locations: [oldPoint(400)] }));
      expect(s.historyRestored).toBe(1);
      expect(s.notes.some(n => /next cleanup/i.test(n))).toBe(false);
    });

    it('stays quiet when everything restored is inside the free window', async () => {
      apiPost.mockResolvedValue({ success: true, data: { restored: 1, already_present: 0, skipped: 0 } });
      apiGet.mockResolvedValue({ success: true, data: { tier: 'free', history_days: 2 } } as any);
      const s = await restoreAll(fileWith([], { locations: [oldPoint(1)] }));
      expect(s.notes.some(n => /next cleanup/i.test(n))).toBe(false);
    });

    it('says nothing rather than guessing when the quota fetch fails', async () => {
      apiPost.mockResolvedValue({ success: true, data: { restored: 1, already_present: 0, skipped: 0 } });
      apiGet.mockResolvedValue({ success: false } as any);
      const s = await restoreAll(fileWith([], { locations: [oldPoint(30)] }));
      expect(s.historyRestored).toBe(1);
      expect(s.notes.some(n => /next cleanup/i.test(n))).toBe(false);
    });
  });

  it('does not attempt history without a personal key', async () => {
    hasCircleKeyInUse.mockReturnValue(false);
    const s = await restoreAll(fileWith([], { locations: [point(null)] }));
    expect(apiPost).not.toHaveBeenCalled();
    expect(s.notes.some(n => /this browser can't open it yet/i.test(n))).toBe(true);
  });

  it('handles a pre-1.2 export with no config sections at all', async () => {
    const s = await restoreAll(fileWith([goodPlace]));
    expect(s.alertsRestored).toBe(0);
    expect(s.privacyRestored).toBe(0);
    expect(s.preferencesRestored).toBe(false);
    expect(s.placesRestored).toBe(1);
  });

  it('handles an export with no places at all', async () => {
    const s = await restoreTrackPlaces(fileWith([]) as any);
    expect(s.placesRestored).toBe(0);
    expect(createPlace).not.toHaveBeenCalled();
  });
});

describe('writing check-ins into the export file', () => {
  const NIL = '00000000-0000-0000-0000-000000000000';
  const CIRCLE = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  /** What the modal writes when it cannot resolve a key. */
  const UNAVAILABLE = '[unavailable]';

  /**
   * Stands in for the modal's `tryDecrypt` / `tryDecryptLocation`, including
   * their failure behaviour: both open with `if (!hasCircleKeyInUse(circleId))
   * return UNAVAILABLE`. Faking them as always-succeeding would hide a row
   * written with its content replaced by the placeholder.
   */
  const decryptors = (held: string[]) => ({
    message: (circleId: string, e: any) =>
      held.includes(circleId) ? e.ciphertext : UNAVAILABLE,
    point: (circleId: string, e: any) =>
      held.includes(circleId) ? JSON.parse(e.ciphertext) : { raw: UNAVAILABLE },
  });

  const serverRow = (circleId: string | null) => ({
    id: circleId ? 'k-circle' : 'k-personal',
    circle_id: circleId,
    check_in_type: 'safe_arrival',
    encrypted_message: { nonce: 'n', ciphertext: 'made it home' },
    encrypted_location: { nonce: 'n', ciphertext: '{"latitude":51.5,"longitude":-0.12}' },
    created_day_bucket: 20001,
  });

  /**
   * A personal check-in is sealed under the self key, so holding only that key
   * must be enough to read it. Passing the row's null circle_id straight
   * through would resolve no key and write the placeholder: a file that looks
   * complete and has lost the content.
   *
   * Asserting the key is merely present would not show that the content is
   * read.
   */
  it('decrypts a circle-less check-in under the self key rather than writing the placeholder', () => {
    const [written] = buildExportedCheckInRows([serverRow(null)], decryptors([NIL]));

    expect(written.message).toBe('made it home');
    expect(written.message).not.toBe(UNAVAILABLE);
    expect(written.location).toEqual({ latitude: 51.5, longitude: -0.12 });
    // The file still says "no circle". The self circle is the decryption
    // domain, not a circle this check-in belongs to.
    expect(written.circle_id).toBeNull();
  });

  it('still reads a circle check-in with that circle key', () => {
    const [written] = buildExportedCheckInRows([serverRow(CIRCLE)], decryptors([CIRCLE]));

    expect(written.message).toBe('made it home');
    expect(written.circle_id).toBe(CIRCLE);
  });

  /** A missing key must still degrade to the placeholder,
   *  not throw and not silently drop the row. */
  it('keeps a check-in whose circle key really is gone, marked unavailable', () => {
    const [written] = buildExportedCheckInRows([serverRow(CIRCLE)], decryptors([NIL]));

    expect(written.id).toBe('k-circle');
    expect(written.message).toBe(UNAVAILABLE);
  });
});

describe('a restore never loosens a live privacy setting', () => {
  const NEW_ID = '99999999-9999-4999-8999-999999999999';
  const SHARED = '77777777-7777-4777-8777-777777777777';
  const alertOn = (placeId: string) => ({ place_id: placeId, circle_id: null, target_user_id: null, alert_on_arrival: true });

  it('a live row stands: paused stays paused, alerts-on-me off stays off, history off stays off — nothing written, counted kept', async () => {
    livePrivacy.set('c1', { sharing_mode: 'paused', share_realtime: false, share_history: false, allow_alerts_on_me: false });
    livePrivacy.set('c2', { sharing_mode: 'approximate', share_history: true, allow_alerts_on_me: true });
    const s = await restoreAll(fileWith([], {
      privacy: [
        { circle_id: 'c1', sharing_mode: 'exact', share_realtime: true, share_history: true, allow_alerts_on_me: true },
        { circle_id: 'c2', sharing_mode: 'exact', share_realtime: true, share_history: true, allow_alerts_on_me: true },
      ],
    }));
    expect(privacyPuts()).toHaveLength(0);
    expect(livePrivacy.get('c1')).toEqual(expect.objectContaining({ sharing_mode: 'paused', allow_alerts_on_me: false }));
    expect(s.privacyKept).toBe(2);
    expect(s.privacyRestored).toBe(0);
  });

  it('a restore never turns history or the battery level back on', async () => {
    // A live row with both off stands, whatever the file says.
    livePrivacy.set('c1', { sharing_mode: 'exact', share_realtime: true, share_history: false, share_battery: false, allow_alerts_on_me: true });
    const s = await restoreAll(fileWith([], {
      privacy: [
        { circle_id: 'c1', sharing_mode: 'exact', share_realtime: true, share_history: true, share_battery: true, allow_alerts_on_me: true },
        // A circle with no row takes the file's; a file from before the battery switch (1.3) gives it off, never on.
        { circle_id: 'c5', sharing_mode: 'exact', share_realtime: true, share_history: false },
      ],
    }));
    expect(privacyPuts()).toHaveLength(1);
    expect(livePrivacy.get('c1')).toEqual(expect.objectContaining({ share_history: false, share_battery: false }));
    expect(apiPut).toHaveBeenCalledWith('/api/v1/privacy/circles/c5?create_only=true',
      expect.objectContaining({ share_history: false, share_battery: false }));
    expect(s.privacyKept).toBe(1);
    expect(s.privacyRestored).toBe(1);
  });

  it('a circle with no row takes the file\'s row; one whose row can\'t be read is left alone', async () => {
    apiGet.mockImplementation((async (path: string) => (path === '/api/v1/privacy/circles/c3'
      ? { success: false, error: 'Internal server error' }
      : path === '/api/v1/privacy/circles/c4' ? Promise.reject(new Error('offline'))
        : { success: false, error: 'Privacy settings not found' })) as any);
    const s = await restoreAll(fileWith([], {
      privacy: [
        { circle_id: 'c1', sharing_mode: 'paused', share_realtime: false, share_history: false },
        { circle_id: 'c3', sharing_mode: 'exact', share_realtime: true, share_history: true },
        { circle_id: 'c4', sharing_mode: 'exact', share_realtime: true, share_history: true },
      ],
    }));
    expect(privacyPuts()).toHaveLength(1);
    expect(apiPut).toHaveBeenCalledWith('/api/v1/privacy/circles/c1?create_only=true',
      expect.objectContaining({ sharing_mode: 'paused', share_history: false }));
    expect(s.privacyRestored).toBe(1);
    expect(s.privacySkipped).toBe(2);
  });

  it('a 409 counts "already there" only for OUR place; one received through a share is restored under a fresh id', async () => {
    createPlace.mockResolvedValueOnce(null).mockResolvedValueOnce(NEW_ID);
    error.mockReturnValue('A place with that id already exists');
    places.mockReturnValue([{ id: PLACE_ID, wrapViaCircle: 'c9' }]);
    const s = await restoreTrackPlaces(fileWith([goodPlace]) as any);
    expect(s.placesAlreadyPresent).toBe(0);
    expect(s.placesRecreated).toBe(1);
    expect(s.placesRestored).toBe(1);
    expect(s.placeIdRemap).toEqual({ [PLACE_ID]: NEW_ID });
    expect(createPlace).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: PLACE_ID }));
    expect(createPlace.mock.calls[1][0]).not.toHaveProperty('id');
  });

  it('a 403 (another account holds the id) is restored under a fresh id, never counted "already there"', async () => {
    createPlace.mockResolvedValueOnce(null).mockResolvedValueOnce(NEW_ID);
    error.mockReturnValue('One or more places do not belong to you');
    errorCode.mockReturnValue('place_id_taken');
    const s = await restoreTrackPlaces(fileWith([goodPlace]) as any);
    expect(s.placesAlreadyPresent).toBe(0);
    expect(s.placeIdRemap).toEqual({ [PLACE_ID]: NEW_ID });
  });

  it('the restored place\'s alerts go on the NEW id, never on the squatted one', async () => {
    createPlace.mockResolvedValueOnce(null).mockResolvedValueOnce(NEW_ID);
    error.mockReturnValue('A place with that id already exists');
    places.mockReturnValue([{ id: PLACE_ID, wrapViaCircle: 'c9' }, { id: NEW_ID }]);
    await restoreAll(fileWith([goodPlace], { alerts: [alertOn(PLACE_ID)] }));
    expect(createAlert).toHaveBeenCalledTimes(1);
    expect(createAlert).toHaveBeenCalledWith(expect.objectContaining({ placeId: NEW_ID }));
  });

  it('an alert on a place the file holds as ours, whose live copy is someone else\'s and wasn\'t restored, is skipped; one on a place the file doesn\'t list goes as today', async () => {
    createPlace.mockResolvedValue(null);
    error.mockReturnValue('Place limit reached (2).');
    places.mockReturnValue([{ id: PLACE_ID, wrapViaCircle: 'c9' }, { id: SHARED, wrapViaCircle: 'c9' }]);
    const s = await restoreAll(fileWith([goodPlace], { alerts: [alertOn(PLACE_ID), alertOn(SHARED)] }));
    expect(createAlert).toHaveBeenCalledTimes(1);
    expect(createAlert).toHaveBeenCalledWith(expect.objectContaining({ placeId: SHARED }));
    expect(s.alertsSkipped).toBe(1);
  });

  it('every answer a restore reads is cleared, so none reaches the edit form', async () => {
    createPlace.mockResolvedValue(null);
    error.mockReturnValue('One or more places do not belong to you');
    errorCode.mockReturnValue('place_id_taken');
    await restoreTrackPlaces(fileWith([goodPlace]) as any);
    // After the first failure, and after the fresh-id attempt's.
    expect(clearErrors).toHaveBeenCalledTimes(2);
  });
});

describe('the privacy write is create-only, so a row the read missed stands', () => {
  const FULL = { circle_id: 'c1', sharing_mode: 'approximate', share_realtime: true, share_history: false, share_battery: true, allow_alerts_on_me: true };

  it('a circle that reads "not found" gets ONE create-only PUT carrying the file\'s row; written:true counts restored', async () => {
    const s = await restoreAll(fileWith([], { privacy: [FULL] }));
    expect(privacyPuts()).toEqual([['/api/v1/privacy/circles/c1?create_only=true', {
      sharing_mode: 'approximate', share_realtime: true, share_history: false, share_battery: true, allow_alerts_on_me: true,
      show_all_devices: false, primary_device_id: null, approximate_radius_miles: 1, approximate_until: null, paused_until: null,
    }]]);
    expect(s.privacyRestored).toBe(1);
    expect(s.privacyKept).toBe(0);
    expect(s.privacyUnconfirmed).toBe(0);
  });

  it('the race: the read says "not found" (a lagging replica) for a row paused seconds ago — written:false, the row stands, counted kept', async () => {
    livePrivacy.set('c1', { sharing_mode: 'paused', share_realtime: false, share_history: false, share_battery: false, allow_alerts_on_me: false });
    replicaLag.add('c1');
    const s = await restoreAll(fileWith([], {
      privacy: [{ ...FULL, sharing_mode: 'exact', share_realtime: true, share_history: true }],
    }));
    expect(livePrivacy.get('c1')).toEqual({ sharing_mode: 'paused', share_realtime: false, share_history: false, share_battery: false, allow_alerts_on_me: false });
    expect(privacyPuts()).toHaveLength(1);
    expect(s.privacyKept).toBe(1);
    expect(s.privacyRestored).toBe(0);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('an answer without `written` (a server from before the flag, which upserted) is unconfirmed: not counted restored, and never retried', async () => {
    apiPut.mockImplementation((async (path: string) => (String(path).startsWith('/api/v1/privacy/')
      ? { success: true, data: null } : { success: true })) as any);
    const s = await restoreAll(fileWith([], { privacy: [FULL] }));
    expect(privacyPuts()).toHaveLength(1);
    expect(privacyPuts()[0][0]).toBe('/api/v1/privacy/circles/c1?create_only=true');
    expect(s.privacyUnconfirmed).toBe(1);
    expect(s.privacyRestored).toBe(0);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('a field the file lacks is the STRICT value: no battery, no alerts on me; the file\'s own values are kept', async () => {
    await restoreAll(fileWith([], {
      privacy: [
        { circle_id: 'c1', sharing_mode: 'exact', share_realtime: true, share_history: true },
        { circle_id: 'c2', sharing_mode: 'exact', share_realtime: true, share_history: true, share_battery: true, allow_alerts_on_me: true },
      ],
    }));
    const body = (id: string) => privacyPuts().find(([path]) => path === `/api/v1/privacy/circles/${id}?create_only=true`)?.[1];
    expect(body('c1')).toEqual(expect.objectContaining({ share_battery: false, allow_alerts_on_me: false }));
    expect(body('c2')).toEqual(expect.objectContaining({ share_battery: true, allow_alerts_on_me: true }));
  });

  it('a malformed row names no setting and sends nothing', async () => {
    const s = await restoreAll(fileWith([], {
      privacy: [
        { circle_id: 'c1', share_realtime: true, share_history: true },
        { circle_id: 'c2', sharing_mode: 'invisible', share_realtime: true, share_history: true },
        { circle_id: 'c3', sharing_mode: 'exact', share_realtime: true },
      ],
    }));
    expect(privacyPuts()).toHaveLength(0);
    expect(s.privacySkipped).toBe(3);
    expect(s.privacyRestored).toBe(0);
  });

  it('the restore writes privacy only through the create-only PUT, never through the page\'s privacy store', () => {
    const src = readCode(resolve(__dirname, 'restoreExport.ts'));
    expect(src).not.toMatch(/from '\.\.\/stores\/privacy'/);
    const privacyPaths = [...src.matchAll(/`\/api\/v1\/privacy\/circles\/[^`]*`/g)].map((m) => m[0]);
    expect(privacyPaths).toEqual([
      '`/api/v1/privacy/circles/${p.circle_id}`',
      '`/api/v1/privacy/circles/${p.circle_id}?create_only=true`',
    ]);
    // The read (apiGet) is the first; the one write is the second.
    expect(src).toMatch(/apiGet\(`\/api\/v1\/privacy\/circles\/\$\{p\.circle_id\}`\)/);
    expect(src).toMatch(/apiPut<[^>]*>\(`\/api\/v1\/privacy\/circles\/\$\{p\.circle_id\}\?create_only=true`, body\)/);
  });
});

const { translate } = await import('./i18n/translate');

describe('the notes, in the reader\'s language', () => {
  // The dialog passes its own t; every note is then a whole sentence in that
  // language, its count filled in, and the file's own words stay as written.
  for (const lang of ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh']) {
    it(`${lang}: what a restore does not bring back, and an unreadable file`, async () => {
      const t = (key: string, params?: Record<string, string | number>) => translate(lang, key, params);
      // An export cut short, with a place it can't restore: notes from both steps.
      const undecryptable = { ...goodPlace, name: '[encrypted - key unavailable]', location: null };
      const file = fileWith([goodPlace, undecryptable], { export: { product: 'pingolin-track', is_complete: false } });
      const s = await restoreTrackSettings(file, await restoreTrackPlaces(file, t), t);
      expect(s.notes).toEqual([
        translate(lang, 'export.fileIncomplete'),
        translate(lang, 'export.notePlacesSkipped', { count: 1 }),
        translate(lang, 'export.noteNotRestored'),
      ]);
      expect(s.notes.join(' ')).not.toMatch(/\{\w+\}/);
      const bad = readTrackExport('{ not json', t);
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.error.startsWith(translate(lang, 'export.readFailed', { error: '' }).trim())).toBe(true);
      expect(readTrackExport('[]', t)).toEqual({ ok: false, error: translate(lang, 'export.notTrackExport') });
      const incomplete = fileWith([], { export: { product: 'pingolin-track', is_complete: false } }) as any;
      expect(trackExportWarnings(incomplete, t)).toEqual([translate(lang, 'export.fileIncomplete')]);
    });
  }
});
