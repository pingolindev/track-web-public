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

import { preferencesStore } from '../../stores/preferences';
import { translate, type Translate } from './translate';

/**
 * `t` for code outside the component tree (a store's error text). It reads the
 * preference on every call, as the provider's `t` does, so text worded when it
 * is read follows a language switch. An unknown locale falls back to English in
 * translate() itself.
 */
export const translateNow: Translate = (key, params) => translate(preferencesStore.locale() || 'en', key, params);
