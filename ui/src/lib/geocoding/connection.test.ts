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

import { describe, it, expect } from 'vitest';
import { knownOffline, onMeteredConnection } from './connection';

/**
 * The place search asks the browser about its connection: a metered one holds
 * back the area-on-screen download until asked, as Android's
 * isActiveNetworkMetered does; a known-offline one says search isn't available
 * offline.
 */
describe('what the browser says', () => {
  it('metered: Save-Data, or a cellular link; anything else, or nothing said, is unmetered', () => {
    expect(onMeteredConnection({ connection: { saveData: true } })).toBe(true);
    expect(onMeteredConnection({ connection: { type: 'cellular' } })).toBe(true);
    expect(onMeteredConnection({ connection: { saveData: false, type: 'wifi' } })).toBe(false);
    expect(onMeteredConnection({ connection: { type: 'ethernet' } })).toBe(false);
    // Firefox and Safari have no Network Information API.
    expect(onMeteredConnection({})).toBe(false);
    expect(onMeteredConnection(undefined)).toBe(false);
  });

  it('offline only when the browser says so', () => {
    expect(knownOffline({ onLine: false })).toBe(true);
    expect(knownOffline({ onLine: true })).toBe(false);
    expect(knownOffline({})).toBe(false);
    expect(knownOffline(undefined)).toBe(false);
  });
});
