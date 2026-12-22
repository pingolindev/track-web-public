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
 * The file the web's export dialog writes without a passphrase is the
 * decrypted export as readable JSON, so the dialog must not call it
 * encrypted: a person told so may e-mail it or leave it in a shared folder.
 * The web and iOS use one sentence, and the passphrase is presented as the
 * way to protect the file.
 *
 * Each claim is checked against what the dialog does, not only its words.
 */
const root = join(__dirname, '..');
const en = JSON.parse(readCode(join(root, 'lib/i18n/locales/en.json')));
const modal = readCode(join(root, 'components/ExportDataModal.tsx'));

const IOS_SENTENCE =
  'Anyone who opens the file can read it, so keep it somewhere safe or add a passphrase below.';

describe('the export says what the file is', () => {
  it('the note is the iOS sentence, word for word, and claims no encryption', () => {
    expect(en.export.privacyNote).toBe(IOS_SENTENCE);
    for (const key of Object.keys(en.export)) {
      if (key === 'restorePassphraseLabel') continue; // a sealed backup being opened: it is encrypted
      expect(en.export[key], `export.${key}`).not.toMatch(/contains encrypted|remains encrypted|stays encrypted/i);
    }
  });

  it('it is true: without a passphrase the file is the decrypted export, as readable JSON', () => {
    expect(modal).toContain('const decryptedData = decryptExportData(merged, authStore.user()?.id);');
    expect(modal).toMatch(/const fileBody = pass\s*\?\s*JSON\.stringify\(await sealBackup\(decryptedData, pass, 'pingolin-track'\), null, 2\)\s*:\s*JSON\.stringify\(decryptedData, null, 2\);/);
  });

  it('the passphrase is the way to protect it, and "add a passphrase below" points at it', () => {
    expect(en.export.passphraseLabel).toBe('Seal with a passphrase (optional)');
    expect(en.export.passphrasePlaceholder).toBe('Leave blank for a readable file');
    expect(en.export.passphraseHelp).toBe(
      "With a passphrase, only that passphrase opens the file, and a lost one can't be recovered. " +
        'Leave it blank if another app needs to read the file.',
    );
    // The note sits right above the passphrase field, in the same block.
    const block = modal.slice(modal.indexOf('<div class="export-note">'));
    expect(block.indexOf("t('export.privacyNote')")).toBeGreaterThan(-1);
    expect(block.indexOf("t('export.privacyNote')")).toBeLessThan(block.indexOf('type="password"'));
    expect(block.indexOf("t('export.passphraseLabel')")).toBeLessThan(block.indexOf('type="password"'));
  });
});
