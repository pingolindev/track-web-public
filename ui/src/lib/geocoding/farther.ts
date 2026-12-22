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

/**
 * Farther away: where a place search looks when nothing near the map has it. The place files of the
 * tiles in rings 2 and 3 around the map's centre, each ring nearest first, resolved through the
 * manifest's variable precision; ring 2 first, ring 3 only when ring 2 found nothing. The SDK's
 * farther.rs alike, and farther-vectors.json holds the answers both are tested against.
 */
import { decodeBounds, encode } from './geohash';

/** The rings this step reads; rings 0 and 1 are the area the search has read already. */
export const RINGS = [2, 3] as const;
/** What the step may download by itself on an unmetered connection, in all. */
export const FARTHER_BYTES = 8_000_000;
/** The largest part it takes on a metered connection, once the person asks. */
export const METERED_PART_BYTES = 2_000_000;

/** The manifest's tile at a point, at precision 4, else 5, else 3. */
function tileAt(lat: number, lng: number, hasTile: (id: string) => boolean): string | null {
  for (const p of [4, 5, 3]) {
    const cell = encode(lat, lng, p);
    if (hasTile(cell)) return cell;
  }
  return null;
}

function km(a: [number, number], b: [number, number]): number {
  const p = Math.PI / 180;
  const h = Math.sin(((b[0] - a[0]) * p) / 2) ** 2
    + Math.cos(a[0] * p) * Math.cos(b[0] * p) * Math.sin(((b[1] - a[1]) * p) / 2) ** 2;
  return 2 * 6371.0 * Math.asin(Math.sqrt(Math.min(1, h)));
}

/** Whole metres from `at` to the cell's nearest point, the cell taken on the side of the antimeridian nearer `at`. */
export function nearestMetres(at: [number, number], cell: string): number {
  const b = decodeBounds(cell);
  const lat = Math.min(Math.max(at[0], b.minLat), b.maxLat);
  let best: [number, number] = [Infinity, at[1]];
  for (const shift of [-360, 0, 360]) {
    const lng = Math.min(Math.max(at[1], b.minLng + shift), b.maxLng + shift);
    const d = Math.abs(lng - at[1]);
    if (d < best[0]) best = [d, lng];
  }
  return Math.floor(km(at, [lat, best[1]]) * 1000 + 0.5);
}

/** [ring 2, ring 3], each a list of tile ids with a place file, nearest first. */
export function fartherRings(
  at: [number, number],
  hasTile: (id: string) => boolean,
  hasPlaces: (id: string) => boolean,
): string[][] {
  const centre = tileAt(at[0], at[1], hasTile);
  if (!centre) return RINGS.map(() => []);
  const b = decodeBounds(centre);
  const dLat = b.maxLat - b.minLat;
  const dLng = b.maxLng - b.minLng;
  const midLat = (b.minLat + b.maxLat) / 2;
  const midLng = (b.minLng + b.maxLng) / 2;
  const seen = new Set<string>();
  const out: string[][] = [];
  for (let r = 0; r <= RINGS[RINGS.length - 1]; r++) {
    const ring: string[] = [];
    for (let i = -r; i <= r; i++) {
      for (let j = -r; j <= r; j++) {
        if (Math.max(Math.abs(i), Math.abs(j)) !== r) continue;
        const lat = midLat + i * dLat;
        if (lat <= -90 || lat >= 90) continue;
        const lng = ((midLng + j * dLng + 540) % 360) - 180;
        const tile = tileAt(lat, lng, hasTile);
        if (!tile || seen.has(tile)) continue;
        seen.add(tile);
        ring.push(tile);
      }
    }
    if ((RINGS as readonly number[]).includes(r)) {
      const near = new Map(ring.filter(hasPlaces).map((t) => [t, nearestMetres(at, t)]));
      out.push([...near.keys()].sort((x, y) => near.get(x)! - near.get(y)! || (x < y ? -1 : x > y ? 1 : 0)));
    }
  }
  return out;
}
