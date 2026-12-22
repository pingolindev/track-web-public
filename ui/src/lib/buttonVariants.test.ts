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
import { join } from 'path';
import { readCode } from './readCode.fixture';

/**
 * `.btn` in index.css is geometry only: padding, `border: none`, radius, font,
 * cursor and a `transition: background`. It declares no `background` and no
 * `color`, so a button carrying `class="btn"` and nothing else renders in the
 * browser's default chrome: gray, borderless because the rule removed the
 * border, and nothing like the rest of the app.
 *
 * Such a button looks broken, which is worst in a dialog that reports a failure
 * the user cannot retry. The theme package's own `.btn` has no background
 * either, so any app importing it has the same problem.
 *
 * Painting the base rule would suit an app where a bare `.btn` is the primary
 * button. Track's convention is that every button names a variant
 * (`.btn-primary`, `.btn-secondary`, `.btn-ghost`, `.btn-link`), so painting
 * the base would silently restyle every variant's fallback. The call site must
 * be explicit, and this test keeps it that way.
 */
const SRC = new URL('..', import.meta.url).pathname;

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(tsx|ts)$/.test(entry) && !entry.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

describe('button variants', () => {
  it('no element carries a bare class="btn"', () => {
    // Exactly `class="btn"`: a variant, or any additional class, is fine.
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = readCode(file);
      text.split('\n').forEach((line, i) => {
        if (/class="btn"/.test(line)) offenders.push(`${file.replace(SRC, '')}:${i + 1}`);
      });
    }
    expect(offenders, `these render in the browser's default chrome: ${offenders.join(', ')}`)
      .toEqual([]);
  });

  it('the base .btn rule is still paintless, so the rule above is needed', () => {
    // If someone gives `.btn` a background later, the call-site rule is no
    // longer needed, and this test should be revisited rather than silently
    // kept.
    const css = readCode(join(SRC, 'index.css'));
    const rule = css.match(/^\.btn \{([^}]*)\}/m);
    expect(rule, '.btn rule not found in index.css').not.toBeNull();
    const body = rule![1];
    // `transition: background 0.2s` mentions the word but sets no colour.
    const declaresBackground = /(^|;)\s*background(-color)?\s*:/.test(body);
    expect(declaresBackground).toBe(false);
  });
});
