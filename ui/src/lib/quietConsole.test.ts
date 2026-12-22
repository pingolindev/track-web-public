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
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { transformWithEsbuild } from 'vite';
import { chattyFiles, DROPPED_CALLS, quietConsole } from '../../vite-quiet-console';
import { readCode } from './readCode.fixture';

/** The build itself runs the check on every file it writes (vite-quiet-console.ts); these hold the check to its job. */
describe('no log, info or debug call in a production build', () => {
  const minified = async (code: string) => (await transformWithEsbuild(code, 'x.ts', { minify: true, pure: DROPPED_CALLS })).code;

  it('minifying leaves them out and keeps warnings and errors', async () => {
    const code = await minified("export function f(n: number) { console.log('a', n); console.info(`b ${n}`); console.debug('c'); console.warn('d'); console.error('e'); }");
    expect(chattyFiles([['x.js', code]])).toEqual([]);
    expect(code).toContain('console.warn');
    expect(code).toContain('console.error');
  });

  it('one whose result is used stays, and the check names the file', async () => {
    const code = await minified("export const f = (p: Promise<void>) => p.catch((e) => console.info('x', e));");
    expect(chattyFiles([['assets/x.js', code], ['assets/y.js', 'console.warn("log(")']])).toEqual(['assets/x.js: 1']);
  });

  it('the build drops the calls and checks the page, its workers and the service worker', () => {
    const config = readCode(join(__dirname, '..', '..', 'vite.config.ts'));
    expect(config).toContain('esbuild: { pure: DROPPED_CALLS },');
    expect(config.match(/quietConsole\(\)/g)).toHaveLength(2);
    expect(quietConsole()).toMatchObject({ apply: 'build', enforce: 'post' });
    const sw = readFileSync(join(__dirname, '..', '..', 'public', 'sw.js'), 'utf8');
    expect(chattyFiles([['sw.js', sw]])).toEqual([]);
  });
});
