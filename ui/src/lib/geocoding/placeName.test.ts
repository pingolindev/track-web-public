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
import { namesSeenFarApart, sameName, ONE_PLACE_KM } from './placeName';

/**
 * An exact name is lifted only when it is one place. The worker groups a
 * search's OpenStreetMap places by name, the copies its dedupe drops included,
 * and a name whose places lie more than 1 km apart is a chain's.
 */
describe('namesSeenFarApart', () => {
  const SF = { lat: 37.7749, lng: -122.4194 };
  const north = (km: number) => ({ lat: SF.lat + km / 111.2, lng: SF.lng });

  it('a chain: two stores of one name 2 km apart', () => {
    expect(namesSeenFarApart(new Map([['safeway', [SF, north(2)]]]))).toEqual(new Set(['safeway']));
  });

  it('one landmark mapped as several points close together stays one place (Pier 39: five within 200 m)', () => {
    expect(namesSeenFarApart(new Map([['pier 39', [SF, north(0.05), north(0.1), north(0.15), north(0.2)]]]))).toEqual(new Set());
  });

  it('the threshold is 1 km; one point is one place', () => {
    expect(ONE_PLACE_KM).toBe(1);
    expect(namesSeenFarApart(new Map([['x', [SF, north(0.95)]]]))).toEqual(new Set());
    expect(namesSeenFarApart(new Map([['x', [SF, north(1.05)]]]))).toEqual(new Set(['x']));
    expect(namesSeenFarApart(new Map([['x', [SF]]]))).toEqual(new Set());
  });

  it('names are judged one by one', () => {
    const got = namesSeenFarApart(new Map([['walgreens', [SF, north(8)]], ['coit tower', [SF]]]));
    expect(got).toEqual(new Set(['walgreens']));
  });
});

describe('sameName', () => {
  it('case, accents, apostrophes, punctuation and spacing aside', () => {
    expect(sameName("  Golden  Gate Park! ")).toBe('golden gate park');
    expect(sameName('Café de Flore')).toBe(sameName('cafe de flore'));
    expect(sameName("Togo's")).toBe(sameName('Togos'));
    expect(sameName('Pier 39')).not.toBe(sameName('Pier 39 Garage'));
  });
});
