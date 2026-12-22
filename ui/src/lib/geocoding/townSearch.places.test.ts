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

import { beforeAll, describe, expect, it, vi } from 'vitest';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { searchPlaces, type TownList } from './townSearch';
import { landmarkSql } from './__fixtures__/landmarks';

/**
 * The lists of well-known places, read by the town search's rule as the phones read them (SDK
 * CityIndex.search_landmarks): a place's popularity for a town's population, where it is from its locality or region,
 * what kind of place it is from its category.
 */
vi.stubGlobal('self', { onmessage: null, postMessage: () => {} });

let list: TownList;
beforeAll(async () => {
  const sqlite3: any = await sqlite3InitModule();
  const { wrapDb } = await import('./worker');
  const raw = new sqlite3.oo1.DB();
  raw.exec(landmarkSql());
  list = wrapDb(raw);
});

const SF = { lat: 37.7749, lng: -122.4194 };

describe('the well-known places a search finds', () => {
  it('by name, by another name, and where each is', () => {
    const [eiffel] = searchPlaces([list], 'eiffel tower', 5, { at: SF, home: 'US', languages: ['en-US'] });
    expect([eiffel.name, eiffel.admin1Name, eiffel.called, eiffel.category]).toEqual(['Eiffel Tower', 'Paris', true, 'education,entertainment']);
    expect(searchPlaces([list], 'tour eiffel', 5, { at: SF, home: 'US', languages: ['fr'] }).map((p) => p.name)).toEqual(['Eiffel Tower']);
  });

  it('a place with no locality says its region', () => {
    const [station] = searchPlaces([list], 'clemenceau', 5, { at: SF, home: 'US', languages: ['en-US'] });
    expect([station.name, station.admin1Name]).toEqual(['Champs-Élysées - Clemenceau', 'Île-de-France']);
    expect(station.category).toContain('transport:station');
  });

  it('while typing, the start of a name; nearly called it only when asked and none is called anything like it', () => {
    expect(searchPlaces([list], 'golden gate', 5, { at: SF, home: 'US', languages: ['en-US'] }).map((p) => p.name).sort())
      .toEqual(['Golden Gate Bridge', 'Golden Gate Park']);
    expect(searchPlaces([list], 'eifel tower', 5, { at: SF, home: 'US', languages: ['en-US'], nearly: false })).toEqual([]);
    expect(searchPlaces([list], 'eifel tower', 5, { at: SF, home: 'US', languages: ['en-US'], nearly: true }).map((p) => p.name)).toEqual(['Eiffel Tower']);
  });
});
