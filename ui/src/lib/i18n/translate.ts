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
 * The lookup and interpolation half of i18n, with no Solid and no DOM.
 *
 * `index.tsx` owns the reactive half (the provider, the locale signal) and
 * reaches the store, which reaches `stores/theme.ts`, which touches
 * `document` at module load. The suite runs in `environment: 'node'`, so a
 * unit test cannot import `index.tsx`.
 *
 * With the pure part here, the provider and the tests call the same
 * `translate`, and there is no second copy to keep in sync.
 */

import en from './locales/en.json';
import es from './locales/es.json';
import fr from './locales/fr.json';
import de from './locales/de.json';
import pt from './locales/pt.json';
import ja from './locales/ja.json';
import zh from './locales/zh.json';
import ko from './locales/ko.json';
import { quotesSlot } from './hiddenCircleName';

export type TranslationDict = typeof en;
type DeepPartial<T> = { [P in keyof T]?: T[P] extends object ? DeepPartial<T[P]> : T[P] };

export const translations: Record<string, TranslationDict | DeepPartial<TranslationDict>> = {
  en, es, fr, de, pt, ja, zh, ko
};

/** A hidden circle's name as every language quotes it (lib/i18n/hiddenCircleName.ts). */
const QUOTED_HIDDEN_NAMES: readonly string[] = Object.values(translations)
  .map((d) => d.circles?.nameWithheldQuoted)
  .filter((w): w is string => typeof w === 'string');

/**
 * A translation lookup. Non-component code that renders copy takes one of
 * these as an argument rather than importing the provider, which it cannot do.
 */
export type Translate = (key: string, params?: Record<string, string | number>) => string;

/**
 * Resolve `key` in `locale`, falling back to English and finally to the key
 * itself. Interpolates `{name}` placeholders from `params`.
 *
 * An unknown key returns the key itself, and that string reaches users:
 * `translationKeys.test.ts` keeps every key the source uses in en.json.
 */
export function translate(
  locale: string,
  key: string,
  params?: Record<string, string | number>,
): string {
  const dict = translations[locale] || translations.en;

  // Navigate nested keys like "sidebar.timeRange"
  const keys = key.split('.');
  let value: unknown = dict;

  for (const k of keys) {
    if (value && typeof value === 'object' && k in value) {
      value = (value as Record<string, unknown>)[k];
    } else {
      // Fallback to English
      value = translations.en;
      for (const k2 of keys) {
        if (value && typeof value === 'object' && k2 in value) {
          value = (value as Record<string, unknown>)[k2];
        } else {
          return key; // Return key if not found
        }
      }
      break;
    }
  }

  if (typeof value !== 'string') {
    return key;
  }

  // Fill parameters like {name} or {count} in one pass, with a function replacer: a value is never
  // read again, so one holding "{circle}" or "$&" (a member's own display name, say) stays exactly
  // as written. Filled one key after another, a later key would expand an earlier value, and a
  // string replacement would read "$&" as "the matched text". An unknown placeholder stays. A
  // hidden circle's quoted name goes in bare where this text quotes the slot itself
  // (hiddenCircleName.ts).
  if (params) {
    return value.replace(/\{(\w+)\}/g, (whole, k: string, offset: number, template: string) => {
      if (!Object.prototype.hasOwnProperty.call(params, k)) return whole;
      const filled = String(params[k]);
      return QUOTED_HIDDEN_NAMES.includes(filled) && quotesSlot(template, offset, offset + whole.length)
        ? translate(locale, 'circles.nameWithheld')
        : filled;
    });
  }

  return value;
}
