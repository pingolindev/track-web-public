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
import { searchRows } from './searchRows';
import type { CityResult, GeocodingResult } from './types';

const place = (name: string): GeocodingResult => ({ text: `${name}, 1 Main St`, name, lat: 1, lng: 2, resultType: 'poi', confidence: 1 });
let id = 0;
const town = (name: string, countryCode: string, admin1 = 'XX', called = false): CityResult => ({
  geonameId: ++id, name, asciiName: name, countryCode, admin1, population: 1, lat: 3, lng: 4, tileId: 't', tileIds: [], hasShard: false, called,
});
const names = (addresses: GeocodingResult[], cities: CityResult[], q: string) => searchRows({ addresses, cities }, q).map((r) => r.name);

describe('the rows of the map search', () => {
  it('a town named what was typed comes before the places', () => {
    expect(names([place("Hamburger Mary's"), place('Hamburger Haus')], [town('Hamburg', 'DE', '04', true), town('Hamburg', 'US', 'NY', true)], 'hamburg'))
      .toEqual(['Hamburg', 'Hamburg', "Hamburger Mary's", 'Hamburger Haus']);
  });

  it('so does a town called that: "München" is Munich', () => {
    expect(names([place('Hotel München'), place('Münchner Freiheit')], [town('Munich', 'DE', '02', true), town('Münchenstein', 'CH')], 'München'))
      .toEqual(['Munich', 'Hotel München', 'Münchner Freiheit', 'Münchenstein']);
  });

  it('a place named exactly that comes before it', () => {
    expect(names([place('Hotel München'), place('München')], [town('Munich', 'DE', '02', true)], 'München'))
      .toEqual(['München', 'Munich', 'Hotel München']);
  });

  it('and every other town called that, in their order: "Roma" is Rome before the Romas', () => {
    expect(names([place('Roma Pizza')], [town('Rome', 'IT', '07', true), town('Roma', 'US', 'TX', true), town('Roman', 'RO')], 'Roma'))
      .toEqual(['Rome', 'Roma', 'Roma Pizza', 'Roman']);
  });

  it('a town called that below one that is not stays there: "kin" in Kinshasa', () => {
    expect(names([place('Kin Marché'), place('Kin')], [town('Kinshasa', 'CD'), town('Kin', 'JP', '47', true)], 'kin'))
      .toEqual(['Kin', 'Kin Marché', 'Kinshasa', 'Kin']);
    const named = new Intl.DisplayNames(['en-US'], { type: 'region' });
    expect(searchRows({ addresses: [], cities: [town('Kinshasa', 'CD'), town('Kin', 'JP', '47', true)] }, 'kin').map((r) => r.country))
      .toEqual([named.of('CD'), named.of('JP')]);
  });

  it('towns keep their order', () => {
    expect(names([], [town('Garden City', 'US', 'NY', true), town('Singapore', 'SG', '00')], 'Garden City'))
      .toEqual(['Garden City', 'Singapore']);
  });

  it('a town that is not called that stays below the places', () => {
    expect(names([place('Sing Along')], [town('Singapore', 'SG'), town('Sinj', 'HR', '15')], 'sing'))
      .toEqual(['Sing Along', 'Singapore', 'Sinj']);
  });

  it('accents, capitals and hyphens do not count', () => {
    expect(names([place('St Johns'), place('Winston Salem')], [], "st. john's")).toEqual(['St Johns', 'Winston Salem']);
    expect(names([place('B'), place('Łódź')], [], 'lodz')).toEqual(['Łódź', 'B']);
    expect(names([place('B'), place('Winston-Salem')], [], 'winston salem')).toEqual(['Winston-Salem', 'B']);
  });

  it('otherwise the places come first, then the towns, in their order', () => {
    expect(names([place('B'), place('A')], [town('Z', 'US'), town('Y', 'US')], 'q')).toEqual(['B', 'A', 'Z', 'Y']);
    expect(names([], [], 'q')).toEqual([]);
  });

  it('a town is a row of its own, without a region that is only digits, its country named and the person\'s own left out', () => {
    // The test's browser is en-US: "DE" read as Delaware, "Germany" is Germany.
    expect(searchRows({ addresses: [], cities: [town('Munich', 'DE', '02'), town('Austin', 'US', 'TX')] }, 'x')).toEqual([
      { text: 'Munich, Germany', lat: 3, lng: 4, resultType: 'city', confidence: 0.5, name: 'Munich', city: 'Munich', state: undefined, country: 'Germany' },
      { text: 'Austin, TX', lat: 3, lng: 4, resultType: 'city', confidence: 0.5, name: 'Austin', city: 'Austin', state: 'TX', country: undefined },
    ]);
  });
});
