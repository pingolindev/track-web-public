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
 * Distance calculation utilities.
 *
 * All calculations are performed locally using the Haversine formula.
 */

/**
 * Calculate the Haversine distance between two points.
 * @returns Distance in meters
 */
export function haversineDistance(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const EARTH_RADIUS_M = 6_371_000;

  const lat1Rad = (lat1 * Math.PI) / 180;
  const lat2Rad = (lat2 * Math.PI) / 180;
  const deltaLat = ((lat2 - lat1) * Math.PI) / 180;
  const deltaLng = ((lng2 - lng1) * Math.PI) / 180;

  const a =
    Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2) +
    Math.cos(lat1Rad) *
      Math.cos(lat2Rad) *
      Math.sin(deltaLng / 2) *
      Math.sin(deltaLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return EARTH_RADIUS_M * c;
}

/**
 * Location point interface
 */
export interface LocationPoint {
  lat: number;
  lng: number;
  timestamp?: string | number | Date;
}

/**
 * Calculate total distance traveled from an array of location points.
 * Points should be in chronological order.
 * @returns Distance in meters
 */
export function calculateTotalDistance(locations: LocationPoint[]): number {
  if (locations.length < 2) return 0;

  let totalDistance = 0;

  for (let i = 1; i < locations.length; i++) {
    const prev = locations[i - 1];
    const curr = locations[i];
    totalDistance += haversineDistance(prev.lat, prev.lng, curr.lat, curr.lng);
  }

  return totalDistance;
}

/**
 * Calculate distance traveled within a time window.
 * @param locations Array of location points with timestamps
 * @param startTime Start of time window
 * @param endTime End of time window (defaults to now)
 * @returns Distance in meters
 */
export function calculateDistanceInWindow(
  locations: LocationPoint[],
  startTime: Date,
  endTime: Date = new Date()
): number {
  const filteredLocations = locations.filter((loc) => {
    if (!loc.timestamp) return false;
    const timestamp =
      loc.timestamp instanceof Date
        ? loc.timestamp
        : new Date(loc.timestamp);
    return timestamp >= startTime && timestamp <= endTime;
  });

  return calculateTotalDistance(filteredLocations);
}

/**
 * Format distance for display.
 * @param meters Distance in meters
 * @param useImperial Use miles/feet instead of km/m
 * @returns Formatted distance string
 */
export function formatDistance(
  meters: number,
  useImperial = false
): string {
  if (useImperial) {
    const feet = meters * 3.28084;
    const miles = meters / 1609.344;

    if (miles >= 0.1) {
      return `${miles.toFixed(1)} mi`;
    }
    return `${Math.round(feet)} ft`;
  }

  if (meters >= 1000) {
    return `${(meters / 1000).toFixed(1)} km`;
  }
  return `${Math.round(meters)} m`;
}

/**
 * Get the start of the current day in local time.
 */
export function getStartOfDay(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
}

/**
 * Get the start of a specific number of hours ago.
 */
export function getHoursAgo(hours: number): Date {
  const now = new Date();
  return new Date(now.getTime() - hours * 60 * 60 * 1000);
}

/**
 * Calculate distance from current location to a point.
 * @param currentLat Current latitude
 * @param currentLng Current longitude
 * @param targetLat Target latitude
 * @param targetLng Target longitude
 * @returns Distance in meters
 */
export function distanceTo(
  currentLat: number,
  currentLng: number,
  targetLat: number,
  targetLng: number
): number {
  return haversineDistance(currentLat, currentLng, targetLat, targetLng);
}
