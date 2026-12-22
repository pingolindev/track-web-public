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
import { readdirSync } from 'fs';
import { join, resolve } from 'path';
import { readCode } from './readCode.fixture';

/**
 * The web never asks a person to do what it can do by itself: it waits for a
 * circle that is still opening instead of "please reload and try again",
 * re-runs the silent sign-in handoff instead of "sign out and back in", retries
 * a save the server did not answer instead of "try again in a moment", and
 * removes a member without asking a second time.
 *
 * Source-reading, like translationKeys.test.ts: what regresses is somebody
 * pasting such a sentence in. Comments are stripped, since several of them
 * quote these sentences.
 */

const SRC = resolve(__dirname, '..');
const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const code = ['stores', 'pages', 'components', 'lib'].flatMap((dir) =>
  readdirSync(join(SRC, dir))
    .filter((f) => /\.tsx?$/.test(f) && !f.includes('.test.'))
    .map((f) => ({ file: `${dir}/${f}`, text: stripComments(readCode(join(SRC, dir, f))) })),
);
const locales = readdirSync(join(SRC, 'lib/i18n/locales'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => ({ file: f, json: JSON.parse(readCode(join(SRC, 'lib/i18n/locales', f))) }));

const ASKS: RegExp[] = [
  /reload and try again/i,
  /sign(ing)? out and (back )?in/i,
  // The same ask in other words, in the create.
  /log(ging)? out and (log )?(back )?in/i,
  // An invitation renews itself; the personal copy repairs itself and
  // this page picks it up on its own clock.
  /invite you again/i,
  /repair my other devices/i,
  /reload this page/i,
  /try again in a moment/i,
  /remove them anyway/i,
  /open it on your phone/i,
  // The password is asked for in place; nothing says "sign in again" (a
  // stand-in signing key is upgraded silently, else the account page's own
  // prompt is offered right there).
  /sign in again/i,
];

describe('the web asks nobody to do what it can do itself', () => {
  it('reads real sources', () => {
    expect(code.length).toBeGreaterThan(50);
    expect(locales.map((l) => l.file)).toContain('en.json');
  });

  // The one exception: kept records this browser can't read are never written
  // over, and replacing them needs the person, at a sign-in. The phones and the
  // web say "Sync error. Please sign in again."
  const APPROVED = { sync: { error: 'Sync error. Please sign in again.' } };

  it('the approved sync-error line is the only one, and it is word for word', () => {
    expect(locales.find((l) => l.file === 'en.json')!.json.sync).toEqual(APPROVED.sync);
  });

  for (const ask of ASKS) {
    it(`no screen text says ${ask}`, () => {
      const { sync: _approved, ...rest } = locales.find((l) => l.file === 'en.json')!.json;
      const en = JSON.stringify(rest);
      expect(en).not.toMatch(ask);
      expect(code.filter((c) => ask.test(c.text)).map((c) => c.file)).toEqual([]);
    });
  }

  it('the second "remove anyway" question is gone from every language', () => {
    for (const { file, json } of locales) {
      expect(json.circles?.removeWithoutRotate, file).toBeUndefined();
      expect(json.circles?.removeWithoutRotateExplainer, file).toBeUndefined();
    }
  });
});
