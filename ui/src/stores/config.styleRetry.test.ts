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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// config.ts calls fetchConfig() at import time and memoises the promise, so the
// module must be imported after fetch is stubbed; otherwise the eager call wins,
// config lands on its no-pmtiles default, and every test here fails with
// "PMTiles not configured" instead of exercising the retry.
let getMapStyleAsync: (isDark: boolean) => Promise<object>;

/**
 * The PMTiles style fetch must retry transient failures.
 *
 * MapView constructs the map exactly once, so a style fetch that failed for good
 * would leave the pane dead for the life of the page: no basemap and no
 * controls. The tile-data fetch in lib/pmtilesCaching.ts retries 3× with backoff
 * in the same way.
 *
 * A 4xx must not be retried: a missing or forbidden style will not fix itself,
 * and retrying it just delays the error the user needs to see.
 */

interface StyleFixture {
  version: number;
  sources: { protomaps: { url?: string; tiles?: string[] } };
  layers: unknown[];
}

const STYLE: StyleFixture = {
  version: 8,
  sources: { protomaps: { url: 'REPLACE_ME' } },
  layers: [],
};

function styleResponse(body: unknown = STYLE) {
  return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)) } as Response;
}

const TILES = 'https://tiles.example/planet.pmtiles';
let runId = 0;

describe('PMTiles style fetch', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let styleUrl: string;

  beforeEach(async () => {
    vi.useFakeTimers();
    // Distinct style URL per test so the module-level LRU cache never serves a
    // hit and every test exercises a real fetch.
    styleUrl = `https://tiles.example/${runId++}/light.json`;
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    // Answer the eager /api/config call that fires on import.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        authUiUrl: null,
        geocoding: null,
        map: { pmtiles: { tilesUrl: TILES, lightStyle: styleUrl, darkStyle: styleUrl } },
      }),
    } as Response);

    vi.resetModules();
    const mod = await import('./config');
    await mod.ensureConfigLoaded();
    getMapStyleAsync = mod.getMapStyleAsync;
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('retries a transient network failure and succeeds', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(styleResponse());

    const promise = getMapStyleAsync(false);
    await vi.runAllTimersAsync();
    const style = (await promise) as typeof STYLE;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The source is still patched on the retried response. It points at the tile
    // route rather than the archive, and `url` is gone: MapLibre prefers `url`
    // when both are present, so leaving it would silently send the map to the
    // uncacheable 134 GB object.
    expect(style.sources.protomaps.url).toBeUndefined();
    expect(style.sources.protomaps.tiles).toEqual([
      'https://tiles.example/tiles/v4/{z}/{x}/{y}.mvt',
    ]);
  });

  it('gives up after 3 attempts and rejects so the caller can surface it', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    const promise = getMapStyleAsync(false);
    const assertion = expect(promise).rejects.toThrow(/Failed to fetch/);
    await vi.runAllTimersAsync();
    await assertion;

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does NOT retry a 4xx', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) } as Response);

    const promise = getMapStyleAsync(false);
    const assertion = expect(promise).rejects.toThrow(/404/);
    await vi.runAllTimersAsync();
    await assertion;

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
