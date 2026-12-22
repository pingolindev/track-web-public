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

import type { GeocodingResult } from './types';

/**
 * The single address line for the map's location panel, the counterpart of
 * `placardAddress()` in track-android's `ui/places/AddressFormat.kt` and
 * `AddressFormat.placardAddress` on iOS.
 *
 * Rendering `GeocodingResult.text` raw would make the city and state depend on
 * which source answered: `worker.ts` takes the tile's raw `addresses.text`
 * column, the street alone (it appends nothing, unlike the Rust SDK the phones
 * use), while a text that already ends in ", Los Angeles, CA, USA" carries it.
 * Composing from the structured fields makes the panel answer the same way
 * whatever the text holds.
 *
 * The postcode is left off: the panel already shows coordinates and lists the
 * postcode in its own details row, and the tiles store it float-formatted
 * ("94102.0"), which reads as a bug. The country is kept, where the phones drop
 * the user's own, because web has no home-country notion anywhere else either
 * (see the search-row locality in MapView, which also keeps it) and inventing
 * one here would make the panel disagree with the list right above it.
 *
 * Pass `withPoiName` where the panel does not render the POI name in its own
 * row: a member marker (the name row is suppressed once `memberName` is set)
 * or a plain map tap that never passes `name` through. Without it those
 * surfaces lose the name entirely.
 */
export function placardAddress(
  r: GeocodingResult,
  opts: { withPoiName?: boolean } = {},
): string | null {
  const nonBlank = (s: string | undefined | null): string | null => {
    const t = s?.trim();
    return t ? t : null;
  };

  const isPoi = r.resultType === 'poi';
  // POI rows keep their street in `address`; on an address row `text` is the
  // street (plus, from a geocoder that bakes it in, the locality the dedupe
  // below eats).
  const street = nonBlank(isPoi ? r.address : r.text);
  const head = [opts.withPoiName && isPoi ? nonBlank(r.name) : null, street].filter(
    (s): s is string => s !== null,
  );

  // By segment, because a substring test drops "CA" from a street named "Canal
  // Street". The tile geocoder's `text.contains(state)` guard on the Rust side
  // has that bug.
  const carried = new Set(
    head.flatMap((s) => s.split(',')).map((s) => s.trim().toLowerCase()),
  );
  const locality = [nonBlank(r.city), nonBlank(r.state), nonBlank(r.country)]
    .filter((s): s is string => s !== null)
    .filter((s) => !carried.has(s.toLowerCase()));

  const line = [...head, ...locality].join(', ');
  if (line) return line;

  // Fall back to the raw field rather than to nothing, so a row from a tile too
  // old to carry structured columns is never rendered worse than before. Held
  // back from a POI when the caller shows the name separately: `text` on a POI
  // row leads with that name, and the name row already has it.
  return opts.withPoiName || !isPoi ? nonBlank(r.text) : null;
}
