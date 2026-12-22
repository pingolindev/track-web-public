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
import { join } from 'node:path';
import { readCode } from './readCode.fixture';

/**
 * The dialog's half: what Save sends, a blur switched over a row that changed
 * underneath, and one write at a time. The store's half is
 * stores/privacy.freshRead.test.ts; the node run renders no Solid dialog, so
 * this pins the dialog's wiring, as privacyLoadFailure.test.ts does.
 */
const root = join(__dirname, '..');
const modal = readCode(join(root, 'components/PrivacySettingsModal.tsx'));
const LOCALES = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];

const between = (from: string, to: string) => {
  const start = modal.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  const end = modal.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return modal.slice(start, end);
};

describe('the privacy dialog never writes back what it read', () => {
  it('Save sends only the edits made in the form, and nothing when there are none', () => {
    const save = between('const handleSave = async () => {', 'const isPausedNow');
    expect(save).toContain('const edits = privacyFormEdits(saved()!, settings());');
    expect(save).toContain('privacyStore.updateSettings(props.circleId, edits)');
    expect(save).not.toContain('updateSettings(props.circleId, settings())');
    expect(save).toMatch(/if \(Object\.keys\(edits\)\.length > 0\) \{/);
  });

  it('the blur switch reads the row first: changed underneath, the form shows it and nothing is written', () => {
    const blur = between('const handleSetBubble = async (enabled: boolean) => {', 'const handlePause');
    const read = blur.indexOf('const current = await privacyStore.fetchSettings(props.circleId);');
    const write = blur.indexOf('privacyStore.setBubbleMode(');
    expect(read).toBeGreaterThan(-1);
    expect(read).toBeLessThan(write);
    expect(blur).toMatch(/if \(!seen \|\| privacyPosture\(current\) !== privacyPosture\(seen\)\) \{\s*setSettings\(current\);\s*setSaved\(current\);\s*setError\(t\('circles\.privacyChangedElsewhere'\)\);\s*return;\s*\}/);
    expect(modal).toContain('[x.sharingMode, x.pausedUntil, x.approximateRadiusMiles, x.approximateUntil].join(\'|\')');
  });

  it('one write at a time: every action waits for the last, and the switch is off meanwhile', () => {
    expect(between('const handleSave = async () => {', 'setIsSaving(true);')).toContain("if (loadState() !== 'loaded' || isSaving()) return;");
    for (const handler of ['const handleSetBubble = async (enabled: boolean) => {', 'const handlePause = async () => {', 'const handleResume = async () => {']) {
      expect(between(handler, 'setIsSaving(true);'), handler).toContain('if (isSaving()) return;');
    }
    expect(modal).toContain('disabled={isPausedNow() || isSaving()}');
  });

  it('the message, in every language', () => {
    for (const lang of LOCALES) {
      const strings = JSON.parse(readCode(join(root, 'lib/i18n/locales', `${lang}.json`)));
      expect(strings.circles.privacyChangedElsewhere, lang).toBeTruthy();
    }
  });
});
