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

import { fold, hasDigit } from './townSearch';

/**
 * What a search on the area and place files asks, from what was typed: the
 * phones' reading (mobile-sdk `tile_search.rs`), rule for rule.
 *
 * One reading of the words serves the full-text query on a tile's
 * `addresses_fts` / `pois_fts` and the street lookup in a town's shard. An
 * address is written in more than one way, so each word stands for its other
 * forms too: "n" for North and "north" for N, "st" and "street", "6th" and
 * "sixth", "ss" and "ß". A house number is a whole word ("121" is not 1212), a
 * possessive is found with or without its apostrophe ("pinks" finds Pink's),
 * and full stops go ("st." is st). A word the files hold nothing like is looked
 * up in the index's own words for one a typo away (`correctionGroups`).
 *
 * The web's one addition: a word typed with its apostrophe ("mary's",
 * "o'brien") is also looked for as typed, which the index splits the same
 * way.
 */

/** What a word is, which decides how it matches. */
export type Kind =
  /** All digits, a house number: matched whole. */
  | 'number'
  /** "6th", "21st": matched whole, and as its word ("sixth"). */
  | 'ordinal'
  /** One letter: matched whole ("854 I St" asks for the I street), and a compass letter as its word too. */
  | 'letter'
  /** Anything else: matched as the start of a word ("sacra" finds Sacramento). */
  | 'word';

export interface Token {
  text: string;
  kind: Kind;
  /** As typed, in lower case with its apostrophes: set only when it had one. */
  typed?: string;
}

/** A search's words, and the postcode it names, if any. */
export interface Words {
  tokens: Token[];
  /**
   * Five digits after the first word ("starbucks 95354", "1315 10th st sacramento 95814"): a postcode, which the rows
   * found must carry. First, five digits are a house number ("20000 east colfax").
   */
  postcode: string | null;
}

/** One form a word may take in a row: the start of a word, or a whole word (or a phrase of words, "togo s"). */
export type Form = { prefix: string } | { whole: string };

const ORDINALS: ReadonlyArray<readonly [string, string]> = [
  ['first', '1st'], ['second', '2nd'], ['third', '3rd'], ['fourth', '4th'], ['fifth', '5th'],
  ['sixth', '6th'], ['seventh', '7th'], ['eighth', '8th'], ['ninth', '9th'], ['tenth', '10th'],
  ['eleventh', '11th'], ['twelfth', '12th'], ['thirteenth', '13th'], ['fourteenth', '14th'],
  ['fifteenth', '15th'], ['sixteenth', '16th'], ['seventeenth', '17th'], ['eighteenth', '18th'],
  ['nineteenth', '19th'], ['twentieth', '20th'], ['thirtieth', '30th'], ['fortieth', '40th'],
  ['fiftieth', '50th'], ['sixtieth', '60th'], ['seventieth', '70th'], ['eightieth', '80th'],
  ['ninetieth', '90th'], ['hundredth', '100th'],
];

const DIRECTIONS: ReadonlyArray<readonly [string, string]> = [
  ['north', 'n'], ['south', 's'], ['east', 'e'], ['west', 'w'],
  ['northeast', 'ne'], ['northwest', 'nw'], ['southeast', 'se'], ['southwest', 'sw'],
];

const STREET_TYPES: ReadonlyArray<readonly [string, string]> = [
  ['street', 'st'], ['avenue', 'ave'], ['boulevard', 'blvd'], ['road', 'rd'], ['drive', 'dr'],
  ['lane', 'ln'], ['court', 'ct'], ['place', 'pl'], ['terrace', 'ter'], ['parkway', 'pkwy'],
  ['highway', 'hwy'], ['circle', 'cir'], ['square', 'sq'], ['straße', 'str'],
];

const DROPPED = /['’.#()":*^]/g;
const DROPPED_BUT_APOSTROPHES = /[.#()":*^]/g;

const chars = (s: string): number => Array.from(s).length;

function isNumericOrdinal(t: string): boolean {
  return ['st', 'nd', 'rd', 'th'].some((s) => t.endsWith(s) && /^[0-9]+$/.test(t.slice(0, -s.length)));
}

/** The words of `query`, as the files are searched for them. */
export function words(query: string): Words {
  const tokens: Token[] = query
    .split(/[\s,;/]+/u)
    .map((raw) => {
      const lower = raw.toLowerCase();
      const text = lower.replace(DROPPED, '').replace(/^-+|-+$/g, '');
      const typed = lower.replace(/’/g, "'").replace(DROPPED_BUT_APOSTROPHES, '').replace(/^-+|-+$/g, '');
      const kind: Kind = /^[0-9]+$/.test(text)
        ? 'number'
        : isNumericOrdinal(text)
          ? 'ordinal'
          : chars(text) === 1
            ? 'letter'
            : 'word';
      const token: Token = { text, kind };
      if (typed.includes("'") && typed.replace(/'/g, '') === text && /[\p{L}\p{N}]'[\p{L}\p{N}]/u.test(typed)) token.typed = typed;
      return token;
    })
    .filter((t) => t.text.length > 0);
  const at = tokens.findIndex((t, i) => i >= 1 && t.kind === 'number' && t.text.length === 5);
  const postcode = at >= 0 ? tokens.splice(at, 1)[0].text : null;
  return { tokens, postcode };
}

const formKey = (f: Form): string => ('prefix' in f ? `p:${f.prefix}` : `w:${f.whole}`);

/** Every form `t` may take in a row, the typed one first. */
export function forms(t: Token): Form[] {
  const w = t.text;
  const out: Form[] = t.kind === 'word' ? [{ prefix: w }] : [{ whole: w }];
  for (const [word, num] of ORDINALS) {
    if (w === word) out.push({ whole: num });
    else if (w === num) out.push({ prefix: word });
  }
  for (const [full, abbr] of [...DIRECTIONS, ...STREET_TYPES]) {
    if (w === full) out.push({ whole: abbr });
    else if (w === abbr) out.push({ prefix: full });
  }
  // Typed so far, a street type's abbreviation ("pk" of pkwy, "av" of ave): its full word too.
  if (t.kind === 'word' && chars(w) >= 2) {
    for (const [full, abbr] of STREET_TYPES) {
      if (abbr.length > w.length && abbr.startsWith(w)) out.push({ prefix: full });
    }
  }
  if (t.kind === 'word') {
    if (w.includes('ss')) out.push({ prefix: w.replace(/ss/g, 'ß') });
    if (w.includes('ß')) out.push({ prefix: w.replace(/ß/g, 'ss') });
    // Typed without its apostrophe: also the stem then a whole "s", the possessive as an index splits "Pink's".
    if (chars(w) >= 3 && w.endsWith('s')) out.push({ whole: `${w.slice(0, -1)} s` });
  }
  if (t.typed) out.push({ prefix: t.typed });
  const seen = new Set<string>();
  return out.filter((f) => !seen.has(formKey(f)) && !!seen.add(formKey(f)));
}

const quoted = (s: string): string => `"${s.replace(/"/g, '""')}"`;

/**
 * The full-text query for `column` (`text` of `addresses_fts`, `name` of `pois_fts`): every word, in one of its forms or
 * `more[i]`'s whole words. Every term is quoted, so nothing typed is syntax.
 */
export function ftsQuery(column: string, tokens: readonly Token[], more: ReadonlyArray<readonly string[]> = []): string {
  return tokens
    .map((t, i) => {
      const terms = forms(t).map((f) => ('prefix' in f ? `${column} : ${quoted(f.prefix)}*` : `${column} : ${quoted(f.whole)}`));
      for (const m of more[i] ?? []) terms.push(`${column} : ${quoted(m)}`);
      return terms.length === 1 ? terms[0] : `(${terms.join(' OR ')})`;
    })
    .join(' AND ');
}

/** `column` as the LIKE patterns read it: apostrophes gone, hyphens and full stops as spaces, ß as ss. */
export function likeColumn(column: string): string {
  return `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${column}, '''', ''), '’', ''), '-', ' '), '.', ' '), 'ß', 'ss')`;
}

const likeEscaped = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * The LIKE condition and its binds for `column`: the same words and forms as `ftsQuery`. With `squeezed`, a word of four
 * letters or more also matches the column with its spaces gone, so "lasalle" finds "La Salle" (for the shards' short
 * lists).
 */
export function likeCondition(
  column: string,
  tokens: readonly Token[],
  more: ReadonlyArray<readonly string[]>,
  squeezed: boolean,
): { where: string; binds: string[] } {
  const parts: string[] = [];
  const binds: string[] = [];
  const like = (pattern: string, on = column) => {
    binds.push(pattern);
    return `${on} LIKE ? ESCAPE '\\'`;
  };
  tokens.forEach((t, i) => {
    const ors: string[] = [];
    const add = (f: Form) => {
      if ('prefix' in f) {
        const s = likeEscaped(f.prefix.replace(/ß/g, 'ss').replace(/'/g, ''));
        ors.push(like(`${s}%`), like(`% ${s}%`));
        if (squeezed && chars(f.prefix) >= 4) ors.push(like(`%${s}%`, `REPLACE(${column}, ' ', '')`));
      } else {
        const s = likeEscaped(f.whole.replace(/ß/g, 'ss'));
        ors.push(like(s), like(`${s} %`), like(`% ${s} %`), like(`% ${s}`));
      }
    };
    for (const f of forms(t)) add(f);
    for (const m of more[i] ?? []) add({ whole: m });
    parts.push(`(${ors.join(' OR ')})`);
  });
  return { where: parts.join(' AND '), binds };
}

/**
 * `street`, an address line, holds every word in one of its forms, accents and punctuation aside: a row there is on the
 * street the words name ("champs elysees", 103 Avenue des Champs-Élysées; "10th st", 1000 10th Street, not 1000 I Street).
 */
export function namesStreet(street: string, tokens: readonly Token[]): boolean {
  const line = ` ${fold(street)} `;
  return (
    tokens.length > 0 &&
    tokens.every((t) =>
      forms(t).some((f) => ('prefix' in f ? line.includes(` ${fold(f.prefix)}`) : line.includes(` ${fold(f.whole)} `))),
    )
  );
}

/** How many edits to forgive for a word of this length: none below four letters, where everything is near something. */
export function typoBudget(length: number): number {
  return length <= 3 ? 0 : length <= 6 ? 1 : 2;
}

/**
 * Bounded optimal-string-alignment distance (a transposition is one edit), or null once it exceeds `max`. The SDK's
 * `osa_distance_within`.
 */
export function osaDistanceWithin(a: string, b: string, max: number): number | null {
  const x = Array.from(a);
  const y = Array.from(b);
  const n = x.length;
  const m = y.length;
  if (Math.abs(n - m) > max) return null;
  if (n === 0) return m <= max ? m : null;
  if (m === 0) return n <= max ? n : null;
  let prev2 = new Array<number>(m + 1).fill(0);
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  let cur = new Array<number>(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= m; j++) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && x[i - 1] === y[j - 2] && x[i - 2] === y[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v;
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > max) return null;
    [prev2, prev, cur] = [prev, cur, prev2];
  }
  return prev[m] <= max ? prev[m] : null;
}

/** The part of a database the corrections read: worker.ts's wrapper, or a test's. */
export interface VocabSource {
  exec(sql: string): unknown;
  prepare(sql: string): { bind(binds: unknown[]): void; step(): boolean; value(column: number): unknown; free(): void };
}

/** The first string after every string starting with `s`: the end of its range. */
function afterPrefix(s: string): string | null {
  const cs = Array.from(s);
  while (cs.length > 0) {
    const last = cs.pop()!.codePointAt(0)! + 1;
    if (last <= 0x10ffff && !(last >= 0xd800 && last <= 0xdfff)) return [...cs, String.fromCodePoint(last)].join('');
  }
  return null;
}

/** The words every address is written with alike: ordinals, compass points and street types, in full. */
const SPELLED_ALIKE = [...ORDINALS, ...DIRECTIONS, ...STREET_TYPES].map(([full]) => full);

/** `word` and its other forms, as whole words: "fourth" and "4th", "street" and "st". */
function withForms(word: string): string[] {
  const out = [word];
  for (const [a, b] of [...ORDINALS, ...DIRECTIONS, ...STREET_TYPES]) {
    if (word === a) out.push(b);
    else if (word === b) out.push(a);
  }
  return out;
}

function rows<T>(db: VocabSource, sql: string, binds: unknown[], read: (stmt: ReturnType<VocabSource['prepare']>) => T): T[] {
  const out: T[] = [];
  try {
    const stmt = db.prepare(sql);
    try {
      stmt.bind(binds);
      while (stmt.step()) out.push(read(stmt));
    } finally {
      stmt.free();
    }
  } catch {
    // An index this database lacks: nothing from it.
  }
  return out;
}

/**
 * What each word may also be, as whole words, for a search that found nothing, in groups (a word with its other forms:
 * "fourth" also matches "4th"), the likeliest first:
 *
 * - a word every address is written with alike that it is a typo of ("stret" street, "forth" fourth), from five letters
 *   ("lake" is a letter from "lane"), even where a tile holds the typo too;
 * - for a word the full-text index `table` (`addresses_fts`, `pois_fts`) of none of `dbs` holds a word starting with, the
 *   index's words a typo away (`typoBudget`), the nearest then those in most rows first, at most three.
 *
 * Words starting with the same letter only: the first letter is the one people get right. Only for words of four letters
 * or more, and not for a word with a digit in it, nor as an index word with one: a number typed is never nearly another
 * ("1311", "221c"); no group for every other word. The SDK's `correction_groups`.
 */
/** The numbers written in `text`, in order: "1311 union street" [1311], "pier39" [39]. The SDK's `numbers`. */
export function numbers(text: string): string[] {
  return text.match(/[0-9]+/g) ?? [];
}

export function correctionGroups(dbs: readonly VocabSource[], table: string, tokens: readonly Token[]): string[][][] {
  const vocab = `temp.${table}_words`;
  const usable = dbs.filter((db) => {
    if (!hasTable(db, table)) return false;
    try {
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${vocab} USING fts5vocab(main, ${table}, row)`);
      return true;
    } catch {
      return false;
    }
  });
  return tokens.map((t) => {
    const n = chars(t.text);
    if (t.kind !== 'word' || n < 4 || hasDigit(t.text)) return [];
    const budget = typoBudget(n);
    const first = Array.from(t.text)[0];
    const alike: Array<[number, string]> = [];
    if (n >= 5) {
      for (const word of SPELLED_ALIKE) {
        if (word !== t.text && word.startsWith(first) && !word.startsWith(t.text)) {
          const d = osaDistanceWithin(t.text, word, budget);
          if (d !== null) alike.push([d, word]);
        }
      }
    }
    alike.sort((a, b) => a[0] - b[0]);
    const groups = alike.map(([, word]) => withForms(word));
    if (usable.length === 0) return groups;
    const known = forms(t).some((f) => {
      const s = 'prefix' in f ? f.prefix : f.whole;
      const hi = afterPrefix(s);
      return hi !== null && usable.some((db) => rows(db, `SELECT 1 FROM ${vocab} WHERE term >= ? AND term < ? LIMIT 1`, [s, hi], () => true).length > 0);
    });
    if (known) return groups;
    const hi = afterPrefix(first);
    if (hi === null) return groups;
    const found = new Map<string, [number, number]>();
    for (const db of usable) {
      for (const [term, doc] of rows(db, `SELECT term, doc FROM ${vocab} WHERE term >= ? AND term < ?`, [first, hi], (s) => [s.value(0) as string, Number(s.value(1))] as const)) {
        const m = chars(term);
        if (m + budget < n || n + budget < m || hasDigit(term)) continue;
        const d = osaDistanceWithin(t.text, term, budget);
        if (d === null) continue;
        const had = found.get(term);
        found.set(term, had ? [Math.min(had[0], d), had[1] + doc] : [d, doc]);
      }
    }
    const best = [...found.entries()].sort((a, b) => a[1][0] - b[1][0] || b[1][1] - a[1][1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    for (const [term] of best.slice(0, 3)) {
      if (!groups.some((g) => g[0] === term)) groups.push(withForms(term));
    }
    return groups;
  });
}

function hasTable(db: VocabSource, name: string): boolean {
  return rows(db, 'SELECT 1 FROM sqlite_master WHERE name = ?', [name], () => true).length > 0;
}

/** Each word's groups as one list of whole words, for `ftsQuery`: all of them, or with `firstOnly` the likeliest group. */
export function alternatives(groups: ReadonlyArray<ReadonlyArray<readonly string[]>>, firstOnly: boolean): string[][] {
  return groups.map((word) => {
    const seen = new Set<string>();
    return (firstOnly ? word.slice(0, 1) : word).flat().filter((w) => !seen.has(w) && !!seen.add(w));
  });
}
