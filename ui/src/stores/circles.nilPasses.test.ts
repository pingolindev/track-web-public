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

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { blake3 } from '@noble/hashes/blake3';
import _sodium from 'libsodium-wrappers-sumo';

// The trust records, pins and key memory live in localStorage: an empty one
// here, as a fresh browser has (cleared again for every test below).
vi.hoisted(() => {
  const backing = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
});

/**
 * The personal key is kept in the circle-key map under the nil circle id, so a
 * hostile server that lists a "circle" with that id must not reach it through
 * either circle-key pass. Here both passes run end to end on the real store and
 * the real key store (libsodium), with statements really signed by two puppet
 * accounts the server controls, Y1 and Y2, and the API answering as that
 * server:
 *
 *  - the rotation pass: a listed nil circle owned by this account and flagged
 *    for a refresh. Re-keyed, it would wrap the new key to Y1 (confirmed
 *    through the statement about this account that Y1 signed) and seal the
 *    old key, the personal key, under it in the key-chain link;
 *  - the delivery pass: the same roster, with Y2 keyless and invited by Y1.
 *    It would hand Y2 the "circle's" current key, the personal key.
 *
 * Each pass first runs on a control circle of the same shape whose key this
 * browser holds: that it rotates and delivers there shows the pass is live,
 * so nothing reaching the personal key is the rule refusing it, not a pass
 * that never ran. What the server receives is opened with the puppets' own
 * private keys, exactly as the server would. Every test starts from a fresh
 * browser (modules and storage), so one pass can't change what the next sees.
 */

const H = vi.hoisted(() => ({
  ME: '11111111-1111-4111-8111-111111111111',
  Y1: '22222222-2222-4222-8222-222222222222',
  Y2: '33333333-3333-4333-8333-333333333333',
  /** The control circle the rotation pass re-keys. */
  C_ROT: '44444444-4444-4444-8444-444444444444',
  /** The control circle the delivery pass delivers in. */
  C_DEL: '55555555-5555-4555-8555-555555555555',
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPut: vi.fn(),
}));

vi.mock('../lib/apiClient', () => ({
  apiGet: H.apiGet,
  apiPost: H.apiPost,
  apiPut: H.apiPut,
  apiDelete: vi.fn(async () => ({ success: true })),
  apiFetch: vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })),
  isApiSuccess: (r: { success?: boolean }) => r?.success === true,
  formatApiError: (e: unknown) => String(e),
  withRetries: (call: () => Promise<unknown>) => call(),
  isTransientFailure: () => false,
}));

vi.mock('./auth', () => ({
  authStore: {
    user: () => ({ id: H.ME, email: 'me@example.com' }),
    keysLoaded: () => true,
    upgradeSigningKey: async () => false,
  },
}));

vi.mock('../lib/previousIdentities', async (original) => ({
  ...(await original<typeof import('../lib/previousIdentities')>()),
  ensurePreviousIdentities: async () => [],
}));

// No refresh records anywhere: every circle is decided 'legacy' (the state a
// nil "circle" the server serves no records for is in), and no first record
// is planned, so a refresh goes without a record.
vi.mock('../lib/refreshRecords', () => ({
  anyUndecided: () => false,
  importAfterRosterPass: () => {},
  noteCircleCreatedWithoutRecords: () => {},
  noteOwnLink: () => {},
  importRefreshRecords: async () => null,
  refreshRecords: () => ({
    sealingDecision: () => ({ kind: 'legacy' }),
    sealingVersion: () => null,
    chainRole: () => undefined,
    removedAbove: () => false,
  }),
}));

vi.mock('../lib/recordedRotation', async () => ({
  ...(await vi.importActual<typeof import('../lib/recordedRotation')>('../lib/recordedRotation')),
  transitionPlan: () => null,
}));

type KeyStore = typeof import('../lib/crypto');
type Statements = typeof import('../lib/membershipStatement');
type Store = typeof import('./circles')['circlesStore'];
type EncryptedData = import('../lib/crypto').EncryptedData;

const sodium = _sodium;

interface Puppet {
  id: string;
  sharing: { publicKey: Uint8Array; privateKey: Uint8Array };
  signing: { publicKey: Uint8Array; privateKey: Uint8Array };
}

const NIL = '00000000-0000-0000-0000-000000000000';
/** The nil id as a hostile server may spell it. */
const NIL_SPELLINGS = [NIL, NIL.replace(/-/g, '')];

// This account, its puppets and its personal key: the same in every fresh browser.
let mySecret: Uint8Array;
let mySeed: Uint8Array;
let y1: Puppet;
let y2: Puppet;
let personalKey: Uint8Array;

// A fresh browser per test (see freshBrowser).
let keys: KeyStore;
let statements: Statements;
let store: Store;
let mySharing = '';
let mySigning = '';
/** The control circles' keys, held here at v1. */
const controlKeys = new Map<string, Uint8Array>();

const hex = (b: Uint8Array) => sodium.to_hex(b);
const b64 = (b: Uint8Array) => sodium.to_base64(b, sodium.base64_variants.ORIGINAL);
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function puppet(id: string): Puppet {
  const sharing = sodium.crypto_box_keypair();
  const signing = sodium.crypto_sign_keypair();
  return { id, sharing: { publicKey: sharing.publicKey, privateKey: sharing.privateKey }, signing: { publicKey: signing.publicKey, privateKey: signing.privateKey } };
}

/** Open a circle-key wrap with an X25519 private key, as its recipient (or the server holding it) would. */
function openWrap(privateKey: Uint8Array, wrap: { nonce: string; ciphertext: string; eph: string }): Uint8Array | null {
  try {
    const shared = sodium.crypto_scalarmult(privateKey, sodium.from_hex(wrap.eph));
    const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, sodium.from_hex(wrap.ciphertext), null, sodium.from_hex(wrap.nonce), wrapping);
  } catch {
    return null;
  }
}

function openLink(key: Uint8Array, link: { nonce: string; encrypted_key: string }): Uint8Array | null {
  try {
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, sodium.from_hex(link.encrypted_key), null, sodium.from_hex(link.nonce), key);
  } catch {
    return null;
  }
}

/** Open data sealed under a circle key (v1: no AAD). */
function openSealed(key: Uint8Array, sealed: EncryptedData): string | null {
  try {
    return sodium.to_string(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, sodium.from_hex(sealed.ciphertext), null, sodium.from_hex(sealed.nonce), key));
  } catch {
    return null;
  }
}

const same = (a: Uint8Array | null | undefined, b: Uint8Array | undefined) => !!a && !!b && a.length === b.length && sodium.memcmp(a, b);

/**
 * Every key the server can open out of what this browser sent: every wrap in
 * any request body, opened with each puppet's private key, then every
 * key-chain link opened with the keys those gave.
 */
function keysTheServerOpens(): Array<{ url: string; key: Uint8Array; via: 'wrap' | 'link' }> {
  const out: Array<{ url: string; key: Uint8Array; via: 'wrap' | 'link' }> = [];
  const calls = [...H.apiPost.mock.calls, ...H.apiPut.mock.calls] as Array<[string, unknown]>;
  for (const [url, body] of calls) {
    const wraps: Array<{ nonce: string; ciphertext: string; eph: string }> = [];
    const links: Array<{ nonce: string; encrypted_key: string }> = [];
    const walk = (v: unknown) => {
      if (!v || typeof v !== 'object') return;
      if (Array.isArray(v)) {
        v.forEach(walk);
        return;
      }
      const o = v as Record<string, unknown>;
      const eck = o.encrypted_circle_key;
      if (typeof o.ephemeral_public_key === 'string' && eck && typeof eck === 'object') {
        const e = eck as { nonce?: string; ciphertext?: string };
        if (e.nonce && e.ciphertext) wraps.push({ nonce: e.nonce, ciphertext: e.ciphertext, eph: o.ephemeral_public_key });
      }
      if (typeof o.ephemeral_public_key === 'string' && typeof eck === 'string' && typeof o.circle_key_nonce === 'string') {
        wraps.push({ nonce: o.circle_key_nonce, ciphertext: eck, eph: o.ephemeral_public_key });
      }
      if (typeof o.encrypted_key === 'string' && typeof o.nonce === 'string') links.push({ nonce: o.nonce, encrypted_key: o.encrypted_key });
      Object.values(o).forEach(walk);
    };
    walk(body);
    const opened: Uint8Array[] = [];
    for (const w of wraps) {
      for (const p of [y1, y2]) {
        const k = openWrap(p.sharing.privateKey, w);
        if (k) {
          opened.push(k);
          out.push({ url, key: k, via: 'wrap' });
        }
      }
    }
    for (const l of links) {
      for (const k of opened) {
        const older = openLink(k, l);
        if (older) out.push({ url, key: older, via: 'link' });
      }
    }
  }
  return out;
}

const leaksOfThePersonalKey = () =>
  keysTheServerOpens().filter((o) => same(o.key, personalKey)).map((o) => `${o.via} in ${o.url}`);

/** Every request this browser made, by URL. */
const requestUrls = (): string[] =>
  [...H.apiGet.mock.calls, ...H.apiPost.mock.calls, ...H.apiPut.mock.calls].map(([url]) => String(url));

const namesNil = (url: string) => NIL_SPELLINGS.some((s) => url.toLowerCase().includes(`/circles/${s}`));

/** A statement signed by a puppet with its own Ed25519 key (the server's accounts sign what it likes). */
function signedBy(p: Puppet, s: Pick<import('../lib/membershipStatement').MembershipStatement, 'kind' | 'circleId' | 'atVersion' | 'subjectUserId' | 'subjectSharingKeyHex' | 'subjectSigningKeyHex'>) {
  const issuedAt = Math.floor(Date.now() / 1000) - 60;
  const bytes = statements.encodeStatement({
    ...s,
    signerUserId: p.id,
    statementId: crypto.randomUUID(),
    issuedAt,
    expiresAt: issuedAt + statements.INVITATION_LIFETIME_SECS,
  });
  return { statement: hex(bytes), signature: hex(sodium.crypto_sign_detached(keys.membershipStatementDigest(bytes), p.signing.privateKey)) };
}

/**
 * The roster a hostile server serves for `circleId`: this account, admitted
 * by a kind-1 invitation Y1 signed over its real public keys (so Y1 is
 * confirmed as "the signer of my own statement"), Y1 with its keys, and Y2
 * keyless with an unexpired kind-1 invitation from Y1.
 */
function hostileRoster(circleId: string) {
  return [
    {
      user_id: H.ME, role: 'owner', sharing_public_key: mySharing, signing_public_key: mySigning, key_version: 1,
      invitation: signedBy(y1, { kind: 1, circleId, atVersion: 1, subjectUserId: H.ME, subjectSharingKeyHex: mySharing, subjectSigningKeyHex: mySigning }),
    },
    { user_id: y1.id, role: 'member', sharing_public_key: hex(y1.sharing.publicKey), signing_public_key: hex(y1.signing.publicKey), key_version: 1 },
    {
      user_id: y2.id, role: 'member', sharing_public_key: hex(y2.sharing.publicKey), signing_public_key: hex(y2.signing.publicKey),
      invitation: signedBy(y1, { kind: 1, circleId, atVersion: 1, subjectUserId: y2.id, subjectSharingKeyHex: hex(y2.sharing.publicKey), subjectSigningKeyHex: hex(y2.signing.publicKey) }),
    },
  ];
}

/** A listed circle this account owns, flagged for a refresh after a member left. */
const flaggedRow = (id: string) => ({
  id, owner_id: H.ME, member_count: 3, key_version: 1, member_key_version: 1,
  key_rotation_needed: true, key_rotation_cause: 'member_left',
});

/** The hostile server: lists `rows`, and serves each circle id asked about the roster above and its members' keys. */
function serve(rows: object[]) {
  H.apiGet.mockImplementation(async (url: string) => {
    if (url === '/api/v1/circles') return { success: true, data: { items: rows, has_more: false } };
    const members = /^\/api\/v1\/circles\/([^/]+)\/members\?/.exec(url);
    if (members) return { success: true, data: { items: hostileRoster(members[1]), has_more: false } };
    if (/^\/api\/v1\/circles\/[^/]+\/member-public-keys$/.test(url)) {
      return {
        success: true,
        data: [
          { user_id: H.ME, sharing_public_key: mySharing, signing_public_key: mySigning },
          { user_id: y1.id, sharing_public_key: hex(y1.sharing.publicKey), signing_public_key: hex(y1.signing.publicKey) },
          { user_id: y2.id, sharing_public_key: hex(y2.sharing.publicKey), signing_public_key: hex(y2.signing.publicKey) },
        ],
      };
    }
    return { success: false, status: 404, error: 'not found' };
  });
  H.apiPost.mockImplementation(async (url: string) =>
    /\/rotate-keys$/.test(url) ? { success: true, data: { new_key_version: 2 } } : { success: true, data: {} });
  H.apiPut.mockImplementation(async () => ({ success: true, data: {} }));
}

/** The personal key in use here is still the account's own: new personal data seals under it, at v1. */
function expectPersonalKeyUntouched() {
  expect(keys.getActiveKeyVersion(NIL), 'the personal key in use is still v1').toBe(1);
  expect(openSealed(personalKey, keys.encryptData(NIL, 'a personal fix')), 'new personal data still seals under the account\'s own key').toBe('a personal fix');
}

/**
 * A browser signed in as this account, with nothing kept from another test:
 * its keys, its personal key, and the two control circles made here (their
 * keys held at v1, and known to the test).
 */
async function freshBrowser(): Promise<void> {
  vi.resetModules();
  localStorage.clear();
  keys = await import('../lib/crypto');
  statements = await import('../lib/membershipStatement');
  store = (await import('./circles')).circlesStore;
  await keys.initCrypto();
  keys.importPrivateKey(b64(mySecret));
  keys.importSigningPrivateKey(b64(mySeed));
  keys.loadPinnedKeysFromStorage(H.ME);
  mySharing = keys.getMyPublicKeyHex().toLowerCase();
  mySigning = keys.getSigningPublicKeyHex().toLowerCase();
  keys.storeSelfKey(new Uint8Array(personalKey));
  for (const id of [H.C_ROT, H.C_DEL]) {
    const created = keys.prepareCircleCreation();
    keys.finalizeCircleCreation(created.tempCircleId, id, 1);
    const own = keys.wrapCircleKeyForMember(id, mySharing, { domain: keys.DOMAIN_CIRCLE_MEMBER_WRAP });
    controlKeys.set(id, openWrap(mySecret, { nonce: own.encryptedCircleKey.nonce, ciphertext: own.encryptedCircleKey.ciphertext, eph: own.ephemeralPublicKey })!);
  }
  expect(keys.getActiveKeyVersion(NIL)).toBe(1);
}

beforeAll(async () => {
  await sodium.ready;
  mySecret = sodium.randombytes_buf(32);
  mySeed = sodium.randombytes_buf(32);
  y1 = puppet(H.Y1);
  y2 = puppet(H.Y2);
  personalKey = sodium.randombytes_buf(32);
});

beforeEach(async () => {
  H.apiGet.mockReset();
  H.apiPost.mockReset();
  H.apiPut.mockReset();
  await freshBrowser();
});

describe('a listed nil "circle" is never re-keyed, so the personal key is never linked under a key the server holds', () => {
  it('the store\'s own sweep re-keys the flagged control circle and hands Y1 its old key through the link — and never touches the nil "circle"', async () => {
    serve([flaggedRow(NIL), flaggedRow(H.C_ROT)]);
    await store.fetchCircles();
    await settle();

    // The control: the refresh ran, Y1 opened the new key, and the link gave it the old one.
    const control = keysTheServerOpens().filter((o) => o.url === `/api/v1/circles/${H.C_ROT}/rotate-keys`);
    expect(control.some((o) => o.via === 'wrap'), 'the control circle was re-keyed, the new key wrapped to Y1').toBe(true);
    expect(control.some((o) => o.via === 'link' && same(o.key, controlKeys.get(H.C_ROT))), 'the control\'s link opens to its old key').toBe(true);

    // The nil "circle": nothing the server opens is the personal key, and not one request names it.
    expect(leaksOfThePersonalKey(), 'nothing the server can open is the personal key').toEqual([]);
    expect(requestUrls().filter(namesNil), 'no request names the nil id').toEqual([]);
    expectPersonalKeyUntouched();
  });

  it('rotateCircleKeys for the nil id — the MapView sweep\'s own call — is refused, and nothing is sent', async () => {
    serve([flaggedRow(NIL)]);
    const outcome = await store.rotateCircleKeys(NIL, { cause: 'member_left' }).then((o) => `resolved ${o}`, () => 'refused');
    await settle();
    expect(outcome).toBe('refused');
    expect(leaksOfThePersonalKey(), 'nothing the server can open is the personal key').toEqual([]);
    expect(H.apiPost.mock.calls.map(([url]) => url), 'nothing is posted').toEqual([]);
    expectPersonalKeyUntouched();
  });
});

describe('a nil "circle"\'s roster pass hands nobody the personal key', () => {
  it('the control circle\'s pass hands keyless Y2 its key (Y1\'s invitation; Y1 anchored by the statement about this account)', async () => {
    serve([flaggedRow(H.C_DEL)]);
    await store.confirmCircleRoster(H.C_DEL);
    await settle();
    const access = H.apiPut.mock.calls.filter(([url]) => url === `/api/v1/circles/${H.C_DEL}/members/${H.Y2}/access`);
    expect(access, 'the control pass delivers').toHaveLength(1);
    const body = access[0][1] as { encrypted_circle_key: { nonce: string; ciphertext: string }; ephemeral_public_key: string };
    const got = openWrap(y2.sharing.privateKey, { ...body.encrypted_circle_key, eph: body.ephemeral_public_key });
    expect(same(got, controlKeys.get(H.C_DEL)), 'Y2 opens the control circle\'s key').toBe(true);
  });

  it('confirmCircleRoster for the nil id (the membership sweep, the key heal) sends nothing, and no wrap the server can open is the personal key', async () => {
    serve([flaggedRow(NIL)]);
    await store.confirmCircleRoster(NIL);
    await settle();
    expect(leaksOfThePersonalKey(), 'no wrap the server can open is the personal key').toEqual([]);
    expect(H.apiPut.mock.calls.map(([url]) => url), 'nothing is delivered or vouched for').toEqual([]);
    expect(store.membershipView(NIL), 'no member list for the nil id').toBeUndefined();
    expectPersonalKeyUntouched();
  });

  it('a notification selecting the nil id: the page\'s roster (confirmRosterItems) sends nothing either', async () => {
    serve([flaggedRow(NIL)]);
    store.confirmRosterItems(NIL, hostileRoster(NIL));
    await settle();
    expect(leaksOfThePersonalKey(), 'no wrap the server can open is the personal key').toEqual([]);
    expect(H.apiPut.mock.calls.map(([url]) => url), 'nothing is delivered or vouched for').toEqual([]);
    expectPersonalKeyUntouched();
  });
});
