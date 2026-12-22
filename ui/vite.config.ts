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

import { defineConfig } from 'vite';
import solidPlugin from 'vite-plugin-solid';
import path from 'path';
import fs from 'fs';
import { vendorChunk } from './src/lib/vendorChunk';
import { licencePage } from './vite-licenses';
import { DROPPED_CALLS, quietConsole } from './vite-quiet-console';

// dist/licenses.html: the components this build ships. Worker builds report theirs to the same page.
const licences = licencePage();

/**
 * Emit maplibre-gl's worker next to the app bundle.
 *
 * maplibre-gl 6 ships its worker as a separate file and loads it at runtime
 * by deriving the filename from its own module URL; the built bundle contains
 *   t.endsWith("-dev.mjs") ? "maplibre-gl-worker-dev.mjs" : "maplibre-gl-worker.mjs"
 * resolved against the importing chunk. maplibre is bundled into a chunk of
 * its own under assets/ (`vendorChunk`), so the browser asks for
 * /assets/maplibre-gl-worker.mjs.
 *
 * Vite has no reason to emit that file: nothing imports it statically, so it is
 * not part of the module graph. Without this the request falls through to the
 * SPA fallback and returns index.html as text/html, and the browser refuses it:
 *
 *   Loading Worker from ".../assets/maplibre-gl-worker.mjs" was blocked
 *   because of a disallowed MIME type ("text/html")
 *
 * which kills the map entirely: no tiles render.
 *
 * Copied verbatim under its exact expected name; `fileName` must not be hashed,
 * because maplibre constructs the name at runtime and cannot know a hash.
 */
function maplibreWorkerPlugin() {
  return {
    name: 'emit-maplibre-worker',
    apply: 'build' as const,
    generateBundle(this: { emitFile: (f: Record<string, unknown>) => void }) {
      const dir = path.resolve(__dirname, 'node_modules/maplibre-gl/dist');
      // Walk the worker's import graph instead of naming files.
      //
      // The worker is not one file: maplibre-gl-worker.mjs opens with
      //   from"./maplibre-gl-shared.mjs"
      // a 513 KB chunk of its own. Emitting only the entry gives a worker
      // that loads and then fails fetching its import, and the map stays
      // blank. Following the graph means a future version that splits out
      // another chunk keeps working.
      const seen = new Set<string>();
      const queue = ['maplibre-gl-worker.mjs'];
      while (queue.length) {
        const name = queue.shift() as string;
        if (seen.has(name)) continue;
        seen.add(name);
        const src = path.join(dir, name);
        if (!fs.existsSync(src)) {
          // Loud, not silent: a missing chunk is a dead map, and it otherwise
          // only shows up in a browser console at runtime.
          throw new Error(`maplibre worker chunk not found: ${src} - the map will not load`);
        }
        const code = fs.readFileSync(src, 'utf8');
        this.emitFile({
          type: 'asset',
          // Not hashed: maplibre builds these names at runtime from its own
          // module URL and cannot know a hash.
          fileName: `assets/${name}`,
          source: code,
        });
        for (const m of code.matchAll(/from\s*["'](\.\/[^"']+\.mjs)["']/g)) {
          queue.push(path.basename(m[1]));
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [solidPlugin(), maplibreWorkerPlugin(), licences.page, quietConsole()],
  worker: { plugins: () => [licences.worker(), quietConsole()] },
  esbuild: { pure: DROPPED_CALLS },
  server: {
    port: 3000,
    headers: {
      // Enable SharedArrayBuffer (required for some WASM libraries)
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  build: {
    target: 'esnext',
    modulePreload: { polyfill: false },
    rollupOptions: { output: { manualChunks: vendorChunk } },
    commonjsOptions: {
      include: [/libsodium/, /node_modules/],
    },
  },
  optimizeDeps: {
    include: ['libsodium-wrappers-sumo'],
  },
  resolve: {
    alias: {
      // Force use of CJS version which is more compatible with Vite's rollup
      'libsodium-wrappers-sumo': path.resolve(__dirname, 'node_modules/libsodium-wrappers-sumo/dist/modules-sumo/libsodium-wrappers.js'),
    },
  },
});
