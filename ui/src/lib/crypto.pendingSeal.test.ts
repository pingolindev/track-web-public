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

import { describe, it, expect, beforeAll } from 'vitest';
import { blake3 } from '@noble/hashes/blake3';
import {
  initCrypto, importPrivateKey, importSigningPrivateKey, clearAllKeys,
  getMyPublicKeyHex, storeCircleKey, loadPinnedKeysFromStorage, signWrap, deriveUserPseudonymFromKey,
  sealWithPersonalKey, openWithPersonalKeys, openWithPersonalKeyInUse, PENDING_CHANGE_SEAL, PENDING_NOTICE_SEAL,
  SELF_CIRCLE_ID, DOMAIN_CIRCLE_MEMBER_WRAP, type EncryptedData,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';
import { openChange, personalSealer, sealChange, sealedUnderKeyInUse } from './pending/records';
import type { PendingChange } from './pending/model';

/**
 * A waiting change is sealed with the account's personal key, and the
 * seal's associated data binds its id, account, circle, kind, createdAt
 * and expiresAt. Real libsodium, as in
 * crypto.personalCopyAdoption.test.ts.
 */

const ME = '11111111-1111-1111-1111-111111111111';

function memoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
}

let sodium: typeof import('libsodium-wrappers-sumo').default;
let identity: string;
let realSeed: string;

function wrapForMe(key: Uint8Array): { encryptedCircleKey: EncryptedData; ephemeralPublicKey: string } {
  const eph = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(eph.privateKey, sodium.from_hex(getMyPublicKeyHex()));
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const nonce = sodium.randombytes_buf(24);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(key, null, null, nonce, wrapping);
  return { encryptedCircleKey: { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ct) }, ephemeralPublicKey: sodium.to_hex(eph.publicKey) };
}

function holdPersonalKey(key: Uint8Array, recorded?: string) {
  const w = wrapForMe(key);
  const sig = signWrap({
    domain: DOMAIN_CIRCLE_MEMBER_WRAP, senderUserId: ME, recipientUserId: ME, circleId: SELF_CIRCLE_ID, placeId: '',
    keyVersion: 1, ephemeralPubkeyHex: w.ephemeralPublicKey, wrapNonceHex: w.encryptedCircleKey.nonce, wrapCiphertextHex: w.encryptedCircleKey.ciphertext,
  });
  storeCircleKey(SELF_CIRCLE_ID, w.encryptedCircleKey, w.ephemeralPublicKey, {
    senderUserId: ME, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: 1, recordedPseudonym: recorded,
  });
}

function fresh() {
  clearAllKeys();
  localStorage.clear();
  sessionStorage.clear();
  importPrivateKey(identity);
  importSigningPrivateKey(realSeed);
  loadPinnedKeysFromStorage(ME);
}

const bind = { account: ME, id: 'b1b1b1b1-0000-4000-8000-000000000001', extra: '["change","c","invite",1,2,"inputs"]' };

const change = (over: Partial<PendingChange> = {}): PendingChange => ({
  id: 'd1d1d1d1-0000-4000-8000-000000000001',
  account: ME,
  circleId: 'c1c1c1c1-0000-4000-8000-000000000001',
  kind: 'invite',
  createdAt: 1_790_000_000_000,
  expiresAt: 1_790_604_800_000,
  state: 'waiting',
  attempts: 0,
  nextAttemptAt: 0,
  inputs: { email: 'ana@example.com', labels: { circle: 'Family' } },
  seen: {},
  signed: [],
  marks: {},
  ...over,
});

describe('the personal seal of a waiting change', () => {
  beforeAll(async () => {
    (globalThis as { localStorage?: Storage }).localStorage = memoryStorage();
    (globalThis as { sessionStorage?: Storage }).sessionStorage = memoryStorage();
    await initCrypto();
    sodium = (await import('libsodium-wrappers-sumo')).default;
    await sodium.ready;
    identity = sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL);
    importPrivateKey(identity);
    realSeed = generateSigningKeypair().secretSeedBase64;
    importSigningPrivateKey(realSeed);
    loadPinnedKeysFromStorage(ME);
  });

  it('opens with exactly what it was bound to, and nothing else', () => {
    fresh();
    holdPersonalKey(sodium.randombytes_buf(32));
    const sealed = sealWithPersonalKey(PENDING_CHANGE_SEAL, bind, 'ana@example.com');
    expect(sealed.ciphertext).not.toContain(Buffer.from('ana@example.com').toString('hex'));
    expect(openWithPersonalKeys(PENDING_CHANGE_SEAL, bind, sealed)).toBe('ana@example.com');
    expect(openWithPersonalKeys(PENDING_CHANGE_SEAL, { ...bind, account: '22222222-2222-2222-2222-222222222222' }, sealed)).toBeNull();
    expect(openWithPersonalKeys(PENDING_CHANGE_SEAL, { ...bind, id: 'b1b1b1b1-0000-4000-8000-000000000002' }, sealed)).toBeNull();
    expect(openWithPersonalKeys(PENDING_CHANGE_SEAL, { ...bind, extra: bind.extra.replace('2,', '3,') }, sealed)).toBeNull();
    // A change's seal is not a notice's, and the other way round.
    expect(openWithPersonalKeys(PENDING_NOTICE_SEAL, bind, sealed)).toBeNull();
  });

  it('serves no other domain, and seals nothing without a personal key in use', () => {
    fresh();
    expect(() => sealWithPersonalKey(PENDING_CHANGE_SEAL, bind, 'x')).toThrow(/No personal key/);
    holdPersonalKey(sodium.randombytes_buf(32));
    expect(() => sealWithPersonalKey('pingolin.aad.v2.circle_place', bind, 'x')).toThrow(/not a personal-seal domain/);
  });

  it('a record sealed under a personal key this browser no longer holds does not open', () => {
    fresh();
    holdPersonalKey(sodium.randombytes_buf(32));
    const sealed = sealWithPersonalKey(PENDING_CHANGE_SEAL, bind, 'x');
    fresh();
    holdPersonalKey(sodium.randombytes_buf(32));
    expect(openWithPersonalKeys(PENDING_CHANGE_SEAL, bind, sealed)).toBeNull();
  });

  it('reads try every personal key held: one sealed before an adoption still opens after it', () => {
    fresh();
    const stray = sodium.randombytes_buf(32);
    const data = sodium.randombytes_buf(32);
    holdPersonalKey(stray);
    localStorage.clear(); // no adoption today yet
    const sealed = sealWithPersonalKey(PENDING_CHANGE_SEAL, bind, 'before');
    holdPersonalKey(data, deriveUserPseudonymFromKey(data, ME));
    expect(openWithPersonalKeys(PENDING_CHANGE_SEAL, bind, sealed)).toBe('before');
    // New records are sealed under the key now in use.
    const after = sealWithPersonalKey(PENDING_CHANGE_SEAL, bind, 'after');
    expect(openWithPersonalKeys(PENDING_CHANGE_SEAL, bind, after)).toBe('after');
    // …and only those open under the key in use alone: the older one is
    // sealed again while the retired key is still here.
    expect(openWithPersonalKeyInUse(PENDING_CHANGE_SEAL, bind, after)).toBe('after');
    expect(openWithPersonalKeyInUse(PENDING_CHANGE_SEAL, bind, sealed)).toBeNull();
  });

  it('a whole record sealed before an adoption: it opens, and is known to need sealing again', () => {
    fresh();
    const stray = sodium.randombytes_buf(32);
    const data = sodium.randombytes_buf(32);
    holdPersonalKey(stray);
    localStorage.clear();
    const before = sealChange(personalSealer, change());
    expect(sealedUnderKeyInUse(personalSealer, before)).toBe(true);
    holdPersonalKey(data, deriveUserPseudonymFromKey(data, ME));
    expect(openChange(personalSealer, before)?.inputs.email).toBe('ana@example.com');
    expect(sealedUnderKeyInUse(personalSealer, before)).toBe(false);
    const again = sealChange(personalSealer, openChange(personalSealer, before)!);
    expect(sealedUnderKeyInUse(personalSealer, again)).toBe(true);
  });

  it('the whole record: each sealed field under its own label; swapping two does not open', () => {
    fresh();
    holdPersonalKey(sodium.randombytes_buf(32));
    const s = sealChange(personalSealer, change({ seen: { asked: true } }));
    expect(JSON.stringify(s)).not.toContain('ana@example.com');
    expect(openChange(personalSealer, s)?.inputs.email).toBe('ana@example.com');
    expect(openChange(personalSealer, { ...s, inputs: s.seen, seen: s.inputs })).toBeNull();
    expect(openChange(personalSealer, { ...s, expiresAt: s.expiresAt + 1 })).toBeNull();
    expect(openChange(personalSealer, { ...s, kind: 'letIn' })).toBeNull();
    // Outside the seal: the page may read and change these; none of them opens anything.
    expect(openChange(personalSealer, { ...s, state: 'running', attempts: 9, nextAttemptAt: 5 })?.inputs.email).toBe('ana@example.com');
    // A parked change's end is sealed: its unsealed state can't bring it back.
    const parked = sealChange(personalSealer, change({ state: 'cancelling', marks: { end: { how: 'cancelled' } } }));
    expect(openChange(personalSealer, { ...parked, state: 'waiting' })?.state).toBe('cancelling');
    // Nor can another record's marks: each is bound to its own record.
    const other = sealChange(personalSealer, change({ id: 'd1d1d1d1-0000-4000-8000-000000000002' }));
    expect(openChange(personalSealer, { ...parked, marks: other.marks })).toBeNull();
  });
});
