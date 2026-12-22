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

// The bell's 30 s poll runs only while the tab is visible, and at once when it
// is shown again; web push shows what matters meanwhile. The poll is also the
// "needs attention" read (`onTick`), which must not stay behind when the tab
// comes back.

const { apiGetMock } = vi.hoisted(() => ({ apiGetMock: vi.fn() }));

vi.mock('../lib/apiClient', () => ({
  apiGet: apiGetMock,
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
}));

import { configureNotifications, notificationsStore } from './notifications';

class FakeDocument {
  visibilityState = 'visible';
  private listeners = new Set<() => void>();
  addEventListener(_type: 'visibilitychange', listener: () => void) {
    this.listeners.add(listener);
  }
  removeEventListener(_type: 'visibilitychange', listener: () => void) {
    this.listeners.delete(listener);
  }
  become(state: 'visible' | 'hidden') {
    this.visibilityState = state;
    for (const l of [...this.listeners]) l();
  }
}

let doc: FakeDocument;
const onTick = vi.fn();
const unreadReads = () => apiGetMock.mock.calls.filter(([url]) => String(url).startsWith('/api/v1/notifications/unread-count')).length;

beforeEach(() => {
  vi.stubGlobal('window', {
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: number) => clearInterval(id),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: number) => clearTimeout(id),
  });
  doc = new FakeDocument();
  vi.stubGlobal('document', doc);
  vi.useFakeTimers();
  apiGetMock.mockReset();
  apiGetMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/v1/notifications/unread-count')) return { success: true, data: { count: 0 } };
    if (url.startsWith('/api/v1/notifications?')) return { success: true, data: { notifications: [], unread_count: 0 } };
    throw new Error(`unexpected GET ${url}`);
  });
  onTick.mockReset();
  configureNotifications({ onTick });
});

afterEach(() => {
  notificationsStore.destroy();
  configureNotifications({ onTick: undefined });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the bell polls only while the tab is visible', () => {
  it('visible: every 30 s, the attention read with it', async () => {
    await notificationsStore.init();
    expect(onTick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(unreadReads()).toBe(2);
    expect(onTick).toHaveBeenCalledTimes(3);
  });

  it('hidden: nothing, however long; shown again: at once, then every 30 s', async () => {
    await notificationsStore.init();
    doc.become('hidden');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(unreadReads()).toBe(0);
    expect(onTick).toHaveBeenCalledTimes(1);
    doc.become('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(unreadReads()).toBe(1);
    expect(onTick).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(unreadReads()).toBe(2);
  });

  it('opened in a hidden tab: the first read, then nothing until it is shown', async () => {
    doc.visibilityState = 'hidden';
    await notificationsStore.init();
    expect(apiGetMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(apiGetMock).toHaveBeenCalledTimes(1);
    doc.become('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(unreadReads()).toBe(1);
  });

  it('signed out: the poll goes, and showing the tab reads nothing', async () => {
    await notificationsStore.init();
    notificationsStore.destroy();
    doc.become('hidden');
    doc.become('visible');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(unreadReads()).toBe(0);
  });
});
