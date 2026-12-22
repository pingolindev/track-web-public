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
 * PlaceAlertModal: modal for creating/editing place alerts
 *
 * Features:
 * - "Just me" alerts that need NO circle and no share (subscriber-side)
 * - Select target member to monitor
 * - Multi-circle selection (create one alert per selected circle)
 * - Arrival/departure toggles
 * - Schedule configuration (days, time window)
 * - Notification preferences
 */

import { createUniqueId, Component, createSignal, Show, For, createMemo } from 'solid-js';
import { placeAlertsStore, DAYS_OF_WEEK, type PlaceAlert } from '../stores/placeAlerts';
import { circlesStore } from '../stores/circles';
import { authStore } from '../stores/auth';
import { alertDialogSubject, seedOnOpen } from '../lib/dialogSeed';
import { useT } from '../lib/i18n';
import LimitPrompt from './LimitPrompt';
import Dialog from './Dialog';
import { InfoPopover } from './InfoPopover';

interface Place {
  id: string;
  name: string;
  circleId: string | null;
}

interface Member {
  id: string;
  displayName: string | null;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  place: Place | null;
  members: Member[];
  editingAlert?: PlaceAlert | null;
  onSuccess?: () => void;
}

const PlaceAlertModal: Component<Props> = (props) => {
  const t = useT();
  const titleId = createUniqueId();

  // Available circles for multi-select
  const availableCircles = createMemo(() => {
    return circlesStore.circles().map(c => ({ id: c.id, name: c.name }));
  });

  // Resolve circle name for context label (editing mode)
  const alertCircleName = createMemo(() => {
    const circleId = props.place?.circleId;
    if (!circleId) return null;
    const circle = circlesStore.circles().find(c => c.id === circleId);
    return circle?.name || null;
  });

  // Form state
  const [targetUserId, setTargetUserId] = createSignal<string | null>(null);
  const [selectedCircleIds, setSelectedCircleIds] = createSignal<string[]>([]);
  /**
   * "Just me": an alert on the user's own movements, evaluated on this device.
   *
   * It needs no circle and no share. Sharing a place wraps its content key for
   * the circle, making its name and coordinates decryptable by every member, so
   * requiring a circle here would make people reveal their home to get an alert
   * on it. With no circle the alert is stored with a NULL circle_id and no match
   * hashes, and nothing is routed through the server.
   */
  const [justMe, setJustMe] = createSignal(false);
  const [alertOnArrival, setAlertOnArrival] = createSignal(true);
  const [alertOnDeparture, setAlertOnDeparture] = createSignal(false);
  const [selectedDays, setSelectedDays] = createSignal<string[]>([]);
  const [useSchedule, setUseSchedule] = createSignal(false);
  const [startTime, setStartTime] = createSignal('08:00');
  const [endTime, setEndTime] = createSignal('18:00');
  const [notifyPush, setNotifyPush] = createSignal(true);
  const [notifyEmail, setNotifyEmail] = createSignal(false);
  const [isRecurring, setIsRecurring] = createSignal(true);
  const [localError, setLocalError] = createSignal<string | null>(null);
  // Which per-alert action is in flight, so its own button shows progress and
  // Save is held meanwhile. Only ever set while editing an alert.
  const [actionBusy, setActionBusy] = createSignal<'toggle' | 'delete' | null>(null);

  // Seeded when the dialog opens, or opens on another alert or place, and
  // never again while it stays open (lib/dialogSeed.ts). A new alert's first
  // member comes from the member list, which the location poll replaces
  // whenever a member moves; a re-seed would undo every choice the person
  // had made.
  seedOnOpen(() => alertDialogSubject(props), () => {
    if (props.editingAlert) {
      // Editing existing alert
      setTargetUserId(props.editingAlert.targetUserId);
      setAlertOnArrival(props.editingAlert.alertOnArrival);
      setAlertOnDeparture(props.editingAlert.alertOnDeparture);
      setSelectedDays(props.editingAlert.activeDays || []);
      setUseSchedule(!!props.editingAlert.activeDays && props.editingAlert.activeDays.length > 0);
      setStartTime(props.editingAlert.activeStartTime || '08:00');
      setEndTime(props.editingAlert.activeEndTime || '18:00');
      setNotifyPush(props.editingAlert.notifyPush);
      setNotifyEmail(props.editingAlert.notifyEmail);
      setIsRecurring(props.editingAlert.isRecurring);
    } else {
      // Creating new alert: reset form
      resetForm();
      // Default to first member
      if (props.members.length > 0) {
        setTargetUserId(props.members[0].id);
      }
      // Pre-select the place's circle if it has one
      if (props.place?.circleId) {
        setSelectedCircleIds([props.place.circleId]);
      }
    }
  });

  const resetForm = () => {
    setTargetUserId(null);
    setSelectedCircleIds([]);
    setJustMe(false);
    setAlertOnArrival(true);
    setAlertOnDeparture(false);
    setSelectedDays([]);
    setUseSchedule(false);
    setStartTime('08:00');
    setEndTime('18:00');
    setNotifyPush(true);
    setNotifyEmail(false);
    setIsRecurring(true);
    setLocalError(null);
  };

  const handleClose = () => {
    setActionBusy(null);
    resetForm();
    props.onClose();
  };

  /**
   * Pause or resume the alert being edited. This is the only web surface that
   * can: a background run never touches `isActive`, and the place dialog
   * round-trips it. On success the change is applied and the editor closes (the
   * bell reflects it); on failure its words show in the form.
   */
  const handleToggleActive = async () => {
    const editing = props.editingAlert;
    if (!editing || actionBusy()) return;
    setActionBusy('toggle');
    setLocalError(null);
    const ok = await placeAlertsStore.toggleAlertActive(editing.id);
    setActionBusy(null);
    if (ok) {
      props.onSuccess?.();
      handleClose();
    } else {
      setLocalError(placeAlertsStore.error() || t('placeAlerts.saveFailed'));
    }
  };

  /** Delete the single alert being edited, then close. */
  const handleDelete = async () => {
    const editing = props.editingAlert;
    if (!editing || actionBusy()) return;
    setActionBusy('delete');
    setLocalError(null);
    const ok = await placeAlertsStore.deleteAlert(editing.id);
    setActionBusy(null);
    if (ok) {
      props.onSuccess?.();
      handleClose();
    } else {
      setLocalError(placeAlertsStore.error() || t('placeAlerts.saveFailed'));
    }
  };

  const toggleCircle = (circleId: string) => {
    setSelectedCircleIds(prev =>
      prev.includes(circleId)
        ? prev.filter(id => id !== circleId)
        : [...prev, circleId]
    );
  };

  const toggleDay = (day: string) => {
    setSelectedDays(prev =>
      prev.includes(day)
        ? prev.filter(d => d !== day)
        : [...prev, day]
    );
  };

  const handleSave = async () => {
    if (!props.place) return;
    if (!targetUserId()) {
      setLocalError(t('placeAlerts.selectMember'));
      return;
    }
    if (!alertOnArrival() && !alertOnDeparture()) {
      setLocalError(t('placeAlerts.selectTrigger'));
      return;
    }

    setLocalError(null);

    if (props.editingAlert) {
      // Update existing alert (single alert, no multi-circle)
      const success = await placeAlertsStore.updateAlert(props.editingAlert.id, {
        alertOnArrival: alertOnArrival(),
        alertOnDeparture: alertOnDeparture(),
        activeDays: useSchedule() && selectedDays().length > 0 ? selectedDays() : null,
        activeStartTime: useSchedule() ? startTime() : null,
        activeEndTime: useSchedule() ? endTime() : null,
        notifyPush: notifyPush(),
        notifyEmail: notifyEmail(),
        // Round-trip the existing notifySms: the web UI has no SMS field and the
        // backend UPDATE is full-replace (not COALESCE), so sending false would
        // clear an SMS opt-in another client (mobile) set. Preserve what we hold.
        notifySms: props.editingAlert.notifySms ?? false,
        isRecurring: isRecurring(),
        isActive: props.editingAlert.isActive,
        // Round-trip the existing expiry: the web edit UI doesn't expose an expiry
        // field, and the backend UPDATE overwrites expires_at (not COALESCE), so
        // sending null here would clear an expiry another client (mobile) set. Send
        // the value we already hold so a web edit preserves it, and clients that do
        // expose expiry can still clear it.
        expiresAt: props.editingAlert.expiresAt ?? null,
      });

      if (success) {
        props.onSuccess?.();
        handleClose();
      } else {
        setLocalError(placeAlertsStore.error() || t('placeAlerts.saveFailed'));
      }
    } else {
      // "Just me": one alert, no circle, target = this user. createAlert already
      // handles an absent circleId: resolveAlertHashCircle returns null, so the
      // request omits circle_id and withholds the match hashes. That is the row
      // shape the mobile clients create for a self alert, and it is what lets
      // the alert live on an unshared personal place.
      if (justMe()) {
        const selfId = authStore.user()?.id;
        if (!selfId) {
          setLocalError(t('placeAlerts.saveFailed'));
          return;
        }
        const alertId = await placeAlertsStore.createAlert({
          placeId: props.place.id,
          targetUserId: selfId,
          alertOnArrival: alertOnArrival(),
          alertOnDeparture: alertOnDeparture(),
          activeDays: useSchedule() && selectedDays().length > 0 ? selectedDays() : undefined,
          activeStartTime: useSchedule() ? startTime() : undefined,
          activeEndTime: useSchedule() ? endTime() : undefined,
          notifyPush: notifyPush(),
          notifyEmail: notifyEmail(),
          isRecurring: isRecurring(),
        });
        if (alertId) {
          props.onSuccess?.();
          handleClose();
        } else {
          setLocalError(placeAlertsStore.error() || t('placeAlerts.saveFailed'));
        }
        return;
      }

      // Create new alerts, one per selected circle
      const circleIds = selectedCircleIds();

      if (circleIds.length === 0) {
        setLocalError(t('placeAlerts.selectCircle'));
        return;
      }

      let allSucceeded = true;
      let lastError: string | null = null;

      for (const circleId of circleIds) {
        // Thread the user-selected circle so the alert's match hashes (and its
        // routing circle_id) are derived under that circle's key, not by the
        // place-topology heuristic, which returns null for a personal place shared
        // to ≠1 circle and would leave the alert dead. One alert per distinct
        // selected circle.
        const alertId = await placeAlertsStore.createAlert({
          placeId: props.place.id,
          circleId,
          targetUserId: targetUserId()!,
          alertOnArrival: alertOnArrival(),
          alertOnDeparture: alertOnDeparture(),
          activeDays: useSchedule() && selectedDays().length > 0 ? selectedDays() : undefined,
          activeStartTime: useSchedule() ? startTime() : undefined,
          activeEndTime: useSchedule() ? endTime() : undefined,
          notifyPush: notifyPush(),
          notifyEmail: notifyEmail(),
          isRecurring: isRecurring(),
        });

        if (!alertId) {
          allSucceeded = false;
          lastError = placeAlertsStore.error();
        }
      }

      if (allSucceeded) {
        props.onSuccess?.();
        handleClose();
      } else {
        setLocalError(lastError || t('placeAlerts.saveFailed'));
      }
    }
  };

  const getDayLabel = (day: string): string => {
    return t(`placeAlerts.day_${day}`);
  };

  return (
    <Show when={props.isOpen && props.place}>
      <div class="modal-overlay" onClick={(e) => e.target === e.currentTarget && handleClose()}>
        <Dialog class="modal place-alert-modal" labelledBy={titleId} onEscape={handleClose}>
          <div class="modal-header">
            <h2 id={titleId}>
              {props.editingAlert ? t('placeAlerts.editAlert') : t('placeAlerts.createAlert')}
            </h2>
            <button class="modal-close" onClick={handleClose} aria-label={t('common.close')}>
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <div class="modal-content">
            {/* Place info */}
            <div class="place-info">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                <circle cx="12" cy="10" r="3" />
              </svg>
              <span>{props.place!.name}</span>
            </div>
            {/*
              One summary stays visible so the choice is understandable without
              opening help. The full background/privacy model is reference copy:
              it changes what people need to know about reliability, but it does
              not need to push the form controls below the fold on every visit.

              The help says where each alert runs: "Just me" only
              in this browser, while Track is open; one on a
              place shared with the circle even while the browser
              is closed; any other on the person's own devices. A
              label that implied every alert needs a shared place
              would push users to share their home to get one.
            */}
            <div class="place-alert-guide">
              <p class="form-helper">{t('placeAlerts.helperIntro')}</p>
              <InfoPopover
                title={t('placeAlerts.title')}
                text={justMe() ? t('placeAlerts.helperJustMe') : t('placeAlerts.helperShared')}
                ariaLabel={t('common.aboutTopic', { topic: t('placeAlerts.title') })}
              />
            </div>

            {/* "Just me": the alert that needs no circle and no share */}
            <Show when={!props.editingAlert}>
              <div class="form-group">
                <label class="checkbox-label">
                  <input
                    type="checkbox"
                    checked={justMe()}
                    onChange={(e) => setJustMe(e.currentTarget.checked)}
                  />
                  {/* No `|| 'fallback'` here: useT returns the key
                      itself for a missing translation (i18n/index.tsx
                      `return key`), so the key is always truthy and
                      such a fallback would never show. The string
                      lives in locales/en.json instead. */}
                  <span>{t('placeAlerts.justMe')}</span>
                </label>
              </div>
            </Show>

            {/* Circle selection: multi-select when creating, label when editing */}
            <Show when={props.editingAlert && alertCircleName()}>
              <div class="boundary-alerts-circle-label">
                {t('places.alertsForCircle').replace('{circleName}', alertCircleName()!)}
              </div>
            </Show>
            <Show when={!props.editingAlert && !justMe() && availableCircles().length > 0}>
              <div class="form-group">
                <label>{t('placeAlerts.circles')}</label>
                <div class="form-helper" style="margin-bottom: 8px;">
                  {t('placeAlerts.circlesHelp')}
                </div>
                <div class="circle-checkboxes">
                  <For each={availableCircles()}>
                    {(circle) => (
                      <label class="checkbox-label">
                        <input
                          type="checkbox"
                          checked={selectedCircleIds().includes(circle.id)}
                          onChange={() => toggleCircle(circle.id)}
                        />
                        <span>{circle.name}</span>
                      </label>
                    )}
                  </For>
                </div>
              </div>
            </Show>

            {/* Target member selection: "Just me" fixes the target to this user */}
            <Show when={!props.editingAlert && !justMe()}>
              <div class="form-group">
                <label>{t('placeAlerts.targetMember')}</label>
                <select
                  class="form-select"
                  value={targetUserId() || ''}
                  onChange={(e) => setTargetUserId(e.currentTarget.value || null)}
                >
                  <option value="">{t('placeAlerts.selectMember')}</option>
                  <For each={props.members}>
                    {(member) => (
                      <option value={member.id}>
                        {member.displayName || t('placeAlerts.unknownMember')}
                      </option>
                    )}
                  </For>
                </select>
              </div>
            </Show>

            {/* Trigger selection */}
            <div class="form-group">
              <label>{t('placeAlerts.alertWhen')}</label>
              <div class="trigger-options">
                <label class="checkbox-label">
                  <input
                    type="checkbox"
                    checked={alertOnArrival()}
                    onChange={(e) => setAlertOnArrival(e.currentTarget.checked)}
                  />
                  <span>{t('placeAlerts.onArrival')}</span>
                </label>
                <label class="checkbox-label">
                  <input
                    type="checkbox"
                    checked={alertOnDeparture()}
                    onChange={(e) => setAlertOnDeparture(e.currentTarget.checked)}
                  />
                  <span>{t('placeAlerts.onDeparture')}</span>
                </label>
              </div>
            </div>

            {/* Schedule toggle */}
            <div class="form-group">
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  checked={useSchedule()}
                  onChange={(e) => setUseSchedule(e.currentTarget.checked)}
                />
                <span>{t('placeAlerts.useSchedule')}</span>
              </label>
            </div>

            {/* Schedule configuration */}
            <Show when={useSchedule()}>
              <div class="schedule-config">
                <div class="form-group">
                  <label>{t('placeAlerts.activeDays')}</label>
                  <div class="days-selector">
                    <For each={[...DAYS_OF_WEEK]}>
                      {(day) => (
                        <button
                          class={`day-btn ${selectedDays().includes(day) ? 'selected' : ''}`}
                          onClick={() => toggleDay(day)}
                        >
                          {getDayLabel(day).substring(0, 3)}
                        </button>
                      )}
                    </For>
                  </div>
                </div>

                <div class="form-group time-range">
                  <div class="time-input-group">
                    <label>{t('placeAlerts.startTime')}</label>
                    <input
                      type="time"
                      class="form-input"
                      value={startTime()}
                      onInput={(e) => setStartTime(e.currentTarget.value)}
                    />
                  </div>
                  <span class="time-separator">-</span>
                  <div class="time-input-group">
                    <label>{t('placeAlerts.endTime')}</label>
                    <input
                      type="time"
                      class="form-input"
                      value={endTime()}
                      onInput={(e) => setEndTime(e.currentTarget.value)}
                    />
                  </div>
                </div>
              </div>
            </Show>

            {/* Notification preferences */}
            <div class="form-group">
              <label>{t('placeAlerts.notifications')}</label>
              <div class="notification-options">
                <label class="checkbox-label">
                  <input
                    type="checkbox"
                    checked={notifyPush()}
                    onChange={(e) => setNotifyPush(e.currentTarget.checked)}
                  />
                  <span>{t('placeAlerts.notifyPush')}</span>
                </label>
                <label class="checkbox-label">
                  <input
                    type="checkbox"
                    checked={notifyEmail()}
                    onChange={(e) => setNotifyEmail(e.currentTarget.checked)}
                  />
                  <span>{t('placeAlerts.notifyEmail')}</span>
                </label>
              </div>
            </div>

            {/* Recurring toggle */}
            <div class="form-group">
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  checked={isRecurring()}
                  onChange={(e) => setIsRecurring(e.currentTarget.checked)}
                />
                <span>{t('placeAlerts.recurring')}</span>
              </label>
              <div class="form-helper">{t('placeAlerts.recurringHelp')}</div>
            </div>

            <Show when={localError()}>
              <Show when={placeAlertsStore.limitError()} fallback={<div class="error-message">{localError()}</div>}>
                {(li) => (
                  <LimitPrompt errorCode={li().errorCode} quota={li().quota} error={li().error} />
                )}
              </Show>
            </Show>

            <div class="form-actions">
              {/* An existing alert can be paused/resumed and deleted here, the
                  per-alert actions.
                  Disable/Enable is the only web surface that sets `isActive`. */}
              <Show when={props.editingAlert}>
                <button
                  class="btn btn-secondary"
                  onClick={handleToggleActive}
                  disabled={!!actionBusy() || placeAlertsStore.isSaving()}
                >
                  {actionBusy() === 'toggle'
                    ? t('common.loading')
                    : props.editingAlert!.isActive
                      ? t('placeAlerts.disable')
                      : t('placeAlerts.enable')}
                </button>
                <button
                  class="btn btn-danger"
                  onClick={handleDelete}
                  disabled={!!actionBusy() || placeAlertsStore.isSaving()}
                >
                  {actionBusy() === 'delete' ? t('common.deleting') : t('placeAlerts.delete')}
                </button>
              </Show>
              <button class="btn btn-secondary" onClick={handleClose}>
                {t('common.cancel')}
              </button>
              <button
                class="btn btn-primary"
                onClick={handleSave}
                disabled={placeAlertsStore.isSaving() || !!actionBusy()}
              >
                {placeAlertsStore.isSaving() ? t('common.saving') : t('common.save')}
              </button>
            </div>
          </div>
        </Dialog>
      </div>
    </Show>
  );
};

export default PlaceAlertModal;
