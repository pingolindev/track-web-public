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

import { describe, it, expect, vi } from 'vitest';
import { noteStoreUnreadable, storeUnreadable } from './storeHealth';

describe('the page\'s sync-error signal', () => {
  it('the banner shows for an unreadable kept record, or for a sign-in this page needs (a signing key changed elsewhere)', async () => {
    vi.resetModules();
    const health = await import('./storeHealth');
    expect(health.syncErrorShown()).toBe(false);
    health.noteSignInNeeded();
    expect(health.syncErrorShown()).toBe(true);
    expect(health.storeUnreadable(), 'a sign-in needed is not an unreadable record').toBe(false);
  });

  it('is raised by an unreadable kept record, and logged once per store and account', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(storeUnreadable()).toBe(false);
    noteStoreUnreadable('trust', 'aaaaaaaa-0000-4000-8000-00000000000a');
    noteStoreUnreadable('trust', 'AAAAAAAA-0000-4000-8000-00000000000A');
    noteStoreUnreadable('records', 'aaaaaaaa-0000-4000-8000-00000000000a');
    expect(storeUnreadable()).toBe(true);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
