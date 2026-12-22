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

import { describe, it, expect, vi } from 'vitest';
import { join } from 'path';
import { createWakeRead } from './wakeRead';
import { readCode } from './readCode.fixture';

/**
 * The service worker passes the server's `privacy_check` wake on to the open
 * pages, as it does `identities_check`, though there is nothing to display.
 * Dropped there, an open tab would keep a circle that was deleted, or one
 * this person was removed from, until its own next refresh. The page reads
 * its circles again at once, one read at a time.
 */

const root = join(__dirname, '..', '..');
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('a burst of wakes makes one read, and one after it (lib/wakeRead)', () => {
  it('a wake while idle reads at once', async () => {
    const read = vi.fn(async () => {});
    const w = createWakeRead(read);
    w.request();
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    expect(w.running()).toBe(false);
  });

  it('wakes during a read make exactly one more, after it ends', async () => {
    let release!: () => void;
    const read = vi.fn(() => new Promise<void>((r) => { release = r; }));
    const w = createWakeRead(read);
    w.request();
    w.request();
    w.request();
    expect(read).toHaveBeenCalledTimes(1);
    release();
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    release();
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    expect(w.running()).toBe(false);
  });

  it('a read that fails does not stop the next wake', async () => {
    const read = vi.fn(async () => { throw new Error('offline'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = createWakeRead(read);
    w.request();
    await flush();
    w.request();
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe('the worker passes privacy_check on, and the page reads its circles (source)', () => {
  it('sw.js: a data-only privacy_check goes to every open page, and nothing is shown', () => {
    const sw = readCode(join(root, 'public/sw.js'));
    const branch = sw.slice(sw.indexOf("if (data.type === 'data') {"), sw.indexOf('if (sosTooOldToShow(data)) {'));
    expect(branch).toContain("if (inner.type === 'privacy_check' || inner.alert_type === 'privacy_check') {");
    expect(branch).toContain("for (const client of list) client.postMessage({ type: 'privacy-check' });");
    expect(branch).not.toContain('showNotification');
    expect(branch.trimEnd().endsWith('return;\n  }')).toBe(true);
  });

  it('MapView: the message reads the circles again, through the one-at-a-time read', () => {
    const map = readCode(join(root, 'src/pages/MapView.tsx'));
    expect(map).toContain('const circlesWake = createWakeRead(() => fetchCircles());');
    expect(map).toContain("if (e.data?.type === 'privacy-check') circlesWake.request();");
  });
});
