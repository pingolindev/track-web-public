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
 * Places store: manages saved places (geofences)
 *
 * Places are encrypted locations that can be:
 * - Personal places (circle_id = null), encrypted with self key
 * - Circle places (circle_id = uuid), encrypted with circle key
 */

import { createSignal, createRoot } from 'solid-js';
import {
  hasCircleKeyInUse,
  hasCircleKey,
  encryptDataV2,
  decryptDataV2,
  SELF_CIRCLE_ID,
  generatePlaceKey,
  wrapPlaceKey,
  unwrapPlaceKey,
  encryptWithPlaceKeyV2,
  decryptWithPlaceKeyV2,
} from '../lib/crypto';
import { rowsWithUniqueIds } from '../lib/canonicalId';
import { countsAsMove, movedAtFor } from '../lib/placeAlertRules';
import { forgetPlace } from '../lib/placeAlertLedger';
import { appWords } from '../lib/i18n/appWords';
import { apiGet, apiPost, apiPut, apiDelete, isApiSuccess, formatApiError } from '../lib/apiClient';
import { awaitCircleKey, notOpenHere, PERSONAL_NOT_OPEN_HERE } from '../lib/circleKeyHeal';
import { limitFromResponse, type LimitInfo } from '../lib/limits';
import { lines } from '../lib/pending/lines';
import { refusal } from '../lib/pending/live';
import { mayHaveGoneOut, type RunContext } from '../lib/pending/model';
import { KEPT, catchUpDelays, circleLabel, circleListState, keepInstead, registerPendingKind, tooManyText } from './pendingChanges';
import { authStore } from './auth';
import { errorLine } from '../lib/errorLine';

/** The save's tries of a new place's share after the first, while unanswered (shareNotDone). */
export const SHARE_RETRY_MS = [2_000, 5_000];

// Types
export interface Place {
  id: string;
  circleId: string | null;
  name: string;
  address: string | null;
  notes: string | null;
  lat: number;
  lng: number;
  radiusMeters: number;
  icon: string | null;
  color: string | null;
  /** Server-maintained: true iff an active alert subscription targets this place.
   *  The alert-area ring is drawn only when this is set ("an alert turns it on"). */
  alertsEnabled: boolean;
  createdDayBucket: number;
  updatedDayBucket: number;
  /** Whether this account owns the place: only its owner can move it. False when the list doesn't say. */
  isOwner: boolean;
  /** When this version of the place was written, by its writer's clock (in the sealed location); null when it doesn't say. */
  writtenAt: number | null;
  /** Circle IDs this place is shared with (envelope encryption) */
  sharedCircles: string[];
  /** Path B per-place symmetric key (hex), cached in-memory after the
   *  envelope is unwrapped. Lets share/edit avoid an extra unwrap
   *  round-trip. Only populated for places the user owns (wrap came
   *  from places.wrapped_key, not via a place_shares row). */
  placeKey?: string;
  /** Set when this place arrived via a place_shares row (another
   *  circle member shared it with the user). Holds the circle ID
   *  the wrap came through. Lets the UI render a "Shared via
   *  <circle>" badge so received shares are visually distinct from
   *  the user's own places. NULL when the user owns the place. */
  wrapViaCircle?: string;
  /** Pseudonymous owner user id, surfaced by the server only on
   *  share-recipient reads (alongside wrapViaCircle). The client
   *  resolves it against the circle's members list to render
   *  "Shared by <member name>" attribution. */
  ownerUserId?: string;
}

interface EncryptedBlob {
  nonce: string;
  ciphertext: string;
}

/** A place row as the server lists it (undecrypted), for the runner's re-checks. */
export type PlaceRow = PlaceApiResponse;

interface PlaceApiResponse {
  id: string;
  circle_id: string | null;
  encrypted_name: EncryptedBlob;
  encrypted_address?: EncryptedBlob;
  encrypted_notes?: EncryptedBlob;
  encrypted_location: EncryptedBlob;
  radius_meters: number;
  icon: string | null;
  color: string | null;
  alerts_enabled?: boolean;
  created_day_bucket: number;
  updated_day_bucket: number;
  shared_circles?: string[];
  /** Path B: place_key wrapped under the recipient's key. Hex. */
  wrapped_key?: string;
  wrapped_key_nonce?: string;
  /** Set when wrapped_key came from a place_shares row (not the
   *  owner-side wrap). Tells the client which circle key to unwrap
   *  with. */
  wrap_via_circle?: string;
  /** Whether the requester owns the place. */
  is_owner?: boolean;
  /** Pseudonymous owner id, only set by the server when the
   *  requester is a share recipient, never on owner-only reads. */
  user_id?: string;
}

interface CreatePlaceRequest {
  /** Restore only: see `createPlace`'s `id`. */
  id?: string;
  circle_id?: string;
  encrypted_name: EncryptedBlob;
  encrypted_address?: EncryptedBlob;
  encrypted_notes?: EncryptedBlob;
  encrypted_location: EncryptedBlob;
  radius_meters: number;
  icon?: string;
  color?: string;
  encrypted_user_id?: EncryptedBlob;
  /** Path B owner-side wrap of the per-place key under the user's
   *  self-key. Required for new-model personal places. */
  wrapped_key?: string;
  wrapped_key_nonce?: string;
}

// Available place icons (matches track-android); their names are keys (places.icon_*).
export const PLACE_ICONS = [
  // Row 1
  { id: 'home', labelKey: 'places.icon_home', emoji: '🏠' },
  { id: 'work', labelKey: 'places.icon_work', emoji: '🏢' },
  { id: 'school', labelKey: 'places.icon_school', emoji: '🏫' },
  { id: 'gym', labelKey: 'places.icon_gym', emoji: '🏋️' },
  { id: 'restaurant', labelKey: 'places.icon_restaurant', emoji: '🍽️' },
  { id: 'coffee', labelKey: 'places.icon_coffee', emoji: '☕' },
  // Row 2
  { id: 'shopping', labelKey: 'places.icon_shopping', emoji: '🛒' },
  { id: 'medical', labelKey: 'places.icon_medical', emoji: '🏥' },
  { id: 'park', labelKey: 'places.icon_park', emoji: '🌳' },
  { id: 'bar', labelKey: 'places.icon_bar', emoji: '🍺' },
  { id: 'gas', labelKey: 'places.icon_gas', emoji: '⛽' },
  { id: 'airport', labelKey: 'places.icon_airport', emoji: '✈️' },
  // Row 3
  { id: 'hotel', labelKey: 'places.icon_hotel', emoji: '🏨' },
  { id: 'parking', labelKey: 'places.icon_parking', emoji: '🅿️' },
  { id: 'church', labelKey: 'places.icon_church', emoji: '⛪' },
  { id: 'library', labelKey: 'places.icon_library', emoji: '📚' },
  { id: 'star', labelKey: 'places.icon_star', emoji: '⭐' },
  { id: 'heart', labelKey: 'places.icon_heart', emoji: '❤️' },
] as const;

// Default place colors (matches track-android)
export const PLACE_COLORS = [
  '#F44336', // Red
  '#E91E63', // Pink
  '#9C27B0', // Purple
  '#2196F3', // Blue (default)
  '#009688', // Teal
  '#4CAF50', // Green
  '#FF9800', // Orange
] as const;

function createPlacesStore() {
  // State
  const [places, setPlaces] = createSignal<Place[]>([]);
  const [isLoading, setIsLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Structured subscription-gate info (402 with error_code/quota) from the most
  // recent gated action; set alongside `error`, consumed by LimitPrompt.
  const [limitError, setLimitError] = createSignal<LimitInfo | null>(null);
  /** The server's error code for the last failed create (`place_already_exists`, `place_id_taken`, …). */
  const [errorCode, setErrorCode] = createSignal<string | null>(null);

  /**
   * Decrypt a place response. Handles three cases:
   *   1. Path B owner read (wrapped_key present, wrap_via_circle null):
   *      unwrap place_key via self-key, decrypt fields with place_key.
   *   2. Path B share read (wrapped_key present, wrap_via_circle set):
   *      unwrap place_key via that circle's key, decrypt fields.
   *   3. Legacy circle-key-direct row (no wrapped_key): decrypt fields
   *      under the place's circle (or self for personal) key.
   */
  const decryptPlace = (response: PlaceApiResponse): Place | null => {
    // Case (1) and (2): Path B envelope
    let placeKey: string | null = null;
    if (response.wrapped_key && response.wrapped_key_nonce) {
      const wrapTarget = response.wrap_via_circle ?? SELF_CIRCLE_ID;
      if (!hasCircleKey(wrapTarget)) {
        console.warn('[PlacesStore] Missing wrap-target key:', wrapTarget);
        return null;
      }
      try {
        placeKey = unwrapPlaceKey(wrapTarget, response.wrapped_key, response.wrapped_key_nonce);
      } catch (err) {
        console.warn('[PlacesStore] unwrapPlaceKey failed:', errorLine(err));
        // Fall through to legacy decrypt: server might have populated
        // wraps for some forward-compat reason but the row is actually
        // legacy circle-key-direct.
      }
    }

    // Legacy fallback target key
    const keyId = response.circle_id || SELF_CIRCLE_ID;
    if (placeKey === null && !hasCircleKey(keyId)) {
      console.warn('[PlacesStore] No key available for:', keyId);
      return null;
    }

    const decryptField = (blob: EncryptedBlob, label: string): string | null => {
      try {
        if (placeKey) return decryptWithPlaceKeyV2(placeKey, blob, label);
        return decryptDataV2(keyId, blob, label);
      } catch (err) {
        console.warn('[PlacesStore] Failed to decrypt', label, 'for', response.id, errorLine(err));
        return null;
      }
    };

    try {
      const name = decryptField(response.encrypted_name, 'name');
      if (name === null) return null;
      const address = response.encrypted_address ? decryptField(response.encrypted_address, 'address') : null;
      const notes = response.encrypted_notes ? decryptField(response.encrypted_notes, 'notes') : null;
      const locationJson = decryptField(response.encrypted_location, 'location');
      if (locationJson === null) return null;
      const location = JSON.parse(locationJson);

      // Handle both formats for cross-platform compatibility:
      // - Web uses: { lat, lng }
      // - Android SDK uses: { latitude, longitude, altitude, speed, heading, accuracy, timestamp, ... }
      const lat = location.lat ?? location.latitude;
      const lng = location.lng ?? location.longitude;

      if (lat === undefined || lng === undefined) {
        console.error('[PlacesStore] Invalid location format:', response.id);
        return null;
      }

      return {
        id: response.id,
        circleId: response.circle_id,
        name,
        address,
        notes,
        lat,
        lng,
        radiusMeters: response.radius_meters,
        icon: response.icon,
        color: response.color,
        alertsEnabled: response.alerts_enabled ?? false,
        createdDayBucket: response.created_day_bucket,
        updatedDayBucket: response.updated_day_bucket,
        isOwner: response.is_owner === true,
        writtenAt: typeof location.timestamp === 'number' ? location.timestamp : null,
        sharedCircles: response.shared_circles ?? [],
        // Cache placeKey only for owner reads. Share reads got a
        // place_key valid via the circle-side wrap, but the user
        // isn't the owner so we don't persist the key locally.
        placeKey: placeKey && response.wrap_via_circle == null ? placeKey : undefined,
        wrapViaCircle: response.wrap_via_circle ?? undefined,
        ownerUserId: response.user_id ?? undefined,
      };
    } catch (err) {
      console.error('[PlacesStore] Failed to decrypt place:', errorLine(err));
      return null;
    }
  };

  /** The places in a list reply this browser can open. */
  const openedPlaces = (rows: PlaceApiResponse[]): Place[] => {
    // A place id served more than once names no place: every row with it goes.
    const decryptedPlaces: Place[] = [];
    for (const place of rowsWithUniqueIds(rows, 'the place list')) {
      const decrypted = decryptPlace(place);
      if (decrypted) {
        decryptedPlaces.push(decrypted);
      }
    }
    return decryptedPlaces;
  };

  /**
   * Latest-started wins among the reads of the whole list (fetchPlaces,
   * rereadPlaces): each takes a number when it starts, and sets the list only
   * if no read started after it has set it. A read that lands late never puts
   * back a list from before a newer read, such as one without a place just
   * made (createPlace's list is its own read, started once the place is saved).
   */
  let listReadsStarted = 0;
  let listSetBy = 0;

  /**
   * Each place's centre as this page last knew it, kept apart from the list: a
   * place that drops out of one read (its key not here yet) and comes back
   * moved is still seen to have moved. A place met for the first time hasn't.
   */
  const centres = new Map<string, { lat: number; lng: number }>();
  let placeMoved: (place: Place, movedAt: number) => void = () => {};

  /**
   * Every place that comes into the list goes through here, before the list is
   * set. One whose centre moved since this page last knew it: what the alerts
   * believed about people there is forgotten, and whoever listens is told. The
   * server doesn't say so (it can't tell a move from a rename): each page
   * finds out by itself.
   */
  const noteCentres = (list: Place[]): void => {
    const now = Date.now();
    for (const place of list) {
      const known = centres.get(place.id);
      centres.set(place.id, { lat: place.lat, lng: place.lng });
      if (!known || !countsAsMove(known, place, place.radiusMeters)) continue;
      const movedAt = movedAtFor(place.writtenAt, now);
      forgetPlace(place.id, movedAt);
      placeMoved(place, movedAt);
    }
  };

  /** Who hears of a place that moved (App.tsx: the notice for its watchers). */
  const onPlaceMoved = (listener: (place: Place, movedAt: number) => void): void => {
    placeMoved = listener;
  };

  /**
   * `next` with every place that is as it was kept as the same object, and the
   * same list when nothing changed: the list is read every two minutes, and a
   * read that changed nothing must not redraw the map and the sidebar.
   */
  const keepUnchanged = (next: Place[]): Place[] => {
    const prev = places();
    const byId = new Map(prev.map((p) => [p.id, p]));
    const kept = next.map((p) => {
      const was = byId.get(p.id);
      return was && JSON.stringify(was) === JSON.stringify(p) ? was : p;
    });
    return kept.length === prev.length && kept.every((p, i) => p === prev[i]) ? prev : kept;
  };

  /** Set the list that read number `read` brought, unless a read started after it has set the list; the list set, or null. */
  const setListRead = (read: number, rows: PlaceApiResponse[]): Place[] | null => {
    if (read < listSetBy) return null;
    const list = keepUnchanged(openedPlaces(rows));
    listSetBy = read;
    noteCentres(list);
    setPlaces(list);
    return list;
  };

  /**
   * Fetch all places. `quiet`: a run of the runner's reads them and leaves
   * this store's error as it is: no one tapped anything, and a dialog open
   * meanwhile shows the store's error.
   */
  const fetchPlaces = async (opts?: { quiet?: boolean }): Promise<Place[]> => {
    const read = ++listReadsStarted;
    setIsLoading(true);
    if (!opts?.quiet) setError(null);

    try {
      const response = await apiGet<PlaceApiResponse[]>('/api/v1/places');

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      // A newer read set the list already: that list is the answer.
      return setListRead(read, response.data) ?? places();
    } catch (err) {
      const message = formatApiError(err);
      // An older read's failure says nothing about the list a newer read set.
      if (read > listSetBy && !opts?.quiet) setError(message);
      console.error('[PlacesStore] fetchPlaces error:', errorLine(err));
      return [];
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * The list read again unasked: every two minutes on the open map, so a place moved on another
   * device is found (pages/MapView.tsx), and for a notification about a place this page hasn't read
   * yet (stores/namedNotifications.ts). The list on success, and nothing else. The error is the
   * edit form's and a restore's, so a read in the background neither clears nor sets it; a failed
   * read keeps the list.
   */
  const rereadPlaces = async (): Promise<void> => {
    const read = ++listReadsStarted;
    const response = await apiGet<PlaceApiResponse[]>('/api/v1/places');
    if (isApiSuccess(response)) setListRead(read, response.data);
  };

  /** Numbers a read of the places that starts now, among this store's own. */
  const beginRead = (): number => ++listReadsStarted;

  /**
   * One row of a whole list a re-check just read, opened as fetchPlaces opens
   * it, and kept in this store's list: the change's run then edits exactly the
   * place as the server has it now. `read` is the number the re-check took
   * before it read (`beginRead`): a row from before this page's own save is
   * opened and not kept, or the place would go back to where it was.
   */
  const readPlaceRow = (row: PlaceApiResponse, read: number): Place | null => {
    const place = decryptPlace(row);
    if (place && read >= listSetBy) {
      noteCentres([place]);
      setPlaces((prev) => (prev.some((p) => p.id === place.id) ? prev.map((p) => (p.id === place.id ? place : p)) : [...prev, place]));
    }
    return place;
  };

  /**
   * Create a new place
   */
  const createPlace = async (params: {
    name: string;
    lat: number;
    lng: number;
    radiusMeters: number;
    address?: string;
    notes?: string;
    icon?: string;
    color?: string;
    circleId?: string;
    userId?: string; // Required for circle places
    /**
     * Restore only: the place's original id, from a backup.
     *
     * Normal creates omit it and the server mints one. Supplying it is what
     * makes restoring the same backup twice converge instead of duplicating
     * every place: the insert is ON CONFLICT (id) DO NOTHING and a collision
     * answers 409, which a restore reads as "already there".
     */
    id?: string;
  }): Promise<string | null> => {
    setLimitError(null);
    setErrorCode(null);
    // Path B: places are personal-by-default. circleId on params is
    // honored only for legacy direct-circle creates; the new envelope
    // path always creates a personal (circle_id=null) place + per-place
    // key, and circle visibility is controlled separately via shares.
    // Existing callers passing circleId fall through to the legacy
    // path until the migration converts them.
    const usePathB = !params.circleId;

    if (usePathB) {
      // Need self-key to wrap the place_key for the owner.
      if (!(await awaitCircleKey(SELF_CIRCLE_ID))) {
        setError(PERSONAL_NOT_OPEN_HERE);
        return null;
      }
      try {
        const placeKey = generatePlaceKey();
        const encryptedName = encryptWithPlaceKeyV2(placeKey, params.name, "name");
        const encryptedAddress = params.address
          ? encryptWithPlaceKeyV2(placeKey, params.address, "address")
          : undefined;
        const locationData = JSON.stringify({
          latitude: params.lat,
          longitude: params.lng,
          altitude: null,
          speed: null,
          heading: null,
          accuracy: null,
          timestamp: Date.now(),
          batteryLevel: null,
          isCharging: false,
        });
        const encryptedLocation = encryptWithPlaceKeyV2(placeKey, locationData, "location");
        const encryptedNotes = params.notes
          ? encryptWithPlaceKeyV2(placeKey, params.notes, "notes")
          : undefined;

        const ownerWrap = wrapPlaceKey(SELF_CIRCLE_ID, placeKey);

        const request: CreatePlaceRequest = {
          ...(params.id ? { id: params.id } : {}),
          circle_id: undefined, // explicit null for personal
          encrypted_name: encryptedName,
          encrypted_address: encryptedAddress,
          encrypted_notes: encryptedNotes,
          encrypted_location: encryptedLocation,
          radius_meters: params.radiusMeters,
          icon: params.icon,
          color: params.color,
          wrapped_key: ownerWrap.wrappedKey,
          wrapped_key_nonce: ownerWrap.wrappedKeyNonce,
        };

        const response = await apiPost<string>('/api/v1/places', request);
        if (!isApiSuccess(response)) {
          setLimitError(limitFromResponse(response));
          setErrorCode(response.errorCode ?? null);
          throw new Error(response.error);
        }

        // Refresh places list. fetchPlaces will pull the new place
        // back through decryptPlace which caches placeKey on the entity.
        await fetchPlaces();
        return response.data;
      } catch (err) {
        const message = formatApiError(err);
        setError(message);
        console.error('[PlacesStore] createPlace (Path B) error:', errorLine(err));
        return null;
      }
    }

    // Legacy path: explicit circle_id was supplied. Encrypts directly
    // under the circle key. Removed once existing callers migrate to
    // personal-then-share.
    const keyId = params.circleId!;
    if (!(await awaitCircleKey(keyId))) {
      setError(notOpenHere(keyId));
      return null;
    }
    try {
      const encryptedName = encryptDataV2(keyId, params.name, 'name');

      let encryptedAddress: EncryptedBlob | undefined;
      if (params.address) {
        encryptedAddress = encryptDataV2(keyId, params.address, 'address');
      }

      const locationData = JSON.stringify({
        latitude: params.lat,
        longitude: params.lng,
        altitude: null,
        speed: null,
        heading: null,
        accuracy: null,
        timestamp: Date.now(),
        batteryLevel: null,
        isCharging: false,
      });
      const encryptedLocation = encryptDataV2(keyId, locationData, 'location');

      let encryptedNotes: EncryptedBlob | undefined;
      if (params.notes) {
        encryptedNotes = encryptDataV2(keyId, params.notes, 'notes');
      }

      let encryptedUserId: EncryptedBlob | undefined;
      if (params.circleId && params.userId) {
        encryptedUserId = encryptDataV2(keyId, params.userId, 'user_id');
      }

      const request: CreatePlaceRequest = {
        ...(params.id ? { id: params.id } : {}),
        circle_id: params.circleId,
        encrypted_name: encryptedName,
        encrypted_address: encryptedAddress,
        encrypted_notes: encryptedNotes,
        encrypted_location: encryptedLocation,
        radius_meters: params.radiusMeters,
        icon: params.icon,
        color: params.color,
        encrypted_user_id: encryptedUserId,
      };

      const response = await apiPost<string>('/api/v1/places', request);

      if (!isApiSuccess(response)) {
        setLimitError(limitFromResponse(response));
        throw new Error(response.error);
      }

      await fetchPlaces();

      return response.data;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[PlacesStore] createPlace error:', errorLine(err));
      return null;
    }
  };

  /**
   * What the person changed, laid over the place as it is: what a save sends.
   * Its spot:
   * - none chosen: the centre it has. It is always sent, because leaving it
   *   out of some edits would tell the server which ones move a place;
   * - one chosen that counts as a move: that spot, and its address, "" when it
   *   has none: an address left out keeps the old one;
   * - one chosen within the margin: that spot. An address picked in the search
   *   goes with it; the map's own line for the point doesn't.
   */
  const laidOver = (place: Place, edit: PlaceEdit) => {
    const radiusMeters = edit.radiusMeters ?? place.radiusMeters;
    const centre = { lat: edit.lat ?? place.lat, lng: edit.lng ?? place.lng };
    const address = countsAsMove(place, centre, radiusMeters)
      ? edit.address ?? ''
      : edit.pickedOnMap ? undefined : edit.address;
    return { ...centre, address, radiusMeters, name: edit.name ?? place.name, notes: edit.notes, icon: edit.icon, color: edit.color };
  };

  /**
   * Every place read from the server now, for a save about to go out; false
   * when they can't be read. The list this page holds may be from before
   * another device moved or renamed the place, and an edit sends the whole
   * place: from a stale one, a rename would put the place back where it was.
   */
  const readBeforeSave = async (): Promise<boolean> => {
    const read = ++listReadsStarted;
    const rows = await readPlaceRows();
    if (!rows) return false;
    setListRead(read, rows);
    return true;
  };

  /**
   * Update an existing place: only what the person changed (`PlaceEdit`), never
   * the copy a dialog opened with. It is laid over the place as the server has
   * it, read just before the save; when that read fails, nothing is sent.
   */
  const updatePlace = async (
    placeId: string,
    params: PlaceEdit & { circleId?: string; userId?: string },
    /** The runner carries out an edit kept while this browser was behind. */
    run?: RunContext,
  ): Promise<boolean | typeof KEPT> => {
    // A run's (the runner's) never touches this store's error or limit: no one
    // tapped anything, and a dialog open meanwhile shows them.
    if (!run) setLimitError(null);

    // Look up the cached place so we can distinguish an envelope place (per-place
    // key, created via Path B) from a legacy circle-key-direct one, and reject
    // editing a place we only received via a share (we hold no owner key for it).
    // Not cached yet: read the places once ourselves rather than asking the
    // person to reload; fetchPlaces is what caches the place key.
    let existing = places().find(p => p.id === placeId);
    if (!existing) {
      await fetchPlaces({ quiet: !!run }).catch(() => []);
      existing = places().find(p => p.id === placeId);
    }

    // Share-received place: the editor has no owner key, so any ciphertext it
    // writes would be unreadable by the owner and other members, and writing
    // circle-key ciphertext over an envelope row bricks it. Block with a clear
    // error rather than silently corrupting the place.
    if (existing?.wrapViaCircle) {
      if (!run) setError(appWords('places.onlyEditOwn'));
      if (run) run.result = { status: 'permanent' };
      return false;
    }

    try {
      let request: CreatePlaceRequest;

      // An older place is sealed under its circle's key: that has to be here
      // first, and the wait for it comes before the read, not after.
      const keyId = params.circleId || SELF_CIRCLE_ID;
      if (existing && !existing.placeKey && !(await awaitCircleKey(keyId, run ? [] : params.circleId ? catchUpDelays() : undefined))) {
        if (run) {
          run.result = { status: 'behind' };
          return false;
        }
        if (params.circleId) {
          // Behind this circle only: what the person changed is kept, and saved
          // once this browser catches up if the place is still as they saw it.
          const kept = await keepInstead({
            circleId: params.circleId,
            kind: 'editPlace',
            inputs: { placeId, fields: changedPlaceFields(existing, laidOver(existing, params)), labels: { place: existing.name, circle: circleLabel(params.circleId) } },
            seen: placeAsShown(existing),
          });
          if (kept && 'kept' in kept) return KEPT;
          if (kept) {
            setError(tooManyText(params.circleId));
            return false;
          }
        }
        setError(notOpenHere(keyId));
        return false;
      }

      if (existing) {
        if (!(await readBeforeSave())) throw new Error(appWords('common.networkErrorTryAgain'));
        existing = places().find((p) => p.id === placeId);
      }

      const writtenAt = Date.now();
      const next = existing && laidOver(existing, params);
      const locationData = JSON.stringify({
        latitude: next?.lat,
        longitude: next?.lng,
        altitude: null,
        speed: null,
        heading: null,
        accuracy: null,
        timestamp: writtenAt,
        batteryLevel: null,
        isCharging: false,
      });

      if (existing?.placeKey && next) {
        // Envelope place (Path B): re-encrypt every field with the same per-place
        // key so decryptPlace, which prefers the unwrapped place key, round-trips.
        //
        // The key is unchanged, so we omit wrapped_key/wrapped_key_nonce: the backend
        // COALESCEs them (keeping the existing wrap) and never touches wrap_signature,
        // so the stored wrap and its signature stay mutually consistent and every
        // place_shares row stays valid. A fresh unsigned re-wrap here would change the
        // wrap while the server keeps the old signature, which would then no longer
        // match it.
        //
        // Encrypting with the circle/self key while the server keeps the
        // per-place wrap would make the place unreadable, so every field is
        // encrypted with the per-place key.
        const placeKey = existing.placeKey;
        const encryptedName = encryptWithPlaceKeyV2(placeKey, next.name, 'name');
        // `!== undefined` (not truthy): an explicit "" encrypts to a clearing empty
        // ciphertext (the server overwrites, un-setting the address), while `undefined`
        // omits the field so the server COALESCE preserves the stored value.
        const encryptedAddress = next.address !== undefined
          ? encryptWithPlaceKeyV2(placeKey, next.address, 'address')
          : undefined;
        // `!== undefined` (mirror address): a cleared note ("") encrypts to a clearing
        // empty ciphertext so the server overwrites it; `undefined` omits so the server
        // COALESCE preserves the stored note.
        const encryptedNotes = params.notes !== undefined
          ? encryptWithPlaceKeyV2(placeKey, params.notes, 'notes')
          : undefined;
        const encryptedLocation = encryptWithPlaceKeyV2(placeKey, locationData, 'location');

        request = {
          circle_id: undefined, // envelope places are personal (circle_id = null)
          encrypted_name: encryptedName,
          encrypted_address: encryptedAddress,
          encrypted_notes: encryptedNotes,
          encrypted_location: encryptedLocation,
          radius_meters: next.radiusMeters,
          icon: params.icon,
          color: params.color,
          // wrapped_key / wrapped_key_nonce intentionally omitted (same key):
          // backend COALESCE keeps the existing wrap + its matching signature.
        };
      } else if (!existing || !next) {
        // Uncached place: it isn't in the store, so we cannot tell whether it's a
        // legacy circle-key-direct row or a Path B envelope place. Since Path B is
        // the default for new places, an uncached place is most likely an envelope
        // place, and writing circle/self-key ciphertext over an envelope row
        // (whose fields are per-place-key encrypted and whose server-side wrap is
        // left untouched) bricks it: neither the owner nor any shared circle can
        // then decrypt it. Refuse rather than risk corrupting the place; the
        // caller should reload places first (fetchPlaces caches the placeKey).
        console.warn('[PlacesStore] updatePlace: refusing to edit uncached place', placeId);
        if (!run) setError(appWords('places.notReadHereUnchanged'));
        if (run) run.result = { status: 'couldNotRun' };
        return false;
      } else {
        // Genuinely legacy circle-key-direct place (cached, no per-place key and
        // not a received share). Encrypt fields directly under the circle/self key.
        const encryptedName = encryptDataV2(keyId, next.name, 'name');
        let encryptedAddress: EncryptedBlob | undefined;
        // `!== undefined` (not truthy) so a cleared address ("") is sent as a clearing
        // empty ciphertext; `undefined` still omits (server COALESCE preserves).
        if (next.address !== undefined) {
          encryptedAddress = encryptDataV2(keyId, next.address, 'address');
        }
        const encryptedLocation = encryptDataV2(keyId, locationData, 'location');
        let encryptedNotes: EncryptedBlob | undefined;
        // `!== undefined` (mirror address) so a cleared note ("") is sent as a clearing
        // empty ciphertext; `undefined` still omits (server COALESCE preserves).
        if (params.notes !== undefined) {
          encryptedNotes = encryptDataV2(keyId, params.notes, 'notes');
        }
        let encryptedUserId: EncryptedBlob | undefined;
        if (params.circleId && params.userId) {
          encryptedUserId = encryptDataV2(keyId, params.userId, 'user_id');
        }

        request = {
          circle_id: params.circleId,
          encrypted_name: encryptedName,
          encrypted_address: encryptedAddress,
          encrypted_notes: encryptedNotes,
          encrypted_location: encryptedLocation,
          radius_meters: next.radiusMeters,
          icon: params.icon,
          color: params.color,
          encrypted_user_id: encryptedUserId,
        };
      }

      await run?.beforeRequest?.();
      const response = await apiPut<void>(`/api/v1/places/${placeId}`, request);

      if (!isApiSuccess(response)) {
        if (run) run.result = refusal(response);
        if (!run) setLimitError(limitFromResponse(response));
        throw new Error(response.error);
      }
      if (run) run.result = { status: 'done' };

      // Saved: the place is there on this page at once, whatever the read below
      // brings, and it counts as a read: one that started before the save may
      // still carry the old spot, and must not put it back.
      listSetBy = ++listReadsStarted;
      const now = places().find((p) => p.id === placeId);
      if (now) {
        const saved: Place = {
          ...now,
          name: next.name,
          lat: next.lat,
          lng: next.lng,
          radiusMeters: next.radiusMeters,
          address: next.address === undefined ? now.address : next.address,
          notes: next.notes === undefined ? now.notes : next.notes,
          icon: next.icon ?? now.icon,
          color: next.color ?? now.color,
          writtenAt,
        };
        noteCentres([saved]);
        setPlaces((prev) => prev.map((p) => (p.id === placeId ? saved : p)));
      }

      // Refresh places list
      await fetchPlaces({ quiet: !!run });

      return true;
    } catch (err) {
      if (run) run.result ??= { status: 'transient', sent: false };
      const message = formatApiError(err);
      if (!run) setError(message);
      console.error('[PlacesStore] updatePlace error:', errorLine(err));
      return false;
    }
  };

  /**
   * Delete a place
   */
  const deletePlace = async (placeId: string): Promise<boolean> => {
    try {
      const response = await apiDelete<void>(`/api/v1/places/${placeId}`);

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      // Remove from local state
      setPlaces(prev => prev.filter(p => p.id !== placeId));

      return true;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[PlacesStore] deletePlace error:', errorLine(err));
      return false;
    }
  };

  /**
   * Get places for a specific circle (or personal places if circleId is null)
   */
  const getPlacesForCircle = (circleId: string | null): Place[] => {
    // Include: personal places (circleId = null), circle's own places, and places shared with this circle
    return places().filter(p =>
      p.circleId === circleId || !p.circleId ||
      (p.sharedCircles && p.sharedCircles.includes(circleId || ''))
    );
  };

  /**
   * Clear all places
   */
  const clearPlaces = () => {
    setPlaces([]);
    centres.clear();
    setError(null);
  };

  /**
   * Reorder the local places list now (optimistic, no network) so the UI and
   * its FLIP animation update immediately. Used live during a drag.
   */
  const applyLocalOrder = (placeIds: string[]): void => {
    const prev = places();
    const placeMap = new Map(prev.map(p => [p.id, p]));
    const reordered = placeIds
      .map(id => placeMap.get(id))
      .filter((p): p is Place => p !== undefined);
    const missing = prev.filter(p => !placeIds.includes(p.id));
    setPlaces([...reordered, ...missing]);
  };

  /**
   * Persist the place order to the server. Local state is assumed already
   * applied (via applyLocalOrder); returns false on failure so callers revert.
   */
  const persistOrder = async (placeIds: string[]): Promise<boolean> => {
    try {
      const response = await apiPost<void>('/api/v1/places/reorder', {
        place_ids: placeIds,
      });
      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }
      return true;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[PlacesStore] persistOrder error:', errorLine(err));
      return false;
    }
  };

  /**
   * Reorder places optimistically and persist in one call (reverts on failure).
   */
  const reorderPlaces = async (placeIds: string[]): Promise<boolean> => {
    const prev = places();
    applyLocalOrder(placeIds);
    const ok = await persistOrder(placeIds);
    if (!ok) setPlaces(prev); // revert on failure
    return ok;
  };

  /**
   * Migrate a legacy circle-key-direct place to envelope encryption.
   *
   * Mirror of track-android's migrateLegacyPlaceToEnvelope. When the
   * caller wants to share a place that was created before Path B (no
   * cached placeKey), this re-encrypts the place under a fresh per-
   * place key, wraps the place_key under the user's self-key for
   * ownership, posts the new ciphertexts + wrap via PUT, and adds a
   * place_shares row for the original circle so existing members
   * keep access.
   *
   * Returns the updated Place (with placeKey populated) on success, or
   * null when migration fails (typically: requester isn't the owner, so
   * the server rejects the PUT). Caller falls back to legacy
   * copy-on-share in that case.
   */
  const migrateLegacyPlaceToEnvelope = async (place: Place): Promise<Place | null> => {
    try {
      if (!hasCircleKeyInUse(SELF_CIRCLE_ID)) {
        console.warn('[PlacesStore] migrate: no self-key');
        return null;
      }
      const sourceKeyId = place.circleId || SELF_CIRCLE_ID;
      if (!hasCircleKeyInUse(sourceKeyId)) {
        console.warn('[PlacesStore] migrate: source key missing for', place.id);
        return null;
      }

      const placeKey = generatePlaceKey();
      const encName = encryptWithPlaceKeyV2(placeKey, place.name, "name");
      const locationData = JSON.stringify({
        latitude: place.lat,
        longitude: place.lng,
        altitude: null,
        speed: null,
        heading: null,
        accuracy: null,
        timestamp: Date.now(),
        batteryLevel: null,
        isCharging: false,
      });
      const encLocation = encryptWithPlaceKeyV2(placeKey, locationData, "location");
      const encAddress = place.address ? encryptWithPlaceKeyV2(placeKey, place.address, "address") : undefined;
      const encNotes = place.notes ? encryptWithPlaceKeyV2(placeKey, place.notes, "notes") : undefined;
      const ownerWrap = wrapPlaceKey(SELF_CIRCLE_ID, placeKey);

      // Atomic migrate endpoint: server commits the new ciphertexts
      // + owner-wrap + every per-circle share in one transaction.
      // A partial-state failure is impossible by construction
      // (the entire migration commits or nothing does), and the
      // concurrent-migration race is defended by the server's
      // `WHERE wrapped_key IS NULL` clause
      // on the UPDATE: the second concurrent migration sees rows-
      // affected = 0 and returns 409 Conflict.
      const circleShares = (place.circleId && hasCircleKeyInUse(place.circleId))
        ? [(() => {
            const w = wrapPlaceKey(place.circleId!, placeKey);
            return {
              circle_id: place.circleId!,
              wrapped_key: w.wrappedKey,
              wrapped_key_nonce: w.wrappedKeyNonce,
            };
          })()]
        : [];

      const migrateResponse = await apiPost<void>(
        `/api/v1/places/${place.id}/migrate-to-envelope`,
        {
          encrypted_name: encName,
          encrypted_address: encAddress,
          encrypted_notes: encNotes,
          encrypted_location: encLocation,
          wrapped_key: ownerWrap.wrappedKey,
          wrapped_key_nonce: ownerWrap.wrappedKeyNonce,
          circle_shares: circleShares,
        },
      );
      if (!isApiSuccess(migrateResponse)) {
        console.warn('[PlacesStore] migrate: server rejected for', place.id, migrateResponse.error);
        return null;
      }

      const migrated: Place = { ...place, placeKey };
      setPlaces((prev) => prev.map((p) => (p.id === place.id ? migrated : p)));
      return migrated;
    } catch (err) {
      console.error('[PlacesStore] migrateLegacyPlaceToEnvelope error:', errorLine(err));
      return null;
    }
  };

  /**
   * Share a place with a circle (envelope encryption: wraps the per-place key for the circle)
   */
  const sharePlaceWithCircle = async (
    placeId: string,
    circleId: string,
    wrappedKey: string,
    wrappedKeyNonce: string,
  ): Promise<boolean> => {
    try {
      const response = await apiPost<void>(`/api/v1/places/${placeId}/share`, {
        circle_id: circleId,
        wrapped_key: wrappedKey,
        wrapped_key_nonce: wrappedKeyNonce,
      });

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      // Refresh to update sharedCircles list
      await fetchPlaces();
      return true;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[PlacesStore] sharePlaceWithCircle error:', errorLine(err));
      return false;
    }
  };

  /**
   * Share one of this person's places with a circle: one more wrap of its
   * per-place key, under the circle's key (Path B). Behind that circle, it is kept
   * instead and carried out by this same function once this browser catches up:
   * `KEPT`. 'behind' when it can't be kept (refused), 'tooMany' when the circle
   * already has 20 waiting. Its request answered with a refusal: 'refused'; by the
   * rate limiter, which answers before the route runs (a 429): 'limited', not
   * stored; not answered, or a 5xx: 'unanswered' (it may have been stored).
   * `keptAsSent`: an earlier try may have gone out, so a share kept here is kept
   * marked so (shareFromSave). `quiet`: what it comes to is the caller's to say
   * (shareFromSave's own lines), so a refusal or a lost answer leaves this store's
   * error as it is. A run's is never this store's error either: no one tapped
   * anything, and a dialog open meanwhile must not show it; the runner says how a
   * kept share ended, in its own lines.
   */
  const shareWithCircle = async (
    placeId: string,
    circleId: string,
    run?: RunContext,
    opts?: { keptAsSent?: boolean; quiet?: boolean },
  ): Promise<true | typeof KEPT | 'behind' | 'tooMany' | 'refused' | 'limited' | 'unanswered' | false> => {
    if (!(await awaitCircleKey(circleId, run ? [] : catchUpDelays()))) {
      if (run) {
        run.result = { status: 'behind' };
        return false;
      }
      const kept = await keepInstead({
        circleId,
        kind: 'sharePlace',
        inputs: { placeId, labels: { place: places().find((p) => p.id === placeId)?.name, circle: circleLabel(circleId) } },
        ...(opts?.keptAsSent ? { sent: true as const } : {}),
      });
      if (kept && 'kept' in kept) return KEPT;
      return kept ? 'tooMany' : 'behind';
    }
    let place = places().find((p) => p.id === placeId);
    if (!place) {
      await fetchPlaces({ quiet: !!run }).catch(() => []);
      place = places().find((p) => p.id === placeId);
    }
    if (!place || place.wrapViaCircle) {
      // Not in the list this browser read: that alone proves nothing; the next
      // re-check decides from the whole list. Someone else's place: never ours to share.
      if (run) run.result = place ? { status: 'permanent' } : { status: 'couldNotRun' };
      return false;
    }
    // A legacy place (before per-place keys) gets its key on the way. That seals
    // the whole place again, so it starts from the place as the server has it, as
    // any save does: from an old list it would go back to where it was.
    if (!place.placeKey) {
      const fresh = await readBeforeSave();
      const now = fresh ? places().find((p) => p.id === placeId) : undefined;
      if (!now) {
        if (run) run.result = { status: 'transient', sent: false };
        else if (!opts?.quiet) setError(appWords('common.networkErrorTryAgain'));
        return false;
      }
      place = now;
    }
    if (!place.placeKey) {
      const migrated = await migrateLegacyPlaceToEnvelope(place);
      if (!migrated?.placeKey) {
        console.error('[PlacesStore] Migration failed for', place.id, '— cannot share');
        if (run) run.result = { status: 'transient', sent: false };
        return false;
      }
      place = migrated;
    }
    let wrap: { wrappedKey: string; wrappedKeyNonce: string };
    try {
      wrap = wrapPlaceKey(circleId, place.placeKey!);
    } catch {
      if (run) run.result = { status: 'behind' };
      return false;
    }
    try {
      await run?.beforeRequest?.();
    } catch {
      if (run) run.result = { status: 'transient', sent: false };
      return false;
    }
    const response = await apiPost<void>(`/api/v1/places/${placeId}/share`, {
      circle_id: circleId,
      wrapped_key: wrap.wrappedKey,
      wrapped_key_nonce: wrap.wrappedKeyNonce,
    });
    if (!isApiSuccess(response)) {
      const refused = refusal(response);
      if (run) run.result = refused;
      if (!run && !opts?.quiet) setError(formatApiError(new Error(response.error)));
      console.error('[PlacesStore] shareWithCircle error:', response.error);
      if (response.status === 429) return 'limited';
      return refused.status === 'transient' ? 'unanswered' : 'refused';
    }
    await fetchPlaces({ quiet: !!run });
    if (run) run.result = { status: 'done' };
    return true;
  };

  /**
   * A new place shared from its dialog's save (shareNotDone): the app tries
   * again, not the person. Tried, then again at 2 s and 5 s while it is
   * unanswered (no answer, a 5xx) or limited (a 429): the server upserts a
   * share, and seconds into one save are the same attempt, not a later resend.
   * Every try goes to the circle the save was for and wraps from the key in
   * use then (`shareWithCircle`), never a wrap made before the circle rotated;
   * one found behind sends nothing. The tries stop when the dialog closes
   * (`stillWanted`) or the circle leaves a whole list.
   *
   * Once any try went unanswered, it may be stored, and no later answer takes
   * that back: kept as the same `sharePlace` change, marked as maybe gone out,
   * so it is confirmed if the server stored it and dropped with its line if
   * not (its circle gone: the gone line), never sent again (the person may
   * unshare it elsewhere meanwhile): `'unanswered'`. A try found behind is
   * kept as usual (`KEPT`), marked only after such a try. `'refused'`:
   * answered with a refusal no retry changes, or its circle gone before
   * anything may have gone out. `'notKept'`: only limited, or it can't be kept
   * or sent here now (the person's own step).
   *
   * After an unanswered try, every outcome but success ends as that kept,
   * marked change (`'unanswered'`): a later refusal, a try not ready to wrap,
   * one found behind, too many waiting. The first try may have stored it, so
   * nothing may say "not shared" or ask for Save. If it can't be kept then:
   * `'unknown'`, said as neither shared nor not shared.
   *
   * What it comes to is said by the save's own line, and only by it: its tries
   * are quiet. The place's dialog shows this store's error as it is, in its "not
   * saved" box and as an alert, so a try's refusal or lost answer set there
   * would stand through the waits between the tries and beside the save's own
   * line.
   */
  const shareFromSave = async (
    placeId: string,
    circleId: string,
    stillWanted: () => boolean = () => true,
  ): Promise<true | typeof KEPT | 'tooMany' | 'refused' | 'unanswered' | 'unknown' | 'notKept'> => {
    let maybeSent = false;
    for (let i = 0; ; i++) {
      const outcome = await shareWithCircle(placeId, circleId, undefined, { keptAsSent: maybeSent, quiet: true });
      if (outcome === true) return true;
      if (maybeSent) {
        // Kept here, behind: kept marked (`keptAsSent`).
        if (outcome === KEPT) return 'unanswered';
        // Anything but another unanswered or limited try: no more tries, the kept, marked change.
        if (outcome !== 'unanswered' && outcome !== 'limited') break;
      } else {
        if (outcome === KEPT || outcome === 'tooMany' || outcome === 'refused') return outcome;
        // Behind and not keepable here, or not ready to wrap: Save is the person's step.
        if (outcome !== 'unanswered' && outcome !== 'limited') return 'notKept';
      }
      if (outcome === 'unanswered') maybeSent = true;
      if (i >= SHARE_RETRY_MS.length) break;
      await new Promise((resolve) => setTimeout(resolve, SHARE_RETRY_MS[i]));
      if (!stillWanted()) break;
      if (circleListState(circleId) === 'gone') {
        if (!maybeSent) return 'refused';
        break;
      }
    }
    if (!maybeSent) return 'notKept';
    const kept = await keepInstead({
      circleId,
      kind: 'sharePlace',
      inputs: { placeId, labels: { place: places().find((p) => p.id === placeId)?.name, circle: circleLabel(circleId) } },
      sent: true,
    });
    return kept && 'kept' in kept ? 'unanswered' : 'unknown';
  };

  /**
   * Remove sharing of a place from a circle
   */
  const unsharePlaceFromCircle = async (
    placeId: string,
    circleId: string,
  ): Promise<boolean> => {
    try {
      const response = await apiDelete<void>(`/api/v1/places/${placeId}/share/${circleId}`);

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      // Refresh to update sharedCircles list
      await fetchPlaces();
      return true;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[PlacesStore] unsharePlaceFromCircle error:', errorLine(err));
      return false;
    }
  };

  /**
   * Forget the last error, its code and any limit: a restore reads each
   * answer and clears it, so no server text it met reaches the edit form
   * (PlaceEditModal shows the store's error, raw or through the limit prompt).
   */
  const clearErrors = (): void => {
    setError(null);
    setErrorCode(null);
    setLimitError(null);
  };

  return {
    // State (read-only)
    places,
    isLoading,
    error,
    errorCode,
    limitError,
    clearErrors,

    // Actions
    fetchPlaces,
    rereadPlaces,
    onPlaceMoved,
    createPlace,
    updatePlace,
    deletePlace,
    getPlacesForCircle,
    clearPlaces,
    reorderPlaces,
    applyLocalOrder,
    persistOrder,
    sharePlaceWithCircle,
    shareWithCircle,
    shareFromSave,
    beginRead,
    readPlaceRow,
    unsharePlaceFromCircle,
    migrateLegacyPlaceToEnvelope,

    // Constants
    PLACE_ICONS,
    PLACE_COLORS,
  };
}

// Export singleton store
export const placesStore = createRoot(createPlacesStore);

/** What a person changed in a place's dialog; a field left out stays as the server has it. */
export interface PlaceEdit {
  name?: string;
  radiusMeters?: number;
  notes?: string;
  icon?: string;
  color?: string;
  /** Another spot chosen for it, and the address that goes with the spot. */
  lat?: number;
  lng?: number;
  address?: string;
  /** The spot was clicked on the map: its address is the map's line for the point, not one the person chose. */
  pickedOnMap?: boolean;
}

/** A place's fields as an edit sees them. */
type PlaceFields = {
  name: string;
  address: string;
  notes: string;
  lat: number;
  lng: number;
  radiusMeters: number;
  icon: string;
  color: string;
};

/** `seen`: the place as the person saw it when they edited it. */
function placeAsShown(p: Place): PlaceFields {
  return {
    name: p.name,
    address: p.address ?? '',
    notes: p.notes ?? '',
    lat: p.lat,
    lng: p.lng,
    radiusMeters: p.radiusMeters,
    icon: p.icon ?? '',
    color: p.color ?? '',
  };
}

/** A kept edit's inputs: only what the person changed from the place as shown. */
function changedPlaceFields(p: Place, next: { name: string; lat: number; lng: number; radiusMeters: number; address?: string; notes?: string; icon?: string; color?: string }): Partial<PlaceFields> {
  const was = placeAsShown(p);
  const out: Partial<PlaceFields> = {};
  if (next.name !== was.name) out.name = next.name;
  // With another spot, always: the same words kept as "unchanged" would be cleared when the move is saved.
  if (next.address !== undefined && (next.address !== was.address || next.lat !== was.lat || next.lng !== was.lng)) out.address = next.address;
  if (next.notes !== undefined && next.notes !== was.notes) out.notes = next.notes;
  if (next.lat !== was.lat) out.lat = next.lat;
  if (next.lng !== was.lng) out.lng = next.lng;
  if (next.radiusMeters !== was.radiusMeters) out.radiusMeters = next.radiusMeters;
  if (next.icon !== undefined && next.icon !== was.icon) out.icon = next.icon;
  if (next.color !== undefined && next.color !== was.color) out.color = next.color;
  return out;
}

/** The server lists places a page at a time (at most 100); a re-check reads them all. */
const PLACE_PAGE = 100;
/**
 * Pages overlap by this many rows. The list pages by offset only (its keyset
 * cursor needs `sort_order`, which a place's row doesn't carry), so a place
 * deleted while the pages are read shifts the rest up a row: without the
 * overlap, the one crossing a page boundary would be missed and wrongly taken
 * as deleted.
 */
const PLACE_PAGE_OVERLAP = 20;
const PLACE_PAGES_MAX = 60;

/**
 * This person's places as the server lists them now, every page, undecrypted;
 * null when any page can't be read, or there are more than this reads. What a
 * re-check calls "deleted" is judged only from a list got whole; one page is
 * not the list.
 */
export async function readPlaceRows(): Promise<PlaceRow[] | null> {
  const byId = new Map<string, PlaceRow>();
  const step = PLACE_PAGE - PLACE_PAGE_OVERLAP;
  for (let page = 0; page < PLACE_PAGES_MAX; page++) {
    const res = await apiGet<PlaceApiResponse[]>(`/api/v1/places?limit=${PLACE_PAGE}&offset=${page * step}`);
    if (!isApiSuccess(res) || !Array.isArray(res.data)) return null;
    for (const row of res.data) byId.set(row.id, row);
    if (res.data.length < PLACE_PAGE) return [...byId.values()];
  }
  return null;
}

/**
 * The place row a re-check is about, from the whole list; null only when a
 * second whole read agrees it isn't there: the list pages by offset, and a
 * deletion of another place while it is read shifts the rest. The pages
 * overlap for that; one more whole look before any "deleted" makes certain.
 * Throws when a read fails: unknown, so it waits.
 */
export async function findPlaceRow(match: (row: PlaceRow) => boolean): Promise<PlaceRow | null> {
  for (let look = 0; look < 2; look++) {
    const rows = await readPlaceRows();
    if (!rows) throw new Error('the places could not be read');
    const row = rows.find(match);
    if (row) return row;
  }
  return null;
}

// Share a place with a circle (kept a week; the place exists and is this
// person's, in the whole list; still a member, by the runner's circle check;
// already shared is done). Carried out by the same shareWithCircle the button
// calls.
registerPendingKind('sharePlace', {
  seesOwnLanding: true,
  recheck: async (c) => {
    const row = await findPlaceRow((p) => p.id === c.inputs.placeId && !p.wrap_via_circle);
    if (!row) return { status: 'drop', line: lines.placeDeleted(c) };
    if ((row.shared_circles ?? []).includes(c.circleId)) {
      // Its own send that may have gone out, or done on another device meanwhile: done either way.
      return mayHaveGoneOut(c) ? { status: 'alreadyDone' } : { status: 'alreadyDone', line: lines.alreadyShared(c) };
    }
    // Not shared, after a send that may have gone out: the person may have
    // unshared it on another device since. Sharing again would hand the place
    // back to the whole circle, so it isn't: the "wasn't done" line.
    if (mayHaveGoneOut(c)) return { status: 'drop', line: lines.notDone(c) };
    return { status: 'run' };
  },
  run: async (c, ctx) => {
    await placesStore.shareWithCircle(String(c.inputs.placeId), c.circleId, ctx);
  },
  refusalLine: (c) => lines.notDone(c),
});

// Edit an older circle-owned place (kept a week). Saved only if the place is
// still as the person saw it; changed on another device meanwhile, it is
// dropped with a line. Carried out by the same updatePlace the place's dialog
// calls, with what the person changed laid over the place.
registerPendingKind('editPlace', {
  seesOwnLanding: true,
  recheck: async (c) => {
    const read = placesStore.beginRead();
    const row = await findPlaceRow((p) => p.id === c.inputs.placeId && p.circle_id === c.circleId);
    if (!row) return { status: 'drop', line: lines.placeDeleted(c) };
    // Judged against the place as the server has it now, read just here, never
    // a list kept from before, which would let this edit overwrite a newer one.
    const place = placesStore.readPlaceRow(row, read);
    if (!place) throw new Error('the place could not be read');
    const seen = c.seen as unknown as PlaceFields;
    const now = placeAsShown(place);
    const keys = Object.keys(now) as Array<keyof PlaceFields>;
    if (keys.every((k) => now[k] === seen[k])) return { status: 'run' };
    // Already what the edit makes it: its own request that landed (an answer
    // lost), or the same made elsewhere. Done, not "changed meanwhile".
    const wanted = { ...seen, ...((c.inputs.fields ?? {}) as Partial<PlaceFields>) };
    if (keys.every((k) => now[k] === wanted[k])) return { status: 'alreadyDone' };
    return { status: 'drop', line: lines.placeChangedMeanwhile(c) };
  },
  run: async (c, ctx) => {
    const place = placesStore.places().find((p) => p.id === c.inputs.placeId);
    if (!place || !place.circleId) {
      ctx.result = { status: 'couldNotRun' };
      return;
    }
    const fields = (c.inputs.fields ?? {}) as Partial<PlaceFields>;
    await placesStore.updatePlace(place.id, {
      // What the edit changed, and only that: the rest is read again just before the save.
      ...fields,
      icon: fields.icon || undefined,
      color: fields.color || undefined,
      circleId: place.circleId,
      userId: authStore.user()?.id ?? c.account,
    }, ctx);
  },
  refusalLine: (c) => lines.notDone(c),
});
