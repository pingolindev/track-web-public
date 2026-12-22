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

import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Which queries the city index is asked. The check that keeps "900" and "e st"
 * from downloading the lists counts letters of any alphabet: asking for three
 * English letters in a row would leave out "Köln", "Łódź" and every name in
 * another script.
 */
vi.mock('idb', () => ({
  openDB: async () => ({ get: async () => undefined, put: async () => {}, delete: async () => {}, count: async () => 0, getAllKeys: async () => [] }),
}));
vi.mock('../../stores/config', () => ({ getGeocodingCdnUrl: () => 'https://cdn.test' }));

const asked: string[] = [];
const contexts: unknown[] = [];
class FakeWorker {
  private listeners = new Set<(e: { data: unknown }) => void>();
  addEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.add(fn); }
  removeEventListener(_t: string, fn: (e: { data: unknown }) => void) { this.listeners.delete(fn); }
  private reply(data: unknown) { queueMicrotask(() => { for (const fn of [...this.listeners]) fn({ data }); }); }
  postMessage(msg: { type: string; requestId?: string; query?: string; context?: unknown }) {
    if (msg.type === 'initAbsurdSql') return this.reply({ type: 'absurdSqlReady' });
    if (msg.type === 'forwardCity') { asked.push(msg.query!); contexts.push(msg.context); return this.reply({ type: 'forwardCityResult', results: [], requestId: msg.requestId }); }
    return this.reply({ type: 'error', message: `unexpected ${msg.type}`, requestId: msg.requestId });
  }
  terminate() {}
}
vi.stubGlobal('Worker', FakeWorker);
vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });

let service: typeof import('./service').geocodingService;
beforeEach(async () => {
  vi.resetModules();
  asked.length = 0;
  contexts.length = 0;
  ({ geocodingService: service } = await import('./service'));
});
/** Typing: nothing is downloaded, the lists at hand are searched. */
const ask = async (q: string) => { asked.length = 0; await service.searchCities(q, 6, false); return asked.length; };

describe('the city index is asked', () => {
  it.each(['München', 'Köln', 'Łódź', 'Pécs', 'Győr', 'Ústí', 'Ulm', 'Den Haag', "'s-Gravenhage"])('%s', async (q) => {
    expect(await ask(q)).toBe(1);
  });
  it.each(['Москва', 'Αθήνα', 'القاهرة', 'ירושלים', 'दिल्ली', 'กรุงเทพ', 'თბილისი'])('in another alphabet: %s', async (q) => {
    expect(await ask(q)).toBe(1);
  });
  it.each(['東京', '서울', '大阪市', 'とうきょう', 'トウキョウ'])('in a script that needs two characters: %s', async (q) => {
    expect(await ask(q)).toBe(1);
  });
});

describe('it is not asked', () => {
  it.each(['', '  ', '900', 'e', 'st', 'e st', 'ab', 'ко', '都', '12 Rue de Rivoli', '900 e 11th austin', '5 東京'])('%j', async (q) => {
    expect(await ask(q)).toBe(0);
  });
});

describe('the search knows', () => {
  const from = async (opts?: Parameters<typeof service.searchCities>[3]) => {
    contexts.length = 0;
    await service.searchCities('München', 6, false, opts);
    return contexts[0];
  };
  const as = (language: string, languages: string[], page = 'en') => {
    vi.stubGlobal('navigator', { language, languages });
    vi.stubGlobal('document', { documentElement: { lang: page } });
  };

  it('where the person looks, their country, and their languages, the page\'s first', async () => {
    as('de-CH', ['de-CH', 'fr', 'en-US'], 'de');
    expect(await from({ at: { lat: 47.4, lng: 8.5 } })).toEqual({ at: { lat: 47.4, lng: 8.5 }, typing: true, home: 'CH', languages: ['de', 'de-CH', 'fr', 'en-US'], nearly: true });
  });
  it('that a town out of an address is whole', async () => {
    as('en-US', ['en-US']);
    expect(await from({ typing: false })).toMatchObject({ typing: false, home: 'US', at: undefined });
  });
  it('nothing it was not told', async () => {
    as('de', ['de'], '');
    expect(await from()).toEqual({ at: undefined, typing: true, home: null, languages: ['de'], nearly: true });
    vi.stubGlobal('navigator', undefined);
    vi.stubGlobal('document', undefined);
    expect(await from()).toEqual({ at: undefined, typing: true, home: null, languages: [], nearly: true });
  });
  it('a misspelling of another town only once no list to be fetched has one called it', async () => {
    as('en-US', ['en-US']);
    contexts.length = 0;
    await service.searchCities('Ferlach', 6, true);
    const nearly = contexts.map((c) => (c as { nearly?: boolean }).nearly);
    expect(nearly.length).toBeGreaterThan(1);
    expect(nearly).toEqual([...nearly.slice(0, -1).map(() => false), true]);
    // Typing fetches nothing: what is loaded is all there is.
    expect(await from()).toMatchObject({ nearly: true });
  });
  it('the languages of a browser that has no list of them', async () => {
    vi.stubGlobal('navigator', { language: 'pl-PL' });
    vi.stubGlobal('document', { documentElement: { lang: 'en' } });
    expect(await from()).toMatchObject({ home: 'PL', languages: ['en', 'pl-PL'] });
  });
});
