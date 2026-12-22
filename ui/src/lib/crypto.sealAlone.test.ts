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

// A copy with no classical wrap, only the X-Wing seal, is taken under the signer the classical
// path would use (our own key for our own copy, a pinned sender's pinned key; a sender not
// pinned only while nobody in the circle is, on trust), then meets every rule a classical copy
// meets. A seal that does not verify or open is refused.

import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import {
  initCrypto, importPrivateKey, importSigningPrivateKey, installPqRoot, clearAllKeys, storeCircleKey,
  sealCircleKeyForMember, pinMemberKeys, getActiveKeyVersion, getSigningPublicKeyHex, CircleKeyRefusedError,
  loadPinnedKeysFromStorage, prepareSelfKey, commitSelfKey, checkPublishedPersonalCopy,
  DOMAIN_CIRCLE_MEMBER_WRAP, importEarlierRoots, setPreviousIdentities, hasSelfKey, SELF_CIRCLE_ID,
  personalCopySealAlonePlan, ensureMlDsa, discardSelfKey,
  keepRetiredPersonalCopies, storeSelfKey, openLocationPayload, isCurrentKeyVersion,
} from './crypto';
import {
  circleKeyWrapAad, deriveXWingSeed, openFromXWing, sealToXWing, xwingPublicKey, xwingWrapSignatureDigest,
  CIRCLE_KEY_WRAP_XWING_CONTEXT, DOMAIN_ROTATION_MEMBER_WRAP_XWING, PERSONAL_KEY_COPY_XWING_CONTEXT,
  DOMAIN_CIRCLE_MEMBER_WRAP_XWING,
} from './pqSeal';
import { deriveMlDsaSeed, mlDsaSign } from './pqSign';
import { sealAloneQuery } from './sealAlone';
import { accountReadsSealAlone, noteAccountTrackReads } from './accountReadiness';
import { blake3 } from '@noble/hashes/blake3';

const blake3DeriveKeyForTests = (context: string, key: Uint8Array) => blake3(key, { context, dkLen: 32 });

const ME = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';
const CAROL = '33333333-3333-3333-3333-333333333333';
const CIRCLE = 'aaaaaaaa-0000-4000-8000-000000000002';

function installStorage() {
  const make = (): Storage => {
    const m = new Map<string, string>();
    return {
      get length() { return m.size; },
      clear: () => m.clear(),
      getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
      key: (i: number) => Array.from(m.keys())[i] ?? null,
      removeItem: (k: string) => { m.delete(k); },
      setItem: (k: string, v: string) => { m.set(k, String(v)); },
    };
  };
  (globalThis as { localStorage?: Storage }).localStorage = make();
  (globalThis as { sessionStorage?: Storage }).sessionStorage = make();
}

let sodium: typeof import('libsodium-wrappers-sumo').default;
const b64 = (b: Uint8Array) => sodium.to_base64(b, sodium.base64_variants.ORIGINAL);
const uuidBytes = (id: string) => Uint8Array.from(Buffer.from(id.replace(/-/g, ''), 'hex'));
let root: Uint8Array;
let me: { publicKey: Uint8Array; privateKey: Uint8Array };
const bob: { sharing: Uint8Array; signing: { publicKey: Uint8Array; privateKey: Uint8Array } } = {
  sharing: new Uint8Array(),
  signing: { publicKey: new Uint8Array(), privateKey: new Uint8Array() },
};

beforeAll(async () => {
  installStorage();
  await initCrypto();
  // An own-copy seal is made only as a pair, so the ML-DSA code is loaded as every writer loads
  // it; crypto.ownSealPair.test.ts covers its absence.
  await ensureMlDsa();
  sodium = (await import('libsodium-wrappers-sumo')).default;
  await sodium.ready;
});

function installRoot(): Uint8Array {
  const r = sodium.randombytes_buf(32);
  const clientKey = sodium.randombytes_buf(32);
  const nonce = sodium.randombytes_buf(24);
  expect(installPqRoot(b64(clientKey), b64(sodium.crypto_secretbox_easy(r, nonce, clientKey)), b64(nonce))).toBe(true);
  return r;
}

beforeEach(() => {
  installStorage();
  clearAllKeys();
  importPrivateKey(b64(sodium.crypto_box_keypair().privateKey));
  const seed = sodium.randombytes_buf(32);
  me = sodium.crypto_sign_seed_keypair(seed);
  importSigningPrivateKey(b64(seed));
  // Pins live under the signed-in account's name.
  loadPinnedKeysFromStorage(ME);
  root = installRoot();
  bob.sharing = sodium.crypto_box_keypair().publicKey;
  bob.signing = sodium.crypto_sign_keypair();
});

/** The ML-DSA half of a signature over `digest` by the account whose root is `ofRoot`, hex. */
const halfBy = (ofRoot: Uint8Array, digest: Uint8Array) => sodium.to_hex(mlDsaSign(deriveMlDsaSeed(ofRoot), digest));

/**
 * `key` sealed to this tab's X-Wing key (or `toRoot`'s) by `from`, signed by `signer`. This
 * account's own copy (`from` ME) comes as a pair, its ML-DSA half by the root it is sealed
 * to; `half` names another root to sign that half with, or `null` to leave it out.
 */
function sealed(key: Uint8Array, o: { from?: string; signer?: Uint8Array; toRoot?: Uint8Array; spoil?: boolean; half?: Uint8Array | null } = {}) {
  const from = o.from ?? BOB;
  const kem = xwingPublicKey(sodium, deriveXWingSeed(o.toRoot ?? root));
  const seal = sealToXWing(sodium, kem, key, CIRCLE_KEY_WRAP_XWING_CONTEXT, circleKeyWrapAad(uuidBytes(CIRCLE), 1, uuidBytes(ME)));
  const digest = xwingWrapSignatureDigest(DOMAIN_ROTATION_MEMBER_WRAP_XWING, uuidBytes(from), uuidBytes(ME), uuidBytes(CIRCLE), null, 1, seal, kem);
  const signature = sodium.crypto_sign_detached(digest, o.signer ?? bob.signing.privateKey);
  if (o.spoil) signature[0] ^= 1;
  const halfRoot = o.half === undefined ? (from === ME ? (o.toRoot ?? root) : null) : o.half;
  return {
    pqWrapHex: sodium.to_hex(seal), pqWrapSignatureHex: sodium.to_hex(signature),
    ...(halfRoot ? { pqWrapSignatureMldsaHex: halfBy(halfRoot, digest) } : {}),
  };
}

const take = (from: string, seal: { pqWrapHex: string; pqWrapSignatureHex: string; pqWrapSignatureMldsaHex?: string }, allowFirstContact = false) =>
  storeCircleKey(CIRCLE, null, null, { senderUserId: from, recipientUserId: ME, keyVersion: 1, persist: false, allowFirstContact, ...seal });

/** The key held for CIRCLE, read back through this tab's own seal of it. */
function held(): string | null {
  const own = sealCircleKeyForMember({
    heldUnder: CIRCLE, circleId: CIRCLE, senderUserId: ME, recipientUserId: ME, keyVersion: 1,
    domain: DOMAIN_CIRCLE_MEMBER_WRAP, self: true,
  });
  if (!own) return null;
  const opened = openFromXWing(sodium, deriveXWingSeed(root), sodium.from_hex(own.pqWrapHex), CIRCLE_KEY_WRAP_XWING_CONTEXT,
    circleKeyWrapAad(uuidBytes(CIRCLE), 1, uuidBytes(ME)));
  return opened ? sodium.to_hex(opened) : null;
}

describe('a copy that is a seal alone', () => {
  it('is taken from a pinned sender under the pinned key, and holds that key', () => {
    pinMemberKeys(CIRCLE, BOB, sodium.to_hex(bob.sharing), sodium.to_hex(bob.signing.publicKey));
    const key = sodium.randombytes_buf(32);
    expect(take(BOB, sealed(key))).toBe('stored');
    expect(getActiveKeyVersion(CIRCLE)).toBe(1);
    expect(held()).toBe(sodium.to_hex(key));
  });

  it('is refused with a spoilt signature or signed by someone else; one sealed to another root does not open here', () => {
    pinMemberKeys(CIRCLE, BOB, sodium.to_hex(bob.sharing), sodium.to_hex(bob.signing.publicKey));
    const key = sodium.randombytes_buf(32);
    expect(() => take(BOB, sealed(key, { spoil: true }))).toThrow(CircleKeyRefusedError);
    expect(() => take(BOB, sealed(key, { signer: sodium.crypto_sign_keypair().privateKey }))).toThrow(CircleKeyRefusedError);
    // As a classical wrap made for a key this tab does not hold: not a refusal.
    let thrown: unknown = null;
    try { take(BOB, sealed(key, { toRoot: sodium.randombytes_buf(32) })); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(CircleKeyRefusedError);
    expect(held()).toBeNull();
  });

  it('is our own copy only under our own signing key', () => {
    const key = sodium.randombytes_buf(32);
    expect(getSigningPublicKeyHex()).toBe(sodium.to_hex(me.publicKey));
    expect(take(ME, sealed(key, { from: ME, signer: me.privateKey }), true)).toBe('stored');
    expect(held()).toBe(sodium.to_hex(key));
  });

  it('is our own copy only as a pair: the Ed25519 half alone, or a half by another key, is refused (section 10)', () => {
    const key = sodium.randombytes_buf(32);
    const own = { from: ME, signer: me.privateKey };
    expect(() => take(ME, sealed(key, { ...own, half: null }), true), 'no ML-DSA half').toThrow(CircleKeyRefusedError);
    expect(() => take(ME, { ...sealed(key, { ...own, half: null }), pqWrapSignatureMldsaHex: '' }, true), 'an empty half').toThrow(CircleKeyRefusedError);
    expect(() => take(ME, sealed(key, { ...own, half: sodium.randombytes_buf(32) }), true), 'a half by another root').toThrow(CircleKeyRefusedError);
    expect(() => take(ME, { ...sealed(key, { ...own, half: null }), pqWrapSignatureMldsaHex: 'zz' }, true), 'a half that is not hex').toThrow(CircleKeyRefusedError);
    expect(held(), 'no key kept from any of them').toBeNull();
    // Another member's seal keeps standing on its Ed25519 half where no ML-DSA key is pinned for them.
    pinMemberKeys(CIRCLE, BOB, sodium.to_hex(bob.sharing), sodium.to_hex(bob.signing.publicKey));
    expect(take(BOB, sealed(key))).toBe('stored');
  });

  it('from a sender not pinned: refused once anyone in the circle is pinned, taken on trust while nobody is', () => {
    const key = sodium.randombytes_buf(32);
    pinMemberKeys(CIRCLE, CAROL, sodium.to_hex(sodium.crypto_box_keypair().publicKey), sodium.to_hex(sodium.crypto_sign_keypair().publicKey));
    let refusal: unknown = null;
    try { take(BOB, sealed(key)); } catch (e) { refusal = e; }
    expect(refusal).toBeInstanceOf(CircleKeyRefusedError);
    expect((refusal as CircleKeyRefusedError).retryAfterRoster).toBe(true);

    clearAllKeys();
    installStorage();
    importPrivateKey(b64(sodium.crypto_box_keypair().privateKey));
    importSigningPrivateKey(b64(sodium.randombytes_buf(32)));
    loadPinnedKeysFromStorage(ME);
    root = installRoot();
    expect(take(BOB, sealed(key), true)).toBe('stored');
    expect(held()).toBe(sodium.to_hex(key));
  });

  it('needs the root, and a copy is a wrap or a seal', () => {
    pinMemberKeys(CIRCLE, BOB, sodium.to_hex(bob.sharing), sodium.to_hex(bob.signing.publicKey));
    const key = sodium.randombytes_buf(32);
    const seal = sealed(key);
    clearAllKeys();
    installStorage();
    importPrivateKey(b64(sodium.crypto_box_keypair().privateKey));
    importSigningPrivateKey(b64(sodium.randombytes_buf(32)));
    loadPinnedKeysFromStorage(ME);
    pinMemberKeys(CIRCLE, BOB, sodium.to_hex(bob.sharing), sodium.to_hex(bob.signing.publicKey));
    expect(() => take(BOB, seal)).toThrow('Failed to decrypt circle key');
    expect(() => storeCircleKey(CIRCLE, null, null, { senderUserId: BOB, recipientUserId: ME, keyVersion: 1, persist: false }))
      .toThrow(CircleKeyRefusedError);
  });
});

describe('asking for copies that are a seal alone', () => {
  it('only a tab that holds the root asks', () => {
    expect(sealAloneQuery()).toBe('?seal_alone=1');
    clearAllKeys();
    expect(sealAloneQuery()).toBe('');
  });
});

describe('the personal copy as a seal alone', () => {
  it('opens to the key held and reads as this account\'s own; a spoilt signature reads as unsigned', () => {
    const wrap = prepareSelfKey(ME, { pqSeal: true });
    expect(commitSelfKey()).toBe(true);
    const alone = (signature: string, half: string | undefined = wrap.pqWrapSignatureMldsa) => ({
      encryptedKey: { nonce: '', ciphertext: '' }, ephemeralPublicKey: '', keyVersion: 1,
      pqWrapHex: wrap.pqWrap!, pqWrapSignatureHex: signature,
      ...(half !== undefined ? { pqWrapSignatureMldsaHex: half } : {}),
    });
    expect(wrap.pqWrapSignatureMldsa, 'an own-copy seal comes as a pair').toMatch(/^[0-9a-f]{6618}$/);
    expect(checkPublishedPersonalCopy(ME, alone(wrap.pqWrapSignature!))).toBe('opens');
    const spoilt = sodium.from_hex(wrap.pqWrapSignature!);
    spoilt[0] ^= 1;
    expect(checkPublishedPersonalCopy(ME, alone(sodium.to_hex(spoilt)))).toBe('unsigned');
    // With its Ed25519 half alone, or a half by another key, the copy is not this account's
    // own: the holder reads it as unsigned, and publishes the pair again.
    const noHalf = { ...alone(wrap.pqWrapSignature!) } as Record<string, unknown>;
    delete noHalf.pqWrapSignatureMldsaHex;
    expect(checkPublishedPersonalCopy(ME, noHalf as never)).toBe('unsigned');
    expect(checkPublishedPersonalCopy(ME, alone(wrap.pqWrapSignature!, ''))).toBe('unsigned');
    const kem = xwingPublicKey(sodium, deriveXWingSeed(root));
    const digest = xwingWrapSignatureDigest(DOMAIN_CIRCLE_MEMBER_WRAP_XWING, uuidBytes(ME), uuidBytes(ME),
      uuidBytes(SELF_CIRCLE_ID), null, 1, sodium.from_hex(wrap.pqWrap!), kem);
    expect(checkPublishedPersonalCopy(ME, alone(wrap.pqWrapSignature!, halfBy(root, digest)))).toBe('opens');
    expect(checkPublishedPersonalCopy(ME, alone(wrap.pqWrapSignature!, halfBy(sodium.randombytes_buf(32), digest)))).toBe('unsigned');
  });

  it('the account\'s own copies go alone only when /auth/me says every session reads one', () => {
    noteAccountTrackReads(5);
    expect(accountReadsSealAlone()).toBe(false);
    noteAccountTrackReads(13);
    expect(accountReadsSealAlone()).toBe(true);
    noteAccountTrackReads('13');
    expect(accountReadsSealAlone()).toBe(false);
    noteAccountTrackReads(undefined);
    expect(accountReadsSealAlone()).toBe(false);
  });
});

describe('a seal made before an email reset', () => {
  /** The earlier root, sealed as the account portal seals it for the apps, under a key from `current`. */
  function sealedRoot(earlier: Uint8Array, current: Uint8Array) {
    const wrap = blake3DeriveKeyForTests('pingolin.account.previous_identity_wrap.v1', current);
    const nonce = sodium.randombytes_buf(24);
    return {
      nonce: sodium.to_base64(nonce, sodium.base64_variants.ORIGINAL),
      ciphertext: sodium.to_base64(sodium.crypto_secretbox_easy(earlier, nonce, wrap), sodium.base64_variants.ORIGINAL),
    };
  }

  /**
   * `key` sealed to the X-Wing key of `toRoot` for (slot, v1), from `from`, signed by `signer`. This
   * account's own copy comes as a pair, its ML-DSA half by `halfRoot` (the root it is sealed to,
   * unless another is named; `null` leaves the half out).
   */
  function sealedTo(toRoot: Uint8Array, slot: string, from: string, key: Uint8Array, signer: Uint8Array, halfRoot: Uint8Array | null = toRoot) {
    const kem = xwingPublicKey(sodium, deriveXWingSeed(toRoot));
    const context = slot === SELF_CIRCLE_ID ? PERSONAL_KEY_COPY_XWING_CONTEXT : CIRCLE_KEY_WRAP_XWING_CONTEXT;
    const seal = sealToXWing(sodium, kem, key, context, circleKeyWrapAad(uuidBytes(slot), 1, uuidBytes(ME)));
    const digest = xwingWrapSignatureDigest(DOMAIN_CIRCLE_MEMBER_WRAP_XWING, uuidBytes(from), uuidBytes(ME), uuidBytes(slot), null, 1, seal, kem);
    return {
      pqWrapHex: sodium.to_hex(seal), pqWrapSignatureHex: sodium.to_hex(sodium.crypto_sign_detached(digest, signer)),
      ...(from === ME && halfRoot ? { pqWrapSignatureMldsaHex: halfBy(halfRoot, digest) } : {}),
    };
  }

  it('opens with the restored root: our own personal copy comes in retired, a pinned member\'s copy is taken', () => {
    const earlier = sodium.randombytes_buf(32);
    const oldSigning = sodium.crypto_sign_keypair();
    setPreviousIdentities([{ privateKey: sodium.crypto_box_keypair().privateKey, signingPublicKey: oldSigning.publicKey }]);
    const personal = sodium.randombytes_buf(32);
    const own = sealedTo(earlier, SELF_CIRCLE_ID, ME, personal, oldSigning.privateKey);
    const takeOwn = () => storeCircleKey(SELF_CIRCLE_ID, null, null, { senderUserId: ME, recipientUserId: ME, keyVersion: 1, persist: false, ...own });

    // Without the restored root: not opened here, and not a refusal.
    expect(takeOwn).toThrow('Failed to decrypt circle key');

    expect(importEarlierRoots([sealedRoot(earlier, root)])).toBe(1);
    expect(takeOwn()).toBe('retired');
    expect(hasSelfKey()).toBe(false);

    pinMemberKeys(CIRCLE, BOB, sodium.to_hex(bob.sharing), sodium.to_hex(bob.signing.publicKey));
    const key = sodium.randombytes_buf(32);
    expect(take(BOB, sealedTo(earlier, CIRCLE, BOB, key, bob.signing.privateKey))).toBe('stored');
    expect(getActiveKeyVersion(CIRCLE)).toBe(1);
  });

  it('is refused when signed by anyone else, and a root sealed under another root opens nothing', () => {
    const earlier = sodium.randombytes_buf(32);
    setPreviousIdentities([{ privateKey: sodium.crypto_box_keypair().privateKey, signingPublicKey: sodium.crypto_sign_keypair().publicKey }]);
    expect(importEarlierRoots([sealedRoot(sodium.randombytes_buf(32), sodium.randombytes_buf(32))])).toBe(0);
    expect(importEarlierRoots([sealedRoot(earlier, root)])).toBe(1);
    const forged = sealedTo(earlier, SELF_CIRCLE_ID, ME, sodium.randombytes_buf(32), sodium.crypto_sign_keypair().privateKey);
    expect(() => storeCircleKey(SELF_CIRCLE_ID, null, null, { senderUserId: ME, recipientUserId: ME, keyVersion: 1, persist: false, ...forged }))
      .toThrow(CircleKeyRefusedError);
  });

  it('our own copy from before the reset counts only with its ML-DSA half, by the restored root\'s key (section 10)', () => {
    const earlier = sodium.randombytes_buf(32);
    const oldSigning = sodium.crypto_sign_keypair();
    setPreviousIdentities([{ privateKey: sodium.crypto_box_keypair().privateKey, signingPublicKey: oldSigning.publicKey }]);
    expect(importEarlierRoots([sealedRoot(earlier, root)])).toBe(1);
    const personal = sodium.randombytes_buf(32);
    const takeOwn = (own: ReturnType<typeof sealedTo>) =>
      storeCircleKey(SELF_CIRCLE_ID, null, null, { senderUserId: ME, recipientUserId: ME, keyVersion: 1, persist: false, ...own });
    expect(() => takeOwn(sealedTo(earlier, SELF_CIRCLE_ID, ME, personal, oldSigning.privateKey, null)), 'no half').toThrow(CircleKeyRefusedError);
    expect(() => takeOwn(sealedTo(earlier, SELF_CIRCLE_ID, ME, personal, oldSigning.privateKey, root)), 'the current root\'s half').toThrow(CircleKeyRefusedError);
    expect(takeOwn(sealedTo(earlier, SELF_CIRCLE_ID, ME, personal, oldSigning.privateKey))).toBe('retired');
  });
});


describe('a personal copy loses its classical wrap', () => {
  type Wrap = ReturnType<typeof prepareSelfKey>;
  const copyOf = (w: Wrap, o: { seal?: Wrap | null; signature?: string | null; noHalf?: boolean } = {}) => ({
    encryptedKey: w.encryptedSelfKey, ephemeralPublicKey: w.ephemeralPublicKey, keyVersion: 1,
    wrapSignatureHex: o.signature === undefined ? w.wrapSignature : o.signature ?? undefined,
    ...(o.seal === null ? {} : {
      pqWrapHex: (o.seal ?? w).pqWrap, pqWrapSignatureHex: (o.seal ?? w).pqWrapSignature,
      ...(o.noHalf ? {} : { pqWrapSignatureMldsaHex: (o.seal ?? w).pqWrapSignatureMldsa }),
    }),
  });

  it('a copy whose seal opens to its own key keeps the seal and sends nothing', () => {
    const w = prepareSelfKey(ME, { pqSeal: true });
    discardSelfKey();
    expect(w.pqWrap && w.wrapSignature).toBeTruthy();
    expect(personalCopySealAlonePlan(ME, copyOf(w))).toEqual({ kind: 'drop' });
    // A seal with its Ed25519 half alone is not this account's own: the wrap stays.
    expect(personalCopySealAlonePlan(ME, copyOf(w, { noHalf: true }))).toBeNull();
  });

  it('a signed copy without a seal is sealed here, and the seal opens to the same key as our own', () => {
    const w = prepareSelfKey(ME);
    const plan = personalCopySealAlonePlan(ME, copyOf(w, { seal: null }));
    expect(plan?.kind).toBe('seal');
    if (plan?.kind !== 'seal') return;
    expect(commitSelfKey()).toBe(true);
    const alone = {
      encryptedKey: { nonce: '', ciphertext: '' }, ephemeralPublicKey: '', keyVersion: 1,
      pqWrapHex: plan.pqWrapHex, pqWrapSignatureHex: plan.pqWrapSignatureHex, pqWrapSignatureMldsaHex: plan.pqWrapSignatureMldsaHex,
    };
    expect(checkPublishedPersonalCopy(ME, alone)).toBe('opens');
  });

  it('with the ML-DSA code loaded, the new seal goes with its half', async () => {
    await ensureMlDsa();
    const w = prepareSelfKey(ME);
    discardSelfKey();
    const plan = personalCopySealAlonePlan(ME, copyOf(w, { seal: null }));
    expect(plan?.kind === 'seal' && plan.pqWrapSignatureMldsaHex?.length).toBe(3309 * 2);
  });

  it('keeps the wrap: a seal of another key, a wrap not signed by us, one that is not ours to open, one already alone', () => {
    const a = prepareSelfKey(ME, { pqSeal: true });
    const b = prepareSelfKey(ME, { pqSeal: true });
    discardSelfKey();
    expect(personalCopySealAlonePlan(ME, copyOf(a, { seal: b })), 'the seal opens to another key').toBeNull();
    const spoilt = sodium.from_hex(a.wrapSignature!);
    spoilt[3] ^= 1;
    expect(personalCopySealAlonePlan(ME, copyOf(a, { seal: null, signature: sodium.to_hex(spoilt) })), 'not our signature').toBeNull();
    expect(personalCopySealAlonePlan(ME, copyOf(a, { seal: null, signature: null })), 'unsigned').toBeNull();
    expect(personalCopySealAlonePlan(ME, { ...copyOf(a), encryptedKey: { nonce: '', ciphertext: '' }, ephemeralPublicKey: '' }), 'a seal alone').toBeNull();
    importPrivateKey(b64(sodium.crypto_box_keypair().privateKey));
    expect(personalCopySealAlonePlan(ME, copyOf(a, { seal: null })), 'sealed for another identity').toBeNull();
  });
});


describe('retired personal copies, kept to read history with', () => {
  /**
   * `key` as this account's own personal copy, a seal alone to this tab's root, signed by `signer`
   * and, as every own-copy seal, by the ML-DSA key of `halfRoot` (`null`: no half).
   */
  function ownCopy(key: Uint8Array, signer: Uint8Array = me.privateKey, toRoot: Uint8Array = root, halfRoot: Uint8Array | null = toRoot) {
    const kem = xwingPublicKey(sodium, deriveXWingSeed(toRoot));
    const seal = sealToXWing(sodium, kem, key, PERSONAL_KEY_COPY_XWING_CONTEXT, circleKeyWrapAad(uuidBytes(SELF_CIRCLE_ID), 1, uuidBytes(ME)));
    const digest = xwingWrapSignatureDigest(DOMAIN_CIRCLE_MEMBER_WRAP_XWING, uuidBytes(ME), uuidBytes(ME), uuidBytes(SELF_CIRCLE_ID), null, 1, seal, kem);
    return {
      encryptedKey: { nonce: '', ciphertext: '' }, ephemeralPublicKey: '', keyVersion: 1,
      pqWrapHex: sodium.to_hex(seal), pqWrapSignatureHex: sodium.to_hex(sodium.crypto_sign_detached(digest, signer)),
      ...(halfRoot ? { pqWrapSignatureMldsaHex: halfBy(halfRoot, digest) } : {}),
    };
  }
  /** A personal fix sealed straight under `key`, as a phone seals one. */
  function fixUnder(key: Uint8Array) {
    const nonce = sodium.randombytes_buf(24);
    const text = sodium.from_string('{"lat":51.5,"lng":-0.12,"timestamp":1790000000000}');
    return { nonce: sodium.to_hex(nonce), ciphertext: sodium.to_hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(text, null, null, nonce, key)) };
  }

  it('a browser holding only the new key opens the fix sealed under the replaced one as history, never sealing under it', () => {
    const replaced = sodium.randombytes_buf(32);
    const inUse = sodium.randombytes_buf(32);
    storeSelfKey(new Uint8Array(inUse));
    const fix = fixUnder(replaced);
    expect(openLocationPayload(SELF_CIRCLE_ID, fix, null), 'not without the retired copy').toBeNull();

    expect(keepRetiredPersonalCopies(ME, [ownCopy(replaced)])).toBe(1);
    const opened = openLocationPayload(SELF_CIRCLE_ID, fix, null);
    expect(opened?.keyVersion).toBeLessThanOrEqual(0);
    expect(isCurrentKeyVersion(SELF_CIRCLE_ID, opened!.keyVersion)).toBe(false);
    expect(getActiveKeyVersion(SELF_CIRCLE_ID), 'still sealing under the key in use').toBe(1);
    expect(openLocationPayload(SELF_CIRCLE_ID, fixUnder(inUse), null)?.keyVersion).toBe(1);

    // Read again (another import): nothing added twice, and the key in use served as retired adds nothing.
    expect(keepRetiredPersonalCopies(ME, [ownCopy(replaced), ownCopy(inUse)])).toBe(0);
  });

  it('keeps no copy signed by anyone else, none sealed to another root, and checks none with only the stand-in signing key', () => {
    storeSelfKey(new Uint8Array(sodium.randombytes_buf(32)));
    const replaced = sodium.randombytes_buf(32);
    const forged = ownCopy(replaced, sodium.crypto_sign_keypair().privateKey);
    const elsewhere = ownCopy(replaced, me.privateKey, sodium.randombytes_buf(32));
    // Nor one with its Ed25519 half alone, or with a half by another key.
    const halfless = ownCopy(replaced, me.privateKey, root, null);
    const otherHalf = ownCopy(replaced, me.privateKey, root, sodium.randombytes_buf(32));
    expect(keepRetiredPersonalCopies(ME, [forged, elsewhere, halfless, otherHalf])).toBe(0);
    expect(openLocationPayload(SELF_CIRCLE_ID, fixUnder(replaced), null)).toBeNull();

    clearAllKeys();
    importPrivateKey(b64(sodium.crypto_box_keypair().privateKey));
    expect(keepRetiredPersonalCopies(ME, [ownCopy(replaced)]), 'no real signing key: not checked yet').toBeNull();
  });
});
