#!/usr/bin/env node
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
 * Which en.json keys each locale still lacks, and what else differs from en.json.
 *
 *   node scripts/i18n-missing.mjs             per locale: the keys it lacks (the app
 *                                             shows English for them), keys en.json no
 *                                             longer has, and placeholders that differ
 *   node scripts/i18n-missing.mjs --snapshot  also rewrites src/lib/i18n/translatedKeys.json
 *                                             to every en.json key all locales translate
 *
 * It only reports and always exits 0. localeCoverage.test.ts guards the
 * snapshot: a key in it must stay translated everywhere. A new English key
 * fails nothing; it shows up here until it has its seven translations, and
 * --snapshot then adds it to what the test guards.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const I18N = join(dirname(fileURLToPath(import.meta.url)), '../src/lib/i18n');
const LOCALES = join(I18N, 'locales');
const SNAPSHOT = join(I18N, 'translatedKeys.json');
const PLACEHOLDER = /\{\{\w+\}\}|\{\w+\}/g;

/** [dotted key, value] for every string in a nested locale object, in file order. */
function leaves(node, prefix = '') {
  return Object.entries(node).flatMap(([k, v]) => {
    const key = prefix ? `${prefix}.${k}` : k;
    return v && typeof v === 'object' ? leaves(v, key) : [[key, v]];
  });
}

const read = (name) => JSON.parse(readFileSync(join(LOCALES, `${name}.json`), 'utf8'));
/** The placeholder names in a string, each once: translate() fills every copy, so a repeat is fine. */
const placeholders = (s) => (typeof s === 'string' ? [...new Set(s.match(PLACEHOLDER) ?? [])].sort() : []);

const en = new Map(leaves(read('en')));
const locales = readdirSync(LOCALES)
  .filter((f) => f.endsWith('.json') && f !== 'en.json')
  .map((f) => f.slice(0, -'.json'.length))
  .sort();

const translatedEverywhere = new Set(en.keys());
for (const locale of locales) {
  const values = new Map(leaves(read(locale)));
  const missing = [...en.keys()].filter((k) => typeof values.get(k) !== 'string' || values.get(k) === '');
  const orphans = [...values.keys()].filter((k) => !en.has(k));
  const differ = [...values.keys()].filter(
    (k) => en.has(k) && placeholders(values.get(k)).join(' ') !== placeholders(en.get(k)).join(' '),
  );
  for (const k of missing) translatedEverywhere.delete(k);

  console.log(`${locale}: ${en.size - missing.length} of ${en.size} en.json keys translated`);
  if (missing.length) console.log(`  missing (${missing.length}):\n${missing.map((k) => `    ${k}`).join('\n')}`);
  if (orphans.length) console.log(`  not in en.json (${orphans.length}): ${orphans.join(', ')}`);
  for (const k of differ) {
    console.log(`  placeholders differ: ${k}: ${placeholders(values.get(k)).join(' ')} (en: ${placeholders(en.get(k)).join(' ')})`);
  }
}

if (process.argv.includes('--snapshot')) {
  const keys = [...en.keys()].filter((k) => translatedEverywhere.has(k));
  writeFileSync(SNAPSHOT, `${JSON.stringify(keys, null, 2)}\n`);
  console.log(`wrote ${keys.length} keys to src/lib/i18n/translatedKeys.json`);
}
