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

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// The notification panel must not empty itself the moment a new notification
// arrives.
//
// One list, one signal. `fetchNotifications` ends in
// `setNotifications(fetched)`, which replaces the whole list. If the 30-second
// poll called it with `unread_only=true` when the unread count went up, a
// single new notification would swap the panel's contents for the unread
// subset, and everything the user had already read would disappear.
//
// The unread count is a separate matter: it rides on the response from a CTE
// over the user's whole `notifications` table, so it is not a count of the
// page and does not depend on which filter was asked for.

const { apiGetMock, apiPostMock, apiDeleteMock } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  apiDeleteMock: vi.fn(),
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: apiPostMock,
  apiDelete: apiDeleteMock,
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
}));

import { notificationsStore } from './notifications';

const POLL_INTERVAL_MS = 30000;

/** A server notification row, as the list endpoint returns it. */
const row = (id: string, isRead: boolean) => ({
  id,
  notification_type: 'circle_invite',
  title: `notification ${id}`,
  is_read: isRead,
  created_at: '2026-08-24T10:00:00Z',
});

/**
 * The store's whole notification table. `list()` answers the list endpoint the
 * way the server does: every row, plus an unread count taken over all of them
 * rather than over the page.
 */
let table: Array<ReturnType<typeof row>> = [];
const unreadTotal = () => table.filter(n => !n.is_read).length;

/** Every list URL the store asked for, in order. */
let listUrls: string[] = [];

function installApi() {
  apiGetMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/v1/notifications/unread-count')) {
      return { success: true, data: { count: unreadTotal() } };
    }
    if (url.startsWith('/api/v1/notifications?')) {
      listUrls.push(url);
      const unreadOnly = new URLSearchParams(url.split('?')[1]).get('unread_only') === 'true';
      return {
        success: true,
        data: {
          notifications: unreadOnly ? table.filter(n => !n.is_read) : table,
          unread_count: unreadTotal(),
        },
      };
    }
    throw new Error(`unexpected GET ${url}`);
  });
}

describe('the notification list survives a new notification arriving', () => {
  beforeEach(() => {
    // `environment: 'node'`, so there is no window. The store reaches for
    // `window.setInterval` to poll and `window.setTimeout` to auto-dismiss
    // toasts; both are the platform's own, under fake timers.
    vi.stubGlobal('window', {
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
      clearInterval: (id: number) => clearInterval(id),
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (id: number) => clearTimeout(id),
    });
    vi.useFakeTimers();
    table = [];
    listUrls = [];
    apiGetMock.mockReset();
    installApi();
  });

  afterEach(() => {
    notificationsStore.destroy();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps the read ones when the poll picks up a new arrival', async () => {
    // A realistic panel: mostly read, a couple still unread.
    table = [row('r1', true), row('r2', true), row('r3', true), row('u1', false)];

    await notificationsStore.init();
    expect(notificationsStore.notifications()).toHaveLength(4);
    expect(notificationsStore.unreadCount()).toBe(1);

    // Something happens: one new unread notification lands server-side.
    table = [row('new', false), ...table];

    // The poll fires, sees 2 > 1, and refetches.
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

    const visible = notificationsStore.notifications();
    expect(
      visible.map(n => n.id).sort(),
      `a new notification arrived and the panel LOST the ones already read: it now shows ` +
        `${JSON.stringify(visible.map(n => n.id))}. The poll refetched with unread_only=true ` +
        `and setNotifications() replaced the whole list rather than merging into it. ` +
        `List URLs requested: ${JSON.stringify(listUrls)}`,
    ).toEqual(['new', 'r1', 'r2', 'r3', 'u1']);

    // And the new one is there to be seen.
    expect(visible.some(n => n.id === 'new')).toBe(true);
    expect(notificationsStore.unreadCount()).toBe(2);
  });

  it('never asks the server for the unread subset', async () => {
    table = [row('r1', true), row('u1', false)];

    await notificationsStore.init();
    table = [row('new', false), ...table];
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await notificationsStore.refresh();

    expect(listUrls.length).toBeGreaterThan(1);
    for (const url of listUrls) {
      expect(
        url,
        `this store keeps ONE list and replaces it wholesale, so an unread_only fetch is a ` +
          `deletion of every read notification, not a filter. Asked for: ${url}`,
      ).not.toContain('unread_only');
    }
  });

  it('leaves the list alone when the count has not gone up', async () => {
    table = [row('r1', true), row('u1', false)];

    await notificationsStore.init();
    const afterInit = listUrls.length;

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

    expect(listUrls.length, 'an unchanged count should cost no list fetch').toBe(afterInit);
    expect(notificationsStore.notifications()).toHaveLength(2);
  });
});
