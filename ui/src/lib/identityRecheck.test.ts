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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { createIdentityRechecker } from './identityRecheck';
import { readCode } from './readCode.fixture';

/**
 * A restore of pre-reset data reaches a running page. Whatever asks, and
 * however often: one look per window, never two at once, and one pending look
 * for an ask that came too soon, so the restore is still picked up and a
 * flood costs one request per window.
 */
describe('when the page looks again at its pre-reset identities', () => {
  const WINDOW = 180_000;
  let clock = 0;
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 1_000_000;
  });
  afterEach(() => vi.useRealTimers());

  const setup = (answer: () => Promise<number>) => {
    const recheck = vi.fn(answer);
    const onOpened = vi.fn();
    const r = createIdentityRechecker({ recheck, onOpened, windowMs: WINDOW, now: () => clock });
    return { r, recheck, onOpened };
  };

  it('the first ask looks at once; the load at page start is not counted', async () => {
    const { r, recheck, onOpened } = setup(async () => 1);
    r.request();
    await flush();
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(onOpened).toHaveBeenCalledWith(1);
  });

  it('nothing new opened: nothing is reloaded', async () => {
    const { r, onOpened } = setup(async () => 0);
    r.request();
    await flush();
    expect(onOpened).not.toHaveBeenCalled();
  });

  it('never two at once: an ask during a look leaves ONE pending, run at the end of the window', async () => {
    let finish: (n: number) => void = () => {};
    const { r, recheck } = setup(() => new Promise<number>((res) => { finish = res; }));
    r.request();
    r.request();
    r.request();
    expect(recheck).toHaveBeenCalledTimes(1);
    finish(0);
    await flush();
    expect(recheck).toHaveBeenCalledTimes(1); // still inside the window
    clock += WINDOW;
    vi.advanceTimersByTime(WINDOW);
    await flush();
    expect(recheck).toHaveBeenCalledTimes(2);
  });

  it('a flood inside the window costs one more look, at its end — a restore just after the last look is not lost', async () => {
    const { r, recheck } = setup(async () => 0);
    r.request();
    await flush();
    for (let i = 0; i < 50; i++) {
      clock += 1000;
      r.request();
    }
    expect(recheck).toHaveBeenCalledTimes(1);
    clock += WINDOW;
    vi.advanceTimersByTime(WINDOW);
    await flush();
    expect(recheck).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(10 * WINDOW);
    await flush();
    expect(recheck).toHaveBeenCalledTimes(2); // nothing pending any more
  });

  it('a failed look changes nothing and does not jam the next one', async () => {
    const { r, recheck, onOpened } = setup(async () => { throw new Error('offline'); });
    r.request();
    await flush();
    expect(onOpened).not.toHaveBeenCalled();
    clock += WINDOW;
    r.request();
    await flush();
    expect(recheck).toHaveBeenCalledTimes(2);
  });

  it('reset drops what was pending', async () => {
    const { r, recheck } = setup(async () => 0);
    r.request();
    await flush();
    r.request(); // pending
    r.reset();
    vi.advanceTimersByTime(10 * WINDOW);
    await flush();
    expect(recheck).toHaveBeenCalledTimes(1);
  });
});

describe('what asks for a recheck', () => {
  const root = join(__dirname, '..', '..');
  it('the service worker passes the nudge to the open pages and shows nothing', () => {
    const sw = readCode(join(root, 'public/sw.js'));
    const branch = sw.slice(sw.indexOf("if (data.type === 'data') {"), sw.indexOf('if (sosTooOldToShow(data)) {'));
    expect(branch).toContain("inner.type === 'identities_check' || inner.alert_type === 'identities_check'");
    expect(branch).toContain("client.postMessage({ type: 'identities-check' })");
    expect(branch).not.toContain('showNotification');
    expect(branch.trimEnd().endsWith('return;\n  }')).toBe(true);
  });

  it('the map page asks on the nudge, and on becoming visible while a circle is locked since a reset', () => {
    const map = readCode(join(root, 'src/pages/MapView.tsx'));
    expect(map).toContain("recheck: () => recheckPreviousIdentities(import.meta.env.VITE_API_URL || '/api/v1'),");
    expect(map).toContain('onOpened: () => void fetchCircles(),');
    expect(map).toContain("if (e.data?.type === 'identities-check') identityRecheck.request();");
    expect(map).toContain("document.visibilityState === 'visible' && circles().some((c) => c.lockCause === 'reset')");
  });
});
