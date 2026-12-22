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

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import sodiumInit from 'libsodium-wrappers-sumo';
import { blake3 } from '@noble/hashes/blake3';
import {
  initCrypto, importPrivateKey, importSigningPrivateKey, getMyPublicKeyHex, getSigningPublicKeyHex,
  addVerifiedCircleKey, hasCircleKeyInUse, getActiveKeyVersion, heldCircleKeyVersions, forgetCircle, configureRecordGate,
  loadPinnedKeysFromStorage, deleteCircleKey, importKeyChain, pinMemberKeys, signWrap, storeCircleKey,
  prepareCircleCreation, recordMaterial, finalizeNewCircle, circleIdKnownHere, newCircleInstallable,
  installSigningKeyFromSharingKey, verifyEd25519Digest,
  DOMAIN_ROTATION_MEMBER_WRAP, hasCircleKey, noteCircleKeyVersion, createKeyChainLinkDown, finalizeCircleCreation,
  setPreviousIdentities,
} from './crypto';
import { generateSigningKeypair } from './signingKeypair.fixture';
import {
  bytesToUuid, circleSecret, decodeHead, encodeBody, headDigest, keyCommitment, keyTag, memberCode, parseWire, recordChain, recordDigest,
  recordWireChain, signedDigest, uuidToBytes, wireBytes,
  type WireRecord,
} from './refreshRecord';
import { unhex, type ChainLink, type ListedMember } from './refreshRules';
import type { RecordsRead, CircleRecords } from './refreshFetch';
import { anyUndecided, configureRefreshRecords, importRefreshRecords, noteCircleCreatedWithoutRecords, noteOwnLink, ownHeadsPaired, refreshRecords, resetRefreshRecords, RETRY_READ_MS } from './refreshRecords';
import { RefreshRecords, type RefreshRecordsReport } from './refreshImport';
import { noteRemoval, readLedger } from './refreshLedger';
import { refreshKeyViews, ensureMlDsa, installPqRoot } from './crypto';
import { deriveMlDsaSeed, mlDsaPublicKey, mlDsaVerify } from './pqSign';

const refreshRecordsViews = (circleId: string) => refreshKeyViews([circleId]);

/**
 * lib/refreshRecords: the engine wired to lib/crypto and run after a key
 * import, over real keys and signed records (the records read replaced).
 */

const ME = '0a0a0a0a-0000-4000-8000-00000000000a';
const OTHER = '0c0c0c0c-0000-4000-8000-00000000000c';
const BOB = '0b0b0b0b-0000-4000-8000-00000000000b';
const NOW = Math.floor(Date.now() / 1000);

await sodiumInit.ready;
const sodium = sodiumInit;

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
  const session = new Map<string, string>();
  (globalThis as { sessionStorage?: Storage }).sessionStorage = {
    get length() { return session.size; },
    clear: () => session.clear(),
    getItem: (k: string) => (session.has(k) ? session.get(k)! : null),
    key: (i: number) => Array.from(session.keys())[i] ?? null,
    removeItem: (k: string) => { session.delete(k); },
    setItem: (k: string, v: string) => { session.set(k, String(v)); },
  };
}

let mySk: Uint8Array;
let mySeed: string;
let bobSeed: string;
let bobSigningHex: string;
let counter = 0;
const newCircleId = () => `cccccccc-0000-4000-8000-${String(++counter).padStart(12, '0')}`;

/** This account's chain for a circle: a genesis, then rotations by this account, each with its key and link. */
function myChain(circleId: string, upTo: number) {
  const keys = new Map<number, Uint8Array>();
  for (let v = 1; v <= upTo; v++) keys.set(v, sodium.randombytes_buf(32));
  const S = circleSecret(keys.get(1)!);
  const code = memberCode(S, uuidToBytes(ME));
  const commitment = keyCommitment(S, code, unhex(getMyPublicKeyHex()), unhex(getSigningPublicKeyHex()));
  const records: WireRecord[] = [];
  const signatures: Uint8Array[] = [];
  const links: ChainLink[] = [];
  let prev: Uint8Array = new Uint8Array(32);
  for (let v = 1; v <= upTo; v++) {
    const body = {
      format: 1 as const,
      kind: v === 1 ? ('genesis' as const) : ('rotation' as const),
      circleId: uuidToBytes(circleId),
      version: v,
      prevVersion: v === 1 ? 0 : v - 1,
      prevChain: prev,
      linkTo: v === 1 ? 0 : v - 1,
      signerCode: code,
      issuedAt: BigInt(NOW - 100 + v),
      entries: [{ code, state: 'included' as const, role: 'owner' as const, commitment }],
    };
    const bytes = encodeBody(body);
    const tag = keyTag(keys.get(v)!, recordDigest(bytes));
    const wire = parseWire(new Uint8Array([...bytes, ...tag]));
    records.push(wire);
    signatures.push(sodium.crypto_sign_detached(signedDigest(bytes, tag), mySk));
    prev = recordChain(wire);
    if (v > 1) {
      const nonce = sodium.randombytes_buf(24);
      links.push({
        from_version: v,
        to_version: v - 1,
        nonce: sodium.to_hex(nonce),
        encrypted_key: sodium.to_hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(keys.get(v - 1)!, null, null, nonce, keys.get(v)!)),
      });
    }
  }
  const served: CircleRecords = {
    circleId,
    records: records.map((w, i) => ({ version: i + 1, wire: wireBytes(w), signature: signatures[i] })),
    heads: [],
  };
  return { keys, served, links };
}

const me = (): ListedMember => ({
  userId: ME,
  uid: uuidToBytes(ME),
  sharing: unhex(getMyPublicKeyHex()),
  signing: unhex(getSigningPublicKeyHex()),
  confirmed: true,
  listed: true,
  listedRole: 'owner',
  statements: [],
  personConfirmedKeys: false,
  serverSaysKeyless: false,
});

let answer: RecordsRead = { ok: true, circles: [] };
/** The heads this account published, and what the server answers. */
let published: Array<{ circleId: string; head: Uint8Array; signature: Uint8Array }> = [];
let publishAnswer = true;
const flush = () => new Promise((r) => setTimeout(r, 0));
let reads = 0;
let asked: string[] = [];
/** The signed-in account (undefined: nobody). */
let who: string | undefined = ME;
/** Run while the records read is out (an account switch, say). */
let duringRead: () => void = () => {};
let complete = true;
/** The members a pass would give (null: this account, confirmed, when the list is complete). */
let listed: ListedMember[] | null = null;
let judged: string[] = [];
let importedIds: string[][] = [];

/** A wrap of `key` at `version` for this account, signed by Bob (pinned in the circle), stored. */
function storeFromBob(circleId: string, key: Uint8Array, version: number) {
  const eph = sodium.crypto_box_keypair();
  const shared = sodium.crypto_scalarmult(eph.privateKey, sodium.from_hex(getMyPublicKeyHex()));
  const wrapping = blake3(shared, { context: 'pingolin.circle_key_wrap', dkLen: 32 });
  const nonce = sodium.randombytes_buf(24);
  const ciphertext = sodium.to_hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(key, null, null, nonce, wrapping));
  const encryptedKey = { nonce: sodium.to_hex(nonce), ciphertext };
  importSigningPrivateKey(bobSeed);
  let sig: string;
  try {
    sig = signWrap({
      domain: DOMAIN_ROTATION_MEMBER_WRAP, senderUserId: BOB, recipientUserId: ME, circleId, placeId: '',
      keyVersion: version, ephemeralPubkeyHex: sodium.to_hex(eph.publicKey), wrapNonceHex: encryptedKey.nonce, wrapCiphertextHex: ciphertext,
    });
  } finally {
    importSigningPrivateKey(mySeed);
  }
  storeCircleKey(circleId, encryptedKey, sodium.to_hex(eph.publicKey), { senderUserId: BOB, recipientUserId: ME, wrapSignatureHex: sig, keyVersion: version });
}

describe('the records at work: after a key import, on real keys', () => {
  beforeAll(async () => {
    installStorage();
    await initCrypto();
    importPrivateKey(sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL));
    const bob = generateSigningKeypair();
    bobSeed = bob.secretSeedBase64;
    importSigningPrivateKey(bobSeed);
    bobSigningHex = getSigningPublicKeyHex();
    mySeed = generateSigningKeypair().secretSeedBase64;
    importSigningPrivateKey(mySeed);
    mySk = sodium.crypto_sign_seed_keypair(sodium.from_base64(mySeed, sodium.base64_variants.ORIGINAL)).privateKey;
    loadPinnedKeysFromStorage(ME);
    // A browser's window, for the storage event another page's write raises.
    (globalThis as { window?: EventTarget }).window = new EventTarget();
    configureRefreshRecords({
      currentUserId: () => who,
      membersOf: () => ({ members: listed ?? (complete ? [me()] : []), complete }),
      requestAccess: (id) => { asked.push(id); },
      judgeRoster: (id) => { judged.push(id); },
      imported: (reports) => { importedIds.push([...reports.keys()]); },
      read: async () => { reads++; const a = answer; duringRead(); return a; },
      publish: async (circleId, head, signature) => {
        published.push({ circleId, head, signature });
        return publishAnswer;
      },
    });
  });

  beforeEach(() => {
    reads = 0;
    asked = [];
    who = ME;
    duringRead = () => {};
    complete = true;
    listed = null;
    judged = [];
    importedIds = [];
  });

  afterAll(() => {
    resetRefreshRecords();
    configureRecordGate(null);
  });

  it('a circle this browser keeps nothing for seals nothing until the import; then its accepted version', async () => {
    const circleId = newCircleId();
    const { keys, served, links } = myChain(circleId, 2);
    addVerifiedCircleKey(circleId, 2, keys.get(2)!);
    expect(hasCircleKeyInUse(circleId), 'nothing kept, no import yet in this load').toBe(false);
    answer = { ok: true, circles: [served] };
    const reports = await importRefreshRecords(new Map([[circleId, links]]));
    expect(reads).toBe(1);
    expect(reports?.get(circleId)?.sealingVersion).toBe(2);
    expect(getActiveKeyVersion(circleId)).toBe(2);
    // Its links were taken again once its records were held: key 1, checked against its record.
    expect(heldCircleKeyVersions(circleId).map(([v]) => v).sort()).toEqual([1, 2]);
    expect(refreshRecords()?.circleHasRefreshRecords(circleId)).toBe(true);
  });

  it('a circle the import finds no records for is legacy: today\'s rule', async () => {
    const circleId = newCircleId();
    addVerifiedCircleKey(circleId, 3, sodium.randombytes_buf(32));
    expect(hasCircleKeyInUse(circleId)).toBe(false);
    answer = { ok: true, circles: [{ circleId, records: [], heads: [] }] };
    await importRefreshRecords(new Map());
    expect(getActiveKeyVersion(circleId)).toBe(3);
  });

  it('a read with no answer changes nothing, and is tried again', async () => {
    const circleId = newCircleId();
    addVerifiedCircleKey(circleId, 1, sodium.randombytes_buf(32));
    answer = { ok: false };
    expect(await importRefreshRecords(new Map())).toBeNull();
    expect(hasCircleKeyInUse(circleId)).toBe(false);
  });

  it('a copy the records refute is dropped, and a fresh copy asked for', async () => {
    const circleId = newCircleId();
    const { keys, served, links } = myChain(circleId, 2);
    addVerifiedCircleKey(circleId, 1, keys.get(1)!);
    addVerifiedCircleKey(circleId, 2, sodium.randombytes_buf(32));
    answer = { ok: true, circles: [served] };
    const reports = await importRefreshRecords(new Map([[circleId, links]]));
    expect(reports?.get(circleId)?.askForFreshCopy).toBe(true);
    expect(asked).toContain(circleId);
    expect(heldCircleKeyVersions(circleId).map(([v]) => v)).toEqual([1]);
    expect(getActiveKeyVersion(circleId), 'v1 accepted; v2 the reference, its key not held, holds every seal (F-REF-HEAD)').toBeNull();
  });

  it('is_behind: a spoiled v3 and the circle listed at v2 leave no key in use, so every write is kept, whatever the server lists; every key still reads (SOS alerts too); after a new page load the same; its signed copy puts v3 in use', async () => {
    const circleId = newCircleId();
    const { keys, served, links } = myChain(circleId, 3);
    const spoiledV3 = served.records.map((r) => (r.version === 3 ? { ...r, signature: r.signature.map((x, i) => (i === 9 ? x ^ 1 : x)) } : r));
    for (const v of [1, 2, 3]) addVerifiedCircleKey(circleId, v, keys.get(v)!);
    noteCircleKeyVersion(circleId, 2);
    answer = { ok: true, circles: [{ ...served, records: spoiledV3 }] };
    const reports = await importRefreshRecords(new Map([[circleId, links]]));
    expect(reports?.get(circleId)?.versions.find((r) => r.version === 3)?.state).toBe('waiting');
    expect(reports?.get(circleId)?.sealingVersion).toBeNull();
    expect(hasCircleKeyInUse(circleId), 'no key in use: not v2 either').toBe(false);
    expect(getActiveKeyVersion(circleId)).toBeNull();
    expect(hasCircleKey(circleId), 'every key still reads').toBe(true);
    // A new page load: the wait is kept; the keys come again, and the server still lists v2.
    resetRefreshRecords();
    deleteCircleKey(circleId);
    for (const v of [1, 2, 3]) addVerifiedCircleKey(circleId, v, keys.get(v)!);
    noteCircleKeyVersion(circleId, 2);
    expect(hasCircleKeyInUse(circleId), 'after a new page load').toBe(false);
    answer = { ok: true, circles: [{ ...served, records: served.records.slice(0, 2) }] };
    await importRefreshRecords(new Map([[circleId, links]]));
    expect(hasCircleKeyInUse(circleId), 'v3 withheld').toBe(false);
    answer = { ok: true, circles: [served] };
    await importRefreshRecords(new Map([[circleId, links]]));
    expect(getActiveKeyVersion(circleId), 'its signed copy').toBe(3);
  });

  it('links the key import couldn\'t check are taken once the records are held', async () => {
    const circleId = newCircleId();
    const { keys, served, links } = myChain(circleId, 3);
    // The anchor key is held (no walk needed), and 3; 2 comes only through its link, checked against v2.
    addVerifiedCircleKey(circleId, 1, keys.get(1)!);
    addVerifiedCircleKey(circleId, 3, keys.get(3)!);
    answer = { ok: true, circles: [served] };
    await importRefreshRecords(new Map([[circleId, links]]));
    expect(heldCircleKeyVersions(circleId).map(([v]) => v).sort()).toEqual([1, 2, 3]);
  });

  it('a later record is judged against the members of the last roster pass', async () => {
    const circleId = newCircleId();
    const { keys, served, links } = myChain(circleId, 3);
    addVerifiedCircleKey(circleId, 2, keys.get(2)!);
    answer = { ok: true, circles: [{ ...served, records: served.records.slice(0, 2) }] };
    await importRefreshRecords(new Map([[circleId, links]]));
    expect(getActiveKeyVersion(circleId)).toBe(2);
    addVerifiedCircleKey(circleId, 3, keys.get(3)!);
    answer = { ok: true, circles: [{ ...served, records: served.records.slice(2) }] };
    const reports = await importRefreshRecords();
    expect(reports?.get(circleId)?.versions.find((r) => r.version === 3)?.state).toBe('accepted');
    expect(getActiveKeyVersion(circleId)).toBe(3);
  });

  it('a read with no answer is tried again after a while', async () => {
    resetRefreshRecords();
    vi.useFakeTimers();
    try {
      answer = { ok: false };
      await importRefreshRecords(new Map());
      expect(reads).toBe(1);
      answer = { ok: true, circles: [] };
      await vi.advanceTimersByTimeAsync(RETRY_READ_MS);
      expect(reads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('another page\'s write: this page takes it at once (a fork there seals nothing here); another account\'s is not this page\'s', async () => {
    const circleId = newCircleId();
    const { keys, served, links } = myChain(circleId, 2);
    addVerifiedCircleKey(circleId, 2, keys.get(2)!);
    answer = { ok: true, circles: [served] };
    await importRefreshRecords(new Map([[circleId, links]]));
    expect(hasCircleKeyInUse(circleId)).toBe(true);
    const storageKey = `pingolin.circle_refresh_records.${ME}`;
    const blob = JSON.parse(localStorage.getItem(storageKey)!);
    blob[circleId].forked = true;
    localStorage.setItem(storageKey, JSON.stringify(blob));
    const event = (key: string) => {
      const e = new Event('storage');
      Object.assign(e, { key });
      (globalThis as { window?: EventTarget }).window!.dispatchEvent(e);
    };
    event(`pingolin.circle_refresh_records.${OTHER}`);
    expect(hasCircleKeyInUse(circleId), "another account's write: not read here").toBe(true);
    event(storageKey);
    expect(hasCircleKeyInUse(circleId), "the other page's fork").toBe(false);
  });

  it('nobody signed in: nothing sealed on a gated circle, no link taken; an answer that comes back for another account is not used', async () => {
    const circleId = newCircleId();
    const k2 = sodium.randombytes_buf(32);
    const k1 = sodium.randombytes_buf(32);
    addVerifiedCircleKey(circleId, 2, k2);
    who = undefined;
    refreshRecordsViews(circleId);
    expect(hasCircleKeyInUse(circleId), 'no account: nothing decided, nothing sealed').toBe(false);
    const nonce = sodium.randombytes_buf(24);
    importKeyChain(circleId, [{
      from_version: 2, to_version: 1, nonce: sodium.to_hex(nonce),
      encrypted_key: sodium.to_hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(k1, null, null, nonce, k2)),
    }]);
    expect(heldCircleKeyVersions(circleId).map(([v]) => v), 'no account: no link').toEqual([2]);
    // The account changes while the read is out: its answer is not the new account's.
    who = ME;
    answer = { ok: true, circles: [{ circleId, records: [], heads: [] }] };
    duringRead = () => { who = OTHER; };
    expect(await importRefreshRecords(new Map([[circleId, []]]))).toBeNull();
    expect(importedIds).toEqual([]);
    who = ME;
    duringRead = () => {};
    expect(hasCircleKeyInUse(circleId), 'still undecided for this account').toBe(false);
    await importRefreshRecords(new Map([[circleId, []]]));
    expect(getActiveKeyVersion(circleId)).toBe(2);
  });

  it('records waiting on a list no pass judged ask for a pass; the store hears which circles were imported', async () => {
    const circleId = newCircleId();
    const { keys, served, links } = myChain(circleId, 1);
    addVerifiedCircleKey(circleId, 1, keys.get(1)!);
    answer = { ok: true, circles: [served] };
    complete = false;
    const r1 = await importRefreshRecords(new Map([[circleId, links]]));
    expect(r1?.get(circleId)?.versions.find((r) => r.version === 1)?.state).toBe('waiting');
    expect(judged).toEqual([circleId]);
    expect(importedIds).toEqual([[circleId]]);
    expect(hasCircleKeyInUse(circleId)).toBe(false);
    // The pass: the list is judged, and the genesis accepted.
    complete = true;
    judged = [];
    const r2 = await importRefreshRecords();
    expect(r2?.get(circleId)?.versions.find((r) => r.version === 1)?.state).toBe('accepted');
    expect(judged, 'a judged list asks for nothing').toEqual([]);
    expect(hasCircleKeyInUse(circleId)).toBe(true);
    // Waiting on something else (a record not served), with the list judged: no pass asked for.
    const gap = newCircleId();
    const chain = myChain(gap, 3);
    addVerifiedCircleKey(gap, 1, chain.keys.get(1)!);
    answer = { ok: true, circles: [{ ...chain.served, records: [chain.served.records[0], chain.served.records[2]] }] };
    const r3 = await importRefreshRecords(new Map([[gap, chain.links]]));
    expect(r3?.get(gap)?.versions.find((r) => r.version === 3)?.state).toBe('waiting');
    expect(judged).toEqual([]);
  });

  it('this account listed but not confirmed (only the stand-in signing key here): what it signed waits, never refused', async () => {
    const circleId = newCircleId();
    const { keys, served, links } = myChain(circleId, 1);
    addVerifiedCircleKey(circleId, 1, keys.get(1)!);
    answer = { ok: true, circles: [served] };
    listed = [{ ...me(), confirmed: false, signing: new Uint8Array(32).fill(0xbb) }];
    complete = false;
    const r = await importRefreshRecords(new Map([[circleId, links]]));
    expect(r?.get(circleId)?.versions.find((v) => v.version === 1)).toMatchObject({ state: 'waiting', problem: 'signerUnknown' });
    expect(hasCircleKeyInUse(circleId)).toBe(false);
    // With the real key: confirmed with its own keys, the list complete: accepted.
    listed = null;
    complete = true;
    const again = await importRefreshRecords();
    expect(again?.get(circleId)?.versions.find((v) => v.version === 1)?.state).toBe('accepted');
  });

  it('an import without the circle\'s key chain asks nobody for a copy; the key import with it walks to the anchor', async () => {
    const circleId = newCircleId();
    const { keys, served, links } = myChain(circleId, 2);
    // Joined at v2: the current key only; the anchor (v1) is reached through the chain.
    addVerifiedCircleKey(circleId, 2, keys.get(2)!);
    answer = { ok: true, circles: [served] };
    // The circle list's import: no key chain for a circle joined in this load.
    await importRefreshRecords(new Map([[newCircleId(), []]]));
    const r1 = await importRefreshRecords();
    expect(r1?.get(circleId)?.askForFreshCopy).toBe(true);
    expect(asked, 'no chain in hand: no evidence').toEqual([]);
    expect(hasCircleKeyInUse(circleId)).toBe(false);
    // The key import: the chain comes, the walk reaches v1, both accepted.
    const r2 = await importRefreshRecords(new Map([[circleId, links]]));
    expect(r2?.get(circleId)?.sealingVersion).toBe(2);
    expect(asked).toEqual([]);
    expect(getActiveKeyVersion(circleId)).toBe(2);
    // A key import whose chain can't be walked does ask.
    const stuck = newCircleId();
    const other = myChain(stuck, 2);
    addVerifiedCircleKey(stuck, 2, other.keys.get(2)!);
    answer = { ok: true, circles: [other.served] };
    await importRefreshRecords(new Map([[stuck, []]]));
    expect(asked).toEqual([stuck]);
  });

  it('a key arriving for a version the records took as the reference is sealed under at once', async () => {
    const circleId = newCircleId();
    pinMemberKeys(circleId, BOB, 'cc'.repeat(32), bobSigningHex);
    const { keys, served, links } = myChain(circleId, 2);
    addVerifiedCircleKey(circleId, 1, keys.get(1)!);
    answer = { ok: true, circles: [served] };
    const reports = await importRefreshRecords(new Map([[circleId, links.filter((l) => l.to_version !== 1)]]));
    expect(reports?.get(circleId)?.versions.find((r) => r.version === 2)?.state).toBe('reference');
    expect(getActiveKeyVersion(circleId), 'v2, the reference above v1, holds every seal (F-REF-HEAD)').toBeNull();
    storeFromBob(circleId, keys.get(2)!, 2);
    expect(getActiveKeyVersion(circleId), 'the views follow the records at once').toBe(2);
  });

  it('a circle this browser just created without a genesis seals at once; a circle with records is not made legacy by it', async () => {
    const created = newCircleId();
    addVerifiedCircleKey(created, 1, sodium.randombytes_buf(32));
    expect(anyUndecided([created])).toBe(true);
    expect(hasCircleKeyInUse(created)).toBe(false);
    noteCircleCreatedWithoutRecords(created);
    expect(anyUndecided([created])).toBe(false);
    expect(getActiveKeyVersion(created)).toBe(1);
    // A circle with records stays recorded.
    const recorded = newCircleId();
    const { keys, served, links } = myChain(recorded, 2);
    addVerifiedCircleKey(recorded, 2, keys.get(2)!);
    answer = { ok: true, circles: [served] };
    await importRefreshRecords(new Map([[recorded, links]]));
    noteCircleCreatedWithoutRecords(recorded);
    expect(refreshRecords()?.circleHasRefreshRecords(recorded)).toBe(true);
    expect(anyUndecided([recorded, created])).toBe(false);
    // A circle this account left: never taken for a new one. It had records, so
    // its latch stays across the leave: decided, nothing sealed.
    forgetCircle(recorded);
    deleteCircleKey(recorded);
    addVerifiedCircleKey(recorded, 1, sodium.randombytes_buf(32));
    noteCircleCreatedWithoutRecords(recorded);
    expect(refreshRecords()?.circleHasRefreshRecords(recorded)).toBe(true);
    expect(hasCircleKeyInUse(recorded)).toBe(false);
  });

  it('leaving forgets the circle\'s refresh ledger too (the person\'s removals, the repair budget)', () => {
    const circleId = 'e1e1e1e1-2222-4333-8444-555555555555';
    noteRemoval(ME, circleId, '3c3c3c3c-0000-4000-8000-00000000003c', 1000);
    noteRemoval(ME, 'e2e2e2e2-2222-4333-8444-555555555555', '3c3c3c3c-0000-4000-8000-00000000003c', 1000);
    forgetCircle(circleId);
    expect(readLedger(ME, circleId)!.removals).toEqual([]);
    expect(readLedger(ME, 'e2e2e2e2-2222-4333-8444-555555555555')!.removals, 'another circle keeps its own').toHaveLength(1);
  });

  it('leaving forgets the records; a new page load keeps what was accepted', async () => {
    const circleId = newCircleId();
    const { keys, served, links } = myChain(circleId, 2);
    addVerifiedCircleKey(circleId, 2, keys.get(2)!);
    answer = { ok: true, circles: [served] };
    await importRefreshRecords(new Map([[circleId, links]]));
    expect(getActiveKeyVersion(circleId)).toBe(2);
    // A new page load: the engine starts again from what is kept, the keys come again.
    resetRefreshRecords();
    deleteCircleKey(circleId);
    addVerifiedCircleKey(circleId, 2, keys.get(2)!);
    expect(getActiveKeyVersion(circleId), 'what was accepted before, kept').toBe(2);
    forgetCircle(circleId);
    // The latch stays across the leave, and nothing else.
    expect(refreshRecords()?.circleHasRefreshRecords(circleId)).toBe(true);
    expect(refreshRecords()?.sealingVersion(circleId)).toBeNull();
  });

  it('a circle this browser creates with its genesis: the real material, installed, taken, sealing v1 at once and after a new page load; served back, the same record', async () => {
    const reserved = '9d9d9d9d-0000-4000-8000-000000000001';
    const creation = prepareCircleCreation();
    expect(circleIdKnownHere(reserved)).toBe(false);
    const built = refreshRecords()!.prepareGenesis({ circleId: reserved, sender: ME, material: recordMaterial(creation.tempCircleId), now: NOW });
    expect(finalizeNewCircle(creation.tempCircleId, reserved)).toBe(true);
    expect(hasCircleKeyInUse(reserved), 'installed, its genesis not taken yet: nothing sealed').toBe(false);
    expect(refreshRecords()!.takeGenesis(reserved, built)).toBe(true);
    refreshRecordsViews(reserved);
    expect(getActiveKeyVersion(reserved)).toBe(1);
    expect(circleIdKnownHere(reserved)).toBe(true);
    // A new page load: the engine starts again from what is kept, the key comes again.
    // (A copy: deleteCircleKey wipes the bytes it held.)
    const key = Uint8Array.from(heldCircleKeyVersions(reserved).find(([v]) => v === 1)![1]);
    resetRefreshRecords();
    deleteCircleKey(reserved);
    addVerifiedCircleKey(reserved, 1, key);
    expect(getActiveKeyVersion(reserved), 'kept').toBe(1);
    // The server serves the genesis back.
    answer = { ok: true, circles: [{ circleId: reserved, records: [{ version: 1, wire: wireBytes(built.wire), signature: built.signature }], heads: [] }] };
    const reports = await importRefreshRecords(new Map([[reserved, []]]));
    expect(reports?.get(reserved)?.forked).toBe(false);
    expect(getActiveKeyVersion(reserved)).toBe(1);
  });

  it('after an import this account\'s head goes to the server, signed with its key; not again while served back; again under a new key; tried again after a failure; none with the stand-in key', async () => {
    const circleId = newCircleId();
    const { keys, served, links } = myChain(circleId, 2);
    addVerifiedCircleKey(circleId, 2, keys.get(2)!);
    published = [];
    publishAnswer = true;
    answer = { ok: true, circles: [served] };
    await importRefreshRecords(new Map([[circleId, links]]));
    await flush();
    expect(published.map((p) => p.circleId), 'once per circle per import').toEqual([circleId]);
    const [p] = published;
    const head = decodeHead(p.head);
    expect([head.format, bytesToUuid(head.circleId), bytesToUuid(head.userId), head.version]).toEqual([2, circleId, ME, 2]);
    // In format 2: the wire of the copy taken at v2.
    const r2 = served.records[1];
    expect(Buffer.from(head.chain).toString('hex')).toBe(Buffer.from(recordWireChain(parseWire(r2.wire), r2.signature)).toString('hex'));
    expect(verifyEd25519Digest(p.signature, headDigest(p.head), unhex(getSigningPublicKeyHex()))).toBe(true);
    // Served back: nothing more.
    const again = (heads: Array<{ userId: string; head: Uint8Array; signature: Uint8Array }>) => {
      answer = { ok: true, circles: [{ circleId, records: [], heads }] };
    };
    published = [];
    again([{ userId: ME, head: p.head, signature: p.signature }]);
    await importRefreshRecords();
    await flush();
    expect(published).toEqual([]);
    // Served under a key this account no longer has (a password reset): the same head again.
    const old = sodium.crypto_sign_keypair();
    again([{ userId: ME, head: p.head, signature: sodium.crypto_sign_detached(headDigest(p.head), old.privateKey) }]);
    await importRefreshRecords();
    await flush();
    expect(published.map((x) => Buffer.from(x.head).toString('hex'))).toEqual([Buffer.from(p.head).toString('hex')]);
    // A publish the server doesn't take is tried at the next import.
    published = [];
    publishAnswer = false;
    again([]);
    await importRefreshRecords();
    await flush();
    await importRefreshRecords();
    await flush();
    expect(published).toHaveLength(2);
    publishAnswer = true;
    // Only the stand-in signing key here: none.
    published = [];
    installSigningKeyFromSharingKey();
    try {
      await importRefreshRecords();
      await flush();
      expect(published).toEqual([]);
    } finally {
      importSigningPrivateKey(mySeed);
    }
  });

  it('while the kept record state can\'t be read, or nobody is signed in, every id counts as known here: no new circle is installed', () => {
    const KEY = `pingolin.circle_refresh_records.${ME}`;
    const kept = localStorage.getItem(KEY);
    const fresh = '9d9d9d9d-0000-4000-8000-000000000002';
    localStorage.setItem(KEY, '[]');
    try {
      expect(newCircleInstallable()).toBe(false);
      expect(circleIdKnownHere(fresh)).toBe(true);
      expect(finalizeNewCircle(prepareCircleCreation().tempCircleId, fresh)).toBe(false);
      expect(heldCircleKeyVersions(fresh)).toEqual([]);
    } finally {
      if (kept === null) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, kept);
    }
    who = undefined;
    expect(circleIdKnownHere(fresh), 'nobody signed in').toBe(true);
    expect(newCircleInstallable(), 'nobody signed in').toBe(false);
    who = ME;
    expect(circleIdKnownHere(fresh), 'the control').toBe(false);
    expect(newCircleInstallable(), 'the control').toBe(true);
  });

  describe('this browser\'s own key change, and the imports after it (a roster pass\'s has no link for it)', () => {
    /** This browser's next rotation of `circleId`, built as the store builds it, with the real material. */
    const buildOwn = (circleId: string) => {
      const creation = prepareCircleCreation();
      try {
        const built = refreshRecords()!.prepareRecordedRotation({
          circleId,
          sender: ME,
          kind: 'rotation',
          planned: [{ userId: ME, state: 'included', role: 'owner' }],
          listed: [me()],
          rosterComplete: true,
          material: recordMaterial(creation.tempCircleId),
          now: NOW,
        });
        return { built, temp: creation.tempCircleId };
      } catch (e) {
        deleteCircleKey(creation.tempCircleId);
        throw e;
      }
    };

    /**
     * A circle at v2 (this account's genesis and a rotation), held and taken
     * with the key import's chain [2→1]; then this browser's v3, built with the
     * real material and taken by the server (sendRecordedChange's 200 path):
     * the record its own, its link noted when `note`, its key installed, and
     * the record served back. `after`: the import that follows, a roster pass's
     * (no links) or a key import's read from a replica before the change (the
     * chain without 3→2).
     */
    async function ownChange(opts: { note?: boolean; beforeImport?: (circleId: string, link: ChainLink) => void; after?: 'rosterPass' | 'staleKeyImport' } = {}) {
      const circleId = newCircleId();
      const { keys, served, links } = myChain(circleId, 2);
      addVerifiedCircleKey(circleId, 1, keys.get(1)!);
      addVerifiedCircleKey(circleId, 2, keys.get(2)!);
      answer = { ok: true, circles: [served] };
      await importRefreshRecords(new Map([[circleId, links]]));
      expect(getActiveKeyVersion(circleId)).toBe(2);
      const { built, temp } = buildOwn(circleId);
      expect([built.version, built.linkTo]).toEqual([3, 2]);
      const link = createKeyChainLinkDown(circleId, temp, built.version, built.linkTo)!;
      refreshRecords()!.takeOwnRecord(circleId, built);
      if (opts.note !== false) noteOwnLink(circleId, link);
      finalizeCircleCreation(temp, circleId, built.version);
      opts.beforeImport?.(circleId, link);
      answer = { ok: true, circles: [{ ...served, records: [...served.records, { version: 3, wire: wireBytes(built.wire), signature: built.signature }] }] };
      const reports = opts.after === 'staleKeyImport' ? await importRefreshRecords(new Map([[circleId, links]])) : await importRefreshRecords();
      return { circleId, report: reports?.get(circleId), links };
    }
    const v3 = (report: RefreshRecordsReport | undefined) => report?.versions.find((r) => r.version === 3);
    /** Run `fn` with every importRecords call for `circleId` recording the links it was given. */
    async function linksPassed(circleId: string, fn: () => Promise<unknown>): Promise<ChainLink[][]> {
      const seen: ChainLink[][] = [];
      const real = RefreshRecords.prototype.importRecords;
      RefreshRecords.prototype.importRecords = function (this: RefreshRecords, ...args: Parameters<RefreshRecords['importRecords']>) {
        if (args[0] === circleId) seen.push(args[2]);
        return real.apply(this, args);
      };
      try {
        await fn();
      } finally {
        RefreshRecords.prototype.importRecords = real;
      }
      return seen;
    }

    it('the roster pass after it takes the change\'s own record with the link it sent, seals under it, and the next change builds', async () => {
      const { circleId, report } = await ownChange();
      expect(v3(report)?.state).toBe('accepted');
      expect(getActiveKeyVersion(circleId)).toBe(3);
      const { built, temp } = buildOwn(circleId);
      expect([built.version, built.linkTo], 'the next change builds on v3').toEqual([4, 3]);
      deleteCircleKey(temp);
    });

    it('control: without the link that import leaves the record waiting for it, and the next change is refused', async () => {
      const { circleId, report } = await ownChange({ note: false });
      expect(v3(report)).toMatchObject({ state: 'waiting', problem: 'linkMissing' });
      expect(getActiveKeyVersion(circleId), 'sealing goes on under the change\'s key meanwhile').toBe(3);
      expect(() => buildOwn(circleId)).toThrow(/above this browser's head waits here/);
    });

    it('a key import read from a replica before the change (its chain without 3→2) keeps the link: the record is taken', async () => {
      const { circleId, report } = await ownChange({ after: 'staleKeyImport' });
      expect(v3(report)?.state).toBe('accepted');
      expect(getActiveKeyVersion(circleId)).toBe(3);
    });

    it('once an import decided its version the link no longer goes in', async () => {
      const { circleId, links } = await ownChange();
      const seen = await linksPassed(circleId, async () => {
        await importRefreshRecords();
        await importRefreshRecords(new Map([[circleId, links]]));
      });
      expect(seen).toHaveLength(2);
      for (const passed of seen) expect(passed.some((l) => l.from_version === 3), 'no 3→2 once v3 was taken').toBe(false);
    });

    it('a version an import decides without taking it (a v3 refused here) no longer gets the link either', async () => {
      const circleId = newCircleId();
      const { keys, served, links } = myChain(circleId, 3);
      addVerifiedCircleKey(circleId, 1, keys.get(1)!);
      addVerifiedCircleKey(circleId, 2, keys.get(2)!);
      answer = { ok: true, circles: [{ ...served, records: served.records.slice(0, 2) }] };
      await importRefreshRecords(new Map([[circleId, links.slice(0, 1)]]));
      noteOwnLink(circleId, links[1]);
      // The v3 served is not the one this browser sent: it leaves this account out, so it is
      // refused.
      const S = circleSecret(keys.get(1)!);
      const other = memberCode(S, uuidToBytes(OTHER));
      const bytes = encodeBody({
        format: 1, kind: 'rotation', circleId: uuidToBytes(circleId), version: 3, prevVersion: 2,
        prevChain: recordChain(parseWire(served.records[1].wire)), linkTo: 2, signerCode: other,
        issuedAt: BigInt(NOW), entries: [{ code: other, state: 'included', role: 'owner', commitment: new Uint8Array(32).fill(4) }],
      });
      const tag = keyTag(keys.get(3)!, recordDigest(bytes));
      const bad = { version: 3, wire: new Uint8Array([...bytes, ...tag]), signature: sodium.crypto_sign_detached(signedDigest(bytes, tag), mySk) };
      answer = { ok: true, circles: [{ ...served, records: [...served.records.slice(0, 2), bad] }] };
      const first = await importRefreshRecords();
      expect(v3(first?.get(circleId))?.state, 'decided: refused').toBe('rejected');
      const seen = await linksPassed(circleId, () => importRefreshRecords());
      expect(seen).toHaveLength(1);
      expect(seen[0].some((l) => l.from_version === 3), 'the link went once v3 was decided').toBe(false);
    });

    it('another account signing in forgets the links this one noted', async () => {
      const { circleId, report } = await ownChange({
        beforeImport: () => {
          who = OTHER;
          expect(refreshRecords(), 'the other account\'s engine').not.toBeNull();
          who = ME;
        },
      });
      expect(v3(report), 'forgotten: the record waits as before the fix').toMatchObject({ state: 'waiting', problem: 'linkMissing' });
      expect(() => buildOwn(circleId)).toThrow(/above this browser's head waits here/);
    });

    it('with nobody signed in a link is not noted', async () => {
      const { report } = await ownChange({
        note: false,
        beforeImport: (circleId, link) => {
          who = undefined;
          noteOwnLink(circleId, link);
          who = ME;
        },
      });
      expect(v3(report), 'not noted: the record waits').toMatchObject({ state: 'waiting', problem: 'linkMissing' });
    });

    it('leaving the circle forgets its links: a re-join\'s imports don\'t pass them', async () => {
      const circleId = newCircleId();
      const { keys, served, links } = myChain(circleId, 3);
      addVerifiedCircleKey(circleId, 1, keys.get(1)!);
      addVerifiedCircleKey(circleId, 2, keys.get(2)!);
      answer = { ok: true, circles: [{ ...served, records: served.records.slice(0, 2) }] };
      await importRefreshRecords(new Map([[circleId, links.slice(0, 1)]]));
      noteOwnLink(circleId, links[1]);
      forgetCircle(circleId);
      addVerifiedCircleKey(circleId, 1, keys.get(1)!);
      addVerifiedCircleKey(circleId, 2, keys.get(2)!);
      const seen = await linksPassed(circleId, () => importRefreshRecords(new Map([[circleId, links.slice(0, 1)]])));
      expect(seen).toHaveLength(1);
      expect(seen[0].some((l) => l.from_version === 3), 'the noted 3→2 went with the circle').toBe(false);
    });

    it('a link of its own is no key chain: a copy the records refute asks nobody for a fresh one without the key import\'s chain', async () => {
      const circleId = newCircleId();
      const { keys, served, links } = myChain(circleId, 3);
      addVerifiedCircleKey(circleId, 1, keys.get(1)!);
      addVerifiedCircleKey(circleId, 2, sodium.randombytes_buf(32));
      noteOwnLink(circleId, links[1]);
      answer = { ok: true, circles: [{ ...served, records: served.records.slice(0, 2) }] };
      const reports = await importRefreshRecords(new Map());
      expect(reports?.get(circleId)?.askForFreshCopy).toBe(true);
      expect(asked, 'imported without its key chain').not.toContain(circleId);
    });
  });

  it('this account\'s lone genesis from before its reset is taken once a restore brings back its pair, on the engine refreshRecords() wires', async () => {
    const circleId = newCircleId();
    // The account before its reset: other sharing and signing keys.
    const oldSharingPrivate = sodium.randombytes_buf(32);
    const oldSharing = sodium.crypto_scalarmult_base(oldSharingPrivate);
    const oldSigning = sodium.crypto_sign_keypair();
    const key1 = sodium.randombytes_buf(32);
    const S = circleSecret(key1);
    const code = memberCode(S, uuidToBytes(ME));
    const bytes = encodeBody({
      format: 1, kind: 'genesis', circleId: uuidToBytes(circleId), version: 1, prevVersion: 0, prevChain: new Uint8Array(32), linkTo: 0,
      signerCode: code, issuedAt: BigInt(NOW - 99),
      entries: [{ code, state: 'included', role: 'owner', commitment: keyCommitment(S, code, oldSharing, oldSigning.publicKey) }],
    });
    const tag = keyTag(key1, recordDigest(bytes));
    const wire = parseWire(new Uint8Array([...bytes, ...tag]));
    answer = { ok: true, circles: [{ circleId, records: [{ version: 1, wire: wireBytes(wire), signature: sodium.crypto_sign_detached(signedDigest(bytes, tag), oldSigning.privateKey) }], heads: [] }] };
    addVerifiedCircleKey(circleId, 1, key1);
    try {
      await importRefreshRecords(new Map([[circleId, []]]));
      expect(getActiveKeyVersion(circleId), 'before the restore: it waits').toBeNull();
      setPreviousIdentities([{ privateKey: oldSharingPrivate, signingPublicKey: oldSigning.publicKey }]);
      await importRefreshRecords(new Map([[circleId, []]]));
      expect(getActiveKeyVersion(circleId), 'after the restore: v1 in use').toBe(1);
    } finally {
      setPreviousIdentities([]);
    }
  });
});

describe("the sweep's heads: served back as pairs before the account publishes", () => {
  type Sent = { circleId: string; head: Uint8Array; signature: Uint8Array; half?: Uint8Array };
  let sent: Sent[] = [];
  let afterImports = 0;
  /** The answers of the records reads, in order; the last one repeats. */
  let serve: RecordsRead[] = [{ ok: true, circles: [] }];
  let root: Uint8Array;
  const hexOf = (b: Uint8Array) => Buffer.from(b).toString('hex');

  beforeAll(async () => {
    installStorage();
    await initCrypto();
    importPrivateKey(sodium.to_base64(sodium.randombytes_buf(32), sodium.base64_variants.ORIGINAL));
    mySeed = generateSigningKeypair().secretSeedBase64;
    importSigningPrivateKey(mySeed);
    mySk = sodium.crypto_sign_seed_keypair(sodium.from_base64(mySeed, sodium.base64_variants.ORIGINAL)).privateKey;
    loadPinnedKeysFromStorage(ME);
    // The account's root: this page makes the ML-DSA halves.
    root = sodium.randombytes_buf(32);
    const clientKey = sodium.randombytes_buf(32);
    const nonce = sodium.randombytes_buf(24);
    const b64 = (b: Uint8Array) => sodium.to_base64(b, sodium.base64_variants.ORIGINAL);
    expect(installPqRoot(b64(clientKey), b64(sodium.crypto_secretbox_easy(root, nonce, clientKey)), b64(nonce))).toBe(true);
    await ensureMlDsa();
    (globalThis as { window?: EventTarget }).window = new EventTarget();
    configureRefreshRecords({
      currentUserId: () => ME,
      membersOf: () => ({ members: [me()], complete: true }),
      requestAccess: () => {},
      judgeRoster: () => {},
      imported: () => {},
      afterImport: () => { afterImports++; },
      read: async () => (serve.length > 1 ? serve.shift()! : serve[0]),
      publish: async (circleId, head, signature, half) => {
        sent.push({ circleId, head, signature, ...(half ? { half } : {}) });
        return true;
      },
    });
  });

  beforeEach(() => {
    sent = [];
    afterImports = 0;
  });

  afterAll(() => {
    resetRefreshRecords();
    configureRecordGate(null);
  });

  /** A circle of this account's at v2, imported once, and the head that import published. */
  async function circleAtV2() {
    const circleId = newCircleId();
    const { keys, served, links } = myChain(circleId, 2);
    addVerifiedCircleKey(circleId, 2, keys.get(2)!);
    serve = [{ ok: true, circles: [served] }];
    await importRefreshRecords(new Map([[circleId, links]]));
    await flush();
    const head = sent.find((x) => x.circleId === circleId)!;
    expect(head, 'the import published this account\'s head').toBeDefined();
    sent = [];
    /** What the server then serves for the circle: this account's head with one half, or as the pair. */
    const with_ = (half?: Uint8Array): CircleRecords => ({
      circleId, records: [], heads: [{ userId: ME, head: head.head, signature: head.signature, ...(half ? { signatureMldsa: half } : {}) }],
    });
    return { circleId, head, with_ };
  }

  it('a head the server holds with one half goes again as the same bytes with its half; through only once it is served back as a pair', async () => {
    const { circleId, head, with_ } = await circleAtV2();
    // Outside the sweep nothing is published for a head that verifies at the chain's head.
    serve = [{ ok: true, circles: [with_()] }];
    await importRefreshRecords();
    await flush();
    expect(sent).toEqual([]);

    // The sweep: the same head again, now with the half this account's ML-DSA key makes over it.
    serve = [{ ok: true, circles: [with_()] }];
    expect(await ownHeadsPaired(), 'still served with one half').toBe('not-yet');
    expect(sent.map((x) => [x.circleId, hexOf(x.head), hexOf(x.signature)])).toEqual([[circleId, hexOf(head.head), hexOf(head.signature)]]);
    const half = sent[0].half!;
    expect(mlDsaVerify(mlDsaPublicKey(deriveMlDsaSeed(root)), headDigest(head.head), half)).toBe(true);

    // Served back as the pair: through, and nothing more is sent.
    sent = [];
    serve = [{ ok: true, circles: [with_(half)] }];
    expect(await ownHeadsPaired()).toBe('paired');
    expect(sent).toEqual([]);

    // A half under another key is no pair.
    const others = sodium.randombytes_buf(32);
    const { mlDsaSign } = await import('./pqSign');
    serve = [{ ok: true, circles: [with_(mlDsaSign(deriveMlDsaSeed(others), headDigest(head.head)))] }];
    expect(await ownHeadsPaired()).toBe('not-yet');
  });

  it('the circles are the read\'s own: one without records is passed over, one whose records this page has no chain of stops the sweep', async () => {
    const { head, with_ } = await circleAtV2();
    const half = (await (async () => {
      serve = [{ ok: true, circles: [with_()] }];
      await ownHeadsPaired();
      return sent[0].half!;
    })());
    expect(head).toBeDefined();
    const legacy: CircleRecords = { circleId: newCircleId(), records: [], heads: [] };
    serve = [{ ok: true, circles: [with_(half), legacy] }];
    expect(await ownHeadsPaired(), 'a circle without records has no head to sign').toBe('paired');
    // Records appear for a circle between the import and the fresh read: this page has no chain of it.
    const elsewhere = newCircleId();
    const { served: unseen } = myChain(elsewhere, 1);
    serve = [{ ok: true, circles: [with_(half)] }, { ok: true, circles: [with_(half), unseen] }];
    expect(await ownHeadsPaired()).toBe('not-yet');
  });

  it('a read with no answer is not "through"', async () => {
    serve = [{ ok: false }];
    expect(await ownHeadsPaired()).toBe('not-yet');
    serve = [{ ok: true, circles: [] }, { ok: false }];
    expect(await ownHeadsPaired(), 'the fresh read after the import').toBe('not-yet');
  });

  it('what follows an import runs after every import that got an answer, also one that lists nothing', async () => {
    serve = [{ ok: true, circles: [] }];
    await importRefreshRecords();
    expect(afterImports).toBe(1);
    serve = [{ ok: false }];
    await importRefreshRecords();
    expect(afterImports, 'no answer: nothing follows').toBe(1);
  });
});
