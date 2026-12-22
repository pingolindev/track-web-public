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
import { readdirSync, statSync } from 'fs';
import { join } from 'path';

// The restore half of lib/restoreExport reaches the stores; the export's reader
// needs none of them.
vi.mock('../stores/places', () => ({ placesStore: {} }));
vi.mock('../stores/placeAlerts', () => ({ placeAlertsStore: {} }));
vi.mock('../stores/privacy', () => ({ privacyStore: {} }));
vi.mock('../stores/alerts', () => ({ alertsStore: {} }));
vi.mock('./apiClient', () => ({ apiGet: vi.fn(), apiPut: vi.fn(), apiPost: vi.fn(), isApiSuccess: () => false }));

import {
  __deletePersonalKeyForTests, __forgetPersonalSlotForTests,
  initCrypto, importPrivateKey, importSigningPrivateKey, loadPinnedKeysFromStorage,
  getMyPublicKeyHex, storeSelfKey, prepareCircleCreation, finalizeCircleCreation, wrapCircleKeyForMember,
  hasCircleKey, hasCircleKeyInUse, getActiveKeyVersion, newestHeldKeyVersion, getKeyVersionFloor, encryptData,
  setPreviousIdentities, SELF_CIRCLE_ID, DOMAIN_CIRCLE_MEMBER_WRAP,
  generateAvatarKey, sealAvatar, wrapAvatarKeyForSelf,
  type EncryptedData,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';
import { decryptExportData, UNAVAILABLE } from './exportDecrypt';
import { readCode } from './readCode.fixture';

/**
 * The export's circle rows carry this account's membership wraps with no signer
 * (export.rs CircleMembershipExport), so the keys they open are the server's
 * word. They read the export file and nothing else: after the file is read, no
 * key of the file's is held here, in use, remembered, sealed under or handed
 * on. Where this browser holds a version with other bytes, only the key held
 * here reads the file. Real libsodium, and the modal's own reader
 * (lib/exportDecrypt) on a hostile file.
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

const ME = '11111111-2222-4333-8444-000000000001';
let sodium: typeof import('libsodium-wrappers-sumo').default;
let mySecret: Uint8Array;
let personalKey: Uint8Array;
let circleCounter = 0;
const newCircleId = () => `bbbbbbbb-2222-4333-8444-${String(++circleCounter).padStart(12, '0')}`;

/** A wrap of `key` to a public key, as the server stores (and may make up) one. */
function wrapTo(key: Uint8Array, recipientPublic: Uint8Array): { encrypted_circle_key: EncryptedData; ephemeral_public_key: string } {
  const eph = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(eph.privateKey, recipientPublic);
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const nonce = sodium.randombytes_buf(24);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(key, null, null, nonce, wrapping);
  return { encrypted_circle_key: { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(ct) }, ephemeral_public_key: sodium.to_hex(eph.publicKey) };
}

/** A field sealed under `key` as a v1 row is (no AAD). */
function seal(key: Uint8Array, text: string): EncryptedData {
  const nonce = sodium.randombytes_buf(24);
  return { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(sodium.from_string(text), null, null, nonce, key)) };
}

function open(key: Uint8Array, sealed: EncryptedData): string | null {
  try {
    return sodium.to_string(sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, sodium.from_hex(sealed.ciphertext), null, sodium.from_hex(sealed.nonce), key));
  } catch {
    return null;
  }
}

/** A circle made here: its key held at v1, and known to the test. */
function circleHeldHere(): { id: string; key: Uint8Array } {
  const id = newCircleId();
  finalizeCircleCreation(prepareCircleCreation().tempCircleId, id, 1);
  const own = wrapCircleKeyForMember(id, getMyPublicKeyHex(), { domain: DOMAIN_CIRCLE_MEMBER_WRAP });
  const shared = sodium.crypto_scalarmult(mySecret, sodium.from_hex(own.ephemeralPublicKey));
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const key = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, sodium.from_hex(own.encryptedCircleKey.ciphertext), null, sodium.from_hex(own.encryptedCircleKey.nonce), wrapping);
  return { id, key };
}

/** The export's row for a circle: this account's wrap of `key`, at `version`, and the circle's name sealed under `key`. */
function circleRow(id: string, key: Uint8Array, version: number, name: string, to: Uint8Array = sodium.crypto_scalarmult_base(mySecret)) {
  return { circle_id: id, role: 'member', key_version: version, encrypted_name: seal(key, name), joined_day_bucket: 20000, ...wrapTo(key, to) };
}

const destination = (circleId: string, key: Uint8Array, name: string) => ({ id: crypto.randomUUID(), circle_id: circleId, encrypted_dest_name: seal(key, name) });

/** A circle-owned place (a legacy row: no per-place key), sealed under `key`. */
const place = (circleId: string, key: Uint8Array, name: string) => ({
  id: crypto.randomUUID(), circle_id: circleId, radius_meters: 100, created_day_bucket: 20000,
  encrypted_name: seal(key, name), encrypted_location: seal(key, JSON.stringify({ latitude: 51.5, longitude: -0.1 })),
});

/** Nothing of a circle's key is held, in use or remembered here, and nothing seals or hands it on. */
function expectNoKeyHere(circleId: string) {
  expect(hasCircleKey(circleId), 'no key held').toBe(false);
  expect(hasCircleKeyInUse(circleId), 'no key in use').toBe(false);
  expect(getActiveKeyVersion(circleId)).toBeNull();
  expect(getKeyVersionFloor(circleId), 'nothing remembered').toBe(0);
  expect(() => encryptData(circleId, 'sealed under the server\'s key')).toThrow(/Circle key not found/);
  expect(() => wrapCircleKeyForMember(circleId, getMyPublicKeyHex())).toThrow(/Circle key not found/);
}

beforeAll(async () => {
  installStorage();
  await initCrypto();
  sodium = (await import('libsodium-wrappers-sumo')).default;
  await sodium.ready;
  mySecret = sodium.randombytes_buf(32);
  importPrivateKey(sodium.to_base64(mySecret, sodium.base64_variants.ORIGINAL));
  importSigningPrivateKey(generateSigningKeypair().secretSeedBase64);
  loadPinnedKeysFromStorage(ME);
  personalKey = sodium.randombytes_buf(32);
});

beforeEach(() => {
  __deletePersonalKeyForTests();
  __forgetPersonalSlotForTests();
  storeSelfKey(new Uint8Array(personalKey));
  setPreviousIdentities([]);
});

describe('the export\'s keys read the file and nothing else', () => {
  it('a circle this browser holds nothing for: the file\'s own key reads its name, place and destination, and afterwards no key of it is here', () => {
    const X = newCircleId();
    const served = sodium.randombytes_buf(32);
    const out = decryptExportData({
      metadata: {}, circles: [circleRow(X, served, 1, 'Family')], places: [place(X, served, 'Gym')], destinations: [destination(X, served, 'School')],
    });
    expect(out.circles.map((c: any) => [c.circle_id, c.name])).toEqual([[X, 'Family']]);
    expect(out.places[0].name).toBe('Gym');
    expect(out.destinations[0].dest_name).toBe('School');
    expectNoKeyHere(X);
  });

  it('every row read only with the file\'s own key says so (`key_unverified`), for the restore to leave it', () => {
    const X = newCircleId();
    const served = sodium.randombytes_buf(32);
    const out = decryptExportData({
      metadata: {}, circles: [circleRow(X, served, 1, 'Family')], places: [place(X, served, 'Gym')], destinations: [destination(X, served, 'School')],
    });
    expect([out.circles[0].key_unverified, out.places[0].key_unverified, out.destinations[0].key_unverified]).toEqual([true, true, true]);
  });

  it('a version held here with other bytes: only the key held here reads the file; the file\'s is never used, and the key in use stays', () => {
    const { id: Y, key: held } = circleHeldHere();
    const served = sodium.randombytes_buf(32);
    const out = decryptExportData({
      metadata: {},
      circles: [{ ...circleRow(Y, served, 1, 'forged'), encrypted_name: seal(held, 'Hikers') }],
      destinations: [destination(Y, held, 'Trailhead'), destination(Y, served, 'Somewhere forged')],
    });
    expect(out.circles[0].name).toBe('Hikers');
    expect(out.circles[0].key_unverified, 'read with the key held here').toBeUndefined();
    expect(out.destinations.map((d: any) => d.dest_name)).toEqual(['Trailhead', UNAVAILABLE]);
    expect(out.destinations.map((d: any) => d.key_unverified)).toEqual([undefined, undefined]);
    expect(getActiveKeyVersion(Y)).toBe(1);
    expect(open(held, encryptData(Y, 'next')), 'the key in use is still the one held here').toBe('next');
  });

  it('a version not held here (v2 over the v1 held): the file\'s v2 key reads v2 data, and nothing moves to v2 here', () => {
    const { id: Z, key: v1 } = circleHeldHere();
    const v2 = sodium.randombytes_buf(32);
    const out = decryptExportData({ metadata: {}, circles: [circleRow(Z, v2, 2, 'Renamed')], destinations: [destination(Z, v1, 'Old'), destination(Z, v2, 'New')] });
    expect(out.circles[0].name).toBe('Renamed');
    expect(out.destinations.map((d: any) => d.dest_name)).toEqual(['Old', 'New']);
    expect(out.destinations.map((d: any) => d.key_unverified), 'v1 read with the key held here, v2 only with the file\'s').toEqual([undefined, true]);
    expect(getActiveKeyVersion(Z)).toBe(1);
    expect(newestHeldKeyVersion(Z)).toBe(1);
    expect(getKeyVersionFloor(Z)).toBe(1);
    expect(open(v1, encryptData(Z, 'next'))).toBe('next');
  });

  it('personal data reads through the personal key held here; a nil "circle" row\'s key reads nothing', () => {
    const nilKey = sodium.randombytes_buf(32);
    const out = decryptExportData({
      metadata: {},
      devices: [{ id: 'd1', encrypted_name: seal(personalKey, 'Laptop'), device_type: 'web', day_bucket: 20000 }],
      circles: [circleRow(SELF_CIRCLE_ID, nilKey, 1, 'nil')],
      destinations: [destination(SELF_CIRCLE_ID, nilKey, 'forged')],
    });
    expect(out.devices[0].name).toBe('Laptop');
    expect(out.devices[0].key_unverified).toBeUndefined();
    expect(out.circles).toEqual([]);
    expect(out.destinations[0].dest_name).toBe(UNAVAILABLE);
    expect(getActiveKeyVersion(SELF_CIRCLE_ID)).toBe(1);
    expect(open(personalKey, encryptData(SELF_CIRCLE_ID, 'still mine'))).toBe('still mine');
  });

  it('a row naming the circle in another spelling reads with the file\'s key all the same', () => {
    const X = newCircleId();
    const served = sodium.randombytes_buf(32);
    const out = decryptExportData({ metadata: {}, circles: [circleRow(X.toUpperCase(), served, 1, 'Family')], destinations: [destination(X.toUpperCase().replace(/-/g, ''), served, 'School')] });
    expect(out.circles[0].name).toBe('Family');
    expect(out.destinations[0].dest_name).toBe('School');
    expectNoKeyHere(X);
  });

  it('a wrap to an identity from before a password reset opens with that restored identity, for the file only', () => {
    const oldSecret = sodium.randombytes_buf(32);
    setPreviousIdentities([{ privateKey: oldSecret }]);
    const X = newCircleId();
    const served = sodium.randombytes_buf(32);
    const out = decryptExportData({ metadata: {}, circles: [circleRow(X, served, 1, 'Before', sodium.crypto_scalarmult_base(oldSecret))] });
    expect(out.circles[0].name).toBe('Before');
    expectNoKeyHere(X);
  });
});

/**
 * "Blocked people" (format 1.9): requested, paged, and then it has to reach
 * the file. Sections that are not named where the file is put together are
 * dropped there without a word, which would leave them out of every export.
 */
describe('a circle whose name Pingolin hid (export format 1.13)', () => {
  it('has no name, and the mark says why: the file carries none for it', () => {
    const X = newCircleId();
    const served = sodium.randombytes_buf(32);
    const hidden = { ...circleRow(X, served, 1, 'Family'), encrypted_name: { nonce: '', ciphertext: '' }, name_withheld: true };
    const out = decryptExportData({ metadata: { format_version: '1.13' }, circles: [hidden], places: [place(X, served, 'Gym')] });
    expect([out.circles[0].name, out.circles[0].name_withheld]).toEqual([null, true]);
    expect(out.places[0].name, 'the rest of the circle reads as before').toBe('Gym');
  });
});

describe('the blocked people section reaches the file', () => {
  it('is carried across as the server served it', () => {
    const list = [
      { id: 'b2', blocked_email: 'sam@example.test', created_at_ms: 1759824000123 },
      { id: 'b1', blocked_email: 'old.address@example.test', created_at_ms: 1759000000000 },
    ];
    const out = decryptExportData({ metadata: { format_version: '1.9' }, blocked_people: list });
    expect(out.blocked_people).toEqual(list);
  });

  it('an empty list is carried as an empty list, and an export from before the section has none', () => {
    expect(decryptExportData({ metadata: {}, blocked_people: [] }).blocked_people).toEqual([]);
    expect('blocked_people' in decryptExportData({ metadata: {} })).toBe(false);
  });
});

/**
 * The account's own photo (format 1.10): in the readable file it is the picture
 * itself, or the placeholder the file's other sections use. The server serves
 * it sealed, and neither the ciphertext nor the wrapped key goes into the file.
 */
describe('the photo in the readable file', () => {
  const AVATAR = 'e9f8d7c6-b5a4-4938-a271-605f4e3d2c1b';
  const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
  const picture = new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 2, 0, 2, 0, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 0xff, 0xd9,
  ]);
  /** The section as the server serves it (export.rs AvatarExport). */
  const section = (owner = ME, image = picture) => {
    const key = generateAvatarKey();
    const sealed = sealAvatar(key, owner, AVATAR, image);
    const wrap = wrapAvatarKeyForSelf(key, owner, AVATAR);
    return {
      avatar_id: AVATAR, ciphertext: b64(sealed.ciphertext), nonce: b64(sealed.nonce),
      owner_wrapped_key: b64(wrap.wrapped), owner_wrap_nonce: b64(wrap.nonce), updated_at: '2026-11-24T10:00:00Z',
    };
  };

  it('is the picture, as a JPEG data URL, with when it was set; nothing sealed goes with it', () => {
    const avatar = section();
    const out = decryptExportData({ metadata: { format_version: '1.10' }, avatar }, ME.toUpperCase());
    expect(out.avatar).toEqual({ avatar_id: AVATAR, updated_at: '2026-11-24T10:00:00Z', photo: `data:image/jpeg;base64,${b64(picture)}` });
    const file = JSON.stringify(out);
    for (const field of ['ciphertext', 'nonce', 'owner_wrapped_key', 'owner_wrap_nonce'] as const) {
      expect(file, field).not.toContain(avatar[field]);
      expect(file, field).not.toContain(`"${field}"`);
    }
  });

  it('opens under a personal key from before, held here to read with', () => {
    const avatar = section();
    storeSelfKey(sodium.randombytes_buf(32));
    expect(decryptExportData({ metadata: {}, avatar }, ME).avatar.photo).toMatch(/^data:image\/jpeg;base64,/);
  });

  it('what doesn\'t open says so, and stays out of the file: another key, another account, no account, a changed byte, no picture', () => {
    const changed = section();
    const unreadable: Array<[string, any, string | null | undefined]> = [
      ['sealed for another account', section('22222222-2222-4222-8222-222222222222'), ME],
      ['read as another account', section(), '22222222-2222-4222-8222-222222222222'],
      ['no account', section(), undefined],
      ['not a UUID', section(), 'me'],
      ['a changed byte', { ...changed, ciphertext: b64(new Uint8Array(Buffer.from(changed.ciphertext, 'base64')).map((x, i) => (i === 3 ? x ^ 1 : x))) }, ME],
      ['not base64', { ...section(), ciphertext: '***' }, ME],
      ['no picture', section(ME, new Uint8Array(Buffer.from('<svg/>'))), ME],
      ['nothing but an id', { avatar_id: AVATAR, updated_at: 'x' }, ME],
    ];
    for (const [what, avatar, account] of unreadable) {
      const out = decryptExportData({ metadata: {}, avatar }, account);
      expect(out.avatar, what).toEqual({ avatar_id: AVATAR, updated_at: avatar.updated_at, photo: UNAVAILABLE });
    }
    const avatar = section();
    __deletePersonalKeyForTests();
    __forgetPersonalSlotForTests();
    storeSelfKey(sodium.randombytes_buf(32));
    expect(decryptExportData({ metadata: {}, avatar }, ME).avatar.photo, 'another personal key').toBe(UNAVAILABLE);
  });

  it('an account without a photo has no section', () => {
    expect('avatar' in decryptExportData({ metadata: {} }, ME)).toBe(false);
    expect('avatar' in decryptExportData({ metadata: {}, avatar: null }, ME)).toBe(false);
  });
});

describe('nothing writes an export\'s key into the key store', () => {
  const SRC = join(__dirname, '..');
  const productionSources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return productionSources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });

  it('the export modal reads the file through lib/exportDecrypt and stores no key', () => {
    const modal = readCode(join(SRC, 'components', 'ExportDataModal.tsx'));
    expect(modal).toContain("import { decryptExportData } from '../lib/exportDecrypt';");
    expect(modal).not.toContain('storeCircleKey');
    expect(readCode(join(SRC, 'lib', 'exportDecrypt.ts'))).not.toContain('storeCircleKey');
  });

  it('no production module takes a first key on trust by `allowFirstContact: true`; only the key heal\'s retry decides it', () => {
    const users = productionSources(SRC).filter((path) => /allowFirstContact:\s*true/.test(readCode(path)));
    expect(users).toEqual([]);
    expect(readCode(join(SRC, 'lib', 'circleKeyHeal.ts'))).toContain('importOne(keyBundle, { allowFirstContact: onTrust });');
  });
});
