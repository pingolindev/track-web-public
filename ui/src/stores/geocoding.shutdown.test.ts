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

/** The geocoding store holds the durable artifacts: when they are released, it shuts the geocoder down for good. */
const { service } = vi.hoisted(() => ({
  service: {
    init: vi.fn(async () => {}),
    fetchTileManifest: vi.fn(async () => {}),
    onTileStateChange: vi.fn(() => () => {}),
    getLoadedTileIds: vi.fn(() => []),
    shutDown: vi.fn(),
    isShutDown: vi.fn(() => false),
  },
}));
vi.mock('../lib/geocoding/service', () => ({ geocodingService: service, formatSize: () => '' }));
vi.mock('./config', () => ({ ensureConfigLoaded: async () => ({ geocoding: {} }) }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });

describe('a sign-out', () => {
  it('shuts the geocoder down, and it does not start again on this page', async () => {
    const { releaseDurableArtifacts } = await import('../lib/durableArtifacts');
    const { geocodingStore } = await import('./geocoding');
    await geocodingStore.init();
    expect(geocodingStore.isInitialized()).toBe(true);
    releaseDurableArtifacts();
    expect(service.shutDown).toHaveBeenCalledTimes(1);
    expect(geocodingStore.isInitialized()).toBe(false);
    service.isShutDown.mockReturnValue(true);
    service.init.mockClear();
    await geocodingStore.init();
    expect(service.init).not.toHaveBeenCalled();
  });
});
