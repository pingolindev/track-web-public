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
 * SafetyRulesModal: unified modal for creating and managing safety rules
 *
 * Rule types:
 * - Low Battery: Notify when a member's battery drops below a threshold
 * - Offline: Notify when a member goes offline for a duration
 * - Inactivity: Notify when a member hasn't moved for a duration
 *
 * Features:
 * - Create and manage all person-monitoring rules in one place
 * - Select target member to monitor
 * - Configure notification preferences
 * - View and manage existing rules
 */

import { createUniqueId, Component, createSignal, Show, For, createEffect, onCleanup } from 'solid-js';
import {
  alertsStore,
  type AlertRule,
  type AlertRuleType,
  type AlertConditions,
  type InactivityAlertRule,
  type InactivityWatches,
  type CheckInMode,
  isInactivityAlert,
  isCheckInRule,
} from '../stores/alerts';
import { useT } from '../lib/i18n';
import { checkInsStore } from '../stores/checkIns';
import { formatTime, formatDate, formatTimeIn, formatDateIn } from '../stores/preferences';
import { countdownLine, selfRuleDeadline } from '../lib/selfCheckInCountdown';
import {
  browserZone,
  latestOccurrence,
  nextOccurrence,
  scheduleSummary,
  scheduledCountdownLine,
  type CheckInSchedule,
} from '../lib/checkInSchedule';
import { useI18n } from '../lib/i18n';
import { rulePushes } from '../lib/alertRuleDelivery';
import { WAITING_TO_SYNC } from '../stores/circles';
import { pendingChangesStore, tooManyText } from '../stores/pendingChanges';
import LimitPrompt from './LimitPrompt';
import { PendingChangeItem } from './PendingChanges';
import Dialog from './Dialog';
import { InfoPopover } from './InfoPopover';

interface Circle {
  id: string;
  name: string;
}

interface Member {
  id: string;
  displayName: string | null;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  circles: Circle[];
  members: Member[];
  currentUserId: string | null;
  onViewEvents?: () => void;
}

const SafetyRulesModal: Component<Props> = (props) => {
  const t = useT();
  const titleId = createUniqueId();

  // View state
  const [showForm, setShowForm] = createSignal(false);
  const [editingRule, setEditingRule] = createSignal<AlertRule | null>(null);

  // Form state
  const [selectedCircleId, setSelectedCircleId] = createSignal<string | null>(null);
  const [targetUserId, setTargetUserId] = createSignal<string | null>(null);
  const [ruleType, setRuleType] = createSignal<AlertRuleType>('low_battery');
  const [batteryThreshold, setBatteryThreshold] = createSignal(20);
  // Push only: no e-mail is sent for a low-battery or inactivity alert, so
  // there is no box for one.
  const [notifyPush, setNotifyPush] = createSignal(true);
  const [localError, setLocalError] = createSignal<string | null>(null);

  // Inactivity-specific state
  const [isSelfAlert, setIsSelfAlert] = createSignal(false);
  const [inactivityTimeout, setInactivityTimeout] = createSignal(60); // minutes; whole hours only, see the picker
  const [notifyOnReturn, setNotifyOnReturn] = createSignal(false); // also alert when they share again
  // What an inactivity rule watches: location updates, or check-ins (a third
  // choice in the type picker, stored as an inactivity rule).
  const [watches, setWatches] = createSignal<InactivityWatches>('location');
  const watchesCheckIns = () => ruleType() === 'inactivity' && watches() === 'check_in';
  // A check-in rule's kind and, when scheduled, its schedule.
  const [checkInMode, setCheckInMode] = createSignal<CheckInMode>('once');
  const [dueMinute, setDueMinute] = createSignal(21 * 60);
  const [fromMinute, setFromMinute] = createSignal<number | null>(null);
  const [scheduleDays, setScheduleDays] = createSignal(0b111_1111);
  /** 'phone' (an about-me rule following the owner's phone) or an IANA zone. */
  const [zoneChoice, setZoneChoice] = createSignal<string>('phone');
  const scheduled = () => watchesCheckIns() && checkInMode() === 'scheduled';
  const locale = useI18n().locale;

  // The countdown on each check-in rule about yourself: the time until the
  // next alert to the circle. Your newest check-in in the rule's circle as the
  // server has it, read when the dialog opens or the rules change; a read that
  // fails shows no line rather than a wrong time.
  const [myNewest, setMyNewest] = createSignal<Record<string, { ok: true; newest: Date | null } | { ok: false }>>({});
  const [now, setNow] = createSignal(new Date());
  createEffect(() => {
    if (!props.isOpen) return;
    setNow(new Date());
    const tick = setInterval(() => setNow(new Date()), 30_000);
    onCleanup(() => clearInterval(tick));
  });
  createEffect(() => {
    const me = props.currentUserId;
    if (!props.isOpen || !me) return;
    for (const rule of alertsStore.rules()) {
      if (!isOwnCheckInRequest(rule)) continue;
      void checkInsStore.readNewestCheckInOf(rule.circleId, me, readFrom(rule)).then((read) =>
        setMyNewest((prev) => ({ ...prev, [rule.id]: read })));
    }
  });

  // Fetch rules when modal opens
  createEffect(() => {
    if (props.isOpen) {
      alertsStore.fetchRules();
      // Default to first circle
      if (props.circles.length > 0 && !selectedCircleId()) {
        setSelectedCircleId(props.circles[0].id);
      }
    }
  });

  const resetForm = () => {
    setEditingRule(null);
    setShowForm(false);
    setTargetUserId(null);
    setRuleType('inactivity');
    setBatteryThreshold(20);
    setNotifyPush(true);
    setNotifyOnReturn(false);
    setLocalError(null);
    setIsSelfAlert(false);
    setInactivityTimeout(60);
    setWatches('location');
    setCheckInMode('once');
    setDueMinute(21 * 60);
    setFromMinute(null);
    setScheduleDays(0b111_1111);
    setZoneChoice('phone');
  };

  const handleClose = () => {
    resetForm();
    props.onClose();
  };

  const handleEditRule = (rule: AlertRule) => {
    setEditingRule(rule);
    setSelectedCircleId(rule.circleId);
    setTargetUserId(rule.targetUserId);
    setRuleType(rule.ruleType);
    setWatches(isInactivityAlert(rule) ? rule.watches : 'location');
    setBatteryThreshold('conditions' in rule && rule.conditions?.threshold || 20);
    // A rule that asked for e-mail only still notifies today (the watched
    // phone wakes its watchers for push OR e-mail, and theirs posts it), and
    // a newer server stores it as push. Opened here it reads as push, so
    // saving it keeps it notifying on either.
    setNotifyPush(rulePushes(rule));
    setShowForm(true);
  };

  /**
   * The store's refusal: the waiting-to-sync refusal and the "Not done"
   * line in the person's language, anything else as the store says it.
   */
  const saveError = (circleId: string | null): string => {
    const e = alertsStore.error();
    if (circleId && e === tooManyText(circleId)) return t('pending.tooMany', { circle: getCircleName(circleId) });
    if (e === WAITING_TO_SYNC) return t('circles.notDoneWaitingToSync');
    return e || t('alertRules.saveFailed');
  };

  const handleSaveRule = async () => {
    // For inactivity alerts with self-alert, we don't need a target member
    if (ruleType() !== 'inactivity' && !targetUserId()) {
      setLocalError(t('alertRules.selectMember'));
      return;
    }

    // For inactivity non-self alerts, we need a target member
    if (ruleType() === 'inactivity' && !isSelfAlert() && !targetUserId()) {
      setLocalError(t('alertRules.selectMember'));
      return;
    }

    // For inactivity alerts, we need a circle
    if (ruleType() === 'inactivity' && !selectedCircleId()) {
      setLocalError(t('alertRules.selectCircle'));
      return;
    }

    // A schedule needs a day, and its from time before its deadline.
    if (scheduled() && scheduleDays() === 0) {
      setLocalError(t('alertRules.scheduleNoDays'));
      return;
    }
    if (scheduled() && fromMinute() !== null && fromMinute()! >= dueMinute()) {
      setLocalError(t('alertRules.scheduleFromAfterDue'));
      return;
    }

    setLocalError(null);

    // Handle inactivity alerts separately (different API)
    if (ruleType() === 'inactivity') {
      const alertTargetId = isSelfAlert() ? props.currentUserId : targetUserId();
      if (!alertTargetId) {
        setLocalError(t('alertRules.selectMember'));
        return;
      }

      const alertId = await alertsStore.createInactivityAlert({
        circleId: selectedCircleId()!,
        targetUserId: alertTargetId,
        timeoutMinutes: inactivityTimeout(),
        isSelfAlert: isSelfAlert(),
        notifyPush: notifyPush(),
        // Back online is a location notice: a check-in rule never has it.
        notifyOnReturn: watchesCheckIns() ? false : notifyOnReturn(),
        watches: watches(),
        checkInMode: watchesCheckIns() ? checkInMode() : undefined,
        schedule: scheduled() ? formSchedule() : null,
        targetName: getMemberName(alertTargetId),
      });

      // Kept to be set up once this browser catches up counts as saved
      // here: it shows in the list with "Waiting to sync".
      if (alertId) {
        resetForm();
      } else {
        setLocalError(saveError(selectedCircleId()));
      }
      return;
    }

    // Standard alert rules (low_battery, offline)
    const conditions: AlertConditions = {};
    if (ruleType() === 'low_battery') {
      conditions.threshold = batteryThreshold();
    }

    if (editingRule()) {
      const success = await alertsStore.updateRule(editingRule()!.id, {
        circleId: selectedCircleId(),
        targetUserId: targetUserId()!,
        ruleType: ruleType(),
        conditions,
        notifyPush: notifyPush(),
        notifyEmail: false,
        notifySms: false,
      });

      if (success) {
        resetForm();
      } else {
        setLocalError(saveError(selectedCircleId()));
      }
    } else {
      const ruleId = await alertsStore.createSafetyRule({
        circleId: selectedCircleId(),
        targetUserId: targetUserId()!,
        ruleType: ruleType() as 'low_battery' | 'offline',
        conditions,
        notifyPush: notifyPush(),
        // Still sent: the server requires the key on a new rule (a request
        // without it is refused), and false is the only true answer.
        notifyEmail: false,
        targetName: getMemberName(targetUserId()),
      });

      if (ruleId) {
        resetForm();
      } else {
        setLocalError(saveError(selectedCircleId()));
      }
    }
  };

  const handleDeleteRule = async (ruleId: string) => {
    await alertsStore.deleteRule(ruleId);
  };

  const getMemberName = (userId: string | null): string => {
    if (!userId) return t('alertRules.unknownMember');
    if (userId === props.currentUserId) return t('alertRules.you');
    const member = props.members.find(m => m.id === userId);
    return member?.displayName || t('alertRules.unknownMember');
  };

  const getCircleName = (circleId: string | null): string => {
    if (!circleId) return t('alertRules.personal');
    const circle = props.circles.find(c => c.id === circleId);
    return circle?.name || t('alertRules.unknownCircle');
  };

  const getRuleTypeLabel = (type: AlertRuleType): string => {
    return t(`alertRules.type_${type}`);
  };

  /**
   * The chosen type's description, in its info control. A check-in rule goes
   * off while they're paused (a check-in needs no location), so its description
   * says nothing of pauses.
   */
  const typeInfo = (): string[] =>
    watchesCheckIns()
      ? [t('alertRules.checkInHelper'), t('alertRules.checkInSelfAlertHelp')]
      : ruleType() === 'inactivity'
        ? [t('alertRules.inactivityHelper'), t('alertRules.inactivityPausedNote'), t('alertRules.selfAlertHelp')]
        : [t('alertRules.batteryHelper')];

  /**
   * How far back your check-ins matter to a rule's countdown: its arming, or a
   * scheduled rule's earliest window in play (a check-in this morning counts for
   * a rule made this afternoon).
   */
  function readFrom(rule: InactivityAlertRule): Date {
    const starts = [rule.armedAt!.getTime()];
    if (rule.schedule) {
      const nowAt = new Date();
      const latest = latestOccurrence(rule.schedule, nowAt);
      const next = nextOccurrence(rule.schedule, nowAt);
      if (latest) starts.push(latest.windowStart.getTime());
      if (next) starts.push(next.windowStart.getTime());
    }
    return new Date(Math.min(...starts));
  }

  /** Your own active check-in rule about yourself, with the arming the countdown counts from. */
  function isOwnCheckInRequest(rule: AlertRule): rule is InactivityAlertRule {
    return isInactivityAlert(rule) && rule.watches === 'check_in' && rule.isSelfAlert && rule.isActive
      && rule.armedAt !== null && (rule.checkInMode !== 'scheduled' || rule.schedule !== null);
  }

  /** "Your circle is alerted in 3 h 12 min", or "Your circle was alerted at 9:40 PM.", or nothing. */
  const selfCountdown = (rule: AlertRule): string | null => {
    if (!isOwnCheckInRequest(rule)) return null;
    const read = myNewest()[rule.id];
    if (!read || !read.ok) return null;
    if (rule.checkInMode === 'scheduled' && rule.schedule) {
      return scheduledCountdownLine(t, rule.schedule, rule.armedAt!, read.newest, now(), {
        time: formatTimeIn,
        date: formatDateIn,
        weekday: (d, timeZone) => d.toLocaleDateString(locale(), { weekday: 'long', timeZone }),
      });
    }
    // A one-time rule ends at the check-in after its arming: the server turns it
    // off; meanwhile it counts down nothing.
    if (read.newest && read.newest.getTime() > rule.armedAt!.getTime()) return null;
    const deadline = selfRuleDeadline(read.newest, rule.armedAt!, rule.timeoutHours);
    return countdownLine(t, deadline, now(), { time: formatTime, date: formatDate });
  };

  /** A rule's type as the list names it: a check-in rule is an inactivity rule underneath. */
  const ruleKind = (rule: AlertRule): string => (isCheckInRule(rule) ? 'check_in' : rule.ruleType);

  // ---- Row copy -------------------------------------------------------------
  // Every value carries its own label (the watched member,
  // the circle, the timeout), and the row says who
  // receives the alert and whether it can fire.

  /** A weekday's short name in the reader's language, Monday first. */
  const shortDay = (monday0: number): string =>
    new Date(Date.UTC(2026, 10, 23 + monday0, 12)).toLocaleDateString(locale(), { weekday: 'short', timeZone: 'UTC' });

  /** "21:00" for an `<input type="time">`, and back. */
  const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
  const minuteOf = (value: string): number | null => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(value);
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };

  /** Every zone this browser knows, for the time zone picker. */
  const zones = (): string[] => {
    const all = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone');
    const here = browserZone();
    return all && all.length > 0 ? (all.includes(here) ? all : [here, ...all]) : [here];
  };

  /** The schedule the form describes. */
  const formSchedule = (): CheckInSchedule => {
    const followsPhone = isSelfAlert() && zoneChoice() === 'phone';
    return {
      days: scheduleDays(),
      dueMinute: dueMinute(),
      fromMinute: fromMinute(),
      tz: followsPhone || zoneChoice() === 'phone' ? browserZone() : zoneChoice(),
      followsPhone,
    };
  };

  /** "45 minutes" / "1 hour" / "3 hours". No plural machinery in t(), so pick the key. */
  const formatHours = (hours: number): string => {
    if (hours < 1) {
      return t('alertRules.durationMinutes', { count: Math.round(hours * 60) });
    }
    return hours === 1
      ? t('alertRules.durationHour')
      : t('alertRules.durationHours', { count: hours });
  };

  const formatMinutes = (minutes: number): string => {
    if (minutes < 60) return t('alertRules.durationMinutes', { count: minutes });
    return formatHours(minutes / 60);
  };

  /**
   * The member the rule watches. A self-alert always watches its owner: the
   * worker discards any row where it doesn't. So it can be named even when the
   * encrypted target failed to decrypt.
   */
  const describeWatched = (rule: AlertRule): string => {
    if (isInactivityAlert(rule) && rule.isSelfAlert) return t('alertRules.you');
    return getMemberName(rule.targetUserId);
  };

  /** What makes the rule fire, as a sentence rather than a bare duration. */
  const describeTrigger = (rule: AlertRule): string => {
    if (isCheckInRule(rule) && isInactivityAlert(rule)) {
      if (rule.checkInMode === 'scheduled' && rule.schedule) {
        return scheduleSummary(t, rule.schedule, { time: formatTime, shortDay });
      }
      return t('alertRules.onceSummary', { duration: formatHours(rule.timeoutHours) });
    }
    if (isInactivityAlert(rule)) {
      return t('alertRules.triggerInactivity', { duration: formatHours(rule.timeoutHours) });
    }
    if (rule.ruleType === 'low_battery' && rule.conditions?.threshold) {
      return t('alertRules.triggerLowBattery', { threshold: rule.conditions.threshold });
    }
    if (rule.ruleType === 'offline' && rule.conditions?.duration) {
      return t('alertRules.triggerOffline', { duration: formatMinutes(rule.conditions.duration) });
    }
    return '';
  };

  /**
   * Who the alert actually reaches. Mirrors the worker's fan-out: a self-alert
   * goes to every other active member of the circle, anything else goes to the
   * rule's owner, and this list only ever holds rules you own.
   */
  const describeRecipients = (rule: AlertRule): string => {
    if (!rulePushes(rule)) return t('alertRules.notifiesNobody');
    if (isInactivityAlert(rule) && rule.isSelfAlert) {
      return t('alertRules.notifiesCircle', { circle: getCircleName(rule.circleId) });
    }
    return t('alertRules.notifiesYou');
  };

  /** Delivery channel, so "Notifies: You" also says how: push, the only one there is. */
  const describeChannels = (rule: AlertRule): string =>
    rulePushes(rule) ? t('alertRules.channelPush') : '';

  /**
   * A low-battery rule this browser cannot raise itself.
   *
   * The watched member's level rides inside their encrypted location payload
   * and track-web drops it while decrypting (stores/locations.ts builds a
   * MemberLocation with no battery field), so the comparison happens wherever
   * the value survives: the phone, which also keeps checking in the background
   * (LocationTrackingService's periodic pass plus the AlertsCheckWorker
   * wake-up). The rule is real and fires there; saying so keeps a browser-only
   * user from expecting their laptop to tell them.
   *
   * The note doesn't say "a browser can't read battery levels": nothing here is
   * read from hardware. The level is a number inside a payload this browser
   * already decrypts to draw the map.
   */
  const needsPhoneToFire = (rule: AlertRule): boolean => rule.ruleType === 'low_battery';

  /**
   * `offline` is the retired predecessor of Inactivity. No route creates one any
   * more and nothing evaluates it on any platform, so an old row is a rule that
   * will never fire. The battery note above doesn't apply to it.
   */
  const isRetiredRule = (rule: AlertRule): boolean => rule.ruleType === 'offline';

  return (
    <Show when={props.isOpen}>
      <div class="modal-overlay" onClick={(e) => e.target === e.currentTarget && handleClose()}>
        <Dialog class="modal safety-rules-modal" labelledBy={titleId} onEscape={handleClose}>
          <div class="modal-header">
            <h2 id={titleId}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                <line x1="12" y1="2" x2="12" y2="4" />
              </svg>
              {t('alertRules.title')}
            </h2>
            <div class="header-actions">
              <Show when={props.onViewEvents}>
                <button
                  class="btn btn-sm btn-secondary"
                  onClick={props.onViewEvents}
                >
                  {t('alertRules.viewEvents')}
                </button>
              </Show>
              <button class="modal-close" onClick={handleClose} aria-label={t('common.close')}>
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>
          </div>

          <div class="modal-content">
            <Show when={!showForm()}>
              <button
                class="btn btn-secondary btn-full"
                onClick={() => {
                  resetForm();
                  setShowForm(true);
                }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
                {t('alertRules.newRule')}
              </button>

              <Show when={alertsStore.error()}>
                <Show when={alertsStore.limitError()} fallback={<div class="error-message">{alertsStore.error()}</div>}>
                  {(li) => (
                    <LimitPrompt errorCode={li().errorCode} quota={li().quota} error={li().error} />
                  )}
                </Show>
              </Show>

              {/* New alerts kept until this browser catches up with their circle. */}
              <For each={pendingChangesStore.changes().filter((c) => c.kind === 'batteryAlert' || c.kind === 'inactivityAlert')}>
                {(c) => <PendingChangeItem change={c} />}
              </For>

              <Show
                when={!alertsStore.isLoading()}
                fallback={<div class="loading-state">{t('common.loading')}</div>}
              >
                <Show
                  when={alertsStore.rules().length > 0}
                  fallback={
                    <div class="empty-state">
                      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                        <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                        <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                      </svg>
                      <p>{t('alertRules.noRules')}</p>
                    </div>
                  }
                >
                  <div class="rules-list">
                    <For each={alertsStore.rules()}>
                      {(rule) => (
                        <div class={`rule-item ${rule.isActive ? '' : 'inactive'}`}>
                          <div class="rule-main">
                            <div class="rule-info">
                              <div class="rule-type">
                                <span class={`type-badge ${ruleKind(rule)}`}>
                                  {t(`alertRules.type_${ruleKind(rule)}`)}
                                </span>
                                <Show when={!rule.isActive}>
                                  <span class="type-badge paused">{t('alertRules.pausedBadge')}</span>
                                </Show>
                              </div>

                              {/* Label every value: unlabelled, the
                                  watched member, the circle and the
                                  timeout can't be told apart. */}
                              <dl class="rule-details">
                                <dt>{t('alertRules.watchingLabel')}</dt>
                                <dd>{describeWatched(rule)}</dd>

                                <Show when={rule.circleId}>
                                  <dt>{t('alertRules.circleLabel')}</dt>
                                  <dd>{getCircleName(rule.circleId)}</dd>
                                </Show>

                                <Show when={describeTrigger(rule)}>
                                  <dt>{t('alertRules.triggerLabel')}</dt>
                                  <dd>{describeTrigger(rule)}</dd>
                                </Show>

                                <dt>{t('alertRules.notifiesLabel')}</dt>
                                <dd>
                                  {describeRecipients(rule)}
                                  <Show when={describeChannels(rule)}>
                                    <span class="rule-detail-note"> · {describeChannels(rule)}</span>
                                  </Show>
                                </dd>

                                <Show when={isInactivityAlert(rule) && rule.notifyOnReturn}>
                                  <dt>{t('alertRules.alsoLabel')}</dt>
                                  <dd>
                                    {isInactivityAlert(rule) && rule.isSelfAlert
                                      ? t('alertRules.notifyOnReturnSelf')
                                      : t('alertRules.notifyOnReturnOther')}
                                  </dd>
                                </Show>
                              </dl>

                              {/* Read by screen readers like the rest of the row, and no
                                  live region: a minute's change is not an announcement. */}
                              <Show when={selfCountdown(rule)}>
                                {(line) => <p class="rule-countdown">{line()}</p>}
                              </Show>

                              <Show when={needsPhoneToFire(rule)}>
                                <p class="rule-warning">{t('alertRules.phoneOnlyNote')}</p>
                              </Show>
                              <Show when={isRetiredRule(rule)}>
                                <p class="rule-warning">{t('alertRules.retiredRuleNote')}</p>
                              </Show>
                              {/* Its change, kept until this browser catches up. */}
                              <For each={pendingChangesStore.changes().filter((c) => c.kind === 'alertChange' && c.inputs.ruleId === rule.id)}>
                                {(c) => <PendingChangeItem change={c} />}
                              </For>
                            </div>
                          </div>

                          <div class="rule-actions">
                            <Show when={rule.ruleType === 'low_battery'}>
                              <button
                                class="btn btn-sm btn-secondary"
                                onClick={() => handleEditRule(rule as AlertRule)}
                              >
                                {t('common.edit')}
                              </button>
                            </Show>
                            <button
                              class="btn btn-sm btn-danger"
                              onClick={() => handleDeleteRule(rule.id)}
                            >
                              {t('alertRules.delete')}
                            </button>
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </Show>
            </Show>

            {/* Rule Form */}
            <Show when={showForm()}>
              <div class="rule-form">
                <div class="form-group">
                  <div class="form-label-with-info">
                    <label>{t('alertRules.ruleType')}</label>
                    <InfoPopover
                      title={t(`alertRules.type_${watchesCheckIns() ? 'check_in' : ruleType()}`)}
                      text={typeInfo()}
                      ariaLabel={t('common.aboutTopic', { topic: t(`alertRules.type_${watchesCheckIns() ? 'check_in' : ruleType()}`) })}
                    />
                  </div>
                  <div class="rule-type-selector">
                    {/* `offline` is not offered: it is the
                        retired predecessor of Inactivity, which
                        does the same job. Low battery works
                        without the server reading a battery
                        level: the watched phone asks the server
                        to wake the watchers, and each watcher's
                        phone applies its own threshold to the
                        level inside the encrypted payload. */}
                    <button
                      class={`type-btn ${ruleType() === 'inactivity' && !watchesCheckIns() ? 'selected' : ''}`}
                      onClick={() => { setRuleType('inactivity'); setWatches('location'); }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <circle cx="12" cy="12" r="10" />
                        <polyline points="12 6 12 12 16 14" />
                      </svg>
                      <span>{t('alertRules.type_inactivity')}</span>
                    </button>
                    {/* A check-in rule is an inactivity rule that watches
                        check-ins. This browser can't judge it,
                        like the others: the owner's phone does. */}
                    <button
                      class={`type-btn ${watchesCheckIns() ? 'selected' : ''}`}
                      onClick={() => { setRuleType('inactivity'); setWatches('check_in'); }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                        <polyline points="22 4 12 14.01 9 11.01" />
                      </svg>
                      <span>{t('alertRules.type_check_in')}</span>
                    </button>
                    <button
                      class={`type-btn ${ruleType() === 'low_battery' ? 'selected' : ''}`}
                      onClick={() => setRuleType('low_battery')}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <rect x="1" y="6" width="18" height="12" rx="2" />
                        <line x1="23" y1="10" x2="23" y2="14" />
                        <line x1="5" y1="10" x2="5" y2="14" />
                      </svg>
                      <span>{t('alertRules.type_low_battery')}</span>
                    </button>
                  </div>
                </div>

                <Show when={props.circles.length > 0}>
                  <div class="form-group">
                    <label>{t('alertRules.circle')}</label>
                    <select
                      class="form-select"
                      value={selectedCircleId() || ''}
                      onChange={(e) => setSelectedCircleId(e.currentTarget.value || null)}
                    >
                      <For each={props.circles}>
                        {(circle) => (
                          <option value={circle.id}>{circle.name}</option>
                        )}
                      </For>
                    </select>
                  </div>
                </Show>

                {/* Self-alert option for inactivity */}
                <Show when={ruleType() === 'inactivity'}>
                  <div class="form-group">
                    <label class="checkbox-label">
                      <input
                        type="checkbox"
                        checked={isSelfAlert()}
                        onChange={(e) => setIsSelfAlert(e.currentTarget.checked)}
                      />
                      <span>{watchesCheckIns() ? t('alertRules.checkInSelfAlert') : t('alertRules.selfAlert')}</span>
                    </label>
                  </div>
                </Show>

                {/* Target member: hidden for inactivity self-alerts */}
                <Show when={ruleType() !== 'inactivity' || !isSelfAlert()}>
                  <div class="form-group">
                    <label>{t('alertRules.targetMember')}</label>
                    <select
                      class="form-select"
                      value={targetUserId() || ''}
                      onChange={(e) => setTargetUserId(e.currentTarget.value || null)}
                    >
                      <option value="">{t('alertRules.selectMember')}</option>
                      <For each={props.members.filter(m => m.id !== props.currentUserId)}>
                        {(member) => (
                          <option value={member.id}>
                            {member.displayName || t('alertRules.unknownMember')}
                          </option>
                        )}
                      </For>
                    </select>
                  </div>
                </Show>

                <Show when={ruleType() === 'low_battery'}>
                  <div class="form-group">
                    <label>{t('alertRules.batteryThreshold')}</label>
                    <div class="threshold-input">
                      <input
                        type="range"
                        min="5"
                        max="50"
                        step="5"
                        value={batteryThreshold()}
                        onInput={(e) => setBatteryThreshold(parseInt(e.currentTarget.value))}
                      />
                      <span class="threshold-value">{batteryThreshold()}%</span>
                    </div>
                    <div class="form-helper">{t('alertRules.batteryThresholdHelp')}</div>
                  </div>
                </Show>

                {/* A check-in rule's kind: within N hours (ends at the next
                    check-in), or by a time of day on chosen days. */}
                <Show when={watchesCheckIns()}>
                  <div class="form-group">
                    <label id={`${titleId}-kind`}>{t('alertRules.checkInKind')}</label>
                    <div class="check-in-kind" role="radiogroup" aria-labelledby={`${titleId}-kind`}>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={checkInMode() === 'once'}
                        class={`type-btn ${checkInMode() === 'once' ? 'selected' : ''}`}
                        onClick={() => setCheckInMode('once')}
                      >
                        <span>{t('alertRules.kindOnce')}</span>
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={checkInMode() === 'scheduled'}
                        class={`type-btn ${checkInMode() === 'scheduled' ? 'selected' : ''}`}
                        onClick={() => setCheckInMode('scheduled')}
                      >
                        <span>{t('alertRules.kindScheduled')}</span>
                      </button>
                    </div>
                  </div>
                </Show>

                <Show when={scheduled()}>
                  <div class="form-group">
                    <label for={`${titleId}-due`}>{t('alertRules.scheduleDue')}</label>
                    <input
                      id={`${titleId}-due`}
                      class="form-input"
                      type="time"
                      value={hhmm(dueMinute())}
                      onInput={(e) => { const m = minuteOf(e.currentTarget.value); if (m !== null) setDueMinute(m); }}
                    />
                  </div>
                  <div class="form-group">
                    <label id={`${titleId}-days`}>{t('alertRules.scheduleDays')}</label>
                    <div class="schedule-days" role="group" aria-labelledby={`${titleId}-days`}>
                      <For each={[0, 1, 2, 3, 4, 5, 6]}>
                        {(day) => (
                          <button
                            type="button"
                            class={`day-btn ${scheduleDays() & (1 << day) ? 'selected' : ''}`}
                            aria-pressed={(scheduleDays() & (1 << day)) !== 0}
                            onClick={() => setScheduleDays(scheduleDays() ^ (1 << day))}
                          >
                            {shortDay(day)}
                          </button>
                        )}
                      </For>
                    </div>
                  </div>
                  <div class="form-group">
                    <label for={`${titleId}-from`}>{t('alertRules.scheduleFrom')}</label>
                    <select
                      id={`${titleId}-from`}
                      class="form-select"
                      value={fromMinute() === null ? 'start' : 'time'}
                      onChange={(e) => setFromMinute(e.currentTarget.value === 'start' ? null : Math.max(0, dueMinute() - 180))}
                    >
                      <option value="start">{t('alertRules.scheduleFromStart')}</option>
                      <option value="time">{t('alertRules.scheduleFromTime')}</option>
                    </select>
                    <Show when={fromMinute() !== null}>
                      <input
                        class="form-input schedule-from-time"
                        type="time"
                        aria-label={t('alertRules.scheduleFrom')}
                        value={hhmm(fromMinute() ?? 0)}
                        onInput={(e) => { const m = minuteOf(e.currentTarget.value); if (m !== null) setFromMinute(m); }}
                      />
                    </Show>
                  </div>
                  <div class="form-group">
                    <label for={`${titleId}-zone`}>{t('alertRules.scheduleZone')}</label>
                    <select
                      id={`${titleId}-zone`}
                      class="form-select"
                      value={isSelfAlert() ? zoneChoice() : (zoneChoice() === 'phone' ? browserZone() : zoneChoice())}
                      onChange={(e) => setZoneChoice(e.currentTarget.value)}
                    >
                      <Show when={isSelfAlert()}>
                        <option value="phone">{t('alertRules.zonePhoneOption')}</option>
                      </Show>
                      <For each={zones()}>
                        {(zone) => <option value={zone}>{zone.replace(/_/g, ' ')}</option>}
                      </For>
                    </select>
                  </div>
                </Show>

                <Show when={ruleType() === 'inactivity' && !scheduled()}>
                  <div class="form-group">
                    <label>{watchesCheckIns() ? t('alertRules.onceWithin') : t('alertRules.inactivityTimeout')}</label>
                    {/* Whole hours only. The server stores this
                        as hours and rounds up, so 5, 15 and 30
                        minutes would all become one hour, and
                        three options would read back as something
                        else the moment the rule was saved. */}
                    <select
                      class="form-select"
                      value={inactivityTimeout()}
                      onChange={(e) => setInactivityTimeout(parseInt(e.currentTarget.value))}
                    >
                      <option value="60">1 {t('alertRules.hour')}</option>
                      <option value="120">2 {t('alertRules.hours')}</option>
                      <option value="240">4 {t('alertRules.hours')}</option>
                      <option value="480">8 {t('alertRules.hours')}</option>
                      <option value="720">12 {t('alertRules.hours')}</option>
                      <option value="1440">24 {t('alertRules.hours')}</option>
                    </select>
                    <div class="form-helper">
                      {watchesCheckIns()
                        ? (isSelfAlert() ? t('alertRules.onceEndsYou') : t('alertRules.onceEndsThem'))
                        : t('alertRules.inactivityTimeoutHelp')}
                    </div>
                  </div>
                </Show>

                <div class="form-group">
                  <label>{t('alertRules.notifications')}</label>
                  <div class="notification-options">
                    <label class="checkbox-label">
                      <input
                        type="checkbox"
                        checked={notifyPush()}
                        onChange={(e) => setNotifyPush(e.currentTarget.checked)}
                      />
                      <span>{t('alertRules.notifyPush')}</span>
                    </label>
                    <Show when={ruleType() === 'inactivity' && !watchesCheckIns()}>
                      <label class="checkbox-label">
                        <input
                          type="checkbox"
                          checked={notifyOnReturn()}
                          onChange={(e) => setNotifyOnReturn(e.currentTarget.checked)}
                        />
                        <span>{t('alertRules.notifyOnReturn')}</span>
                      </label>
                    </Show>
                  </div>
                </div>

                <Show when={localError()}>
                  <Show when={alertsStore.limitError()} fallback={<div class="error-message">{localError()}</div>}>
                    {(li) => (
                      <LimitPrompt errorCode={li().errorCode} quota={li().quota} error={li().error} />
                    )}
                  </Show>
                </Show>

                <div class="form-actions">
                  <button class="btn btn-secondary" onClick={() => setShowForm(false)}>
                    {t('common.cancel')}
                  </button>
                  <button
                    class="btn btn-primary"
                    onClick={handleSaveRule}
                    disabled={alertsStore.isSaving()}
                  >
                    {alertsStore.isSaving() ? t('common.saving') : t('common.save')}
                  </button>
                </div>
              </div>
            </Show>
          </div>
        </Dialog>
      </div>
    </Show>
  );
};

export default SafetyRulesModal;
