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
 * The browser's region: the region subtag of the first navigator.languages
 * entry that has one ("fr-CA" gives CA, "es-419" gives 419), in upper case, or
 * null when none has one. The browser's own setting, never a location or an
 * address: nothing is sent or stored. One rule for every choice that follows
 * the reader's country on Track web (the report screen's helpline, the bubble
 * radius's unit), and the one Note web reads the shared helpline table with
 * (helplines.json `webRegions`).
 */
export function browserRegion(
  languages: readonly string[] = typeof navigator === 'undefined' ? [] : navigator.languages ?? [navigator.language],
): string | null {
  for (const tag of languages) {
    try {
      const region = new Intl.Locale(tag).region;
      if (region) return region.toUpperCase();
    } catch {
      // A tag Intl refuses names no region.
    }
  }
  return null;
}
