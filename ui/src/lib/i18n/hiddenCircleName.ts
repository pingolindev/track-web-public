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
 * A circle whose name Pingolin hid shows the neutral word in its language's quotes
 * (circles.nameWithheldQuoted), so a sentence that slots it in still reads it as a name. Where a
 * language's text puts a slot in quotes itself, the bare word (circles.nameWithheld) goes in
 * instead, so the quotes never double. The rule reads the text being filled, never the English:
 * German quotes some circle names that the English doesn't.
 */

/** The marks that open a quote in the apps' eight languages, Korean's straight ' included. */
export const OPENING_QUOTES = '„“«「『"\'‘‚';
/** Any quote mark, as the one that closes a slot. */
export const QUOTE_MARKS = '„“”«»「」『』"\'‘’‚';

/** Whether `template` quotes the slot that runs from `start` to `end`: a quote opens just before it and one closes
 * just after it, spaces (no-break ones included) aside. */
export function quotesSlot(template: string, start: number, end: number): boolean {
  let before = start - 1;
  while (before >= 0 && /\s/u.test(template[before])) before--;
  let after = end;
  while (after < template.length && /\s/u.test(template[after])) after++;
  return before >= 0 && after < template.length
    && OPENING_QUOTES.includes(template[before]) && QUOTE_MARKS.includes(template[after]);
}
