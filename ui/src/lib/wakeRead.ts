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

import { errorLine } from './errorLine';

/**
 * One read at a time for a page woken from outside (a push the service worker
 * passes on): wakes that come while a read runs make exactly one more read
 * after it, so a burst never stacks heavy reads, and the last wake is never
 * answered by a read that started before it.
 */
export function createWakeRead(read: () => Promise<void>): { request: () => void; running: () => boolean } {
  let current: Promise<void> | null = null;
  let again = false;
  const run = () => {
    current = (async () => {
      do {
        again = false;
        try {
          await read();
        } catch (e) {
          console.warn('[wakeRead] read failed:', errorLine(e));
        }
      } while (again);
    })().finally(() => {
      current = null;
    });
  };
  return {
    request: () => {
      if (current) {
        again = true;
        return;
      }
      run();
    },
    running: () => current !== null,
  };
}
