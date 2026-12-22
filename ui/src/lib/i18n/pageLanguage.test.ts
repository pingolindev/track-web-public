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
import { PAGE_LANGUAGE, applyPageLanguage } from './pageLanguage';
import { translations } from './translate';
import { readCode } from '../readCode.fixture';

/**
 * WCAG 2.2 SC 3.1.1 (Level A): the page says which language it is in. With
 * `document.documentElement.lang` left at "en", a screen reader reads a German
 * page with the English voice.
 */

const read = (...p: string[]) => readCode(join(__dirname, ...p));

describe('the page language', () => {
  it('every language the app offers has a tag, and each is a canonical BCP 47 tag', () => {
    for (const locale of Object.keys(translations)) {
      const tag = PAGE_LANGUAGE[locale];
      expect(tag, locale).toBeTruthy();
      expect(Intl.getCanonicalLocales(tag)[0], locale).toBe(tag);
    }
  });

  it('Portuguese is Brazilian and Chinese Simplified, as Track writes them; the rest are the language alone', () => {
    expect(PAGE_LANGUAGE.pt).toBe('pt-BR');
    expect(PAGE_LANGUAGE.zh).toBe('zh-Hans');
    for (const locale of ['en', 'de', 'es', 'fr', 'ja', 'ko']) expect(PAGE_LANGUAGE[locale]).toBe(locale);
  });

  it('is put on the page: the shown language, English for one without a tag, nothing without a page', () => {
    const doc = { documentElement: { lang: 'en' } };
    applyPageLanguage(doc, 'de');
    expect(doc.documentElement.lang).toBe('de');
    applyPageLanguage(doc, 'zh');
    expect(doc.documentElement.lang).toBe('zh-Hans');
    applyPageLanguage(doc, 'xx');
    expect(doc.documentElement.lang).toBe('en');
    expect(() => applyPageLanguage(null, 'de')).not.toThrow();
  });

  it('the provider applies it whenever the shown language changes, from the one shown, not the preference', () => {
    const provider = read('index.tsx');
    expect(provider).toContain("createEffect(() => applyPageLanguage(typeof document === 'undefined' ? null : document, locale()));");
    // The page starts in English, the language shown before the preference is read.
    expect(read('..', '..', '..', 'index.html')).toContain('<html lang="en">');
  });
});
