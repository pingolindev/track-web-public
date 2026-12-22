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

/**
 * The language the page is in, as `<html lang>` says it (WCAG 2.2 SC
 * 3.1.1, Level A). index.html says "en"; left at that, a screen reader
 * would read German, French, Japanese, Korean and Chinese with the English
 * voice and its pronunciation.
 *
 * BCP 47 tags. Track's Portuguese is Brazilian and its Chinese is
 * Simplified, so those two name their variant.
 */
export const PAGE_LANGUAGE: Record<string, string> = {
  en: 'en',
  de: 'de',
  es: 'es',
  fr: 'fr',
  ja: 'ja',
  ko: 'ko',
  pt: 'pt-BR',
  zh: 'zh-Hans',
};

/** Say the shown language on the page: English for a locale without a tag, as translate() falls back to English. */
export function applyPageLanguage(doc: { documentElement: { lang: string } } | null | undefined, locale: string): void {
  if (!doc) return;
  doc.documentElement.lang = PAGE_LANGUAGE[locale] ?? 'en';
}
