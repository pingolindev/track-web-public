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
 * AlertEventsModal: modal for viewing triggered alert events
 *
 * Features:
 * - View alert event history
 * - Acknowledge events
 * - See alert details
 */

import { createUniqueId, Component, createSignal, Show, For, createEffect, createMemo } from 'solid-js';
import { alertsStore, isInactivityAlert, type AlertEvent } from '../stores/alerts';
import { checkInsStore } from '../stores/checkIns';
import { circlesStore } from '../stores/circles';
import { sameId } from '../lib/canonicalId';
import {
  CHECK_IN_HISTORY_DAYS,
  mergeHistory,
  watchedCheckIns,
  watchedMembers,
  type CheckInEntry,
  type EventEntry,
} from '../lib/checkInHistory';
import { useT } from '../lib/i18n';
import Dialog from './Dialog';
import ReportModal from './ReportModal';
import type { ReportSubject } from '../lib/reports';
import { relativeTime } from '../lib/relativeTime';

interface Member {
  id: string;
  displayName: string | null;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  members: Member[];
  currentUserId: string | null;
}

const AlertEventsModal: Component<Props> = (props) => {
  const t = useT();
  const titleId = createUniqueId();

  const [acknowledgingId, setAcknowledgingId] = createSignal<string | null>(null);

  // Past check-ins of the people your check-in alerts are about, listed with
  // the alerts (lib/checkInHistory.ts).
  const [checkIns, setCheckIns] = createSignal<CheckInEntry[]>([]);
  const [checkInsFailed, setCheckInsFailed] = createSignal(false);
  const [names, setNames] = createSignal<Record<string, string | null>>({});
  let checkInLoad = 0;

  const loadCheckIns = async () => {
    const me = props.currentUserId;
    if (!me) return;
    const load = ++checkInLoad;
    const [rules, requests] = await Promise.all([alertsStore.readRulesNow(), alertsStore.readCircleCheckInRequests()]);
    if (load !== checkInLoad) return;
    if (!rules || !requests) {
      setCheckInsFailed(true);
      return;
    }
    const own = rules
      .filter(isInactivityAlert)
      .filter((rule) => rule.watches === 'check_in')
      .map((rule) => ({ circleId: rule.circleId, targetUserId: rule.targetUserId, isSelfAlert: rule.isSelfAlert }));
    const watched = watchedMembers(own, requests, me);
    const since = new Date(Date.now() - CHECK_IN_HISTORY_DAYS * 86_400_000);
    const reads = await Promise.all([...watched.keys()].map(async (circleId) => {
      const read = await checkInsStore.readCircleCheckInsSince(circleId, since);
      return read.ok ? watchedCheckIns(read.rows, circleId, watched, since) : null;
    }));
    if (load !== checkInLoad) return;
    setCheckInsFailed(reads.some((r) => r === null));
    const entries = reads.flatMap((r) => r ?? []);
    setCheckIns(entries);
    for (const entry of entries) {
      const nameKey = `${entry.circleId}|${entry.userId}`;
      if (sameId(entry.userId, me) || nameKey in names()) continue;
      setNames((prev) => ({ ...prev, [nameKey]: null }));
      void circlesStore.resolveMemberName(entry.circleId, entry.userId)
        .then((name) => setNames((prev) => ({ ...prev, [nameKey]: name })));
    }
  };

  // Fetch events (and the check-ins) when modal opens
  createEffect(() => {
    if (props.isOpen) {
      alertsStore.fetchEvents();
      void loadCheckIns();
    }
  });

  const history = createMemo(() => mergeHistory<AlertEvent>(
    alertsStore.events().map((event): EventEntry<AlertEvent> => ({ kind: 'event', at: event.triggeredAt, event })),
    checkIns(),
  ));

  /** "Sam checked in" / "You checked in". */
  const checkInTitle = (entry: CheckInEntry): string => {
    if (sameId(entry.userId, props.currentUserId)) return t('alertRules.checkInByYou');
    const name = names()[`${entry.circleId}|${entry.userId}`]
      ?? props.members.find((m) => sameId(m.id, entry.userId))?.displayName
      ?? t('alertRules.unknownMember');
    return t('alertRules.checkInByMember', { name });
  };

  /** Its kind when it isn't the plain one, and its circle: "Safe arrival · Family". */
  const checkInDetail = (entry: CheckInEntry): string => {
    const kind = entry.checkInType && entry.checkInType !== 'general' ? t(`checkIns.type_${entry.checkInType}`) : null;
    const circle = circlesStore.circles().find((c) => sameId(c.id, entry.circleId))?.name ?? null;
    return [kind, circle].filter(Boolean).join(' · ');
  };

  const getMemberName = (userId: string | null): string => {
    if (!userId) return t('alertRules.unknownMember');
    if (userId === props.currentUserId) return t('alertRules.you');
    const member = props.members.find(m => m.id === userId);
    return member?.displayName || t('alertRules.unknownMember');
  };

  const getAlertTypeLabel = (alertType: string | null): string => {
    if (!alertType) return t('alertRules.unknownType');
    return t(`alertRules.type_${alertType}`) || alertType;
  };

  const formatTime = (date: Date | null): string => (date ? relativeTime(date, new Date(), t) : '');

  const handleAcknowledge = async (eventId: string) => {
    setAcknowledgingId(eventId);
    await alertsStore.acknowledgeEvent(eventId);
    setAcknowledgingId(null);
  };

  const handleRefresh = () => {
    alertsStore.fetchEvents();
    void loadCheckIns();
  };

  const getAlertIcon = (alertType: string | null) => {
    if (alertType === 'low_battery') {
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="1" y="6" width="18" height="12" rx="2" ry="2" />
          <line x1="23" y1="13" x2="23" y2="11" />
          <line x1="5" y1="10" x2="5" y2="14" />
        </svg>
      );
    }
    if (alertType === 'offline') {
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <line x1="1" y1="1" x2="23" y2="23" />
          <path d="M16.72 11.06A10.94 10.94 0 0 1 19 12.55" />
          <path d="M5 12.55a10.94 10.94 0 0 1 5.17-2.39" />
          <path d="M10.71 5.05A16 16 0 0 1 22.58 9" />
          <path d="M1.42 9a15.91 15.91 0 0 1 4.7-2.88" />
          <path d="M8.53 16.11a6 6 0 0 1 6.95 0" />
          <line x1="12" y1="20" x2="12.01" y2="20" />
        </svg>
      );
    }
    return (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
        <path d="M13.73 21a2 2 0 0 1-3.46 0" />
      </svg>
    );
  };

  const [reporting, setReporting] = createSignal<ReportSubject | null>(null);

  /** A check-in in the history: whose, when, its kind and circle; someone else's can be reported. */
  const CheckInRow = (p: { entry: CheckInEntry }) => (
    <div class="event-item check-in-entry">
      <div class="event-icon">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
          <polyline points="22 4 12 14.01 9 11.01" />
        </svg>
      </div>
      <div class="event-content">
        <div class="event-header">
          <span class="event-type">{checkInTitle(p.entry)}</span>
          <span class="event-time">{formatTime(p.entry.at)}</span>
        </div>
        <Show when={checkInDetail(p.entry)}>
          <div class="event-details">
            <div class="event-message">{checkInDetail(p.entry)}</div>
          </div>
        </Show>
      </div>
      <Show when={!sameId(p.entry.userId, props.currentUserId)}>
        <button
          class="btn btn-secondary btn-sm"
          onClick={() =>
            setReporting({ kind: 'check_in', circleId: p.entry.circleId, reportedUserId: p.entry.userId, subjectId: p.entry.id })
          }
        >
          {t('reports.report')}
        </button>
      </Show>
    </div>
  );

  /** An alert in the history, as it was listed before check-ins joined it. */
  const EventRow = (p: { event: AlertEvent }) => (
    <div class={`event-item ${p.event.acknowledgedDayBucket ? 'acknowledged' : 'unacknowledged'}`}>
      <div class="event-icon">
        {getAlertIcon(p.event.alertType)}
      </div>

      <div class="event-content">
        <div class="event-header">
          <span class="event-type">{getAlertTypeLabel(p.event.alertType)}</span>
          <span class="event-time">{formatTime(p.event.triggeredAt)}</span>
        </div>

        <div class="event-details">
          <div class="event-target">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
              <circle cx="12" cy="7" r="4" />
            </svg>
            <span>{getMemberName(p.event.targetUserId)}</span>
          </div>
          <Show when={p.event.message}>
            <div class="event-message">{p.event.message}</div>
          </Show>
        </div>
      </div>

      <div class="event-actions">
        <Show
          when={!p.event.acknowledgedDayBucket}
          fallback={
            <span class="acknowledged-badge">{t('alertRules.acknowledged')}</span>
          }
        >
          <button
            class="btn btn-sm btn-secondary"
            onClick={() => handleAcknowledge(p.event.id)}
            disabled={acknowledgingId() === p.event.id}
          >
            {acknowledgingId() === p.event.id
              ? t('common.loading')
              : t('alertRules.acknowledge')}
          </button>
        </Show>
      </div>
    </div>
  );

  return (
    <Show when={props.isOpen}>
      <div class="modal-overlay" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
        <Dialog class="modal alert-events-modal" labelledBy={titleId} onEscape={() => props.onClose()}>
          <div class="modal-header">
            <h2 id={titleId}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
              </svg>
              {t('alertRules.eventHistory')}
            </h2>
            <div class="header-actions">
              <button
                class="icon-btn small"
                onClick={handleRefresh}
                title={t('alertRules.refresh')}
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  class={alertsStore.isLoading() ? 'spinning' : ''}
                >
                  <polyline points="23 4 23 10 17 10" />
                  <polyline points="1 20 1 14 7 14" />
                  <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                </svg>
              </button>
              <button class="modal-close" onClick={props.onClose} aria-label={t('common.close')}>
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>
          </div>

          <div class="modal-content">
            <Show when={alertsStore.error()}>
              <div class="error-message">{alertsStore.error()}</div>
            </Show>
            <Show when={checkInsFailed()}>
              <p class="check-ins-note">{t('alertRules.checkInsNotLoaded')}</p>
            </Show>

            <Show
              when={!alertsStore.isLoading()}
              fallback={<div class="loading-state">{t('common.loading')}</div>}
            >
              <Show
                when={history().length > 0}
                fallback={
                  <div class="empty-state">
                    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                      <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
                    </svg>
                    <p>{t('alertRules.noEvents')}</p>
                  </div>
                }
              >
                <div class="events-list">
                  <For each={history()}>
                    {(entry) => (entry.kind === 'check_in'
                      ? <CheckInRow entry={entry} />
                      : <EventRow event={entry.event} />)}
                  </For>
                </div>
              </Show>
            </Show>
          </div>
        </Dialog>
      </div>
      <Show when={reporting()}>
        {(subject) => <ReportModal subject={subject()} onClose={() => setReporting(null)} />}
      </Show>
    </Show>
  );
};

export default AlertEventsModal;
