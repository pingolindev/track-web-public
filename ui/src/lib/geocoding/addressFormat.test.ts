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
import { placardAddress } from './addressFormat';
import type { GeocodingResult } from './types';

/**
 * The location panel shows the city and state whatever the row's text carries:
 * `worker.ts` takes the tile's raw street column and appends nothing, while other
 * text has the locality baked in. The same coordinates must give the same line,
 * which the first two cases check.
 */
describe('placardAddress', () => {
  const addressRow = (text: string): GeocodingResult => ({
    text,
    lat: 34.1706,
    lng: -118.3781,
    resultType: 'address',
    confidence: 0.9,
    city: 'Los Angeles',
    state: 'CA',
    postcode: '90038',
    country: 'USA',
  });

  const poiRow = (over: Partial<GeocodingResult> = {}): GeocodingResult => ({
    text: "Pink's Hot Dogs, Los Angeles, CA",
    lat: 34.1706,
    lng: -118.3781,
    resultType: 'poi',
    confidence: 0.9,
    name: "Pink's Hot Dogs",
    city: 'Los Angeles',
    state: 'CA',
    postcode: '90038',
    country: 'USA',
    address: '709 N La Brea Ave',
    ...over,
  });

  it('gives a tile row (street only in text) its locality', () => {
    expect(placardAddress(addressRow('709 N La Brea Ave'))).toBe(
      '709 N La Brea Ave, Los Angeles, CA, USA',
    );
  });

  it('does not repeat a locality the server label already carries', () => {
    expect(
      placardAddress(addressRow('709 N La Brea Ave, Los Angeles, CA, USA')),
    ).toBe('709 N La Brea Ave, Los Angeles, CA, USA');
  });

  it('leads a POI with its street, not its name, when the panel titles the name', () => {
    expect(placardAddress(poiRow())).toBe('709 N La Brea Ave, Los Angeles, CA, USA');
  });

  it('keeps the POI name where the panel has no row for it', () => {
    expect(placardAddress(poiRow(), { withPoiName: true })).toBe(
      "Pink's Hot Dogs, 709 N La Brea Ave, Los Angeles, CA, USA",
    );
  });

  /**
   * Deduping by substring, as the Rust tile geocoder does, eats a city that
   * appears inside the street name. Segment matching keeps it.
   */
  it('prints a city echoed inside the street name', () => {
    const row: GeocodingResult = {
      text: '1 York Street',
      lat: 0,
      lng: 0,
      resultType: 'address',
      confidence: 0.9,
      city: 'York',
      state: 'ENG',
      country: 'GBR',
    };
    expect(placardAddress(row)).toBe('1 York Street, York, ENG, GBR');
  });

  /**
   * The panel lists the postcode in its own details row, and the tiles store it
   * float-formatted ("94102.0").
   */
  it('leaves the postcode off the line', () => {
    expect(placardAddress(addressRow('709 N La Brea Ave'))).not.toContain('90038');
  });

  it('falls back to text when the tile carries no structured columns', () => {
    const bare: GeocodingResult = {
      text: 'Somewhere, Someplace',
      lat: 0,
      lng: 0,
      resultType: 'address',
      confidence: 0.5,
    };
    expect(placardAddress(bare)).toBe('Somewhere, Someplace');
  });

  /**
   * Where the panel renders the name in its own row, a POI carrying nothing but
   * a name must yield no address line: falling back to `text` would print the
   * name once per row.
   */
  it('yields nothing for a name-only POI when the name has its own row', () => {
    const nameOnly = poiRow({
      text: 'Yosemite Falls',
      name: 'Yosemite Falls',
      city: undefined,
      state: undefined,
      postcode: undefined,
      country: undefined,
      address: undefined,
    });
    expect(placardAddress(nameOnly)).toBeNull();
    expect(placardAddress(nameOnly, { withPoiName: true })).toBe('Yosemite Falls');
  });
});
