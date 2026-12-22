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
 * A list of well-known places in the published layout: the town lists' `cities`, `cities_fts`,
 * `metadata`, with `popularity`, `category`, `region`, `locality`, `wikidata`, `source_id`. For
 * tests.
 */
export type LandmarkRow = [id: number, name: string, alt: string, cc: string, lat: number, lng: number, popularity: number, category: string, region: string, locality: string];

export const LANDMARK_ROWS: LandmarkRow[] = [
  [101, 'Eiffel Tower', 'Tour Eiffel, Eiffelturm', 'FR', 48.8584, 2.2945, 79200, 'education,entertainment', 'Paris', 'Paris'],
  [102, 'Golden Gate Bridge', '', 'US', 37.8199, -122.4783, 60000, 'transport', 'California', 'San Francisco'],
  [103, 'Golden Gate Park', '', 'US', 37.7694, -122.4862, 40000, 'recreation', 'California', 'San Francisco'],
  [104, 'California State Capitol', '', 'US', 38.5767, -121.4936, 13200, 'government', 'California', 'Sacramento'],
  [105, 'Champs-Élysées - Clemenceau', '', 'FR', 48.8675, 2.3141, 10000, 'transport,transport:public,transport:station,transport:rail', 'Île-de-France', ''],
];

export function landmarkSql(rows: LandmarkRow[] = LANDMARK_ROWS): string {
  const values = rows
    .map(([id, name, alt, cc, lat, lng, pop, category, region, locality]) =>
      `(${id}, '${name.replace(/'/g, "''")}', '${name.replace(/'/g, "''")}', '${alt}', '${cc}', '', ${lat}, ${lng}, ${pop}, '', '', 'u09t', '', 0, ${pop}, '${category}', '${region.replace(/'/g, "''")}', '${locality}', '', 'osm:${id}')`)
    .join(',\n');
  return `CREATE TABLE cities (geoname_id INTEGER PRIMARY KEY, name TEXT NOT NULL, ascii_name TEXT NOT NULL,
      alt_names TEXT NOT NULL DEFAULT '', country_code TEXT NOT NULL, admin1 TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
      population INTEGER NOT NULL, own_names TEXT NOT NULL DEFAULT '', lang_names TEXT NOT NULL DEFAULT '', tile_id TEXT NOT NULL,
      tile_ids TEXT NOT NULL DEFAULT '', has_shard INTEGER NOT NULL DEFAULT 0, popularity INTEGER NOT NULL,
      category TEXT NOT NULL DEFAULT '', region TEXT NOT NULL DEFAULT '', locality TEXT NOT NULL DEFAULT '',
      wikidata TEXT NOT NULL DEFAULT '', source_id TEXT NOT NULL);
    CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO metadata VALUES ('population_column', 'popularity');
    INSERT INTO cities VALUES ${values};
    CREATE VIRTUAL TABLE cities_fts USING fts5(name, ascii_name, alt_names, admin1, country_code,
      content='cities', content_rowid='geoname_id', tokenize='unicode61 remove_diacritics 2');
    INSERT INTO cities_fts(cities_fts) VALUES('rebuild');`;
}
