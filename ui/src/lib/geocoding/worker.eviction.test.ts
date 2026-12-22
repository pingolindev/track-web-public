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

import { describe, it, expect, vi, beforeAll } from 'vitest';
import { join } from 'path';
import { readCode } from '../readCode.fixture';

/**
 * The worker holds MAX_LOADED_TILES and closes the least recently used past
 * that. It says which in the load's reply (service.eviction.test.ts drives the
 * service's half), or the service would keep asking for closed tiles.
 */
vi.stubGlobal('self', { onmessage: null, postMessage: () => {} });

let worker: typeof import('./worker');
beforeAll(async () => {
  worker = await import('./worker');
});

describe('evictLeastRecent', () => {
  it('closes the oldest past the cap and returns them, oldest first', () => {
    const dbs = new Map([['a', 1], ['b', 2], ['c', 3], ['d', 4]]);
    const closed: number[] = [];
    expect(worker.evictLeastRecent(dbs, 2, (db) => closed.push(db))).toEqual(['a', 'b']);
    expect(closed).toEqual([1, 2]);
    expect([...dbs.keys()]).toEqual(['c', 'd']);
  });

  it('a tile used again (moved to the end) outlives an older one', () => {
    const dbs = new Map([['a', 1], ['b', 2], ['c', 3]]);
    dbs.delete('a'); dbs.set('a', 1); // touchTile
    expect(worker.evictLeastRecent(dbs, 2, () => {})).toEqual(['b']);
  });

  it('within the cap: nothing', () => {
    const dbs = new Map([['a', 1]]);
    expect(worker.evictLeastRecent(dbs, 30, () => {})).toEqual([]);
    expect(dbs.size).toBe(1);
  });
});

describe('the load\'s reply says what was evicted', () => {
  const src = readCode(join(__dirname, 'worker.ts'));
  it('touchTiles marks each tile it holds as just used', () => {
    expect(src).toMatch(/case 'touchTiles':\s*for \(const id of data\.tileIds\) touchTile\(id\);\s*sendMessage\(\{ type: 'tilesTouched' \}\);\s*break;/);
  });

  it('handleWriteTile passes the evicted keys back with tileWritten', () => {
    const write = src.slice(src.indexOf('function handleWriteTile('), src.indexOf('function handleOpenTile('));
    expect(write).toMatch(/const evicted = evictExcessTiles\(\);\s*sendMessage\(\{ type: 'tileWritten', tileId, evicted \}\);/);
  });
});
