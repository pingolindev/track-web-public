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
  initCrypto, importPrivateKey, importSigningPrivateKey, installPqRoot, loadPinnedKeysFromStorage, pinMemberKeys,
  approveMemberKeyChange, pinMemberMldsaKey, keepMemberPqOnly, memberPqOnly, keepOwnPqOnly, ownPqOnly, clearAllKeys,
  memberHeldToSeals, ownHeldToPairs, thisAccountHeldToPairs, PAIR_NOT_MADE, prepareCircleCreation, recordMaterial,
} from './crypto';
import { signInvitationToAccount } from './membershipStatement';
import {
  accountPqKeysStatement, accountPqOnlyStatement, deriveMlDsaSeed, hybridSign, mlDsaPublicKey, type PqOnlyProduct,
} from './pqSign';
import { deriveXWingSeed, xwingPublicKey } from './pqSeal';
import { keptKey } from './pqOnlyKept';

/**
 * A member's post-quantum-only statement is kept only after it verifies under the keys this
 * browser pinned for them, all four; what is kept is that identity, apart from the pins, and it
 * stays through everything that rewrites the pins. The account's own statement is verified under
 * the keys the browser holds itself.
 *
 * Real libsodium, real noble ML-DSA, an in-memory Storage.
 */

const ME = 'abcdef12-3456-4789-abcd-ef0123456789';
const OTHER_ACCOUNT = '0f0f0f0f-1111-4222-8333-444455556666';
const BOB = 'b0b0b0b0-aaaa-4bbb-8ccc-dddddddddddd';
const CIRCLE = 'c1c1e0ab-0000-4000-8000-000000000001';
const OTHER_CIRCLE = 'c1c1e0ab-0000-4000-8000-000000000002';

function installStorage() {
  const backing = new Map<string, string>();
  const store = (m: Map<string, string>): Storage => ({
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    removeItem: (k: string) => { m.delete(k); },
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
  });
  (globalThis as { localStorage?: Storage }).localStorage = store(backing);
  (globalThis as { sessionStorage?: Storage }).sessionStorage = store(new Map());
  return backing;
}

let sodium: typeof import('libsodium-wrappers-sumo').default;
let backing: Map<string, string>;
const hex = (b: Uint8Array) => sodium.to_hex(b);
const b64 = (b: Uint8Array) => sodium.to_base64(b, sodium.base64_variants.ORIGINAL);

/** An identity: sharing key, signing key pair, post-quantum root. */
function identity(rootByte: number) {
  return { sharing: sodium.crypto_box_keypair(), signing: sodium.crypto_sign_keypair(), root: new Uint8Array(32).fill(rootByte) };
}
type Identity = ReturnType<typeof identity>;
const kemOf = (who: Identity) => xwingPublicKey(sodium, deriveXWingSeed(who.root));
const mldsaOf = (who: Identity) => mlDsaPublicKey(deriveMlDsaSeed(who.root));

/** The account's key statement as auth serves it for `userId`. */
function keyStatement(userId: string, who: Identity) {
  const pair = hybridSign(sodium, who.signing.privateKey, deriveMlDsaSeed(who.root),
    accountPqKeysStatement(userId, who.sharing.publicKey, kemOf(who), mldsaOf(who)));
  return {
    sharingPubkeyHex: hex(who.sharing.publicKey), signingPubkeyHex: hex(who.signing.publicKey), kemPubkeyHex: hex(kemOf(who)),
    mldsaPubkeyHex: hex(mldsaOf(who)), pqKeysSignatureHex: hex(pair.ed25519), pqKeysMldsaSignatureHex: hex(pair.mldsa),
  };
}

/** `who`'s post-quantum-only statement for `product` as account `userId`, both halves. */
function statement(userId: string, who: Identity, product: PqOnlyProduct = 'track') {
  return hybridSign(sodium, who.signing.privateKey, deriveMlDsaSeed(who.root),
    accountPqOnlyStatement(product, userId, who.sharing.publicKey, kemOf(who), mldsaOf(who)));
}
const servedHex = (pair: { ed25519: Uint8Array; mldsa: Uint8Array }) => ({ signatureHex: hex(pair.ed25519), mldsaSignatureHex: hex(pair.mldsa) });
const servedB64 = (pair: { ed25519: Uint8Array; mldsa: Uint8Array }) => ({ signatureB64: b64(pair.ed25519), mldsaSignatureB64: b64(pair.mldsa) });

/** Pins Bob's classical keys and his ML-DSA and X-Wing keys in `circle`. */
async function pinWhole(circle: string, bob: Identity) {
  const keys = keyStatement(BOB, bob);
  pinMemberKeys(circle, BOB, keys.sharingPubkeyHex, keys.signingPubkeyHex);
  await pinMemberMldsaKey(circle, BOB, keys);
}

let me: Identity;

beforeAll(async () => {
  backing = installStorage();
  await initCrypto();
  sodium = (await import('libsodium-wrappers-sumo')).default;
  await sodium.ready;
});

beforeEach(() => {
  backing.clear();
  clearAllKeys();
  me = identity(1);
  importPrivateKey(b64(me.sharing.privateKey));
  importSigningPrivateKey(b64(me.signing.privateKey.slice(0, 32)));
  const clientKey = sodium.randombytes_buf(32);
  const nonce = sodium.randombytes_buf(24);
  expect(installPqRoot(b64(clientKey), b64(sodium.crypto_secretbox_easy(me.root, nonce, clientKey)), b64(nonce))).toBe(true);
  loadPinnedKeysFromStorage(OTHER_ACCOUNT);
  loadPinnedKeysFromStorage(ME);
});

describe("a member's post-quantum-only statement, kept", () => {
  it('is kept once it verifies under the four keys pinned for them, with those keys', async () => {
    const bob = identity(9);
    expect(memberPqOnly(CIRCLE, BOB)).toEqual({ state: 'none' });
    await pinWhole(CIRCLE, bob);
    expect(memberPqOnly(CIRCLE, BOB)).toEqual({ state: 'none' });

    await expect(keepMemberPqOnly(CIRCLE, BOB, servedHex(statement(BOB, bob)))).resolves.toBe('kept');
    const kept = memberPqOnly(CIRCLE, BOB);
    expect(kept.state).toBe('kept');
    expect(kept.state === 'kept' && kept.identity).toMatchObject({
      sharingPubkeyHex: hex(bob.sharing.publicKey), kemPubkeyHex: hex(kemOf(bob)), mldsaPubkeyHex: hex(mldsaOf(bob)),
    });
    expect(backing.has(keptKey(ME, BOB, hex(bob.signing.publicKey))!)).toBe(true);
    // Served again (ML-DSA signatures differ each time): already kept, nothing changes.
    await expect(keepMemberPqOnly(CIRCLE, BOB, servedHex(statement(BOB, bob)))).resolves.toBe('already');
  });

  it('is not kept without the pins: no pin, classical keys only, or a change waiting for approval', async () => {
    const bob = identity(9);
    const said = servedHex(statement(BOB, bob));
    await expect(keepMemberPqOnly(CIRCLE, BOB, said)).resolves.toBe('not-pinned');
    const keys = keyStatement(BOB, bob);
    pinMemberKeys(CIRCLE, BOB, keys.sharingPubkeyHex, keys.signingPubkeyHex);
    await expect(keepMemberPqOnly(CIRCLE, BOB, said), 'no ML-DSA key pinned yet').resolves.toBe('not-pinned');
    await pinMemberMldsaKey(CIRCLE, BOB, keys);
    // Pinned in one circle says nothing in a circle where the member is not pinned.
    await expect(keepMemberPqOnly(OTHER_CIRCLE, BOB, said)).resolves.toBe('not-pinned');
    expect(backing.has(keptKey(ME, BOB, hex(bob.signing.publicKey))!)).toBe(false);
    await expect(keepMemberPqOnly(CIRCLE, BOB, said)).resolves.toBe('kept');
  });

  it('is not kept unless it is THEIR statement for Track: another product, account, identity, or a spoilt half', async () => {
    const bob = identity(9);
    await pinWhole(CIRCLE, bob);
    const refused = async (pair: { ed25519: Uint8Array; mldsa: Uint8Array }, why: string) => {
      await expect(keepMemberPqOnly(CIRCLE, BOB, servedHex(pair)), why).resolves.toBe('not-verified');
    };
    await refused(statement(BOB, bob, 'note'), "Note's statement");
    await refused(statement(ME, bob), 'signed as another account');
    // Signed by keys the server could serve but this browser never pinned: a whole other identity,
    // and Bob's own signing key over another root's post-quantum keys.
    await refused(statement(BOB, identity(10)), 'another identity');
    await refused(statement(BOB, { ...bob, root: new Uint8Array(32).fill(11) }), 'other post-quantum keys under the pinned signing key');
    const good = statement(BOB, bob);
    await refused({ ed25519: good.ed25519, mldsa: good.mldsa.map((b, i) => (i === 7 ? b ^ 1 : b)) }, 'ML-DSA half spoilt');
    await refused({ ed25519: good.ed25519.map((b, i) => (i === 7 ? b ^ 1 : b)), mldsa: good.mldsa }, 'Ed25519 half spoilt');
    await refused({ ed25519: good.ed25519, mldsa: new Uint8Array(0) }, 'the Ed25519 half alone');
    await expect(keepMemberPqOnly(CIRCLE, BOB, { signatureHex: 'zz', mldsaSignatureHex: hex(good.mldsa) })).resolves.toBe('not-verified');
    // The key statement, signed by the same two keys, is not this statement.
    const keys = keyStatement(BOB, bob);
    await expect(keepMemberPqOnly(CIRCLE, BOB, { signatureHex: keys.pqKeysSignatureHex, mldsaSignatureHex: keys.pqKeysMldsaSignatureHex }))
      .resolves.toBe('not-verified');
    expect(memberPqOnly(CIRCLE, BOB)).toEqual({ state: 'none' });
    expect([...backing.keys()].filter((k) => k.startsWith('pingolin.pq_only.'))).toEqual([]);
  });

  it('stays through a reload and through whatever rewrites the pins, and counts in every circle that pins the same identity', async () => {
    const bob = identity(9);
    await pinWhole(CIRCLE, bob);
    await expect(keepMemberPqOnly(CIRCLE, BOB, servedHex(statement(BOB, bob)))).resolves.toBe('kept');

    // Another tab's copy of the pins, from before: written whole over the stored blob.
    const pinsKey = [...backing.keys()].find((k) => k.startsWith('pingolin.pinned_keys.'))!;
    const stalePins = JSON.parse(backing.get(pinsKey)!);
    for (const record of Object.values(stalePins) as Array<Record<string, unknown>>) {
      delete record.mldsaPubkeyHex;
      delete record.kemPubkeyHex;
    }
    backing.set(pinsKey, JSON.stringify(stalePins));
    loadPinnedKeysFromStorage(OTHER_ACCOUNT);
    loadPinnedKeysFromStorage(ME);
    expect(memberPqOnly(CIRCLE, BOB).state, 'the pins lost their post-quantum keys; the kept fact did not').toBe('kept');

    // The same person met in another circle on the same keys.
    const keys = keyStatement(BOB, bob);
    pinMemberKeys(OTHER_CIRCLE, BOB, keys.sharingPubkeyHex, keys.signingPubkeyHex);
    expect(memberPqOnly(OTHER_CIRCLE, BOB).state).toBe('kept');
    // Another signed-in account on this browser has kept nothing.
    loadPinnedKeysFromStorage(OTHER_ACCOUNT);
    pinMemberKeys(CIRCLE, BOB, keys.sharingPubkeyHex, keys.signingPubkeyHex);
    expect(memberPqOnly(CIRCLE, BOB)).toEqual({ state: 'none' });
  });

  it('goes only with the identity: after an approved key change the new keys have made no statement, and the old entry is not removed', async () => {
    const bob = identity(9);
    await pinWhole(CIRCLE, bob);
    await expect(keepMemberPqOnly(CIRCLE, BOB, servedHex(statement(BOB, bob)))).resolves.toBe('kept');
    const oldEntry = keptKey(ME, BOB, hex(bob.signing.publicKey))!;

    const next = identity(12);
    approveMemberKeyChange(CIRCLE, BOB, hex(next.sharing.publicKey), hex(next.signing.publicKey));
    expect(memberPqOnly(CIRCLE, BOB)).toEqual({ state: 'none' });
    expect(backing.has(oldEntry), 'nothing removes a kept entry').toBe(true);
    // The old identity's statement does not verify for the new keys.
    await pinMemberMldsaKey(CIRCLE, BOB, keyStatement(BOB, next));
    await expect(keepMemberPqOnly(CIRCLE, BOB, servedHex(statement(BOB, bob)))).resolves.toBe('not-verified');
    await expect(keepMemberPqOnly(CIRCLE, BOB, servedHex(statement(BOB, next)))).resolves.toBe('kept');
    expect(memberPqOnly(CIRCLE, BOB).state).toBe('kept');
  });

  it('an entry that does not read is unreadable, never none, and a statement served again does not write over it', async () => {
    const bob = identity(9);
    await pinWhole(CIRCLE, bob);
    backing.set(keptKey(ME, BOB, hex(bob.signing.publicKey))!, '{"half":"an entry"');
    expect(memberPqOnly(CIRCLE, BOB)).toEqual({ state: 'unreadable' });
    await expect(keepMemberPqOnly(CIRCLE, BOB, servedHex(statement(BOB, bob)))).resolves.toBe('unreadable');
    expect(backing.get(keptKey(ME, BOB, hex(bob.signing.publicKey))!)).toBe('{"half":"an entry"');
  });
});

describe("the account's own statement, kept", () => {
  it('is verified under the keys this browser holds itself, and kept under its own signing key', async () => {
    expect(ownPqOnly(ME)).toEqual({ state: 'none' });
    await expect(keepOwnPqOnly(ME, servedB64(statement(ME, me)))).resolves.toBe('kept');
    const kept = ownPqOnly(ME);
    expect(kept.state === 'kept' && kept.identity).toMatchObject({
      sharingPubkeyHex: hex(me.sharing.publicKey), kemPubkeyHex: hex(kemOf(me)), mldsaPubkeyHex: hex(mldsaOf(me)),
    });
    await expect(keepOwnPqOnly(ME, servedB64(statement(ME, me)))).resolves.toBe('already');
  });

  it('is not kept when it is not this account\'s own statement for Track', async () => {
    await expect(keepOwnPqOnly(ME, servedB64(statement(ME, me, 'note')))).resolves.toBe('not-verified');
    await expect(keepOwnPqOnly(ME, servedB64(statement(BOB, me)))).resolves.toBe('not-verified');
    await expect(keepOwnPqOnly(ME, servedB64(statement(ME, identity(2))))).resolves.toBe('not-verified');
    // Signed by this account's signing key over another root's keys. A password reset replaces the
    // signing key too, but a server could serve this.
    await expect(keepOwnPqOnly(ME, servedB64(statement(ME, { ...me, root: new Uint8Array(32).fill(3) })))).resolves.toBe('not-verified');
    await expect(keepOwnPqOnly(ME, { signatureB64: '!!', mldsaSignatureB64: '!!' })).resolves.toBe('not-verified');
    expect(ownPqOnly(ME)).toEqual({ state: 'none' });
  });

  it('cannot say without the keys: no root or no real signing key is not "none"', async () => {
    const own = servedB64(statement(ME, me));
    clearAllKeys();
    expect(ownPqOnly(ME)).toEqual({ state: 'unreadable' });
    importPrivateKey(b64(me.sharing.privateKey));
    importSigningPrivateKey(b64(me.signing.privateKey.slice(0, 32)));
    // The signing key is back, the root is not: nothing can be verified, so nothing is kept.
    await expect(keepOwnPqOnly(ME, own)).resolves.toBe('not-pinned');
    expect(ownPqOnly(ME)).toEqual({ state: 'none' });
    await expect(keepOwnPqOnly('not-an-id', own)).resolves.toBe('not-pinned');
  });
});

// The two questions a writer asks of what is kept.
describe('what a writer is held to by what is kept', () => {
  it('a member is held to seals by a kept statement or an entry that does not read, and by nothing else', async () => {
    const bob = identity(9);
    expect(memberHeldToSeals(CIRCLE, BOB), 'nobody pinned').toBe(false);
    await pinWhole(CIRCLE, bob);
    expect(memberHeldToSeals(CIRCLE, BOB), 'pinned, nothing kept').toBe(false);
    await expect(keepMemberPqOnly(CIRCLE, BOB, servedHex(statement(BOB, bob)))).resolves.toBe('kept');
    expect(memberHeldToSeals(CIRCLE, BOB)).toBe(true);
    // In every circle that pins the same identity, and not where they are not pinned.
    expect(memberHeldToSeals(OTHER_CIRCLE, BOB)).toBe(false);
    await pinWhole(OTHER_CIRCLE, bob);
    expect(memberHeldToSeals(OTHER_CIRCLE, BOB)).toBe(true);
    // "Kept, but I cannot say what" holds too: it must never write a classical copy.
    backing.set(keptKey(ME, BOB, hex(bob.signing.publicKey))!, '{"half":"an entry"');
    expect(memberHeldToSeals(CIRCLE, BOB)).toBe(true);
    // After an approved key change the new identity has made no statement.
    const next = identity(11);
    approveMemberKeyChange(CIRCLE, BOB, hex(next.sharing.publicKey), hex(next.signing.publicKey));
    expect(memberHeldToSeals(CIRCLE, BOB)).toBe(false);
  });

  it('this account is held to pairs by its own kept statement, asked with its real signing key', async () => {
    expect(ownHeldToPairs(ME)).toBe(false);
    await expect(keepOwnPqOnly(ME, servedB64(statement(ME, me)))).resolves.toBe('kept');
    expect(ownHeldToPairs(ME)).toBe(true);
    expect(ownHeldToPairs(ME.toUpperCase()), 'an id in another spelling is this account').toBe(true);
    expect(ownHeldToPairs(OTHER_ACCOUNT)).toBe(false);
    expect(ownHeldToPairs('not-an-id')).toBe(false);
    // An entry that does not read holds.
    backing.set(keptKey(ME, ME, hex(me.signing.publicKey))!, 'not json');
    expect(ownHeldToPairs(ME)).toBe(true);
    // Without the real signing key nothing signed can be written anyway: not held, nothing forced.
    clearAllKeys();
    expect(ownHeldToPairs(ME)).toBe(false);
  });

  // A statement or a record of an account held to pairs goes out as a pair, or it is not
  // made. (A head is refused the same way where it is published, lib/refreshRecords, and
  // the seals in lib/sealAlone.)
  it('once held to pairs, this account signs a statement and a record as a pair or not at all', async () => {
    const invite = () => signInvitationToAccount({
      circleId: CIRCLE, signerUserId: ME, atVersion: 1, subjectUserId: BOB,
      subjectSharingKeyHex: 'aa'.repeat(32), subjectSigningKeyHex: 'bb'.repeat(32),
    });
    const digest = new Uint8Array(32).fill(7);
    const creation = prepareCircleCreation();
    // Not held: with the root a pair, and without it the Ed25519 half alone, as before.
    expect(thisAccountHeldToPairs()).toBe(false);
    expect(invite().signatureMldsaHex).toMatch(/^[0-9a-f]{6618}$/);
    expect(recordMaterial(creation.tempCircleId).signMldsa?.(digest)).toHaveLength(3309);

    await expect(keepOwnPqOnly(ME, servedB64(statement(ME, me)))).resolves.toBe('kept');
    expect(thisAccountHeldToPairs()).toBe(true);
    expect(invite().signatureMldsaHex).toMatch(/^[0-9a-f]{6618}$/);
    expect(recordMaterial(creation.tempCircleId).signMldsa?.(digest)).toHaveLength(3309);

    // The same account in a tab that holds its signing key and not its root: no half can be made.
    clearAllKeys();
    importPrivateKey(b64(me.sharing.privateKey));
    importSigningPrivateKey(b64(me.signing.privateKey.slice(0, 32)));
    loadPinnedKeysFromStorage(ME);
    expect(thisAccountHeldToPairs()).toBe(true);
    expect(invite).toThrow(PAIR_NOT_MADE);
    const again = prepareCircleCreation();
    expect(() => recordMaterial(again.tempCircleId).signMldsa?.(digest)).toThrow(PAIR_NOT_MADE);

    // Another account in the same browser is not held by this one's statement.
    loadPinnedKeysFromStorage(OTHER_ACCOUNT);
    expect(thisAccountHeldToPairs()).toBe(false);
  });
});
