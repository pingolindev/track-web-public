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
import { join } from 'node:path';
import { FIRST_RETRY_MS, MAX_RETRY_MS, settleAuth } from './authStartup';
import type { AuthCheck } from '../stores/auth';
import { readCode } from './readCode.fixture';

/**
 * A failed session check does not send the page to the sign-in page, which
 * hands a signed-in visitor straight back: the tab would bounce between the
 * two during any outage. It waits, says so, and asks again; only a confirmed
 * signed-out answer leaves.
 */
const checks = (...outcomes: (AuthCheck | 'throw')[]) => {
  const fn = vi.fn(async () => {
    const o = outcomes.length > 1 ? outcomes.shift()! : outcomes[0];
    if (o === 'throw') throw new Error('boom');
    return o;
  });
  return fn;
};

describe('settleAuth', () => {
  it('a failure waits and asks again, with backoff, until the answer is confirmed', async () => {
    const check = checks('unreachable', 'unreachable', 'unreachable', 'signedIn');
    const waits: number[] = [];
    const told: number[] = [];
    const outcome = await settleAuth(check, { onUnreachable: (ms) => told.push(ms), wait: async (ms) => { waits.push(ms); } });
    expect(outcome).toBe('signedIn');
    expect(check).toHaveBeenCalledTimes(4);
    expect(waits).toEqual([FIRST_RETRY_MS, FIRST_RETRY_MS * 2, FIRST_RETRY_MS * 4]);
    expect(told).toEqual(waits);
  });

  it('a confirmed signed-out answer is returned at once, with no wait', async () => {
    const wait = vi.fn(async () => {});
    expect(await settleAuth(checks('signedOut'), { onUnreachable: () => {}, wait })).toBe('signedOut');
    expect(wait).not.toHaveBeenCalled();
  });

  it('a check that throws learned nothing: it counts as unreachable', async () => {
    const wait = vi.fn(async () => {});
    expect(await settleAuth(checks('throw', 'signedOut'), { onUnreachable: () => {}, wait })).toBe('signedOut');
    expect(wait).toHaveBeenCalledTimes(1);
  });

  it('the wait grows to 30 s and stays there', async () => {
    const waits: number[] = [];
    const outcomes: AuthCheck[] = [...Array(8).fill('unreachable'), 'signedIn'];
    await settleAuth(checks(...outcomes), { onUnreachable: () => {}, wait: async (ms) => { waits.push(ms); } });
    expect(MAX_RETRY_MS).toBe(30_000);
    expect(waits).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000]);
  });
});

describe('the start-up page', () => {
  const app = readCode(join(__dirname, '../App.tsx'));
  const en = JSON.parse(readCode(join(__dirname, 'i18n/locales/en.json')));

  it('leaves for sign-in only on a confirmed signed-out answer', () => {
    expect(app).toContain('const outcome = await settleAuth(() => authStore.checkAuth(), {');
    expect(app).toMatch(/if \(outcome === 'signedIn' && authStore\.isAuthenticated\(\)\) \{\s*if \(!\(await preferencesRead\)\) await preferencesStore\.fetchPreferences\(\);\s*\} else \{\s*authStore\.redirectToLogin\(\);\s*\}/);
    // Exactly one way to the sign-in page, and none from a failure after the check.
    expect(app.match(/redirectToLogin\(\)/g)?.length).toBe(1);
    expect(app).not.toMatch(/catch \(e\) \{[^}]*redirectToLogin/);
  });

  it('while it can\'t reach Track it says so, retrying, with Try now (early when back online)', () => {
    expect(app).toContain("{t('app.cantReach')}");
    expect(app).toContain("onClick={() => retryNow?.()}");
    expect(app).toContain("window.addEventListener('online', done);");
    expect(en.app.cantReach).toBe("Can't reach Track. Retrying…");
    expect(en.app.tryNow).toBe('Try now');
    for (const lang of ['de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh']) {
      const strings = JSON.parse(readCode(join(__dirname, `i18n/locales/${lang}.json`)));
      expect(typeof strings.app?.cantReach, `${lang} app.cantReach`).toBe('string');
      expect(typeof strings.app?.tryNow, `${lang} app.tryNow`).toBe('string');
    }
  });
});

describe('the preferences are read alongside the session check', () => {
  const app = readCode(join(__dirname, '../App.tsx'));
  const mount = app.indexOf('onMount(async () => {');
  const at = (text: string) => app.indexOf(text, mount);

  it('the read starts before the check, and the map waits for it', () => {
    const read = at('const preferencesRead = preferencesStore.fetchPreferences();');
    expect(read).toBeGreaterThan(mount);
    expect(read).toBeLessThan(at('await settleAuth('));
    // Waited for (and asked again when it got no answer) before the page stops loading.
    const waited = at('if (!(await preferencesRead)) await preferencesStore.fetchPreferences();');
    expect(waited).toBeGreaterThan(at('await settleAuth('));
    expect(waited).toBeLessThan(at('setLoading(false);\n    }\n  });'));
    expect(app.match(/fetchPreferences\(\)/g)?.length).toBe(2);
  });
});
