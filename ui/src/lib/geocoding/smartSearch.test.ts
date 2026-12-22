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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildSmartCandidates, COUNTRY_NAMES, plainCountry } from './smartSearch';

/**
 * Query parsing for the smart-fallback search, the layer that decides, for a
 * free-text query, which part is a place hint and which part is the address to
 * search inside it.
 *
 * It is pure, so these tests take milliseconds, whereas an end-to-end search
 * depends on which tiles are at hand. A wrong candidate is expensive as well
 * as wrong: a hint of "st" matches New York City by population and pulls ~700
 * MB of its tiles (see smartSearch.ts).
 *
 * Convention below: `hints(q)` is the ordered hint list. Order matters: the
 * caller tries candidates in sequence and stops at the first that resolves, so a
 * wrong first candidate costs a tile download before the right one is reached.
 *
 * Tests named `documents_` pin behaviour that is weak rather than correct,
 * so that improving the parser fails here and the expectation is changed
 * deliberately. Each one names what good would look like.
 */

const hints = (q: string) => buildSmartCandidates(q).map((c) => c.hint);
const pairs = (q: string) => buildSmartCandidates(q).map((c) => `${c.hint}|${c.address}`);

describe('buildSmartCandidates — punctuation independence', () => {
  /**
   * Few people type commas reliably. For each pair below the comma'd and
   * space-only forms must both surface the same city hint, even though they
   * travel completely different code paths (comma split vs road-type split).
   */
  const equivalent: Array<[string, string, string]> = [
    ['900 E 11th St, Austin, TX', '900 E 11th St Austin TX', 'Austin'],
    ['854 I St, Hickman, CA', '854 I St Hickman CA', 'Hickman'],
    ['10 Downing St, London', '10 Downing St London', 'London'],
    ['350 Fifth Avenue, New York, NY', '350 Fifth Avenue New York NY', 'New York'],
    ['1 Infinite Loop, Cupertino, CA', '1 Infinite Loop Cupertino CA', 'Cupertino'],
  ];

  it.each(equivalent)('%s and %s both yield the hint %s', (withCommas, without, city) => {
    const lower = (xs: string[]) => xs.map((x) => x.toLowerCase());
    expect(lower(hints(withCommas))).toContain(city.toLowerCase());
    expect(lower(hints(without))).toContain(city.toLowerCase());
  });

  /**
   * The road-type split proposes plain "new york". The city tokens plus the
   * trailing state code ("new york ny") can miss, and the bare first token
   * ("new") alone resolves to Newark or New Delhi.
   *
   * stripTrailingStateCode yields the city verbatim, exactly as the comma
   * path's parts[1] does, and COMPOUND_PLACE_PREFIX suppresses the bare "new".
   */
  it('proposes a multi-word city cleanly without commas', () => {
    const without = hints('350 Fifth Avenue New York NY').map((h) => h.toLowerCase());
    expect(without).toContain('new york');
    // And no half-name, which resolves to the wrong city.
    expect(without).not.toContain('new');
  });

  it('suppresses the bare first token for every compound place prefix', () => {
    for (const q of [
      '1 Main St San Francisco CA',
      '2 Main St Santa Fe NM',
      '3 Main St Fort Worth TX',
      '4 Main St Lake Charles LA',
      '5 Main St Port Elizabeth',
    ]) {
      const h = hints(q).map((x) => x.toLowerCase());
      const first = q.split(/\s+/)[3].toLowerCase();
      expect(h, `${q} should not offer bare "${first}"`).not.toContain(first);
    }
  });

  it('treats an unpunctuated US address the same as its comma form, candidate for candidate', () => {
    expect(hints('900 e 11th st austin tx')).toEqual(hints('900 e 11th st, austin, tx'));
  });
});

describe('buildSmartCandidates — US states', () => {
  it('splits at the road type without needing a comma', () => {
    expect(pairs('854 i st hickman ca 95323')).toEqual([
      'hickman ca 95323|854 i st',
      'hickman ca|854 i st',
      'hickman|854 i st',
      'ca 95323|854 i st hickman',
    ]);
  });

  it('strips a trailing ZIP so the state-coded hint can resolve', () => {
    // The postcode indexes against no cities-tier column, so the most-specific
    // hint always misses; the ZIP-stripped variant is what actually resolves.
    expect(hints('1600 Pennsylvania Ave NW, Washington, DC 20500')).toContain('Washington DC');
  });

  it('handles ZIP+4', () => {
    expect(hints('350 Fifth Avenue, New York, NY 10118-0110')).toContain('New York NY');
  });

  it('peels a house number when there is no road-type word at all', () => {
    // "900 e 11th austin": no st/ave/rd to split on.
    expect(pairs('900 e 11th austin')).toContain('austin|900 e 11th');
  });

  it('walks past an apartment marker so the city hint stays clean', () => {
    expect(hints('123 Main St Apt 4B Springfield IL')).toContain('Springfield IL');
    expect(hints('123 Main St Apt 4B Springfield IL')).not.toContain('Apt 4B Springfield IL');
  });
});

describe('buildSmartCandidates — flats, postcodes, districts and countries', () => {
  const read = (q: string) => buildSmartCandidates(q).map((c) => [c.hint, c.address, c.kind]);

  it('leaves a flat or unit and its number out of the street, beside a house number', () => {
    expect(read('Flat 3, 221B Baker Street, London NW1 6XE')).toEqual([['London', '221B Baker Street', 'marked']]);
    expect(read('apt 4b 350 5th ave new york ny 10118')).toEqual(read('350 5th ave new york ny 10118'));
    expect(read('350 5th ave apt 4b new york ny 10118')).toEqual(read('350 5th ave new york ny 10118'));
    expect(buildSmartCandidates('#12 1600 amphitheatre pkwy mountain view')[0].address).toBe('1600 amphitheatre pkwy');
  });

  it('keeps one without a house number, a place\'s name as "Room 39" may be, and a state before its ZIP', () => {
    expect(buildSmartCandidates('Room 39 Kansas City')[0]).toEqual({ hint: 'Kansas City', address: 'Room 39', kind: 'numbered' });
    expect(hints('100 biscayne blvd miami fl 33132')).toContain('miami fl');
  });

  it('takes a postcode off the town, before it as well as after it, a UK one too', () => {
    expect(read('Kurfürstendamm 231, 10719 Berlin')).toEqual([['Berlin', 'Kurfürstendamm 231', 'marked']]);
    expect(read('10 rue de rivoli, 75001 paris, france')).toEqual([['paris', '10 rue de rivoli', 'marked']]);
    expect(hints('flat 3 221b baker street london nw1 6xe')[0]).toBe('london');
    expect(hints('1 market st sf ca 94105 usa')).toContain('sf ca');
  });

  it('takes a country after the town off it, but not the last word of a part of a country', () => {
    expect(read('unter den linden 77, 10117 berlin, deutschland')).toEqual([['berlin', 'unter den linden 77', 'marked']]);
    expect(hints('unter den linden 77 10117 berlin deutschland').slice(0, 2)).toEqual(['berlin deutschland', 'berlin']);
    expect(hints('100 main st santa fe new mexico')[0]).toBe('santa fe new mexico');
    expect(hints('100 main st santa fe new mexico')).not.toContain('santa fe new');
    expect(hints('1 george st sydney new south wales')).not.toContain('sydney new south');
  });

  it('tries the town after a district before the district, as a town called it that holds the street', () => {
    expect(read('10 downing st, westminster, london sw1a 2aa').slice(2)).toEqual([
      ['london', '10 downing st', 'last'],
      ['westminster', '10 downing st', 'marked'],
    ]);
    // A region's name is no town: it is tried as "last", which a town has to be called.
    expect(read('100 main st, santa fe, new mexico')).toContainEqual(['new mexico', '100 main st', 'last']);
  });

  it('knows countries as an address ends with them, and not a US state', () => {
    expect([...COUNTRY_NAMES]).toEqual([...new Set(COUNTRY_NAMES)].sort());
    expect(COUNTRY_NAMES.every((n) => n === plainCountry(n))).toBe(true);
    expect(COUNTRY_NAMES).toContain('deutschland');
    expect(plainCountry("Côte d'Ivoire")).toBe('cote divoire');
    expect(plainCountry('U.S.A.')).toBe('usa');
    for (const not of ['georgia', 'jersey', 'island', 'america']) expect(COUNTRY_NAMES).not.toContain(not);
  });
});

describe('buildSmartCandidates — international', () => {
  it('resolves a UK address and strips the outward code', () => {
    const h = hints('221B Baker Street London NW1 6XE');
    // The postcode is no part of any town: London first, and never with it.
    expect(h[0]).toBe('London');
    expect(h).not.toContain('London NW1 6XE');
  });

  it('resolves city and country for a trailing "city country" query', () => {
    expect(hints('Grafton Street Dublin Ireland')).toContain('Dublin Ireland');
    expect(hints('Grafton Street Dublin Ireland')).toContain('Dublin');
  });

  it('resolves a Canadian address with a province', () => {
    const h = hints('100 Queen Street West Toronto Ontario');
    expect(h).toContain('Toronto Ontario');
    expect(h).toContain('Toronto');
  });

  it('handles a bare "city country" pair', () => {
    // And Tokyo as a town written first, which townsMeant only takes when its index holds "japan"; the
    // town search answers the query as Tokyo before any of this.
    expect(pairs('Tokyo Japan')).toEqual(['Japan|Tokyo', 'Tokyo|Japan']);
  });

  /**
   * Romance "type-first" order. ROAD_TYPES carries rue/calle/via/…, but the road
   * type precedes the street name there, so splitting on it would give the tail
   * of the street as the city ("de Rivoli Paris France"). The split is therefore
   * restricted to a road type at index >= 2; type-first forms fall through to the
   * trailing-token heuristics, which read the city correctly.
   */
  it('reads the city from a French address', () => {
    const h = hints('1 Rue de Rivoli Paris France');
    expect(h[0]).toBe('Paris France');
    expect(h).toContain('Paris');
  });

  it('reads the city from Spanish and Italian addresses', () => {
    expect(hints('Calle Mayor 10 Madrid Spain')[0]).toBe('Madrid Spain');
    expect(hints('Calle Mayor 10 Madrid Spain')).toContain('Madrid');
    expect(hints('Via Roma 5 Milano Italia')[0]).toBe('Milano Italia');
    expect(hints('Via Roma 5 Milano Italia')).toContain('Milano');
  });

  /**
   * Street-Number-City order (German/Austrian/Nordic). The leading token is the
   * street, so the leading-city heuristic must not propose it in place of the
   * real city.
   */
  it('reads the city from Street-Number-City order', () => {
    const h = hints('Kurfurstendamm 231 Berlin');
    expect(h[0]).toBe('Berlin');
  });

  it('handles Street-Number-City with a house-number letter', () => {
    expect(hints('Bahnhofstrasse 12a Zurich')[0]).toBe('Zurich');
  });
});

describe('buildSmartCandidates — noise rejection', () => {
  it('rejects hints shorter than three characters', () => {
    // Two-char state codes match thousands of cities by population.
    expect(hints('tx')).toEqual([]);
    expect(hints('845 i st ca')).not.toContain('ca');
  });

  it('takes two characters of Chinese, Japanese or Korean for a name', () => {
    expect(buildSmartCandidates('東京タワー 東京').map((c) => c.hint)).toContain('東京');
    expect(buildSmartCandidates('강남역 서울').map((c) => c.hint)).toContain('서울');
    expect(buildSmartCandidates('タワー 東').map((c) => c.hint)).not.toContain('東');
  });

  it('rejects hints that are purely street fragments', () => {
    expect(hints('i st')).toEqual([]);
    expect(hints('845 i st')).toEqual([]);
  });

  it('does not treat a leading stopword as a city', () => {
    expect(hints('the white horse london')).not.toContain('the');
  });

  it('keeps a legitimate short city name', () => {
    // The 3-char floor is deliberately set to preserve these.
    expect(hints('12 Main St Ely NV')).toContain('Ely NV');
  });

  it('produces nothing for a single token', () => {
    // A bare city is the cities-tier index's job, not the fallback's.
    expect(hints('Paris')).toEqual([]);
  });

  it('never emits an empty hint or empty address', () => {
    for (const q of ['a, b', ' , , ', '900 , , austin', '   ']) {
      for (const c of buildSmartCandidates(q)) {
        expect(c.hint.length).toBeGreaterThan(0);
        expect(c.address.length).toBeGreaterThan(0);
      }
    }
  });

  it('deduplicates identical candidates', () => {
    const p = pairs('854 i st hickman hickman');
    expect(new Set(p).size).toBe(p.length);
  });
});

describe('buildSmartCandidates — ordering', () => {
  it('puts the road-type split ahead of the trailing-token heuristic', () => {
    // "hickman ..." (correct) must outrank "ca 95323" (wrong).
    const p = pairs('854 i st hickman ca 95323');
    expect(p.indexOf('hickman ca|854 i st')).toBeLessThan(p.indexOf('ca 95323|854 i st hickman'));
  });

  it('puts the most specific hint first', () => {
    const h = hints('854 i st hickman ca 95323');
    expect(h[0]).toBe('hickman ca 95323');
    expect(h[1]).toBe('hickman ca');
  });

  /**
   * A directional immediately after the road type belongs to the street
   * ("Pennsylvania Ave NW"), so that reading comes first. The un-skipped
   * reading is still offered afterwards, because a directional can also lead a
   * city name (West Springfield): both readings are tried rather than one
   * being guessed away.
   */
  it('does not let a directional after the road type displace the city', () => {
    const h = hints('1600 Pennsylvania Ave NW Washington DC');
    expect(h[0]).toBe('Washington DC');
    expect(h).toContain('NW Washington DC');
    expect(h.indexOf('Washington DC')).toBeLessThan(h.indexOf('NW Washington DC'));
  });

  it('handles a full-word directional too', () => {
    const h = hints('100 Queen Street West Toronto Ontario');
    expect(h[0]).toBe('Toronto Ontario');
    expect(h.indexOf('Toronto Ontario')).toBeLessThan(h.indexOf('West Toronto Ontario'));
  });

  /**
   * The trailing single token is tried, so a POI query proposes the city at
   * all: "the white horse london" would otherwise offer only "horse london" and
   * "horse", and neither resolves.
   */
  it('tries the trailing single token for a long POI query', () => {
    expect(hints('the white horse london')).toContain('london');
  });

  it('does not turn a trailing postcode into a hint', () => {
    // Alphabetic-only guard: "austin 78701" must not propose "78701".
    expect(hints('starbucks austin 78701')).not.toContain('78701');
    expect(hints('854 i st hickman ca 95323')).not.toContain('95323');
  });
});

/**
 * The typing path must not download city tiers.
 *
 * smartSearch's step 2 calls `searchCities` before the
 * `allowFallback` gate at step 3. Without a gate of its
 * own, a query that matches no city would cascade country
 * -> tier1 -> tier2 -> tier3 while the user is still
 * typing: 18.3 MB compressed across four blocking
 * fetches.
 *
 * The digit guards inside searchCities protect en-US address entry ("123 Main
 * St" is guarded from keystroke one) but not locales where the house number
 * trails: "Hauptstraße 5" leaves 10 of its 13 typing prefixes exposed.
 *
 * This pins the wiring: searchCities' third argument must track
 * allowFallback.
 */
describe('smartSearch — city tiers are not downloaded while typing', () => {
  const calls: Array<{ query: string; allowDownloads: unknown }> = [];

  beforeEach(() => {
    calls.length = 0;
    // resetModules before doMock: this file statically imports smartSearch at
    // the top, so the module graph is already built and doMock would otherwise
    // not apply until some later reset, and the first test would exercise the
    // real service and record zero calls.
    vi.resetModules();
    vi.doMock('./service', () => ({
      geocodingService: {
        search: async () => [],
        // Records the gate argument; returns nothing so step 2 falls through.
        searchCities: async (query: string, _limit: number, allowDownloads?: boolean) => {
          calls.push({ query, allowDownloads });
          return [];
        },
        reverseGeocode: async () => null,
        loadTilesForQuery: async () => [],
        getLoadedTiles: async () => [],
        isUnavailable: () => false,
      },
    }));
  });

  afterEach(() => { vi.doUnmock('./service'); vi.resetModules(); });

  it('passes allowDownloads=false on the debounced typing path', async () => {
    const { smartSearch } = await import('./smartSearch');
    await smartSearch('hauptstrasse', { allowFallback: false });
    expect(calls.length).toBeGreaterThan(0);
    // Every call on this path must have downloads off, not merely the first.
    expect(calls.every((c) => c.allowDownloads === false)).toBe(true);
  });

  it('allows downloads once the user commits (Enter)', async () => {
    const { smartSearch } = await import('./smartSearch');
    await smartSearch('hauptstrasse', { allowFallback: true });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0].allowDownloads).toBe(true);
  });
});
