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

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { resolveObjectURL } from 'buffer';
import { createEffect, createRoot } from 'solid-js';
import {
  addVerifiedCircleKey, clearAllKeys, deleteCircleKey, generateAvatarKey, initCrypto, noteCircleKeyVersion, openAvatar, sealAvatar, storeSelfKey,
  unwrapAvatarKeyForCircle, unwrapAvatarKeyForSelf, wrapAvatarKeyForCircle, __deletePersonalKeyForTests,
} from '../lib/crypto';
import { avatarsStore, configureAvatars, MAX_PICTURES, type PictureRow } from './avatars';

/**
 * Profile pictures against a server that keeps track-backend's rules
 * (routes/avatars.rs: sizes, membership, versions, replace and cascade), over
 * the app's own API client and cryptography. What is pinned: what goes over
 * the wire opens for exactly whom it should, what comes back is shown only
 * when it is what it says it is, and every decrypted picture is revoked when
 * it goes.
 */

const ME = '11111111-1111-4111-8111-111111111111';
const ADA = '22222222-2222-4222-8222-222222222222';
const BEN = '33333333-3333-4333-8333-333333333333';
const X = 'c1d2e3f4-0516-4273-8495-a6b7c8d9eaf0';
const Y = 'c1d2e3f4-0516-4273-8495-a6b7c8d9eaf1';
const Z = 'c1d2e3f4-0516-4273-8495-a6b7c8d9eaf2';

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const un64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const filled = (byte: number) => new Uint8Array(32).fill(byte);

/** A JPEG as far as its header goes: `mark` tells one from another. */
const jpeg = (mark: number, side = 512) => new Uint8Array([
  0xff, 0xd8, 0xff, 0xfe, 0, 3, mark & 0x7f, 0xff, 0xc0, 0, 17, 8, side >> 8, side & 0xff, side >> 8, side & 0xff,
  3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 0xff, 0xd9,
]);

interface Row { avatar_id: string; ciphertext: string; nonce: string; owner_wrapped_key: string; owner_wrap_nonce: string }
interface Share { wrapped_key: string; nonce: string; key_version: number }
interface Answer { status: number; json: unknown }

/** track-backend's avatar routes, as far as this client can tell. */
class FakeServer {
  pictures = new Map<string, Row>();
  /** `avatar|circle` -> its share. */
  shares = new Map<string, Share>();
  circles = new Map<string, { keyVersion: number; members: Set<string> }>();
  asked: string[] = [];
  bodies: Array<{ path: string; body: any }> = [];
  /** Answers instead of the server's, first match first; null: no connection. */
  instead: Array<{ match: RegExp; times: number; answer: Answer | null }> = [];
  /** Held until let go. */
  gate: Promise<void> | null = null;
  /** The same, for the requests that match. */
  held: Array<{ match: RegExp; until: Promise<void> }> = [];
  /** Done, and the answer never arrives: first match first. */
  lost: Array<{ match: RegExp; times: number }> = [];

  private ok = (data: unknown = null): Answer => ({ status: 200, json: { success: true, data } });
  private no = (status: number, error: string, error_code?: string): Answer => ({ status, json: { success: false, error, error_code } });
  private size = (value: unknown, from: number, to = from) => {
    const n = typeof value === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(value) && value.length % 4 === 0 ? un64(value).length : -1;
    return n >= from && n <= to;
  };
  private shareProblem(s: any): Answer | null {
    if (!this.size(s.wrapped_key, 48) || !this.size(s.nonce, 24)) return this.no(400, 'has the wrong size');
    return Number.isInteger(s.key_version) && s.key_version >= 1 ? null : this.no(400, 'key_version must be at least 1');
  }

  /** The member's picture as the circle's members get it (live_avatar_shares). */
  live(circle: string, user: string): { row: Row; share: Share } | null {
    const row = this.pictures.get(user);
    const share = row && this.shares.get(`${row.avatar_id}|${circle}`);
    return row && share && this.circles.get(circle)?.members.has(user) ? { row, share } : null;
  }

  answer(method: string, path: string, body: any): Answer {
    const me = ME;
    const circleOf = (id: string) => {
      const c = this.circles.get(id);
      return c?.members.has(me) ? c : null;
    };
    let m: RegExpExecArray | null;
    if (path === '/api/v1/avatar' && method === 'GET') {
      const row = this.pictures.get(me);
      if (!row) return this.no(404, 'No photo');
      const shares = [...this.shares].filter(([k]) => k.startsWith(row.avatar_id)).map(([k, s]) => ({ circle_id: k.split('|')[1], key_version: s.key_version }));
      return this.ok({ ...row, updated_at: '2026-11-24T10:00:00Z', shares });
    }
    if (path === '/api/v1/avatar' && method === 'DELETE') {
      this.drop(me);
      return this.ok();
    }
    if (path === '/api/v1/avatar' && method === 'PUT') {
      // A random UUIDv4 (the server itself refuses only what is no UUID, and the nil one).
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(body.avatar_id)) return this.no(400, 'Invalid avatar_id');
      if (!this.size(body.ciphertext, 17, 131072) || !this.size(body.nonce, 24) || !this.size(body.owner_wrapped_key, 48) || !this.size(body.owner_wrap_nonce, 24)) return this.no(400, 'has the wrong size');
      if (body.shares.length > 50) return this.no(400, 'Too many circles');
      if (new Set(body.shares.map((s: any) => s.circle_id)).size !== body.shares.length) return this.no(400, 'A circle is listed twice');
      for (const s of body.shares) {
        const bad = this.shareProblem(s);
        if (bad) return bad;
        const c = circleOf(s.circle_id);
        if (!c) return this.no(404, 'Not a member of one of these circles');
        if (s.key_version > c.keyVersion) return this.no(400, "key_version is newer than the circle's key");
      }
      // An id names one picture for good: other bytes under it, or another account's, are refused.
      const named = [...this.pictures].find(([, p]) => p.avatar_id === body.avatar_id);
      if (named && (named[0] !== me || named[1].ciphertext !== body.ciphertext)) return this.no(409, 'Choose a new picture.', 'avatar_id_taken');
      this.drop(me);
      const { shares, ...row } = body;
      this.pictures.set(me, row);
      for (const { circle_id, ...s } of shares) this.shares.set(`${row.avatar_id}|${circle_id}`, s);
      return this.ok();
    }
    if ((m = /^\/api\/v1\/circles\/([^/]+)\/avatar-share$/.exec(path)) && method === 'PUT') {
      const bad = this.shareProblem(body);
      if (bad) return bad;
      if (this.pictures.get(me)?.avatar_id !== body.avatar_id) return this.no(404, 'No photo with that id');
      const c = circleOf(m[1]);
      if (!c) return this.no(404, 'Not a member of this circle');
      if (body.key_version > c.keyVersion) return this.no(400, "key_version is newer than the circle's key");
      const key = `${body.avatar_id}|${m[1]}`;
      if ((this.shares.get(key)?.key_version ?? 0) > body.key_version) return this.no(409, 'A newer key is already shared.', 'avatar_share_stale');
      this.shares.set(key, { wrapped_key: body.wrapped_key, nonce: body.nonce, key_version: body.key_version });
      return this.ok();
    }
    if ((m = /^\/api\/v1\/circles\/([^/]+)\/avatars$/.exec(path)) && method === 'GET') {
      const c = circleOf(m[1]);
      if (!c) return this.no(404, 'Not a member of this circle');
      return this.ok([...c.members].flatMap((user_id) => {
        const l = this.live(m![1], user_id);
        return l ? [{ user_id, avatar_id: l.row.avatar_id, ...l.share }] : [];
      }));
    }
    if ((m = /^\/api\/v1\/circles\/([^/]+)\/members\/([^/]+)\/avatar$/.exec(path)) && method === 'GET') {
      if (!circleOf(m[1])) return this.no(404, 'Not a member of this circle');
      const l = this.live(m[1], m[2]);
      return l ? this.ok({ avatar_id: l.row.avatar_id, ciphertext: l.row.ciphertext, nonce: l.row.nonce }) : this.no(404, 'No photo');
    }
    return this.no(404, `no route ${method} ${path}`);
  }

  drop(user: string) {
    const row = this.pictures.get(user);
    if (!row) return;
    for (const k of [...this.shares.keys()]) if (k.startsWith(row.avatar_id)) this.shares.delete(k);
    this.pictures.delete(user);
  }

  fetch = async (url: string, init: { method?: string; body?: string } = {}): Promise<Response> => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    this.asked.push(`${method} ${url}`);
    this.bodies.push({ path: `${method} ${url}`, body });
    if (this.gate) await this.gate;
    await this.held.find((h) => h.match.test(`${method} ${url}`))?.until;
    const other = this.instead.find((i) => i.times > 0 && i.match.test(`${method} ${url}`));
    if (other) other.times--;
    if (other?.answer === null) throw new TypeError('Failed to fetch');
    const { status, json } = other?.answer ?? this.answer(method, url, body);
    const gone = this.lost.find((l) => l.times > 0 && l.match.test(`${method} ${url}`));
    if (gone) {
      gone.times--;
      throw new TypeError('Failed to fetch');
    }
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  };

  /** A member's picture, sealed and shared as their app does it: in `circle`, under the key this browser holds there. */
  share(user: string, circle: string, picture: Uint8Array, over: { avatarId?: string; sealFor?: string } = {}): string {
    const avatarId = over.avatarId ?? crypto.randomUUID();
    const key = generateAvatarKey();
    const sealed = sealAvatar(key, over.sealFor ?? user, avatarId, picture);
    const wrap = wrapAvatarKeyForCircle(circle, key, user, avatarId);
    this.drop(user);
    this.pictures.set(user, { avatar_id: avatarId, ciphertext: b64(sealed.ciphertext), nonce: b64(sealed.nonce), owner_wrapped_key: '', owner_wrap_nonce: '' });
    this.shares.set(`${avatarId}|${circle}`, { wrapped_key: b64(wrap.wrapped), nonce: b64(wrap.nonce), key_version: wrap.keyVersion });
    return avatarId;
  }

  roster(circle: string): PictureRow[] {
    return [...this.circles.get(circle)!.members].map((userId) => ({ userId, avatarId: this.live(circle, userId)?.row.avatar_id ?? null }));
  }
}

let server: FakeServer;
let circleList: Array<{ id: string; keyVersion: number }>;
let decodes: (picture: Blob) => Promise<boolean>;
let revoked: string[];
let made: string[];

/** Everything on its way has landed. */
const settle = async () => { for (let i = 0; i < 60; i++) await new Promise((r) => setTimeout(r, 0)); };
const puts = () => server.asked.filter((a) => a.startsWith('PUT'));
const asks = (match: RegExp) => server.asked.filter((a) => match.test(a)).length;
const shown = async (url: string | null): Promise<string | null> =>
  url === null ? null : hex(new Uint8Array(await resolveObjectURL(url)!.arrayBuffer()));
/** A circle at `version` with me and `others` in it, its key held here. */
const circle = (id: string, version: number, others: string[] = [], byte = 0x42) => {
  server.circles.set(id, { keyVersion: version, members: new Set([ME, ...others]) });
  if (byte) addVerifiedCircleKey(id, version, filled(byte));
  noteCircleKeyVersion(id, version);
  circleList.push({ id, keyVersion: version });
};
/** The circle's key moves on, and this browser has the new one. */
const rotate = (id: string, version: number, byte: number) => {
  server.circles.get(id)!.keyVersion = version;
  circleList.find((c) => c.id === id)!.keyVersion = version;
  addVerifiedCircleKey(id, version, filled(byte));
  noteCircleKeyVersion(id, version);
};
/** The picture a member of `id` opens with the circle's key at the version it is shared under. */
const opensIn = (id: string, user = ME): string | null => {
  const l = server.live(id, user);
  if (!l) return null;
  const key = unwrapAvatarKeyForCircle(id, l.share.key_version, user, l.row.avatar_id, un64(l.share.nonce), un64(l.share.wrapped_key));
  return hex(openAvatar(key, user, l.row.avatar_id, un64(l.row.nonce), un64(l.row.ciphertext)));
};

beforeAll(async () => {
  const backing = new Map<string, string>();
  const storage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => backing.get(k) ?? null,
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
  const g = globalThis as { localStorage?: Storage; sessionStorage?: Storage };
  g.localStorage = storage;
  g.sessionStorage = storage;
  await initCrypto();
});

beforeEach(() => {
  localStorage.clear();
  clearAllKeys();
  avatarsStore.reset();
  storeSelfKey(filled(0x51));
  server = new FakeServer();
  circleList = [];
  decodes = async () => true;
  configureAvatars({ currentUserId: () => ME, circles: () => circleList, decodes: (b) => decodes(b) });
  vi.stubGlobal('fetch', server.fetch);
  made = [];
  revoked = [];
  const create = URL.createObjectURL.bind(URL);
  const revoke = URL.revokeObjectURL.bind(URL);
  vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
    const url = create(b);
    made.push(url);
    return url;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
    revoked.push(url);
    revoke(url);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  avatarsStore.reset();
  // Nothing decrypted stays once the store is done with it.
  expect([...revoked].sort()).toEqual([...made].sort());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('this account\'s own picture', () => {
  it('none: asked once, and that is the answer for the session', async () => {
    await avatarsStore.loadOwn();
    await avatarsStore.loadOwn();
    expect(server.asked).toEqual(['GET /api/v1/avatar']);
    expect([avatarsStore.hasOwnPicture(), avatarsStore.ownPictureUrl()]).toEqual([false, null]);
  });

  it('saved: it opens for me with the personal key, for each circle with its key, and shows here at once', async () => {
    circle(X, 3);
    circle(Y, 7, [], 0x43);
    expect(await avatarsStore.setPicture(jpeg(1))).toBe(true);
    const row = server.pictures.get(ME)!;
    const key = unwrapAvatarKeyForSelf(ME, row.avatar_id, un64(row.owner_wrap_nonce), un64(row.owner_wrapped_key));
    expect(hex(openAvatar(key, ME, row.avatar_id, un64(row.nonce), un64(row.ciphertext)))).toBe(hex(jpeg(1)));
    expect([opensIn(X), opensIn(Y)]).toEqual([hex(jpeg(1)), hex(jpeg(1))]);
    expect([...server.shares.values()].map((s) => s.key_version).sort()).toEqual([3, 7]);
    expect(await shown(avatarsStore.ownPictureUrl())).toBe(hex(jpeg(1)));
    expect(avatarsStore.pictureUrlOf(ME)).toBe(avatarsStore.ownPictureUrl());
    await settle();
    expect(puts(), 'the one request, nothing left to share').toEqual(['PUT /api/v1/avatar']);
  });

  it('is sealed under nothing this browser is behind on, or doesn\'t hold', async () => {
    circle(X, 3);
    circle(Y, 2);
    server.circles.get(Y)!.keyVersion = 3;
    circleList[1].keyVersion = 3;
    noteCircleKeyVersion(Y, 3);
    circle(Z, 1, [], 0);
    await avatarsStore.setPicture(jpeg(1));
    await settle();
    expect(server.bodies[0].body.shares.map((s: { circle_id: string }) => s.circle_id)).toEqual([X]);
    expect(puts()).toEqual(['PUT /api/v1/avatar']);
  });

  it('never in the personal key\'s slot, listed as a circle by a server or not', async () => {
    circleList.push({ id: '00000000-0000-0000-0000-000000000000', keyVersion: 1 });
    expect(await avatarsStore.setPicture(jpeg(1))).toBe(true);
    await settle();
    expect(server.bodies[0].body.shares).toEqual([]);
    expect(puts()).toEqual(['PUT /api/v1/avatar']);
  });

  it('after a reload it opens again, and needs nothing shared', async () => {
    circle(X, 3);
    await avatarsStore.setPicture(jpeg(1));
    avatarsStore.reset();
    expect([avatarsStore.hasOwnPicture(), avatarsStore.ownPictureUrl()]).toEqual([false, null]);
    server.asked = [];
    await avatarsStore.loadOwn();
    await settle();
    expect(await shown(avatarsStore.ownPictureUrl())).toBe(hex(jpeg(1)));
    expect(server.asked).toEqual(['GET /api/v1/avatar']);
  });

  it('replaced: a new id and a new key, the old picture revoked here', async () => {
    circle(X, 3);
    await avatarsStore.setPicture(jpeg(1));
    const before = { ...server.pictures.get(ME)! };
    const url = avatarsStore.ownPictureUrl()!;
    await avatarsStore.setPicture(jpeg(2));
    const after = server.pictures.get(ME)!;
    expect(after.avatar_id).not.toBe(before.avatar_id);
    expect([after.nonce, after.owner_wrapped_key]).not.toContain(before.nonce);
    expect(revoked).toEqual([url]);
    expect(await shown(avatarsStore.ownPictureUrl())).toBe(hex(jpeg(2)));
    expect(opensIn(X)).toBe(hex(jpeg(2)));
  });

  it('removed: nothing on the server, nothing here', async () => {
    circle(X, 3);
    await avatarsStore.setPicture(jpeg(1));
    const url = avatarsStore.ownPictureUrl()!;
    expect(await avatarsStore.removePicture()).toBe(true);
    expect([server.pictures.size, server.shares.size]).toEqual([0, 0]);
    expect([avatarsStore.hasOwnPicture(), avatarsStore.ownPictureUrl()]).toEqual([false, null]);
    expect(revoked).toEqual([url]);
    server.asked = [];
    await avatarsStore.ensureAvatarShares();
    expect(server.asked).toEqual([]);
  });

  it('not saved (refused, busy, no connection): false, and the one before stays', async () => {
    await avatarsStore.setPicture(jpeg(1));
    const before = avatarsStore.ownPictureUrl();
    for (const answer of [{ status: 429, json: { success: false, error: 'Too many photos', error_code: 'rate_limit_exceeded' } }, { status: 500, json: { success: false } }, { status: 409, json: { success: false, error_code: 'avatar_id_taken' } }, null]) {
      server.instead = [{ match: /^PUT \/api\/v1\/avatar$/, times: 1, answer }];
      expect(await avatarsStore.setPicture(jpeg(2)), JSON.stringify(answer)).toBe(false);
      expect(avatarsStore.ownPictureUrl()).toBe(before);
    }
    expect(await shown(before)).toBe(hex(jpeg(1)));
  });

  it('not removed: false, and it stays', async () => {
    await avatarsStore.setPicture(jpeg(1));
    server.instead = [{ match: /^DELETE/, times: 1, answer: null }, { match: /^DELETE/, times: 1, answer: { status: 500, json: { success: false } } }];
    expect([await avatarsStore.removePicture(), await avatarsStore.removePicture()]).toEqual([false, false]);
    expect(avatarsStore.hasOwnPicture()).toBe(true);
  });

  it('a save whose answer is lost is read back: what shows is what the server has', async () => {
    await avatarsStore.setPicture(jpeg(1));
    server.lost = [{ match: /^PUT \/api\/v1\/avatar$/, times: 1 }];
    expect(await avatarsStore.setPicture(jpeg(2))).toBe(false);
    await settle();
    expect(await shown(avatarsStore.ownPictureUrl())).toBe(hex(jpeg(2)));
  });

  it('a save that got a busy or failing server is read back too, and the one before stays when nothing was saved', async () => {
    await avatarsStore.setPicture(jpeg(1));
    for (const answer of [{ status: 503, json: { success: false } }, { status: 429, json: { success: false } }, null]) {
      server.asked = [];
      server.instead = [{ match: /^PUT \/api\/v1\/avatar$/, times: 1, answer }];
      expect(await avatarsStore.setPicture(jpeg(2))).toBe(false);
      await settle();
      expect(asks(/^GET \/api\/v1\/avatar$/), JSON.stringify(answer)).toBe(1);
      expect(await shown(avatarsStore.ownPictureUrl())).toBe(hex(jpeg(1)));
    }
  });

  it('a refusal is an answer: nothing is read again', async () => {
    await avatarsStore.setPicture(jpeg(1));
    server.asked = [];
    server.instead = [{ match: /^PUT \/api\/v1\/avatar$/, times: 1, answer: { status: 400, json: { success: false, error: 'has the wrong size' } } },
      { match: /^DELETE/, times: 1, answer: { status: 403, json: { success: false } } }];
    expect([await avatarsStore.setPicture(jpeg(2)), await avatarsStore.removePicture()]).toEqual([false, false]);
    await settle();
    expect(asks(/^GET \/api\/v1\/avatar$/)).toBe(0);
    expect(await shown(avatarsStore.ownPictureUrl())).toBe(hex(jpeg(1)));
  });

  it('a removal whose answer is lost is read back: gone here too, and nothing more of it is shared', async () => {
    circle(X, 3);
    await avatarsStore.setPicture(jpeg(1));
    server.lost = [{ match: /^DELETE/, times: 1 }];
    expect(await avatarsStore.removePicture()).toBe(false);
    await settle();
    expect([avatarsStore.hasOwnPicture(), avatarsStore.ownPictureUrl()]).toEqual([false, null]);
    server.asked = [];
    await avatarsStore.ensureAvatarShares();
    expect(server.asked).toEqual([]);
  });

  it('a read on its way when the answer is lost isn\'t the answer: it is read again after it', async () => {
    await avatarsStore.setPicture(jpeg(1));
    let go!: () => void;
    server.held = [{ match: /^GET \/api\/v1\/avatar$/, until: new Promise<void>((r) => { go = r; }) }];
    void avatarsStore.loadOwn(true);
    server.lost = [{ match: /^DELETE/, times: 1 }];
    expect(await avatarsStore.removePicture()).toBe(false);
    server.held = [];
    go();
    await settle();
    expect([avatarsStore.hasOwnPicture(), avatarsStore.ownPictureUrl()]).toEqual([false, null]);
    expect(asks(/^GET \/api\/v1\/avatar$/)).toBe(2);
  });

  it('what is no picture is never sent: wrong bytes, or one the browser can\'t decode', async () => {
    expect(await avatarsStore.setPicture(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(false);
    expect(await avatarsStore.setPicture(jpeg(1, 1025))).toBe(false);
    decodes = async () => false;
    expect(await avatarsStore.setPicture(jpeg(1))).toBe(false);
    expect(server.asked).toEqual([]);
  });

  it('without the personal key in use nothing is saved, and nothing is sent', async () => {
    __deletePersonalKeyForTests();
    expect(await avatarsStore.setPicture(jpeg(1))).toBe(false);
    expect(server.asked).toEqual([]);
  });

  it('a circle that isn\'t mine any more doesn\'t keep the picture from being saved: it goes alone, then each circle by itself', async () => {
    circle(X, 3);
    circle(Y, 2);
    server.circles.get(Y)!.members.delete(ME);
    expect(await avatarsStore.setPicture(jpeg(1))).toBe(true);
    await settle();
    expect(server.bodies.filter((b) => b.path === 'PUT /api/v1/avatar').map((b) => b.body.shares.length)).toEqual([2, 0]);
    expect(opensIn(X)).toBe(hex(jpeg(1)));
    // The circle that refused isn't asked for again under this version.
    server.asked = [];
    await avatarsStore.ensureAvatarShares();
    await settle();
    expect(server.asked).toEqual([]);
  });

  it('a circle key the server hasn\'t heard of yet doesn\'t either; it is asked for once, and not again under this version', async () => {
    circle(X, 3);
    circle(Y, 2);
    server.circles.get(X)!.keyVersion = 2;
    expect(await avatarsStore.setPicture(jpeg(1))).toBe(true);
    await settle();
    expect(server.pictures.has(ME)).toBe(true);
    expect([opensIn(X), opensIn(Y)]).toEqual([null, hex(jpeg(1))]);
    expect(puts()).toEqual(['PUT /api/v1/avatar', 'PUT /api/v1/avatar', `PUT /api/v1/circles/${X}/avatar-share`, `PUT /api/v1/circles/${Y}/avatar-share`]);
    await avatarsStore.ensureAvatarShares();
    expect(puts()).toHaveLength(4);
  });

  /** `count` circles at versions 1, 2, 3, …, listed in another order than their ids'. */
  const manyCircles = (count: number): string[] => {
    const ids = Array.from({ length: count }, (_, i) => `c1d2e3f4-0516-4273-8495-${String(i * 7).padStart(12, '0')}`);
    const shuffled = ids.map((id, i) => ({ id, version: i + 1 })).sort((a, b) => (a.version * 17) % 97 - (b.version * 17) % 97);
    for (const { id, version } of shuffled) circle(id, version, [], version);
    expect(circleList.map((c) => c.id)).not.toEqual(ids);
    return ids;
  };

  it('51 circles: one save with the first 50 by circle id, then one share for the 51st, at that circle\'s own version', async () => {
    const ids = manyCircles(51);
    expect(await avatarsStore.setPicture(jpeg(1))).toBe(true);
    await settle();
    expect(server.asked).toEqual(['PUT /api/v1/avatar', `PUT /api/v1/circles/${ids[50]}/avatar-share`]);
    expect(server.bodies[0].body.shares.map((s: { circle_id: string }) => s.circle_id)).toEqual(ids.slice(0, 50));
    expect(server.bodies[0].body.shares.map((s: { key_version: number }) => s.key_version)).toEqual(ids.slice(0, 50).map((_, i) => i + 1));
    expect(server.bodies[1].body).toMatchObject({ avatar_id: server.pictures.get(ME)!.avatar_id, key_version: 51 });
    expect(ids.map((id) => opensIn(id))).toEqual(ids.map(() => hex(jpeg(1))));
    await avatarsStore.ensureAvatarShares();
    expect(server.asked, 'and then there is nothing left').toHaveLength(2);
  });

  it('53 circles: the rest one at a time, and one that gets no answer on the next call', async () => {
    const ids = manyCircles(53);
    server.instead = [{ match: new RegExp(`${ids[51]}/avatar-share`), times: 1, answer: null }];
    let out = 0;
    let most = 0;
    vi.stubGlobal('fetch', async (url: string, init: { method?: string; body?: string }) => {
      most = Math.max(most, ++out);
      await new Promise((r) => setTimeout(r, 1));
      try {
        return await server.fetch(url, init);
      } finally {
        out--;
      }
    });
    expect(await avatarsStore.setPicture(jpeg(1))).toBe(true);
    await avatarsStore.ensureAvatarShares();
    await settle();
    expect(most).toBe(1);
    expect(puts().slice(1)).toEqual([50, 51, 52, 51].map((i) => `PUT /api/v1/circles/${ids[i]}/avatar-share`));
    expect(server.shares.size).toBe(53);
  });

  it('a circle without its key in use takes no place among the 50', async () => {
    const ids = manyCircles(51);
    // This browser is behind the first one, and the second one's key isn't here.
    server.circles.get(ids[0])!.keyVersion = 9;
    circleList.find((c) => c.id === ids[0])!.keyVersion = 9;
    noteCircleKeyVersion(ids[0], 9);
    deleteCircleKey(ids[1]);
    expect(await avatarsStore.setPicture(jpeg(1))).toBe(true);
    await settle();
    expect(server.bodies[0].body.shares.map((s: { circle_id: string }) => s.circle_id)).toEqual(ids.slice(2));
    expect(puts()).toEqual(['PUT /api/v1/avatar']);
  });

  it('not opened with the keys held: it counts as there (it can be removed or replaced), shows nothing, shares nothing; it opens when the key arrives', async () => {
    circle(X, 3);
    await avatarsStore.setPicture(jpeg(1));
    server.shares.clear();
    avatarsStore.reset();
    __deletePersonalKeyForTests();
    storeSelfKey(filled(0x77));
    await avatarsStore.loadOwn();
    await settle();
    expect([avatarsStore.hasOwnPicture(), avatarsStore.ownPictureUrl()]).toEqual([true, null]);
    expect(server.shares.size).toBe(0);
    // The key it was wrapped under, held again (a restored one is tried as well as the one in use).
    storeSelfKey(filled(0x51));
    await avatarsStore.loadOwn();
    await settle();
    expect(await shown(avatarsStore.ownPictureUrl())).toBe(hex(jpeg(1)));
    expect(opensIn(X)).toBe(hex(jpeg(1)));
    expect(asks(/GET \/api\/v1\/avatar$/), 'read once, opened when it could be').toBe(1);
  });

  it('asked for twice at once, it opens once', async () => {
    await avatarsStore.setPicture(jpeg(1));
    avatarsStore.reset();
    __deletePersonalKeyForTests();
    await avatarsStore.loadOwn();
    storeSelfKey(filled(0x51));
    let decode!: (ok: boolean) => void;
    decodes = () => new Promise((r) => { const before = decode; decode = (ok) => { before?.(ok); r(ok); }; });
    made.length = 0;
    revoked.length = 0;
    const both = [avatarsStore.loadOwn(), avatarsStore.loadOwn()];
    await settle();
    decode(true);
    await Promise.all(both);
    expect(made).toHaveLength(2);
    expect(revoked, 'the second is let go at once').toEqual([made[1]]);
    expect(avatarsStore.ownPictureUrl()).toBe(made[0]);
  });

  it('a read asked for before this page saved or removed it, and answered after, says nothing any more', async () => {
    circle(X, 3);
    await avatarsStore.setPicture(jpeg(1));
    const before = server.answer('GET', '/api/v1/avatar', undefined);
    const none: Answer = { status: 404, json: { success: false, error: 'No photo' } };
    const cases: Array<[string, Answer, () => Promise<boolean>, string | null]> = [
      ['the old one, after a save', before, () => avatarsStore.setPicture(jpeg(2)), hex(jpeg(2))],
      ['none, after a save', none, () => avatarsStore.setPicture(jpeg(3)), hex(jpeg(3))],
      ['one, after its removal', before, () => avatarsStore.removePicture(), null],
    ];
    for (const [what, stale, change, shows] of cases) {
      avatarsStore.reset();
      let release!: () => void;
      server.gate = new Promise((r) => { release = r; });
      server.instead = [{ match: /^GET \/api\/v1\/avatar$/, times: 1, answer: stale }];
      const reading = avatarsStore.loadOwn();
      await settle();
      server.gate = null;
      expect(await change(), what).toBe(true);
      release();
      await reading;
      await settle();
      expect(await shown(avatarsStore.ownPictureUrl()), what).toBe(shows);
      expect(avatarsStore.hasOwnPicture(), what).toBe(shows !== null);
    }
  });

  it('a read with no answer is tried again by the share check, once it has been asked for', async () => {
    circle(X, 3);
    await avatarsStore.setPicture(jpeg(1));
    avatarsStore.reset();
    server.asked = [];
    await avatarsStore.ensureAvatarShares();
    expect(server.asked, 'not asked for yet').toEqual([]);
    server.instead = [{ match: /^GET \/api\/v1\/avatar$/, times: 1, answer: null }];
    await avatarsStore.loadOwn();
    expect(avatarsStore.hasOwnPicture()).toBe(false);
    await avatarsStore.ensureAvatarShares();
    await settle();
    expect(await shown(avatarsStore.ownPictureUrl())).toBe(hex(jpeg(1)));
  });

  it('what the server swaps in for it doesn\'t open: another\'s picture, another id, a moved wrap', async () => {
    await avatarsStore.setPicture(jpeg(1));
    const row = server.pictures.get(ME)!;
    const swaps: Array<[string, Partial<Row>]> = [
      ['another id', { avatar_id: crypto.randomUUID() }],
      ['another ciphertext', { ciphertext: b64(un64(row.ciphertext).map((x, i) => (i === 5 ? x ^ 1 : x))) }],
      ['another wrap', { owner_wrapped_key: b64(un64(row.owner_wrapped_key).map((x, i) => (i === 5 ? x ^ 1 : x))) }],
    ];
    for (const [what, swap] of swaps) {
      server.pictures.set(ME, { ...row, ...swap });
      avatarsStore.reset();
      await avatarsStore.loadOwn();
      expect(avatarsStore.ownPictureUrl(), what).toBeNull();
    }
  });
});

describe('the share check', () => {
  beforeEach(async () => {
    circle(X, 3);
    await avatarsStore.setPicture(jpeg(1));
    await settle();
    server.asked = [];
  });

  it('nothing to do: nothing asked', async () => {
    await avatarsStore.ensureAvatarShares();
    expect(server.asked).toEqual([]);
  });

  it('after a rotation: wrapped under the new version, once', async () => {
    rotate(X, 4, 0x44);
    await avatarsStore.ensureAvatarShares();
    expect(puts()).toEqual([`PUT /api/v1/circles/${X}/avatar-share`]);
    expect(server.live(X, ME)!.share.key_version).toBe(4);
    expect(opensIn(X)).toBe(hex(jpeg(1)));
    await avatarsStore.ensureAvatarShares();
    expect(puts()).toHaveLength(1);
  });

  it('a circle created or joined since', async () => {
    circle(Y, 1, [ADA], 0x45);
    await avatarsStore.ensureAvatarShares();
    expect(opensIn(Y)).toBe(hex(jpeg(1)));
    expect(puts()).toEqual([`PUT /api/v1/circles/${Y}/avatar-share`]);
  });

  it('behind: nothing, until it has caught up', async () => {
    server.circles.get(X)!.keyVersion = 4;
    circleList[0].keyVersion = 4;
    noteCircleKeyVersion(X, 4);
    await avatarsStore.ensureAvatarShares();
    expect(server.asked).toEqual([]);
    addVerifiedCircleKey(X, 4, filled(0x44));
    await avatarsStore.ensureAvatarShares();
    expect(server.live(X, ME)!.share.key_version).toBe(4);
  });

  it('a failure that says nothing (no answer, a busy server) is tried again on the next call', async () => {
    rotate(X, 4, 0x44);
    for (const answer of [null, { status: 503, json: { success: false } }, { status: 429, json: { success: false } }]) {
      server.instead = [{ match: /avatar-share/, times: 1, answer }];
      await avatarsStore.ensureAvatarShares();
      expect(server.live(X, ME)!.share.key_version, JSON.stringify(answer)).toBe(3);
    }
    await avatarsStore.ensureAvatarShares();
    expect(server.live(X, ME)!.share.key_version).toBe(4);
  });

  it('an answer about the wrap (a newer one stands) isn\'t asked again for that version, and is for the next', async () => {
    rotate(X, 4, 0x44);
    server.instead = [{ match: /avatar-share/, times: 1, answer: { status: 409, json: { success: false, error_code: 'avatar_share_stale' } } }];
    await avatarsStore.ensureAvatarShares();
    await avatarsStore.ensureAvatarShares();
    expect(puts()).toHaveLength(1);
    rotate(X, 5, 0x46);
    await avatarsStore.ensureAvatarShares();
    expect(server.live(X, ME)!.share.key_version).toBe(5);
  });

  it('one run at a time, and one more when asked during it', async () => {
    rotate(X, 4, 0x44);
    let release!: () => void;
    server.gate = new Promise((r) => { release = r; });
    const first = avatarsStore.ensureAvatarShares();
    const second = avatarsStore.ensureAvatarShares();
    expect(second).toBe(first);
    await settle();
    expect(puts()).toHaveLength(1);
    // The circle moves on while the first answer is on its way.
    rotate(X, 5, 0x46);
    server.gate = null;
    release();
    await first;
    await settle();
    expect(puts()).toHaveLength(2);
    expect(server.live(X, ME)!.share.key_version).toBe(5);
    expect(opensIn(X)).toBe(hex(jpeg(1)));
  });

  it('left and joined again: shared again, though the version is the same', async () => {
    // Leaving takes the wrap with it (end_member_content_in_tx).
    server.shares.clear();
    circle(Y, 1, [], 0x45);
    const left = circleList.shift()!;
    await avatarsStore.ensureAvatarShares();
    circleList.push(left);
    await avatarsStore.ensureAvatarShares();
    expect(opensIn(X)).toBe(hex(jpeg(1)));
  });

  it('the same for a circle the check itself had shared it with', async () => {
    circle(Y, 1, [], 0x45);
    await avatarsStore.ensureAvatarShares();
    expect(opensIn(Y)).toBe(hex(jpeg(1)));
    server.shares.delete(`${server.pictures.get(ME)!.avatar_id}|${Y}`);
    const left = circleList.pop()!;
    await avatarsStore.ensureAvatarShares();
    circleList.push(left);
    await avatarsStore.ensureAvatarShares();
    expect(opensIn(Y)).toBe(hex(jpeg(1)));
  });

  it('a refusal holds for the session, not for the next one', async () => {
    rotate(X, 4, 0x44);
    server.instead = [{ match: /avatar-share/, times: 1, answer: { status: 409, json: { success: false, error_code: 'avatar_share_stale' } } }];
    await avatarsStore.ensureAvatarShares();
    expect(server.live(X, ME)!.share.key_version).toBe(3);
    avatarsStore.reset();
    await avatarsStore.loadOwn();
    await settle();
    expect(server.live(X, ME)!.share.key_version).toBe(4);
  });

  it('one that waited for the last session\'s read does nothing in the next', async () => {
    server.shares.clear();
    avatarsStore.reset();
    server.instead = [{ match: /^GET \/api\/v1\/avatar$/, times: 1, answer: null }];
    await avatarsStore.loadOwn();
    let answerOld!: () => void;
    server.gate = new Promise((r) => { answerOld = r; });
    void avatarsStore.ensureAvatarShares();
    await settle();
    avatarsStore.reset();
    // The next session's own check, its request still out.
    server.gate = null;
    let answerNew!: () => void;
    decodes = async () => {
      server.gate = new Promise((r) => { answerNew = r; });
      return true;
    };
    await avatarsStore.loadOwn();
    await settle();
    expect(puts()).toEqual([`PUT /api/v1/circles/${X}/avatar-share`]);
    answerOld();
    await settle();
    expect(puts()).toHaveLength(1);
    server.gate = null;
    answerNew();
    await settle();
    expect(puts()).toHaveLength(1);
    expect(opensIn(X)).toBe(hex(jpeg(1)));
  });

  it('the session ends, or the picture is replaced, in the middle of it: no more of it goes out', async () => {
    for (const end of [() => avatarsStore.reset(), () => void avatarsStore.removePicture()]) {
      server = new FakeServer();
      vi.stubGlobal('fetch', server.fetch);
      circleList = [];
      avatarsStore.reset();
      circle(X, 3);
      await avatarsStore.setPicture(jpeg(1));
      await settle();
      for (const id of [Y, Z]) circle(id, 1, [], 0x45);
      let release!: () => void;
      server.gate = new Promise((r) => { release = r; });
      void avatarsStore.ensureAvatarShares();
      await settle();
      server.gate = null;
      end();
      await settle();
      release();
      await settle();
      expect(puts().filter((p) => p.includes('avatar-share'))).toEqual([`PUT /api/v1/circles/${Y}/avatar-share`]);
    }
  });

  it('removed on another device meanwhile: read again, and nothing more is asked', async () => {
    server.drop(ME);
    rotate(X, 4, 0x44);
    await avatarsStore.ensureAvatarShares();
    await settle();
    expect(server.asked).toEqual([`PUT /api/v1/circles/${X}/avatar-share`, 'GET /api/v1/avatar']);
    expect([avatarsStore.hasOwnPicture(), avatarsStore.ownPictureUrl()]).toEqual([false, null]);
  });

  it('never throws: no connection, no circles, a circle that refuses to wrap', async () => {
    rotate(X, 4, 0x44);
    vi.stubGlobal('fetch', async () => { throw new Error('boom'); });
    await expect(avatarsStore.ensureAvatarShares()).resolves.toBeUndefined();
    configureAvatars({ circles: () => { throw new Error('boom'); } });
    await expect(avatarsStore.ensureAvatarShares()).resolves.toBeUndefined();
    configureAvatars({ circles: () => [{ id: 'not-a-uuid', keyVersion: 1 }] });
    await expect(avatarsStore.ensureAvatarShares()).resolves.toBeUndefined();
  });
});

describe('other people\'s pictures', () => {
  beforeEach(() => circle(X, 3, [ADA, BEN]));

  it('a roster that names one: the circle\'s wraps once, each picture once, shown; the same roster again asks nothing', async () => {
    server.share(ADA, X, jpeg(1));
    server.share(BEN, X, jpeg(2));
    expect(avatarsStore.pictureUrlOf(ADA)).toBeNull();
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(1)));
    expect(await shown(avatarsStore.pictureUrlOf(BEN))).toBe(hex(jpeg(2)));
    expect(server.asked.sort()).toEqual([
      `GET /api/v1/circles/${X}/avatars`,
      `GET /api/v1/circles/${X}/members/${ADA}/avatar`,
      `GET /api/v1/circles/${X}/members/${BEN}/avatar`,
    ]);
    server.asked = [];
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(server.asked).toEqual([]);
  });

  it('ids in any spelling are the same person, and the same picture', async () => {
    const id = server.share(ADA, X, jpeg(1));
    avatarsStore.noteRoster(X.toUpperCase(), [{ userId: ADA.toUpperCase(), avatarId: id.replace(/-/g, '') }]);
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA.replace(/-/g, '')))).toBe(hex(jpeg(1)));
  });

  it('nobody without one is asked about, and what names nobody is nobody', async () => {
    avatarsStore.noteRoster(X, [{ userId: ADA, avatarId: null }, { userId: 'ada', avatarId: crypto.randomUUID() }, { userId: ME, avatarId: null }]);
    avatarsStore.noteRoster('not-a-circle', [{ userId: ADA, avatarId: crypto.randomUUID() }]);
    avatarsStore.noteRoster('00000000-0000-0000-0000-000000000000', [{ userId: ADA, avatarId: crypto.randomUUID() }]);
    await settle();
    expect(server.asked).toEqual([]);
    expect([avatarsStore.pictureUrlOf(ADA), avatarsStore.pictureUrlOf('ada'), avatarsStore.pictureUrlOf(null)]).toEqual([null, null, null]);
  });

  it('what draws it hears of it: its arrival, and its going', async () => {
    server.share(ADA, X, jpeg(1));
    const seen: Array<string | null> = [];
    const stop = createRoot((dispose) => {
      createEffect(() => { seen.push(avatarsStore.pictureUrlOf(ADA)); });
      return dispose;
    });
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    server.drop(ADA);
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    stop();
    const url = made[0];
    expect(seen.filter((v, i) => v !== seen[i - 1])).toEqual([null, url, null]);
  });

  it('removed: gone from here, revoked, at the next roster', async () => {
    server.share(ADA, X, jpeg(1));
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    const url = avatarsStore.pictureUrlOf(ADA)!;
    server.drop(ADA);
    avatarsStore.noteRoster(X, server.roster(X));
    expect(avatarsStore.pictureUrlOf(ADA)).toBeNull();
    expect(revoked).toEqual([url]);
  });

  it('replaced: the new one is fetched, the old one revoked', async () => {
    server.share(ADA, X, jpeg(1));
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    const before = avatarsStore.pictureUrlOf(ADA)!;
    server.share(ADA, X, jpeg(2));
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(2)));
    expect(revoked).toEqual([before]);
  });

  it('shared under a version not held here: initials, and not asked for at every roster; opened as soon as the key is here', async () => {
    server.share(ADA, X, jpeg(1));
    // Wrapped under v4, which this browser doesn't hold yet.
    addVerifiedCircleKey(X, 4, filled(0x44));
    server.share(ADA, X, jpeg(1));
    clearAllKeys();
    storeSelfKey(filled(0x51));
    addVerifiedCircleKey(X, 3, filled(0x42));
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(avatarsStore.pictureUrlOf(ADA)).toBeNull();
    expect(server.asked, 'the wraps, and not the picture').toEqual([`GET /api/v1/circles/${X}/avatars`]);
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(server.asked).toHaveLength(1);
    addVerifiedCircleKey(X, 4, filled(0x44));
    avatarsStore.keysImported([Y]);
    await settle();
    expect(server.asked, 'another circle\'s keys').toHaveLength(1);
    avatarsStore.keysImported([X.toUpperCase()]);
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(1)));
  });

  it('one that didn\'t open is asked for again after two minutes: its owner may have shared it anew', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_790_000_000_000);
    addVerifiedCircleKey(X, 4, filled(0x44));
    const id = server.share(ADA, X, jpeg(1));
    const sealedUnderV4 = { ...server.pictures.get(ADA)! };
    clearAllKeys();
    storeSelfKey(filled(0x51));
    addVerifiedCircleKey(X, 3, filled(0x42));
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    // Their app wraps the same picture for the circle's key this browser holds.
    server.share(ADA, X, jpeg(1), { avatarId: id });
    now.mockReturnValue(1_790_000_000_000 + 119_000);
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(avatarsStore.pictureUrlOf(ADA)).toBeNull();
    now.mockReturnValue(1_790_000_000_000 + 121_000);
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(1)));
    expect(sealedUnderV4.avatar_id).toBe(id);
  });

  it('what the server passes off as theirs doesn\'t open: another member\'s picture, a wrap moved from another circle', async () => {
    const adas = server.share(ADA, X, jpeg(1));
    server.share(BEN, X, jpeg(2));
    // Ada's whole picture and wrap served as Ben's.
    const row = server.pictures.get(ADA)!;
    server.pictures.set(BEN, { ...row });
    avatarsStore.noteRoster(X, [{ userId: BEN, avatarId: adas }]);
    await settle();
    expect(avatarsStore.pictureUrlOf(BEN)).toBeNull();
    // A wrap made for circle Y (same key bytes there) served in X.
    circle(Y, 3, [ADA], 0x42);
    const id = server.share(ADA, Y, jpeg(1));
    server.shares.set(`${id}|${X}`, server.shares.get(`${id}|${Y}`)!);
    avatarsStore.noteRoster(X, [{ userId: ADA, avatarId: id }]);
    await settle();
    expect(avatarsStore.pictureUrlOf(ADA)).toBeNull();
    // In Y it is what it is.
    avatarsStore.noteRoster(Y, [{ userId: ADA, avatarId: id }]);
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(1)));
  });

  it('a picture already shown as one member\'s is never shown as another\'s, whatever id the server lists for them', async () => {
    const adas = server.share(ADA, X, jpeg(1));
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    const url = avatarsStore.pictureUrlOf(ADA);
    expect(await shown(url)).toBe(hex(jpeg(1)));
    // Ben's row names Ada's picture, and Ada's wrap is served as his.
    server.pictures.set(BEN, { ...server.pictures.get(ADA)! });
    avatarsStore.noteRoster(X, [{ userId: ADA, avatarId: adas }, { userId: BEN, avatarId: adas }]);
    expect(avatarsStore.pictureUrlOf(BEN)).toBeNull();
    await settle();
    expect(avatarsStore.pictureUrlOf(BEN)).toBeNull();
    expect(avatarsStore.pictureUrlOf(ADA), 'and hers stays').toBe(url);
    // Nor does what happens to his row touch hers.
    avatarsStore.setHidden(BEN, true);
    avatarsStore.noteRoster(X, [{ userId: ADA, avatarId: adas }, { userId: BEN, avatarId: null }]);
    expect(avatarsStore.pictureUrlOf(ADA)).toBe(url);
    expect(revoked).toEqual([]);
    avatarsStore.setHidden(BEN, false);
  });

  it('nor can one member\'s row keep another\'s from being shown: their picture listed first as somebody else\'s', async () => {
    const adas = server.share(ADA, X, jpeg(1));
    const row = server.pictures.get(ADA)!;
    const share = server.shares.get(`${adas}|${X}`)!;
    server.instead = [
      { match: /avatars$/, times: 1, answer: { status: 200, json: { success: true, data: [{ user_id: BEN, avatar_id: adas, ...share }] } } },
      { match: /members/, times: 1, answer: { status: 200, json: { success: true, data: { avatar_id: adas, ciphertext: row.ciphertext, nonce: row.nonce } } } },
    ];
    avatarsStore.noteRoster(X, [{ userId: BEN, avatarId: adas }]);
    await settle();
    expect(avatarsStore.pictureUrlOf(BEN)).toBeNull();
    server.instead = [];
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(1)));
  });

  it('nor can a wrap somebody forged for another\'s row blank the picture where it is good', async () => {
    const adas = server.share(ADA, X, jpeg(1));
    const row = server.pictures.get(ADA)!;
    // A member (who has the circle's key) wraps a key of their own as Ben's, for the id of Ada's picture.
    const forged = wrapAvatarKeyForCircle(X, generateAvatarKey(), BEN, adas);
    server.instead = [
      { match: /avatars$/, times: 1, answer: { status: 200, json: { success: true, data: [{ user_id: BEN, avatar_id: adas, wrapped_key: b64(forged.wrapped), nonce: b64(forged.nonce), key_version: 3 }] } } },
      { match: /members/, times: 1, answer: { status: 200, json: { success: true, data: { avatar_id: adas, ciphertext: row.ciphertext, nonce: row.nonce } } } },
    ];
    avatarsStore.noteRoster(X, [{ userId: BEN, avatarId: adas }]);
    await settle();
    expect(server.asked, 'the wrap opened, the picture was read').toContain(`GET /api/v1/circles/${X}/members/${BEN}/avatar`);
    expect(avatarsStore.pictureUrlOf(BEN)).toBeNull();
    server.instead = [];
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(1)));
    expect(avatarsStore.pictureUrlOf(BEN)).toBeNull();
  });

  it('the roster, the wraps and the picture name the same one, or nothing is drawn, though it would open', async () => {
    const id = server.share(ADA, X, jpeg(1));
    const row = server.pictures.get(ADA)!;
    const share = server.shares.get(`${id}|${X}`)!;
    const other = crypto.randomUUID();
    const wraps = (avatar_id: string): Answer => ({ status: 200, json: { success: true, data: [{ user_id: ADA, avatar_id, ...share }] } });
    const picture = (avatar_id: string): Answer => ({ status: 200, json: { success: true, data: { avatar_id, ciphertext: row.ciphertext, nonce: row.nonce } } });
    for (const [what, listed, sent] of [['the wraps', other, id], ['the picture', id, other]] as const) {
      server.instead = [{ match: /avatars$/, times: 1, answer: wraps(listed) }, { match: /members/, times: 1, answer: picture(sent) }];
      avatarsStore.noteRoster(X, server.roster(X));
      await settle();
      expect(avatarsStore.pictureUrlOf(ADA), what).toBeNull();
      expect(made, what).toEqual([]);
    }
    server.instead = [{ match: /avatars$/, times: 1, answer: wraps(id) }, { match: /members/, times: 1, answer: picture(id) }];
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA)), 'the same answers, all naming it').toBe(hex(jpeg(1)));
  });

  it('a person listed twice is the one their last row says, and settles there', async () => {
    const id = server.share(ADA, X, jpeg(1));
    const rows: PictureRow[] = [{ userId: ADA, avatarId: crypto.randomUUID() }, { userId: ADA.toUpperCase(), avatarId: id }];
    avatarsStore.noteRoster(X, rows);
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(1)));
    server.asked = [];
    avatarsStore.noteRoster(X, rows);
    await settle();
    expect([server.asked, revoked]).toEqual([[], []]);
  });

  it('sealed as somebody else\'s: nothing, and never asked for again', async () => {
    server.share(ADA, X, jpeg(1), { sealFor: BEN });
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(avatarsStore.pictureUrlOf(ADA)).toBeNull();
    server.asked = [];
    avatarsStore.noteRoster(X, server.roster(X));
    avatarsStore.keysImported([X]);
    await settle();
    expect(server.asked).toEqual([]);
  });

  it.each([
    ['a PNG', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ['an SVG', new Uint8Array(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))],
    ['a JPEG over 1024 wide', jpeg(1, 1025)],
    ['a small file that decodes to gigabytes', jpeg(1, 65535)],
    ['a JPEG that never says its size', new Uint8Array([0xff, 0xd8, 0xff, 0xd9])],
  ])('%s is no picture: initials, nothing made of it, never asked for again', async (_what, bytes) => {
    server.share(ADA, X, bytes);
    const decode = vi.fn(async (_picture: Blob) => true);
    decodes = decode;
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(avatarsStore.pictureUrlOf(ADA)).toBeNull();
    expect(decode, 'checked before anything decodes it').not.toHaveBeenCalled();
    expect(made).toEqual([]);
    server.asked = [];
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(server.asked).toEqual([]);
  });

  it('one the browser can\'t decode: initials, and the others\' show all the same', async () => {
    decodes = async (picture) => {
      const bytes = new Uint8Array(await picture.arrayBuffer());
      if (bytes[6] === 1) throw new Error('not decoded');
      return bytes[6] !== 2;
    };
    const CAT = '66666666-6666-4666-8666-666666666666';
    server.circles.get(X)!.members.add(CAT);
    server.share(ADA, X, jpeg(1));
    server.share(BEN, X, jpeg(2));
    server.share(CAT, X, jpeg(3));
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect([avatarsStore.pictureUrlOf(ADA), avatarsStore.pictureUrlOf(BEN)]).toEqual([null, null]);
    expect(await shown(avatarsStore.pictureUrlOf(CAT))).toBe(hex(jpeg(3)));
    server.asked = [];
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(server.asked, 'neither is asked for again').toEqual([]);
  });

  it('a ciphertext over 131072 bytes is refused before it is read', async () => {
    server.share(ADA, X, jpeg(1));
    const row = server.pictures.get(ADA)!;
    server.pictures.set(ADA, { ...row, ciphertext: 'A'.repeat(174_768) });
    const atob = vi.spyOn(globalThis, 'atob');
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(avatarsStore.pictureUrlOf(ADA)).toBeNull();
    expect(atob.mock.calls.every(([text]) => text.length < 1000)).toBe(true);
  });

  it('replaced between the roster and the read: nothing is opened as the other; the next roster brings it', async () => {
    server.share(ADA, X, jpeg(1));
    const stale = server.roster(X);
    server.share(ADA, X, jpeg(2));
    avatarsStore.noteRoster(X, stale);
    await settle();
    expect(avatarsStore.pictureUrlOf(ADA)).toBeNull();
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(2)));
  });

  it('another picture answered for the one asked for: nothing is opened as it, and it is asked for again', async () => {
    const id = server.share(ADA, X, jpeg(1));
    server.instead = [{ match: /members/, times: 1, answer: { status: 200, json: { success: true, data: { avatar_id: crypto.randomUUID(), ciphertext: b64(new Uint8Array(40)), nonce: b64(new Uint8Array(24)) } } } }];
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(avatarsStore.pictureUrlOf(ADA)).toBeNull();
    avatarsStore.noteRoster(X, [{ userId: ADA, avatarId: id }]);
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(1)));
  });

  it('hidden, replaced, removed or signed out while it is being opened: let go at once', async () => {
    const ends: Array<[string, () => void]> = [
      ['hidden', () => avatarsStore.setHidden(ADA, true)],
      ['replaced', () => avatarsStore.noteRoster(X, [{ userId: ADA, avatarId: crypto.randomUUID() }])],
      ['removed', () => avatarsStore.noteRoster(X, [{ userId: ADA, avatarId: null }])],
      ['signed out', () => avatarsStore.reset()],
    ];
    for (const [what, end] of ends) {
      avatarsStore.reset();
      avatarsStore.setHidden(ADA, false);
      made.length = 0;
      revoked.length = 0;
      let decode!: (ok: boolean) => void;
      decodes = () => new Promise((r) => { decode = r; });
      server.share(ADA, X, jpeg(1));
      avatarsStore.noteRoster(X, server.roster(X));
      await settle();
      end();
      decode(true);
      await settle();
      expect(made, what).toHaveLength(1);
      expect(revoked, what).toEqual(made);
      expect(avatarsStore.pictureUrlOf(ADA), what).toBeNull();
    }
    avatarsStore.setHidden(ADA, false);
  });

  it('no answer: initials, tried again with the next roster', async () => {
    server.share(ADA, X, jpeg(1));
    for (const match of [/avatars$/, /members/]) {
      server.instead = [{ match, times: 1, answer: null }];
      avatarsStore.noteRoster(X, server.roster(X));
      await settle();
      expect(avatarsStore.pictureUrlOf(ADA)).toBeNull();
    }
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(1)));
  });

  it('hidden: never fetched, drawn as initials; hidden while it shows, it is revoked; shown again, it is fetched', async () => {
    server.share(ADA, X, jpeg(1));
    avatarsStore.setHidden(ADA, true);
    expect(avatarsStore.isHidden(ADA.toUpperCase())).toBe(true);
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect([server.asked, avatarsStore.pictureUrlOf(ADA)]).toEqual([[], null]);
    avatarsStore.setHidden(ADA, false);
    await settle();
    const url = avatarsStore.pictureUrlOf(ADA)!;
    expect(await shown(url)).toBe(hex(jpeg(1)));
    avatarsStore.setHidden(ADA, true);
    expect(avatarsStore.pictureUrlOf(ADA)).toBeNull();
    expect(revoked).toEqual([url]);
  });

  it('hidden while it is on its way: never shown', async () => {
    server.share(ADA, X, jpeg(1));
    let release!: () => void;
    server.gate = new Promise((r) => { release = r; });
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    avatarsStore.setHidden(ADA, true);
    server.gate = null;
    release();
    await settle();
    expect(avatarsStore.pictureUrlOf(ADA)).toBeNull();
  });

  it('hidden in another tab: initials here too', async () => {
    server.share(ADA, X, jpeg(1));
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(avatarsStore.pictureUrlOf(ADA)).not.toBeNull();
    localStorage.setItem(`pingolin.member_hidden_photo.${ME}`, JSON.stringify({ [ADA]: 1_790_000_000 }));
    expect([avatarsStore.pictureUrlOf(ADA), avatarsStore.isHidden(ADA)]).toEqual([null, true]);
  });

  it('hidden is kept for this account across a sign-out', () => {
    avatarsStore.setHidden(ADA, true);
    avatarsStore.reset();
    expect(avatarsStore.isHidden(ADA)).toBe(true);
    configureAvatars({ currentUserId: () => BEN });
    expect(avatarsStore.isHidden(ADA)).toBe(false);
  });

  it('at most a hundred: past it the ones listed longest ago go, revoked', async () => {
    const people = Array.from({ length: MAX_PICTURES + 5 }, (_, i) => `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`);
    for (const p of people) server.circles.get(X)!.members.add(p);
    for (const [i, p] of people.entries()) server.share(p, X, jpeg(i));
    const rows = server.roster(X).filter((r) => r.avatarId !== null);
    avatarsStore.noteRoster(X, rows.slice(0, MAX_PICTURES));
    await settle();
    // The first five are listed again: they are no longer the oldest.
    avatarsStore.noteRoster(X, [...rows.slice(0, 5), ...rows.slice(MAX_PICTURES)]);
    await settle();
    const up = people.filter((p) => avatarsStore.pictureUrlOf(p) !== null);
    expect(up).toHaveLength(MAX_PICTURES);
    expect(people.slice(5, 10).some((p) => up.includes(p))).toBe(false);
    expect(people.slice(0, 5).every((p) => up.includes(p))).toBe(true);
    expect(revoked).toHaveLength(5);
  });

  it('another circle opened meanwhile: its pictures come next, the rest of the first one\'s wait for its roster', async () => {
    circle(Y, 1, [BEN], 0x45);
    const many = Array.from({ length: 20 }, (_, i) => `55555555-5555-4555-8555-${String(i).padStart(12, '0')}`);
    for (const p of many) {
      server.circles.get(X)!.members.add(p);
      server.share(p, X, jpeg(1));
    }
    server.share(BEN, Y, jpeg(2));
    let release!: () => void;
    server.gate = new Promise((r) => { release = r; });
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    avatarsStore.noteRoster(Y, server.roster(Y));
    server.gate = null;
    release();
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(BEN))).toBe(hex(jpeg(2)));
    expect(asks(new RegExp(`circles/${X}/members`)), 'none of X\'s once Y is open').toBe(0);
  });

  it('the picture of a person in two circles is fetched once', async () => {
    const id = server.share(ADA, X, jpeg(1));
    circle(Y, 1, [ADA], 0x45);
    server.shares.set(`${id}|${Y}`, { wrapped_key: b64(new Uint8Array(48)), nonce: b64(new Uint8Array(24)), key_version: 1 });
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    server.asked = [];
    avatarsStore.noteRoster(Y, server.roster(Y));
    await settle();
    expect(server.asked).toEqual([]);
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(1)));
  });
});

describe('my own row in a roster', () => {
  beforeEach(async () => {
    circle(X, 3, [ADA]);
    await avatarsStore.setPicture(jpeg(1));
    await settle();
    server.asked = [];
  });

  it('agrees: nothing is read', async () => {
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(server.asked).toEqual([]);
  });

  it('is never fetched as another member\'s is', async () => {
    avatarsStore.reset();
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(server.asked).toEqual([]);
  });

  it('names another picture (another device replaced it): read again, at most once a minute', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_790_000_000_000);
    const key = generateAvatarKey();
    const avatar_id = crypto.randomUUID();
    const sealed = sealAvatar(key, ME, avatar_id, jpeg(9));
    const own = (await import('../lib/crypto')).wrapAvatarKeyForSelf(key, ME, avatar_id);
    server.drop(ME);
    server.pictures.set(ME, { avatar_id, ciphertext: b64(sealed.ciphertext), nonce: b64(sealed.nonce), owner_wrapped_key: b64(own.wrapped), owner_wrap_nonce: b64(own.nonce) });
    avatarsStore.noteRoster(X, [{ userId: ME, avatarId: avatar_id }]);
    await settle();
    expect(await shown(avatarsStore.ownPictureUrl())).toBe(hex(jpeg(9)));
    expect(opensIn(X), 'and this browser shares it where it wasn\'t').toBe(hex(jpeg(9)));
    expect(asks(/GET \/api\/v1\/avatar$/)).toBe(1);
    avatarsStore.noteRoster(X, [{ userId: ME, avatarId: crypto.randomUUID() }]);
    await settle();
    expect(asks(/GET \/api\/v1\/avatar$/)).toBe(1);
    now.mockReturnValue(1_790_000_000_000 + 61_000);
    avatarsStore.noteRoster(X, [{ userId: ME, avatarId: crypto.randomUUID() }]);
    await settle();
    expect(asks(/GET \/api\/v1\/avatar$/)).toBe(2);
  });

  it('shows none where this page thought there was one: read again, and shared again', async () => {
    server.shares.clear();
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    expect(opensIn(X)).toBe(hex(jpeg(1)));
  });

  it('the same for a wrap the share check had made: what the server took and lost is made again', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_790_000_000_000);
    circle(Y, 1, [], 0x45);
    await avatarsStore.ensureAvatarShares();
    expect(opensIn(Y)).toBe(hex(jpeg(1)));
    server.shares.delete(`${server.pictures.get(ME)!.avatar_id}|${Y}`);
    avatarsStore.noteRoster(Y, server.roster(Y));
    await settle();
    expect(opensIn(Y)).toBe(hex(jpeg(1)));
    // Lost again and again, it is read, and made, at most once a minute.
    const asked = server.asked.length;
    server.shares.delete(`${server.pictures.get(ME)!.avatar_id}|${Y}`);
    avatarsStore.noteRoster(Y, server.roster(Y));
    await settle();
    expect(server.asked).toHaveLength(asked);
    now.mockReturnValue(1_790_000_000_000 + 61_000);
    avatarsStore.noteRoster(Y, server.roster(Y));
    await settle();
    expect(opensIn(Y)).toBe(hex(jpeg(1)));
  });

  it('shows none in a circle it was never shared with: that is no news', async () => {
    circle(Y, 1, [], 0);
    avatarsStore.noteRoster(Y, [{ userId: ME, avatarId: null }]);
    await settle();
    expect(server.asked).toEqual([]);
  });
});

describe('a sign-out, a session that ended, another account', () => {
  it('every picture goes and is revoked; the next session starts from nothing', async () => {
    circle(X, 3, [ADA]);
    await avatarsStore.setPicture(jpeg(1));
    server.share(ADA, X, jpeg(2));
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    const urls = [avatarsStore.ownPictureUrl()!, avatarsStore.pictureUrlOf(ADA)!];
    avatarsStore.reset();
    expect([...revoked].sort()).toEqual([...urls].sort());
    expect([avatarsStore.hasOwnPicture(), avatarsStore.ownPictureUrl(), avatarsStore.pictureUrlOf(ADA)]).toEqual([false, null, null]);
  });

  it('another account signed in with no sign-out before it: it is shown none of this one\'s, and starts from nothing', async () => {
    circle(X, 3, [ADA, BEN]);
    await avatarsStore.setPicture(jpeg(1));
    server.share(ADA, X, jpeg(2));
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    const urls = [avatarsStore.ownPictureUrl()!, avatarsStore.pictureUrlOf(ADA)!];
    const account = { id: ME };
    configureAvatars({ currentUserId: () => account.id });
    account.id = BEN;
    expect([avatarsStore.hasOwnPicture(), avatarsStore.ownPictureUrl(), avatarsStore.pictureUrlOf(ADA), avatarsStore.pictureUrlOf(BEN), avatarsStore.pictureUrlOf(ME)])
      .toEqual([false, null, null, null, null]);
    // The first thing that happens for it lets go of all that was the other's, whichever it is.
    server.asked = [];
    await avatarsStore.ensureAvatarShares();
    expect([...revoked].sort()).toEqual([...urls].sort());
    expect(server.asked, 'nothing is shared of a picture that isn\'t its own').toEqual([]);
    account.id = ME;
    expect([avatarsStore.hasOwnPicture(), avatarsStore.pictureUrlOf(ADA)], 'and it isn\'t back with the first').toEqual([false, null]);
  });

  it.each([
    ['its own picture is asked for', 'GET /api/v1/avatar', () => void avatarsStore.loadOwn()],
    ['a roster', `GET /api/v1/circles/${X}/avatars`, () => avatarsStore.noteRoster(X, [{ userId: ADA, avatarId: crypto.randomUUID() }])],
    ['keys', null, () => avatarsStore.keysImported([X])],
    ['a save', 'PUT /api/v1/avatar', () => void avatarsStore.setPicture(jpeg(3))],
    ['a removal', 'DELETE /api/v1/avatar', () => void avatarsStore.removePicture()],
  ])('the same with any other beginning, which does what it does: %s', async (_what, asked, begin) => {
    circle(X, 3, [ADA]);
    await avatarsStore.setPicture(jpeg(1));
    server.share(ADA, X, jpeg(2));
    avatarsStore.noteRoster(X, server.roster(X));
    await settle();
    const urls = [avatarsStore.ownPictureUrl()!, avatarsStore.pictureUrlOf(ADA)!];
    configureAvatars({ currentUserId: () => BEN });
    server.instead = [{ match: /./, times: 99, answer: { status: 503, json: { success: false } } }];
    server.asked = [];
    begin();
    expect([...revoked].sort()).toEqual([...urls].sort());
    await settle();
    expect([avatarsStore.ownPictureUrl(), avatarsStore.pictureUrlOf(ADA)]).toEqual([null, null]);
    expect(server.asked[0] ?? null).toBe(asked);
  });

  it('and what was still on its way for the other account shows nothing to this one', async () => {
    circle(X, 3, [ADA]);
    server.share(ADA, X, jpeg(2));
    await avatarsStore.setPicture(jpeg(1));
    avatarsStore.reset();
    for (const landsFirst of [true, false]) {
      let release!: () => void;
      server.gate = new Promise((r) => { release = r; });
      configureAvatars({ currentUserId: () => ME });
      const reading = avatarsStore.loadOwn();
      avatarsStore.noteRoster(X, server.roster(X));
      await settle();
      configureAvatars({ currentUserId: () => BEN });
      if (!landsFirst) avatarsStore.keysImported([]);
      server.gate = null;
      release();
      await reading;
      await settle();
      expect([avatarsStore.hasOwnPicture(), avatarsStore.ownPictureUrl(), avatarsStore.pictureUrlOf(ADA)]).toEqual([false, null, null]);
      avatarsStore.keysImported([]);
      expect([...revoked].sort()).toEqual([...made].sort());
    }
  });

  it('an answer still on its way belongs to nobody: a save, a read, a roster\'s pictures', async () => {
    circle(X, 3, [ADA]);
    server.share(ADA, X, jpeg(2));
    let release!: () => void;
    server.gate = new Promise((r) => { release = r; });
    const saving = avatarsStore.setPicture(jpeg(1));
    avatarsStore.noteRoster(X, server.roster(X));
    const reading = avatarsStore.loadOwn();
    await settle();
    avatarsStore.reset();
    server.gate = null;
    release();
    expect(await saving).toBe(false);
    await reading;
    await settle();
    expect([avatarsStore.hasOwnPicture(), avatarsStore.ownPictureUrl(), avatarsStore.pictureUrlOf(ADA)]).toEqual([false, null, null]);
    expect(revoked).toHaveLength(made.length);
    expect(asks(/members/), 'and nothing more is asked for it').toBe(0);
  });

  it('so does the own picture, read or being opened', async () => {
    await avatarsStore.setPicture(jpeg(1));
    for (const held of ['answer', 'decode'] as const) {
      avatarsStore.reset();
      made.length = 0;
      revoked.length = 0;
      let release!: () => void;
      const wait = new Promise<void>((r) => { release = r; });
      if (held === 'answer') server.gate = wait;
      else decodes = () => wait.then(() => true);
      const reading = avatarsStore.loadOwn();
      await settle();
      avatarsStore.reset();
      server.gate = null;
      release();
      await reading;
      await settle();
      expect([avatarsStore.hasOwnPicture(), avatarsStore.ownPictureUrl()], held).toEqual([false, null]);
      expect(revoked, held).toEqual(made);
      decodes = async () => true;
    }
  });

  it('signed out: nothing is asked or saved', async () => {
    configureAvatars({ currentUserId: () => undefined });
    await avatarsStore.loadOwn();
    expect(await avatarsStore.setPicture(jpeg(1))).toBe(false);
    expect(await avatarsStore.removePicture()).toBe(false);
    avatarsStore.noteRoster(X, [{ userId: ADA, avatarId: crypto.randomUUID() }]);
    await avatarsStore.ensureAvatarShares();
    await settle();
    expect(server.asked).toEqual([]);
  });

  it('the next session\'s reads work while the last one\'s are still out', async () => {
    circle(X, 3, [ADA]);
    server.share(ADA, X, jpeg(2));
    let release!: () => void;
    server.gate = new Promise((r) => { release = r; });
    avatarsStore.noteRoster(X, server.roster(X));
    void avatarsStore.loadOwn();
    await settle();
    avatarsStore.reset();
    server.gate = null;
    avatarsStore.noteRoster(X, server.roster(X));
    await avatarsStore.loadOwn();
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(2)));
    release();
    await settle();
    expect(await shown(avatarsStore.pictureUrlOf(ADA))).toBe(hex(jpeg(2)));
  });
});
