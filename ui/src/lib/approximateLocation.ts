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
 * A member who shares an approximate location ("Bubble"), as the map shows
 * them.
 *
 * Their phone snaps each position to a fixed grid whose cell is their radius
 * r before sealing it, so the point that arrives is a cell's centre and the
 * person is within 0.71 × r of it. The server says which members do this, in
 * plain text beside each /locations/latest row: `sharing_mode: "approximate"`
 * and `approximate_radius_miles`, which is r ±20 %, rounded, drawn afresh for
 * every response (track-backend routes/locations.rs: "Under "approximate" the
 * client MUST blur the coordinates before display").
 *
 * So the map draws an area there, not a pin:
 * - centred on the point that arrived. It is not snapped again here: the
 *   radius on the wire changes with every response, and a re-snap would make
 *   the area jump;
 * - 1.25 × the radius, which covers r even when the wire said −20 %, and r
 *   covers 0.71 × r. A row with no radius is the senders' default, 1 mile;
 * - the largest radius seen while the member stays approximate, so the area
 *   does not change size on every refresh. A row that says anything else
 *   forgets it.
 *
 * Only the row's `sharing_mode` decides. Anything but "approximate" (exact, a
 * pause that has lapsed, or an older server with no field) is drawn as a pin.
 *
 * One guard on the point itself: right after a member switches to
 * approximate, the server labels their last stored fix "approximate", and
 * that may be the precise one their phone sent while it was still exact
 * (likewise on a page opened after the switch). An area centred on it would
 * give the point away. So a point labelled approximate is drawn as it came
 * only if it lies on a sender's grid; otherwise it is snapped here once, with
 * the senders' own formula and the radius on the row, and that snapped point
 * is kept for that fix, so it doesn't move when the next response's radius
 * differs.
 */

/** 1.25 × the radius: covers r even at −20 %, and r covers the 0.71 × r the person can be from the point. */
export const AREA_FACTOR = 1.25;
/** The senders' default radius, for an "approximate" row that carries none. */
export const DEFAULT_RADIUS_MILES = 1;
/** The server's own bounds for the radius it sends (`calculate_privacy_radius`: 1 to `MAX_APPROXIMATE_RADIUS`). */
export const MIN_RADIUS_MILES = 1;
export const MAX_RADIUS_MILES = 25;
export const METERS_PER_MILE = 1609.344;

const EARTH_RADIUS_M = 6_371_000;
/** Metres in a degree of latitude, as both senders count it. */
const METERS_PER_DEG_LAT = 111_320;
/** How close to a grid line, in cells, a sent latitude lands after the payload's degrees × 1e7 packing (≤ 3.5e-6 at 1 mile). */
const ON_GRID_TOLERANCE = 1e-5;

/** How a row asks for its position to be shown. */
export type RowSharing =
  /** As sent: "exact", a lapsed "paused", or no field at all (an older server). */
  | { approximate: false }
  /** "approximate": this response's radius in miles, null when the row had none. */
  | { approximate: true; radiusMiles: number | null };

export const AS_SENT: RowSharing = { approximate: false };

/** The two plain-text fields of a /locations row, as the server spells them. */
export interface RowSharingFields {
  sharing_mode?: unknown;
  approximate_radius_miles?: unknown;
}

/** Read the row's two fields. A radius that is no positive number is read as none. */
export function rowSharing(row: RowSharingFields): RowSharing {
  if (row.sharing_mode !== 'approximate') return AS_SENT;
  const r = row.approximate_radius_miles;
  return {
    approximate: true,
    radiusMiles: typeof r === 'number' && Number.isFinite(r) && r > 0 ? r : null,
  };
}

/** The radius, in metres, of the area drawn for a member whose largest radius seen is `radiusMiles`. */
export function areaRadiusMeters(radiusMiles: number): number {
  const miles = Math.min(MAX_RADIUS_MILES, Math.max(MIN_RADIUS_MILES, radiusMiles));
  return AREA_FACTOR * miles * METERS_PER_MILE;
}

/**
 * Whether a latitude lies on a sender's grid for some whole-mile radius, 1 to
 * 25: a phone snapped it. Latitude only, because the longitude cell depends on
 * the sender's true latitude. Every radius is tried, not just the ones near
 * the radius on the row: the server rounds the radius it varies, so a 3-mile
 * member can be reported as 2. A precise point passes by chance about 25 ×
 * 2e-5 = 5e-4 of the time.
 */
export function onSendersGrid(lat: number): boolean {
  if (!Number.isFinite(lat)) return false;
  for (let miles = MIN_RADIUS_MILES; miles <= MAX_RADIUS_MILES; miles++) {
    const cells = lat / ((miles * METERS_PER_MILE) / METERS_PER_DEG_LAT);
    if (Math.abs(cells - Math.round(cells)) < ON_GRID_TOLERANCE) return true;
  }
  return false;
}

/**
 * The senders' snap: the nearest point of the grid whose cell is the radius,
 * exactly as the phones do it (track-android LocationRepository.coarsenLocation,
 * track-ios LocationCoarsener). The radius is taken in whole miles, 1 to 25, so
 * the result is on a grid `onSendersGrid` knows.
 */
export function snapToSendersGrid(lat: number, lng: number, radiusMiles: number): { lat: number; lng: number } {
  const miles = Math.min(MAX_RADIUS_MILES, Math.max(MIN_RADIUS_MILES, Math.round(radiusMiles)));
  const radiusMeters = miles * METERS_PER_MILE;
  const cellLatDeg = radiusMeters / METERS_PER_DEG_LAT;
  const snappedLat = Math.round(lat / cellLatDeg) * cellLatDeg;
  const metersPerDegLng = METERS_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
  if (Math.abs(metersPerDegLng) < 1) return { lat: snappedLat, lng };
  const cellLngDeg = radiusMeters / metersPerDegLng;
  return { lat: snappedLat, lng: Math.round(lng / cellLngDeg) * cellLngDeg };
}

/** A point the map is about to show, and the fix it came from. */
export interface ShownFix {
  lat: number;
  lng: number;
  /** The fix's own time: what a snap made here is kept under. */
  timestampMs: number;
}

export interface ApproximateAreas {
  /**
   * Take one row's word for the member it names, under `key` (circle and
   * member: the same person can be approximate in one circle and exact in
   * another). Returns the radius, in metres, of the area to draw, or null for
   * a pin.
   */
  areaFor(key: string, sharing: RowSharing): number | null;
  /**
   * The point to show for `fix` under that row's word: as it came, unless it
   * is labelled approximate and lies on no sender's grid, when it is snapped
   * once and that snapped point is kept for the fix.
   */
  pointFor(key: string, fix: ShownFix, sharing: RowSharing): { lat: number; lng: number };
  /** Forget everyone (a sign-out). */
  clear(): void;
}

/**
 * Per member while they stay approximate: the largest radius seen, and the
 * point snapped here for their latest off-grid fix.
 */
export function createApproximateAreas(): ApproximateAreas {
  const largest = new Map<string, number>();
  const snapped = new Map<string, ShownFix>();
  return {
    areaFor(key, sharing) {
      if (!sharing.approximate) {
        largest.delete(key);
        return null;
      }
      const seen = sharing.radiusMiles ?? DEFAULT_RADIUS_MILES;
      const kept = Math.max(largest.get(key) ?? 0, seen);
      largest.set(key, kept);
      return areaRadiusMeters(kept);
    },
    pointFor(key, fix, sharing) {
      if (!sharing.approximate) {
        snapped.delete(key);
        return { lat: fix.lat, lng: fix.lng };
      }
      const held = snapped.get(key);
      if (held && held.timestampMs === fix.timestampMs) return { lat: held.lat, lng: held.lng };
      if (onSendersGrid(fix.lat)) {
        snapped.delete(key);
        return { lat: fix.lat, lng: fix.lng };
      }
      const point = snapToSendersGrid(fix.lat, fix.lng, sharing.radiusMiles ?? DEFAULT_RADIUS_MILES);
      snapped.set(key, { ...point, timestampMs: fix.timestampMs });
      return point;
    },
    clear() {
      largest.clear();
      snapped.clear();
    },
  };
}

/** What the map holds for a member, as far as this module is concerned. */
export interface PositionedMember {
  id: string;
  lat?: number;
  lng?: number;
  /** Set by the location refreshes from the member's latest row: the area's radius, or null for a pin. */
  areaRadiusMeters?: number | null;
}

/**
 * The radius of the area drawn instead of this member's pin, or null when they
 * get a pin (or have no position). Never for your own entry: it is your own
 * reading, not a circle row.
 */
export function approximateAreaOf(m: PositionedMember, isMe: boolean): number | null {
  if (isMe) return null;
  if (m.lat === undefined || m.lng === undefined || !Number.isFinite(m.lat) || !Number.isFinite(m.lng)) return null;
  const r = m.areaRadiusMeters;
  return typeof r === 'number' && Number.isFinite(r) && r > 0 ? r : null;
}

/**
 * The area's south-west and north-east corners, [lng, lat] each, for fitting
 * the map to it. Latitudes stop at the poles (the map refuses any beyond);
 * longitudes run past ±180 where the area crosses that meridian, which the
 * map's bounds take as they are.
 */
export function areaBounds(lat: number, lng: number, radiusMeters: number): [[number, number], [number, number]] {
  const d = radiusMeters / EARTH_RADIUS_M;
  const dLat = (d * 180) / Math.PI;
  const south = Math.max(-90, lat - dLat);
  const north = Math.min(90, lat + dLat);
  // The widest the circle gets east-west, from the same great-circle geometry
  // the map draws it with; one around a pole spans every longitude.
  const s = Math.sin(d) / Math.cos((lat * Math.PI) / 180);
  if (!(s < 1)) return [[-180, south], [180, north]];
  const dLng = (Math.asin(s) * 180) / Math.PI;
  return [[lng - dLng, south], [lng + dLng, north]];
}

/**
 * The points "center on all members" fits for this member: their pin, or the
 * corners of their area, so the whole area is on the screen.
 */
export function fitPointsOf(m: PositionedMember, isMe: boolean): [number, number][] {
  if (m.lat === undefined || m.lng === undefined || !Number.isFinite(m.lat) || !Number.isFinite(m.lng)) return [];
  const area = approximateAreaOf(m, isMe);
  if (area === null) return [[m.lng, m.lat]];
  const [sw, ne] = areaBounds(m.lat, m.lng, area);
  return [sw, ne];
}
