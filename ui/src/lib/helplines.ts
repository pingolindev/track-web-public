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

import table from './helplines.json';

/**
 * The child helpline the report screen names, by region. helplines.json is
 * the table Note web, Track web and the Track apps share, the same bytes in
 * each repo (its test pins the SHA-256). The region is the browser's
 * (lib/browserRegion); a listed region shows its first variant for the page's
 * language, else its variant without languages; any other region, or none,
 * shows the neutral default. The words are each language's
 * reports.helpline_<line>; the table only fills them.
 */

/** A value shown as it is (a service's name, a keyword), or a link that shows `shown`. */
export type HelplineValue = string | { shown: string; tel?: string; sms?: string; body?: string; web?: string };
export interface Helpline {
  line: string;
  values: Record<string, HelplineValue>;
}
interface Variant extends Helpline {
  languages?: string[];
}

const REGIONS = table.regions as Record<string, Variant[]>;
const DEFAULT = table.default as Helpline;

export function helplineFor(region: string | null, language: string): Helpline {
  const variants = region ? REGIONS[region.toUpperCase()] : undefined;
  if (!variants) return DEFAULT;
  const primary = language.toLowerCase().split(/[-_]/)[0];
  return (
    variants.find((v) => v.languages?.some((l) => l.toLowerCase() === primary)) ??
    variants.find((v) => !v.languages) ??
    DEFAULT
  );
}

/**
 * Where a link goes: tel: and sms: as dialled in that country, with an SMS's
 * keyword as its body. "sms:N?&body=K" is the form both iOS and Android
 * Messages read (iOS took "&body=", Android "?body="), as Note web writes it.
 */
export function helplineHref(value: Exclude<HelplineValue, string>): string | null {
  if (value.tel) return `tel:${value.tel}`;
  if (value.sms) return `sms:${value.sms}${value.body ? `?&body=${encodeURIComponent(value.body)}` : ''}`;
  if (value.web) return value.web;
  return null;
}

export type HelplinePart = { text: string } | { text: string; href: string };

/**
 * A translated line with its {placeholders} filled: plain text, and a link
 * for each number or site. A placeholder the table doesn't fill stays as
 * written, so a missing value is seen rather than vanishing.
 */
export function helplineParts(template: string, values: Record<string, HelplineValue>): HelplinePart[] {
  const parts: HelplinePart[] = [];
  let rest = template;
  for (let m = rest.match(/\{(\w+)\}/); m && m.index !== undefined; m = rest.match(/\{(\w+)\}/)) {
    if (m.index > 0) parts.push({ text: rest.slice(0, m.index) });
    const value = values[m[1]];
    if (value === undefined) parts.push({ text: m[0] });
    else if (typeof value === 'string') parts.push({ text: value });
    else {
      const href = helplineHref(value);
      parts.push(href ? { text: value.shown, href } : { text: value.shown });
    }
    rest = rest.slice(m.index + m[0].length);
  }
  if (rest) parts.push({ text: rest });
  return parts;
}
