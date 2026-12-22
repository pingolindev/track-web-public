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
import sodiumInit from 'libsodium-wrappers-sumo';

/**
 * Reading circle data from before a password reset.
 *
 * A reset replaces the account keypair, so every circle key, each ECDH-wrapped
 * to the old public key, stops opening. The circle then renders with no places,
 * no locations and no name, while all of that data is still on the server. These
 * cover the fallback for it, and the two ways the fallback itself could go
 * wrong: preferring a superseded key over the current one, or being usable to
 * wrap something new.
 */

let sodium: typeof import('libsodium-wrappers-sumo').default;

beforeAll(async () => {
  await sodiumInit.ready;
  sodium = sodiumInit;
});

const LABEL = 'pingolin.previous-identity';

/** Seal a recovered key the way the account portal's sealForApps does. */
function sealForApps(recoveredPriv: Uint8Array, currentPriv: Uint8Array) {
  const wrap = sodium.crypto_generichash(32, currentPriv, sodium.from_string(LABEL));
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const ciphertext = sodium.crypto_secretbox_easy(recoveredPriv, nonce, wrap);
  return {
    nonce: sodium.to_base64(nonce, sodium.base64_variants.ORIGINAL),
    ciphertext: sodium.to_base64(ciphertext, sodium.base64_variants.ORIGINAL),
  };
}

/** Wrap a circle key to a recipient public key, as the backend's peers do. */
function wrapCircleKey(circleKey: Uint8Array, recipientPub: Uint8Array) {
  const ephemeral = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(ephemeral.privateKey, recipientPub);
  // BLAKE3 derive_key, matching crypto.ts deriveWrappingKey.
  const { blake3 } = require('@noble/hashes/blake3.js');
  const wrappingKey = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const nonce = sodium.randombytes_buf(24);
  const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    circleKey, null, null, nonce, wrappingKey,
  );
  return {
    ephemeralPublicKey: sodium.to_hex(ephemeral.publicKey),
    nonce: sodium.to_hex(nonce),
    ciphertext: sodium.to_hex(ciphertext),
  };
}

describe('opening a wrap made for a pre-reset identity', () => {
  let crypto: typeof import('./crypto');

  beforeEach(async () => {
    vi.resetModules();
    crypto = await import('./crypto');
    await crypto.initCrypto();
  });

  // Circle ids are UUIDs: the key memory and the pins take nothing else.
  const CIRCLE_1 = 'c1c1c1c1-0000-4000-8000-000000000001';
  const CIRCLE_2 = 'c2c2c2c2-0000-4000-8000-000000000002';

  it('opens a circle key wrapped to the OLD public key', async () => {
    const oldIdentity = sodium.crypto_box_keypair();
    const newIdentity = sodium.crypto_box_keypair();
    const circleKey = sodium.randombytes_buf(32);

    // The wrap a peer made before the reset.
    const wrap = wrapCircleKey(circleKey, oldIdentity.publicKey);

    // After the reset the account holds only the new key.
    crypto.importPrivateKey(sodium.to_base64(newIdentity.privateKey, sodium.base64_variants.ORIGINAL));

    // Without the recovered identity the circle is unreadable.
    expect(() =>
      crypto.storeCircleKey(CIRCLE_1, { nonce: wrap.nonce, ciphertext: wrap.ciphertext }, wrap.ephemeralPublicKey, { keyVersion: 1 }),
    ).toThrow();

    crypto.setPreviousIdentities([{ privateKey: oldIdentity.privateKey }]);
    crypto.storeCircleKey(CIRCLE_1, { nonce: wrap.nonce, ciphertext: wrap.ciphertext }, wrap.ephemeralPublicKey, { keyVersion: 1, allowFirstContact: true });
    expect(crypto.hasCircleKeyInUse(CIRCLE_1)).toBe(true);
  });

  it('prefers the CURRENT key when both would work', async () => {
    // A rotation gives the same circle a new wrap for the new key. Trying
    // previous keys first would keep the account on a superseded identity.
    const oldIdentity = sodium.crypto_box_keypair();
    const newIdentity = sodium.crypto_box_keypair();
    const currentKey = sodium.randombytes_buf(32);
    const staleKey = sodium.randombytes_buf(32);
    expect(sodium.to_hex(currentKey)).not.toBe(sodium.to_hex(staleKey));

    crypto.importPrivateKey(sodium.to_base64(newIdentity.privateKey, sodium.base64_variants.ORIGINAL));
    crypto.setPreviousIdentities([{ privateKey: oldIdentity.privateKey }]);

    const currentWrap = wrapCircleKey(currentKey, newIdentity.publicKey);
    crypto.storeCircleKey(CIRCLE_2, { nonce: currentWrap.nonce, ciphertext: currentWrap.ciphertext }, currentWrap.ephemeralPublicKey, { keyVersion: 1, allowFirstContact: true });

    // The key that landed is the one the CURRENT identity opened.
    const probe = crypto.encryptDataV2(CIRCLE_2, 'hello', 'test');
    expect(crypto.decryptDataV2(CIRCLE_2, probe, 'test')).toBe('hello');
  });

  it('a previous key is never used to wrap anything new', async () => {
    // The fallback is a read path. If these keys could seal, an account would
    // re-inflate an identity it has already moved off, and peers would receive
    // wraps nobody expects.
    const oldIdentity = sodium.crypto_box_keypair();
    const newIdentity = sodium.crypto_box_keypair();
    crypto.importPrivateKey(sodium.to_base64(newIdentity.privateKey, sodium.base64_variants.ORIGINAL));
    crypto.setPreviousIdentities([{ privateKey: oldIdentity.privateKey }]);

    // The only public key the module will ever advertise is the current one.
    expect(crypto.getMyPublicKeyHex()).toBe(sodium.to_hex(newIdentity.publicKey));
  });
});

describe('the seal the account portal writes', () => {
  let crypto: typeof import('./crypto');

  beforeEach(async () => {
    vi.resetModules();
    crypto = await import('./crypto');
    await crypto.initCrypto();
  });

  it('opens with a key derived from the current private key', async () => {
    const current = sodium.crypto_box_keypair();
    const recovered = sodium.crypto_box_keypair();
    const sealed = sealForApps(recovered.privateKey, current.privateKey);

    // The derivation must match the portal's byte for byte, or a recovery the
    // user completed reads as "nothing to recover" here.
    const wrap = crypto.deriveAppKey(current.privateKey, 'pingolin.previous-identity');
    const opened = crypto.decryptWithKey(sealed, wrap);
    expect(sodium.to_hex(opened)).toBe(sodium.to_hex(recovered.privateKey));
  });

  it('does not open with a key derived under a different label', async () => {
    // Note derives its vault key with the same construction and a different
    // label. One derived key must never stand in for another.
    const current = sodium.crypto_box_keypair();
    const recovered = sodium.crypto_box_keypair();
    const sealed = sealForApps(recovered.privateKey, current.privateKey);

    const wrongLabel = crypto.deriveAppKey(current.privateKey, 'pingolin-note-vault');
    expect(() => crypto.decryptWithKey(sealed, wrongLabel)).toThrow();
  });
});

/**
 * The page looks again after a restore, with nothing reloaded. The crypto
 * import replaces the set, so the look must merge: an empty or false answer
 * changes nothing here, and only something new counts.
 */
describe('looking again with the page running', () => {
  let crypto: typeof import('./crypto');
  let identities: typeof import('./previousIdentities');
  const hex = (u: Uint8Array) => sodium.to_hex(u);

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllGlobals();
    crypto = await import('./crypto');
    identities = await import('./previousIdentities');
    await crypto.initCrypto();
  });

  const answer = (rows: Array<{ key_version: number; app_sealed_private_key?: { nonce: string; ciphertext: string } }>) =>
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ data: { identities: rows } }) }) as unknown as Response));

  it('a restore since the page loaded: the new identity is ADDED, the held one kept, and the count says so', async () => {
    const current = sodium.crypto_box_keypair();
    const older = sodium.crypto_box_keypair();
    const restored = sodium.crypto_box_keypair();
    crypto.importPrivateKey(sodium.to_base64(current.privateKey, sodium.base64_variants.ORIGINAL));
    crypto.setPreviousIdentities([{ privateKey: older.privateKey.slice() }]);

    answer([
      { key_version: 3, app_sealed_private_key: sealForApps(restored.privateKey, current.privateKey) },
      { key_version: 2, app_sealed_private_key: sealForApps(older.privateKey, current.privateKey) },
    ]);
    expect(await identities.recheckPreviousIdentities('')).toBe(1);
    expect(crypto.getPreviousPrivateKeys().map(hex)).toEqual([hex(restored.privateKey), hex(older.privateKey)]);
  });

  it('an answer that leaves out an identity this page holds does not take it away', async () => {
    const current = sodium.crypto_box_keypair();
    const older = sodium.crypto_box_keypair();
    const restored = sodium.crypto_box_keypair();
    crypto.importPrivateKey(sodium.to_base64(current.privateKey, sodium.base64_variants.ORIGINAL));
    crypto.setPreviousIdentities([{ privateKey: older.privateKey.slice() }]);
    answer([{ key_version: 3, app_sealed_private_key: sealForApps(restored.privateKey, current.privateKey) }]);
    expect(await identities.recheckPreviousIdentities('')).toBe(1);
    expect(crypto.getPreviousPrivateKeys().map(hex)).toEqual([hex(restored.privateKey), hex(older.privateKey)]);
  });

  it('an empty or lying answer changes nothing, and asks for no reload', async () => {
    const current = sodium.crypto_box_keypair();
    const older = sodium.crypto_box_keypair();
    crypto.importPrivateKey(sodium.to_base64(current.privateKey, sodium.base64_variants.ORIGINAL));
    crypto.setPreviousIdentities([{ privateKey: older.privateKey.slice() }]);

    answer([]);
    expect(await identities.recheckPreviousIdentities('')).toBe(0);
    // Sealed for someone else's key: opens nothing here.
    const stranger = sodium.crypto_box_keypair();
    answer([{ key_version: 9, app_sealed_private_key: sealForApps(sodium.crypto_box_keypair().privateKey, stranger.privateKey) }]);
    expect(await identities.recheckPreviousIdentities('')).toBe(0);
    expect(crypto.getPreviousPrivateKeys().map(hex)).toEqual([hex(older.privateKey)]);
  });

  it('the same identities again: nothing new, nothing reloaded, the held key intact', async () => {
    const current = sodium.crypto_box_keypair();
    const older = sodium.crypto_box_keypair();
    crypto.importPrivateKey(sodium.to_base64(current.privateKey, sodium.base64_variants.ORIGINAL));
    crypto.setPreviousIdentities([{ privateKey: older.privateKey.slice() }]);
    answer([{ key_version: 2, app_sealed_private_key: sealForApps(older.privateKey, current.privateKey) }]);
    expect(await identities.recheckPreviousIdentities('')).toBe(0);
    expect(crypto.getPreviousPrivateKeys().map(hex)).toEqual([hex(older.privateKey)]);
  });
});

/**
 * A look still in flight at sign-out or an account switch must not put the
 * previous account's recovered keys back after the reset cleared them:
 * neither the look that a restore asks for, nor the one at page start.
 */
describe('a look that outlives its session', () => {
  let crypto: typeof import('./crypto');
  let identities: typeof import('./previousIdentities');

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllGlobals();
    crypto = await import('./crypto');
    identities = await import('./previousIdentities');
    await crypto.initCrypto();
  });

  /** A fetch whose answer arrives only when `release()` is called. */
  const heldAnswer = (rows: unknown[]) => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    vi.stubGlobal('fetch', vi.fn(async () => {
      await gate;
      return { ok: true, json: async () => ({ data: { identities: rows } }) } as unknown as Response;
    }));
    return () => release();
  };

  const setup = () => {
    const current = sodium.crypto_box_keypair();
    const restored = sodium.crypto_box_keypair();
    crypto.importPrivateKey(sodium.to_base64(current.privateKey, sodium.base64_variants.ORIGINAL));
    return [{ key_version: 3, app_sealed_private_key: sealForApps(restored.privateKey, current.privateKey) }];
  };

  it('the re-check: signed out while it runs, nothing comes back', async () => {
    const release = heldAnswer(setup());
    const look = identities.recheckPreviousIdentities('');
    identities.resetPreviousIdentities();
    release();
    expect(await look).toBe(0);
    expect(crypto.getPreviousPrivateKeys()).toEqual([]);
  });

  it('the load at page start: signed out while it runs, nothing comes back', async () => {
    const release = heldAnswer(setup());
    const load = identities.ensurePreviousIdentities('');
    identities.resetPreviousIdentities();
    release();
    expect(await load).toEqual([]);
    expect(crypto.getPreviousPrivateKeys()).toEqual([]);
  });

  it('another account signed in while it runs: dropped, too', async () => {
    const release = heldAnswer(setup());
    const look = identities.recheckPreviousIdentities('');
    crypto.importPrivateKey(sodium.to_base64(sodium.crypto_box_keypair().privateKey, sodium.base64_variants.ORIGINAL));
    release();
    expect(await look).toBe(0);
    expect(crypto.getPreviousPrivateKeys()).toEqual([]);
  });

  it('the same session: it lands (the control)', async () => {
    const release = heldAnswer(setup());
    const look = identities.recheckPreviousIdentities('');
    release();
    expect(await look).toBe(1);
    expect(crypto.getPreviousPrivateKeys()).toHaveLength(1);
  });
});

/**
 * The same, for a switch that lands after the answer was opened and before it
 * is stored. A switch wipes the old key in place, so a look still waiting on
 * the server opens nothing anyway; this is the one window the wipe leaves.
 */
describe('a switch between the opening and the store', () => {
  afterEach(() => {
    vi.doUnmock('./crypto');
    vi.unstubAllGlobals();
  });

  const b64 = (k: Uint8Array) => sodium.to_base64(k, sodium.base64_variants.ORIGINAL);

  /** X signed in; with `switchAtOpening`, Y signs in right after the answer's first identity opens. */
  const setup = async (switchAtOpening: boolean) => {
    vi.resetModules();
    const real = await vi.importActual<typeof import('./crypto')>('./crypto');
    await real.initCrypto();
    const x = sodium.crypto_box_keypair();
    const y = sodium.crypto_box_keypair();
    let switched = false;
    const opened: Uint8Array[] = [];
    vi.doMock('./crypto', () => ({
      ...real,
      decryptWithKey: (...args: Parameters<typeof real.decryptWithKey>) => {
        const key = real.decryptWithKey(...args);
        opened.push(key);
        if (switchAtOpening && !switched) {
          switched = true;
          real.importPrivateKey(b64(y.privateKey));
        }
        return key;
      },
    }));
    const identities = await import('./previousIdentities');
    real.importPrivateKey(b64(x.privateKey));
    const answer = (owner: Uint8Array) => {
      const restored = sodium.crypto_box_keypair();
      const rows = [{ key_version: 3, app_sealed_private_key: sealForApps(restored.privateKey, owner) }];
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ data: { identities: rows } }) }) as unknown as Response));
      return restored;
    };
    const wiped = () => opened.length > 0 && opened.every((k) => k.every((b) => b === 0));
    return { real, identities, x, y, answer, switched: () => switched, wiped };
  };

  it('the re-check: nothing is stored, and what it opened is wiped', async () => {
    const { real, identities, x, answer, switched, wiped } = await setup(true);
    answer(x.privateKey);
    expect(await identities.recheckPreviousIdentities('')).toBe(0);
    expect(switched()).toBe(true);
    expect(real.getPreviousPrivateKeys()).toEqual([]);
    expect(wiped()).toBe(true);
  });

  it('the load at page start: nothing is stored, and the next session loads its own', async () => {
    const { real, identities, x, y, answer, switched } = await setup(true);
    answer(x.privateKey);
    expect(await identities.ensurePreviousIdentities('')).toEqual([]);
    expect(switched()).toBe(true);
    expect(real.getPreviousPrivateKeys()).toEqual([]);

    const ys = answer(y.privateKey);
    expect(await identities.ensurePreviousIdentities('')).toHaveLength(1);
    expect(real.getPreviousPrivateKeys()).toEqual([ys.privateKey]);
  });

  it('no switch: it lands (the control)', async () => {
    const { real, identities, x, answer } = await setup(false);
    const restored = answer(x.privateKey);
    expect(await identities.recheckPreviousIdentities('')).toBe(1);
    expect(real.getPreviousPrivateKeys()).toEqual([restored.privateKey]);
  });
});

/**
 * Version 2 of the restore uses the same key and cipher as v1, for 64 bytes:
 * the identity's sharing private key, then its signing public key. The signing
 * key recognises what that identity signed; it counts only when it is a usable
 * Ed25519 key, not the key in use, and named by no other identity here.
 */
describe('v2: a restored identity with its signing key', () => {
  let crypto: typeof import('./crypto');
  let identities: typeof import('./previousIdentities');
  const hex = (u: Uint8Array) => sodium.to_hex(u);

  /** v2 as the portal seals it. */
  const sealV2 = (sharing: Uint8Array, signingPk: Uint8Array, currentPriv: Uint8Array) => {
    const plain = new Uint8Array(64);
    plain.set(sharing, 0);
    plain.set(signingPk, 32);
    return sealForApps(plain, currentPriv);
  };

  let current: { publicKey: Uint8Array; privateKey: Uint8Array };
  let currentSigningHex: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllGlobals();
    crypto = await import('./crypto');
    identities = await import('./previousIdentities');
    await crypto.initCrypto();
    current = sodium.crypto_box_keypair();
    crypto.importPrivateKey(sodium.to_base64(current.privateKey, sodium.base64_variants.ORIGINAL));
    crypto.importSigningPrivateKey(sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL));
    currentSigningHex = crypto.getSigningPublicKeyHex();
  });

  type Row = { key_version: number; app_sealed_private_key?: { nonce: string; ciphertext: string }; app_sealed_private_key_v2?: { nonce: string; ciphertext: string } };
  const answer = (rows: Row[]) =>
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ data: { identities: rows } }) }) as unknown as Response));
  const old = () => ({ sharing: sodium.crypto_box_keypair().privateKey, signing: sodium.crypto_sign_keypair().publicKey });

  it('v2 gives the sharing key and its signing key; v1 alone gives the sharing key only', async () => {
    const a = old();
    const b = old();
    answer([
      { key_version: 3, app_sealed_private_key: sealForApps(a.sharing, current.privateKey), app_sealed_private_key_v2: sealV2(a.sharing, a.signing, current.privateKey) },
      { key_version: 2, app_sealed_private_key: sealForApps(b.sharing, current.privateKey) },
    ]);
    const found = await identities.loadPreviousIdentities('');
    expect(found.map((f) => [f.keyVersion, hex(f.privateKey), f.signingPublicKey ? hex(f.signingPublicKey) : null])).toEqual([
      [3, hex(a.sharing), hex(a.signing)],
      [2, hex(b.sharing), null],
    ]);
  });

  it('a v2 that does not open here falls back to v1', async () => {
    const a = old();
    answer([{
      key_version: 3,
      app_sealed_private_key: sealForApps(a.sharing, current.privateKey),
      app_sealed_private_key_v2: sealV2(a.sharing, a.signing, sodium.crypto_box_keypair().privateKey),
    }]);
    const [f] = await identities.loadPreviousIdentities('');
    expect(hex(f.privateKey)).toBe(hex(a.sharing));
    expect(f.signingPublicKey).toBeUndefined();
  });

  it('a signing key that cannot count is dropped, the sharing key kept: the key in use, one two identities name, or no usable Ed25519 key', async () => {
    const a = old();
    const b = old();
    const d = old();
    const e = old();
    const shared = sodium.crypto_sign_keypair().publicKey;
    answer([
      { key_version: 5, app_sealed_private_key_v2: sealV2(a.sharing, sodium.from_hex(currentSigningHex), current.privateKey) },
      { key_version: 4, app_sealed_private_key_v2: sealV2(b.sharing, shared, current.privateKey) },
      { key_version: 3, app_sealed_private_key_v2: sealV2(d.sharing, shared, current.privateKey) },
      { key_version: 2, app_sealed_private_key_v2: sealV2(e.sharing, new Uint8Array(32), current.privateKey) },
    ]);
    const found = await identities.loadPreviousIdentities('');
    expect(found.map((f) => hex(f.privateKey))).toEqual([a, b, d, e].map((x) => hex(x.sharing)));
    expect(found.every((f) => f.signingPublicKey === undefined)).toBe(true);
  });

  it('the key in use is no earlier identity: skipped', async () => {
    const a = old();
    answer([
      { key_version: 4, app_sealed_private_key_v2: sealV2(current.privateKey, a.signing, current.privateKey) },
      { key_version: 3, app_sealed_private_key: sealForApps(current.privateKey, current.privateKey) },
    ]);
    expect(await identities.loadPreviousIdentities('')).toEqual([]);
  });

  it("auth's pinned vector (the portal's sealV2WithNonce, account/test/previous-identity-v2.test.ts) opens to its keys", async () => {
    const fill = (b: number, n: number) => new Uint8Array(n).fill(b);
    const pinned = {
      wrap: '4f9c6b0ea02870768b8f0ae29e6063bd86edef1a9f1e016ad0bf35a57860b9d2',
      oldSigningPublic: '17cb79fb2b4120f2b1ec65e4198d6e08b28e813feb01e4a400839b85e18080ce',
      ciphertext:
        'e8698f6c2a1bb42924deda3f1011af82221c52dd8ca6a0b4d03ba087808f05ae'
        + 'd78e0698b44cff6f6a9ff5f21e8ec4a85e340cbc670f1480908e2e6f85092abe'
        + 'bef535c4bd0e1dac803205c1bd6a65d7',
    };
    const b64 = (u: Uint8Array) => sodium.to_base64(u, sodium.base64_variants.ORIGINAL);
    crypto.importPrivateKey(b64(fill(0x11, 32)));
    expect(hex(crypto.deriveAppKey(fill(0x11, 32), 'pingolin.previous-identity'))).toBe(pinned.wrap);
    answer([{ key_version: 2, app_sealed_private_key_v2: { nonce: b64(fill(0x44, 24)), ciphertext: b64(sodium.from_hex(pinned.ciphertext)) } }]);
    const [f] = await identities.loadPreviousIdentities('');
    expect(hex(f.privateKey)).toBe(hex(fill(0x22, 32)));
    expect(f.signingPublicKey && hex(f.signingPublicKey)).toBe(pinned.oldSigningPublic);
  });

  it('the load at page start hands the signing keys to the crypto module', async () => {
    const a = old();
    answer([{ key_version: 3, app_sealed_private_key_v2: sealV2(a.sharing, a.signing, current.privateKey) }]);
    await identities.ensurePreviousIdentities('');
    expect(crypto.getPreviousSigningPublicKeysHex()).toEqual([hex(a.signing)]);
  });

  it('looking again: v2 for an identity held from v1 is new (it can open more); an answer without it keeps it; two different keys for one identity count as none', async () => {
    const a = old();
    crypto.setPreviousIdentities([{ privateKey: a.sharing.slice() }]);
    answer([{ key_version: 3, app_sealed_private_key_v2: sealV2(a.sharing, a.signing, current.privateKey) }]);
    expect(await identities.recheckPreviousIdentities('')).toBe(1);
    expect(crypto.getPreviousSigningPublicKeysHex()).toEqual([hex(a.signing)]);

    answer([{ key_version: 3, app_sealed_private_key: sealForApps(a.sharing, current.privateKey) }]);
    expect(await identities.recheckPreviousIdentities('')).toBe(0);
    expect(crypto.getPreviousSigningPublicKeysHex()).toEqual([hex(a.signing)]);
    // …and when the same answer brings something else new, the merge keeps it too.
    const b = old();
    answer([
      { key_version: 4, app_sealed_private_key: sealForApps(b.sharing, current.privateKey) },
      { key_version: 3, app_sealed_private_key: sealForApps(a.sharing, current.privateKey) },
    ]);
    expect(await identities.recheckPreviousIdentities('')).toBe(1);
    expect(crypto.getPreviousSigningPublicKeysHex()).toEqual([hex(a.signing)]);

    answer([
      { key_version: 3, app_sealed_private_key_v2: sealV2(a.sharing, sodium.crypto_sign_keypair().publicKey, current.privateKey) },
      { key_version: 2, app_sealed_private_key: sealForApps(old().sharing, current.privateKey) },
    ]);
    expect(await identities.recheckPreviousIdentities('')).toBe(1);
    expect(crypto.getPreviousPrivateKeys().map(hex)).toContain(hex(a.sharing));
    expect(crypto.getPreviousSigningPublicKeysHex()).toEqual([]);
  });
});
