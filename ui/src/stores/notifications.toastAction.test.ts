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

// A toast with one button ("View on map" on "Location updated for {person}", a
// quiet toast): the button is the toast's own, and a toast without one has no
// button.

vi.mock('../lib/apiClient', () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
}));

import { notificationsStore } from './notifications';

beforeEach(() => {
  vi.stubGlobal('window', {
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: number) => clearInterval(id),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: number) => clearTimeout(id),
  });
  vi.useFakeTimers();
});

afterEach(() => {
  notificationsStore.destroy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a toast\'s button', () => {
  it('kept with the toast; a plain toast has none', () => {
    const run = vi.fn();
    notificationsStore.showToast('Location updated for Maya', undefined, 'info', { label: 'View on map', run });
    vi.advanceTimersByTime(1);
    notificationsStore.showToast('Saved');

    const [plain, withButton] = notificationsStore.toastQueue();
    expect(plain.notification.title).toBe('Saved');
    expect(plain.action).toBeUndefined();
    expect(withButton.notification).toMatchObject({ title: 'Location updated for Maya', notificationType: 'info' });
    expect(withButton.action?.label).toBe('View on map');
    withButton.action?.run();
    expect(run).toHaveBeenCalledTimes(1);
  });
});
