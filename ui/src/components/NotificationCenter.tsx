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

import { Component, createSignal, For, Show } from 'solid-js';
import { useT } from '../lib/i18n';
import { notificationsStore, Notification } from '../stores/notifications';
import { isSosNotificationType } from '../lib/notificationTypes';
import { notificationCopy, rowTime } from '../lib/notificationCopy';
import { relativeTime } from '../lib/relativeTime';

// In the app's own bundle, not a lazy chunk: it renders, closed, with every
// bell panel, and a tab kept open across a deploy could not fetch the old
// build's chunk. The failed import would leave the bell, Alert Rules and
// Invite dead until a reload.
import NotificationPreferencesModal from './NotificationPreferencesModal';

interface NotificationCenterProps {
  onClose: () => void;
  /** Navigate to the notification's context (its circle map). The parent owns
   *  circle selection + the map, so it performs the actual navigation. */
  onNavigate?: (notification: Notification) => void;
}

const NotificationCenter: Component<NotificationCenterProps> = (props) => {
  const t = useT();
  const [filter, setFilter] = createSignal<'all' | 'unread'>('all');
  const [showPrefs, setShowPrefs] = createSignal(false);

  const filteredNotifications = () => {
    const all = notificationsStore.notifications();
    if (filter() === 'unread') {
      return all.filter(n => !n.isRead);
    }
    return all;
  };

  const formatTime = (date: Date) => relativeTime(date, new Date(), t);

  const getNotificationIcon = (type: string) => {
    if (isSosNotificationType(type)) return '\u{1F6A8}'; // rotating light (emergency)
    switch (type) {
      case 'boundary_enter':
      case 'boundary_exit':
        return '\u{1F4CD}'; // pin
      case 'inactivity':
        return '\u{1F4A4}'; // zzz
      case 'inactivity_recovered':
        return '\u{1F7E2}'; // green circle (back online)
      case 'route_deviation':
        return '\u{26A0}'; // warning
      case 'route_arrival':
        return '\u{2705}'; // check
      case 'route_late':
        return '\u{23F0}'; // alarm clock
      case 'destination_shared':
        return '\u{1F3AF}'; // direct hit (destination shared)
      case 'destination_arrival':
        return '\u{1F3C1}'; // chequered flag (arrived)
      // Somebody has asked to take over a circle. Clicking navigates to that
      // circle, where the panel carries the deadline and the owner's refusal;
      // the notification itself holds only {claim_id, resolves_at}, no claimant
      // and no circle name, so it cannot say who is asking.
      case 'circle_ownership_claim':
        return '\u{1F511}'; // key (ownership)
      default:
        return '\u{1F514}'; // bell
    }
  };

  const handleNotificationClick = async (notification: Notification) => {
    if (!notification.isRead) {
      await notificationsStore.markAsRead(notification.id);
    }
    // Navigate to the notification's context for every type, then close the
    // panel. The parent (MapView) selects the circle so its map, and any
    // member/place/destination/alert the notification refers to, is in view.
    props.onNavigate?.(notification);
    props.onClose();
  };

  const handleMarkAllRead = async () => {
    await notificationsStore.markAllAsRead();
  };

  const handleDelete = async (e: Event, notificationId: string) => {
    e.stopPropagation();
    await notificationsStore.deleteNotification(notificationId);
  };

  return (
    <div class="notification-center">
      <div class="notification-center-header">
        <h3>{t('notifications')}</h3>
        <div class="notification-center-actions">
          <button class="btn-link" onClick={() => setShowPrefs(true)} title={t('notificationPrefs.openTitle')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z" />
            </svg>
          </button>
          <Show when={notificationsStore.unreadCount() > 0}>
            <button
              class="btn-link"
              onClick={handleMarkAllRead}
            >
              {t('markAllRead')}
            </button>
          </Show>
          <button class="btn-close" onClick={() => props.onClose()}>
            &times;
          </button>
        </div>
      </div>

      <div class="notification-center-filters">
        <button
          class={`filter-btn ${filter() === 'all' ? 'active' : ''}`}
          onClick={() => setFilter('all')}
        >
          {t('all')}
        </button>
        <button
          class={`filter-btn ${filter() === 'unread' ? 'active' : ''}`}
          onClick={() => setFilter('unread')}
        >
          {t('unread')} ({notificationsStore.unreadCount()})
        </button>
      </div>

      <div class="notification-list">
        <Show
          when={filteredNotifications().length > 0}
          fallback={
            <div class="notification-empty">
              {t('noNotifications')}
            </div>
          }
        >
          <For each={filteredNotifications()}>
            {(notification) => {
              // Named by this browser where it can name them; the server's words otherwise.
              const facts = () => notificationsStore.factsFor(notification);
              const copy = () => notificationCopy(t, notification, facts());
              return (
              <div
                class={`notification-item ${notification.isRead ? 'read' : 'unread'} ${isSosNotificationType(notification.notificationType) ? 'sos' : ''}`}
                onClick={() => handleNotificationClick(notification)}
              >
                <div class="notification-icon">
                  {getNotificationIcon(notification.notificationType)}
                </div>
                <div class="notification-content">
                  <Show when={notification.metadata?.display_name}>
                    <div class="notification-display-name">{notification.metadata?.display_name as string}</div>
                  </Show>
                  <div class="notification-title">{copy().title}</div>
                  <Show when={copy().body}>
                    <div class="notification-body">{copy().body}</div>
                  </Show>
                  <div class="notification-time">{formatTime(rowTime(notification, facts()))}</div>
                </div>
                <button
                  class="notification-delete"
                  onClick={(e) => handleDelete(e, notification.id)}
                  title={t('delete')}
                >
                  &times;
                </button>
              </div>
              );
            }}
          </For>
        </Show>
      </div>
      <NotificationPreferencesModal isOpen={showPrefs()} onClose={() => setShowPrefs(false)} />
    </div>
  );
};

export default NotificationCenter;
