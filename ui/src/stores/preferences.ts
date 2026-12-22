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

import { createSignal } from 'solid-js';
import { themeStore, Theme } from './theme';
import { browserLanguage, chosenLanguage } from '../lib/i18n/browserLanguage';

export type TimeFormat = '12h' | '24h';
export type DateFormat = 'mdy' | 'dmy' | 'ymd';

/** The browser's languages, best first (none outside a browser). */
const browserLanguages = (): readonly string[] =>
  typeof navigator === 'undefined' ? [] : navigator.languages?.length ? navigator.languages : [navigator.language];

// The first paint is in the browser's language: the account's choice, read
// below, replaces it only when there is one (lib/i18n/browserLanguage).
const [locale, setLocaleSignal] = createSignal(browserLanguage(browserLanguages()));
const [timeFormat, setTimeFormatSignal] = createSignal<TimeFormat>('12h');
const [dateFormat, setDateFormatSignal] = createSignal<DateFormat>('mdy');
const [initialized, setInitialized] = createSignal(false);

// Format time according to user preference
export const formatTime = (date: Date): string => {
  if (timeFormat() === '24h') {
    return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
};

// Format date according to user preference
export const formatDate = (date: Date): string => {
  const day = date.getDate();
  const month = date.getMonth() + 1;
  const year = date.getFullYear();

  switch (dateFormat()) {
    case 'dmy':
      return `${day}/${month}/${year}`;
    case 'ymd':
      return `${year}-${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}`;
    default: // mdy
      return `${month}/${day}/${year}`;
  }
};

/** As formatTime, in a given IANA zone: a rule's own times, as configured. */
export const formatTimeIn = (date: Date, timeZone: string): string => {
  if (timeFormat() === '24h') {
    return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone });
  }
  return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone });
};

/** As formatDate, in a given IANA zone. */
export const formatDateIn = (date: Date, timeZone: string): string => {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return formatDate(new Date(get('year'), get('month') - 1, get('day')));
};

// Format datetime (combines date and time)
export const formatDateTime = (date: Date): string => {
  return `${formatDate(date)} ${formatTime(date)}`;
};

export const preferencesStore = {
  locale,
  timeFormat,
  dateFormat,
  initialized,

  setLocale: (newLocale: string) => {
    setLocaleSignal(newLocale);
  },

  setTimeFormat: (format: TimeFormat) => {
    setTimeFormatSignal(format);
  },

  setDateFormat: (format: DateFormat) => {
    setDateFormatSignal(format);
  },

  // Fetch preferences from auth API via Nginx proxy (persisted in database).
  // True when the server answered with them; false leaves what was there.
  fetchPreferences: async (): Promise<boolean> => {
    let answered = false;
    try {
      const response = await fetch('/api/v1/auth/preferences', {
        credentials: 'include', // Send auth cookie
      });

      if (response.ok) {
        const data = await response.json();
        if (data.success && data.data) {
          answered = true;
          // The language the account chose, else the browser's: a plain "en"
          // from auth may only be its default (chosenLanguage).
          setLocaleSignal(chosenLanguage(data.data) ?? browserLanguage(browserLanguages()));
          if (data.data.time_format) {
            setTimeFormatSignal(data.data.time_format as TimeFormat);
          }
          if (data.data.date_format) {
            setDateFormatSignal(data.data.date_format as DateFormat);
          }
          if (data.data.theme) {
            themeStore.setTheme(data.data.theme as Theme);
          }
        }
      }
    } catch {
      // Preferences fetch failed: use defaults
    }

    setInitialized(true);
    return answered;
  },

  // Save a single preference to the database. PUT: auth routes only PUT for
  // /api/v1/auth/preferences (and takes any subset of the fields), so a
  // PATCH would be answered 405.
  savePreference: async (key: string, value: string) => {
    try {
      await fetch('/api/v1/auth/preferences', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify({ [key]: value }),
      });
    } catch {
      // Save failed: preference still stored locally
    }
  },

  // Save theme preference
  setTheme: async (theme: Theme) => {
    themeStore.setTheme(theme);
    await preferencesStore.savePreference('theme', theme);
  },
};
