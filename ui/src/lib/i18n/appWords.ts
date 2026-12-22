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

import { translate, type Translate } from './translate';

const english: Translate = (key, params) => translate('en', key, params);
let installed: Translate | null = null;

/**
 * `t` for libs and stores that word a failure when they create it (apiClient,
 * accountBinding, the places and privacy stores). They cannot import
 * translateNow: it brings the preferences store, and with it the theme store's
 * `document` access at import time, into every test that loads them. App.tsx
 * installs translateNow at startup; until then, and in tests, English.
 */
export const appWords: Translate = (key, params) => (installed ?? english)(key, params);

/** App.tsx: the app's words. `null` goes back to English (tests). */
export function setAppWords(t: Translate | null): void {
  installed = t;
}
