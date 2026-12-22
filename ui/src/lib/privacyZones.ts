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
 * Privacy zones: while a phone is in one of the account's zones, every circle
 * sees the zone's center instead of where the phone is. The phones apply that;
 * the web manages the list (components/PrivacyZonesModal) and applies the same
 * choice to a check-in position it is given (stores/checkIns).
 *
 * The list is one JSON plaintext per account, sealed with the personal key
 * (stores/privacyZones). Its shape and limits are the phones' (track-android
 * domain/privacyzones/PrivacyZones.kt, track-ios App/Services/PrivacyZones.swift),
 * and the rule is the same on all three: zone-rule-vectors.json beside this file
 * holds its answers (privacyZones.test.ts).
 */

export interface PrivacyZone {
  /** A lowercase UUID. */
  id: string;
  /** At most MAX_NAME characters (UTF-16 units, as Android counts); may be empty. Only the account's own devices read it. */
  name: string;
  lat: number;
  lng: number;
  /** MIN_RADIUS_M to MAX_RADIUS_M, a whole number of metres. */
  radiusM: number;
}

/** The synced list: its revision is the server's, carried inside so an older list can't pass for a newer one. */
export interface PrivacyZoneList {
  revision: number;
  zones: PrivacyZone[];
}

export const ZONES_FORMAT = 1;
export const EARTH_RADIUS_M = 6371008.8;
export const MIN_RADIUS_M = 200;
export const MAX_RADIUS_M = 5000;
export const DEFAULT_RADIUS_M = 500;
export const RADIUS_STEP_M = 50;
export const MAX_ZONES = 20;
export const MAX_NAME = 60;

const RADIANS = Math.PI / 180;

/** Haversine on a sphere of EARTH_RADIUS_M, as both phones compute it. */
export function distanceM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const p1 = lat1 * RADIANS;
  const p2 = lat2 * RADIANS;
  const dp = (lat2 - lat1) * RADIANS;
  const dl = (lng2 - lng1) * RADIANS;
  const sdp = Math.sin(dp / 2);
  const sdl = Math.sin(dl / 2);
  const a = sdp * sdp + Math.cos(p1) * Math.cos(p2) * sdl * sdl;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** How far past its edge a phone's live stream stays locked to a zone. */
export function marginM(radiusM: number): number {
  return Math.max(50, 0.1 * radiusM);
}

/** The zone a point is in: the smallest, a tie to the lowest id; null outside every zone. */
export function chooseZone(zones: readonly PrivacyZone[], lat: number, lng: number): PrivacyZone | null {
  let best: PrivacyZone | null = null;
  for (const zone of zones) {
    if (distanceM(lat, lng, zone.lat, zone.lng) > zone.radiusM) continue;
    if (best === null || zone.radiusM < best.radiusM || (zone.radiusM === best.radiusM && zone.id < best.id)) best = zone;
  }
  return best;
}

/**
 * A live stream's zone for a point, given the one it was locked to before: that
 * one while the point is within its margin, even inside another zone, else
 * chooseZone from scratch. The web keeps no stream; this is here so the vectors
 * check the whole rule.
 */
export function lockZone(zones: readonly PrivacyZone[], lat: number, lng: number, lockedId: string | null): PrivacyZone | null {
  if (lockedId !== null) {
    const current = zones.find((zone) => zone.id === lockedId);
    if (current && distanceM(lat, lng, current.lat, current.lng) <= current.radiusM + marginM(current.radiusM)) return current;
  }
  return chooseZone(zones, lat, lng);
}

/** A locked point's accuracy: never finer than the zone. */
export function lockedAccuracyM(zone: PrivacyZone, accuracyM: number | null | undefined): number {
  return Math.max(zone.radiusM, Math.max(accuracyM ?? 0, 0));
}

const UUID_LOWER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isValidZone(zone: PrivacyZone): boolean {
  return (
    UUID_LOWER.test(zone.id) &&
    typeof zone.name === 'string' &&
    zone.name.length <= MAX_NAME &&
    Number.isFinite(zone.lat) && zone.lat >= -90 && zone.lat <= 90 &&
    Number.isFinite(zone.lng) && zone.lng >= -180 && zone.lng <= 180 &&
    Number.isInteger(zone.radiusM) && zone.radiusM >= MIN_RADIUS_M && zone.radiusM <= MAX_RADIUS_M
  );
}

/** Whether a whole list may be sealed: at most MAX_ZONES, each valid, no id twice. */
export function isValidZoneList(zones: readonly PrivacyZone[]): boolean {
  return zones.length <= MAX_ZONES && zones.every(isValidZone) && new Set(zones.map((zone) => zone.id)).size === zones.length;
}

/** The plaintext that is sealed (format 1), keys in the phones' order. */
export function encodeZoneList(list: PrivacyZoneList): string {
  return JSON.stringify({
    format: ZONES_FORMAT,
    revision: list.revision,
    zones: list.zones.map((zone) => ({ id: zone.id, name: zone.name, lat: zone.lat, lng: zone.lng, radius_m: zone.radiusM })),
  });
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A sealed list's plaintext, read. Anything this version can't read in full
 * (another format, a revision below 1, a zone out of range, an id twice, more
 * than MAX_ZONES) is null: unreadable, never an empty list.
 */
export function decodeZoneList(json: string): PrivacyZoneList | null {
  let root: unknown;
  try {
    root = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isObject(root) || root.format !== ZONES_FORMAT) return null;
  const revision = root.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return null;
  if (!Array.isArray(root.zones) || root.zones.length > MAX_ZONES) return null;
  const zones: PrivacyZone[] = [];
  for (const raw of root.zones) {
    if (!isObject(raw)) return null;
    const name = raw.name === undefined || raw.name === null ? '' : raw.name;
    if (typeof raw.id !== 'string' || typeof name !== 'string') return null;
    if (typeof raw.lat !== 'number' || typeof raw.lng !== 'number' || typeof raw.radius_m !== 'number') return null;
    zones.push({ id: raw.id, name, lat: raw.lat, lng: raw.lng, radiusM: raw.radius_m });
  }
  return isValidZoneList(zones) ? { revision, zones } : null;
}

/** The list with this zone in it: in its place when its id is there, else at the end. */
export function upsertZone(zones: readonly PrivacyZone[], zone: PrivacyZone): PrivacyZone[] {
  return zones.some((z) => z.id === zone.id) ? zones.map((z) => (z.id === zone.id ? zone : z)) : [...zones, zone];
}

/** The list without the zone of this id. */
export function deleteZone(zones: readonly PrivacyZone[], id: string): PrivacyZone[] {
  return zones.filter((zone) => zone.id !== id);
}

/** A new zone's id: a random UUID, lowercase. */
export function newZoneId(): string {
  return crypto.randomUUID().toLowerCase();
}

/** A coordinate as a zone keeps it: 7 decimals (about a centimetre), as the location codec rounds. */
export function zoneCoordinate(value: number): number {
  return Math.round(value * 1e7) / 1e7;
}

/** A size from the slider, kept on the step and in range. */
export function zoneRadius(value: number): number {
  const stepped = Math.round(value / RADIUS_STEP_M) * RADIUS_STEP_M;
  return Math.min(MAX_RADIUS_M, Math.max(MIN_RADIUS_M, Number.isFinite(stepped) ? stepped : DEFAULT_RADIUS_M));
}

/**
 * A ring of points around a center, for drawing a zone on a map: [lng, lat]
 * pairs, the first repeated at the end so it closes. Longitudes are not wrapped,
 * so a ring across the 180th meridian stays one shape.
 */
export function zoneRing(lat: number, lng: number, radiusM: number, points = 64): [number, number][] {
  const ring: [number, number][] = [];
  const p1 = lat * RADIANS;
  const l1 = lng * RADIANS;
  const d = radiusM / EARTH_RADIUS_M;
  for (let i = 0; i <= points; i++) {
    const bearing = ((i % points) / points) * 2 * Math.PI;
    const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(bearing));
    const l2 = l1 + Math.atan2(Math.sin(bearing) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    ring.push([l2 / RADIANS, p2 / RADIANS]);
  }
  return ring;
}

/** A zone's size as the screens show it: metres below a kilometre, else kilometres to the 50 m step ("1.25 km"). */
export function zoneSizeText(radiusM: number): string {
  if (radiusM < 1000) return `${Math.round(radiusM)} m`;
  return `${(radiusM / 1000).toFixed(2).replace(/\.?0+$/, '')} km`;
}

/** A longitude brought into -180..180, as a map gives one past the 180th meridian. */
export function wrapLongitude(lng: number): number {
  if (lng >= -180 && lng <= 180) return lng;
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

/** Metres per pixel at zoom 0 on the equator: MapLibre's zoom counts 512-pixel tiles. */
const METRES_PER_PIXEL_Z0 = (2 * Math.PI * 6378137) / 512;

/** A zone's radius in screen pixels on a map at this zoom. */
export function zonePixelRadius(lat: number, radiusM: number, zoom: number): number {
  return radiusM / ((METRES_PER_PIXEL_Z0 * Math.cos(lat * RADIANS)) / 2 ** zoom);
}

/** The zoom at which a zone's circle is 60% of a map view this many pixels across (its shorter side). */
export function zoneZoom(lat: number, radiusM: number, viewPx: number): number {
  const zoom = Math.log2((METRES_PER_PIXEL_Z0 * Math.cos(lat * RADIANS) * 0.3 * viewPx) / radiusM);
  return Math.min(18, Math.max(3, zoom));
}
