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
import { readCode } from './readCode.fixture';

/**
 * What a person reads never talks about keys. The panels use the phones' names
 * ("Encryption ID", "Signature ID": track-android strings.xml, track-ios
 * MemberDetailView), and the restore results say what the device can't do. The
 * owner's claim panel is pinned in ownershipClaim.test.ts. Both panels and the
 * restore notes read their words from the locale files (securityDetails.*,
 * export.note*), so they are pinned in en.json, and every language is held to the
 * same rule.
 */

const src = (p: string) => readCode(join(__dirname, '..', p));
const section = (lang: string, name: 'securityDetails' | 'export') =>
  (JSON.parse(src(`lib/i18n/locales/${lang}.json`)) as Record<string, Record<string, string>>)[name];
const securityDetails = (lang: string) => section(lang, 'securityDetails');
// Each language's word for a key, checked in the strings a translation could slip one into.
const KEY: Record<string, RegExp> = {
  de: /(?<!ver|ent)schlüssel/i, es: /\b(clave|llave)s?\b/i, fr: /\bcl(é|ef)s?\b/i, pt: /\bchaves?\b/i,
  ja: /キー|鍵/, ko: /키|열쇠/, zh: /密钥|钥匙|秘钥/,
};

describe('no key talk', () => {
  it('a member\'s technical details: the phones\' names', () => {
    const m = src('components/MemberDetailModal.tsx');
    expect(m).toContain("<strong>{t('common.labelColon', { label: t('securityDetails.encryptionId') })}</strong>");
    expect(m).toContain("<strong>{t('common.labelColon', { label: t('securityDetails.signatureId') })}</strong>");
    expect(m).not.toMatch(/pubkey \(/i);
  });

  it('the names themselves: the phones\' English, and no word for a key in any language', () => {
    const en = securityDetails('en');
    expect(en.encryptionId).toBe('Encryption ID (X25519)');
    expect(en.signatureId).toBe('Signature ID (Ed25519)');
    expect(en.userId).toBe('User ID');
    expect(Object.values(en).join(' ')).not.toMatch(/\bkeys?\b/i);
    for (const [lang, word] of Object.entries(KEY)) {
      const s = securityDetails(lang);
      for (const name of ['encryptionId', 'signatureId', 'userId', 'showTechnical', 'hideTechnical', 'unavailable', 'unknown']) {
        expect(s[name], `${lang} securityDetails.${name}`).toBeTruthy();
        expect(s[name], `${lang} securityDetails.${name}`).not.toMatch(word);
      }
    }
  });

  it('Security details: the same names, behind "Show technical details", in the copied text too', () => {
    const k = src('components/MyKeysModal.tsx');
    expect(k).toContain('const [showValues, setShowValues] = createSignal(false);');
    expect(k).toContain('aria-expanded={showValues()}');
    const start = k.indexOf('<Show when={showValues()}>');
    expect(start).toBeGreaterThan(-1);
    const shown = k.slice(start, k.indexOf('</Show>', start));
    expect(shown).toContain("{keyRow(t('securityDetails.encryptionId'), sharingHex())}");
    expect(shown).toContain("{keyRow(t('securityDetails.signatureId'), signingHex())}");
    expect(shown).toContain("{keyRow(t('securityDetails.userId'), userId())}");
    expect(k).toContain("t('securityDetails.encryptionId'),\n      sharingHex() ?? unavailable(),");
    expect(k).toContain("t('securityDetails.signatureId'),\n      signingHex() ?? unavailable(),");
    expect(k).not.toMatch(/public key/i);
  });

  it('the restore results say what the device can\'t read, not which key it lacks', () => {
    const r = src('lib/restoreExport.ts');
    expect(r).toContain("summary.notes.push(t('export.noteRulesSkipped', { count: summary.rulesSkipped }));");
    expect(r).toContain("summary.notes.push(t('export.notePersonalHistory'));");
    expect(r).not.toMatch(/whose key is needed|personal-tracking key/);
    const en = section('en', 'export');
    expect(en.noteRulesSkipped).toContain("usually because you're no longer in the circle.");
    expect(en.notePersonalHistory).toBe("Your personal history couldn't be restored: this browser can't open it yet.");
    for (const [lang, word] of Object.entries(KEY)) {
      for (const note of ['noteRulesSkipped', 'notePersonalHistory']) {
        expect(section(lang, 'export')[note], `${lang} export.${note}`).not.toMatch(word);
      }
    }
  });
});
