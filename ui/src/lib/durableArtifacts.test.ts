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
import { join } from 'path';
import { holdDurableArtifacts, releaseDurableArtifacts } from './durableArtifacts';
import { readCode } from './readCode.fixture';

/**
 * What holds the durable artifacts open lets go before they are deleted: the sign-out's wipe
 * (authStore.clearDurableArtifacts) releases the geocoder first, then deletes its databases.
 */
describe('holders of the durable artifacts', () => {
  it('each lets go when they are released, one that fails not keeping the others holding on', () => {
    const first = vi.fn(() => { throw new Error('gone'); });
    const second = vi.fn();
    const stop = holdDurableArtifacts(first);
    const stopSecond = holdDurableArtifacts(second);
    releaseDurableArtifacts();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    stop();
    stopSecond();
    releaseDurableArtifacts();
    expect(first).toHaveBeenCalledTimes(1);
  });

  it('the sign-out\'s wipe releases them before it deletes the geocoder\'s databases', () => {
    const auth = readCode(join(__dirname, '..', 'stores', 'auth.ts'));
    const wipe = auth.slice(auth.indexOf('  clearDurableArtifacts: () => {'), auth.indexOf('  checkAuth: async'));
    expect(wipe.indexOf('releaseDurableArtifacts();')).toBeGreaterThan(-1);
    expect(wipe.indexOf('releaseDurableArtifacts();')).toBeLessThan(wipe.indexOf("indexedDB.deleteDatabase('geocoding-tiles')"));
  });
});
