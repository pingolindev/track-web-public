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

import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import type { Plugin } from 'vite';

/**
 * A production build prints no console.log, console.info or console.debug: they are for development, and a browser's
 * console is read by others (a shared computer, a screenshot for support). `DROPPED_CALLS` goes to esbuild, which leaves
 * those calls out as it minifies; warnings and errors stay.
 */
export const DROPPED_CALLS = ['console.log', 'console.info', 'console.debug'];

const CALL = /\bconsole\s*(?:\?\.|\.)\s*(?:log|info|debug)\s*(?:\?\.\s*)?\(/g;

/** Each file, by name and text, that still has such a call, with how many. */
export function chattyFiles(files: Iterable<[name: string, text: string]>): string[] {
  return [...files].flatMap(([name, text]) => {
    const calls = text.match(CALL)?.length ?? 0;
    return calls ? [`${name}: ${calls}`] : [];
  });
}

/** Fails a minified build whose own files still print. What a library ships as a file of its own is left as it is. */
export function quietConsole(): Plugin {
  let publicDir = '';
  let minified = true;
  return {
    name: 'pingolin-quiet-console',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      publicDir = config.publicDir;
      minified = !!config.build.minify;
    },
    generateBundle(_options, bundle) {
      if (!minified) return;
      const built = Object.values(bundle).flatMap((f): [string, string][] => (f.type === 'chunk' ? [[f.fileName, f.code]] : []));
      const served = readdirSync(publicDir).filter((f) => f.endsWith('.js'))
        .map((f): [string, string] => [f, readFileSync(join(publicDir, f), 'utf8')]);
      const chatty = chattyFiles([...built, ...served]);
      if (chatty.length) this.error(`console.log, info or debug in the built files (${chatty.join(', ')}): see vite-quiet-console.ts`);
    },
  };
}
