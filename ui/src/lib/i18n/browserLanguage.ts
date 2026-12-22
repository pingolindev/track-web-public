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
 * Which language the page shows: the one the account chose, else the
 * browser's, else English.
 *
 * Following the browser matters for someone who never picked a language in
 * the account settings, a French reader in Quebec for one. Reading it before
 * the first paint keeps the page from starting in English.
 *
 * No `document`, no `navigator` and no Solid here, so the suite can run it.
 */

/** The languages this site ships (lib/i18n/locales). */
export const SHIPPED = ['en', 'fr', 'de', 'es', 'ja', 'ko', 'pt', 'zh'] as const;

/**
 * Traditional Chinese. The site's Chinese is Simplified (lib/i18n/pageLanguage
 * `zh-Hans`), as Track Android's is (`values-b+zh+Hans`, which Android does
 * not give a Traditional reader), so these go on to the browser's next
 * language, and to English when none is left.
 */
const TRADITIONAL = /^zh-(hant|tw|hk|mo)\b/i;

/** The first of `languages` (navigator.languages, best first) the site ships, else English. */
export function browserLanguage(languages: readonly string[] | null | undefined): string {
  for (const tag of languages ?? []) {
    if (typeof tag !== 'string' || !tag.trim()) continue;
    const code = tag.trim().toLowerCase();
    if (TRADITIONAL.test(code)) continue;
    const primary = code.split(/[-_]/)[0];
    if ((SHIPPED as readonly string[]).includes(primary)) return primary;
  }
  return 'en';
}

/**
 * The language the account chose, or null when it hasn't chosen one.
 *
 * auth's preferences answer "en" for an account that never chose (the
 * column's default), so a plain "en" can't be told from English chosen on
 * purpose and counts as not chosen, which follows the browser. Once auth says
 * so (`language_chosen`), its word decides, "en" included; a `language` of
 * null also means none chosen.
 */
export function chosenLanguage(preferences: unknown): string | null {
  const p = (preferences && typeof preferences === 'object' ? preferences : {}) as Record<string, unknown>;
  const language = typeof p.language === 'string' ? p.language : null;
  if (!language || !(SHIPPED as readonly string[]).includes(language)) return null;
  if (p.language_chosen === true) return language;
  if (p.language_chosen === false) return null;
  return language === 'en' ? null : language;
}
