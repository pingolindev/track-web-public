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
 * Notification Preferences Modal: configure push and email notification delivery
 */

import { createUniqueId, Component, createSignal, createEffect, Show, For } from 'solid-js';
import { apiGet, apiPut, isApiSuccess } from '../lib/apiClient';
import {
  NOTIFICATION_CATEGORIES, lockedNote, emailLockedNote, isLocked, categoryLabel, pushRowLabel, noEmailTitle, buildPreferencesUpdate,
} from '../lib/notificationCategories';
import { useT } from '../lib/i18n';
import Dialog from './Dialog';
import { InfoPopover } from './InfoPopover';
import { authStore } from '../stores/auth';
import { isVermontMinor, MINOR_PUSH_KINDS, type MinorPushKind } from '../lib/vermont';
import { getNotificationPermission, isPushSupported, requestNotificationPermission, subscribeToPush } from '../lib/webpush';
import { readMutedKinds, writeMutedKinds, type SoundKind } from '../lib/notificationSounds';

/**
 * Each kind's row name: the category's, or one of the two rows only a Vermont
 * minor sees. The circle notification is the category's "Circle
 * notifications": never "SOS", in any language.
 */
const KIND_LABEL_KEYS: Record<MinorPushKind, string> = {
  circle_invite: 'notificationPrefs.category_circleInvites',
  member_joined: 'notificationPrefs.category_memberJoined',
  place_alert: 'notificationPrefs.category_placeAlerts',
  safety_alert: 'notificationPrefs.category_alertRules',
  destination: 'notificationPrefs.category_destinations',
  check_in: 'notificationPrefs.category_checkIns',
  sos: 'notificationPrefs.category_circleNotifications',
  account: 'notificationPrefs.kind_account',
  other: 'notificationPrefs.kind_other',
};

interface NotificationPreferencesModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface Preferences {
  push_enabled: boolean;
  email_enabled: boolean;
  circle_invite_push: boolean | null;
  circle_invite_email: boolean | null;
  member_joined_push: boolean | null;
  member_joined_email: boolean | null;
  place_alert_push: boolean | null;
  place_alert_email: boolean | null;
  safety_alert_push: boolean | null;
  safety_alert_email: boolean | null;
  sos_push: boolean | null;
  sos_email: boolean | null;
  // Destinations cover both `destination_shared` and `destination_arrival`
  // pushes via a single server-side opt-out. Push-only: there is no
  // `destination_email` column, so this row has no email control.
  destination_push: boolean | null;
  // Check-ins. Push-only for the same reason as destinations: nothing sends a
  // check-in by email.
  check_in_push: boolean | null;
  // The kinds a minor whose browser is in Vermont turned on; each is off until turned on.
  minor_pushes_on?: string[];
}

const NotificationPreferencesModal: Component<NotificationPreferencesModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();
  const [prefs, setPrefs] = createSignal<Preferences | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [saved, setSaved] = createSignal(false);
  /** The preferences couldn't be read: said, with Try again, not a spinner forever. */
  const [loadFailed, setLoadFailed] = createSignal(false);
  /** The kinds this browser shows without a sound: kept here only (lib/notificationSounds), saved with the rest. */
  const [mutedKinds, setMutedKinds] = createSignal<Set<SoundKind>>(new Set());

  createEffect(() => {
    if (props.isOpen) {
      loadPreferences();
      void readMutedKinds().then(setMutedKinds);
    }
  });

  const loadPreferences = async () => {
    setLoading(true);
    setError(null);
    setLoadFailed(false);
    try {
      const response = await apiGet<Preferences>('/api/v1/notifications/preferences');
      // apiGet answers a failure; it doesn't throw. Unread, the dialog would
      // stay on "Loading..." for good.
      if (isApiSuccess(response)) {
        setPrefs(response.data);
      } else {
        setLoadFailed(true);
      }
    } catch (e) {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  };

  const savePreferences = async () => {
    const current = prefs();
    if (!current) return;

    setSaving(true);
    setError(null);
    setSaved(false);
    // This browser's sounds are its own: written here, never sent.
    await writeMutedKinds(mutedKinds());
    try {
      // Locked categories are stripped rather than echoed back (see
      // buildPreferencesUpdate). The server COALESCEs a missing field to the
      // stored value, so omitting them leaves them unchanged. A minor whose
      // browser is in Vermont sets only the kinds and email: the usual push
      // switches stay as stored.
      const body = vermontMinor()
        ? { minor_pushes_on: current.minor_pushes_on ?? [], email_enabled: current.email_enabled }
        : buildPreferencesUpdate(current as unknown as Record<string, unknown>);
      const response = await apiPut<Preferences>('/api/v1/notifications/preferences', body);
      if (isApiSuccess(response)) {
        setPrefs(response.data);
        setSaved(true);
        setTimeout(() => setSaved(false), 2000);
      } else {
        setError(t('notificationPrefs.saveFailed'));
      }
    } catch (e) {
      setError(t('notificationPrefs.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const updatePref = (key: keyof Preferences, value: boolean) => {
    setPrefs((p) => p ? { ...p, [key]: value } : p);
  };

  const soundOn = (kind: SoundKind): boolean => kind === 'sos' || !mutedKinds().has(kind);
  const setSound = (kind: SoundKind, on: boolean) => {
    setMutedKinds((before) => {
      const next = new Set(before);
      if (on) next.delete(kind);
      else next.add(kind);
      return next;
    });
  };

  /** A minor whose browser is in Vermont (lib/vermont.ts): the kinds instead of the push switches. */
  const vermontMinor = () => isVermontMinor(authStore.user()?.minor != null);
  const kindOn = (kind: MinorPushKind): boolean => (prefs()?.minor_pushes_on ?? []).includes(kind);
  const setKind = async (kind: MinorPushKind, on: boolean) => {
    setPrefs((p) => {
      if (!p) return p;
      const others = (p.minor_pushes_on ?? []).filter((k) => k !== kind);
      return { ...p, minor_pushes_on: on ? [...others, kind] : others };
    });
    // Turning a kind on is the one time the browser is asked for permission: what they asked for needs it.
    if (on && isPushSupported() && getNotificationPermission() === 'default') {
      if ((await requestNotificationPermission()) === 'granted') await subscribeToPush();
    }
  };

  const resolvedPush = (key: keyof Preferences): boolean => {
    const p = prefs();
    if (!p) return true;
    const val = p[key];
    return val !== null && val !== undefined ? val as boolean : p.push_enabled;
  };

  const resolvedEmail = (key: keyof Preferences): boolean => {
    const p = prefs();
    if (!p) return false;
    const val = p[key];
    return val !== null && val !== undefined ? val as boolean : p.email_enabled;
  };

  const handleClose = () => {
    setError(null);
    setSaved(false);
    props.onClose();
  };

  return (
    <Show when={props.isOpen}>
      <div class="modal-overlay" onClick={handleClose}>
        <Dialog class="modal notification-prefs-modal" labelledBy={titleId} onEscape={handleClose}>
          <div class="modal-header">
            <h2 id={titleId}>{t('notificationPrefs.title')}</h2>
            <button class="modal-close" onClick={handleClose} aria-label={t('common.close')}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <div class="modal-body">
            <Show when={error()}>
              <div class="error-message">{error()}</div>
            </Show>
            <Show when={saved()}>
              <div class="success-message">{t('notificationPrefs.saved')}</div>
            </Show>

            <Show when={!loading() && prefs()} fallback={
              <Show
                when={!loading() && loadFailed()}
                fallback={<div class="loading-state"><span class="spinner" /> {t('common.loading')}</div>}
              >
                <div class="error-message" role="alert" data-testid="prefs-load-failed">
                  {t('notificationPrefs.loadFailed')}{' '}
                  <button class="btn btn-secondary btn-xs" onClick={() => void loadPreferences()}>{t('notificationPrefs.tryAgain')}</button>
                </div>
              </Show>
            }>
              {/* A minor whose browser is in Vermont: each kind off until they turn it on,
                  and none at night. Nothing else on this page or elsewhere asks them to. */}
              <Show when={vermontMinor()}>
                <div class="prefs-section" data-testid="vermont-kinds">
                  <h3>{t('notificationPrefs.pushNotifications')}</h3>
                  <p class="prefs-description">{t('notificationPrefs.vermontHint')}</p>
                  <For each={MINOR_PUSH_KINDS}>{(kind) => (
                    <label class="toggle-row">
                      <input type="checkbox" checked={kindOn(kind)}
                        aria-label={t('notificationPrefs.pushFor', { label: t(KIND_LABEL_KEYS[kind]) })}
                        onChange={(e) => void setKind(kind, e.currentTarget.checked)} />
                      <span>{t(KIND_LABEL_KEYS[kind])}</span>
                    </label>
                  )}</For>
                </div>
                <div class="prefs-section">
                  <label class="toggle-row">
                    <input type="checkbox" checked={prefs()!.email_enabled}
                      onChange={(e) => updatePref('email_enabled', e.currentTarget.checked)} />
                    <span>{t('notificationPrefs.emailNotifications')}</span>
                  </label>
                </div>
              </Show>

              <Show when={!vermontMinor()}>
              <div class="prefs-section">
                <h3>{t('notificationPrefs.globalTitle')}</h3>
                <p class="prefs-description">{t('notificationPrefs.globalHint')}</p>
                <label class="toggle-row">
                  <input type="checkbox" checked={prefs()!.push_enabled}
                    onChange={(e) => updatePref('push_enabled', e.currentTarget.checked)} />
                  <span>{t('notificationPrefs.pushNotifications')}</span>
                </label>
                <label class="toggle-row">
                  <input type="checkbox" checked={prefs()!.email_enabled}
                    onChange={(e) => updatePref('email_enabled', e.currentTarget.checked)} />
                  <span>{t('notificationPrefs.emailNotifications')}</span>
                </label>
              </div>

              <div class="prefs-section">
                <div class="prefs-section-heading">
                  <h3>{t('notificationPrefs.perCategoryTitle')}</h3>
                  {/*
                    What the boxes do: a box shows the
                    global setting until it is changed, and
                    a change is kept as that kind's own
                    setting. The always-on explanation stays
                    available beside the locked rows without
                    taking a paragraph above every category.
                  */}
                  <InfoPopover
                    title={t('notificationPrefs.perCategoryTitle')}
                    text={[
                      t('notificationPrefs.perCategoryHint'),
                      lockedNote(t),
                      emailLockedNote(t),
                      t('notificationPrefs.soundHint'),
                    ]}
                    ariaLabel={t('common.aboutTopic', { topic: t('notificationPrefs.perCategoryTitle') })}
                  />
                </div>

                <div class="category-grid">
                  <div class="category-header">
                    <span></span><span>{t('notificationPrefs.columnPush')}</span><span>{t('notificationPrefs.columnEmail')}</span><span>{t('notificationPrefs.columnSound')}</span>
                  </div>
                  <For each={NOTIFICATION_CATEGORIES}>{(cat) => (
                    <div class={isLocked(cat) ? 'category-row category-row-locked' : 'category-row'}>
                      <span>{pushRowLabel(cat, t)}</span>
                      <Show
                        when={cat.pushKey}
                        fallback={
                          /* Not a switch: the server delivers this family whatever
                             the column says. Shown, and shown locked, so the reason
                             is discoverable instead of being a silent gap. */
                          <span class="category-locked" role="img" aria-label={lockedNote(t)}>&#128274;</span>
                        }
                      >
                        <input type="checkbox" checked={resolvedPush(cat.pushKey as keyof Preferences)}
                          aria-label={t('notificationPrefs.pushFor', { label: categoryLabel(cat, t) })}
                          onChange={(e) => updatePref(cat.pushKey as keyof Preferences, e.currentTarget.checked)} />
                      </Show>
                      <Show
                        when={cat.emailKey}
                        fallback={
                          isLocked(cat)
                            ? <span class="category-locked" role="img" aria-label={emailLockedNote(t)}>&#128274;</span>
                            : <span class="category-na" title={noEmailTitle(cat, t)}>&#8212;</span>
                        }
                      >
                        <input type="checkbox" checked={resolvedEmail(cat.emailKey as keyof Preferences)}
                          aria-label={t('notificationPrefs.emailFor', { label: categoryLabel(cat, t) })}
                          onChange={(e) => updatePref(cat.emailKey as keyof Preferences, e.currentTarget.checked)} />
                      </Show>
                      {/* This browser's sound for the kind. "Notify my circle" always sounds: shown on and fixed. */}
                      <input type="checkbox" checked={soundOn(cat.soundKind)} disabled={cat.soundKind === 'sos'}
                        title={cat.soundKind === 'sos' ? t('notificationPrefs.soundAlways') : undefined}
                        aria-label={t('notificationPrefs.soundFor', { label: categoryLabel(cat, t) })}
                        onChange={(e) => setSound(cat.soundKind, e.currentTarget.checked)} />
                    </div>
                  )}</For>
                </div>
              </div>
              </Show>
            </Show>
          </div>

          <div class="modal-footer">
            <button class="btn btn-secondary" onClick={handleClose}>{t('common.cancel')}</button>
            <button class="btn btn-primary" onClick={savePreferences} disabled={saving() || loading()}>
              {saving() ? t('common.saving') : t('common.save')}
            </button>
          </div>
        </Dialog>
      </div>
    </Show>
  );
};

export default NotificationPreferencesModal;
