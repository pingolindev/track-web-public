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

/**
 * A notification's circle is a circle id this browser takes by its canonical
 * spelling, and none at all when it names the personal key's slot (the nil
 * id, any spelling) or isn't a UUID. Selecting the "circle" a notification
 * names runs the delivery pass on it (MapView's onNavigate → fetchMembers →
 * confirmRosterItems).
 */

const { apiGetMock } = vi.hoisted(() => ({ apiGetMock: vi.fn() }));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
}));

import { notificationsStore } from './notifications';

const NIL = '00000000-0000-0000-0000-000000000000';
const C = 'abcdef12-3456-4789-abcd-ef0123456789';
const row = (id: string, circleId?: string) => ({
  id, circle_id: circleId, notification_type: 'destination_arrival', title: id, is_read: false, created_at: '2026-09-29T10:00:00Z',
});

describe('a notification names a circle, never the personal key\'s slot', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
      clearInterval: (id: number) => clearInterval(id),
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (id: number) => clearTimeout(id),
    });
    vi.useFakeTimers();
    const table = [row('nil', NIL), row('bare', NIL.replace(/-/g, '')), row('junk', 'circle-x'), row('upper', C.toUpperCase()), row('none')];
    apiGetMock.mockReset();
    apiGetMock.mockImplementation(async (url: string) => (url.startsWith('/api/v1/notifications?')
      ? { success: true, data: { notifications: table, unread_count: table.length } }
      : { success: true, data: { count: table.length } }));
  });

  afterEach(() => {
    notificationsStore.destroy();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('the nil id in any spelling, or no UUID: no circle; a circle\'s id canonical', async () => {
    await notificationsStore.init();
    const byId = Object.fromEntries(notificationsStore.notifications().map((n) => [n.id, n.circleId]));
    expect(byId).toEqual({ nil: undefined, bare: undefined, junk: undefined, upper: C, none: undefined });
  });
});
