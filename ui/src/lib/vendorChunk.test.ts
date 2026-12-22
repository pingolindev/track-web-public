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
import { join } from 'path';
import { vendorChunk } from './vendorChunk';
import { readCode } from './readCode.fixture';

/**
 * maplibre-gl and libsodium are built into chunks of their own, so a deploy of
 * app code leaves them in the browser's cache. maplibre-gl finds its worker
 * beside its own module, so its chunk must stay under /assets/ with the rest
 * (the build's default).
 */

describe('the vendor chunks', () => {
  it('maplibre-gl, every module of it', () => {
    expect(vendorChunk('/app/node_modules/maplibre-gl/dist/maplibre-gl.js')).toBe('maplibre');
    expect(vendorChunk('/app/node_modules/maplibre-gl/dist/maplibre-gl.css')).toBe('maplibre');
  });

  it('libsodium: the wrappers (the alias) and the sumo core', () => {
    expect(vendorChunk('/app/node_modules/libsodium-wrappers-sumo/dist/modules-sumo/libsodium-wrappers.js')).toBe('sodium');
    expect(vendorChunk('/app/node_modules/libsodium-sumo/dist/modules-sumo/libsodium-sumo.js')).toBe('sodium');
  });

  it('nothing else: the app, and the other libraries, stay where the build puts them', () => {
    expect(vendorChunk('/app/src/pages/MapView.tsx')).toBeUndefined();
    expect(vendorChunk('/app/node_modules/solid-js/dist/solid.js')).toBeUndefined();
    expect(vendorChunk('/app/node_modules/not-maplibre-gl/index.js')).toBeUndefined();
  });

  it('is the build\'s chunking, and names no directory', () => {
    const config = readCode(join(__dirname, '..', '..', 'vite.config.ts'));
    expect(config).toContain("import { vendorChunk } from './src/lib/vendorChunk';");
    expect(config).toContain('rollupOptions: { output: { manualChunks: vendorChunk } },');
    expect(config).not.toContain('chunkFileNames');
  });
});
