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
 * Place alerts store: manages geofence alerts for places
 *
 * Place alerts notify users when members arrive at or depart from saved places.
 * The server is told whom an alert is about, to route it; a copy of the id is
 * encrypted too.
 */

import { createSignal, createRoot } from 'solid-js';
import {
  hasCircleKeyInUse,
  hasCircleKey,
  encryptDataV2,
  decryptDataV2,
  encryptWithPlaceKeyV2,
  decryptWithPlaceKeyV2,
  computeEventTypeHash,
  SELF_CIRCLE_ID,
} from '../lib/crypto';
import { apiGet, apiPost, apiPut, apiDelete, isApiSuccess, formatApiError } from '../lib/apiClient';
import { awaitCircleKey, notOpenHere } from '../lib/circleKeyHeal';
import { limitFromResponse, type LimitInfo } from '../lib/limits';
import { lines } from '../lib/pending/lines';
import { refusal } from '../lib/pending/live';
import type { LiveResult, PendingChange, RunContext } from '../lib/pending/model';
import { circlesStore } from './circles';
import { KEPT, catchUpDelays, circleLabel, keepInstead, pendingChangesStore, registerPendingKind, tooManyText } from './pendingChanges';
import { findPlaceRow, placesStore } from './places';
import { errorLine } from '../lib/errorLine';

// Types
export interface EncryptedBlob {
  nonce: string;
  ciphertext: string;
}

export interface PlaceAlert {
  id: string;
  placeId: string;
  userId: string;
  /**
   * The alert's routing circle (alert_subscriptions.circle_id). A real circle UUID for
   * a circle place or a personal place shared into a circle; nil UUID (00000000-…, ===
   * SELF_CIRCLE_ID) or null for a personal/self-routed alert. The match hashes must be
   * derived under this circle's key: see refreshStaleAlertHashes.
   */
  circleId: string | null;
  // Decrypted fields
  targetUserId: string | null;
  alertOnArrival: boolean;
  alertOnDeparture: boolean;
  activeDays: string[] | null;
  activeStartTime: string | null;
  activeEndTime: string | null;
  isOvernight: boolean;
  notifyPush: boolean;
  notifyEmail: boolean;
  notifySms: boolean;
  isRecurring: boolean;
  isActive: boolean;
  expiresAt: string | null;
  dayBucket: number;
  /**
   * The target has withdrawn `allow_alerts_on_me` in this alert's consent
   * circle, so the alert is dormant: configured and preserved, but neither
   * routed by the server nor raised by this device. Optional so an older
   * backend that omits it reads as "not suppressed", which is the permissive
   * default every consent gate in this system uses.
   */
  suppressedByTarget?: boolean;
}

export interface PlaceAlertEvent {
  id: string;
  placeAlertId: string;
  // Decrypted fields
  targetUserId: string | null;
  deviceId: string | null;
  eventType: 'arrival' | 'departure' | null;
  timestamp: Date | null;
  dayBucket: number;
}

interface PlaceAlertApiResponse {
  id: string;
  place_id: string;
  user_id: string;
  // The alert's routing circle. A real circle UUID, or the nil UUID (00000000-…,
  // === SELF_CIRCLE_ID) for a personal/self-routed alert. Optional so an older
  // backend that omits it is tolerated (mirrors needs_hash_update).
  circle_id?: string | null;
  encrypted_target_user_id: EncryptedBlob;
  alert_on_arrival: boolean;
  alert_on_departure: boolean;
  active_days: string[] | null;
  active_start_time: string | null;
  active_end_time: string | null;
  is_overnight: boolean;
  notify_push: boolean;
  notify_email: boolean;
  notify_sms: boolean;
  is_recurring: boolean;
  is_active: boolean;
  expires_at: string | null;
  day_bucket: number;
  /** Computed server-side; absent on an older backend. */
  suppressed_by_target?: boolean;
  // TRUE after a circle key rotation: the match hashes are derived from the
  // old key. Optional so an older backend that omits it is fine.
  needs_hash_update?: boolean;
  arrival_hash?: string | null;
  departure_hash?: string | null;
}

interface PlaceAlertEventApiResponse {
  id: string;
  place_alert_id: string;
  encrypted_target_user_id: EncryptedBlob;
  encrypted_device_id: EncryptedBlob;
  event_type_hash: string;
  encrypted_event_type: EncryptedBlob;
  day_bucket: number;
  encrypted_timestamp: EncryptedBlob;
}

interface CreatePlaceAlertRequest {
  place_id: string;
  // The circle to route this alert through. The backend stores it as the alert's
  // routing circle_id and falls back to the place's own circle when omitted. Sent so an
  // alert on a personal place shared to a circle gets a non-NULL, rotation-tracked home
  // (a NULL home is never re-flagged on a key rotation, and the alert silently dies).
  circle_id?: string;
  /** A change kept while behind: a resend is answered with the first row. */
  client_request_id?: string;
  target_user_id: string | null;
  encrypted_target_user_id: EncryptedBlob;
  alert_on_arrival: boolean;
  alert_on_departure: boolean;
  active_days?: string[];
  active_start_time?: string;
  active_end_time?: string;
  notify_push: boolean;
  notify_email: boolean;
  notify_sms: boolean;
  is_recurring: boolean;
  expires_at?: string;
  day_bucket: number;
  // BLAKE3(circle_key, "arrival"|"departure"): a server-side privacy-preserving
  // match hash. NULL = that direction withheld.
  arrival_hash?: string | null;
  departure_hash?: string | null;
  // BLAKE3(circle_key, "enter"|"exit"), co-sent with arrival/departure. The
  // mover hashes boundary crossings over "enter"/"exit" (never "arrival"/
  // "departure"), so the worker only ever matches these; an alert stored with
  // just arrival/departure never fires. NULL = that direction withheld.
  enter_type_hash?: string | null;
  exit_type_hash?: string | null;
}

interface UpdatePlaceAlertRequest {
  alert_on_arrival: boolean;
  alert_on_departure: boolean;
  active_days?: string[] | null;
  active_start_time?: string | null;
  active_end_time?: string | null;
  notify_push: boolean;
  notify_email: boolean;
  notify_sms: boolean;
  is_recurring: boolean;
  is_active: boolean;
  expires_at?: string | null;
  arrival_hash?: string | null;
  departure_hash?: string | null;
  // Co-sent with arrival/departure: see CreatePlaceAlertRequest.
  enter_type_hash?: string | null;
  exit_type_hash?: string | null;
}

// Days of week
export const DAYS_OF_WEEK = [
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'
] as const;

function createPlaceAlertsStore() {
  // State
  const [alerts, setAlerts] = createSignal<PlaceAlert[]>([]);
  const [events, setEvents] = createSignal<PlaceAlertEvent[]>([]);
  const [isLoading, setIsLoading] = createSignal(false);
  const [isSaving, setIsSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Structured subscription-gate info (402 with error_code/quota) from the most
  // recent gated action; set alongside `error`, consumed by LimitPrompt.
  const [limitError, setLimitError] = createSignal<LimitInfo | null>(null);
  /** The server's answer to the last refused create, for saveAlertsForPlace to say why. */
  const [lastCreateRefusal, setLastCreateRefusal] = createSignal<CreateRefusal | null>(null);
  /** Who the last refused save couldn't watch, and why (for the place dialog's words). */
  const [saveRefusal, setSaveRefusal] = createSignal<SaveRefusal | null>(null);
  /**
   * The last save's removal the server refused: alerts being turned off ('off'),
   * or the old alerts a replace was replacing ('replaced'). null: none.
   */
  const [removalFailed, setRemovalFailed] = createSignal<'off' | 'replaced' | null>(null);

  /**
   * Get the encryption key ID for a place (circle key, or self for personal).
   * Used for the match hashes (computeEventTypeHash), which stay circle/self-keyed
   * cross-platform.
   */
  const getKeyIdForPlace = (placeId: string): string => {
    const place = placesStore.places().find(p => p.id === placeId);
    return place?.circleId || SELF_CIRCLE_ID;
  };

  /**
   * The per-place symmetric key when the place has one (Path B envelope place),
   * else null. Mirrors track-android PlaceRepository: alert target fields encrypt
   * with the place key when present so they decrypt for the owner and every circle
   * the place is shared with; otherwise a target-user field written on one
   * platform is unreadable on the other. Only cached for places the user owns (see
   * decryptPlace), so legacy/circle-keyed places return null and use the circle
   * key.
   */
  const getPlaceKeyForPlace = (placeId: string): string | null => {
    return placesStore.places().find(p => p.id === placeId)?.placeKey ?? null;
  };

  /**
   * The circle key id to derive an alert's server match hash from. Mirrors
   * track-android: PlaceRepository keys the hash by place.circleId, and the
   * mover computes its crossing hash as H(circleKey, event). The match hash
   * therefore must use a real circle key, never the self key: an envelope
   * place (circleId=null) keyed by it yields H(selfKey, event), which can
   * never match a mover's H(circleKey,event), and re-posting it clobbers a
   * good Android-written hash.
   *
   * Returns:
   *  - the place's own circle for a legacy circle-direct place;
   *  - the single sharing circle for an envelope place shared with exactly one
   *    circle (the crossing is evaluated under that circle's key);
   *  - null when no single circle is determinable (personal-only, or shared
   *    with several). Callers then withhold the hash (send null) so the backend
   *    COALESCE keeps any existing good hash instead of overwriting it with a
   *    wrong-key one. Withholding is better than posting a hash that can never
   *    match.
   */
  const getHashKeyIdForPlace = (placeId: string): string | null => {
    const place = placesStore.places().find(p => p.id === placeId);
    if (!place) return null;
    if (place.circleId && hasCircleKeyInUse(place.circleId)) return place.circleId;
    if (!place.circleId && place.sharedCircles?.length === 1 && hasCircleKeyInUse(place.sharedCircles[0])) {
      return place.sharedCircles[0];
    }
    return null;
  };

  /**
   * The circle whose key derives an alert's server match hash, and its routing
   * circle_id. Prefer an explicit circle (the one the user selected in the modal, or
   * the alert's own routing circle_id read back from the server) when it's a real
   * circle we hold a key for; otherwise fall back to the place-topology heuristic.
   *
   * Never returns the self circle: SELF_CIRCLE_ID is the nil UUID and
   * hasCircleKeyInUse(SELF_CIRCLE_ID) is always true, so a personal/self-routed circle_id
   * (nil) must be rejected here: keying the hash under the self key yields H(selfKey,
   * event), which no mover's H(circleKey,event) crossing can match (and re-posting it
   * clobbers a good circle-keyed hash). null => withhold the hash (backend COALESCE keeps
   * any existing).
   */
  const resolveAlertHashCircle = (placeId: string, explicitCircleId?: string | null): string | null => {
    // A circle place's alerts are routed and hashed by its own circle, whatever
    // else is asked: the server refuses any other home for them.
    if (ownCircleOf(placeId)) return getHashKeyIdForPlace(placeId);
    if (explicitCircleId && explicitCircleId !== SELF_CIRCLE_ID && hasCircleKeyInUse(explicitCircleId)) {
      return explicitCircleId;
    }
    return getHashKeyIdForPlace(placeId);
  };

  /** The circle a circle place belongs to; null for a personal place (or one not read). */
  const ownCircleOf = (placeId: string): string | null =>
    placesStore.places().find((p) => p.id === placeId)?.circleId ?? null;

  /**
   * The circle a new alert on this place is for (the one its match hashes and
   * routing will use), whether or not this browser holds that circle's key
   * now: the one asked for, else the place's own circle (an older circle
   * place), else the one circle a personal place is shared with. Null when
   * there is none.
   *
   * Its key is what a new alert waits for. Waiting for the personal key alone
   * for a personal place would let a browser behind the alert's circle send the
   * alert with no match hash and no circle (`resolveAlertHashCircle` finds no
   * key it holds): an alert that never fires.
   */
  const alertCircleFor = (placeId: string, explicitCircleId?: string | null): string | null => {
    const place = placesStore.places().find((p) => p.id === placeId);
    // A circle place's own circle first (see resolveAlertHashCircle).
    if (place?.circleId) return place.circleId;
    if (explicitCircleId && explicitCircleId !== SELF_CIRCLE_ID) return explicitCircleId;
    if (!place) return null;
    if (place.sharedCircles?.length === 1) return place.sharedCircles[0];
    // Not shared yet, but its one share is kept to go out once this browser
    // catches up: the alert is for that circle, and runs after it.
    const keptShares = pendingChangesStore.changes().filter((c) => c.kind === 'sharePlace' && c.inputs.placeId === placeId);
    if ((place.sharedCircles?.length ?? 0) === 0 && keptShares.length === 1) return keptShares[0].circleId;
    return null;
  };

  /**
   * The gate a new alert passes: the alert's circle, then the key its target
   * is sealed with when the place has no key of its own. Behind the alert's
   * circle it is kept instead (`KEPT`), to go out once this browser catches
   * up; 'refused' when it can't be (the reason is in `error()`).
   */
  const alertGate = async (
    placeId: string,
    alertCircle: string | null,
    keep: () => Parameters<typeof keepInstead>[0],
    run?: RunContext,
    opts?: CreateOptions,
  ): Promise<'go' | typeof KEPT | 'refused'> => {
    if (alertCircle && !(await awaitCircleKey(alertCircle, run || opts?.noKeep ? [] : catchUpDelays()))) {
      if (run) {
        run.result = { status: 'behind' };
        return 'refused';
      }
      if (opts?.noKeep) {
        setError(notOpenHere(alertCircle));
        return 'refused';
      }
      const kept = await keepInstead(keep());
      if (kept && 'kept' in kept) {
        opts?.keptIds?.push(kept.kept.id);
        return KEPT;
      }
      setError(kept ? tooManyText(alertCircle) : notOpenHere(alertCircle));
      return 'refused';
    }
    const keyId = getKeyIdForPlace(placeId);
    if (!getPlaceKeyForPlace(placeId) && !(await awaitCircleKey(keyId))) {
      if (run) run.result = { status: 'behind' };
      else setError(notOpenHere(keyId));
      return 'refused';
    }
    return 'go';
  };

  /**
   * Decrypt an alert/event field, preferring the per-place key (Path B) and
   * falling back to the circle/self key (legacy circle-keyed places, or fields
   * written before per-place keys existed). Mirrors Android's read path.
   */
  const decryptAlertField = (placeId: string, blob: EncryptedBlob, label: string): string | null => {
    const placeKey = getPlaceKeyForPlace(placeId);
    if (placeKey) {
      try {
        return decryptWithPlaceKeyV2(placeKey, blob, label);
      } catch {
        // fall through to the circle/self key
      }
    }
    const keyId = getKeyIdForPlace(placeId);
    if (hasCircleKey(keyId)) {
      try {
        return decryptDataV2(keyId, blob, label);
      } catch {
        // fall through to the sharing circles below
      }
    }
    // Event-history fields (device_id / event_type / timestamp) on a boundary
    // crossing are written by the mover under the circle key, so for an
    // envelope place (self/place-keyed by the owner) shared with a circle, the
    // self/place key can't read them. Try each circle the place is shared with.
    // Display-only, so failures are soft.
    const sharedCircles = placesStore.places().find(p => p.id === placeId)?.sharedCircles ?? [];
    for (const circleId of sharedCircles) {
      if (!hasCircleKey(circleId)) continue;
      try {
        return decryptDataV2(circleId, blob, label);
      } catch {
        // try the next sharing circle
      }
    }
    return null;
  };

  /**
   * Decrypt a place alert response
   */
  const decryptAlert = (response: PlaceAlertApiResponse): PlaceAlert => {
    // Path B: prefer the per-place key, fall back to the circle/self key.
    const targetUserId = decryptAlertField(
      response.place_id,
      response.encrypted_target_user_id,
      'target_user_id',
    );

    return {
      id: response.id,
      placeId: response.place_id,
      userId: response.user_id,
      circleId: response.circle_id ?? null,
      targetUserId,
      alertOnArrival: response.alert_on_arrival,
      alertOnDeparture: response.alert_on_departure,
      activeDays: response.active_days,
      activeStartTime: response.active_start_time,
      activeEndTime: response.active_end_time,
      isOvernight: response.is_overnight,
      notifyPush: response.notify_push,
      notifyEmail: response.notify_email,
      notifySms: response.notify_sms,
      isRecurring: response.is_recurring,
      isActive: response.is_active,
      expiresAt: response.expires_at,
      dayBucket: response.day_bucket,
      suppressedByTarget: response.suppressed_by_target === true,
    };
  };

  /**
   * Decrypt a place alert event response
   */
  const decryptEvent = (response: PlaceAlertEventApiResponse, placeId: string): PlaceAlertEvent => {
    // Path B: each field prefers the per-place key, falls back to the circle/self key.
    const targetUserId = decryptAlertField(placeId, response.encrypted_target_user_id, 'target_user_id');
    const deviceId = decryptAlertField(placeId, response.encrypted_device_id, 'device_id');
    const eventTypeStr = decryptAlertField(placeId, response.encrypted_event_type, 'event_type');
    const eventType = (eventTypeStr as 'arrival' | 'departure' | null) ?? null;
    const timestampStr = decryptAlertField(placeId, response.encrypted_timestamp, 'timestamp');
    const timestamp = timestampStr !== null ? new Date(timestampStr) : null;

    return {
      id: response.id,
      placeAlertId: response.place_alert_id,
      targetUserId,
      deviceId,
      eventType,
      timestamp,
      dayBucket: response.day_bucket,
    };
  };

  /**
   * Fetch all place alerts for the current user
   */
  /**
   * Circle-key-rotation recovery: any alert the server flagged needs_hash_update
   * has match hashes derived from the old circle key and won't fire until the
   * client re-derives them with the current key. Best-effort; a failure just
   * leaves the flag set for the next load.
   */
  const refreshStaleAlertHashes = async (raw: PlaceAlertApiResponse[]): Promise<void> => {
    for (const a of raw) {
      if (!a.needs_hash_update) continue;
      // Key the refreshed hash by the alert's own routing circle_id when the server
      // provides a real one: that's the circle the crossing is evaluated under, and
      // it's authoritative even for a personal place shared to several circles (where
      // the place-topology heuristic can't pick a single circle). Fall back to the
      // heuristic when circle_id is absent/nil. resolveAlertHashCircle rejects the nil
      // UUID (SELF_CIRCLE_ID), so no hash is posted under the self key: it would clear
      // the stale flag and leave the alert dead.
      const hashKeyId = resolveAlertHashCircle(a.place_id, a.circle_id);
      if (!hashKeyId) continue;
      const arrival_hash = a.alert_on_arrival ? computeEventTypeHash(hashKeyId, 'arrival') : null;
      const departure_hash = a.alert_on_departure ? computeEventTypeHash(hashKeyId, 'departure') : null;
      // Co-refresh the enter/exit hashes the worker actually matches crossings
      // against: a rotation staled these too, and without them the alert stays
      // dead even after arrival/departure are refreshed.
      const enter_type_hash = a.alert_on_arrival ? computeEventTypeHash(hashKeyId, 'enter') : null;
      const exit_type_hash = a.alert_on_departure ? computeEventTypeHash(hashKeyId, 'exit') : null;
      if (!arrival_hash && !departure_hash) continue;
      try {
        await apiPost(`/api/v1/place-alerts/${a.id}/refresh-hashes`, { arrival_hash, departure_hash, enter_type_hash, exit_type_hash });
      } catch { /* retried on next load */ }
    }
  };

  /**
   * Every alert as the server lists it now, every page (a page holds at most
   * 100), or null when any page can't be read: a runner's re-check judges
   * from the whole list only.
   */
  const readAlertsNow = async (): Promise<PlaceAlert[] | null> => {
    const rows: PlaceAlertApiResponse[] = [];
    for (let page = 0; page < 50; page++) {
      const response = await apiGet<PlaceAlertApiResponse[]>(`/api/v1/place-alerts?limit=100&offset=${page * 100}`);
      if (!isApiSuccess(response) || !Array.isArray(response.data)) return null;
      rows.push(...response.data);
      if (response.data.length < 100) {
        const decrypted = rows.map(decryptAlert);
        setAlerts(decrypted);
        return decrypted;
      }
    }
    return null;
  };

  const fetchAlerts = async (opts?: { quiet?: boolean }): Promise<PlaceAlert[]> => {
    setIsLoading(true);
    // `quiet`: a run of the runner's reads them, and leaves this store's error as it is.
    if (!opts?.quiet) setError(null);

    try {
      const response = await apiGet<PlaceAlertApiResponse[]>('/api/v1/place-alerts');

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      const decryptedAlerts = response.data.map(decryptAlert);
      setAlerts(decryptedAlerts);
      void refreshStaleAlertHashes(response.data);
      return decryptedAlerts;
    } catch (err) {
      const message = formatApiError(err);
      if (!opts?.quiet) setError(message);
      console.error('[PlaceAlertsStore] fetchAlerts error:', errorLine(err));
      return [];
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Create a new place alert
   */
  const createAlert = async (params: {
    placeId: string;
    /** The circle the user selected for this alert (routes it + keys its match hashes). */
    circleId?: string;
    targetUserId: string;
    /** Their name as the screen shows it, for the lines of an alert kept while behind. */
    targetName?: string;
    alertOnArrival: boolean;
    alertOnDeparture: boolean;
    activeDays?: string[];
    activeStartTime?: string;
    activeEndTime?: string;
    notifyPush?: boolean;
    notifyEmail?: boolean;
    notifySms?: boolean;
    isRecurring?: boolean;
    expiresAt?: string;
  }, run?: RunContext, opts?: CreateOptions): Promise<string | typeof KEPT | null> => {
    const keyId = getKeyIdForPlace(params.placeId);
    const alertCircle = alertCircleFor(params.placeId, params.circleId);
    // Before the gate: a create the gate refuses must not carry the previous
    // create's server answer into `saveRefusal`'s reason. A run's (the runner's)
    // never touches this store's error, limit or refusal: no one tapped anything,
    // and a dialog open meanwhile shows them.
    if (!run) setLastCreateRefusal(null);
    const gate = await alertGate(params.placeId, alertCircle, () => ({
      circleId: alertCircle!,
      kind: 'placeAlert',
      inputs: { ...keptAlertInputs(params), targetUserId: params.targetUserId, labels: alertLabels(params.placeId, alertCircle!, params.targetName) },
    }), run, opts);
    if (gate !== 'go') return gate === KEPT ? KEPT : null;

    setIsSaving(true);
    if (!run) {
      setError(null);
      setLimitError(null);
    }

    try {
      const dayBucket = Math.floor(Date.now() / (24 * 60 * 60 * 1000));

      // Encrypt target user ID. Prefer the per-place key (Path B) so the field
      // decrypts for the owner and every circle the place is shared with, and so
      // it round-trips with track-android, which does the same. Fall back to the
      // circle/self key for legacy circle-keyed places.
      const placeKey = getPlaceKeyForPlace(params.placeId);
      const encryptedTargetUserId = placeKey
        ? encryptWithPlaceKeyV2(placeKey, params.targetUserId, 'target_user_id')
        : encryptDataV2(keyId, params.targetUserId, 'target_user_id');

      // Server match hashes + routing circle_id, keyed by the user-selected circle
      // (params.circleId) when present, else the place-topology heuristic. Never the
      // self key (see resolveAlertHashCircle). A null circle => withhold the hash and
      // omit circle_id (backend COALESCE keeps any existing / falls back to the place's
      // own circle). Deriving the hash and circle_id from the same circle keeps routing
      // and matching consistent.
      const hashKeyId = resolveAlertHashCircle(params.placeId, params.circleId);
      const arrivalHash = hashKeyId && params.alertOnArrival ? computeEventTypeHash(hashKeyId, 'arrival') : null;
      const departureHash = hashKeyId && params.alertOnDeparture ? computeEventTypeHash(hashKeyId, 'departure') : null;
      // Co-send enter/exit: the mover hashes boundary crossings over "enter"/
      // "exit", so these (not arrival/departure) are what the worker matches to
      // fire the alert. Same notify circle, same withhold-on-null-circle rule.
      const enterHash = hashKeyId && params.alertOnArrival ? computeEventTypeHash(hashKeyId, 'enter') : null;
      const exitHash = hashKeyId && params.alertOnDeparture ? computeEventTypeHash(hashKeyId, 'exit') : null;

      const request: CreatePlaceAlertRequest = {
        place_id: params.placeId,
        circle_id: hashKeyId ?? undefined,
        client_request_id: run?.requestId,
        target_user_id: params.targetUserId,
        encrypted_target_user_id: encryptedTargetUserId,
        alert_on_arrival: params.alertOnArrival,
        alert_on_departure: params.alertOnDeparture,
        active_days: params.activeDays,
        active_start_time: params.activeStartTime,
        active_end_time: params.activeEndTime,
        notify_push: params.notifyPush ?? true,
        notify_email: params.notifyEmail ?? false,
        notify_sms: params.notifySms ?? false,
        is_recurring: params.isRecurring ?? true,
        expires_at: params.expiresAt,
        day_bucket: dayBucket,
        arrival_hash: arrivalHash,
        departure_hash: departureHash,
        enter_type_hash: enterHash,
        exit_type_hash: exitHash,
      };

      await run?.beforeRequest?.();
      const response = await apiPost<string>('/api/v1/place-alerts', request);

      if (!isApiSuccess(response)) {
        if (run) run.result = createRefusal(response);
        if (!run) {
          setLimitError(limitFromResponse(response));
          setLastCreateRefusal({ status: response.status, errorCode: response.errorCode, message: response.error });
        }
        throw new Error(response.error);
      }
      if (run) run.result = { status: 'done' };

      // Refresh alerts list
      await fetchAlerts({ quiet: !!run });

      return response.data;
    } catch (err) {
      if (run) run.result ??= { status: 'transient', sent: false };
      const message = formatApiError(err);
      if (!run) setError(message);
      console.error('[PlaceAlertsStore] createAlert error:', errorLine(err));
      return null;
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Create a circle-wide alert (target_user_id = null, applies to all members).
   * New members joining the circle are automatically included.
   */
  const createCircleWideAlert = async (params: {
    placeId: string;
    /** The circle it is for, when the caller knows it (the runner's kept change); else the place's. */
    circleId?: string;
    alertOnArrival: boolean;
    alertOnDeparture: boolean;
    activeDays?: string[];
    activeStartTime?: string;
    activeEndTime?: string;
    notifyPush?: boolean;
    notifyEmail?: boolean;
    notifySms?: boolean;
    isRecurring?: boolean;
    expiresAt?: string;
  }, run?: RunContext, opts?: CreateOptions): Promise<string | typeof KEPT | null> => {
    const keyId = getKeyIdForPlace(params.placeId);
    const alertCircle = alertCircleFor(params.placeId, params.circleId);
    // Before the gate: a create the gate refuses must not carry the previous
    // create's server answer into `saveRefusal`'s reason. A run's (the runner's)
    // never touches this store's error, limit or refusal: no one tapped anything,
    // and a dialog open meanwhile shows them.
    if (!run) setLastCreateRefusal(null);
    const gate = await alertGate(params.placeId, alertCircle, () => ({
      circleId: alertCircle!,
      kind: 'circlePlaceAlert',
      inputs: { ...keptAlertInputs(params), labels: alertLabels(params.placeId, alertCircle!) },
    }), run, opts);
    if (gate !== 'go') return gate === KEPT ? KEPT : null;

    setIsSaving(true);
    if (!run) {
      setError(null);
      setLimitError(null);
    }

    try {
      const dayBucket = Math.floor(Date.now() / (24 * 60 * 60 * 1000));

      // Encrypt sentinel "all" to indicate circle-wide scope. Prefer the per-place
      // key (Path B) so it round-trips with track-android; fall back to circle/self.
      const placeKey = getPlaceKeyForPlace(params.placeId);
      const encryptedTargetUserId = placeKey
        ? encryptWithPlaceKeyV2(placeKey, 'all', 'target_user_id')
        : encryptDataV2(keyId, 'all', 'target_user_id');

      // Server match hashes, keyed by the alert's notify circle, never self
      // (see createAlert / getHashKeyIdForPlace). null circle => withhold.
      const hashKeyId = resolveAlertHashCircle(params.placeId, params.circleId);
      const arrivalHash = hashKeyId && params.alertOnArrival ? computeEventTypeHash(hashKeyId, 'arrival') : null;
      const departureHash = hashKeyId && params.alertOnDeparture ? computeEventTypeHash(hashKeyId, 'departure') : null;
      // Co-send enter/exit: the worker matches boundary crossings against these
      // (crossings hash over "enter"/"exit"), not arrival/departure.
      const enterHash = hashKeyId && params.alertOnArrival ? computeEventTypeHash(hashKeyId, 'enter') : null;
      const exitHash = hashKeyId && params.alertOnDeparture ? computeEventTypeHash(hashKeyId, 'exit') : null;

      const request: CreatePlaceAlertRequest = {
        place_id: params.placeId,
        // Route through the same circle the match hashes are keyed under (null =>
        // omit, backend falls back to the place's own circle) so a circle-wide alert
        // also gets a non-NULL, rotation-tracked home.
        circle_id: hashKeyId ?? undefined,
        client_request_id: run?.requestId,
        target_user_id: null,
        encrypted_target_user_id: encryptedTargetUserId,
        alert_on_arrival: params.alertOnArrival,
        alert_on_departure: params.alertOnDeparture,
        active_days: params.activeDays,
        active_start_time: params.activeStartTime,
        active_end_time: params.activeEndTime,
        notify_push: params.notifyPush ?? true,
        notify_email: params.notifyEmail ?? false,
        notify_sms: params.notifySms ?? false,
        is_recurring: params.isRecurring ?? true,
        expires_at: params.expiresAt,
        day_bucket: dayBucket,
        arrival_hash: arrivalHash,
        departure_hash: departureHash,
        enter_type_hash: enterHash,
        exit_type_hash: exitHash,
      };

      await run?.beforeRequest?.();
      const response = await apiPost<string>('/api/v1/place-alerts', request);

      if (!isApiSuccess(response)) {
        if (run) run.result = createRefusal(response);
        if (!run) {
          setLimitError(limitFromResponse(response));
          setLastCreateRefusal({ status: response.status, errorCode: response.errorCode, message: response.error });
        }
        throw new Error(response.error);
      }
      if (run) run.result = { status: 'done' };

      // Refresh alerts list
      await fetchAlerts({ quiet: !!run });

      return response.data;
    } catch (err) {
      if (run) run.result ??= { status: 'transient', sent: false };
      const message = formatApiError(err);
      if (!run) setError(message);
      console.error('[PlaceAlertsStore] createCircleWideAlert error:', errorLine(err));
      return null;
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * The place dialog's alert save, as one step: the alerts it
   * replaces are deleted
   * only when their replacements go out now.
   *  - Replacing (something to delete and something to create) while this
   *    browser is behind the alerts' circle: nothing is deleted and nothing is
   *    kept: it is refused ('behind'), the current alerts stay.
   *    Current: the new ones are made, never kept, then the old ones go.
   *  - Only new alerts: they may be kept to go out later. If one of them can't
   *    be (the circle's 20 are waiting, or an error), the ones this save kept are dropped too.
   *  - Only deletions: each is sent now.
   */
  const saveAlertsForPlace = async (
    placeId: string,
    plan: {
      remove: string[];
      create: Array<{ targetUserId?: string; targetName?: string; alertOnArrival: boolean; alertOnDeparture: boolean; isRecurring?: boolean }>;
      /**
       * The circle the dialog chose for the alerts it creates ("Alert
       * circle"): who is told, and the key their match hashes use. Without
       * one, the place's own circle or the one circle it is shared with. A
       * new place that isn't shared yet has neither, and the server refuses
       * an alert about a member that names no circle.
       */
      circleId?: string | null;
    },
  ): Promise<'done' | 'kept' | 'behind' | 'tooMany' | 'failed'> => {
    const circleId = plan.circleId ?? undefined;
    const createOne = (a: (typeof plan.create)[number], opts: CreateOptions) =>
      a.targetUserId
        ? createAlert({ placeId, circleId, targetUserId: a.targetUserId, targetName: a.targetName, alertOnArrival: a.alertOnArrival, alertOnDeparture: a.alertOnDeparture, isRecurring: a.isRecurring }, undefined, opts)
        : createCircleWideAlert({ placeId, circleId, alertOnArrival: a.alertOnArrival, alertOnDeparture: a.alertOnDeparture, isRecurring: a.isRecurring }, undefined, opts);
    setSaveRefusal(null);
    setRemovalFailed(null);

    /** Remove alerts; false when any of them stays (a failed save). */
    const removeAll = async (ids: string[]): Promise<boolean> => {
      let allGone = true;
      for (const id of ids) {
        if (!(await deleteAlert(id))) allGone = false;
      }
      return allGone;
    };
    // A save is all or nothing. When one alert is refused, the ones this
    // same save already made on the server are removed again, so trying
    // again never leaves a second copy of them; and who was refused, and
    // why, is kept for the dialog to say.
    const made: string[] = [];
    const refusedOn = async (a: (typeof plan.create)[number]) => {
      const answer = lastCreateRefusal();
      const words = error();
      setSaveRefusal({ targetUserId: a.targetUserId ?? null, reason: refusalReason(answer) });
      await removeAll(made);
      setError(words);
    };

    if (plan.create.length === 0) {
      // Turning the place's alerts off: the ones kept to go out for it go too,
      // or they would be made after this save and the box would come back
      // ticked. One already being sent can't be stopped: a failed save.
      let keptGone = true;
      for (const c of keptAlertsForPlace(placeId)) {
        if ((await pendingChangesStore.cancel(c.id)) === 'sending') keptGone = false;
      }
      if ((await removeAll(plan.remove)) && keptGone) return 'done';
      setRemovalFailed('off');
      return 'failed';
    }

    if (plan.remove.length > 0) {
      const alertCircle = alertCircleFor(placeId, circleId);
      if (alertCircle && !(await awaitCircleKey(alertCircle, catchUpDelays()))) return 'behind';
      // The replacements first; the old alerts go only once every one of them
      // is made. A create that fails leaves the old ones in place: an alert
      // twice is better than a place that raises none.
      for (const a of plan.create) {
        const id = await createOne(a, { noKeep: true });
        if (id === null) {
          await refusedOn(a);
          return 'failed';
        }
        if (typeof id === 'string') made.push(id);
      }
      if (await removeAll(plan.remove)) return 'done';
      setRemovalFailed('replaced');
      return 'failed';
    }

    const keptIds: string[] = [];
    for (const a of plan.create) {
      const id = await createOne(a, { keptIds });
      if (id === null) {
        const circle = alertCircleFor(placeId, circleId);
        const tooMany = !!circle && error() === tooManyText(circle);
        // What it kept goes with it, and what it made.
        for (const kept of keptIds) await pendingChangesStore.cancel(kept);
        await refusedOn(a);
        return tooMany ? 'tooMany' : 'failed';
      }
      if (typeof id === 'string') made.push(id);
    }
    return keptIds.length > 0 ? 'kept' : 'done';
  };

  /**
   * Update a place alert
   */
  const updateAlert = async (alertId: string, params: {
    alertOnArrival: boolean;
    alertOnDeparture: boolean;
    activeDays: string[] | null;
    activeStartTime: string | null;
    activeEndTime: string | null;
    notifyPush: boolean;
    notifyEmail: boolean;
    notifySms: boolean;
    isRecurring: boolean;
    isActive: boolean;
    expiresAt: string | null;
  }): Promise<boolean> => {
    setIsSaving(true);
    setError(null);
    setLimitError(null);
    // A save of its own: an earlier save's refusal says nothing about it.
    setSaveRefusal(null);
    setRemovalFailed(null);

    try {
      // Keep the server match hashes in sync with the arrival/departure toggles, keyed by
      // the alert's own routing circle_id when known (else the place-topology heuristic),
      // never self. When no real circle is determinable, resolveAlertHashCircle returns null
      // so we send null hashes: the backend COALESCE then keeps any existing good hash (e.g.
      // one Android wrote under the circle key) instead of overwriting it with a self-keyed
      // hash that can never match a mover's crossing.
      const existing = alerts().find(a => a.id === alertId);
      const hashKeyId = existing ? resolveAlertHashCircle(existing.placeId, existing.circleId) : null;
      const arrivalHash = hashKeyId && params.alertOnArrival ? computeEventTypeHash(hashKeyId, 'arrival') : null;
      const departureHash = hashKeyId && params.alertOnDeparture ? computeEventTypeHash(hashKeyId, 'departure') : null;
      // Co-send enter/exit: the worker matches boundary crossings against these
      // (crossings hash over "enter"/"exit"), not arrival/departure.
      const enterHash = hashKeyId && params.alertOnArrival ? computeEventTypeHash(hashKeyId, 'enter') : null;
      const exitHash = hashKeyId && params.alertOnDeparture ? computeEventTypeHash(hashKeyId, 'exit') : null;

      const request: UpdatePlaceAlertRequest = {
        alert_on_arrival: params.alertOnArrival,
        alert_on_departure: params.alertOnDeparture,
        active_days: params.activeDays,
        active_start_time: params.activeStartTime,
        active_end_time: params.activeEndTime,
        notify_push: params.notifyPush,
        notify_email: params.notifyEmail,
        notify_sms: params.notifySms,
        is_recurring: params.isRecurring,
        is_active: params.isActive,
        expires_at: params.expiresAt,
        arrival_hash: arrivalHash,
        departure_hash: departureHash,
        enter_type_hash: enterHash,
        exit_type_hash: exitHash,
      };

      const response = await apiPut<void>(`/api/v1/place-alerts/${alertId}`, request);

      if (!isApiSuccess(response)) {
        setLimitError(limitFromResponse(response));
        throw new Error(response.error);
      }

      // Refresh alerts list
      await fetchAlerts();

      return true;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[PlaceAlertsStore] updateAlert error:', errorLine(err));
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Delete a place alert. One that is already gone (deleted elsewhere since
   * this list was read: the server answers 404 when no alert of yours has the
   * id) is removed, not a failed removal.
   */
  const deleteAlert = async (alertId: string): Promise<boolean> => {
    setError(null);

    try {
      const response = await apiDelete<void>(`/api/v1/place-alerts/${alertId}`);

      if (!isApiSuccess(response) && response.status !== 404) {
        throw new Error(response.error);
      }

      // Remove from local state
      setAlerts(prev => prev.filter(a => a.id !== alertId));

      return true;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[PlaceAlertsStore] deleteAlert error:', errorLine(err));
      return false;
    }
  };

  /**
   * Fetch events for a specific place
   */
  const fetchPlaceEvents = async (placeId: string, limit: number = 50): Promise<PlaceAlertEvent[]> => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await apiGet<PlaceAlertEventApiResponse[]>(
        `/api/v1/places/${placeId}/events?limit=${limit}`
      );

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      const decryptedEvents = response.data.map(e => decryptEvent(e, placeId));
      setEvents(decryptedEvents);
      return decryptedEvents;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[PlaceAlertsStore] fetchPlaceEvents error:', errorLine(err));
      return [];
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Get alerts for a specific place
   */
  const getAlertsForPlace = (placeId: string): PlaceAlert[] => {
    return alerts().filter(a => a.placeId === placeId);
  };

  /** New alerts for the place kept to go out once this browser catches up. */
  const keptAlertsForPlace = (placeId: string): PendingChange[] =>
    pendingChangesStore.changes().filter((c) =>
      (c.kind === 'placeAlert' || c.kind === 'circlePlaceAlert') && c.inputs.placeId === placeId);

  /**
   * Whether this person has alerts for the place: made (on or paused), or kept
   * to go out. The place's bell and its dialog's "Alert me when members enter
   * or leave" both go by it, never by the place's alerts_enabled: that is
   * anyone's active alert, so another member's alert would tick the box, and
   * pausing your own would untick it.
   */
  const hasAlertsForPlace = (placeId: string): boolean =>
    getAlertsForPlace(placeId).length > 0 || keptAlertsForPlace(placeId).length > 0;

  /**
   * Toggle alert active status
   */
  const toggleAlertActive = async (alertId: string): Promise<boolean> => {
    const alert = alerts().find(a => a.id === alertId);
    if (!alert) return false;

    return updateAlert(alertId, {
      alertOnArrival: alert.alertOnArrival,
      alertOnDeparture: alert.alertOnDeparture,
      activeDays: alert.activeDays,
      activeStartTime: alert.activeStartTime,
      activeEndTime: alert.activeEndTime,
      notifyPush: alert.notifyPush,
      notifyEmail: alert.notifyEmail,
      notifySms: alert.notifySms,
      isRecurring: alert.isRecurring,
      isActive: !alert.isActive,
      expiresAt: alert.expiresAt,
    });
  };

  /**
   * Clear all alerts from state
   */
  const clearAlerts = () => {
    setAlerts([]);
    setEvents([]);
    setError(null);
  };

  return {
    // State (read-only)
    alerts,
    events,
    isLoading,
    isSaving,
    error,
    limitError,
    /** Who the last refused save couldn't watch, and why. */
    saveRefusal,
    /** Which removal the last save couldn't make, if one. */
    removalFailed,
    /**
     * Forget the last save's refusal, removal and plan limit (a dialog starting
     * a new save): an earlier 402 must not stand in for this save's own
     * failure.
     */
    clearSaveOutcome: () => {
      setSaveRefusal(null);
      setRemovalFailed(null);
      setLimitError(null);
    },

    // Actions
    fetchAlerts,
    readAlertsNow,
    saveAlertsForPlace,
    createAlert,
    createCircleWideAlert,
    updateAlert,
    deleteAlert,
    fetchPlaceEvents,
    getAlertsForPlace,
    keptAlertsForPlace,
    hasAlertsForPlace,
    toggleAlertActive,
    clearAlerts,

    // Constants
    DAYS_OF_WEEK,
  };
}

// Export singleton store
export const placeAlertsStore = createRoot(createPlaceAlertsStore);

// ---------------------------------------------------------------------------
// A new place alert kept while this browser was behind the
// alert's circle, carried out later by the same createAlert /
// createCircleWideAlert the place's dialog calls.
// ---------------------------------------------------------------------------

/** How a place dialog's save asks for a create (`saveAlertsForPlace`). */
interface CreateOptions {
  /** Refuse rather than keep it for later (it replaces alerts). */
  noKeep?: boolean;
  /** The ids of the changes this create kept, so the save can drop them together. */
  keptIds?: string[];
}

/** What a kept alert keeps: plain values only. */
interface KeptAlertInputs {
  placeId: string;
  alertOnArrival: boolean;
  alertOnDeparture: boolean;
  activeDays?: string[];
  activeStartTime?: string;
  activeEndTime?: string;
  notifyPush?: boolean;
  notifyEmail?: boolean;
  notifySms?: boolean;
  isRecurring?: boolean;
  expiresAt?: string;
}

function keptAlertInputs(p: KeptAlertInputs): KeptAlertInputs {
  return {
    placeId: p.placeId,
    alertOnArrival: p.alertOnArrival,
    alertOnDeparture: p.alertOnDeparture,
    activeDays: p.activeDays,
    activeStartTime: p.activeStartTime,
    activeEndTime: p.activeEndTime,
    notifyPush: p.notifyPush,
    notifyEmail: p.notifyEmail,
    notifySms: p.notifySms,
    isRecurring: p.isRecurring,
    expiresAt: p.expiresAt,
  };
}

/** The names a kept alert's lines use: its place, its circle, and the member it is about. */
function alertLabels(placeId: string, circleId: string, name?: string) {
  return { place: placesStore.places().find((p) => p.id === placeId)?.name, circle: circleLabel(circleId), name };
}

/** A create refused: a resend of a change whose row is gone is done. */
/** The server's answer to a refused create, as the store keeps it. */
export interface CreateRefusal {
  status?: number;
  errorCode?: string;
  message?: string;
}

/** Why a target can't be watched, when it is a reason that trying again won't change. */
export type AlertRefusalReason = 'optedOut' | 'notInCircle' | 'other';

/** Who a refused save couldn't watch (null: a circle-wide alert), and why. */
export interface SaveRefusal {
  targetUserId: string | null;
  reason: AlertRefusalReason;
}

/**
 * The server's refusals that trying again can't change: the person turned off
 * alerts about them (`alert_recipient_opted_out`, 403); and the person isn't
 * in a circle with you, or not in the chosen one (403 "Target user must be in
 * a shared circle" and 400 "Chosen circle is not a valid home for this place
 * — you and the person you're watching must both be members of it", which
 * carry no code, so their words decide). Anything else: 'other'.
 */
export function refusalReason(answer: CreateRefusal | null): AlertRefusalReason {
  if (!answer) return 'other';
  if (answer.errorCode === 'alert_recipient_opted_out') return 'optedOut';
  const words = answer.message ?? '';
  if (answer.status === 403 && /must be in a shared circle/i.test(words)) return 'notInCircle';
  if (answer.status === 400 && /both be members of it|not a valid home/i.test(words)) return 'notInCircle';
  return 'other';
}

function createRefusal(res: Parameters<typeof refusal>[0]): LiveResult {
  return res.errorCode === 'request_already_done' ? { status: 'already' } : refusal(res);
}

/** A limit's own line, else "wasn't done"; a 403 or 404 couldn't run, and the next re-check decides. */
function placeAlertRefusalLine(c: PendingChange, r: Extract<LiveResult, { status: 'permanent' }>) {
  if (r.quota) return lines.limitReached(c, r.quota);
  return lines.notDone(c);
}

/**
 * The re-check for a kept alert (kept a week): the place still exists and
 * is still in the circle; the member still in it; no identical alert
 * already (made on another device meanwhile, or this change's own lost
 * answer: done); the alert limit is the server's answer.
 */
async function placeAlertRecheck(c: PendingChange) {
  const i = c.inputs as unknown as KeptAlertInputs & { targetUserId?: string };
  const row = await findPlaceRow((p) => p.id === i.placeId
    && (p.circle_id === c.circleId || (p.shared_circles ?? []).includes(c.circleId) || p.wrap_via_circle === c.circleId));
  if (!row) return { status: 'drop' as const, line: lines.placeDeleted(c) };
  const target = c.kind === 'placeAlert' ? String(i.targetUserId ?? '').toLowerCase() : null;
  if (target) {
    const members = await circlesStore.memberIdsNow(c.circleId);
    if (!members) throw new Error('the members could not be read');
    if (!members.has(target)) return { status: 'drop' as const, line: lines.memberLeft(c) };
  }
  // Read after the place list, whose read caches the place keys the alerts open with.
  await placesStore.fetchPlaces().catch(() => []);
  const alerts = await placeAlertsStore.readAlertsNow();
  if (!alerts) throw new Error('the alerts could not be read');
  const identical = alerts.some((a) =>
    a.placeId === i.placeId
    && a.isActive
    && (target ? a.targetUserId?.toLowerCase() === target : a.targetUserId === 'all' || a.targetUserId === null)
    && a.alertOnArrival === i.alertOnArrival
    && a.alertOnDeparture === i.alertOnDeparture);
  return identical ? { status: 'alreadyDone' as const } : { status: 'run' as const };
}

registerPendingKind('placeAlert', {
  seesOwnLanding: true,
  recheck: placeAlertRecheck,
  run: async (c, ctx) => {
    const i = c.inputs as unknown as KeptAlertInputs & { targetUserId?: string };
    await placeAlertsStore.createAlert({ ...keptAlertInputs(i), circleId: c.circleId, targetUserId: String(i.targetUserId) }, ctx);
    if (ctx.result?.status === 'already') ctx.result = { status: 'done' };
  },
  refusalLine: placeAlertRefusalLine,
});

registerPendingKind('circlePlaceAlert', {
  seesOwnLanding: true,
  recheck: placeAlertRecheck,
  run: async (c, ctx) => {
    await placeAlertsStore.createCircleWideAlert({ ...keptAlertInputs(c.inputs as unknown as KeptAlertInputs), circleId: c.circleId }, ctx);
    if (ctx.result?.status === 'already') ctx.result = { status: 'done' };
  },
  refusalLine: placeAlertRefusalLine,
});
