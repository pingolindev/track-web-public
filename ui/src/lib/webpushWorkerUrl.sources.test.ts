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

import { describe, it, expect } from 'vitest';
import { resolve } from 'path';
import { readCode } from './readCode.fixture';

const WEBPUSH = readCode(resolve(__dirname, 'webpush.ts'));

describe('the app registers the worker where the edge does not cache it', () => {
  it("registers '/sw' with updateViaCache 'none'", () => {
    expect(WEBPUSH).toContain("const SERVICE_WORKER_URL = '/sw';");
    expect(WEBPUSH).toContain("navigator.serviceWorker.register(SERVICE_WORKER_URL, { updateViaCache: 'none' })");
    expect(WEBPUSH).not.toContain("register('/sw.js'");
  });
});
