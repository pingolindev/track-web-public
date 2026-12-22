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
import { readCode } from '../lib/readCode.fixture';

/**
 * The page's own circle reads are the entries of the rotation sweep. A listed
 * nil "circle" owned by this account and flagged would be re-keyed at every
 * sweep, linking the personal key under a key the server holds. Both reads
 * take only rows that name a circle, by their canonical ids (lib/canonicalId
 * circleRowsFromServer, tested there); the sweep, the list and the membership
 * pass work on what they keep. The page lives in one component, so these pin
 * the reads; the export modal's too.
 */
describe('the page\'s circle reads drop the personal key\'s slot', () => {
  const page = readCode(join(__dirname, 'MapView.tsx'));
  const exportDecrypt = readCode(join(__dirname, '..', 'lib', 'exportDecrypt.ts'));

  it('the circle list (fetchCircles): every row goes through circleRowsFromServer before anything reads it', () => {
    expect(page).toContain("const circleItems = circleRowsFromServer(Array.isArray(items) ? items : [], 'the circle list');");
    expect(page).not.toContain('const circleItems = Array.isArray(items) ? items : [];');
  });

  it('the 20 s circle poll (the rotation sweep\'s own read): the same', () => {
    expect(page).toContain("}> = circleRowsFromServer(Array.isArray(data?.data?.items) ? data.data.items : [], 'the circle poll');");
    expect(page).not.toContain('}> = Array.isArray(data?.data?.items) ? data.data.items : [];');
  });

  it('the export: only rows that name a circle, by their canonical id, are read or listed', () => {
    expect(exportDecrypt).toContain('const id = circleIdFromServer(c?.circle_id);');
    expect(exportDecrypt).toContain('  const file = openExportFileKeys((circles ?? [])');
    expect(exportDecrypt).toContain('    result.circles = circles.map((c: any) => {');
    expect(exportDecrypt).not.toContain('data.circles.map((c: any) => ({\n      circle_id: c.circle_id,');
    expect(exportDecrypt).not.toContain('for (const circle of data.circles) {');
  });
});
