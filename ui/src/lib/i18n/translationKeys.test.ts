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

import { describe, it, expect } from 'vitest';
import { readdirSync, statSync } from 'fs';
import { join, resolve } from 'path';
import en from './locales/en.json';
import { SERVER_CHECK_IN_TYPES } from './serverCheckInTypes.fixture';
import { readCode } from '../readCode.fixture';

/**
 * Every `t('some.key')` in the source must exist in en.json.
 *
 * `useT`'s `t()` returns the key when a translation is missing (i18n/index.tsx:
 * `return key`), so a missing key shows the user the literal string
 * `placeAlerts.justMe`. The key is truthy, so the fallback in `t('x') || 'Some
 * Text'` never renders, and the English beside it makes the gap easy to miss
 * when reading the code.
 *
 * A label, a map error or a button would show its raw key.
 *
 * Only en.json is checked here. The other locales have their own guard,
 * localeCoverage.test.ts: a snapshot of the keys all seven translate, not
 * "every locale has every key", which would fail whenever English grows.
 *
 * The same for every `t(`prefix.${expr}`)`: see DYNAMIC_KEY_DOMAINS.
 *
 * `KEY_RE` matches only a string literal argument, so the template-literal form
 * needs a scan of its own. `t(`checkIns.type_${type}`)`, for example, has to
 * cover all four of the server's check-in types: with `general` missing from
 * en.json, a check-in both phones create would show as the literal string
 * `checkIns.type_general`.
 *
 * Without that scan this test would pass while missing those keys.
 */

const SRC = resolve(__dirname, '../..');
const KEY_RE = /\bt\(\s*['"]([a-zA-Z0-9_.]+)['"]/g;
/** `t(`some.prefix_${…}`)`: captures the static part before the first `${`. */
const TEMPLATE_KEY_RE = /\bt\(\s*`([^`$]*)\$\{/g;

/**
 * Source with comments removed.
 *
 * Both scans read raw text, so without this a comment that spells out a call
 * site would count as one: a doc comment in `stores/checkIns.ts` spells out
 * ``t(`checkIns.type_${type}`)``, and the domain would look covered by live code
 * when no caller is left. en.json must still cover every value the server can
 * send, which is checked from the declared domains below.
 *
 * Approximate: a regex, not a lexer. It strips block comments and line comments,
 * and the `[^:]` guard keeps `https://` intact. A `//` inside a string literal
 * would be stripped, which can only remove a scan site, never invent one, so the
 * floor below still catches the case where it has eaten too much.
 */
function withoutComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** Members of an exported TS string-union, read out of its source. */
function unionMembers(file: string, name: string): string[] {
  const text = readCode(resolve(SRC, file));
  const m = text.match(new RegExp(`export type ${name}\\s*=\\s*([^;]+);`));
  if (!m) throw new Error(`${name} is no longer an exported union in ${file}`);
  return Array.from(m[1].matchAll(/'([^']+)'/g), (x) => x[1]);
}

/** Members of an exported `as const` string-array, read out of its source. */
function constArrayMembers(file: string, name: string): string[] {
  const text = readCode(resolve(SRC, file));
  const m = text.match(new RegExp(`export const ${name}\\s*=\\s*\\[([^\\]]*)\\]`));
  if (!m) throw new Error(`${name} is no longer an exported array in ${file}`);
  return Array.from(m[1].matchAll(/'([^']+)'/g), (x) => x[1]);
}

/** Every line the shared helpline table can name (lib/helplines.json): its default's and each region's. */
function helplineLines(): string[] {
  const table = JSON.parse(readCode(resolve(SRC, 'lib/helplines.json'))) as {
    default: { line: string };
    regions: Record<string, { line: string }[]>;
  };
  return [...new Set([table.default.line, ...Object.values(table.regions).flat().map((v) => v.line)])];
}

/**
 * The value domain of every dynamic key prefix in the app.
 *
 * A prefix with no entry here fails, so a new `t(`x.${y}`)` call has to say what
 * `y` can be. If a domain is open-ended, the key should not be built by
 * concatenation: use an explicit exhaustive map, the shape push_notifications.rs
 * and AlertHandler.kt use for the same job.
 */
const DYNAMIC_KEY_DOMAINS: Record<string, () => string[]> = {
  'checkIns.type_': () => [...SERVER_CHECK_IN_TYPES],
  'alertRules.type_': () => unionMembers('stores/alerts.ts', 'AlertRuleType'),
  'placeAlerts.day_': () => constArrayMembers('stores/placeAlerts.ts', 'DAYS_OF_WEEK'),
  'reports.category_': () => constArrayMembers('lib/reports.ts', 'REPORT_CATEGORIES'),
  'reports.helpline_': helplineLines,
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.tsx?$/.test(entry) && !entry.includes('.test.')) out.push(full);
  }
  return out;
}

function has(key: string): boolean {
  let cur: unknown = en;
  for (const part of key.split('.')) {
    if (typeof cur !== 'object' || cur === null || !(part in (cur as Record<string, unknown>))) return false;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === 'string';
}

describe('translation keys', () => {
  it('every t() key used in the app exists in en.json', () => {
    const missing = new Map<string, string>();
    for (const file of sourceFiles(SRC)) {
      const text = withoutComments(readCode(file));
      for (const m of text.matchAll(KEY_RE)) {
        const key = m[1];
        // Keys are dotted namespaces; a bare word is a local variable or a
        // different single-arg `t(...)`-shaped call, not a translation lookup.
        if (!key.includes('.')) continue;
        if (!has(key) && !missing.has(key)) missing.set(key, file.replace(SRC, 'src'));
      }
    }
    expect(
      Array.from(missing, ([key, file]) => `${key}  (${file})`),
      'missing keys render as the literal dotted string to the user',
    ).toEqual([]);
  });

  it('every dynamic t(`prefix.${…}`) key has a declared domain, fully covered', () => {
    const sites = new Map<string, string>();
    for (const file of sourceFiles(SRC)) {
      const text = withoutComments(readCode(file));
      for (const m of text.matchAll(TEMPLATE_KEY_RE)) {
        const prefix = m[1];
        // Same rule as the literal pass: a dotted namespace is a translation
        // lookup, a bare word is some other single-argument `t(...)`-shaped call.
        if (!prefix.includes('.')) continue;
        if (!sites.has(prefix)) sites.set(prefix, file.replace(SRC, 'src'));
      }
    }

    // A floor: if TEMPLATE_KEY_RE ever stops matching, every loop below iterates
    // over nothing and this would report success while reading no call sites at
    // all.
    expect(sites.size, 'TEMPLATE_KEY_RE has stopped matching any call site').toBeGreaterThan(0);

    const undeclared = Array.from(sites)
      .filter(([prefix]) => !(prefix in DYNAMIC_KEY_DOMAINS))
      .map(([prefix, file]) => `${prefix}\${…}  (${file})`);
    expect(
      undeclared,
      'a dynamic key with no declared domain — add it to DYNAMIC_KEY_DOMAINS with ' +
        'the authority its values come from, or stop building the key by concatenation',
    ).toEqual([]);

    // Iterate the declared domains, not the found sites. Driven off `sites`, a
    // domain's coverage would be checked only while a live call site exists,
    // and deleting the last caller would silently stop checking en.json, whose
    // strings must stay complete for whoever adds one back (`checkIns.type_` is
    // read by AlertEventsModal). A domain declared here is a promise about
    // en.json, whether or not anything currently reads it.
    const missing: string[] = [];
    for (const prefix of Object.keys(DYNAMIC_KEY_DOMAINS)) {
      const file = sites.get(prefix) ?? '(no live call site)';
      const domain = DYNAMIC_KEY_DOMAINS[prefix];
      const members = domain();
      expect(members.length, `${prefix} resolved to an empty domain`).toBeGreaterThan(0);
      for (const member of members) {
        if (!has(prefix + member)) missing.push(`${prefix}${member}  (${file})`);
      }
    }
    expect(
      missing,
      'a value the app can reach has no label, so it renders as the literal dotted key',
    ).toEqual([]);
  });
});
