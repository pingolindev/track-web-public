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
 * Privacy Settings Modal Component
 *
 * Allows users to configure their privacy settings for a circle:
 * - Real-time location sharing toggle
 * - Location history sharing toggle
 * - Battery level sharing toggle
 * - Bubble mode (approximate location)
 * - Temporary pause sharing
 * - Device visibility (show all devices)
 */

import { createUniqueId, Component, createSignal, createEffect, createResource, Show, For } from 'solid-js';
import { useT } from '../lib/i18n';
import { privacyStore, bubbleModePatch, privacyFormEdits, type PrivacySettings } from '../stores/privacy';
import { circlesStore } from '../stores/circles';
import { preferencesStore } from '../stores/preferences';
import { authStore } from '../stores/auth';
import { ownSharingText, sharingStatusFromPrivacy } from '../lib/memberSharing';
import { BUBBLE_MAX_MILES, BUBBLE_MIN_MILES, bubbleRadiusChoices, roadDistancesInMiles } from '../lib/bubbleRadius';
import Dialog from './Dialog';
import MemberAvatar from './MemberAvatar';
import { InfoPopover } from './InfoPopover';

/**
 * One row of the member list, shaped by the caller. MapView hands over the
 * sidebar's own roster (decrypted names, the map's live test, the same
 * relative time), so a row here and the row out there are one person drawn
 * one way. circlesStore.members() won't do: it never decrypts
 * `encrypted_display_name` and expects `last_seen` / `is_online` fields the
 * members endpoint does not serve, so every row would read "Member",
 * "Unknown" and offline.
 */
export interface PrivacyMemberRow {
  id: string;
  name: string;
  role?: 'owner' | 'admin' | 'member';
  isYou: boolean;
  /** Live per the map's 15-minute test: the colour the marker builder paints. */
  isLive: boolean;
  /** Already formatted: the relative time of the last fix, or the roster status. */
  lastSeen: string;
  /** Already formatted: why their location is not updating ("Location sharing
   *  off", "Paused until 5:00 PM"), shown instead of `lastSeen`; null while
   *  they share (lib/memberSharing). */
  sharingText?: string | null;
  /** Their picture (stores/avatars), or null for their letters. */
  picture?: string | null;
}

interface PrivacySettingsModalProps {
  circleId: string;
  /** The selected circle's roster as the sidebar draws it; null while it is
   *  still being fetched for this circle. */
  members: PrivacyMemberRow[] | null;
  onClose: () => void;
}

const PrivacySettingsModal: Component<PrivacySettingsModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();
  const realtimeId = createUniqueId();
  const historyId = createUniqueId();
  const batteryId = createUniqueId();
  const alertsOnMeId = createUniqueId();
  const bubbleRadiusId = createUniqueId();
  const bubbleId = createUniqueId();
  const devicesId = createUniqueId();

  // Local form state
  const [settings, setSettings] = createSignal<PrivacySettings>({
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
    // The optimistic default only: fetchSettings overwrites this with the
    // server's value before any save, so saving here never re-grants a consent
    // the user revoked on their phone.
    allowAlertsOnMe: true,
  });
  // The settings as the server holds them, which is what the others see. The
  // form can hold unsaved changes, and the note about your own sharing must
  // not describe a switch that has not been saved.
  const [saved, setSaved] = createSignal<PrivacySettings | null>(null);
  const [pauseDuration, setPauseDuration] = createSignal(30);
  const [isSaving, setIsSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  // ---- Sharing is membership ----
  // There is no "member, sharing nothing" state to show or
  // to answer later: being in the circle is sharing with
  // it. Pausing (below) is temporary; stopping for good is
  // leaving the circle, with its own Leave action. There
  // is no "Stop sharing my location" button here: a member
  // has the circle's Leave, and an owner can't leave.

  // Only a member who said yes sees the membership note (a live `presented`
  // grant), like both apps: a membership from before the notice gets no
  // question. Refetched per circle.
  const [sharing] = createResource(() => props.circleId, (id) => circlesStore.sharesLocationWith(id));

  // The settings the server holds for this circle, read when the dialog opens.
  // Until they have been read, the form shows nothing and saves nothing: it
  // starts from defaults, and Save writes the whole form, so saving after a
  // failed or pending read would write those defaults over the real settings,
  // un-pausing, un-blurring, re-allowing alerts on me. A failed read says so,
  // with a way to read again.
  const [loadState, setLoadState] = createSignal<'loading' | 'loaded' | 'failed'>('loading');
  const loadSettings = async () => {
    const circleId = props.circleId;
    setLoadState('loading');
    const fetched = await privacyStore.fetchSettings(circleId);
    // The dialog moved on to another circle meanwhile: that load decides.
    if (circleId !== props.circleId) return;
    if (!fetched) {
      setLoadState('failed');
      return;
    }
    setSettings(fetched);
    setSaved(fetched);
    setLoadState('loaded');
  };
  createEffect(() => {
    void loadSettings();
  });

  // A pause, resume or blur that failed may still have been applied (the answer
  // was lost on the way back), so the form no longer knows what the server
  // holds: it reads again before anything can be saved, and a read that fails
  // leaves it "Couldn't load". Holding its pre-action state instead, Save could
  // undo a pause, a resume or a blur the server already has.
  const rereadAfterFailedWrite = () => loadSettings();

  /**
   * A minor's account: the circle sees their history only from the moment they turn it on, so the
   * history lines don't say it shows "all of it".
   */
  const isMinor = () => authStore.user()?.minor != null;

  /** Your own sharing here when it is not on, and what the others see; null while it is. */
  const ownStatus = () => {
    const s = saved();
    if (!s) return null;
    return ownSharingText(t, sharingStatusFromPrivacy(s), new Date(), {
      locale: preferencesStore.locale(),
      hour12: preferencesStore.timeFormat() !== '24h',
    }, isMinor());
  };

  // Save privacy settings: only a form that holds what the server holds, and
  // only what the person changed in it, so a pause or a blur made on another
  // device while the dialog was open is not undone by a Save. The store writes
  // these few fields over the row as the server holds it at that moment. One
  // write at a time.
  const handleSave = async () => {
    if (loadState() !== 'loaded' || isSaving()) return;
    setIsSaving(true);
    setError(null);

    try {
      const edits = privacyFormEdits(saved()!, settings());
      if (Object.keys(edits).length > 0) {
        const result = await privacyStore.updateSettings(props.circleId, edits);
        if (!result.success) {
          setError(result.error || t('circles.privacySaveFailed'));
          return;
        }
      }
      props.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('circles.privacySaveFailed'));
    } finally {
      setIsSaving(false);
    }
  };

  /** Paused per the server's rule, which includes a pause with no deadline. */
  const isPausedNow = () =>
    settings().sharingMode === 'paused' &&
    (!settings().pausedUntil || new Date(settings().pausedUntil!) > new Date());

  /** What the blur switch writes over: the mode, a pause and the blur's own radius and deadline. */
  const privacyPosture = (x: PrivacySettings) =>
    [x.sharingMode, x.pausedUntil, x.approximateRadiusMiles, x.approximateUntil].join('|');

  // Turn an approximate position on or off.
  //
  // The result is checked, and on failure the form reads the server again (the
  // blur may have been applied all the same). A control that read as on while
  // every position stayed exact would be the worst failure for a privacy
  // switch.
  //
  // On success it applies the same patch the store just posted, from the same
  // function. Mirroring `bubbleEnabled` alone would leave `sharingMode` at what
  // the initial fetch returned, and a later Save could send `sharing_mode:
  // 'exact'` and revert what had just been turned on.
  const handleSetBubble = async (enabled: boolean) => {
    if (isSaving()) return;
    setIsSaving(true);
    setError(null);
    const before = settings();
    try {
      // The row as the server holds it now. A pause, or a blur switched, on
      // another device since this dialog read it: turning the blur on or off
      // would lift that pause or undo that switch unseen, so the form shows it
      // instead, and nothing is written.
      const current = await privacyStore.fetchSettings(props.circleId);
      if (!current) {
        setError(t('circles.privacyUpdateFailed'));
        await rereadAfterFailedWrite();
        return;
      }
      const seen = saved();
      if (!seen || privacyPosture(current) !== privacyPosture(seen)) {
        setSettings(current);
        setSaved(current);
        setError(t('circles.privacyChangedElsewhere'));
        return;
      }
      const result = await privacyStore.setBubbleMode(
        props.circleId,
        enabled,
        before.approximateRadiusMiles
      );
      if (!result.success) {
        // The switch never claims a protection the server did not apply, and
        // the form reads what the server holds before it can save.
        setError(result.error || t('circles.privacyUpdateFailed'));
        await rereadAfterFailedWrite();
        return;
      }
      setSettings((prev) => ({
        ...prev,
        ...bubbleModePatch(enabled, before.approximateRadiusMiles),
      }));
      setSaved((prev) => prev && { ...prev, ...bubbleModePatch(enabled, before.approximateRadiusMiles) });
    } finally {
      setIsSaving(false);
    }
  };

  // Pause sharing
  const handlePause = async () => {
    if (isSaving()) return;
    setIsSaving(true);
    setError(null);

    try {
      const result = await privacyStore.pauseSharing(props.circleId, pauseDuration());
      if (!result.success) {
        setError(result.error || t('circles.pauseFailed'));
        await rereadAfterFailedWrite();
        return;
      }
      // Refresh settings to show pause time. One that can't be read leaves
      // the form unknown again, not holding what it held before the pause:
      // its Save would un-pause.
      const updated = await privacyStore.fetchSettings(props.circleId);
      if (!updated) {
        setLoadState('failed');
        return;
      }
      setSettings(updated);
      setSaved(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('circles.pauseFailed'));
      await rereadAfterFailedWrite();
    } finally {
      setIsSaving(false);
    }
  };

  // Resume sharing
  //
  // The result is checked, like handleSetBubble above and for the same reason:
  // setting the local state regardless would show "sharing" to somebody the
  // server is still hiding. On success the form takes the server's answer for
  // the pause and the mode it ended in (back to the mode held before the
  // pause) and keeps any other edit not saved yet; on failure (an older server
  // has no /resume, or an answer lost on the way back) the error shows and the
  // form reads the server again before it can save.
  const handleResume = async () => {
    if (isSaving()) return;
    setIsSaving(true);
    setError(null);
    try {
      const result = await privacyStore.resumeSharing(props.circleId);
      if (!result.success || !result.settings) {
        setError(result.error || t('circles.privacyUpdateFailed'));
        await rereadAfterFailedWrite();
        return;
      }
      const back = result.settings;
      setSettings((prev) => ({
        ...prev,
        sharingMode: back.sharingMode,
        pausedUntil: back.pausedUntil,
        modeBeforePause: back.modeBeforePause,
        bubbleEnabled: back.bubbleEnabled,
        approximateRadiusMiles: back.approximateRadiusMiles,
        approximateUntil: back.approximateUntil,
      }));
      setSaved(back);
    } finally {
      setIsSaving(false);
    }
  };

  // The dialog is opened for the selected circle.
  const circleName = () =>
    circlesStore.circles().find((c) => c.id === props.circleId)?.name ?? '';

  // Same bubble the map draws: the same picture or initials, and the marker
  // builder's live/offline colours, so a row here and a pin out there read as
  // one person.
  const getInitials = (name: string) =>
    name.split(' ').map((n) => n[0]).join('').toUpperCase().slice(0, 2);

  return (
    <div class="modal-overlay" onClick={() => props.onClose()}>
      <Dialog class="modal privacy-modal" labelledBy={titleId} onEscape={() => props.onClose()}>
        {/* The circle's own name, not the dialog's function: you opened it
            from that circle, and the sections below say what each part is. */}
        <h3 id={titleId}>{circleName()}</h3>

        <Show when={error()}>
          <div class="error-message">{error()}</div>
        </Show>

        {/* Members first: who is in the circle
            is what people come here to check. */}
        <h4 class="privacy-section-title">{t('sidebar.members')}</h4>
        <div class="privacy-section">
          <Show when={props.members === null}>
            <p class="privacy-empty">{t('common.loading')}</p>
          </Show>
          <Show when={props.members !== null && props.members.length === 0}>
            <p class="privacy-empty">{t('circles.noMembers')}</p>
          </Show>
          <For each={props.members ?? []}>
            {(member) => (
              <div class="member-item compact">
                <MemberAvatar initials={getInitials(member.name)} picture={member.picture ?? null} live={member.isLive} />
                <div class="member-info">
                  <h4>
                    {member.name}
                    <Show when={member.isYou}>
                      <span class="badge you">{t('circles.you')}</span>
                    </Show>
                  </h4>
                  <p>
                    {member.sharingText ?? member.lastSeen}
                    <Show when={member.role === 'owner'}>
                      <span class="badge owner">{t('circles.owner')}</span>
                    </Show>
                    <Show when={member.role === 'admin'}>
                      <span class="badge admin">{t('circles.admin')}</span>
                    </Show>
                  </p>
                </div>
                {/* Not on my own row: it is filled from my personal feed,
                    which flows whatever this circle is sent. In this dialog,
                    where sharing with the circle is paused, a green "Sharing
                    location now" beside my name would say the opposite of the
                    switch below it (see the sidebar's row in MapView). */}
                <Show
                  when={!member.isYou}
                  // Its space is kept, so the rows stay aligned.
                  fallback={<div class="status-dot" style={{ visibility: 'hidden' }} aria-hidden="true" />}
                >
                  <div
                    class={`status-dot ${member.isLive ? '' : 'offline'}`}
                    role="img"
                    title={member.sharingText ?? (member.isLive ? t('circles.statusSharingNow') : t('circles.statusNoRecentLocation'))}
                    aria-label={member.sharingText ?? (member.isLive ? t('circles.statusSharingNow') : t('circles.statusNoRecentLocation'))}
                  />
                </Show>
              </div>
            )}
          </For>
        </div>

        {/* Location sharing: above the toggles on purpose. The
            toggles shape what is shared, and this is whether
            you are in the circle at all. Withdrawing is leaving
            the circle (its Leave action); pausing is below. */}
        <Show when={sharing() === true || ownStatus() !== null}>
          <h4 class="privacy-section-title">{t('consent.sectionTitle')}</h4>
          <div class="privacy-section">
            {/* Your sharing here when it is not on, in the words the others
                see next to your name, whatever the membership note below
                says about sharing in general (lib/memberSharing). */}
            <Show when={ownStatus()}>
              {(text) => <p class="privacy-note own-sharing-status" role="status">{text()}</p>}
            </Show>
            <Show when={sharing() === true}>
              <p class="privacy-note">{t('consent.isMembership')}</p>
            </Show>
          </div>
        </Show>

        <h4 class="privacy-section-title">{t('circles.privacySettings')}</h4>

        <Show when={loadState() !== 'loading'} fallback={<p class="privacy-empty">{t('common.loading')}</p>}>
        <Show
          when={loadState() === 'loaded'}
          fallback={
            <div class="privacy-section" data-testid="privacy-load-failed">
              <p class="error-message" role="alert">{t('circles.privacyLoadFailed')}</p>
              <div class="modal-actions">
                <button class="btn secondary" onClick={() => void loadSettings()}>
                  {t('circles.retry')}
                </button>
              </div>
            </div>
          }
        >

        {/* Sharing toggles */}
        <div class="privacy-section">
          <div class="toggle-row">
            <span class="privacy-toggle-label">
              <label for={realtimeId}>{t('circles.shareRealtime')}</label>
              <InfoPopover
                title={t('circles.shareRealtime')}
                text={t('circles.shareRealtimeDesc')}
                ariaLabel={t('common.aboutTopic', { topic: t('circles.shareRealtime') })}
              />
            </span>
            <input
              id={realtimeId}
              type="checkbox"
              checked={settings().shareRealtime}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  shareRealtime: e.currentTarget.checked,
                }))
              }
            />
          </div>

          <div class="toggle-row">
            <span class="privacy-toggle-label">
              <label for={historyId}>{t('circles.shareHistory')}</label>
              <InfoPopover
                title={t('circles.shareHistory')}
                text={t(isMinor() ? 'circles.shareHistoryDescMinor' : 'circles.shareHistoryDesc')}
                ariaLabel={t('common.aboutTopic', { topic: t('circles.shareHistory') })}
              />
            </span>
            <input
              id={historyId}
              type="checkbox"
              checked={settings().shareHistory}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  shareHistory: e.currentTarget.checked,
                }))
              }
            />
          </div>

          {/* While alerts about me are off, the phones send no battery level at
              all: the switch waits for that one, and says so. */}
          <div class="toggle-row" classList={{ disabled: !settings().allowAlertsOnMe }}>
            <span class="privacy-toggle-label">
              <label for={batteryId}>{t('circles.shareBattery')}</label>
              <InfoPopover
                title={t('circles.shareBattery')}
                text={t('circles.shareBatteryDesc')}
                ariaLabel={t('common.aboutTopic', { topic: t('circles.shareBattery') })}
              />
            </span>
            <input
              id={batteryId}
              type="checkbox"
              checked={settings().shareBattery}
              disabled={!settings().allowAlertsOnMe}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  shareBattery: e.currentTarget.checked,
                }))
              }
            />
          </div>
          {/* What the switch sends, and what for (no screen shows a member's battery). */}
          <Show when={!settings().allowAlertsOnMe}>
            <p class="hint-text">
              {t('circles.shareBatteryNeedsAlerts', { setting: t('circles.allowAlertsOnMe') })}
            </p>
          </Show>

          {/* Whether other members may set
              arrival/departure alerts about you. It
              is a server-side setting that defaults
              to on, so somebody whose only Pingolin
              surface is a browser needs it here to
              withdraw that consent. */}
          <div class="toggle-row">
            <span class="privacy-toggle-label">
              <label for={alertsOnMeId}>{t('circles.allowAlertsOnMe')}</label>
              <InfoPopover
                title={t('circles.allowAlertsOnMe')}
                text={t('circles.allowAlertsOnMeDesc')}
                ariaLabel={t('common.aboutTopic', { topic: t('circles.allowAlertsOnMe') })}
              />
            </span>
            <input
              id={alertsOnMeId}
              type="checkbox"
              checked={settings().allowAlertsOnMe}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  allowAlertsOnMe: e.currentTarget.checked,
                }))
              }
            />
          </div>
        </div>

        {/* Bubble mode */}
        <div class="privacy-section">
          <div class="privacy-section-heading">
            <h4>{t('circles.bubbleMode')}</h4>
            <InfoPopover
              title={t('circles.bubbleMode')}
              text={t('circles.bubbleModeHow')}
              ariaLabel={t('common.aboutTopic', { topic: t('circles.bubbleMode') })}
            />
          </div>
          {/* While paused, the switch and the radius show what the pause ends in
              (the server keeps both) and cannot be changed: an explicit mode
              would end the pause there and then. */}
          <Show when={isPausedNow()}>
            <p class="hint-text">{t('circles.bubbleWhilePaused')}</p>
          </Show>
          <div class="toggle-row">
            <span class="privacy-toggle-label">
              <label for={bubbleId}>{t('circles.bubbleMode')}</label>
            </span>
            <input
              id={bubbleId}
              type="checkbox"
              checked={settings().bubbleEnabled}
              // One write at a time: a switch while a Save, a pause or an
              // earlier switch is on its way would send a second write that
              // could land first.
              disabled={isPausedNow() || isSaving()}
              onChange={(e) => {
                const enabled = e.currentTarget.checked;
                setSettings((prev) => ({ ...prev, bubbleEnabled: enabled }));
                // Both directions reach the server: a switch turned off only
                // on this checkbox would leave the position blurred on the
                // server while the UI says it is exact.
                void handleSetBubble(enabled);
              }}
            />
          </div>
          <Show when={settings().bubbleEnabled}>
            <div class="form-group">
              <label for={bubbleRadiusId}>{t('circles.bubbleRadius')}</label>
              {/* Every whole mile from 1 to 25, the range enable_bubble
                  enforces, each labelled in the reader's unit
                  (lib/bubbleRadius). The value is always miles, so the
                  form holds what Save will store, the same guarantee
                  `bubbleModePatch` makes when the switch is turned on. */}
              <select
                id={bubbleRadiusId}
                class="form-input"
                disabled={isPausedNow()}
                onChange={(e) =>
                  setSettings((prev) => ({
                    ...prev,
                    approximateRadiusMiles: Math.min(
                      BUBBLE_MAX_MILES,
                      Math.max(BUBBLE_MIN_MILES, parseInt(e.currentTarget.value, 10) || BUBBLE_MIN_MILES)
                    ),
                  }))
                }
              >
                <For each={bubbleRadiusChoices(roadDistancesInMiles(), preferencesStore.locale())}>
                  {(choice) => (
                    <option value={choice.miles} selected={choice.miles === settings().approximateRadiusMiles}>
                      {choice.label}
                    </option>
                  )}
                </For>
              </select>
              {/* No "Apply radius" button: the
                  form already ends in Save, and
                  `updateSettings` sends
                  `approximate_radius_miles`
                  with the rest. */}
            </div>
          </Show>
        </div>

        {/* Pause sharing */}
        <div class="privacy-section">
          <h4>{t('circles.pauseSharing')}</h4>
          {/* Gated on the mode, not on the deadline. A row with
              sharing_mode='paused' and paused_until = NULL is a
              pause that never lifts (the server's auto-resume
              predicate requires a non-NULL deadline), and such
              rows exist. Keyed on `pausedUntil`, this would show
              such a user the Pause button and never the Resume
              one, with no way out of the pause from the site. */}
          <Show when={!isPausedNow()}>
            <div class="pause-controls">
              <div class="form-group">
                <label>{t('circles.pauseDuration')}</label>
                <input
                  type="number"
                  min="5"
                  max="1440"
                  value={pauseDuration()}
                  onInput={(e) => setPauseDuration(parseInt(e.currentTarget.value) || 30)}
                />
              </div>
              <button class="btn secondary" onClick={handlePause} disabled={isSaving()}>
                {t('circles.pauseSharing')}
              </button>
            </div>
          </Show>
          <Show when={isPausedNow()}>
            <div class="pause-active">
              <p class="paused-until">
                {settings().pausedUntil
                  ? t('sharingStatus.pausedUntil', { time: new Date(settings().pausedUntil!).toLocaleString() })
                  : t('circles.pausedIndefinitely')}
              </p>
              <button class="btn secondary" onClick={handleResume} disabled={isSaving()}>
                {t('circles.resumeSharing')}
              </button>
            </div>
          </Show>
        </div>

        {/* Device visibility */}
        <div class="privacy-section">
          <div class="privacy-section-heading">
            <h4>{t('circles.deviceVisibility')}</h4>
            <InfoPopover
              title={t('circles.deviceVisibility')}
              text={t('circles.deviceVisibilityDesc')}
              ariaLabel={t('common.aboutTopic', { topic: t('circles.deviceVisibility') })}
            />
          </div>

          <div class="toggle-row">
            <span class="privacy-toggle-label">
              <label for={devicesId}>{t('circles.showAllDevices')}</label>
            </span>
            <input
              id={devicesId}
              type="checkbox"
              checked={settings().showAllDevices}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  showAllDevices: e.currentTarget.checked,
                }))
              }
            />
          </div>

          {/* No primary-device picker.

              The server matches
              primary_device_pseudonym and that branch
              fails closed, so a pinned device that
              stops reporting would remove you from the
              circle while this screen kept showing the
              choice you made. track-android doesn't
              offer the control either.

              The default is the same in both clients: whichever of
              your devices reported last. `show_all_devices`
              above still covers the real multi-device case. */}
        </div>

        </Show>
        </Show>

        {/* Modal actions: Save only for a form that loaded. */}
        <div class="modal-actions">
          <button class="btn secondary" onClick={() => props.onClose()}>
            {t('circles.cancel')}
          </button>
          <Show when={loadState() === 'loaded'}>
            <button
              class="btn primary"
              onClick={handleSave}
              disabled={isSaving()}
            >
              {isSaving() ? t('circles.saving') : t('circles.save')}
            </button>
          </Show>
        </div>
      </Dialog>
    </div>
  );
};

export default PrivacySettingsModal;
