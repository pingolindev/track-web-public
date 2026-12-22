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

/**
 * Restoring a Track export.
 *
 * This puts back the settings: places first (they have ids, so they are
 * restored under their originals), then the per-circle privacy rows,
 * notification preferences and place alerts that reference them. What it
 * deliberately does not do:
 *
 *   - **Only personal location history is restored.** It goes through a
 *     dedicated endpoint, not the live ingest path, whose monotonicity guard
 *     rejects backdated points by design. Points that belonged to a shared
 *     circle are counted and reported, never sent: backdating into a circle
 *     would let one member fabricate a past that others read as recorded fact.
 *   - **Circle membership is not restored.** Your membership carries a circle
 *     key wrapped for you by another member; you cannot recreate it from a
 *     file. Rejoining is an invite flow and should stay one.
 *   - **Check-ins are not restored.** They are a historical record of something
 *     that happened at a time, not configuration. Re-posting them would
 *     manufacture events that did not occur.
 *   - **Condition and inactivity rules need the circle key.** The
 *     export has their target encrypted, while both create endpoints
 *     want the plaintext for a consent check. So a restore decrypts
 *     the exported blob first, which works only for circles this
 *     device still holds a key for. A circle the user has left is
 *     skipped and counted, rather than silently dropped.
 *
 * Restoring only adds: it puts back what is missing and leaves everything
 * present alone. It never overwrites newer work.
 */

import { placesStore } from '../stores/places';
import { placeAlertsStore } from '../stores/placeAlerts';
import { alertsStore, scheduleOf } from '../stores/alerts';
import { apiGet, apiPut, apiPost, isApiSuccess } from './apiClient';
import { decryptData, encryptDataV2, hasCircleKeyInUse, hasCircleKey, SELF_CIRCLE_ID } from './crypto';
import { buildPreferencesUpdate } from './notificationCategories';
import { rulePushes } from './alertRuleDelivery';
import { idKey, sameId } from './canonicalId';
import { translate, type Translate } from './i18n/translate';

/** The words of the notes and errors (export.*); English unless the caller passes its own `t`. */
const english: Translate = (key, params) => translate('en', key, params);

/** The `export` block the downloader writes. */
export interface TrackExportEnvelope {
  format_version?: string;
  product?: string;
  generated_at?: string;
  is_complete?: boolean;
  pages_fetched?: number;
  sections?: Record<string, number | null>;
  incomplete_reason?: string;
}

export interface TrackExportFile {
  export?: TrackExportEnvelope;
  metadata?: { user_id?: string; format_version?: string };
  places?: Array<{
    id?: string;
    circle_id?: string | null;
    name?: string;
    location?: { latitude?: number; longitude?: number } | null;
    radius_meters?: number;
    /** Read only with the export's own key (the server's word): never restored. */
    key_unverified?: boolean;
  }>;
  /**
   * Not restored (a check-in is a record that something happened, not a
   * setting) but written, so the shape belongs beside the writer below.
   * `circle_id` is nullable: a personal check-in belongs to no circle, and so
   * does one whose circle was deleted (that key is `ON DELETE SET NULL`).
   */
  check_ins?: Array<{
    id?: string;
    circle_id?: string | null;
    check_in_type?: string;
    message?: string;
    location?: Record<string, unknown>;
    created_day_bucket?: number;
  }>;
  /** Config sections, present from format 1.2 onwards. */
  alerts?: Array<{
    place_id?: string;
    circle_id?: string | null;
    target_user_id?: string | null;
    alert_on_arrival?: boolean;
    alert_on_departure?: boolean;
    notify_push?: boolean;
    notify_email?: boolean;
    is_recurring?: boolean;
  }>;
  alert_rules?: Array<{
    circle_id?: string | null;
    encrypted_target_user_id?: { nonce: string; ciphertext: string } | null;
    rule_type?: string;
    /** Empty on anything exported since the threshold moved under the circle key. */
    conditions?: Record<string, unknown>;
    /** Where the threshold actually is, from format_version 1.6 on. */
    encrypted_conditions?: { nonce: string; ciphertext: string } | null;
    notify_push?: boolean;
    notify_email?: boolean;
    is_active?: boolean;
  }>;
  inactivity_alerts?: Array<{
    circle_id?: string;
    encrypted_target_user_id?: { nonce: string; ciphertext: string } | null;
    timeout_hours?: number;
    is_self_alert?: boolean;
    is_active?: boolean;
    /** "location" or "check_in"; absent from an export made before check-in rules. */
    watches?: string;
    /** A check-in rule's kind and a scheduled one's schedule. */
    check_in_mode?: string;
    schedule_days?: number;
    schedule_due_minute?: number;
    schedule_from_minute?: number;
    schedule_tz?: string;
    schedule_tz_follows_phone?: boolean;
  }>;
  privacy?: Array<{
    circle_id?: string;
    sharing_mode?: string;
    share_realtime?: boolean;
    share_history?: boolean;
    /** Added in export format 1.3; absent in older files. */
    share_battery?: boolean;
    allow_alerts_on_me?: boolean;
  }>;
  preferences?: {
    encrypted_geocoding?: unknown;
    notifications?: Record<string, unknown>;
  };
  locations?: Array<{
    circle_id?: string | null;
    day_bucket?: number;
    device_id?: string;
    key_id?: string;
    inserted_at_ms?: number;
    /**
     * The exporting row's identifier, carried so a second restore of the same
     * file is a no-op. Re-sealing gives every point a fresh nonce, so the
     * server cannot recognise a repeat from the ciphertext.
     */
    row_key?: string;
    /** The decrypted point the downloader wrote. Re-sealed before it is sent. */
    location?: Record<string, unknown> | null;
    /**
     * The point's own time. A decimal-ms string from web (the plaintext of
     * `encrypted_timestamp`) and a number from both phones, so both are typed
     * here: reading it as a string alone would ignore every phone-written
     * backup. See `restoredInsertedAtMs`, which is its only consumer.
     */
    timestamp?: string | number;
  }>;
  [k: string]: unknown;
}

export interface TrackRestoreSummary {
  placesRestored: number;
  placesAlreadyPresent: number;
  placesSkipped: number;
  /**
   * Places the export read only with its own key, a wrap no one signed: the
   * server's word, so never made this account's own.
   */
  placesUnverified: number;
  alertsRestored: number;
  alertsSkipped: number;
  rulesRestored: number;
  rulesSkipped: number;
  historyRestored: number;
  historyAlreadyPresent: number;
  /** Points belonging to a shared circle, which are deliberately not restored. */
  historySkippedCircle: number;
  /**
   * Points this file cannot yield, however they are read: no readable
   * coordinates (the export could not decrypt them and wrote a placeholder), or
   * no day to place them in. Distinct from `historySkippedCircle`, which is a
   * deliberate refusal: these are a loss, and they are counted so the summary
   * can say so. Every point that has a day is recoverable; see
   * `restoredInsertedAtMs`.
   */
  historyUnrecoverable: number;
  privacyRestored: number;
  privacySkipped: number;
  /** Circles whose live privacy row stood: a restore never loosens one. */
  privacyKept: number;
  /** Rows sent to a server that did not say whether it wrote them (an older one, without the create-only PUT). */
  privacyUnconfirmed: number;
  /** Places whose id another account holds, restored under a fresh id. */
  placesRecreated: number;
  /** The file's place id → the id it was restored under, for its alerts. */
  placeIdRemap: Record<string, string>;
  preferencesRestored: boolean;
  /** Things the file itself said were missing, plus what we chose not to touch. */
  notes: string[];
}

const emptySummary = (notes: string[]): TrackRestoreSummary => ({
  placesRestored: 0,
  placesAlreadyPresent: 0,
  placesSkipped: 0,
  placesUnverified: 0,
  alertsRestored: 0,
  alertsSkipped: 0,
  rulesRestored: 0,
  rulesSkipped: 0,
  historyRestored: 0,
  historyAlreadyPresent: 0,
  historySkippedCircle: 0,
  historyUnrecoverable: 0,
  privacyRestored: 0,
  privacySkipped: 0,
  privacyKept: 0,
  privacyUnconfirmed: 0,
  placesRecreated: 0,
  placeIdRemap: {},
  preferencesRestored: false,
  notes,
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether this account's own place holds `id`: listed, and not received through a share. */
async function ownPlace(id: string): Promise<boolean> {
  await placesStore.fetchPlaces();
  placesStore.clearErrors();
  const live = (placesStore.places() ?? []).find((x) => sameId(x.id, id));
  return !!live && !live.wrapViaCircle;
}

/** The sentinel a circle-wide alert's target decrypts to. The file writes null
 *  for the same thing, so any comparison between the two must normalise. */
const CIRCLE_WIDE_TARGET = 'all';

/**
 * Read and sanity-check a Track export.
 *
 * Strict about the envelope, forgiving about the contents. The export file is a
 * decrypted dump with no format guarantees beyond what the downloader wrote, so
 * anything missing degrades to "skip that row" rather than "reject the file".
 * The one hard refusal is a file that isn't a Track export at all, since
 * silently finding zero places in someone's note backup is worse than saying so.
 */
export function readTrackExport(text: string, t: Translate = english):
  | { ok: true; file: TrackExportFile }
  | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: t('export.readFailed', { error: (e as Error).message }) };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { ok: false, error: t('export.notTrackExport') };
  }
  const file = parsed as TrackExportFile;

  // Older exports predate the `export` envelope entirely, so accept a file that
  // merely looks like one: it has export metadata or a places array.
  const looksLikeTrack =
    file.export?.product === 'pingolin-track' ||
    !!file.metadata?.user_id ||
    Array.isArray(file.places);
  if (!looksLikeTrack) {
    return { ok: false, error: t('export.notTrackExport') };
  }
  return { ok: true, file };
}

/** What the file admits it is missing, for the user to see before starting. */
export function trackExportWarnings(file: TrackExportFile, t: Translate = english): string[] {
  const notes: string[] = [];
  if (file.export?.is_complete === false) {
    notes.push(
      file.export.incomplete_reason ?? t('export.fileIncomplete'),
    );
  }
  return notes;
}

/**
 * Put back the places in an export.
 *
 * Each place is re-created as a personal place under a fresh per-place key,
 * even if the backup says it belonged to a circle. Re-creating it inside the
 * circle would need that circle to still exist and this device to hold its
 * key, and a restore can assume neither: a wrong guess is a place nobody can
 * decrypt. A personal place can be seen and shared again, so the summary
 * says how many moved.
 *
 * Ids are preserved, which is what makes a second run a no-op: the server
 * answers 409 for an id it already has, and that is counted as "already there"
 * rather than a failure.
 */
export async function restoreTrackPlaces(file: TrackExportFile, t: Translate = english): Promise<TrackRestoreSummary> {
  const summary = emptySummary(trackExportWarnings(file, t));

  const places = Array.isArray(file.places) ? file.places : [];
  if (places.length === 0) return summary;

  let movedOutOfCircle = 0;

  for (const p of places) {
    if (p.key_unverified === true) {
      summary.placesUnverified++;
      continue;
    }
    const lat = p.location?.latitude;
    const lng = p.location?.longitude;
    const name = typeof p.name === 'string' ? p.name : '';

    // A place with no readable coordinates is not a place. This is the common
    // shape when the export was written without the circle key (the
    // downloader writes "[unavailable]" rather than failing), and restoring
    // that would create garbage entries the user then has to delete by hand.
    // Older files say "[encrypted - key unavailable]", so both prefixes have
    // to be skipped.
    if (typeof lat !== 'number' || typeof lng !== 'number' ||
        !isFinite(lat) || !isFinite(lng) || !name ||
        name.startsWith('[encrypted') || name.startsWith('[unavailable')) {
      summary.placesSkipped++;
      continue;
    }

    if (p.circle_id) movedOutOfCircle++;

    const created = await placesStore.createPlace({
      // A malformed id is worse than none: it would 400 and lose the place,
      // where dropping it only costs idempotence for that one row.
      ...(typeof p.id === 'string' && UUID_RE.test(p.id) ? { id: p.id } : {}),
      name,
      lat,
      lng,
      radiusMeters: typeof p.radius_meters === 'number' ? p.radius_meters : 100,
    });

    if (created) {
      summary.placesRestored++;
      continue;
    }

    // createPlace returns null for any non-success, including the 409 that
    // means "already restored". Distinguish them so a clean second run does
    // not read as a total failure. The answer is read, then cleared: no
    // restore answer reaches the edit form.
    const err = placesStore.error() ?? '';
    const code = placesStore.errorCode();
    placesStore.clearErrors();
    const fileId = typeof p.id === 'string' && UUID_RE.test(p.id) ? p.id : null;
    const exists = code === 'place_already_exists' || /already exists/i.test(err);
    const taken = code === 'place_id_taken' || /do not belong to you/i.test(err);
    if (fileId && exists && await ownPlace(fileId)) {
      summary.placesAlreadyPresent++;
      continue;
    }
    // "Already there" only when it is ours: an id another account holds
    // (squatted, and maybe shared into my circle) is not my place. It is
    // restored under a fresh id, and its alerts follow it there.
    if (fileId && (exists || taken)) {
      const fresh = await placesStore.createPlace({
        name,
        lat,
        lng,
        radiusMeters: typeof p.radius_meters === 'number' ? p.radius_meters : 100,
      });
      placesStore.clearErrors();
      if (fresh) {
        summary.placesRestored++;
        summary.placesRecreated++;
        summary.placeIdRemap[fileId] = fresh;
        continue;
      }
    }
    summary.placesSkipped++;
  }
  if (summary.placesRecreated > 0) {
    console.warn(`[restore] ${summary.placesRecreated} place(s) whose id another account holds were restored under a fresh id`);
  }

  if (summary.placesUnverified > 0) {
    console.warn(`[restore] ${summary.placesUnverified} place(s) in the file were read only with the export's own key: not restored`);
  }
  if (movedOutOfCircle > 0) {
    summary.notes.push(t('export.notePlacesMoved', { count: movedOutOfCircle }));
  }
  if (summary.placesSkipped > 0) {
    summary.notes.push(t('export.notePlacesSkipped', { count: summary.placesSkipped }));
  }

  return summary;
}

/**
 * Restore the settings sections.
 *
 * This runs after places: a place alert points at a place id, and because
 * places restore with their original ids, an alert's `place_id` resolves, but
 * only once the place is actually back.
 *
 * Idempotence here is by natural key, not by id. These endpoints mint their own
 * ids, so a restore skips anything that already exists: an alert for the same
 * (place, target), a privacy row for a circle, and so on. So someone who changed
 * an alert's schedule since the backup keeps their change: a restore fills gaps
 * and never winds an account back.
 */
export async function restoreTrackSettings(
  file: TrackExportFile,
  summary: TrackRestoreSummary,
  t: Translate = english,
): Promise<TrackRestoreSummary> {
  await restorePrivacy(file, summary, t);
  await restorePreferences(file, summary);
  await restoreAlerts(file, summary);
  await restoreRules(file, summary);
  await restoreHistory(file, summary, t);

  // Say what this does not bring back, every time. A restore that quietly returns
  // without mentioning them invites the assumption they came too.
  summary.notes.push(t('export.noteNotRestored'));
  if (summary.historySkippedCircle > 0) {
    // Not a failure but a deliberate limit, which the user should hear stated
    // rather than discover by noticing their circle trails are still missing.
    summary.notes.push(t('export.noteCircleHistory', { count: summary.historySkippedCircle }));
  }
  if (summary.historyUnrecoverable > 0) {
    // Deliberately not "re-export from this device to get them": someone
    // restoring a backup often no longer has the account or the data it was
    // taken from. These points are missing from this file, and nothing else
    // in it was affected.
    summary.notes.push(t('export.noteUnrecoverable', { count: summary.historyUnrecoverable }));
  }
  if (summary.rulesSkipped > 0) {
    summary.notes.push(t('export.noteRulesSkipped', { count: summary.rulesSkipped }));
  }
  return summary;
}

/**
 * Is this exported location row personal history rather than a circle's?
 *
 * The server does not leave `circle_id` empty for personal points. Personal
 * tracking uses the nil "self" circle, and the export stringifies the column
 * (`toString(circle_id) as circle_id`, routes/export.rs), so a personal row
 * arrives as the 36-character string "00000000-0000-0000-0000-000000000000",
 * which is truthy in JavaScript. A plain `if (r.circle_id)` would read every
 * row as shared and restore nothing.
 *
 * The other spellings of "no circle" are accepted too: absent, null, empty, an
 * undashed nil UUID, and the literal "self" that the ingest wire uses for the
 * same circle. None of them can collide with a real circle, whose id is always
 * a non-nil UUID.
 *
 * The nil id itself is not restated here. It is compared against the shared
 * `SELF_CIRCLE_ID`, which `ExportDataModal` and the stores already use for this
 * circle, so the two can't drift.
 */
/** Lower case, dashes stripped, so a hand-edited or differently-spelled
 *  id still compares equal to the one constant that names this circle. */
function normaliseCircleId(v: string): string {
  return v.replace(/-/g, '').toLowerCase();
}

export function isPersonalHistoryRow(circleId: unknown): boolean {
  if (circleId === undefined || circleId === null) return true;
  if (typeof circleId !== 'string') return false;
  const v = circleId.trim().toLowerCase();
  if (v === '' || v === 'self') return true;
  return normaliseCircleId(v) === normaliseCircleId(SELF_CIRCLE_ID);
}

/**
 * Build the `locations` rows a Track export file carries, from the rows the
 * server returned.
 *
 * This is the writer, kept beside the reader on purpose: the restore path
 * requires `inserted_at_ms`, and a file written without it could not be restored
 * exactly. With both halves of the format in one file such a gap shows.
 *
 * `circle_id` is copied through exactly as the server sent it, nil circle
 * included. Classifying it belongs to `isPersonalHistoryRow`, not here: a
 * writer that blanked the nil circle would lose what the row was.
 */
export function buildExportedLocationRows(
  rows: readonly any[],
  decrypt: {
    point: (circleId: string, encrypted: any) => Record<string, unknown>;
    timestamp: (circleId: string, encrypted: any) => string;
  },
): NonNullable<TrackExportFile['locations']> {
  return rows.map((loc: any) => {
    const circleId = loc.circle_id || SELF_CIRCLE_ID;
    const entry: NonNullable<TrackExportFile['locations']>[number] = {
      device_id: loc.device_id,
      circle_id: loc.circle_id,
      day_bucket: loc.day_bucket,
      key_id: loc.key_id,
      // Required by /locations/restore, which refuses a row without it: giving
      // restored history a fresh insertion time would make the oldest point in
      // the backup the newest thing the server has seen, and move the map to
      // where the user was months ago.
      inserted_at_ms: loc.inserted_at_ms,
      // What makes restoring this file twice a no-op. The server computes it
      // over the row's original ciphertext, which the export does not keep,
      // so this is the only thing left that identifies the source row.
      row_key: loc.row_key,
    };
    if (loc.encrypted_timestamp) {
      entry.timestamp = decrypt.timestamp(circleId, loc.encrypted_timestamp);
    }
    entry.location = decrypt.point(circleId, loc.encrypted_payload);
    return entry;
  });
}

/**
 * Build the `check_ins` rows a Track export file carries.
 *
 * Extracted for the same reason as the locations writer above. A check-in with
 * no circle (a personal one, or one whose circle was deleted) has to be opened
 * with the self key: its `circle_id` passed straight into decryption would
 * resolve no key, and its message and location would be written as the
 * "unavailable" placeholder.
 *
 * The places branch resolves the self circle the same way.
 *
 * `circle_id` is copied through exactly as it arrived, nil circle included:
 * see the note on `buildExportedLocationRows`.
 */
export function buildExportedCheckInRows(
  rows: readonly any[],
  decrypt: {
    message: (circleId: string, encrypted: any) => string;
    point: (circleId: string, encrypted: any) => Record<string, unknown>;
  },
): NonNullable<TrackExportFile['check_ins']> {
  return rows.map((ci: any) => {
    const circleId = ci.circle_id || SELF_CIRCLE_ID;
    const entry: NonNullable<TrackExportFile['check_ins']>[number] = {
      id: ci.id,
      circle_id: ci.circle_id,
      check_in_type: ci.check_in_type,
      created_day_bucket: ci.created_day_bucket,
    };
    if (ci.encrypted_message) {
      entry.message = decrypt.message(circleId, ci.encrypted_message);
    }
    if (ci.encrypted_location) {
      entry.location = decrypt.point(circleId, ci.encrypted_location);
    }
    return entry;
  });
}

const DAY_MS = 86_400_000;

/**
 * Read an epoch-millisecond time out of whatever shape a backup wrote it in.
 *
 * Three shapes occur:
 *   - a JSON number: the phones write `l.timestamp` straight through
 *     (Android `DecryptedLocation.timestamp: Long?`, iOS `timestamp: Int64?`);
 *   - a decimal string: the web writes the decrypted
 *     `encrypted_timestamp`, whose plaintext is `String(ms)`;
 *     `stores/locations.ts` reads it back with `parseInt(tsStr, 10)`;
 *   - an ISO string: the in-payload `location.timestamp`, which
 *     the same store reads with `new Date(decrypted.timestamp)`.
 *
 * A decimal string is parsed as a number, never handed to `Date.parse`: an
 * all-digit string is a valid but entirely different date to `Date.parse`
 * (it reads "1755561600000" as a year), so the order matters.
 */
function epochMs(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * The insertion time to restore a point with.
 *
 * `/locations/restore` refuses a row without `inserted_at_ms`, and older backup
 * files don't carry it. It is a server pagination cursor
 * (`LocationExport::inserted_at_ms`, paired with `row_key`), not part of the
 * file's payload, so `format_version` says nothing about it. Without this such
 * a backup would restore no points, and the file gives a reader no way to tell.
 *
 * The field matters for ordering only. It is in neither dedupe key
 * (`dedupe_key`, `source_key` in routes/locations_restore.rs), and retention,
 * partitioning and TTL all key off `date`, which ClickHouse derives from
 * `day_bucket` (`date Date DEFAULT toDate('1970-01-01') + day_bucket`). Its one
 * job is to keep restored history out of `argMax(payload, inserted_at)`, so
 * putting back six months of history does not move the map to March.
 *
 * So it can be derived from what every older file carries:
 *
 *   1. The point's own authenticated time, if the file has it. Exact.
 *   2. Midnight UTC of `day_bucket`. Always available: the restore
 *      requires `day_bucket` regardless, and this is the same
 *      conversion the ingest path uses for an E2EE row
 *      (`day_bucket as i64 * 86400 * 1000`, track-ingest/src/main.rs).
 *
 * Both are <= the true original in the ordinary case (a point ingested on the
 * day it happened), and the fallback errs strictly older. That makes this
 * safe: a value that is too old can only make a restored point lose the
 * `argMax`, never win it and become "latest".
 *
 * A modern file's own `inserted_at_ms` always wins. Nothing here touches it.
 */
export function restoredInsertedAtMs(row: {
  day_bucket?: number;
  inserted_at_ms?: number;
  timestamp?: unknown;
  location?: Record<string, unknown> | null;
}): number | null {
  const stated = row.inserted_at_ms;
  if (typeof stated === 'number' && Number.isFinite(stated) && stated > 0) return stated;

  // No day means no partition, no TTL and no floor to derive from. This is the
  // only unrecoverable case, and the server would refuse it anyway.
  const bucket = row.day_bucket;
  if (typeof bucket !== 'number' || !Number.isInteger(bucket) || bucket <= 0) return null;
  const midnight = bucket * DAY_MS;

  const own = epochMs(row.timestamp) ?? epochMs((row.location as any)?.timestamp);
  // Accepted only inside its own day. `day_bucket` is derived from the point's
  // own time by the client that recorded it, so the two agree; a candidate
  // that falls outside is a unit mix-up (seconds for millis), a mis-parse, or
  // a row whose two fields disagree, and midnight of the bucket is the right
  // answer in all three. Being strict here costs precision at worst.
  if (own !== null && own >= midnight && own < midnight + DAY_MS) return own;
  return midnight;
}

/**
 * Personal location history.
 *
 * The server refuses anything but the personal (nil) circle, and says why: a
 * backdated point in a shared circle would let one member fabricate a past that
 * others read as recorded fact, which the live ingest path makes impossible.
 * Circle points in the file are counted and reported rather than attempted.
 *
 * The export decrypted every point on the way out, so each one is re-sealed here
 * under the current self key before it is sent. The file's ciphertext was
 * discarded when it was written, and re-encrypting is also what makes a backup
 * taken under an older key readable again.
 *
 * Sent in pages, because the endpoint caps a single request and a year of
 * history is tens of thousands of points.
 */
async function restoreHistory(file: TrackExportFile, summary: TrackRestoreSummary, t: Translate) {
  const rows = Array.isArray(file.locations) ? file.locations : [];
  if (rows.length === 0) return;

  if (!hasCircleKeyInUse(SELF_CIRCLE_ID)) {
    summary.notes.push(t('export.notePersonalHistory'));
    return;
  }

  const personal: Array<Record<string, unknown>> = [];
  // The oldest day actually sent, for the retention warning below. Tracked here
  // rather than over `rows` so it describes what was restored, not what the file
  // happened to contain.
  let oldestBucket: number | null = null;
  for (const r of rows) {
    // Anything in a real circle is shared history. Counted, not attempted.
    // Personal history carries the nil circle, not an empty one (see
    // isPersonalHistoryRow).
    if (!isPersonalHistoryRow(r.circle_id)) { summary.historySkippedCircle++; continue; }
    const point = r.location;
    // A point the export could not decrypt came out as a placeholder, not an
    // object with coordinates; re-sealing that would restore garbage.
    // Counted, so the summary can say so.
    if (!point ||
        (typeof (point as any).latitude !== 'number' && typeof (point as any).lat !== 'number')) {
      summary.historyUnrecoverable++;
      continue;
    }
    // Derived, not read: an older backup carries no `inserted_at_ms` (see
    // restoredInsertedAtMs).
    const insertedAtMs = restoredInsertedAtMs(r);
    if (insertedAtMs === null) { summary.historyUnrecoverable++; continue; }
    oldestBucket = oldestBucket === null ? r.day_bucket! : Math.min(oldestBucket, r.day_bucket!);

    try {
      const sealed = encryptDataV2(SELF_CIRCLE_ID, JSON.stringify(point), 'location');
      personal.push({
        day_bucket: r.day_bucket,
        encrypted_payload: JSON.stringify(sealed),
        key_id: typeof r.key_id === 'string' ? r.key_id : '',
        encrypted_timestamp: '',
        device_pseudonym: '',
        inserted_at_ms: insertedAtMs,
        // Absent on an older backup, and deliberately not synthesised: the
        // server reads an empty key as "cannot dedupe, insert", where a made-up
        // one that collided with a real cityHash64 would drop a genuine point. A
        // duplicate on a second restore is the lesser loss.
        row_key: typeof r.row_key === 'string' ? r.row_key : '',
      });
    } catch {
      // A point that will not re-encrypt is a point this file cannot yield.
      summary.historyUnrecoverable++;
    }
  }
  if (personal.length === 0) return;

  const PAGE = 500; // under the endpoint's per-request cap
  for (let i = 0; i < personal.length; i += PAGE) {
    const res = await apiPost<{ restored: number; already_present: number; skipped: number }>(
      '/api/v1/locations/restore',
      { locations: personal.slice(i, i + PAGE) },
    );
    if (!isApiSuccess(res)) break;
    summary.historyRestored += res.data?.restored ?? 0;
    summary.historyAlreadyPresent += res.data?.already_present ?? 0;
  }

  if (summary.historyRestored > 0 && oldestBucket !== null) {
    await warnIfRetentionWillReapIt(summary, oldestBucket, t);
  }
}

/**
 * Say, when restoring, that the free tier will delete most of this.
 *
 * The reaper deletes on `date`, which ClickHouse derives from `day_bucket`
 * (`services/free_tier_retention.rs`), so what will go is decided the moment
 * the rows land. A restore that reported "4,182 locations restored" and said
 * nothing of it would mislead, most of all somebody whose premium has just
 * lapsed.
 *
 * Keyed on `history_days`, the same figure the expiry banner and both phones
 * already show, so the number in this sentence matches the number everywhere
 * else. Quota is fetched, never assumed: a failed fetch says nothing rather
 * than guessing a tier, because a wrong warning would be worse than none.
 */
async function warnIfRetentionWillReapIt(summary: TrackRestoreSummary, oldestBucket: number, t: Translate) {
  const res = await apiGet<{ tier?: string; history_days?: number }>('/api/v1/quota');
  if (!isApiSuccess(res) || !res.data) return;
  if (res.data.tier === 'premium') return;

  const keptDays = res.data.history_days;
  if (typeof keptDays !== 'number' || keptDays <= 0) return;

  const todayBucket = Math.floor(Date.now() / DAY_MS);
  if (todayBucket - oldestBucket <= keptDays) return;

  summary.notes.push(t('export.noteRetention', { days: keptDays }));
}

/**
 * Condition rules (battery, offline) and inactivity rules.
 *
 * The export has their target encrypted, while both create endpoints want the
 * plaintext target for a consent check ("is this person in the circle, and have
 * they agreed to be watched?"). So a restore has to decrypt the exported blob
 * with the circle key first, which means it only works for circles this device
 * still has a key for. A circle the user has left is skipped, and counted.
 *
 * Everything downstream of the plaintext target (re-encrypting it, deriving the
 * target pseudonym the server-side evaluator matches on) is left to the store's
 * own create functions rather than reproduced here, so a restored rule is built
 * exactly like a hand-made one.
 */
async function restoreRules(file: TrackExportFile, summary: TrackRestoreSummary) {
  const rules = Array.isArray(file.alert_rules) ? file.alert_rules : [];
  const inactivity = Array.isArray(file.inactivity_alerts) ? file.inactivity_alerts : [];
  if (rules.length === 0 && inactivity.length === 0) return;

  await alertsStore.fetchRules().catch(() => {});
  // Natural-key dedupe, as with alerts: these endpoints mint their own ids.
  const existingRules = new Set(
    (alertsStore.safetyRules() ?? []).map((r: any) => `${r.circle_id ?? ''}|${r.rule_type}`),
  );
  const existingInactivity = new Set(
    (alertsStore.inactivityAlerts() ?? []).map((a: any) => String(a.circle_id ?? '')),
  );

  for (const r of rules) {
    const target = decryptTarget(r.circle_id ?? null, r.encrypted_target_user_id);
    const ruleType = r.rule_type === 'low_battery' || r.rule_type === 'offline' ? r.rule_type : null;
    if (!target || !ruleType) { summary.rulesSkipped++; continue; }
    if (existingRules.has(`${r.circle_id ?? ''}|${ruleType}`)) { summary.rulesSkipped++; continue; }
    try {
      const created = await alertsStore.createSafetyRule({
        circleId: r.circle_id ?? null,
        targetUserId: target,
        ruleType,
        // Sealed copy first. A 1.6+ backup carries the threshold there and `{}`
        // in the plaintext column, so reading only the latter restores the rule
        // with no threshold and lets the client default stand in: a rule firing
        // at a level its owner never chose, with nothing on screen saying so.
        conditions: (decryptConditions(r.circle_id ?? null, r.encrypted_conditions)
          ?? r.conditions
          ?? {}) as any,
        // Push only (lib/alertRuleDelivery): a rule saved with e-mail only
        // comes back as push, and no e-mail choice is recreated.
        notifyPush: rulePushes({ notifyPush: r.notify_push !== false, notifyEmail: r.notify_email === true }),
        notifyEmail: false,
      } as any);
      if (created) {
        summary.rulesRestored++;
        existingRules.add(`${r.circle_id ?? ''}|${ruleType}`);
      } else summary.rulesSkipped++;
    } catch {
      summary.rulesSkipped++;
    }
  }

  for (const a of inactivity) {
    const circleId = typeof a.circle_id === 'string' ? a.circle_id : null;
    const target = decryptTarget(circleId, a.encrypted_target_user_id);
    if (!circleId || !target) { summary.rulesSkipped++; continue; }
    if (existingInactivity.has(circleId)) { summary.rulesSkipped++; continue; }
    try {
      // The export carries hours (the column the server actually writes); the
      // create endpoint takes minutes and rounds back up to hours. Round-trips
      // exactly, since an hour is a whole number of minutes.
      const hours = typeof a.timeout_hours === 'number' && a.timeout_hours > 0 ? a.timeout_hours : 1;
      const created = await alertsStore.createInactivityAlert({
        circleId,
        targetUserId: target,
        timeoutMinutes: Math.min(1440, hours * 60),
        isSelfAlert: a.is_self_alert === true,
        notifyPush: true,
        // The kind it was; an older export has none, and every rule in it
        // watched location.
        watches: a.watches === 'check_in' ? 'check_in' : 'location',
        checkInMode: a.check_in_mode === 'scheduled' ? 'scheduled' : 'once',
        schedule: scheduleOf(a),
      });
      if (created) {
        summary.rulesRestored++;
        existingInactivity.add(circleId);
      } else summary.rulesSkipped++;
    } catch {
      summary.rulesSkipped++;
    }
  }
}

/**
 * Recover the plaintext target from the export's encrypted copy.
 *
 * Returns null when the key is gone, which is the ordinary case for a circle the
 * user has left: not an error, but a rule that cannot be rebuilt.
 */
/**
 * The conditions object out of a backup's sealed copy, or null when there is
 * none to read (a pre-1.6 export, or a circle key this device does not hold).
 */
function decryptConditions(
  circleId: string | null,
  blob: { nonce: string; ciphertext: string } | null | undefined,
): Record<string, unknown> | null {
  if (!blob?.nonce || !blob?.ciphertext) return null;
  const keyId = circleId ?? SELF_CIRCLE_ID;
  if (!hasCircleKey(keyId)) return null;
  try {
    const parsed = JSON.parse(decryptData(keyId, blob));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function decryptTarget(
  circleId: string | null,
  blob: { nonce: string; ciphertext: string } | null | undefined,
): string | null {
  if (!blob?.nonce || !blob?.ciphertext) return null;
  const keyId = circleId ?? SELF_CIRCLE_ID;
  if (!hasCircleKey(keyId)) return null;
  try {
    const plain = decryptData(keyId, blob);
    return plain && UUID_RE.test(plain) ? plain : null;
  } catch {
    return null;
  }
}

type ExportedPrivacyRow = NonNullable<TrackExportFile['privacy']>[number];

const SHARING_MODES = ['exact', 'approximate', 'paused'];

/**
 * The create-only PUT's body for a file's privacy row, or null for a row that
 * names no setting.
 *
 * Built from the file alone, never merged over what this page holds: the row
 * is only ever written where the account has none. A field the file lacks
 * takes the strict value, never the server's loose default: share_battery
 * arrived in export format 1.3 and allow_alerts_on_me later, and "not in the
 * file" is not "allowed". The rest are what this page always sent for a new
 * row: nothing pinned, no timed pause or blur, the smallest blur radius.
 */
function privacyCreateBody(p: ExportedPrivacyRow): Record<string, unknown> | null {
  if (typeof p.sharing_mode !== 'string' || !SHARING_MODES.includes(p.sharing_mode) ||
      typeof p.share_realtime !== 'boolean' || typeof p.share_history !== 'boolean') {
    return null;
  }
  return {
    sharing_mode: p.sharing_mode,
    share_realtime: p.share_realtime,
    share_history: p.share_history,
    share_battery: p.share_battery === true,
    allow_alerts_on_me: p.allow_alerts_on_me === true,
    show_all_devices: false,
    primary_device_id: null,
    approximate_radius_miles: 1,
    approximate_until: null,
    paused_until: null,
  };
}

/**
 * Per-circle sharing settings. A restore never loosens a live one: it fills
 * gaps and never winds an account back. A row the account has for the circle
 * stands as it is; only a circle with none (whose effective settings are the
 * server's defaults, the loosest there are) takes the file's.
 *
 * The read answers from a replica, so a row written seconds ago (a pause from
 * another device) can still read "not found". The write is therefore
 * create-only: the server inserts the row only where there is none, and says
 * whether it did (`written`). Never the plain PUT, which is an upsert, and
 * never retried as one.
 */
async function restorePrivacy(file: TrackExportFile, summary: TrackRestoreSummary, t: Translate) {
  const rows = Array.isArray(file.privacy) ? file.privacy : [];
  for (const p of rows) {
    if (!p || typeof p.circle_id !== 'string') { summary.privacySkipped++; continue; }
    // The read stays in front of the create-only write: a server from before
    // it ignores the flag and upserts, and then only a circle that read "not
    // found" is written. A read that answers neither writes nothing.
    let live;
    try {
      live = await apiGet(`/api/v1/privacy/circles/${p.circle_id}`);
    } catch {
      summary.privacySkipped++;
      continue;
    }
    if (isApiSuccess(live)) { summary.privacyKept++; continue; }
    if (!/not found/i.test(String(live.error ?? ''))) { summary.privacySkipped++; continue; }
    const body = privacyCreateBody(p);
    if (!body) { summary.privacySkipped++; continue; }
    let res;
    try {
      res = await apiPut<{ written?: unknown } | null>(`/api/v1/privacy/circles/${p.circle_id}?create_only=true`, body);
    } catch {
      summary.privacySkipped++;
      continue;
    }
    // Commonly a circle the user is no longer in (403): their membership cannot
    // be restored from a file either, so this is expected rather than an error.
    if (!isApiSuccess(res)) { summary.privacySkipped++; continue; }
    const written = res.data?.written;
    if (written === true) summary.privacyRestored++;
    // A row appeared after the read; it stands, and nothing changed.
    else if (written === false) summary.privacyKept++;
    else summary.privacyUnconfirmed++;
  }
  if (summary.privacyKept > 0) {
    console.info(`[restore] ${summary.privacyKept} circle privacy setting(s) kept as they are now: a restore never loosens one`);
  }
  if (summary.privacyUnconfirmed > 0) {
    console.warn(`[restore] ${summary.privacyUnconfirmed} circle privacy setting(s) went to a server that did not say whether it wrote them`);
  }
  const gone = summary.privacySkipped;
  if (gone > 0) {
    summary.notes.push(t('export.notePrivacySkipped', { count: gone }));
  }
}

/** Notification channels. A PUT over the whole object, so also
 *  idempotent. The encrypted geocoding blob is not restored: it is
 *  sealed under a key this account may no longer hold, and writing back
 *  a blob we cannot read would leave settings that never decrypt. */
async function restorePreferences(file: TrackExportFile, summary: TrackRestoreSummary) {
  const n = file.preferences?.notifications;
  if (!n || typeof n !== 'object') return;
  // Stripped the same way the preferences modal strips them: the emergency
  // columns govern nothing (Gate::Undeniable server-side), so putting a backup's
  // copy back would restore a setting that was never in effect. Everything else
  // in the file is sent as-is; the server COALESCEs what is missing.
  const res = await apiPut('/api/v1/notifications/preferences', buildPreferencesUpdate(n));
  if (isApiSuccess(res)) summary.preferencesRestored = true;
}

/**
 * Place and boundary alerts.
 *
 * Hashes are re-derived from the current circle key rather than replayed from
 * the file. The exported ones are keyed to the key version that was live when
 * the backup was written, so after a rotation they would match nothing and the
 * alert would exist while never firing.
 */
async function restoreAlerts(file: TrackExportFile, summary: TrackRestoreSummary) {
  const rows = Array.isArray(file.alerts) ? file.alerts : [];
  if (rows.length === 0) return;

  // What is already here, so a second restore adds nothing. Keyed on (place,
  // target), the pair that identifies an alert to a user, regardless of the
  // id the server happened to mint.
  //
  // The dedupe needs two normalisations:
  //   - The store exposes decrypted alerts as `placeId`/`targetUserId`.
  //     Reading `place_id`/`target_user_id` off them would key every existing
  //     alert as "undefined|", matching nothing, so a second restore would
  //     duplicate every alert, and a duplicated alert fires twice.
  //   - A circle-wide alert is `target_user_id: null` in the file and the
  //     decrypted sentinel "all" in the store, so both sides collapse to "all".
  await placeAlertsStore.fetchAlerts().catch(() => {});
  const alertKey = (placeId: string, target: string | null | undefined) =>
    `${placeId}|${target ?? CIRCLE_WIDE_TARGET}`;
  const existing = new Set(
    (placeAlertsStore.alerts() ?? []).map((a) => alertKey(a.placeId, a.targetUserId)),
  );

  const live = new Map((placesStore.places() ?? []).map((p: any) => [idKey(p.id), p]));
  // The places the file holds as this account's own: an alert on one of them
  // goes only on our own place (the one restored under a fresh id when
  // another account held its id), never on someone else's that carries it.
  const filePlaces = new Set((Array.isArray(file.places) ? file.places : [])
    .flatMap((p) => (typeof p?.id === 'string' ? [idKey(p.id)] : [])));

  for (const a of rows) {
    if (!a || typeof a.place_id !== 'string') { summary.alertsSkipped++; continue; }
    const remapped = summary.placeIdRemap[a.place_id];
    const placeId = remapped ?? a.place_id;
    const place = live.get(idKey(placeId));
    // An alert whose place is gone would be invisible and unfirable.
    if (!place) { summary.alertsSkipped++; continue; }
    if (!remapped && filePlaces.has(idKey(a.place_id)) && place.wrapViaCircle) { summary.alertsSkipped++; continue; }
    if (existing.has(alertKey(placeId, a.target_user_id))) { summary.alertsSkipped++; continue; }

    try {
      const created = await placeAlertsStore.createAlert({
        placeId,
        circleId: a.circle_id ?? undefined,
        targetUserId: a.target_user_id ?? null,
        alertOnArrival: a.alert_on_arrival !== false,
        alertOnDeparture: a.alert_on_departure !== false,
        notifyPush: a.notify_push !== false,
        notifyEmail: a.notify_email === true,
        isRecurring: a.is_recurring !== false,
      } as any);
      if (created) {
        summary.alertsRestored++;
        existing.add(alertKey(placeId, a.target_user_id));
      } else {
        summary.alertsSkipped++;
      }
    } catch {
      summary.alertsSkipped++;
    }
  }
}
