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
import { resolve } from 'path';
import { FORGET_WAIT_MS, nextHop, runForgetAccount, type RouteWindow } from './forgetAccountRoute';
import type { ForgetDeps } from './lib/forgetAccount';
import { MemoryPendingStorage } from './lib/pending/storage';
import { readCode } from './lib/readCode.fixture';

/**
 * Track web's `/forget-account#r=<receipt>`: the fragment is stripped before
 * anything else; the receipt verified under this host's keys; verified, the
 * erased account's data goes; refused, nothing does; either way on to the
 * next hop, from this host, never from the request; no request is made.
 */

const V = JSON.parse(readCode(resolve(__dirname, 'lib/__vectors__/erasure_receipt_v1.json'))) as {
  public_keys_hex: string[];
  verify_at: number;
  cases: Array<{ name: string; receipt: string; payload: string }>;
};
const receiptOf = (name: string) => V.cases.find((c) => c.name === name)!.receipt;
const SUB = JSON.parse(V.cases.find((c) => c.name === 'valid')!.payload).sub as string;
const OTHER = 'bbbbbbbb-1111-4222-8333-444444444444';

function memoryStorage(): Storage & { dump(): Record<string, string> } {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); },
    clear: () => m.clear(),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    get length() { return m.size; },
    dump: () => Object.fromEntries(m),
  };
}

describe('the forget route', () => {
  let steps: string[];
  let local: ReturnType<typeof memoryStorage>;
  let deps: ForgetDeps;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    steps = [];
    local = memoryStorage();
    local.setItem(`pingolin.pinned_keys.${SUB}`, 'the erased account\'s pins');
    local.setItem(`pingolin.pinned_keys.${OTHER}`, 'another account\'s pins');
    deps = {
      local: new Proxy(local, {
        get(target, prop, receiver) {
          if (prop === 'removeItem') return (k: string) => { steps.push(`remove ${k}`); target.removeItem(k); };
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as Storage,
      session: memoryStorage(),
      pending: async () => new MemoryPendingStorage(),
      dropDatabase: () => {},
      dropTileCache: async () => {},
    };
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const page = (host: string, hash: string): RouteWindow & { went: string[] } => {
    const went: string[] = [];
    const w = {
      went,
      location: { hash, pathname: '/forget-account', search: '', hostname: host, replace: (url: string) => { steps.push('leave'); went.push(url); } },
      history: { replaceState: (_d: unknown, _u: string, url?: string) => { steps.push(`strip ${url}`); w.location.hash = ''; } },
    };
    return w;
  };

  /** The route as dev runs it, with the file's test key as dev's (the keys come by host). */
  const devWithTestKey = async () => (w: RouteWindow, d: ForgetDeps, now: () => number) =>
    // v1's vectors carry no ML-DSA half: these cases run with no ML-DSA key (the cases below have
    // one).
    runForgetAccount(w, d, now, (host) => (host === 'track.pingolindev.com' ? V.public_keys_hex : []), undefined, () => []);

  it('a valid receipt: the fragment first, then the erased account\'s data, then on to Note\'s route with the same receipt; no request', async () => {
    const run = await devWithTestKey();
    const w = page('track.pingolindev.com', `#r=${receiptOf('valid')}`);
    await run(w, deps, () => V.verify_at);
    expect(steps[0]).toBe('strip /forget-account');
    expect(steps).toContain(`remove pingolin.pinned_keys.${SUB}`);
    expect(steps[steps.length - 1]).toBe('leave');
    expect(local.dump()).toEqual({ [`pingolin.pinned_keys.${OTHER}`]: 'another account\'s pins' });
    expect(w.went).toEqual([`https://note.pingolindev.com/forget-account#r=${receiptOf('valid')}`]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a refused receipt (each kind of refusal), or none: nothing deleted, and still on to the next hop', async () => {
    const run = await devWithTestKey();
    for (const name of ['flipped_signature_byte', 'signed_by_other_key', 'expired', 'wrong_aud', 'aud_note_web_only', 'extra_field', 'missing_field', 'non_canonical_sub', 'padded', 'no_context_prefix', 'non_canonical_s']) {
      steps = [];
      const w = page('track.pingolindev.com', `#r=${receiptOf(name)}`);
      await run(w, deps, () => V.verify_at);
      expect(steps.filter((s) => s.startsWith('remove')), name).toEqual([]);
      expect(w.went, name).toHaveLength(1);
    }
    steps = [];
    const none = page('track.pingolindev.com', '');
    await run(none, deps, () => V.verify_at);
    expect(steps).toEqual(['strip /forget-account', 'leave']);
    expect(none.went).toEqual(['https://note.pingolindev.com/forget-account']);
    expect(local.dump()[`pingolin.pinned_keys.${SUB}`]).toBe('the erased account\'s pins');
  });

  it('a store that never answers holds the hop up at most the wait: the synchronous deletes are done, and it moves on', async () => {
    const never = new Promise<never>(() => {});
    const stuck: ForgetDeps = { ...deps, pending: () => never };
    const w = page('track.pingolindev.com', `#r=${receiptOf('valid')}`);
    const started = Date.now();
    await runForgetAccount(w, stuck, () => V.verify_at, (host) => (host === 'track.pingolindev.com' ? V.public_keys_hex : []), 50, () => []);
    expect(Date.now() - started, 'it waited, and not for ever').toBeGreaterThanOrEqual(45);
    expect(steps[0]).toBe('strip /forget-account');
    expect(steps).toContain(`remove pingolin.pinned_keys.${SUB}`);
    expect(steps[steps.length - 1]).toBe('leave');
    expect(w.went).toEqual([`https://note.pingolindev.com/forget-account#r=${receiptOf('valid')}`]);
    expect(FORGET_WAIT_MS).toBe(5000);
  });

  it('prod: a receipt prod\'s key did not sign deletes nothing, and it goes on to prod\'s Note', async () => {
    const w = page('track.pingolin.com', `#r=${receiptOf('valid')}`);
    await runForgetAccount(w, deps, () => V.verify_at);
    expect(steps.filter((s) => s.startsWith('remove'))).toEqual([]);
    expect(w.went).toEqual([`https://note.pingolin.com/forget-account#r=${receiptOf('valid')}`]);
  });

  it('the next hop comes from the exact host only: an unknown host forwards the receipt nowhere; a malformed receipt is not forwarded', () => {
    const r = receiptOf('valid');
    expect(nextHop('track.pingolindev.com', r)).toBe(`https://note.pingolindev.com/forget-account#r=${r}`);
    expect(nextHop('track.pingolin.com', r)).toBe(`https://note.pingolin.com/forget-account#r=${r}`);
    for (const host of ['localhost', 'evil.example', 'track.pingolindev.com.evil.example', 'TRACK.pingolin.com']) expect(nextHop(host, r), host).toBe('/');
    expect(nextHop('track.pingolindev.com', 'x"><script>')).toBe('https://note.pingolindev.com/forget-account');
    expect(nextHop('track.pingolindev.com', null)).toBe('https://note.pingolindev.com/forget-account');
  });

  it('the entry runs the route instead of the app: nothing else is loaded on /forget-account, and its page asks for nothing (no hint in index.html; the app\'s are added off the route)', () => {
    const entry = readCode(resolve(__dirname, 'index.tsx'));
    const route = "if (window.location.pathname === '/forget-account') {\n  void import('./forgetAccountRoute').then((route) => route.runForgetAccount());\n} else {\n";
    expect(entry).toContain(route);
    const offRoute = entry.slice(entry.indexOf(route) + route.length);
    expect(offRoute).toMatch(/^[\s\S]*hint\('preconnect', 'https:\/\/pmtiles\.pingolin\.com'\);[\s\S]*hint\('preload', '\/api\/config', 'fetch'\);\n  void import\('\.\/main'\);\n\}$/);
    expect(entry.slice(0, entry.indexOf(route)).match(/hint\('/g), 'no hint before the route is chosen').toBeNull();
    expect(entry, 'crossorigin anonymous: the app\'s fetch reuses the preload').toContain("link.crossOrigin = 'anonymous';");
    expect(entry.match(/^import /gm)).toBeNull();
    // The one page every path is served (the route's too): no preload, prefetch or preconnect in
    // it.
    const html = readCode(resolve(__dirname, '..', 'index.html'));
    expect(html.match(/<link[^>]*rel="(?:preload|prefetch|preconnect|dns-prefetch|modulepreload)"/g)).toBeNull();
  });

  // The receipt signature's ML-DSA half (`m`), with dev's keys as the vectors' test keys.
  describe("with the receipt signature's ML-DSA half", () => {
    const M = JSON.parse(readCode(resolve(__dirname, 'lib/__vectors__/erasure_receipt_mldsa_v1.json'))) as {
      public_key_hex: string; receipt: string; verify_at: number; half: string;
    };
    const run = (w: RouteWindow, mldsa: readonly string[]) => runForgetAccount(
      w, deps, () => M.verify_at, (host) => (host === 'track.pingolindev.com' ? V.public_keys_hex : []), 2000, () => mldsa,
    );

    it('a receipt with its half: verified, the account\'s data goes, and the half goes on to Note with the receipt', async () => {
      const w = page('track.pingolindev.com', `#r=${M.receipt}&m=${M.half}`);
      await run(w, [M.public_key_hex]);
      expect(steps).toContain(`remove pingolin.pinned_keys.${SUB}`);
      expect(w.went).toEqual([`https://note.pingolindev.com/forget-account#r=${M.receipt}&m=${M.half}`]);
    });

    it('without its half where the host has ML-DSA keys: nothing deleted, and on to Note with the receipt alone', async () => {
      const w = page('track.pingolindev.com', `#r=${M.receipt}`);
      await run(w, [M.public_key_hex]);
      expect(steps).not.toContain(`remove pingolin.pinned_keys.${SUB}`);
      expect(w.went).toEqual([`https://note.pingolindev.com/forget-account#r=${M.receipt}`]);
    });

    it('nextHop passes on only a half shaped like one', () => {
      expect(nextHop('track.pingolindev.com', M.receipt, 'x')).toBe(`https://note.pingolindev.com/forget-account#r=${M.receipt}`);
      expect(nextHop('track.pingolindev.com', M.receipt, M.half)).toBe(`https://note.pingolindev.com/forget-account#r=${M.receipt}&m=${M.half}`);
    });
  });
});
