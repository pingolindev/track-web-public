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
 * Smart-fallback address search shared by PlaceCreateModal and the
 * map-screen useMapSearch hook. The flow is:
 *
 *   1. Run plain forward search (`geocodingService.search`) and the
 *      cities-tier index (`searchCities`) in parallel against tiles
 *      already on disk + the cities database.
 *   2. If either yields hits, return them directly: the user's query
 *      hit a tile they've already opened or a known city. Addresses come
 *      nearest to what the person is looking at first (the map's centre,
 *      else their own position), after an OpenStreetMap place named
 *      exactly as typed within 10 km (Overture rows can carry a
 *      landmark's name km from it). On Enter, the area on screen is searched
 *      too and its rows join them.
 *   3. If both empty: on Enter, first the area on screen (the tile under
 *      the map's centre and its eight neighbours, loaded on the usual
 *      budget, and the POI tiles of the nearest cells within 10 km beyond
 *      them), searched for the whole query and ranked the same way.
 *      Only when nothing turned up there, or the query names its town
 *      after a comma ("1 Infinite Loop, Cupertino"), peel a city/state
 *      hint out of the query (commas or trailing whitespace tokens),
 *      resolve via cities-tier (the towns in the search's own order, which
 *      weighs size against distance from the map's centre),
 *      download the per-city addr+POI shard's tile_ids (or fall
 *      back to centroid + 8 geohash neighbors), then re-search the address
 *      remainder against the freshly-loaded tile(s). Return the first
 *      candidate that produces results. Without the area step a word of a
 *      place's own name could become the town: "Golden Gate Park" over San
 *      Francisco would give Golden, Colorado.
 *   Before the towns, a well-known place the query names outright ("golden
 *   gate bridge"); in a town, its well-known places rank first (rankScopedResults);
 *   when nothing else is found, one whose name starts with what was typed, or is
 *   nearly it ("eifel tower"). A search that finds nothing has the lists of
 *   well-known places downloaded in the background for the next one.
 *
 * The helper is intentionally UI-free: callers wire results back to
 * their own state. A `progress` callback fires with the resolved scope
 * city while we're loading tiles so the UI can show a "Loading
 * addresses for Austin, TX…" line; an `isCancelled` predicate lets the
 * caller drop stale results when a newer search starts.
 */
import { geocodingService } from './service';
import { isLongEnough } from './searchScheduler';
import { decode as decodeGeohash, encode as encodeGeohash, neighbors as geohashNeighbors } from './geohash';
import { namesSeenFarApart, sameName } from './placeName';
import { SEARCHED as NAMED_CELLS, looksLikePostcode } from './nameIndex';
import { FARTHER_BYTES, METERED_PART_BYTES } from './farther';
import { homeCountry } from './townRegion';
import type { CityResult, GeocodingResult } from './types';

export interface SmartSearchOptions {
  /** Result cap for the direct + scoped address searches. Cities are
   *  capped at 6 internally: they're the secondary signal. */
  limit?: number;
  /** Fired with the resolved scope while we wait on tile downloads,
   *  cleared (null) once the loop finishes. UI uses this to show a
   *  "Loading addresses for <city>…" hint. */
  onProgress?: (scope: { name: string; admin1: string; admin1Name?: string; countryCode: string } | null) => void;
  /** Predicate that returns true when a newer search has started.
   *  Checked at every async boundary; when true the helper short-
   *  circuits without producing more side effects. The caller-visible
   *  result in that case is still returned (so the type stays clean),
   *  but `cancelled: true` is set on it. */
  isCancelled?: () => boolean;
  /** User's last-known coordinates. Towns of one name (e.g. "hickman" → KY
   *  pop 2202, NE pop 2079, CA pop 641) come by size against distance from
   *  here, so the nearby one wins over a distant one a little bigger. Without
   *  it, by size. */
  near?: { lat: number; lng: number };
  /** What the user is looking at (the centre of the map), when that is not
   *  where they are. Rows are ranked from this point; without it `near` is
   *  used. Someone searching "star" over another town wants that town's
   *  Starbucks, not the one at home. */
  focus?: { lat: number; lng: number };
  /** When false, the smart-fallback (city-tier resolution
   *  + tile downloads) is skipped: only the in-memory
   *  direct search and city-FTS query run. Used while a
   *  query is still being typed, so a partial one like
   *  "854 i st" doesn't trigger a tile fetch. Default
   *  true. */
  allowFallback?: boolean;
  /** Expand-to-city: ignore the local-cell scope and search the whole city at
   *  `near` (resolve it, load its full tile set, then search). Powers the
   *  "search the whole city" control. Requires `near`. */
  cityWide?: boolean;
  /** When false, the area on screen (it can be tens of MB) is not downloaded: on a
   *  metered connection a load nobody asked for waits, as with Android's
   *  `allowMeteredTileLoad`. What is loaded is still searched, and a town typed into the
   *  query still loads. The answer then says `areaHeldBack`, so the UI can offer the
   *  area. Default true. */
  allowAreaLoad?: boolean;
  /** The farther-away step (farther.ts) when nothing else found it: `auto` runs by itself
   *  (an unmetered connection, FARTHER_BYTES in all), `asked` is the person's tap on a metered one (no part over
   *  METERED_PART_BYTES), `held` leaves it for that tap (the answer says `fartherHeldBack`). Default: `auto` where the
   *  area may load (allowAreaLoad), else `held`. */
  farther?: 'auto' | 'asked' | 'held';
  /** Told when the farther-away step starts (`farther`) and when the search is done (null), for "Searching farther
   *  away…". */
  onPhase?: (phase: 'farther' | null) => void;
}

export interface SmartSearchResults {
  /** Address/POI hits, from direct search or, if that was empty, from
   *  the resolved scoped search. Empty when neither path matched. */
  addresses: GeocodingResult[];
  /** City-index hits, only when the direct path produced them. The
   *  scoped fallback never surfaces cities because tapping the
   *  scoping city would drop a pin at the centroid instead of the
   *  typed street address. */
  cities: CityResult[];
  /** When the scoped fallback resolved a city, this is filled in even
   *  if `addresses` ended up empty: lets the UI show a scope-aware
   *  empty state ("Couldn't find that address in <city>"). */
  scopedTo: { name: string; admin1: string; admin1Name?: string; countryCode: string } | null;
  /** True when a `isCancelled()` returned true mid-flight; the caller
   *  should drop the result rather than rendering it. */
  cancelled: boolean;
  /** True when the smart-fallback ran (downloaded
   *  city tiers / tiles). Lets the UI tell "no
   *  results because we didn't try" apart from "we
   *  tried the wider search and there really is
   *  nothing". */
  fallbackTried: boolean;
  /** The search could not run: the local geocoder's worker could not start on
   *  this page (service.isUnavailable). Nothing found then means "can't
   *  search", and the UI says that, not "No places found". */
  unavailable?: boolean;
  /** The area on screen would have been searched, but `allowAreaLoad` held
   *  its download back (a metered connection): the UI offers it. */
  areaHeldBack?: boolean;  /** The rows come from the farther-away step: the list heads them "Farther away", each with its distance. */
  farther?: boolean;
  /** Nothing found, and the farther-away step is left for the person's tap (a metered connection): the UI offers it. */
  fartherHeldBack?: boolean;
  /** The rows are already in their order (the well-known places a query names, by where they stand): no row leads for
   *  being named exactly what was typed, or Auckland's "Ferry Building" would lead San Francisco's. */
  ordered?: boolean;
}

const EMPTY: SmartSearchResults = {
  addresses: [],
  cities: [],
  scopedTo: null,
  cancelled: false,
  fallbackTried: false,
};

/** A town an address search tries: its words, the rest of the query, and how the query places it. */
export interface AddressHint {
  hint: string;
  address: string;
  /**
   * marked: after a comma, a road type or a leading house number, so the person said where the town is.
   * plain: only where it stands, as the last word of two ("pink salon") or the last two words.
   * guess: one word taken for the town from where it stands alone: the first word, the last, the
   * word before a state code, or the first word of a longer name.
   * leading: the first of two words, a town written first ("modesto starbucks", "sacramento capitol").
   * numbered: after a street and its house number, as most of Europe writes an address ("unter den
   * linden 77 berlin"); it may be misspelt.
   * last: the last of three or more parts, the town after a district ("10 Downing St, Westminster,
   * London"), tried before the part after the street. Not a region ("…, Santa Fe, New Mexico").
   * What each needs of a town is couldMean's, and townsMeant's for the last three.
   */
  kind: 'marked' | 'plain' | 'guess' | 'leading' | 'numbered' | 'last';
}

/**
 * Countries as an address may end with them: in English and as their own people write them, without
 * accents, apostrophes or full stops (`plainCountry`). No town is called one, so a trailing one is no
 * part of the town (buildSmartCandidates). Not Georgia or Jersey, also a US state and the end of one
 * ("new jersey"), nor "island", Iceland's own name ("rhode island"). The vector holds this list, and
 * Android's and iOS's are it.
 */
export const COUNTRY_NAMES: readonly string[] = [
  'afghanistan', 'albania', 'algeria', 'american samoa', 'andorra', 'angola', 'antigua and barbuda', 'argentina',
  'armenia', 'aruba', 'australia', 'austria', 'azerbaijan', 'bahamas', 'bahrain', 'bangladesh', 'barbados',
  'belarus', 'belgie', 'belgique', 'belgium', 'belize', 'benin', 'bermuda', 'bhutan', 'bolivia', 'bosnia',
  'bosnia and herzegovina', 'botswana', 'brasil', 'brazil', 'britain', 'british virgin islands', 'brunei',
  'bulgaria', 'burkina faso', 'burma', 'burundi', 'cabo verde', 'cambodia', 'cameroon', 'canada', 'cape verde',
  'cayman islands', 'central african republic', 'ceska republika', 'cesko', 'chad', 'chile', 'china', 'colombia',
  'comoros', 'congo', 'costa rica', 'cote divoire', 'crna gora', 'croatia', 'cuba', 'curacao', 'cymru', 'cyprus',
  'czech republic', 'czechia', 'danmark', 'democratic republic of the congo', 'denmark', 'deutschland',
  'djibouti', 'dominica', 'dominican republic', 'dr congo', 'east timor', 'ecuador', 'eesti', 'egypt', 'eire',
  'el salvador', 'england', 'equatorial guinea', 'eritrea', 'espana', 'estonia', 'eswatini', 'ethiopia',
  'faroe islands', 'fiji', 'finland', 'france', 'french guiana', 'french polynesia', 'gabon', 'gambia', 'germany',
  'ghana', 'gibraltar', 'great britain', 'greece', 'greenland', 'grenada', 'guadeloupe', 'guam', 'guatemala',
  'guinea', 'guinea bissau', 'guyana', 'haiti', 'holland', 'honduras', 'hong kong', 'hrvatska', 'hungary',
  'iceland', 'india', 'indonesia', 'iran', 'iraq', 'ireland', 'isle of man', 'israel', 'italia', 'italy',
  'ivory coast', 'jamaica', 'japan', 'jordan', 'kazakhstan', 'kenya', 'kiribati', 'korea', 'kosovo', 'kuwait',
  'kyrgyzstan', 'laos', 'latvia', 'latvija', 'lebanon', 'lesotho', 'liberia', 'libya', 'liechtenstein', 'lietuva',
  'lithuania', 'luxembourg', 'macao', 'macau', 'macedonia', 'madagascar', 'magyarorszag', 'malawi', 'malaysia',
  'maldives', 'mali', 'malta', 'marshall islands', 'martinique', 'mauritania', 'mauritius', 'mexico',
  'micronesia', 'moldova', 'monaco', 'mongolia', 'montenegro', 'morocco', 'mozambique', 'myanmar', 'namibia',
  'nauru', 'nederland', 'nepal', 'netherlands', 'new caledonia', 'new zealand', 'nicaragua', 'niger', 'nigeria',
  'norge', 'north korea', 'north macedonia', 'northern ireland', 'norway', 'oman', 'osterreich', 'pakistan',
  'palau', 'palestine', 'panama', 'papua new guinea', 'paraguay', 'peru', 'philippines', 'poland', 'polska',
  'portugal', 'puerto rico', 'qatar', 'republic of the congo', 'reunion', 'romania', 'russia',
  'russian federation', 'rwanda', 'saint kitts and nevis', 'saint lucia', 'saint vincent and the grenadines',
  'samoa', 'san marino', 'sao tome and principe', 'saudi arabia', 'schweiz', 'scotland', 'senegal', 'serbia',
  'seychelles', 'shqiperia', 'sierra leone', 'singapore', 'slovakia', 'slovenia', 'slovenija', 'slovensko',
  'solomon islands', 'somalia', 'south africa', 'south korea', 'south sudan', 'spain', 'srbija', 'sri lanka',
  'sudan', 'suisse', 'suomi', 'suriname', 'sverige', 'svizzera', 'swaziland', 'sweden', 'switzerland', 'syria',
  'taiwan', 'tajikistan', 'tanzania', 'thailand', 'the bahamas', 'the gambia', 'the netherlands',
  'the philippines', 'timor leste', 'togo', 'tonga', 'trinidad and tobago', 'tunisia', 'turkey', 'turkiye',
  'turkmenistan', 'tuvalu', 'uae', 'uganda', 'uk', 'ukraine', 'united arab emirates', 'united kingdom',
  'united states', 'united states of america', 'uruguay', 'us', 'us virgin islands', 'usa', 'uzbekistan',
  'vanuatu', 'vatican', 'vatican city', 'venezuela', 'viet nam', 'vietnam', 'wales', 'yemen', 'zambia',
  'zimbabwe',
];
const COUNTRIES = new Set(COUNTRY_NAMES);

/** Words as COUNTRY_NAMES writes them: lower case, without accents, apostrophes or full stops. */
export function plainCountry(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['\u2019.]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A UK postcode's halves ("NW1", "6XE"), and the two written as one ("NW16XE"). */
const UK_OUTWARD = /^[a-z]{1,2}[0-9][a-z0-9]?$/i;
const UK_INWARD = /^[0-9][a-z]{2}$/i;
const UK_POSTCODE = /^[a-z]{1,2}[0-9][a-z0-9]?[0-9][a-z]{2}$/i;

/** A flat or unit, the word before its number ("Flat 3", "apt 4b", "Suite 200"), and the number. */
const UNIT_WORDS = new Set(['flat', 'apt', 'apartment', 'unit', 'suite', 'ste', 'room', 'rm', 'floor', 'fl', '#']);
const UNIT_NUMBER = /^(?:[0-9]{1,4}[a-z]?|[a-z][0-9]{0,3}|[0-9]{1,4}[a-z]?[-/][0-9]{1,4}[a-z]?)$/i;

/** Words that, before a country's one-word name, end the name of a part of a country ("new mexico"). */
const REGION_WORD_BEFORE = new Set(['new', 'north', 'south', 'east', 'west', 'northern', 'southern', 'eastern', 'western']);

/**
 * Street types, compass points and address-line words: never a town, and worth nothing in a name's coverage
 * (nameCoverage). The phones' STREET_SUFFIXES.
 */
const STREET_SUFFIXES = new Set([
  'st', 'street', 'rd', 'road', 'ave', 'avenue', 'blvd', 'boulevard',
  'dr', 'drive', 'ln', 'lane', 'ct', 'court', 'way', 'pl', 'place',
  'pkwy', 'parkway', 'hwy', 'highway', 'cir', 'circle', 'ter', 'terrace',
  'sq', 'square', 'trl', 'trail', 'aly', 'alley', 'fwy', 'freeway',
  'expy', 'expressway', 'rte', 'route',
  'n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw',
  'apt', 'unit', 'ste', 'suite', 'fl', 'floor', 'rm', 'room',
  // Non-English road types belong here too, so a bare "rue" / "via" / "str"
  // is rejected as a hint the same way a bare "st" is.
  'rue', 'chemin', 'impasse', 'quai', 'allee', 'allée',
  'calle', 'avenida', 'carrera', 'paseo', 'camino', 'ronda',
  'strasse', 'straße', 'str', 'gasse', 'weg', 'platz', 'ufer',
  'via', 'viale', 'corso', 'piazza', 'vicolo', 'largo',
  'rua', 'travessa', 'praca', 'praça', 'estrada',
  'straat', 'laan', 'gracht', 'plein',
  'gata', 'gatan', 'vag', 'vägen', 'gade', 'vei', 'veien',
  'ulica', 'ulice', 'utca', 'sokak', 'cadde',
]);

// Subset that's strictly the road-type word (the boundary between
// address and city when no comma is present). Excludes directionals
// (n/s/e/w) since those can sit on either side, and excludes
// address-line continuations (apt/unit/ste/...) which are still
// *part* of the address: the city, when present, comes after them.
const ROAD_TYPES = new Set([
  'st', 'street', 'rd', 'road', 'ave', 'avenue', 'blvd', 'boulevard',
  'dr', 'drive', 'ln', 'lane', 'ct', 'court', 'way', 'pl', 'place',
  'pkwy', 'parkway', 'hwy', 'highway', 'cir', 'circle', 'ter', 'terrace',
  'sq', 'square', 'trl', 'trail', 'aly', 'alley', 'fwy', 'freeway',
  'expy', 'expressway', 'rte', 'route',
  // Non-English road types. Without these the split never fires outside
  // English-speaking countries: "1 Rue de Rivoli Paris France" falls through
  // to the house-number peel, which takes "1" as the whole address and hands
  // "Rue de Rivoli Paris France" to the city index.
  'rue', 'avenue', 'boulevard', 'chemin', 'impasse', 'quai', 'allee', 'allée',
  'calle', 'avenida', 'carrera', 'paseo', 'plaza', 'camino', 'ronda',
  'strasse', 'straße', 'str', 'gasse', 'weg', 'platz', 'allee', 'ufer',
  'via', 'viale', 'corso', 'piazza', 'vicolo', 'largo',
  'rua', 'travessa', 'praca', 'praça', 'estrada',
  'straat', 'laan', 'gracht', 'plein',
  'gata', 'gatan', 'vag', 'vägen', 'gade', 'vei', 'veien',
  'ulica', 'ulice', 'utca', 'sokak', 'cadde',
]);

/**
 * Build the (hint, address) candidate list for the smart-fallback
 * search. Comma form is most-specific first ("austin tx") then bare
 * "austin" so a query that misses on a state-coded hint can still
 * resolve. Whitespace form mirrors the comma path's two-step for 3+
 * tokens; it needs the bare-"<city>" step because alt_names doesn't
 * always carry the state code. The 2-token form is just "starbucks
 * austin".
 *
 * The same rule as Android's buildSmartCandidates and iOS's
 * SmartSearch.buildCandidates: the three answer address-hints-vector.json
 * alike (addressHintsVector.test.ts and the phones' copies).
 *
 * Exported for testing: callers should use [smartSearch] instead.
 */
export function buildSmartCandidates(rawQuery: string): AddressHint[] {
  // The comma a Chinese or Japanese keyboard types is a comma: "東京タワー、東京".
  const query = rawQuery.replace(/[\u3001\uFF0C\uFF64]/g, ',');
  const candidates: AddressHint[] = [];
  // Drop trailing postcode-shaped tokens from a hint string. Postcodes
  // never land on any indexed column, so a hint like "Hickman CA 95323"
  // AND'd against name|ascii_name|alt_names|admin1|country_code can
  // never satisfy the "95323" leg and the whole hint misses. Returns
  // the hint without the trailing postcode tokens (US ZIPs, ZIP+4, UK
  // outward codes, etc.) so we can also try a clean state-hinted
  // form of the same query.
  const stripTrailingPostcode = (hint: string): string => {
    const tokens = hint.split(/\s+/).filter(Boolean);
    for (;;) {
      const n = tokens.length;
      if (n > 0 && (/^[0-9]{3,}(?:-[0-9]+)?$/i.test(tokens[n - 1]) || UK_POSTCODE.test(tokens[n - 1]))) {
        tokens.pop();
      } else if (n > 1 && UK_OUTWARD.test(tokens[n - 2]) && UK_INWARD.test(tokens[n - 1])) {
        tokens.splice(n - 2, 2);
      } else {
        break;
      }
    }
    return tokens.join(' ');
  };
  // A postcode before the town as well, as most of Europe writes one ("10117 Berlin").
  const stripPostcodes = (hint: string): string => {
    const tokens = stripTrailingPostcode(hint).split(/\s+/).filter(Boolean);
    for (;;) {
      if (tokens.length > 0 && (/^[0-9]{3,}(?:-[0-9]+)?$/.test(tokens[0]) || UK_POSTCODE.test(tokens[0]))) {
        tokens.shift();
      } else if (tokens.length > 1 && UK_OUTWARD.test(tokens[0]) && UK_INWARD.test(tokens[1])) {
        tokens.splice(0, 2);
      } else {
        break;
      }
    }
    return tokens.join(' ');
  };
  // A country after the town's words ("berlin deutschland", "london uk"): the town is the words before
  // it. Not a one-word name after "new", "north" and the like, which end the name of a part of a country
  // ("new mexico", "new south wales", "western australia").
  const stripTrailingCountry = (hint: string): string => {
    const tokens = hint.split(/\s+/).filter(Boolean);
    for (let k = Math.min(5, tokens.length - 1); k >= 1; k--) {
      if (!COUNTRIES.has(plainCountry(tokens.slice(-k).join(' ')))) continue;
      if (k === 1 && REGION_WORD_BEFORE.has(tokens[tokens.length - 2].toLowerCase())) return hint;
      return tokens.slice(0, -k).join(' ');
    }
    return hint;
  };
  // A flat or unit and its number ("Flat 3", "apt 4b", "#12"): no address row holds them, so they are no
  // part of the street, nor of the town. Only beside a house number: "Room 39" alone may be a place's.
  const withoutUnits = (tokens: string[]): string[] => {
    const out: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      if (/^#[a-z0-9]{1,5}$/i.test(tokens[i])) continue;
      if (UNIT_WORDS.has(tokens[i].toLowerCase()) && i + 1 < tokens.length && UNIT_NUMBER.test(tokens[i + 1])) {
        i++;
        continue;
      }
      out.push(tokens[i]);
    }
    return out;
  };
  const words = query.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
  const unitsGo = ((kept) => kept.length < words.length && kept.some((t) => /^[0-9]/.test(t)))(withoutUnits(words));
  const dropUnits = (tokens: string[]): string[] => (unitsGo ? withoutUnits(tokens) : tokens);
  // Single-letter "directional" tokens (n/s/e/w) and street-suffix
  // abbreviations show up at the tail of street addresses ("845 I St",
  // "27 N Main Ave"). They're never city names, but the heuristic that
  // peels off the tail of the query as a city hint feeds them straight
  // into searchCities, where "i st" matches Portland, OR by population
  // and the 12-tile bbox fan-out costs ~250 MB. Filter them at the
  // candidate stage.
  const ADDRESS_LINE_PREFIX = new Set([
    'apt', 'unit', 'ste', 'suite', 'fl', 'floor', 'rm', 'room', '#',
  ]);
  // Trailing 2-letter administrative code (US/AU state, CA province, and the
  // like). The cities index matches admin1 by name as well as code, so a hint
  // carrying the code often resolves. When it does not, the bare first token
  // would mean "new" for "New York". Stripping the code yields the city
  // verbatim, exactly as the comma path's parts[1] does.
  const stripTrailingStateCode = (hint: string): string => {
    const tokens = hint.split(/\s+/).filter(Boolean);
    if (tokens.length >= 2 && /^[A-Za-z]{2}$/.test(tokens[tokens.length - 1])) {
      tokens.pop();
    }
    return tokens.join(' ');
  };
  // Directionals that sit on the street side of the boundary ("Pennsylvania Ave
  // NW"). They can also lead a city name (West Springfield), so both readings
  // are offered: see the road-type split below.
  const DIRECTIONALS = new Set([
    'n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw',
    'north', 'south', 'east', 'west',
    'northeast', 'northwest', 'southeast', 'southwest',
  ]);
  // First words of compound place names. Emitting one of these alone as a hint
  // is worse than emitting nothing: "new" resolves to Newark or New Delhi and
  // fetches their tiles, whereas no candidate just moves on to the next.
  const COMPOUND_PLACE_PREFIX = new Set([
    'new', 'san', 'santa', 'sao', 'são', 'los', 'las', 'saint', 'st', 'ste',
    'fort', 'ft', 'lake', 'port', 'mount', 'mt', 'north', 'south', 'east',
    'west', 'el', 'la', 'le', 'les', 'rio', 'villa', 'playa', 'puerto',
    'upper', 'lower', 'great', 'little', 'old', 'grand',
  ]);
  const looksLikeStreetFragment = (hint: string): boolean => {
    const toks = hint.toLowerCase().split(/\s+/).filter(Boolean);
    if (toks.length === 0) return false;
    // Every token is either a street-suffix word or a single letter
    // (directional / address-line abbrev). Two-token hints like
    // "i st" / "n ave" / "rd 27" hit this; multi-word names with one
    // street suffix like "St Petersburg" don't (Petersburg isn't in
    // the set).
    return toks.every((t) => STREET_SUFFIXES.has(t) || /^[a-z]$/.test(t));
  };
  const pushIfNew = (hint: string, address: string, kind: AddressHint['kind'] = 'marked') => {
    if (!hint || !address) return;
    // Skip noisy short hints: 2-char US state codes ("tx", "ny", "ca")
    // and partial words ("st") match thousands of cities by population,
    // often on the wrong continent. e.g. "845 i st hickman" generates a
    // bare hint "st", which matches New York City in the US country
    // file (NYC's alt_names contain "stad") and pulls all 12 NYC
    // bbox-overlap tiles (~700 MB). 3-char threshold preserves legit
    // short city names ("ely", "rio") while dropping state codes and
    // stop-token fragments.
    if (!isLongEnough(hint)) return;
    if (looksLikeStreetFragment(hint)) return;
    if (candidates.some((c) => c.hint === hint && c.address === address)) return;
    candidates.push({ hint, address, kind });
  };

  /**
   * Emit the family of hints for one run of "place" tokens, most specific first:
   *   "new york ny 10118" -> "new york ny" -> "new york"
   * and only then, if it is not a compound-place prefix, the bare first token.
   *
   * Every branch below funnels through this so the postcode strip, the
   * state-code strip and the compound-prefix suppression cannot drift apart.
   */
  // `placed`: marked when the place's words follow a road type or a leading house number, so they
  // are the town's; numbered when they follow a street and its house number. Otherwise they are only
  // the query's last words (plain), and the word a state code is taken off is a guess, as the first
  // word of a longer name always is.
  const pushPlaceHints = (placeTokens: string[], address: string, placed: 'marked' | 'plain' | 'numbered') => {
    if (placeTokens.length === 0) return;
    const full = placeTokens.join(' ');
    pushIfNew(full, address, placed);
    const zipStripped = stripTrailingPostcode(full);
    pushIfNew(zipStripped, address, placed);
    // And a postcode the country followed ("sf ca 94105 usa").
    const countryStripped = stripTrailingPostcode(stripTrailingCountry(zipStripped));
    pushIfNew(countryStripped, address, placed);
    pushIfNew(stripTrailingStateCode(countryStripped), address, placed === 'plain' ? 'guess' : placed);
    // Bare first token last, and never for a compound-place prefix.
    const first = placeTokens[0];
    if (placeTokens.length === 1 || !COMPOUND_PLACE_PREFIX.has(first.toLowerCase())) {
      pushIfNew(first, address, 'guess');
    }
  };

  if (query.includes(',')) {
    // A part that is only a flat goes ("Flat 3, 221B Baker Street"), and a country after the town
    // ("..., Berlin, Deutschland").
    const parts = query
      .split(',')
      .map((s) => dropUnits(s.trim().split(/\s+/).filter(Boolean)).join(' '))
      .filter(Boolean);
    while (parts.length > 2 && COUNTRIES.has(plainCountry(parts[parts.length - 1]))) parts.pop();
    if (parts.length >= 2) {
      const address = parts[0];
      if (parts.length >= 3) {
        // Most-specific first: "Hickman CA 95323"
        const fullHint = parts.slice(1).join(' ');
        pushIfNew(fullHint, address);
        // ZIP-stripped: "Hickman CA". Needed because the postcode
        // doesn't index against any cities-tier column, so the
        // most-specific hint always misses; without this step the
        // bare-"<city>" fallback below loses to population sort
        // ("Hickman" → KY 2202 wins over CA 641).
        const zipStripped = stripTrailingPostcode(fullHint);
        pushIfNew(zipStripped, address);
        // The town after a district ("10 Downing St, Westminster, London SW1A 2AA"): the last part,
        // before the one after the street, which would take Westminster in Colorado.
        pushIfNew(stripPostcodes(parts[parts.length - 1]), address, 'last');
      }
      // Bare "<city>", without a postcode before or after it ("10117 Berlin").
      pushIfNew(stripPostcodes(parts[1]), address);
    }
  } else {
    // A trailing UK postcode ("... London NW1 6XE") is no part of any town.
    const all = dropUnits(query.trim().split(/\s+/).filter(Boolean));
    const n = all.length;
    const tokens =
      n > 2 && UK_OUTWARD.test(all[n - 2]) && UK_INWARD.test(all[n - 1])
        ? all.slice(0, -2)
        : n > 1 && UK_POSTCODE.test(all[n - 1])
          ? all.slice(0, -1)
          : all;
    if (tokens.length >= 2) {
      // Road-type split: when the query contains an unambiguous road
      // type word (st/rd/ave/blvd/...), it marks the boundary between
      // address and city. "854 i st hickman" → addr="854 i st",
      // hint="hickman" without needing a comma. We walk forward past
      // any address-line continuation ("apt 5b", "ste 200") so the
      // city tokens are clean. Pushed *first* so the higher-confidence
      // split outranks the trailing-N-tokens heuristic below.
      const lower = tokens.map((t) => t.toLowerCase());
      let lastRoad = -1;
      for (let i = 0; i < lower.length; i++) {
        if (ROAD_TYPES.has(lower[i])) lastRoad = i;
      }
      // Require the road type to sit at index 2 or later. In English the type
      // follows the name ("Downing St"), so it marks the address/city boundary.
      // In Romance and Germanic addresses it precedes the name ("Rue de Rivoli",
      // "Calle Mayor", "Via Roma"): there the road type is at index 0 or 1 and
      // splitting on it yields the tail of the street as the city hint ("de
      // Rivoli Paris France"). Those forms are better served by the
      // trailing-token heuristics further down, which read "Paris France".
      const typeFirstOrder = lastRoad >= 0 && lastRoad <= 1;
      // Street, house number, town: "Kurfürstendamm 231 Berlin", "Unter den Linden 77 Berlin",
      // "Piazza Navona 1 Roma", as most of Europe writes an address. The number ends the street,
      // whatever its words, and a postcode after it ("Unter den Linden 77 10117 Berlin") is no part
      // of the town.
      const numberAt = tokens.findIndex(
        (t, i) =>
          i >= 1 &&
          /^\d+[a-zA-Z]?(?:-\d+[a-zA-Z]?)?$/.test(t) &&
          tokens.slice(0, i).every((w) => /^[a-zA-Z\u00C0-\u024F]/.test(w)) &&
          tokens.slice(0, i).some((w) => /^[a-zA-Z\u00C0-\u024F]{3,}$/.test(w)),
      );
      let townAt = numberAt + 1;
      while (numberAt > 0 && townAt < tokens.length && /^[0-9]{3,}(?:-[0-9]+)?$/.test(tokens[townAt])) townAt++;
      if (lastRoad >= 2 && lastRoad < lower.length - 1) {
        let cityStart = lastRoad + 1;
        // Skip address-line continuation: an `apt`/`unit`/`ste`/etc
        // marker followed by 1 alphanumeric token (the unit number).
        if (ADDRESS_LINE_PREFIX.has(lower[cityStart])) {
          cityStart++;
          if (cityStart < lower.length && /^[a-z0-9-]+$/.test(lower[cityStart])) {
            cityStart++;
          }
        }
        if (cityStart < tokens.length) {
          // A directional immediately after the road type belongs to the street
          // ("Pennsylvania Ave NW"), so offer that reading first: it is much
          // the commoner one. But a directional can also lead a city name
          // ("West Springfield"), so the un-skipped reading is offered too
          // rather than guessed away.
          if (DIRECTIONALS.has(lower[cityStart]) && cityStart + 1 < tokens.length) {
            pushPlaceHints(
              tokens.slice(cityStart + 1),
              tokens.slice(0, cityStart + 1).join(' '),
              'marked',
            );
          }
          pushPlaceHints(tokens.slice(cityStart), tokens.slice(0, cityStart).join(' '), 'marked');
        }
      } else if (numberAt > 0 && townAt < tokens.length) {
        // Without this the leading-city heuristic would propose the street name
        // as a city, and never the real city.
        pushPlaceHints(tokens.slice(townAt), tokens.slice(0, numberAt + 1).join(' '), 'numbered');
      } else if (typeFirstOrder) {
        // "1 Rue de Rivoli Paris France": the street name runs from the road
        // type to some unknowable point, so this branch emits nothing rather
        // than guessing. The trailing heuristics below produce "Paris France"
        // / "Paris", which resolves.
      } else if (/^\d/.test(tokens[0]) && lastRoad !== tokens.length - 1) {
        // Not when the query ends in a road type: "12 n main st" is a street
        // with no town after it, and "main st" is no town and state. No
        // road-type word, but the query starts with a house number: peel
        // address-shaped tokens off the front (digits, single letters /
        // directionals, ordinal-prefixed words like "11th", address-line
        // markers). What's left is the city hint. Handles "900 e 11th
        // austin" (no comma, no street suffix) → addr="900 e 11th",
        // hint="austin". Without this, the trailing- N-tokens fallback below
        // would emit ("11th austin", "900 e") and ("11th", "900 e"), and
        // neither resolves to Austin.
        let cityStart = 0;
        while (cityStart < tokens.length) {
          const t = lower[cityStart];
          const isAddressy =
            /^\d/.test(t) ||
            t.length === 1 ||
            ADDRESS_LINE_PREFIX.has(t);
          if (isAddressy) {
            cityStart++;
          } else {
            break;
          }
        }
        if (cityStart > 0 && cityStart < tokens.length) {
          pushPlaceHints(tokens.slice(cityStart), tokens.slice(0, cityStart).join(' '), 'marked');
        }
      }

      // Leading-city candidate. The trailing-N heuristic below assumes
      // city-at-end ("starbucks austin tx"), but for POI queries users
      // often write city-at-start ("Modesto High School"). Without this
      // candidate, "Modesto High School" gives only ("high school",
      // "modesto") and ("high", "modesto"), wrong mappings that iterate
      // 4 unrelated "high school" cities and pull ~165 MB of tiles.
      //
      // Skip when the first token is a stopword ("the", "a", "of", ...):
      // those match too many cities via alt_names and cascade through
      // wrong-city tile loads. "The White Horse" would otherwise emit
      // ("the", "white horse") and iterate every city with "the" in alt
      // names. Skip when the first token is a road type or address-line
      // marker (handled by other paths), and when the second is a road
      // type: then the first names the street ("Oak Street Austin",
      // "Grafton Street Dublin"), and a town called Oak or Grafton would
      // be tried before the real one.
      const STOP_WORDS = new Set([
        'the', 'a', 'an', 'of', 'and', 'or', 'in', 'at', 'on', 'by',
        'to', 'for', 'with', 'mr', 'mrs', 'ms', 'dr',
      ]);
      const firstLower = lower[0];
      if (
        tokens.length >= 3 &&
        /^[a-zA-Z]{3,}$/.test(tokens[0]) &&
        !STOP_WORDS.has(firstLower) &&
        !ROAD_TYPES.has(firstLower) &&
        !ADDRESS_LINE_PREFIX.has(firstLower) &&
        !ROAD_TYPES.has(lower[1])
      ) {
        pushIfNew(tokens[0], tokens.slice(1).join(' '), 'guess');
      }

      if (tokens.length >= 3) {
        const addr = tokens.slice(0, -2).join(' ');
        // Through pushPlaceHints, not raw pushIfNew: emitting tokens[len-2]
        // directly leaks the bare first token of a compound place ("Port" for
        // "Port Elizabeth") past the suppression that every other branch
        // respects. Going through the helper also strips the postcode and
        // state code ("starbucks austin tx" -> "austin").
        pushPlaceHints(tokens.slice(-2), addr, 'plain');
        // The trailing single token is tried too: a POI query like "the white
        // horse london" otherwise proposes "horse london" and "horse" and never
        // "london", the one hint that resolves. Alphabetic only: a trailing
        // postcode ("... austin 78701") must not become a hint.
        const last = tokens[tokens.length - 1];
        if (/^[a-zA-Z\u00C0-\u024F'-]+$/.test(last)) {
          pushIfNew(last, tokens.slice(0, -1).join(' '), 'guess');
        }
      } else {
        pushIfNew(
          tokens[tokens.length - 1],
          tokens.slice(0, -1).join(' '),
          'plain',
        );
        // The town written first ("modesto starbucks", "sacramento capitol"), a word as the
        // leading-city one above is, before a word that could be a place's.
        if (
          /^[a-zA-Z\u00C0-\u024F]{3,}$/.test(tokens[0]) &&
          !STOP_WORDS.has(firstLower) &&
          !ROAD_TYPES.has(firstLower) &&
          !ADDRESS_LINE_PREFIX.has(firstLower) &&
          !/^\d/.test(tokens[1]) &&
          isLongEnough(tokens[1]) &&
          !looksLikeStreetFragment(tokens[1])
        ) {
          pushIfNew(tokens[0], tokens[1], 'leading');
        }
      }
    }
  }
  return candidates;
}

// Haversine distance in km between two lat/lng pairs.
function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Expand-to-city (web): resolve the city at `near` and load its whole tile set,
 * then search across them. Precise path = reverse-geocode the center → city name
 * → cities-tier tile_ids; fallback = the focus tile + 8 neighbors (over-covers
 * any locality). Mirrors the Android cityWideSearch; the enriched POI tiles ride
 * along via ensureTileLoaded.
 */
async function cityWideSearch(
  q: string,
  limit: number,
  near: { lat: number; lng: number },
  onProgress: SmartSearchOptions['onProgress'],
  isCancelled: () => boolean,
): Promise<SmartSearchResults> {
  let scope: { name: string; admin1: string; admin1Name?: string; countryCode: string } | null = null;
  // The city's own precision-4 cells, used to keep results inside the city.
  let scopeTiles: Set<string> | null = null;
  const rev = await geocodingService.reverseGeocode(near.lat, near.lng).catch(() => null);
  const cityName = rev?.city?.trim();
  if (cityName) {
    const matches = await geocodingService
      .searchCities(cityName, TOWNS_AROUND, true, { at: near, typing: false })
      .catch(() => [] as CityResult[]);
    const top = townHere(matches, near);
    if (top && top.tileIds && top.tileIds.length > 0) {
      scope = { name: top.name, admin1: top.admin1, admin1Name: top.admin1Name, countryCode: top.countryCode };
      scopeTiles = new Set(top.tileIds);
      onProgress?.(scope);
      await Promise.all(
        top.tileIds.map((id) => geocodingService.ensureTileLoaded(id).catch(() => false)),
      );
    }
  }
  if (isCancelled()) return { ...EMPTY, cancelled: true };
  if (!scope) {
    // No resolvable city (rural/unincorporated) → focus tile + 8 neighbors,
    // which over-covers any locality. Generic "your area" label.
    scope = { name: 'your area', admin1: '', countryCode: '' };
    onProgress?.(scope);
    const t = geocodingService.findTileForCoordinates(near.lat, near.lng);
    if (t) {
      await geocodingService.ensureTileAndNeighborsLoaded(t.tileId).catch(() => new Set<string>());
    }
  }
  onProgress?.(null);
  if (isCancelled()) return { ...EMPTY, cancelled: true };
  // Drop a (possibly mistyped) trailing city hint for the local search.
  const local = (q.split(',')[0] || q).trim() || q;
  const hits = await geocodingService.search(local, limit * 3, near).catch(() => [] as GeocodingResult[]);
  // search() is global over every loaded tile, so a "whole city" search would
  // otherwise surface same-name hits from unrelated regions that happen to be
  // loaded for other map markers (e.g. circle members in another state) under
  // this city's header. Restrict to the city's own cells: a hit is in-city iff
  // its geohash-4 is one of the city's tile_ids (== exactly the set we
  // loaded). Empty then means "nothing in this city". The rural neighbor
  // fallback has no tile set, so it keeps every hit.
  const inScope = scopeTiles
    ? hits.filter((h) => scopeTiles!.has(encodeGeohash(h.lat, h.lng, 4)))
    : hits;
  // Proximity-rank to the map center so the nearest match tops the list.
  const ranked = [...inScope].sort(
    (a, b) =>
      haversineKm(near, { lat: a.lat, lng: a.lng }) - haversineKm(near, { lat: b.lat, lng: b.lng }),
  );
  return {
    addresses: ranked.slice(0, limit),
    cities: [],
    scopedTo: scope,
    cancelled: false,
    fallbackTried: true,
  };
}

export async function smartSearch(
  query: string,
  opts: SmartSearchOptions = {},
): Promise<SmartSearchResults> {
  const result = await searchOnce(query, opts);
  if (result.cancelled) return result;
  // Nothing found by the wider search: the place may be a well-known one, and the lists of them download in the
  // background for the next search (on an unmetered connection, now or later; service.fetchLandmarksAfterMiss).
  if (result.addresses.length === 0 && result.cities.length === 0 && (opts.allowFallback ?? true) && isLongEnough(query.trim())
    && !geocodingService.isUnavailable()) {
    geocodingService.fetchLandmarksAfterMiss?.();
  }
  // An empty answer from a geocoder that could not start is not "nothing
  // there": the box must not say "No places found" for a city it never looked
  // in.
  if (result.addresses.length === 0 && result.cities.length === 0 && geocodingService.isUnavailable()) {
    return { ...result, unavailable: true };
  }
  // The area on screen held back on a metered connection: say so, so the UI
  // can offer it, as Android does.
  const ref = opts.focus ?? opts.near;
  if (opts.allowAreaLoad === false && !opts.cityWide && wouldSearchArea(query.trim(), ref, opts.allowFallback ?? true)) {
    return { ...result, areaHeldBack: true };
  }
  return result;
}

/** The cells of the area on the map: the manifest's tile under `ref` and the eight around it. */
function areaCells(ref: { lat: number; lng: number }): string[] {
  const centre = geocodingService.findTileForCoordinates(ref.lat, ref.lng)?.tileId ?? encodeGeohash(ref.lat, ref.lng, 4);
  return [centre, ...geohashNeighbors(centre)];
}

/** The area on screen a search of `q` from `ref` reads, or null for none. */
function wouldSearchArea(q: string, ref: { lat: number; lng: number } | undefined, allowFallback: boolean): AreaOnScreen | null {
  return ref && allowFallback && !q.includes(',') ? areaOnScreen(ref) : null;
}

async function searchOnce(
  query: string,
  opts: SmartSearchOptions,
): Promise<SmartSearchResults> {
  const {
    limit = 6,
    onProgress,
    isCancelled = () => false,
    near,
    focus,
    allowFallback = true,
    cityWide = false,
    allowAreaLoad = true,
    onPhase,
  } = opts;
  const farther = opts.farther ?? (allowAreaLoad ? 'auto' : 'held');
  const q = query.trim();
  if (!q) return { ...EMPTY };

  // Expand-to-city: broaden to the whole city at `near` (the "search the whole
  // city" control): resolve the city and load its full tile set, then search.
  if (cityWide && near) {
    return cityWideSearch(q, limit, near, onProgress, isCancelled);
  }

  const ref = focus ?? near;

  // Step 1: direct address/POI search against tiles already loaded.
  // Cheap: in-memory SQL on whichever tiles the user has previously
  // touched. If this finds anything, we return without running the city
  // search at all. That avoids the parallel-call cascade where a query
  // like "the white horse" returns a POI from the user's loaded Austin
  // tile (good) but also triggers searchCities to pull
  // tier1+tier2+tier3 (~37 MB) looking for a city named "the white
  // horse", which doesn't exist.
  //
  // `ref` is what the person is looking at (the map's centre), else where they
  // are. Rows nearest it come first (rankNearby): the worker returns them in
  // tile order, so a match in a tile loaded for a member in another state
  // could top the list. On Enter, `area` is the area on screen, searched
  // before a town taken from the query's own words. A query that names its
  // town after a comma ("1 Infinite Loop, Cupertino") means that town, so it
  // has no area.
  const found = await geocodingService
    .search(q, ref ? limit * 3 : limit, ref)
    .catch(() => [] as GeocodingResult[]);
  if (isCancelled()) return { ...EMPTY, cancelled: true };
  // A query that names its town after a comma means that town: a row loaded for somewhere else that only holds its words
  // ("Capitol Regency Llc Dba Hyatt Regency Sacramento", in San Francisco, for "capitol, sacramento") answers only when it
  // is in the area on the map, as Android keeps its loaded rows to the screen; else the town is searched.
  const here = q.includes(',') && ref ? areaCells(ref) : null;
  const cached = here ? found.filter((r) => here.some((cell) => encodeGeohash(r.lat, r.lng, cell.length) === cell)) : found;
  const area = allowAreaLoad ? wouldSearchArea(q, ref, allowFallback) : null;
  // On a metered connection the area's own cell is searched still, no part of it larger than METERED_AREA_BYTES, as the
  // phones search it; the cells around it wait, and the answer offers them (areaHeldBack).
  const meteredArea = allowAreaLoad ? null : wouldSearchArea(q, ref, allowFallback);
  if (cached.length > 0) {
    const ranked = ref ? rankNearby(cached, q, ref) : cached;
    // Towns as well, from the city tiers already cached: "Hamburg" over San
    // Francisco matches only "Hamburger…" places there, and the town has to
    // show. Cached tiers only (`false`): the cascade of tier downloads the
    // comment above guards against never starts here.
    const cities = await geocodingService
      .searchCities(q, 6, false, { at: ref })
      .catch(() => [] as CityResult[]);
    if (isCancelled()) return { ...EMPTY, cancelled: true };
    // On Enter the area on screen is searched as well, whatever is loaded: the
    // loaded matches may all be near a member somewhere else ("Safeway" over a
    // town with nothing loaded), or be an Overture row carrying a landmark's
    // name km from it while the place itself is in a POI tile not loaded yet.
    // Nothing already loaded is downloaded again.
    if ((area || meteredArea) && ref) {
      const onScreen = area ? await searchArea(q, area, isCancelled, ref) : await searchCellWithin(q, meteredArea!, isCancelled, ref);
      if (onScreen === null) return { ...EMPTY, cancelled: true };
      return {
        addresses: rankNearby(mergeRows(onScreen, ranked), q, ref).slice(0, limit),
        cities,
        scopedTo: null,
        cancelled: false,
        fallbackTried: true,
      };
    }
    return {
      addresses: ranked.slice(0, limit),
      cities,
      scopedTo: null,
      cancelled: false,
      fallbackTried: false,
    };
  }

  // Step 2: only run city search when direct came back empty. This is the path
  // where city suggestions are useful, e.g. user typed "Hickman, CA" and we
  // want to surface the city as a tappable row. `allowFallback` is passed
  // through: without it this step downloads the city tiers (up to 18.3 MB, four
  // blocking fetches) on the typing path, before the gate below that exists to
  // prevent that. On a miss it still searches tiers already cached, so
  // suggestions keep working without a download per keystroke pause.
  const cities = await geocodingService
    .searchCities(q, 6, allowFallback, { at: ref })
    .catch(() => [] as CityResult[]);
  if (isCancelled()) return { ...EMPTY, cancelled: true };
  if (cities.length > 0) {
    return {
      addresses: [],
      cities,
      scopedTo: null,
      cancelled: false,
      fallbackTried: false,
    };
  }

  // The smart-fallback path is the only place that downloads tiles
  // synchronously based on the user's query. Gate it so the
  // typing-debounce path doesn't trigger fetches: the caller passes
  // allowFallback=true on Enter to opt in.
  if (!allowFallback) {
    return {
      addresses: [],
      cities: [],
      scopedTo: null,
      cancelled: false,
      fallbackTried: false,
    };
  }

  // Step 3: smart fallback. 3a. The area on screen first (see `ref` above); on a metered
  // connection its own cell.
  if ((area || meteredArea) && ref) {
    const onScreen = area ? await searchArea(q, area, isCancelled, ref) : await searchCellWithin(q, meteredArea!, isCancelled, ref);
    if (onScreen === null) return { ...EMPTY, cancelled: true };
    if (onScreen.length > 0) {
      return {
        addresses: rankNearby(onScreen, q, ref).slice(0, limit),
        cities: [],
        scopedTo: null,
        cancelled: false,
        fallbackTried: true,
      };
    }
  }

  // A well-known place the query names, before its words are read as an address in a town: "golden
  // gate bridge" is not "gate bridge" in Golden, CO. Only a place it names outright
  // (namesLandmark); one whose name merely starts with it, or nearly is it, comes last, when
  // nothing else is found. Not for a query that starts with a house number, which is an address.
  // The list downloads only where the area may (allowAreaLoad), as on Android.
  const landmarkShaped = !/^[0-9]/.test(q);
  let landmarks: CityResult[] = [];
  if (landmarkShaped) {
    // Not a business: of a shop's or a café's name a nearer branch is meant (isBusiness).
    landmarks = ((await Promise.resolve(geocodingService.searchLandmarks?.(q, limit, { at: ref, nearly: false }, allowAreaLoad))
      .catch(() => [] as CityResult[])) ?? []).filter((place) => !isBusiness(place));
    if (isCancelled()) return { ...EMPTY, cancelled: true };
    const named = namedLandmarks(q, landmarks);
    if (named.length > 0) {
      return { addresses: named.map(asPlaceRow), cities: [], scopedTo: null, cancelled: false, fallbackTried: true, ordered: true };
    }
  }

  // 3b. A town taken from the query.
  const candidates = buildSmartCandidates(q);
  let triedScope: { name: string; admin1: string; admin1Name?: string; countryCode: string } | null = null;
  // A town the query names was searched and missed: one the words around it make an address in (after a comma, a road
  // type or a house number) that is called what was typed or follows a comma. Not a town read from where a word stands
  // ("micke grove" as "micke" in Grove, OK), nor one the words only led to ("1 infinite loop" read as house 1 in a town
  // like "infinite loop").
  let namedTownMissed = false;
  const townsFor = (hint: string) => geocodingService.searchCities(hint, TOWNS_TRIED, true, { at: ref, typing: false });

  // The towns in turn, for the rest of the query: an answer, or null to go on.
  const searchTowns = async (matches: CityResult[], addressPart: string, kind: AddressHint['kind']): Promise<SmartSearchResults | null> => {
    // Try each candidate city in rank order until one yields an
    // address. Without this loop, an ambiguous hint that picks the
    // wrong city as matches[0] would never recover even when the
    // right answer is matches[1].
    for (const top of matches) {
      if (isCancelled()) return { ...EMPTY, cancelled: true };
      if (!top.tileId) continue;

      const scope = {
        name: top.name,
        admin1: top.admin1,
        admin1Name: top.admin1Name,
        countryCode: top.countryCode,
      };
      onProgress?.(scope);

      // The city's tiles: the shard's tiles for the term (exactly the ones that
      // hold it) or else the index's tile_ids (the 3 nearest its centre; up to
      // 12 for a sprawling city, and a dense tile is 50+ MB), and always the
      // city's own cell and its eight neighbours, through the bounded loader
      // the area search uses. The index's tile_ids leave out a split cell: San
      // Francisco's list has no 9q8y child and Cupertino's ('9q95,9q9m') no
      // 9q9h one. On those alone "anything, San Francisco" would never search
      // downtown, nor would "1 Infinite Loop, Cupertino" be found (labelled San
      // Jose in the address data, so not in Cupertino's shard). The cell is
      // resolved from the city's own point through the manifest, so a split or
      // a rebuild since the index was made is followed.
      const centre = geocodingService.findTileForCoordinates(top.lat, top.lng)?.tileId ?? top.tileId;
      const [indexedTileIds, around] = await Promise.all([
        top.hasShard
          ? geocodingService.lookupCityShardTiles(top.geonameId, addressPart)
          : Promise.resolve([] as string[]),
        geocodingService.ensureTileAndNeighborsLoaded(centre).catch(() => new Set<string>()),
      ]);
      if (isCancelled()) return { ...EMPTY, cancelled: true };

      const indexed = indexedTileIds.length > 0 ? indexedTileIds : (top.tileIds ?? []).slice(0, 3);
      const loaded = await Promise.all(
        indexed.map((id) =>
          geocodingService.ensureTileLoaded(id).then((ok) => (ok ? id : null)),
        ),
      );
      if (isCancelled()) return { ...EMPTY, cancelled: true };
      // The town's own cells first: the worker keeps one row per name and
      // town, the first it reads, so a chain's store nearest the centre is
      // the one kept ("Safeway, San Francisco": 2.2 km from the centre, not
      // 6.4).
      const scopedTileIds = [...new Set([
        ...around,
        ...loaded.filter((id): id is string => id !== null),
      ])];
      if (scopedTileIds.length === 0) continue;

      // Fetch more than `limit` so the post-search ranker has slack to
      // reorder: without this we'd accept whatever 6
      // tile-iteration-order rows came back first. As many as the area
      // search asks for, since the city's own cells are searched too.
      const scoped = await geocodingService.searchInTiles(addressPart, AREA_ROWS, scopedTileIds, { lat: top.lat, lng: top.lng });
      if (isCancelled()) return { ...EMPTY, cancelled: true };
      // The well-known places in the town that the words name: other geocoders rank by how well the
      // words match, then by how well known a place is, then by distance. For "sacramento capitol"
      // the California State Capitol comes before the Capitol Plaza Building, which is nearer the
      // town's point. Not for an address.
      const known = /^[0-9]/.test(addressPart)
        ? []
        : ((await Promise.resolve(geocodingService.landmarksIn?.(addressPart, { lat: top.lat, lng: top.lng }, allowAreaLoad))
            .catch(() => [] as CityResult[])) ?? [])
            .filter((place) => namesEveryWord(place.name, addressPart) && inTownCells(place, top, scopedTileIds));
      if (isCancelled()) return { ...EMPTY, cancelled: true };

      if (scoped.length > 0 || known.length > 0) {
        // Ranked as Android ranks a town's rows (rankScopedResults), from the town's centre: a
        // postcode typed, how well known, how well the row matches, then a landmark's own row
        // before a viewpoint or a taxi stand named after it ("Coit Tower, San Francisco"), and a
        // chain's stores nearest first.
        const ranked = rankScopedResults(scoped, q, { lat: top.lat, lng: top.lng }, known, top.name, addressPart).slice(0, limit);
        onProgress?.(null);
        return {
          addresses: ranked,
          cities: [],
          scopedTo: scope,
          cancelled: false,
          fallbackTried: true,
        };
      }

      // This city's tiles loaded but didn't contain the address.
      // Remember the scope (for an empty-state hint) and try the
      // next ranked match.
      triedScope = scope;
      if (ADDRESS_IN_TOWN.has(kind) && (top.called || /[,\u3001\uFF0C\uFF64]/.test(q))) namedTownMissed = true;
    }
    return null;
  };

  // The towns the query marks or places, in the rule's order. One it marks or puts after a house
  // number (ADDRESS_IN_TOWN): each of the first three the town search gives that the query could
  // mean (townsMeant), "854 i st, hickman" after Hickman, KY. One read from where a word stands:
  // the first only, as on Android and iOS; going on down the list would take Grover Beach for
  // "grove" in "micke grove", and Salon-de-Provence for "pink salon". Then the guesses
  // (pickGuesses), looked up only now: earlier, "home depot modesto" would try Home, WA and Depot
  // Hill in Queensland before Modesto, and "pinks hot dogs" would take Hot, in Albania, for a town.
  const placed = candidates.filter((c) => c.kind !== 'guess');
  const done = new Set<AddressHint>();
  for (const candidate of placed) {
    if (done.has(candidate)) continue;
    done.add(candidate);
    const { hint, address: addressPart, kind } = candidate;
    if (!hint || !addressPart) continue;
    const towns = await townsFor(hint);
    const matches = await townsMeant(ADDRESS_IN_TOWN.has(kind) ? towns : towns.slice(0, 1), kind, addressPart);
    if (isCancelled()) return { ...EMPTY, cancelled: true };
    // A plain town that is only the start of its name gives way to the town written first:
    // otherwise "sacramento capitol" searches Capitola, and finds "205 Sacramento" there.
    const lead = kind === 'plain' && matches[0]?.called !== true ? placed.find((c) => c.kind === 'leading') : undefined;
    if (lead && !done.has(lead)) {
      done.add(lead);
      const first = await townsMeant(await townsFor(lead.hint), 'leading', lead.address);
      if (isCancelled()) return { ...EMPTY, cancelled: true };
      const found = await searchTowns(first, lead.address, 'leading');
      if (found) return found;
    }
    const found = await searchTowns(matches, addressPart, kind);
    if (found) return found;
  }
  const guesses: { address: string; town: CityResult | undefined }[] = [];
  for (const { hint, address } of candidates.filter((c) => c.kind === 'guess')) {
    guesses.push({ address, town: (await townsFor(hint))[0] });
    if (isCancelled()) return { ...EMPTY, cancelled: true };
  }
  for (const { address, town } of pickGuesses(guesses)) {
    const found = await searchTowns([town], address, 'guess');
    if (found) return found;
  }

  // Nothing in a town or on the map: a well-known place whose name starts with what was typed ("golden gate").
  const starting = landmarkShaped ? landmarks.filter((place) => startsLandmark(q, place)) : [];
  if (starting.length > 0) {
    onProgress?.(null);
    return { addresses: starting.map(asPlaceRow), cities: [], scopedTo: null, cancelled: false, fallbackTried: true };
  }

  // Then the cells the worldwide name index names for the words, when the query named no town (a miss in a town it named
  // is the answer; a town it only led to or guessed at is not one): "zuni cafe" with the map on Modesto, "1 infinite
  // loop", "94133". Android's and iOS's alike.
  if (!namedTownMissed) {
    const named = await searchNamedCells(q, limit, ref, allowAreaLoad, isCancelled);
    if (named === null) return { ...EMPTY, cancelled: true };
    if (named.length > 0) {
      onProgress?.(null);
      return { addresses: named, cities: [], scopedTo: null, cancelled: false, fallbackTried: true };
    }
  }

  // Last, when no well-known place is called anything like it, the ones nearly called it ("eifel tower").
  if (landmarkShaped && landmarks.length === 0) {
    const nearly = ((await Promise.resolve(geocodingService.searchLandmarks?.(q, limit, { at: ref, nearly: true }, false))
      .catch(() => [] as CityResult[])) ?? []).filter((place) => !isBusiness(place));
    if (isCancelled()) return { ...EMPTY, cancelled: true };
    if (nearly.length > 0) {
      onProgress?.(null);
      return { addresses: nearly.map(asPlaceRow), cities: [], scopedTo: null, cancelled: false, fallbackTried: true };
    }
  }

  // Farther away (farther.ts): a place, not an address, that no town the query named missed, in the
  // place files of the two rings of tiles beyond the area around the map, ring 2 first. By itself
  // where the area may load, within FARTHER_BYTES; on a metered connection only once asked
  // (fartherHeldBack offers it). Android's and iOS's alike, after their whole-city step.
  if (landmarkShaped && !namedTownMissed && focus) {
    onProgress?.(null);
    if (farther === 'held') {
      return { addresses: [], cities: [], scopedTo: triedScope, cancelled: false, fallbackTried: true, fartherHeldBack: true };
    }
    onPhase?.('farther');
    const rows = await searchFarther(q, limit, focus, farther, isCancelled);
    onPhase?.(null);
    if (rows === null) return { ...EMPTY, cancelled: true };
    if (rows.length > 0) {
      return { addresses: rows, cities: [], scopedTo: null, cancelled: false, fallbackTried: true, farther: true };
    }
  }

  onProgress?.(null);
  return {
    addresses: [],
    cities: [],
    scopedTo: triedScope,
    cancelled: false,
    fallbackTried: true,
  };
}

/**
 * The farther-away step: each ring's place files loaded (the area's tiles first marked as just used, as the area search
 * marks them, so that the rings close older tiles first past the worker's 30) and searched, ring 2 first, ring 3 only
 * when ring 2 found nothing; the rows ranked as the area's are, nearest first. Null when a newer search started.
 */
async function searchFarther(
  q: string,
  limit: number,
  at: { lat: number; lng: number },
  mode: 'auto' | 'asked',
  isCancelled: () => boolean,
): Promise<GeocodingResult[] | null> {
  const rings = geocodingService.fartherRings?.(at.lat, at.lng) ?? [];
  if (rings.every((ring) => ring.length === 0)) return [];
  const centre = geocodingService.findTileForCoordinates(at.lat, at.lng)?.tileId;
  if (centre) await geocodingService.touchArea(centre).catch(() => {});
  // One budget for both rings: FARTHER_BYTES in all by itself; once asked, no part over METERED_PART_BYTES.
  const budget = mode === 'auto' ? { remaining: FARTHER_BYTES, declined: [] as string[] } : null;
  for (const ring of rings) {
    if (isCancelled()) return null;
    if (ring.length === 0) continue;
    const loaded = await geocodingService
      .ensurePlaceTilesLoadedWithin(ring, mode === 'asked' ? METERED_PART_BYTES : null, budget)
      .catch(() => [] as string[]);
    if (isCancelled()) return null;
    if (loaded.length === 0) continue;
    const rows = await geocodingService
      .searchInTiles(q, AREA_ROWS, loaded.map((id) => `poi_${id}`), at)
      .catch(() => [] as GeocodingResult[]);
    if (isCancelled()) return null;
    if (rows.length > 0) return rankNearby(rows, q, at).slice(0, limit);
  }
  return [];
}

/** Towns searched for an address, in the order the town search gives them. */
const TOWNS_TRIED = 3;

/**
 * The readings that make the words around a town an address in it: after a comma, a road type or a house number, and
 * the last of three or more parts. A miss in such a town keeps the name index out (smartSearch); one read from where a
 * word stands (plain, leading, guess) does not. Android's ADDRESS_IN_TOWN and iOS's addressInTown.
 */
const ADDRESS_IN_TOWN = new Set<AddressHint['kind']>(['marked', 'numbered', 'last']);

/**
 * The cells the worldwide name index names for `q` (at most NAMED_CELLS), loaded and searched: for a query that names no
 * town and finds nothing on the map. On a metered connection a part loads only within METERED_AREA_BYTES, as the area on
 * the map does. A postcode alone (looksLikePostcode) is its area, the middle of its addresses, when they hold it. Null
 * when the search was replaced meanwhile. Android's searchNamedCells.
 */
async function searchNamedCells(
  q: string,
  limit: number,
  ref: { lat: number; lng: number } | undefined,
  allowAreaLoad: boolean,
  isCancelled: () => boolean,
): Promise<GeocodingResult[] | null> {
  const cells = (await Promise.resolve(geocodingService.nameIndexCells?.(q, ref ?? null, homeCountry(), NAMED_CELLS))
    .catch(() => [] as string[])) ?? [];
  if (isCancelled()) return null;
  if (cells.length === 0) return [];
  const loaded = (await Promise.all(cells.map((id) =>
    (allowAreaLoad ? geocodingService.ensureTileLoaded(id) : geocodingService.ensureTileLoadedWithin(id, METERED_AREA_BYTES))
      .then((ok) => (ok ? id : null), () => null),
  ))).filter((id): id is string => id !== null);
  if (isCancelled()) return null;
  if (loaded.length === 0) return [];
  if (looksLikePostcode(q)) {
    const area = await Promise.resolve(geocodingService.postcodeArea?.(q, loaded)).catch(() => null);
    if (isCancelled()) return null;
    if (area) return [area];
  }
  const rows = await geocodingService.searchInTiles(q, AREA_ROWS, loaded, ref ?? null).catch(() => [] as GeocodingResult[]);
  if (isCancelled()) return null;
  // Ranked as a town's rows are (rankScopedResults: postcode, how well known, the SDK's confidence, how much of a name the
  // words cover, then the nearest the map, or the first cell without one).
  const from = ref ?? decodeGeohash(cells[0]);
  return rankScopedResults(rows, q, { lat: from.lat, lng: from.lng }).slice(0, limit);
}

/**
 * How well a town the query doesn't mark has to stand (CityResult.standing) to be searched: as many
 * people as it is kilometres away at home, or ten times as many abroad. From Modesto, Hot in Albania
 * (1,473 people, 10,000 km) stands at -0.8, Štore in Slovenia at -0.6, Best in the Netherlands at 0.5,
 * Modesto at 6.3. Measured on the lists from six homes, it loses no town people type near where they
 * live and no nickname (nyc, philly, vegas, atl); words that name a big or near town (Orange, Union,
 * Reading) no floor tells from a town.
 */
export const TOWN_FLOOR = 1;

/**
 * Is [town] one the word could mean, placed as [kind] says: a marked town always; a plain one when it
 * is called the word or a name of it begins with it or is it ("nyc") and it stands at TOWN_FLOOR; any
 * other only when it is called the word and stands there (townsMeant asks more of a town written first
 * and less of one after a house number). Android's and iOS's cityCorroborates alike.
 */
export function couldMean(town: CityResult, kind: AddressHint['kind']): boolean {
  if (kind === 'marked') return true;
  const stands = (town.standing ?? -Infinity) >= TOWN_FLOOR;
  return kind === 'plain' ? (town.matchRank ?? 4) <= 2 && stands : town.called === true && stands;
}

/**
 * Whether [town]'s address index (its shard) holds [address]: "capitol" in Sacramento's, "unter den
 * linden" in Berlin's. A town without one holds nothing.
 */
async function holds(town: CityResult, address: string): Promise<boolean> {
  if (!town.hasShard) return false;
  const tiles = await Promise.resolve(geocodingService.lookupCityShardTiles(town.geonameId, address)).catch(() => []);
  return (tiles ?? []).length > 0;
}

/**
 * The [towns] the word could mean, placed as [kind] says (couldMean), in their order. A town written
 * first must also hold the rest of the query in its address index: "home depot" never searches Home, WA,
 * which has none. So must the last part's: "new mexico" names no town, and its towns' index entries
 * would take Albuquerque. A town after a house number that the word doesn't name outright, as a misspelt
 * one ("berln"), or that stands low, is taken when its index holds the street: Bar, Montenegro, holds no
 * "studio" for "studio 54 bar". Android's and iOS's alike.
 */
export async function townsMeant(towns: CityResult[], kind: AddressHint['kind'], address: string): Promise<CityResult[]> {
  const meant: CityResult[] = [];
  for (const town of towns) {
    const could = couldMean(town, kind);
    const checked = kind === 'leading' || kind === 'last';
    if (checked ? could && (await holds(town, address)) : could || (kind === 'numbered' && (await holds(town, address)))) {
      meant.push(town);
    }
  }
  return meant;
}

/**
 * The guesses to search, in order: each with the town the town search puts first for its word, when
 * couldMean takes it; the best-placed first, ties in the rule's order. Android's and iOS's pickGuesses
 * alike.
 */
export function pickGuesses(guesses: { address: string; town: CityResult | undefined }[]): { address: string; town: CityResult }[] {
  return guesses
    .filter((g): g is { address: string; town: CityResult } => g.town !== undefined && couldMean(g.town, 'guess'))
    .sort((a, b) => (b.town.standing ?? 0) - (a.town.standing ?? 0));
}
/** Towns the one on screen is picked from. */
const TOWNS_AROUND = 6;

/** Which town of a name is at a point: the nearest called that, whatever its size. */
function townHere(towns: CityResult[], at: { lat: number; lng: number }): CityResult | undefined {
  const called = towns.filter((c) => (c.matchRank ?? 0) <= 1);
  return [...(called.length > 0 ? called : towns)].sort((x, y) => haversineKm(at, x) - haversineKm(at, y))[0];
}

/**
 * The area on screen: the tile under the reference point and its eight
 * neighbours, and the cells beyond them within 10 km whose enriched POI tiles
 * are read too (geocodingService.poiRingTileIds).
 */
interface AreaOnScreen {
  /** The manifest's tile under the point, at whatever precision it is held there. */
  centre: string;
  /** The tiles whose POI tiles only are read, nearest first. */
  ring: string[];
}

function areaOnScreen(ref: { lat: number; lng: number }): AreaOnScreen | null {
  const tile = geocodingService.findTileForCoordinates(ref.lat, ref.lng);
  if (!tile) return null;
  return { centre: tile.tileId, ring: geocodingService.poiRingTileIds(ref.lat, ref.lng, tile.tileId) };
}

/**
 * How many rows the area search asks the worker for. It cuts in tile order
 * before anything is ranked, so the area's own cut must leave the ranking
 * every candidate a landmark query has (44 rows for "twin peaks" around
 * Market Street), not 18.
 */
const AREA_ROWS = 100;

/**
 * Load the area on screen the bounded way the rest of the search does (the
 * centre tile unconditionally, its neighbours on a shared byte budget, the
 * ring's POI tiles on one of their own; nothing downloaded twice), and search
 * only it, its enriched POI tiles included: given bare cell ids the worker
 * reads only each combined tile's own POIs. Searching only the area also keeps
 * matches in tiles loaded elsewhere from filling the worker's result cap. Null
 * when a newer search started.
 */
async function searchArea(
  q: string,
  area: AreaOnScreen,
  isCancelled: () => boolean,
  ref?: { lat: number; lng: number },
): Promise<GeocodingResult[] | null> {
  // First mark the 3×3 tiles already loaded as just used: the ring's loads
  // close the least recently used tiles past the worker's 30, and an old
  // 3×3 tile would be closed under this very search.
  await geocodingService.touchArea(area.centre).catch(() => {});
  if (isCancelled()) return null;
  const [cells, ring] = await Promise.all([
    geocodingService.ensureTileAndNeighborsLoaded(area.centre).catch(() => new Set<string>()),
    geocodingService.ensurePoiTilesLoaded(area.ring).catch(() => [] as string[]),
  ]);
  if (isCancelled()) return null;
  if (cells.size === 0 && ring.length === 0) return [];
  const loaded = new Set(geocodingService.getLoadedTileIds());
  const ids = [
    ...Array.from(cells).flatMap((id) => (loaded.has(`poi_${id}`) ? [id, `poi_${id}`] : [id])),
    ...ring.map((id) => `poi_${id}`),
  ];
  const rows = await geocodingService
    .searchInTiles(q, AREA_ROWS, ids, ref)
    .catch(() => [] as GeocodingResult[]);
  if (isCancelled()) return null;
  return rows;
}

/**
 * How large a part of the area on the map (its area file, its places file) a search on a metered connection downloads,
 * as a compact cell: the phones' METERED_AREA_BYTES. In fourteen dense cities an area cell is at most 0.66 MB and a
 * places cell mostly under 2 MB; a few unsplit cells are larger and wait for another connection.
 */
export const METERED_AREA_BYTES = 2_000_000;

/**
 * The area's own cell only, no part of it larger than METERED_AREA_BYTES (service.ensureTileLoadedWithin), searched
 * with its places: the area on a metered connection. Null when a newer search started.
 */
async function searchCellWithin(
  q: string,
  area: AreaOnScreen,
  isCancelled: () => boolean,
  ref: { lat: number; lng: number },
): Promise<GeocodingResult[] | null> {
  const loaded = await Promise.resolve(geocodingService.ensureTileLoadedWithin?.(area.centre, METERED_AREA_BYTES)).catch(() => false);
  if (isCancelled()) return null;
  if (!loaded) return [];
  const ids = new Set(geocodingService.getLoadedTileIds());
  const cells = ids.has(`poi_${area.centre}`) ? [area.centre, `poi_${area.centre}`] : [area.centre];
  const rows = await geocodingService.searchInTiles(q, AREA_ROWS, cells, ref).catch(() => [] as GeocodingResult[]);
  return isCancelled() ? null : rows;
}

/**
 * The area's rows and the loaded ones as one list, deduplicated the way the
 * worker does it: the same address text, or the same POI name, in the same
 * locality is one place, and of a POI's copies OpenStreetMap's is kept.
 */
function mergeRows(first: GeocodingResult[], second: GeocodingResult[]): GeocodingResult[] {
  const out: GeocodingResult[] = [];
  const at = new Map<string, number>();
  for (const r of [...first, ...second]) {
    const name = r.resultType === 'poi' ? r.name ?? r.text : r.text;
    const key = `${r.resultType === 'poi' ? 'poi' : 'addr'}|${name.trim().toLowerCase()}|${(r.city ?? '').toLowerCase()}|${(r.state ?? '').toLowerCase()}|${r.resultType === 'poi' ? '' : r.postcode ?? ''}`;
    const i = at.get(key);
    if (i === undefined) {
      at.set(key, out.length);
      out.push(r);
    } else {
      // Seen far apart by either search: a chain, whichever copy is kept.
      const nameSpread = out[i].nameSpread || r.nameSpread || undefined;
      if (r.resultType === 'poi' && r.source === 'osm' && out[i].source !== 'osm') out[i] = r;
      if (nameSpread) out[i] = { ...out[i], nameSpread };
    }
  }
  return out;
}

/** Within this distance of what the person is looking at, an OpenStreetMap place named exactly as typed comes first. */
const NAMED_PLACE_KM = 10;

/**
 * Rank rows for what the person is looking at,
 * or for the town a query names:
 *   1. a row with the postcode the query names: "854 I St, Hickman, CA 95323"
 *      comes before the unrelated "854 X St" rows;
 *   2. an OpenStreetMap place named exactly as typed, within NAMED_PLACE_KM,
 *      before any other row however near: the enriched tiles hold Overture
 *      rows with a landmark's name at the wrong point ("Golden Gate Park" at
 *      Geary & Franklin, "Coit Tower" at 420 Grant Ave), and nearest-first
 *      would put them on top, a plausible place km off that nobody notices. Further
 *      away it gets no lift, so a match in a tile loaded for a member in
 *      another state never tops one on screen. Only when the name is one
 *      place: no two OpenStreetMap places of it seen more than 1 km apart,
 *      by the worker (which sees the copies its dedupe drops) or among these
 *      rows. A chain's name is many places, and lifting the one row the
 *      dedupe kept would put a store 2.2 km away over one 1 km away;
 *   3. nearest first.
 */
function rankNearby(
  rows: GeocodingResult[],
  query: string,
  ref: { lat: number; lng: number },
  /** The name to match exactly, when the query also names a town ("Coit Tower" of "Coit Tower, San Francisco"). */
  name: string = query,
): GeocodingResult[] {
  const postcode = extractPostcode(query);
  const named = namedHere(rows, name, ref);
  const sorted = [...rows].sort((a, b) => {
    if (postcode) {
      const aMatch = a.postcode === postcode;
      const bMatch = b.postcode === postcode;
      if (aMatch !== bMatch) return aMatch ? -1 : 1;
    }
    const aNamed = named(a);
    const bNamed = named(b);
    if (aNamed !== bNamed) return aNamed ? -1 : 1;
    return haversineKm(ref, a) - haversineKm(ref, b);
  });
  // One house number a road when none is typed, as in a town's rows (oneRowPerRoad).
  return oneRowPerRoad(sorted, query);
}

/**
 * Which of `rows` is an OpenStreetMap place named exactly `name`, within NAMED_PLACE_KM of `ref`,
 * when the name is one place: no two OpenStreetMap places of it seen more than 1 km apart, by the
 * worker (which sees the copies its dedupe drops) or among these rows.
 */
function namedHere(rows: GeocodingResult[], name: string, ref: { lat: number; lng: number }): (r: GeocodingResult) => boolean {
  const wanted = sameName(name);
  const osm = new Map<string, Array<{ lat: number; lng: number }>>();
  const spread = new Set<string>();
  for (const r of rows) {
    if (r.resultType !== 'poi') continue;
    const n = sameName(r.name ?? '');
    if (r.nameSpread) spread.add(n);
    if (r.source === 'osm') osm.set(n, [...(osm.get(n) ?? []), r]);
  }
  for (const n of namesSeenFarApart(osm)) spread.add(n);
  return (r) =>
    r.resultType === 'poi' && r.source === 'osm' && sameName(r.name ?? '') === wanted && !spread.has(wanted)
    && haversineKm(ref, r) <= NAMED_PLACE_KM;
}

/** How far apart a row and a well-known place may be and be one place. */
const SAME_PLACE_KM = 0.3;

/**
 * A town's rows in the order other geocoders give, as Android ranks them (SmartSearch.kt
 * rankScopedResults): how well they match (a postcode typed and carried, then the search's
 * confidence: an address that starts with the house number typed, a row on the street the words
 * name, a place before an address), how well known the place is (`known`: the lists of well-known
 * places, their popularity), how much of its name the words cover, then, of the web's own rules, an
 * OpenStreetMap place named exactly `name` nearby, then nearness to the town's point. A well-known
 * place the rows lack is added as a row of its own; one row a well-known place.
 */
export function rankScopedResults(
  rows: GeocodingResult[],
  query: string,
  scope: { lat: number; lng: number },
  known: CityResult[] = [],
  town = '',
  name: string = query,
): GeocodingResult[] {
  const queryPostcode = extractPostcode(query);
  const rowName = (r: GeocodingResult) => r.name ?? r.text.split(',')[0];
  const isPlace = (r: GeocodingResult, place: CityResult) => haversineKm(r, place) <= SAME_PLACE_KM && holdsName(rowName(r), place.name);
  const counted = known.filter((place) => countsAsKnown(place, query, town));
  const all = [...rows, ...counted.filter((place) => !rows.some((r) => isPlace(r, place))).map(asPlaceRow)];
  const popularity = all.map((r) => counted.filter((place) => isPlace(r, place)).reduce((most, place) => Math.max(most, place.population), -1));
  const coverage = all.map((r) => nameCoverage(rowName(r), query, name));
  const named = namedHere(all, name, scope);
  // A place whose name starts with the words, before addresses on a road named after it; not a station or a stop named
  // after the place, which is not it.
  const leads = placesLead(name);
  const starts = all.map((r) => leads && startsWithWords(r, name) && !known.some((place) => isPlace(r, place) && isStop(place)));
  const withPostcode = (r: GeocodingResult) => (queryPostcode !== null && r.postcode === queryPostcode ? 1 : 0);
  const order = all.map((_, i) => i).sort((a, b) =>
    withPostcode(all[b]) - withPostcode(all[a])
    || popularity[b] - popularity[a]
    || Number(starts[b]) - Number(starts[a])
    || all[b].confidence - all[a].confidence
    || coverage[b] - coverage[a]
    || Number(named(all[b])) - Number(named(all[a]))
    || haversineKm(all[a], scope) - haversineKm(all[b], scope));
  // One row a well-known place: the Champs-Élysées/Clemenceau station is in the lists three times,
  // once an entrance.
  const shown = new Set<number>();
  const kept = order
    .filter((i) => {
      const best = known.filter((place) => isPlace(all[i], place)).sort((x, y) => y.population - x.population)[0];
      if (!best) return true;
      if (shown.has(best.geonameId)) return false;
      shown.add(best.geonameId);
      return true;
    })
    .map((i) => all[i]);
  return oneRowPerRoad(kept, name);
}

/**
 * Whether `place` counts as well known in a town's ranking (rankScopedResults). A station is named after a place, and is
 * not it (its list's category, `transport:station` or `transport:bus`): it counts only when the query names it outright,
 * the town's name aside ("gare du nord paris" is Paris Gare du Nord). An airport counts as any place. Android's rule.
 */
export function countsAsKnown(place: CityResult, query: string, town: string): boolean {
  if (!isStop(place)) return true;
  const typed = new Set(plainWords(query).split(' '));
  const townWords = new Set(plainWords(town).split(' '));
  return plainWords(place.name).split(' ').filter((w) => w !== '' && !townWords.has(w)).every((w) => typed.has(w));
}

/**
 * How much of `name` the query's words cover: each of its words one of them is, or begins ("costc"
 * begins "costco"). A street type or a number in the name counts for nothing, or "F St + 10th St",
 * a crossing, would come before "921 10th Street" for "10th st sacramento". Android's rule.
 */
/** A well-known place that is a station or a stop: named after a place, it is not that place. */
function isStop(place: CityResult): boolean {
  return (place.category ?? '').split(',').some((c) => c === 'transport:station' || c === 'transport:bus');
}

/**
 * Whether the words of `query` are what a place is called rather than an address: no house number typed (no word that
 * starts with a digit) and not a road ("main street", "10th st"). Then a place whose name starts with them
 * (startsWithWords) comes before addresses on a road named after it in rankScopedResults: "micke grove" is Micke Grove
 * Park, not 11063 Micke Grove Road. Android's placesLead and iOS's alike.
 */
export function placesLead(query: string): boolean {
  const words = plainWords(query).split(' ').filter((w) => w !== '');
  return words.length > 0 && !words.some((w) => /^[0-9]/.test(w)) && !ROAD_TYPES.has(words[words.length - 1]);
}

/**
 * `row` is a place whose name starts with the words of `query`: "Micke Grove Park" for "micke grove", not "Mickey's
 * Grove". Each word whole but the last, which may still be being typed ("micke grov").
 */
export function startsWithWords(row: GeocodingResult, query: string): boolean {
  if (row.resultType !== 'poi') return false;
  const typed = plainWords(query).split(' ').filter((w) => w !== '');
  const name = plainWords(row.name ?? row.text.split(',')[0]).split(' ').filter((w) => w !== '');
  if (typed.length === 0 || typed.length > name.length) return false;
  return typed.every((t, i) => t === name[i] || (i === typed.length - 1 && t.length >= 3 && name[i].startsWith(t)));
}

/**
 * `rows` with one house number a road, the first ranked, when no house number is typed: eight house numbers on North
 * Micke Grove Road are one row. Places, addresses without a number, and the rows of a query with a number stay as they
 * are. Android's oneRowPerRoad and iOS's alike.
 */
export function oneRowPerRoad(rows: GeocodingResult[], query: string): GeocodingResult[] {
  const words = plainWords(query).split(' ').filter((w) => w !== '');
  if (words.length === 0 || words.some((w) => /^[0-9]/.test(w))) return rows;
  const seen = new Set<string>();
  return rows.filter((row) => {
    const line = plainWords(row.text.split(',')[0]).split(' ').filter((w) => w !== '');
    if (row.resultType !== 'address' || !/^[0-9]/.test(line[0] ?? '')) return true;
    let i = 0;
    while (i < line.length && /^[0-9]/.test(line[i])) i++;
    const key = `${line.slice(i).join(' ')}|${plainWords(row.city ?? '')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function nameCoverage(name: string, query: string, typing: string = query): number {
  const words = plainWords(name).split(' ').filter((w) => w !== '' && !STREET_SUFFIXES.has(w) && !/^\p{Nd}+$/u.test(w));
  if (words.length === 0) return 0;
  const typed = plainWords(query).split(' ').filter((w) => w !== '');
  // A word typed whole covers that word only: "micke" does not cover "Mickey's". The one that may still be being typed,
  // the last of `typing` (the words without the town: "costc" of "costc sacramento"), covers a word it starts.
  const partial = plainWords(typing).split(' ').filter((w) => w !== '').pop();
  return words.filter((w) => typed.some((t) => t === w || (t === partial && t.length >= 3 && w.startsWith(t)))).length / words.length;
}

/** Two names of one place: one holds the other's words, accents and punctuation aside ("State Capitol"). */
function holdsName(a: string, b: string): boolean {
  const x = plainWords(a);
  const y = plainWords(b);
  return x !== '' && y !== '' && (` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `));
}

/** `name` holds every word of `words`, each as a word or the start of one. */
export function namesEveryWord(name: string, words: string): boolean {
  const wanted = plainWords(words).split(' ').filter((w) => w !== '');
  const have = plainWords(name).split(' ');
  return wanted.length > 0 && wanted.every((w) => have.some((h) => h.startsWith(w)));
}

/** `place` lies in the town's `cells` (tile ids, at any precision), or within 15 km of it when they are not known. */
function inTownCells(place: CityResult, town: CityResult, cells: readonly string[]): boolean {
  if (cells.length === 0) return haversineKm(place, town) <= 15;
  return cells.some((cell) => cell !== '' && encodeGeohash(place.lat, place.lng, cell.length) === cell);
}

/** Lowercase words without accents or punctuation: "Champs-Élysées" is "champs elysees". */
function plainWords(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** The words of `text`, lowercased, without punctuation: "Champs-Élysées" is "champs élysées". */
function landmarkWords(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * `q` names the place outright: its name is what was typed, or the first words of it ("golden gate bridge san
 * francisco"); or the person is typing its name, two words or more and three letters into the last ("golden gate bri").
 * Not a name the query is only the start of in whole words: "home depot" is the store, not the Home Depot Center, and
 * "starbucks modesto" is never a place called "Starbucks" anything. Android's rule.
 */
export function namesLandmark(q: string, place: CityResult): boolean {
  if (place.called || (place.matchRank ?? 4) <= 1) return true;
  const typed = landmarkWords(q);
  const words = typed.split(' ');
  if (words.length < 2 || words[words.length - 1].length < 3) return false;
  return [place.name, place.asciiName].map(landmarkWords).some((n) => n.length > typed.length && n.startsWith(typed) && n[typed.length] !== ' ');
}

/** Kinds of well-known places that are businesses: a shop, a place to eat, a clinic, a bank, an office, a hotel, a bar, a works. */
const BUSINESS_KINDS = new Set(['retail', 'food', 'health', 'finance', 'professional', 'accommodation', 'nightlife', 'industry']);

/**
 * A well-known place that is a business: every kind it has is one of BUSINESS_KINDS ("Walgreens" in Seattle, "Starbucks"
 * in West Drayton). Its name is a chain's as often as its own, so the landmark step neither names nor starts it: a branch
 * nearer (the area, farther away) answers, or the name index for a name of its own. "walgreens" with the map on Sonora is
 * the one 48 km away, not Seattle's. Android's and iOS's alike.
 */
export function isBusiness(place: CityResult): boolean {
  const kinds = (place.category ?? '').split(',').map((kind) => kind.split(':')[0]).filter((kind) => kind !== '');
  return kinds.length > 0 && kinds.every((kind) => BUSINESS_KINDS.has(kind));
}

/**
 * The well-known places the query names; distance from the map counts, so the nearer one wins
 * unless the query names the town: each that namesLandmark says it names outright, and each whose
 * name, its own town's words aside, is what was typed ("San Francisco Ferry Building" for "ferry
 * building"); ordered by where they stand (CityResult.standing: size against distance from the map,
 * and home), not by how exactly the name matches, which would put Auckland's "Ferry Building" first
 * from Modesto. From Auckland, Auckland's. A query that names the town finds only that town's
 * ("ferry building auckland"). Android's and iOS's alike.
 */
export function namedLandmarks(q: string, landmarks: CityResult[]): CityResult[] {
  return landmarks
    .map((place, i) => ({ place, i }))
    .filter(({ place }) => namesLandmark(q, place) || namedInItsTown(q, place))
    .sort((a, b) => (b.place.standing ?? 0) - (a.place.standing ?? 0) || a.i - b.i)
    .map(({ place }) => place);
}

/** The place's name, its own town's words aside, is what was typed: "San Francisco Ferry Building" for "ferry building". */
export function namedInItsTown(q: string, place: CityResult): boolean {
  const town = new Set(plainWords(place.admin1Name ?? '').split(' ').filter((w) => w !== ''));
  if (town.size === 0) return false;
  const typed = plainWords(q).split(' ').filter((w) => w !== '');
  const rest = plainWords(place.name).split(' ').filter((w) => w !== '' && !town.has(w));
  return typed.length > 0 && rest.length === typed.length && rest.every((w, i) => w === typed[i]);
}

/** The place's name starts with what was typed, in whole words or not: "golden gate", Golden Gate Park. */
export function startsLandmark(q: string, place: CityResult): boolean {
  if (namesLandmark(q, place)) return true;
  const typed = landmarkWords(q);
  return [place.name, place.asciiName].map(landmarkWords).some((n) => n.startsWith(typed));
}

/** A well-known place as a place row: its name, and the town it is in. */
export function asPlaceRow(place: CityResult): GeocodingResult {
  return {
    text: place.admin1Name ? `${place.name}, ${place.admin1Name}` : place.name,
    lat: place.lat,
    lng: place.lng,
    resultType: 'poi',
    confidence: 1,
    name: place.name,
    city: place.admin1Name || undefined,
    country: place.countryCode,
  };
}

/**
 * Pull a postcode-shaped token out of the query for ranking. Treats any
 * 3+-digit token as a postcode, optionally followed by '-<digits>' for
 * US ZIP+4. Returns the first such match (queries rarely contain
 * multiple postcodes).
 */
function extractPostcode(query: string): string | null {
  for (const tok of query.split(/[\s,]+/)) {
    if (/^\d{3,}(?:-\d+)?$/i.test(tok)) return tok;
  }
  return null;
}
