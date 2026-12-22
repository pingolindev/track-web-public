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
 * Check-Ins Store: manages safety check-ins
 *
 * Quick safety updates to a circle. The location, message and time are
 * end-to-end encrypted. The server sees who sent it, to which circle,
 * its type and the day.
 */

import { createSignal, createRoot } from 'solid-js';
import { hasCircleKey, encryptDataV2, encryptLocationV2, decryptDataV2, deriveUserPseudonym, SELF_CIRCLE_ID } from '../lib/crypto';
import { parseDecryptedTimestamp, encodeTimestampForWire } from '../lib/decryptedTimestamp';
import { apiGet, apiPost, isApiSuccess, formatApiError } from '../lib/apiClient';
import { awaitCircleKey, notOpenHere } from '../lib/circleKeyHeal';
import { privacyStore } from './privacy';
import { privacyZonesStore } from './privacyZones';
import { sameId } from '../lib/canonicalId';
import { foldNewestPage, type NewestReadState } from '../lib/selfCheckInCountdown';
import { errorLine } from '../lib/errorLine';

// Snap-to-grid coarsening for "approximate" (bubble) sharing. Ported byte-for-byte
// from track-android LocationRepository.coarsenLocation so a web check-in to an
// approximate circle is coarsened identically to the mobile clients: a fixed grid
// (not per-send jitter) means a stationary sender always reports the same point, so
// a viewer/server cannot average many updates back to the truth. radiusMeters <= 0
// is the identity (no coarsening).
function coarsenLocation(lat: number, lng: number, radiusMeters: number): { lat: number; lng: number } {
  if (radiusMeters <= 0) return { lat, lng };
  const cellLatDeg = radiusMeters / 111320.0;
  const snappedLat = Math.round(lat / cellLatDeg) * cellLatDeg;
  const metersPerDegLng = 111320.0 * Math.cos((lat * Math.PI) / 180);
  let snappedLng = lng;
  // Near-pole guard: a degree of longitude collapses, leave it unchanged.
  if (Math.abs(metersPerDegLng) >= 1.0) {
    const cellLngDeg = radiusMeters / metersPerDegLng;
    snappedLng = Math.round(lng / cellLngDeg) * cellLngDeg;
  }
  return { lat: snappedLat, lng: snappedLng };
}

// Types
export interface EncryptedBlob {
  nonce: string;
  ciphertext: string;
}

/** The server's four (track-backend routes/check_ins.rs VALID_CHECK_IN_TYPES). */
export type CheckInType = 'safe_arrival' | 'arrived' | 'general' | 'emergency_ok';

export interface CheckIn {
  id: string;
  circleId: string | null;
  placeId: string | null;
  checkInType: CheckInType;
  // Decrypted fields
  location: { lat: number; lng: number } | null;
  message: string | null;
  userId: string | null;
  deviceId: string | null;
  timestamp: Date | null;
  dayBucket: number;
}

interface CheckInApiResponse {
  id: string;
  circle_id: string | null;
  place_id: string | null;
  encrypted_location: EncryptedBlob | null;
  encrypted_message: EncryptedBlob | null;
  check_in_type: string;
  encrypted_user_id: EncryptedBlob;
  encrypted_device_id: EncryptedBlob;
  day_bucket: number;
  encrypted_timestamp: EncryptedBlob;
}

interface CreateCheckInRequest {
  device_id: string;
  circle_id?: string;
  check_in_type: string;
  encrypted_message?: EncryptedBlob;
  encrypted_location?: EncryptedBlob;
  place_id?: string;
  encrypted_user_id: EncryptedBlob;
  encrypted_device_id: EncryptedBlob;
  day_bucket: number;
  encrypted_timestamp: EncryptedBlob;
  /**
   * Keyed hash of (circle key, user id): the only handle the server has for
   * "whose check-in is this", since everything else on the row is ciphertext.
   *
   * Required, not optional: `CreateCheckInRequest` on the server declares it as
   * a bare `String` with no `serde(default)`, so a check-in without it is
   * rejected with `422 missing field user_pseudonym`.
   *
   * It is derived from the key the rest of this request is encrypted under (the
   * per-circle key for a circle check-in, the self key for a personal one),
   * matching track-android's `cryptoManager.deriveUserPseudonym(circleId,
   * userId)`. One from the wrong key fails the server's ownership check with a
   * 403.
   */
  user_pseudonym: string;
}

// Check-in type labels. "Checking In" is a plain check-in, `general`, as iOS
// sends it, not `emergency_ok`: that is the answer to someone asking whether
// you are OK, which a circle reads as "…confirmed they are OK." No web screen
// offers these today.
export const CHECK_IN_TYPES: Array<{ id: CheckInType; label: string; emoji: string }> = [
  { id: 'safe_arrival', label: 'Safe Arrival', emoji: '✅' },
  { id: 'arrived', label: 'Arrived', emoji: '🏠' },
  { id: 'general', label: 'Checking In', emoji: '👋' },
];

function createCheckInsStore() {
  // State
  const [myCheckIns, setMyCheckIns] = createSignal<CheckIn[]>([]);
  const [circleCheckIns, setCircleCheckIns] = createSignal<CheckIn[]>([]);
  const [isLoading, setIsLoading] = createSignal(false);
  const [isSending, setIsSending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  /**
   * Decrypt a check-in response
   */
  const decryptCheckIn = (response: CheckInApiResponse): CheckIn => {
    // Determine which key to use
    const keyId = response.circle_id || SELF_CIRCLE_ID;
    const canDecrypt = hasCircleKey(keyId);

    let location: { lat: number; lng: number } | null = null;
    let message: string | null = null;
    let userId: string | null = null;
    let deviceId: string | null = null;
    let timestamp: Date | null = null;

    if (canDecrypt) {
      try {
        // Decrypt location if present
        if (response.encrypted_location) {
          const locationJson = decryptDataV2(keyId, response.encrypted_location, 'location');
          const loc = JSON.parse(locationJson);
          location = {
            lat: loc.lat ?? loc.latitude,
            lng: loc.lng ?? loc.longitude,
          };
        }
      } catch (err) {
        console.error('[CheckInsStore] Failed to decrypt location:', errorLine(err));
      }

      try {
        // Decrypt message if present
        if (response.encrypted_message) {
          message = decryptDataV2(keyId, response.encrypted_message, 'message');
        }
      } catch (err) {
        console.error('[CheckInsStore] Failed to decrypt message:', errorLine(err));
      }

      try {
        // Decrypt user ID
        userId = decryptDataV2(keyId, response.encrypted_user_id, 'user_id');
      } catch (err) {
        console.error('[CheckInsStore] Failed to decrypt user ID:', errorLine(err));
      }

      try {
        // Decrypt device ID
        deviceId = decryptDataV2(keyId, response.encrypted_device_id, 'device_id');
      } catch (err) {
        console.error('[CheckInsStore] Failed to decrypt device ID:', errorLine(err));
      }

      try {
        // Decrypt timestamp.
        //
        // Accepts both forms: phone-written check-ins carry epoch millis as a
        // decimal string, which `new Date(str)` reads as Invalid Date, while
        // this app's own older rows carry ISO-8601. Both are sitting in real
        // users' data: see parseDecryptedTimestamp.
        const timestampStr = decryptDataV2(keyId, response.encrypted_timestamp, 'timestamp');
        timestamp = parseDecryptedTimestamp(timestampStr);
      } catch (err) {
        console.error('[CheckInsStore] Failed to decrypt timestamp:', errorLine(err));
      }
    }

    return {
      id: response.id,
      circleId: response.circle_id,
      placeId: response.place_id,
      checkInType: response.check_in_type as CheckInType,
      location,
      message,
      userId,
      deviceId,
      timestamp,
      dayBucket: response.day_bucket,
    };
  };

  /**
   * Create a new check-in
   */
  const createCheckIn = async (params: {
    circleId?: string;
    deviceId: string;
    userId: string;
    checkInType: CheckInType;
    message?: string;
    location?: { lat: number; lng: number };
    placeId?: string;
  }): Promise<CheckIn | null> => {
    // Determine which key to use
    const keyId = params.circleId || SELF_CIRCLE_ID;

    if (!(await awaitCircleKey(keyId))) {
      setError(notOpenHere(keyId));
      return null;
    }

    setIsSending(true);
    setError(null);

    try {
      const now = new Date();
      const dayBucket = Math.floor(now.getTime() / (24 * 60 * 60 * 1000));

      // Encrypt message if provided
      let encryptedMessage: EncryptedBlob | undefined;
      if (params.message) {
        encryptedMessage = encryptDataV2(keyId, params.message, 'message');
      }

      // Honor the circle's privacy posture at this check-in choke point (parity with
      // the Android and iOS clients' check-in location encryption): a paused /
      // realtime-off circle gets no fix (the check-in still sends, just without
      // coordinates), and an "approximate" circle is coarsened to its bubble before
      // encryption so an exact point never reaches an approximate circle's viewers.
      // Self (personal) check-ins have no server privacy row → always exact.
      let fix: { lat: number; lng: number } | undefined = params.location;
      let fixAccuracy: number | null = null;
      // Privacy zones: a position in one of the account's zones goes to a circle as
      // the zone's center, with the zone's size as its accuracy, as both phones send
      // it; the circle's bubble then applies on top. Zones not known in this tab
      // give no position, as an unreadable posture does. A personal check-in is the
      // person's own and stays exact.
      if (fix && params.circleId && !sameId(params.circleId, SELF_CIRCLE_ID)) {
        const zoned = await privacyZonesStore.pointForCircle(fix.lat, fix.lng);
        fix = zoned ? { lat: zoned.lat, lng: zoned.lng } : undefined;
        fixAccuracy = zoned?.accuracyM ?? null;
      }
      if (fix && params.circleId) {
        // The circle's posture, read now. One that can't be read gives no fix, as a
        // paused circle does: the defaults (exact, sharing) would send an exact
        // point to a circle that may be approximate or paused, and the server drops
        // positions only while paused.
        const posture = await privacyStore.fetchSettings(params.circleId);
        if (!posture || privacyStore.isPaused(params.circleId) || posture.sharingMode === 'paused' || !posture.shareRealtime) {
          fix = undefined;
        } else if (posture.sharingMode === 'approximate' || posture.bubbleEnabled) {
          // Miles → metres. The server column is `approximate_radius_miles` and
          // enable_bubble validates 1-25 of them.
          const radiusMeters = Math.min(Math.max(posture.approximateRadiusMiles, 1), 25) * 1609.344;
          fix = coarsenLocation(fix.lat, fix.lng, radiusMeters);
        }
      }

      // Encrypt location if provided, in the SDK's packed plaintext format
      // (lib/locationCodec.ts): the same bytes a phone writes, so a phone
      // reading a web check-in and a browser reading a phone check-in see the
      // identical document.
      //
      // `timestamp` is a number here, not a string and not ISO-8601: the SDK's
      // `Location.timestamp` is an `i64` of epoch millis (mobile-sdk types.rs), so
      // that is what both phones put in this envelope. A phone deserialising an
      // ISO string here would fail with a type error.
      //
      // The optional fields are named as the SDK names them (battery_level,
      // is_charging). The packed form carries no names, so a naming mismatch
      // can't be read as an absent field.
      let encryptedLocation: EncryptedBlob | undefined;
      if (fix) {
        encryptedLocation = encryptLocationV2(keyId, {
          latitude: fix.lat,
          longitude: fix.lng,
          altitude: null,
          speed: null,
          heading: null,
          accuracy: fixAccuracy,
          timestamp: now.getTime(),
          battery_level: null,
          is_charging: false,
        }, 'location');
      }

      // Encrypt user ID
      const encryptedUserId = encryptDataV2(keyId, params.userId, 'user_id');

      // Encrypt device ID
      const encryptedDeviceId = encryptDataV2(keyId, params.deviceId, 'device_id');

      // Encrypt timestamp.
      //
      // Epoch millis as a decimal string, the format both phones write
      // (CheckInRepository.kt, CheckInManager.swift) and the one SOS uses: a
      // reader expecting it misreads ISO-8601. Readers here accept both, so the
      // ISO rows older versions of this app wrote stay readable.
      const encryptedTimestamp = encryptDataV2(keyId, encodeTimestampForWire(now), 'timestamp');

      // Server-side filtering handle, derived from the same key the payload above
      // is sealed under. `awaitCircleKey(keyId)` above guarantees we hold it, so
      // a null here means the key vanished between the two calls: refuse rather
      // than send a request the server will reject anyway.
      const userPseudonym = deriveUserPseudonym(keyId, params.userId);
      if (!userPseudonym) {
        setError(notOpenHere(keyId));
        return null;
      }

      const request: CreateCheckInRequest = {
        device_id: params.deviceId,
        circle_id: params.circleId,
        check_in_type: params.checkInType,
        encrypted_message: encryptedMessage,
        encrypted_location: encryptedLocation,
        place_id: params.placeId,
        encrypted_user_id: encryptedUserId,
        encrypted_device_id: encryptedDeviceId,
        day_bucket: dayBucket,
        encrypted_timestamp: encryptedTimestamp,
        user_pseudonym: userPseudonym,
      };

      const response = await apiPost<CheckInApiResponse>('/api/v1/check-ins', request);

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      const checkIn = decryptCheckIn(response.data);

      // Add to my check-ins
      setMyCheckIns(prev => [checkIn, ...prev]);

      // Also add to circle check-ins if applicable
      if (params.circleId) {
        setCircleCheckIns(prev => [checkIn, ...prev.filter(c => c.id !== checkIn.id)]);
      }

      return checkIn;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[CheckInsStore] createCheckIn error:', errorLine(err));
      return null;
    } finally {
      setIsSending(false);
    }
  };

  /**
   * Fetch the user's own (personal) check-ins.
   *
   * `user_pseudonym` is not optional in practice. `GET /api/v1/check-ins`
   * answers `200 []` when the parameter is missing rather than erroring, so a
   * feed that doesn't send it looks empty rather than broken.
   *
   * The domain here is the self key, not a circle key: the server authorizes
   * the queried pseudonym against `user_self_keys`, so a per-circle pseudonym
   * would come back 403. Circle check-ins are read through
   * `fetchCircleCheckIns`, which is authorized by membership instead.
   */
  const fetchMyCheckIns = async (limit: number = 50, userId?: string | null): Promise<CheckIn[]> => {
    if (!userId) {
      // Without an id there is no pseudonym to derive, and a request without one
      // returns an empty list. Say so instead of rendering "no check-ins".
      setError("Your check-ins can't be loaded until you're signed in here.");
      return [];
    }

    setIsLoading(true);
    setError(null);

    try {
      if (!(await awaitCircleKey(SELF_CIRCLE_ID))) {
        throw new Error("Your check-ins can't be opened in this browser yet. They appear as soon as they can.");
      }
      const pseudonym = deriveUserPseudonym(SELF_CIRCLE_ID, userId);
      if (!pseudonym) {
        throw new Error("Your check-ins can't be opened in this browser yet. They appear as soon as they can.");
      }

      const response = await apiGet<CheckInApiResponse[]>(
        `/api/v1/check-ins?limit=${limit}&user_pseudonym=${encodeURIComponent(pseudonym)}`
      );

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      const checkIns = response.data.map(decryptCheckIn);
      setMyCheckIns(checkIns);
      return checkIns;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[CheckInsStore] fetchMyCheckIns error:', errorLine(err));
      return [];
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * `userId`'s newest check-in in `circleId` that the server has, back to
   * `notBefore`, for the countdown on a check-in rule about yourself
   * (lib/selfCheckInCountdown.ts). `newest` null: none since `notBefore`.
   *
   * `ok: false` when a page failed, a row in range didn't open (it may be
   * theirs, and the countdown would then be too early), or five pages ran out
   * before an answer: the caller shows nothing rather than a wrong time.
   * Leaves the store's lists, loading flag and error alone.
   */
  const readNewestCheckInOf = async (
    circleId: string,
    userId: string,
    notBefore: Date,
    now: Date = new Date(),
  ): Promise<{ ok: true; newest: Date | null } | { ok: false }> => {
    const PAGE = 100;
    let state: NewestReadState = { newest: null, newestDay: null, failed: false };
    let cursor: { day: number; id: string } | null = null;
    for (let page = 0; page < 5; page++) {
      const qs = new URLSearchParams({ limit: String(PAGE) });
      if (cursor) {
        qs.set('cursor_day_bucket', String(cursor.day));
        qs.set('cursor_id', cursor.id);
      }
      let rows: CheckInApiResponse[];
      try {
        const res = await apiGet<CheckInApiResponse[]>(`/api/v1/circles/${circleId}/check-ins?${qs.toString()}`);
        if (!isApiSuccess(res) || !Array.isArray(res.data)) return { ok: false };
        rows = res.data;
      } catch {
        return { ok: false };
      }
      const opened = rows.map((row) => {
        const c = decryptCheckIn(row);
        return { dayBucket: row.day_bucket, userId: c.userId, timestamp: c.timestamp };
      });
      const folded = foldNewestPage(state, opened, (id) => sameId(id, userId), notBefore, now, PAGE);
      state = folded.state;
      if (state.failed) return { ok: false };
      if (!folded.more) {
        const newest = state.newest && state.newest.getTime() >= notBefore.getTime() ? state.newest : null;
        return { ok: true, newest };
      }
      const last = rows[rows.length - 1];
      cursor = { day: last.day_bucket, id: last.id };
    }
    return { ok: false };
  };

  /**
   * A circle's check-ins since `since`, newest first, for the alert history
   * (lib/checkInHistory.ts): cursor pages of 100, until a short page, a page
   * that reaches before `since`'s day, or `maxPages`. A row that doesn't open
   * is left out: the history shows what this browser can read and judges
   * nothing. `ok: false` when a page fails. Leaves the store's lists alone.
   */
  const readCircleCheckInsSince = async (
    circleId: string,
    since: Date,
    maxPages = 5,
  ): Promise<{ ok: true; rows: CheckIn[] } | { ok: false }> => {
    const PAGE = 100;
    const floorDay = Math.floor(since.getTime() / 86_400_000);
    const out: CheckIn[] = [];
    let cursor: { day: number; id: string } | null = null;
    for (let page = 0; page < maxPages; page++) {
      const qs = new URLSearchParams({ limit: String(PAGE) });
      if (cursor) {
        qs.set('cursor_day_bucket', String(cursor.day));
        qs.set('cursor_id', cursor.id);
      }
      let rows: CheckInApiResponse[];
      try {
        const res = await apiGet<CheckInApiResponse[]>(`/api/v1/circles/${circleId}/check-ins?${qs.toString()}`);
        if (!isApiSuccess(res) || !Array.isArray(res.data)) return { ok: false };
        rows = res.data;
      } catch {
        return { ok: false };
      }
      for (const row of rows) {
        if (row.day_bucket < floorDay) continue;
        const opened = decryptCheckIn(row);
        if (opened.userId && opened.timestamp) out.push(opened);
      }
      if (rows.length < PAGE || Math.min(...rows.map((r) => r.day_bucket)) < floorDay) break;
      const last = rows[rows.length - 1];
      cursor = { day: last.day_bucket, id: last.id };
    }
    return { ok: true, rows: out };
  };

  /**
   * Fetch check-ins for a specific circle
   */
  const fetchCircleCheckIns = async (circleId: string, limit: number = 50): Promise<CheckIn[]> => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await apiGet<CheckInApiResponse[]>(
        `/api/v1/circles/${circleId}/check-ins?limit=${limit}`
      );

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      const checkIns = response.data.map(decryptCheckIn);
      setCircleCheckIns(checkIns);
      return checkIns;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[CheckInsStore] fetchCircleCheckIns error:', errorLine(err));
      return [];
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Get check-in type emoji
   *
   * There is no `getCheckInTypeLabel` beside it. One that fell back to the raw
   * wire value (`typeInfo?.label || type`) over CHECK_IN_TYPES, which leaves
   * out `emergency_ok`, would show that literal string to the user.
   *
   * The web has no check-in UI: a check-in requires the current GPS location,
   * so it is made on a phone. Nothing here renders a type; this lookup and the
   * store around it are kept for when a screen does.
   *
   * Such a screen labels with `t(`checkIns.type_${type}`)` and puts
   * `'checkIns.type_'` back in translationKeys.test.ts's DYNAMIC_KEY_DOMAINS,
   * reading the domain from routes/check_ins.rs's VALID_CHECK_IN_TYPES rather
   * than from this file's CHECK_IN_TYPES: that list is the picker's choices,
   * not every type the server sends. The test fails on an undeclared prefix.
   */
  const getCheckInTypeEmoji = (type: CheckInType): string => {
    const typeInfo = CHECK_IN_TYPES.find(t => t.id === type);
    return typeInfo?.emoji || '📍';
  };

  /**
   * Clear all check-ins from state
   */
  const clearCheckIns = () => {
    setMyCheckIns([]);
    setCircleCheckIns([]);
    setError(null);
  };

  return {
    // State (read-only)
    myCheckIns,
    circleCheckIns,
    isLoading,
    isSending,
    error,

    // Actions
    createCheckIn,
    fetchMyCheckIns,
    fetchCircleCheckIns,
    readNewestCheckInOf,
    readCircleCheckInsSince,
    getCheckInTypeEmoji,
    clearCheckIns,

    // Constants
    CHECK_IN_TYPES,
  };
}

// Export singleton store
export const checkInsStore = createRoot(createCheckInsStore);
