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
 * Libraries that change far less often than the app get chunks of their own
 * (vite.config.ts `manualChunks`), so a deploy of app code leaves them in the
 * browser's cache: maplibre-gl, about a third of what would be the main chunk,
 * and libsodium. maplibre-gl derives its worker's URL from its own module's,
 * which stays under /assets/, beside the worker vite.config.ts emits.
 */
export function vendorChunk(id: string): string | undefined {
  if (id.includes('/node_modules/maplibre-gl/')) return 'maplibre';
  if (id.includes('/node_modules/libsodium')) return 'sodium';
  return undefined;
}
