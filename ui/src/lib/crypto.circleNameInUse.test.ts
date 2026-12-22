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

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { blake3 } from '@noble/hashes/blake3';
import {
  initCrypto, importPrivateKey, importSigningPrivateKey, loadPinnedKeysFromStorage,
  prepareCircleCreation, finalizeCircleCreation, encryptDataV2, decryptDataV2, decryptCircleFieldInUse,
  getActiveKeyVersion, noteCircleKeyVersion, newestHeldKeyVersion, getKeyVersionFloor, dropHeldCircleKey,
  configureRecordGate, refreshKeyViews, storeCircleKey, getMyPublicKeyHex, SELF_CIRCLE_ID,
  type RecordGate,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';

/**
 * A circle's name is re-sealed at a rotation only from the key in use, and
 * only while that key is the version the rotation replaces. A name sealed
 * under another version, such as one a removed member still holds, reads with
 * the whole chain for display, but never with `decryptCircleFieldInUse`, so
 * no rotation launders it under the new key. Real libsodium; the records'
 * gate is a scripted stand-in.
 */

const ME = '11111111-2222-4333-8444-000000000009';

function installStorage() {
  const backing = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
}

let sodium: typeof import('libsodium-wrappers-sumo').default;
let circleCounter = 0;
const newCircleId = () => `dddddddd-2222-4333-8444-${String(++circleCounter).padStart(12, '0')}`;

/** The records' answer per circle; legacy unless a test says otherwise. */
const recorded = new Map<string, number | null>();
const gate: RecordGate = {
  sealing: (id) => (recorded.has(id) ? { kind: 'recorded', version: recorded.get(id)! } : { kind: 'legacy' }),
  contradicts: () => false,
  keyArrived: () => {},
  linkRule: () => ({ rule: 'legacy' }),
  forget: () => {},
  keptReadable: () => true,
  clear: () => {},
};

/** A circle held here at v1 then v2 (v2 in use), with a name sealed under each. */
function circleAtV2(): { id: string; nameV1: ReturnType<typeof encryptDataV2>; nameV2: ReturnType<typeof encryptDataV2> } {
  const id = newCircleId();
  finalizeCircleCreation(prepareCircleCreation().tempCircleId, id, 1);
  const nameV1 = encryptDataV2(id, 'Renamed under v1', 'name');
  finalizeCircleCreation(prepareCircleCreation().tempCircleId, id, 2);
  expect(getActiveKeyVersion(id)).toBe(2);
  const nameV2 = encryptDataV2(id, 'Hikers', 'name');
  return { id, nameV1, nameV2 };
}

/** The personal key, stored the way a sign-in stores it (a wrap to this account). */
function storePersonalKey(): void {
  const eph = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(eph.privateKey, sodium.from_hex(getMyPublicKeyHex()));
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const nonce = sodium.randombytes_buf(24);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(sodium.randombytes_buf(32), null, null, nonce, wrapping);
  storeCircleKey(SELF_CIRCLE_ID, { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ct) }, sodium.to_hex(eph.publicKey), { recipientUserId: ME, keyVersion: 1 });
}

beforeAll(async () => {
  installStorage();
  await initCrypto();
  sodium = (await import('libsodium-wrappers-sumo')).default;
  await sodium.ready;
  importPrivateKey(sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL));
  importSigningPrivateKey(generateSigningKeypair().secretSeedBase64);
  loadPinnedKeysFromStorage(ME);
  configureRecordGate(gate);
});

beforeEach(() => recorded.clear());

afterAll(() => configureRecordGate(null));

describe('a name is re-sealed only from the key in use', () => {
  it('a name sealed under an older version reads with the chain (display), never with the key in use', () => {
    const { id, nameV1 } = circleAtV2();
    expect(decryptDataV2(id, nameV1, 'name')).toBe('Renamed under v1');
    expect(() => decryptCircleFieldInUse(id, 2, nameV1, 'name')).toThrow();
  });

  it('a name sealed under the key in use opens, in the writer\'s own AAD form', () => {
    const { id, nameV2 } = circleAtV2();
    expect(decryptCircleFieldInUse(id, 2, nameV2, 'name')).toBe('Hikers');
  });

  it('no key in use (behind the circle, or none held): nothing opens', () => {
    const { id, nameV2 } = circleAtV2();
    noteCircleKeyVersion(id, 3);
    expect(getActiveKeyVersion(id)).toBeNull();
    expect(() => decryptCircleFieldInUse(id, 2, nameV2, 'name')).toThrow(/No key in use/);
    expect(() => decryptCircleFieldInUse(newCircleId(), 1, nameV2, 'name')).toThrow(/No key in use/);
  });

  it('a recorded circle whose chain holds a NEWER version than the accepted one (delivered, not accepted): a name under the newer one never opens with the key in use', () => {
    const { id, nameV1, nameV2 } = circleAtV2();
    recorded.set(id, 1);
    refreshKeyViews([id]);
    expect(getActiveKeyVersion(id), 'the accepted version is the key in use').toBe(1);
    expect(newestHeldKeyVersion(id), 'the newer one is held, to read with').toBe(2);
    expect(decryptDataV2(id, nameV2, 'name'), 'display reads it through the chain').toBe('Hikers');
    expect(() => decryptCircleFieldInUse(id, 1, nameV2, 'name')).toThrow();
    expect(() => decryptCircleFieldInUse(id, 2, nameV2, 'name')).toThrow(/No key in use at v2/);
    expect(decryptCircleFieldInUse(id, 1, nameV1, 'name'), 'the accepted version\'s own name opens').toBe('Renamed under v1');
  });

  it('a legacy circle below the floor (a newer version accepted here before, not held now): no key in use, nothing opens', () => {
    const { id, nameV1 } = circleAtV2();
    expect(dropHeldCircleKey(id, 2)).toBe(true);
    expect(getKeyVersionFloor(id)).toBe(2);
    expect(newestHeldKeyVersion(id)).toBe(1);
    expect(getActiveKeyVersion(id), 'v1 is below the floor: nothing is sealed under it').toBeNull();
    expect(decryptDataV2(id, nameV1, 'name'), 'display reads it').toBe('Renamed under v1');
    expect(() => decryptCircleFieldInUse(id, 1, nameV1, 'name')).toThrow(/No key in use/);
  });

  it('behind the circle (an eject from below): the key in use is below the version the rotation replaces, so even its own name stays', () => {
    const id = newCircleId();
    finalizeCircleCreation(prepareCircleCreation().tempCircleId, id, 1);
    const nameV1 = encryptDataV2(id, 'Sealed under v1', 'name');
    recorded.set(id, 1);
    refreshKeyViews([id]);
    expect(getActiveKeyVersion(id)).toBe(1);
    expect(() => decryptCircleFieldInUse(id, 3, nameV1, 'name'), 'the circle is at v3').toThrow(/No key in use at v3/);
    expect(decryptCircleFieldInUse(id, 1, nameV1, 'name'), 'the control: at its own version it opens').toBe('Sealed under v1');
  });

  it('looked up by the canonical id: another spelling of the circle opens the same; the personal key\'s slot opens nothing in any spelling', () => {
    const { id, nameV2 } = circleAtV2();
    expect(decryptCircleFieldInUse(id.toUpperCase(), 2, nameV2, 'name')).toBe('Hikers');
    expect(decryptCircleFieldInUse(id.replace(/-/g, ''), 2, nameV2, 'name')).toBe('Hikers');
    storePersonalKey();
    const personal = encryptDataV2(SELF_CIRCLE_ID, 'personal', 'name');
    expect(decryptDataV2(SELF_CIRCLE_ID, personal, 'name'), 'the control: the personal key is held and opens it').toBe('personal');
    for (const nil of [SELF_CIRCLE_ID, SELF_CIRCLE_ID.replace(/-/g, ''), `{${SELF_CIRCLE_ID}}`]) {
      expect(() => decryptCircleFieldInUse(nil, 1, personal, 'name'), nil).toThrow(/No key in use/);
    }
  });
});
