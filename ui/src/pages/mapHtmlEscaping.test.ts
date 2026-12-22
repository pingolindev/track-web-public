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
 * Guard: every value interpolated into raw HTML on the map must be escaped.
 *
 * MapView builds marker and popup markup by string interpolation (`el.innerHTML
 * = \`…\`` and MapLibre's `popup.setHTML(\`…\`)`) over data that other people
 * control: place names, addresses, notes, circle names, member display names.
 * There is no sanitizer on this path, only a manual `escapeHtml()` at each
 * site, so one forgotten call is stored XSS in the viewer's origin, where a
 * script can read the data this page has decrypted and the keys it holds.
 *
 * This test reads the source and fails on any interpolation that is not
 * demonstrably safe, so the next `setHTML` added to this file has to justify
 * itself. It is syntactic: a type-level or runtime check cannot see "was this
 * string escaped before it became HTML".
 *
 * Allowed inside an HTML template:
 *   - escapeHtml(...) / safeCssColor(...), the escaping helpers
 *   - a string literal, or a ternary whose branches are string literals
 *   - an UPPER_SNAKE constant
 *   - a lookup that can only yield a constant (see ICON_LOOKUP)
 *
 * If you need a new shape, escape it; do not widen this list without reading
 * what reaches it.
 */
import { describe, expect, it } from 'vitest';
import { join } from 'path';
import { readCode } from '../lib/readCode.fixture';

const FILES = ['MapView.tsx'];

/** Interpolations that resolve to a constant from a fixed table, never to
 *  user input. Both index PLACE_ICONS by id and return `emoji` or a literal. */
const ICON_LOOKUP = [
  /^PLACE_ICONS\.find\([^)]*\)\?\.emoji\s*\|\|/,
  /^getPlaceIconEmoji\(/,
];

const ESCAPED = /escapeHtml\(|safeCssColor\(/;
const LITERAL = /^(['"`])[^'"`]*\1$/;
const CONSTANT = /^[A-Z][A-Z0-9_]*$/;
/** Ternaries/short-circuits whose emitted branches are all string literals. */
const LITERAL_BRANCHES = /^[^?]*\?\s*(['"`]).*\1\s*:\s*(['"`]).*\2$/s;

/** Extract every `${…}` inside a setHTML(`…`) / innerHTML = `…` template. */
function htmlInterpolations(source: string): { line: number; expr: string }[] {
  const out: { line: number; expr: string }[] = [];
  const opener = /(setHTML\(|innerHTML\s*=\s*)`/g;
  let m: RegExpExecArray | null;
  while ((m = opener.exec(source))) {
    const start = m.index + m[0].length - 1;
    let i = start + 1;
    let depth = 0;
    while (i < source.length) {
      const c = source[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '$' && source[i + 1] === '{') { depth++; i += 2; continue; }
      if (c === '}' && depth > 0) { depth--; i++; continue; }
      if (c === '`' && depth === 0) break;
      i++;
    }
    const body = source.slice(start, i);
    const line = source.slice(0, start).split('\n').length;
    for (const expr of body.match(/\$\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g) ?? []) {
      out.push({ line, expr: expr.slice(2, -1).trim() });
    }
  }
  return out;
}

function isSafe(expr: string): boolean {
  if (!expr) return true;
  if (ESCAPED.test(expr)) return true;
  if (LITERAL.test(expr)) return true;
  if (CONSTANT.test(expr)) return true;
  if (LITERAL_BRANCHES.test(expr)) return true;
  return ICON_LOOKUP.some((re) => re.test(expr));
}

describe('map HTML interpolation', () => {
  for (const file of FILES) {
    it(`escapes every interpolated value in ${file}`, () => {
      const source = readCode(join(__dirname, file));
      const found = htmlInterpolations(source);
      // If this drops to zero the extractor has stopped matching (a refactor
      // renamed the sinks) and the guard is silently testing nothing.
      expect(found.length).toBeGreaterThan(5);

      const unsafe = found.filter((x) => !isSafe(x.expr));
      expect(
        unsafe.map((x) => `${file}:${x.line} -> \${${x.expr}}`),
        'unescaped values interpolated into HTML — wrap them in escapeHtml()',
      ).toEqual([]);
    });
  }
});
