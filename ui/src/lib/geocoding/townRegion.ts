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
 * A town's region as people read it. The city index carries GeoNames
 * admin1 codes, and outside a few countries they are only digits: "04" for
 * Hamburg, "16" for Berlin, "14" for Berlín, El Salvador. Such a code
 * means nothing to anyone, so it is left out; a lettered one ("NH", "CA")
 * stays.
 */
export const readableRegion = (admin1?: string | null): string | undefined =>
  admin1 && !/^\d+$/.test(admin1.trim()) ? admin1 : undefined;

/** What a town and its region are called, for telling them apart. */
const spelling = (name: string): string => name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

/**
 * A town's region as people read it: its name ("England", "Leinster", "Bavaria"), but a US state's
 * two letters ("TX"), as everyone writes them. Nothing where the region is called what the town is
 * (Berlin, Hamburg, Vienna). The code where the list names no region (older lists), unless it is
 * only digits. Android's regionLabel and iOS's AddressFormat.regionLabel.
 */
export function regionLabel(town: {
  name: string;
  admin1?: string | null;
  admin1Name?: string | null;
  countryCode?: string | null;
}): string | undefined {
  const name = town.admin1Name?.trim();
  const region = !name || town.countryCode?.trim().toUpperCase() === 'US' ? readableRegion(town.admin1)?.trim() : name;
  return region && spelling(region) !== spelling(town.name) ? region : undefined;
}

/** The person's own country, from the browser's language ("en-US" is US), or null. */
export function homeCountry(): string | null {
  if (typeof navigator === 'undefined') return null;
  const parts = (navigator.language || '').split('-');
  const region = parts[parts.length - 1];
  return parts.length >= 2 && /^[A-Za-z]{2}$/.test(region) ? region.toUpperCase() : null;
}

/** The language the page is shown in, for the names of countries. */
function pageLanguage(): string {
  const page = typeof document === 'undefined' ? '' : document.documentElement.lang;
  return page || (typeof navigator === 'undefined' ? '' : navigator.language) || 'en';
}

/**
 * A town's country as people read it: nothing for their own, else its name in their language. A
 * code reads as a US state ("AL" for Albania is Alabama, "DE" for Germany Delaware, "IN" for India
 * Indiana), so Hot is "Hot, Albania". The code itself where the browser has no name for it.
 */
export function readableCountry(
  code: string | null | undefined,
  home: string | null = homeCountry(),
  language: string = pageLanguage(),
): string | undefined {
  const cc = code?.trim().toUpperCase();
  if (!cc) return undefined;
  if (home && cc === home.toUpperCase()) return undefined;
  try {
    return new Intl.DisplayNames([language], { type: 'region' }).of(cc) || cc;
  } catch {
    return cc;
  }
}

/**
 * "Austin, TX", "Hot, Albania", "London, England, United Kingdom": a town with its region as people
 * read it and, abroad, its country. A country named as the town is said once ("Singapore").
 */
export function townLabel(
  town: { name: string; admin1?: string | null; admin1Name?: string | null; countryCode?: string | null },
  home: string | null = homeCountry(),
  language: string = pageLanguage(),
): string {
  const region = regionLabel(town);
  const country = readableCountry(town.countryCode, home, language);
  const same = (a?: string) => a !== undefined && a.toLowerCase() === town.name.trim().toLowerCase();
  return [town.name, region, same(country) ? undefined : country].filter(Boolean).join(', ');
}
