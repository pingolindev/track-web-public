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

import { createContext, useContext, createSignal, createEffect, ParentComponent } from 'solid-js';
import { preferencesStore } from '../../stores/preferences';
import { translate, translations, type Translate } from './translate';
import { applyPageLanguage } from './pageLanguage';

export type { Translate, TranslationDict } from './translate';

interface I18nContextType {
  locale: () => string;
  t: Translate;
}

const I18nContext = createContext<I18nContextType>();

export const I18nProvider: ParentComponent = (props) => {
  // From the store's first value, which is the browser's language, so the
  // first paint is in it rather than in English (lib/i18n/browserLanguage).
  const [locale, setLocale] = createSignal(translations[preferencesStore.locale()] ? preferencesStore.locale() : 'en');

  // Sync with preferences store locale
  createEffect(() => {
    const prefLocale = preferencesStore.locale();
    if (prefLocale && translations[prefLocale]) {
      setLocale(prefLocale);
    }
  });

  // The page says which language it is in, the one shown. Left at
  // index.html's lang="en", screen readers would read every language as
  // English.
  createEffect(() => applyPageLanguage(typeof document === 'undefined' ? null : document, locale()));

  // Reads `locale()` on every call, so components that render a translation
  // still track the signal and re-render when the preference changes.
  const t: Translate = (key, params) => translate(locale(), key, params);

  return (
    <I18nContext.Provider value={{ locale, t }}>
      {props.children}
    </I18nContext.Provider>
  );
};

export const useI18n = () => {
  const context = useContext(I18nContext);
  if (!context) {
    throw new Error('useI18n must be used within an I18nProvider');
  }
  return context;
};

// Shorthand for translations
export const useT = () => useI18n().t;
