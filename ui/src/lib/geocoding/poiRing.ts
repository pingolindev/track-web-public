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

import { decodeBounds, encode } from './geohash';

/**
 * The cells around the area search's 3×3 whose enriched POI tiles it also
 * reads.
 *
 * In a dense metro the manifest splits cells to precision 5 (~4×5 km), so the
 * tile under the map's centre and its eight neighbours span only ~12×15 km, and
 * a landmark's own OpenStreetMap row often lies just outside: from Market
 * Street, Golden Gate Park's is in pois/9q8yu, 4.9 km away. Only the POI tiles
 * are added: they are small (measured beyond the 3×3, within 10 km: SF 0.87 MB
 * for 14 tiles, NYC 6.9 MB, London 14 MB), where the address tiles of the same
 * cells are tens of MB. Where cells are not split (~20×30 km), the 3×3 already
 * reaches past 10 km and this adds nothing.
 *
 * Each grid cell is resolved through the manifest's variable precision, like
 * the neighbours; the nearest come first, and at most `max` are returned: the
 * geocoding worker holds 30 tiles in all, and the 3×3 with its POI tiles is 18.
 */
export interface PoiRingOptions {
  /** The manifest's tile covering a point, at whatever precision it is held there. */
  resolve: (lat: number, lng: number) => string | null;
  /** The tiles the search loads whole already: the centre and its neighbours. */
  exclude: Set<string>;
  /** Whether the manifest has an enriched POI tile for the tile. */
  hasPois: (tileId: string) => boolean;
  radiusKm: number;
  max: number;
}

function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function poiRingTileIds(point: { lat: number; lng: number }, centre: string, opts: PoiRingOptions): string[] {
  const c = decodeBounds(centre);
  const dLat = c.maxLat - c.minLat;
  const dLng = c.maxLng - c.minLng;
  const rows = Math.ceil(opts.radiusKm / (dLat * 111)) + 1;
  const cols = Math.ceil(opts.radiusKm / (dLng * 111 * Math.max(0.1, Math.cos((point.lat * Math.PI) / 180)))) + 1;
  const midLat = (c.minLat + c.maxLat) / 2;
  const midLng = (c.minLng + c.maxLng) / 2;
  const near = new Map<string, number>();
  for (let i = -rows; i <= rows; i++) {
    for (let j = -cols; j <= cols; j++) {
      const lat = midLat + i * dLat;
      const lng = midLng + j * dLng;
      if (lat <= -90 || lat >= 90) continue;
      const cell = decodeBounds(encode(lat, ((lng + 540) % 360) - 180, centre.length));
      // How far the cell's nearest point is from the map's centre.
      const nearest = {
        lat: Math.min(Math.max(point.lat, cell.minLat), cell.maxLat),
        lng: Math.min(Math.max(point.lng, cell.minLng), cell.maxLng),
      };
      const km = haversineKm(point, nearest);
      if (km > opts.radiusKm) continue;
      const id = opts.resolve((cell.minLat + cell.maxLat) / 2, (cell.minLng + cell.maxLng) / 2);
      if (!id || opts.exclude.has(id) || !opts.hasPois(id)) continue;
      near.set(id, Math.min(near.get(id) ?? Infinity, km));
    }
  }
  return [...near.entries()].sort((a, b) => a[1] - b[1]).slice(0, opts.max).map(([id]) => id);
}
