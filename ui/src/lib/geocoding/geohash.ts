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
 * Geohash encoding/decoding utilities for geo-tile based geocoding.
 *
 * Geohash is a hierarchical spatial index that encodes latitude/longitude
 * into a short string. Each character adds precision.
 *
 * Precision levels:
 * - 4: ~40km × 20km (used for standard tiles)
 * - 5: ~5km × 5km (used for dense urban areas)
 */

// Base32 alphabet used by geohash (excludes a, i, l, o to avoid confusion)
const GEOHASH_ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';
const DECODE_MAP: Record<string, number> = {};
for (let i = 0; i < GEOHASH_ALPHABET.length; i++) {
  DECODE_MAP[GEOHASH_ALPHABET[i]] = i;
}

// Neighbor lookup tables for geohash adjacency. A wrong letter here gives a
// neighbour far away and no error, so geohash.neighbors.test.ts checks every
// direction against geometry.
const NEIGHBORS: Record<string, Record<string, string>> = {
  n: { even: 'p0r21436x8zb9dcf5h7kjnmqesgutwvy', odd: 'bc01fg45238967deuvhjyznpkmstqrwx' },
  s: { even: '14365h7k9dcfesgujnmqp0r2twvyx8zb', odd: '238967debc01fg45kmstqrwxuvhjyznp' },
  e: { even: 'bc01fg45238967deuvhjyznpkmstqrwx', odd: 'p0r21436x8zb9dcf5h7kjnmqesgutwvy' },
  w: { even: '238967debc01fg45kmstqrwxuvhjyznp', odd: '14365h7k9dcfesgujnmqp0r2twvyx8zb' },
};

const BORDERS: Record<string, Record<string, string>> = {
  n: { even: 'prxz', odd: 'bcfguvyz' },
  s: { even: '028b', odd: '0145hjnp' },
  e: { even: 'bcfguvyz', odd: 'prxz' },
  w: { even: '0145hjnp', odd: '028b' },
};

export interface GeohashBounds {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export interface DecodedGeohash {
  lat: number;
  lng: number;
  bounds: GeohashBounds;
}

/**
 * Encode latitude/longitude to a geohash string.
 *
 * @param lat Latitude (-90 to 90)
 * @param lng Longitude (-180 to 180)
 * @param precision Number of characters (default 4)
 * @returns Geohash string
 */
export function encode(lat: number, lng: number, precision: number = 4): string {
  let latRange: [number, number] = [-90.0, 90.0];
  let lngRange: [number, number] = [-180.0, 180.0];
  const geohash: string[] = [];
  let bits = 0;
  let bitCount = 0;
  let even = true;

  while (geohash.length < precision) {
    if (even) {
      const mid = (lngRange[0] + lngRange[1]) / 2;
      if (lng >= mid) {
        bits = (bits << 1) | 1;
        lngRange = [mid, lngRange[1]];
      } else {
        bits = bits << 1;
        lngRange = [lngRange[0], mid];
      }
    } else {
      const mid = (latRange[0] + latRange[1]) / 2;
      if (lat >= mid) {
        bits = (bits << 1) | 1;
        latRange = [mid, latRange[1]];
      } else {
        bits = bits << 1;
        latRange = [latRange[0], mid];
      }
    }

    even = !even;
    bitCount++;

    if (bitCount === 5) {
      geohash.push(GEOHASH_ALPHABET[bits]);
      bits = 0;
      bitCount = 0;
    }
  }

  return geohash.join('');
}

/**
 * Decode a geohash string to center coordinates and bounding box.
 *
 * @param geohash Geohash string
 * @returns Decoded geohash with center lat/lng and bounds
 */
export function decode(geohash: string): DecodedGeohash {
  const bounds = decodeBounds(geohash);

  return {
    lat: (bounds.minLat + bounds.maxLat) / 2,
    lng: (bounds.minLng + bounds.maxLng) / 2,
    bounds,
  };
}

/**
 * Decode a geohash string to its bounding box.
 *
 * @param geohash Geohash string
 * @returns Bounding box coordinates
 */
export function decodeBounds(geohash: string): GeohashBounds {
  let latRange: [number, number] = [-90.0, 90.0];
  let lngRange: [number, number] = [-180.0, 180.0];
  let even = true;

  for (const char of geohash.toLowerCase()) {
    const bits = DECODE_MAP[char];
    if (bits === undefined) {
      throw new Error(`Invalid geohash character: ${char}`);
    }

    for (let i = 4; i >= 0; i--) {
      const bit = (bits >> i) & 1;
      if (even) {
        const mid = (lngRange[0] + lngRange[1]) / 2;
        lngRange = bit ? [mid, lngRange[1]] : [lngRange[0], mid];
      } else {
        const mid = (latRange[0] + latRange[1]) / 2;
        latRange = bit ? [mid, latRange[1]] : [latRange[0], mid];
      }
      even = !even;
    }
  }

  return {
    minLat: latRange[0],
    maxLat: latRange[1],
    minLng: lngRange[0],
    maxLng: lngRange[1],
  };
}

/**
 * Get the 8 neighboring geohashes (N, NE, E, SE, S, SW, W, NW).
 *
 * @param geohash Geohash string
 * @returns Array of 8 neighboring geohash strings
 */
export function neighbors(geohash: string): string[] {
  const hash = geohash.toLowerCase();
  return [
    neighbor(hash, 'n'),  // North
    neighbor(neighbor(hash, 'n'), 'e'),  // Northeast
    neighbor(hash, 'e'),  // East
    neighbor(neighbor(hash, 's'), 'e'),  // Southeast
    neighbor(hash, 's'),  // South
    neighbor(neighbor(hash, 's'), 'w'),  // Southwest
    neighbor(hash, 'w'),  // West
    neighbor(neighbor(hash, 'n'), 'w'),  // Northwest
  ];
}

/**
 * Get a single neighbor in a given direction.
 *
 * @param geohash Geohash string
 * @param direction Direction: 'n', 's', 'e', 'w'
 * @returns Neighboring geohash string
 */
export function neighbor(geohash: string, direction: 'n' | 's' | 'e' | 'w'): string {
  const hash = geohash.toLowerCase();
  if (hash.length === 0) {
    return '';
  }

  const lastChar = hash.slice(-1);
  const parent = hash.slice(0, -1);
  const type = hash.length % 2 === 0 ? 'even' : 'odd';

  // Check if we need to look at parent cell
  if (BORDERS[direction][type].includes(lastChar) && parent.length > 0) {
    const parentNeighbor = neighbor(parent, direction);
    return parentNeighbor + GEOHASH_ALPHABET[NEIGHBORS[direction][type].indexOf(lastChar)];
  }

  return parent + GEOHASH_ALPHABET[NEIGHBORS[direction][type].indexOf(lastChar)];
}

/**
 * Check if a point is within a geohash's bounding box.
 *
 * @param lat Latitude
 * @param lng Longitude
 * @param geohash Geohash string
 * @returns True if point is within the geohash bounds
 */
export function contains(lat: number, lng: number, geohash: string): boolean {
  const bounds = decodeBounds(geohash);
  return lat >= bounds.minLat && lat < bounds.maxLat && lng >= bounds.minLng && lng < bounds.maxLng;
}

/**
 * Get all geohashes that cover a bounding box at a given precision.
 *
 * @param bounds Bounding box to cover
 * @param precision Geohash precision
 * @returns Array of geohash strings that cover the bounds
 */
export function coverBounds(bounds: GeohashBounds, precision: number = 4): string[] {
  const geohashes = new Set<string>();

  // Get geohash for each corner
  const corners = [
    encode(bounds.minLat, bounds.minLng, precision),
    encode(bounds.minLat, bounds.maxLng, precision),
    encode(bounds.maxLat, bounds.minLng, precision),
    encode(bounds.maxLat, bounds.maxLng, precision),
  ];

  // Add corners
  corners.forEach((gh) => geohashes.add(gh));

  // If all corners have the same geohash, we're done
  if (geohashes.size === 1) {
    return Array.from(geohashes);
  }

  // Fill in the grid between corners
  // Get bounds of the corner geohashes to determine step size
  const ghBounds = decodeBounds(corners[0]);
  const latStep = ghBounds.maxLat - ghBounds.minLat;
  const lngStep = ghBounds.maxLng - ghBounds.minLng;

  // Sample points across the bounding box
  for (let lat = bounds.minLat; lat <= bounds.maxLat; lat += latStep * 0.5) {
    for (let lng = bounds.minLng; lng <= bounds.maxLng; lng += lngStep * 0.5) {
      geohashes.add(encode(lat, lng, precision));
    }
  }

  return Array.from(geohashes);
}

/**
 * Get the approximate dimensions of a geohash cell at a given precision.
 *
 * @param precision Geohash precision (1-12)
 * @returns Approximate width and height in kilometers
 */
export function getCellDimensions(precision: number): { widthKm: number; heightKm: number } {
  // Approximate dimensions at each precision level
  const dimensions: Record<number, { widthKm: number; heightKm: number }> = {
    1: { widthKm: 5000, heightKm: 5000 },
    2: { widthKm: 1250, heightKm: 625 },
    3: { widthKm: 156, heightKm: 156 },
    4: { widthKm: 39, heightKm: 19.5 },
    5: { widthKm: 4.9, heightKm: 4.9 },
    6: { widthKm: 1.2, heightKm: 0.61 },
    7: { widthKm: 0.15, heightKm: 0.15 },
    8: { widthKm: 0.038, heightKm: 0.019 },
  };

  return dimensions[precision] || dimensions[4];
}
