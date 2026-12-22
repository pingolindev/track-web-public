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
 * Place names as the search compares them. Shared by the worker, which groups a
 * search's OpenStreetMap rows by name, and the ranking in smartSearch.
 */

/** A name as typed or stored, for "named exactly": case, accents, apostrophes, punctuation and spacing aside. */
export function sameName(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['\u2019`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** How far apart two OpenStreetMap places of one name may be and still be one place. */
export const ONE_PLACE_KM = 1;

function km(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(toRad(b.lat - a.lat) / 2) ** 2
    + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(toRad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * The names (as sameName gives them) whose OpenStreetMap places, of those
 * seen, lie more than ONE_PLACE_KM apart: a chain's stores, not one place, so
 * an exact name gets no lift over a nearer store: "Safeway" typed over Market
 * Street must not put a store 2.2 km away above the one 1 km away. Copies of
 * one landmark (Pier 39's five points within 200 m) stay one place.
 */
export function namesSeenFarApart(points: Map<string, Array<{ lat: number; lng: number }>>): Set<string> {
  const spread = new Set<string>();
  for (const [name, pts] of points) {
    search: for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        if (km(pts[i], pts[j]) > ONE_PLACE_KM) {
          spread.add(name);
          break search;
        }
      }
    }
  }
  return spread;
}
