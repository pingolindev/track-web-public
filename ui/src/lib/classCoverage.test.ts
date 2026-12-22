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
 * Every class name a component writes must exist in the stylesheet.
 *
 * A class with no rule resolves to nothing. This project
 * has no Tailwind: not a dependency, no config, no plugin
 * in `vite.config.ts`. A location notice written in
 * Tailwind utility classes would render as an unstyled
 * block in normal document flow, behind the `position:
 * fixed` `.modal-overlay` (z-index 1000) of the dialog
 * that opened it, invisible and unclickable, and pressing
 * Accept on an invite would appear to do nothing.
 *
 * `inviteConsentGate.test.ts` next door reads the source and asserts the
 * ordering: that Accept opens the notice instead of joining. It can't tell
 * whether the notice can be seen, which is what this test is for.
 *
 * Static `class="..."` only: a class built at runtime is a name this file
 * cannot resolve either way, and guessing would trade a real check for a noisy
 * one.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, statSync } from 'node:fs';
import { join, dirname, normalize } from 'node:path';
import { readCode } from './readCode.fixture';

const root = join(__dirname, '..');

/** `index.css` plus everything it `@import`s (the generated theme tokens). */
function stylesheet(): string {
  const seen = new Set<string>();
  const queue = [join(root, 'index.css')];
  let css = '';
  while (queue.length) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readCode(file);
    css += text;
    for (const m of text.matchAll(/@import\s+'([^']+)'/g)) {
      queue.push(normalize(join(dirname(file), m[1])));
    }
  }
  return css;
}

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (p.endsWith('.tsx')) out.push(p);
  }
  return out;
}

/**
 * Classes used by a component and defined by no rule.
 *
 * These are structural hooks that inherit their appearance: a `modal-body`
 * wrapper with no rule of its own looks exactly as intended. They are recorded
 * so that a new undefined class fails this test. Shrinking this list is always
 * safe.
 */
const UNSTYLED_BASELINE = new Set([
  'alert-circle-label', 'alert-circle-selector',
  'btn-small', 'category-na', 'destination-actions', 'destination-owner',
  'export-option', 'font-semibold', 'member-history-filter-chip',
  'modal-body', 'modal-error', 'modal-note', 'pause-active',
  'place-create-expand', 'privacy-note', 'section-divider-label',
  'section-hint',
]);

describe('every class a component writes is defined in the stylesheet', () => {
  const defined = new Set(
    [...stylesheet().matchAll(/\.(-?[A-Za-z_][A-Za-z0-9_-]*)/g)].map((m) => m[1]),
  );
  const used = new Map<string, string[]>();
  for (const file of sources(root)) {
    const text = readCode(file);
    for (const m of text.matchAll(/class="([^"{}]*)"/g)) {
      for (const cls of m[1].split(/\s+/).filter(Boolean)) {
        used.set(cls, [...(used.get(cls) ?? []), file.slice(root.length + 1)]);
      }
    }
  }

  it('the stylesheet and the components were both actually read', () => {
    // Without this the two loops below could pass on empty input.
    expect(defined.size).toBeGreaterThan(500);
    expect(used.size).toBeGreaterThan(300);
    expect(defined.has('modal-overlay')).toBe(true);
  });

  it('no component uses an undefined class outside the recorded baseline', () => {
    const offenders = [...used.entries()]
      .filter(([cls]) => !defined.has(cls) && !UNSTYLED_BASELINE.has(cls))
      .map(([cls, files]) => `${cls} (${[...new Set(files)].join(', ')})`);
    expect(offenders).toEqual([]);
  });

  it('the baseline has no stale entries', () => {
    const stale = [...UNSTYLED_BASELINE].filter((cls) => defined.has(cls) || !used.has(cls));
    expect(stale).toEqual([]);
  });

  it('the location notice is styled, and out-stacks the dialogs that open it', () => {
    // The gate is opened from inside `.modal-overlay` dialogs, so a lower
    // z-index paints it behind them whatever the DOM order.
    const css = stylesheet();
    const overlay = /\.consent-overlay\s*\{([^}]*)\}/.exec(css);
    expect(overlay, '.consent-overlay rule is missing').not.toBeNull();
    const z = /z-index:\s*(\d+)/.exec(overlay![1]);
    expect(z, '.consent-overlay has no z-index').not.toBeNull();

    const others = [...css.matchAll(/z-index:\s*(\d+)/g)].map((m) => Number(m[1]));
    expect(Number(z![1])).toBe(Math.max(...others));
    expect(overlay![1]).toContain('position: fixed');
  });
});
