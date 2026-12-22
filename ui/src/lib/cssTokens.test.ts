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
 * Every theme token the stylesheet reads must exist.
 *
 * A `var(--name)` with no fallback whose token nobody defines makes its
 * declaration invalid when computed, so the rule draws nothing and nothing
 * reports it. A menu can lose its shadow this way, an expired invitation its
 * red, a button its border and a field its focus ring.
 *
 * Defined means: in index.css, in a theme file it `@import`s, or set on an
 * element by the code (`style.setProperty('--x', …)`).
 *
 * A `var(--name, fallback)` whose token exists nowhere is harder to notice: it
 * always draws its fallback, a colour the theme never chose. Such a fallback
 * can put small text under the 4.5:1 contrast it needs, or hide a whole line
 * in light mode (dark text on an always-dark pill).
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, statSync } from 'node:fs';
import { join, dirname, normalize } from 'node:path';
import { readCode } from './readCode.fixture';

const root = join(__dirname, '..');

/** `index.css` plus everything it `@import`s (the generated theme tokens). */
function stylesheets(): Array<{ file: string; text: string }> {
  const seen = new Set<string>();
  const queue = [join(root, 'index.css')];
  const out: Array<{ file: string; text: string }> = [];
  while (queue.length) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readCode(file);
    out.push({ file, text });
    for (const m of text.matchAll(/@import\s+'([^']+)'/g)) {
      queue.push(normalize(join(dirname(file), m[1])));
    }
  }
  return out;
}

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

const sheets = stylesheets();
const code = sources(root).map((file) => ({ file, text: readCode(file) }));

const defined = new Set<string>([
  ...sheets.flatMap(({ text }) => [...uncommented(text).matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1])),
  ...code.flatMap(({ text }) => [...text.matchAll(/setProperty\(\s*['"](--[\w-]+)['"]/g)].map((m) => m[1])),
]);

/**
 * The text with its comments blanked, line numbers kept: a comment that quotes
 * an old `var(--gone, #hex)` to say what was wrong is not a use of it. Block
 * comments everywhere; `//` only on a line of its own (a URL in a string has
 * one too).
 */
function uncommented(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '))
    .replace(/^\s*\/\/.*$/gm, '');
}

/** Each `var(--x)`, with a fallback or without, where it is read. */
function uses(files: Array<{ file: string; text: string }>, withFallback: boolean): Array<{ token: string; at: string }> {
  const out: Array<{ token: string; at: string }> = [];
  for (const { file, text } of files) {
    uncommented(text).split('\n').forEach((line, i) => {
      for (const m of line.matchAll(/var\(\s*(--[\w-]+)\s*(,)?/g)) {
        if (!!m[2] === withFallback) out.push({ token: m[1], at: `${file.slice(root.length + 1)}:${i + 1}` });
      }
    });
  }
  return out;
}
const unfallbackedUses = (files: Array<{ file: string; text: string }>) => uses(files, false);

describe('theme tokens', () => {
  it('every var() without a fallback, in the stylesheet or a component, names a token that exists', () => {
    const missing = unfallbackedUses([...sheets, ...code]).filter((u) => !defined.has(u.token));
    expect(missing).toEqual([]);
  });

  it('every var() WITH a fallback names a token that exists too: else the fallback always draws', () => {
    const missing = uses([...sheets, ...code], true).filter((u) => !defined.has(u.token));
    expect(missing).toEqual([]);
  });

  it('the check sees what it should: the theme\'s own tokens, and the stylesheet\'s uses', () => {
    for (const token of ['--bg-primary', '--bg-secondary', '--bg-hover', '--border-color', '--shadow', '--error', '--accent-color', '--accent-rgb']) {
      expect(defined.has(token), token).toBe(true);
    }
    expect(unfallbackedUses(sheets).length).toBeGreaterThan(500);
    // Fallbacks on tokens that exist are still read (they never draw, and are left as they are).
    expect(uses(sheets, true).length).toBeGreaterThan(10);
    // A comment quoting a gone token is not a use; the same text as code is.
    expect(uses([{ file: `${root}/x.css`, text: '/* was var(--gone, #000) */\n.a { color: var(--gone, #000); }' }], true))
      .toEqual([{ token: '--gone', at: 'x.css:2' }]);
  });

  it('the circle\'s More menu has an edge of its own on the sidebar, whose background it shares', () => {
    const css = sheets[0].text;
    const menu = css.slice(css.indexOf('.circle-actions-menu {'), css.indexOf('}', css.indexOf('.circle-actions-menu {')));
    expect(menu).toContain('border: 1px solid var(--border-color);');
    const context = css.slice(css.indexOf('.context-menu {'), css.indexOf('}', css.indexOf('.context-menu {')));
    expect(context).toContain('box-shadow: var(--shadow);');
  });
});
