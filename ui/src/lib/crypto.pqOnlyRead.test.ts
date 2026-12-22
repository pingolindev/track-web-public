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

// A copy of a key from a member whose post-quantum-only statement this browser has kept counts
// only as a seal signed by both halves, the ML-DSA half under the key kept with the statement.
// Their classical wrap is not taken for a key this browser does not hold yet; a version it
// already holds with the same bytes is the re-import it always was. And a writer seals to them
// only under the X-Wing key kept.
//
// Real libsodium, real noble ML-DSA, an in-memory Storage.

import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { blake3 } from '@noble/hashes/blake3';
import {
  initCrypto, importPrivateKey, importSigningPrivateKey, installPqRoot, clearAllKeys, storeCircleKey,
  sealCircleKeyForMember, pinMemberKeys, pinMemberMldsaKey, keepMemberPqOnly, memberPqOnly, CircleKeyRefusedError,
  loadPinnedKeysFromStorage, ensureMlDsa, getMyPublicKeyHex, signWrap, getPinnedMldsaKey,
  heldMemberKey, keepOwnPqOnly, membershipStatementDigest, getPinnedKeys, getIdentityPin,
  ownStatementHalf, signOwnPqOnlyStatement, ownPqOnly,
  DOMAIN_CIRCLE_MEMBER_WRAP, DOMAIN_ROTATION_MEMBER_WRAP,
  type EncryptedData,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';
import { encodeStatement, verifyStatementHex } from './membershipStatement';
import {
  accountKemKeyStatement, circleKeyWrapAad, deriveXWingSeed, openFromXWing, sealToXWing, xwingPublicKey, xwingWrapSignatureDigest,
  CIRCLE_KEY_WRAP_XWING_CONTEXT, DOMAIN_ROTATION_MEMBER_WRAP_XWING,
} from './pqSeal';
import { accountPqKeysStatement, accountPqOnlyStatement, accountPqOnlyVerify, deriveMlDsaSeed, hybridSign, mlDsaPublicKey, mlDsaSign, mlDsaVerify } from './pqSign';
import { keptKey } from './pqOnlyKept';

const ME = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';
const CIRCLE = 'aaaaaaaa-0000-4000-8000-000000000002';
const OTHER = '33333333-3333-4333-8333-333333333333';
const ELSEWHERE = 'bbbbbbbb-0000-4000-8000-000000000009';

let backing = new Map<string, string>();
function installStorage() {
  const make = (m: Map<string, string>): Storage => ({
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    removeItem: (k: string) => { m.delete(k); },
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
  });
  backing = new Map();
  (globalThis as { localStorage?: Storage }).localStorage = make(backing);
  (globalThis as { sessionStorage?: Storage }).sessionStorage = make(new Map());
}

let sodium: typeof import('libsodium-wrappers-sumo').default;
const b64 = (b: Uint8Array) => sodium.to_base64(b, sodium.base64_variants.ORIGINAL);
const hex = (b: Uint8Array) => sodium.to_hex(b);
const uuidBytes = (id: string) => Uint8Array.from(Buffer.from(id.replace(/-/g, ''), 'hex'));
let root: Uint8Array;
let mySeed: string;
let bobSeed: string;
const bob: { sharing: Uint8Array; signing: { publicKey: Uint8Array; privateKey: Uint8Array }; root: Uint8Array } = {
  sharing: new Uint8Array(),
  signing: { publicKey: new Uint8Array(), privateKey: new Uint8Array() },
  root: new Uint8Array(32).fill(5),
};

beforeAll(async () => {
  installStorage();
  await initCrypto();
  sodium = (await import('libsodium-wrappers-sumo')).default;
  await sodium.ready;
  await ensureMlDsa();
});

beforeEach(() => {
  installStorage();
  clearAllKeys();
  importPrivateKey(b64(sodium.crypto_box_keypair().privateKey));
  mySeed = generateSigningKeypair().secretSeedBase64;
  importSigningPrivateKey(mySeed);
  loadPinnedKeysFromStorage(ME);
  root = sodium.randombytes_buf(32);
  const clientKey = sodium.randombytes_buf(32);
  const nonce = sodium.randombytes_buf(24);
  expect(installPqRoot(b64(clientKey), b64(sodium.crypto_secretbox_easy(root, nonce, clientKey)), b64(nonce))).toBe(true);
  bob.sharing = sodium.crypto_box_keypair().publicKey;
  const seed = sodium.randombytes_buf(32);
  bobSeed = b64(seed);
  bob.signing = sodium.crypto_sign_seed_keypair(seed);
});

const bobKem = () => xwingPublicKey(sodium, deriveXWingSeed(bob.root));
const bobMldsa = () => mlDsaPublicKey(deriveMlDsaSeed(bob.root));

/** Bob pinned in the circle with all four keys, as the roster and the ML-DSA pass leave him. */
async function pinBob() {
  pinMemberKeys(CIRCLE, BOB, hex(bob.sharing), hex(bob.signing.publicKey));
  const pair = hybridSign(sodium, bob.signing.privateKey, deriveMlDsaSeed(bob.root), accountPqKeysStatement(BOB, bob.sharing, bobKem(), bobMldsa()));
  expect(await pinMemberMldsaKey(CIRCLE, BOB, {
    sharingPubkeyHex: hex(bob.sharing), signingPubkeyHex: hex(bob.signing.publicKey), kemPubkeyHex: hex(bobKem()),
    mldsaPubkeyHex: hex(bobMldsa()), pqKeysSignatureHex: hex(pair.ed25519), pqKeysMldsaSignatureHex: hex(pair.mldsa),
  })).toBe('NewPinning');
}

/** Bob's post-quantum-only statement for Track, verified and kept by this browser. */
async function keepBobsStatement() {
  const pair = hybridSign(sodium, bob.signing.privateKey, deriveMlDsaSeed(bob.root), accountPqOnlyStatement('track', BOB, bob.sharing, bobKem(), bobMldsa()));
  await expect(keepMemberPqOnly(CIRCLE, BOB, { signatureHex: hex(pair.ed25519), mldsaSignatureHex: hex(pair.mldsa) })).resolves.toBe('kept');
}

/** `key` in Bob's classical wrap to this account at `version`, signed with his Ed25519 key. */
function wrapped(key: Uint8Array, version = 1) {
  const eph = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(eph.privateKey, sodium.from_hex(getMyPublicKeyHex()));
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const nonce = sodium.randombytes_buf(24);
  const encryptedKey: EncryptedData = {
    nonce: hex(nonce), ciphertext: hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(key, null, null, nonce, wrapping)),
  };
  importSigningPrivateKey(bobSeed);
  let wrapSignatureHex: string;
  try {
    wrapSignatureHex = signWrap({
      domain: DOMAIN_ROTATION_MEMBER_WRAP, senderUserId: BOB, recipientUserId: ME, circleId: CIRCLE, placeId: '',
      keyVersion: version, ephemeralPubkeyHex: hex(eph.publicKey), wrapNonceHex: encryptedKey.nonce, wrapCiphertextHex: encryptedKey.ciphertext,
    });
  } finally {
    importSigningPrivateKey(mySeed);
  }
  return { encryptedKey, eph: hex(eph.publicKey), wrapSignatureHex };
}

/** `key` sealed to this tab's X-Wing key by Bob at `version`: his Ed25519 signature and, unless left out or spoilt, his ML-DSA half. */
function sealed(key: Uint8Array, o: { version?: number; mldsaRoot?: Uint8Array; noHalf?: boolean } = {}) {
  const version = o.version ?? 1;
  const kem = xwingPublicKey(sodium, deriveXWingSeed(root));
  const seal = sealToXWing(sodium, kem, key, CIRCLE_KEY_WRAP_XWING_CONTEXT, circleKeyWrapAad(uuidBytes(CIRCLE), version, uuidBytes(ME)));
  const digest = xwingWrapSignatureDigest(DOMAIN_ROTATION_MEMBER_WRAP_XWING, uuidBytes(BOB), uuidBytes(ME), uuidBytes(CIRCLE), null, version, seal, kem);
  return {
    pqWrapHex: hex(seal),
    pqWrapSignatureHex: hex(sodium.crypto_sign_detached(digest, bob.signing.privateKey)),
    ...(o.noHalf ? {} : { pqWrapSignatureMldsaHex: hex(mlDsaSign(deriveMlDsaSeed(o.mldsaRoot ?? bob.root), digest)) }),
  };
}

const store = (
  wrap: ReturnType<typeof wrapped> | null, seal: Partial<ReturnType<typeof sealed>> = {}, version = 1, persist = true,
) => storeCircleKey(CIRCLE, wrap?.encryptedKey ?? null, wrap?.eph ?? null, {
  senderUserId: BOB, recipientUserId: ME, keyVersion: version, persist,
  ...(wrap ? { wrapSignatureHex: wrap.wrapSignatureHex } : {}), ...seal,
});

/** The key held for CIRCLE at version 1, read back through this tab's own seal of it. */
function held(): string | null {
  const own = sealCircleKeyForMember({
    heldUnder: CIRCLE, circleId: CIRCLE, senderUserId: ME, recipientUserId: ME, keyVersion: 1,
    domain: DOMAIN_CIRCLE_MEMBER_WRAP, self: true,
  });
  if (!own) return null;
  const opened = openFromXWing(sodium, deriveXWingSeed(root), sodium.from_hex(own.pqWrapHex), CIRCLE_KEY_WRAP_XWING_CONTEXT,
    circleKeyWrapAad(uuidBytes(CIRCLE), 1, uuidBytes(ME)));
  return opened ? hex(opened) : null;
}

describe('a key copy from a member whose post-quantum-only statement is kept', () => {
  it('before the statement is kept, their classical wrap is taken as it always was', async () => {
    await pinBob();
    const key = sodium.randombytes_buf(32);
    expect(store(wrapped(key))).toBe('stored');
    expect(held()).toBe(hex(key));
  });

  it('is not taken from their classical wrap, alone or beside a seal with one half', async () => {
    await pinBob();
    await keepBobsStatement();
    const key = sodium.randombytes_buf(32);
    expect(() => store(wrapped(key))).toThrow(/post-quantum only/);
    expect(() => store(wrapped(key), sealed(key, { noHalf: true }))).toThrow(CircleKeyRefusedError);
    // Nor a seal alone with one half, or with a half by another ML-DSA key.
    expect(() => store(null, sealed(key, { noHalf: true }))).toThrow(CircleKeyRefusedError);
    expect(() => store(null, sealed(key, { mldsaRoot: new Uint8Array(32).fill(9) }))).toThrow(CircleKeyRefusedError);
    expect(() => store(wrapped(key), sealed(key, { mldsaRoot: new Uint8Array(32).fill(9) }))).toThrow(CircleKeyRefusedError);
    expect(held()).toBeNull();
    // The refusal is not "refresh the roster and try again": the caller asks for access instead.
    try {
      store(wrapped(key));
    } catch (e) {
      expect(e instanceof CircleKeyRefusedError && e.retryAfterRoster).toBe(false);
    }
  });

  it('is taken from a seal signed by both halves, alone or beside their wrap', async () => {
    await pinBob();
    await keepBobsStatement();
    const key = sodium.randombytes_buf(32);
    expect(store(null, sealed(key), 1, false)).toBe('stored');
    expect(store(wrapped(key), sealed(key))).toBe('stored');
    expect(held()).toBe(hex(key));
  });

  it('a version already held with the same bytes is not judged again: what they wrote before still opens', async () => {
    await pinBob();
    const key = sodium.randombytes_buf(32);
    const before = wrapped(key);
    expect(store(before)).toBe('stored');
    await keepBobsStatement();
    // The same stored copy, served again on the next load.
    expect(store(before)).toBe('stored');
    expect(held()).toBe(hex(key));
    // Another key under the same version, classical: refused twice over (held with other bytes).
    expect(() => store(wrapped(sodium.randombytes_buf(32)))).toThrow(CircleKeyRefusedError);
    // A new version from them, classical: not held yet, so refused.
    expect(() => store(wrapped(sodium.randombytes_buf(32), 2), {}, 2)).toThrow(/post-quantum only/);
    // And as a paired seal: taken.
    const next = sodium.randombytes_buf(32);
    expect(store(null, sealed(next, { version: 2 }), 2)).toBe('stored');
  });

  it('the half is checked under the ML-DSA key kept with the statement, whatever is pinned since', async () => {
    await pinBob();
    await keepBobsStatement();
    const kept = memberPqOnly(CIRCLE, BOB);
    expect(kept.state === 'kept' && kept.identity.mldsaPubkeyHex).toBe(hex(bobMldsa()));
    // The stored pins lose Bob's ML-DSA key (a build that drops fields it does not know rewrote
    // them): for a member with no statement kept, the Ed25519 half would then decide alone and a
    // half by any ML-DSA key would pass. Here the kept key still decides.
    const pinsKey = `pingolin.pinned_keys.${ME}`;
    const pins = JSON.parse(backing.get(pinsKey)!) as Record<string, Record<string, unknown>>;
    let dropped = 0;
    for (const record of Object.values(pins)) {
      if (record && typeof record === 'object' && 'mldsaPubkeyHex' in record) {
        delete record.mldsaPubkeyHex;
        delete record.kemPubkeyHex;
        dropped++;
      }
    }
    expect(dropped).toBeGreaterThan(0);
    backing.set(pinsKey, JSON.stringify(pins));
    loadPinnedKeysFromStorage(OTHER);
    loadPinnedKeysFromStorage(ME);
    expect(getPinnedMldsaKey(CIRCLE, BOB)).toBeNull();
    expect(memberPqOnly(CIRCLE, BOB).state).toBe('kept');
    const key = sodium.randombytes_buf(32);
    expect(() => store(null, sealed(key, { mldsaRoot: new Uint8Array(32).fill(9) }))).toThrow(CircleKeyRefusedError);
    expect(() => store(null, sealed(key, { noHalf: true }))).toThrow(CircleKeyRefusedError);
    expect(store(null, sealed(key))).toBe('stored');
  });

  it('an entry that does not read holds them all the same, under the ML-DSA key pinned for them', async () => {
    await pinBob();
    backing.set(keptKey(ME, BOB, hex(bob.signing.publicKey))!, '{"half":"an entry"');
    expect(memberPqOnly(CIRCLE, BOB)).toEqual({ state: 'unreadable' });
    const key = sodium.randombytes_buf(32);
    expect(() => store(wrapped(key))).toThrow(/post-quantum only/);
    expect(() => store(null, sealed(key, { noHalf: true }))).toThrow(CircleKeyRefusedError);
    expect(store(null, sealed(key))).toBe('stored');
  });
});

describe('a seal to a member whose statement is kept', () => {
  const sealForBob = (kem: Uint8Array) => {
    const statement = sodium.crypto_sign_detached(accountKemKeyStatement(BOB, bob.sharing, kem), bob.signing.privateKey);
    return sealCircleKeyForMember({
      heldUnder: CIRCLE, circleId: CIRCLE, senderUserId: ME, recipientUserId: BOB, keyVersion: 1, domain: DOMAIN_CIRCLE_MEMBER_WRAP, self: false,
      recipientSharingHex: hex(bob.sharing), recipientSigningHex: hex(bob.signing.publicKey),
      recipientKemHex: hex(kem), kemStatementSignatureHex: hex(statement),
    });
  };

  it('goes only to the X-Wing key the statement named; an entry that does not read gets none', async () => {
    await pinBob();
    expect(store(wrapped(sodium.randombytes_buf(32)))).toBe('stored');
    await keepBobsStatement();
    expect(sealForBob(bobKem())).not.toBeNull();
    const other = xwingPublicKey(sodium, deriveXWingSeed(new Uint8Array(32).fill(7)));
    expect(sealForBob(other)).toBeNull();
    backing.set(keptKey(ME, BOB, hex(bob.signing.publicKey))!, 'not json');
    expect(sealForBob(bobKem())).toBeNull();
  });
});

// From a member whose statement is kept, a membership statement counts only as a pair, under the
// ML-DSA key kept with the statement. The record engine asks the same lookup for their heads and
// records (lib/refreshImport.test.ts).
describe("statements of a member whose statement is kept", () => {
  /** A statement signed with `signer`'s Ed25519 key as `signerId`, and its ML-DSA half by `mldsaRoot`'s key. */
  const statementBy = (signerId: string, signingPrivateKey: Uint8Array, mldsaRoot: Uint8Array, circleId = CIRCLE) => {
    const now = Math.floor(Date.now() / 1000);
    const bytes = encodeStatement({
      kind: 2, circleId, statementId: '44444444-4444-4444-8444-444444444444', signerUserId: signerId,
      issuedAt: now, expiresAt: now + 7 * 86400, atVersion: 1, subjectEmail: 'zoe@example.test',
    } as Parameters<typeof encodeStatement>[0]);
    const digest = membershipStatementDigest(bytes);
    return {
      statementHex: hex(bytes), signatureHex: hex(sodium.crypto_sign_detached(digest, signingPrivateKey)),
      half: hex(mlDsaSign(deriveMlDsaSeed(mldsaRoot), digest)),
    };
  };

  it('who is held, and under which ML-DSA key', async () => {
    expect(heldMemberKey(CIRCLE, BOB, bob.signing.publicKey), 'nobody pinned').toBeNull();
    await pinBob();
    expect(heldMemberKey(CIRCLE, BOB, bob.signing.publicKey), 'nothing kept').toBeNull();
    await keepBobsStatement();
    expect(hex(heldMemberKey(CIRCLE, BOB, bob.signing.publicKey)!.key!)).toBe(hex(bobMldsa()));
    expect(heldMemberKey(CIRCLE, BOB, sodium.crypto_sign_keypair().publicKey), 'another signing key than the one kept for').toBeNull();
    // A circle he is not pinned in: the statement is kept for the identity, so he is held there too.
    expect(hex(heldMemberKey(ELSEWHERE, BOB, bob.signing.publicKey)!.key!)).toBe(hex(bobMldsa()));
    expect(heldMemberKey(CIRCLE, OTHER, bob.signing.publicKey), 'another member').toBeNull();
    // An entry that does not read: held all the same, under the key pinned for them.
    backing.set(keptKey(ME, BOB, hex(bob.signing.publicKey))!, 'not json');
    expect(hex(heldMemberKey(CIRCLE, BOB, bob.signing.publicKey)!.key!)).toBe(getPinnedMldsaKey(CIRCLE, BOB));
  });

  it('a statement of theirs verifies only as a pair, under the kept key', async () => {
    await pinBob();
    const signer = hex(bob.signing.publicKey);
    const theirs = statementBy(BOB, bob.signing.privateKey, bob.root);
    const byAnother = statementBy(BOB, bob.signing.privateKey, new Uint8Array(32).fill(9));
    // Nothing kept: the Ed25519 signature decides when no half is served, as before.
    expect(verifyStatementHex(theirs.statementHex, theirs.signatureHex, signer)).toBe(true);
    expect(verifyStatementHex(theirs.statementHex, theirs.signatureHex, signer, theirs.half)).toBe(true);
    await keepBobsStatement();
    expect(verifyStatementHex(theirs.statementHex, theirs.signatureHex, signer), 'one half').toBe(false);
    expect(verifyStatementHex(theirs.statementHex, theirs.signatureHex, signer, ''), 'an empty half').toBe(false);
    expect(verifyStatementHex(theirs.statementHex, theirs.signatureHex, signer, theirs.half)).toBe(true);
    expect(verifyStatementHex(byAnother.statementHex, byAnother.signatureHex, signer, byAnother.half), "another key's half").toBe(false);
    // His invitation into a circle he is not pinned in yet is checked under the identity pin's
    // key, as the invitation check does: there too only the pair verifies.
    const into = statementBy(BOB, bob.signing.privateKey, bob.root, ELSEWHERE);
    const intoByAnother = statementBy(BOB, bob.signing.privateKey, new Uint8Array(32).fill(9), ELSEWHERE);
    expect(getPinnedKeys(ELSEWHERE, BOB), 'not pinned in that circle').toBeNull();
    expect(getIdentityPin(BOB)?.signingPubkeyHex).toBe(signer);
    expect(verifyStatementHex(into.statementHex, into.signatureHex, signer), 'a new circle: one half').toBe(false);
    expect(verifyStatementHex(into.statementHex, into.signatureHex, signer, into.half), 'a new circle: the pair').toBe(true);
    expect(verifyStatementHex(intoByAnother.statementHex, intoByAnother.signatureHex, signer, intoByAnother.half)).toBe(false);
    // An entry that does not read: only a pair, under the ML-DSA key pinned for them.
    backing.set(keptKey(ME, BOB, hex(bob.signing.publicKey))!, 'not json');
    expect(verifyStatementHex(theirs.statementHex, theirs.signatureHex, signer)).toBe(false);
    expect(verifyStatementHex(theirs.statementHex, theirs.signatureHex, signer, theirs.half)).toBe(true);
    // And in the circle where no ML-DSA key is pinned for him, nothing of his counts.
    expect(verifyStatementHex(into.statementHex, into.signatureHex, signer, into.half), 'unreadable, no key pinned there').toBe(false);
  });

  it("this account's own statements verify only as pairs once its own statement is kept", async () => {
    const mine = sodium.crypto_sign_seed_keypair(sodium.from_base64(mySeed, sodium.base64_variants.ORIGINAL));
    const own = statementBy(ME, mine.privateKey, root);
    const signer = hex(mine.publicKey);
    expect(verifyStatementHex(own.statementHex, own.signatureHex, signer), 'before: one half').toBe(true);
    const sharing = sodium.from_hex(getMyPublicKeyHex());
    const kem = xwingPublicKey(sodium, deriveXWingSeed(root));
    const mldsa = mlDsaPublicKey(deriveMlDsaSeed(root));
    const pair = hybridSign(sodium, mine.privateKey, deriveMlDsaSeed(root), accountPqOnlyStatement('track', ME, sharing, kem, mldsa));
    await expect(keepOwnPqOnly(ME, { signatureB64: b64(pair.ed25519), mldsaSignatureB64: b64(pair.mldsa) })).resolves.toBe('kept');
    expect(verifyStatementHex(own.statementHex, own.signatureHex, signer), 'kept: one half').toBe(false);
    expect(verifyStatementHex(own.statementHex, own.signatureHex, signer, own.half)).toBe(true);
  });
});

describe('what this account signs before it publishes its post-quantum-only statement', () => {
  const mine = () => sodium.crypto_sign_seed_keypair(sodium.from_base64(mySeed, sodium.base64_variants.ORIGINAL));
  const ownKeys = () => ({
    sharing: sodium.from_hex(getMyPublicKeyHex()),
    kem: xwingPublicKey(sodium, deriveXWingSeed(root)),
    mldsa: mlDsaPublicKey(deriveMlDsaSeed(root)),
  });
  /** An invitation to an address signed by `signingPrivateKey` alone, naming `signerId` as its signer. */
  const statementBy = (signerId: string, signingPrivateKey: Uint8Array) => {
    const now = Math.floor(Date.now() / 1000);
    const bytes = encodeStatement({
      kind: 2, circleId: CIRCLE, statementId: '44444444-4444-4444-8444-444444444444', signerUserId: signerId,
      issuedAt: now, expiresAt: now + 7 * 86400, atVersion: 1, subjectEmail: 'zoe@example.test',
    } as Parameters<typeof encodeStatement>[0]);
    return { statementHex: hex(bytes), signatureHex: hex(sodium.crypto_sign_detached(membershipStatementDigest(bytes), signingPrivateKey)) };
  };
  /** The same account's keys loaded again, without its root (a tab the account site gave none). */
  const withoutRoot = () => {
    clearAllKeys();
    importPrivateKey(b64(sodium.crypto_box_keypair().privateKey));
    importSigningPrivateKey(mySeed);
  };

  it('its statement for Track verifies under its own four keys, and is what keepOwnPqOnly keeps', async () => {
    const signed = await signOwnPqOnlyStatement(ME);
    expect(signed).not.toBeNull();
    const { sharing, kem, mldsa } = ownKeys();
    const pair = {
      ed25519: sodium.from_base64(signed!.signatureB64, sodium.base64_variants.ORIGINAL),
      mldsa: sodium.from_base64(signed!.mldsaSignatureB64, sodium.base64_variants.ORIGINAL),
    };
    expect(accountPqOnlyVerify(sodium, 'track', ME, sharing, kem, mldsa, mine().publicKey, pair)).toBe(true);
    expect(accountPqOnlyVerify(sodium, 'note', ME, sharing, kem, mldsa, mine().publicKey, pair), 'Track only').toBe(false);
    expect(accountPqOnlyVerify(sodium, 'track', BOB, sharing, kem, mldsa, mine().publicKey, pair), 'this account only').toBe(false);
    // Signing keeps nothing: the statement is kept only from what /auth/me serves back.
    expect(ownPqOnly(ME).state).toBe('none');
    await expect(keepOwnPqOnly(ME, signed!)).resolves.toBe('kept');
    expect(ownPqOnly(ME).state).toBe('kept');
  });

  it('nothing is signed without the root, with a stand-in signing key, or for an id that is no account', async () => {
    expect(await signOwnPqOnlyStatement('not-an-id')).toBeNull();
    withoutRoot();
    expect(await signOwnPqOnlyStatement(ME)).toBeNull();
  });

  it('a statement this account signed with one half gains the half its ML-DSA key makes over the same bytes', () => {
    const own = statementBy(ME, mine().privateKey);
    const half = ownStatementHalf(own.statementHex, own.signatureHex);
    expect(half).not.toBeNull();
    const bytes = sodium.from_hex(own.statementHex);
    expect(mlDsaVerify(ownKeys().mldsa, membershipStatementDigest(bytes), sodium.from_hex(half!))).toBe(true);
    // The pair is what every reader checks, this account's own page included.
    expect(verifyStatementHex(own.statementHex, own.signatureHex, hex(mine().publicKey), half!)).toBe(true);
  });

  it('nothing is added to a statement another key signed, one whose signature fails, or without the root', () => {
    // Another member's statement, and this account's from before a password reset (another signing key).
    const bobs = statementBy(BOB, bob.signing.privateKey);
    expect(ownStatementHalf(bobs.statementHex, bobs.signatureHex), "another member's").toBeNull();
    const before = statementBy(ME, sodium.crypto_sign_keypair().privateKey);
    expect(ownStatementHalf(before.statementHex, before.signatureHex), 'under a signing key this account had before').toBeNull();
    // The right signer and a signature over other bytes.
    const own = statementBy(ME, mine().privateKey);
    const other = statementBy(BOB, mine().privateKey);
    expect(ownStatementHalf(own.statementHex, other.signatureHex), 'a signature over another statement').toBeNull();
    expect(ownStatementHalf('zz', own.signatureHex), 'not hex').toBeNull();
    withoutRoot();
    expect(ownStatementHalf(own.statementHex, own.signatureHex), 'no root').toBeNull();
  });
});
