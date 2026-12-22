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

import { Component, For, Show } from 'solid-js';
import { notificationsStore, Toast } from '../stores/notifications';
import { isSosNotificationType } from '../lib/notificationTypes';
import { notificationCopy } from '../lib/notificationCopy';
import { useT } from '../lib/i18n';

const ToastContainer: Component = () => {
  const t = useT();
  const getToastIcon = (type: string) => {
    if (isSosNotificationType(type)) return '\u{1F6A8}'; // rotating light (emergency)
    switch (type) {
      case 'boundary_enter':
      case 'boundary_exit':
        return '\u{1F4CD}'; // pin
      case 'inactivity':
        return '\u{1F4A4}'; // zzz
      case 'route_deviation':
        return '\u{26A0}'; // warning
      case 'route_arrival':
        return '\u{2705}'; // check
      case 'route_late':
        return '\u{23F0}'; // alarm clock
      case 'error':
        return '\u{274C}'; // cross
      case 'success':
        return '\u{2705}'; // check
      case 'info':
      default:
        return '\u{1F514}'; // bell
    }
  };

  const getToastClass = (type: string) => {
    if (isSosNotificationType(type)) return 'toast-error';
    switch (type) {
      case 'error':
        return 'toast-error';
      case 'success':
      case 'route_arrival':
        return 'toast-success';
      case 'route_deviation':
      case 'route_late':
      case 'inactivity':
        return 'toast-warning';
      default:
        return 'toast-info';
    }
  };

  const handleDismiss = (toastId: string) => {
    notificationsStore.dismissToast(toastId);
  };

  const handleClick = (toast: Toast) => {
    // Mark as read if it's a real notification
    if (!toast.notification.id.startsWith('local-')) {
      notificationsStore.markAsRead(toast.notification.id);
    }
    notificationsStore.dismissToast(toast.id);
  };

  return (
    <div class="toast-container">
      <For each={notificationsStore.toastQueue()}>
        {(toast) => {
          // Named by this browser where it can name them; the server's words otherwise.
          const copy = () => notificationCopy(t, toast.notification, notificationsStore.factsFor(toast.notification));
          return (
          <div
            class={`toast ${getToastClass(toast.notification.notificationType)} ${isSosNotificationType(toast.notification.notificationType) ? 'toast-sos' : ''}`}
            onClick={() => handleClick(toast)}
          >
            <div class="toast-icon">
              {getToastIcon(toast.notification.notificationType)}
            </div>
            <div class="toast-content">
              <div class="toast-title">{copy().title}</div>
              <Show when={copy().body}>
                <div class="toast-body">{copy().body}</div>
              </Show>
            </div>
            <Show when={toast.action}>
              {(action) => (
                <button
                  type="button"
                  class="toast-action"
                  onClick={(e) => {
                    e.stopPropagation();
                    action().run();
                    handleDismiss(toast.id);
                  }}
                >
                  {action().label}
                </button>
              )}
            </Show>
            {/* Named: a screen reader read the bare × as "times". */}
            <button
              type="button"
              class="toast-dismiss"
              aria-label={t('common.dismiss')}
              onClick={(e) => {
                e.stopPropagation();
                handleDismiss(toast.id);
              }}
            >
              <span aria-hidden="true">&times;</span>
            </button>
          </div>
          );
        }}
      </For>
    </div>
  );
};

export default ToastContainer;
