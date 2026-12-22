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
import { join } from 'node:path';
import { readCode } from './readCode.fixture';

/**
 * The late joiner's question is the existing "Let {name} into {circle}?"
 * with [Let them in] / [Not now], an empty body and no new string; the
 * safety number as on the ordinary let-in.
 */

const root = join(__dirname, '..');
const read = (p: string) => readCode(join(root, p));
const modal = read('components/MembershipQuestionModal.tsx');
const locales = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'].map((l) => ({ l, json: JSON.parse(read(`lib/i18n/locales/${l}.json`)) }));

describe('the question\'s copy', () => {
  it('own-pre-reset renders the let-in title and its two buttons, and no body paragraph at all', () => {
    expect(modal).toContain("if (q().reason === 'own-pre-reset') return null;");
    expect(modal).toContain('<Show when={body()}>\n          <p>{body()}</p>\n        </Show>');
    // The title and the buttons: the let-in question's own (its default branch), and its number.
    expect(modal).toContain("return t('circles.letInTitle', { name: q().name, circle: circle() });");
    expect(modal).toContain("return t('circles.letThemIn');");
    expect(modal).toContain('<Show when={q().number}>');
  });

  it('no new string — its branch names no key, and every key the modal names is in the English strings (the others fall back to them)', () => {
    const branch = modal.slice(modal.indexOf("if (q().reason === 'own-pre-reset')"), modal.indexOf("if (q().reason === 'own-pre-reset')") + 60);
    expect(branch).not.toContain("t('");
    const keys = Array.from(modal.matchAll(/t\('([a-zA-Z.]+)'/g), (m) => m[1]);
    expect(keys.length).toBeGreaterThan(10);
    const at = (json: Record<string, unknown>, path: string) => path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], json);
    const en = locales[0].json;
    for (const key of keys) expect(at(en, key), key).toBeTypeOf('string');
    for (const { l, json } of locales) expect(at(json, 'circles.letInTitle'), l).toContain('{name}');
  });
});
