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
 * Privacy store: manages privacy settings for circles
 *
 * This store handles:
 * - Fetching privacy settings
 * - Updating sharing preferences
 * - Bubble mode (approximate location)
 * - Pause mode (temporary privacy)
 */

import { createSignal, createRoot } from 'solid-js';
import { apiGet, apiPut, apiPost, isApiSuccess, formatApiError } from '../lib/apiClient';
import { appWords } from '../lib/i18n/appWords';
import { errorLine } from '../lib/errorLine';

// Types
export interface PrivacySettings {
  sharingMode: 'exact' | 'approximate' | 'paused';
  shareRealtime: boolean;
  shareHistory: boolean;
  shareBattery: boolean;
  /**
   * Derived, not stored: the server has no `bubble_enabled` column. Approximate
   * position is `sharing_mode = 'approximate'`.
   *
   * While paused it is what the pause will end in (`modeBeforePause`), so the
   * switch shows how sharing comes back rather than reading "off".
   */
  bubbleEnabled: boolean;
  /**
   * In miles. The server column is `approximate_radius_miles` and it
   * validates 1 to 25. Taken as kilometres, the value would under-blur by a
   * factor of
   * 1.609.
   */
  approximateRadiusMiles: number;
  pausedUntil: string | null; // ISO timestamp
  approximateUntil: string | null; // ISO timestamp
  /**
   * While paused, the mode the pause ends in, by its timer or by Resume:
   * 'approximate' (with `approximateRadiusMiles`, which the server keeps while
   * paused) or 'exact'. Null when not paused, and for a pause the server did not
   * record one for (an older server, or a pause from before it did); both end
   * exact. The server writes it on pausing; nothing here sends it.
   */
  modeBeforePause: 'exact' | 'approximate' | null;
  /** Primary device to show on map. If null, shows most recent device. */
  primaryDeviceId: string | null;
  /** If true, show all devices on map. If false, show only primary device. */
  showAllDevices: boolean;
  /**
   * Whether other members may set alerts targeting you in this circle.
   *
   * The privacy dialog has a switch for it, as both phone apps do. Every PUT
   * must carry it: the server's field defaults to true and the UPDATE writes it
   * unconditionally, so leaving it out sets it back to allowed. Turning the
   * consent off and later touching any setting here would then re-grant it,
   * with nothing shown to the user.
   */
  allowAlertsOnMe: boolean;
}

/**
 * Everything that changes when approximate position is switched on or off.
 *
 * Shared by `setBubbleMode`, which posts the whole set, and
 * PrivacySettingsModal's `handleSetBubble`, which mirrors it into the form. If
 * the form took `bubbleEnabled` alone, it would still hold the `sharingMode`
 * from its initial fetch, and pressing Save would post that whole object:
 * `updateSettings` lets the explicit `sharing_mode: 'exact'` win the merge, and
 * the server switches blurring back off. The same in reverse: switch it off,
 * Save, and you are blurred again.
 *
 * `bubbleEnabled` is derived, not stored: the server has no such column, and
 * approximate position is `sharing_mode = 'approximate'`. So the two must
 * move together.
 */
export function bubbleModePatch(
  enabled: boolean,
  radiusMiles?: number,
  durationHours?: number
): Partial<PrivacySettings> {
  if (!enabled) {
    // Off is `sharing_mode = 'exact'` through the settings route; /bubble has no
    // off switch. `approximateUntil` is cleared so a stale deadline cannot
    // linger on a row that is no longer approximate.
    return { sharingMode: 'exact', approximateUntil: null, bubbleEnabled: false };
  }
  return {
    sharingMode: 'approximate',
    // In miles, clamped to the 1 to 25 the server validates, and clamped
    // here so the number the form shows is the number the server stored.
    approximateRadiusMiles: Math.min(25, Math.max(1, Math.round(radiusMiles ?? 1))),
    // No `durationHours` means a blur that holds until it is switched off, which
    // is what the iPhone app does and what the Terms describe. A deadline would
    // silently return the position to exact with nothing shown to the user.
    approximateUntil: durationHours
      ? new Date(Date.now() + durationHours * 3_600_000).toISOString()
      : null,
    // Blurring is not pausing: turning it on lifts a pause rather than stacking
    // with one.
    pausedUntil: null,
    bubbleEnabled: true,
  };
}

/**
 * The fields this dialog's form holds and only its Save writes. The mode, a
 * pause and a blur are each written by their own action, never by Save.
 */
export const PRIVACY_FORM_FIELDS = [
  'shareRealtime',
  'shareHistory',
  'shareBattery',
  'allowAlertsOnMe',
  'approximateRadiusMiles',
  'showAllDevices',
] as const;

/**
 * What the person changed in the form, against the row it loaded: all a Save
 * sends. Sending the whole form as it was loaded would undo a pause or a blur
 * made on another device while the dialog was open.
 */
export function privacyFormEdits(loaded: PrivacySettings, form: PrivacySettings): Partial<PrivacySettings> {
  const edits: Partial<PrivacySettings> = {};
  for (const key of PRIVACY_FORM_FIELDS) {
    if (form[key] !== loaded[key]) (edits as Record<string, unknown>)[key] = form[key];
  }
  return edits;
}

interface PrivacyApiResponse {
  sharing_mode?: string;
  share_realtime?: boolean;
  share_history?: boolean;
  share_battery?: boolean;
  approximate_radius_miles?: number;
  paused_until?: string;
  approximate_until?: string;
  /** "exact" | "approximate" while paused; null otherwise; absent from an older server. */
  mode_before_pause?: string | null;
  primary_device_id?: string;
  show_all_devices?: boolean;
  allow_alerts_on_me?: boolean;
}

// Default settings
const defaultPrivacySettings: PrivacySettings = {
  sharingMode: 'exact',
  shareRealtime: true,
  // History starts off.
  shareHistory: false,
  shareBattery: true,
  bubbleEnabled: false,
  approximateRadiusMiles: 1,
  pausedUntil: null,
  approximateUntil: null,
  modeBeforePause: null,
  primaryDeviceId: null,
  showAllDevices: false,
  // Matches the server's default.
  allowAlertsOnMe: true,
};

/**
 * The track server's exact words for "this member has no privacy row in this
 * circle yet". Only a 404 carrying these words stands for the server's default
 * posture (share on, history off, exact, alerts-on-me allowed), mirroring iOS
 * `CircleManager.isServersNoPrivacyRow` and track-android's `NO_PRIVACY_ROW`.
 * Any other 404 (an ingress answering for a pod mid-restart with its own
 * generic failed-request message, a route that isn't there) says nothing about
 * the posture and must be reported as a failure, never seeded as sharing-on
 * defaults.
 */
const NO_PRIVACY_ROW = 'Privacy settings not found for this circle';

function createPrivacyStore() {
  // State, keyed by circleId
  const [settingsMap, setSettingsMap] = createSignal<Map<string, PrivacySettings>>(new Map());
  const [isLoading, setIsLoading] = createSignal(false);
  const [isSaving, setIsSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  /**
   * Parse API response to PrivacySettings
   */
  const parseApiResponse = (data: PrivacyApiResponse): PrivacySettings => {
    // Only while paused, and only a value the server can mean: anything else
    // (an older server, a row not paused) ends exact.
    const modeBeforePause =
      data.sharing_mode === 'paused' &&
      (data.mode_before_pause === 'approximate' || data.mode_before_pause === 'exact')
        ? data.mode_before_pause
        : null;
    return {
      sharingMode: (data.sharing_mode as 'exact' | 'approximate' | 'paused') || 'exact',
      shareRealtime: data.share_realtime ?? true,
      shareHistory: data.share_history ?? false,
      shareBattery: data.share_battery ?? true,
      bubbleEnabled: data.sharing_mode === 'approximate' || modeBeforePause === 'approximate',
      approximateRadiusMiles: data.approximate_radius_miles ?? 1,
      pausedUntil: data.paused_until ?? null,
      approximateUntil: data.approximate_until ?? null,
      modeBeforePause,
      primaryDeviceId: data.primary_device_id ?? null,
      showAllDevices: data.show_all_devices ?? false,
      allowAlertsOnMe: data.allow_alerts_on_me ?? true,
    };
  };

  /**
   * Get privacy settings for a circle
   */
  const getSettings = (circleId: string): PrivacySettings => {
    return settingsMap().get(circleId) || { ...defaultPrivacySettings };
  };

  /**
   * Fetch privacy settings for a circle: what the server holds, or null when
   * it couldn't be read. Never the defaults on a failure: they are not this
   * person's settings, and a form or a check-in that took them as such would
   * write them back, un-pausing, un-blurring, re-allowing alerts on them. A
   * circle with no privacy row (404) is not a failure: its defaults are the
   * true answer.
   */
  const fetchSettings = async (circleId: string): Promise<PrivacySettings | null> => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await apiGet<PrivacyApiResponse>(`/api/v1/privacy/circles/${circleId}`);

      if (!isApiSuccess(response)) {
        // A circle with no privacy row is not an error state: the server's read
        // path treats a missing row as exact sharing, so the defaults are the
        // true answer.
        //
        // Only the server's own "no privacy row" stands for that: a 404 carrying
        // its exact words (NO_PRIVACY_ROW), mirroring iOS isServersNoPrivacyRow.
        // A loose /not found/i match would also take an ingress 404 answering
        // for a pod mid-restart, and seed sharing-on defaults over a posture
        // that is really unknown. Any other error, any other 404 included, is
        // thrown.
        if (response.status === 404 && response.error === NO_PRIVACY_ROW) {
          const settings = { ...defaultPrivacySettings };
          setSettingsMap((prev) => {
            const next = new Map(prev);
            next.set(circleId, settings);
            return next;
          });
          return settings;
        }
        throw new Error(response.error);
      }

      const settings = parseApiResponse(response.data || {});

      // Update the map
      setSettingsMap((prev) => {
        const next = new Map(prev);
        next.set(circleId, settings);
        return next;
      });

      return settings;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[PrivacyStore] fetchSettings error:', errorLine(err));
      return null;
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Update privacy settings for a circle
   */
  const updateSettings = async (
    circleId: string,
    settings: Partial<PrivacySettings>
  ): Promise<{ success: boolean; error?: string }> => {
    setIsSaving(true);
    setError(null);

    try {
      // The partial is merged over what we hold, because
      // UpdatePrivacySettingsRequest declares `sharing_mode`, `share_realtime`,
      // `share_history` and `share_battery` as required. A partial alone would
      // be refused with a 422 and change nothing. `undefined` must not travel
      // either: a plain spread would let an absent key in the partial overwrite
      // a real value with undefined, which serialises the required field out of
      // the body and 422s the whole request. Restores from an older export (no
      // share_battery before format 1.3) are such partials.
      const defined = Object.fromEntries(
        Object.entries(settings).filter(([, v]) => v !== undefined)
      ) as Partial<PrivacySettings>;
      // Over the row as the server holds it now, not as this browser last read
      // it: the PUT writes every column, so a merge over an older read would
      // undo a pause, a blur or any other change made on another device since.
      // A row that can't be read is not written.
      const current = await fetchSettings(circleId);
      if (!current) {
        throw new Error(error() || appWords('circles.privacySettingsUnread'));
      }
      const merged = { ...current, ...defined };
      const response = await apiPut(`/api/v1/privacy/circles/${circleId}`, {
        sharing_mode: merged.sharingMode,
        share_realtime: merged.shareRealtime,
        share_history: merged.shareHistory,
        share_battery: merged.shareBattery,
        approximate_radius_miles: merged.approximateRadiusMiles,
        // Explicit nulls: this is how a pause or a blur is cleared. The server
        // writes both columns unconditionally, so omitting them is not neutral.
        approximate_until: merged.approximateUntil,
        paused_until: merged.pausedUntil,
        primary_device_id: merged.primaryDeviceId,
        show_all_devices: merged.showAllDevices,
        // Always sent, changed or not: leaving it out of the payload is not
        // neutral, see PrivacySettings.allowAlertsOnMe.
        allow_alerts_on_me: merged.allowAlertsOnMe,
      });

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      // Update local state
      const updated = merged;
      setSettingsMap((prev) => {
        const next = new Map(prev);
        next.set(circleId, updated);
        return next;
      });

      return { success: true };
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      return { success: false, error: message };
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Enable/update bubble mode (approximate location)
   */
  const setBubbleMode = async (
    circleId: string,
    enabled: boolean,
    radiusMiles?: number,
    durationHours?: number
  ): Promise<{ success: boolean; error?: string }> => {
    // updateSettings owns isSaving/error for both branches.
    //
    // Neither direction goes to /bubble. `enable_bubble` has no off switch: it
    // writes `sharing_mode = 'approximate'` unconditionally. And it cannot
    // express what the web needs to switch it on either: `duration_hours` is
    // required and capped at 720, so every blur set there carries a deadline, and
    // when that deadline passes the position silently goes back to exact with
    // nothing shown to the user. The settings route can write `approximate_until
    // = null`.
    //
    // The fields themselves come from `bubbleModePatch`, which the modal applies
    // to its own form state from the same function: see the note there.
    return await updateSettings(circleId, bubbleModePatch(enabled, radiusMiles, durationHours));
  };

  /**
   * Pause location sharing temporarily
   */
  const pauseSharing = async (
    circleId: string,
    durationMinutes: number
  ): Promise<{ success: boolean; error?: string }> => {
    setIsSaving(true);
    setError(null);

    try {
      // The server takes an absolute RFC3339 instant in `resume_at`, not a
      // duration. serde drops an unknown field such as `duration_minutes`
      // rather than rejecting it: the pause would be applied with resume_at =
      // NULL, and a paused row with no deadline never satisfies the read path's
      // auto-resume predicate. A 30-minute pause would be a permanent one.
      const resumeAt = new Date(Date.now() + durationMinutes * 60_000).toISOString();
      const response = await apiPost(`/api/v1/privacy/circles/${circleId}/pause`, {
        resume_at: resumeAt,
      });

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      // Refresh settings to get updated pause time
      await fetchSettings(circleId);

      return { success: true };
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      return { success: false, error: message };
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Resume location sharing (end a pause) by the server's own rule: POST
   * /resume brings back the mode held before the pause, approximate with its
   * radius or exact, as the pause's timer does, and answers with the
   * settings, which are taken as they come.
   *
   * Never a PUT of `sharing_mode: 'exact'`, which would bring a pause on
   * approximate back exact, nor a POST to /pause, which only ever pauses. A
   * failure (an older server has no /resume: 404) is reported, with no fallback
   * to that PUT, which would quietly bring back exact and hide the mismatch.
   */
  const resumeSharing = async (
    circleId: string
  ): Promise<{ success: boolean; error?: string; settings?: PrivacySettings }> => {
    setIsSaving(true);
    setError(null);

    try {
      const response = await apiPost<PrivacyApiResponse>(`/api/v1/privacy/circles/${circleId}/resume`);

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      const settings = parseApiResponse(response.data || {});
      setSettingsMap((prev) => {
        const next = new Map(prev);
        next.set(circleId, settings);
        return next;
      });

      return { success: true, settings };
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      return { success: false, error: message };
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Check if sharing is currently paused for a circle
   */
  const isPaused = (circleId: string): boolean => {
    const settings = getSettings(circleId);
    if (settings.sharingMode !== 'paused') return false;
    // A paused row with no expiry is a pause that never lifts, and the server agrees:
    // its auto-resume predicate is `sharing_mode = 'paused' AND paused_until IS NOT
    // NULL AND paused_until <= NOW()`, so a NULL never satisfies it and the member
    // stays hidden forever. So this returns true for it.
    if (!settings.pausedUntil) return true;
    return new Date(settings.pausedUntil) > new Date();
  };

  /**
   * Get remaining pause time in minutes
   */
  const getRemainingPauseMinutes = (circleId: string): number => {
    const settings = getSettings(circleId);
    // 0 means "no time left", which for an indefinite pause would read as
    // "about to resume". So it is Infinity; callers format it.
    if (settings.sharingMode === 'paused' && !settings.pausedUntil) return Infinity;
    if (!settings.pausedUntil) return 0;

    const remaining = new Date(settings.pausedUntil).getTime() - Date.now();
    return Math.max(0, Math.ceil(remaining / 60000));
  };

  /**
   * Clear settings for a circle
   */
  const clearSettings = (circleId: string) => {
    setSettingsMap((prev) => {
      const next = new Map(prev);
      next.delete(circleId);
      return next;
    });
  };

  return {
    // State (read-only)
    isLoading,
    isSaving,
    error,

    // Getters
    getSettings,
    isPaused,
    getRemainingPauseMinutes,

    // Actions
    fetchSettings,
    updateSettings,
    setBubbleMode,
    pauseSharing,
    resumeSharing,
    clearSettings,
  };
}

// Export singleton store
export const privacyStore = createRoot(createPrivacyStore);
