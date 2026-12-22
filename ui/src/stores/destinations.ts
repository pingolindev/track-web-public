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
 * Destinations store: manages shared destinations within circles
 */

import { createSignal, createRoot } from 'solid-js';
import { hasCircleKey, encryptDataV2, decryptDataV2, computeEventTypeHash } from '../lib/crypto';
import { apiGet, apiPost, apiPut, apiDelete, isApiSuccess, formatApiError } from '../lib/apiClient';
import { awaitCircleKey, CIRCLE_NOT_OPEN_HERE } from '../lib/circleKeyHeal';
import { limitFromResponse, type LimitInfo } from '../lib/limits';
import { pruneHiddenDestinations } from '../lib/hiddenDestinations';
import { lines } from '../lib/pending/lines';
import { refusal } from '../lib/pending/live';
import { mayHaveGoneOut, type LiveResult, type PendingChange, type RunContext } from '../lib/pending/model';
import { authStore } from './auth';
import { KEPT, catchUpDelays, circleLabel, keepInstead, registerPendingKind, tooManyText } from './pendingChanges';
import { errorLine } from '../lib/errorLine';

export interface EncryptedBlob {
  nonce: string;
  ciphertext: string;
}

export interface Destination {
  id: string;
  circleId: string;
  userId: string | null;
  name: string | null;
  location: { lat: number; lng: number } | null;
  arrivedAt: Date | null;
  status: 'active' | 'arrived' | 'cancelled';
}

interface DestinationApiResponse {
  id: string;
  circle_id: string;
  encrypted_user_id: EncryptedBlob;
  encrypted_dest_name?: EncryptedBlob;
  encrypted_destination: EncryptedBlob;
  arrived_day_bucket?: number;
  status: string;
}

function createDestinationsStore() {
  const [destinations, setDestinations] = createSignal<Destination[]>([]);
  const [isLoading, setIsLoading] = createSignal(false);
  const [isSaving, setIsSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Structured subscription-gate info (402 with error_code/quota) from the most
  // recent gated action; set alongside `error`, consumed by LimitPrompt.
  const [limitError, setLimitError] = createSignal<LimitInfo | null>(null);

  const decryptDestination = (response: DestinationApiResponse): Destination => {
    // A read: any version held opens what was sealed under it. A browser
    // behind the circle still knows its own destinations from before, so
    // "I've arrived" is there to keep.
    const canDecrypt = hasCircleKey(response.circle_id);

    let userId: string | null = null;
    let name: string | null = null;
    let location: { lat: number; lng: number } | null = null;

    if (canDecrypt) {
      try {
        userId = decryptDataV2(response.circle_id, response.encrypted_user_id, 'user_id');
      } catch (err) {
        console.error('[DestinationsStore] Failed to decrypt user ID:', errorLine(err));
      }

      if (response.encrypted_dest_name) {
        try {
          name = decryptDataV2(response.circle_id, response.encrypted_dest_name, 'dest_name');
        } catch (err) {
          console.error('[DestinationsStore] Failed to decrypt name:', errorLine(err));
        }
      }

      try {
        const locationStr = decryptDataV2(response.circle_id, response.encrypted_destination, 'destination');
        const parsed = JSON.parse(locationStr);
        // Validate that decrypt produced finite numeric coords. A
        // partial decrypt (or a row that was written with bad data on
        // an older client) can give us null/string/NaN here, and any
        // downstream `setLngLat([NaN, NaN])` throws inside MapLibre's
        // render loop and breaks click event dispatching for the rest
        // of the session.
        if (typeof parsed?.lat === 'number' && typeof parsed?.lng === 'number'
          && isFinite(parsed.lat) && isFinite(parsed.lng)) {
          location = { lat: parsed.lat, lng: parsed.lng };
        } else {
          console.warn('[DestinationsStore] Discarding a destination with invalid coordinates:', response.id);
        }
      } catch (err) {
        console.error('[DestinationsStore] Failed to decrypt location:', errorLine(err));
      }
    }

    return {
      id: response.id,
      circleId: response.circle_id,
      userId,
      name,
      location,
      arrivedAt: response.arrived_day_bucket
        ? new Date(response.arrived_day_bucket * 86400 * 1000)
        : null,
      status: response.status as 'active' | 'arrived' | 'cancelled',
    };
  };

  const fetchCircleDestinations = async (circleId: string): Promise<Destination[]> => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await apiGet<DestinationApiResponse[]>(`/api/v1/circles/${circleId}/destinations`);

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      const decryptedDestinations = response.data.map(decryptDestination);
      setDestinations(decryptedDestinations);
      // This response is the complete active set for this circle, which makes
      // it the only safe moment to drop hides for rows it no longer contains:
      // an arrived destination leaves the list for good and its hide would
      // otherwise sit in localStorage forever.
      pruneHiddenDestinations(circleId, decryptedDestinations.map(d => d.id));
      return decryptedDestinations;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[DestinationsStore] fetchCircleDestinations error:', errorLine(err));
      return [];
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * `run`: the runner carries out a change kept while this browser was
   * behind: the change's id goes as `client_request_id`, how it ended goes in
   * `run.result`, and nothing is kept again.
   */
  const createDestination = async (params: {
    circleId: string;
    userId: string;
    name?: string;
    location: { lat: number; lng: number };
    notifyArrival?: boolean;
  }, run?: RunContext): Promise<string | typeof KEPT | null> => {
    if (!(await awaitCircleKey(params.circleId, run ? [] : catchUpDelays()))) {
      if (run) {
        run.result = { status: 'behind' };
        return null;
      }
      // Behind this circle only: kept, and shared as soon as this browser catches up.
      const kept = await keepInstead({
        circleId: params.circleId,
        kind: 'destination',
        inputs: {
          name: params.name ?? null,
          location: { lat: params.location.lat, lng: params.location.lng },
          notifyArrival: params.notifyArrival ?? true,
          labels: { name: params.name, circle: circleLabel(params.circleId) },
        },
      });
      if (kept && 'kept' in kept) return KEPT;
      setError(kept ? tooManyText(params.circleId) : CIRCLE_NOT_OPEN_HERE);
      return null;
    }

    setIsSaving(true);
    // A run's (the runner's) never touches this store's error or limit: no one
    // tapped anything, and a dialog open meanwhile shows them.
    if (!run) {
      setError(null);
      setLimitError(null);
    }

    try {
      const encryptedUserId = encryptDataV2(params.circleId, params.userId, 'user_id');
      const encryptedDestination = encryptDataV2(
        params.circleId,
        JSON.stringify({ lat: params.location.lat, lng: params.location.lng }),
        'destination'
      );

      const request: Record<string, unknown> = {
        circle_id: params.circleId,
        encrypted_user_id: encryptedUserId,
        encrypted_destination: encryptedDestination,
        notify_arrival: params.notifyArrival ?? true,
      };

      if (params.name) {
        request.encrypted_dest_name = encryptDataV2(params.circleId, params.name, 'dest_name');
      }
      // A resend of the same change is answered with the first row.
      if (run) {
        request.client_request_id = run.requestId;
        // Marked "may have gone out" before it does; a failed write sends nothing.
        await run.beforeRequest?.();
      }

      const response = await apiPost<string>('/api/v1/destinations', request);

      if (!isApiSuccess(response)) {
        if (run) run.result = response.errorCode === 'request_already_done' ? { status: 'already' } : refusal(response);
        if (!run) setLimitError(limitFromResponse(response));
        throw new Error(response.error);
      }

      if (run) run.result = { status: 'done' };
      return response.data;
    } catch (err) {
      if (run) run.result ??= { status: 'transient', sent: false };
      const message = formatApiError(err);
      if (!run) setError(message);
      console.error('[DestinationsStore] createDestination error:', errorLine(err));
      return null;
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Report arrival at one of the current user's own destinations. Only the
   * creator can report arrival (the backend checks ownership), so callers must
   * gate this to own destinations. Sends the E2EE actor + event-type blobs and
   * the keyed event-type hash the backend records on the arrival event; the
   * backend then flips the destination to 'arrived' and fans an arrival push to
   * the rest of the circle.
   */
  /**
   * `arrivedAt` is when the person said they arrived: sealed to the circle as
   * `encrypted_occurred_at` (field tag "occurred_at", as both apps send it),
   * so an arrival kept while this browser was behind still says when it
   * happened, not when it finally went out.
   */
  const reportArrival = async (
    destinationId: string,
    circleId: string,
    userId: string,
    run?: RunContext,
    arrivedAt: number = Date.now(),
  ): Promise<boolean | typeof KEPT> => {
    if (!(await awaitCircleKey(circleId, run ? [] : catchUpDelays()))) {
      if (run) {
        run.result = { status: 'behind' };
        return false;
      }
      const kept = await keepInstead({
        circleId,
        kind: 'arrived',
        inputs: {
          destinationId,
          arrivedAt,
          labels: { name: destinations().find((d) => d.id === destinationId)?.name ?? undefined, circle: circleLabel(circleId) },
        },
      });
      if (kept && 'kept' in kept) return KEPT;
      setError(kept ? tooManyText(circleId) : CIRCLE_NOT_OPEN_HERE);
      return false;
    }
    // A run's never touches this store's error, as createDestination.
    if (!run) setError(null);

    try {
      const request: Record<string, unknown> = {
        encrypted_user_id: encryptDataV2(circleId, userId, 'user_id'),
        encrypted_event_type: encryptDataV2(circleId, 'arrival', 'event_type'),
        event_type_hash: computeEventTypeHash(circleId, 'arrival'),
      };
      try {
        request.encrypted_occurred_at = encryptDataV2(circleId, String(arrivedAt), 'occurred_at');
      } catch (e) {
        // Never fail the arrival over its time: without it the server stamps it.
        console.warn('[DestinationsStore] could not seal the arrival time; reporting without it', errorLine(e));
      }

      await run?.beforeRequest?.();
      const response = await apiPost<{ destination_id: string; event_id: string; notifications_sent: number }>(
        `/api/v1/destinations/${destinationId}/arrive`,
        request,
      );

      if (!isApiSuccess(response)) {
        if (run) run.result = refusal(response);
        throw new Error(response.error);
      }

      // Arrived destinations drop out of the active set; remove locally so the
      // UI updates immediately (the next fetch would do the same).
      setDestinations(prev => prev.filter(d => d.id !== destinationId));
      if (run) run.result = { status: 'done' };
      return true;
    } catch (err) {
      if (run) run.result ??= { status: 'transient', sent: false };
      const message = formatApiError(err);
      if (!run) setError(message);
      console.error('[DestinationsStore] reportArrival error:', errorLine(err));
      return false;
    }
  };

  const cancelDestination = async (destinationId: string): Promise<boolean> => {
    setError(null);

    try {
      const response = await apiDelete<void>(`/api/v1/destinations/${destinationId}`);

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      setDestinations(prev => prev.filter(d => d.id !== destinationId));
      return true;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[DestinationsStore] cancelDestination error:', errorLine(err));
      return false;
    }
  };

  const clearState = () => {
    setDestinations([]);
    setError(null);
  };

  return {
    destinations,
    isLoading,
    isSaving,
    error,
    limitError,
    fetchCircleDestinations,
    createDestination,
    reportArrival,
    cancelDestination,
    clearState,
  };
}

export const destinationsStore = createRoot(createDestinationsStore);

/** The circle's active destinations as the server lists them now; null when it can't be read. */
async function activeDestinationIds(circleId: string): Promise<Set<string> | null> {
  const res = await apiGet<DestinationApiResponse[]>(`/api/v1/circles/${circleId}/destinations`);
  if (!isApiSuccess(res) || !Array.isArray(res.data)) return null;
  return new Set(res.data.filter((d) => d.status === 'active').map((d) => d.id));
}

/**
 * A refusal's line for the destination kinds: a limit's own line, else
 * "wasn't done". A 403 or 404 is no line: it couldn't run, and the next
 * re-check decides from fresh lists whether the destination or the circle is
 * gone.
 */
function destinationRefusalLine(c: PendingChange, r: Extract<LiveResult, { status: 'permanent' }>) {
  if (r.quota) return lines.limitReached(c, r.quota);
  return lines.notDone(c);
}

// Share a destination (kept for a day; still a member, by the runner's circle
// check). Carried out by the same createDestination the button calls.
registerPendingKind('destination', {
  recheck: async () => ({ status: 'run' }),
  run: async (c, ctx) => {
    const i = c.inputs as { name?: string | null; location?: { lat?: unknown; lng?: unknown }; notifyArrival?: unknown };
    const lat = Number(i.location?.lat);
    const lng = Number(i.location?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      ctx.result = { status: 'permanent' };
      return;
    }
    await destinationsStore.createDestination({
      circleId: c.circleId,
      userId: authStore.user()?.id ?? c.account,
      name: i.name ?? undefined,
      location: { lat, lng },
      notifyArrival: i.notifyArrival !== false,
    }, ctx);
    if (ctx.result?.status === 'already') ctx.result = { status: 'done' };
  },
  refusalLine: destinationRefusalLine,
});

// "I've arrived" (kept for two hours: the news goes stale). The destination
// must still be active; one no longer listed after an answer this browser
// lost was most likely this arrival itself.
registerPendingKind('arrived', {
  seesOwnLanding: true,
  recheck: async (c) => {
    const active = await activeDestinationIds(c.circleId);
    if (!active) throw new Error('the destinations could not be read');
    if (active.has(String(c.inputs.destinationId))) return { status: 'run' };
    // No longer active (the list of a circle's active destinations is whole:
    // at most 50, listed up to 100). After a send of its own that may have
    // gone out, most likely this arrival itself: done quietly.
    return mayHaveGoneOut(c) ? { status: 'alreadyDone' } : { status: 'drop', line: lines.destinationDeleted(c) };
  },
  run: async (c, ctx) => {
    const at = Number(c.inputs.arrivedAt);
    await destinationsStore.reportArrival(
      String(c.inputs.destinationId), c.circleId, authStore.user()?.id ?? c.account, ctx, Number.isFinite(at) ? at : c.createdAt,
    );
  },
  refusalLine: destinationRefusalLine,
});

