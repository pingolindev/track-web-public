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

import { describe, it, expect, beforeEach } from 'vitest';
import { createRoot } from 'solid-js';
import { createPrivacyZonesStore, ZONES_SYNC_EVERY_MS, type PrivacyZonesDeps, type ZonesBlob, type ZonesFetch, type ZonesPut } from './privacyZones';
import { encodeZoneList, MAX_ZONES, upsertZone, deleteZone, type PrivacyZone, type PrivacyZoneList } from '../lib/privacyZones';

/**
 * The web's copy of the phones' list rules (track-android's
 * PrivacyZoneRepository): read, unreadable, older, under a replaced key, and the
 * save that names its revision. A "seal" here is the plaintext itself, "bad"
 * doesn't open, and the nonce "replaced" stands for a personal key the account
 * has replaced.
 */

const HOME: PrivacyZone = { id: '0f1e2d3c-0000-4000-8000-000000000001', name: 'Home', lat: 52.52, lng: 13.405, radiusM: 500 };
const WORK: PrivacyZone = { id: '0f1e2d3c-0000-4000-8000-000000000002', name: '', lat: 52.53, lng: 13.38, radiusM: 200 };
const GYM: PrivacyZone = { id: '0f1e2d3c-0000-4000-8000-000000000003', name: 'Gym', lat: 48.85, lng: 2.35, radiusM: 300 };

const blobOf = (list: PrivacyZoneList, revision = list.revision): ZonesBlob => ({ revision, nonce: 'n', ciphertext: encodeZoneList(list) });
const underReplacedKey = (list: PrivacyZoneList): ZonesBlob => ({ ...blobOf(list), nonce: 'replaced' });

/** A server holding one list, as the real one does: a save lands only from the stored revision. */
class FakeServer {
  stored: ZonesBlob | null = null;
  fetches: Array<() => ZonesFetch> = [];
  puts: { expected_revision: number; nonce: string; ciphertext: string }[] = [];
  /** Runs once before the next PUT is judged: another device saving in between. */
  beforePut: Array<() => void> = [];

  fetch = async (): Promise<ZonesFetch> => {
    const next = this.fetches.shift();
    if (next) return next();
    return { kind: 'blob', blob: this.stored };
  };

  put = async (body: { expected_revision: number; nonce: string; ciphertext: string }): Promise<ZonesPut> => {
    this.puts.push(body);
    this.beforePut.shift()?.();
    const current = this.stored?.revision ?? 0;
    if (body.expected_revision !== current) return { kind: 'changed' };
    this.stored = { revision: current + 1, nonce: body.nonce, ciphertext: body.ciphertext };
    return { kind: 'saved', revision: current + 1 };
  };
}

let server: FakeServer;
let canSeal: boolean;
let now: number;

function store() {
  const deps: PrivacyZonesDeps = {
    fetch: () => server.fetch(),
    put: (body) => server.put(body),
    canSeal: () => canSeal,
    seal: (json) => ({ nonce: 'n', ciphertext: json }),
    open: (sealed) => {
      if (sealed.ciphertext === 'bad') throw new Error('does not open');
      return { json: sealed.ciphertext, keyInUse: sealed.nonce !== 'replaced' };
    },
    now: () => now,
  };
  return createRoot(() => createPrivacyZonesStore(deps));
}

/** What the server holds now, opened. */
const held = () => (server.stored ? JSON.parse(server.stored.ciphertext) : null);

beforeEach(() => {
  server = new FakeServer();
  canSeal = true;
  now = 1_000_000;
});

describe('reading the list', () => {
  it('none saved (data null) is known and empty, without the personal key too', async () => {
    canSeal = false;
    const zones = store();
    expect(zones.known()).toBe(false);
    expect(await zones.load()).toBe(true);
    expect(zones.zones()).toEqual([]);
    expect(zones.notLoaded()).toBe(false);
  });

  it('a server without privacy zones (the 404 the browser deps turn into data null) is none', async () => {
    server.fetches.push(() => ({ kind: 'blob', blob: null }));
    const zones = store();
    expect(await zones.load()).toBe(true);
    expect(zones.zones()).toEqual([]);
  });

  it('a list that opens is taken', async () => {
    server.stored = blobOf({ revision: 4, zones: [HOME, WORK] });
    const zones = store();
    expect(await zones.load()).toBe(true);
    expect(zones.zones()).toEqual([HOME, WORK]);
  });

  it('no answer is not "no zones": nothing is known', async () => {
    server.fetches.push(() => ({ kind: 'failed' }));
    const zones = store();
    expect(await zones.load()).toBe(false);
    expect(zones.known()).toBe(false);
    expect(zones.notLoaded()).toBe(true);
  });

  it('unreadable is not empty: a list that doesn\'t open, or without the personal key, leaves nothing known', async () => {
    server.stored = { revision: 2, nonce: 'n', ciphertext: 'bad' };
    const a = store();
    expect(await a.load()).toBe(false);
    expect(a.zones()).toBeNull();
    expect(a.notLoaded()).toBe(true);

    server.stored = blobOf({ revision: 2, zones: [HOME] });
    canSeal = false;
    const b = store();
    expect(await b.load()).toBe(false);
    expect(b.zones()).toBeNull();
  });

  it('a list relabelled as another revision doesn\'t read', async () => {
    server.stored = blobOf({ revision: 2, zones: [HOME] }, 3);
    const zones = store();
    expect(await zones.load()).toBe(false);
    expect(zones.zones()).toBeNull();
  });

  it('an unreadable list after a readable one leaves the one this tab has', async () => {
    server.stored = blobOf({ revision: 2, zones: [HOME] });
    const zones = store();
    await zones.load();
    server.stored = { revision: 3, nonce: 'n', ciphertext: 'bad' };
    expect(await zones.load()).toBe(true);
    expect(zones.zones()).toEqual([HOME]);
    expect(zones.notLoaded()).toBe(true);
  });

  it('a server can\'t hand an older list back: revision 3 seen, 2 or none served, 3 stays', async () => {
    server.stored = blobOf({ revision: 3, zones: [HOME, WORK] });
    const zones = store();
    await zones.load();
    server.stored = blobOf({ revision: 2, zones: [] });
    await zones.load();
    expect(zones.zones()).toEqual([HOME, WORK]);
    server.stored = null;
    await zones.load();
    expect(zones.zones()).toEqual([HOME, WORK]);
    expect(zones.notLoaded()).toBe(true);
  });
});

describe('a list under a personal key the account has replaced', () => {
  it('is taken, and a newer one under the key in use after it', async () => {
    server.stored = underReplacedKey({ revision: 4, zones: [HOME] });
    const zones = store();
    expect(await zones.load()).toBe(true);
    expect(zones.zones()).toEqual([HOME]);
    expect(zones.notLoaded()).toBe(false);
    server.stored = blobOf({ revision: 5, zones: [HOME, WORK] });
    await zones.load();
    expect(zones.zones()).toEqual([HOME, WORK]);
  });

  it('never shuts out the real one: revision 900 under the replaced key, then 6 under the key in use', async () => {
    server.stored = underReplacedKey({ revision: 900, zones: [] });
    const zones = store();
    await zones.load();
    expect(zones.zones()).toEqual([]);
    server.stored = blobOf({ revision: 6, zones: [HOME] });
    expect(await zones.load()).toBe(true);
    expect(zones.zones()).toEqual([HOME]);
    expect(zones.notLoaded()).toBe(false);
  });

  it('counts at once when it is newer, and the one before it is still accepted afterwards', async () => {
    server.stored = blobOf({ revision: 6, zones: [HOME] });
    const zones = store();
    await zones.load();
    server.stored = underReplacedKey({ revision: 7, zones: [HOME, GYM] });
    await zones.load();
    expect(zones.zones()).toEqual([HOME, GYM]);
    server.stored = blobOf({ revision: 6, zones: [HOME] });
    await zones.load();
    expect(zones.zones()).toEqual([HOME]);
    expect(zones.notLoaded()).toBe(false);
  });

  it('is refused when it is older than one seen under the key in use', async () => {
    server.stored = blobOf({ revision: 6, zones: [HOME] });
    const zones = store();
    await zones.load();
    server.stored = underReplacedKey({ revision: 5, zones: [] });
    await zones.load();
    expect(zones.zones()).toEqual([HOME]);
    expect(zones.notLoaded()).toBe(true);
  });

  it('is refused when it is older than the one this tab has, though that is under a replaced key too', async () => {
    server.stored = underReplacedKey({ revision: 7, zones: [HOME, GYM] });
    const zones = store();
    await zones.load();
    server.stored = underReplacedKey({ revision: 6, zones: [HOME] });
    await zones.load();
    expect(zones.zones()).toEqual([HOME, GYM]);
    expect(zones.notLoaded()).toBe(true);
    expect(await zones.save((list) => upsertZone(list, WORK))).toBe('not_loaded');
    expect(server.puts).toEqual([]);
    // One under the key in use keeps its own rule.
    server.stored = blobOf({ revision: 6, zones: [HOME] });
    await zones.load();
    expect(zones.zones()).toEqual([HOME]);
    expect(zones.notLoaded()).toBe(false);
  });

  it('is a list all the same: "none saved" is not believed over it, and no edit starts from nothing', async () => {
    server.stored = underReplacedKey({ revision: 3, zones: [HOME] });
    const zones = store();
    await zones.load();
    server.stored = null;
    expect(await zones.load()).toBe(true);
    expect(zones.zones()).toEqual([HOME]);
    expect(zones.notLoaded()).toBe(true);
    expect(await zones.save((list) => upsertZone(list, GYM))).toBe('not_loaded');
    expect(server.puts).toEqual([]);
  });

  it('is not saved again by a read; an edit saves it under the key in use, which then counts as seen', async () => {
    server.stored = underReplacedKey({ revision: 3, zones: [HOME] });
    const zones = store();
    await zones.load();
    expect(server.puts).toEqual([]);
    expect(await zones.save((list) => upsertZone(list, GYM))).toBe('saved');
    expect(server.stored).toEqual({ ...blobOf({ revision: 4, zones: [HOME, GYM] }) });
    server.stored = underReplacedKey({ revision: 3, zones: [HOME] });
    await zones.load();
    expect(zones.zones()).toEqual([HOME, GYM]);
  });
});

describe('saving an edit', () => {
  it('the first save names revision 0 and writes revision 1 inside', async () => {
    const zones = store();
    expect(await zones.save((list) => upsertZone(list, HOME))).toBe('saved');
    expect(server.puts).toHaveLength(1);
    expect(server.puts[0].expected_revision).toBe(0);
    expect(held()).toEqual({ format: 1, revision: 1, zones: [{ id: HOME.id, name: 'Home', lat: 52.52, lng: 13.405, radius_m: 500 }] });
    expect(zones.zones()).toEqual([HOME]);
  });

  it('an edit, then a delete, each from the newest revision', async () => {
    server.stored = blobOf({ revision: 1, zones: [HOME] });
    const zones = store();
    const moved = { ...HOME, radiusM: 750 };
    expect(await zones.save((list) => upsertZone(list, moved))).toBe('saved');
    expect(await zones.save((list) => deleteZone(list, HOME.id))).toBe('saved');
    expect(server.puts.map((p) => p.expected_revision)).toEqual([1, 2]);
    expect(held()).toEqual({ format: 1, revision: 3, zones: [] });
    expect(zones.zones()).toEqual([]);
  });

  it('another device saved in between (409): read again, apply the same edit, save once more; nothing is lost', async () => {
    server.stored = blobOf({ revision: 1, zones: [HOME] });
    server.beforePut.push(() => {
      server.stored = blobOf({ revision: 2, zones: [HOME, WORK] });
    });
    const zones = store();
    expect(await zones.save((list) => upsertZone(list, GYM))).toBe('saved');
    expect(server.puts.map((p) => p.expected_revision)).toEqual([1, 2]);
    expect(held().revision).toBe(3);
    expect(held().zones.map((z: { id: string }) => z.id)).toEqual([HOME.id, WORK.id, GYM.id]);
    expect(zones.zones()).toEqual([HOME, WORK, GYM]);
  });

  it('a second 409 in a row: it says so and stops', async () => {
    server.stored = blobOf({ revision: 1, zones: [HOME] });
    let n = 1;
    const otherDevice = () => {
      n++;
      server.stored = blobOf({ revision: n, zones: [HOME] });
    };
    server.beforePut.push(otherDevice, otherDevice);
    const zones = store();
    expect(await zones.save((list) => upsertZone(list, GYM))).toBe('failed');
    expect(server.puts).toHaveLength(2);
  });

  it('a list that doesn\'t open here is never saved over', async () => {
    server.stored = { revision: 5, nonce: 'n', ciphertext: 'bad' };
    const zones = store();
    expect(await zones.save((list) => upsertZone(list, HOME))).toBe('not_loaded');
    expect(server.puts).toEqual([]);
    expect(server.stored?.ciphertext).toBe('bad');
  });

  it('without the personal key in use nothing is sealed, even over none saved', async () => {
    canSeal = false;
    const zones = store();
    expect(await zones.save((list) => upsertZone(list, HOME))).toBe('not_loaded');
    expect(server.puts).toEqual([]);
  });

  it('an older list than one seen is never the base of a save', async () => {
    server.stored = blobOf({ revision: 3, zones: [HOME] });
    const zones = store();
    await zones.load();
    server.stored = blobOf({ revision: 2, zones: [] });
    expect(await zones.save((list) => upsertZone(list, GYM))).toBe('not_loaded');
    expect(server.puts).toEqual([]);
  });

  it('no answer to the read: nothing is written', async () => {
    server.fetches.push(() => ({ kind: 'failed' }));
    const zones = store();
    expect(await zones.save((list) => upsertZone(list, HOME))).toBe('failed');
    expect(server.puts).toEqual([]);
  });

  it(`a list of ${MAX_ZONES} takes no more`, async () => {
    const full = Array.from({ length: MAX_ZONES }, (_, i) => ({ ...HOME, id: `0f1e2d3c-0000-4000-8000-${String(100 + i).padStart(12, '0')}` }));
    server.stored = blobOf({ revision: 1, zones: full });
    const zones = store();
    expect(await zones.save((list) => upsertZone(list, GYM))).toBe('full');
    expect(server.puts).toEqual([]);
  });

  it('a zone the phones would refuse is not saved', async () => {
    const zones = store();
    expect(await zones.save((list) => upsertZone(list, { ...HOME, radiusM: 120 }))).toBe('failed');
    expect(await zones.save((list) => upsertZone(list, { ...HOME, id: 'HOME' }))).toBe('failed');
    expect(server.puts).toEqual([]);
  });

  it('a refused save (not a 409) says so', async () => {
    const zones = store();
    server.put = async (body) => {
      server.puts.push(body);
      return { kind: 'failed' };
    };
    expect(await zones.save((list) => upsertZone(list, HOME))).toBe('failed');
    expect(server.puts).toHaveLength(1);
  });
});

describe('the account changes', () => {
  it('reset drops the list, and an answer for the account before it', async () => {
    server.stored = blobOf({ revision: 2, zones: [HOME] });
    const zones = store();
    await zones.load();
    let release!: () => void;
    server.fetches.push(() => ({ kind: 'blob', blob: blobOf({ revision: 7, zones: [WORK] }) }));
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetch = server.fetch;
    server.fetch = async () => {
      await gate;
      return fetch();
    };
    const pending = zones.load();
    zones.reset();
    expect(zones.zones()).toBeNull();
    release();
    await pending;
    expect(zones.zones()).toBeNull();
    // And the next account starts from no revision seen.
    server.fetch = fetch;
    server.stored = blobOf({ revision: 1, zones: [GYM] });
    await zones.load();
    expect(zones.zones()).toEqual([GYM]);
  });
});

describe('a position for a circle (a check-in)', () => {
  it('while the zones aren\'t known, no position goes', async () => {
    server.fetches.push(() => ({ kind: 'failed' }));
    const zones = store();
    expect(await zones.pointForCircle(52.52, 13.405)).toBeNull();
  });

  it('in a zone: its center, with its size as the accuracy; outside: the position itself', async () => {
    server.stored = blobOf({ revision: 1, zones: [HOME, WORK] });
    const zones = store();
    expect(await zones.pointForCircle(52.5212, 13.4061)).toEqual({ lat: HOME.lat, lng: HOME.lng, accuracyM: 500 });
    expect(await zones.pointForCircle(52.5212, 13.4061, 900)).toEqual({ lat: HOME.lat, lng: HOME.lng, accuracyM: 900 });
    expect(await zones.pointForCircle(48.1, 11.5)).toEqual({ lat: 48.1, lng: 11.5, accuracyM: null });
  });

  it('read again once the copy is older than the phones\' sync; a failed read keeps the copy', async () => {
    server.stored = blobOf({ revision: 1, zones: [] });
    const zones = store();
    expect(await zones.pointForCircle(52.5212, 13.4061)).toEqual({ lat: 52.5212, lng: 13.4061, accuracyM: null });
    server.stored = blobOf({ revision: 2, zones: [HOME] });
    now += ZONES_SYNC_EVERY_MS - 1;
    expect((await zones.pointForCircle(52.5212, 13.4061))?.lat).toBe(52.5212);
    now += 1;
    expect((await zones.pointForCircle(52.5212, 13.4061))?.lat).toBe(HOME.lat);
    now += ZONES_SYNC_EVERY_MS;
    server.fetches.push(() => ({ kind: 'failed' }));
    expect((await zones.pointForCircle(52.5212, 13.4061))?.lat).toBe(HOME.lat);
  });
});
