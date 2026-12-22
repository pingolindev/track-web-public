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
import {
  aadV2Context, locationAadV3, deriveUserPseudonymFromKey, initCrypto, decryptWithPlaceKeyV2,
  generateAvatarKey, sealAvatar, openAvatar, wrapAvatarKeyForCircle, unwrapAvatarKeyForCircle,
  wrapAvatarKeyForSelf, unwrapAvatarKeyForSelf, wrapPlaceKey, unwrapPlaceKey,
  addVerifiedCircleKey, storeSelfKey, noteCircleKeyVersion, configureRecordGate, clearAllKeys,
  hasCircleKeyInUse, getActiveKeyVersion, __deletePersonalKeyForTests, SELF_CIRCLE_ID,
  type AvatarKeyWrap, type AvatarSealed, type RecordGate,
} from './crypto';

// Cross-language AAD v2 parity guard. These vectors are locked on the Rust side in
// mobile-sdk crypto.rs (place/circle_field/location/msg_key_wrap
// *_aad_v2_cross_language_vector). If a JS refactor or a @noble/hashes bump breaks
// byte-parity, a v2 ciphertext written by track-web becomes undecryptable on
// track-android/ios (and vice versa), which is silent data loss. This fails first.
const hex = (u8: Uint8Array) => Buffer.from(u8).toString('hex');

describe('AAD v2 cross-language parity (Rust SDK vectors)', () => {
  it('place', () =>
    expect(hex(aadV2Context('pingolin.aad.v2.place', '', 0, '', 'name')))
      .toBe('dce3922c84d3d8c5b115bab227fe56d391919c00ff693bada9f3812c8c7b5133'));
  it('circle_field', () =>
    expect(hex(aadV2Context('pingolin.aad.v2.circle_field', '11111111-1111-1111-1111-111111111111', 0, '', 'name')))
      .toBe('d0deb693043120a8aaf335445338546cd5f9c2e7330fae2881e42bffc020fb04'));
  // Circle name is field-only (empty circleId): see circleFieldAadV2For and
  // the Rust circle_name_aad_v2_is_field_only_and_vectored test. A mismatch
  // here means circle names created on web are undecryptable on mobile (and
  // vice versa).
  it('circle_name (field-only)', () =>
    expect(hex(aadV2Context('pingolin.aad.v2.circle_field', '', 0, '', 'name')))
      .toBe('7e7b1066902e1ae6cbcbbe83faaf2e421119d5195af7f86b053bacc112fd2bf0'));
  it('location', () =>
    expect(hex(aadV2Context('pingolin.aad.v2.location', '', 0, '', '')))
      .toBe('4924f6d7049bfe7e0b80767e0b68c45a3b54ee0d33612d720c485aede8b17ac6'));
  it('msg_key_wrap', () =>
    expect(hex(aadV2Context('pingolin.aad.v2.msg_key_wrap', '11111111-1111-1111-1111-111111111111', 0, '', '')))
      .toBe('ef0100b3f0ede73eb6bdc418663db2f49bbd95e1d121b18976565c979fb4bf97'));
});

// Sender-binding: location AAD v3 = aad_v2_context("pingolin.aad.v3.location",
// user_pseudonym, 0, "", ""). Locked on the Rust side in mobile-sdk crypto.rs
// location_aad_v3_cross_language_vector (user pseudonym "testpseudo123"). If this
// hex drifts, a v3 location sealed on one client is undecryptable on another
// (silent data loss) and track-web's v3 reader would never verify a genuine
// sender's attribution. This fails first.
describe('AAD v3 sender-binding cross-language parity (Rust SDK vector)', () => {
  it('location (user pseudonym "testpseudo123")', () =>
    expect(hex(locationAadV3('testpseudo123')))
      .toBe('712a74a6dd5e773df27e1408c00190b8ea0e7fd4dbe4b61dbce768ff856c631e'));
});

// Sender-binding: derive_user_pseudonym cross-language parity. track-web is
// the only reimplementation of the pseudonym derivation (android/iOS call the
// SDK's Rust directly and inherit its parity), so this test is what pins
// Rust<->TS. Construction = blake3 derive_key(context=
// "pingolin.privacy.pseudonym.user.v2", raw_32B_circle_key || utf8(user_id)),
// lowercase-hex of the first 16 output bytes. Vector locked on the SDK side:
// circle_key = 32x0x42, user_id = "test-user-1234". A mismatch means a phase-2
// v3 sender's pseudonym won't match what track-web derives on read -> every v3
// row silently dropped. This fails first.
describe('derive_user_pseudonym cross-language parity (Rust SDK vector)', () => {
  beforeAll(async () => { await initCrypto(); }); // derivation hex-encodes via libsodium
  it('circle_key=32x0x42, user_id="test-user-1234"', () => {
    const circleKey = new Uint8Array(32).fill(0x42);
    expect(deriveUserPseudonymFromKey(circleKey, 'test-user-1234'))
      .toBe('a002b1055a4553f81f7232e1202f0083');
  });
});

// Semantic interop: the parity tests above prove the AAD *input* matches; this
// proves the full place-field v2 encrypt path (place-key AEAD + hex
// EncryptedData framing) is byte-compatible, so a v2 place field actually
// decrypts across platforms. track-web writes v2, so this guards against
// track-web-written place fields being undecryptable on track-android/ios.
//
// Vector locked in mobile-sdk crypto.rs place_field_v2_cross_language_ciphertext_vector:
// place_key = 32×0x2a, nonce = 24×0x07, field_tag = "name".
describe('place-field v2 SEMANTIC interop (mobile-sdk ↔ track-web)', () => {
  beforeAll(async () => { await initCrypto(); });

  const KEY_HEX = '2a'.repeat(32);
  const NONCE_HEX = '07'.repeat(24);
  const CT_HEX = 'b3853bc39279c15188a15ac2ab53f1d45593731916554f1ac2661f61d67d41b0a139c85506e2891d44';

  it('decrypts a Rust-written v2 place ciphertext under the correct field_tag', () => {
    expect(decryptWithPlaceKeyV2(KEY_HEX, { nonce: NONCE_HEX, ciphertext: CT_HEX }, 'name'))
      .toBe('pingolin place-v2 interop');
  });

  it('rejects a relocated ciphertext (wrong field_tag)', () => {
    expect(() => decryptWithPlaceKeyV2(KEY_HEX, { nonce: NONCE_HEX, ciphertext: CT_HEX }, 'other'))
      .toThrow();
  });
});

// Profile pictures. Locked on the Rust side in mobile-sdk crypto.rs
// (avatar_aad_cross_language_vector, avatar_ciphertext_cross_language_vector):
// avatar key 32x0x2a, circle key 32x0x42 at v3, personal key 32x0x51, nonce
// 24x0x07, and the bytes 0 to 31 as the picture. A mismatch here = a picture or
// its key written by one client never opens on another.
describe('avatar vectors (mobile-sdk ↔ track-web)', () => {
  const OWNER = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
  const CIRCLE = 'c1d2e3f4-0516-4273-8495-a6b7c8d9eaf0';
  const AVATAR = 'e9f8d7c6-b5a4-4938-a271-605f4e3d2c1b';
  const OTHER_OWNER = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5e';
  const OTHER_CIRCLE = 'c1d2e3f4-0516-4273-8495-a6b7c8d9eaf1';
  const OTHER_AVATAR = 'e9f8d7c6-b5a4-4938-a271-605f4e3d2c1c';

  const AVATAR_KEY = '2a'.repeat(32);
  const IMAGE = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
  const NONCE = new Uint8Array(24).fill(0x07);

  const IMAGE_AAD = 'd06cafab79070a7de031f617d23a23c3527863f28d4f6b31fa0110051f655e2f';
  const CIRCLE_WRAP_AAD = '63ebc577d9ba7fa78785e76f8aae9f6d391879206b22b9ffe4ea4acbf6bdc319';
  const CIRCLE_WRAP_AAD_V010203 = '1f70fa83e2ba3506eb9058d4824247ffe93e99195544e579de1b0e82302d7527';
  const OWNER_WRAP_AAD = '583077e07463933d1f1cf004956cc6346ef4e44d3df5d0bbc5919a604bc30ec7';
  const SEALED_IMAGE = 'c3ed57a7f910ae38a0d83ca8c43bd2ad77a2086476252b62aa86db62baab52649bf2c64ba3de9fede3faceb27873a083';
  const CIRCLE_WRAP = 'dd26af42496bb489638ed7616fe72a06b2f1550c40474dfd5c9d011ac931953e4d143f8fb11063e69571588897420e16';
  const OWNER_WRAP = 'a1444fcf07b36181ebad088f3a99aeebddb0cb62678ba988085d643f8d5f6512c0bc5d7fd681e522ee7f1247cdf3f53d';

  let sodium: typeof import('libsodium-wrappers-sumo').default;
  const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'hex'));
  /** The picture, a new copy each time: what a function did to one shows in no other. */
  const image = () => bytes(IMAGE);
  const filled = (byte: number) => new Uint8Array(32).fill(byte);
  const flipped = (b: Uint8Array, at: number) => b.map((x, i) => (i === at ? x ^ 1 : x));
  /** The AEAD alone, with the AAD given: no function of the app's. */
  const openRaw = (key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad: string) =>
    hex(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, bytes(aad), nonce, key));
  const sealRaw = (key: Uint8Array, plain: Uint8Array, aad: Uint8Array) => {
    const nonce = sodium.randombytes_buf(24);
    return { nonce, wrapped: sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plain, aad, null, nonce, key) };
  };
  const openPicture = (sealed: AvatarSealed, over: { key?: string; owner?: string; avatar?: string } = {}) =>
    openAvatar(over.key ?? AVATAR_KEY, over.owner ?? OWNER, over.avatar ?? AVATAR, sealed.nonce, sealed.ciphertext);
  const unwrapFor = (w: { nonce: Uint8Array; wrapped: Uint8Array }, over: { circle?: string; version?: number; owner?: string; avatar?: string } = {}) =>
    unwrapAvatarKeyForCircle(over.circle ?? CIRCLE, over.version ?? 3, over.owner ?? OWNER, over.avatar ?? AVATAR, w.nonce, w.wrapped);
  const unwrapOwn = (w: { nonce: Uint8Array; wrapped: Uint8Array }, over: { owner?: string; avatar?: string } = {}) =>
    unwrapAvatarKeyForSelf(over.owner ?? OWNER, over.avatar ?? AVATAR, w.nonce, w.wrapped);
  const wrapFor = (circle = CIRCLE) => wrapAvatarKeyForCircle(circle, AVATAR_KEY, OWNER, AVATAR);
  const wrapOwn = () => wrapAvatarKeyForSelf(AVATAR_KEY, OWNER, AVATAR);

  /** Where a refusal is the tag's: libsodium's own error. */
  const TAG = /ciphertext cannot be decrypted|wrong secret key/i;
  const NO_KEY = /^No key /;
  const NOT_A_UUID = /not a UUID/;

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
    sodium = (await import('libsodium-wrappers-sumo')).default;
    await sodium.ready;
  });

  beforeEach(() => {
    clearAllKeys();
    expect(addVerifiedCircleKey(CIRCLE, 3, filled(0x42))).toBe(true);
    storeSelfKey(filled(0x51));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    configureRecordGate(null);
  });

  it('AADs: the picture, the circle\'s wrap and the owner\'s wrap', () => {
    expect(hex(aadV2Context('pingolin.aad.v2.avatar_image', OWNER, 0, AVATAR, ''))).toBe(IMAGE_AAD);
    expect(hex(aadV2Context('pingolin.aad.v2.avatar_wrap_circle', CIRCLE, 3, OWNER, AVATAR))).toBe(CIRCLE_WRAP_AAD);
    expect(hex(aadV2Context('pingolin.aad.v2.avatar_wrap_circle', CIRCLE, 0x010203, OWNER, AVATAR))).toBe(CIRCLE_WRAP_AAD_V010203);
    expect(hex(aadV2Context('pingolin.aad.v2.avatar_wrap_owner', OWNER, 0, OWNER, AVATAR))).toBe(OWNER_WRAP_AAD);
  });

  it('reads the SDK\'s ciphertexts', () => {
    expect(hex(openPicture({ nonce: NONCE, ciphertext: bytes(SEALED_IMAGE) }))).toBe(IMAGE);
    expect(unwrapFor({ nonce: NONCE, wrapped: bytes(CIRCLE_WRAP) })).toBe(AVATAR_KEY);
    expect(unwrapOwn({ nonce: NONCE, wrapped: bytes(OWNER_WRAP) })).toBe(AVATAR_KEY);
  });

  it('writes the SDK\'s ciphertexts, byte for byte, with the vectors\' nonce', () => {
    vi.spyOn(sodium, 'randombytes_buf').mockImplementation(((n: number) => new Uint8Array(n).fill(0x07)) as typeof sodium.randombytes_buf);
    const sealed = sealAvatar(AVATAR_KEY, OWNER, AVATAR, image());
    expect([hex(sealed.nonce), hex(sealed.ciphertext)]).toEqual([hex(NONCE), SEALED_IMAGE]);
    const shared = wrapFor();
    expect([shared.keyVersion, hex(shared.nonce), hex(shared.wrapped)]).toEqual([3, hex(NONCE), CIRCLE_WRAP]);
    const own = wrapOwn();
    expect([own.keyVersion, hex(own.nonce), hex(own.wrapped)]).toEqual([0, hex(NONCE), OWNER_WRAP]);
  });

  it('draws a new key and a new 24-byte nonce every time, and wraps the avatar key under the held one', () => {
    const keys = new Set(Array.from({ length: 64 }, () => generateAvatarKey()));
    expect(keys.size).toBe(64);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{64}$/);
    const nonces = new Set(Array.from({ length: 64 }, () => [sealAvatar(AVATAR_KEY, OWNER, AVATAR, image()).nonce, wrapFor().nonce, wrapOwn().nonce]).flat().map(hex));
    expect(nonces.size).toBe(192);
    for (const nonce of nonces) expect(nonce).toHaveLength(48);
    const shared = wrapFor();
    expect(shared.wrapped).toHaveLength(48);
    expect(openRaw(filled(0x42), shared.nonce, shared.wrapped, CIRCLE_WRAP_AAD)).toBe(AVATAR_KEY);
    const own = wrapOwn();
    expect(openRaw(filled(0x51), own.nonce, own.wrapped, OWNER_WRAP_AAD)).toBe(AVATAR_KEY);
  });

  it('a picture opens only as its owner\'s, under its own id', () => {
    const sealed = sealAvatar(AVATAR_KEY, OWNER, AVATAR, image());
    expect(hex(openPicture(sealed))).toBe(IMAGE);
    expect(() => openPicture(sealed, { owner: OTHER_OWNER })).toThrow(TAG);
    expect(() => openPicture(sealed, { avatar: OTHER_AVATAR })).toThrow(TAG);
    expect(() => openPicture(sealed, { owner: AVATAR, avatar: OWNER })).toThrow(TAG);
    expect(() => openPicture(sealed, { key: generateAvatarKey() })).toThrow(TAG);
    for (let at = 0; at < sealed.ciphertext.length; at++) {
      expect(() => openPicture({ ...sealed, ciphertext: flipped(sealed.ciphertext, at) }), `ciphertext byte ${at}`).toThrow(TAG);
    }
    for (let at = 0; at < 24; at++) {
      expect(() => openPicture({ ...sealed, nonce: flipped(sealed.nonce, at) }), `nonce byte ${at}`).toThrow(TAG);
    }
    expect(() => openPicture({ ...sealed, ciphertext: sealed.ciphertext.slice(0, -1) })).toThrow(TAG);
    expect(() => openPicture({ ...sealed, ciphertext: new Uint8Array([...sealed.ciphertext, 0]) })).toThrow(TAG);
  });

  it('a circle\'s wrap opens only for its circle, version, owner and picture', () => {
    // The same key bytes in two circles and at two versions: what is refused is
    // refused by what the wrap is bound to, not by another key.
    const shared = wrapFor();
    addVerifiedCircleKey(CIRCLE, 4, filled(0x42));
    addVerifiedCircleKey(OTHER_CIRCLE, 3, filled(0x42));
    expect(unwrapFor(shared)).toBe(AVATAR_KEY);
    expect(() => unwrapFor(shared, { circle: OTHER_CIRCLE })).toThrow(TAG);
    expect(() => unwrapFor(shared, { version: 4 })).toThrow(TAG);
    expect(() => unwrapFor(shared, { owner: OTHER_OWNER })).toThrow(TAG);
    expect(() => unwrapFor(shared, { avatar: OTHER_AVATAR })).toThrow(TAG);
    expect(() => unwrapFor(shared, { owner: AVATAR, avatar: OWNER })).toThrow(TAG);
    for (let at = 0; at < 48; at++) expect(() => unwrapFor({ ...shared, wrapped: flipped(shared.wrapped, at) }), `wrapped byte ${at}`).toThrow(TAG);
    for (let at = 0; at < 24; at++) expect(() => unwrapFor({ ...shared, nonce: flipped(shared.nonce, at) }), `nonce byte ${at}`).toThrow(TAG);
  });

  it('a circle\'s wrap opens with the key held at exactly its version', () => {
    const v3 = wrapFor();
    addVerifiedCircleKey(CIRCLE, 4, filled(0x43));
    const v4 = wrapFor();
    expect([v3.keyVersion, v4.keyVersion], 'each under the key in use then').toEqual([3, 4]);
    expect(unwrapFor(v3, { version: 3 }), 'after the rotation, at its own version').toBe(AVATAR_KEY);
    expect(unwrapFor(v4, { version: 4 })).toBe(AVATAR_KEY);
    expect(() => unwrapFor(v3, { version: 4 })).toThrow(TAG);
    expect(() => unwrapFor(v4, { version: 3 })).toThrow(TAG);
    for (const version of [2, 5, 0, -1, 3.5, NaN]) expect(() => unwrapFor(v3, { version }), `v${version}`).toThrow(NO_KEY);
    expect(() => unwrapFor(v3, { circle: OTHER_CIRCLE }), 'no key of that circle').toThrow(NO_KEY);
  });

  it('a circle\'s wrap is made under the key in use or not at all', () => {
    expect(() => wrapFor(OTHER_CIRCLE), 'no key held').toThrow(NO_KEY);
    // Behind: the circle has moved to a version this browser doesn't hold.
    const v3 = wrapFor();
    noteCircleKeyVersion(CIRCLE, 4);
    expect(hasCircleKeyInUse(CIRCLE)).toBe(false);
    expect(() => wrapFor(), 'behind the circle').toThrow(NO_KEY);
    expect(unwrapFor(v3), 'what is held still reads').toBe(AVATAR_KEY);
    addVerifiedCircleKey(CIRCLE, 4, filled(0x43));
    expect(wrapFor().keyVersion).toBe(4);
    // A circle with records: the version they accepted, never a newer one merely held; nothing while they say nothing.
    let sealing: ReturnType<RecordGate['sealing']> = { kind: 'recorded', version: 3 };
    configureRecordGate({
      sealing: () => sealing, contradicts: () => false, keyArrived: () => {}, linkRule: () => ({ rule: 'legacy' }),
      forget: () => {}, keptReadable: () => true, clear: () => {},
    });
    expect([getActiveKeyVersion(CIRCLE), wrapFor().keyVersion]).toEqual([3, 3]);
    for (const none of [{ kind: 'recorded' as const, version: null }, { kind: 'unknown' as const }]) {
      sealing = none;
      configureRecordGate({
        sealing: () => sealing, contradicts: () => false, keyArrived: () => {}, linkRule: () => ({ rule: 'legacy' }),
        forget: () => {}, keptReadable: () => true, clear: () => {},
      });
      expect(() => wrapFor(), JSON.stringify(none)).toThrow(NO_KEY);
      expect(unwrapFor(v3)).toBe(AVATAR_KEY);
    }
  });

  it('the owner\'s wrap, a circle\'s wrap, a picture and a place key\'s wrap never open as one another', () => {
    // One key everywhere, so only the domains tell them apart.
    clearAllKeys();
    addVerifiedCircleKey(CIRCLE, 3, filled(0x2a));
    storeSelfKey(filled(0x2a));
    const shared = wrapFor();
    const own = wrapOwn();
    const picture = sealAvatar(AVATAR_KEY, OWNER, AVATAR, image());
    expect(picture.ciphertext.length, 'the same shape').toBe(shared.wrapped.length);
    expect(() => unwrapFor(own)).toThrow(TAG);
    expect(() => unwrapOwn(shared)).toThrow(TAG);
    expect(() => openPicture({ nonce: shared.nonce, ciphertext: shared.wrapped })).toThrow(TAG);
    expect(() => openPicture({ nonce: own.nonce, ciphertext: own.wrapped })).toThrow(TAG);
    expect(() => unwrapFor({ nonce: picture.nonce, wrapped: picture.ciphertext })).toThrow(TAG);
    expect(() => unwrapOwn({ nonce: picture.nonce, wrapped: picture.ciphertext })).toThrow(TAG);
    const place = wrapPlaceKey(CIRCLE, AVATAR_KEY);
    expect(() => unwrapFor({ nonce: bytes(place.wrappedKeyNonce), wrapped: bytes(place.wrappedKey) })).toThrow(TAG);
    expect(() => unwrapPlaceKey(CIRCLE, hex(shared.wrapped), hex(shared.nonce))).toThrow(/decryption failed/);
    expect(unwrapFor(shared)).toBe(AVATAR_KEY);
    expect(unwrapOwn(own)).toBe(AVATAR_KEY);
    expect(hex(openPicture(picture))).toBe(IMAGE);
  });

  it('the owner\'s wrap is bound to its owner and its picture', () => {
    const own = wrapOwn();
    expect(unwrapOwn(own)).toBe(AVATAR_KEY);
    expect(() => unwrapOwn(own, { owner: OTHER_OWNER })).toThrow(TAG);
    expect(() => unwrapOwn(own, { avatar: OTHER_AVATAR })).toThrow(TAG);
    expect(() => unwrapOwn(own, { owner: AVATAR, avatar: OWNER })).toThrow(TAG);
    for (let at = 0; at < 48; at++) expect(() => unwrapOwn({ ...own, wrapped: flipped(own.wrapped, at) }), `wrapped byte ${at}`).toThrow(TAG);
    for (let at = 0; at < 24; at++) expect(() => unwrapOwn({ ...own, nonce: flipped(own.nonce, at) }), `nonce byte ${at}`).toThrow(TAG);
  });

  it('the owner\'s wrap uses the personal key in use and no other, and opens with any held', () => {
    const ownAad = aadV2Context('pingolin.aad.v2.avatar_wrap_owner', OWNER, 0, OWNER, AVATAR);
    const first = wrapOwn();
    // A circle's key never stands in for the personal one.
    expect(() => unwrapOwn(sealRaw(filled(0x42), filled(0x2a), ownAad))).toThrow(TAG);
    // Replaced: the old key is read with, the new one wraps.
    storeSelfKey(filled(0x52));
    const second = wrapOwn();
    expect(openRaw(filled(0x52), second.nonce, second.wrapped, OWNER_WRAP_AAD)).toBe(AVATAR_KEY);
    expect(unwrapOwn(first), 'under the retired key').toBe(AVATAR_KEY);
    expect(unwrapOwn(second)).toBe(AVATAR_KEY);
    expect(() => unwrapOwn(sealRaw(filled(0x53), filled(0x2a), ownAad)), 'a personal key not held').toThrow(TAG);
    // None held: nothing wraps or opens, whatever circle keys are held.
    __deletePersonalKeyForTests();
    expect(hasCircleKeyInUse(CIRCLE)).toBe(true);
    expect(hasCircleKeyInUse(SELF_CIRCLE_ID)).toBe(false);
    expect(() => wrapOwn()).toThrow(/^No personal key in use/);
    expect(() => unwrapOwn(first)).toThrow(/^No personal key held/);
  });

  it('ids are bound in their canonical spelling, and a non-UUID is refused', () => {
    const spellings = [(id: string) => id.toUpperCase(), (id: string) => id.replace(/-/g, '')];
    for (const spell of spellings) {
      const [circle, owner, avatar] = [CIRCLE, OWNER, AVATAR].map(spell);
      // Sealed under another spelling, opened under the one; and the other way round.
      expect(hex(openPicture(sealAvatar(AVATAR_KEY, owner, avatar, image())))).toBe(IMAGE);
      expect(hex(openPicture(sealAvatar(AVATAR_KEY, OWNER, AVATAR, image()), { owner, avatar }))).toBe(IMAGE);
      expect(unwrapFor(wrapAvatarKeyForCircle(circle, AVATAR_KEY, owner, avatar))).toBe(AVATAR_KEY);
      expect(unwrapFor(wrapFor(), { circle, owner, avatar })).toBe(AVATAR_KEY);
      expect(unwrapOwn(wrapAvatarKeyForSelf(AVATAR_KEY, owner, avatar))).toBe(AVATAR_KEY);
      expect(unwrapOwn(wrapOwn(), { owner, avatar })).toBe(AVATAR_KEY);
    }
    const sealed = sealAvatar(AVATAR_KEY, OWNER, AVATAR, image());
    const [shared, own]: AvatarKeyWrap[] = [wrapFor(), wrapOwn()];
    for (const bad of ['', 'not-a-uuid', 'temp_0011223344556677', ` ${OWNER}`]) {
      for (const [owner, avatar] of [[bad, AVATAR], [OWNER, bad]]) {
        expect(() => sealAvatar(AVATAR_KEY, owner, avatar, image()), bad).toThrow(NOT_A_UUID);
        expect(() => openPicture(sealed, { owner, avatar }), bad).toThrow(NOT_A_UUID);
        expect(() => wrapAvatarKeyForCircle(CIRCLE, AVATAR_KEY, owner, avatar), bad).toThrow(NOT_A_UUID);
        expect(() => unwrapFor(shared, { owner, avatar }), bad).toThrow(NOT_A_UUID);
        expect(() => wrapAvatarKeyForSelf(AVATAR_KEY, owner, avatar), bad).toThrow(NOT_A_UUID);
        expect(() => unwrapOwn(own, { owner, avatar }), bad).toThrow(NOT_A_UUID);
      }
      expect(() => wrapFor(bad), bad).toThrow(NOT_A_UUID);
      expect(() => unwrapFor(shared, { circle: bad }), bad).toThrow(NOT_A_UUID);
    }
  });

  it('a wrong length is an error everywhere', () => {
    const sealed = sealAvatar(AVATAR_KEY, OWNER, AVATAR, image());
    const [shared, own] = [wrapFor(), wrapOwn()];
    for (const bad of ['', AVATAR_KEY.slice(0, 62), AVATAR_KEY.slice(0, 63), `${AVATAR_KEY}0`, `${AVATAR_KEY}00`, `${AVATAR_KEY}\n`, 'zz'.repeat(32), 'é'.repeat(32)]) {
      const KEY = /64 hex characters/;
      expect(() => sealAvatar(bad, OWNER, AVATAR, image()), bad).toThrow(KEY);
      expect(() => openPicture(sealed, { key: bad }), bad).toThrow(KEY);
      expect(() => wrapAvatarKeyForCircle(CIRCLE, bad, OWNER, AVATAR), bad).toThrow(KEY);
      expect(() => wrapAvatarKeyForSelf(bad, OWNER, AVATAR), bad).toThrow(KEY);
    }
    for (const length of [0, 12, 23, 25, 48]) {
      const nonce = new Uint8Array(length).fill(7);
      expect(() => openPicture({ ...sealed, nonce }), `${length}`).toThrow(/24 bytes/);
      expect(() => unwrapFor({ ...shared, nonce }), `${length}`).toThrow(/24 bytes/);
      expect(() => unwrapOwn({ ...own, nonce }), `${length}`).toThrow(/24 bytes/);
    }
    for (const length of [0, 16, 32, 47, 49, 64]) {
      const wrapped = new Uint8Array(length).fill(7);
      expect(() => unwrapFor({ ...shared, wrapped }), `${length}`).toThrow(/48 bytes/);
      expect(() => unwrapOwn({ ...own, wrapped }), `${length}`).toThrow(/48 bytes/);
    }
    // A genuine wrap of another length is no avatar key.
    for (const length of [31, 33]) {
      const other = new Uint8Array(length).fill(0x2a);
      expect(() => unwrapFor(sealRaw(filled(0x42), other, bytes(CIRCLE_WRAP_AAD))), `${length}`).toThrow(/48 bytes/);
      expect(() => unwrapOwn(sealRaw(filled(0x51), other, bytes(OWNER_WRAP_AAD))), `${length}`).toThrow(/48 bytes/);
    }
    // Pictures: 1 to 131056 bytes; a sealed one of another length is refused however genuine.
    for (const length of [0, 131057]) {
      const other = new Uint8Array(length).fill(1);
      expect(() => sealAvatar(AVATAR_KEY, OWNER, AVATAR, other), `${length}`).toThrow(/1 to 131056 bytes/);
      const genuine = sealRaw(filled(0x2a), other, bytes(IMAGE_AAD));
      expect(() => openPicture({ nonce: genuine.nonce, ciphertext: genuine.wrapped }), `${length}`).toThrow(/17 to 131072 bytes/);
    }
    for (const length of [0, 15, 16]) {
      expect(() => openPicture({ ...sealed, ciphertext: sealed.ciphertext.slice(0, length) }), `${length}`).toThrow(/17 to 131072 bytes/);
    }
    for (const length of [1, 131056]) {
      const big = sealAvatar(AVATAR_KEY, OWNER, AVATAR, new Uint8Array(length).fill(1));
      expect(big.ciphertext).toHaveLength(length + 16);
      expect(hex(openPicture(big)) === '01'.repeat(length), `${length}`).toBe(true);
    }
  });

  it('the keys held are never erased or changed by any of it', () => {
    // sealAvatarKey and openAvatarKey erase the avatar key's bytes, never the key they are given.
    const own = wrapOwn();
    const shared = wrapFor();
    for (let i = 0; i < 3; i++) {
      expect(unwrapOwn(wrapOwn())).toBe(AVATAR_KEY);
      expect(unwrapFor(wrapFor())).toBe(AVATAR_KEY);
    }
    expect(openRaw(filled(0x51), own.nonce, own.wrapped, OWNER_WRAP_AAD)).toBe(AVATAR_KEY);
    expect(unwrapOwn(own)).toBe(AVATAR_KEY);
    expect(unwrapFor(shared)).toBe(AVATAR_KEY);
    // A caller's picture and byte fields stay as they were.
    const picture = image();
    const sealed = sealAvatar(AVATAR_KEY, OWNER, AVATAR, picture);
    const before = [hex(sealed.nonce), hex(sealed.ciphertext), hex(shared.nonce), hex(shared.wrapped), hex(own.nonce), hex(own.wrapped)];
    for (const field of before) expect(field).not.toMatch(/^0*$/);
    openPicture(sealed);
    unwrapFor(shared);
    unwrapOwn(own);
    expect(hex(picture)).toBe(IMAGE);
    expect([hex(sealed.nonce), hex(sealed.ciphertext), hex(shared.nonce), hex(shared.wrapped), hex(own.nonce), hex(own.wrapped)]).toEqual(before);
  });
});
