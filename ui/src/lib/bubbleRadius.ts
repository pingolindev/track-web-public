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
 * The radius a member's approximate location ("Bubble mode") is blurred to, as
 * the privacy settings show it. The server keeps whole miles, 1 to 25
 * (track-backend routes/privacy.rs, `approximate_radius_miles`), so the setting
 * offers exactly those values and labels each in the reader's unit: miles where
 * road distances are in miles, kilometres everywhere else (Canada included).
 */

import { browserRegion } from './browserRegion';

export const BUBBLE_MIN_MILES = 1;
export const BUBBLE_MAX_MILES = 25;
const KM_PER_MILE = 1.609344;

/** Where distances are in miles: Track Android's MILE_COUNTRIES (util/SessionManager.kt). */
const MILE_COUNTRIES = new Set(['US', 'GB', 'LR', 'MM']);

/**
 * Miles in those countries, else kilometres, by the browser's region
 * (lib/browserRegion), as Track Android picks its default distance unit from
 * the device's (Track web has no units setting). A browser that names no
 * region gets kilometres, as Android does for a locale with no country.
 * Unlike a fix's accuracy (lib/attentionWhere, metres in the UK), this is a
 * road-scale distance, and the UK gives those in miles.
 */
export function roadDistancesInMiles(region: string | null = browserRegion()): boolean {
  return region !== null && MILE_COUNTRIES.has(region.toUpperCase());
}

/**
 * A stored radius (whole miles) in the reader's unit and language, rounded as
 * Track Android's formatMileRadius does (ui/places/AddressFormat.kt): "5 mi";
 * or kilometres with one decimal below 10 km and whole above ("1.6 km",
 * "8.0 km", "13 km"), so 1 mile is never "2 km".
 */
export function bubbleRadiusLabel(miles: number, inMiles: boolean, language?: string): string {
  const km = miles * KM_PER_MILE;
  const [value, decimals] = inMiles ? [miles, 0] : km < 10 ? [km, 1] : [Math.round(km), 0];
  return new Intl.NumberFormat(language, {
    style: 'unit',
    unit: inMiles ? 'mile' : 'kilometer',
    unitDisplay: 'short',
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(value);
}

/** Every radius the server takes, each labelled in the reader's unit; the value saved is always whole miles. */
export function bubbleRadiusChoices(inMiles: boolean, language?: string): { miles: number; label: string }[] {
  return Array.from({ length: BUBBLE_MAX_MILES - BUBBLE_MIN_MILES + 1 }, (_, i) => {
    const miles = BUBBLE_MIN_MILES + i;
    return { miles, label: bubbleRadiusLabel(miles, inMiles, language) };
  });
}
