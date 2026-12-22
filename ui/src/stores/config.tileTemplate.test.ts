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
import { tileTemplateFor } from './config';

describe('tileTemplateFor', () => {
  it('moves the path while keeping the configured host', () => {
    // /api/config supplies the archive url; only the path changes, so the one
    // runtime setting still decides where map data comes from.
    expect(tileTemplateFor('https://pmtiles.pingolin.com/planet.pmtiles'))
      .toBe('https://pmtiles.pingolin.com/tiles/v4/{z}/{x}/{y}.mvt');
  });

  it('handles a configured host with a path prefix', () => {
    expect(tileTemplateFor('https://cdn.example.com/maps/planet.pmtiles'))
      .toBe('https://cdn.example.com/maps/tiles/v4/{z}/{x}/{y}.mvt');
  });

  it('keeps the {z}/{x}/{y} placeholders literal', () => {
    // MapLibre substitutes these itself; encoding or interpolating them here
    // would produce one URL for every tile in the world.
    const t = tileTemplateFor('https://pmtiles.pingolin.com/planet.pmtiles');
    expect(t).toContain('{z}');
    expect(t).toContain('{x}');
    expect(t).toContain('{y}');
  });

  it('carries the version prefix', () => {
    // Responses are immutable with a year-long max-age, which only works
    // because a rebuilt archive publishes under a new prefix.
    expect(tileTemplateFor('https://pmtiles.pingolin.com/planet.pmtiles')).toContain('/tiles/v4/');
  });
});
