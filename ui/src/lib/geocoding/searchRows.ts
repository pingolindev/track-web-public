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

import { readableCountry, regionLabel, townLabel } from './townRegion';
import { exactFirst, rowName } from './exactFirst';
import type { CityResult, GeocodingResult } from './types';

/**
 * The rows of the map's search box: the places, then the towns as rows of their
 * own (resultType "city"), so that tapping a town flies there even without a
 * street-level address.
 *
 * A row named exactly what was typed comes first, a town or a place. A town is
 * when it is called that ("München" is Munich) and no town came before it: "kin"
 * typed in Kinshasa finds Kinshasa, then Kin in Japan, and that order stays. So
 * does the order of the rest.
 */
export function searchRows(
  result: { addresses: readonly GeocodingResult[]; cities: readonly CityResult[] },
  query: string,
): GeocodingResult[] {
  const towns = result.cities.map((c): GeocodingResult => ({
    text: townLabel(c),
    lat: c.lat,
    lng: c.lng,
    resultType: 'city',
    confidence: 0.5,
    name: c.name,
    city: c.name,
    state: regionLabel(c),
    // Its name abroad, nothing at home: a code reads as a US state ("AL" is Albania, not Alabama).
    country: readableCountry(c.countryCode),
  }));
  const lead = result.cities.findIndex((c) => !c.called);
  const called = new Set(lead < 0 ? towns : towns.slice(0, lead));
  const isTown = new Set(towns);
  return exactFirst([...result.addresses, ...towns], query, (row) => (called.has(row) ? query : isTown.has(row) ? undefined : rowName(row)));
}
