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

import type { CityResult } from './types';
import { errorLine } from '../errorLine';

/**
 * Which towns a search finds, and in which order.
 *
 * The phones have the rule in Rust (mobile-sdk, `town_search.rs`). `town-search-vectors.json` holds
 * all three to the same answers, so a change to the rule changes that file and every reader of it.
 */

/** What a town search knows of the person searching. */
export interface TownSearchContext {
  /** What they look at (the map's centre), else where they are. */
  at?: { lat: number; lng: number } | null;
  /** Their device's region, as "DE". */
  home?: string | null;
  /** The languages they use, as "de" or "pt-BR": a town's names in these are its names. English ones are for everyone. */
  languages?: readonly string[];
  /** The text is being typed, so its last word may be unfinished. False for a town taken out of an address. */
  typing?: boolean;
  /**
   * Also the towns nearly called what was typed (a misspelling), when no town is called anything like it; true unless
   * said. False while a list still to be fetched may hold the town: the misspelling of another, found first, would hide it.
   */
  nearly?: boolean;
}

const APOSTROPHES = /['`\u00b4\u2018\u2019\u201b\u2032\u02b9\u02bb\u02bc\u02be\u02bf\uff07]/g;
/** Letters that are not an accented one, so that taking accents off leaves them. */
const PLAIN_LETTERS: Record<string, string> = {
  ł: 'l', ø: 'o', đ: 'd', ħ: 'h', ı: 'i', ß: 'ss', æ: 'ae', œ: 'oe', þ: 'th', ð: 'd', ə: 'e', ς: 'σ',
};
const SPECIAL = /[łøđħıßæœþðəς]/g;
const ASCII = /^\p{ASCII}*$/u;

/**
 * A name in the one spelling names are compared in: lower case, no accents, no apostrophes, and a space for anything else
 * that is not a letter, a digit or a mark.
 */
export function fold(name: string): string {
  if (ASCII.test(name)) return name.toLowerCase().replace(/['`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  return name
    .toLowerCase()
    .replace(APOSTROPHES, '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(SPECIAL, (c) => PLAIN_LETTERS[c])
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
}

/** A name as it is typed without its apostrophes and special letters, accents kept: full text takes those off by itself. */
function respell(name: string): string {
  return name
    .toLowerCase()
    .replace(APOSTROPHES, '')
    .replace(/[łøđħıßæœþðə]/g, (c) => PLAIN_LETTERS[c])
    .replace(/ё/g, 'е');
}

/** The runs of letters, digits and marks, in lower case. A mark alone is no word. */
function words(query: string): string[] {
  return (query.match(/[\p{L}\p{N}\p{M}]+/gu) ?? []).filter((w) => /[\p{L}\p{N}]/u.test(w)).map((w) => w.toLowerCase());
}

const LATIN = /^[\u0000-\u024f\u0300-\u036f\u1e00-\u1eff]*$/;

/**
 * Shorter words are looked for whole: the lists hold transliterations from a hundred languages, and three letters reach deep
 * into them ("hot" into the "hoter" of Hohhot).
 */
const WHOLE_WORD = 4;

const isShort = (word: string): boolean => [...word].length < WHOLE_WORD;

function term(word: string): string {
  if (isShort(word)) return `"${word}"`;
  // "johns" for "John's", which is indexed as john + s.
  return word.endsWith('s') ? `("${word}"* OR "${word.slice(0, -1)} s")` : `"${word}"*`;
}

/**
 * The FTS5 MATCH expression of a town search, or null when nothing is typed: the words as typed, or as they are typed without
 * apostrophes and special letters. Every word is quoted and holds letters, digits and marks only, so no text is syntax.
 */
export function matchExpression(query: string, typing: boolean): string | null {
  const every = (ws: string[]) => {
    const whole = ws.map(term).join(' AND ');
    if (!typing || !isShort(ws[ws.length - 1])) return whole;
    // The last word may be unfinished, and a short one is also looked for at the start of a word, right after the words before
    // it: "new y" finds New York, and "gran v" no name that has a Gran and a V somewhere.
    const soFar = ws.join(' ');
    // Of the town's own name only, which is Latin.
    if (LATIN.test(soFar)) return `(${whole}) OR {name ascii_name} : "${soFar}"*`;
    return [...soFar].length > 1 ? `(${whole}) OR "${soFar}"*` : whole;
  };
  const typed = words(query);
  const plain = words(respell(query));
  if (typed.length === 0) return null;
  return plain.length === 0 || typed.join(' ') === plain.join(' ') ? every(typed) : `(${every(typed)}) OR (${every(plain)})`;
}

const SAME_LANGUAGE: Record<string, string> = { nb: 'no', nn: 'no', iw: 'he', in: 'id' };

/** "de" of "de-CH", under one code where GeoNames and devices have several. */
export function language(tag: string): string {
  const base = tag.split(/[-_]/)[0].toLowerCase();
  return SAME_LANGUAGE[base] ?? base;
}

/** A town as the order sees it. */
export interface Town {
  name: string;
  asciiName: string;
  /** What finds the town without being its name, one per ", ". */
  altNames: string;
  /** Its names in its country's language and in English, one per ", ". */
  ownNames: string;
  /** "de:Mailand, fr:Milan". */
  langNames: string;
  countryCode: string;
  lat: number;
  lng: number;
  population: number;
}

/** The order of one search. */
export class TownOrder {
  private readonly typed: string;
  /** The typed words but the last, but the last two, and so on. */
  private readonly beginnings: ReadonlySet<string>;
  private readonly first: string;
  /** The first word, whole: what an own name may start with. */
  private readonly start: string;
  /** What another name of a town has to be for the town to rank with those whose name starts with what was typed. */
  private readonly other: ReadonlySet<string>;
  private readonly languages: ReadonlySet<string>;
  private readonly home: string | undefined;
  private readonly at: { lat: number; lng: number } | undefined;

  constructor(query: string, context: TownSearchContext) {
    this.typed = fold(query);
    const ws = this.typed.split(' ');
    this.first = ws[0];
    this.start = `${this.first} `;
    this.beginnings = new Set(ws.slice(1).map((_, i) => ws.slice(0, i + 1).join(' ')));
    this.other = new Set([this.typed, this.first].filter(mayBeAName));
    this.languages = new Set((context.languages ?? []).map(language));
    this.home = context.home?.trim().toUpperCase() || undefined;
    this.at = context.at && Number.isFinite(context.at.lat) && Number.isFinite(context.at.lng) ? context.at : undefined;
  }

  /** Nothing is typed. */
  get empty(): boolean {
    return this.typed === '';
  }

  /**
   * How well the town's names match, 0 the best:
   *   0  it is called what was typed
   *   1  it is called the first words of it ("hickman ca")
   *   2  a name of it starts with what was typed, or its own name with the first word, whole; or any other name of it is what
   *      was typed or the first word
   *   3  its own name holds the first word ("york", New York)
   *   4  the rest
   */
  rank(town: Town): number {
    let best = Math.min(this.rankOfName(fold(town.name), true), this.rankOfName(fold(town.asciiName), true));
    if (best > 0) {
      for (const name of entries(town.ownNames)) best = Math.min(best, this.rankOfName(fold(name), false));
    }
    if (best > 0 && this.languages.size > 0) {
      for (const entry of entries(town.langNames)) {
        const colon = entry.indexOf(':');
        if (colon > 0 && this.languages.has(entry.slice(0, colon))) {
          best = Math.min(best, this.rankOfName(fold(entry.slice(colon + 1)), false));
        }
      }
    }
    if (best > 2 && this.other.size > 0 && entries(town.altNames).some((name) => this.other.has(fold(name)))) return 2;
    return best;
  }

  /** The rank a name gives the town; `own` when it is the one in the list. */
  private rankOfName(name: string, own: boolean): number {
    if (name === '') return 4;
    if (name === this.typed) return 0;
    if (this.beginnings.has(name)) return 1;
    if (name.startsWith(this.typed) || (own && name.startsWith(this.start))) return 2;
    return own && name.includes(this.first) ? 3 : 4;
  }

  /**
   * Where the town stands in the order, the higher the earlier: size against distance and the person's own country, less what
   * its rank costs. Ten times further away costs what ten times smaller costs, and one's own country is worth ten times the
   * size.
   *
   * So a town called what was typed comes first, unless one whose name starts with it is a thousand times bigger or nearer:
   * "kin" typed in Kinshasa is Kinshasa, not Kin in Japan.
   */
  score(rank: number, town: Pick<Town, 'countryCode' | 'population' | 'lat' | 'lng'>): number {
    let score = Math.log10(Math.max(town.population, 0) + 1) - COST[rank];
    if (this.at) score -= Math.log10(1 + kilometres(this.at, town));
    if (this.home && town.countryCode.toUpperCase() === this.home) score += 1;
    return score;
  }
}

interface Standing {
  score: number;
  population: number;
  geonameId: number;
}

/** By score; the other two keep one order between identical searches. */
export function byOrder(a: Standing, b: Standing): number {
  return b.score - a.score || b.population - a.population || a.geonameId - b.geonameId;
}

/** What each rank costs, in tens; see TownOrder.score. */
const COST = [0, 1, 3, 5, 7];

const entries = (list: string): string[] => (list ? list.split(', ') : []);

/** Long enough to be another name of a town rather than a code for one: "los" is Lagos. */
function mayBeAName(name: string): boolean {
  return [...name].length >= (ASCII.test(name) ? 4 : 2);
}

function kilometres(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The part of a database the search uses: worker.ts's wrapper, or a test's. */
export interface TownList {
  prepare(sql: string): {
    bind(binds: unknown[]): void;
    step(): boolean;
    /** One column of the row, read when asked for. */
    value(column: number): unknown;
    free(): void;
  };
}

/** Columns a list of an earlier build may not have, and what stands in for them. */
const LATER_COLUMNS: Record<string, string> = { tile_ids: "''", has_shard: '0', own_names: "''", lang_names: "''" };

const HAS_REGIONS = new WeakMap<TownList, boolean>();

/** An older list has no regions table, and one that cannot be read names none (the search said so). */
function hasRegions(list: TownList): boolean {
  let has = HAS_REGIONS.get(list);
  if (has === undefined) {
    try {
      const stmt = list.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'regions'");
      has = stmt.step();
      stmt.free();
    } catch {
      has = false;
    }
    HAS_REGIONS.set(list, has);
  }
  return has;
}

/**
 * Each town's region by name ("England" for ENG, "Leinster" for L), from the first list that names it. Every list takes
 * the names from the one GeoNames file, so any that has a region says the same of it. The SDK's CityIndex.name_regions.
 */
function nameRegions(lists: readonly TownList[], towns: CityResult[]): CityResult[] {
  for (const list of lists) {
    const unnamed = towns.filter((t) => !t.admin1Name && t.admin1);
    if (unnamed.length === 0) break;
    if (!hasRegions(list)) continue;
    try {
      for (const town of unnamed) {
        const stmt = list.prepare('SELECT name FROM regions WHERE country_code = ? AND admin1 = ?');
        try {
          stmt.bind([town.countryCode, town.admin1]);
          if (stmt.step()) town.admin1Name = stmt.value(0) as string;
        } finally {
          stmt.free();
        }
      }
    } catch (e) {
      console.warn('[Geocoding] A town list could not name a region:', errorLine(e));
    }
  }
  return towns;
}

function columnsOf(list: TownList): Set<string> {
  const columns = new Set<string>();
  const stmt = list.prepare('PRAGMA table_info(cities)');
  while (stmt.step()) columns.add(stmt.value(1) as string);
  stmt.free();
  return columns;
}

// ---------------------------------------------------------------- nearly a name

/** Words that name a kind of street, in the one spelling. */
const STREETS = new Set([
  'st', 'street', 'rd', 'road', 'ave', 'avenue', 'av', 'blvd', 'boulevard', 'bd', 'dr', 'drive', 'ln', 'lane', 'ct',
  'court', 'way', 'pl', 'place', 'pkwy', 'parkway', 'hwy', 'highway', 'cir', 'circle', 'ter', 'terrace', 'sq', 'square',
  'trl', 'trail', 'aly', 'alley', 'fwy', 'freeway', 'expy', 'rte', 'route', 'rue', 'chemin', 'impasse', 'quai', 'allee',
  'calle', 'avenida', 'carrera', 'paseo', 'camino', 'ronda', 'strasse', 'str', 'gasse', 'weg', 'platz', 'ufer', 'via',
  'viale', 'corso', 'piazza', 'vicolo', 'largo', 'rua', 'travessa', 'praca', 'estrada', 'straat', 'laan', 'gracht',
  'plein', 'gata', 'gatan', 'vag', 'vagen', 'gade', 'vei', 'veien', 'ulica', 'ulice', 'utca', 'sokak', 'cadde',
]);

/** Slips forgiven at this length: none under four letters, where nearly everything is near something. */
const typoBudget = (length: number): number => (length <= 3 ? 0 : length <= 6 ? 1 : 2);

/** Edits, a swap of two neighbours one, from a to b, or null when more than `most`. */
/** Whether `word` has a digit in it: a number, or a word with one ("1311", "221b", "6th", "b2042"). It has to be typed right. */
export function hasDigit(word: string): boolean {
  return /[0-9]/.test(word);
}

function slipsWithin(a: readonly string[], b: readonly string[], most: number): number | null {
  const n = a.length;
  const m = b.length;
  if (Math.abs(n - m) > most) return null;
  if (n === 0 || m === 0) return Math.max(n, m) <= most ? Math.max(n, m) : null;
  let prev2 = new Array<number>(m + 1).fill(0);
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const cur = new Array<number>(m + 1).fill(0);
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= m; j++) {
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v;
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > most) return null;
    prev2 = prev;
    prev = cur;
  }
  return prev[m] <= most ? prev[m] : null;
}

/**
 * What was typed, where no town is called anything like it: is it nearly the name of one? Word by word, each word against the
 * longer of its two spellings: up to three letters one slip, then as typoBudget allows, and as many in all as the whole allows.
 * A word for a street has to be right, so "main st" is no Mainit, and so has a word with a digit in it: a number typed is
 * never nearly another, and "paris 51 vaugirard" is not Paris 15 Vaugirard. The spaces alone may be wrong ("sanfrancisco").
 */
export class Misspelling {
  readonly budget: number;
  private readonly words: string[][];
  private readonly letters: string;

  constructor(query: string) {
    const typed = fold(query);
    this.budget = typoBudget([...typed].length);
    this.words = typed.split(' ').map((word) => [...word]);
    this.letters = typed.replace(/ /g, '');
  }

  /** How many slips lie between what was typed and `name`, or null when it is another name. */
  slips(name: string): number | null {
    return this.slipsFolded(fold(name));
  }

  /** The same, for a name in the one spelling already. */
  slipsFolded(folded: string): number | null {
    const words = folded.split(' ');
    if (words.length !== this.words.length) return words.join('') === this.letters ? 1 : null;
    let total = 0;
    for (let i = 0; i < words.length; i++) {
      const typed = this.words[i];
      const word = [...words[i]];
      const longest = Math.max(typed.length, word.length);
      const budget = STREETS.has(typed.join('')) || hasDigit(typed.join('')) || hasDigit(words[i])
        ? 0
        : longest === 2 || longest === 3 ? 1 : typoBudget(longest);
      const d = slipsWithin(typed, word, budget);
      if (d === null) return null;
      total += d;
    }
    return total <= this.budget ? total : null;
  }
}

/**
 * Each list's towns as [id, name, ASCII name or null where it is the same], in the one spelling and in the list's order: read
 * once a list, as the spelling of a hundred thousand names costs most of a search.
 */
const SPELT = new WeakMap<TownList, Array<[number, string, string | null]>>();

function spelt(list: TownList): Array<[number, string, string | null]> {
  let rows = SPELT.get(list);
  if (!rows) {
    rows = [];
    const all = list.prepare('SELECT geoname_id, name, ascii_name FROM cities');
    while (all.step()) {
      const name = all.value(1) as string;
      const ascii = all.value(2) as string;
      rows.push([all.value(0) as number, fold(name), ascii !== name ? fold(ascii) : null]);
    }
    all.free();
    SPELT.set(list, rows);
  }
  return rows;
}

/** The towns nearly called what was typed, when none is called it: of each list the 120 nearest, of those the 30 biggest. */
function misspelledTowns(lists: readonly TownList[], query: string, limit: number, order: TownOrder): CityResult[] {
  const typed = new Misspelling(query);
  if (typed.budget === 0) return [];
  const page = Math.max(limit * 5, 25);
  const found = new Map<number, Standing & { city: CityResult }>();
  for (const list of lists) {
    try {
      const hits: Array<[number, number]> = [];
      for (const [id, name, ascii] of spelt(list)) {
        const a = typed.slipsFolded(name);
        const b = ascii !== null ? typed.slipsFolded(ascii) : null;
        const d = a === null ? b : b === null ? a : Math.min(a, b);
        if (d !== null) hits.push([d, id]);
      }
      if (hits.length === 0) continue;
      hits.sort((x, y) => x[0] - y[0]);
      const ids = hits.slice(0, page * 4).map(([, id]) => id).join(',');
      const has = columnsOf(list);
      const column = (name: string) => (has.has(name) ? `COALESCE(c.${name}, ${LATER_COLUMNS[name]})` : LATER_COLUMNS[name]);
      const stmt = list.prepare(`
        SELECT c.geoname_id, c.name, c.ascii_name, c.country_code, c.lat, c.lng, c.population,
               c.admin1, c.tile_id, ${column('tile_ids')}, ${column('has_shard')}
        FROM cities c WHERE c.geoname_id IN (${ids}) ORDER BY c.population DESC LIMIT ${page}`);
      while (stmt.step()) {
        const geonameId = stmt.value(0) as number;
        if (found.has(geonameId)) continue;
        const town = {
          name: stmt.value(1) as string,
          asciiName: stmt.value(2) as string,
          countryCode: stmt.value(3) as string,
          lat: stmt.value(4) as number,
          lng: stmt.value(5) as number,
          population: stmt.value(6) as number,
        };
        const score = order.score(4, town);
        const tileIds = stmt.value(9) as string;
        found.set(geonameId, {
          score,
          population: town.population,
          geonameId,
          city: {
            geonameId,
            ...town,
            admin1: stmt.value(7) as string,
            tileId: stmt.value(8) as string,
            tileIds: tileIds ? tileIds.split(',') : [],
            hasShard: stmt.value(10) === 1,
            matchRank: 4,
            called: false,
            score,
            standing: order.score(0, town),
          },
        });
      }
      stmt.free();
    } catch (e) {
      console.warn('[Geocoding] A town list could not be searched for a misspelling:', errorLine(e));
    }
  }
  return [...found.values()].sort(byOrder).slice(0, limit).map((b) => b.city);
}

/**
 * The best `limit` towns of the lists, best first. A town in two lists is one row, the first
 * list's: the person's own country comes before the world. When none is called anything like what
 * was typed, the towns nearly called it, unless `context.nearly` is false.
 */
export function searchTowns(lists: readonly TownList[], query: string, limit: number, context: TownSearchContext): CityResult[] {
  const order = new TownOrder(query, context);
  const match = matchExpression(query, context.typing ?? true);
  // Not while a list still to be fetched may have a town called it.
  const nearly = context.nearly ?? true;
  if (order.empty) return [];
  if (match === null) return nearly ? nameRegions(lists, misspelledTowns(lists, query, limit, order)) : [];
  const seen = new Set<number>();
  const best: Array<Standing & { city: CityResult }> = [];
  for (const list of lists) {
    try {
      const has = columnsOf(list);
      const column = (name: string) => (has.has(name) ? `COALESCE(c.${name}, ${LATER_COLUMNS[name]})` : LATER_COLUMNS[name]);
      const stmt = list.prepare(`
        SELECT c.geoname_id, c.name, c.ascii_name, c.country_code, c.lat, c.lng, c.population,
               ${column('own_names')}, ${column('lang_names')}, c.alt_names,
               c.admin1, c.tile_id, ${column('tile_ids')}, ${column('has_shard')}
        FROM cities_fts f JOIN cities c ON c.geoname_id = f.rowid
        WHERE cities_fts MATCH ?`);
      stmt.bind([match]);
      while (stmt.step()) {
        const geonameId = stmt.value(0) as number;
        if (seen.has(geonameId)) continue;
        seen.add(geonameId);
        const town: Town = {
          name: stmt.value(1) as string,
          asciiName: stmt.value(2) as string,
          countryCode: stmt.value(3) as string,
          lat: stmt.value(4) as number,
          lng: stmt.value(5) as number,
          population: stmt.value(6) as number,
          ownNames: stmt.value(7) as string,
          langNames: stmt.value(8) as string,
          // Kilobytes of a big town's names, and looked at for few.
          get altNames() {
            return stmt.value(9) as string;
          },
        };
        const rank = order.rank(town);
        const key: Standing = { score: order.score(rank, town), population: town.population, geonameId };
        // Thousands of rows hold "san"; a page of them is kept.
        let at = best.length;
        while (at > 0 && byOrder(key, best[at - 1]) < 0) at--;
        if (at >= limit) continue;
        const tileIds = stmt.value(12) as string;
        best.splice(at, 0, {
          ...key,
          city: {
            geonameId,
            name: town.name,
            asciiName: town.asciiName,
            countryCode: town.countryCode,
            admin1: stmt.value(10) as string,
            population: town.population,
            lat: town.lat,
            lng: town.lng,
            tileId: stmt.value(11) as string,
            tileIds: tileIds ? tileIds.split(',') : [],
            hasShard: stmt.value(13) === 1,
            matchRank: rank,
            called: rank === 0,
            score: key.score,
            standing: order.score(0, town),
          },
        });
        best.length = Math.min(best.length, limit);
      }
      stmt.free();
    } catch (e) {
      console.warn('[Geocoding] A town list could not be searched:', errorLine(e));
    }
  }
  if (best.length === 0 && nearly) return nameRegions(lists, misspelledTowns(lists, query, limit, order));
  return nameRegions(lists, best.map((b) => b.city));
}

/**
 * The well-known places a search finds in the lists of them (`lists`: landmarks-1, landmarks-2), best first, by the town
 * search's rule with each place's popularity for a town's population; with `context.nearly`, those nearly called it when
 * none is called anything like it. A result's `admin1Name` is where it is (its locality, else its region: "Paris"), its
 * `category` what kind of place it is. The SDK's CityIndex.search_landmarks.
 */
export function searchPlaces(lists: readonly TownList[], query: string, limit: number, context: TownSearchContext): CityResult[] {
  const places = searchTowns(lists, query, limit, context);
  for (const list of lists) {
    const unnamed = places.filter((p) => !p.admin1Name || p.category === undefined);
    if (unnamed.length === 0) break;
    try {
      const has = columnsOf(list);
      const read = (column: string) => (has.has(column) ? column : "''");
      for (const place of unnamed) {
        const stmt = list.prepare(`SELECT ${read('locality')}, ${read('region')}, ${read('category')} FROM cities WHERE geoname_id = ?`);
        try {
          stmt.bind([place.geonameId]);
          if (stmt.step()) {
            const where = (stmt.value(0) as string) || (stmt.value(1) as string);
            if (!place.admin1Name && where) place.admin1Name = where;
            if (place.category === undefined) place.category = (stmt.value(2) as string) ?? '';
          }
        } finally {
          stmt.free();
        }
      }
    } catch (e) {
      console.warn('[Geocoding] A list of well-known places could not say where a place is:', errorLine(e));
    }
  }
  return places;
}
