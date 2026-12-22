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
import { PictureCache } from './pictureCache';

/** The opened pictures of other people: at most so many, in memory, and revoked the moment they leave. */

const cacheOf = (max: number) => {
  const revoked: string[] = [];
  return { cache: new PictureCache(max, (url) => revoked.push(url)), revoked };
};

describe('PictureCache', () => {
  it('past its size, the least recently used goes, and is revoked', () => {
    const { cache, revoked } = cacheOf(2);
    cache.put('a', 'blob:a');
    cache.put('b', 'blob:b');
    cache.touch('a');
    cache.put('c', 'blob:c');
    expect([cache.get('a'), cache.get('b'), cache.get('c')]).toEqual(['blob:a', null, 'blob:c']);
    expect(revoked).toEqual(['blob:b']);
    expect(cache.size).toBe(2);
  });

  it('the one just put never goes for being the last', () => {
    const { cache, revoked } = cacheOf(1);
    cache.put('a', 'blob:a');
    cache.put('b', 'blob:b');
    expect(cache.get('b')).toBe('blob:b');
    expect(revoked).toEqual(['blob:a']);
  });

  it('put again under the same id: the one before is revoked', () => {
    const { cache, revoked } = cacheOf(5);
    cache.put('a', 'blob:1');
    cache.put('a', 'blob:2');
    expect(cache.get('a')).toBe('blob:2');
    expect(revoked).toEqual(['blob:1']);
  });

  it('dropped, or cleared: revoked, each once; an id it doesn\'t hold is nothing', () => {
    const { cache, revoked } = cacheOf(5);
    cache.put('a', 'blob:a');
    cache.put('b', 'blob:b');
    expect(cache.drop('a')).toBe(true);
    expect(cache.drop('a')).toBe(false);
    cache.touch('nobody');
    expect([cache.has('a'), cache.has('b'), cache.has('nobody')]).toEqual([false, true, false]);
    cache.clear();
    cache.clear();
    expect(revoked).toEqual(['blob:a', 'blob:b']);
    expect(cache.size).toBe(0);
  });
});
