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
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readCode } from '../readCode.fixture';

/**
 * No English after a translation. translate() falls back to English and then
 * to the key itself, never to an empty string (translate.ts), so `t('key') ||
 * 'English'` never shows its English: it only keeps a second English copy in
 * the code, which misleads whoever greps for the text.
 */

const root = join(__dirname, '..', '..');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

/** A t('key') or t('key', {…}) call followed by `||` or `??` and a string. */
const DEAD_FALLBACK = /\bt\('[A-Za-z0-9_.]+'(?:,\s*\{[^}]*\})?\)\)?\s*(?:\|\||\?\?)\s*['"`]/;

describe('no English fallback after a translation', () => {
  it('none in the app\'s code', () => {
    const found = sources(root).flatMap((file) =>
      readCode(file).split('\n').flatMap((line, i) =>
        DEAD_FALLBACK.test(line) ? [`${file.slice(root.length + 1)}:${i + 1}: ${line.trim().slice(0, 100)}`] : []));
    expect(found).toEqual([]);
  });

  it('the check sees the shapes it forbids, and lets a real choice through', () => {
    expect(DEAD_FALLBACK.test("{t('common.close') || 'Close'}")).toBe(true);
    expect(DEAD_FALLBACK.test('t("x") || "y"')).toBe(false);
    expect(DEAD_FALLBACK.test("t('a.b', { n: 2 }) ?? `x`")).toBe(true);
    expect(DEAD_FALLBACK.test("return t('destinations.iveArrived') || \"I've arrived\";")).toBe(true);
    // A name the person gave, else the translation: a real choice, not a fallback.
    expect(DEAD_FALLBACK.test("{dest.name || t('destinations.unnamedDestination')}")).toBe(false);
  });
});
