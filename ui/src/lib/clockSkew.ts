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
 * How far past this browser's clock an authenticated fix may claim to be:
 * beyond it a fix is not taken (not live, not the replay guard's high-water,
 * not a place-alert watermark), so one far-future fix can't hold every
 * genuine one out. One value shared with the iOS and Android apps.
 */
export const MAX_FUTURE_SKEW_MS = 10 * 60 * 1000;
