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
import { readFileSync } from 'fs';
import { resolve } from 'path';
import sodiumInit from 'libsodium-wrappers-sumo';
import { ensureMlDsa, initCrypto, membershipStatementDigest } from './crypto';
import { deriveMlDsaSeed, mlDsaPublicKey, mlDsaSign } from './pqSign';
import { encodeStatement, INVITATION_LIFETIME_SECS, type MembershipStatement } from './membershipStatement';
import {
  anchorTag,
  circleSecret,
  decodeHead,
  encodeBody,
  encodeHead,
  headDigest,
  keyCommitment,
  keyTag,
  memberCode,
  parseWire,
  recordChain,
  recordWireChain,
  recordDigest,
  signedDigest,
  uuidToBytes,
  wireBytes,
  type ChainRole,
  type EntryState,
  type RecordEntry,
  type RecordFormat,
  type RecordKind,
  type WireRecord,
} from './refreshRecord';
import { anchorCheckOf, headVouches, hex, judgePrefix, stepAllowed, unhex, walkToAnchor, type ChainLink, type HeldStatement, type ListedMember, type Member, type OwnPrevious, type RecordProblem, type RecordVersionState, type Served } from './refreshRules';
import { CircleChain, RefreshRecords, type KeyStore, type MemberHead, type MlDsaKeys, type RefreshRecordsReport, type SignedHead, type SignedRecord } from './refreshImport';
import { readRecordState } from './refreshState';
import { buildRecord, RecordRefused, type BuiltKind, type BuiltRecord, type RecordMaterial } from './refreshBuild';

/**
 * The import's cases on the web, the same ones the mobile SDK tests, over
 * real signed records, links, statements and heads.
 */

const CIRCLE = 'c1c1c1c1-2222-4333-8444-555555555555';
const NOW = 1_790_300_000;

await sodiumInit.ready;
const sodium = sodiumInit;
beforeAll(async () => {
  await initCrypto();
});

/** An in-memory localStorage (the record state lives there). */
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
const useStorage = (storage: Storage) => {
  (globalThis as { localStorage?: Storage }).localStorage = storage;
};
function installStorage(): void {
  useStorage(memoryStorage());
}
beforeEach(() => installStorage());

// ---------------------------------------------------------------------------
// Accounts, statements, members
// ---------------------------------------------------------------------------

class Acct {
  readonly uid: string;
  readonly sk: Uint8Array;
  readonly signing: Uint8Array;
  readonly sharing: Uint8Array;

  constructor(n: number, keys?: { signSeed: number; shareSeed: number }) {
    const h = n.toString(16).padStart(2, '0');
    this.uid = `${h}${h}${h}${h}-0000-4000-8000-0000000000${h}`;
    const pair = sodium.crypto_sign_seed_keypair(new Uint8Array(32).fill(keys?.signSeed ?? n));
    this.sk = pair.privateKey;
    this.signing = pair.publicKey;
    this.sharing = sodium.crypto_scalarmult_base(new Uint8Array(32).fill(keys?.shareSeed ?? n ^ 0x5a));
  }

  /** An account with exactly these fields. */
  static from(uid: string, sk: Uint8Array, signing: Uint8Array, sharing: Uint8Array): Acct {
    return Object.assign(Object.create(Acct.prototype) as Acct, { uid, sk, signing, sharing });
  }

  /** The same account after a key reset. */
  reset(signSeed: number, shareSeed: number): Acct {
    return new Acct(parseInt(this.uid.slice(0, 2), 16), { signSeed, shareSeed });
  }

  /** Another account (another user id) with this one's keys. */
  withUid(uid: string): Acct {
    return Acct.from(uid, this.sk, this.signing, this.sharing);
  }

  /** This account with another signing key, the same sharing key. */
  withSigningSeed(seed: number): Acct {
    const pair = sodium.crypto_sign_seed_keypair(new Uint8Array(32).fill(seed));
    return Acct.from(this.uid, pair.privateKey, pair.publicKey, this.sharing);
  }

  /** As a browser that confirms them sees them: on the list, as a member. */
  member(over: Partial<Member> = {}): Member {
    return {
      userId: this.uid,
      uid: uuidToBytes(this.uid),
      sharing: this.sharing,
      signing: this.signing,
      confirmed: true,
      listed: true,
      listedRole: 'member',
      statements: [],
      personConfirmedKeys: false,
      serverSaysKeyless: false,
      ...over,
    };
  }

  statement(kind: 1 | 2 | 3, subject: Acct | null, atVersion: number, issuedAt: number, circle = CIRCLE): HeldStatement {
    const fields: MembershipStatement = {
      kind,
      circleId: circle,
      statementId: crypto.randomUUID(),
      signerUserId: this.uid,
      issuedAt,
      expiresAt: kind === 3 ? 0 : issuedAt + INVITATION_LIFETIME_SECS,
      atVersion,
      ...(kind === 2
        ? { subjectEmail: 'someone@example.com' }
        : { subjectUserId: subject!.uid, subjectSharingKeyHex: hex(subject!.sharing), subjectSigningKeyHex: hex(subject!.signing) }),
    };
    const bytes = encodeStatement(fields);
    return {
      fields,
      bytes,
      signature: sodium.crypto_sign_detached(membershipStatementDigest(bytes), this.sk),
      signer: this.uid,
      subject: subject?.uid,
    };
  }

  /** An invitation from this account, fresh (issued an hour ago). */
  invite(subject: Acct, atVersion: number): HeldStatement {
    return this.statement(1, subject, atVersion, NOW - 3600);
  }

  admit(subject: Acct, atVersion: number): HeldStatement {
    return this.statement(3, subject, atVersion, NOW - 60);
  }

  signHead(circle: string, version: number, chain: Uint8Array, by: Uint8Array = this.sk, format: RecordFormat = 1): SignedHead {
    const head = encodeHead({ format, circleId: uuidToBytes(circle), userId: uuidToBytes(this.uid), version, chain });
    return { head, signature: sodium.crypto_sign_detached(headDigest(head), by) };
  }
}

// ---------------------------------------------------------------------------
// A circle's history as the server holds it
// ---------------------------------------------------------------------------

function keyOf(version: number): Uint8Array {
  const k = new Uint8Array(32);
  new DataView(k.buffer).setUint32(0, version, true);
  k[4] = 0xc1;
  return k;
}

/** The new key a test browser's builder makes: only it, and those it wraps it for, hold it. */
const BUILT_KEY = new Uint8Array(32).fill(0x4b);

/** What only `acct`'s browser holds for a record it builds (lib/crypto's `recordMaterial`). */
function materialOf(acct: Acct): RecordMaterial {
  return {
    ownSharing: acct.sharing,
    ownSigning: acct.signing,
    keyTag: (digest) => keyTag(BUILT_KEY, digest),
    sign: (digest) => sodium.crypto_sign_detached(digest, acct.sk),
  };
}

const cmpBytes = (a: Uint8Array, b: Uint8Array) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};

class History {
  keys = new Map<number, Uint8Array>();
  records = new Map<number, [WireRecord, Uint8Array]>();
  links: ChainLink[] = [];
  /** The format the next record is written in: a format-2 record links its predecessor's whole signed wire. */
  format: RecordFormat = 1;

  constructor(public secret: Uint8Array) {}

  static genesis(creator: Acct, format: RecordFormat = 1): History {
    const h = new History(circleSecret(keyOf(1)));
    h.format = format;
    h.keys.set(1, keyOf(1));
    h.push('genesis', 1, 0, new Uint8Array(32), 0, creator, [h.entry(creator, 'included', 'owner')]);
    return h;
  }

  clone(): History {
    const h = new History(this.secret);
    h.keys = new Map(this.keys);
    h.records = new Map(this.records);
    h.links = [...this.links];
    h.format = this.format;
    return h;
  }

  /**
   * A circle made without refresh records, with keys 1..V0-1, its
   * transition at V0 by `writer`, made over `anchorKey` for V0 - 1.
   */
  static transitionOver(writer: Acct, v0: number, anchorKey: Uint8Array, list: Array<[Acct, EntryState, ChainRole]>): History {
    const h = new History(circleSecret(anchorKey));
    for (let v = 1; v < v0; v++) h.keys.set(v, keyOf(v));
    h.keys.set(v0 - 1, anchorKey);
    for (let v = 2; v < v0; v++) h.addLink(v, v - 1);
    h.push('transition', v0, 0, new Uint8Array(32), v0 - 1, writer, rows(h, list));
    return h;
  }

  static transition(writer: Acct, v0: number, list: Array<[Acct, EntryState, ChainRole]>): History {
    return History.transitionOver(writer, v0, keyOf(v0 - 1), list);
  }

  code(a: Acct): Uint8Array {
    return memberCode(this.secret, uuidToBytes(a.uid));
  }

  entry(a: Acct, state: EntryState, role: ChainRole): RecordEntry {
    const code = this.code(a);
    return { code, state, role, commitment: keyCommitment(this.secret, code, a.sharing, a.signing) };
  }

  latest(): number {
    return Math.max(...this.records.keys());
  }

  push(kind: RecordKind, version: number, prevVersion: number, prevChain: Uint8Array, linkTo: number, signer: Acct, entries: RecordEntry[]): number {
    const body = {
      format: this.format,
      kind,
      circleId: uuidToBytes(CIRCLE),
      version,
      prevVersion,
      prevChain,
      linkTo,
      signerCode: this.code(signer),
      issuedAt: BigInt(NOW - 1000 + version),
      entries: [...entries].sort((x, y) => cmpBytes(x.code, y.code)),
    };
    const bytes = encodeBody(body);
    if (!this.keys.has(version)) this.keys.set(version, keyOf(version));
    const digest = recordDigest(bytes);
    const tag = keyTag(this.keys.get(version)!, digest);
    // A transition also carries the anchor tag, over the key it links to.
    const anchor = kind === 'transition' ? anchorTag(this.keys.get(linkTo)!, digest) : undefined;
    const signature = sodium.crypto_sign_detached(signedDigest(bytes, tag, anchor), signer.sk);
    const wire = parseWire(new Uint8Array([...bytes, ...tag, ...(anchor ?? [])]));
    this.records.set(version, [wire, signature]);
    if (linkTo >= 1) this.addLink(version, linkTo);
    return version;
  }

  addLink(from: number, to: number): void {
    this.addRawLink(from, to, this.keys.get(from)!, this.keys.get(to)!);
  }

  addRawLink(from: number, to: number, fromKey: Uint8Array, carried: Uint8Array): void {
    this.links.push(rawLink(from, to, fromKey, carried));
  }

  /** A rotation (or repair) by `signer` to the next version, linking the record before in this history's format. */
  rotate(kind: RecordKind, signer: Acct, entries: RecordEntry[], linkTo?: number): number {
    const prev = this.latest();
    const [before, beforeSignature] = this.records.get(prev)!;
    const prevChain = this.format === 2 ? recordWireChain(before, beforeSignature) : recordChain(before);
    return this.push(kind, prev + 1, prev, prevChain, linkTo ?? prev, signer, entries);
  }

  signed(): SignedRecord[] {
    return [...this.records]
      .sort(([a], [b]) => a - b)
      .map(([, [wire, signature]]) => ({ wire: wireBytes(wire), signature }));
  }

  chain(version: number): Uint8Array {
    return recordChain(this.records.get(version)![0]);
  }

  /** The wire_chain of the copy served for `version`: what a format-2 record, or a format-2 head, names. */
  wire(version: number): Uint8Array {
    return recordWireChain(...this.records.get(version)!);
  }

  /** What the server holds once it took `built`: the record, its key (the builder's) and its link. Formats only go up: the next records are in its format. */
  took(built: BuiltRecord): History {
    const h = this.clone();
    h.keys.set(built.version, BUILT_KEY);
    h.records.set(built.version, [built.wire, built.signature]);
    h.addLink(built.version, built.linkTo);
    h.format = built.wire.body.format;
    return h;
  }
}

function rawLink(from: number, to: number, fromKey: Uint8Array, carried: Uint8Array): ChainLink {
  const nonce = new Uint8Array(24).fill((from ^ to) & 0xff);
  return {
    from_version: from,
    to_version: to,
    nonce: hex(nonce),
    encrypted_key: hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(carried, null, null, nonce, fromKey)),
  };
}

const rows = (h: History, list: Array<[Acct, EntryState, ChainRole]>) => list.map(([a, s, r]) => h.entry(a, s, r));

// ---------------------------------------------------------------------------
// A browser: its keys, its records
// ---------------------------------------------------------------------------

class MemKeys implements KeyStore {
  readonly map = new Map<string, Map<number, Uint8Array>>();

  held(circleId: string): Array<[number, Uint8Array]> {
    return [...(this.map.get(circleId.toLowerCase()) ?? new Map<number, Uint8Array>())].filter(([v]) => v >= 1);
  }

  drop(circleId: string, version: number): boolean {
    return this.map.get(circleId.toLowerCase())?.delete(version) ?? false;
  }

  addVerified(circleId: string, version: number, key: Uint8Array): boolean {
    const id = circleId.toLowerCase();
    const versions = this.map.get(id) ?? new Map<number, Uint8Array>();
    this.map.set(id, versions);
    if (versions.has(version)) return false;
    versions.set(version, key);
    return true;
  }

  versions(circleId = CIRCLE): number[] {
    return this.held(circleId).map(([v]) => v).sort((a, b) => a - b);
  }

  newest(circleId = CIRCLE): number | undefined {
    const v = this.versions(circleId);
    return v.length ? v[v.length - 1] : undefined;
  }
}

/**
 * One browser of `acct`: its own keys, its own localStorage (two devices of one
 * account never share one), its records.
 */
class Device {
  readonly keys = new MemKeys();
  readonly storage = memoryStorage();
  private engine: RefreshRecords;
  /** The key pairs this account restored from before a password reset (none unless a test sets them). */
  pairs: Array<{ sharing: Uint8Array; signing: Uint8Array }> = [];

  /** `mldsa`: the ML-DSA keys this browser knows (none unless a test gives them). */
  constructor(readonly acct: Acct, readonly mldsa?: MlDsaKeys) {
    this.engine = new RefreshRecords(acct.uid, this.keys, () => acct.signing, () => this.pairs, mldsa);
  }

  /** The engine, with this browser's storage in place. */
  get records(): RefreshRecords {
    useStorage(this.storage);
    return this.engine;
  }

  /** A new page load: the record state from storage, the same keys (re-imported). */
  reload(): void {
    this.engine = new RefreshRecords(this.acct.uid, this.keys, () => this.acct.signing, () => this.pairs, this.mldsa);
  }

  give(h: History, version: number): void {
    this.keys.addVerified(CIRCLE, version, h.keys.get(version)!);
  }

  import(h: History, members: ListedMember[], complete = true, extra: { ownHead?: SignedHead; heads?: MemberHead[]; records?: SignedRecord[] } = {}): RefreshRecordsReport {
    return this.records.importRecords(CIRCLE, extra.records ?? h.signed(), h.links, members, complete, extra.ownHead ?? null, extra.heads ?? [], NOW);
  }

  sealing(circleId = CIRCLE): number | null {
    return this.records.sealingVersion(circleId);
  }

  eligible(members: ListedMember[], who: Acct, purpose: 'include' | 'deliver' = 'include') {
    const answer = this.records.refreshEligibility(CIRCLE, members, purpose, NOW);
    if (!answer.ok) throw new Error(`no eligibility: ${answer.reason}`);
    return answer.members.find((e) => e.userId === who.uid)!;
  }

  kept() {
    useStorage(this.storage);
    return readRecordState(this.acct.uid, CIRCLE);
  }

  /** This browser's builder: a `kind` record for `planned` ([who, state, role?]). */
  build(kind: BuiltKind, planned: Array<[Acct, EntryState, ChainRole?]>, members: ListedMember[], complete = true): BuiltRecord {
    return this.records.prepareRecordedRotation({
      circleId: CIRCLE,
      sender: this.acct.uid,
      kind,
      planned: planned.map(([who, state, role]) => ({ userId: who.uid, state, ...(role ? { role } : {}) })),
      listed: members,
      rosterComplete: complete,
      material: materialOf(this.acct),
      now: NOW,
    });
  }

  /** The server took `built`: the record is this browser's own, and its key is held (lib/crypto's finalize). */
  took(built: BuiltRecord): void {
    this.records.takeOwnRecord(CIRCLE, built);
    this.keys.addVerified(CIRCLE, built.version, BUILT_KEY);
  }
}

function stateOf(report: RefreshRecordsReport, version: number): [RecordVersionState, RecordProblem] {
  const row = report.versions.find((r) => r.version === version);
  if (!row) throw new Error(`v${version} not in ${JSON.stringify(report.versions)}`);
  return [row.state, row.problem];
}

/** A browser of `acct` that accepted v1 as the lone first record, then imports `h` holding `keys`. */
function deviceAt(acct: Acct, creator: Acct, h: History, members: Member[], keys: number[], mldsa?: MlDsaKeys): [Device, RefreshRecordsReport] {
  const device = new Device(acct, mldsa);
  device.give(h, 1);
  const genesisOnly = History.genesis(creator);
  genesisOnly.links = [];
  const first = device.import(genesisOnly, members);
  expect(stateOf(first, 1)[0]).toBe('accepted');
  for (const v of keys) device.give(h, v);
  return [device, device.import(h, members)];
}

/** The owner A, member B, admin C and member D, all invited by the owner at v1 and included at v2. */
function four(): [Acct, Acct, Acct, Acct, History] {
  const [a, b, c, d] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xd1)];
  const h = History.genesis(a);
  h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]));
  return [a, b, c, d, h];
}

function fourMembers(a: Acct, b: Acct, c: Acct, d: Acct): Member[] {
  return [
    a.member({ listedRole: 'owner' }),
    b.member({ statements: [a.invite(b, 1)] }),
    c.member({ statements: [a.invite(c, 1)], listedRole: 'admin' }),
    d.member({ statements: [a.invite(d, 1)] }),
  ];
}

const all4 = (h: History, a: Acct, b: Acct, c: Acct, d: Acct, over: Partial<Record<'a' | 'b' | 'c' | 'd', [EntryState, ChainRole]>> = {}) =>
  rows(h, [
    [a, ...(over.a ?? ['included', 'owner'])],
    [b, ...(over.b ?? ['included', 'member'])],
    [c, ...(over.c ?? ['included', 'admin'])],
    [d, ...(over.d ?? ['included', 'member'])],
  ]);

/**
 * One record by `signer` on top of four()'s v2, judged by the owner's browser
 * with the members as `edit` leaves them.
 */
function judged(
  signerOf: (a: Acct, b: Acct, c: Acct, d: Acct) => Acct,
  entries: (h: History, a: Acct, b: Acct, c: Acct, d: Acct) => RecordEntry[],
  edit: (m: Member[]) => void = () => {},
): { state: RecordVersionState; problem: RecordProblem; device: Device; members: Member[]; d: Acct } {
  const [a, b, c, d, h] = four();
  h.rotate('rotation', signerOf(a, b, c, d), entries(h, a, b, c, d));
  const members = fourMembers(a, b, c, d);
  edit(members);
  const [device, report] = deviceAt(a, a, h, members, [2, 3]);
  const [state, problem] = stateOf(report, 3);
  return { state, problem, device, members, d };
}

/** four() plus one record by `signer` whose entries `edit` may change, judged by the owner's browser. */
function oneMore(signerOf: (a: Acct, b: Acct, c: Acct, d: Acct) => Acct, edit: (h: History, v3: RecordEntry[]) => RecordEntry[]) {
  const [a, b, c, d, h] = four();
  h.rotate('rotation', signerOf(a, b, c, d), edit(h, all4(h, a, b, c, d)));
  const [, report] = deviceAt(a, a, h, fourMembers(a, b, c, d), [2, 3]);
  return report.versions.find((r) => r.version === 3)!;
}

// ---------------------------------------------------------------------------
// The cases
// ---------------------------------------------------------------------------

describe('a chain from its first record', () => {
  it('a lone genesis is judged and sealed under', () => {
    const a = new Acct(0xa1);
    const h = History.genesis(a);
    const device = new Device(a);
    device.give(h, 1);
    const report = device.import(h, [a.member()]);
    expect(stateOf(report, 1)).toEqual(['accepted', 'none']);
    expect(report.sealingVersion).toBe(1);
    expect(device.sealing()).toBe(1);
    expect(device.records.circleHasRefreshRecords(CIRCLE)).toBe(true);
    expect(device.records.chainRole(CIRCLE, a.uid)).toBe('owner');
    expect(device.eligible([a.member()], a)).toMatchObject({ eligible: true, basis: 'countedByChain' });
  });

  it('newcomers need an owner\'s or admin\'s invitation', () => {
    // The SDK's fixture(): v2 names the owner A, member B and admin C; D is on the list only.
    const [a, b, c, d] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xd1)];
    const h = History.genesis(a);
    h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin']]));
    const members = [...fourMembers(a, b, c, d).slice(0, 3), d.member()];
    // A first device anchors on the latest record.
    const bDevice = new Device(b);
    bDevice.give(h, 2);
    expect(stateOf(bDevice.import(h, members), 2)[0]).toBe('accepted');
    // A browser that held v1's record judges v2 with the check of whom
    // it includes.
    const genesisOnly = History.genesis(a);
    genesisOnly.links = [];
    const owner = new Device(a);
    owner.give(h, 1);
    owner.import(genesisOnly, members);
    owner.give(h, 2);
    const report = owner.import(h, members);
    expect(stateOf(report, 2)).toEqual(['accepted', 'none']);
    expect(report.sealingVersion).toBe(2);
    // Without the invitations: waiting on an incomplete list, rejected on a complete one.
    const bare = members.map((m) => ({ ...m, statements: [] }));
    const fresh = new Device(a);
    fresh.give(h, 1);
    fresh.import(genesisOnly, bare);
    fresh.give(h, 2);
    const waiting = fresh.import(h, bare, false);
    expect(stateOf(waiting, 2)).toEqual(['waiting', 'r2NotAllowed']);
    expect(waiting.sealingVersion, 'nothing is sealed while v2 waits (is_behind), under v1 either').toBeNull();
    const rejected = fresh.import(h, bare, true);
    const row = rejected.versions.find((r) => r.version === 2)!;
    expect([row.state, row.problem]).toEqual(['rejected', 'r2NotAllowed']);
    expect([...row.notAllowed].sort()).toEqual([b.uid, c.uid]);
    expect(fresh.sealing(), 'nothing sealed while v2 is passed over here (is_behind)').toBeNull();
    expect(fresh.keys.newest(), 'held for reading, not sealed under').toBe(2);
    // A plain member's invitation makes nobody eligible.
    const byMember = members.map((m) => (m.userId === c.uid ? { ...m, statements: [b.invite(c, 1)] } : m));
    const other = new Device(a);
    other.give(h, 1);
    other.import(genesisOnly, byMember);
    other.give(h, 2);
    expect(stateOf(other.import(h, byMember), 2)[1]).toBe('r2NotAllowed');
  });

  it('the shared vector chain anchors a first device (the SDK\'s own file)', () => {
    const text = readFileSync(resolve(__dirname, '__vectors__', 'refresh_record_v1.txt'), 'utf8');
    const v: Record<string, string> = {};
    for (const line of text.split('\n')) {
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf('=');
      v[line.slice(0, i)] = line.slice(i + 1);
    }
    const who = (n: string): Member => ({
      userId: v[`${n}_user_id`],
      uid: uuidToBytes(v[`${n}_user_id`]),
      sharing: unhex(v[`${n}_sharing_pk`]),
      signing: unhex(v[`${n}_signing_pk`]),
      confirmed: true,
      listed: true,
      listedRole: 'member',
      statements: [],
      personConfirmedKeys: false,
      serverSaysKeyless: false,
    });
    const records = [1, 2, 3, 4].map((i) => ({ wire: unhex(v[`r${i}_record_wire`]), signature: unhex(v[`r${i}_signature`]) }));
    const links = ([[2, 1], [3, 2], [4, 2]] as const).map(([f, t]) => ({
      from_version: f,
      to_version: t,
      encrypted_key: v[`link_${f}_${t}_encrypted_key`],
      nonce: v[`link_${f}_${t}_nonce`],
    }));
    const circle = v.circle_id;
    const keys = new MemKeys();
    const me = who('D');
    const engine = new RefreshRecords(me.userId, keys, () => me.signing);
    keys.addVerified(circle, 4, unhex(v.key_v4));
    const members = ['A', 'C', 'D'].map(who);
    const report = engine.importRecords(circle, records, links, members, true, null, [], NOW);
    expect(stateOf(report, 4)[0]).toBe('accepted');
    expect(engine.sealingVersion(circle)).toBe(4);
    // The walk took the named 4 -> 2 step and 2 -> 1, and kept both keys.
    expect(keys.versions(circle)).toEqual([1, 2, 4]);
    // The chain says: A owner, C admin, D member; B removed; E departed.
    expect(engine.chainRole(circle, v.A_user_id)).toBe('owner');
    expect(engine.chainRole(circle, v.C_user_id)).toBe('admin');
    expect(engine.chainRole(circle, v.B_user_id)).toBeUndefined();
    const everyone = ['A', 'B', 'C', 'D', 'E'].map(who);
    const answer = engine.refreshEligibility(circle, everyone, 'include', NOW);
    if (!answer.ok) throw new Error('no eligibility');
    const of = (n: string) => answer.members.find((e) => e.userId === v[`${n}_user_id`])!;
    expect(of('D').eligible && of('A').eligible).toBe(true);
    expect(of('B')).toMatchObject({ eligible: false, removedByOwnerOrAdmin: true });
    // With r3's signature one bit off, the first device anchors before it, not
    // on r4, and waits at r3: never passed over.
    const bad = records.map((r, i) => (i === 2 ? { ...r, signature: r.signature.map((x, j) => (j === 5 ? x ^ 1 : x)) } : r));
    installStorage();
    const keys2 = new MemKeys();
    keys2.addVerified(circle, 4, unhex(v.key_v4));
    const engine2 = new RefreshRecords(me.userId, keys2, () => me.signing);
    const report2 = engine2.importRecords(circle, bad, links, members, true, null, [], NOW);
    expect(stateOf(report2, 3)).toEqual(['waiting', 'signature']);
    expect(report2.versions.some((r) => r.version === 4), 'nothing after it is judged').toBe(false);
    expect(report2.askForFreshCopy, 'no key copy asked for: it would cure nothing').toBe(false);
    expect(engine2.sealingVersion(circle), 'nothing sealed while v3 waits (is_behind)').toBeNull();
  });
});

describe('removals, repairs and the keys a record vouches for', () => {
  it('a removed member never comes back by old statements', () => {
    const [a, b, c, x] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xe1)];
    const h = History.genesis(a);
    h.rotate('rotation', a, all4(h, a, b, c, x));
    // v3: the owner ejects X.
    h.rotate('rotation', a, all4(h, a, b, c, x, { d: ['removed', 'member'] }));
    const members = (xStatements: HeldStatement[]) => [
      a.member({ listedRole: 'owner' }),
      b.member({ statements: [a.invite(b, 1)] }),
      c.member({ statements: [a.invite(c, 1)], listedRole: 'admin' }),
      // The server keeps listing X, with X's old invitation.
      x.member({ statements: xStatements }),
    ];
    const old = members([a.invite(x, 1)]);
    const [device, report] = deviceAt(a, a, h, old, [2, 3]);
    expect(stateOf(report, 3)).toEqual(['accepted', 'none']);
    expect(device.eligible(old, x)).toMatchObject({ eligible: false, removedByOwnerOrAdmin: true, removedAtVersion: 3 });
    expect(device.eligible(old, x, 'deliver').eligible).toBe(false);
    // A record that includes X again on its old invitation is refused.
    h.rotate('rotation', c, all4(h, a, b, c, x));
    device.give(h, 4);
    expect(stateOf(device.import(h, old), 4)).toEqual(['rejected', 'r2NotAllowed']);
    expect(device.sealing(), 'nothing is sealed while v4 is passed over here (is_behind)').toBeNull();
    // A new admission by an admin in the chain, at or after the removal, brings
    // X back; one before it, or by a plain member, does not.
    expect(device.eligible(members([c.admit(x, 3)]), x).basis).toBe('admission');
    expect(device.eligible(members([c.admit(x, 2)]), x).eligible).toBe(false);
    expect(device.eligible(members([b.admit(x, 3)]), x).eligible).toBe(false);
    // A new invitation by the owner after the removal counts (c).
    expect(device.eligible(members([a.invite(x, 3)]), x).basis).toBe('invitation');
  });

  it('an invented member is refused, and a repair follows', () => {
    const [a, b, c, d, h] = four();
    const ghost = new Acct(0x66);
    h.rotate('rotation', c, [...all4(h, a, b, c, d), h.entry(ghost, 'included', 'member')]);
    const members = fourMembers(a, b, c, d);
    const [device, report] = deviceAt(a, a, h, members, [2, 3]);
    const row = report.versions.find((r) => r.version === 3)!;
    expect([row.state, row.problem, row.unmatched]).toEqual(['rejected', 'r2UnmatchedEntry', 1]);
    expect(device.sealing(), 'nothing is sealed while v3 is passed over here (is_behind)').toBeNull();
    expect(device.keys.newest(), 'held, for reading').toBe(3);
    // On an incomplete list it only waits.
    const other = new Device(a);
    other.give(h, 1);
    const genesisOnly = History.genesis(a);
    genesisOnly.links = [];
    other.import(genesisOnly, members);
    other.give(h, 2);
    other.give(h, 3);
    expect(stateOf(other.import(h, members, false), 3)).toEqual(['waiting', 'r2UnmatchedEntry']);
    expect(other.sealing(), 'nothing sealed while v3 waits (is_behind)').toBeNull();
    // The owner's repair links the rejected record and names the ghost departed.
    h.rotate('repair', a, [...all4(h, a, b, c, d), h.entry(ghost, 'departed', 'member')], 3);
    device.give(h, 4);
    expect(stateOf(device.import(h, members), 4)).toEqual(['accepted', 'none']);
    expect(device.sealing()).toBe(4);
  });

  it('a copy that fails its record\'s tag is never used, and a right one resumes', () => {
    const [a, b, c, d, h2] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h2, members, [2]);
    expect(device.sealing()).toBe(2);
    const h3 = h2.clone();
    h3.rotate('rotation', a, all4(h3, a, b, c, d));
    const right = h3.keys.get(3)!;
    // The server hands this browser its own key as v3, before the record.
    const swapped = new Uint8Array(32).fill(0x99);
    expect(device.keys.addVerified(CIRCLE, 3, swapped)).toBe(true);
    // With the record held, the copy is dropped.
    const report = device.import(h3, members);
    expect(stateOf(report, 3)).toEqual(['reference', 'keyTag']);
    expect(report.askForFreshCopy).toBe(true);
    expect(device.sealing(), 'v3, the reference above v2, holds every seal (F-REF-HEAD)').toBeNull();
    expect(device.keys.newest()).toBe(2);
    // Another wrong copy is refused; the right one is taken, and v3 is accepted.
    expect(device.records.copyContradictsRecord(CIRCLE, 3, swapped)).toBe(true);
    expect(device.records.copyContradictsRecord(CIRCLE, 3, right)).toBe(false);
    device.keys.addVerified(CIRCLE, 3, right);
    device.records.acceptReferenceWithKey(CIRCLE, 3);
    expect(device.sealing()).toBe(3);
    // It stays so after a reload.
    device.reload();
    expect(device.sealing()).toBe(3);
  });

  it('J: a wrong key at the anchor derives no secret', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    // v2's link carries another key than v1's.
    const bad = h.clone();
    bad.links = [];
    bad.addRawLink(2, 1, bad.keys.get(2)!, new Uint8Array(32).fill(0x77));
    const device = new Device(d);
    device.give(h, 2);
    const report = device.import(bad, members);
    expect(stateOf(report, 2)).toEqual(['waiting', 'chainWalk']);
    expect(report.askForFreshCopy).toBe(true);
    expect(device.sealing(), 'nothing is sealed').toBeNull();
    expect(device.records.refreshEligibility(CIRCLE, members, 'include', NOW)).toEqual({ ok: false, reason: 'notImported' });
    expect(device.keys.versions(), 'the wrong key is not kept').toEqual([2]);
    // The right link: the secret, and v2 accepted.
    expect(stateOf(device.import(h, members), 2)[0]).toBe('accepted');
    expect(device.sealing()).toBe(2);
    expect(hex(device.keys.held(CIRCLE).find(([v]) => v === 1)![1]), "v1's key, checked, is kept").toBe(hex(h.keys.get(1)!));
  });

  it('a link below the signer\'s floor is refused', () => {
    const [a, b, c, d, h] = four();
    const low = h.clone();
    low.rotate('rotation', c, all4(low, a, b, c, d), 1);
    expect(stateOf(deviceAt(a, a, low, fourMembers(a, b, c, d), [2, 3])[1], 3)).toEqual(['rejected', 'floor']);
    h.rotate('rotation', c, all4(h, a, b, c, d), 2);
    expect(stateOf(deviceAt(a, a, h, fourMembers(a, b, c, d), [2, 3])[1], 3)[0]).toBe('accepted');
  });

  it('a version never received is the reference for the next', () => {
    const [a, b, c, x, h] = four();
    // v3: admin C ejects X and leaves the owner pending; A never gets key 3.
    h.rotate('rotation', c, rows(h, [[a, 'pending', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [x, 'removed', 'member']]));
    // v4: the owner rotates from below, down to v2, the last it was included in.
    const back = h.clone();
    back.rotate('rotation', a, rows(back, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin']]), 2);
    const members = fourMembers(a, b, c, x);
    const [device, report] = deviceAt(a, a, back, members, [2, 4]);
    expect(stateOf(report, 3)).toEqual(['reference', 'none']);
    expect(stateOf(report, 4)).toEqual(['accepted', 'none']);
    expect(device.sealing()).toBe(4);
    expect(device.eligible(members, x).eligible, "v3's removal holds").toBe(false);
    // A from-below rotation that brings X back on its old invitation is refused.
    h.rotate('rotation', a, all4(h, a, b, c, x), 2);
    expect(stateOf(deviceAt(a, a, h, members, [2, 4])[1], 4)).toEqual(['rejected', 'r2NotAllowed']);
  });

  it('links on a recorded circle are named and checked', () => {
    const [a, b, c, d, h] = four();
    h.rotate('rotation', c, all4(h, a, b, c, d, { a: ['pending', 'owner'] }));
    h.rotate('rotation', a, all4(h, a, b, c, d), 2);
    // A fresh browser holding only key 4: the walk takes the named 4 -> 2 step
    // and the one-step 2 -> 1, each checked, and keeps them.
    const device = new Device(d);
    device.give(h, 4);
    expect(stateOf(device.import(h, fourMembers(a, b, c, d)), 4)[0]).toBe('accepted');
    expect(device.keys.versions()).toEqual([1, 2, 4]);
    const rule = (from: number, to: number) => device.records.linkRule(CIRCLE, from, to);
    // An unnamed multi-step link is refused.
    expect(rule(4, 1).rule).toBe('refuse');
    // The named step checks the key it yields against v2's record.
    const named = rule(4, 2);
    if (named.rule !== 'checked') throw new Error('4 -> 2 is named');
    expect(named.verifies(h.keys.get(2)!)).toBe(true);
    expect(named.verifies(h.keys.get(1)!)).toBe(false);
    // A one-step link: the right key only.
    const one = rule(4, 3);
    if (one.rule !== 'checked') throw new Error('4 -> 3 is one step');
    expect(one.verifies(new Uint8Array(32).fill(0x31))).toBe(false);
    expect(one.verifies(h.keys.get(3)!)).toBe(true);
    // A legacy circle: the rule without records.
    expect(device.records.linkRule('d0d0d0d0-2222-4333-8444-555555555555', 4, 3)).toEqual({ rule: 'legacy' });
  });
});

describe('roles and removals (2.5)', () => {
  it('removals need an owner or admin, and never touch the owner', () => {
    // A plain member's record removing the owner: refused.
    let r = judged((_a, b) => b, (h, a, b, c, d) => all4(h, a, b, c, d, { a: ['removed', 'owner'] }));
    expect([r.state, r.problem]).toEqual(['rejected', 'removal']);
    // A plain member's record removing a member still listed: refused.
    r = judged((_a, b) => b, (h, a, b, c, d) => all4(h, a, b, c, d, { d: ['removed', 'member'] }));
    expect([r.state, r.problem]).toEqual(['rejected', 'removal']);
    // An admin's record removing the owner: refused.
    r = judged((_a, _b, c) => c, (h, a, b, c, d) => all4(h, a, b, c, d, { a: ['removed', 'owner'] }));
    expect([r.state, r.problem]).toEqual(['rejected', 'removal']);
    // An admin's eject: it counts, and sticks while the server lists D.
    r = judged((_a, _b, c) => c, (h, a, b, c, d) => all4(h, a, b, c, d, { d: ['removed', 'member'] }));
    expect(r.state).toBe('accepted');
    expect(r.device.eligible(r.members, r.d, 'deliver')).toMatchObject({ eligible: false, removedByOwnerOrAdmin: true });
    // A plain member's record naming a member who left (off this list): the departure counts.
    r = judged((_a, b) => b, (h, a, b, c, d) => all4(h, a, b, c, d, { d: ['departed', 'member'] }), (m) => { m[3].listed = false; });
    expect(r.state).toBe('accepted');
    expect(r.device.eligible(r.members, r.d).eligible).toBe(false);
    // A real departure this browser's list hasn't caught up with: pending here, no refusal.
    r = judged((_a, b) => b, (h, a, b, c, d) => all4(h, a, b, c, d, { d: ['departed', 'member'] }));
    expect(r.state).toBe('accepted');
    expect(r.device.eligible(r.members, r.d).basis).toBe('countedByChain');
  });

  it('only the chain\'s owner changes roles', () => {
    let r = judged((_a, b) => b, (h, a, b, c, d) => all4(h, a, b, c, d, { d: ['included', 'admin'] }));
    expect([r.state, r.problem]).toEqual(['rejected', 'role']);
    r = judged((_a, _b, c) => c, (h, a, b, c, d) => all4(h, a, b, c, d, { b: ['included', 'admin'] }));
    expect([r.state, r.problem]).toEqual(['rejected', 'role']);
    r = judged((a) => a, (h, a, b, c, d) => all4(h, a, b, c, d, { d: ['included', 'admin'] }));
    expect(r.state).toBe('accepted');
    expect(r.device.records.chainRole(CIRCLE, r.d.uid)).toBe('admin');
    // A newcomer comes in as "member" unless the owner signs.
    const n = new Acct(0x70);
    r = judged(
      (_a, _b, c) => c,
      (h, a, b, c, d) => [...all4(h, a, b, c, d), h.entry(n, 'included', 'admin')],
      (m) => { m.push(n.member({ statements: [new Acct(0xc1).invite(n, 2)] })); },
    );
    expect([r.state, r.problem]).toEqual(['rejected', 'role']);
  });

  it('a plain member\'s record never removes an owner or admin', () => {
    // Both "departed" in a plain member's record, with a hostile list that drops
    // them at its import: neither departure counts; both read as pending, the
    // record stands.
    const [a, b, c, d, h] = four();
    const [device, first] = deviceAt(a, a, h, fourMembers(a, b, c, d), [2]);
    expect(stateOf(first, 2)[0]).toBe('accepted');
    h.rotate('rotation', b, all4(h, a, b, c, d, { a: ['departed', 'owner'], c: ['departed', 'admin'] }));
    const hostile = fourMembers(a, b, c, d);
    hostile[0].listed = false;
    hostile[2].listed = false;
    device.give(h, 3);
    expect(stateOf(device.import(h, hostile), 3)[0]).toBe('accepted');
    const r = { device, members: hostile };
    expect(r.device.eligible(r.members, a).basis).toBe('countedByChain');
    expect(r.device.eligible(r.members, c).basis).toBe('countedByChain');
    expect(r.device.records.chainRole(CIRCLE, a.uid)).toBe('owner');
  });

  it('only a chain admin listed as owner takes the chain, with the old owner\'s removal', () => {
    // A plain member listed as owner names itself owner: refused.
    let r = judged((_a, b) => b, (h, a, b, c, d) => all4(h, a, b, c, d, { a: ['removed', 'member'], b: ['included', 'owner'] }), (m) => { m[1].listedRole = 'owner'; });
    expect(r.state).toBe('rejected');
    // The admin listed as owner, without removing the old owner: refused.
    r = judged((_a, _b, c) => c, (h, a, b, c, d) => all4(h, a, b, c, d, { a: ['included', 'member'], c: ['included', 'owner'] }), (m) => { m[2].listedRole = 'owner'; });
    expect([r.state, r.problem]).toEqual(['rejected', 'role']);
    // The admin listed as owner, in the record that removes the old owner: accepted.
    r = judged((_a, _b, c) => c, (h, a, b, c, d) => all4(h, a, b, c, d, { a: ['removed', 'member'], c: ['included', 'owner'] }), (m) => { m[2].listedRole = 'owner'; });
    expect(r.state).toBe('accepted');
    expect(r.device.records.chainRole(CIRCLE, new Acct(0xc1).uid)).toBe('owner');
    expect(r.device.records.chainRole(CIRCLE, new Acct(0xa1).uid)).toBeUndefined();
    // The same record where the list does not show the admin as owner: refused.
    r = judged((_a, _b, c) => c, (h, a, b, c, d) => all4(h, a, b, c, d, { a: ['removed', 'member'], c: ['included', 'owner'] }));
    expect(r.state).toBe('rejected');
  });

  it('membership follows the last record that names someone', () => {
    const [a, b, c, d, h] = four();
    // B marks D departed, then omits D: a browser that still lists D keeps D in.
    h.rotate('rotation', b, all4(h, a, b, c, d, { d: ['departed', 'member'] }));
    h.rotate('rotation', b, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin']]));
    const members = fourMembers(a, b, c, d);
    const [device, report] = deviceAt(a, a, h, members, [2, 3, 4]);
    expect(stateOf(report, 4)[0]).toBe('accepted');
    expect(device.eligible(members, d).basis).toBe('countedByChain');
    // Off this browser's list, the departure counts; listed again, it undoes itself.
    const off = members.map((m) => (m.userId === d.uid ? { ...m, listed: false } : m));
    expect(device.eligible(off, d).eligible).toBe(false);
    expect(device.records.chainRole(CIRCLE, d.uid), 'a departure that counts: no role (no list here)').toBeUndefined();
    expect(device.eligible(members, d).eligible).toBe(true);
    // An eject never undoes itself, whatever the list says later.
    h.rotate('rotation', a, all4(h, a, b, c, d, { d: ['removed', 'member'] }));
    device.give(h, 5);
    expect(stateOf(device.import(h, members), 5)[0]).toBe('accepted');
    expect(device.eligible(members, d).eligible).toBe(false);
  });
});

describe('eligibility counts a member only through an inclusion accepted here', () => {
  // v3 by admin C includes a ghost this browser refuses; the owner's repair
  // v4 carries the ghost pending (listed) or departed (off the list), with
  // the commitment the rejected v3 gave. Accepted, v4 must not make the
  // ghost eligible here, as listed at v4 or listed again, for including or
  // for delivering; the chain still names them.
  for (const carried of ['pending', 'departed'] as const) {
    it(`a ghost carried ${carried} after a rejected v3 is not include or deliver eligible, even re-listed`, () => {
      const [a, b, c, d, h] = four();
      const ghost = new Acct(0x66);
      h.rotate('rotation', c, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [ghost, 'included', 'member']]));
      h.rotate('repair', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [ghost, carried, 'member']]), 3);
      const listed = [...fourMembers(a, b, c, d), ghost.member()];
      const unlisted = [...fourMembers(a, b, c, d), ghost.member({ listed: false })];
      const atV4 = carried === 'pending' ? listed : unlisted;
      for (const who of [a, b]) {
        const [device, report] = deviceAt(who, a, h, atV4, [2, 3, 4]);
        expect(stateOf(report, 3), 'v3 refused here').toEqual(['rejected', 'r2NotAllowed']);
        expect(stateOf(report, 4)).toEqual(['accepted', 'none']);
        for (const members of [atV4, listed]) {
          expect(device.eligible(members, ghost, 'include').eligible, 'include').toBe(false);
          expect(device.eligible(members, ghost, 'deliver').eligible, 'deliver').toBe(false);
        }
        if (carried === 'pending') expect(device.records.chainRole(CIRCLE, ghost.uid), 'the chain still names them').toBe('member');
        // A member included in an accepted record stays (a).
        expect(device.eligible(listed, d).basis).toBe('countedByChain');
      }
    });
  }
});

describe('an inclusion counts only when accepted here WITH THAT K; an invitation isn\'t spent by a pending carry', () => {
  it('a member whose keys change in a rejected record, then carried pending with them, is not eligible by their old inclusion', () => {
    const [a, b, c, d, h] = four();
    const before = fourMembers(a, b, c, d);
    const [device, first] = deviceAt(a, a, h, before, [2]);
    expect(stateOf(first, 2)).toEqual(['accepted', 'none']);
    // B's keys change. v3 by admin C includes B with the new keys, which this browser doesn't
    // confirm: refused here.
    const bNew = b.reset(0xb9, 0xba);
    h.rotate('rotation', c, rows(h, [[a, 'included', 'owner'], [bNew, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]));
    // A's repair carries B pending with the commitment v3 gave, and D pending with its own.
    h.rotate('repair', a, rows(h, [[a, 'included', 'owner'], [bNew, 'pending', 'member'], [c, 'included', 'admin'], [d, 'pending', 'member']]), 3);
    const members = before.map((m, i) => (i === 1 ? bNew.member({ statements: m.statements }) : m));
    device.give(h, 3);
    device.give(h, 4);
    const report = device.import(h, members);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2NotAllowed']);
    expect(stateOf(report, 4)).toEqual(['accepted', 'none']);
    expect(device.eligible(members, bNew, 'include').eligible, 'the carry with another commitment ended the inclusion').toBe(false);
    expect(device.eligible(members, bNew, 'deliver').eligible).toBe(false);
    // Carried with the same commitment, an inclusion stands: D, carried pending by the repair with
    // its own keys.
    expect(device.eligible(members, d).basis).toBe('countedByChain');
  });

  it('through two rejected tips: a carry with another K ends the inclusion, and a later carry with the first K again brings nothing back', () => {
    const [a, b, c, d, h] = four();
    const before = fourMembers(a, b, c, d);
    // 1. v2 includes B with K1.
    const [device, first] = deviceAt(a, a, h, before, [2]);
    expect(stateOf(first, 2)).toEqual(['accepted', 'none']);
    // 2. v3 by admin C names B with K2: refused here. A's repair v4 carries B pending with K2, the rejected tip's.
    const bNew = b.reset(0xb9, 0xba);
    h.rotate('rotation', c, rows(h, [[a, 'included', 'owner'], [bNew, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]));
    h.rotate('repair', a, rows(h, [[a, 'included', 'owner'], [bNew, 'pending', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]), 3);
    device.give(h, 3);
    device.give(h, 4);
    let report = device.import(h, before.map((m, i) => (i === 1 ? bNew.member({ statements: m.statements }) : m)));
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2NotAllowed']);
    expect(stateOf(report, 4)).toEqual(['accepted', 'none']);
    // 3. v5 by C names B with K1 again (an old key someone kept): refused here too. A's repair v6 carries B pending with K1.
    h.rotate('rotation', c, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]));
    h.rotate('repair', a, rows(h, [[a, 'included', 'owner'], [b, 'pending', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]), 5);
    device.give(h, 5);
    device.give(h, 6);
    report = device.import(h, before);
    expect(stateOf(report, 5)).toEqual(['rejected', 'r2NotAllowed']);
    expect(stateOf(report, 6)).toEqual(['accepted', 'none']);
    // B's K1 inclusion ended at step 2: (a) fails for B listed with K1 again.
    expect(device.eligible(before, b, 'include').eligible, 'the inclusion with the first keys stays ended').toBe(false);
    expect(device.eligible(before, b, 'deliver').eligible).toBe(false);
    expect(device.eligible(before, d).basis, 'the control: D\'s inclusion stands').toBe('countedByChain');
  });

  it('a member only ever carried pending, passed off the list with the carried keys, is not found as a signer: their record waits', () => {
    const [a, b, c, d, h] = four();
    const ghost = new Acct(0x66);
    // v3 by admin C includes a ghost this browser refuses; A's repair v4 carries the ghost pending.
    h.rotate('rotation', c, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [ghost, 'included', 'member']]));
    h.rotate('repair', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [ghost, 'pending', 'member']]), 3);
    const [device, report] = deviceAt(a, a, h, [...fourMembers(a, b, c, d), ghost.member()], [2, 3, 4]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2NotAllowed']);
    expect(stateOf(report, 4)).toEqual(['accepted', 'none']);
    // v5 signed by the ghost, who has left the list since; its row is passed with the keys the carry named.
    h.rotate('rotation', ghost, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [ghost, 'included', 'member']]));
    device.give(h, 5);
    expect(stateOf(device.import(h, [...fourMembers(a, b, c, d), ghost.member({ listed: false })]), 5), 'the carry vouched for nothing').toEqual(['waiting', 'signerUnknown']);
    expect(device.sealing(), 'nothing sealed while v5 waits (is_behind)').toBeNull();
    // The control: listed, the same row is found, and the record is judged.
    expect(stateOf(device.import(h, [...fourMembers(a, b, c, d), ghost.member()]), 5)[0]).toBe('rejected');
  });

  it('a state kept by an earlier build reads fail-closed: an included member still counts by the inclusion; a pending one waits for an admission', () => {
    const [a, b, c, d] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xd1)];
    const h = History.transition(a, 5, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'pending', 'admin'], [d, 'included', 'member']]);
    // v6 by A carries B pending with its own keys (an inclusion that, kept by this code, would stand).
    h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'pending', 'member'], [c, 'pending', 'admin'], [d, 'included', 'member']]));
    const members = fourMembers(a, b, c, d);
    const device = legacyDevice(a, 4);
    device.give(h, 5);
    device.give(h, 6);
    const report = device.import(h, members);
    expect(stateOf(report, 6)[0]).toBe('accepted');
    expect(device.eligible(members, b).basis, 'kept by this code: B\'s inclusion stands through the carry').toBe('countedByChain');
    const KEY = `pingolin.circle_refresh_records.${a.uid}`;
    const kept = JSON.parse(device.storage.getItem(KEY)!);
    for (const f of Object.values(kept[CIRCLE.toLowerCase()].facts) as Array<Record<string, unknown>>) {
      delete f.inclusion;
      delete f.lastNamedNotPending;
    }
    device.storage.setItem(KEY, JSON.stringify(kept));
    device.reload();
    device.import(h, members);
    expect(device.eligible(members, d).basis, 'an inclusion kept as one').toBe('countedByChain');
    // Pending facts kept before read with no inclusion, and spend by their version: out, until
    // admitted.
    expect(device.eligible(members, b).eligible, 'B, pending: fail-closed').toBe(false);
    expect(device.eligible(members, c).eligible, 'C, pending at the transition: fail-closed').toBe(false);
    const admitted = members.map((m, i) => (i === 2 ? { ...m, statements: [...m.statements, a.admit(c, 6)] } : m));
    expect(device.eligible(admitted, c).basis).toBe('admission');
  });

  it('a newcomer carried pending after its invitation is still eligible by it; a ghost with no invitation stays out', () => {
    const [a, b, c, d, h] = four();
    const [n, ghost] = [new Acct(0x70), new Acct(0x66)];
    // v3 by admin C includes N (invited by A at v2) and a ghost nobody allowed: refused here for the ghost.
    h.rotate('rotation', c, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [n, 'included', 'member'], [ghost, 'included', 'member']]));
    // A's repair carries both pending (the rejected tip names them).
    h.rotate('repair', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [n, 'pending', 'member'], [ghost, 'pending', 'member']]), 3);
    const members = [...fourMembers(a, b, c, d), n.member({ statements: [a.invite(n, 2)] }), ghost.member()];
    const [device, report] = deviceAt(a, a, h, members, [2, 3, 4]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2NotAllowed']);
    expect(stateOf(report, 4)).toEqual(['accepted', 'none']);
    expect(device.eligible(members, n).basis, 'the pending carry spent nothing').toBe('invitation');
    expect(device.eligible(members, ghost).eligible).toBe(false);
    expect(device.eligible(members, ghost, 'deliver').eligible).toBe(false);
  });
});

describe('eligibility on the web', () => {
  it('H: a statement under an older key never admits', () => {
    const [a, b, c, d, h] = four();
    const n = new Acct(0x70);
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h, members, [2]);
    // The admin C reset its keys; this browser confirms the new ones.
    const cNew = c.reset(0xc9, 0xca);
    const withNewC = (st: HeldStatement) => {
      const m = [...members];
      m[2] = cNew.member({ listedRole: 'admin' });
      m.push(n.member({ statements: [st] }));
      return m;
    };
    expect(device.eligible(withNewC(c.admit(n, 2)), n).eligible).toBe(false);
    expect(device.eligible(withNewC(cNew.admit(n, 2)), n).basis).toBe('admission');
  });

  it('a person\'s confirmation delivers, but never to someone removed', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h, members, [2]);
    const bNew = b.reset(0xb9, 0xba);
    const changed = (confirmed: boolean) => members.map((m, i) => (i === 1 ? bNew.member({ personConfirmedKeys: confirmed }) : m));
    expect(device.eligible(changed(true), bNew, 'deliver').basis).toBe('personConfirmed');
    expect(device.eligible(changed(true), bNew, 'include').eligible, 'a rotation needs (a) to (c)').toBe(false);
    expect(device.eligible(changed(false), bNew, 'deliver').eligible).toBe(false);
    h.rotate('rotation', a, all4(h, a, b, c, d, { b: ['removed', 'member'] }));
    device.give(h, 3);
    expect(stateOf(device.import(h, members), 3)[0]).toBe('accepted');
    expect(device.eligible(changed(true), bNew, 'deliver').eligible).toBe(false);
  });

  it('an absence rests on the statement\'s signed subject', () => {
    const [a, b, c, d, h] = four();
    const n = new Acct(0x70);
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h, members, [2]);
    const nRow = n.member({ statements: [a.invite(n, 2)] });
    expect(device.eligible([...members, nRow], n).basis).toBe('invitation');
    // The server names N with another user id, same keys: nobody is eligible by it.
    const otherId = '70707070-0000-4000-8000-00000000ffff';
    const relabelled = { ...nRow, userId: otherId, uid: uuidToBytes(otherId) };
    const answer = device.records.refreshEligibility(CIRCLE, [...members, relabelled], 'include', NOW);
    if (!answer.ok) throw new Error('no eligibility');
    expect(answer.members.find((e) => e.userId === otherId)!.eligible).toBe(false);
  });

  it('the three flags', () => {
    const [a, b, c, d, h] = four();
    const n = new Acct(0x70);
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h, members, [2]);
    const withN = (st: HeldStatement, over: Partial<Member> = {}) => [...members, n.member({ statements: [st], ...over })];
    const old = a.statement(1, n, 2, NOW - 8 * 86_400);
    expect(device.eligible(withN(old), n)).toMatchObject({ eligible: false, invitationExpired: true, invitationSignerNotChainAdmin: false });
    expect(device.eligible(withN(b.invite(n, 2)), n)).toMatchObject({ eligible: false, invitationSignerNotChainAdmin: true, invitationExpired: false });
    // A delivery also needs the server to say N holds no key.
    expect(device.eligible(withN(a.invite(n, 2)), n, 'deliver').eligible).toBe(false);
    expect(device.eligible(withN(a.invite(n, 2), { serverSaysKeyless: true }), n, 'deliver').basis).toBe('invitation');
  });

  it('B: an admission counts only at or after the circle\'s first record (a transition)', () => {
    // A circle made without refresh records, at key version 4; its
    // transition at v5.
    const [a, b, c, d] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xd1)];
    const h = new History(circleSecret(keyOf(4)));
    for (let v = 1; v <= 5; v++) h.keys.set(v, keyOf(v));
    for (let v = 2; v <= 4; v++) h.addLink(v, v - 1);
    h.push('transition', 5, 0, new Uint8Array(32), 4, a, all4(h, a, b, c, d));
    const members = fourMembers(a, b, c, d);
    const device = new Device(a);
    device.give(h, 5);
    expect(stateOf(device.import(h, members), 5)).toEqual(['accepted', 'none']);
    const n = new Acct(0x70);
    const withN = (st: HeldStatement) => [...members, n.member({ statements: [st] })];
    expect(device.eligible(withN(c.admit(n, 3)), n).eligible, 'made before the first record').toBe(false);
    expect(device.eligible(withN(c.admit(n, 5)), n).basis).toBe('admission');
    expect(anchorCheckOf(h.records.get(5)![0]).anchor, 'a transition anchors on V0 - 1').toBe(4);
  });
});

describe('a wait above the head is kept, with the record waited on, until an import decides that record', () => {
  /** The served records, the one at `version` with a signature byte flipped. */
  const spoiled = (h: History, version: number): SignedRecord[] =>
    h.signed().map((r, i) => {
      if (i !== version - 1) return r;
      const signature = new Uint8Array(r.signature);
      signature[9] ^= 1;
      return { wire: r.wire, signature };
    });
  const ownEject = (h: History, a: Acct, b: Acct, c: Acct, d: Acct) => h.rotate('rotation', a, all4(h, a, b, c, d, { d: ['removed', 'member'] }));
  const withoutD = (h: History, a: Acct, b: Acct, c: Acct) => rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin']]);

  it('is_behind: a spoiled eject holds every seal, not only v3\'s: nothing, not v2 (whose key D holds), after a reload too, spoiled again or withheld; its signed copy decides it', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(b, a, h, members, [2]);
    expect(device.sealing(), 'before: v2').toBe(2);
    ownEject(h, a, b, c, d);
    device.give(h, 3);
    expect(stateOf(device.import(h, members, true, { records: spoiled(h, 3) }), 3)).toEqual(['waiting', 'signature']);
    expect(device.sealing(), 'the eject waits: nothing').toBeNull();
    device.reload();
    device.import(h, members, true, { records: spoiled(h, 3) });
    expect(device.sealing(), 'after a reload, spoiled again').toBeNull();
    device.reload();
    device.import(h, members, true, { records: h.signed().slice(0, 2) });
    expect(device.sealing(), 'after a reload, withheld').toBeNull();
    expect(stateOf(device.import(h, members), 3)[0]).toBe('accepted');
    expect(device.sealing(), 'its signed copy: v3').toBe(3);
  });

  it('is_behind\'s own arm: this browser\'s own record, not served back yet, is the top; a wait at its version (its own copy served spoiled) holds nothing, one above it every seal', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [owner] = deviceAt(a, a, h, members, [2]);
    const eject = owner.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'removed']], members.slice(0, 3));
    owner.took(eject);
    const served = h.took(eject);
    expect(stateOf(owner.import(served, members.slice(0, 3), true, { records: spoiled(served, 3) }), 3)).toEqual(['waiting', 'signature']);
    expect(owner.kept()?.own, 'still its own').toBe(hex(wireBytes(eject.wire)));
    expect(owner.kept()?.waiting?.['3'], 'the wait at its version').toBeDefined();
    expect(owner.sealing(), 'under its own record: its key went only to whom the record kept').toBe(3);
    // A wait above it (kept since, say, by another page): every seal held.
    const KEY = `pingolin.circle_refresh_records.${a.uid}`;
    const kept = JSON.parse(owner.storage.getItem(KEY)!);
    kept[CIRCLE.toLowerCase()].waiting['4'] = 'ab'.repeat(32);
    owner.storage.setItem(KEY, JSON.stringify(kept));
    owner.reload();
    expect(owner.sealing(), 'a wait above its own record').toBeNull();
  });

  it('spoiled, then withheld: refused; missing under a served one, then withheld again: refused; after a reload too; a good copy decides it', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(b, a, h, members, [2]);
    // v3: the owner ejects D; v4 goes on without D.
    ownEject(h, a, b, c, d);
    h.rotate('rotation', a, withoutD(h, a, b, c));
    device.give(h, 3);
    device.give(h, 4);
    const onStale = () => device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members);
    const upToV2 = h.signed().slice(0, 2);

    expect(stateOf(device.import(h, members, true, { records: spoiled(h, 3) }), 3)).toEqual(['waiting', 'signature']);
    expect(onStale, 'spoiled').toThrow(/v3 above this browser's head waits/);
    expect(device.import(h, members, true, { records: upToV2 }).versions, 'nothing above the head served').toEqual([]);
    expect(onStale, 'then withheld').toThrow(/v3 above this browser's head waits/);
    device.reload();
    device.import(h, members, true, { records: upToV2 });
    expect(onStale, 'a reload, then withheld').toThrow(/v3 above this browser's head waits/);
    // r3 missing under a served r4: r4's wait is added beside r3's.
    expect(stateOf(device.import(h, members, true, { records: [...upToV2, h.signed()[3]] }), 4)).toEqual(['waiting', 'recordMissing']);
    expect(onStale, 'missing under a served one').toThrow(/v3 above this browser's head waits/);
    device.import(h, members, true, { records: upToV2 });
    expect(onStale, 'then withheld again').toThrow(/v3 above this browser's head waits/);
    expect(device.kept()?.waiting, 'kept, each with its record\'s chain value').toEqual({ '3': hex(h.chain(3)), '4': hex(h.chain(4)) });

    // A good copy: taken, the wait decided, and a record is built on it.
    expect(stateOf(device.import(h, members), 4)).toEqual(['accepted', 'none']);
    expect(device.kept()?.waiting).toBeUndefined();
    const built = device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included']], members.slice(0, 3));
    expect([built.version, built.wire.body.prevVersion]).toEqual([5, 4]);
  });

  it('the same record judged later decides it: refused there by the rules, a repair goes after it', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h, members, [2]);
    // v3 by admin C lets in a ghost nobody allowed.
    const ghost = new Acct(0x66);
    h.rotate('rotation', c, [...all4(h, a, b, c, d), h.entry(ghost, 'included', 'member')]);
    device.give(h, 3);
    // Served with its signature spoiled: v3 waits.
    expect(stateOf(device.import(h, members, true, { records: spoiled(h, 3) }), 3)).toEqual(['waiting', 'signature']);
    expect(() => device.build('repair', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members)).toThrow(/v3 above this browser's head waits/);
    // Signed: v3 is judged, refused for the ghost, whom nobody lists. That decides the wait.
    expect(stateOf(device.import(h, members), 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    const repair = device.build('repair', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members);
    expect([repair.version, repair.wire.body.kind, repair.wire.body.prevVersion]).toEqual([4, 'repair', 3]);
  });

  it('a record that doesn\'t read, served at the waiting version, decides nothing', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(b, a, h, members, [2]);
    ownEject(h, a, b, c, d);
    device.give(h, 3);
    expect(stateOf(device.import(h, members, true, { records: spoiled(h, 3) }), 3)).toEqual(['waiting', 'signature']);
    const r3 = h.signed()[2];
    const short = { wire: r3.wire, signature: r3.signature.slice(0, 63) };
    const report = device.import(h, members, true, { records: [...h.signed().slice(0, 2), short] });
    expect(stateOf(report, 3), 'refused as it is read').toEqual(['rejected', 'structure']);
    expect(() => device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members)).toThrow(/v3 above this browser's head waits/);
  });

  it('two pages of one account: a wait one page saw is never cleared by the other\'s state, and it reaches the other page', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const genesisOnly = History.genesis(a);
    genesisOnly.links = [];
    const tabA = new Device(b);
    const tabB = new Device(b);
    Object.defineProperty(tabB, 'storage', { value: tabA.storage });
    for (const tab of [tabA, tabB]) {
      tab.give(h, 1);
      tab.give(h, 2);
    }
    tabA.import(genesisOnly, members);
    ownEject(h, a, b, c, d);
    tabA.give(h, 3);
    // A sees r3 spoiled, and can't keep it (the write fails).
    const real = tabA.storage.setItem;
    tabA.storage.setItem = () => { throw new Error('QuotaExceededError'); };
    expect(stateOf(tabA.import(h, members, true, { records: spoiled(h, 3) }), 3)).toEqual(['waiting', 'signature']);
    tabA.storage.setItem = real;
    expect(tabA.kept()?.waiting, 'not kept yet').toBeUndefined();
    // B, served r1-r2 only, keeps v2; A takes B's state and keeps its wait.
    tabB.import(h, members, true, { records: h.signed().slice(0, 2) });
    expect(tabB.kept()?.head?.version).toBe(2);
    tabA.records.refreshFromStorage();
    expect(tabA.kept()).toMatchObject({ head: { version: 2 }, waiting: { '3': hex(h.chain(3)) } });
    // Each page imports again after taking the other's state, r3 still withheld.
    const onStale = (tab: Device) => () => tab.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members);
    tabA.import(h, members, true, { records: h.signed().slice(0, 2) });
    expect(onStale(tabA)).toThrow(/v3 above this browser's head waits/);
    // And B, told the state changed, waits too.
    tabB.records.refreshFromStorage();
    tabB.import(h, members, true, { records: h.signed().slice(0, 2) });
    expect(onStale(tabB)).toThrow(/v3 above this browser's head waits/);
  });

  it('two pages waiting on two records: both waits stay, whichever page kept the other (the waits survive adopt())', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const genesisOnly = History.genesis(a);
    genesisOnly.links = [];
    ownEject(h, a, b, c, d);
    h.rotate('rotation', a, withoutD(h, a, b, c));
    const upToV2 = h.signed().slice(0, 2);
    for (const lowerFirst of [true, false]) {
      const tabA = new Device(b);
      const tabB = new Device(b);
      Object.defineProperty(tabB, 'storage', { value: tabA.storage });
      for (const tab of [tabA, tabB]) for (const v of [1, 2, 3, 4]) tab.give(h, v);
      tabA.import(genesisOnly, members);
      tabB.import(genesisOnly, members);
      // One page waits on r3 (spoiled), the other on r4 (r3 missing under it); the first one's write fails.
      const [first, second] = lowerFirst ? [tabA, tabB] : [tabB, tabA];
      const waits = (tab: Device) => (tab === tabA ? spoiled(h, 3).slice(0, 3) : [...upToV2, h.signed()[3]]);
      const real = tabA.storage.setItem;
      tabA.storage.setItem = () => { throw new Error('QuotaExceededError'); };
      first.import(h, members, true, { records: waits(first) });
      tabA.storage.setItem = real;
      second.import(h, members, true, { records: waits(second) });
      first.records.refreshFromStorage();
      expect(first.kept()?.waiting, `lower first: ${lowerFirst}`).toEqual({ '3': hex(h.chain(3)), '4': hex(h.chain(4)) });
    }
  });

  it('another record served for the version waited on, refused by the rules or valid, is a second candidate: it waits as a fork, after a reload too; the kept record served again decides it', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(b, a, h, members, [2]);
    const base = h.clone();
    ownEject(h, a, b, c, d);
    device.give(h, 3);
    expect(stateOf(device.import(h, members, true, { records: spoiled(h, 3) }), 3)).toEqual(['waiting', 'signature']);
    const onStale = () => device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members);
    // Admin C's other v3s: one with a stranger nobody lists (the rules refuse
    // it), one that is valid and keeps D.
    const stranger = new Acct(0x5e);
    const refusedOther = base.clone();
    refusedOther.rotate('rotation', c, [...all4(refusedOther, a, b, c, d), refusedOther.entry(stranger, 'included', 'member')]);
    const validOther = base.clone();
    validOther.rotate('rotation', c, all4(validOther, a, b, c, d));
    for (const [what, other] of [['refused by the rules', refusedOther], ['valid', validOther]] as const) {
      for (const round of ['', ', after a reload']) {
        if (round) device.reload();
        const report = device.import(h, members, true, { records: other.signed() });
        expect(stateOf(report, 3), `${what}${round}`).toEqual(['waiting', 'fork']);
        expect(report.forked, 'a wait, not a latched fork').toBe(false);
        expect(onStale, `${what}${round}`).toThrow(/v3 above this browser's head waits/);
        expect(device.kept()?.waiting).toEqual({ '3': hex(h.chain(3)) });
      }
    }
    // The kept record, served again with its signature: taken, and a record goes on it.
    expect(stateOf(device.import(h, members), 3)).toEqual(['accepted', 'none']);
    expect(device.kept()?.waiting).toBeUndefined();
    expect(device.records.chainRole(CIRCLE, d.uid), 'D removed').toBeUndefined();
    expect(device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included']], members.slice(0, 3)).version).toBe(4);
  });

  it('every wait is checked, not only the lowest: r3 and r4 wait; r3 taken, another v4 than the one waited on waits as a fork, after a reload too', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(b, a, h, members, [2]);
    ownEject(h, a, b, c, d);
    const upToV3 = h.clone();
    h.rotate('rotation', a, withoutD(h, a, b, c));
    upToV3.rotate('rotation', c, withoutD(upToV3, a, b, c));
    for (const v of [3, 4]) device.give(h, v);
    const upToV2 = h.signed().slice(0, 2);
    expect(stateOf(device.import(h, members, true, { records: spoiled(h, 3).slice(0, 3) }), 3)).toEqual(['waiting', 'signature']);
    expect(stateOf(device.import(h, members, true, { records: [...upToV2, h.signed()[3]] }), 4)).toEqual(['waiting', 'recordMissing']);
    expect(device.kept()?.waiting).toEqual({ '3': hex(h.chain(3)), '4': hex(h.chain(4)) });
    device.reload();
    const report = device.import(h, members, true, { records: [...h.signed().slice(0, 3), upToV3.signed()[3]] });
    expect(stateOf(report, 3), 'the kept r3, signed: taken').toEqual(['accepted', 'none']);
    expect(stateOf(report, 4), 'C\'s v4, not the one waited on').toEqual(['waiting', 'fork']);
    expect(device.kept()?.waiting).toEqual({ '4': hex(h.chain(4)) });
    expect(() => device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included']], members.slice(0, 3))).toThrow(/v4 above this browser's head waits/);
    // The kept r4: taken, and nothing waits.
    expect(stateOf(device.import(h, members), 4)).toEqual(['accepted', 'none']);
    expect(device.kept()?.waiting).toBeUndefined();
  });

  it('across pages: another page that took another record for the version waited on is two records for one version: a fork', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const genesisOnly = History.genesis(a);
    genesisOnly.links = [];
    const tabA = new Device(b);
    const tabB = new Device(b);
    Object.defineProperty(tabB, 'storage', { value: tabA.storage });
    const base = h.clone();
    const other = base.clone();
    other.rotate('rotation', c, all4(other, a, b, c, d));
    ownEject(h, a, b, c, d);
    for (const tab of [tabA, tabB]) {
      tab.give(h, 1);
      tab.give(h, 2);
    }
    tabA.give(h, 3);
    tabB.give(other, 3);
    tabA.import(genesisOnly, members);
    // A waits on r3, spoiled, and can't keep it (the write fails).
    const real = tabA.storage.setItem;
    tabA.storage.setItem = () => { throw new Error('QuotaExceededError'); };
    expect(stateOf(tabA.import(h, members, true, { records: spoiled(h, 3) }), 3)).toEqual(['waiting', 'signature']);
    tabA.storage.setItem = real;
    // B, served C's other v3 alone, takes it.
    expect(stateOf(tabB.import(other, members), 3)).toEqual(['accepted', 'none']);
    // A takes B's state: another record at v3 than the one it waits on.
    tabA.records.refreshFromStorage();
    expect(tabA.kept()?.forked).toBe(true);
    expect(tabA.sealing()).toBeNull();
    tabA.import(other, members);
    expect(() => tabA.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members)).toThrow(/forked/);
  });

  it('on a first device: waiting on its first record, another chain served there waits as a fork and is never taken as a prefix', () => {
    const [a, b, c, d] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xd1)];
    const members = fourMembers(a, b, c, d);
    const h = History.genesis(a);
    h.links = [];
    const device = new Device(b);
    device.give(h, 1);
    expect(stateOf(device.import(h, members, true, { records: spoiled(h, 1) }), 1)).toEqual(['waiting', 'signature']);
    expect(device.kept()?.waiting).toEqual({ '1': hex(h.chain(1)) });
    // Another chain for the circle: C's first record, and a record after it.
    const other = History.genesis(c);
    other.rotate('rotation', c, rows(other, [[c, 'included', 'owner'], [a, 'included', 'member'], [b, 'included', 'member'], [d, 'included', 'member']]));
    device.give(other, 2);
    const report = device.import(other, members);
    expect(stateOf(report, 1)).toEqual(['waiting', 'fork']);
    expect(report.versions.some((r) => r.state === 'accepted')).toBe(false);
    expect(device.kept()?.head, 'nothing taken').toBeNull();
    // The kept record, signed: taken.
    expect(stateOf(device.import(h, members), 1)).toEqual(['accepted', 'none']);
    expect(device.kept()?.waiting).toBeUndefined();
  });

  it('served beside the kept record, another one for its version is judged with it (4.6); the kept one, taken, decides the wait', () => {
    // The other way round: a kept record served beside another and refused
    // there for its authority waits as a fork (the walk checks the kept
    // record against the one that stands), and that refusal never decides its
    // wait. It stalls only where a server serves two records for one version.
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h, members, [2]);
    const base = h.clone();
    ownEject(h, a, b, c, d);
    device.give(h, 3);
    expect(stateOf(device.import(h, members, true, { records: spoiled(h, 3) }), 3)).toEqual(['waiting', 'signature']);
    // Member B's other v3, removing admin C (every device refuses it: a
    // member removes nobody), beside the real r3, signed: r3 stands and is taken.
    const other = base.clone();
    other.rotate('rotation', b, all4(other, a, b, c, d, { c: ['removed', 'admin'] }));
    const report = device.import(h, members, true, { records: [...h.signed(), other.signed()[2]] });
    expect(report.versions.filter((r) => r.version === 3).map((r) => r.state).sort()).toEqual(['accepted', 'rejected']);
    expect(device.kept()?.waiting).toBeUndefined();
    expect(device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included']], members.slice(0, 3)).version).toBe(4);
  });
});

describe('a member who has left since', () => {
  const KEY = (acct: Acct) => `pingolin.circle_refresh_records.${acct.uid}`;
  /** The kept state, edited: `edit` gets each fact by code. */
  const editKept = (device: Device, owner: Acct, edit: (facts: Record<string, Record<string, unknown>>) => void) => {
    const kept = JSON.parse(device.storage.getItem(KEY(owner))!);
    edit(kept[CIRCLE.toLowerCase()].facts);
    device.storage.setItem(KEY(owner), JSON.stringify(kept));
    device.reload();
  };

  it('a signer the list no longer shows is found by the keys kept when the record before, accepted here, included them; their eject counts', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(b, a, h, members, [2]);
    expect(device.kept()?.facts[hex(h.code(c))].vouched, 'kept at v2, from C\'s confirmed row').toEqual({ sharing: hex(c.sharing), signing: hex(c.signing) });
    // Admin C ejects D, then leaves the list: no row for C.
    h.rotate('rotation', c, all4(h, a, b, c, d, { d: ['removed', 'member'] }));
    device.give(h, 3);
    const withoutC = members.filter((m) => m.userId !== c.uid);
    // After a reload: the keys come from the kept state.
    device.reload();
    expect(stateOf(device.import(h, withoutC), 3), 'found').toEqual(['accepted', 'none']);
    expect(device.eligible(members, d)).toMatchObject({ eligible: false, removedAtVersion: 3 });
  });

  it('a late device: v3 includes C and v4 is by C, both imported after C left; v3 passes with no row, and v4 is judged by the keys kept since v2', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(b, a, h, members, [2]);
    h.rotate('rotation', a, all4(h, a, b, c, d));
    h.rotate('rotation', c, all4(h, a, b, c, d, { d: ['removed', 'member'] }));
    for (const v of [3, 4]) device.give(h, v);
    const report = device.import(h, members.filter((m) => m.userId !== c.uid));
    expect(stateOf(report, 3), 'C continues the count with no row').toEqual(['accepted', 'none']);
    expect(stateOf(report, 4), 'C found by the keys kept since v2, through v3 (B)').toEqual(['accepted', 'none']);
    expect(device.kept()?.facts[hex(h.code(c))].vouched).toEqual({ sharing: hex(c.sharing), signing: hex(c.signing) });
    expect(device.eligible(members, d)).toMatchObject({ eligible: false, removedAtVersion: 4 });
  });

  it('B fails closed: no keys kept (a store from before), keys that don\'t give the commitment, or a record before that doesn\'t include the signer: it waits', () => {
    const cases: Array<[string, (device: Device, h: History, a: Acct, c: Acct) => void]> = [
      ['a store from before', (device, _h, b) => editKept(device, b, (facts) => { for (const f of Object.values(facts)) delete f.vouched; })],
      ['keys that don\'t give the commitment', (device, h, b, c) => editKept(device, b, (facts) => { facts[hex(h.code(c))].vouched = { sharing: hex(c.sharing), signing: hex(new Acct(0x5e).signing) }; })],
    ];
    for (const [what, spoil] of cases) {
      const [a, b, c, d, h] = four();
      const members = fourMembers(a, b, c, d);
      const [device] = deviceAt(b, a, h, members, [2]);
      spoil(device, h, b, c);
      h.rotate('rotation', c, all4(h, a, b, c, d, { d: ['removed', 'member'] }));
      device.give(h, 3);
      expect(stateOf(device.import(h, members.filter((m) => m.userId !== c.uid)), 3), what).toEqual(['waiting', 'signerUnknown']);
    }
    // The record before carries C pending only: no inclusion there vouches for C.
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(b, a, h, members, [2]);
    h.rotate('rotation', a, all4(h, a, b, c, d, { c: ['pending', 'admin'] }));
    h.rotate('rotation', c, all4(h, a, b, c, d, { d: ['removed', 'member'] }));
    for (const v of [3, 4]) device.give(h, v);
    const report = device.import(h, members.filter((m) => m.userId !== c.uid));
    expect(stateOf(report, 3)).toEqual(['accepted', 'none']);
    expect(stateOf(report, 4), 'the record before carries C pending').toEqual(['waiting', 'signerUnknown']);
  });

  it('B: keys older than the ones kept find nobody; the kept keys end at another commitment and are never set by a carry or a record refused here', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(b, a, h, members, [2]);
    // v3 by the owner: C's new keys, admitted by the owner (B confirms them).
    const cNew = c.reset(0xc9, 0xca);
    h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [cNew, 'included', 'admin'], [d, 'included', 'member']]));
    device.give(h, 3);
    const afterReset = members.map((m, i) => (i === 2 ? cNew.member({ listedRole: 'admin', statements: [a.admit(cNew, 2)] }) : m));
    expect(stateOf(device.import(h, afterReset), 3)).toEqual(['accepted', 'none']);
    expect(device.kept()?.facts[hex(h.code(c))].vouched, 'C\'s new keys').toEqual({ sharing: hex(cNew.sharing), signing: hex(cNew.signing) });
    // v4 signed with C's old keys, C off the list: the keys kept are the new ones.
    h.rotate('rotation', c, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'removed', 'member']]));
    device.give(h, 4);
    expect(stateOf(device.import(h, afterReset.filter((m) => m.userId !== c.uid)), 4)).toEqual(['waiting', 'signerUnknown']);

    // A record refused here sets nothing; a carry with another commitment
    // (after a rejected tip) ends the keys kept.
    const [a2, b2, c2, d2, h2] = four();
    const members2 = fourMembers(a2, b2, c2, d2);
    const [device2] = deviceAt(b2, a2, h2, members2, [2]);
    const dKept = { sharing: hex(d2.sharing), signing: hex(d2.signing) };
    expect(device2.kept()?.facts[hex(h2.code(d2))].vouched).toEqual(dKept);
    // v3 by admin C includes D with new keys this browser doesn't confirm: refused here.
    const d2New = d2.reset(0xd9, 0xda);
    h2.rotate('rotation', c2, rows(h2, [[a2, 'included', 'owner'], [b2, 'included', 'member'], [c2, 'included', 'admin'], [d2New, 'included', 'member']]));
    // The owner's repair carries D pending with the keys v3 gave.
    h2.rotate('repair', a2, rows(h2, [[a2, 'included', 'owner'], [b2, 'included', 'member'], [c2, 'included', 'admin'], [d2New, 'pending', 'member']]), 3);
    for (const v of [3, 4]) device2.give(h2, v);
    const withNewD = members2.map((m, i) => (i === 3 ? d2New.member({ confirmed: false }) : m));
    const refused = device2.import(h2, withNewD, true, { records: h2.signed().slice(0, 3) });
    expect(stateOf(refused, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    expect(device2.kept()?.facts[hex(h2.code(d2))].vouched, 'nothing set by a record refused here').toEqual(dKept);
    expect(stateOf(device2.import(h2, withNewD), 4)).toEqual(['accepted', 'none']);
    expect(device2.kept()?.facts[hex(h2.code(d2))].vouched, 'ended by the carry with another commitment').toBeUndefined();
  });

  it('an entry the chain counts by an inclusion, with the same commitment, passes with no row; not one removed, departed with the departure counting, or with other keys', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h, members, [2]);
    // D off the list (no row), still counted: the owner's v3 includes D with the same keys.
    h.rotate('rotation', a, all4(h, a, b, c, d));
    device.give(h, 3);
    const withoutD = members.filter((m) => m.userId !== d.uid);
    expect(stateOf(device.import(h, withoutD), 3), 'continues the count').toEqual(['accepted', 'none']);
    // With other keys and no row: nobody this browser counts.
    const dNew = d.reset(0xd9, 0xda);
    const other = h.clone();
    other.rotate('rotation', a, rows(other, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [dNew, 'included', 'member']]));
    device.give(other, 4);
    expect(stateOf(device.import(other, withoutD), 4), 'other keys').toEqual(['rejected', 'r2UnmatchedEntry']);
    // Departed with the departure counting (off the list), then included again with no row: no pass.
    const [a2, b2, c2, d2, h2] = four();
    const members2 = fourMembers(a2, b2, c2, d2);
    const [device2] = deviceAt(a2, a2, h2, members2, [2]);
    h2.rotate('rotation', a2, all4(h2, a2, b2, c2, d2, { d: ['departed', 'member'] }));
    h2.rotate('rotation', a2, all4(h2, a2, b2, c2, d2));
    for (const v of [3, 4]) device2.give(h2, v);
    const report = device2.import(h2, members2.filter((m) => m.userId !== d2.uid));
    expect(stateOf(report, 3)).toEqual(['accepted', 'none']);
    expect(stateOf(report, 4), 'departed, the departure counting').toEqual(['rejected', 'r2UnmatchedEntry']);
    // Removed, then included again with no row: no pass.
    const [a3, b3, c3, d3, h3] = four();
    const members3 = fourMembers(a3, b3, c3, d3);
    const [device3] = deviceAt(a3, a3, h3, members3, [2]);
    h3.rotate('rotation', a3, all4(h3, a3, b3, c3, d3, { d: ['removed', 'member'] }));
    h3.rotate('rotation', a3, all4(h3, a3, b3, c3, d3));
    for (const v of [3, 4]) device3.give(h3, v);
    const removed = device3.import(h3, members3.filter((m) => m.userId !== d3.uid));
    expect(stateOf(removed, 3)).toEqual(['accepted', 'none']);
    expect(stateOf(removed, 4), 'removed').toEqual(['rejected', 'r2UnmatchedEntry']);
    // Only ever carried pending (after a rejected tip), then included with no row: no inclusion accepted here, no pass.
    const [a4, b4, c4, d4, h4] = four();
    const ghost = new Acct(0x66);
    h4.rotate('rotation', c4, [...all4(h4, a4, b4, c4, d4), h4.entry(ghost, 'included', 'member')]);
    h4.rotate('repair', a4, [...all4(h4, a4, b4, c4, d4), h4.entry(ghost, 'pending', 'member')], 3);
    h4.rotate('rotation', a4, [...all4(h4, a4, b4, c4, d4), h4.entry(ghost, 'included', 'member')]);
    const [device4, carried] = deviceAt(a4, a4, h4, fourMembers(a4, b4, c4, d4), [2, 3, 4, 5]);
    expect([stateOf(carried, 3)[0], stateOf(carried, 4)[0]]).toEqual(['rejected', 'accepted']);
    expect(stateOf(carried, 5), 'carried only').toEqual(['rejected', 'r2UnmatchedEntry']);
    void device4;
  });
});

describe('a record\'s structure, links and signature, before whom it includes', () => {
  it('a signer not found on a complete list is never passed over: the chain waits there and builds nothing', () => {
    const [a, b, c, d, h] = four();
    const stranger = new Acct(0x5e);
    h.rotate('rotation', stranger, [...all4(h, a, b, c, d), h.entry(stranger, 'included', 'member')]);
    h.rotate('rotation', a, all4(h, a, b, c, d, { b: ['removed', 'member'] }));
    const members = fourMembers(a, b, c, d);
    const [device, report] = deviceAt(a, a, h, members, [2, 3, 4]);
    expect(stateOf(report, 3)).toEqual(['waiting', 'signerUnknown']);
    expect(report.versions.some((r) => r.version === 4), 'nothing after it').toBe(false);
    expect(device.sealing(), 'nothing sealed while v3 waits (is_behind)').toBeNull();
    expect(() => device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members)).toThrow(/v3 above this browser's head waits/);
  });

  it('the listed owner\'s claim refused only on the listed role keeps its signer\'s admin removals, at its version; the claim and the owner\'s removal move nothing', () => {
    const [a, b, c, d, h] = four();
    // v3 by admin C: claims the ownership, removing the owner A, and removes D.
    h.rotate('rotation', c, all4(h, a, b, c, d, { a: ['removed', 'member'], c: ['included', 'owner'], d: ['removed', 'member'] }));
    // B's list still shows A as the owner and C as an admin: the claim is refused on the listed role alone.
    const members = fourMembers(a, b, c, d);
    const [device, report] = deviceAt(b, a, h, members, [2, 3]);
    expect(stateOf(report, 3)[0]).toBe('rejected');
    const eD = device.eligible(members, d);
    expect(eD, 'D\'s removal by an admin counts, at v3').toMatchObject({ eligible: false, removedByOwnerOrAdmin: true, removedAtVersion: 3 });
    expect(device.eligible(members, a).basis, 'the owner\'s removal needed the claim: it doesn\'t count').toBe('countedByChain');
    expect([device.records.chainRole(CIRCLE, a.uid), device.records.chainRole(CIRCLE, c.uid)], 'no role moves').toEqual(['owner', 'admin']);
    // The control: a list that shows C as the owner takes the record.
    const claimed = members.map((m, i) => (i === 2 ? { ...m, listedRole: 'owner' as const } : i === 0 ? { ...m, listedRole: 'admin' as const } : m));
    const [, taken] = deviceAt(b, a, h, claimed, [2, 3]);
    expect(stateOf(taken, 3)).toEqual(['accepted', 'none']);
    // Refused for something else (a plain member claiming): nothing counts.
    const [a2, b2, c2, d2, h2] = four();
    h2.rotate('rotation', b2, all4(h2, a2, b2, c2, d2, { a: ['removed', 'member'], b: ['included', 'owner'], d: ['removed', 'member'] }));
    const plain = fourMembers(a2, b2, c2, d2).map((m, i) => (i === 1 ? { ...m, listedRole: 'owner' as const } : i === 0 ? { ...m, listedRole: 'admin' as const } : m));
    const [other, refused] = deviceAt(c2, a2, h2, plain, [2, 3]);
    expect(stateOf(refused, 3)[0]).toBe('rejected');
    expect(other.eligible(plain, d2).basis, 'a plain member\'s removal never counts').toBe('countedByChain');
  });

  it('in a first device\'s prefix too: a listed owner\'s claim refused only on the listed role keeps its signer\'s admin removals there', () => {
    const [a, b, c, d, h] = four();
    // v3 by admin C: claims the ownership, removing the owner A, and removes D.
    h.rotate('rotation', c, all4(h, a, b, c, d, { a: ['removed', 'member'], c: ['included', 'owner'], d: ['removed', 'member'] }));
    // v4 by the owner A, on the refused v3: includes D again, whom nothing re-admits.
    h.rotate('repair', a, all4(h, a, b, c, d));
    const members = fourMembers(a, b, c, d);
    // A fresh browser of B: the whole chain is a prefix, judged as one, and
    // the head passes v3 (nothing judges it again after the prefix).
    const device = new Device(b);
    for (const v of [2, 3, 4]) device.give(h, v);
    const report = device.import(h, members);
    expect(stateOf(report, 3)[0]).toBe('rejected');
    expect(stateOf(report, 4), 'D\'s removal at v3 counts: v4 includes a removed member nothing re-admits').toEqual(['rejected', 'r2NotAllowed']);
    expect(device.eligible(members, d), 'D\'s removal by an admin counts, at v3').toMatchObject({ eligible: false, removedByOwnerOrAdmin: true, removedAtVersion: 3 });
    expect(device.eligible(members, a).basis, 'the owner\'s removal needed the claim: it doesn\'t count').toBe('countedByChain');
    expect([device.records.chainRole(CIRCLE, a.uid), device.records.chainRole(CIRCLE, c.uid)], 'no role moves').toEqual(['owner', 'admin']);
    // Refused for something else (a plain member claiming): nothing counts in the prefix either.
    const [a2, b2, c2, d2, h2] = four();
    h2.rotate('rotation', b2, all4(h2, a2, b2, c2, d2, { a: ['removed', 'member'], b: ['included', 'owner'], d: ['removed', 'member'] }));
    const plain = fourMembers(a2, b2, c2, d2).map((m, i) => (i === 1 ? { ...m, listedRole: 'owner' as const } : i === 0 ? { ...m, listedRole: 'admin' as const } : m));
    const other = new Device(c2);
    for (const v of [2, 3]) other.give(h2, v);
    expect(stateOf(other.import(h2, plain), 3)[0]).toBe('rejected');
    expect(other.eligible(plain, d2).basis, 'a plain member\'s removal never counts').toBe('countedByChain');
  });

  it('a signer off the list is found with the keys the chain vouched for, and only with them', () => {
    const [a, b, c, d, h] = four();
    // Admin C, included at v2, signs v3 and then leaves the list.
    h.rotate('rotation', c, all4(h, a, b, c, d));
    const gone = fourMembers(a, b, c, d);
    gone[2].listed = false;
    const [vouched, report] = deviceAt(a, a, h, gone, [2, 3]);
    expect(stateOf(report, 3), 'found off the list by the commitment v2 holds').toEqual(['accepted', 'none']);
    // Off the list with other keys (a server serving other keys for them): not found, it waits.
    const cOther = c.reset(0xc9, 0xca);
    const other = gone.map((m, i) => (i === 2 ? cOther.member({ listed: false, listedRole: 'admin' }) : m));
    const [, waiting] = deviceAt(a, a, h, other, [2, 3]);
    expect(stateOf(waiting, 3)).toEqual(['waiting', 'signerUnknown']);
    void vouched;
    // A record whose signer entry carries keys the chain never vouched for, its
    // signer off the list with exactly those keys: still not found (the chain
    // holds C's old commitment), so it waits rather than being judged.
    const [a2, b2, c2, d2, h2] = four();
    const cNew = c2.reset(0xc7, 0xc8);
    h2.rotate('rotation', cNew, rows(h2, [[a2, 'included', 'owner'], [b2, 'included', 'member'], [cNew, 'included', 'admin'], [d2, 'included', 'member']]));
    const newKeysOff = fourMembers(a2, b2, c2, d2).map((m, i) => (i === 2 ? cNew.member({ listed: false, listedRole: 'admin' }) : m));
    const [, unvouched] = deviceAt(a2, a2, h2, newKeysOff, [2, 3]);
    expect(stateOf(unvouched, 3), 'keys the chain never vouched for').toEqual(['waiting', 'signerUnknown']);
    // The same after this browser took v2 with C's first keys: the inclusion
    // standing for C is of those keys, and vouches for no others.
    const [a3, b3, c3, d3, h3] = four();
    const [third] = deviceAt(a3, a3, h3, fourMembers(a3, b3, c3, d3), [2]);
    const cReset = c3.reset(0xc7, 0xc8);
    h3.rotate('rotation', cReset, rows(h3, [[a3, 'included', 'owner'], [b3, 'included', 'member'], [cReset, 'included', 'admin'], [d3, 'included', 'member']]));
    third.give(h3, 3);
    const resetOff = fourMembers(a3, b3, c3, d3).map((m, i) => (i === 2 ? cReset.member({ listed: false, listedRole: 'admin' }) : m));
    expect(stateOf(third.import(h3, resetOff), 3), 'an inclusion of other keys').toEqual(['waiting', 'signerUnknown']);
  });

  it('nobody is dropped silently', () => {
    const d = new Acct(0xd1);
    const row = oneMore((a) => a, (h, v3) => v3.filter((e) => hex(e.code) !== hex(h.code(d))));
    expect([row.state, row.problem]).toEqual(['rejected', 'structure']);
  });

  it('a carried member is one the chain named, with its last keys', () => {
    let row = oneMore((a) => a, (h, v3) => [...v3, h.entry(new Acct(0x71), 'pending', 'member')]);
    expect([row.state, row.problem]).toEqual(['rejected', 'structure']);
    const d = new Acct(0xd1);
    row = oneMore((a) => a, (h, v3) =>
      v3.map((e) => (hex(e.code) === hex(h.code(d)) ? { ...e, state: 'pending' as const, commitment: new Uint8Array(32).fill(0x42) } : e)),
    );
    expect([row.state, row.problem]).toEqual(['rejected', 'structure']);
  });

  it('nobody removed is carried back as pending', () => {
    const [a, b, c, d, h] = four();
    h.rotate('rotation', a, all4(h, a, b, c, d, { d: ['removed', 'member'] }));
    h.rotate('rotation', a, all4(h, a, b, c, d, { d: ['pending', 'member'] }));
    const [, report] = deviceAt(a, a, h, fourMembers(a, b, c, d), [2, 3, 4]);
    expect(stateOf(report, 3)[0]).toBe('accepted');
    expect(stateOf(report, 4)).toEqual(['rejected', 'structure']);
  });

  it('H: a record whose link is not served waits', () => {
    const [a, b, c, d, h] = four();
    h.rotate('rotation', a, all4(h, a, b, c, d));
    h.links = h.links.filter((l) => l.from_version !== 3);
    const [device, report] = deviceAt(a, a, h, fourMembers(a, b, c, d), [2, 3]);
    expect(stateOf(report, 3)).toEqual(['waiting', 'linkMissing']);
    // A waiting record is not held: it refuses no copy.
    expect(device.records.copyContradictsRecord(CIRCLE, 3, new Uint8Array(32).fill(0x13))).toBe(false);
    expect(device.records.copyContradictsRecord(CIRCLE, 2, new Uint8Array(32).fill(0x13))).toBe(true);
  });

  it('a bad signature is never passed over: the chain waits at it, builds nothing, and takes the good copy at a later import', () => {
    const [a, b, c, d, h] = four();
    h.rotate('rotation', a, all4(h, a, b, c, d));
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const good = h.clone();
    const [wire, signature] = h.records.get(3)!;
    h.records.set(3, [wire, signature.map((x, i) => (i === 7 ? x ^ 1 : x))]);
    const [device, report] = deviceAt(a, a, h, fourMembers(a, b, c, d), [2, 3, 4]);
    expect(stateOf(report, 3)).toEqual(['waiting', 'signature']);
    expect(report.versions.some((r) => r.version === 4), 'nothing after it is judged').toBe(false);
    expect(report.askForFreshCopy, 'no key copy asked for').toBe(false);
    expect(device.sealing(), 'nothing sealed while v3 waits (is_behind)').toBeNull();
    expect(() => device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], fourMembers(a, b, c, d)), 'no record on the stale head').toThrow(/v3 above this browser's head waits/);
    const later = device.import(good, fourMembers(a, b, c, d));
    expect([stateOf(later, 3)[0], stateOf(later, 4)[0]]).toEqual(['accepted', 'accepted']);
    expect(device.sealing()).toBe(4);
    expect(device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], fourMembers(a, b, c, d)).version, 'taken: it builds again').toBe(5);
  });

  it('…on a first browser too: a first record whose signature fails waits, and nothing is sealed', () => {
    const [a, b] = [new Acct(0xa1), new Acct(0xb1)];
    const h = History.genesis(a);
    h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member']]));
    const [wire, signature] = h.records.get(1)!;
    h.records.set(1, [wire, signature.map((x, i) => (i === 3 ? x ^ 1 : x))]);
    const device = new Device(b);
    device.give(h, 2);
    const report = device.import(h, [a.member({ listedRole: 'owner' }), b.member({ statements: [a.invite(b, 1)] })]);
    expect(stateOf(report, 1)).toEqual(['waiting', 'signature']);
    expect(report.versions.some((r) => r.version === 2), 'nothing after it').toBe(false);
    expect(report.askForFreshCopy).toBe(false);
    expect(device.sealing()).toBeNull();
  });

  it('the signer is matched by code AND commitment', () => {
    const c = new Acct(0xc1);
    const row = oneMore((_a, _b, cc) => cc, (h, v3) =>
      v3.map((e) => (hex(e.code) === hex(h.code(c)) ? { ...e, commitment: keyCommitment(h.secret, e.code, new Uint8Array(32).fill(0x12), c.signing) } : e)),
    );
    expect([row.state, row.problem], 'not found: it waits').toEqual(['waiting', 'signerUnknown']);
  });
});

describe('forks (4.6): the circle waits', () => {
  it('two records for one version, and a member\'s head that contradicts the chain', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const one = h.clone();
    one.rotate('rotation', a, all4(one, a, b, c, d));
    const two = h.clone();
    two.rotate('rotation', c, all4(two, a, b, c, d));
    // Two different records for v3, neither refused: neither removes the other's signer.
    const [device] = deviceAt(a, a, h, members, [2]);
    const report = device.import(one, members, true, { records: [...one.signed(), ...two.signed()] });
    expect(report.forked).toBe(true);
    expect(stateOf(report, 3)).toEqual(['waiting', 'fork']);
    expect(device.sealing(), 'nothing is sealed').toBeNull();
    expect(device.eligible(members, b, 'deliver').eligible, 'nothing is delivered').toBe(false);
    expect(device.records.headVersions([])[CIRCLE], 'the whole chain, next time').toBe(0);
    // Kept so across a reload.
    device.reload();
    expect(device.sealing()).toBeNull();
    // A member's head that contradicts this browser's chain.
    installStorage();
    const [device2] = deviceAt(a, a, one, members, [2, 3]);
    const theirs = b.signHead(CIRCLE, 3, two.chain(3));
    const report2 = device2.import(one, members, true, { heads: [{ userId: b.uid, ...theirs }] });
    expect(report2.forked).toBe(true);
    expect(device2.sealing()).toBeNull();
    // A head that doesn't verify under B's confirmed key is no evidence.
    installStorage();
    const [device3] = deviceAt(a, a, one, members, [2, 3]);
    const forged = b.signHead(CIRCLE, 3, two.chain(3), new Acct(0x5f).sk);
    expect(device3.import(one, members, true, { heads: [{ userId: b.uid, ...forged }] }).forked).toBe(false);
  });

  it('of two records for a version past the head, one every device refuses can\'t stand', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const good = h.clone();
    good.rotate('rotation', a, all4(good, a, b, c, d));
    const rogue = h.clone();
    rogue.rotate('rotation', b, all4(rogue, a, b, c, d, { a: ['removed', 'owner'] }));
    const [device] = deviceAt(a, a, h, members, [2]);
    device.give(good, 3);
    const report = device.import(good, members, true, { records: [...good.signed(), ...rogue.signed()] });
    expect(report.forked).toBe(false);
    expect(report.versions.filter((r) => r.version === 3).map((r) => [r.state, r.problem])).toEqual([['rejected', 'removal'], ['accepted', 'none']]);
    expect(device.sealing()).toBe(3);
  });

  it('a record that links elsewhere, or another record at this browser\'s head', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const elsewhere = h.clone();
    elsewhere.push('rotation', 3, 2, new Uint8Array(32).fill(0x5c), 2, a, all4(elsewhere, a, b, c, d));
    const [device, report] = deviceAt(a, a, elsewhere, members, [2, 3]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'fork']);
    expect(report.forked && device.sealing() === null).toBe(true);
    // The same v2, signed by the admin instead: another record at the head.
    installStorage();
    const [device2] = deviceAt(a, a, h, members, [2]);
    const other = History.genesis(a);
    other.rotate('rotation', c, all4(other, a, b, c, d));
    expect(device2.import(other, members).forked).toBe(true);
    expect(device2.sealing()).toBeNull();
    // After a reload too: the kept history says which v2 was this browser's.
    installStorage();
    const [device3] = deviceAt(a, a, h, members, [2]);
    device3.reload();
    expect(device3.import(other, members).forked).toBe(true);
  });
});

describe('a fresh install, a reload, and what is kept', () => {
  it('a fresh install anchors on its account\'s own head', () => {
    const [a, b, c, d, h] = four();
    // Nobody confirmed and no statements: the head vouches for the chain up to v2.
    const bare = fourMembers(a, b, c, d).map((m) => ({ ...m, statements: [], confirmed: m.userId === a.uid }));
    const device = new Device(a);
    device.give(h, 2);
    const report = device.import(h, bare, true, { ownHead: a.signHead(CIRCLE, 2, h.chain(2)) });
    expect(stateOf(report, 2)[0]).toBe('accepted');
    expect([...report.headConfirmedMembers].sort()).toEqual([a.uid, b.uid, c.uid, d.uid].sort());
    // A head signed by another key (an old one, after a reset) is ignored.
    installStorage();
    const other = new Device(a);
    other.give(h, 2);
    const report2 = other.import(h, bare, true, { ownHead: a.signHead(CIRCLE, 2, h.chain(2), new Acct(0x01).sk) });
    expect(report2.headConfirmedMembers).toEqual([]);
    // A head that the served chain contradicts: the circle waits.
    installStorage();
    const third = new Device(a);
    third.give(h, 2);
    expect(third.import(h, bare, true, { ownHead: a.signHead(CIRCLE, 2, new Uint8Array(32).fill(3)) }).forked).toBe(true);
  });

  it('the chain survives a reload; S is never kept, and derived again', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h, members, [2]);
    const kept = device.kept()!;
    expect(kept.head?.version).toBe(2);
    expect(Object.keys(kept.facts).length).toBe(4);
    expect(Object.keys(kept.history).sort()).toEqual(['1', '2']);
    // S is nowhere in what is kept.
    const text = device.storage.getItem(`pingolin.circle_refresh_records.${a.uid}`)!;
    expect(text).not.toContain(hex(h.secret));
    device.reload();
    expect(device.sealing()).toBe(2);
    expect(device.records.circleHasRefreshRecords(CIRCLE)).toBe(true);
    expect(device.records.headVersions([CIRCLE])[CIRCLE], 'all records, once per load').toBe(0);
    // E at once, from the anchor key this browser holds (no walk).
    expect(device.eligible(members, d).basis).toBe('countedByChain');
    // Without the anchor key, E waits for this load's import, which derives S again.
    device.keys.drop(CIRCLE, 1);
    device.reload();
    expect(device.records.refreshEligibility(CIRCLE, members, 'include', NOW)).toEqual({ ok: false, reason: 'notImported' });
    device.import(h, members);
    expect(device.eligible(members, d).basis).toBe('countedByChain');
    expect(device.records.headVersions([CIRCLE])[CIRCLE]).toBe(2);
  });

  it('another first record drops the secret of the last', () => {
    const [, b, , , h] = four();
    const chain = new CircleChain();
    chain.setAnchor(anchorCheckOf(h.records.get(1)![0]));
    chain.secret = h.secret;
    chain.setAnchor(anchorCheckOf(h.records.get(1)![0]));
    expect(chain.secret, 'the same first record keeps it').not.toBeNull();
    chain.setAnchor(anchorCheckOf(History.genesis(b).records.get(1)![0]));
    expect(chain.secret, 'another first record: J runs again').toBeNull();
  });

  it('a recorded circle seals only under accepted versions; legacy ones are unchanged', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h, members, [2]);
    const ghost = new Acct(0x66);
    h.rotate('rotation', c, [...all4(h, a, b, c, d), h.entry(ghost, 'included', 'member')]);
    device.give(h, 3);
    expect(stateOf(device.import(h, members, false), 3)[0]).toBe('waiting');
    expect(device.sealing(), 'never under v3; nothing at all while it waits (is_behind)').toBeNull();
    expect(device.keys.newest()).toBe(3);
    // A legacy circle, once this load's import found no records for it,
    // seals under the newest key held. Before that import: nothing.
    const legacy = 'd0d0d0d0-2222-4333-8444-555555555555';
    device.keys.addVerified(legacy, 4, new Uint8Array(32).fill(4));
    expect(device.sealing(legacy), 'no import yet in this load').toBeNull();
    expect(device.records.refreshEligibility(legacy, members, 'include', NOW)).toEqual({ ok: false, reason: 'notImported' });
    device.records.importRecords(legacy, [], [], members, true, null, [], NOW);
    expect(device.sealing(legacy)).toBe(4);
    expect(device.records.circleHasRefreshRecords(legacy)).toBe(false);
    expect(device.records.refreshEligibility(legacy, members, 'include', NOW)).toEqual({ ok: false, reason: 'legacy' });
    // Latched by a head: nothing is sealed until its records verify, after a reload too.
    const latched = 'e0e0e0e0-2222-4333-8444-555555555555';
    device.keys.addVerified(latched, 1, new Uint8Array(32).fill(1));
    device.records.importRecords(latched, [], [], members, true, null, [], NOW);
    expect(device.sealing(latched)).toBe(1);
    device.records.noteCircleHasRecords(latched);
    expect(device.sealing(latched)).toBeNull();
    device.reload();
    expect(device.records.circleHasRefreshRecords(latched)).toBe(true);
    expect(device.sealing(latched)).toBeNull();
    expect(device.records.headVersions([latched])[latched]).toBe(0);
  });

  it('kept text that can\'t be read: each circle imported as on a fresh install, the text never written over, nothing sealed on a circle with records, and none decided legacy', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = new Device(a);
    const KEY = `pingolin.circle_refresh_records.${a.uid}`;
    const text = '{"c1c1c1c1-2222-4333-8444-555555555555": {"head": nul';
    device.storage.setItem(KEY, text);
    device.give(h, 1);
    device.give(h, 2);
    const report = device.import(h, members);
    expect(stateOf(report, 2)[0]).toBe('accepted');
    expect(report.sealingVersion).toBeNull();
    expect(device.sealing()).toBeNull();
    expect(device.records.circleHasRefreshRecords(CIRCLE)).toBe(true);
    // A circle this load finds no records for is not decided legacy: its
    // latch, if it had one, is what can't be read. Nothing is sealed on it.
    const legacy = 'e0e0e0e0-2222-4333-8444-555555555555';
    device.keys.addVerified(legacy, 1, new Uint8Array(32).fill(1));
    device.records.importRecords(legacy, [], [], members, true, null, [], NOW);
    expect(device.records.sealingDecision(legacy).kind).toBe('recorded');
    expect(device.sealing(legacy)).toBeNull();
    // A leave, and a circle this browser just created, write nothing either;
    // and a create isn't taken as a circle without records while a leave of
    // that id can't be ruled out: the import decides.
    device.records.noteCreatedWithoutRecords('f0f0f0f0-2222-4333-8444-555555555555');
    expect(device.records.sealingDecision('f0f0f0f0-2222-4333-8444-555555555555').kind).not.toBe('legacy');
    expect(device.sealing('f0f0f0f0-2222-4333-8444-555555555555')).toBeNull();
    device.records.noteCircleHasRecords(legacy);
    device.records.forgetCircle(legacy);
    expect(device.storage.getItem(KEY)).toBe(text);
  });

  it('…a circle decided legacy while the text read is not left legacy by an import made once it can\'t be read', () => {
    const [a, b, c, d] = four();
    const members = fourMembers(a, b, c, d);
    const device = new Device(a);
    const legacy = 'e0e0e0e0-2222-4333-8444-555555555555';
    device.keys.addVerified(legacy, 1, new Uint8Array(32).fill(1));
    device.records.importRecords(legacy, [], [], members, true, null, [], NOW);
    expect(device.sealing(legacy)).toBe(1);
    device.storage.setItem(`pingolin.circle_refresh_records.${a.uid}`, '{not json');
    device.records.importRecords(legacy, [], [], members, true, null, [], NOW);
    expect(device.records.sealingDecision(legacy).kind).toBe('recorded');
    expect(device.sealing(legacy)).toBeNull();
  });

  it('…that latch is this page\'s only: never kept, and gone once the state reads again, so a circle without records seals again', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = new Device(a);
    const KEY = `pingolin.circle_refresh_records.${a.uid}`;
    const legacy = 'e0e0e0e0-2222-4333-8444-555555555555';
    device.keys.addVerified(legacy, 1, new Uint8Array(32).fill(1));
    device.storage.setItem(KEY, '[]');
    device.records.importRecords(legacy, [], [], members, true, null, [], NOW);
    expect(device.sealing(legacy), 'while it can\'t be read').toBeNull();
    // The text reads again (a read that threw passes, another tab replaced it).
    device.storage.setItem(KEY, '{}');
    device.records.noteCircleHasRecords('f0f0f0f0-2222-4333-8444-555555555555');
    expect(JSON.parse(device.storage.getItem(KEY)!)[legacy], 'never kept').toBeUndefined();
    device.records.importRecords(legacy, [], [], members, true, null, [], NOW);
    expect(device.records.sealingDecision(legacy).kind).toBe('legacy');
    expect(device.sealing(legacy)).toBe(1);
    // A head seen for a circle latched this way makes the latch real: it stays.
    const headed = 'e1e1e1e1-2222-4333-8444-555555555555';
    device.storage.setItem(KEY, '[]');
    device.records.importRecords(headed, [], [], members, true, null, [], NOW);
    device.records.noteCircleHasRecords(headed);
    device.storage.setItem(KEY, '{}');
    device.records.importRecords(headed, [], [], members, true, null, [], NOW);
    expect(device.records.sealingDecision(headed).kind, 'a head was seen: never legacy').toBe('recorded');
    // Records served while it can't be read make the latch real too, even
    // when none is taken yet (no first record served: they wait).
    const waitingDevice = new Device(a);
    waitingDevice.storage.setItem(KEY, '[]');
    waitingDevice.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
    const report = waitingDevice.import(h, members, true, { records: h.signed().slice(1) });
    expect(stateOf(report, 2)).toEqual(['waiting', 'recordMissing']);
    waitingDevice.storage.setItem(KEY, '{}');
    waitingDevice.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
    expect(waitingDevice.records.sealingDecision(CIRCLE).kind, 'records were served: never legacy').toBe('recorded');
    // A circle whose records the server serves meanwhile keeps a real latch.
    device.storage.setItem(KEY, '[]');
    device.give(h, 1);
    device.give(h, 2);
    device.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
    device.storage.setItem(KEY, '{}');
    device.import(h, members);
    expect(device.sealing()).toBe(2);
    expect(device.kept(), 'kept, head and all').toMatchObject({ head: { version: 2 } });
  });

  it('…and once the text reads again, what is kept decides, never that latch: a circle with records kept, its records withheld, is never taken for legacy', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = new Device(a);
    device.give(h, 1);
    device.give(h, 2);
    device.import(h, members);
    expect(device.sealing(), 'the first page seals under v2').toBe(2);
    const KEY = `pingolin.circle_refresh_records.${a.uid}`;
    const kept = device.storage.getItem(KEY)!;
    expect(JSON.parse(kept)[CIRCLE.toLowerCase()], 'a state is kept for the circle').toBeTruthy();
    // A new page load; its first read of the kept text fails.
    device.reload();
    device.storage.setItem(KEY, '[]');
    device.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
    expect(device.records.sealingDecision(CIRCLE).kind, 'while unreadable').toBe('recorded');
    // The read passes again (no storage event): the seal gate, before any import, reads what is kept.
    device.storage.setItem(KEY, kept);
    expect(device.records.sealingDecision(CIRCLE)).toEqual({ kind: 'recorded', version: 2 });
    // The server withholds the records.
    device.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
    // A v3 key the server hands over with no record for it.
    device.keys.addVerified(CIRCLE, 3, new Uint8Array(32).fill(7));
    expect(device.records.sealingDecision(CIRCLE).kind, 'the kept state says the circle has records').toBe('recorded');
    expect(device.sealing(), 'never the unrecorded v3').toBe(2);
    expect(device.storage.getItem(KEY), 'what is kept stays as it was').toBe(kept);

    // A latched mark kept (the account left the circle after it had records):
    // the circle comes back latched, and nothing is sealed until a record is taken.
    const marked = new Device(a);
    marked.storage.setItem(KEY, JSON.stringify({ [CIRCLE]: { left: true, latched: true } }));
    const markText = marked.storage.getItem(KEY)!;
    marked.give(h, 1);
    marked.give(h, 2);
    marked.storage.setItem(KEY, '[]');
    marked.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
    marked.storage.setItem(KEY, markText);
    marked.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
    expect(marked.records.sealingDecision(CIRCLE), 'the latched mark: never legacy').toEqual({ kind: 'recorded', version: null });

    // An entry kept that doesn't hold together: the circle waits (latched and forked).
    const holding = new Device(a);
    const bad = JSON.stringify({ [CIRCLE]: { head: { version: 2, chain: 'zz' }, sealing: 2, forked: false } });
    holding.give(h, 1);
    holding.give(h, 2);
    holding.storage.setItem(KEY, '[]');
    holding.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
    holding.storage.setItem(KEY, bad);
    const report = holding.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
    expect(report.forked, 'the bad entry: it waits').toBe(true);
    expect(holding.sealing()).toBeNull();
    expect(holding.storage.getItem(KEY), 'never written over').toBe(bad);
  });

  it('…and a page that holds state when the text turns unreadable keeps it, takes nothing, writes nothing, and seals nothing until it can keep it again', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = new Device(a);
    device.give(h, 1);
    device.give(h, 2);
    device.import(h, members);
    expect(device.sealing()).toBe(2);
    const KEY = `pingolin.circle_refresh_records.${a.uid}`;
    const good = device.storage.getItem(KEY)!;
    device.storage.setItem(KEY, '[]');
    device.records.refreshFromStorage();
    expect(device.sealing(), 'what it holds it can\'t keep: nothing sealed').toBeNull();
    expect(device.records.circleHasRefreshRecords(CIRCLE), 'still a circle with records').toBe(true);
    device.import(h, members);
    expect(device.storage.getItem(KEY)).toBe('[]');
    expect(device.sealing()).toBeNull();
    expect(device.records.circleHasRefreshRecords(CIRCLE), 'what it holds is kept through an import').toBe(true);
    // Readable again (the first sign-in after a sign-out replaced it, say): kept, and sealed again.
    device.storage.setItem(KEY, good);
    device.import(h, members);
    expect(device.sealing()).toBe(2);
  });

  it('an entry that doesn\'t hold together: that circle is held latched and forked (nothing sealed; it waits), the entry is written back as it was, and other circles are normal', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = new Device(a);
    const KEY = `pingolin.circle_refresh_records.${a.uid}`;
    const bad = { head: { version: 2, chain: 'zz' }, sealing: 2, forked: false };
    device.storage.setItem(KEY, JSON.stringify({ [CIRCLE]: bad }));
    device.give(h, 1);
    device.give(h, 2);
    const report = device.import(h, members);
    expect(report.forked).toBe(true);
    expect(report.sealingVersion).toBeNull();
    expect(device.sealing()).toBeNull();
    expect(device.records.circleHasRefreshRecords(CIRCLE)).toBe(true);
    const answer = device.records.refreshEligibility(CIRCLE, members, 'deliver', NOW);
    expect(answer.ok && answer.members.every((m) => !m.eligible), 'nobody is handed the key').toBe(true);
    // Another circle kept meanwhile: the bad entry is written back as it was.
    const other = 'e0e0e0e0-2222-4333-8444-555555555555';
    device.records.noteCircleHasRecords(other);
    const stored = JSON.parse(device.storage.getItem(KEY)!);
    expect(JSON.stringify(stored[CIRCLE])).toBe(JSON.stringify(bad));
    expect(stored[other]).toMatchObject({ head: null, forked: false });
    // A new page load: the same.
    device.reload();
    device.import(h, members);
    expect(device.sealing()).toBeNull();
    expect(JSON.stringify(JSON.parse(device.storage.getItem(KEY)!)[CIRCLE])).toBe(JSON.stringify(bad));
  });

  it('a state it could not keep seals nothing', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = new Device(a);
    device.give(h, 2);
    const real = device.storage.setItem;
    device.storage.setItem = () => { throw new Error('QuotaExceededError'); };
    const report = device.import(h, members);
    expect(stateOf(report, 2)[0]).toBe('accepted');
    expect(report.sealingVersion).toBeNull();
    expect(device.sealing()).toBeNull();
    device.storage.setItem = real;
    device.give(h, 1);
    device.import(h, members);
    expect(device.sealing()).toBe(2);
  });

  it('two pages of one account: neither writes over the other\'s change, and a fork is never lost', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const genesisOnly = History.genesis(a);
    genesisOnly.links = [];
    const tabA = new Device(a);
    const tabB = new Device(a);
    // One browser: one storage (each page imports the same keys from the server).
    Object.defineProperty(tabB, 'storage', { value: tabA.storage });
    for (const tab of [tabA, tabB]) {
      tab.give(h, 1);
      tab.give(h, 2);
    }
    // B takes v1; then A, reading what B kept, takes v2.
    expect(stateOf(tabB.import(genesisOnly, members), 1)[0]).toBe('accepted');
    expect(stateOf(tabA.import(h, members), 2)[0]).toBe('accepted');
    // B takes v2 too, but A changed the kept state since B wrote it: B takes A's, and imports again, whole.
    tabB.import(h, members);
    expect(tabB.sealing()).toBe(2);
    expect(tabB.records.headVersions([])[CIRCLE]).toBe(0);
    // A sees a fork; B, served a coherent chain, would clear it: it takes A's instead.
    const one = h.clone();
    one.rotate('rotation', a, all4(one, a, b, c, d));
    const two = h.clone();
    two.rotate('rotation', c, all4(two, a, b, c, d));
    expect(tabA.import(one, members, true, { records: [...one.signed(), ...two.signed()] }).forked).toBe(true);
    tabB.give(one, 3);
    const report = tabB.import(one, members);
    expect(report.forked).toBe(true);
    expect(report.sealingVersion).toBeNull();
    expect(tabB.kept()?.forked).toBe(true);
    // The browser's word that the kept state changed: a page takes it at once.
    // A kept fork stays, even when what is kept is lost: the latch is written back.
    const tabC = new Device(a);
    Object.defineProperty(tabC, 'storage', { value: tabA.storage });
    tabC.give(h, 2);
    expect(tabC.sealing(), "the kept fork, read on this page's first use").toBeNull();
    tabA.storage.setItem(`pingolin.circle_refresh_records.${a.uid}`, '{}');
    tabC.records.refreshFromStorage();
    expect(tabC.kept()?.forked, 'the fork, kept again').toBe(true);
    expect(tabC.sealing()).toBeNull();
    // With no fork, a page takes what another page left: here, nothing.
    const tabD = new Device(a);
    const tabE = new Device(a);
    Object.defineProperty(tabE, 'storage', { value: tabD.storage });
    tabD.give(h, 2);
    tabD.import(h, members);
    tabE.give(h, 2);
    tabE.import(h, members);
    tabD.storage.setItem(`pingolin.circle_refresh_records.${a.uid}`, '{}');
    tabE.records.refreshFromStorage();
    expect(tabE.records.circleHasRefreshRecords(CIRCLE), 'forgotten by another page').toBe(false);
  });

  it('a fork this page saw is never cleared by another page\'s state', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const tabA = new Device(a);
    const tabB = new Device(a);
    Object.defineProperty(tabB, 'storage', { value: tabA.storage });
    for (const tab of [tabA, tabB]) {
      tab.give(h, 1);
      tab.give(h, 2);
    }
    const genesisOnly = History.genesis(a);
    genesisOnly.links = [];
    tabA.import(genesisOnly, members);
    // A sees a fork, and can't keep it (the write fails).
    const one = h.clone();
    one.rotate('rotation', a, all4(one, a, b, c, d));
    const two = h.clone();
    two.rotate('rotation', c, all4(two, a, b, c, d));
    const real = tabA.storage.setItem;
    tabA.storage.setItem = () => { throw new Error('QuotaExceededError'); };
    expect(tabA.import(one, members, true, { records: [...one.signed(), two.signed()[2]] }).forked).toBe(true);
    tabA.storage.setItem = real;
    expect(tabA.kept()?.forked, 'not kept yet').toBe(false);
    // B, which never saw it, keeps v2; A takes B's state and keeps its fork.
    tabB.import(h, members);
    expect(tabB.kept()?.head?.version).toBe(2);
    tabA.records.refreshFromStorage();
    expect(tabA.kept()).toMatchObject({ forked: true, head: { version: 2 } });
    expect(tabA.sealing()).toBeNull();
    // And B, told the state changed, takes the fork too.
    tabB.records.refreshFromStorage();
    expect(tabB.sealing()).toBeNull();
  });

  it('left after it had records, re-joined with a copy of the current key, the records withheld: never legacy, nothing sealed, nobody delivered; the same after a reload; an import that finds none never clears the latch', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h, members, [2]);
    expect(device.sealing()).toBe(2);
    device.records.forgetCircle(CIRCLE);
    // The re-join: the key comes again, the server serves no records.
    device.give(h, 2);
    for (const round of ['after the re-join', 'after a reload']) {
      if (round === 'after a reload') device.reload();
      device.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
      expect(device.records.circleHasRefreshRecords(CIRCLE), round).toBe(true);
      expect(device.records.sealingDecision(CIRCLE).kind, round).toBe('recorded');
      expect(device.sealing(), round).toBeNull();
      const answer = device.records.refreshEligibility(CIRCLE, members, 'deliver', NOW);
      expect(!answer.ok || answer.members.every((m) => !m.eligible), `${round}: nobody is handed the key`).toBe(true);
    }
    // The records served again: taken as a first device's prefix; the latch gives way to the state.
    device.give(h, 1);
    const report = device.import(h, members);
    expect(stateOf(report, 2)[0]).toBe('accepted');
    expect(device.sealing()).toBe(2);
    expect(device.kept()?.head?.version).toBe(2);
  });

  it('…a circle that never had records leaves a plain mark, and is decided by the import again when re-joined', () => {
    const [a, b, c, d] = four();
    const members = fourMembers(a, b, c, d);
    const device = new Device(a);
    const legacy = 'e0e0e0e0-2222-4333-8444-555555555555';
    device.keys.addVerified(legacy, 1, new Uint8Array(32).fill(1));
    device.records.importRecords(legacy, [], [], members, true, null, [], NOW);
    expect(device.sealing(legacy)).toBe(1);
    device.records.forgetCircle(legacy);
    expect(JSON.parse(device.storage.getItem(`pingolin.circle_refresh_records.${a.uid}`)!)[legacy]).toEqual({ left: true });
    expect(device.records.circleHasRefreshRecords(legacy)).toBe(false);
    device.reload();
    device.records.importRecords(legacy, [], [], members, true, null, [], NOW);
    expect(device.sealing(legacy), 'legacy again').toBe(1);
  });

  it('leaving forgets the circle\'s state and keeps its latch', () => {
    const [a, b, c, d, h] = four();
    const [device] = deviceAt(a, a, h, fourMembers(a, b, c, d), [2]);
    device.records.forgetCircle(CIRCLE);
    expect(device.kept()).toBeNull();
    expect(JSON.parse(device.storage.getItem(`pingolin.circle_refresh_records.${a.uid}`)!)[CIRCLE]).toEqual({ left: true, latched: true });
    expect(device.records.circleHasRefreshRecords(CIRCLE)).toBe(true);
    expect(device.sealing()).toBeNull();
    device.reload();
    expect(device.records.circleHasRefreshRecords(CIRCLE)).toBe(true);
  });
});

describe('the walk down the chain\'s links', () => {
  it('the walk never takes a key its record does not vouch for', () => {
    const [a, b, c, d, h] = four();
    h.rotate('rotation', c, all4(h, a, b, c, d));
    // A rogue link from v3 carries another key for v2, and a link under that key
    // carries the real v1: without checking each key against its record the walk
    // would reach the anchor.
    const wrong = new Uint8Array(32).fill(0x5b);
    const rogue = h.clone();
    rogue.links = [rawLink(3, 2, h.keys.get(3)!, wrong), rawLink(2, 1, wrong, h.keys.get(1)!)];
    const device = new Device(d);
    device.give(h, 3);
    const report = device.import(rogue, fourMembers(a, b, c, d));
    const last = report.versions[report.versions.length - 1];
    expect([last.state, last.problem]).toEqual(['waiting', 'chainWalk']);
    expect(device.keys.versions(), 'the unvouched key is not kept').toEqual([3]);
    expect(device.sealing()).toBeNull();
  });

  it('a record for another circle, or that does not read, is refused as structure', () => {
    const [a, b, c, d, h] = four();
    const device = new Device(a);
    device.give(h, 2);
    const [w, s] = h.records.get(2)!;
    const bytes = wireBytes(w);
    const report = device.import(h, fourMembers(a, b, c, d), true, {
      records: [...h.signed(), { wire: bytes.slice(0, 50), signature: s }],
    });
    // The piece reads as v2 by its version bytes: refused as structure, and the real v2 taken.
    expect(report.versions.filter((r) => r.version === 2).map((r) => [r.state, r.problem])).toEqual([['rejected', 'structure'], ['accepted', 'none']]);
  });
});

/** A browser of `acct` that held the circle's keys 1..held before its records. */
function legacyDevice(acct: Acct, held: number): Device {
  const device = new Device(acct);
  for (let v = 1; v <= held; v++) device.keys.addVerified(CIRCLE, v, keyOf(v));
  return device;
}

/**
 * Each member of `members` but the first (the owner), with an admission by
 * `by` at `version`: what lets a member only carried pending be included
 * later, since only an accepted inclusion counts by itself.
 */
function admittedAt(members: Member[], by: Acct, version: number): Member[] {
  return members.map((m, i) => {
    if (i === 0) return m;
    const who = Acct.from(m.userId, new Uint8Array(64), m.signing, m.sharing);
    return { ...m, statements: [...m.statements, by.admit(who, version)] };
  });
}

describe('a circle made before records: the transition', () => {
  const abcd = () => [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xd1)] as const;

  it('a transition whose writer is wiped is carried on from below', () => {
    const [a, b, c, d] = abcd();
    // Pending at the transition only: included later by an admission (only an accepted inclusion
    // counts by itself).
    const members = admittedAt(fourMembers(a, b, c, d), a, 5);
    // A's transition at v5 includes only A; A's phone is then wiped, nobody else gets key 5.
    const h = History.transition(a, 5, [[a, 'included', 'owner'], [b, 'pending', 'member'], [c, 'pending', 'admin'], [d, 'pending', 'member']]);
    // C, pending at v5, held v4: its own key for the anchor verifies the anchor
    // tag, so it derives S and takes v5 as its reference.
    const admin = legacyDevice(c, 4);
    expect(stateOf(admin.import(h, members), 5)).toEqual(['reference', 'none']);
    expect(admin.sealing(), 'no accepted version with its key: nothing is sealed').toBeNull();
    // C rotates from below, as its builder does: v6, linking down to the anchor, v4.
    const v5 = h.clone();
    h.rotate('rotation', c, rows(h, [[a, 'pending', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]), 4);
    const member = legacyDevice(b, 4);
    expect(stateOf(member.import(v5, members), 5)).toEqual(['reference', 'none']);
    member.give(h, 6);
    expect(stateOf(member.import(h, members), 6)).toEqual(['accepted', 'none']);
    expect(member.sealing()).toBe(6);
    const other = legacyDevice(d, 4);
    other.give(h, 6);
    expect(stateOf(other.import(h, members), 6)).toEqual(['accepted', 'none']);
    admin.give(h, 6);
    expect(stateOf(admin.import(h, members), 6)).toEqual(['accepted', 'none']);
    // A later joiner E holds key 6 only: it walks 6 -> 4, the step v6 names; the
    // anchor tag verifies key 4, and it derives S.
    const e = new Acct(0xe1);
    const withE = [...members, e.member({ statements: [c.admit(e, 6)] })];
    const joiner = new Device(e);
    joiner.give(h, 6);
    expect(stateOf(joiner.import(h, withE), 6)).toEqual(['accepted', 'none']);
    expect(joiner.sealing()).toBe(6);
    expect(joiner.records.chainRole(CIRCLE, c.uid)).toBe('admin');
    expect(hex(joiner.keys.held(CIRCLE).find(([v]) => v === 4)![1]), 'the anchor key, checked, is kept').toBe(hex(keyOf(4)));
    expect(joiner.eligible(withE, b).basis).toBe('countedByChain');
    expect(joiner.eligible(withE, e).basis).toBe('admission');
  });

  it('an anchor that fails this browser\'s own key waits, and keeps it', () => {
    const [a, b, c, d] = abcd();
    const members = fourMembers(a, b, c, d);
    // A holds another key for v4 than the circle's, and writes the transition over it.
    const foreign = new Uint8Array(32).fill(0x4f);
    const h = History.transitionOver(a, 5, foreign, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]);
    const device = legacyDevice(d, 4);
    device.give(h, 5);
    const report = device.import(h, members);
    expect(stateOf(report, 5)).toEqual(['waiting', 'anchorMismatch']);
    expect(report.askForFreshCopy, 'never a fresh copy of the anchor key on the tag\'s word').toBe(false);
    expect(device.records.circleHasRefreshRecords(CIRCLE)).toBe(true);
    // This browser keeps its key for v4, derives no S, accepts and seals nothing.
    expect(hex(device.keys.held(CIRCLE).find(([v]) => v === 4)![1])).toBe(hex(keyOf(4)));
    expect(device.sealing()).toBeNull();
    expect(device.records.refreshEligibility(CIRCLE, members, 'include', NOW)).toEqual({ ok: false, reason: 'notImported' });
    // Again: the same.
    expect(stateOf(device.import(h, members), 5)).toEqual(['waiting', 'anchorMismatch']);
    expect(hex(device.keys.held(CIRCLE).find(([v]) => v === 4)![1]), "still the circle's key").toBe(hex(keyOf(4)));
    // Only a browser that never held v4 walks to the writer's key and accepts
    // (the documented first-contact residual).
    const joiner = new Device(b);
    joiner.give(h, 5);
    expect(stateOf(joiner.import(h, members), 5)).toEqual(['accepted', 'none']);
  });

  it('after a transition no link goes below the anchor', () => {
    const [a, b, c, d] = abcd();
    const members = admittedAt(fourMembers(a, b, c, d), a, 5);
    // C is pending at v5: its own floor is 0, so only the anchor's holds.
    const h = History.transition(a, 5, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'pending', 'admin'], [d, 'included', 'member']]);
    const v6 = (x: History) => all4(x, a, b, c, d);
    // B took v5 when it was served, then judges v6.
    const deviceWith = (x: History) => {
      const device = legacyDevice(b, 4);
      device.give(x, 5);
      const first = x.clone();
      first.records = new Map([[5, x.records.get(5)!]]);
      expect(stateOf(device.import(first, members), 5)[0]).toBe('accepted');
      device.give(x, 6);
      return device.import(x, members);
    };
    const below = h.clone();
    below.rotate('rotation', c, v6(below), 3);
    expect(stateOf(deviceWith(below), 6)).toEqual(['rejected', 'floor']);
    const at = h.clone();
    at.rotate('rotation', c, v6(at), 4);
    expect(stateOf(deviceWith(at), 6)).toEqual(['accepted', 'none']);
    // Below the anchor a link keeps the one-step rule (which refuses 6 -> 3).
    const device = legacyDevice(d, 2);
    device.give(at, 5);
    device.import(at, members);
    expect(device.records.linkRule(CIRCLE, 6, 3)).toEqual({ rule: 'legacy' });
    // On a genesis circle, a record after the genesis never links to 0: it does not even parse.
    const [ga, gb, gc, gd, g] = four();
    const bytes = wireBytes(g.records.get(2)![0]);
    bytes.fill(0, 58, 62);
    const fresh = new Device(ga);
    fresh.give(g, 1);
    fresh.give(g, 2);
    const report = fresh.import(g, fourMembers(ga, gb, gc, gd), true, {
      records: [g.signed()[0], { wire: bytes, signature: g.records.get(2)![1] }],
    });
    expect(stateOf(report, 2)).toEqual(['rejected', 'structure']);
  });

  it('a walk that reaches another anchor key derives nothing', () => {
    const [a, b, c, d] = abcd();
    const members = fourMembers(a, b, c, d);
    const h = History.transition(a, 5, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]);
    // A joiner holding key 5 only; the served link 5 -> 4 carries another key.
    const bad = h.clone();
    bad.links = bad.links.filter((l) => l.from_version !== 5);
    bad.addRawLink(5, 4, h.keys.get(5)!, new Uint8Array(32).fill(0x4e));
    const joiner = new Device(b);
    joiner.give(h, 5);
    const report = joiner.import(bad, members);
    expect(stateOf(report, 5)).toEqual(['waiting', 'chainWalk']);
    expect(report.askForFreshCopy).toBe(true);
    expect(joiner.keys.versions(), 'the wrong key is not kept').toEqual([5]);
    expect(joiner.sealing()).toBeNull();
    // The right link: S, v5 accepted, and key 4 kept for reading.
    expect(stateOf(joiner.import(h, members), 5)).toEqual(['accepted', 'none']);
    expect(hex(joiner.keys.held(CIRCLE).find(([v]) => v === 4)![1])).toBe(hex(keyOf(4)));
    // Onto the anchor, a single link's key must pass the anchor tag; below it, the rule
    // without records.
    const onto = joiner.records.linkRule(CIRCLE, 5, 4);
    if (onto.rule !== 'checked') throw new Error('5 -> 4 is checked');
    expect(onto.verifies(new Uint8Array(32).fill(0x4e))).toBe(false);
    expect(onto.verifies(keyOf(4))).toBe(true);
    expect(joiner.records.linkRule(CIRCLE, 4, 3)).toEqual({ rule: 'legacy' });
  });

  it('H: a transition waits for its own link to the anchor', () => {
    const [a, b, c, d] = abcd();
    const members = fourMembers(a, b, c, d);
    const h = History.transition(a, 5, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]);
    // B held v4 and got v5: it needs no link for S, but later joiners do.
    const device = legacyDevice(b, 4);
    device.give(h, 5);
    const unlinked = h.clone();
    unlinked.links = unlinked.links.filter((l) => l.from_version !== 5);
    expect(stateOf(device.import(unlinked, members), 5)).toEqual(['waiting', 'linkMissing']);
    expect(device.sealing()).toBeNull();
    expect(stateOf(device.import(h, members), 5)).toEqual(['accepted', 'none']);
    expect(device.sealing()).toBe(5);
  });

  it('a walk never follows a named step below the anchor', () => {
    const [a, b, c, d] = abcd();
    const h = History.transition(a, 5, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]);
    // v6 names a step to v3, below the anchor v4; v6 -> v5 is served too, after it.
    h.rotate('rotation', c, all4(h, a, b, c, d), 3);
    h.addLink(6, 5);
    const seen = new Map([...h.records].map(([v, [wire]]) => [v, { wire, chain: recordChain(wire), state: 'reference' as const, countingRemovals: new Set<string>(), signed: false }]));
    const anchor = anchorCheckOf(h.records.get(5)![0]);
    const walk = walkToAnchor(anchor, [[6, h.keys.get(6)!]], h.links, seen);
    expect(walk && hex(walk.anchorKey)).toBe(hex(keyOf(4)));
    expect(walk!.walked.map((w) => [w.version, w.checked])).toEqual([[5, true], [4, true]]);
    expect(stepAllowed(seen, 4, 6, 3), 'a named step below the anchor').toBe(false);
    expect(stepAllowed(seen, 4, 6, 5) && stepAllowed(seen, 4, 4, 3)).toBe(true);
  });
});

describe('an address invitation (kind 2)', () => {
  it('counts only beside a statement that signs the user id', () => {
    const [a, b, c, x] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xe1)];
    const h = History.genesis(a);
    h.rotate('rotation', a, all4(h, a, b, c, x));
    // v3: the owner ejects X, within the 7 days of an address invitation the owner signed for X at v1.
    h.rotate('rotation', a, all4(h, a, b, c, x, { d: ['removed', 'member'] }));
    const byAddress = a.statement(2, null, 1, NOW - 3600);
    // The server names X's new account, with the keys recorded for X.
    const x2 = x.withUid('e2e2e2e2-0000-4000-8000-0000000000e2');
    const members = (statements: HeldStatement[]) => [
      a.member({ listedRole: 'owner' }),
      b.member({ statements: [a.invite(b, 1)] }),
      c.member({ statements: [a.invite(c, 1)], listedRole: 'admin' }),
      x2.member({ statements, serverSaysKeyless: true }),
    ];
    const onlyAddress = members([byAddress]);
    const [device, report] = deviceAt(a, a, h, onlyAddress, [2, 3]);
    expect(stateOf(report, 3)).toEqual(['accepted', 'none']);
    expect(device.eligible(onlyAddress, x2)).toMatchObject({ eligible: false, emailInvitationWithoutSignedId: true });
    expect(device.eligible(onlyAddress, x2, 'deliver').eligible).toBe(false);
    // A record that includes X's new account on it is refused.
    const next = h.clone();
    next.rotate('rotation', c, all4(next, a, b, c, x2));
    device.give(next, 4);
    expect(stateOf(device.import(next, onlyAddress), 4)).toEqual(['rejected', 'r2NotAllowed']);
    // An admission that signs the new id counts.
    expect(device.eligible(members([byAddress, a.admit(x2, 3)]), x2).basis).toBe('admission');
    // The address invitation counts once a statement that holds up here signs the id.
    const expired = a.statement(1, x2, 1, NOW - 8 * 86_400);
    const beside = members([byAddress, expired]);
    expect(device.eligible(beside, x2)).toMatchObject({ basis: 'invitation', emailInvitationWithoutSignedId: false });
    expect(device.eligible(beside, x2, 'deliver').basis).toBe('invitation');
    // A statement about someone else, or in another circle, signs no id of theirs.
    expect(device.eligible(members([byAddress, a.statement(1, b, 1, NOW - 8 * 86_400)]), x2).eligible).toBe(false);
    expect(device.eligible(members([byAddress, a.statement(3, x2, 3, NOW - 60, 'd0d0d0d0-2222-4333-8444-555555555555')]), x2).eligible).toBe(false);
    // A plain member's statement never supplies the id; the same one signed by an admin does.
    const byPlain = members([byAddress, b.statement(1, x2, 3, NOW - 60)]);
    expect(device.eligible(byPlain, x2)).toMatchObject({ eligible: false, emailInvitationWithoutSignedId: true });
    expect(device.eligible(byPlain, x2, 'deliver').eligible).toBe(false);
    expect(device.eligible(members([byAddress, c.statement(1, x2, 3, NOW - 8 * 86_400)]), x2).basis).toBe('invitation');
    // Nor one that binds other keys, nor one whose signer is nobody this browser confirms.
    expect(device.eligible(members([byAddress, a.statement(1, x2.withSigningSeed(0x99), 1, NOW - 8 * 86_400)]), x2).eligible).toBe(false);
    const unconfirmed = members([byAddress, new Acct(0x5e).statement(1, x2, 3, NOW - 60)]);
    expect(device.eligible(unconfirmed, x2)).toMatchObject({ eligible: false, emailInvitationWithoutSignedId: true });
  });
});

describe('one overlay: the removals that count in a rejected record', () => {
  it('a plain member\'s refused removal of the owner blocks nothing', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.rotate('rotation', b, all4(h, a, b, c, d, { a: ['removed', 'owner'] }));
    const [admin, report] = deviceAt(c, a, h, members, [2, 3]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'removal']);
    expect(admin.eligible(members, a)).toMatchObject({ basis: 'countedByChain', removedByOwnerOrAdmin: false });
    // C's repair, including the owner, is taken by another browser seeing it all at once.
    h.rotate('repair', c, all4(h, a, b, c, d), 3);
    const other = new Device(d);
    other.give(h, 2);
    other.give(h, 4);
    expect(stateOf(other.import(h, members), 4)).toEqual(['accepted', 'none']);
    expect(other.records.chainRole(CIRCLE, a.uid)).toBe('owner');
  });

  it('an admin\'s removal in a rejected record counts for eligibility', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const ghost = new Acct(0x66);
    h.rotate('rotation', c, [...all4(h, a, b, c, d, { d: ['removed', 'member'] }), h.entry(ghost, 'included', 'member')]);
    const [owner, report] = deviceAt(a, a, h, members, [2, 3]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    expect(owner.eligible(members, d)).toMatchObject({ eligible: false, removedByOwnerOrAdmin: true });
    expect(owner.eligible(members, d, 'deliver').eligible).toBe(false);
    expect(owner.eligible(members, b).basis).toBe('countedByChain');
    // The owner's repair keeps the removal.
    h.rotate('repair', a, [...all4(h, a, b, c, d, { d: ['removed', 'member'] }), h.entry(ghost, 'departed', 'member')], 3);
    const other = new Device(b);
    other.give(h, 2);
    other.give(h, 4);
    expect(stateOf(other.import(h, members), 4)).toEqual(['accepted', 'none']);
    expect(other.eligible(members, d).eligible).toBe(false);
    owner.give(h, 4);
    expect(owner.import(h, members).versions.some((r) => r.version === 4 && r.state === 'accepted')).toBe(true);
    expect(owner.eligible(members, d), "the repair's own removal").toMatchObject({ eligible: false, removedByOwnerOrAdmin: true });
  });
});

/** The owner A, admin C, members B and X at v2; the owner ejects X at v3. */
function withXEjected(): [Acct, Acct, Acct, Acct, History] {
  const [a, b, c, x] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xe1)];
  const h = History.genesis(a);
  h.rotate('rotation', a, all4(h, a, b, c, x));
  h.rotate('rotation', a, all4(h, a, b, c, x, { d: ['removed', 'member'] }));
  return [a, b, c, x, h];
}

/** Everyone listed and confirmed, X with only `xStatements`. */
function listedWithX(a: Acct, b: Acct, c: Acct, x: Acct, xStatements: HeldStatement[]): Member[] {
  return [
    a.member({ listedRole: 'owner' }),
    b.member({ statements: [a.invite(b, 1)] }),
    c.member({ statements: [a.invite(c, 1)], listedRole: 'admin' }),
    x.member({ statements: xStatements, serverSaysKeyless: true }),
  ];
}

/** A first browser (of someone outside the list) that sees the whole chain at once, holding `key`. */
function firstDevice(n: number, h: History, key: number, members: Member[]): [Device, RefreshRecordsReport] {
  const device = new Device(new Acct(n));
  device.give(h, key);
  return [device, device.import(h, members)];
}

describe('the eject-revival rule', () => {
  it('an ejected member named departed later stays out', () => {
    const [a, b, c, x, h] = withXEjected();
    h.rotate('rotation', b, all4(h, a, b, c, x, { d: ['departed', 'member'] }));
    const members = listedWithX(a, b, c, x, [a.invite(x, 1)]);
    const [owner, report] = deviceAt(a, a, h, members, [2, 3, 4]);
    expect(stateOf(report, 4), 'not refused').toEqual(['accepted', 'none']);
    const [first] = firstDevice(0x71, h, 4, members);
    for (const device of [owner, first]) {
      expect(device.records.chainRole(CIRCLE, x.uid), 'not counted').toBeUndefined();
      expect(device.eligible(members, x)).toMatchObject({ eligible: false, removedByOwnerOrAdmin: true });
      expect(device.eligible(members, x, 'deliver').eligible).toBe(false);
    }
    // A new admission after the removal is still what brings X back.
    expect(owner.eligible(listedWithX(a, b, c, x, [a.admit(x, 4)]), x).basis).toBe('admission');
  });

  it('a plain member\'s repair keeps an admin\'s counting removal', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const ghost = new Acct(0x66);
    h.rotate('rotation', c, [...all4(h, a, b, c, d, { d: ['removed', 'member'] }), h.entry(ghost, 'included', 'member')]);
    // v4: plain member B's repair leaves D out.
    h.rotate('repair', b, [...rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin']]), h.entry(ghost, 'departed', 'member')], 3);
    const [owner, report] = deviceAt(a, a, h, members, [2, 3, 4]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    expect(stateOf(report, 4)).toEqual(['accepted', 'none']);
    const [first] = firstDevice(0x71, h, 4, members);
    for (const device of [owner, first]) {
      expect(device.records.chainRole(CIRCLE, d.uid), 'D is removed after the repair').toBeUndefined();
      expect(device.eligible(members, d)).toMatchObject({ eligible: false, removedByOwnerOrAdmin: true });
      expect(device.eligible(members, d, 'deliver').eligible).toBe(false);
      expect(device.records.chainRole(CIRCLE, b.uid)).toBe('member');
    }
  });

  it('a first device refuses what every judging device refused', () => {
    const [a, b, c, x] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xe1)];
    const h = History.genesis(a);
    const everyone = (x2: History) => all4(x2, a, b, c, x);
    h.rotate('rotation', a, everyone(h));
    // v3: plain member B "removes" the owner (refused everywhere); v4: admin C's repair.
    h.rotate('rotation', b, all4(h, a, b, c, x, { a: ['removed', 'owner'] }));
    h.rotate('repair', c, everyone(h), 3);
    // v5: the owner ejects X; v6: B, fooled, includes X again (refused for whom it includes); v7:
    // the owner's repair.
    h.rotate('rotation', a, all4(h, a, b, c, x, { d: ['removed', 'member'] }));
    h.rotate('rotation', b, everyone(h));
    h.rotate('repair', a, all4(h, a, b, c, x, { d: ['removed', 'member'] }), 6);
    const members = listedWithX(a, b, c, x, [a.invite(x, 1)]);
    const [judging, report] = deviceAt(a, a, h, members, [2, 3, 4, 5, 6, 7]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'removal']);
    expect(stateOf(report, 6)).toEqual(['rejected', 'r2NotAllowed']);
    expect(stateOf(report, 7)[0]).toBe('accepted');
    const [first, firstReport] = firstDevice(0x71, h, 7, members);
    expect(stateOf(firstReport, 3)).toEqual(['rejected', 'removal']);
    expect(stateOf(firstReport, 6)).toEqual(['rejected', 'r2NotAllowed']);
    expect(stateOf(firstReport, 7)[0]).toBe('accepted');
    for (const device of [judging, first]) {
      expect(device.records.chainRole(CIRCLE, a.uid)).toBe('owner');
      expect(device.records.chainRole(CIRCLE, x.uid)).toBeUndefined();
      expect(device.eligible(members, x).eligible).toBe(false);
    }
    expect(first.sealing()).toBe(7);
    // Never sealing under a version refused here: holding v6's key but not v7's.
    const [behind, behindReport] = firstDevice(0x74, h, 6, members);
    expect(behind.sealing(), 'never v6, refused here; and v7, the reference above v5, holds every seal (F-REF-HEAD)').toBeNull();
    expect(stateOf(behindReport, 7), "v7's key isn't held: the reference").toEqual(['reference', 'none']);
    // Up to v6 only: without an admission after the removal, v6 is refused and
    // the head stays at v5; with one, v6 is taken and X counts.
    const toSix = h.clone();
    toSix.records.delete(7);
    const [without, withoutReport] = firstDevice(0x72, toSix, 6, members);
    expect(stateOf(withoutReport, 6)).toEqual(['rejected', 'r2NotAllowed']);
    expect(without.records.chainRole(CIRCLE, x.uid)).toBeUndefined();
    expect(without.sealing(), 'never under the refused v6; nothing at all while it is passed over here (is_behind)').toBeNull();
    const admitted = listedWithX(a, b, c, x, [a.admit(x, 5)]);
    const [withAdmission, withReport] = firstDevice(0x73, toSix, 6, admitted);
    expect(stateOf(withReport, 6)[0]).toBe('accepted');
    expect(withAdmission.records.chainRole(CIRCLE, x.uid)).toBe('member');
  });

  it('a repair that includes the removed member again is their later word', () => {
    const [a, b, c, d, h] = four();
    const ghost = new Acct(0x66);
    h.rotate('rotation', c, [...all4(h, a, b, c, d, { d: ['removed', 'member'] }), h.entry(ghost, 'included', 'member')]);
    h.rotate('repair', a, [...all4(h, a, b, c, d), h.entry(ghost, 'departed', 'member')], 3);
    const members = fourMembers(a, b, c, d);
    members[3] = { ...members[3], statements: [a.admit(d, 3)] };
    const [owner, report] = deviceAt(a, a, h, members, [2, 3, 4]);
    expect(stateOf(report, 4)).toEqual(['accepted', 'none']);
    expect(owner.records.chainRole(CIRCLE, d.uid)).toBe('member');
    expect(owner.eligible(members, d).basis).toBe('countedByChain');
  });

  it('a first device keeps the counting removals of a record it refuses', () => {
    const [a, b, c, x, h] = withXEjected();
    // v4: admin C includes the ejected X again and ejects B; v5: the owner's repair leaves B out.
    h.rotate('rotation', c, all4(h, a, b, c, x, { b: ['removed', 'member'] }));
    h.rotate('repair', a, rows(h, [[a, 'included', 'owner'], [c, 'included', 'admin'], [x, 'removed', 'member']]), 4);
    const members = listedWithX(a, b, c, x, [a.invite(x, 1)]);
    const [judging, report] = deviceAt(a, a, h, members, [2, 3, 4, 5]);
    expect(stateOf(report, 4)).toEqual(['rejected', 'r2NotAllowed']);
    const [first, firstReport] = firstDevice(0x71, h, 5, members);
    expect(stateOf(firstReport, 4)).toEqual(['rejected', 'r2NotAllowed']);
    for (const device of [judging, first]) {
      expect(device.records.chainRole(CIRCLE, b.uid), "C's ejection of B counts").toBeUndefined();
      expect(device.records.chainRole(CIRCLE, x.uid)).toBeUndefined();
      expect(device.records.chainRole(CIRCLE, c.uid)).toBe('admin');
    }
  });

  it('a first device checks a re-inclusion against the records it refused', () => {
    const [a, b, c, x, h] = withXEjected();
    h.rotate('rotation', c, all4(h, a, b, c, x, { b: ['removed', 'member'] }));
    h.rotate('repair', a, all4(h, a, b, c, x, { d: ['removed', 'member'] }), 4);
    const members = listedWithX(a, b, c, x, [a.invite(x, 1)]);
    const [judging, report] = deviceAt(a, a, h, members, [2, 3, 4, 5]);
    expect(stateOf(report, 4)).toEqual(['rejected', 'r2NotAllowed']);
    expect(stateOf(report, 5)).toEqual(['rejected', 'r2NotAllowed']);
    const [first, firstReport] = firstDevice(0x71, h, 5, members);
    expect(stateOf(firstReport, 4)).toEqual(['rejected', 'r2NotAllowed']);
    expect(stateOf(firstReport, 5)).toEqual(['rejected', 'r2NotAllowed']);
    for (const device of [judging, first]) {
      expect(device.records.headVersions([])[CIRCLE]).toBe(3);
      expect(device.eligible(members, b).eligible, "C's ejection of B counts").toBe(false);
    }
  });
});

/** v3: admin C ejects D and includes a ghost nobody confirms: refused here for whom it includes, and D's ejection counts at v3. */
function rejectedEjection(): [Acct, Acct, Acct, Acct, Acct, History] {
  const [a, b, c, d, h] = four();
  const ghost = new Acct(0x66);
  h.rotate('rotation', c, [...all4(h, a, b, c, d, { d: ['removed', 'member'] }), h.entry(ghost, 'included', 'member')]);
  return [a, b, c, d, ghost, h];
}

function repairIncludingD(h: History, a: Acct, b: Acct, c: Acct, d: Acct, ghost: Acct): void {
  h.rotate('repair', a, [...all4(h, a, b, c, d), h.entry(ghost, 'departed', 'member')], 3);
}

describe('a rejected record\'s removal is the member\'s last word at its version', () => {
  it('an admission from before a rejected ejection does not bring them back', () => {
    const [a, b, c, d, ghost, h] = rejectedEjection();
    const members = fourMembers(a, b, c, d);
    members[3] = { ...members[3], statements: [a.admit(d, 2)] };
    const [owner, report] = deviceAt(a, a, h, members, [2, 3]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    expect(owner.eligible(members, d)).toMatchObject({ eligible: false, removedByOwnerOrAdmin: true, removedAtVersion: 3 });
    expect(owner.eligible(members, d, 'deliver').eligible).toBe(false);
    // A repair that includes D anyway is refused everywhere.
    repairIncludingD(h, a, b, c, d, ghost);
    const [owner2, report2] = deviceAt(a, a, h, members, [2, 3, 4]);
    expect(stateOf(report2, 4)).toEqual(['rejected', 'r2NotAllowed']);
    expect(owner2.records.chainRole(CIRCLE, d.uid)).toBeUndefined();
    const [first, firstReport] = firstDevice(0x71, h, 4, members);
    expect(stateOf(firstReport, 4)).toEqual(['rejected', 'r2NotAllowed']);
    expect(first.records.chainRole(CIRCLE, d.uid)).toBeUndefined();
  });

  it('an invitation from before a rejected ejection counts neither', () => {
    const [a, b, c, d, ghost, h] = rejectedEjection();
    const members = fourMembers(a, b, c, d);
    members[3] = { ...members[3], statements: [a.invite(d, 2)], serverSaysKeyless: true };
    const [owner] = deviceAt(a, a, h, members, [2, 3]);
    expect(owner.eligible(members, d).eligible).toBe(false);
    expect(owner.eligible(members, d, 'deliver').eligible).toBe(false);
    repairIncludingD(h, a, b, c, d, ghost);
    expect(stateOf(deviceAt(a, a, h, members, [2, 3, 4])[1], 4)).toEqual(['rejected', 'r2NotAllowed']);
    // An invitation made at the ejection's version lets D in; the repair's inclusion is then D's later word.
    members[3] = { ...members[3], statements: [a.invite(d, 3)] };
    const [owner3, report3] = deviceAt(a, a, h, members, [2, 3, 4]);
    expect(stateOf(report3, 4)).toEqual(['accepted', 'none']);
    expect(owner3.records.chainRole(CIRCLE, d.uid)).toBe('member');
    expect(owner3.eligible(members, d).removedAtVersion).toBeUndefined();
  });

  it('removedAtVersion is the version eligibility is judged against', () => {
    const [a, b, c, x, h] = withXEjected();
    const members = listedWithX(a, b, c, x, [a.invite(x, 1)]);
    const [device] = deviceAt(a, a, h, members, [2, 3]);
    expect(device.eligible(members, x).removedAtVersion).toBe(3);
    expect(device.eligible(members, b).removedAtVersion).toBeUndefined();
    // Eligible by an admission after the removal, and the last word stays the removal.
    const admitted = listedWithX(a, b, c, x, [a.admit(x, 3)]);
    expect(device.eligible(admitted, x)).toMatchObject({ eligible: true, basis: 'admission', removedAtVersion: 3 });
    // A removal in a record rejected here: that record's version, before and after a repair that leaves them out.
    installStorage();
    const [ra, rb, rc, rd, ghost, rh] = rejectedEjection();
    const four4 = fourMembers(ra, rb, rc, rd);
    const [owner] = deviceAt(ra, ra, rh, four4, [2, 3]);
    expect(owner.eligible(four4, rd).removedAtVersion).toBe(3);
    rh.rotate('repair', ra, [...rows(rh, [[ra, 'included', 'owner'], [rb, 'included', 'member'], [rc, 'included', 'admin']]), rh.entry(ghost, 'departed', 'member')], 3);
    owner.give(rh, 4);
    expect(stateOf(owner.import(rh, four4), 4)[0]).toBe('accepted');
    expect(owner.eligible(four4, rd).removedAtVersion).toBe(3);
    // Someone the chain never named: none.
    const newcomer = new Acct(0x70);
    const withN = [...four4, newcomer.member({ statements: [ra.invite(newcomer, 4)] })];
    expect(owner.eligible(withN, newcomer).removedAtVersion).toBeUndefined();
  });

  it('a pre-ejection admission brings nobody back', () => {
    const [a, b, c, d, ghost, h] = rejectedEjection();
    const members = fourMembers(a, b, c, d);
    members[3] = { ...members[3], statements: [a.admit(d, 2)] };
    // Before any repair: not eligible.
    const [owner] = deviceAt(a, a, h, members, [2, 3]);
    expect(owner.eligible(members, d).eligible).toBe(false);
    // The owner's repair including D on it: refused.
    repairIncludingD(h, a, b, c, d, ghost);
    expect(stateOf(deviceAt(a, a, h, members, [2, 3, 4])[1], 4)[0]).toBe('rejected');
  });

  it('a first device judges a re-inclusion at the refused record\'s version', () => {
    const [a, b, c, x, h] = withXEjected();
    // v4: admin C ejects B and includes the ejected X (refused everywhere); v5: the
    // owner's repair includes B again. B's admission is at v3: after B's last
    // accepted word, but before C's ejection.
    h.rotate('rotation', c, all4(h, a, b, c, x, { b: ['removed', 'member'] }));
    h.rotate('repair', a, all4(h, a, b, c, x, { d: ['removed', 'member'] }), 4);
    const members = listedWithX(a, b, c, x, [a.invite(x, 1)]);
    members[1] = { ...members[1], statements: [a.admit(b, 3)] };
    const [judging, report] = deviceAt(a, a, h, members, [2, 3, 4, 5]);
    expect(stateOf(report, 5)).toEqual(['rejected', 'r2NotAllowed']);
    const [first, firstReport] = firstDevice(0x71, h, 5, members);
    expect(stateOf(firstReport, 5)).toEqual(['rejected', 'r2NotAllowed']);
    for (const device of [judging, first]) {
      expect(device.eligible(members, b)).toMatchObject({ eligible: false, removedAtVersion: 4 });
    }
    // An admission at v4 lets B in, on both.
    members[1] = { ...members[1], statements: [a.admit(b, 4)] };
    expect(stateOf(deviceAt(a, a, h, members, [2, 3, 4, 5])[1], 5)[0]).toBe('accepted');
    expect(stateOf(firstDevice(0x72, h, 5, members)[1], 5)[0]).toBe('accepted');
  });

  it('a head from a member a rejected record removed is ignored', () => {
    const [a, b, c, d, , h] = rejectedEjection();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h, members, [2, 3]);
    // D, ejected by C's (rejected) v3, publishes a head that contradicts v2.
    const dHead = d.signHead(CIRCLE, 2, new Uint8Array(32).fill(0x2d));
    expect(device.import(h, members, true, { heads: [{ userId: d.uid, ...dHead }] }).forked, "D's word no longer counts here").toBe(false);
    // B's same head would be a fork.
    const bHead = b.signHead(CIRCLE, 2, new Uint8Array(32).fill(0x2d));
    expect(device.import(h, members, true, { heads: [{ userId: b.uid, ...bHead }] }).forked).toBe(true);
  });

  it('a first device reports each version once', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    // v3: plain member B "removes" D (refused everywhere).
    h.rotate('rotation', b, all4(h, a, b, c, d, { d: ['removed', 'member'] }));
    const [, report] = firstDevice(0x71, h, 3, members);
    const count = (r: RefreshRecordsReport, v: number) => r.versions.filter((row) => row.version === v).length;
    expect(count(report, 3)).toBe(1);
    expect(stateOf(report, 3)).toEqual(['rejected', 'removal']);
    expect(count(report, 2)).toBe(1);
    // A repair after it: v3 once, v4 once.
    h.rotate('repair', c, all4(h, a, b, c, d), 3);
    const [, report2] = firstDevice(0x72, h, 4, members);
    expect([count(report2, 3), count(report2, 4)]).toEqual([1, 1]);
    expect(stateOf(report2, 4)[0]).toBe('accepted');
  });
});

describe('the import\'s own edges', () => {
  it('a reference version is accepted once its key arrives, after a reload too, and only a key its tag vouches for', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.rotate('rotation', a, all4(h, a, b, c, d));
    // Keys 1 and 2 only: v3 is the reference above v2, and holds every seal.
    const [device, report] = deviceAt(a, a, h, members, [2]);
    expect(stateOf(report, 3)).toEqual(['reference', 'none']);
    expect(device.sealing()).toBeNull();
    device.reload();
    device.import(h, members);
    // A wrong key for v3: not accepted, nothing sealed under it.
    device.keys.addVerified(CIRCLE, 3, new Uint8Array(32).fill(0x33));
    device.records.acceptReferenceWithKey(CIRCLE, 3);
    expect(device.sealing()).toBeNull();
    // The right one: v3 accepted, and kept so.
    device.keys.drop(CIRCLE, 3);
    device.give(h, 3);
    device.records.acceptReferenceWithKey(CIRCLE, 3);
    expect(device.sealing()).toBe(3);
    device.reload();
    expect(device.sealing()).toBe(3);
    // Only while its key is held.
    device.keys.drop(CIRCLE, 3);
    expect(device.sealing()).toBeNull();
  });

  it('a copy at or below the head that fails its record is dropped once the records are held again', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const [device] = deviceAt(a, a, h, members, [2, 3]);
    expect(device.sealing()).toBe(3);
    // A new page load: the keys come again from the server, v3's wrong.
    device.reload();
    device.keys.drop(CIRCLE, 3);
    device.keys.addVerified(CIRCLE, 3, new Uint8Array(32).fill(0x34));
    const report = device.import(h, members);
    expect(report.askForFreshCopy).toBe(true);
    expect(device.keys.versions()).toEqual([1, 2]);
    // The version it sealed under is gone: nothing is sealed under v3 until it is accepted again.
    device.keys.addVerified(CIRCLE, 3, new Uint8Array(32).fill(0x35));
    expect(device.sealing()).toBeNull();
    device.keys.drop(CIRCLE, 3);
    device.give(h, 3);
    device.records.acceptReferenceWithKey(CIRCLE, 3);
    expect(device.sealing()).toBe(3);
  });

  it('a head latches a circle whose records aren\'t served; one for another circle, or with another chain, vouches for nothing', () => {
    const [a, b, c, d, h] = four();
    const bare = fourMembers(a, b, c, d).map((m) => ({ ...m, statements: [], confirmed: m.userId === a.uid }));
    const device = new Device(a);
    device.give(h, 2);
    const onlyHead = device.records.importRecords(CIRCLE, [], [], bare, true, a.signHead(CIRCLE, 2, h.chain(2)), [], NOW);
    expect(onlyHead.forked).toBe(false);
    expect(device.records.circleHasRefreshRecords(CIRCLE), 'latched by its own head').toBe(true);
    expect(device.sealing()).toBeNull();
    // A head for another circle is not this circle's: nobody is vouched for.
    const other = new Device(a);
    other.give(h, 2);
    const elsewhere = other.import(h, bare, true, { ownHead: a.signHead('d0d0d0d0-2222-4333-8444-555555555555', 2, h.chain(2)) });
    expect(elsewhere.headConfirmedMembers).toEqual([]);
    // A listed member whose keys the record doesn't commit to is not vouched for.
    const third = new Device(a);
    third.give(h, 2);
    const reset = bare.map((m) => (m.userId === b.uid ? b.reset(0xb9, 0xba).member({ confirmed: false }) : m));
    const report = third.import(h, reset, true, { ownHead: a.signHead(CIRCLE, 2, h.chain(2)) });
    expect([...report.headConfirmedMembers].sort()).toEqual([a.uid, c.uid, d.uid].sort());
    // The own head at a version that isn't served yet: the chain waits for it.
    const fourth = new Device(a);
    fourth.give(h, 2);
    const early = fourth.import(h, bare, true, { ownHead: a.signHead(CIRCLE, 3, new Uint8Array(32).fill(7)) });
    expect(stateOf(early, 3)).toEqual(['waiting', 'recordMissing']);
    expect(fourth.sealing()).toBeNull();
  });

  it('with no head yet: two records for one version fork, and a chain must start with its first record', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const other = History.genesis(a);
    other.rotate('rotation', c, all4(other, a, b, c, d));
    const device = new Device(d);
    device.give(h, 2);
    expect(device.import(h, members, true, { records: [...h.signed(), ...other.signed()] }).forked).toBe(true);
    const fresh = new Device(d);
    fresh.give(h, 2);
    const report = fresh.import(h, members, true, { records: h.signed().slice(1) });
    expect(stateOf(report, 2)).toEqual(['waiting', 'recordMissing']);
    expect(fresh.sealing()).toBeNull();
    // No anchor was taken from it: links wait for the records.
    expect(fresh.records.linkRule(CIRCLE, 2, 1).rule).toBe('refuse');
  });

  it('a lone first record is judged by whom it includes too, not taken on first sight', () => {
    const a = new Acct(0xa1);
    const stranger = new Acct(0x5e);
    // A transition that includes someone this browser doesn't confirm.
    const h = History.transition(a, 5, [[a, 'included', 'owner'], [stranger, 'included', 'member']]);
    const device = legacyDevice(a, 4);
    device.give(h, 5);
    expect(stateOf(device.import(h, [a.member({ listedRole: 'owner' })], false), 5)).toEqual(['waiting', 'r2UnmatchedEntry']);
    expect(device.sealing()).toBeNull();
  });

  it('an unknown signer waits while the list is incomplete', () => {
    const [a, b, c, d, h] = four();
    const stranger = new Acct(0x5e);
    h.rotate('rotation', stranger, [...all4(h, a, b, c, d), h.entry(stranger, 'included', 'member')]);
    const members = fourMembers(a, b, c, d);
    const device = new Device(a);
    device.give(h, 1);
    const genesisOnly = History.genesis(a);
    genesisOnly.links = [];
    device.import(genesisOnly, members);
    device.give(h, 2);
    device.give(h, 3);
    expect(stateOf(device.import(h, members, false), 3)).toEqual(['waiting', 'signerUnknown']);
  });

  it('a gap above the head waits; it is no fork', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.rotate('rotation', a, all4(h, a, b, c, d));
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const [device] = deviceAt(a, a, h, members, [2]);
    installStorage();
    const [gapped] = deviceAt(a, a, History.genesis(a), members, []);
    gapped.give(h, 2);
    gapped.give(h, 4);
    const report = gapped.import(h, members, true, { records: h.signed().filter((_, i) => i !== 2) });
    expect(stateOf(report, 4)).toEqual(['waiting', 'recordMissing']);
    expect(report.forked).toBe(false);
    expect(device.sealing(), 'v4, the reference above v2, holds every seal (F-REF-HEAD)').toBeNull();
  });

  it('a record for another circle is refused as structure, never a second record for its version', () => {
    const [a, b, c, d, h] = four();
    const device = new Device(a);
    device.give(h, 2);
    const [w, sig] = h.records.get(2)!;
    const elsewhere = wireBytes(w);
    elsewhere[5] ^= 0xff;
    const report = device.import(h, fourMembers(a, b, c, d), true, { records: [...h.signed(), { wire: elsewhere, signature: sig }] });
    expect(report.forked).toBe(false);
    expect(report.versions.filter((r) => r.version === 2).map((r) => [r.state, r.problem])).toEqual([['rejected', 'structure'], ['accepted', 'none']]);
  });

  it('heads: an ejected member\'s is ignored; one for another circle or another account is no evidence', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.rotate('rotation', a, all4(h, a, b, c, d, { d: ['removed', 'member'] }));
    const [device] = deviceAt(a, a, h, members, [2, 3]);
    const contradicting = new Uint8Array(32).fill(0x2d);
    // D, ejected at v3 (accepted), contradicts v2: ignored.
    expect(device.import(h, members, true, { heads: [{ userId: d.uid, ...d.signHead(CIRCLE, 2, contradicting) }] }).forked).toBe(false);
    // B's head for another circle, or naming another account, is no evidence here.
    const otherCircle = b.signHead('d0d0d0d0-2222-4333-8444-555555555555', 2, contradicting);
    expect(device.import(h, members, true, { heads: [{ userId: b.uid, ...otherCircle }] }).forked).toBe(false);
    const asC = encodeHead({ format: 1, circleId: uuidToBytes(CIRCLE), userId: uuidToBytes(c.uid), version: 2, chain: contradicting });
    const signedAsC = { head: asC, signature: sodium.crypto_sign_detached(headDigest(asC), b.sk) };
    expect(device.import(h, members, true, { heads: [{ userId: b.uid, ...signedAsC }] }).forked).toBe(false);
    // B's own head, for this circle: a fork.
    expect(device.import(h, members, true, { heads: [{ userId: b.uid, ...b.signHead(CIRCLE, 2, contradicting) }] }).forked).toBe(true);
  });
});

describe('the import\'s own edges, 2', () => {
  it('a served record below the head that isn\'t this browser\'s is a fork, even with the head withheld', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const [device] = deviceAt(a, a, h, members, [2, 3]);
    device.reload();
    // Another v2 (by the admin), and v3 withheld.
    const other = History.genesis(a);
    other.rotate('rotation', c, all4(other, a, b, c, d));
    expect(device.import(h, members, true, { records: other.signed() }).forked).toBe(true);
    expect(device.sealing()).toBeNull();
  });

  it('a first device holding an anchor copy its first record refutes waits and keeps it: only a judged record drops a key', () => {
    const [a, b, c, d, h] = four();
    const device = new Device(d);
    const wrong = new Uint8Array(32).fill(0x11);
    device.keys.addVerified(CIRCLE, 1, wrong);
    device.give(h, 2);
    const report = device.import(h, fourMembers(a, b, c, d));
    expect(stateOf(report, 2)).toEqual(['waiting', 'anchorMismatch']);
    expect(report.askForFreshCopy, 'never a fresh copy of the anchor key on the tag\'s word').toBe(false);
    expect(hex(device.keys.held(CIRCLE).find(([v]) => v === 1)![1]), 'kept: no record was judged').toBe(hex(wrong));
    expect(device.sealing()).toBeNull();
  });

  it('of two records for a version, one whose signature fails is never dropped: the version waits, forked, with no winner', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    // The real record (an eject of D by the owner) spoiled, beside an insider's fake that keeps D.
    const real = h.clone();
    real.rotate('rotation', a, all4(real, a, b, c, d, { d: ['removed', 'member'] }));
    const fake = h.clone();
    fake.rotate('rotation', c, all4(fake, a, b, c, d));
    const [rw, rs] = real.records.get(3)!;
    const [device] = deviceAt(a, a, h, members, [2]);
    device.give(fake, 3);
    const report = device.import(fake, members, true, {
      records: [...fake.signed(), { wire: wireBytes(rw), signature: rs.map((x, i) => (i === 3 ? x ^ 1 : x)) }],
    });
    expect(report.forked, 'the fake never stands').toBe(true);
    expect(report.versions.filter((r) => r.version === 3).map((r) => [r.state, r.problem])).toEqual([['waiting', 'fork']]);
    expect(device.sealing()).toBeNull();
    // A signer not found beside another record: the same, even when it removes the other's signer (C).
    const stranger = new Acct(0x5e);
    const odd = h.clone();
    odd.rotate('rotation', stranger, [...all4(odd, a, b, c, d, { c: ['removed', 'admin'] }), odd.entry(stranger, 'included', 'member')]);
    const [ow, os] = odd.records.get(3)!;
    const [other] = deviceAt(a, a, h, members, [2]);
    other.give(fake, 3);
    const report2 = other.import(fake, members, true, { records: [...fake.signed(), { wire: wireBytes(ow), signature: os }] });
    expect(report2.forked).toBe(true);
    // Two that can both be checked still settle as before: a structure refusal can't stand.
    const broken = h.clone();
    broken.rotate('rotation', a, rows(broken, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin']]));
    const [bw, bs] = broken.records.get(3)!;
    const [third] = deviceAt(a, a, h, members, [2]);
    third.give(fake, 3);
    const report3 = third.import(fake, members, true, { records: [...fake.signed(), { wire: wireBytes(bw), signature: bs }] });
    expect(report3.forked).toBe(false);
    expect(report3.versions.filter((r) => r.version === 3).map((r) => [r.state, r.problem])).toEqual([['rejected', 'structure'], ['accepted', 'none']]);
  });

  it('the walk keeps only the keys a record or the anchor vouched for', () => {
    const [a, b, c, d, h] = four();
    for (let i = 0; i < 4; i++) h.rotate('rotation', a, all4(h, a, b, c, d));
    // Key 6 held; only v1..v3's records served: keys 5 and 4 are walked through, never kept.
    const device = new Device(d);
    device.give(h, 6);
    const upToThree = h.clone();
    for (const v of [4, 5, 6]) upToThree.records.delete(v);
    expect(stateOf(device.import(upToThree, fourMembers(a, b, c, d)), 3)[0], 'key 3, walked and checked, is held').toBe('accepted');
    expect(device.keys.versions()).toEqual([1, 2, 3, 6]);
  });
});

/**
 * A web vector file's chain, imported by a first browser holding `heldKey`
 * (the web's member keys, confirmed and listed; A listed as owner), as the
 * SDK imports it.
 */
function importWebChain(
  file: string,
  versions: number[],
  heldKey: number,
  links: Array<[number, number]>,
  opts: { engine?: RefreshRecords; keys?: MemKeys; statements?: (v: Record<string, string>) => Partial<Record<'A' | 'B' | 'C', HeldStatement[]>> } = {},
) {
  const text = readFileSync(resolve(__dirname, '__vectors__', file), 'utf8');
  const v: Record<string, string> = {};
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    v[line.slice(0, i)] = line.slice(i + 1);
  }
  const member = (n: string, role?: ChainRole): Member => ({
    userId: v[`${n}_user_id`],
    uid: uuidToBytes(v[`${n}_user_id`]),
    sharing: unhex(v[`${n}_sharing_pk`]),
    signing: unhex(v[`${n}_signing_pk`]),
    confirmed: true,
    listed: true,
    listedRole: role,
    statements: [],
    personConfirmedKeys: false,
    serverSaysKeyless: false,
  });
  const statements = opts.statements?.(v) ?? {};
  const members = (['A', 'B', 'C'] as const).map((n) => ({ ...member(n, n === 'A' ? 'owner' : undefined), statements: statements[n] ?? [] }));
  const records = versions.map((r) => ({ wire: unhex(v[`r${r}_record_wire`]), signature: unhex(v[`r${r}_signature`]) }));
  const chainLinks = links.map(([from, to]) => ({
    from_version: from,
    to_version: to,
    encrypted_key: v[`link_${from}_${to}_encrypted_key`],
    nonce: v[`link_${from}_${to}_nonce`],
  }));
  const keys = opts.keys ?? new MemKeys();
  keys.addVerified(v.circle_id, heldKey, unhex(v[`key_v${heldKey}`]));
  const engine = opts.engine ?? new RefreshRecords(members[0].userId, keys, () => members[0].signing);
  const report = engine.importRecords(v.circle_id, records, chainLinks, members, true, null, [], NOW);
  const role = (n: string) => engine.chainRole(v.circle_id, v[`${n}_user_id`]);
  return { report, role, engine, keys, v };
}

/** A statement signed by the vector file's account `n` (its signing seed is in the file). */
function vectorStatement(v: Record<string, string>, n: string, kind: 1 | 3, subject: string, atVersion: number): HeldStatement {
  const pair = sodium.crypto_sign_seed_keypair(unhex(v[`${n}_signing_seed`]));
  const fields: MembershipStatement = {
    kind,
    circleId: v.circle_id,
    statementId: crypto.randomUUID(),
    signerUserId: v[`${n}_user_id`],
    issuedAt: NOW - 3600,
    expiresAt: kind === 3 ? 0 : NOW - 3600 + INVITATION_LIFETIME_SECS,
    atVersion,
    subjectUserId: v[`${subject}_user_id`],
    subjectSharingKeyHex: v[`${subject}_sharing_pk`],
    subjectSigningKeyHex: v[`${subject}_signing_pk`],
  };
  const bytes = encodeStatement(fields);
  return { fields, bytes, signature: sodium.crypto_sign_detached(membershipStatementDigest(bytes), pair.privateKey), signer: fields.signerUserId, subject: fields.subjectUserId };
}

describe('the web\'s vector chains, imported (POSITIVE: every importer takes them, as the SDK does)', () => {
  it('the genesis chain: a first device takes it to v3; roles A owner, B admin, C removed', () => {
    const { report, role, keys, v } = importWebChain('refresh_record_v1_web.txt', [1, 2, 3], 3, [[2, 1], [3, 2]]);
    expect(report.versions.filter((r) => r.state !== 'accepted')).toEqual([]);
    expect(stateOf(report, 3)).toEqual(['accepted', 'none']);
    expect([role('A'), role('B'), role('C')]).toEqual(['owner', 'admin', undefined]);
    expect(keys.versions(v.circle_id), 'the walk kept 2 and 1, each checked').toEqual([1, 2, 3]);
  });

  it('the genesis chain: a device judging record by record, with the owner\'s admissions, takes every record', () => {
    // It took r1 alone first, holding key 1.
    const first = importWebChain('refresh_record_v1_web.txt', [1], 1, []);
    expect(stateOf(first.report, 1)).toEqual(['accepted', 'none']);
    // Admissions (no expiry): the files' times are later than this test's clock.
    const invited = (v: Record<string, string>) => ({ B: [vectorStatement(v, 'A', 3, 'B', 1)], C: [vectorStatement(v, 'A', 3, 'C', 1)] });
    first.keys.addVerified(first.v.circle_id, 2, unhex(first.v.key_v2));
    const { report, role } = importWebChain('refresh_record_v1_web.txt', [1, 2, 3], 3, [[2, 1], [3, 2]], { engine: first.engine, keys: first.keys, statements: invited });
    expect(stateOf(report, 2)).toEqual(['accepted', 'none']);
    expect(stateOf(report, 3)).toEqual(['accepted', 'none']);
    expect([role('A'), role('B'), role('C')]).toEqual(['owner', 'admin', undefined]);
  });

  it('the transition chain: a first device takes it (v3 its reference, v4 accepted); roles A owner, B admin, C member', () => {
    const { report, role, keys, v } = importWebChain('refresh_record_v1_web_transition.txt', [3, 4], 4, [[2, 1], [3, 2], [4, 2]]);
    expect(report.versions.filter((r) => r.state === 'rejected' || r.state === 'waiting')).toEqual([]);
    expect(stateOf(report, 4)).toEqual(['accepted', 'none']);
    expect([role('A'), role('B'), role('C')]).toEqual(['owner', 'admin', 'member']);
    expect(keys.versions(v.circle_id), 'the named 4 -> 2 step onto the anchor, checked by its tag').toEqual([2, 4]);
  });

  it('the transition chain: a member who held the circle before takes r3, then r4, which includes only whom this browser allows', () => {
    const first = importWebChain('refresh_record_v1_web_transition.txt', [3], 3, [[2, 1], [3, 2]]);
    expect(stateOf(first.report, 3)).toEqual(['accepted', 'none']);
    first.keys.addVerified(first.v.circle_id, 4, unhex(first.v.key_v4));
    // C, pending at r3 only, is included by r4 on the owner's admission (only an accepted inclusion
    // counts by itself).
    const admitted = (v: Record<string, string>) => ({ C: [vectorStatement(v, 'A', 3, 'C', 3)] });
    const { report, role } = importWebChain('refresh_record_v1_web_transition.txt', [3, 4], 4, [[2, 1], [3, 2], [4, 2]], { engine: first.engine, keys: first.keys, statements: admitted });
    expect(stateOf(report, 4)).toEqual(['accepted', 'none']);
    expect([role('A'), role('B'), role('C')]).toEqual(['owner', 'admin', 'member']);
  });
});

describe('the web\'s first vector chains, kept as NEGATIVE fixtures: refused where the chain rules say, as the SDK refuses them', () => {
  it('the genesis chain: r2 carries C as pending, whom no record named; r3, by B, changes a role without the right', () => {
    const { report, role } = importWebChain('refresh_record_v1_web_negative.txt', [1, 2, 3], 3, [[2, 1], [3, 2]]);
    expect(stateOf(report, 1)[0]).toBe('accepted');
    expect(stateOf(report, 2)).toEqual(['rejected', 'structure']);
    expect(stateOf(report, 3)).toEqual(['rejected', 'role']);
    expect(report.versions.filter((r) => r.version === 2).length).toBe(1);
    expect([role('A'), role('B'), role('C')]).toEqual(['owner', undefined, undefined]);
  });

  it('the transition chain: r4, by A, links down to 2, below A\'s own floor 3', () => {
    const { report, role } = importWebChain('refresh_record_v1_web_transition_negative.txt', [3, 4], 4, [[2, 1], [3, 2], [4, 2]]);
    expect(stateOf(report, 3)).toEqual(['reference', 'none']);
    expect(stateOf(report, 4)).toEqual(['rejected', 'floor']);
    expect([role('A'), role('B'), role('C')]).toEqual(['owner', 'admin', 'member']);
  });
});

describe('a listed member with no published keys, in the import', () => {
  const noKeys = (m: Member, confirmed = false) => {
    const { sharing: _s, signing: _g, ...rest } = m;
    void _s;
    void _g;
    return { ...rest, confirmed };
  };

  it('is never eligible, whatever statements come with them; a confirmed one with no keys is refused as a bug', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h, members, [2]);
    const listed = [...members.slice(0, 3), noKeys(d.member({ statements: [a.admit(d, 2)] }))];
    const answer = device.records.refreshEligibility(CIRCLE, listed, 'include', NOW);
    if (!answer.ok) throw new Error('no eligibility');
    expect([answer.members[3].eligible, answer.members[3].basis]).toEqual([false, undefined]);
    // All-zero keys passed as confirmed: read as none, never confirmed.
    const zeros = [...members.slice(0, 3), { ...d.member({ statements: [a.admit(d, 2)] }), sharing: new Uint8Array(32), signing: new Uint8Array(32) }];
    expect(device.eligible(zeros, d, 'deliver').eligible).toBe(false);
    expect(() => device.records.refreshEligibility(CIRCLE, [...members.slice(0, 3), noKeys(d.member(), true)], 'include', NOW)).toThrow(RangeError);
    expect(() => device.import(h, [...members.slice(0, 3), noKeys(d.member(), true)])).toThrow(RangeError);
  });

  it('the account\'s own head never vouches for a member with no keys', () => {
    // A record that includes X with a commitment over no keys (no real browser writes
    // one).
    const [a, b, x] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xe1)];
    const h = History.genesis(a);
    const xCode = h.code(x);
    const zero = { code: xCode, state: 'included' as const, role: 'member' as const, commitment: keyCommitment(h.secret, xCode, new Uint8Array(32), new Uint8Array(32)) };
    h.rotate('rotation', a, [h.entry(a, 'included', 'owner'), h.entry(b, 'included', 'member'), zero]);
    const members = [a.member({ listedRole: 'owner' }), b.member({ confirmed: false }), noKeys(x.member())];
    const device = new Device(a);
    device.give(h, 2);
    const report = device.import(h, members, true, { ownHead: a.signHead(CIRCLE, 2, h.chain(2)) });
    expect(stateOf(report, 2)[0]).toBe('accepted');
    expect(report.headConfirmedMembers).toContain(b.uid);
    expect(report.headConfirmedMembers, 'X, with no keys, never is').not.toContain(x.uid);
  });
});

// Two pages of one account, one of which saw a fork the other did not.

describe('a fork seen by one page survives the other page having written first', () => {
  it('A sees a fork while B has already kept another change: A must not come out unforked', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const tabA = new Device(a);
    const tabB = new Device(a);
    Object.defineProperty(tabB, 'storage', { value: tabA.storage });
    for (const tab of [tabA, tabB]) {
      tab.give(h, 1);
      tab.give(h, 2);
    }
    // Both pages take the chain up to v2 (A first, B reads what A kept).
    expect(stateOf(tabA.import(h, members), 2)[0]).toBe('accepted');
    tabB.import(h, members);
    // Two different v3s: `one` by A, `two` by C.
    const one = h.clone();
    one.rotate('rotation', a, all4(one, a, b, c, d));
    const two = h.clone();
    two.rotate('rotation', c, all4(two, a, b, c, d));
    // B is served only `one`, takes v3 and keeps it first.
    tabB.give(one, 3);
    const rb = tabB.import(one, members);
    expect(rb.forked).toBe(false);
    // A, still at v2 in memory, is served both v3s: it sees the fork, but B wrote since A last read.
    tabA.give(one, 3);
    const ra = tabA.import(one, members, true, { records: [...one.signed(), ...two.signed()] });
    // The fork A saw must not be lost to B's kept state: A reports forked, seals nothing, and the kept state is forked.
    expect(ra.forked, 'A saw two v3s').toBe(true);
    expect(ra.sealingVersion, 'nothing sealed while forked').toBeNull();
    expect(tabA.kept()?.forked, 'the kept state carries the fork for every page').toBe(true);
  });
});

describe('controls for the fork seen by one page', () => {
  it('control: A alone, served both v3s, is forked', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const tabA = new Device(a);
    tabA.give(h, 1);
    tabA.give(h, 2);
    expect(stateOf(tabA.import(h, members), 2)[0]).toBe('accepted');
    const one = h.clone();
    one.rotate('rotation', a, all4(one, a, b, c, d));
    const two = h.clone();
    two.rotate('rotation', c, all4(two, a, b, c, d));
    tabA.give(one, 3);
    const ra = tabA.import(one, members, true, { records: [...one.signed(), ...two.signed()] });
    expect(ra.forked).toBe(true);
    expect(ra.sealingVersion).toBeNull();
    // And A, after the adoption in the other test, re-detects it at its next import (from 0):
  });
  it('after the lost fork, A\'s NEXT import (from 0) sees it again', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const tabA = new Device(a);
    const tabB = new Device(a);
    Object.defineProperty(tabB, 'storage', { value: tabA.storage });
    for (const tab of [tabA, tabB]) { tab.give(h, 1); tab.give(h, 2); }
    tabA.import(h, members);
    tabB.import(h, members);
    const one = h.clone();
    one.rotate('rotation', a, all4(one, a, b, c, d));
    const two = h.clone();
    two.rotate('rotation', c, all4(two, a, b, c, d));
    tabB.give(one, 3);
    tabB.import(one, members);
    tabA.give(one, 3);
    const first = tabA.import(one, members, true, { records: [...one.signed(), ...two.signed()] });
    const again = tabA.import(one, members, true, { records: [...one.signed(), ...two.signed()] });
    expect([first.forked, first.sealingVersion, again.forked, again.sealingVersion]).toEqual([true, null, true, null]);
  });
});

describe('this account\'s own head, beside a head this browser took', () => {
  it('verifying under the current key with another chain at a version held here: a fork; the same chain, or an old key\'s: nothing', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const [device] = deviceAt(a, a, h, members, [2, 3]);
    expect(device.import(h, members, true, { ownHead: a.signHead(CIRCLE, 3, h.chain(3)) }).forked).toBe(false);
    expect(device.import(h, members, true, { ownHead: a.signHead(CIRCLE, 2, new Uint8Array(32).fill(0x2d), new Acct(0x01).sk) }).forked, "an old key's head is no evidence").toBe(false);
    const report = device.import(h, members, true, { ownHead: a.signHead(CIRCLE, 2, new Uint8Array(32).fill(0x2d)) });
    expect(report.forked).toBe(true);
    expect(report.sealingVersion).toBeNull();
    expect(device.kept()?.forked).toBe(true);
  });
});

describe('the account head this browser publishes after an import', () => {
  /** A's browser at four()'s v3, holding keys 1..3, imported with `ownHead` served. */
  function atV3(ownHead?: SignedHead) {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const [device] = deviceAt(a, a, h, members, [2, 3]);
    const report = device.import(h, members, true, ownHead ? { ownHead } : {});
    return { a, b, h, members, device, report };
  }
  /** A head as this browser publishes it: format 2, the wire of the copy taken at its version. */
  const headOf = (a: Acct, version: number, wire: Uint8Array) => encodeHead({ format: 2, circleId: uuidToBytes(CIRCLE), userId: uuidToBytes(a.uid), version, chain: wire });

  it('none served: its head, v3 with v3\'s wire in format 2, for this circle and account (a withheld head stops nothing)', () => {
    const { a, h, device } = atV3();
    expect(hex(device.records.ownHeadToPublish(CIRCLE, null)!)).toBe(hex(headOf(a, 3, h.wire(3))));
  });

  it('one served that verifies under the current key at v3: nothing; an older one: v3; a newer one (another page ahead): nothing', () => {
    const { a, h, device } = atV3();
    expect(device.records.ownHeadToPublish(CIRCLE, a.signHead(CIRCLE, 3, h.chain(3)))).toBeNull();
    expect(hex(device.records.ownHeadToPublish(CIRCLE, a.signHead(CIRCLE, 2, h.chain(2)))!)).toBe(hex(headOf(a, 3, h.wire(3))));
    expect(device.records.ownHeadToPublish(CIRCLE, a.signHead(CIRCLE, 4, new Uint8Array(32).fill(4)))).toBeNull();
  });

  it('after a password reset: the same head under the old key doesn\'t verify under the current one, so it goes again at the same version', () => {
    const { a, h, device } = atV3();
    const underOldKey = a.signHead(CIRCLE, 3, h.chain(3), new Acct(0x01).sk);
    expect(hex(device.records.ownHeadToPublish(CIRCLE, underOldKey)!)).toBe(hex(headOf(a, 3, h.wire(3))));
  });

  it('one served for another circle, or naming another account, counts as none', () => {
    const { a, b, h, device } = atV3();
    const elsewhere = a.signHead('e0e0e0e0-2222-4333-8444-555555555555', 3, h.chain(3));
    expect(hex(device.records.ownHeadToPublish(CIRCLE, elsewhere)!)).toBe(hex(headOf(a, 3, h.wire(3))));
    const bytes = encodeHead({ format: 1, circleId: uuidToBytes(CIRCLE), userId: uuidToBytes(b.uid), version: 3, chain: h.chain(3) });
    const anothers = { head: bytes, signature: sodium.crypto_sign_detached(headDigest(bytes), a.sk) };
    expect(hex(device.records.ownHeadToPublish(CIRCLE, anothers)!)).toBe(hex(headOf(a, 3, h.wire(3))));
  });

  it('nothing while forked: an own head under the current key with another chain at v3 forked the circle at the import', () => {
    const [a0] = four();
    const divergent = a0.signHead(CIRCLE, 3, new Uint8Array(32).fill(0x3d));
    const { report, device } = atV3(divergent);
    expect(report.forked).toBe(true);
    expect(device.records.ownHeadToPublish(CIRCLE, divergent)).toBeNull();
    expect(device.records.ownHeadToPublish(CIRCLE, null)).toBeNull();
  });

  it('nothing before this load\'s import, on a circle without records, or while its state can\'t be kept', () => {
    const { device } = atV3();
    device.reload();
    expect(device.records.ownHeadToPublish(CIRCLE, null), 'not imported in this load').toBeNull();
    const legacy = legacyImported(new Acct(0xa1), 2, []);
    expect(legacy.records.ownHeadToPublish(CIRCLE, null), 'no records').toBeNull();
    const { device: unsaved, a, b, h } = atV3();
    unsaved.storage.setItem(`pingolin.circle_refresh_records.${a.uid}`, '[]');
    unsaved.import(h, fourMembers(a, b, new Acct(0xc1), new Acct(0xd1)));
    expect(unsaved.records.ownHeadToPublish(CIRCLE, null), 'the state can\'t be kept').toBeNull();
  });

  it('a head taken as the reference (its key not held here) is published too, as the SDK\'s sign_circle_head takes the chain\'s head', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const [device, report] = deviceAt(a, a, h, members, [2]);
    expect(stateOf(report, 3)).toEqual(['reference', 'none']);
    expect(hex(device.records.ownHeadToPublish(CIRCLE, null)!)).toBe(hex(headOf(a, 3, h.wire(3))));
  });
});

describe('a key is dropped only by a record taken here with its signature verified', () => {
  /** `h`'s record for `version`, served with another key tag and a junk signature: the same body, so the same chain value. */
  /** `members` with `acct`'s row no longer confirmed (they reset their keys, say). */
  const unconfirmed = (members: Member[], acct: Acct): Member[] => members.map((m) => (m.userId === acct.uid ? { ...m, confirmed: false } : m));
  const withJunkTag = (h: History, version: number): SignedRecord => {
    const bytes = new Uint8Array(wireBytes(h.records.get(version)![0]));
    bytes.set(new Uint8Array(32).fill(0x42), bytes.length - 32);
    return { wire: bytes, signature: new Uint8Array(64).fill(0x11) };
  };
  const holds = (device: Device, version: number, key: Uint8Array) => device.keys.held(CIRCLE).some(([v, k]) => v === version && hex(k) === hex(key));

  it('a record made up for a version never drops the held key or refuses the real copy', () => {
    const a = new Acct(0xa1);
    const owner = [a.member({ listedRole: 'owner' })];
    const genesis = History.genesis(a);
    const real = genesis.clone();
    real.rotate('rotation', a, [real.entry(a, 'included', 'owner')]);
    // The server makes up v2: linked to v1, a tag over another key, a junk signature.
    const fake = genesis.clone();
    fake.keys.set(2, new Uint8Array(32).fill(0x99));
    fake.rotate('rotation', a, [fake.entry(a, 'included', 'owner')]);
    fake.records.set(2, [fake.records.get(2)![0], new Uint8Array(64).fill(0x11)]);
    // A browser holding the real v2 key: the record is rejected, and the key stays.
    const [device] = deviceAt(a, a, genesis, owner, []);
    device.give(real, 2);
    const report = device.import(fake, owner);
    // The chain waits at it (never passed over); it drops nothing and asks for nothing.
    expect(stateOf(report, 2)).toEqual(['waiting', 'signature']);
    expect(holds(device, 2, real.keys.get(2)!), 'the held v2 key is kept').toBe(true);
    expect(report.askForFreshCopy).toBe(false);
    // The real record, served next, is accepted with it.
    expect(stateOf(device.import(real, owner), 2)[0]).toBe('accepted');
    expect(device.sealing()).toBe(2);
    // A browser without it: the real copy, arriving after the made-up record, is taken.
    const [other] = deviceAt(a, a, genesis, owner, []);
    expect(stateOf(other.import(fake, owner), 2)).toEqual(['waiting', 'signature']);
    expect(other.records.copyContradictsRecord(CIRCLE, 2, real.keys.get(2)!), 'a made-up record refuses nothing').toBe(false);
    other.give(real, 2);
    expect(stateOf(other.import(real, owner), 2)[0]).toBe('accepted');
    expect(other.sealing()).toBe(2);
  });

  it('a record someone the chain never counted signed drops nothing', () => {
    // X, whom this browser confirms but the chain never counted, signs a v2 with a tag over another key.
    const [a, x] = [new Acct(0xa1), new Acct(0xe1)];
    const members = [a.member({ listedRole: 'owner' }), x.member()];
    const genesis = History.genesis(a);
    const fake = genesis.clone();
    fake.keys.set(2, new Uint8Array(32).fill(0x99));
    fake.rotate('rotation', x, [fake.entry(a, 'included', 'owner'), fake.entry(x, 'included', 'member')]);
    const [device] = deviceAt(a, a, genesis, members, []);
    device.keys.addVerified(CIRCLE, 2, keyOf(2));
    const report = device.import(fake, members);
    expect(stateOf(report, 2)).toEqual(['rejected', 'r2NotAllowed']);
    expect(holds(device, 2, keyOf(2)), 'kept').toBe(true);
    expect(report.askForFreshCopy).toBe(false);
    expect(device.records.copyContradictsRecord(CIRCLE, 2, keyOf(2)), 'signed, but refused here: it vouches for nothing').toBe(false);
  });

  it('a record taken here, served again with another tag, is not displaced by it', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    // v2 taken as the reference: no copy of its key yet.
    const [device, report] = deviceAt(a, a, h, members, []);
    expect(stateOf(report, 2)).toEqual(['reference', 'none']);
    // The server serves v2's body again, with another tag and a junk signature.
    const served = h.signed();
    served[1] = withJunkTag(h, 2);
    const again = device.import(h, members, true, { records: served });
    expect([again.forked, again.askForFreshCopy]).toEqual([false, false]);
    // The real key still opens the record this browser took.
    expect(device.records.copyContradictsRecord(CIRCLE, 2, h.keys.get(2)!)).toBe(false);
    device.give(h, 2);
    device.records.acceptReferenceWithKey(CIRCLE, 2);
    expect(device.sealing()).toBe(2);
  });

  it('a record taken on first sight drops nothing, and opens only with a copy its tag verifies', () => {
    // A first browser takes v1-v2 on first sight; v2's signer is nobody it can
    // match, and its tag is over another key than the one held.
    const [a, x] = [new Acct(0xa1), new Acct(0xe1)];
    const owner = [a.member({ listedRole: 'owner' })];
    const h = History.genesis(a);
    h.keys.set(2, new Uint8Array(32).fill(0x99));
    h.rotate('rotation', x, [h.entry(a, 'included', 'owner'), h.entry(x, 'included', 'member')]);
    const device = new Device(a);
    device.give(h, 1);
    device.keys.addVerified(CIRCLE, 2, keyOf(2));
    const report = device.import(h, owner);
    expect(report.versions.every((r) => r.state !== 'rejected'), JSON.stringify(report.versions)).toBe(true);
    expect(stateOf(report, 2), 'the reference: no copy held here opens it').toEqual(['reference', 'none']);
    expect(holds(device, 2, keyOf(2)), 'kept').toBe(true);
    expect(device.sealing(), 'a copy that fails v2\'s tag opens nothing, and v2, the reference above v1, holds every seal (F-REF-HEAD)').toBeNull();
  });

  it('after a reload, a record taken unverified vouches once its signature verifies (S is derived in the same import)', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    // A first device takes v1-v2 on first sight: A, who signed both, isn't
    // confirmed here yet, so nothing vouches and no tag is kept (with a tag
    // kept, the reload below would refuse the wrong copy at once).
    const device = new Device(d);
    device.give(h, 1);
    const report = device.import(h, unconfirmed(members, a));
    expect(stateOf(report, 2)).toEqual(['reference', 'none']);
    expect(device.kept()?.history['2'].tag).toBeUndefined();
    // A new page load, A confirmed now: no record held, no S yet; a wrong copy of v2 gets in.
    device.reload();
    device.keys.addVerified(CIRCLE, 2, new Uint8Array(32).fill(0x99));
    // v2's body again with another tag: it vouches for nothing, and drops nothing.
    const served = h.signed();
    served[1] = withJunkTag(h, 2);
    expect(device.import(h, members, true, { records: served }).askForFreshCopy).toBe(false);
    expect(device.keys.versions()).toContain(2);
    // The record itself, its signature verified now: the wrong copy goes, its
    // tag is kept from now on, and the right one opens it.
    const again = device.import(h, members);
    expect(again.askForFreshCopy).toBe(true);
    expect(device.keys.versions()).not.toContain(2);
    expect(device.kept()?.history['2'].tag).toBeDefined();
    device.give(h, 2);
    device.records.acceptReferenceWithKey(CIRCLE, 2);
    expect(device.sealing()).toBe(2);
    // The first import of a load serves the record itself: S comes in that
    // import, the run is verified then, and a copy that fails its tag is
    // dropped at once.
    device.reload();
    device.keys.drop(CIRCLE, 2);
    device.keys.addVerified(CIRCLE, 2, new Uint8Array(32).fill(0x98));
    const first = device.import(h, members);
    expect(first.askForFreshCopy).toBe(true);
    expect(device.keys.versions()).not.toContain(2);
  });

  it('a key arriving for the reference is taken only when the record held for it vouches', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device, report] = deviceAt(a, a, h, members, []);
    expect(stateOf(report, 2)).toEqual(['reference', 'none']);
    // A new page load, served v2's body with a tag over a key of the server's choosing and a junk signature.
    device.reload();
    const chosen = new Uint8Array(32).fill(0x66);
    const [wire] = h.records.get(2)!;
    const served = h.signed();
    served[1] = { wire: new Uint8Array([...wire.bodyBytes, ...keyTag(chosen, recordDigest(wire.bodyBytes))]), signature: new Uint8Array(64).fill(0x11) };
    device.import(h, members, true, { records: served });
    // A wrap of that key (from a member confirmed here) arrives: it picks nothing.
    device.keys.addVerified(CIRCLE, 2, chosen);
    device.records.acceptReferenceWithKey(CIRCLE, 2);
    expect(device.sealing(), 'nothing picked; v2, the reference above v1, holds every seal (F-REF-HEAD)').toBeNull();
    // The record itself, verified: the chosen copy goes, and the right one is taken.
    device.import(h, members);
    expect(device.keys.versions()).not.toContain(2);
    device.give(h, 2);
    device.records.acceptReferenceWithKey(CIRCLE, 2);
    expect(device.sealing()).toBe(2);
  });
});

describe('the kept tag: what vouched for a version\'s key here still does after a reload', () => {
  const unconfirmed = (members: Member[], acct: Acct): Member[] => members.map((m) => (m.userId === acct.uid ? { ...m, confirmed: false } : m));
  /** The same body as `h`'s record at `version`, with a tag made for `key` (and a junk signature when asked). */
  const sameBodyWithTag = (h: History, version: number, key: Uint8Array, signer: Acct, junk: boolean): History => {
    const [wire] = h.records.get(version)!;
    const other = h.clone();
    for (const v of [...other.records.keys()]) if (v >= version) other.records.delete(v);
    other.keys.set(version, key);
    other.push(wire.body.kind, version, wire.body.prevVersion, wire.body.prevChain, wire.body.linkTo, signer, wire.body.entries);
    if (junk) other.records.set(version, [other.records.get(version)![0], new Uint8Array(64).fill(0x11)]);
    expect(hex(other.chain(version)), 'the same body').toBe(hex(h.chain(version)));
    return other;
  };
  /** D's browser holding v2 (by A) as its reference, verified, its tag kept, no copy of v2's key. */
  const keptReference = (h: History, members: Member[], d: Acct): Device => {
    const device = new Device(d);
    device.give(h, 1);
    expect(stateOf(device.import(h, members), 2)).toEqual(['reference', 'none']);
    expect(device.kept()?.history['2'].tag).toBeDefined();
    return device;
  };

  it('after a reload, the signer no longer confirmed and nothing served: a wrong copy is refused, a held one is dropped on the next import, a junk tag vouches for nothing, and the right copy opens the version by the kept tag', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = keptReference(h, members, d);
    device.reload();
    const wrong = new Uint8Array(32).fill(0x99);
    const noA = unconfirmed(members, a);
    expect(device.records.copyContradictsRecord(CIRCLE, 2, wrong), 'refused by the kept tag').toBe(true);
    expect(device.records.copyContradictsRecord(CIRCLE, 2, h.keys.get(2)!)).toBe(false);
    device.keys.addVerified(CIRCLE, 2, wrong);
    const report = device.records.importRecords(CIRCLE, [], [], noA, true, null, [], NOW);
    expect(report.askForFreshCopy).toBe(true);
    expect(device.keys.versions(), 'dropped with nothing served').not.toContain(2);
    // Served again with a junk tag (and a junk signature): it vouches for nothing; the kept tag still decides.
    const served = h.signed();
    const junk = new Uint8Array(wireBytes(h.records.get(2)![0]));
    junk.set(new Uint8Array(32).fill(0x42), junk.length - 32);
    served[1] = { wire: junk, signature: new Uint8Array(64).fill(0x11) };
    device.import(h, noA, true, { records: served });
    expect(device.records.copyContradictsRecord(CIRCLE, 2, h.keys.get(2)!)).toBe(false);
    // The record served again, its signer still unconfirmed: the right copy opens v2 by the kept tag.
    device.import(h, noA);
    device.give(h, 2);
    device.records.acceptReferenceWithKey(CIRCLE, 2);
    expect(device.sealing()).toBe(2);
  });

  it('kept with its step, read back onto it; a kept tag whose digest doesn\'t give its step\'s chain value is dropped, logged', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = keptReference(h, members, d);
    const KEY = `pingolin.circle_refresh_records.${d.uid}`;
    const stored = JSON.parse(device.storage.getItem(KEY)!);
    const [wire] = h.records.get(2)!;
    expect(stored[CIRCLE].history['2']).toMatchObject({ tag: hex(wire.keyTag), digest: hex(wire.digest) });
    device.reload();
    expect(device.records.copyContradictsRecord(CIRCLE, 2, new Uint8Array(32).fill(0x99)), 'bound onto its step').toBe(true);
    stored[CIRCLE].history['2'].digest = hex(new Uint8Array(32).fill(0x55));
    device.storage.setItem(KEY, JSON.stringify(stored));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    device.reload();
    expect(device.records.copyContradictsRecord(CIRCLE, 2, new Uint8Array(32).fill(0x99)), 'nothing vouches now').toBe(false);
    expect(warn.mock.calls.some(([line]) => String(line).includes('matches no step'))).toBe(true);
    warn.mockRestore();
  });

  it('after a reload: a record taken on first sight, served again with a tag made for K\', K\' held: never sealed under', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = new Device(d);
    device.give(h, 1);
    expect(stateOf(device.import(h, unconfirmed(members, a)), 2)).toEqual(['reference', 'none']);
    device.reload();
    const kPrime = new Uint8Array(32).fill(0x77);
    device.keys.addVerified(CIRCLE, 2, kPrime);
    device.import(sameBodyWithTag(h, 2, kPrime, a, true), unconfirmed(members, a));
    device.records.acceptReferenceWithKey(CIRCLE, 2);
    expect(device.sealing(), 'never K\'').not.toBe(2);
  });

  it('no key is dropped while forked: a copy that fails this side\'s kept tag may be the other side\'s key', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(a, a, h, members, [2]);
    expect(device.kept()?.history['2'].tag).toBeDefined();
    const other = new Uint8Array(32).fill(0x31);
    device.keys.drop(CIRCLE, 2);
    device.keys.addVerified(CIRCLE, 2, other);
    // Another record at v2: a fork. The copy stays while the circle waits.
    const branch = h.clone();
    for (const v of [...branch.records.keys()]) if (v >= 2) branch.records.delete(v);
    branch.push('rotation', 2, 1, h.chain(1), 1, c, rows(branch, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin']]));
    expect(device.import(branch, members).forked).toBe(true);
    device.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
    expect(device.keys.versions()).toContain(2);
  });

  it('a step never keeps another branch\'s tag', () => {
    const [a, b, c, d, h] = four();
    const [wire] = h.records.get(2)!;
    const chain = new CircleChain();
    chain.noteStep(wire, h.chain(2), true);
    expect(chain.history.get(2)?.kept).toBeDefined();
    // The same chain value again, not vouching now: the tag it had stays.
    chain.noteStep(wire, h.chain(2), false);
    expect(chain.history.get(2)?.kept).toBeDefined();
    // Another branch's record at v2 (another chain value), not vouching: no tag, never the other's.
    const branch = h.clone();
    for (const v of [...branch.records.keys()]) if (v >= 2) branch.records.delete(v);
    branch.push('rotation', 2, 1, h.chain(1), 1, c, rows(branch, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]));
    const [otherWire] = branch.records.get(2)!;
    chain.noteStep(otherWire, branch.chain(2), false);
    expect(chain.history.get(2)?.kept).toBeUndefined();
  });

  it('by the account\'s own head: a same-body head with a tag made for K\' and a junk signature, K\' held first, is never sealed under', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const kPrime = new Uint8Array(32).fill(0x77);
    const madeUp = sameBodyWithTag(h, 3, kPrime, a, true);
    const fresh = new Device(a);
    fresh.give(h, 1);
    fresh.give(h, 2);
    fresh.keys.addVerified(CIRCLE, 3, kPrime);
    const report = fresh.import(madeUp, members, true, { ownHead: a.signHead(CIRCLE, 3, h.chain(3)) });
    expect(report.versions.every((r) => r.state !== 'rejected'), JSON.stringify(report.versions)).toBe(true);
    expect(fresh.sealing(), 'never sealed under K\'; v3, the reference above v2, holds every seal (F-REF-HEAD)').toBeNull();
  });

  it('by the account\'s own head whose signer isn\'t confirmed at the first import: nothing opens; at the next import, the signer confirmed and nothing new served, v2 opens and its tag is kept', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const fresh = new Device(d);
    fresh.give(h, 1);
    fresh.give(h, 2);
    const report = fresh.import(h, unconfirmed(members, a), true, { ownHead: d.signHead(CIRCLE, 2, h.chain(2)) });
    expect(report.forked).toBe(false);
    expect(fresh.sealing(), 'nothing vouches yet').toBeNull();
    fresh.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
    expect(fresh.sealing()).toBe(2);
    expect(fresh.kept()?.history['2'].tag, 'its tag kept from now on').toBeDefined();
  });

  it('…the same through the run after a reload: a record served while its signer was unconfirmed is checked again at the next import, nothing new served, and opens', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    // First sight: A unconfirmed, nothing vouches, no tag kept.
    const device = new Device(d);
    device.give(h, 1);
    device.import(h, unconfirmed(members, a));
    device.reload();
    device.give(h, 2);
    // The run below the head, A still unconfirmed: held unsigned, with its signature.
    device.import(h, unconfirmed(members, a));
    expect(device.sealing()).not.toBe(2);
    // A confirmed now, nothing served: v2's signature verifies, its tag is kept, and it opens.
    device.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
    expect(device.kept()?.history['2'].tag).toBeDefined();
    expect(device.sealing()).toBe(2);
  });

  it('a record rejected here never vouches when its signer is confirmed later', () => {
    const [a, b, c, d, h] = four();
    const x = new Acct(0xe1);
    const members = fourMembers(a, b, c, d);
    // v3 by X, whom this browser doesn't confirm: it waits. Confirmed now but
    // not allowed in (no statement): rejected here for whom it includes. v4,
    // the owner's repair, removes X: accepted, the head.
    h.rotate('rotation', x, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [x, 'included', 'member']]));
    h.rotate('repair', a, [...all4(h, a, b, c, d), h.entry(x, 'removed', 'member')]);
    const [device, waiting] = deviceAt(a, a, h, members, [2, 4]);
    expect(stateOf(waiting, 3)).toEqual(['waiting', 'signerUnknown']);
    const report = device.import(h, [...members, x.member()]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2NotAllowed']);
    expect(stateOf(report, 4)[0]).toBe('accepted');
    // A copy of v3 that fails its tag is held.
    const wrong = new Uint8Array(32).fill(0x33);
    expect(device.keys.addVerified(CIRCLE, 3, wrong)).toBe(true);
    // X confirmed now; the next import serves nothing new. v3 was rejected here:
    // it still vouches for nothing, keeps no tag, and drops nothing.
    device.records.importRecords(CIRCLE, [], [], [...members, x.member()], true, null, [], NOW);
    expect(device.kept()?.history['3']?.tag).toBeUndefined();
    expect(device.records.copyContradictsRecord(CIRCLE, 3, wrong)).toBe(false);
    expect(device.keys.held(CIRCLE).some(([v, k]) => v === 3 && hex(k) === hex(wrong)), 'kept').toBe(true);
  });

  it('a signed same-body copy with another tag never outranks the kept tag', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = keptReference(h, members, d);
    const k2 = new Uint8Array(32).fill(0x2a);
    device.import(sameBodyWithTag(h, 2, k2, a, false), members);
    expect(device.records.copyContradictsRecord(CIRCLE, 2, k2)).toBe(true);
    expect(device.records.copyContradictsRecord(CIRCLE, 2, h.keys.get(2)!)).toBe(false);
  });
});

describe('a leave on one page wins over a fork another page saw', () => {
  it('page B leaves the circle; page A, holding a fork, takes the leave and writes nothing back; a re-join starts afresh', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const tabA = new Device(a);
    const tabB = new Device(a);
    Object.defineProperty(tabB, 'storage', { value: tabA.storage });
    for (const tab of [tabA, tabB]) { tab.give(h, 1); tab.give(h, 2); }
    tabA.import(h, members);
    tabB.import(h, members);
    // A sees two v3s: forked, and kept so.
    const one = h.clone();
    one.rotate('rotation', a, all4(one, a, b, c, d));
    const two = h.clone();
    two.rotate('rotation', c, all4(two, a, b, c, d));
    expect(tabA.import(one, members, true, { records: [...one.signed(), ...two.signed()] }).forked).toBe(true);
    // B, the same account, leaves the circle.
    tabB.records.forgetCircle(CIRCLE);
    expect(tabA.kept(), 'after the leave').toBeNull();
    // A hears the storage event: the leave stands.
    tabA.records.refreshFromStorage();
    expect(tabA.kept(), 'after A took the change').toBeNull();
    // The leave keeps the latch, and nothing else: no fork, no state.
    expect(tabA.records.circleHasRefreshRecords(CIRCLE)).toBe(true);
    expect(tabA.sealing()).toBeNull();
    // A re-join (on B): a fresh first import, not forked, which A takes as it is.
    tabB.reload();
    expect(tabB.import(one, members).forked).toBe(false);
    tabA.records.refreshFromStorage();
    expect(tabA.kept()?.forked, 'no fork written back over the re-join').toBe(false);
    expect(tabA.sealing(), 'neither page holds v3\'s key: v3, the reference above v2, holds every seal (F-REF-HEAD)').toBeNull();
  });

  it('a fork is still written back over another page\'s state that lacks it, and kept again when that page kept nothing without leaving', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const tabA = new Device(a);
    tabA.give(h, 1);
    tabA.give(h, 2);
    tabA.import(h, members);
    const one = h.clone();
    one.rotate('rotation', a, all4(one, a, b, c, d));
    const two = h.clone();
    two.rotate('rotation', c, all4(two, a, b, c, d));
    expect(tabA.import(one, members, true, { records: [...one.signed(), ...two.signed()] }).forked).toBe(true);
    // The kept state vanishes (cleared site data, say) without a leave: A keeps its fork.
    tabA.storage.clear();
    tabA.records.refreshFromStorage();
    expect(tabA.kept()?.forked).toBe(true);
  });
});

describe('a counting removal after the person decided', () => {
  it('the chain\'s last word on them: removed above the version decided at, or not; unknown until this load can tell', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    // v3: the owner removes D.
    h.rotate('rotation', a, all4(h, a, b, c, d, { d: ['removed', 'member'] }));
    const fresh = new Device(a);
    expect(fresh.records.removedAbove(CIRCLE, d.uid, 2), 'nothing kept, no import yet').toBeUndefined();
    const [owner] = deviceAt(a, a, h, members, [2, 3]);
    expect(owner.records.removedAbove(CIRCLE, d.uid, 2), 'removed at v3, decided at v2').toBe(true);
    expect(owner.records.removedAbove(CIRCLE, d.uid, 3), 'decided having seen v3').toBe(false);
    expect(owner.records.removedAbove(CIRCLE, b.uid, 0), 'counted').toBe(false);
    expect(owner.records.removedAbove(CIRCLE, 'not-a-uuid', 0), 'an id that isn\'t one: can\'t tell (fail closed)').toBeUndefined();
    // Included again later: the last word isn't a removal any more.
    h.rotate('rotation', a, all4(h, a, b, c, d));
    owner.give(h, 4);
    owner.import(h, [...members.slice(0, 3), d.member({ statements: [a.admit(d, 3)] })]);
    expect(owner.records.removedAbove(CIRCLE, d.uid, 2)).toBe(false);
    // A reload: S isn't derived until this load's import, so it can't tell yet.
    owner.reload();
    expect(owner.records.removedAbove(CIRCLE, d.uid, 2)).toBeUndefined();
  });

  it('an admin\'s counting removal in a record rejected here counts too; a circle without records says nothing', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const ghost = new Acct(0x66);
    h.rotate('rotation', c, [...all4(h, a, b, c, d, { d: ['removed', 'member'] }), h.entry(ghost, 'included', 'member')]);
    const [owner, report] = deviceAt(a, a, h, members, [2, 3]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    expect(owner.records.removedAbove(CIRCLE, d.uid, 2)).toBe(true);
    expect(owner.records.removedAbove(CIRCLE, d.uid, 3)).toBe(false);
    // A circle this load's import found no records for.
    const legacy = new Device(a);
    legacy.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
    expect(legacy.records.removedAbove(CIRCLE, d.uid, 0)).toBe(false);
  });
});

describe('roles through a record rejected here only for whom it includes', () => {
  /** four()'s v2, then v3 by the owner A: D promoted to admin, and newcomer N included (B's browser doesn't list N). */
  const promotedWithANewcomer = () => {
    const [a, b, c, d, h] = four();
    const n = new Acct(0xe7);
    h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'admin'], [n, 'included', 'member']]));
    return { a, b, c, d, n, h };
  };
  const role = (device: Device, who: Acct) => device.records.chainRole(CIRCLE, who.uid);

  it('B\'s browser rejects v3 for whom it includes, and D is an admin there by v3; a repair carrying D PENDING as ADMIN is accepted by B\'s browser and by the owner\'s, which accepted v3', () => {
    const { a, b, c, d, n, h } = promotedWithANewcomer();
    const all = fourMembers(a, b, c, d);
    const [member, report] = deviceAt(b, a, h, all, [2, 3]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    expect(role(member, d), 'v3 moved D\'s role').toBe('admin');
    // D leaves; B's repair names D pending as an admin (with v3's role), N pending.
    h.rotate('repair', b, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'pending', 'admin'], [n, 'pending', 'member']]));
    const withoutD = all.slice(0, 3);
    member.give(h, 4);
    expect(stateOf(member.import(h, withoutD), 4)).toEqual(['accepted', 'none']);
    // The owner's browser lists N with A's invitation: v3 accepted there, and the repair too.
    const ownerList = [...withoutD, n.member({ statements: [a.invite(n, 2)] })];
    const [owner, ownerReport] = deviceAt(a, a, h, [...all, ownerList[3]], [2, 3, 4]);
    expect(stateOf(ownerReport, 3)[0]).toBe('accepted');
    expect(stateOf(ownerReport, 4)).toEqual(['accepted', 'none']);
    expect(role(owner, d)).toBe('admin');
  });

  it('a record rejected for a ROLE moves none: D stays a member', () => {
    const [a, b, c, d, h] = four();
    const all = fourMembers(a, b, c, d);
    // Plain member B promotes D: refused for role.
    h.rotate('rotation', b, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'admin']]));
    const [owner, report] = deviceAt(a, a, h, all, [2, 3]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'role']);
    expect(role(owner, d)).toBe('member');
  });

  it('an admin promoted in a record rejected for whom it includes removes with the right, and the removal counts there', () => {
    const { a, b, c, d, n, h } = promotedWithANewcomer();
    const all = fourMembers(a, b, c, d);
    // v4 by D, admin since v3: removes C (and N).
    h.rotate('repair', d, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'removed', 'admin'], [d, 'included', 'admin'], [n, 'removed', 'member']]));
    const [member, report] = deviceAt(b, a, h, all, [2, 3, 4]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    expect(stateOf(report, 4)).toEqual(['accepted', 'none']);
    expect(role(member, d)).toBe('admin');
    expect(role(member, c), 'removed').toBeUndefined();
    const e = member.eligible(all, c);
    expect(e.removedByOwnerOrAdmin && !e.eligible, JSON.stringify(e)).toBe(true);
  });

  it('an admin promoted in a record rejected for whom it includes invites with the right: the invitation counts', () => {
    const { a, b, c, d, h } = promotedWithANewcomer();
    const all = fourMembers(a, b, c, d);
    const [member, report] = deviceAt(b, a, h, all, [2, 3]);
    expect(stateOf(report, 3)[0]).toBe('rejected');
    const m = new Acct(0xe8);
    const e = member.eligible([...all, m.member({ statements: [d.invite(m, 3)] })], m);
    expect([e.eligible, e.basis, e.invitationSignerNotChainAdmin], JSON.stringify(e)).toEqual([true, 'invitation', false]);
  });

  it('a plain member\'s departure of an admin promoted in a rejected record never counts, even off the list', () => {
    const { a, b, c, d, n, h } = promotedWithANewcomer();
    const all = fourMembers(a, b, c, d);
    // v4 by plain member B after the rejected v3: D written departed (as an old build would), N departed.
    h.rotate('repair', b, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'departed', 'admin'], [n, 'departed', 'member']]));
    const [member, report] = deviceAt(b, a, h, all, [2, 3, 4]);
    expect(stateOf(report, 3)[0]).toBe('rejected');
    expect(stateOf(report, 4)[0]).toBe('accepted');
    const e = member.eligible([...all.slice(0, 3), { ...all[3], listed: false }], d);
    expect([e.eligible, e.basis], JSON.stringify(e)).toEqual([true, 'countedByChain']);
  });

  it('an admin cannot remove the owner named by a record rejected for whom it includes; that new owner removes the old one', () => {
    const [a, b, c, d, h] = four();
    const n = new Acct(0xe7);
    // v3 by owner A: hands over to D, and includes newcomer N (rejected for whom it includes, only
    // on B's browser).
    h.rotate('rotation', a, rows(h, [[a, 'included', 'admin'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'owner'], [n, 'included', 'member']]));
    const all = fourMembers(a, b, c, d);
    // v4 by admin C: removes D, the owner since v3.
    const byC = h.clone();
    byC.rotate('repair', c, rows(byC, [[a, 'included', 'admin'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'removed', 'owner'], [n, 'removed', 'member']]));
    const [, report] = deviceAt(b, a, byC, all, [2, 3, 4]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    expect(stateOf(report, 4)).toEqual(['rejected', 'removal']);
    // v4 by D, the owner since v3: removes A, an admin since v3.
    const byD = h.clone();
    byD.rotate('repair', d, rows(byD, [[a, 'removed', 'admin'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'owner'], [n, 'removed', 'member']]));
    const [, report2] = deviceAt(b, a, byD, all, [2, 3, 4]);
    expect(stateOf(report2, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    expect(stateOf(report2, 4)).toEqual(['accepted', 'none']);
  });

  it('in a first device\'s prefix a promotion refused for ROLE moves no role: D\'s removal of C isn\'t accepted, C stays an admin', () => {
    const [a, b, c, d, h] = four();
    // v3 by plain member B: promotes D, refused for role.
    h.rotate('rotation', b, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'admin']]));
    // v4 by D, an admin only by v3's word: removes C.
    h.rotate('repair', d, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'removed', 'admin'], [d, 'included', 'admin']]));
    const all = fourMembers(a, b, c, d);
    const device = new Device(a);
    for (const v of [2, 3, 4]) device.give(h, v);
    const report = device.import(h, all);
    expect(stateOf(report, 3)).toEqual(['rejected', 'role']);
    expect(report.versions.find((r) => r.version === 4)?.state, JSON.stringify(report.versions)).not.toBe('accepted');
    expect(role(device, c)).toBe('admin');
    expect(role(device, d)).toBe('member');
  });

  it('an owner named only by a record rejected for whom it includes is the old owner, not gone: a claim that removes nobody is refused on both sides, one that removes them is accepted on both', () => {
    const [a, b, c, d, h] = four();
    const x = new Acct(0xe9);
    // v3 by owner A: includes newcomer X and hands ownership to X (A admin).
    h.rotate('rotation', a, rows(h, [[a, 'included', 'admin'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [x, 'included', 'owner']]));
    const listed = [
      a.member({ listedRole: 'admin' }),
      b.member({ statements: [a.invite(b, 1)] }),
      c.member({ statements: [a.invite(c, 1)], listedRole: 'owner' }),
      d.member({ statements: [a.invite(d, 1)] }),
    ];
    const ownerList = [...listed, x.member({ statements: [a.invite(x, 2)] })];
    for (const [xState, bSide, aSide] of [
      // Removing nobody: X, the owner by v3, isn't gone. Both sides refuse (the claim needs X's
      // removal).
      ['departed', ['rejected', 'role'], ['rejected', 'role']],
      // The claim that removes X. Both sides accept it.
      ['removed', ['accepted', 'none'], ['accepted', 'none']],
    ] as const) {
      const claim = h.clone();
      claim.rotate('repair', c, rows(claim, [[a, 'included', 'admin'], [b, 'included', 'member'], [c, 'included', 'owner'], [d, 'included', 'member'], [x, xState, 'member']]));
      const [, bReport] = deviceAt(b, a, claim, listed, [2, 3, 4]);
      expect(stateOf(bReport, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
      expect(stateOf(bReport, 4), `B's browser, X ${xState}`).toEqual(bSide);
      const [, aReport] = deviceAt(a, a, claim, ownerList, [2, 3, 4]);
      expect(stateOf(aReport, 3)[0]).toBe('accepted');
      expect(stateOf(aReport, 4), `A's browser, X ${xState}`).toEqual(aSide);
    }
  });

  it('in a first device\'s prefix a record refused only for whom it includes moves roles too: an admin by its word removes, and departs an admin so that it counts', () => {
    const [a, b, c, d, h] = four();
    const all = fourMembers(a, b, c, d);
    // v3 by owner A: removes D (it counts).
    h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'removed', 'member']]));
    // v4 by owner A: includes D again, whom nothing re-admits (refused for whom it includes), and
    // promotes B.
    h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'admin'], [c, 'included', 'admin'], [d, 'included', 'member']]));
    // v5 by B, an admin by v4's word: C departed, D removed.
    h.rotate('repair', b, rows(h, [[a, 'included', 'owner'], [b, 'included', 'admin'], [c, 'departed', 'admin'], [d, 'removed', 'member']]));
    for (const complete of [true, false]) {
      // With an incomplete list the prefix alone decides: nothing past it is judged again for whom
      // it includes.
      const device = new Device(a);
      for (const v of [2, 3, 4, 5]) device.give(h, v);
      const report = device.import(h, all, complete);
      expect(stateOf(report, 4), `complete: ${complete}`).toEqual(['rejected', 'r2NotAllowed']);
      expect(stateOf(report, 5)[0], `complete: ${complete}: ${JSON.stringify(report.versions)}`).toBe('accepted');
      expect(role(device, b)).toBe('admin');
      // B was an admin when it wrote C's departure: it counts, so C isn't counted off the list.
      expect(device.eligible([all[0], all[1], { ...all[2], listed: false }], c).eligible).toBe(false);
    }
  });

  it('two records for a version after one rejected for whom it includes: each judged with the roles it moved; the one removing the other\'s signer stands', () => {
    const { a, b, c, d, n, h } = promotedWithANewcomer();
    const all = fourMembers(a, b, c, d);
    // v4 by D, admin since v3: removes C (and N). Another v4 by C: names D an admin (v3's role), removes N.
    const byD = h.clone();
    byD.rotate('repair', d, rows(byD, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'removed', 'admin'], [d, 'included', 'admin'], [n, 'removed', 'member']]));
    const byC = h.clone();
    byC.rotate('repair', c, rows(byC, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'admin'], [n, 'removed', 'member']]));
    const [member, report] = deviceAt(b, a, h, all, [2, 3]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    // Both stand here (D an admin by v3, C's naming D so right), and D's removes C, C's signer: D's stands.
    member.give(byD, 4);
    const served = [...byD.signed(), byC.signed()[3]];
    const again = member.import(byD, all, true, { records: served });
    expect(again.forked).toBe(false);
    expect(stateOf(again, 4)[0]).toBe('accepted');
    expect(role(member, c), 'removed by D').toBeUndefined();
  });

  it('an owner a counting removal took out is gone, on every browser', () => {
    const [a, b, c, d, h] = four();
    const x = new Acct(0xe9);
    const y = new Acct(0xea);
    // v3 by owner A: includes newcomer X (rejected for whom it
    // includes, only on B's browser).
    h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [x, 'included', 'member']]));
    // v4 by owner A: removes X while naming X the owner (A admin), and includes newcomer Y (again
    // rejected only for whom it includes).
    h.rotate('rotation', a, rows(h, [[a, 'included', 'admin'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [x, 'removed', 'owner'], [y, 'included', 'member']]));
    // v5 by admin C, whom the server lists as owner: names itself owner, removes nobody.
    h.rotate('repair', c, rows(h, [[a, 'included', 'admin'], [b, 'included', 'member'], [c, 'included', 'owner'], [d, 'included', 'member'], [y, 'departed', 'member']]));
    const listed = [
      a.member({ listedRole: 'admin' }),
      b.member({ statements: [a.invite(b, 1)] }),
      c.member({ statements: [a.invite(c, 1)], listedRole: 'owner' }),
      d.member({ statements: [a.invite(d, 1)] }),
    ];
    const [, bReport] = deviceAt(b, a, h, listed, [2, 3, 4, 5]);
    expect(stateOf(bReport, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    expect(stateOf(bReport, 4)).toEqual(['rejected', 'r2UnmatchedEntry']);
    expect(stateOf(bReport, 5), 'B\'s browser').toEqual(['accepted', 'none']);
    const ownerList = [...listed, x.member({ statements: [a.invite(x, 2)] }), y.member({ statements: [a.invite(y, 3)] })];
    const [, aReport] = deviceAt(a, a, h, ownerList, [2, 3, 4, 5]);
    expect([stateOf(aReport, 3)[0], stateOf(aReport, 4)[0]]).toEqual(['accepted', 'accepted']);
    expect(stateOf(aReport, 5), 'A\'s browser').toEqual(['accepted', 'none']);
  });
});

// ---------------------------------------------------------------------------
// The builder (lib/refreshBuild, with the cases of the SDK's builder tests)
// ---------------------------------------------------------------------------

/** A member listed with no published keys: listed, and nothing more. */
function keylessOf(m: Member): ListedMember {
  const { sharing: _s, signing: _g, keyless: _k, ...rest } = m;
  void _s;
  void _g;
  void _k;
  return { ...rest, confirmed: false };
}

/** The entry `built` writes for `who`, as [state, role]. */
const entryIn = (built: BuiltRecord, h: History, who: Acct) => {
  const entry = built.wire.body.entries.find((e) => hex(e.code) === hex(h.code(who)));
  return entry ? [entry.state, entry.role] : undefined;
};

/** The browser of `who` at four()'s v2 with the list `then`, given `built`'s key and served it with the list `now`. */
function servedTo(who: Acct, a: Acct, h: History, then: ListedMember[], now: ListedMember[], built: BuiltRecord): [Device, RefreshRecordsReport] {
  const [device, report] = deviceAt(who, a, h, then as Member[], [2]);
  expect(stateOf(report, 2)[0]).toBe('accepted');
  const served = h.took(built);
  device.give(served, built.version);
  return [device, device.import(served, now)];
}

/** A browser of `acct` that holds keys 1..held of a circle made without refresh records, whose import found no records. */
function legacyImported(acct: Acct, held: number, members: ListedMember[]): Device {
  const device = legacyDevice(acct, held);
  device.records.importRecords(CIRCLE, [], [], members, true, null, [], NOW);
  expect(device.records.sealingDecision(CIRCLE).kind).toBe('legacy');
  return device;
}

/** A legacy circle's history, keys 1..held with their links: what a transition goes on top of. */
function legacyHistory(held: number): History {
  const h = new History(circleSecret(keyOf(held)));
  for (let v = 1; v <= held; v++) h.keys.set(v, keyOf(v));
  for (let v = 2; v <= held; v++) h.addLink(v, v - 1);
  return h;
}

describe('the builder checks its own record before it goes', () => {
  const stranger = new Acct(0x99);
  /** A key tag made with `key`, and after that with another key: the new key changed under the builder. */
  const shiftingTag = (key: Uint8Array) => {
    let calls = 0;
    return (digest: Uint8Array) => keyTag(calls++ === 0 ? key : keyOf(9), digest);
  };

  it('a rotation signed by another key, or whose key tag no longer verifies under the new key, is never returned', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [owner] = deviceAt(a, a, h, members, [2]);
    const request = (material: RecordMaterial) => owner.records.prepareRecordedRotation({
      circleId: CIRCLE, sender: a.uid, kind: 'rotation',
      planned: [a, b, c, d].map((x) => ({ userId: x.uid, state: 'included' as const })),
      listed: members, rosterComplete: true, material, now: NOW,
    });
    expect(() => request({ ...materialOf(a), sign: (digest) => sodium.crypto_sign_detached(digest, stranger.sk) })).toThrow(/signature doesn't verify/);
    expect(() => request({ ...materialOf(a), keyTag: shiftingTag(BUILT_KEY) })).toThrow(/key tag doesn't verify/);
    expect(request(materialOf(a)).version, 'the control').toBe(3);
  });

  it('a genesis signed by another key, or whose key tag no longer verifies under the new key, is never returned', () => {
    const a = new Acct(0xa1);
    const device = new Device(a);
    expect(() => genesisOn(device, { material: { ...genesisMaterialOf(a, keyOf(1)), sign: (digest) => sodium.crypto_sign_detached(digest, stranger.sk) } })).toThrow(RecordRefused);
    expect(() => genesisOn(device, { material: { ...genesisMaterialOf(a, keyOf(1)), keyTag: shiftingTag(keyOf(1)) } })).toThrow(RecordRefused);
    expect(genesisOn(device).version, 'the control').toBe(1);
  });
});

describe('the builder: this browser\'s own records', () => {
  it('its record is accepted by every browser, and served back: sealed under its own new version meanwhile', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [owner] = deviceAt(a, a, h, members, [2]);
    const built = owner.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members);
    expect([built.kind, built.version, built.linkTo]).toEqual(['rotation', 3, 2]);
    expect(built.wrapTo.map((w) => w.userId)).toEqual([a.uid, b.uid, c.uid, d.uid]);
    expect(hex(built.wrapTo[1].sharing), 'wrapped to the keys its record commits to').toBe(hex(b.sharing));
    expect(entryIn(built, h, c), 'roles carried').toEqual(['included', 'admin']);
    // Nothing changes here until the server takes it.
    expect(owner.sealing()).toBe(2);
    owner.took(built);
    expect(owner.sealing(), 'its own new version until the server serves it back').toBe(3);
    const served = h.took(built);
    // Another member's browser accepts it.
    const [member] = deviceAt(b, a, h, members, [2]);
    member.give(served, 3);
    expect(stateOf(member.import(served, members), 3)).toEqual(['accepted', 'none']);
    expect(member.sealing()).toBe(3);
    // Served back to the owner: accepted like any other.
    expect(stateOf(owner.import(served, members), 3)).toEqual(['accepted', 'none']);
    expect(owner.sealing()).toBe(3);
    expect(owner.kept()).toMatchObject({ head: { version: 3 }, sealing: 3 });
  });

  it('its own record stays this page\'s through another page\'s change, until a chain that holds it is taken', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const KEY = `pingolin.circle_refresh_records.${a.uid}`;
    const [tabA] = deviceAt(a, a, h, members, [2]);
    const built = tabA.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members);
    tabA.took(built);
    expect(tabA.sealing()).toBe(3);
    // Another page of the account writes another state at v2 (it kept no tag for v1): this page takes it, and keeps its own record.
    const other = JSON.parse(tabA.storage.getItem(KEY)!);
    const circle = other[CIRCLE.toLowerCase()];
    delete circle.history['1'].tag;
    delete circle.history['1'].digest;
    tabA.storage.setItem(KEY, JSON.stringify(other));
    tabA.records.refreshFromStorage();
    expect(tabA.kept()?.history['1'].tag, 'the other page\'s state, taken').toBeUndefined();
    expect(tabA.sealing(), 'still its own v3, never the old key').toBe(3);
    // Another page takes v3 (this page's record, served there first): taken here, v3 accepted.
    const tabB = new Device(a);
    Object.defineProperty(tabB, 'storage', { value: tabA.storage });
    const served = h.took(built);
    for (const v of [1, 2, 3]) tabB.give(served, v);
    served.rotate('rotation', c, all4(served, a, b, c, d));
    tabB.give(served, 4);
    const report = tabB.import(served, members);
    expect([stateOf(report, 3)[0], stateOf(report, 4)[0]]).toEqual(['accepted', 'accepted']);
    tabA.give(served, 4);
    tabA.records.refreshFromStorage();
    expect(tabA.kept()).toMatchObject({ head: { version: 4 } });
    expect(tabA.sealing(), 'the chain\'s v4: its own v3 is behind it now').toBe(4);
  });

  it('its own record is KEPT from the server\'s 200: after a reload (and on another page) nothing is sealed under the pre-eject version, ever', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const KEY = `pingolin.circle_refresh_records.${a.uid}`;
    const [owner] = deviceAt(a, a, h, members, [2]);
    // Another page of the account, open since before: it seals under v2.
    const other = new Device(a);
    Object.defineProperty(other, 'storage', { value: owner.storage });
    other.give(h, 1);
    other.give(h, 2);
    expect(other.sealing()).toBe(2);
    const eject = owner.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'removed']], members.slice(0, 3));
    owner.took(eject);
    expect(owner.sealing()).toBe(3);
    expect(owner.kept()?.own, 'kept with the state').toBe(hex(wireBytes(eject.wire)));
    // The other page hears of it, and doesn't hold the new key yet: nothing, not v2.
    other.records.refreshFromStorage();
    expect(other.sealing(), 'another page: nothing until its key import').toBeNull();
    // A reload, before the key import brings the new key back: nothing, not v2.
    owner.reload();
    owner.keys.drop(CIRCLE, 3);
    expect(owner.sealing(), 'after a reload: nothing, never the key D holds').toBeNull();
    owner.keys.addVerified(CIRCLE, 3, BUILT_KEY);
    expect(owner.sealing(), 'the key import brought it back').toBe(3);
    // The records import takes it back: accepted, and no longer kept as its own.
    expect(stateOf(owner.import(h.took(eject), members.slice(0, 3)), 3)).toEqual(['accepted', 'none']);
    expect(owner.kept()?.own).toBeUndefined();
    expect(owner.sealing()).toBe(3);
    expect(JSON.parse(owner.storage.getItem(KEY)!)[CIRCLE.toLowerCase()].own).toBeUndefined();
  });

  it('a kept own record that doesn\'t hold together (doesn\'t read, at or below the head, another circle\'s): the circle waits, the entry never written over', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const KEY = `pingolin.circle_refresh_records.${a.uid}`;
    const [owner] = deviceAt(a, a, h, members, [2]);
    const built = owner.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members);
    owner.took(built);
    const good = JSON.parse(owner.storage.getItem(KEY)!);
    const entry = good[CIRCLE.toLowerCase()];
    const foreign = (() => {
      const body = { ...built.wire.body, circleId: uuidToBytes('f0f0f0f0-2222-4333-8444-555555555555') };
      const bytes = encodeBody(body);
      return hex(new Uint8Array([...bytes, ...built.wire.keyTag]));
    })();
    for (const [what, own] of [['doesn\'t read', 'zz'], ['cut short', entry.own.slice(0, 100)], ['at the head', hex(wireBytes(h.records.get(2)![0]))], ['another circle\'s', foreign]] as const) {
      const device = new Device(a);
      device.give(h, 1);
      device.give(h, 2);
      const text = JSON.stringify({ [CIRCLE.toLowerCase()]: { ...entry, own } });
      device.storage.setItem(KEY, text);
      const report = device.import(h, members);
      expect(report.forked, what).toBe(true);
      expect(device.sealing(), what).toBeNull();
      expect(device.storage.getItem(KEY), `${what}: never written over`).toBe(text);
    }
  });

  it('its own record seals only with the key it was made for', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [owner] = deviceAt(a, a, h, members, [2]);
    const built = owner.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members);
    owner.records.takeOwnRecord(CIRCLE, built);
    expect(owner.sealing(), 'no key for v3 held: nothing, never the older v2').toBeNull();
    owner.keys.addVerified(CIRCLE, 3, new Uint8Array(32).fill(0x3e));
    expect(owner.sealing(), 'a v3 key its record wasn\'t made for: nothing').toBeNull();
    owner.keys.drop(CIRCLE, 3);
    owner.keys.addVerified(CIRCLE, 3, BUILT_KEY);
    expect(owner.sealing()).toBe(3);
  });

  it('refuses what other browsers would refuse, and takes nothing in', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [member] = deviceAt(b, a, h, members, [2]);
    const build = (plan: Array<[Acct, EntryState, ChainRole?]>, list: ListedMember[] = members) => () => member.build('rotation', plan, list);
    // A plain member removes nobody,
    expect(build([[a, 'included'], [b, 'included'], [c, 'included'], [d, 'removed']])).toThrow(/right this device lacks \(removal\)/);
    // changes no role,
    expect(build([[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included', 'admin']])).toThrow(/right this device lacks \(role\)/);
    // drops nobody silently,
    expect(build([[a, 'included'], [b, 'included'], [c, 'included']])).toThrow(/missing from the plan/);
    // and includes nobody this browser doesn't allow.
    const n = new Acct(0x70);
    expect(build([[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included'], [n, 'included']], [...members, n.member()])).toThrow(/not eligible here/);
    expect(build([[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']])).not.toThrow();
    expect(member.sealing(), 'nothing was taken in').toBe(2);
    expect(member.keys.versions()).toEqual([1, 2]);
    // A plain member's plan that carries everyone is fine.
    expect(build([[a, 'included'], [b, 'included'], [c, 'included'], [d, 'pending']])).not.toThrow();
  });

  it('refuses before this load\'s import, on a forked chain, and anything but a transition on a circle without records', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const everyone: Array<[Acct, EntryState, ChainRole?]> = [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']];
    // Not imported in this load: nothing kept, what a reload kept, or a circle just created without records.
    const fresh = new Device(a);
    fresh.give(h, 2);
    expect(() => fresh.build('rotation', everyone, members)).toThrow(RecordRefused);
    const [reloaded] = deviceAt(a, a, h, members, [2]);
    reloaded.reload();
    expect(() => reloaded.build('rotation', everyone, members)).toThrow(/not imported in this load/);
    const created = legacyDevice(a, 1);
    created.records.noteCreatedWithoutRecords(CIRCLE);
    expect(created.records.sealingDecision(CIRCLE).kind).toBe('legacy');
    expect(() => created.build('transition', [[a, 'included', 'owner']], [a.member({ listedRole: 'owner' })])).toThrow(/only on a circle this load found without records/);
    // A state this browser couldn't keep: it waits.
    const [unkept] = deviceAt(a, a, h, members, [2]);
    const real = unkept.storage.setItem;
    unkept.storage.setItem = () => { throw new Error('QuotaExceededError'); };
    h.rotate('rotation', a, all4(h, a, b, c, d));
    unkept.give(h, 3);
    unkept.import(h, members);
    expect(() => unkept.build('rotation', everyone, members)).toThrow(/can't be kept here/);
    unkept.storage.setItem = real;
    // Forked: two different records for v3.
    const [device] = deviceAt(a, a, h, members, [2]);
    const one = h.clone();
    one.rotate('rotation', a, all4(one, a, b, c, d));
    const two = h.clone();
    two.rotate('rotation', c, all4(two, a, b, c, d));
    expect(device.records.importRecords(CIRCLE, [...one.signed(), ...two.signed()], one.links, members, true, null, [], NOW).forked).toBe(true);
    expect(() => device.build('rotation', everyone, members)).toThrow(/forked/);
    // A circle without records: a transition or nothing; and a circle with records gets no transition.
    const legacy = legacyImported(a, 2, members);
    expect(() => legacy.build('rotation', everyone, members)).toThrow(/no record of this circle is accepted/);
    const [recorded] = deviceAt(a, a, h, members, [2]);
    expect(() => recorded.build('transition', [[a, 'included', 'owner']], members)).toThrow(/without records/);
  });

  it('a rotation from below links to the highest version held, and can\'t bring back whom the record above it removed', () => {
    const [a, b, c, d, h] = four();
    h.rotate('rotation', c, rows(h, [[a, 'pending', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'removed', 'member']]));
    const members = fourMembers(a, b, c, d);
    const [owner, report] = deviceAt(a, a, h, members, [2]);
    expect(stateOf(report, 3)[0]).toBe('reference');
    expect(() => owner.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members)).toThrow(/not eligible here/);
    const built = owner.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included']], members);
    expect([built.version, built.wire.body.prevVersion, built.linkTo]).toEqual([4, 3, 2]);
    const served = h.took(built);
    const admin = new Device(c);
    admin.give(served, 4);
    expect(stateOf(admin.import(served, members), 4)).toEqual(['accepted', 'none']);
  });

  it('an eject from below: only on the circle\'s version as this browser\'s head, accepted or the reference, nothing rejected after it, not forked, imported in this load', () => {
    const [a, b, c, d, h] = four();
    h.rotate('rotation', c, rows(h, [[a, 'pending', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'removed', 'member']]));
    const members = fourMembers(a, b, c, d);
    const [owner, report] = deviceAt(a, a, h, members, [2]);
    expect(stateOf(report, 3)[0]).toBe('reference');
    expect(owner.records.fromBelowAllowed(CIRCLE, 3)).toBe(true);
    expect(owner.records.fromBelowAllowed(CIRCLE, 4), 'not the circle\'s version').toBe(false);
    expect(owner.records.fromBelowAllowed(CIRCLE, 2), 'below the head').toBe(false);
    owner.reload();
    expect(owner.records.fromBelowAllowed(CIRCLE, 3), 'not imported in this load').toBe(false);
    // Imported in this load, but the head's record withheld: not taken again here, so never.
    const withheld = h.clone();
    withheld.records.delete(3);
    owner.import(withheld, members);
    expect(owner.records.fromBelowAllowed(CIRCLE, 3), 'the head\'s record not seen in this load').toBe(false);
    owner.import(h, members);
    expect(owner.records.fromBelowAllowed(CIRCLE, 3)).toBe(true);
    // A record rejected after the head: the tip isn't the head (a repair's case).
    const [x, y, z, w, g] = four();
    const ghost = new Acct(0x66);
    g.rotate('rotation', z, rows(g, [[x, 'included', 'owner'], [y, 'included', 'member'], [z, 'included', 'admin'], [w, 'included', 'member'], [ghost, 'included', 'member']]));
    const [rejecting, rejected] = deviceAt(x, x, g, fourMembers(x, y, z, w), [2, 3]);
    expect(stateOf(rejected, 3)[0]).toBe('rejected');
    expect(rejecting.records.fromBelowAllowed(CIRCLE, 3)).toBe(false);
    expect(rejecting.records.fromBelowAllowed(CIRCLE, 2)).toBe(false);
    // Waiting (its signature spoiled): never.
    const upToV2 = h.clone();
    upToV2.records.delete(3);
    const [waiter] = deviceAt(a, a, upToV2, members, [2]);
    const spoiledV3 = h.signed().map((r, i) => (i === 2 ? { wire: r.wire, signature: r.signature.map((x, j) => (j === 9 ? x ^ 1 : x)) } : r));
    expect(stateOf(waiter.import(h, members, true, { records: spoiledV3 }), 3)[0]).toBe('waiting');
    expect(waiter.records.fromBelowAllowed(CIRCLE, 3)).toBe(false);
    // Forked: never.
    const one = h.clone();
    one.rotate('rotation', a, rows(one, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin']]));
    const two = h.clone();
    two.rotate('rotation', c, rows(two, [[a, 'pending', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin']]));
    const [forked] = deviceAt(a, a, h, members, [2]);
    expect(forked.records.importRecords(CIRCLE, [...one.signed(), ...two.signed()], one.links, members, true, null, [], NOW).forked).toBe(true);
    expect(forked.records.fromBelowAllowed(CIRCLE, 3)).toBe(false);
  });

  it('a repair links the record it repairs, with that version\'s key', () => {
    const [a, b, c, d, h] = four();
    const ghost = new Acct(0x66);
    h.rotate('rotation', c, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [ghost, 'included', 'member']]));
    const members = fourMembers(a, b, c, d);
    const [owner, report] = deviceAt(a, a, h, members, [2, 3]);
    expect(stateOf(report, 3)[0]).toBe('rejected');
    const built = owner.build('repair', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included'], [ghost, 'departed']], members);
    expect([built.wire.body.kind, built.version, built.wire.body.prevVersion, built.linkTo]).toEqual(['repair', 4, 3, 3]);
    // In format 2: the whole signed wire of the copy it repairs.
    expect(built.wire.body.format).toBe(2);
    expect(hex(built.wire.body.prevChain)).toBe(hex(recordWireChain(...h.records.get(3)!)));
    const served = h.took(built);
    const other = new Device(d);
    other.give(h, 2);
    other.give(served, 4);
    expect(stateOf(other.import(served, members), 4)).toEqual(['accepted', 'none']);
    expect(other.sealing()).toBe(4);
  });

  it('a transition starts the chain of a circle made before: taken as its first record elsewhere, and legacy again here if the server refuses it', () => {
    const [a, b, c, d] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xd1)];
    const members = fourMembers(a, b, c, d);
    const owner = legacyImported(a, 4, members);
    const built = owner.build('transition', [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'pending', 'member']], members);
    expect([built.wire.body.kind, built.version, built.linkTo, built.wire.body.prevVersion]).toEqual(['transition', 5, 4, 0]);
    expect(built.wrapTo.map((w) => w.userId)).toEqual([a.uid, b.uid, c.uid]);
    expect(owner.sealing(), 'nothing changes before the server takes it').toBe(4);
    owner.took(built);
    expect(owner.records.sealingDecision(CIRCLE)).toEqual({ kind: 'recorded', version: 5 });
    expect(owner.kept(), 'latched for good: kept').toBeTruthy();
    owner.reload();
    expect(owner.records.sealingDecision(CIRCLE), 'after a reload: its own record, kept').toEqual({ kind: 'recorded', version: 5 });
    // Another member's browser takes it as the circle's first record.
    const served = legacyHistory(4).took(built);
    const member = new Device(b);
    member.give(served, 5);
    expect(stateOf(member.records.importRecords(CIRCLE, [{ wire: wireBytes(built.wire), signature: built.signature }], served.links, members, true, null, [], NOW), 5)).toEqual(['accepted', 'none']);
    expect(member.records.chainRole(CIRCLE, c.uid)).toBe('admin');
    expect(member.records.chainRole(CIRCLE, d.uid)).toBe('member');
    // Refused by the server: nothing was taken, the circle is legacy as before.
    const refused = legacyImported(a, 4, [a.member({ listedRole: 'owner' })]);
    refused.build('transition', [[a, 'included', 'owner']], [a.member({ listedRole: 'owner' })]);
    expect(refused.records.sealingDecision(CIRCLE).kind).toBe('legacy');
    expect(refused.sealing()).toBe(4);
    expect(refused.kept()).toBeNull();
  });

  it('a transition includes only members this browser confirms, and at most 100', () => {
    const [a, b] = [new Acct(0xa1), new Acct(0xb1)];
    const members = [a.member({ listedRole: 'owner' }), b.member({ confirmed: false })];
    const owner = legacyImported(a, 4, members);
    expect(() => owner.build('transition', [[a, 'included', 'owner'], [b, 'included', 'member']], members)).toThrow(/one this device confirms/);
    expect(owner.build('transition', [[a, 'included', 'owner'], [b, 'pending', 'member']], members).version).toBe(5);
    const many = Array.from({ length: 100 }, (_, i) => new Acct(i + 0x10));
    const listed = [a.member({ listedRole: 'owner' }), ...many.map((m) => m.member())];
    const big = legacyImported(a, 4, listed);
    expect(() => big.build('transition', [[a, 'included', 'owner'], ...many.map((m): [Acct, EntryState, ChainRole] => [m, 'included', 'member'])], listed)).toThrow(/at most 100/);
  });

  it('keyless: a transition leaves them out and never names them; a rotation still carries or ejects one under the chain\'s commitment', () => {
    const [a, b, d] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xd1)];
    const listed = [a.member({ listedRole: 'owner' }), b.member(), keylessOf(d.member())];
    const owner = legacyImported(a, 4, listed);
    expect(() => owner.build('transition', [[a, 'included', 'owner'], [b, 'included', 'member'], [d, 'pending', 'member']], listed)).toThrow(/no published keys/);
    expect(() => owner.build('transition', [[a, 'included', 'owner'], [b, 'included', 'member'], [d, 'included', 'member']], listed)).toThrow(RecordRefused);
    const built = owner.build('transition', [[a, 'included', 'owner'], [b, 'included', 'member']], listed);
    expect(built.wire.body.entries.length).toBe(2);
    const member = new Device(b);
    const served = legacyHistory(4).took(built);
    member.give(served, 5);
    expect(stateOf(member.records.importRecords(CIRCLE, [{ wire: wireBytes(built.wire), signature: built.signature }], served.links, listed, true, null, [], NOW), 5)[0]).toBe('accepted');
    expect(member.records.chainRole(CIRCLE, d.uid), 'neither dropped nor departed: never named').toBeUndefined();
    // A rotation: a member the chain named, now listed with no keys.
    const [, , c, , h] = four();
    const members: ListedMember[] = fourMembers(a, b, c, d);
    members[3] = keylessOf(members[3] as Member);
    const [device] = deviceAt(a, a, h, members as Member[], [2]);
    const ejected = device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'removed']], members);
    const entry = ejected.wire.body.entries.find((e) => hex(e.code) === hex(h.code(d)))!;
    expect([entry.state, hex(entry.commitment)], 'the chain\'s commitment, not zero keys').toEqual(['removed', hex(h.entry(d, 'removed', 'member').commitment)]);
    expect(device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'pending']], members).version).toBe(3);
    // A member confirmed with a key missing: the call is refused, as a bug.
    expect(() => device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'removed']], [...members.slice(0, 3), { ...keylessOf(fourMembers(a, b, c, d)[3]), confirmed: true }])).toThrow(/confirmed with no keys/);
  });

  it('this account\'s own entry and wrap use its own keys, never the ones a row shows for it; the builder itself refuses a transition over records', () => {
    const [a, b] = [new Acct(0xa1), new Acct(0xb1)];
    const substituted = a.withSigningSeed(0x99);
    const members = [substituted.member({ listedRole: 'owner' }), b.member()];
    const owner = legacyImported(a, 4, members);
    const built = owner.build('transition', [[a, 'included', 'owner'], [b, 'included', 'member']], members);
    const secret = circleSecret(keyOf(4));
    const code = memberCode(secret, uuidToBytes(a.uid));
    const own = built.wire.body.entries.find((e) => hex(e.code) === hex(code))!;
    expect(hex(own.commitment)).toBe(hex(keyCommitment(secret, code, a.sharing, a.signing)));
    expect(hex(built.wrapTo[0].signing)).toBe(hex(a.signing));
    // The builder, called with a chain that has records, refuses a transition on its own.
    const latched = new CircleChain();
    latched.latched = true;
    const req = { circleId: CIRCLE, sender: a.uid, kind: 'transition' as const, planned: [{ userId: a.uid, state: 'included' as const, role: 'owner' as const }], listed: [a.member({ listedRole: 'owner' })], rosterComplete: true, material: materialOf(a), now: NOW };
    expect(() => buildRecord(req, latched, undefined, () => null, [[4, keyOf(4)]])).toThrow(/this circle has records/);
    expect(buildRecord(req, new CircleChain(), undefined, () => null, [[4, keyOf(4)]]).version).toBe(5);
  });

  it('keyless: a keyless listed owner means no transition, and nobody else is named owner', () => {
    const [a, b] = [new Acct(0xa1), new Acct(0xb1)];
    const members = [keylessOf(a.member({ listedRole: 'owner' })), b.member({ listedRole: 'admin' })];
    const admin = legacyImported(b, 4, members);
    for (const plan of [[[b, 'included', 'owner']], [[b, 'included', 'admin']]] as Array<Array<[Acct, EntryState, ChainRole]>>) {
      expect(() => admin.build('transition', plan, members)).toThrow(/owner has no published keys/);
    }
    expect(admin.records.sealingDecision(CIRCLE).kind, 'the circle stays legacy').toBe('legacy');
    expect(admin.keys.versions()).toEqual([1, 2, 3, 4]);
    // Once the owner has keys, it can be written.
    const withKeys = [a.member({ listedRole: 'owner' }), b.member({ listedRole: 'admin' })];
    expect(admin.build('transition', [[a, 'pending', 'owner'], [b, 'included', 'admin']], withKeys).version).toBe(5);
  });

  it('a fresh install fills in a departure it never saw, and other browsers accept it', () => {
    const [a, b, c, d, h] = four();
    const all = fourMembers(a, b, c, d);
    const withoutD = all.slice(0, 3);
    const fresh = new Device(a);
    fresh.give(h, 1);
    fresh.give(h, 2);
    expect(stateOf(fresh.import(h, withoutD, true, { ownHead: a.signHead(CIRCLE, 2, h.chain(2)) }), 2)[0]).toBe('accepted');
    const built = fresh.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included']], withoutD);
    expect(built.wire.body.entries.length).toBe(4);
    const filled = built.wire.body.entries.find((e) => hex(e.code) === hex(h.code(d)))!;
    expect([filled.state, filled.role, hex(filled.commitment)]).toEqual(['departed', 'member', hex(h.entry(d, 'departed', 'member').commitment)]);
    // The departure counts only where D is off the list.
    const dOff = [...withoutD, { ...all[3], listed: false }];
    const [bDevice, bReport] = servedTo(b, a, h, all, withoutD, built);
    expect(stateOf(bReport, 3)[0]).toBe('accepted');
    expect(bDevice.eligible(dOff, d).eligible, 'off B\'s list: the departure counts').toBe(false);
    const [cDevice, cReport] = servedTo(c, a, h, all, all, built);
    expect(stateOf(cReport, 3)[0]).toBe('accepted');
    expect(cDevice.eligible(all, d)).toMatchObject({ eligible: true, basis: 'countedByChain' });
  });

  it('a plain member\'s browser carries a departed admin as pending; the owner\'s writes them departed', () => {
    const [a, b, c, d, h] = four();
    const all = fourMembers(a, b, c, d);
    const ab = all.slice(0, 2);
    const [member] = deviceAt(b, a, h, all, [2]);
    const byMember = member.build('rotation', [[a, 'included'], [b, 'included']], ab);
    expect(entryIn(byMember, h, c)).toEqual(['pending', 'admin']);
    expect(entryIn(byMember, h, d)).toEqual(['departed', 'member']);
    expect(stateOf(servedTo(a, a, h, all, ab, byMember)[1], 3)[0]).toBe('accepted');
    const [owner] = deviceAt(a, a, h, all, [2]);
    const byOwner = owner.build('rotation', [[a, 'included'], [b, 'included']], ab);
    expect(entryIn(byOwner, h, c)).toEqual(['departed', 'admin']);
    expect(entryIn(byOwner, h, d)).toEqual(['departed', 'member']);
    expect(stateOf(servedTo(b, a, h, all, ab, byOwner)[1], 3)[0]).toBe('accepted');
  });

  it('a listed member the plan leaves out is refused, never written departed; without a complete roster nothing is filled', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [owner] = deviceAt(a, a, h, members, [2]);
    const abc: Array<[Acct, EntryState, ChainRole?]> = [[a, 'included'], [b, 'included'], [c, 'included']];
    // D listed; listed with a row that doesn't read; listed with no keys.
    expect(() => owner.build('rotation', abc, members)).toThrow(/missing from the plan/);
    expect(() => owner.build('rotation', abc, [...members.slice(0, 3), { ...members[3], sharing: new Uint8Array(31) }])).toThrow(/missing from the plan/);
    expect(() => owner.build('rotation', abc, [...members.slice(0, 3), keylessOf(members[3])])).toThrow(/missing from the plan/);
    // This account itself, even when the list doesn't show it.
    expect(() => owner.build('rotation', [[b, 'included'], [c, 'included'], [d, 'included']], members.slice(1))).toThrow(/missing from the plan/);
    // Not the complete roster: nothing is filled in, and a plan that leaves
    // someone out is refused.
    expect(() => owner.build('rotation', abc, members.slice(0, 3), false)).toThrow(/record rule \(structure\)/);
    const named = owner.build('rotation', [...abc, [d, 'departed']], members.slice(0, 3), false);
    expect(entryIn(named, h, d)?.[0]).toBe('departed');
  });

  it('an own eject still names "removed" by user id; a member the record before carried pending is filled too', () => {
    const [a, b, c, d, h] = four();
    const all = fourMembers(a, b, c, d);
    const withoutB = [all[0], all[2], all[3]];
    const [owner] = deviceAt(a, a, h, all, [2]);
    const eject = owner.build('rotation', [[a, 'included'], [c, 'included'], [d, 'removed']], withoutB);
    expect(entryIn(eject, h, d)?.[0], 'the app\'s own eject').toBe('removed');
    expect(entryIn(eject, h, b)?.[0], 'filled, never removed').toBe('departed');
    expect(stateOf(servedTo(c, a, h, all, withoutB, eject)[1], 3)[0]).toBe('accepted');
    // v3 carries D pending; then D leaves.
    const [a2, b2, c2, d2, h2] = four();
    const all2 = fourMembers(a2, b2, c2, d2);
    h2.rotate('rotation', a2, rows(h2, [[a2, 'included', 'owner'], [b2, 'included', 'member'], [c2, 'included', 'admin'], [d2, 'pending', 'member']]));
    const [owner2, report] = deviceAt(a2, a2, h2, all2, [2, 3]);
    expect(stateOf(report, 3)[0]).toBe('accepted');
    const filled = owner2.build('rotation', [[a2, 'included'], [b2, 'included'], [c2, 'included']], all2.slice(0, 3));
    expect(entryIn(filled, h2, d2)?.[0]).toBe('departed');
  });

  it('a transition records the list as it is', () => {
    const [a, b, c, d] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xd1)];
    const listed = fourMembers(a, b, c, d);
    const asListed: Array<[Acct, EntryState, ChainRole?]> = [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'pending', 'member']];
    const refused = (writer: Acct, plan: Array<[Acct, EntryState, ChainRole?]>, list: ListedMember[], complete: boolean, why: RegExp) => {
      const device = legacyImported(writer, 4, list);
      expect(() => device.build('transition', plan, list, complete)).toThrow(why);
      expect(device.records.sealingDecision(CIRCLE).kind, 'nothing written').toBe('legacy');
    };
    const roleAsListed = /role as the list shows it/;
    // Someone else named owner: admin C names itself owner.
    refused(c, [[a, 'included', 'admin'], [b, 'included', 'member'], [c, 'included', 'owner'], [d, 'pending', 'member']], listed, true, roleAsListed);
    // A listed member promoted to admin.
    refused(a, [[a, 'included', 'owner'], [b, 'included', 'admin'], [c, 'included', 'admin'], [d, 'pending', 'member']], listed, true, roleAsListed);
    // A role left out is "member": C is listed admin, and the owner is never a member.
    refused(a, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included'], [d, 'pending', 'member']], listed, true, roleAsListed);
    refused(a, [[a, 'included'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'pending', 'member']], listed, true, roleAsListed);
    refused(c, [[a, 'pending'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'pending', 'member']], listed, true, roleAsListed);
    // Not the complete roster.
    refused(a, asListed, listed, false, /complete roster/);
    // A listed member with keys left out.
    refused(a, asListed.slice(0, 3), listed, true, /a listed member is missing/);
    // Someone who isn't on the list.
    const x = new Acct(0xe1);
    refused(a, [...asListed, [x, 'pending', 'member']], [...listed, x.member({ listed: false })], true, /only members on the list/);
    // A member with no keys is the one omission allowed.
    const keylessD = [...listed.slice(0, 3), keylessOf(listed[3])];
    expect(legacyImported(a, 4, keylessD).build('transition', asListed.slice(0, 3), keylessD).version).toBe(5);
    // The roles exactly as listed: built, and accepted by other browsers.
    const built = legacyImported(a, 4, listed).build('transition', asListed, listed);
    const other = new Device(b);
    const served = legacyHistory(4).took(built);
    other.give(served, 5);
    expect(stateOf(other.records.importRecords(CIRCLE, [{ wire: wireBytes(built.wire), signature: built.signature }], served.links, listed, true, null, [], NOW), 5)[0]).toBe('accepted');
    expect([a, b, c, d].map((who) => other.records.chainRole(CIRCLE, who.uid))).toEqual(['owner', 'member', 'admin', 'member']);
  });

  it('a transition whose writer is wiped is carried on from below by the builder', () => {
    const [a, b, c, d] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xd1)];
    const members = admittedAt(fourMembers(a, b, c, d), a, 5);
    const h = History.transition(a, 5, [[a, 'included', 'owner'], [b, 'pending', 'member'], [c, 'pending', 'admin'], [d, 'pending', 'member']]);
    const admin = legacyDevice(c, 4);
    expect(stateOf(admin.import(h, members), 5)).toEqual(['reference', 'none']);
    const built = admin.build('rotation', [[a, 'pending'], [b, 'included'], [c, 'included'], [d, 'included']], members);
    expect([built.version, built.wire.body.prevVersion, built.linkTo]).toEqual([6, 5, 4]);
    const served = h.took(built);
    const member = legacyDevice(b, 4);
    expect(stateOf(member.import(h, members), 5)).toEqual(['reference', 'none']);
    member.give(served, 6);
    expect(stateOf(member.import(served, members), 6)).toEqual(['accepted', 'none']);
    admin.took(built);
    expect(admin.sealing(), 'its own v6 until served back').toBe(6);
    expect(stateOf(admin.import(served, members), 6)).toEqual(['accepted', 'none']);
    expect(admin.sealing()).toBe(6);
  });

  it('an ejected member named departed later stays out: the owner\'s next rotation can\'t include them', () => {
    const [a, b, c, x, h] = withXEjected();
    h.rotate('rotation', b, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [x, 'departed', 'member']]));
    const members = listedWithX(a, b, c, x, [a.invite(x, 1)]);
    const [owner, report] = deviceAt(a, a, h, members, [2, 3, 4]);
    expect(stateOf(report, 4)).toEqual(['accepted', 'none']);
    expect(() => owner.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [x, 'included']], members)).toThrow(/not eligible here/);
    const built = owner.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included']], members);
    expect(built.wrapTo.some((w) => w.userId === x.uid)).toBe(false);
  });

  it('one overlay: a plain member\'s refused removal of the owner blocks nothing; an admin\'s removal in a rejected record counts for the builder', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.rotate('rotation', b, rows(h, [[a, 'removed', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]));
    const [admin, report] = deviceAt(c, a, h, members, [2, 3]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'removal']);
    const repair = admin.build('repair', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members);
    const served = h.took(repair);
    const other = new Device(d);
    other.give(h, 2);
    other.give(served, 4);
    expect(stateOf(other.import(served, members), 4)).toEqual(['accepted', 'none']);
    expect(other.records.chainRole(CIRCLE, a.uid)).toBe('owner');
    // v3 by admin C: ejects D, and includes a member nobody confirms (refused for
    // whom it includes).
    const [a2, b2, c2, d2, h2] = four();
    const members2 = fourMembers(a2, b2, c2, d2);
    const ghost = new Acct(0x66);
    h2.rotate('rotation', c2, rows(h2, [[a2, 'included', 'owner'], [b2, 'included', 'member'], [c2, 'included', 'admin'], [d2, 'removed', 'member'], [ghost, 'included', 'member']]));
    const [owner, report2] = deviceAt(a2, a2, h2, members2, [2, 3]);
    expect(stateOf(report2, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    const withD = (state: EntryState): Array<[Acct, EntryState, ChainRole?]> => [[a2, 'included'], [b2, 'included'], [c2, 'included'], [d2, state], [ghost, 'departed']];
    expect(() => owner.build('repair', withD('included'), members2)).toThrow(/not eligible here/);
    expect(() => owner.build('repair', withD('pending'), members2)).toThrow(/record rule \(structure\)/);
    const kept = owner.build('repair', withD('removed'), members2);
    const served2 = h2.took(kept);
    const bDevice = new Device(b2);
    bDevice.give(h2, 2);
    bDevice.give(served2, 4);
    expect(stateOf(bDevice.import(served2, members2), 4)).toEqual(['accepted', 'none']);
    expect(bDevice.eligible(members2, d2).eligible).toBe(false);
  });

  it('on a rejected tip, every LISTED member its record names must be named again: carried pending, whether they weren\'t eligible or nobody here matched them', () => {
    const [a, b, c, d, h] = four();
    const n = new Acct(0x71);
    // v3 by admin C includes newcomer N: the owner's browser lists N, unconfirmed (nobody here matched them).
    h.rotate('rotation', c, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [n, 'included', 'member']]));
    const unmatched = [...fourMembers(a, b, c, d), n.member({ confirmed: false })];
    const [owner, report] = deviceAt(a, a, h, unmatched, [2, 3]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
    const everyone: Array<[Acct, EntryState, ChainRole?]> = [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']];
    // What the engine tells the planner: the listed members v3 names, N among them; nobody
    // unlisted.
    expect(owner.records.namedByTip(CIRCLE, unmatched)).toEqual([a.uid, b.uid, c.uid, d.uid, n.uid]);
    expect(owner.records.namedByTip(CIRCLE, [...unmatched.slice(0, 4), { ...unmatched[4], listed: false }])).toEqual([a.uid, b.uid, c.uid, d.uid]);
    expect(new Device(a).records.namedByTip(CIRCLE, unmatched), 'nothing imported: nothing known').toEqual([]);
    for (const kind of ['rotation', 'repair'] as const) {
      expect(() => owner.build(kind, everyone, unmatched), `${kind}: N left out`).toThrow(/missing from the plan/);
      expect(owner.build(kind, [...everyone, [n, 'pending']], unmatched).version, `${kind}: N pending`).toBe(4);
    }
    // Confirmed here, but not allowed by the eligibility check: the
    // same.
    const refused = [...fourMembers(a, b, c, d), n.member()];
    const [owner2, report2] = deviceAt(a, a, h, refused, [2, 3]);
    expect(stateOf(report2, 3)[0]).toBe('rejected');
    expect(() => owner2.build('rotation', everyone, refused)).toThrow(/missing from the plan/);
    expect(owner2.build('rotation', [...everyone, [n, 'pending']], refused).version).toBe(4);
  });

  describe('roles through a record rejected only for whom it includes', () => {
    const promotedWithANewcomer = () => {
      const [a, b, c, d, h] = four();
      const n = new Acct(0xe7);
      h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'admin'], [n, 'included', 'member']]));
      return { a, b, c, d, n, h };
    };

    it('the live run: a departed admin promoted in a rejected record is carried pending AS ADMIN, and both sides accept the repair', () => {
      const { a, b, c, d, n, h } = promotedWithANewcomer();
      const all = fourMembers(a, b, c, d);
      const [member, report] = deviceAt(b, a, h, all, [2, 3]);
      expect(stateOf(report, 3)).toEqual(['rejected', 'r2UnmatchedEntry']);
      const withoutD = all.slice(0, 3);
      const repair = member.build('repair', [[a, 'included'], [b, 'included'], [c, 'included']], withoutD);
      expect(entryIn(repair, h, d), 'carried by a plain member, with the role v3 gave D').toEqual(['pending', 'admin']);
      const served = h.took(repair);
      member.took(repair);
      expect(stateOf(member.import(served, withoutD), 4)[0]).toBe('accepted');
      const ownerList = [...withoutD, n.member({ statements: [a.invite(n, 2)] })];
      const [owner, ownerReport] = deviceAt(a, a, h, [...all, ownerList[3]], [2, 3]);
      expect(stateOf(ownerReport, 3)[0]).toBe('accepted');
      owner.give(served, 4);
      expect(stateOf(owner.import(served, ownerList), 4)).toEqual(['accepted', 'none']);
    });

    it('a record rejected for a ROLE moves none: the owner\'s repair keeps D a member', () => {
      const [a, b, c, d, h] = four();
      const all = fourMembers(a, b, c, d);
      h.rotate('rotation', b, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'admin']]));
      const [owner, report] = deviceAt(a, a, h, all, [2, 3]);
      expect(stateOf(report, 3)).toEqual(['rejected', 'role']);
      const repair = owner.build('repair', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], all);
      expect(entryIn(repair, h, d)).toEqual(['included', 'member']);
    });

    it('a planned entry with no role carries the role a record rejected for whom it includes gave', () => {
      const { a, b, c, d, h } = promotedWithANewcomer();
      const all = fourMembers(a, b, c, d);
      const [member] = deviceAt(b, a, h, all, [2, 3]);
      const repair = member.build('repair', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], all);
      expect(entryIn(repair, h, d)).toEqual(['included', 'admin']);
    });
  });
});

// ---------------------------------------------------------------------------
// A new circle's genesis
// ---------------------------------------------------------------------------

/** What only `acct`'s browser holds when it creates a circle whose new key is `key` (lib/crypto's `recordMaterial`). */
function genesisMaterialOf(acct: Acct, key: Uint8Array): RecordMaterial {
  return { ...materialOf(acct), keyTag: (digest) => keyTag(key, digest), newKeySecret: () => circleSecret(key) };
}

/** `device`'s genesis for CIRCLE (the id the server reserved), its new key keyOf(1), issued when History.genesis issues its own. */
function genesisOn(device: Device, over: { circleId?: string; now?: number; material?: RecordMaterial } = {}): BuiltRecord {
  return device.records.prepareGenesis({
    circleId: over.circleId ?? CIRCLE,
    sender: device.acct.uid,
    material: over.material ?? genesisMaterialOf(device.acct, keyOf(1)),
    now: over.now ?? NOW - 1000 + 1,
  });
}

describe('a new circle\'s genesis', () => {
  it('the builder\'s genesis: version 1, no link, the creator alone, included, as the owner and the signer, byte for byte the one made by hand; nothing changes here yet', () => {
    const a = new Acct(0xa1);
    const device = new Device(a);
    const built = genesisOn(device);
    expect([built.kind, built.version, built.linkTo]).toEqual(['genesis', 1, 0]);
    expect(built.wrapTo).toEqual([{ userId: a.uid, sharing: a.sharing, signing: a.signing }]);
    const [wire, signature] = History.genesis(a, 2).records.get(1)!;
    expect(built.wire.body.format, 'every record this browser writes is in format 2').toBe(2);
    expect(hex(wireBytes(built.wire))).toBe(hex(wireBytes(wire)));
    expect(hex(built.signature)).toBe(hex(signature));
    expect(device.records.sealingDecision(CIRCLE)).toEqual({ kind: 'unknown' });
    expect(device.kept()).toBeNull();
  });

  it('taken once the server created the circle and its key is held at v1: the state a first import of it keeps, sealing v1, after a reload too', () => {
    const a = new Acct(0xa1);
    const device = new Device(a);
    const built = genesisOn(device);
    device.keys.addVerified(CIRCLE, 1, keyOf(1));
    expect(device.records.takeGenesis(CIRCLE, built)).toBe(true);
    expect(device.records.sealingDecision(CIRCLE)).toEqual({ kind: 'recorded', version: 1 });
    expect(device.records.chainRole(CIRCLE, a.uid)).toBe('owner');
    // Another page of the account that imported the same genesis from the server.
    const h = History.genesis(a, 2);
    const importer = new Device(a);
    importer.give(h, 1);
    expect(stateOf(importer.import(h, [a.member({ listedRole: 'owner' })]), 1)).toEqual(['accepted', 'none']);
    expect(device.kept()).not.toBeNull();
    expect(device.kept()).toEqual(importer.kept());
    device.reload();
    expect(device.sealing(), 'after a reload, before any import').toBe(1);
    // The server serves it back: the same record, at the head (nothing new to judge), no fork.
    const report = device.import(h, [a.member({ listedRole: 'owner' })]);
    expect(report.versions).toEqual(importer.import(h, [a.member({ listedRole: 'owner' })]).versions);
    expect(report.forked).toBe(false);
    expect(device.sealing()).toBe(1);
    expect(device.records.chainRole(CIRCLE, a.uid)).toBe('owner');
    expect(device.kept()).toEqual(importer.kept());
  });

  it('a member who joins later takes the web\'s genesis as the circle\'s first record', () => {
    const [a, b] = [new Acct(0xa1), new Acct(0xb1)];
    const creator = new Device(a);
    const built = genesisOn(creator);
    const joiner = new Device(b);
    joiner.keys.addVerified(CIRCLE, 1, keyOf(1));
    const report = joiner.import(new History(circleSecret(keyOf(1))), [a.member({ listedRole: 'owner' }), b.member({ statements: [a.invite(b, 1)] })], true, {
      records: [{ wire: wireBytes(built.wire), signature: built.signature }],
    });
    expect(stateOf(report, 1)).toEqual(['accepted', 'none']);
    expect(joiner.records.chainRole(CIRCLE, a.uid)).toBe('owner');
    expect(joiner.sealing()).toBe(1);
  });

  it('another first record served for a circle whose genesis was taken here is a fork: the circle waits', () => {
    const [a, b] = [new Acct(0xa1), new Acct(0xb1)];
    const device = new Device(a);
    const built = genesisOn(device);
    device.keys.addVerified(CIRCLE, 1, keyOf(1));
    expect(device.records.takeGenesis(CIRCLE, built)).toBe(true);
    const report = device.import(History.genesis(b), [a.member({ listedRole: 'owner' }), b.member()]);
    expect(report.forked).toBe(true);
    expect(device.sealing()).toBeNull();
  });

  it('none for an id this browser knows (records, a latched mark, a key held) or while the kept state can\'t be read', () => {
    const a = new Acct(0xa1);
    const h = History.genesis(a);
    const imported = new Device(a);
    imported.give(h, 1);
    imported.import(h, [a.member({ listedRole: 'owner' })]);
    expect(() => genesisOn(imported), 'records').toThrow(RecordRefused);
    const latched = new Device(a);
    latched.records.noteCircleHasRecords(CIRCLE);
    expect(() => genesisOn(latched), 'a latch (a head seen), no key held').toThrow(RecordRefused);
    const marked = new Device(a);
    marked.storage.setItem(`pingolin.circle_refresh_records.${a.uid}`, JSON.stringify({ [CIRCLE]: { left: true, latched: true } }));
    expect(() => genesisOn(marked), 'a latched mark').toThrow(RecordRefused);
    const left = new Device(a);
    left.storage.setItem(`pingolin.circle_refresh_records.${a.uid}`, JSON.stringify({ [CIRCLE]: { left: true } }));
    expect(() => genesisOn(left), 'a leave of a circle without records').toThrow(RecordRefused);
    const holding = new Device(a);
    holding.keys.addVerified(CIRCLE, 3, keyOf(3));
    expect(() => genesisOn(holding), 'a key held').toThrow(RecordRefused);
    const unreadable = new Device(a);
    unreadable.storage.setItem(`pingolin.circle_refresh_records.${a.uid}`, '[]');
    expect(() => genesisOn(unreadable, { circleId: 'f0f0f0f0-2222-4333-8444-555555555555' }), 'unreadable').toThrow(RecordRefused);
    expect(genesisOn(new Device(a), { circleId: 'f0f0f0f0-2222-4333-8444-555555555555' }).version, 'the control').toBe(1);
  });

  it('none for a reserved id that isn\'t a fresh version-4 UUID, a sender that isn\'t an account id, a clock before 1970, or without the new key\'s secret (the SDK\'s refusals)', () => {
    const a = new Acct(0xa1);
    const device = new Device(a);
    for (const circleId of [
      '00000000-0000-0000-0000-000000000000',
      'c1c1c1c1-2222-1333-8444-555555555555',
      'c1c1c1c1-2222-4333-c444-555555555555',
      'c1c1c1c1-2222-4333-7444-555555555555',
      'not-a-circle-id',
    ]) {
      expect(() => genesisOn(device, { circleId }), circleId).toThrow(RecordRefused);
    }
    expect(() => device.records.prepareGenesis({ circleId: CIRCLE, sender: 'someone', material: genesisMaterialOf(a, keyOf(1)), now: NOW }), 'sender').toThrow(RecordRefused);
    expect(() => genesisOn(device, { now: 0 }), 'clock').toThrow(RecordRefused);
    expect(() => genesisOn(device, { now: -5 }), 'clock').toThrow(RecordRefused);
    expect(() => genesisOn(device, { material: materialOf(a) }), 'no secret').toThrow(RecordRefused);
    expect(genesisOn(device, { circleId: CIRCLE.toUpperCase() }).version, 'the control, any case').toBe(1);
  });

  it('taken only as the genesis it is, for an id still unknown here, with the key it was made for held at v1', () => {
    const a = new Acct(0xa1);
    const fresh = () => {
      const device = new Device(a);
      return { device, built: genesisOn(device) };
    };
    const none = (device: Device) => {
      expect(device.records.sealingDecision(CIRCLE)).toEqual({ kind: 'unknown' });
      expect(device.kept()).toBeNull();
    };
    let { device, built } = fresh();
    expect(device.records.takeGenesis(CIRCLE, built), 'no key held').toBe(false);
    none(device);
    ({ device, built } = fresh());
    device.keys.addVerified(CIRCLE, 1, keyOf(2));
    expect(device.records.takeGenesis(CIRCLE, built), 'another key at v1').toBe(false);
    none(device);
    ({ device, built } = fresh());
    device.keys.addVerified(CIRCLE, 1, keyOf(1));
    expect(device.records.takeGenesis(CIRCLE, { ...built, kind: 'rotation' }), 'not a genesis').toBe(false);
    expect(device.records.takeGenesis(CIRCLE, { ...built, version: 2 }), 'not version 1').toBe(false);
    const elsewhere = 'f0f0f0f0-2222-4333-8444-555555555555';
    device.keys.addVerified(elsewhere, 1, keyOf(1));
    expect(device.records.takeGenesis(elsewhere, built), 'another circle\'s genesis').toBe(false);
    expect(device.records.sealingDecision(elsewhere)).toEqual({ kind: 'unknown' });
    none(device);
    device.storage.setItem(`pingolin.circle_refresh_records.${a.uid}`, JSON.stringify({ [CIRCLE]: { left: true, latched: true } }));
    expect(device.records.takeGenesis(CIRCLE, built), 'a latched mark since').toBe(false);
    ({ device, built } = fresh());
    device.keys.addVerified(CIRCLE, 1, keyOf(1));
    device.storage.setItem(`pingolin.circle_refresh_records.${a.uid}`, JSON.stringify({ [CIRCLE]: { left: true } }));
    expect(device.records.takeGenesis(CIRCLE, built), 'a leave since').toBe(false);
    expect(device.records.sealingDecision(CIRCLE).kind).not.toBe('recorded');
    ({ device, built } = fresh());
    device.keys.addVerified(CIRCLE, 1, keyOf(1));
    expect(device.records.takeGenesis(CIRCLE, built)).toBe(true);
    const kept = device.storage.getItem(`pingolin.circle_refresh_records.${a.uid}`);
    expect(device.records.takeGenesis(CIRCLE, built), 'twice').toBe(false);
    expect(device.storage.getItem(`pingolin.circle_refresh_records.${a.uid}`)).toBe(kept);
  });
});

/**
 * Every version rejected here and passed over above the head is kept with
 * its record's chain value, as a wait is, so it survives a reload. After one
 * it waits for its own record: until this load judges that record again
 * nothing is built on the head and nothing is sealed, or a server
 * withholding it would have its removals forgotten.
 */
describe('a version passed over is kept across a reload', () => {
  /** v3 by admin C removes D and includes a ghost this browser can't admit: rejected for whom it includes, passed over. */
  const passedOverV3 = () => {
    const [a, b, c, d, h] = four();
    const ghost = new Acct(0x66);
    const members = [...fourMembers(a, b, c, d), ghost.member()];
    const base = h.clone();
    h.rotate('rotation', c, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'removed', 'member'], [ghost, 'included', 'member']]));
    return { a, b, c, d, ghost, h, base, members };
  };
  const withD = (a: Acct, b: Acct, c: Acct, d: Acct, state: EntryState): Array<[Acct, EntryState, ChainRole?]> => [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, state, 'member']];
  const keptChain = (device: Device, version: number) => device.kept()?.passed?.[String(version)]?.chain;

  it('the probe: after a reload with v3 withheld, v3 waits: nothing built, nothing sealed, D in no record; served again, it is rejected again with D\'s removal counting, and the repair builds', () => {
    const { a, b, c, d, ghost, h, members } = passedOverV3();
    const [owner, report] = deviceAt(a, a, h, members, [2, 3]);
    expect(stateOf(report, 3)[0]).toBe('rejected');
    expect(keptChain(owner, 3), 'kept with its chain value').toBe(hex(h.chain(3)));
    expect(owner.kept()?.passed?.['3'].removals, 'and what it counted').toEqual([hex(h.code(d))]);
    expect(owner.eligible(members, d).eligible).toBe(false);

    owner.reload();
    owner.import(h, members, true, { records: h.signed().slice(0, 2) });
    expect(keptChain(owner, 3), 'still kept').toBe(hex(h.chain(3)));
    expect(owner.sealing(), 'nothing sealed: its record isn\'t judged again here').toBeNull();
    expect(() => owner.build('rotation', withD(a, b, c, d, 'included'), members)).toThrow(/v3 passed over here waits/);
    expect(() => owner.build('repair', [...withD(a, b, c, d, 'removed'), [ghost, 'departed']], members)).toThrow(/v3 passed over here waits/);

    // Its own record served again: judged again, rejected again, D's removal counting.
    expect(stateOf(owner.import(h, members), 3)[0]).toBe('rejected');
    expect(owner.eligible(members, d).eligible).toBe(false);
    expect(() => owner.build('repair', [...withD(a, b, c, d, 'included'), [ghost, 'departed']], members)).toThrow(/not eligible here/);
    const repair = owner.build('repair', [...withD(a, b, c, d, 'removed'), [ghost, 'departed']], members);
    expect([repair.version, repair.wire.body.prevVersion]).toEqual([4, 3]);

    // The repair taken and served back: the head reaches v3 through its record; settled.
    owner.took(repair);
    const served = h.took(repair);
    expect(stateOf(owner.import(served, members), 4)[0]).toBe('accepted');
    expect(owner.kept()?.passed, 'settled').toBeUndefined();
    owner.reload();
    owner.import(served, members, true, { records: served.signed().slice(0, 2) });
    expect(owner.kept()?.passed).toBeUndefined();
  });

  it('while v3 waits after the reload, what it counted still counts: D is eligible for nothing (removed at v3), and D\'s contradicting head is ignored', () => {
    const { a, d, h, members } = passedOverV3();
    const [owner] = deviceAt(a, a, h, members, [2, 3]);
    owner.reload();
    owner.import(h, members, true, { records: h.signed().slice(0, 2) });
    for (const purpose of ['include', 'deliver'] as const) {
      const e = owner.eligible(members, d, purpose);
      expect([e.eligible, e.removedByOwnerOrAdmin, e.removedAtVersion], purpose).toEqual([false, true, 3]);
    }
    expect(owner.records.chainRole(CIRCLE, d.uid), 'no chain role').toBeUndefined();
    expect(owner.records.removedAbove(CIRCLE, d.uid, 2), 'removed above v2').toBe(true);
    const contradicting = new Uint8Array(32).fill(0x2d);
    expect(owner.import(h, members, true, { records: h.signed().slice(0, 2), heads: [{ userId: d.uid, ...d.signHead(CIRCLE, 2, contradicting) }] }).forked).toBe(false);
  });

  it('the roles a passed-over record moved stay moved while it waits after a reload', () => {
    const [a, b, c, d, h] = four();
    const ghost = new Acct(0x66);
    const members = [...fourMembers(a, b, c, d), ghost.member()];
    // v3 by the owner: B made admin, and a ghost this browser can't admit (rejected only for whom
    // it includes: its roles move).
    h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'admin'], [c, 'included', 'admin'], [d, 'included', 'member'], [ghost, 'included', 'member']]));
    const [device, report] = deviceAt(c, a, h, members, [2, 3]);
    expect(stateOf(report, 3)[0]).toBe('rejected');
    expect(device.records.chainRole(CIRCLE, b.uid)).toBe('admin');
    device.reload();
    device.import(h, members, true, { records: h.signed().slice(0, 2) });
    expect(device.records.chainRole(CIRCLE, b.uid), 'still moved').toBe('admin');
  });

  it('after a reload another v3 served in its place is a second candidate: it waits as a fork (by the walk and by the account\'s own head), and nothing is built', () => {
    const { a, b, c, d, h, base, members } = passedOverV3();
    const [owner] = deviceAt(a, a, h, members, [2, 3]);
    owner.reload();
    const other = base.clone();
    other.rotate('rotation', c, all4(other, a, b, c, d));
    owner.give(other, 3);
    expect(stateOf(owner.import(other, members), 3)).toEqual(['waiting', 'fork']);
    expect(owner.sealing()).toBeNull();
    expect(() => owner.build('rotation', withD(a, b, c, d, 'included'), members)).toThrow(/v3 passed over here waits/);
    expect(keptChain(owner, 3)).toBe(hex(h.chain(3)));
    expect(owner.kept()?.waiting, 'the other record is never the one kept there').toBeUndefined();
    // The account's own head vouching for a chain through the other v3: a fork there too.
    other.rotate('rotation', a, all4(other, a, b, c, d));
    owner.give(other, 4);
    const byOwnHead = owner.import(other, members, true, { ownHead: a.signHead(CIRCLE, 4, other.chain(4)) });
    expect(byOwnHead.versions.map((r) => [r.version, r.state, r.problem])).toContainEqual([3, 'waiting', 'fork']);
    expect(keptChain(owner, 3)).toBe(hex(h.chain(3)));
    // Served again, the other record is still a second candidate; the kept one decides.
    expect(stateOf(owner.import(other, members), 3)).toEqual(['waiting', 'fork']);
    expect(stateOf(owner.import(h, members), 3)[0]).toBe('rejected');
  });

  it('only what a pass-over counted counts while it waits: a plain member\'s refused role change moves nothing, and its refused removal removes no one', () => {
    for (const [what, over] of [['role', { d: ['included', 'admin'] }], ['removal', { d: ['removed', 'member'] }]] as const) {
      const [a, b, c, d, h] = four();
      const members = fourMembers(a, b, c, d);
      h.rotate('rotation', b, all4(h, a, b, c, d, over as Partial<Record<'a' | 'b' | 'c' | 'd', [EntryState, ChainRole]>>));
      const [device, report] = deviceAt(c, a, h, members, [2, 3]);
      expect(stateOf(report, 3), what).toEqual(['rejected', what]);
      device.reload();
      device.import(h, members, true, { records: h.signed().slice(0, 2) });
      expect(device.sealing(), `${what}: still waits`).toBeNull();
      expect(device.records.chainRole(CIRCLE, d.uid), `${what}: D as the chain has them`).toBe('member');
      expect(device.eligible(members, d).eligible, `${what}: D still counts`).toBe(true);
    }
  });

  it('a lone first record rejected for whom it includes is kept the same way: after a reload, another first record on the account\'s own head is a second candidate', () => {
    const [a, b, c, d] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xd1)];
    const stranger = new Acct(0x5e);
    const members = fourMembers(a, b, c, d);
    const withStranger = History.transition(a, 5, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member'], [stranger, 'included', 'member']]);
    const device = legacyDevice(b, 4);
    device.give(withStranger, 5);
    expect(stateOf(device.import(withStranger, members), 5)[0]).toBe('rejected');
    expect(keptChain(device, 5), 'kept, with no head below it').toBe(hex(withStranger.chain(5)));
    device.reload();
    const other = History.transition(a, 5, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]);
    device.give(other, 5);
    const report = device.import(other, members, true, { ownHead: b.signHead(CIRCLE, 5, other.chain(5)) });
    expect(report.versions.map((r) => [r.version, r.state, r.problem])).toContainEqual([5, 'waiting', 'fork']);
    expect(device.kept()?.head ?? null, 'nothing taken through it').toBeNull();
    expect(keptChain(device, 5)).toBe(hex(withStranger.chain(5)));
  });

  it('a pass-over survives another page\'s state (adopt()), and another page that kept one is taken up: nothing built or sealed there either', () => {
    const { a, b, c, d, h, members } = passedOverV3();
    const tabA = new Device(b);
    const tabB = new Device(b);
    Object.defineProperty(tabB, 'storage', { value: tabA.storage });
    const genesisOnly = History.genesis(a);
    genesisOnly.links = [];
    for (const tab of [tabA, tabB]) {
      for (const v of [1, 2, 3]) tab.give(h, v);
      tab.import(genesisOnly, members);
    }
    // Page A passes v3 over, and its write fails; page B then keeps v1-v2 only.
    const real = tabA.storage.setItem;
    tabA.storage.setItem = () => { throw new Error('QuotaExceededError'); };
    expect(stateOf(tabA.import(h, members), 3)[0]).toBe('rejected');
    tabA.storage.setItem = real;
    tabB.import(h, members, true, { records: h.signed().slice(0, 2) });
    expect(tabB.kept()?.passed).toBeUndefined();
    expect(tabB.sealing(), 'page B, before: v2').toBe(2);
    tabA.records.refreshFromStorage();
    expect(keptChain(tabA, 3)).toBe(hex(h.chain(3)));
    // Page B takes up what page A wrote back: v3 waits there too, withheld.
    tabB.records.refreshFromStorage();
    expect(tabB.sealing()).toBeNull();
    tabB.import(h, members, true, { records: h.signed().slice(0, 2) });
    expect(tabB.sealing()).toBeNull();
    expect(() => tabB.build('rotation', withD(a, b, c, d, 'included'), members)).toThrow(/v3 passed over here waits/);
  });

  /** Two pages of B on one storage, each with the keys up to v3, each past genesis. */
  const twoPages = (b: Acct, a: Acct, members: ListedMember[], give: (tab: Device) => void) => {
    const tabA = new Device(b);
    const tabB = new Device(b);
    Object.defineProperty(tabB, 'storage', { value: tabA.storage });
    const genesisOnly = History.genesis(a);
    genesisOnly.links = [];
    for (const tab of [tabA, tabB]) {
      give(tab);
      tab.import(genesisOnly, members);
    }
    return [tabA, tabB] as const;
  };

  it('another page\'s wait on the same record keeps this page\'s pass-over beside it when this page takes its state: D stays out, nothing is sealed, after a reload too', () => {
    const { a, b, c, d, h, members } = passedOverV3();
    const [tabA, tabB] = twoPages(b, a, members, (tab) => { for (const v of [1, 2, 3]) tab.give(h, v); });
    // Page B's list isn't complete: v3 waits there, and page B writes first.
    expect(stateOf(tabB.import(h, members, false), 3)[0]).toBe('waiting');
    expect(tabB.kept()?.waiting?.['3']).toBe(hex(h.chain(3)));
    // Page A judges v3 (rejected for whom it includes, D removed) and takes page B's
    // state as it saves.
    expect(stateOf(tabA.import(h, members), 3)[0]).toBe('rejected');
    const check = (tab: Device, when: string) => {
      expect(tab.kept()?.waiting?.['3'], `${when}: page B's wait`).toBe(hex(h.chain(3)));
      expect(keptChain(tab, 3), `${when}: page A's pass-over beside it`).toBe(hex(h.chain(3)));
      expect(tab.kept()?.passed?.['3'].removals, `${when}: with what it counted`).toEqual([hex(h.code(d))]);
      for (const purpose of ['include', 'deliver'] as const) {
        const e = tab.eligible(members, d, purpose);
        expect([e.eligible, e.removedAtVersion], `${when}: D, ${purpose}`).toEqual([false, 3]);
      }
      expect(tab.sealing(), `${when}: nothing sealed`).toBeNull();
      expect(() => tab.build('rotation', withD(a, b, c, d, 'included'), members), when).toThrow();
      expect(tab.kept()?.forked, `${when}: one record at v3, no fork`).toBe(false);
    };
    check(tabA, 'page A');
    tabA.reload();
    tabA.import(h, members, true, { records: h.signed().slice(0, 2) });
    check(tabA, 'page A after a reload, v3 withheld');
    expect(() => tabA.build('rotation', withD(a, b, c, d, 'included'), members)).toThrow(/v3 .*waits/);
    tabB.records.refreshFromStorage();
    check(tabB, 'page B, taking it up');
  });

  it('a wait of this page\'s on another record than the one another page passed over at that version is two records for one version: taking that page\'s state latches a fork', () => {
    const { a, b, c, d, h, base, members } = passedOverV3();
    const other = base.clone();
    other.rotate('rotation', c, all4(other, a, b, c, d));
    const [tabA, tabB] = twoPages(b, a, members, (tab) => { tab.give(h, 1); tab.give(h, 2); });
    tabA.give(other, 3);
    tabB.give(h, 3);
    // Page A waits on another v3 (its signature spoiled), and can't keep it (the write fails).
    const spoiledV3 = other.signed().map((r, i) => (i === 2 ? { wire: r.wire, signature: r.signature.map((x, j) => (j === 9 ? x ^ 1 : x)) } : r));
    const real = tabA.storage.setItem;
    tabA.storage.setItem = () => { throw new Error('QuotaExceededError'); };
    expect(stateOf(tabA.import(other, members, true, { records: spoiledV3 }), 3)).toEqual(['waiting', 'signature']);
    tabA.storage.setItem = real;
    // Page B passes h's v3 over and keeps it.
    expect(stateOf(tabB.import(h, members), 3)[0]).toBe('rejected');
    // Page A takes page B's state: another record at v3 than the one it waits on.
    tabA.records.refreshFromStorage();
    expect(tabA.kept()?.forked).toBe(true);
    expect(tabA.sealing()).toBeNull();
  });

  it('a pass-over of this page\'s beside another page\'s wait on another record at that version is two records for one version: a fork', () => {
    const { a, b, c, d, h, base, members } = passedOverV3();
    const other = base.clone();
    other.rotate('rotation', c, all4(other, a, b, c, d));
    const [tabA, tabB] = twoPages(b, a, members, (tab) => { tab.give(h, 1); tab.give(h, 2); });
    tabA.give(h, 3);
    tabB.give(other, 3);
    // Page A passes h's v3 over, and can't keep it (the write fails).
    const real = tabA.storage.setItem;
    tabA.storage.setItem = () => { throw new Error('QuotaExceededError'); };
    expect(stateOf(tabA.import(h, members), 3)[0]).toBe('rejected');
    tabA.storage.setItem = real;
    // Page B waits on another v3 (its signature spoiled) and keeps it.
    const spoiledV3 = other.signed().map((r, i) => (i === 2 ? { wire: r.wire, signature: r.signature.map((x, j) => (j === 9 ? x ^ 1 : x)) } : r));
    expect(stateOf(tabB.import(other, members, true, { records: spoiledV3 }), 3)).toEqual(['waiting', 'signature']);
    // Page A takes page B's state: another record at v3 than the one it passed over.
    tabA.records.refreshFromStorage();
    expect(tabA.kept()?.forked).toBe(true);
    expect(tabA.sealing()).toBeNull();
  });
});

// ===========================================================================
// Format 2, with the same cases as the SDK's
// importer tests, on the pinned v2 vector files
// and on histories written in format 2.
// ===========================================================================

/** A v2 vector file (refreshRecord.v2Vectors.test.ts pins and checks every value). */
class V2File {
  readonly v: Record<string, string> = {};

  constructor(name: string) {
    for (const line of readFileSync(resolve(__dirname, '__vectors__', name), 'utf8').split('\n')) {
      if (!line || line.startsWith('#')) continue;
      const at = line.indexOf('=');
      this.v[line.slice(0, at)] = line.slice(at + 1);
    }
  }

  get circle(): string {
    return this.v.circle_id;
  }

  /** The clock every import and eligibility check runs at: the statements are fresh then. */
  get now(): number {
    return Number(this.v.now);
  }

  uid(n: string): string {
    return this.v[`${n}_user_id`];
  }

  key(version: number): Uint8Array {
    return unhex(this.v[`key_v${version}`]);
  }

  b32(name: string): Uint8Array {
    return unhex(this.v[name]);
  }

  /** `n` as an account, from its seed in the file. */
  acct(n: string): Acct {
    const pair = sodium.crypto_sign_seed_keypair(unhex(this.v[`${n}_signing_seed`]));
    return Acct.from(this.uid(n), pair.privateKey, pair.publicKey, unhex(this.v[`${n}_sharing_pk`]));
  }

  /** `n` on a browser's list: listed, confirmed with their keys in the file, holding `statements`. */
  listed(n: string, role: ChainRole, statements: HeldStatement[] = []): Member {
    return this.acct(n).member({ listedRole: role, statements });
  }

  /** An admission of `subject` by `signer` at `atVersion`, a minute before `now`, signed with the signer's seed. */
  admission(signer: string, subject: string, atVersion: number): HeldStatement {
    return this.acct(signer).statement(3, this.acct(subject), atVersion, this.now - 60, this.circle);
  }

  record(name: string): SignedRecord {
    return { wire: unhex(this.v[`${name}_record_wire`]), signature: unhex(this.v[`${name}_signature`]) };
  }

  records(from: number, to: number): SignedRecord[] {
    const out: SignedRecord[] = [];
    for (let r = from; r <= to; r++) out.push(this.record(`r${r}`));
    return out;
  }

  linksOf(pairs: Array<[number, number]>): ChainLink[] {
    return pairs.map(([from, to]) => ({
      from_version: from,
      to_version: to,
      encrypted_key: this.v[`link_${from}_${to}_encrypted_key`],
      nonce: this.v[`link_${from}_${to}_nonce`],
    }));
  }

  /** The links v -> v - 1 up to `top`. */
  links(top: number): ChainLink[] {
    const pairs: Array<[number, number]> = [];
    for (let from = 2; from <= top; from++) pairs.push([from, from - 1]);
    return this.linksOf(pairs);
  }

  /** A browser of `n` (B by default) holding only the keys for `versions`. */
  device(versions: number[], n = 'B'): V2Device {
    const device = new V2Device(this, this.acct(n));
    for (const v of versions) device.give(v);
    return device;
  }

  /** A browser holding key_vN from step N on, served r1..rN at step N with the links below them and `lists[N - 1]`. */
  stepByStep(lists: Member[][]): [V2Device, RefreshRecordsReport[]] {
    const device = new V2Device(this, this.acct('B'));
    const reports = lists.map((list, i) => {
      device.give(i + 1);
      return device.import(this.records(1, i + 1), this.links(i + 1), list);
    });
    return [device, reports];
  }

  /** A head `name` of the file, as `who`'s. */
  head(name: string, who: string): MemberHead {
    return { userId: this.uid(who), head: unhex(this.v[name]), signature: unhex(this.v[`${name}_signature`]) };
  }

  /** A head of `who` at `version` naming `chain` in `format`, signed with their seed. */
  forgedHead(who: string, format: RecordFormat, version: number, chain: Uint8Array): MemberHead {
    const bytes = encodeHead({ format, circleId: uuidToBytes(this.circle), userId: uuidToBytes(this.uid(who)), version, chain });
    return { userId: this.uid(who), head: bytes, signature: sodium.crypto_sign_detached(headDigest(bytes), this.acct(who).sk) };
  }
}

/** A browser for a v2 file's circle: its keys, its own storage, its records. */
class V2Device {
  readonly keys = new MemKeys();
  readonly storage = memoryStorage();
  private engine: RefreshRecords;

  constructor(readonly f: V2File, readonly acct: Acct) {
    this.engine = new RefreshRecords(acct.uid, this.keys, () => acct.signing);
  }

  get records(): RefreshRecords {
    useStorage(this.storage);
    return this.engine;
  }

  reload(): void {
    this.engine = new RefreshRecords(this.acct.uid, this.keys, () => this.acct.signing);
  }

  give(version: number): void {
    this.keys.addVerified(this.f.circle, version, this.f.key(version));
  }

  import(records: SignedRecord[], links: ChainLink[], members: ListedMember[], heads: MemberHead[] = []): RefreshRecordsReport {
    return this.records.importRecords(this.f.circle, records, links, members, true, null, heads, this.f.now);
  }

  eligibility(members: ListedMember[], n: string, purpose: 'include' | 'deliver' = 'include') {
    const answer = this.records.refreshEligibility(this.f.circle, members, purpose, this.f.now);
    if (!answer.ok) throw new Error(`no eligibility: ${answer.reason}`);
    return answer.members.find((e) => e.userId === this.f.uid(n))!;
  }

  role(n: string): ChainRole | undefined {
    return this.records.chainRole(this.f.circle, this.f.uid(n));
  }

  sealing(): number | null {
    return this.records.sealingVersion(this.f.circle);
  }

  kept() {
    useStorage(this.storage);
    return readRecordState(this.acct.uid, this.f.circle);
  }
}

/** A browser's list for a v2 file: A the owner, C an admin, B and D members, each admitted by the owner at `at`. */
function v2List(f: V2File, at: number): Member[] {
  return [
    f.listed('A', 'owner'),
    f.listed('B', 'member', [f.admission('A', 'B', at)]),
    f.listed('C', 'admin', [f.admission('A', 'C', at)]),
    f.listed('D', 'member', [f.admission('A', 'D', at)]),
  ];
}

const rowsOf = (report: RefreshRecordsReport): Array<[number, RecordVersionState, RecordProblem]> => report.versions.map((r) => [r.version, r.state, r.problem]);

/** `h` with record `version` signed by `by` instead, its signer entry unchanged (a misattribution, or a re-signed copy). */
function resigned(h: History, version: number, by: Acct): History {
  const out = h.clone();
  const [wire] = out.records.get(version)!;
  out.records.set(version, [wire, sodium.crypto_sign_detached(wire.signedDigest, by.sk)]);
  return out;
}

/** `h` up to `version`. */
function upTo(h: History, version: number): History {
  const part = h.clone();
  for (const v of [...part.records.keys()]) if (v > version) part.records.delete(v);
  return part;
}

/** Admin C's own v3 in the place of the owner's eject: valid, D kept. */
function anInsidersV3(h: History, a: Acct, b: Acct, c: Acct, d: Acct): History {
  const insider = h.clone();
  insider.keys.set(3, new Uint8Array(32).fill(0x3e));
  insider.rotate('rotation', c, rows(insider, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]));
  return insider;
}

/** A browser of `a` that took the four-member chain (v1, v2), kept. */
function storedDevice(a: Acct, h: History, members: Member[]): Device {
  const device = new Device(a);
  device.give(h, 1);
  const genesisOnly = History.genesis(a);
  genesisOnly.links = [];
  device.import(genesisOnly, members);
  device.give(h, 2);
  device.import(h, members);
  return device;
}

/** Its kept state with every step's wire and format taken out: a state kept before format 2. */
function keptBeforeFormat2(device: Device): void {
  const key = `pingolin.circle_refresh_records.${device.acct.uid}`;
  const blob = JSON.parse(device.storage.getItem(key)!) as Record<string, { history: Record<string, Record<string, unknown>> }>;
  for (const step of Object.values(blob[CIRCLE].history)) {
    delete step.wire;
    delete step.format;
  }
  device.storage.setItem(key, JSON.stringify(blob));
}

describe('format 2: the SDK\'s v2 importer tests, one for one by name', () => {
  it('v2_the_switch_mid_chain_is_taken_and_heads_read_in_their_own_format', () => {
    const f = new V2File('refresh_record_v2_switch.txt');
    const list = v2List(f, 1);
    // B's browser, step by step: format 1 up to v2, format 2 from v3 on.
    const [b, reports] = f.stepByStep([list, list, list, list]);
    reports.forEach((report, i) => expect(stateOf(report, i + 1), `v${i + 1}: ${JSON.stringify(report.versions)}`).toEqual(['accepted', 'none']));
    // C's eject of D, in the circle's first format-2 record, counts.
    expect(b.eligibility(list, 'D')).toMatchObject({ eligible: false, removedByOwnerOrAdmin: true, removedAtVersion: 3 });
    // Each step keeps the wire of the copy it took, and its format.
    const kept = b.kept()!;
    for (const [v, format] of [[1, 1], [2, 1], [3, 2], [4, 2]]) {
      const step = kept.history[String(v)];
      expect([step.wire, step.format ?? 1], `v${v}`).toEqual([f.v[`r${v}_wire_chain`], format]);
    }
    // The heads in both formats name B's chain: no fork.
    const heads = [f.head('head_B_v2_format1', 'B'), f.head('head_B_v2_format2', 'B'), f.head('head_A_v4_format2', 'A')];
    const again = b.import(f.records(1, 4), f.links(4), list, heads);
    expect([again.forked, again.versions]).toEqual([false, []]);
    // A format-2 head naming another copy's wire at v4: a fork.
    const wrong = f.forgedHead('A', 2, 4, f.b32('r3_wire_chain'));
    expect(b.import(f.records(1, 4), f.links(4), list, [wrong]).forked).toBe(true);
    // B's own head is published in format 2, over the wire of r4.
    const [fresh] = f.stepByStep([list, list, list, list]);
    const head = decodeHead(fresh.records.ownHeadToPublish(f.circle, null)!);
    expect([head.format, head.version, hex(head.chain)]).toEqual([2, 4, f.v.r4_wire_chain]);
  });

  it('v2_a_copy_of_the_eject_that_must_not_link_never_passes_it_over', () => {
    // Copies of r3 with another signature or tag. r3 is the owner's eject of
    // D; r4 (the admin C) links r3's wire.
    const f = new V2File('refresh_record_v2_genesis.txt');
    const list = v2List(f, 1);
    const withCopy = (copy: string) => [f.record('r1'), f.record('r2'), f.record(copy), f.record('r4')];
    const bAtV2 = () => {
      const [b] = f.stepByStep([list, list]);
      for (const v of [3, 4]) b.give(v);
      return b;
    };
    // A spoiled signature, or a spoiled key tag: the eject waits, r4 is never
    // taken, and the good records then decide it.
    for (const copy of ['r3_copy_flipped_signature', 'r3_copy_flipped_key_tag']) {
      const b = bAtV2();
      expect(rowsOf(b.import(withCopy(copy), f.links(4), list)), copy).toEqual([[3, 'waiting', 'signature']]);
      expect(b.kept()?.head?.version, copy).toBe(2);
      const report = b.import(f.records(1, 4), f.links(4), list);
      expect([stateOf(report, 3)[0], stateOf(report, 4)[0]], copy).toEqual(['accepted', 'accepted']);
      expect(b.eligibility(list, 'D').removedAtVersion, copy).toBe(3);
    }
    // The same body and tag re-signed by the admin C, served alone: in format 2
    // it is misattributed, so rejected and passed over, with D's removal
    // counting (its signer code is the owner's). That copy stays the version's:
    // the real r3 served afterwards doesn't take its place, and r4 (which links
    // the real wire) doesn't link: a fork, waiting.
    const b = bAtV2();
    const resignedCopy = withCopy('r3_copy_resigned_by_C');
    expect(rowsOf(b.import(resignedCopy.slice(0, 3), f.links(4), list))).toEqual([[3, 'rejected', 'misattributed']]);
    expect(b.eligibility(list, 'D', 'deliver')).toMatchObject({ eligible: false, removedByOwnerOrAdmin: true, removedAtVersion: 3 });
    const report = b.import(f.records(1, 4), f.links(4), list);
    expect(rowsOf(report)).toEqual([[3, 'rejected', 'misattributed'], [4, 'rejected', 'fork']]);
    expect(report.forked).toBe(true);
    expect(b.eligibility(list, 'D', 'deliver').eligible).toBe(false);
    // Served together with r4, which links another copy's wire: this copy
    // isn't the chain's record, so it waits, as a spoiled copy does, and the
    // real r3 decides that wait; r4 links it.
    const b2 = bAtV2();
    expect(rowsOf(b2.import(resignedCopy, f.links(4), list))).toEqual([[3, 'waiting', 'signature']]);
    const decided = b2.import(f.records(1, 4), f.links(4), list);
    expect([stateOf(decided, 3)[0], stateOf(decided, 4)[0]]).toEqual(['accepted', 'accepted']);
    // Without C confirmed here, its key verifies no confirmed member: the copy
    // waits, as any signature that fails, and is never rejected.
    const unconfirmed = list.map((m) => (m.userId === f.uid('C') ? { ...m, confirmed: false } : m));
    const b3 = bAtV2();
    expect(rowsOf(b3.import(resignedCopy.slice(0, 3), f.links(4), unconfirmed))).toEqual([[3, 'waiting', 'signature']]);
    // The good copy served first beside a copy with the same wire: the first one served is the one read.
    const b4 = bAtV2();
    const both = b4.import([f.record('r1'), f.record('r2'), f.record('r3'), f.record('r3_copy_resigned_by_C'), f.record('r4')], f.links(4), list);
    expect([stateOf(both, 3)[0], stateOf(both, 4)[0]]).toEqual(['accepted', 'accepted']);
  });

  it('v2_a_transition_in_format_2_is_taken_and_its_spoiled_copies_wait', () => {
    const f = new V2File('refresh_record_v2_transition.txt');
    // Everyone admitted by the owner at the transition's version.
    const list = v2List(f, 5);
    const all = f.linksOf([[2, 1], [3, 2], [4, 3], [5, 4], [6, 4]]);
    // B's browser, legacy up to v4, then given key 6 (never 5: pending at v5).
    const b = f.device([1, 2, 3, 4, 6]);
    const report = b.import(f.records(5, 6), all, list);
    expect(stateOf(report, 6), JSON.stringify(report.versions)).toEqual(['accepted', 'none']);
    const kept = b.kept()!;
    expect([kept.history['5'].wire, kept.history['6'].format]).toEqual([f.v.r5_wire_chain, 2]);
    // Its anchor tag spoiled: this browser's own key 4 doesn't verify it. Its
    // key tag spoiled: its signature fails. Neither is taken, nor r6.
    for (const [copy, problem] of [['r5_copy_flipped_anchor_tag', 'anchorMismatch'], ['r5_copy_flipped_key_tag', 'signature']] as const) {
      const fresh = f.device([1, 2, 3, 4, 6]);
      const spoiled = fresh.import([f.record(copy), f.record('r6')], all, list);
      expect(spoiled.versions.every((r) => r.state === 'waiting') && spoiled.versions.some((r) => r.problem === problem), `${copy}: ${JSON.stringify(spoiled.versions)}`).toBe(true);
      expect(fresh.kept()?.head ?? null, copy).toBeNull();
    }
  });

  it('v2_a_misattributed_version_passed_over_waits_after_a_restart', () => {
    // B takes C's re-signed copy of the owner's eject of D, which is passed
    // over (MISATTRIBUTED) with D's removal counting. The page reloads, and
    // the server withholds v3.
    const f = new V2File('refresh_record_v2_genesis.txt');
    const list = v2List(f, 1);
    const chain3 = hex(recordChain(parseWire(f.record('r3').wire)));
    const b = f.device([1, 2, 3]);
    b.import(f.records(1, 2), f.links(2), list);
    const resignedCopy = [f.record('r1'), f.record('r2'), f.record('r3_copy_resigned_by_C')];
    expect(rowsOf(b.import(resignedCopy, f.links(3), list))).toEqual([[3, 'rejected', 'misattributed']]);
    expect(b.sealing(), 'passed over: behind until a repair').toBeNull();
    const dOut = (device: V2Device) => {
      for (const purpose of ['include', 'deliver'] as const) {
        expect(device.eligibility(list, 'D', purpose), purpose).toMatchObject({ eligible: false, removedByOwnerOrAdmin: true, removedAtVersion: 3 });
      }
    };
    dOut(b);
    const everyone = (['A', 'B', 'C', 'D'] as const).map((n) => ({ userId: f.uid(n), state: 'included' as const }));
    const restartWithheld = () => {
      b.reload();
      const report = b.import(f.records(1, 2), f.links(2), list);
      expect([report.versions, report.forked]).toEqual([[], false]);
      // The web keeps it as passed over: its own record's chain value, waited for.
      expect(b.kept()?.passed?.['3']?.chain, 'v3 waits for its own record').toBe(chain3);
      expect(b.sealing()).toBeNull();
      dOut(b);
      expect(() => b.records.prepareRecordedRotation({
        circleId: f.circle, sender: f.uid('B'), kind: 'rotation', planned: everyone, listed: list, rosterComplete: true, material: materialOf(b.acct), now: f.now,
      })).toThrow(/v3 passed over here waits for its own record/);
    };
    // Served again, v3 is judged afresh: the same copy is passed over again,
    // and the real r3 is taken (r4 then links it).
    restartWithheld();
    expect(rowsOf(b.import(resignedCopy, f.links(3), list))).toEqual([[3, 'rejected', 'misattributed']]);
    expect(b.kept()?.waiting).toBeUndefined();
    dOut(b);
    restartWithheld();
    const report = b.import(f.records(1, 4), f.links(4), list);
    // (B never got v4's key: r4 is its reference.)
    expect(rowsOf(report)).toEqual([[3, 'accepted', 'none'], [4, 'reference', 'none']]);
    expect(b.kept()?.passed).toBeUndefined();
    expect(b.sealing(), 'behind (F-REF-HEAD): r4, the reference above v3, holds every seal').toBeNull();
    expect(b.eligibility(list, 'D').removedAtVersion).toBe(3);
  });

  it('v2_a_misattributed_record_is_rejected_and_passed_over_with_its_removals', () => {
    // r3 names the owner A as its signer, but the admin C's key signed it;
    // r4, A's repair, links its whole wire.
    const f = new V2File('refresh_record_v2_misattributed.txt');
    const list = v2List(f, 1);
    const [b, reports] = f.stepByStep([list, list, list, list]);
    // In format 2 its successor will fix its bytes: rejected at once, as MISATTRIBUTED (a repair is due).
    expect(rowsOf(reports[2])).toEqual([[3, 'rejected', 'misattributed']]);
    expect(rowsOf(reports[3])).toEqual([[3, 'rejected', 'misattributed'], [4, 'accepted', 'none']]);
    expect(b.eligibility(list, 'D')).toMatchObject({ eligible: false, removedByOwnerOrAdmin: true, removedAtVersion: 3 });
    expect([b.role('C'), b.role('A')], 'nothing else in r3 moved').toEqual(['admin', 'owner']);
    // The account's first browser, over the whole chain (by its structure,
    // links and signatures alone): the same.
    const first = f.device([1, 2, 3, 4]);
    const report = first.import(f.records(1, 4), f.links(4), list);
    expect(stateOf(report, 4)[0], JSON.stringify(report.versions)).toBe('accepted');
    expect(rowsOf(report)).toContainEqual([3, 'rejected', 'misattributed']);
    expect(first.eligibility(list, 'D').removedAtVersion).toBe(3);
  });

  it('v2_a_format_going_down_beside_a_format_2_record_is_refused_and_the_other_taken', () => {
    // Two records for v4 above the head (v3, format 2): C's format-1 record
    // linking v3's chain value is refused on every browser for the format
    // rule, so it's dropped as a body-refused candidate is, and A's format-2
    // record stands alone: taken, either way round.
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.format = 2;
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const down = h.clone();
    down.format = 1;
    down.keys.set(4, new Uint8Array(32).fill(0x4d));
    down.rotate('rotation', c, all4(down, a, b, c, d));
    const up = h.clone();
    up.rotate('rotation', a, all4(up, a, b, c, d));
    for (const served of [[...down.signed(), ...up.signed()], [...up.signed(), ...down.signed()]]) {
      const [device] = deviceAt(b, a, h, members, [2, 3]);
      device.give(up, 4);
      const report = device.records.importRecords(CIRCLE, served, up.links, members, true, null, [], NOW);
      expect(report.forked, JSON.stringify(report.versions)).toBe(false);
      expect(rowsOf(report)).toEqual([[4, 'rejected', 'structure'], [4, 'accepted', 'none']]);
    }
  });

  it('v2_a_first_devices_prefix_passes_a_misattributed_record_over', () => {
    // The account's first browser takes the served chain by its structure,
    // links and signatures alone: a misattributed format-2 record in it is
    // rejected and passed over there too, so what comes after it is still
    // taken that way: v4, A's repair, includes N, a newcomer this browser
    // doesn't confirm.
    const [a, b, c, d, h0] = four();
    const n = new Acct(0x7e);
    const members = fourMembers(a, b, c, d);
    h0.format = 2;
    h0.rotate('rotation', a, all4(h0, a, b, c, d, { d: ['removed', 'member'] }));
    const h = resigned(h0, 3, c);
    h.rotate('repair', a, [...all4(h, a, b, c, d, { d: ['removed', 'member'] }), h.entry(n, 'included', 'member')]);
    const device = new Device(b);
    for (const v of [1, 2, 3, 4]) device.give(h, v);
    const report = device.import(h, members);
    expect(rowsOf(report)).toContainEqual([3, 'rejected', 'misattributed']);
    expect(stateOf(report, 4)[0], JSON.stringify(report.versions)).toBe('accepted');
    expect(device.eligible(members, d).removedAtVersion).toBe(3);
  });

  it('v2_a_misattributed_version_whose_key_reached_nobody_is_repaired_from_below', () => {
    // C made key 3 and wrapped it for nobody, signing the owner's
    // eject of D under A's name (format 2). Its inclusions move
    // nothing, so they set no floor: A, who never got key 3,
    // repairs from below (link_to 2); B's browser (keys 1, 2 and
    // 4) accepts that repair, D's removal kept, nothing sealed
    // under 3. A browser where v3 still waits (C not confirmed
    // there) takes the repair only once v3 is judged.
    const [a, b, c, d, h0] = four();
    const members = fourMembers(a, b, c, d);
    h0.format = 2;
    h0.rotate('rotation', a, all4(h0, a, b, c, d, { d: ['removed', 'member'] }));
    const h = resigned(h0, 3, c);
    const [owner, report] = deviceAt(a, a, h, members, [2]);
    expect(rowsOf(report).at(-1), JSON.stringify(report.versions)).toEqual([3, 'rejected', 'misattributed']);
    const built = owner.build('repair', [[a, 'included'], [b, 'included'], [c, 'included']], members);
    expect([built.wire.body.version, built.linkTo, hex(built.wire.body.prevChain)]).toEqual([4, 2, hex(h.wire(3))]);
    const served = h.took(built);
    const [member] = deviceAt(b, a, h, members, [2]);
    member.give(served, 4);
    expect(rowsOf(member.import(served, members))).toEqual([[3, 'rejected', 'misattributed'], [4, 'accepted', 'none']]);
    expect(member.eligible(members, d).removedAtVersion).toBe(3);
    expect(member.sealing()).toBe(4);
    expect(member.keys.versions(), 'nothing under 3 here').not.toContain(3);
    // C not confirmed on this browser: v3 waits there, and the repair is not
    // judged; with C confirmed, v3 is judged and the repair taken.
    const unconfirmed = members.map((m) => (m.userId === c.uid ? { ...m, confirmed: false } : m));
    const [late] = deviceAt(b, a, h, members, [2]);
    late.give(served, 4);
    expect(rowsOf(late.import(served, unconfirmed))).toEqual([[3, 'waiting', 'signature']]);
    expect(rowsOf(late.import(served, members))).toEqual([[3, 'rejected', 'misattributed'], [4, 'accepted', 'none']]);
  });

  it('v2_a_misattributed_candidate_beside_another_leaves_no_winner', () => {
    // A candidate whose signature fails under the signer its
    // entry names is never dropped, misattributed or not. The
    // admin C's re-signed copy of the owner's eject (format
    // 2), served beside C's own v3 that keeps D: no winner,
    // the fork above the head latched, and D never kept by it.
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.format = 2;
    const eject = h.clone();
    eject.rotate('rotation', a, all4(eject, a, b, c, d, { d: ['removed', 'member'] }));
    const copy = resigned(eject, 3, c);
    const insider = anInsidersV3(h, a, b, c, d);
    for (const served of [[...copy.signed(), ...insider.signed()], [...insider.signed(), ...copy.signed()]]) {
      const [device] = deviceAt(b, a, h, members, [2]);
      const report = device.records.importRecords(CIRCLE, served, eject.links, members, true, null, [], NOW);
      expect([report.forked, rowsOf(report)], JSON.stringify(report.versions)).toEqual([true, [[3, 'waiting', 'fork']]]);
      expect(device.kept()?.forked, 'kept: the fork stays latched').toBe(true);
    }
  });

  it('v2_a_format_2_steps_kept_tag_binds_after_a_restart', () => {
    // A kept tag binds to its step by the chain value its record gives, from
    // what that record linked: for a format-2 record the wire of the step
    // before it.
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = storedDevice(a, h, members);
    const next = h.clone();
    next.format = 2;
    next.rotate('rotation', c, all4(next, a, b, c, d));
    device.give(next, 3);
    expect(stateOf(device.import(next, members), 3)[0]).toBe('accepted');
    const kept = device.kept()!.history['3'];
    expect([kept.tag !== undefined, kept.format, kept.wire]).toEqual([true, 2, hex(next.wire(3))]);
    device.reload();
    // Bound after the reload, before any import: a copy of key 3 is checked against the kept tag.
    expect(device.records.copyContradictsRecord(CIRCLE, 3, new Uint8Array(32).fill(0x33)), 'another key for v3: refused by the kept tag').toBe(true);
    expect(device.records.copyContradictsRecord(CIRCLE, 3, next.keys.get(3)!), 'v3\'s own key').toBe(false);
  });

  it('v2_a_format_going_down_is_never_the_record_at_its_version', () => {
    // A refused format: it is no step, no wait and nothing links it; the
    // version stays open. v3 is format 2; v4, the admin C's format-1 record
    // linking v3's chain value, is refused. A format-2 v4 is taken after it,
    // and this browser's own rotation goes at v4, on v3.
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.format = 2;
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const down = h.clone();
    down.format = 1;
    down.rotate('rotation', c, all4(down, a, b, c, d));
    const up = h.clone();
    up.keys.set(4, new Uint8Array(32).fill(0x4d));
    up.rotate('rotation', c, all4(up, a, b, c, d));
    const [device, report] = deviceAt(b, a, h, members, [2, 3]);
    expect(stateOf(report, 3)[0]).toBe('accepted');
    expect(rowsOf(device.import(down, members))).toEqual([[4, 'rejected', 'structure']]);
    const kept = device.kept()!;
    expect([kept.history['4'], kept.waiting, kept.passed], 'no step, no wait, no pass-over at v4').toEqual([undefined, undefined, undefined]);
    expect(device.sealing(), 'nothing waits: v4 stays open').toBe(3);
    const own = device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']], members);
    expect([own.wire.body.version, own.wire.body.format, hex(own.wire.body.prevChain)]).toEqual([4, 2, hex(h.wire(3))]);
    const [other] = deviceAt(b, a, h, members, [2, 3]);
    other.import(down, members);
    other.give(up, 4);
    expect(stateOf(other.import(up, members), 4)).toEqual(['accepted', 'none']);
  });

  it('v2_a_format_1_record_after_a_format_2_one_is_refused', () => {
    // The fifth file: r3 is validly signed and linked as a format-1 record
    // links; only the format rule refuses it.
    const f = new V2File('refresh_record_v2_format_down.txt');
    const list = v2List(f, 1);
    const [, reports] = f.stepByStep([list, list, list]);
    expect(rowsOf(reports[2])).toEqual([[3, 'rejected', 'structure']]);
    // As the account's first browser, over the whole chain.
    const first = f.device([1, 2, 3]);
    expect(rowsOf(first.import(f.records(1, 3), f.links(3), list))).toContainEqual([3, 'rejected', 'structure']);
  });

  it('v2_a_misattributed_format_1_record_is_passed_over_only_before_a_format_2_one', () => {
    // A record signed by another member than it names is passed over when it is
    // in format 2, or the record after it is. v3 (format 1) names the owner A
    // as its signer and ejects D; the admin C's key signed it. Alone, or with a
    // format-1 v4 after it, it waits; with a format-2 v4 after it (A's repair,
    // linking its whole wire), it is rejected and passed over, D's removal
    // counting.
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const eject = h.clone();
    eject.rotate('rotation', a, all4(eject, a, b, c, d, { d: ['removed', 'member'] }));
    const misattributed = resigned(eject, 3, c);
    const repairOn = (format: RecordFormat) => {
      const next = misattributed.clone();
      next.format = format;
      next.rotate('repair', a, all4(next, a, b, c, d, { d: ['removed', 'member'] }));
      return next;
    };
    for (const [served, want] of [
      [upTo(misattributed, 3), [[3, 'waiting', 'signature']]],
      [repairOn(1), [[3, 'waiting', 'signature']]],
      [repairOn(2), [[3, 'rejected', 'misattributed'], [4, 'accepted', 'none']]],
    ] as const) {
      const [device] = deviceAt(b, a, h, members, [2]);
      for (const v of [3, 4]) if (served.keys.has(v) && served.records.has(v)) device.give(served, v);
      expect(rowsOf(device.import(served, members))).toEqual(want);
      if (want.length === 2) expect(device.eligible(members, d)).toMatchObject({ eligible: false, removedByOwnerOrAdmin: true, removedAtVersion: 3 });
    }
  });

  it('v2_a_store_from_before_learns_its_heads_wire_from_the_head_served_again', () => {
    // A browser whose kept state predates format 2: it knows its head's chain
    // value, not its wire. It asks for its head record again (the server
    // serves `version > since`), learns the wire from it once its signature
    // verifies, and only then links a format-2 record; it builds nothing on
    // the head before.
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = storedDevice(a, h, members);
    expect(device.kept()!.history['2'].wire, 'a step\'s wire is kept').toBe(hex(h.wire(2)));
    keptBeforeFormat2(device);
    const stale = device.storage.getItem(`pingolin.circle_refresh_records.${a.uid}`)!;
    const next = h.clone();
    next.format = 2;
    next.rotate('rotation', c, all4(next, a, b, c, d));
    const everyone: Array<[Acct, EntryState]> = [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'included']];
    device.reload();
    expect(device.records.headVersions([CIRCLE])[CIRCLE], 'not imported in this load yet').toBe(0);
    device.give(next, 3);
    // Served only what's above its head: v3 can't be linked yet, it waits; the
    // head is asked for again, and nothing is built on it.
    const onlyV3 = next.signed().slice(2);
    expect(rowsOf(device.import(next, members, true, { records: onlyV3 }))).toEqual([[3, 'waiting', 'recordMissing']]);
    expect(device.records.headVersions([CIRCLE])[CIRCLE]).toBe(1);
    expect(() => device.build('rotation', everyone, members), 'nothing is built on a head whose wire isn\'t known').toThrow(RecordRefused);
    // Its head record served again: the wire is learned, v3 linked.
    const fromV2 = next.signed().slice(1);
    expect(stateOf(device.import(next, members, true, { records: fromV2 }), 3)).toEqual(['accepted', 'none']);
    expect(device.kept()!.history['2'].wire).toBe(hex(h.wire(2)));
    expect(device.records.headVersions([CIRCLE])[CIRCLE]).toBe(3);
    // Its copy of v2 spoiled, or signed with another member's key (C's) than
    // the owner its entry names: nothing is learned, and v3 waits; the real
    // copy then teaches it.
    const copies: Array<(x: History) => History> = [
      (x) => {
        const spoiled = x.clone();
        const [wire, signature] = spoiled.records.get(2)!;
        spoiled.records.set(2, [wire, signature.map((byte, i) => (i === 0 ? byte ^ 1 : byte))]);
        return spoiled;
      },
      (x) => resigned(x, 2, c),
    ];
    for (const copy of copies) {
      const again = new Device(a);
      for (let i = 0; i < device.storage.length; i++) {
        const k = device.storage.key(i)!;
        again.storage.setItem(k, device.storage.getItem(k)!);
      }
      again.storage.setItem(`pingolin.circle_refresh_records.${a.uid}`, stale);
      for (const v of [1, 2, 3]) again.give(next, v);
      const offered = copy(next).signed().slice(1);
      expect(rowsOf(again.import(next, members, true, { records: offered }))).toContainEqual([3, 'waiting', 'recordMissing']);
      expect(again.kept()!.history['2'].wire).toBeUndefined();
      expect(stateOf(again.import(next, members, true, { records: fromV2 }), 3)).toEqual(['accepted', 'none']);
    }
  });

  it('v2_a_steps_wire_is_kept_bound_and_read_fail_closed', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    // Kept, and read back with its step, with its format (the web keeps the
    // wire inside its step: it binds to no other chain value).
    const device = storedDevice(a, h, members);
    const step = device.kept()!.history['2'];
    expect([step.wire, step.format ?? 1]).toEqual([hex(h.wire(2)), 1]);
    device.reload();
    const next = h.clone();
    next.format = 2;
    next.rotate('rotation', a, all4(next, a, b, c, d));
    device.give(next, 3);
    expect(stateOf(device.import(next, members, true, { records: next.signed().slice(2) }), 3), 'v3 links v2 by the kept wire, served nothing below').toEqual(['accepted', 'none']);
    // One that doesn't read: the circle waits, latched, as for any part of its
    // kept state that doesn't read; the entry is never written over.
    for (const garble of [(s: Record<string, unknown>) => { s.wire = 'zz'; }, (s: Record<string, unknown>) => { s.format = 3; }, (s: Record<string, unknown>) => { s.format = 1; }]) {
      const kept = storedDevice(a, h, members);
      const key = `pingolin.circle_refresh_records.${a.uid}`;
      const blob = JSON.parse(kept.storage.getItem(key)!) as Record<string, { history: Record<string, Record<string, unknown>> }>;
      garble(blob[CIRCLE].history['2']);
      const text = JSON.stringify(blob);
      kept.storage.setItem(key, text);
      kept.reload();
      const report = kept.import(h, members);
      expect(report.forked).toBe(true);
      expect(kept.sealing()).toBeNull();
      expect(kept.storage.getItem(key), 'never written over').toBe(text);
    }
  });

  it('v2_a_head_is_compared_in_its_own_format_and_only_with_what_is_known_here', () => {
    // A format-1 head (an older build's) is compared with the record's chain
    // value, a format-2 head with the wire of the copy this browser took;
    // after a reload from a state kept before format 2, with no record held
    // yet, nothing is compared: never a fork on that alone.
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const signedHead = (format: RecordFormat, chain: Uint8Array): MemberHead => ({ userId: a.uid, ...a.signHead(CIRCLE, 2, chain, a.sk, format) });
    for (const [head, forks] of [
      [signedHead(2, h.wire(2)), false],
      [signedHead(2, new Uint8Array(32).fill(0x77)), true],
      [signedHead(2, h.chain(2)), true],
      [signedHead(1, h.chain(2)), false],
      [signedHead(1, new Uint8Array(32).fill(0x77)), true],
    ] as const) {
      const [device] = deviceAt(b, a, h, members, [2]);
      const report = device.import(h, members, true, { heads: [head] });
      expect(report.forked, JSON.stringify(report.versions)).toBe(forks);
    }
    const device = storedDevice(a, h, members);
    keptBeforeFormat2(device);
    device.reload();
    const none = device.import(h, members, true, { records: [], heads: [signedHead(2, new Uint8Array(32).fill(0x77))] });
    expect(none.forked).toBe(false);
    // The head record served again: its wire is known, and the head a fork.
    expect(device.import(h, members, true, { heads: [signedHead(2, new Uint8Array(32).fill(0x77))] }).forked).toBe(true);
  });
});

describe('format 2 on the web: the rules around the SDK\'s tests (check order, heads by format, the first record)', () => {
  it('a misattributed record under a plain member\'s code is rejected as MISATTRIBUTED, never for its removal, and nothing counts: on a judging browser and in a first browser\'s prefix (the SDK\'s order)', () => {
    const [a, b, c, d, h0] = four();
    const members = fourMembers(a, b, c, d);
    h0.format = 2;
    // v3 under B's code (a plain member), removing D, signed with the admin C's key.
    h0.rotate('rotation', b, all4(h0, a, b, c, d, { d: ['removed', 'member'] }));
    const h = resigned(h0, 3, c);
    const [judging, report] = deviceAt(a, a, h, members, [2, 3]);
    expect(stateOf(report, 3)).toEqual(['rejected', 'misattributed']);
    expect(judging.eligible(members, d).eligible, 'a plain member\'s code removes nobody').toBe(true);
    // The same chain for a first browser, with a record after it: the prefix judges it.
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const first = new Device(b);
    for (const v of [1, 2, 3, 4]) first.give(h, v);
    const prefix = first.import(h, members);
    expect(rowsOf(prefix)).toContainEqual([3, 'rejected', 'misattributed']);
    expect(stateOf(prefix, 4)[0]).toBe('accepted');
    expect(first.eligible(members, d).eligible).toBe(true);
  });

  it('a first record signed with another member\'s key is never passed over as MISATTRIBUTED: it waits', () => {
    const [a, b, c, d] = four();
    const members = fourMembers(a, b, c, d);
    const genesis = resigned(History.genesis(a, 2), 1, c);
    const device = new Device(b);
    device.give(genesis, 1);
    expect(stateOf(device.import(genesis, members), 1)).toEqual(['waiting', 'signature']);
    // As the start of a first browser's prefix too, with a format-2 record after it.
    const withGenesis = resigned(History.genesis(a, 2), 1, c);
    withGenesis.rotate('rotation', a, all4(withGenesis, a, b, c, d));
    const first = new Device(b);
    for (const v of [1, 2]) first.give(withGenesis, v);
    const report = first.import(withGenesis, members);
    expect(rowsOf(report), 'it waits at v1: nothing taken, nothing passed over').toEqual([[1, 'waiting', 'signature']]);
    expect(first.sealing()).toBeNull();
  });

  it('in a first browser\'s prefix too, a format-1 misattribution is passed over only before a format-2 record (the SDK\'s judge_prefix)', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const eject = h.clone();
    eject.rotate('rotation', a, all4(eject, a, b, c, d, { d: ['removed', 'member'] }));
    const misattributed = resigned(eject, 3, c);
    for (const [format, want] of [[1, [3, 'waiting', 'signature']], [2, [3, 'rejected', 'misattributed']]] as const) {
      const next = misattributed.clone();
      next.format = format;
      next.rotate('repair', a, all4(next, a, b, c, d, { d: ['removed', 'member'] }));
      const first = new Device(b);
      for (const v of [1, 2, 3, 4]) first.give(next, v);
      const report = first.import(next, members);
      expect(rowsOf(report), `a format-${format} record after it: ${JSON.stringify(report.versions)}`).toContainEqual(want);
      expect(report.versions.some((r) => r.version === 4 && r.state === 'accepted'), `format ${format}: v4 taken`).toBe(format === 2);
    }
  });

  it('a first browser\'s prefix never goes on through a format going down: the run breaks there, and what links it is never taken', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.format = 2;
    h.rotate('rotation', a, all4(h, a, b, c, d));
    // v4 by C in format 1 (linking v3's chain value), and v5 by C in format 1 linking v4.
    h.format = 1;
    h.rotate('rotation', c, all4(h, a, b, c, d));
    h.rotate('rotation', c, all4(h, a, b, c, d));
    const first = new Device(b);
    for (const v of [1, 2, 3, 4, 5]) first.give(h, v);
    const report = first.import(h, members);
    expect(rowsOf(report)).toContainEqual([4, 'rejected', 'structure']);
    expect(report.versions.some((r) => r.version === 5), JSON.stringify(report.versions)).toBe(false);
    expect(first.sealing()).toBe(3);
  });

  it('a step keeps the first wire it took: a copy served later never replaces it (the SDK\'s note_step)', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.format = 2;
    h.rotate('rotation', a, all4(h, a, b, c, d));
    // A fresh install of A on its own format-1 head at v3, served v3 with a spoiled signature: taken on the account's word.
    const spoiled = h.clone();
    const [w3, s3] = spoiled.records.get(3)!;
    spoiled.records.set(3, [w3, s3.map((x, i) => (i === 7 ? x ^ 1 : x))]);
    const fresh = new Device(a);
    for (const v of [2, 3]) fresh.give(h, v);
    fresh.import(spoiled, members, true, { ownHead: a.signHead(CIRCLE, 3, h.chain(3)) });
    expect(fresh.kept()!.history['3'].wire, 'the copy taken').toBe(hex(spoiled.wire(3)));
    // The real copy served afterwards: the step keeps the first wire.
    fresh.import(h, members);
    expect(fresh.kept()!.history['3'].wire).toBe(hex(spoiled.wire(3)));
  });

  it('two candidates above a head whose wire isn\'t known: the format-2 one can\'t be judged, so neither wins, whatever the format-1 one is', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = storedDevice(a, h, members);
    keptBeforeFormat2(device);
    device.reload();
    const two = h.clone();
    two.format = 2;
    two.rotate('rotation', a, all4(two, a, b, c, d));
    const one = h.clone();
    one.keys.set(3, new Uint8Array(32).fill(0x3f));
    one.rotate('rotation', c, all4(one, a, b, c, d));
    device.give(two, 3);
    // An import that serves nothing: the circle's secret is derived in this load, the head's wire still not known.
    expect(device.import(two, members, true, { records: [] }).versions).toEqual([]);
    const report = device.import(two, members, true, { records: [...two.signed().slice(2), ...one.signed().slice(2)] });
    expect([report.forked, rowsOf(report)], JSON.stringify(report.versions)).toEqual([true, [[3, 'waiting', 'fork']]]);
  });

  it('this account\'s own head in format 2 is compared with the wire of the copy taken: the same, no fork; another, a fork', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.format = 2;
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const [same] = deviceAt(a, a, h, members, [2, 3]);
    expect(same.import(h, members, true, { ownHead: a.signHead(CIRCLE, 3, h.wire(3), a.sk, 2) }).forked).toBe(false);
    const [other] = deviceAt(a, a, h, members, [2, 3]);
    expect(other.import(h, members, true, { ownHead: a.signHead(CIRCLE, 3, h.chain(3), a.sk, 2) }).forked, 'the chain value in a format-2 head').toBe(true);
  });

  it('a fresh install takes the chain up to its own format-2 head by the account\'s word; a format-2 head naming another copy forks it', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.format = 2;
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const fresh = new Device(a);
    for (const v of [2, 3]) fresh.give(h, v);
    const report = fresh.import(h, members, true, { ownHead: a.signHead(CIRCLE, 3, h.wire(3), a.sk, 2) });
    expect([report.forked, stateOf(report, 3)]).toEqual([false, ['accepted', 'none']]);
    const spoiled = new Device(a);
    for (const v of [2, 3]) spoiled.give(h, v);
    const copy = resigned(h, 3, a.withSigningSeed(0x5d));
    expect(spoiled.import(h, members, true, { ownHead: a.signHead(CIRCLE, 3, copy.wire(3), a.sk, 2) }).forked).toBe(true);
  });

  it('no head is published while the head\'s wire isn\'t known (a state kept before format 2); once its record is served again, the format-2 head goes', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const device = storedDevice(a, h, members);
    keptBeforeFormat2(device);
    device.reload();
    expect(device.import(h, members, true, { records: [] }).versions).toEqual([]);
    expect(device.records.ownHeadToPublish(CIRCLE, null), 'its wire isn\'t known here').toBeNull();
    device.import(h, members);
    const head = decodeHead(device.records.ownHeadToPublish(CIRCLE, null)!);
    expect([head.format, head.version, hex(head.chain)]).toEqual([2, 2, hex(h.wire(2))]);
  });
});

// ---------------------------------------------------------------------------
// This account's key pairs from before a password reset
// ---------------------------------------------------------------------------

describe('this account\'s own records from before a password reset, by the key pairs it restored (its own code, by commitment only; never a head, never another member)', () => {
  type Pair = { sharing: Uint8Array; signing: Uint8Array };
  /** X before its reset, X after it (the same id, new keys), and X's old pair as a restore brings it back. */
  const xBeforeAndAfter = (): [Acct, Acct, Pair] => {
    const x = new Acct(0x31);
    return [x, x.reset(0x39, 0x3a), { sharing: x.sharing, signing: x.signing }];
  };
  /** A fresh profile of `who` (nothing kept), holding `keys` of `h`, with `pairs` restored. */
  const freshProfile = (who: Acct, h: History, pairs: Pair[], keys = [1]): Device => {
    const device = new Device(who);
    device.pairs = pairs;
    for (const v of keys) device.give(h, v);
    return device;
  };
  const rowsAt = (report: RefreshRecordsReport, version: number) => report.versions.filter((r) => r.version === version).map((r) => [r.state, r.problem]);
  /** Served one by one: v1 alone (taken as the first record), then the chain, so each later record is judged for whom it includes too. */
  const oneByOne = (device: Device, h: History, members: Member[]): RefreshRecordsReport => {
    expect(stateOf(device.import(h, members, true, { records: h.signed().slice(0, 1) }), 1)).toEqual(['accepted', 'none']);
    return device.import(h, members);
  };

  it('a fresh profile, its lone genesis from before the reset, and the restored pair: v1 is taken and sealed under', () => {
    const [x, xNew, pair] = xBeforeAndAfter();
    const h = History.genesis(x);
    const device = freshProfile(xNew, h, [pair]);
    const report = device.import(h, [xNew.member({ listedRole: 'owner' })]);
    expect(stateOf(report, 1)).toEqual(['accepted', 'none']);
    expect(device.sealing()).toBe(1);
  });

  it('the same with nothing restored waits SignerUnknown, as before', () => {
    const [x, xNew] = xBeforeAndAfter();
    const h = History.genesis(x);
    const device = freshProfile(xNew, h, []);
    expect(stateOf(device.import(h, [xNew.member({ listedRole: 'owner' })]), 1)).toEqual(['waiting', 'signerUnknown']);
    expect(device.sealing()).toBeNull();
  });

  it('a pair whose commitment the entry doesn\'t name matches nothing', () => {
    const [x, xNew] = xBeforeAndAfter();
    const h = History.genesis(x);
    const device = freshProfile(xNew, h, [{ sharing: x.sharing, signing: new Acct(0x32).signing }]);
    expect(stateOf(device.import(h, [xNew.member({ listedRole: 'owner' })]), 1)).toEqual(['waiting', 'signerUnknown']);
    expect(device.sealing()).toBeNull();
  });

  it('the pair stands for this account\'s code only: another id with exactly those keys is matched by nobody, as signer or as an entry', () => {
    const [x, xNew, pair] = xBeforeAndAfter();
    const w = x.withUid('0e0e0e0e-0000-4000-8000-00000000000e');
    // W's genesis, made with the keys X had: not this account's code.
    const hw = History.genesis(w);
    const one = freshProfile(xNew, hw, [pair]);
    expect(stateOf(one.import(hw, [xNew.member()]), 1), 'signer').toEqual(['waiting', 'signerUnknown']);
    // Y's v2 includes W, committed to X's old keys: matched to nobody, with the pair as without
    // it.
    const y = new Acct(0x41);
    const h = History.genesis(y);
    h.rotate('rotation', y, [h.entry(y, 'included', 'owner'), h.entry(xNew, 'included', 'member'), h.entry(w, 'included', 'member')]);
    const members = [y.member({ listedRole: 'owner' }), xNew.member({ statements: [y.invite(xNew, 1)] })];
    for (const pairs of [[pair], []]) {
      const device = freshProfile(xNew, h, pairs, [1, 2]);
      expect(stateOf(oneByOne(device, h, members), 2), `entries, ${pairs.length} pair(s)`).toEqual(['rejected', 'r2UnmatchedEntry']);
    }
  });

  it('Y\'s rotation that first includes X through an invitation binding X\'s OLD keys is taken: X is judged on the pair\'s keys', () => {
    const [x, xNew, pair] = xBeforeAndAfter();
    const y = new Acct(0x41);
    const h = History.genesis(y);
    h.rotate('rotation', y, [h.entry(y, 'included', 'owner'), h.entry(x, 'included', 'member')]);
    const members = [y.member({ listedRole: 'owner' }), xNew.member({ statements: [y.invite(x, 1)] })];
    const withPair = freshProfile(xNew, h, [pair], [1, 2]);
    expect(stateOf(oneByOne(withPair, h, members), 2)).toEqual(['accepted', 'none']);
    expect(withPair.sealing()).toBe(2);
    const without = freshProfile(xNew, h, [], [1, 2]);
    expect(stateOf(oneByOne(without, h, members), 2), 'without the pair: unmatched, as before').toEqual(['rejected', 'r2UnmatchedEntry']);
  });

  it('served one by one, a later record continuing X\'s old commitment is taken (the chain counts it, on the pair\'s keys)', () => {
    const [x, xNew, pair] = xBeforeAndAfter();
    const y = new Acct(0x41);
    const h = History.genesis(y);
    h.rotate('rotation', y, [h.entry(y, 'included', 'owner'), h.entry(x, 'included', 'member')]);
    const members = [y.member({ listedRole: 'owner' }), xNew.member({ statements: [y.invite(x, 1)] })];
    const device = freshProfile(xNew, h, [pair], [1, 2]);
    expect(stateOf(oneByOne(device, h, members), 2)).toEqual(['accepted', 'none']);
    h.rotate('rotation', y, [h.entry(y, 'included', 'owner'), h.entry(x, 'included', 'member')]);
    device.give(h, 3);
    expect(stateOf(device.import(h, members), 3)).toEqual(['accepted', 'none']);
    expect(device.sealing()).toBe(3);
  });

  it('never a head: this account\'s head signed with its OLD key is ignored, pair or not (nothing is taken on its word)', () => {
    const [x, xNew, pair] = xBeforeAndAfter();
    const [y, z] = [new Acct(0x41), new Acct(0x42)];
    const h = History.genesis(y);
    h.rotate('rotation', y, [h.entry(y, 'included', 'owner'), h.entry(z, 'included', 'member')]);
    const members = [y.member({ listedRole: 'owner' }), z.member({ confirmed: false }), xNew.member()];
    const oldKeyHead = x.signHead(CIRCLE, 2, h.chain(2));
    for (const pairs of [[pair], []]) {
      const device = freshProfile(xNew, h, pairs, [1, 2]);
      const report = device.import(h, members, true, { ownHead: oldKeyHead });
      expect(report.headConfirmedMembers, `${pairs.length} pair(s): the old key's head vouches for nobody`).toEqual([]);
    }
  });

  it('a head re-signed with the NEW key over the lone genesis from before the reset: v1 opens with the pair; without it nothing is sealed', () => {
    const [x, xNew, pair] = xBeforeAndAfter();
    const h = History.genesis(x);
    const newKeyHead = xNew.signHead(CIRCLE, 1, h.chain(1));
    const members = [xNew.member({ listedRole: 'owner' })];
    const withPair = freshProfile(xNew, h, [pair]);
    withPair.import(h, members, true, { ownHead: newKeyHead });
    expect(withPair.sealing(), 'verified here by the pair').toBe(1);
    const without = freshProfile(xNew, h, []);
    without.import(h, members, true, { ownHead: newKeyHead });
    expect(without.sealing(), 'taken on the account\'s word, opened by nothing verified here').toBeNull();
  });

  it('a kept head whose own record from before the reset nothing verified vouches once the pair is restored, and opens at the next import', () => {
    const [x, xNew, pair] = xBeforeAndAfter();
    const h = History.genesis(x);
    const members = [xNew.member({ listedRole: 'owner' })];
    const device = freshProfile(xNew, h, []);
    device.import(h, members, true, { ownHead: xNew.signHead(CIRCLE, 1, h.chain(1)) });
    expect(device.sealing(), 'taken on the account\'s word, unverified').toBeNull();
    // The restore: the pair, then a new page load and its import (S is derived in it).
    device.pairs = [pair];
    device.reload();
    device.import(h, members);
    expect(device.sealing()).toBe(1);
  });

  it('two records for one version, one of them this account\'s own from before the reset: judged by the pair (the other refused), never left unjudged', () => {
    const [x, xNew, pair] = xBeforeAndAfter();
    const y = new Acct(0x41);
    const h = History.genesis(x);
    const other = h.clone();
    // Names nobody named before it: refused for its structure.
    other.rotate('rotation', y, [other.entry(y, 'included', 'owner')]);
    h.rotate('rotation', x, [h.entry(x, 'included', 'owner')]);
    const members = [xNew.member({ listedRole: 'owner' }), y.member()];
    const device = freshProfile(xNew, h, [pair], [1, 2]);
    expect(stateOf(device.import(h, members, true, { records: h.signed().slice(0, 1) }), 1)).toEqual(['accepted', 'none']);
    const report = device.import(h, members, true, { records: [...h.signed(), other.signed()[1]] });
    expect(report.forked, JSON.stringify(report.versions)).toBe(false);
    expect(rowsAt(report, 2)).toContainEqual(['accepted', 'none']);
    expect(device.sealing()).toBe(2);
  });

  it('with this account\'s row unconfirmed (only the stand-in signing key loaded), the pair is not used', () => {
    const [x, xNew, pair] = xBeforeAndAfter();
    const h = History.genesis(x);
    const device = freshProfile(xNew, h, [pair]);
    expect(stateOf(device.import(h, [xNew.member({ listedRole: 'owner', confirmed: false })], false), 1)).toEqual(['waiting', 'signerUnknown']);
  });

  it('the other readers are unchanged: a pair is never kept as vouched keys, eligibility reads the list alone, and a signature by the old key is no misattribution to this account', () => {
    const [x, xNew, pair] = xBeforeAndAfter();
    // R1a's genesis, taken by the pair, keeps no vouched keys for this account's code.
    const h = History.genesis(x);
    const device = freshProfile(xNew, h, [pair]);
    device.import(h, [xNew.member({ listedRole: 'owner' })]);
    expect(device.kept()?.facts[hex(h.code(x))]?.vouched, 'never vouched by a pair').toBeUndefined();
    // Eligibility: on R1e's chain, this account's is the same with the pair as
    // without it.
    const y = new Acct(0x41);
    const hy = History.genesis(y);
    hy.rotate('rotation', y, [hy.entry(y, 'included', 'owner'), hy.entry(x, 'included', 'member')]);
    const members = [y.member({ listedRole: 'owner' }), xNew.member({ statements: [y.invite(x, 1)] })];
    const taken = freshProfile(xNew, hy, [pair], [1, 2]);
    expect(stateOf(oneByOne(taken, hy, members), 2)).toEqual(['accepted', 'none']);
    const withPair = taken.eligible(members, xNew);
    taken.pairs = [];
    expect(taken.eligible(members, xNew), 'E never reads the pair').toEqual(withPair);
    // A format-2 record by Y signed with X's old key: it waits (signature), never a misattribution
    // to X.
    const h2 = History.genesis(y, 2);
    h2.rotate('rotation', Acct.from(y.uid, x.sk, y.signing, y.sharing), [h2.entry(y, 'included', 'owner'), h2.entry(xNew, 'included', 'member')]);
    const listed2 = [y.member({ listedRole: 'owner' }), xNew.member({ statements: [y.invite(xNew, 1)] })];
    const dev2 = freshProfile(xNew, h2, [pair], [1, 2]);
    expect(stateOf(oneByOne(dev2, h2, listed2), 2)).toEqual(['waiting', 'signature']);
  });

  it('X removed, then re-admitted by an admission binding X\'s OLD keys and included again before the reset: on a fresh profile with the pair, the re-inclusion is taken', () => {
    const [x, xNew, pair] = xBeforeAndAfter();
    const y = new Acct(0x41);
    const h = History.genesis(y);
    h.rotate('rotation', y, [h.entry(y, 'included', 'owner'), h.entry(x, 'included', 'member')]);
    h.rotate('rotation', y, [h.entry(y, 'included', 'owner'), h.entry(x, 'removed', 'member')]);
    h.rotate('rotation', y, [h.entry(y, 'included', 'owner'), h.entry(x, 'included', 'member')]);
    const members = [y.member({ listedRole: 'owner' }), xNew.member({ statements: [y.invite(x, 1), y.admit(x, 3)] })];
    // A first device judges the chain as a prefix, a removed member included again too
    // (lib/refreshRules judgePrefix).
    const prefix: Served[] = [...h.records].sort(([a], [b]) => a - b).map(([v, [wire, signature]]) => [v, wire, signature, recordChain(wire)]);
    const judgeAll = (own?: OwnPrevious) => judgePrefix(uuidToBytes(CIRCLE), h.secret, anchorCheckOf(h.records.get(1)![0]), prefix, members, false, NOW, new Map(), own);
    const withPair = judgeAll({ row: members[1], pairs: [pair] });
    expect(withPair.rows, 'the re-inclusion is taken').toEqual([]);
    expect(withPair.head?.version).toBe(4);
    const without = judgeAll();
    expect(without.rows.map((r) => [r.version, r.state, r.problem]), 'without the pair: refused by U4, as before').toEqual([[4, 'rejected', 'r2NotAllowed']]);
    expect(without.head?.version).toBe(3);
    // And on the engine: a fresh profile with the pair takes v4.
    const device = freshProfile(xNew, h, [pair], [1, 2, 3, 4]);
    expect(stateOf(device.import(h, members), 4)).toEqual(['accepted', 'none']);
  });
});

// ---------------------------------------------------------------------------
// A head taken as the reference: its key not held here (the SDK's five cases)
// ---------------------------------------------------------------------------

describe('a head taken without opening it, above the version sealed under, holds every seal', () => {
  /** B's browser at v2, and A's eject of D (v3) served intact. */
  const ejectServed = (): [Device, History, Member[]] => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(b, a, h, members, [2]);
    expect(device.sealing(), 'before: v2').toBe(2);
    h.rotate('rotation', a, all4(h, a, b, c, d, { d: ['removed', 'member'] }));
    return [device, h, members];
  };

  it('v3\'s key withheld, v3 is the reference: nothing is sealed (never v2, which D holds), and every key still reads', () => {
    const [device, h, members] = ejectServed();
    expect(stateOf(device.import(h, members), 3)).toEqual(['reference', 'none']);
    expect(device.sealing()).toBeNull();
    expect(device.keys.versions(), 'reads keep every key').toEqual([1, 2]);
  });

  it('v3\'s key then stored by the app\'s path (keyArrived → acceptReferenceWithKey): v3 accepted and sealed under, not behind', () => {
    const [device, h, members] = ejectServed();
    device.import(h, members);
    device.give(h, 3);
    device.records.acceptReferenceWithKey(CIRCLE, 3);
    expect(device.sealing()).toBe(3);
  });

  it('a prefix taken on the account\'s own head whose head record doesn\'t verify here: nothing is sealed (not the version below)', () => {
    const [a, b, c, d, h] = four();
    h.rotate('rotation', c, all4(h, a, b, c, d));
    const members = [a.member({ listedRole: 'owner' }), b.member({ statements: [a.invite(b, 1)] }), c.member({ confirmed: false, listedRole: 'admin' }), d.member({ statements: [a.invite(d, 1)] })];
    const device = new Device(a);
    for (const v of [1, 2, 3]) device.give(h, v);
    const report = device.import(h, members, true, { ownHead: a.signHead(CIRCLE, 3, h.chain(3)) });
    expect(stateOf(report, 3)).toEqual(['reference', 'none']);
    expect(device.sealing()).toBeNull();
  });

  it('from a reference head (v3\'s key not held) an owner\'s eject from below still builds; then its own change above the head seals under its version', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    // C's v3 carries the owner pending, so A's floor stays v2.
    h.rotate('rotation', c, rows(h, [[a, 'pending', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin'], [d, 'included', 'member']]));
    const [device, report] = deviceAt(a, a, h, members, [2]);
    expect(stateOf(report, 3)).toEqual(['reference', 'none']);
    expect(device.sealing(), 'behind').toBeNull();
    // The from-below eject is allowed and builds, linking down to v2.
    expect(device.records.fromBelowAllowed(CIRCLE, 3)).toBe(true);
    const built = device.build('rotation', [[a, 'included'], [b, 'included'], [c, 'included'], [d, 'removed']], members);
    expect([built.version, built.linkTo]).toEqual([4, 2]);
    // Taken by the server, its own record above the head is sealed under.
    device.took(built);
    expect(device.sealing()).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// A signer's own reset: the record waits for its admission of its new keys
// ---------------------------------------------------------------------------

describe('a record whose only refused entry is its own signer\'s waits, and is judged again', () => {
  /** B's browser at v2 with A's old keys; then A resets and rotates v3 with its new keys, signed with its new key. */
  const afterAReset = (extra: (h: History) => RecordEntry[] = () => []) => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const [device] = deviceAt(b, a, h, members, [2]);
    const aNew = a.reset(0xa9, 0xaa);
    h.rotate('rotation', aNew, [...all4(h, aNew, b, c, d), ...extra(h)]);
    device.give(h, 3);
    // B's person answered "It's them": A listed and confirmed with its new keys, pinned here (so
    // its own admission, once served, is kept at the member read: lib/refreshMembers).
    const confirmedNew = (statements: HeldStatement[] = []) => [aNew.member({ listedRole: 'owner', statements }), ...members.slice(1)];
    return { a, b, c, d, h, aNew, device, confirmedNew };
  };

  it('the signer\'s new keys confirmed here and no admission of them yet: its record waits (not rejected, no repair due), nothing sealed', () => {
    const { h, device, confirmedNew } = afterAReset();
    expect(stateOf(device.import(h, confirmedNew()), 3)).toEqual(['waiting', 'r2NotAllowed']);
    expect(device.sealing()).toBeNull();
  });

  it('then its own admission of the new keys served in its row: the same record is taken', () => {
    const { h, aNew, device, confirmedNew } = afterAReset();
    expect(stateOf(device.import(h, confirmedNew()), 3)).toEqual(['waiting', 'r2NotAllowed']);
    expect(stateOf(device.import(h, confirmedNew([aNew.admit(aNew, 2)])), 3)).toEqual(['accepted', 'none']);
    expect(device.sealing()).toBe(3);
  });

  it('another member\'s entry not allowed, the signer\'s own allowed: rejected', () => {
    const newcomer = new Acct(0x6e);
    const { h, aNew, device, confirmedNew } = afterAReset((hh) => [hh.entry(newcomer, 'included', 'member')]);
    expect(stateOf(device.import(h, [...confirmedNew([aNew.admit(aNew, 2)]), newcomer.member()]), 3)).toEqual(['rejected', 'r2NotAllowed']);
  });

  it('the signer\'s own entry and another\'s both not allowed: rejected', () => {
    const newcomer = new Acct(0x6e);
    const { h, device, confirmedNew } = afterAReset((hh) => [hh.entry(newcomer, 'included', 'member')]);
    expect(stateOf(device.import(h, [...confirmedNew(), newcomer.member()]), 3)).toEqual(['rejected', 'r2NotAllowed']);
  });

  it('a signer found by a restored pair, not a row: its own entry not allowed rejects, as before', () => {
    const x = new Acct(0x31);
    const xNew = x.reset(0x39, 0x3a);
    const y = new Acct(0x41);
    const h = History.genesis(y);
    // X, before its reset and never let in, signs v2 including itself.
    h.rotate('rotation', x, [h.entry(y, 'included', 'owner'), h.entry(x, 'included', 'member')]);
    const members = [y.member({ listedRole: 'owner' }), xNew.member()];
    const device = new Device(xNew);
    device.pairs = [{ sharing: x.sharing, signing: x.signing }];
    device.give(h, 1);
    device.give(h, 2);
    expect(stateOf(device.import(h, members, true, { records: h.signed().slice(0, 1) }), 1)).toEqual(['accepted', 'none']);
    expect(stateOf(device.import(h, members), 2)).toEqual(['rejected', 'r2NotAllowed']);
  });

  it('an ADMIN found only by a restored pair (two resets: its record made with the keys of the first), its own entry the only one not allowed: rejected, it doesn\'t wait', () => {
    const x1 = new Acct(0x31);
    const x2 = x1.reset(0x35, 0x36);
    const x3 = x1.reset(0x39, 0x3a);
    const y = new Acct(0x41);
    const h = History.genesis(y);
    h.rotate('rotation', y, [h.entry(y, 'included', 'owner'), h.entry(x1, 'included', 'admin')]);
    h.rotate('rotation', x2, [h.entry(y, 'included', 'owner'), h.entry(x2, 'included', 'admin')]);
    const members = [y.member({ listedRole: 'owner' }), x3.member({ listedRole: 'admin', statements: [y.invite(x1, 1)] })];
    const device = new Device(x3);
    device.pairs = [{ sharing: x1.sharing, signing: x1.signing }, { sharing: x2.sharing, signing: x2.signing }];
    for (const v of [1, 2, 3]) device.give(h, v);
    expect(stateOf(device.import(h, members, true, { records: h.signed().slice(0, 1) }), 1)).toEqual(['accepted', 'none']);
    const report = device.import(h, members);
    expect(stateOf(report, 2)).toEqual(['accepted', 'none']);
    expect(stateOf(report, 3)).toEqual(['rejected', 'r2NotAllowed']);
  });

  it('an ejected member\'s own record, its own entry the only one not allowed: rejected, it doesn\'t wait (not an owner or admin in the chain)', () => {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    // A ejects D (v3); D, still on B's list, then signs v4 including itself.
    h.rotate('rotation', a, all4(h, a, b, c, d, { d: ['removed', 'member'] }));
    h.rotate('rotation', d, all4(h, a, b, c, d));
    const [, report] = deviceAt(b, a, h, members, [2, 3, 4]);
    expect(stateOf(report, 3)).toEqual(['accepted', 'none']);
    expect(stateOf(report, 4)).toEqual(['rejected', 'r2NotAllowed']);
  });

  it('an admission of the new keys by ANOTHER owner or admin counts as before', () => {
    const { c, h, aNew, device, confirmedNew } = afterAReset();
    expect(stateOf(device.import(h, confirmedNew([c.admit(aNew, 2)])), 3)).toEqual(['accepted', 'none']);
  });
});

describe('this account\'s own browser after its reset: its builder waits for its own admission, served', () => {
  it('after the reset, the restored pair takes its own records; its builder refuses until its own admission is served in its row, then builds', () => {
    const [a, b, c, d, h] = four();
    const aNew = a.reset(0xa9, 0xaa);
    const device = new Device(aNew);
    device.pairs = [{ sharing: a.sharing, signing: a.signing }];
    device.give(h, 1);
    device.give(h, 2);
    const others = fourMembers(a, b, c, d).slice(1);
    const own = (statements: HeldStatement[] = []) => [aNew.member({ listedRole: 'owner', statements }), ...others];
    // A fresh profile takes the chain as a first device does (its structure, links and signatures,
    // by the pair for its own records).
    device.import(h, own());
    expect(device.sealing()).toBe(2);
    const plan: Array<[Acct, EntryState]> = [[aNew, 'included'], [b, 'included'], [c, 'included'], [d, 'included']];
    expect(device.eligible(own(), aNew).eligible, 'its records name its old keys').toBe(false);
    expect(() => device.build('rotation', plan, own()), 'refused until its own admission is served').toThrow(/not eligible here/);
    const served = own([aNew.admit(aNew, 2)]);
    expect(device.eligible(served, aNew)).toMatchObject({ eligible: true, basis: 'admission' });
    expect(device.build('rotation', plan, served).version).toBe(3);
  });

});

// ---------------------------------------------------------------------------
// A record served again once its signer is confirmed opens the reference
// ---------------------------------------------------------------------------

describe('a record at or below the head that verifies only when served again opens then: never left below the head for good', () => {
  it('a reference whose signer is confirmed later opens when served again with S known, and when not served again', () => {
    for (const reServed of [true, false]) {
      const [a, b, c, d, h] = four();
      h.rotate('rotation', c, all4(h, a, b, c, d));
      const unconfirmedC = [a.member({ listedRole: 'owner' }), b.member({ statements: [a.invite(b, 1)] }), c.member({ confirmed: false, listedRole: 'admin' }), d.member({ statements: [a.invite(d, 1)] })];
      const device = new Device(a);
      for (const v of [1, 2, 3]) device.give(h, v);
      // Taken on the account's own head's word: C's v3, unverified here, opens nothing, so nothing
      // is sealed.
      device.import(h, unconfirmedC, true, { ownHead: a.signHead(CIRCLE, 3, h.chain(3)) });
      expect(device.sealing(), 'behind: v3 the reference above v2').toBeNull();
      const confirmed = fourMembers(a, b, c, d);
      if (reServed) {
        // A new page load where S is derived before its import (the roster pass reads eligibility
        // first), so the re-served v3 verifies in the run itself.
        device.reload();
        expect(device.records.refreshEligibility(CIRCLE, confirmed, 'include', NOW).ok).toBe(true);
        device.import(h, confirmed);
      } else {
        // The same page load, nothing served: the held record is checked again against the members now.
        device.import(h, confirmed, true, { records: [] });
      }
      expect(device.sealing(), reServed ? 'served again' : 'not served again').toBe(3);
    }
  });

  it('the restore after the first import, in the same page load: all re-served, the own pre-reset genesis opens (sealing at the head, not behind)', () => {
    const x = new Acct(0x31);
    const xNew = x.reset(0x39, 0x3a);
    const h = History.genesis(x);
    const members = [xNew.member({ listedRole: 'owner' })];
    const device = new Device(xNew);
    device.give(h, 1);
    device.import(h, members, true, { ownHead: xNew.signHead(CIRCLE, 1, h.chain(1)) });
    expect(device.sealing(), 'taken on the account\'s word, unverified').toBeNull();
    device.pairs = [{ sharing: x.sharing, signing: x.signing }];
    device.import(h, members);
    expect(device.sealing()).toBe(1);
  });

  it('the restore, then a reload with S derived before the import and all re-served: sealing at the head', () => {
    const x = new Acct(0x31);
    const xNew = x.reset(0x39, 0x3a);
    const h = History.genesis(x);
    const members = [xNew.member({ listedRole: 'owner' })];
    const device = new Device(xNew);
    device.give(h, 1);
    device.import(h, members, true, { ownHead: xNew.signHead(CIRCLE, 1, h.chain(1)) });
    expect(device.sealing()).toBeNull();
    device.pairs = [{ sharing: x.sharing, signing: x.signing }];
    device.reload();
    expect(device.records.refreshEligibility(CIRCLE, members, 'include', NOW).ok).toBe(true);
    device.import(h, members);
    expect(device.sealing()).toBe(1);
  });
});

describe('the ML-DSA halves beside records, heads and statements', () => {
  beforeAll(async () => {
    await ensureMlDsa();
  });
  const rootOf = (n: number) => new Uint8Array(32).fill(n);
  const keyOf = (root: Uint8Array) => mlDsaPublicKey(deriveMlDsaSeed(root));
  const halfBy = (root: Uint8Array, digest: Uint8Array) => mlDsaSign(deriveMlDsaSeed(root), digest);
  const spoil = (half: Uint8Array) => {
    const out = new Uint8Array(half);
    out[3] ^= 1;
    return out;
  };

  it("a record's half is checked under its signer's pinned key: a good one reads as none, a spoilt one as a bad signature", () => {
    const text = readFileSync(resolve(__dirname, '__vectors__', 'refresh_record_v1.txt'), 'utf8');
    const v: Record<string, string> = {};
    for (const line of text.split('\n')) {
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf('=');
      v[line.slice(0, i)] = line.slice(i + 1);
    }
    const who = (n: string): Member => ({
      userId: v[`${n}_user_id`], uid: uuidToBytes(v[`${n}_user_id`]), sharing: unhex(v[`${n}_sharing_pk`]), signing: unhex(v[`${n}_signing_pk`]),
      confirmed: true, listed: true, listedRole: 'member', statements: [], personConfirmedKeys: false, serverSaysKeyless: false,
    });
    const served: SignedRecord[] = [1, 2, 3, 4].map((i) => ({ wire: unhex(v[`r${i}_record_wire`]), signature: unhex(v[`r${i}_signature`]) }));
    const links = ([[2, 1], [3, 2], [4, 2]] as const).map(([f, t]) => ({
      from_version: f, to_version: t, encrypted_key: v[`link_${f}_${t}_encrypted_key`], nonce: v[`link_${f}_${t}_nonce`],
    }));
    const circle = v.circle_id;
    const accounts = ['A', 'C', 'D'].map(who);
    // r3's signer by its Ed25519 signature, and a reader that is someone else.
    const signedDigest3 = parseWire(served[2].wire).signedDigest;
    const signer = accounts.find((m) => sodium.crypto_sign_verify_detached(served[2].signature, signedDigest3, m.signing))!;
    const reader = [...accounts].reverse().find((m) => m.userId !== signer.userId)!;
    const root = rootOf(0x77);
    const half = halfBy(root, signedDigest3);
    const run = (records: SignedRecord[], pinned: boolean) => {
      installStorage();
      const keys = new MemKeys();
      keys.addVerified(circle, 4, unhex(v.key_v4));
      const mldsa: MlDsaKeys = {
        pinned: (_c, userId, signing) => (pinned && userId === signer.userId && sodium.memcmp(signing, signer.signing) ? keyOf(root) : null),
        own: () => null,
      };
      const engine = new RefreshRecords(reader.userId, keys, () => reader.signing, () => [], mldsa);
      const report = engine.importRecords(circle, records, links, accounts.map((m) => ({ ...m })), true, null, [], NOW);
      return { versions: report.versions, sealing: engine.sealingVersion(circle) };
    };
    const withHalf = (h: Uint8Array) => served.map((r, i) => (i === 2 ? { ...r, signatureMldsa: h } : r));
    const badSignature = served.map((r, i) => (i === 2 ? { ...r, signature: spoil(r.signature) } : r));

    const asServed = run(served, true);
    const asBadSignature = run(badSignature, true);
    expect(asBadSignature).not.toEqual(asServed);
    expect(run(withHalf(half), true), 'a good half reads as no half').toEqual(asServed);
    expect(run(withHalf(spoil(half)), true), 'a spoilt half reads as a signature that fails').toEqual(asBadSignature);
    expect(run(withHalf(spoil(half)), false), 'no ML-DSA key pinned: the Ed25519 half decides').toEqual(asServed);
  });

  it('an invitation counts only with a half that verifies under its signer\'s key (here this account\'s own)', () => {
    const [a, b, c, d] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xd1)];
    const h = History.genesis(a);
    h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin']]));
    const root = rootOf(0x55);
    const paired = (spoilt: boolean): Member[] => [...fourMembers(a, b, c, d).slice(0, 3), d.member()].map((m) => ({
      ...m,
      statements: m.statements.map((st) => {
        const half = halfBy(root, membershipStatementDigest(st.bytes));
        return { ...st, signatureMldsa: spoilt ? spoil(half) : half };
      }),
    }));
    const judge = (members: Member[]) => {
      const genesisOnly = History.genesis(a);
      genesisOnly.links = [];
      const owner = new Device(a, { pinned: () => null, own: () => keyOf(root) });
      owner.give(h, 1);
      owner.import(genesisOnly, members);
      owner.give(h, 2);
      return stateOf(owner.import(h, members, false), 2);
    };
    expect(judge(paired(false))).toEqual(['accepted', 'none']);
    expect(judge(paired(true)), 'as with no invitations').toEqual(['waiting', 'r2NotAllowed']);
  });

  it("a head's half is checked under its signer's key: the account's own head, and a member's", () => {
    // The account's own head vouches for B only when its half verifies under its own key.
    const [a, b, x] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xe1)];
    const h = History.genesis(a);
    h.rotate('rotation', a, [h.entry(a, 'included', 'owner'), h.entry(b, 'included', 'member'), h.entry(x, 'included', 'member')]);
    const members = [a.member({ listedRole: 'owner' }), b.member({ confirmed: false }), x.member()];
    const rootA = rootOf(0x31);
    const ownHead = a.signHead(CIRCLE, 2, h.chain(2));
    const ownWith = (half: Uint8Array) => {
      installStorage();
      const device = new Device(a, { pinned: () => null, own: () => keyOf(rootA) });
      device.give(h, 2);
      return device.import(h, members, true, { ownHead: { ...ownHead, signatureMldsa: half } }).headConfirmedMembers;
    };
    const ownHalf = halfBy(rootA, headDigest(ownHead.head));
    expect(ownWith(ownHalf)).toContain(b.uid);
    expect(ownWith(spoil(ownHalf)), 'a spoilt half: no head of its own').not.toContain(b.uid);

    // A member's head that contradicts the chain forks it, unless its half fails under their key.
    const [a4, b4, c4, d4, h4] = four();
    const four4 = fourMembers(a4, b4, c4, d4);
    const one = h4.clone();
    one.rotate('rotation', a4, all4(one, a4, b4, c4, d4));
    const two = h4.clone();
    two.rotate('rotation', c4, all4(two, a4, b4, c4, d4));
    const rootB = rootOf(0x32);
    const theirs = b4.signHead(CIRCLE, 3, two.chain(3));
    const theirHalf = halfBy(rootB, headDigest(theirs.head));
    const forks = (half: Uint8Array) => {
      installStorage();
      const knowsB: MlDsaKeys = { pinned: (_c, userId) => (userId === b4.uid ? keyOf(rootB) : null), own: () => null };
      const [device] = deviceAt(a4, a4, one, four4, [2, 3], knowsB);
      return device.import(one, four4, true, { heads: [{ userId: b4.uid, ...theirs, signatureMldsa: half }] }).forked;
    };
    expect(forks(theirHalf)).toBe(true);
    expect(forks(spoil(theirHalf)), 'a head whose half fails is no evidence').toBe(false);
  });
});

describe("a member held to pairs", () => {
  beforeAll(async () => {
    await ensureMlDsa();
  });
  const rootOf = (n: number) => new Uint8Array(32).fill(n);
  const keyOf = (root: Uint8Array) => mlDsaPublicKey(deriveMlDsaSeed(root));
  const halfBy = (root: Uint8Array, digest: Uint8Array) => mlDsaSign(deriveMlDsaSeed(root), digest);
  /** What a browser that has kept `who`'s statement checks under: the ML-DSA key `root` gives, kept with it. Nothing else pinned. */
  const keeping = (who: Acct, root: Uint8Array): MlDsaKeys => ({
    pinned: () => null,
    own: () => null,
    held: (_circle, userId, signing) => (userId === who.uid && sodium.memcmp(signing, who.signing) ? { key: keyOf(root) } : null),
  });
  /** `who`'s head at `version` of `h`, in `format`: a pair with `root`, on another chain with `chain`. */
  const headAt = (h: History, format: RecordFormat, who: Acct, version: number, root: Uint8Array | null, chain?: Uint8Array): MemberHead => {
    const signed = who.signHead(CIRCLE, version, chain ?? (format === 2 ? h.wire(version) : h.chain(version)), undefined, format);
    return { userId: who.uid, ...signed, ...(root ? { signatureMldsa: halfBy(root, headDigest(signed.head)) } : {}) };
  };

  it.each([2, 1] as const)('a record of theirs counts as a pair, or under their own paired head (format %i)', (format) => {
    // v1 and v2 are the owner's; v3 is the admin C's, v4 the owner's again.
    const [a, b, c, d, atV2] = four();
    const members = fourMembers(a, b, c, d);
    const h = atV2.clone();
    h.format = format;
    h.rotate('rotation', c, all4(h, a, b, c, d));
    h.rotate('rotation', a, all4(h, a, b, c, d));
    const [cRoot, aRoot] = [rootOf(0x3c), rootOf(0x3a)];
    // B's browser at v2, holding the keys of v3 and v4; `kept`: C's statement kept there.
    const reader = (kept: boolean) => {
      installStorage();
      const [device] = deviceAt(b, a, atV2, members, [2], kept ? keeping(c, cRoot) : undefined);
      device.give(h, 3);
      device.give(h, 4);
      return device;
    };
    const judged = (device: Device, records: SignedRecord[], heads: MemberHead[]) => {
      const report = device.import(h, members, true, { records, heads });
      return { v3: stateOf(report, 3), sealing: device.sealing() };
    };
    const served = h.signed();
    const withHalf = (root: Uint8Array) => served.map((r, i) => (i === 2 ? { ...r, signatureMldsa: halfBy(root, h.records.get(3)![0].signedDigest) } : r));
    const head = (who: Acct, version: number, root: Uint8Array | null, chain?: Uint8Array) => headAt(h, format, who, version, root, chain);

    // Nothing kept for C: as before.
    const taken = judged(reader(false), served, []);
    expect(taken).toEqual({ v3: ['accepted', 'none'], sealing: 4 });
    // Kept. With no half and no head of theirs the chain waits at v3.
    const waits = judged(reader(true), served, []);
    expect(waits.v3).toEqual(['waiting', 'signature']);
    expect(waits.sealing, 'nothing is sealed under a version above one that waits').not.toBe(4);
    // As a pair under the kept key it counts; a half by another key is a signature that fails.
    expect(judged(reader(true), withHalf(cRoot), []), 'a pair').toEqual(taken);
    expect(judged(reader(true), withHalf(rootOf(0x99)), []), "another key's half").toEqual(waits);
    // No half, under C's own paired head: at the record, or above it.
    expect(judged(reader(true), served, [head(c, 3, cRoot)]), 'their paired head at it').toEqual(taken);
    expect(judged(reader(true), served, [head(c, 4, cRoot)]), 'their paired head above it').toEqual(taken);
    // Not under a head that is no pair, one below the record, one on another chain, one whose
    // half is another key's, or another member's paired head.
    const not: Array<[MemberHead, string]> = [
      [head(c, 4, null), 'a head with one half'],
      [head(c, 2, cRoot), 'a head below the record'],
      [head(c, 4, cRoot, new Uint8Array(32).fill(0x5f)), 'a head on another chain'],
      [head(c, 4, rootOf(0x99)), "a head whose half is another key's"],
      [head(a, 4, aRoot), "another member's head"],
    ];
    for (const [theirs, why] of not) expect(judged(reader(true), served, [theirs]), why).toEqual(waits);
    // The wait ends when their head is served: the same browser, asked again.
    const device = reader(true);
    expect(judged(device, served, [])).toEqual(waits);
    expect(judged(device, served, [head(c, 4, cRoot)]), 'judged again with their head').toEqual(taken);
  });

  it('a browser that passed the record before it kept the statement does not go back', () => {
    const [a, b, c, d, atV2] = four();
    const members = fourMembers(a, b, c, d);
    const h = atV2.clone();
    h.format = 2;
    h.rotate('rotation', c, all4(h, a, b, c, d));
    h.rotate('rotation', a, all4(h, a, b, c, d));
    installStorage();
    // The statement is kept only after the first import: the lookup answers from `kept`.
    let kept = false;
    const later: MlDsaKeys = {
      pinned: () => null,
      own: () => null,
      held: (_circle, userId) => (kept && userId === c.uid ? { key: keyOf(rootOf(0x3c)) } : null),
    };
    const [device] = deviceAt(b, a, atV2, members, [2], later);
    device.give(h, 3);
    device.give(h, 4);
    expect(stateOf(device.import(h, members), 3)).toEqual(['accepted', 'none']);
    kept = true;
    const again = device.import(h, members);
    expect(again.versions.filter((row) => row.state === 'waiting'), 'nothing below its head is judged again').toEqual([]);
    expect(device.sealing()).toBe(4);
  });

  it('a paired head vouches only along the links as served', () => {
    const [a, b, c, d, h] = four();
    h.format = 2;
    for (const signer of [c, a, a]) h.rotate('rotation', signer, all4(h, a, b, c, d));
    // v3 is C's; v4 and v5 the owner's.
    const head = (version: number, chain?: Uint8Array, format: RecordFormat = 2) =>
      ({ format, circleId: uuidToBytes(CIRCLE), userId: uuidToBytes(c.uid), version, chain: chain ?? h.wire(version) });
    const all = h.records;
    expect(headVouches(all, head(5), 3)).toBe(true);
    expect(headVouches(all, head(5), 5), 'the record it is at').toBe(true);
    expect(headVouches(all, head(3), 3)).toBe(true);
    expect(headVouches(all, head(3), 4), 'a head below the record').toBe(false);
    expect(headVouches(all, head(5, new Uint8Array(32).fill(7)), 3), 'another chain value').toBe(false);
    // v4 not served: the head does not reach v3.
    const gap = new Map(all);
    gap.delete(4);
    expect(headVouches(gap, head(5), 3)).toBe(false);
    // Another v4 than the one v5 links (its signature changed): the link from v5 breaks.
    const spoilt = (version: number) => {
      const other = new Map(all);
      const [wire, signature] = other.get(version)!;
      const changed = new Uint8Array(signature);
      changed[3] ^= 1;
      other.set(version, [wire, changed]);
      return other;
    };
    expect(headVouches(spoilt(4), head(5), 3)).toBe(false);
    expect(headVouches(spoilt(3), head(5), 3), "a format-2 link names the record's signature too").toBe(false);
    // A head in format 1 names the body alone: it is not the chain value of a format-2 head.
    expect(headVouches(all, head(5, undefined, 1), 3)).toBe(false);
    expect(headVouches(all, head(5, h.chain(5), 1), 3), "the body's chain value, as a format-1 head signs it").toBe(true);
  });

  it('an invitation of theirs counts only as a pair', () => {
    const [a, b, c, d] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1), new Acct(0xd1)];
    const h = History.genesis(a);
    h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin']]));
    const aRoot = rootOf(0x55);
    // The owner's records are pairs here, so only the invitations are in question.
    const paired = (history: History) => history.signed().map((r) => ({ ...r, signatureMldsa: halfBy(aRoot, parseWire(r.wire).signedDigest) }));
    const list = (): Member[] => [...fourMembers(a, b, c, d).slice(0, 3), d.member()];
    const invitations = (root: Uint8Array | null): Member[] => list().map((m) => ({
      ...m,
      statements: m.statements.map((st) => (root ? { ...st, signatureMldsa: halfBy(root, membershipStatementDigest(st.bytes)) } : st)),
    }));
    const noneHeld = (): Member[] => list().map((m) => ({ ...m, statements: [] }));
    // B's browser, at the genesis first: v2 is then judged above its head, by the invitations held.
    const judge = (kept: boolean, members: Member[]) => {
      installStorage();
      const genesisOnly = History.genesis(a);
      genesisOnly.links = [];
      const device = new Device(b, kept ? keeping(a, aRoot) : undefined);
      device.give(h, 1);
      expect(stateOf(device.import(genesisOnly, members, true, { records: paired(genesisOnly) }), 1)[0]).toBe('accepted');
      device.give(h, 2);
      return stateOf(device.import(h, members, true, { records: paired(h) }), 2);
    };
    const baseline = judge(false, invitations(null));
    expect(baseline[0], "nothing kept: the owner's invitations count with one half").toBe('accepted');
    expect(judge(true, invitations(aRoot)), 'kept: as pairs they count').toEqual(baseline);
    // With one half they are no evidence: the record is judged as with no invitations held.
    const without = judge(true, noneHeld());
    expect(without[0]).not.toBe('accepted');
    expect(judge(false, noneHeld())).toEqual(without);
    expect(judge(true, invitations(null)), 'kept: one half').toEqual(without);
    expect(judge(true, invitations(rootOf(0x99))), "kept: another key's half").toEqual(without);
  });

  it('a head of theirs is a head only as a pair', () => {
    // A member's head that contradicts the chain forks it. From a member held to pairs it does
    // only as a pair; with one half it is no head at all.
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    const one = h.clone();
    one.rotate('rotation', a, all4(one, a, b, c, d));
    const two = h.clone();
    two.rotate('rotation', c, all4(two, a, b, c, d));
    const bRoot = rootOf(0x32);
    const theirs = b.signHead(CIRCLE, 3, two.chain(3));
    const half = halfBy(bRoot, headDigest(theirs.head));
    const forks = (keys: MlDsaKeys | undefined, signatureMldsa?: Uint8Array) => {
      installStorage();
      const [device] = deviceAt(a, a, one, members, [2, 3], keys);
      return device.import(one, members, true, { heads: [{ userId: b.uid, ...theirs, ...(signatureMldsa ? { signatureMldsa } : {}) }] }).forked;
    };
    expect(forks(undefined), 'nothing kept: the Ed25519 half decides').toBe(true);
    expect(forks(keeping(b, bRoot), half), 'kept: a pair').toBe(true);
    expect(forks(keeping(b, bRoot)), 'kept: one half is no head').toBe(false);
    expect(forks(keeping(b, bRoot), halfBy(rootOf(0x99), headDigest(theirs.head))), "kept: another key's half").toBe(false);
  });

  it("this account's own records, on a new browser, count under its own paired head once its statement is kept", () => {
    const [a, b, c] = [new Acct(0xa1), new Acct(0xb1), new Acct(0xc1)];
    const h = History.genesis(a);
    h.rotate('rotation', a, rows(h, [[a, 'included', 'owner'], [b, 'included', 'member'], [c, 'included', 'admin']]));
    const d = new Acct(0xd1);
    const members: Member[] = [...fourMembers(a, b, c, d).slice(0, 3)];
    const aRoot = rootOf(0x55);
    const ownKept: MlDsaKeys = { pinned: () => null, own: () => keyOf(aRoot), ownHeld: () => true };
    const fresh = (ownHead?: SignedHead) => {
      installStorage();
      const device = new Device(a, ownKept);
      device.give(h, 2);
      const report = device.import(h, members, true, ownHead ? { ownHead } : {});
      return report.versions.map((row) => [row.version, row.state]);
    };
    const waits = fresh();
    expect(waits.some(([, state]) => state === 'waiting'), JSON.stringify(waits)).toBe(true);
    expect(waits.some(([, state]) => state === 'accepted'), JSON.stringify(waits)).toBe(false);
    const oneHalf = a.signHead(CIRCLE, 2, h.chain(2));
    expect(fresh(oneHalf), 'its own head with one half is no head').toEqual(waits);
    const taken = fresh({ ...oneHalf, signatureMldsa: halfBy(aRoot, headDigest(oneHalf.head)) });
    expect(taken.some(([, state]) => state === 'waiting'), JSON.stringify(taken)).toBe(false);
    expect(taken.some(([version, state]) => version === 2 && state !== 'waiting'), JSON.stringify(taken)).toBe(true);
  });
});

describe("the sweep: this account's own head, served back as a pair", () => {
  beforeAll(async () => {
    await ensureMlDsa();
  });
  const rootOf = (n: number) => new Uint8Array(32).fill(n);
  const keyOf = (root: Uint8Array) => mlDsaPublicKey(deriveMlDsaSeed(root));
  const halfBy = (root: Uint8Array, digest: Uint8Array) => mlDsaSign(deriveMlDsaSeed(root), digest);
  const ROOT = rootOf(0x5a);
  /**
   * A's browser at four()'s v3 (records in `format`), with A's own ML-DSA key. `hold()`: from
   * then on its own statement is kept here (it took the chain before, as an account that
   * publishes has).
   */
  function atV3(format: RecordFormat = 2, ownHead?: SignedHead) {
    const [a, b, c, d, h] = four();
    const members = fourMembers(a, b, c, d);
    h.format = format;
    h.rotate('rotation', a, all4(h, a, b, c, d));
    let held = false;
    const mldsa: MlDsaKeys = { pinned: () => null, own: () => keyOf(ROOT), ownHeld: () => held };
    const [device] = deviceAt(a, a, h, members, [2, 3], mldsa);
    const report = device.import(h, members, true, ownHead ? { ownHead } : {});
    return { a, b, c, d, h, members, device, report, hold: () => { held = true; } };
  }
  /** A's head at `version`, in `format`: with one half, or as a pair by `root`. */
  const headAt = (a: Acct, h: History, version: number, format: RecordFormat, root: Uint8Array | null, chain?: Uint8Array): SignedHead => {
    const signed = a.signHead(CIRCLE, version, chain ?? (format === 2 ? h.wire(version) : h.chain(version)), undefined, format);
    return { ...signed, ...(root ? { signatureMldsa: halfBy(root, headDigest(signed.head)) } : {}) };
  };

  it.each([2, 1] as const)('a head served with one half at the chain\'s head goes again as the SAME bytes (format %i), so the server lets it gain its half', (format) => {
    const { a, h, device } = atV3();
    const oneHalf = headAt(a, h, 3, format, null);
    // As before the sweep: a head that verifies at the head's version is left alone.
    expect(device.records.ownHeadToPublish(CIRCLE, oneHalf)).toBeNull();
    // In the sweep: the served bytes themselves, whatever their format.
    expect(hex(device.records.ownHeadToPublish(CIRCLE, oneHalf, true)!)).toBe(hex(oneHalf.head));
    // Once it is served back as a pair there is nothing to publish.
    expect(device.records.ownHeadToPublish(CIRCLE, headAt(a, h, 3, format, ROOT), true)).toBeNull();
  });

  it('an account held to pairs is read the same way without being asked: the pass stays on after it publishes', () => {
    const { a, h, device, hold } = atV3();
    const oneHalf = headAt(a, h, 3, 1, null);
    expect(device.records.ownHeadToPublish(CIRCLE, oneHalf), 'before its statement is kept').toBeNull();
    hold();
    expect(hex(device.records.ownHeadToPublish(CIRCLE, oneHalf)!)).toBe(hex(oneHalf.head));
    expect(device.records.ownHeadToPublish(CIRCLE, headAt(a, h, 3, 1, ROOT))).toBeNull();
  });

  it('a one-half head below the chain\'s head, under another key or for another chain is not signed again: the head this browser took goes', () => {
    const { a, h, device } = atV3();
    const own = hex(encodeHead({ format: 2, circleId: uuidToBytes(CIRCLE), userId: uuidToBytes(a.uid), version: 3, chain: h.wire(3) }));
    expect(hex(device.records.ownHeadToPublish(CIRCLE, headAt(a, h, 2, 2, null), true)!), 'an older head').toBe(own);
    const underOldKey = a.signHead(CIRCLE, 3, h.chain(3), new Acct(0x01).sk);
    expect(hex(device.records.ownHeadToPublish(CIRCLE, underOldKey, true)!), 'signed before a password reset').toBe(own);
    // A head whose half does not verify is no pair, and is not this browser's to replace: its own head goes (the server keeps the stored one).
    const spoilt = headAt(a, h, 3, 2, rootOf(0x99));
    expect(hex(device.records.ownHeadToPublish(CIRCLE, spoilt, true)!), "another key's half").toBe(own);
  });

  it('where the head stands: paired only at the chain\'s head, on this chain, with a half under this account\'s key', () => {
    const { a, h, device } = atV3();
    const state = (served: SignedHead | null) => device.records.ownHeadState(CIRCLE, served);
    expect(state(null)).toBe('unpaired');
    expect(state(headAt(a, h, 3, 2, null)), 'one half').toBe('unpaired');
    expect(state(headAt(a, h, 3, 2, ROOT))).toBe('paired');
    expect(state(headAt(a, h, 3, 1, ROOT)), 'a format-1 head as a pair').toBe('paired');
    expect(state(headAt(a, h, 2, 2, ROOT)), 'a pair below the head').toBe('unpaired');
    expect(state(headAt(a, h, 3, 2, rootOf(0x99))), "another key's half").toBe('unpaired');
    expect(state(headAt(a, h, 3, 2, ROOT, new Uint8Array(32).fill(0x3d))), 'another chain').toBe('unpaired');
    const anothers = new Acct(0xb1).signHead(CIRCLE, 3, h.wire(3), undefined, 2);
    expect(state({ ...anothers, signatureMldsa: halfBy(ROOT, headDigest(anothers.head)) }), "another account's head").toBe('unpaired');
    expect(device.records.ownHeadState('e0e0e0e0-2222-4333-8444-555555555555', null), 'a circle without records').toBe('no-chain');
  });

  it('not at its head: before this load\'s import, while forked, and while a version waits', () => {
    const { a, h, device } = atV3();
    const paired = headAt(a, h, 3, 2, ROOT);
    device.reload();
    expect(device.records.ownHeadState(CIRCLE, paired), 'not imported in this load').toBe('not-at-head');

    const [a0] = four();
    const divergent = a0.signHead(CIRCLE, 3, new Uint8Array(32).fill(0x3d));
    const forked = atV3(2, divergent);
    expect(forked.report.forked).toBe(true);
    expect(forked.device.records.ownHeadState(CIRCLE, headAt(forked.a, forked.h, 3, 2, ROOT))).toBe('not-at-head');

    // v4 is the admin C's, with one half; this browser has kept C's statement, so v4 waits.
    const [oa, ob, oc, od, oh] = four();
    const members = fourMembers(oa, ob, oc, od);
    oh.format = 2;
    oh.rotate('rotation', oa, all4(oh, oa, ob, oc, od));
    const mldsa: MlDsaKeys = {
      pinned: () => null,
      own: () => keyOf(ROOT),
      held: (_circle, userId, signing) => (userId === oc.uid && sodium.memcmp(signing, oc.signing) ? { key: keyOf(rootOf(0x3c)) } : null),
    };
    const [waiting] = deviceAt(oa, oa, oh, members, [2, 3], mldsa);
    expect(waiting.records.ownHeadState(CIRCLE, headAt(oa, oh, 3, 2, ROOT))).toBe('paired');
    oh.rotate('rotation', oc, all4(oh, oa, ob, oc, od));
    waiting.give(oh, 4);
    const report = waiting.import(oh, members);
    expect(stateOf(report, 4)).toEqual(['waiting', 'signature']);
    expect(waiting.records.ownHeadState(CIRCLE, headAt(oa, oh, 3, 2, ROOT)), 'a version waits above the head').toBe('not-at-head');
  });
});

describe('from the first paired record on, a seal needs its half', () => {
  beforeAll(async () => {
    await ensureMlDsa();
  });
  const rootOf = (n: number) => new Uint8Array(32).fill(n);
  const keyOfRoot = (root: Uint8Array) => mlDsaPublicKey(deriveMlDsaSeed(root));

  it('P is the lowest accepted version whose record\'s half verified here; nothing else sets it, and it is kept', () => {
    const text = readFileSync(resolve(__dirname, '__vectors__', 'refresh_record_v1.txt'), 'utf8');
    const v: Record<string, string> = {};
    for (const line of text.split('\n')) {
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf('=');
      v[line.slice(0, i)] = line.slice(i + 1);
    }
    const who = (n: string): Member => ({
      userId: v[`${n}_user_id`], uid: uuidToBytes(v[`${n}_user_id`]), sharing: unhex(v[`${n}_sharing_pk`]), signing: unhex(v[`${n}_signing_pk`]),
      confirmed: true, listed: true, listedRole: 'member', statements: [], personConfirmedKeys: false, serverSaysKeyless: false,
    });
    const served: SignedRecord[] = [1, 2, 3, 4].map((i) => ({ wire: unhex(v[`r${i}_record_wire`]), signature: unhex(v[`r${i}_signature`]) }));
    const links = ([[2, 1], [3, 2], [4, 2]] as const).map(([f, t]) => ({
      from_version: f, to_version: t, encrypted_key: v[`link_${f}_${t}_encrypted_key`], nonce: v[`link_${f}_${t}_nonce`],
    }));
    const circle = v.circle_id;
    const accounts = ['A', 'C', 'D'].map(who);
    const root = rootOf(0x77);
    const run = (paired: number, pinned: boolean) => {
      installStorage();
      const digest = parseWire(served[paired].wire).signedDigest;
      const signer = accounts.find((m) => sodium.crypto_sign_verify_detached(served[paired].signature, digest, m.signing))!;
      const reader = [...accounts].reverse().find((m) => m.userId !== signer.userId)!;
      const keys = new MemKeys();
      keys.addVerified(circle, 4, unhex(v.key_v4));
      const mldsa: MlDsaKeys = { pinned: (_c, userId) => (pinned && userId === signer.userId ? keyOfRoot(root) : null), own: () => null };
      const engine = new RefreshRecords(reader.userId, keys, () => reader.signing, () => [], mldsa);
      const records = served.map((r, i) => (i === paired ? { ...r, signatureMldsa: mlDsaSign(deriveMlDsaSeed(root), digest) } : r));
      engine.importRecords(circle, records, links, accounts.map((m) => ({ ...m })), true, null, [], NOW);
      return { engine, reload: () => new RefreshRecords(reader.userId, keys, () => reader.signing, () => [], mldsa) };
    };
    const { engine, reload } = run(3, true);
    expect(engine.pairsFrom(circle)).toBe(4);
    expect(reload().pairsFrom(circle), 'kept, and read back by a new page').toBe(4);
    expect(run(2, true).engine.pairsFrom(circle), 'a record this browser did not take sets nothing').toBeNull();
    expect(run(3, false).engine.pairsFrom(circle), 'a half under no key known here sets nothing').toBeNull();
  });

  it('a circle this browser creates with a paired genesis requires halves from version 1; one without, not', () => {
    const a = new Acct(0xa1);
    for (const paired of [true, false]) {
      installStorage();
      const device = new Device(a);
      const material = { ...genesisMaterialOf(a, keyOf(1)), ...(paired ? { signMldsa: (d: Uint8Array) => mlDsaSign(deriveMlDsaSeed(rootOf(0x41)), d) } : {}) };
      const built = genesisOn(device, { material });
      expect(!!built.signatureMldsa).toBe(paired);
      device.keys.addVerified(CIRCLE, 1, keyOf(1));
      expect(device.records.takeGenesis(CIRCLE, built)).toBe(true);
      expect(device.records.pairsFrom(CIRCLE)).toBe(paired ? 1 : null);
    }
  });
});
