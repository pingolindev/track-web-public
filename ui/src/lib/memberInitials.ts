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
 * The two letters a member's avatar shows, on the map and in the
 * list. By the first letters of the first two words alone, any
 * family sharing a surname's initials would look the same. Within
 * one circle the letters differ wherever they can. Each person
 * whose usual letters someone else also has gets the first of
 * these that nobody else has:
 *   - the first two letters of their last word ("AD", "AL",
 *     "AV");
 *   - the first two of their first word;
 *   - their first letter with the last word's last letter.
 * When none is free they keep the usual letters; the name is on
 * the marker's hover and focus, and its accessible name. Letters
 * are whole characters (code points), never half an emoji.
 */

const chars = (s: string): string[] => Array.from(s);

/** The usual letters: the first letter of each of the first two words. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.slice(0, 2).map((w) => (chars(w)[0] ?? '').toUpperCase());
  return chars(letters.join('')).slice(0, 2).join('');
}

function alternatives(name: string): string[] {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const first = chars(words[0]);
  const last = chars(words[words.length - 1]);
  const out = [
    last.slice(0, 2).join(''),
    first.slice(0, 2).join(''),
    (first[0] ?? '') + (last.length > 1 ? last[last.length - 1] : ''),
  ];
  return out.map((s) => s.toUpperCase()).filter((s) => chars(s).length === 2);
}

/** Each member's letters within one circle, by id. */
export function distinctInitials(members: ReadonlyArray<{ id: string; name: string }>): Map<string, string> {
  const usual = new Map(members.map((m) => [m.id, initialsOf(m.name)]));
  const count = new Map<string, number>();
  for (const v of usual.values()) count.set(v, (count.get(v) ?? 0) + 1);
  const result = new Map<string, string>();
  const taken = new Set<string>();
  // Those whose usual letters are theirs alone keep them, and those letters are taken.
  for (const m of members) {
    const u = usual.get(m.id)!;
    if (count.get(u) === 1) {
      result.set(m.id, u);
      taken.add(u);
    }
  }
  // The rest, in a stable order (by name, then id), take the first free alternative.
  const clashing = members
    .filter((m) => !result.has(m.id))
    .sort((a, b) => (a.name === b.name ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.name < b.name ? -1 : 1));
  for (const m of clashing) {
    const pick = alternatives(m.name).find((a) => !taken.has(a)) ?? usual.get(m.id)!;
    result.set(m.id, pick);
    taken.add(pick);
  }
  return result;
}
