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
 * When the privacy read fails, or hasn't answered yet, the dialog shows no
 * form and no Save. Showing the defaults (exact, sharing, alerts on me
 * allowed) as this person's settings would let Save write the whole form over
 * the real ones: un-pausing, un-blurring, re-allowing alerts on them.
 * stores/privacy.methods.test.ts proves the store's half (a failed read is
 * null); the node run renders no Solid dialog, so this pins the dialog's half.
 */
const root = join(__dirname, '..');
const modal = readCode(join(root, 'components/PrivacySettingsModal.tsx'));
const LOCALES = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh'];

const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  const end = text.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return text.slice(start, end);
};

describe('the privacy dialog holds and saves only what the server holds', () => {
  it('it adopts a read only when it answered, and says when it did not', () => {
    const load = between(modal, 'const loadSettings = async () => {', 'createEffect(() => {');
    expect(load).toMatch(/const fetched = await privacyStore\.fetchSettings\(circleId\);/);
    expect(load).toMatch(/if \(!fetched\) \{\s*setLoadState\('failed'\);\s*return;\s*\}/);
    expect(load.indexOf("setLoadState('failed')")).toBeLessThan(load.indexOf('setSettings(fetched)'));
    // A load for a circle the dialog has since left decides nothing.
    expect(load).toContain('if (circleId !== props.circleId) return;');
    expect(modal).toMatch(/createEffect\(\(\) => \{\s*void loadSettings\(\);\s*\}\);/);
  });

  const ACTIONS = '<div class="modal-actions">\n          <button class="btn secondary" onClick={() => props.onClose()}>';

  it('the form is shown only once loaded: a load that failed says so, with Try again', () => {
    const gate = modal.indexOf("<Show\n          when={loadState() === 'loaded'}");
    const end = modal.indexOf(ACTIONS);
    expect(gate).toBeGreaterThan(-1);
    const form = modal.slice(gate, end);
    for (const control of ["t('circles.shareRealtime')", "t('circles.shareHistory')", 'onClick={handlePause}', 'handleSetBubble(']) {
      expect(form, control).toContain(control);
      expect(modal.indexOf(control), `${control} is inside the loaded form`).toBeGreaterThan(gate);
    }
    const failed = between(modal, '<div class="privacy-section" data-testid="privacy-load-failed">', '</div>\n            </div>');
    expect(failed).toContain("t('circles.privacyLoadFailed')");
    expect(failed).toContain('onClick={() => void loadSettings()}');
    // While it loads, it says so, and shows no form either.
    expect(modal).toContain("<Show when={loadState() !== 'loading'} fallback={<p class=\"privacy-empty\">{t('common.loading')}</p>}>");
  });

  it('Save is there, and acts, only for a loaded form', () => {
    const actions = modal.slice(modal.indexOf(ACTIONS));
    expect(actions).toMatch(/<Show when=\{loadState\(\) === 'loaded'\}>\s*<button\s+class="btn primary"\s+onClick=\{handleSave\}/);
    // …and not while another write is on its way.
    expect(between(modal, 'const handleSave = async () => {', 'setIsSaving(true);')).toContain("if (loadState() !== 'loaded' || isSaving()) return;");
  });

  it('a pause whose re-read fails leaves the form unknown, not as it was before the pause', () => {
    // Holding the pre-pause form, Save would un-pause.
    const pause = between(modal, 'const handlePause = async () => {', 'const handleResume');
    expect(pause).toContain('const updated = await privacyStore.fetchSettings(props.circleId);');
    expect(pause).toMatch(/if \(!updated\) \{\s*setLoadState\('failed'\);\s*return;\s*\}\s*setSettings\(updated\);/);
  });

  it('a pause, resume or blur that FAILED reads the server again before the form can save', () => {
    // The write may have been applied with only its answer lost: holding the
    // pre-action form, Save could undo it. The re-read is the dialog's own load,
    // so a re-read that fails leaves it "Couldn't load", with no Save.
    expect(modal).toContain('const rereadAfterFailedWrite = () => loadSettings();');
    const bubble = between(modal, 'const handleSetBubble = async (enabled: boolean) => {', 'const handlePause');
    expect(bubble).toMatch(/if \(!result\.success\) \{[^}]*setError\(.*\);\s*await rereadAfterFailedWrite\(\);\s*return;\s*\}/);
    expect(bubble).not.toContain('setSettings(before);');
    const pause = between(modal, 'const handlePause = async () => {', 'const handleResume');
    expect(pause).toMatch(/if \(!result\.success\) \{\s*setError\(.*\);\s*await rereadAfterFailedWrite\(\);\s*return;\s*\}/);
    expect(pause).toMatch(/catch \(err\) \{\s*setError\([^;]*;\s*await rereadAfterFailedWrite\(\);\s*\}/);
    const resume = between(modal, 'const handleResume = async () => {', 'const circleName = ');
    expect(resume).toMatch(/if \(!result\.success \|\| !result\.settings\) \{\s*setError\(.*\);\s*await rereadAfterFailedWrite\(\);\s*return;\s*\}/);
  });

  it('every language says it, and has the button', () => {
    for (const lang of LOCALES) {
      const strings = JSON.parse(readCode(join(root, `lib/i18n/locales/${lang}.json`)));
      expect(typeof strings.circles.privacyLoadFailed, `${lang} circles.privacyLoadFailed`).toBe('string');
      expect(typeof strings.circles.retry, `${lang} circles.retry`).toBe('string');
    }
  });
});
