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
import { browserLanguage, chosenLanguage, SHIPPED } from './browserLanguage';
import { translations } from './translate';
import { readCode } from '../readCode.fixture';

/**
 * The page shows the language the account chose, else the browser's, else
 * English, and its first paint is already in it.
 */

describe("the browser's language", () => {
  it('is the first one the site ships, by its main subtag', () => {
    expect(browserLanguage(['fr-CA', 'en-CA'])).toBe('fr');
    expect(browserLanguage(['fr-FR'])).toBe('fr');
    expect(browserLanguage(['de-AT', 'fr'])).toBe('de');
    expect(browserLanguage(['pt-PT'])).toBe('pt');
    expect(browserLanguage(['es-MX'])).toBe('es');
    expect(browserLanguage(['ja-JP'])).toBe('ja');
    expect(browserLanguage(['ko-KR'])).toBe('ko');
    expect(browserLanguage(['en-US', 'fr-CA'])).toBe('en');
  });

  it('skips one it does not ship, and ends in English', () => {
    expect(browserLanguage(['it-IT', 'fr-CA'])).toBe('fr');
    expect(browserLanguage(['it-IT', 'nl'])).toBe('en');
    expect(browserLanguage([])).toBe('en');
    expect(browserLanguage(undefined)).toBe('en');
    expect(browserLanguage(['', '  '])).toBe('en');
  });

  it('gives Simplified Chinese only to a Simplified reader, like Track Android', () => {
    expect(browserLanguage(['zh-CN'])).toBe('zh');
    expect(browserLanguage(['zh'])).toBe('zh');
    expect(browserLanguage(['zh-Hans-SG'])).toBe('zh');
    for (const traditional of ['zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant', 'zh-Hant-TW']) {
      expect(browserLanguage([traditional]), traditional).toBe('en');
      expect(browserLanguage([traditional, 'ja']), traditional).toBe('ja');
    }
  });

  it('names only languages the site has words for', () => {
    for (const lang of SHIPPED) expect(translations[lang], lang).toBeTruthy();
    expect(Object.keys(translations).sort()).toEqual([...SHIPPED].sort());
  });
});

describe("the account's choice", () => {
  it('is any shipped language but English, while auth cannot say whether English was chosen', () => {
    expect(chosenLanguage({ language: 'fr' })).toBe('fr');
    expect(chosenLanguage({ language: 'de' })).toBe('de');
    // auth's default: maybe never chosen, so the browser decides.
    expect(chosenLanguage({ language: 'en' })).toBeNull();
  });

  it("follows auth's word once it gives one, English included", () => {
    expect(chosenLanguage({ language: 'en', language_chosen: true })).toBe('en');
    expect(chosenLanguage({ language: 'fr', language_chosen: false })).toBeNull();
    expect(chosenLanguage({ language: null })).toBeNull();
  });

  it('ignores what is not a shipped language', () => {
    expect(chosenLanguage({ language: 'it' })).toBeNull();
    expect(chosenLanguage({})).toBeNull();
    expect(chosenLanguage(null)).toBeNull();
  });
});

describe('the store and the provider', () => {
  const store = readCode(join(__dirname, '..', '..', 'stores', 'preferences.ts'));
  const provider = readCode(join(__dirname, 'index.tsx'));

  it('start from the browser, so the first paint is in its language', () => {
    expect(store).toContain('const [locale, setLocaleSignal] = createSignal(browserLanguage(browserLanguages()));');
    expect(store).not.toContain("createSignal('en')");
    expect(provider).toContain('createSignal(translations[preferencesStore.locale()] ? preferencesStore.locale() : ');
  });

  it("take the account's choice, else the browser's, when the preferences arrive", () => {
    expect(store).toContain('setLocaleSignal(chosenLanguage(data.data) ?? browserLanguage(browserLanguages()));');
  });

  it('save a preference with PUT, the only method auth routes for it', () => {
    const save = store.slice(store.indexOf('savePreference: async'), store.indexOf('setTheme: async'));
    expect(save).toContain("method: 'PUT'");
    expect(save).not.toContain("'PATCH'");
  });
});
