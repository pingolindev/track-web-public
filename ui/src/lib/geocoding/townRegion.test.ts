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
import { homeCountry, readableCountry, readableRegion, regionLabel, townLabel } from './townRegion';

/** "04, DE" in the Hamburg row means nothing to anyone. */
describe('a town\'s region as people read it', () => {
  it('a code of digits is left out; a lettered one stays', () => {
    expect(readableRegion('04')).toBeUndefined();
    expect(readableRegion('16')).toBeUndefined();
    expect(readableRegion(' 14 ')).toBeUndefined();
    expect(readableRegion('NH')).toBe('NH');
    expect(readableRegion('ENG')).toBe('ENG');
    expect(readableRegion('')).toBeUndefined();
    expect(readableRegion(null)).toBeUndefined();
    expect(readableRegion(undefined)).toBeUndefined();
  });
});

/** "London / ENG, United Kingdom" and "Dublin / L, Ireland" should say England and Leinster. */
describe('a region by its name', () => {
  it('is said where the list names it', () => {
    expect(regionLabel({ name: 'London', admin1: 'ENG', admin1Name: 'England', countryCode: 'GB' })).toBe('England');
    expect(regionLabel({ name: 'Dublin', admin1: 'L', admin1Name: 'Leinster', countryCode: 'IE' })).toBe('Leinster');
    expect(regionLabel({ name: 'Munich', admin1: '02', admin1Name: 'Bavaria', countryCode: 'DE' })).toBe('Bavaria');
  });
  it('but a US state is its two letters, as everyone writes them', () => {
    expect(regionLabel({ name: 'Austin', admin1: 'TX', admin1Name: 'Texas', countryCode: 'US' })).toBe('TX');
    expect(regionLabel({ name: 'Austin', admin1: 'TX', admin1Name: 'Texas', countryCode: 'us' })).toBe('TX');
  });
  it('is not said where it is called what the town is', () => {
    expect(regionLabel({ name: 'Berlin', admin1: '16', admin1Name: 'Berlin', countryCode: 'DE' })).toBeUndefined();
    expect(regionLabel({ name: 'Zürich', admin1: 'ZH', admin1Name: 'Zurich', countryCode: 'CH' })).toBeUndefined();
    expect(regionLabel({ name: 'Mexico City', admin1: '09', admin1Name: 'Mexico City ', countryCode: 'MX' })).toBeUndefined();
  });
  it('is the code where the list names none, unless it is only digits', () => {
    expect(regionLabel({ name: 'London', admin1: 'ENG', countryCode: 'GB' })).toBe('ENG');
    expect(regionLabel({ name: 'London', admin1: 'ENG', admin1Name: '', countryCode: 'GB' })).toBe('ENG');
    expect(regionLabel({ name: 'Hamburg', admin1: '04', admin1Name: null, countryCode: 'DE' })).toBeUndefined();
    expect(regionLabel({ name: 'Singapore', admin1: '', countryCode: 'SG' })).toBeUndefined();
  });
});

/** "Hot, AL" reads as Alabama, but it is Hot, in Albania. A country is named, never coded. */
describe("a town's country as people read it", () => {
  const en = new Intl.DisplayNames(['en'], { type: 'region' });
  const de = new Intl.DisplayNames(['de'], { type: 'region' });

  it('is its name in the person\'s language, and nothing for their own', () => {
    expect(readableCountry('AL', 'US', 'en')).toBe(en.of('AL'));
    expect(en.of('AL')).toBe('Albania');
    expect(readableCountry('de', 'US', 'en')).toBe('Germany');
    expect(readableCountry('DE', 'US', 'de')).toBe(de.of('DE'));
    expect(readableCountry('US', 'US', 'en')).toBeUndefined();
    expect(readableCountry('us', 'US', 'en')).toBeUndefined();
    expect(readableCountry('', 'US', 'en')).toBeUndefined();
    expect(readableCountry(undefined, 'US', 'en')).toBeUndefined();
    // No home known: every country is named.
    expect(readableCountry('US', null, 'en')).toBe(en.of('US'));
  });

  it('is the code where there is no name for it', () => {
    expect(readableCountry('Q1', 'US', 'en')).toBe('Q1');
    expect(readableCountry('AL', 'US', 'not a language!')).toBe('AL');
  });

  it('names a town with its region and, abroad, its country', () => {
    expect(townLabel({ name: 'Hot', admin1: '49', countryCode: 'AL' }, 'US', 'en')).toBe('Hot, Albania');
    expect(townLabel({ name: 'Austin', admin1: 'TX', countryCode: 'US' }, 'US', 'en')).toBe('Austin, TX');
    expect(townLabel({ name: 'Münchenstein', admin1: 'BL', countryCode: 'CH' }, 'US', 'en')).toBe('Münchenstein, BL, Switzerland');
    expect(townLabel({ name: 'Hamburg', admin1: '04', countryCode: 'DE' }, 'DE', 'de')).toBe('Hamburg');
    expect(townLabel({ name: 'Moscow', admin1: 'ID', countryCode: 'US' }, 'RU', 'en')).toBe('Moscow, ID, United States');
    // A country named as the town is said once.
    expect(townLabel({ name: 'Singapore', admin1: '', countryCode: 'SG' }, 'US', 'en')).toBe('Singapore');
    expect(townLabel({ name: 'Luxembourg', admin1: 'LU', countryCode: 'LU' }, 'US', 'en')).toBe('Luxembourg, LU');
    // Its region by name, where the list names it.
    expect(townLabel({ name: 'London', admin1: 'ENG', admin1Name: 'England', countryCode: 'GB' }, 'US', 'en')).toBe('London, England, United Kingdom');
    expect(townLabel({ name: 'Dublin', admin1: 'L', admin1Name: 'Leinster', countryCode: 'IE' }, 'US', 'en')).toBe('Dublin, Leinster, Ireland');
    expect(townLabel({ name: 'London', admin1: 'ENG', admin1Name: 'England', countryCode: 'GB' }, 'GB', 'en')).toBe('London, England');
    expect(townLabel({ name: 'Austin', admin1: 'TX', admin1Name: 'Texas', countryCode: 'US' }, 'US', 'en')).toBe('Austin, TX');
    expect(townLabel({ name: 'Berlin', admin1: '16', admin1Name: 'Berlin', countryCode: 'DE' }, 'US', 'en')).toBe('Berlin, Germany');
    expect(townLabel({ name: 'Luxembourg', admin1: 'LU', admin1Name: 'Luxembourg', countryCode: 'LU' }, 'US', 'en')).toBe('Luxembourg');
  });

  it('takes the person\'s own country from the browser\'s language', () => {
    expect(homeCountry()).toBe(navigator.language.split('-')[1]?.toUpperCase() ?? null);
  });
});
