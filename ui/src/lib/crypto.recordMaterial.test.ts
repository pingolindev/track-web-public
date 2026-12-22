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

import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import {
  addVerifiedCircleKey,
  createKeyChainLinkDown,
  deleteCircleKey,
  finalizeCircleCreation,
  getMyPublicKeyHex,
  getSigningPublicKeyHex,
  heldCircleKeyVersions,
  importPrivateKey,
  importSigningPrivateKey,
  initCrypto,
  installSigningKeyFromSharingKey,
  openKeyChainLink,
  prepareCircleCreation,
  recordMaterial,
  signCircleHead,
  verifyEd25519Digest,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';
import { circleSecret, encodeHead, headDigest, keyTag, uuidToBytes } from './refreshRecord';
import { hex, unhex } from './refreshRules';

/**
 * What only this browser holds for a record it builds. The new key never
 * leaves lib/crypto: the builder gets its key tag, and the account's
 * signature, only from the real signing key; the link goes down to the version
 * the record names.
 */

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
let mySeed: string;
let n = 0;
const newCircleId = () => `bbbbbbbb-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const DIGEST = new Uint8Array(32).fill(0x5d);

/** The raw key a temp id held, once finalized into a scratch circle at `version`. */
function rawOf(tempId: string, version: number): Uint8Array {
  const scratch = newCircleId();
  finalizeCircleCreation(tempId, scratch, version);
  return heldCircleKeyVersions(scratch).find(([v]) => v === version)![1];
}

describe('recordMaterial and createKeyChainLinkDown', () => {
  beforeAll(async () => {
    installStorage();
    await initCrypto();
    sodium = (await import('libsodium-wrappers-sumo')).default;
    await sodium.ready;
    importPrivateKey(sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL));
    mySeed = generateSigningKeypair().secretSeedBase64;
  });

  beforeEach(() => {
    importSigningPrivateKey(mySeed);
  });

  it('gives the account\'s own keys, the key tag made with the new key, and a signature under the real signing key', () => {
    const { tempCircleId } = prepareCircleCreation();
    const material = recordMaterial(tempCircleId);
    expect(hex(material.ownSharing)).toBe(getMyPublicKeyHex());
    expect(hex(material.ownSigning)).toBe(getSigningPublicKeyHex());
    const tag = material.keyTag(DIGEST);
    const signature = material.sign(DIGEST);
    expect(verifyEd25519Digest(signature, DIGEST, material.ownSigning)).toBe(true);
    expect(hex(tag), 'the tag is the new key\'s').toBe(hex(keyTag(rawOf(tempCircleId, 7), DIGEST)));
    expect(() => material.keyTag(DIGEST), 'the temp key is gone once finalized').toThrow(/Temp circle key not found/);
  });

  it('gives a new circle\'s genesis S from the new key, and nothing once the temp key is gone', () => {
    const { tempCircleId } = prepareCircleCreation();
    const material = recordMaterial(tempCircleId);
    const S = material.newKeySecret!();
    expect(hex(S)).toBe(hex(circleSecret(rawOf(tempCircleId, 1))));
    expect(() => material.newKeySecret!(), 'the temp key is gone once finalized').toThrow(/Temp circle key not found/);
  });

  it('refuses the stand-in signing key, a key changed since, and anything but a temp key held here', () => {
    const { tempCircleId } = prepareCircleCreation();
    const material = recordMaterial(tempCircleId);
    importSigningPrivateKey(generateSigningKeypair().secretSeedBase64);
    expect(() => material.sign(DIGEST), 'another key than the one its own entry names').toThrow(/no signing key that other members can check/);
    installSigningKeyFromSharingKey();
    expect(() => recordMaterial(tempCircleId)).toThrow(/no signing key that other members can check/);
    importSigningPrivateKey(mySeed);
    expect(() => material.sign(new Uint8Array(31))).toThrow(/32-byte digest/);
    expect(() => recordMaterial('temp_0000000000000000')).toThrow(/Temp circle key not found/);
    const circleId = newCircleId();
    addVerifiedCircleKey(circleId, 1, new Uint8Array(32).fill(1));
    expect(() => recordMaterial(circleId), 'a real circle\'s key is never a new key').toThrow(/Temp circle key not found/);
    deleteCircleKey(tempCircleId);
  });

  it('signs this account\'s head for a circle with the real signing key only', () => {
    const head = encodeHead({ format: 2, circleId: uuidToBytes(newCircleId()), userId: uuidToBytes('1a1a1a1a-0000-4000-8000-00000000001a'), version: 3, chain: new Uint8Array(32).fill(7) });
    const signature = signCircleHead(head)!;
    expect(verifyEd25519Digest(signature, headDigest(head), unhex(getSigningPublicKeyHex()))).toBe(true);
    installSigningKeyFromSharingKey();
    expect(signCircleHead(head), 'the stand-in key: none').toBeNull();
    importSigningPrivateKey(mySeed);
  });

  it('links the new key down to the version named, not the active one', () => {
    const circleId = newCircleId();
    const keys = [1, 2, 3].map((v) => new Uint8Array(32).fill(0x10 + v));
    keys.forEach((k, i) => addVerifiedCircleKey(circleId, i + 1, k));
    const { tempCircleId } = prepareCircleCreation();
    const link = createKeyChainLinkDown(circleId, tempCircleId, 5, 2)!;
    expect([link.from_version, link.to_version]).toEqual([5, 2]);
    expect(createKeyChainLinkDown(circleId, tempCircleId, 5, 4), 'a version not held').toBeNull();
    expect(createKeyChainLinkDown(circleId, tempCircleId, 2, 2), 'never up or sideways').toBeNull();
    expect(createKeyChainLinkDown(circleId, tempCircleId, 5, 0)).toBeNull();
    expect(createKeyChainLinkDown(circleId, circleId, 5, 2), 'only from a new key under its temp id').toBeNull();
    const opened = openKeyChainLink(rawOf(tempCircleId, 5), link);
    expect(opened && hex(opened)).toBe(hex(keys[1]));
  });
});
