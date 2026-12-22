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
 * Locations store: manages member locations and location history
 *
 * This store handles:
 * - Fetching latest member locations
 * - Fetching personal location (self-tracking)
 * - Fetching location history for a date range
 * - Automatic polling for live updates
 * - Location decryption
 */

import { createSignal, createRoot, onCleanup } from 'solid-js';
import { hasCircleKeyInUse, hasCircleKey, importSessionKey, SELF_CIRCLE_ID } from '../lib/crypto';
import { canonicalIdOrNull, sameId } from '../lib/canonicalId';
import { decodeLocationRow, tallyLine, type DecodedLocation } from '../lib/locationRows';
import { createApproximateAreas, type RowSharing, type ShownFix } from '../lib/approximateLocation';
import { MAX_FUTURE_SKEW_MS } from '../lib/clockSkew';
import { apiGet, isApiSuccess, formatApiError } from '../lib/apiClient';
import { ensureCircleKey } from '../lib/circleKeyHeal';
import { refreshWhileVisible } from '../lib/visibleRefresh';
// Subscriber-side place alerts. Imports only places/placeAlerts/notifications
// under the hood, deliberately not circlesStore or authStore, which would close
// the cycle locations -> evaluator -> circles -> auth -> locations.
import { evaluateLocation, evaluateSelfLocation, clearPlaceAlertState, signedInUserId } from './placeAlertEvaluator';
import { needsAttentionStore } from './needsAttention';
import { LIVE_WINDOW_MS } from '../lib/personalLocationHealth';
import { errorLine } from '../lib/errorLine';

// Constants
// "Live": the one window the whole page uses (lib/personalLocationHealth).
const LIVE_THRESHOLD_MS = LIVE_WINDOW_MS;

// Types
export interface LocationPoint {
  lat: number;
  lng: number;
  timestamp: Date;
}

export interface MemberLocation {
  userId: string;
  lat: number;
  lng: number;
  timestamp: Date;
  isLive: boolean;
  /**
   * While they share an approximate location: the radius, in metres, of the
   * area the map draws instead of a pin (lib/approximateLocation). null: a pin.
   */
  areaRadiusMeters: number | null;
}

/**
 * The last location a member shared before turning real-time sharing off in a
 * circle (`/latest`'s `last_known`), frozen. Never live, never a "last seen",
 * never alert input.
 */
export interface FrozenLocation {
  lat: number;
  lng: number;
  /** When they shared it. */
  timestamp: Date;
  /** While they share an approximate location: the area's radius, as for a live fix. */
  areaRadiusMeters: number | null;
}

export interface MemberWithLocation {
  id: string;
  name: string;
  lastSeen: string;
  isOnline: boolean;
  lat?: number;
  lng?: number;
  locationTimestamp?: Date;
  isLive?: boolean;
  locationHistory?: LocationPoint[];
  role?: 'owner' | 'admin' | 'member';
}

interface EncryptedPayload {
  nonce: string;
  ciphertext: string;
  key_id?: string;
  wrapped_msg_key?: string;       // Envelope encryption: wrapped msg_key (hex-encoded)
  wrapped_msg_key_nonce?: string;  // Envelope encryption: nonce for key wrap (hex-encoded)
}

interface LocationApiResponse {
  user_id?: string;  // Server maps pseudonym -> user_id
  encrypted_payload?: EncryptedPayload;
  encrypted_user_id?: EncryptedPayload;  // Legacy: client-side decryption
  encrypted_timestamp?: EncryptedPayload;
  /**
   * "exact" | "approximate" | "paused" (a lapsed pause), plaintext like the
   * consent field below; absent from an older server. Under "approximate" the
   * map draws an area, not a pin (lib/approximateLocation).
   */
  sharing_mode?: string;
  /** Under "approximate": the member's radius ±20 %, drawn afresh for every response. */
  approximate_radius_miles?: number;
  /**
   * The member's alert-consent posture for this circle, plaintext beside the
   * ciphertext because it is the server's own consent field rather than part of
   * the sealed payload. Optional: an older backend omits it, which reads as
   * unknown and therefore allowed.
   */
  allow_alerts_on_me?: boolean;
}

// Helper: Check if location is live
const isLocationLive = (timestamp?: Date): boolean => {
  if (!timestamp) return false;
  return Date.now() - timestamp.getTime() < LIVE_THRESHOLD_MS;
};

// Helper: Convert Date to day bucket (days since Unix epoch)
// Uses UTC representation of the local date so "today" means the user's local calendar day
const MS_PER_DAY = 86_400_000;
const dateToDayBucket = (date: Date): number => {
  const utcDate = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.floor(utcDate / MS_PER_DAY);
};

function createLocationsStore() {
  // State
  const [memberLocations, setMemberLocations] = createSignal<Map<string, MemberLocation>>(new Map());
  const [personalLocation, setPersonalLocation] = createSignal<LocationPoint | null>(null);
  const [isLoading, setIsLoading] = createSignal(false);
  const [isPolling, setIsPolling] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  /**
   * The circle whose last read of its positions failed (offline, a 5xx, a 403),
   * until a read of it works again. Without it markers and "last seen" would
   * just age, which reads as "they stopped sharing".
   */
  const [positionsFailedFor, setPositionsFailedFor] = createSignal<string | null>(null);
  /**
   * Each circle's frozen last locations, by its canonical id, as its last read
   * of `/latest` served them. Kept and asked for per circle, so switching
   * circles never carries one across, and a read of one circle landing late
   * can't touch another's.
   */
  const [frozenLocations, setFrozenLocations] = createSignal<Map<string, Map<string, FrozenLocation>>>(new Map());
  const notePositionsRead = (circleId: string, ok: boolean): void => {
    if (!ok) setPositionsFailedFor(circleId);
    else if (positionsFailedFor() === circleId) setPositionsFailedFor(null);
  };

  // Polling state
  let stopRefresh: (() => void) | null = null;
  let currentPollingCircleId: string | null = null;

  // Last-accepted authenticated location timestamp (epoch ms) per `${circleId}:${userId}`.
  // Replay/reorder defense: the location payload timestamp is sealed inside the AEAD
  // (server-blind, unforgeable), but a malicious/compromised server can still replay or
  // reorder an old envelope. We reject any decrypted member location whose authenticated
  // timestamp is <= the last one we accepted for that member in that circle, so a stale
  // replay can't move a displayed marker backward.
  //
  // Keyed per (circle, user), not globally per user: a member's same physical
  // update is re-encrypted independently per circle, so its authenticated
  // timestamp is identical across circles. A global-per-user key would
  // false-drop that member the first time the same update is viewed in a second
  // circle (newTs == lastTs hits the `<=` reject), making a shared member go
  // stale/vanish on circle switch (this map persists across switches). Keying by
  // circle makes the second-circle view a first-seen accept. Matches
  // track-android's guard. Reset on logout / account switch via clearLocations()
  // so it can't leak across sessions.
  const lastAcceptedTs = new Map<string, number>();

  /**
   * The decrypted position handed to place-alert evaluation alongside the guard.
   * `timestampMs` is the authenticated timestamp when there is one and the coarse
   * fallback otherwise: evaluation needs some time for the crossing stamp, while
   * the guard only trusts the authenticated one.
   */
  interface EvaluablePoint {
    lat: number;
    lng: number;
    timestampMs: number;
    /**
     * Reported horizontal accuracy in metres, when the payload carried one.
     *
     * Carried for place-alert evaluation, not for display. A member sharing an
     * approximate (bubble) location has their coordinate snapped to a grid cell
     * and their accuracy floored to that cell by the sender, and evaluation reads
     * that floor to see that the point is too coarse to judge a place ring with.
     * Without it a snapped bubble point would be tested against a true ring as
     * though it were exact: see `canResolve`.
     */
    accuracyMeters?: number | null;
    /**
     * `allow_alerts_on_me` for this member in this circle, as the server
     * reported it alongside this very fix. Carried for place-alert consent, not
     * for display. See LocationResponse.allow_alerts_on_me: it is an instruction
     * the recipient carries out, and it rides on the location so it cannot be
     * staler than the datum it governs.
     */
    allowAlertsOnMe?: boolean | null;
    /** The sender moved this fix to a privacy zone's center: it changes no place state. */
    zoneLocked?: boolean;
  }

  // The point that was accepted at `lastAcceptedTs`, same `${circleId}:${userId}`
  // key. The guard is shared by two paths that both read /locations/latest, the
  // store's poll (fetchLatestLocations) and the discrete decrypt in
  // MapView.fetchMembers, and they fire together on circle-select. Whichever
  // lands first accepts the envelope and advances the high-water; the other then
  // decrypts the same envelope and gets `authTsMs <= lastTs`, i.e. a drop.
  //
  // A drop means "we already have this exact point", never "this member has no
  // location", so a dropping caller must be able to recover the accepted point
  // even when its own previous view is empty (first load, circle switch). Without
  // that, losing the race would leave the member with no marker, and out of the
  // fit-to-members zoom, until the next poll.
  const lastAcceptedPoint = new Map<string, EvaluablePoint>();

  // The largest approximate radius seen per (circle, member) while they stay
  // approximate, so their area keeps its size when the server's jittered radius
  // changes on the next response, and the point snapped here for a fix of
  // theirs that no phone snapped (lib/approximateLocation). Shared by both
  // paths that read /locations/latest, like the guard above.
  const approximateAreas = createApproximateAreas();

  /**
   * The guard's key for (circle, member): each in its canonical spelling where
   * it is a UUID, so a re-spelled member id can neither restart the guard nor
   * the carried point.
   */
  const pointKey = (circleId: string, userId: string): string =>
    `${canonicalIdOrNull(circleId) ?? circleId}:${canonicalIdOrNull(userId) ?? userId}`;

  /**
   * Decrypt a location response
   */
  const fetchSessionKey = async (circleId: string, sessionKeyId: string): Promise<boolean> => {
    try {
      const apiCircleId = circleId === SELF_CIRCLE_ID ? '00000000-0000-0000-0000-000000000000' : circleId;
      const apiKeyId = sessionKeyId.startsWith('s:') ? sessionKeyId.slice(2) : sessionKeyId;
      const resp = await fetch(`/api/v1/circles/${apiCircleId}/session-keys/${apiKeyId}`, { credentials: 'include' });
      if (!resp.ok) return false;
      const data = await resp.json();
      if (!data.success || !data.data) return false;
      // Held under the id the row named, never the one the server answered.
      importSessionKey(circleId, sessionKeyId, data.data);
      return true;
    } catch { return false; }
  };

  /**
   * Replay/reorder guard, shared between the store's own poll path
   * (fetchLatestLocations) and any discrete decrypt path that feeds member
   * markers (e.g. MapView.fetchMembers on circle-select / member-remove /
   * manual refresh). Both must call this so they consult and advance the same
   * per-(circle,user) `lastAcceptedTs` high-water map; otherwise a replayed
   * envelope could still set a stale position through the un-guarded path.
   *
   * Returns true to accept the location, false to drop it as a stale
   * replay/reorder (the caller should then keep the member's last-good position).
   *
   * `authTsMs` is the authenticated (AEAD-derived) timestamp in epoch ms, or
   * null/undefined when the location carried none (the coarse new Date()
   * fallback). Only an authenticated, finite, non-self timestamp is guarded;
   * everything else is accepted: the fallback isn't a replay vector, and self
   * is never guarded (its marker is device-local).
   *
   * `point` is required, for the subscriber-side place-alert evaluation, which
   * this function performs for every accepted location. Accepting a member
   * location and evaluating it are one call, so no path can do the first without
   * the second.
   */
  const acceptMemberLocation = (
    circleId: string,
    userId: string,
    authTsMs: number | null | undefined,
    point: EvaluablePoint,
  ): boolean => {
    // This account is never a member location here: its own position is the
    // personal feed alone (the decoder drops such a row too).
    if (sameId(userId, signedInUserId())) return false;
    const key = pointKey(circleId, userId);
    const accept = (): boolean => {
      if (authTsMs == null || !Number.isFinite(authTsMs)) return true;
      if (userId === 'self' || circleId === SELF_CIRCLE_ID) return true;
      // A fix timed beyond the clock skew isn't taken, so one far-future fix
      // can't hold every genuine one out; nor does a high-water kept from
      // before this bound (read as none).
      const bound = Date.now() + MAX_FUTURE_SKEW_MS;
      if (authTsMs > bound) return false;
      const kept = lastAcceptedTs.get(key);
      const lastTs = kept !== undefined && kept > bound ? undefined : kept;
      if (lastTs !== undefined && authTsMs <= lastTs) return false;
      lastAcceptedTs.set(key, authTsMs);
      return true;
    };
    const accepted = accept();
    // Subscriber-side place alerts are fed from here, in the same call that
    // applies the replay guard, rather than from a separate step beside each call
    // site: a caller cannot accept a member location without also handing it to
    // evaluation, as a background path easily forgets to. Fed after the guard so
    // a replayed envelope can never forge a crossing (same ordering as
    // track-ios).
    if (accepted) {
      // Remember what we accepted so the other path can carry it forward when
      // the guard drops its decrypt of this same envelope (see lastAcceptedPoint).
      lastAcceptedPoint.set(key, { ...point });
      try {
        evaluateLocation(userId, {
          latitude: point.lat,
          longitude: point.lng,
          timestamp: point.timestampMs,
          accuracyMeters: point.accuracyMeters,
          allowAlertsOnMe: point.allowAlertsOnMe,
          zoneLocked: point.zoneLocked,
        });
      } catch (err) {
        // Evaluation must never break location display.
        console.warn('[LocationsStore] place-alert evaluation failed:', errorLine(err));
      }
    }
    return accepted;
  };

  /**
   * The point this member's guard last accepted in this circle, whichever path
   * accepted it. A caller whose own decrypt was dropped by the guard uses this to
   * keep displaying the member instead of treating them as location-less: the
   * drop means "already have this point", not "no point".
   */
  const lastAcceptedLocation = (
    circleId: string,
    userId: string,
  ): EvaluablePoint | undefined => lastAcceptedPoint.get(pointKey(circleId, userId));

  /**
   * One row's word on how to show this member in this circle: the radius, in
   * metres, of the area to draw instead of their pin, or null for a pin. Every
   * row read for a member goes through here, whichever point ends up shown for
   * them (the row's own, or one carried forward), so the size kept is the
   * largest seen and is forgotten as soon as a row says they are not
   * approximate.
   */
  const approximateArea = (circleId: string, userId: string, sharing: RowSharing): number | null =>
    approximateAreas.areaFor(pointKey(circleId, userId), sharing);

  /**
   * The point to show for a member's fix by one row's word. Under
   * "approximate", a point that lies on no sender's grid (their last exact
   * fix, labelled approximate before their phone learned of the switch) is
   * never shown as it came: it is snapped once, with the senders' formula,
   * and kept for that fix. Every point shown for a member goes through here,
   * a carried one included (the guard's own memory holds the point as it
   * came).
   */
  const approximatePoint = (circleId: string, userId: string, fix: ShownFix, sharing: RowSharing): { lat: number; lng: number } =>
    approximateAreas.pointFor(pointKey(circleId, userId), fix, sharing);

  /**
   * One read's `last_known` rows for `circleId`, in place of what the circle's
   * last read gave (replaced, never append: an empty or absent array clears it).
   * Only a row that opens under the circle's current key is kept, so after a
   * rotation the marker goes and "Location sharing off" stays. Never through
   * acceptMemberLocation: not the guard's high-water, not place-alert input, not
   * `memberLocations`. The personal feed has none. Shared by both paths that
   * read /locations/latest, like the guard.
   */
  const noteFrozenRows = async (circleId: string, rows: unknown): Promise<void> => {
    const key = canonicalIdOrNull(circleId);
    if (!key || circleId === SELF_CIRCLE_ID) return;
    const byMember = new Map<string, FrozenLocation>();
    for (const row of Array.isArray(rows) ? (rows as LocationApiResponse[]) : []) {
      const decoded = await decodeLocationRow(circleId, row, signedInUserId(), fetchSessionKey);
      if (decoded.kind === 'drop' || !decoded.row.current) continue;
      const d = decoded.row;
      const shown = approximatePoint(circleId, d.userId, { lat: d.lat, lng: d.lng, timestampMs: d.timestampMs }, d.sharing);
      byMember.set(d.userId, {
        lat: shown.lat,
        lng: shown.lng,
        timestamp: new Date(d.timestampMs),
        areaRadiusMeters: approximateArea(circleId, d.userId, d.sharing),
      });
    }
    setFrozenLocations((prev) => new Map(prev).set(key, byMember));
  };

  /** Every frozen last location `circleId`'s last read served, by member (tracked). */
  const frozenIn = (circleId: string | null | undefined): ReadonlyMap<string, FrozenLocation> => {
    const circle = canonicalIdOrNull(circleId);
    return (circle && frozenLocations().get(circle)) || new Map();
  };

  /** The frozen last location `circleId`'s last read served for this member, or null. */
  const frozenLocation = (circleId: string | null | undefined, userId: string): FrozenLocation | null => {
    const member = canonicalIdOrNull(userId);
    return member ? frozenIn(circleId).get(member) ?? null : null;
  };

  /**
   * Fetch latest locations for a circle
   */
  const fetchLatestLocations = async (circleId: string): Promise<Map<string, MemberLocation>> => {
    if (!hasCircleKey(circleId)) {
      console.warn('[LocationsStore] No circle key available for:', circleId);
      return new Map();
    }

    try {
      const response = await apiGet<{ locations: LocationApiResponse[]; last_known?: LocationApiResponse[]; key_rotation?: any }>(`/api/v1/circles/${circleId}/locations/latest`);

      if (!isApiSuccess(response)) {
        console.error(`[LocationsStore] Failed to fetch locations: ${response.error}`);
        notePositionsRead(circleId, false);
        return new Map();
      }
      notePositionsRead(circleId, true);

      // Snapshot the currently displayed locations so a dropped (replayed)
      // envelope can carry the member's last good position forward instead of
      // making their marker vanish. /locations/latest returns at most one row
      // per member, so this rebuilt map is authoritative for the tick.
      const prev = memberLocations();
      const locations = new Map<string, MemberLocation>();
      const me = signedInUserId();
      const tally = { notAUuid: 0, history: 0, future: 0 };
      /** Keep the member's previously displayed point (or the one the guard last accepted), not this row's. */
      const carry = (d: DecodedLocation, areaRadiusMeters: number | null) => {
        if (locations.has(d.userId)) return;
        const prevLoc = prev.get(d.userId);
        const acceptedPt = prevLoc ? null : lastAcceptedLocation(circleId, d.userId);
        const carried = prevLoc
          ? { lat: prevLoc.lat, lng: prevLoc.lng, timestamp: prevLoc.timestamp }
          : acceptedPt
            ? { lat: acceptedPt.lat, lng: acceptedPt.lng, timestamp: new Date(acceptedPt.timestampMs) }
            : null;
        if (carried) {
          const shown = approximatePoint(circleId, d.userId, { lat: carried.lat, lng: carried.lng, timestampMs: carried.timestamp.getTime() }, d.sharing);
          locations.set(d.userId, { userId: d.userId, ...carried, ...shown, isLive: isLocationLive(carried.timestamp), areaRadiusMeters });
        }
      };
      for (const loc of response.data.locations) {
        const decoded = await decodeLocationRow(circleId, loc, me, fetchSessionKey);
        if (decoded.kind === 'drop') {
          if (decoded.reason === 'not-a-uuid') tally.notAUuid++;
          continue;
        }
        const d = decoded.row;
        // The row's word on how to show the member holds whichever point is
        // shown: the server's latest, not part of the sealed payload.
        const areaRadiusMeters = approximateArea(circleId, d.userId, d.sharing);

        // History: opened under a key version this browser doesn't seal
        // under, so never live, never a "last seen", never alert input. The
        // point accepted before stays, ageing as usual.
        if (!d.current) {
          tally.history++;
          carry(d, areaRadiusMeters);
          continue;
        }

        // Replay/reorder defense (shared with the discrete-refresh path via
        // acceptMemberLocation): the payload timestamp is authenticated (inside
        // the AEAD) so the server can't forge it, but it can replay or reorder an
        // old sealed envelope. Never let a member's marker move backward in
        // authenticated time, nor jump past the clock skew. Self and the
        // unauthenticated new Date() fallback are exempt (handled inside the
        // helper).
        const authTsMs = d.timestampAuthenticated ? d.timestampMs : null;
        if (authTsMs !== null && authTsMs > Date.now() + MAX_FUTURE_SKEW_MS) tally.future++;
        if (!acceptMemberLocation(circleId, d.userId, authTsMs, {
          lat: d.lat,
          lng: d.lng,
          timestampMs: d.timestampMs,
          accuracyMeters: d.accuracy,
          allowAlertsOnMe: d.allowAlertsOnMe,
          zoneLocked: d.zoneLocked,
        })) {
          // Stale replay/reorder: keep the previously displayed position for this
          // member rather than moving the marker backward. Fall back to the point
          // the shared guard last accepted: on first load / circle switch `prev` is
          // empty, and the drop may simply mean the discrete path (fetchMembers)
          // decrypted this same envelope microseconds earlier.
          carry(d, areaRadiusMeters);
          continue;
        }

        const timestamp = new Date(d.timestampMs);
        const shown = approximatePoint(circleId, d.userId, { lat: d.lat, lng: d.lng, timestampMs: d.timestampMs }, d.sharing);
        locations.set(d.userId, {
          userId: d.userId,
          lat: shown.lat,
          lng: shown.lng,
          timestamp,
          isLive: isLocationLive(timestamp),
          areaRadiusMeters,
        });
      }
      const line = tallyLine('the circle poll', tally);
      if (line) console.warn(line);

      await noteFrozenRows(circleId, response.data.last_known);
      setMemberLocations(locations);
      return locations;
    } catch (err) {
      console.error('[LocationsStore] fetchLatestLocations error:', errorLine(err));
      notePositionsRead(circleId, false);
      return new Map();
    }
  };

  /**
   * Fetch personal location (self-tracking)
   */
  const fetchPersonalLocation = async (): Promise<LocationPoint | null> => {
    if (!hasCircleKey(SELF_CIRCLE_ID)) {
      console.log('[LocationsStore] No self key available');
      return null;
    }

    try {
      const response = await apiGet<{ locations: LocationApiResponse[]; key_rotation?: any }>(`/api/v1/circles/${SELF_CIRCLE_ID}/locations/latest`);

      if (!isApiSuccess(response) || response.data.locations.length === 0) {
        return null;
      }

      // Get the most recent location: one this account sealed under the
      // personal key in use (a personal row opens only with this
      // account's own session keys).
      for (const loc of response.data.locations) {
        const decoded = await decodeLocationRow(SELF_CIRCLE_ID, loc, null, fetchSessionKey);
        const decrypted = decoded.kind === 'row' && decoded.row.current
          ? { lat: decoded.row.lat, lng: decoded.row.lng, timestamp: new Date(decoded.row.timestampMs) }
          : null;
        if (decrypted) {
          const location = {
            lat: decrypted.lat,
            lng: decrypted.lng,
            timestamp: decrypted.timestamp,
          };
          setPersonalLocation(location);
          // The self case for place alerts ("tell me when I get home"). On the web
          // this fix is never the browser's own: the browser's position is read
          // only to place a privacy zone on the map (PrivacyZonesModal), never to
          // share it. "Personal location" is the fix the user's phone uploaded to
          // the self circle. Evaluating it here still satisfies the model (local
          // geometry on data this device already decrypts), but its freshness is
          // bounded by the phone's upload cadence, not by anything the browser
          // controls.
          evaluateSelfLocation({
            latitude: decrypted.lat,
            longitude: decrypted.lng,
            timestamp: decrypted.timestamp.getTime(),
          });
          return location;
        }
      }

      return null;
    } catch (err) {
      console.error('[LocationsStore] fetchPersonalLocation error:', errorLine(err));
      return null;
    }
  };

  /**
   * Keep the circle's member locations current on the open map's rhythm
   * (lib/visibleRefresh): at once, every 30 s while the tab is visible, at once
   * again when it comes back, nothing while it is hidden. There is no setting.
   */
  const startPolling = (circleId: string) => {
    // Stop any existing polling
    stopPolling();

    currentPollingCircleId = circleId;
    setIsPolling(true);
    stopRefresh = refreshWhileVisible(() => {
      if (currentPollingCircleId) void fetchLatestLocations(currentPollingCircleId);
    });

    console.log(`[LocationsStore] Started polling for circle: ${circleId} (while the tab is visible)`);
  };

  /**
   * Stop polling for location updates
   */
  const stopPolling = () => {
    const wasPolling = stopRefresh !== null;
    stopRefresh?.();
    stopRefresh = null;
    currentPollingCircleId = null;
    setIsPolling(false);
    if (wasPolling) {
      console.log('[LocationsStore] Stopped polling');
    }
  };

  /**
   * Combine member data with locations
   */
  const getMembersWithLocations = (
    members: Array<{ id: string; name: string; lastSeen: string; isOnline: boolean; role?: 'owner' | 'admin' | 'member' }>
  ): MemberWithLocation[] => {
    const locations = memberLocations();
    return members.map((m) => {
      const loc = locations.get(m.id);
      return {
        ...m,
        lat: loc?.lat,
        lng: loc?.lng,
        locationTimestamp: loc?.timestamp,
        isLive: loc?.isLive,
      };
    });
  };

  /**
   * Clear all location data
   */
  const clearLocations = () => {
    stopPolling();
    setMemberLocations(new Map());
    setPersonalLocation(null);
    setError(null);
    // Drop the replay-guard timestamps so a following session can't inherit a
    // previous account's last-accepted timestamps (which would wrongly reject
    // that user's genuine locations). The accepted-point map is per-session state
    // for the same reason, and holds decrypted coordinates, so it must not
    // outlive the session either.
    lastAcceptedTs.clear();
    lastAcceptedPoint.clear();
    // The frozen last locations are decrypted coordinates too.
    setFrozenLocations(new Map());
    // Whom this session saw sharing an approximate location, and how widely.
    approximateAreas.clear();
    // Same reasoning for place-alert state: it holds the previous account's place
    // ids, member ids and in/out state. Cleared here rather than in authStore's
    // logout because this function is already the one place logout calls to drop
    // per-session location state.
    clearPlaceAlertState();
    // And the "needs attention" alerts: who asked and where they were, opened here.
    needsAttentionStore.clear();
  };

  // Cleanup on unmount
  onCleanup(() => {
    stopPolling();
  });

  return {
    // State (read-only)
    memberLocations,
    personalLocation,
    isLoading,
    isPolling,
    error,
    positionsFailedFor,
    frozenIn,
    frozenLocation,

    // Actions
    notePositionsRead,
    fetchLatestLocations,
    noteFrozenRows,
    fetchPersonalLocation,
    startPolling,
    stopPolling,
    getMembersWithLocations,
    clearLocations,

    // Helpers
    isLocationLive,
    // Replay/reorder guard shared with discrete decrypt paths (e.g. MapView).
    acceptMemberLocation,
    lastAcceptedLocation,
    // The area drawn instead of a pin while a member shares an approximate
    // location, and the point at its centre.
    approximateArea,
    approximatePoint,
  };
}

// Export singleton store
export const locationsStore = createRoot(createLocationsStore);
