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

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { createHash } from 'crypto';
import sodiumInit from 'libsodium-wrappers-sumo';
import { initCrypto, membershipStatementDigest } from './crypto';
import { encodeStatement, type MembershipStatement } from './membershipStatement';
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
  recordDigest,
  recordWireChain,
  signedDigest,
  uuidToBytes,
  wireBytes,
  type ChainRole,
  type EntryState,
  type WireRecord,
} from './refreshRecord';
import { readStatement, type ChainLink, type ListedMember, type RecordProblem, type RecordVersionState } from './refreshRules';
import { RefreshRecords, type KeyStore, type RefreshRecordsReport, type SignedHead, type SignedRecord } from './refreshImport';
import { buildGenesis, type BuiltKind, type BuiltRecord, type PlannedEntry } from './refreshBuild';

/**
 * Records the web's builder made (lib/refreshBuild, through the engine), for
 * the SDK's importer to take: a rotation (with the owner's role change), a
 * departure fill (a fresh install on its own head's word), a repair on a
 * rejected tip carrying an unmatched listed newcomer pending, and a
 * transition. In the files' usual key=value shape, with every statement, key,
 * link and head an importer needs. This test makes them from fixed inputs
 * (Ed25519 and the tags are deterministic), checks the web's importer takes
 * them as each file's header says, and pins them by sha256. GEN_WEB_VECTORS=1
 * writes them instead.
 */

const VECTORS = resolve(__dirname, '__vectors__');
const CHAIN_FILE = 'refresh_record_v1_web_built.txt';
const TRANSITION_FILE = 'refresh_record_v1_web_built_transition.txt';
const EJECTS_FILE = 'refresh_record_v1_web_built_ejects.txt';
const V2_FILE = 'refresh_record_v2_web_built.txt';
const V2_SWITCH_FILE = 'refresh_record_v2_web_built_switch.txt';
const PINNED: Record<string, string> = {
  [CHAIN_FILE]: '1dd3d15fe2f82d8d47e0c779b10a5d866544568d2fa57130265aa374da213ca5',
  [TRANSITION_FILE]: '03adb4768f1c554c75a7b0cc821e58f8956c3f6ea40621f4405575174d32fdd9',
  [EJECTS_FILE]: 'ad551c43f328417a41197e60ded1aad9a25977a06be1ed3b93557db77f51d1d3',
  [V2_FILE]: '39596b840795250e399694390222f918a322e093742fc0f7d26ab01967d147a2',
  [V2_SWITCH_FILE]: '12d0e532f78a357b20261ac4c62da4aab414eca2d57c21492e0021bb845b7a3d',
};

let sodium: typeof sodiumInit;
beforeAll(async () => {
  await sodiumInit.ready;
  sodium = sodiumInit;
  await initCrypto();
});

const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
/** 32 bytes counting up from `start`. */
const seq = (start: number) => Uint8Array.from({ length: 32 }, (_, i) => (start + i * 7) & 255);
const NOW = 1_795_300_000;

/** The web's keys for one browser (lib/crypto's KeyStore, in memory). */
class Keys implements KeyStore {
  readonly map = new Map<number, Uint8Array>();
  constructor(private readonly circle: string) {}
  held(circleId: string): Array<[number, Uint8Array]> {
    return circleId.toLowerCase() === this.circle ? [...this.map].filter(([v]) => v >= 1) : [];
  }
  drop(_c: string, version: number): boolean {
    return this.map.delete(version);
  }
  addVerified(_c: string, version: number, key: Uint8Array): boolean {
    if (this.map.has(version)) return false;
    this.map.set(version, key);
    return true;
  }
}

interface Acct {
  name: string;
  userId: string;
  seed: Uint8Array;
  signingPk: Uint8Array;
  signingSk: Uint8Array;
  sharingPk: Uint8Array;
}

function accounts(specs: Array<[string, string, number]>): Acct[] {
  return specs.map(([name, userId, s]) => {
    const seed = seq(s);
    const pair = sodium.crypto_sign_seed_keypair(seed);
    return { name, userId, seed, signingPk: pair.publicKey, signingSk: pair.privateKey, sharingPk: sodium.crypto_scalarmult_base(seq(s + 101)) };
  });
}

/** A kind-1 invitation of `subject` by `signer`, with a fixed id: hex bytes and signature. */
function invitation(circle: string, signer: Acct, subject: Acct, atVersion: number, issuedAt: number, id: string) {
  const fields: MembershipStatement = {
    kind: 1,
    circleId: circle,
    statementId: id,
    signerUserId: signer.userId,
    issuedAt,
    expiresAt: issuedAt + 7 * 24 * 60 * 60,
    atVersion,
    subjectUserId: subject.userId,
    subjectSharingKeyHex: toHex(subject.sharingPk),
    subjectSigningKeyHex: toHex(subject.signingPk),
  };
  const bytes = encodeStatement(fields);
  return { hex: toHex(bytes), signature: toHex(sodium.crypto_sign_detached(membershipStatementDigest(bytes), signer.signingSk)) };
}

type Statement = ReturnType<typeof invitation>;

/** `a` on a browser's list: confirmed with its keys unless said otherwise. */
function listed(a: Acct, role: ChainRole, statements: Statement[] = [], opts: { confirmed?: boolean; listed?: boolean } = {}): ListedMember {
  return {
    userId: a.userId,
    uid: uuidToBytes(a.userId),
    sharing: a.sharingPk,
    signing: a.signingPk,
    confirmed: opts.confirmed ?? true,
    listed: opts.listed ?? true,
    listedRole: role,
    statements: statements.map((s) => readStatement(s.hex, s.signature)!),
    personConfirmedKeys: false,
    serverSaysKeyless: false,
  };
}

/** A key chain link: the older key sealed under the newer one, with a fixed nonce. */
function link(from: number, to: number, fromKey: Uint8Array, toKey: Uint8Array): ChainLink {
  const nonce = fill(24, ((from << 4) | to) & 255);
  return { from_version: from, to_version: to, nonce: toHex(nonce), encrypted_key: toHex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(toKey, null, null, nonce, fromKey)) };
}

/**
 * A browser of `me`: its keys and its records engine, over its own
 * localStorage (in memory; in place for every call, so two browsers never
 * share one). `reload()`: a new page load over the same storage and keys.
 */
function browser(me: Acct, circle: string, keys: Record<number, Uint8Array>) {
  const backing = new Map<string, string>();
  const storage: Storage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
  };
  const use = () => { (globalThis as { localStorage?: Storage }).localStorage = storage; };
  use();
  const store = new Keys(circle);
  for (const [v, k] of Object.entries(keys)) store.addVerified(circle, Number(v), k);
  let engine = new RefreshRecords(me.userId, store, () => me.signingPk);
  return {
    store,
    get engine() {
      use();
      return engine;
    },
    reload(): void {
      use();
      engine = new RefreshRecords(me.userId, store, () => me.signingPk);
    },
    import(records: SignedRecord[], links: ChainLink[], members: ListedMember[], ownHead: SignedHead | null = null): RefreshRecordsReport {
      use();
      return engine.importRecords(circle, records, links, members, true, ownHead, [], NOW);
    },
    /**
     * The builder's record (format 2). `asV1`: as the web wrote it before the
     * switch, for the v1 files (`inFormat1`): `prev` the chain value of the
     * record it goes on (null for a transition).
     */
    build(kind: BuiltKind, planned: PlannedEntry[], members: ListedMember[], newKey: Uint8Array, asV1?: { prev: Uint8Array | null }): BuiltRecord {
      use();
      const built = engine.prepareRecordedRotation({
        circleId: circle,
        sender: me.userId,
        kind,
        planned,
        listed: members,
        rosterComplete: true,
        material: {
          ownSharing: me.sharingPk,
          ownSigning: me.signingPk,
          keyTag: (digest) => keyTag(newKey, digest),
          sign: (digest) => sodium.crypto_sign_detached(digest, me.signingSk),
        },
        now: NOW,
      });
      expect(built.wire.body.format, 'every record the builder writes is in format 2').toBe(2);
      return asV1 ? inFormat1(built, asV1.prev, newKey, store.map.get(built.linkTo), me.signingSk) : built;
    },
  };
}

/**
 * The builder's record as the web wrote it before the switch to format 2:
 * the same body in format 1, linked by the chain value of the record it goes
 * on (`prev`; a transition links nothing), its tags and signature made again
 * with the same keys. So the v1 web-built files keep their locked bytes, and
 * the builder's entries are still checked against them byte for byte.
 */
function inFormat1(built: BuiltRecord, prev: Uint8Array | null, newKey: Uint8Array, anchorKey: Uint8Array | undefined, signingSk: Uint8Array): BuiltRecord {
  const body = encodeBody({ ...built.wire.body, format: 1, prevChain: prev ?? built.wire.body.prevChain });
  const digest = recordDigest(body);
  const tag = keyTag(newKey, digest);
  const anchor = built.wire.anchorTag ? anchorTag(anchorKey!, digest) : undefined;
  const wire = parseWire(new Uint8Array([...body, ...tag, ...(anchor ?? [])]));
  return { ...built, wire, signature: sodium.crypto_sign_detached(wire.signedDigest, signingSk) };
}

const signedOf = (w: WireRecord, signature: Uint8Array): SignedRecord => ({ wire: wireBytes(w), signature });
const plan = (rows: Array<[Acct, EntryState, ChainRole?]>): PlannedEntry[] => rows.map(([a, state, role]) => ({ userId: a.userId, state, ...(role ? { role } : {}) }));
const stateOf = (report: RefreshRecordsReport, version: number): [RecordVersionState, RecordProblem] => {
  const row = report.versions.find((r) => r.version === version);
  if (!row) throw new Error(`v${version} not in ${JSON.stringify(report.versions)}`);
  return [row.state, row.problem];
};

function memberLines(ms: Acct[]): string[] {
  return ms.flatMap((m) => [
    `${m.name}_user_id=${m.userId}`,
    `${m.name}_signing_seed=${toHex(m.seed)}`,
    `${m.name}_signing_pk=${toHex(m.signingPk)}`,
    `${m.name}_sharing_pk=${toHex(m.sharingPk)}`,
  ]);
}

function recordLines(v: number, built: { wire: WireRecord; signature: Uint8Array }, by: string): string[] {
  const w = built.wire;
  return [
    `r${v}_made_by=${by}`,
    `r${v}_kind=${w.body.kind}`,
    `r${v}_record_wire=${toHex(wireBytes(w))}`,
    `r${v}_signature=${toHex(built.signature)}`,
    `r${v}_chain=${toHex(recordChain(w))}`,
  ];
}

const linkLines = (l: ChainLink) => [`link_${l.from_version}_${l.to_version}_nonce=${l.nonce}`, `link_${l.from_version}_${l.to_version}_encrypted_key=${l.encrypted_key}`];

/**
 * One circle's chain, r1-r5, the web's builder making r2, r3 and r5:
 * r1 genesis by A (made by hand: the builder makes no genesis yet);
 * r2 rotation by owner A (built): B, C and D in by A's invitations, C made admin;
 * r3 rotation by A's fresh install (built), on A's own head at v2: D is off its
 *    list, so the builder fills D in as departed;
 * r4 rotation by admin C (made by hand): newcomer N in by C's invitation;
 * r5 repair by A (built) on a browser that lists N unconfirmed, so r4 is
 *    rejected there (whom it includes): N carried pending, linking down to v4.
 */
function chainFile(): { text: string; check: () => void } {
  const circle = 'b7e0b000-2222-4333-8444-555566667777';
  const keys = [fill(32, 0), seq(0x19), seq(0x2a), seq(0x3b), seq(0x4c), seq(0x5d)];
  const [A, B, C, D, N] = accounts([
    ['A', '2a2a2a2a-0000-4000-8000-00000000002a', 0x12],
    ['B', '2b2b2b2b-0000-4000-8000-00000000002b', 0x42],
    ['C', '2c2c2c2c-0000-4000-8000-00000000002c', 0x72],
    ['D', '2d2d2d2d-0000-4000-8000-00000000002d', 0x92],
    ['N', '2e2e2e2e-0000-4000-8000-00000000002e', 0xb2],
  ]);
  const inviteB = invitation(circle, A, B, 1, NOW - 3600, '3a000001-0000-4000-8000-00000000000b');
  const inviteC = invitation(circle, A, C, 1, NOW - 3600, '3a000001-0000-4000-8000-00000000000c');
  const inviteD = invitation(circle, A, D, 1, NOW - 3600, '3a000001-0000-4000-8000-00000000000d');
  const inviteN = invitation(circle, C, N, 3, NOW - 1800, '3a000003-0000-4000-8000-00000000000e');
  // r1: the genesis, by hand, as the SDK's builder makes one.
  const S = circleSecret(keys[1]);
  const codeA = memberCode(S, uuidToBytes(A.userId));
  const r1Body = encodeBody({
    format: 1, kind: 'genesis', circleId: uuidToBytes(circle), version: 1, prevVersion: 0, prevChain: fill(32, 0), linkTo: 0,
    signerCode: codeA, issuedAt: BigInt(NOW - 7200),
    entries: [{ code: codeA, state: 'included', role: 'owner', commitment: keyCommitment(S, codeA, A.sharingPk, A.signingPk) }],
  });
  const r1Tag = keyTag(keys[1], recordDigest(r1Body));
  const r1 = { wire: parseWire(new Uint8Array([...r1Body, ...r1Tag])), signature: sodium.crypto_sign_detached(signedDigest(r1Body, r1Tag), A.signingSk) };
  // r2: owner A's browser builds a rotation.
  const four = [listed(A, 'owner'), listed(B, 'member', [inviteB]), listed(C, 'admin', [inviteC]), listed(D, 'member', [inviteD])];
  const owner = browser(A, circle, { 1: keys[1] });
  expect(stateOf(owner.import([signedOf(r1.wire, r1.signature)], [], four), 1)[0]).toBe('accepted');
  const r2 = owner.build('rotation', plan([[A, 'included'], [B, 'included'], [C, 'included', 'admin'], [D, 'included']]), four, keys[2], { prev: recordChain(r1.wire) });
  const l21 = link(2, 1, keys[2], keys[1]);
  // r3: A's fresh install, on its own head at v2, with D off its list: the builder
  // fills D in.
  const headBytes = encodeHead({ format: 1, circleId: uuidToBytes(circle), userId: uuidToBytes(A.userId), version: 2, chain: recordChain(r2.wire) });
  const headA = { head: headBytes, signature: sodium.crypto_sign_detached(headDigest(headBytes), A.signingSk) };
  const three = four.slice(0, 3);
  const fresh = browser(A, circle, { 1: keys[1], 2: keys[2] });
  expect(stateOf(fresh.import([signedOf(r1.wire, r1.signature), signedOf(r2.wire, r2.signature)], [l21], three, headA), 2)[0]).toBe('accepted');
  const r3 = fresh.build('rotation', plan([[A, 'included'], [B, 'included'], [C, 'included']]), three, keys[3], { prev: recordChain(r2.wire) });
  const l32 = link(3, 2, keys[3], keys[2]);
  // r4: admin C includes newcomer N, by hand.
  const S3 = S;
  const entry = (a: Acct, state: EntryState, role: ChainRole) => {
    const code = memberCode(S3, uuidToBytes(a.userId));
    return { code, state, role, commitment: keyCommitment(S3, code, a.sharingPk, a.signingPk) };
  };
  const codeC = memberCode(S, uuidToBytes(C.userId));
  const r4Body = encodeBody({
    format: 1, kind: 'rotation', circleId: uuidToBytes(circle), version: 4, prevVersion: 3, prevChain: recordChain(r3.wire), linkTo: 3,
    signerCode: codeC, issuedAt: BigInt(NOW - 600),
    entries: [entry(A, 'included', 'owner'), entry(B, 'included', 'member'), entry(C, 'included', 'admin'), entry(N, 'included', 'member')]
      .sort((x, y) => Buffer.compare(Buffer.from(x.code), Buffer.from(y.code))),
  });
  const r4Tag = keyTag(keys[4], recordDigest(r4Body));
  const r4 = { wire: parseWire(new Uint8Array([...r4Body, ...r4Tag])), signature: sodium.crypto_sign_detached(signedDigest(r4Body, r4Tag), C.signingSk) };
  const l43 = link(4, 3, keys[4], keys[3]);
  // r5: A's browser lists N unconfirmed: r4 is rejected there, and its repair carries N pending.
  const withN = (confirmed: boolean) => [...three, listed(N, 'member', [inviteN], { confirmed })];
  const repairer = browser(A, circle, { 1: keys[1] });
  const served = (upTo: number) => [r1, r2, r3, r4].slice(0, upTo).map((r) => signedOf(r.wire, r.signature));
  expect(stateOf(repairer.import(served(1), [], four), 1)[0]).toBe('accepted');
  repairer.store.addVerified(circle, 2, keys[2]);
  expect(stateOf(repairer.import(served(2), [l21], four), 2)[0]).toBe('accepted');
  repairer.store.addVerified(circle, 3, keys[3]);
  expect(stateOf(repairer.import(served(3), [l21, l32], three), 3)[0]).toBe('accepted');
  repairer.store.addVerified(circle, 4, keys[4]);
  expect(stateOf(repairer.import(served(4), [l21, l32, l43], withN(false)), 4)).toEqual(['rejected', 'r2UnmatchedEntry']);
  const r5 = repairer.build('repair', plan([[A, 'included'], [B, 'included'], [C, 'included'], [N, 'pending']]), withN(false), keys[5], { prev: recordChain(r4.wire) });
  const l54 = link(5, 4, keys[5], keys[4]);

  const check = () => {
    expect([r2.wire.body.kind, r3.wire.body.kind, r5.wire.body.kind]).toEqual(['rotation', 'rotation', 'repair']);
    expect([r2.linkTo, r3.linkTo, r5.linkTo]).toEqual([1, 2, 4]);
    const all = [r1, r2, r3, r4, r5].map((r) => signedOf(r.wire, r.signature));
    const links = [l21, l32, l43, l54];
    // B's browser, step by step, N confirmed by C's invitation: every version accepted.
    const b = browser(B, circle, { 1: keys[1] });
    const steps: Array<[number, ListedMember[]]> = [[1, four], [2, four], [3, three], [4, withN(true)], [5, withN(true)]];
    for (const [v, list] of steps) {
      b.store.addVerified(circle, v, keys[v]);
      expect(stateOf(b.import(all.slice(0, v), links.slice(0, v - 1), list), v), `B's browser, v${v}`).toEqual(['accepted', 'none']);
    }
    expect(b.engine.chainRole(circle, C.userId)).toBe('admin');
    expect(b.engine.chainRole(circle, D.userId), 'departed, off the list').toBeUndefined();
    expect(b.engine.chainRole(circle, N.userId), 'pending at r5').toBe('member');
    // A browser that lists N unconfirmed: r4 rejected, the repair accepted.
    const a2 = browser(A, circle, { 1: keys[1] });
    for (const [v, list] of [[1, four], [2, four], [3, three], [4, withN(false)], [5, withN(false)]] as Array<[number, ListedMember[]]>) {
      a2.store.addVerified(circle, v, keys[v]);
      const report = a2.import(all.slice(0, v), links.slice(0, v - 1), list);
      expect(stateOf(report, v), `A's browser, v${v}`).toEqual(v === 4 ? ['rejected', 'r2UnmatchedEntry'] : ['accepted', 'none']);
    }
    expect(a2.engine.sealingVersion(circle)).toBe(5);
  };

  const text = [
    '# Refresh records, format 1: WEB-BUILT vectors',
    '# r2, r3 and r5 were made by the web\'s builder, r1 and r4 by hand:',
    '#  r1 genesis by A;',
    '#  r2 rotation by owner A: B, C, D in by A\'s invitations (X_invitation, at v1), C made admin;',
    '#  r3 rotation by A\'s fresh install on head_A_v2 (A\'s own head), with D off its list: D filled in departed;',
    '#  r4 rotation by admin C: newcomer N in by C\'s invitation (N_invitation, at v3);',
    '#  r5 repair by A on a browser that lists N unconfirmed (r4 rejected there, R2 unmatched): N pending, link 5->4.',
    '# Every member\'s keys are its signing_pk and sharing_pk; S = derive_key(circle_secret, key_v1). issued_at of every',
    '# built record = now. Importers the web checks (and the SDK should): B\'s device, step by step, holding key_vN at',
    '# step N and listing: A (owner), B, C (admin), D with their invitations at steps 1-2; A, B, C at step 3; A, B, C, N',
    '# (confirmed, N_invitation) at steps 4-5 -> every version accepted; C admin, D not counted, N a member (pending).',
    '# The same with N listed UNconfirmed at steps 4-5 -> r4 rejected (R2 unmatched entry), r5 accepted, sealing v5.',
    `circle_id=${circle}`,
    `now=${NOW}`,
    ...[1, 2, 3, 4, 5].map((v) => `key_v${v}=${toHex(keys[v])}`),
    `S=${toHex(S)}`,
    ...memberLines([A, B, C, D, N]),
    ...[['B', inviteB], ['C', inviteC], ['D', inviteD], ['N', inviteN]].flatMap(([n, s]) => [
      `${n as string}_invitation=${(s as Statement).hex}`,
      `${n as string}_invitation_signature=${(s as Statement).signature}`,
    ]),
    ...recordLines(1, r1, 'hand'),
    ...recordLines(2, r2, 'web builder'),
    ...recordLines(3, r3, 'web builder'),
    ...recordLines(4, r4, 'hand'),
    ...recordLines(5, r5, 'web builder'),
    ...[l21, l32, l43, l54].flatMap(linkLines),
    `head_A_v2=${toHex(headA.head)}`,
    `head_A_v2_signature=${toHex(headA.signature)}`,
    '',
  ].join('\n');
  return { text, check };
}

/**
 * A circle made without refresh records, at version 4: owner A's browser
 * builds its transition r5 (roles as listed; B admin included, C a member
 * pending), with its anchor tag over key_v4, linking 5 -> 4.
 */
function transitionFile(): { text: string; check: () => void } {
  const circle = 'b7e0b000-8888-4999-8aaa-bbbbccccdddd';
  const keys = [fill(32, 0), seq(0x16), seq(0x27), seq(0x38), seq(0x49), seq(0x5a)];
  const [A, B, C] = accounts([
    ['A', '3a3a3a3a-0000-4000-8000-00000000003a', 0x17],
    ['B', '3b3b3b3b-0000-4000-8000-00000000003b', 0x47],
    ['C', '3c3c3c3c-0000-4000-8000-00000000003c', 0x77],
  ]);
  const members = [listed(A, 'owner'), listed(B, 'admin'), listed(C, 'member', [], { confirmed: false })];
  const legacy = [l(2, 1), l(3, 2), l(4, 3)];
  function l(from: number, to: number) {
    return link(from, to, keys[from], keys[to]);
  }
  const owner = browser(A, circle, { 1: keys[1], 2: keys[2], 3: keys[3], 4: keys[4] });
  owner.import([], legacy, members);
  expect(owner.engine.sealingDecision(circle).kind).toBe('legacy');
  const r5 = owner.build('transition', plan([[A, 'included', 'owner'], [B, 'included', 'admin'], [C, 'pending', 'member']]), members, keys[5], { prev: null });
  const l54 = l(5, 4);
  const check = () => {
    expect([r5.wire.body.kind, r5.version, r5.linkTo]).toEqual(['transition', 5, 4]);
    // B's browser, which held the circle's keys 1..4 before the transition, takes it as its first record.
    const b = browser(B, circle, { 1: keys[1], 2: keys[2], 3: keys[3], 4: keys[4], 5: keys[5] });
    expect(stateOf(b.import([signedOf(r5.wire, r5.signature)], [...legacy, l54], members), 5)).toEqual(['accepted', 'none']);
    expect([A, B, C].map((a) => b.engine.chainRole(circle, a.userId))).toEqual(['owner', 'admin', 'member']);
    // A fresh browser holding key_v5 only walks 5 -> 4 and checks the anchor tag.
    const f = browser(C, circle, { 5: keys[5] });
    expect(stateOf(f.import([signedOf(r5.wire, r5.signature)], [...legacy, l54], members.map((m) => ({ ...m, confirmed: true }))), 5)).toEqual(['accepted', 'none']);
  };
  const text = [
    '# Refresh records, format 1: WEB-BUILT TRANSITION vector',
    '# A legacy circle at version 4 (keys 1-4, links 2->1, 3->2, 4->3). r5 is a transition made by the web\'s',
    '# builder on owner A\'s browser: A owner and B admin included, C a member pending (listed unconfirmed), roles as',
    '# the list shows them; anchor tag over key_v4; link 5->4. S = derive_key(circle_secret, key_v4).',
    '# Importers the web checks (and the SDK should): B\'s device holding keys 1-5 -> r5 accepted, roles A owner,',
    '# B admin, C member; a fresh device of C holding key_v5 only, everyone listed confirmed -> r5 accepted.',
    `circle_id=${circle}`,
    `now=${NOW}`,
    ...[1, 2, 3, 4, 5].map((v) => `key_v${v}=${toHex(keys[v])}`),
    `anchor=4`,
    `S=${toHex(circleSecret(keys[4]))}`,
    ...memberLines([A, B, C]),
    ...recordLines(5, r5, 'web builder'),
    ...[...legacy, l54].flatMap(linkLines),
    '',
  ].join('\n');
  return { text, check };
}

/** A record made by hand, signed by `signer`, over `keyV`. */
function byHand(circle: string, S: Uint8Array, v: number, prev: Uint8Array, linkTo: number, signer: Acct, issuedAt: number,
  rows: Array<[Acct, EntryState, ChainRole, { sharing: Uint8Array; signing: Uint8Array }?]>, keyV: Uint8Array) {
  const entries = rows
    .map(([a, state, role, keys]) => {
      const code = memberCode(S, uuidToBytes(a.userId));
      return { code, state, role, commitment: keyCommitment(S, code, keys?.sharing ?? a.sharingPk, keys?.signing ?? a.signingPk) };
    })
    .sort((x, y) => Buffer.compare(Buffer.from(x.code), Buffer.from(y.code)));
  const body = encodeBody({
    format: 1, kind: v === 1 ? 'genesis' : 'rotation', circleId: uuidToBytes(circle), version: v, prevVersion: v === 1 ? 0 : v - 1, prevChain: prev, linkTo,
    signerCode: memberCode(S, uuidToBytes(signer.userId)), issuedAt: BigInt(issuedAt), entries,
  });
  const tag = keyTag(keyV, recordDigest(body));
  return { wire: parseWire(new Uint8Array([...body, ...tag])), signature: sodium.crypto_sign_detached(signedDigest(body, tag), signer.signingSk) };
}

/**
 * Ejects and a repair on rejected tips, one
 * circle, r3, r5 and r7 made by the web's builder:
 * r1 genesis by A; r2 by A (by hand): B, C (admin), D, E, F in;
 * r3 A's eject of D, whom the chain counts (built): D named removed;
 * r4 admin C's (by hand): E and F carried pending only, newcomer N in;
 * r5 A's repair (built) on a browser where r4 is rejected (N unconfirmed):
 *    E, a pending-only name of r4 still listed (with new keys, unconfirmed),
 *    carried pending; F, a pending-only name off the list, filled departed; N
 *    pending;
 * r6 admin C's (by hand): N included again, newcomer M in;
 * r7 A's eject of M (built) on a browser where r6 is rejected (M, N
 *    unconfirmed): M, whom the chain doesn't count there but r6 names, is
 *    passed off the list and named removed (an eject of a member
 *    the tip names is never left to the
 *    departure fill).
 */
function ejectsFile(): { text: string; check: () => void; tamperCheck: () => void } {
  const circle = 'b7e0b000-3333-4444-8555-666677778888';
  const keys = [fill(32, 0), seq(0x13), seq(0x24), seq(0x35), seq(0x46), seq(0x57), seq(0x68), seq(0x79)];
  const [A, B, C, D, E, F, N, M, E2] = accounts([
    ['A', '4a4a4a4a-0000-4000-8000-00000000004a', 0x14],
    ['B', '4b4b4b4b-0000-4000-8000-00000000004b', 0x44],
    ['C', '4c4c4c4c-0000-4000-8000-00000000004c', 0x74],
    ['D', '4d4d4d4d-0000-4000-8000-00000000004d', 0x94],
    ['E', '4e4e4e4e-0000-4000-8000-00000000004e', 0xa4],
    ['F', '4f4f4f4f-0000-4000-8000-00000000004f', 0xb4],
    ['N', '5a5a5a5a-0000-4000-8000-00000000005a', 0xc4],
    ['M', '5b5b5b5b-0000-4000-8000-00000000005b', 0xd4],
    ['E_new', '4e4e4e4e-0000-4000-8000-00000000004e', 0xe4],
  ]);
  const S = circleSecret(keys[1]);
  const inv = (signer: Acct, who: Acct, at: number, n: number) =>
    invitation(circle, signer, who, at, NOW - 3600, `3b00000${n}-0000-4000-8000-0000000000${n.toString(16).padStart(2, '0')}`);
  const [iB, iC, iD, iE, iF] = [B, C, D, E, F].map((who, i) => inv(A, who, 1, i + 1));
  const iN = inv(C, N, 3, 7);
  const iM = inv(C, M, 5, 8);
  // E after a password reset: the same account, new keys, nobody confirms them yet.
  const eNew = (listedOn = true) => ({ ...listed(E2, 'member', [], { confirmed: false, listed: listedOn }), userId: E.userId, uid: uuidToBytes(E.userId) });
  const r1 = byHand(circle, S, 1, fill(32, 0), 0, A, NOW - 9000, [[A, 'included', 'owner']], keys[1]);
  const r2 = byHand(circle, S, 2, recordChain(r1.wire), 1, A, NOW - 8000,
    [[A, 'included', 'owner'], [B, 'included', 'member'], [C, 'included', 'admin'], [D, 'included', 'member'], [E, 'included', 'member'], [F, 'included', 'member']], keys[2]);
  const six = [listed(A, 'owner'), listed(B, 'member', [iB]), listed(C, 'admin', [iC]), listed(D, 'member', [iD]), listed(E, 'member', [iE]), listed(F, 'member', [iF])];
  const l = (from: number, to: number) => link(from, to, keys[from], keys[to]);
  const served = (rs: Array<{ wire: WireRecord; signature: Uint8Array }>) => rs.map((r) => signedOf(r.wire, r.signature));
  // A's browser: r1, r2 taken; then A ejects D (the ejected passed off the list; the chain counts D: removed).
  const owner = browser(A, circle, { 1: keys[1] });
  expect(stateOf(owner.import(served([r1]), [], six), 1)[0]).toBe('accepted');
  owner.store.addVerified(circle, 2, keys[2]);
  expect(stateOf(owner.import(served([r1, r2]), [l(2, 1)], six), 2)[0]).toBe('accepted');
  const withoutD = six.map((m) => (m.userId === D.userId ? { ...m, listed: false } : m));
  const r3 = owner.build('rotation', plan([[A, 'included'], [D, 'removed'], [B, 'included'], [C, 'included'], [E, 'included'], [F, 'included']]), withoutD, keys[3], { prev: recordChain(r2.wire) });
  const five = six.filter((m) => m.userId !== D.userId);
  // r4 by admin C: E and F pending only, newcomer N in.
  const r4 = byHand(circle, S, 4, recordChain(r3.wire), 3, C, NOW - 600,
    [[A, 'included', 'owner'], [B, 'included', 'member'], [C, 'included', 'admin'], [E, 'pending', 'member'], [F, 'pending', 'member'], [N, 'included', 'member']], keys[4]);
  // A's browser: F left, E reset (new keys, unconfirmed), N listed unconfirmed: r4 rejected; A's repair.
  const aList5 = [listed(A, 'owner'), listed(B, 'member', [iB]), listed(C, 'admin', [iC]), eNew(), listed(N, 'member', [iN], { confirmed: false })];
  owner.store.addVerified(circle, 3, keys[3]);
  expect(stateOf(owner.import(served([r1, r2, r3]), [l(2, 1), l(3, 2)], five), 3)[0]).toBe('accepted');
  owner.store.addVerified(circle, 4, keys[4]);
  expect(stateOf(owner.import(served([r1, r2, r3, r4]), [l(2, 1), l(3, 2), l(4, 3)], aList5), 4)).toEqual(['rejected', 'r2UnmatchedEntry']);
  expect(owner.engine.namedByTip(circle, aList5), 'the rejected tip\'s listed names').toEqual([A.userId, B.userId, C.userId, E.userId, N.userId]);
  const r5 = owner.build('repair', plan([[A, 'included'], [B, 'included'], [C, 'included'], [E, 'pending'], [N, 'pending']]), aList5, keys[5], { prev: recordChain(r4.wire) });
  // r6 by admin C: N included again, newcomer M in.
  const r6 = byHand(circle, S, 6, recordChain(r5.wire), 5, C, NOW - 300,
    [[A, 'included', 'owner'], [B, 'included', 'member'], [C, 'included', 'admin'], [E, 'pending', 'member'], [N, 'included', 'member'], [M, 'included', 'member']], keys[6]);
  // A's browser: M and N unconfirmed, r6 rejected; A ejects M, whom its chain doesn't count but r6 names: off the list, removed.
  const aList7 = [...aList5, listed(M, 'member', [iM], { confirmed: false, listed: false })];
  owner.store.addVerified(circle, 5, keys[5]);
  expect(stateOf(owner.import(served([r1, r2, r3, r4, r5]), [l(2, 1), l(3, 2), l(4, 3), l(5, 4)], aList5), 5)[0]).toBe('accepted');
  owner.store.addVerified(circle, 6, keys[6]);
  const aList6 = [...aList5, listed(M, 'member', [iM], { confirmed: false })];
  expect(stateOf(owner.import(served([r1, r2, r3, r4, r5, r6]), [l(2, 1), l(3, 2), l(4, 3), l(5, 4), l(6, 5)], aList6), 6)).toEqual(['rejected', 'r2UnmatchedEntry']);
  expect(owner.engine.chainRole(circle, M.userId), 'M is not counted on A\'s browser').toBeUndefined();
  expect(owner.engine.tipNames(circle, [M.userId, D.userId]), 'r6 names M; D was removed at r3').toEqual([M.userId]);
  const r7 = owner.build('rotation', plan([[A, 'included'], [M, 'removed'], [B, 'included'], [C, 'included'], [E, 'pending'], [N, 'pending']]), aList7, keys[7], { prev: recordChain(r6.wire) });
  const links = [l(2, 1), l(3, 2), l(4, 3), l(5, 4), l(6, 5), l(7, 6)];
  const all = served([r1, r2, r3, r4, r5, r6, r7]);
  const entryOfIn = (r: { wire: WireRecord }, who: Acct) => {
    const e = r.wire.body.entries.find((x) => toHex(x.code) === toHex(memberCode(S, uuidToBytes(who.userId))));
    return e ? `${e.state}:${e.role}` : undefined;
  };

  // B's lists, step by step (N and M confirmed by C's invitations while listed).
  const bLists: ListedMember[][] = [
    six, six, five,
    [...five, listed(N, 'member', [iN])],
    [listed(A, 'owner'), listed(B, 'member', [iB]), listed(C, 'admin', [iC]), eNew(), listed(N, 'member', [iN])],
    [listed(A, 'owner'), listed(B, 'member', [iB]), listed(C, 'admin', [iC]), eNew(), listed(N, 'member', [iN]), listed(M, 'member', [iM])],
    [listed(A, 'owner'), listed(B, 'member', [iB]), listed(C, 'admin', [iC]), eNew(), listed(N, 'member', [iN])],
  ];

  const check = () => {
    expect([r3.wire.body.kind, r5.wire.body.kind, r7.wire.body.kind]).toEqual(['rotation', 'repair', 'rotation']);
    expect([r3.linkTo, r5.linkTo, r7.linkTo]).toEqual([2, 4, 6]);
    expect(entryOfIn(r3, D), 'r3: the counted member ejected').toBe('removed:member');
    expect([entryOfIn(r5, E), entryOfIn(r5, F), entryOfIn(r5, N)], 'r5: pending-only names of r4, listed and not; the unmatched newcomer').toEqual(['pending:member', 'departed:member', 'pending:member']);
    expect(entryOfIn(r7, M), 'r7: the uncounted member ejected, named by r6, removed').toBe('removed:member');
    // B's browser, step by step.
    const b = browser(B, circle, { 1: keys[1] });
    for (let v = 1; v <= 7; v++) {
      b.store.addVerified(circle, v, keys[v]);
      expect(stateOf(b.import(all.slice(0, v), links.slice(0, v - 1), bLists[v - 1]), v), `B's browser, v${v}`).toEqual(['accepted', 'none']);
    }
    expect([D, F, M, N, E].map((who) => b.engine.chainRole(circle, who.userId)), 'D and M removed, F departed off the list, N and E counted')
      .toEqual([undefined, undefined, undefined, 'member', 'member']);
    const toM = b.engine.refreshEligibility(circle, [...bLists[6], listed(M, 'member', [iM])], 'include', NOW);
    if (!toM.ok) throw new Error('no eligibility');
    expect(toM.members.find((m) => m.userId === M.userId), 'E refuses M: removed by the owner, not left to the fill').toMatchObject({ eligible: false, removedByOwnerOrAdmin: true });
    // A browser like A's: r4 and r6 rejected, the builder's records accepted.
    const a2 = browser(A, circle, { 1: keys[1] });
    const aLists = [six, six, five, aList5, aList5, aList6, aList7.filter((m) => m.userId !== M.userId)];
    for (let v = 1; v <= 7; v++) {
      a2.store.addVerified(circle, v, keys[v]);
      const want = v === 4 || v === 6 ? ['rejected', 'r2UnmatchedEntry'] : ['accepted', 'none'];
      expect(stateOf(a2.import(all.slice(0, v), links.slice(0, v - 1), aLists[v - 1]), v), `A's browser, v${v}`).toEqual(want);
    }
    expect(a2.engine.sealingVersion(circle)).toBe(7);
  };

  /**
   * r3, A's eject of D, served with one byte of its signature flipped, is
   * never passed over. B's browser holding every key waits at v3 (asking for
   * a fresh copy), judges nothing after it and seals under v2: D keeps v2's
   * standing and nothing past the eject counts D back in. The signed copy,
   * served again, is taken with everything after it: D removed, and not
   * eligible. A first browser of B, holding key_v7 only, waits at v3 the
   * same way.
   */
  const tamperCheck = () => {
    const flipped = new Uint8Array(r3.signature);
    flipped[9] ^= 0x01;
    const tampered = all.map((r, i) => (i === 2 ? { wire: r.wire, signature: flipped } : r));
    const b = browser(B, circle, { 1: keys[1] });
    expect(stateOf(b.import(tampered.slice(0, 1), [], bLists[0]), 1)).toEqual(['accepted', 'none']);
    b.store.addVerified(circle, 2, keys[2]);
    expect(stateOf(b.import(tampered.slice(0, 2), links.slice(0, 1), bLists[1]), 2)).toEqual(['accepted', 'none']);
    for (let v = 3; v <= 7; v++) b.store.addVerified(circle, v, keys[v]);
    const waiting = b.import(tampered, links, bLists[2]);
    expect(stateOf(waiting, 3), 'the eject with its signature flipped').toEqual(['waiting', 'signature']);
    expect(waiting.versions.filter((r) => r.version > 3), 'nothing after it').toEqual([]);
    expect(waiting.askForFreshCopy, 'no key copy asked for: it cures nothing').toBe(false);
    // Behind is this browser's own knowledge (is_behind): nothing is sealed
    // while the eject waits, not even under v2, whose key D holds.
    expect(b.engine.sealingVersion(circle), 'the circle waits at v2: nothing sealed').toBeNull();
    expect(b.engine.chainRole(circle, D.userId), 'D as of v2, before the eject').toBe('member');
    // Nothing is built on the stale head: it would include D, whom r3 removed.
    const onStale = () => b.build('rotation', plan([[A, 'included'], [B, 'included'], [C, 'included'], [D, 'included'], [E, 'included'], [F, 'included']]), six, keys[3]);
    expect(onStale).toThrow(/v3 above this browser's head waits/);
    // Then withheld: r1-r2 alone decide nothing, and the wait stays, across a
    // reload too.
    expect(b.import(all.slice(0, 2), links.slice(0, 1), bLists[1]).versions, 'nothing above the head served').toEqual([]);
    expect(onStale, 'withheld again').toThrow(/v3 above this browser's head waits/);
    b.reload();
    expect(onStale, 'a reload, before its import').toThrow(/not imported in this load yet/);
    expect(b.import(all.slice(0, 2), links.slice(0, 1), bLists[1]).versions).toEqual([]);
    expect(onStale, 'a reload, withheld again').toThrow(/v3 above this browser's head waits/);
    // r3 withheld, r4.. served: missing under a served one, the same.
    const withheld = browser(B, circle, { 1: keys[1] });
    withheld.import(all.slice(0, 1), [], bLists[0]);
    withheld.store.addVerified(circle, 2, keys[2]);
    withheld.import(all.slice(0, 2), links.slice(0, 1), bLists[1]);
    for (let v = 3; v <= 7; v++) withheld.store.addVerified(circle, v, keys[v]);
    const gap = withheld.import([...all.slice(0, 2), ...all.slice(3)], links, bLists[2]);
    expect(stateOf(gap, 4)).toEqual(['waiting', 'recordMissing']);
    expect(withheld.engine.sealingVersion(circle), 'nothing sealed above v2, nor under it while v4 waits (is_behind)').toBeNull();
    const onGap = () => withheld.build('rotation', plan([[A, 'included'], [B, 'included'], [C, 'included'], [D, 'included'], [E, 'included'], [F, 'included']]), six, keys[3]);
    expect(onGap).toThrow(/v4 above this browser's head waits/);
    // Then withheld again, r4.. too: the wait stays.
    expect(withheld.import(all.slice(0, 2), links.slice(0, 1), bLists[1]).versions).toEqual([]);
    expect(onGap, 'withheld again').toThrow(/v4 above this browser's head waits/);
    // The signed copy, served again: taken, and everything after it. It
    // decides the wait: a record is built on it.
    const good = b.import(all.slice(0, 3), links.slice(0, 2), bLists[2]);
    expect(stateOf(good, 3)).toEqual(['accepted', 'none']);
    expect(b.engine.chainRole(circle, D.userId), 'D removed').toBeUndefined();
    const onV3 = b.build('rotation', plan([[A, 'included'], [B, 'included'], [C, 'included'], [E, 'included'], [F, 'included']]), bLists[2], keys[4]);
    expect([onV3.version, onV3.wire.body.prevVersion]).toEqual([4, 3]);
    for (let v = 4; v <= 7; v++) {
      expect(stateOf(b.import(all.slice(0, v), links.slice(0, v - 1), bLists[v - 1]), v), `then v${v}`).toEqual(['accepted', 'none']);
    }
    expect(b.engine.sealingVersion(circle)).toBe(7);
    const d = listed(D, 'member', [iD]);
    const answer = b.engine.refreshEligibility(circle, [...bLists[6], d], 'include', NOW);
    if (!answer.ok) throw new Error('no eligibility');
    expect(answer.members.find((m) => m.userId === D.userId), 'E refuses D').toMatchObject({ eligible: false, removedByOwnerOrAdmin: true });
    // A first browser of B, holding key_v7 only: it waits at v3 the same way.
    const f = browser(B, circle, { 7: keys[7] });
    const first = f.import(tampered, links, bLists[6]);
    expect(stateOf(first, 3)).toEqual(['waiting', 'signature']);
    expect(first.versions.filter((r) => r.version > 3)).toEqual([]);
    expect(f.store.map.has(2), 'the walk from v7 brought key 2').toBe(true);
    expect(f.engine.sealingVersion(circle), 'it waits at v2 too: nothing sealed while v3 waits (is_behind)').toBeNull();
    expect(f.engine.chainRole(circle, D.userId)).toBe('member');

    // Another v3 served where r3 waits: admin C's, with a stranger nobody
    // lists (the rules refuse it), or valid and keeping D. A second
    // candidate for v3: the version waits as a fork and nothing is built;
    // the kept r3, signed, decides it.
    const [X] = accounts([['X', '5c5c5c5c-0000-4000-8000-00000000005c', 0xf4]]);
    const otherV3 = (extra: Array<[Acct, EntryState, ChainRole]>) => byHand(circle, S, 3, recordChain(r2.wire), 2, C, NOW - 7000,
      [[A, 'included', 'owner'], [B, 'included', 'member'], [C, 'included', 'admin'], [D, 'included', 'member'], [E, 'included', 'member'], [F, 'included', 'member'], ...extra], keys[3]);
    for (const [what, other] of [['refused by the rules', otherV3([[X, 'included', 'member']])], ['valid', otherV3([])]] as const) {
      const w = browser(B, circle, { 1: keys[1] });
      w.import(tampered.slice(0, 1), [], bLists[0]);
      w.store.addVerified(circle, 2, keys[2]);
      w.import(tampered.slice(0, 2), links.slice(0, 1), bLists[1]);
      w.store.addVerified(circle, 3, keys[3]);
      expect(stateOf(w.import(tampered.slice(0, 3), links.slice(0, 2), bLists[2]), 3)).toEqual(['waiting', 'signature']);
      const report = w.import([...served([r1, r2]), signedOf(other.wire, other.signature)], links.slice(0, 2), bLists[2]);
      expect(stateOf(report, 3), what).toEqual(['waiting', 'fork']);
      expect(w.engine.chainRole(circle, D.userId), `${what}: D as of v2`).toBe('member');
      expect(() => w.build('rotation', plan([[A, 'included'], [B, 'included'], [C, 'included'], [D, 'included'], [E, 'included'], [F, 'included']]), six, keys[4]), what)
        .toThrow(/v3 above this browser's head waits/);
      expect(stateOf(w.import(all.slice(0, 3), links.slice(0, 2), bLists[2]), 3), `${what}: then the kept r3`).toEqual(['accepted', 'none']);
      expect(w.engine.chainRole(circle, D.userId), 'D removed').toBeUndefined();
    }

    // Every wait is kept, a later one beside it, never in its place: r3
    // spoiled waits; then r3 withheld and a fake v4 on C's v3' served (it
    // waits, missing under it); then v3' with that v4: v3 is still r3's to
    // decide, so v3' waits as a fork.
    const v3Other = otherV3([]);
    const fakeV4 = byHand(circle, S, 4, recordChain(v3Other.wire), 3, C, NOW - 6000,
      [[A, 'included', 'owner'], [B, 'included', 'member'], [C, 'included', 'admin'], [D, 'included', 'member'], [E, 'included', 'member'], [F, 'included', 'member']], keys[4]);
    const g = browser(B, circle, { 1: keys[1] });
    g.import(tampered.slice(0, 1), [], bLists[0]);
    g.store.addVerified(circle, 2, keys[2]);
    g.import(tampered.slice(0, 2), links.slice(0, 1), bLists[1]);
    for (const v of [3, 4]) g.store.addVerified(circle, v, keys[v]);
    expect(stateOf(g.import(tampered.slice(0, 3), links.slice(0, 2), bLists[2]), 3)).toEqual(['waiting', 'signature']);
    expect(stateOf(g.import([...served([r1, r2]), signedOf(fakeV4.wire, fakeV4.signature)], links.slice(0, 3), bLists[2]), 4)).toEqual(['waiting', 'recordMissing']);
    const onStaleG = () => g.build('rotation', plan([[A, 'included'], [B, 'included'], [C, 'included'], [D, 'included'], [E, 'included'], [F, 'included']]), six, keys[5]);
    expect(onStaleG).toThrow(/v3 above this browser's head waits/);
    const faked = g.import([...served([r1, r2]), signedOf(v3Other.wire, v3Other.signature), signedOf(fakeV4.wire, fakeV4.signature)], links.slice(0, 3), bLists[2]);
    expect(stateOf(faked, 3), '(f) v3\' beside the kept r3\'s wait').toEqual(['waiting', 'fork']);
    expect(faked.versions.some((r) => r.state === 'accepted'), 'nothing taken').toBe(false);
    expect(onStaleG).toThrow(/v3 above this browser's head waits/);
    expect(g.engine.chainRole(circle, D.userId), 'D as of v2').toBe('member');
  };

  const text = [
    '# Refresh records, format 1: WEB-BUILT EJECTS vectors',
    '# r3, r5 and r7 were made by the web\'s builder, the rest by hand:',
    '#  r1 genesis by A; r2 by A: B, C (admin), D, E, F in (X_invitation by A at v1);',
    '#  r3 A\'s EJECT of D, counted: D removed;',
    '#  r4 by admin C: E and F carried PENDING only, newcomer N in (N_invitation by C at v3);',
    '#  r5 A\'s REPAIR on a browser where r4 is rejected (N unconfirmed; F off its list; E listed with new keys',
    '#     E_new_*, unconfirmed): E pending, F filled departed, N pending, link 5->4;',
    '#  r6 by admin C: N included again, newcomer M in (M_invitation by C at v5);',
    '#  r7 A\'s EJECT of M on a browser where r6 is rejected (M, N unconfirmed): M, not counted there but named by r6,',
    '#     passed off the list and named REMOVED, link 7->6.',
    '# S = derive_key(circle_secret, key_v1); issued_at of every built record = now. Importers the web checks (and the SDK',
    '# should): B\'s device step by step, holding key_vN at step N, listing (confirmed unless said): steps 1-2 A (owner),',
    '# B, C (admin), D, E, F with their invitations; 3: A, B, C, E, F; 4: + N (N_invitation); 5: A, B, C, E with E_new',
    '# keys (unconfirmed), N; 6: + M (M_invitation); 7: A, B, C, E (E_new, unconfirmed), N -> every version accepted;',
    '# then D, F, M not counted, N and E members. A\'s device, the same with N and M unconfirmed (listed as the header of',
    '# r5/r7 says, M off the list at step 7) -> r4 and r6 rejected (R2 unmatched entry), every other version accepted,',
    '# sealing v7.',
    `circle_id=${circle}`,
    `now=${NOW}`,
    ...[1, 2, 3, 4, 5, 6, 7].map((v) => `key_v${v}=${toHex(keys[v])}`),
    `S=${toHex(S)}`,
    ...memberLines([A, B, C, D, E, F, N, M]),
    `E_new_signing_seed=${toHex(E2.seed)}`,
    `E_new_signing_pk=${toHex(E2.signingPk)}`,
    `E_new_sharing_pk=${toHex(E2.sharingPk)}`,
    ...([['B', iB], ['C', iC], ['D', iD], ['E', iE], ['F', iF], ['N', iN], ['M', iM]] as Array<[string, Statement]>).flatMap(([n, st]) => [
      `${n}_invitation=${st.hex}`,
      `${n}_invitation_signature=${st.signature}`,
    ]),
    ...recordLines(1, r1, 'hand'),
    ...recordLines(2, r2, 'hand'),
    ...recordLines(3, r3, 'web builder'),
    ...recordLines(4, r4, 'hand'),
    ...recordLines(5, r5, 'web builder'),
    ...recordLines(6, r6, 'hand'),
    ...recordLines(7, r7, 'web builder'),
    ...links.flatMap(linkLines),
    '',
  ].join('\n');
  return { text, check, tamperCheck };
}

/** A format-2 record's lines: its kind and format, as it travels, its signature, its wire_chain (and a format-1 record's chain value). */
function recordLinesV2(v: number, r: { wire: WireRecord; signature: Uint8Array }, by: string): string[] {
  const w = r.wire;
  return [
    `r${v}_made_by=${by}`,
    `r${v}_kind=${w.body.kind}`,
    `r${v}_format=${w.body.format}`,
    `r${v}_record_wire=${toHex(wireBytes(w))}`,
    `r${v}_signature=${toHex(r.signature)}`,
    ...(w.body.format === 1 ? [`r${v}_chain=${toHex(recordChain(w))}`] : []),
    `r${v}_wire_chain=${toHex(recordWireChain(w, r.signature))}`,
  ];
}

/** A record made by hand in `format`, linking `prev` (a wire_chain for format 2, a chain value for format 1), signed by `by` (a misattribution when `by` isn't the signer named). */
function byHandIn(format: 1 | 2, circle: string, S: Uint8Array, v: number, prev: Uint8Array, linkTo: number, signer: Acct, by: Acct, issuedAt: number,
  rows: Array<[Acct, EntryState, ChainRole]>, keyV: Uint8Array) {
  const entries = rows
    .map(([a, state, role]) => {
      const code = memberCode(S, uuidToBytes(a.userId));
      return { code, state, role, commitment: keyCommitment(S, code, a.sharingPk, a.signingPk) };
    })
    .sort((x, y) => Buffer.compare(Buffer.from(x.code), Buffer.from(y.code)));
  const body = encodeBody({
    format, kind: v === 1 ? 'genesis' : 'rotation', circleId: uuidToBytes(circle), version: v, prevVersion: v === 1 ? 0 : v - 1, prevChain: prev, linkTo,
    signerCode: memberCode(S, uuidToBytes(signer.userId)), issuedAt: BigInt(issuedAt), entries,
  });
  const tag = keyTag(keyV, recordDigest(body));
  const wire = parseWire(new Uint8Array([...body, ...tag]));
  return { wire, signature: sodium.crypto_sign_detached(wire.signedDigest, by.signingSk) };
}

/**
 * The web's builder in format 2, one
 * circle, r1, r2 and r4 made by the web:
 * r1 the web's genesis by A (buildGenesis, format 2);
 * r2 rotation by owner A (built): B, C (admin) and D in by A's invitations;
 * r3 by hand, misattributed: its signer entry names the owner
 *    A, the admin C's key signed it; it ejects D; key_v3 reached nobody;
 * r4 A's repair (built) on A's browser, where r3 is rejected as misattributed
 *    and key_v3 is not held: from below (link 4->2), linking r3's whole wire;
 * head_A_v4: the head A's browser publishes (format 2: r4's wire_chain).
 */
function v2BuiltFile(): { text: string; check: () => void } {
  const circle = 'b7e0b000-9999-4aaa-8bbb-ccccddddeeee';
  const keys = [fill(32, 0), seq(0x1b), seq(0x2c), seq(0x3d), seq(0x4e)];
  const [A, B, C, D] = accounts([
    ['A', '6a6a6a6a-0000-4000-8000-00000000006a', 0x16],
    ['B', '6b6b6b6b-0000-4000-8000-00000000006b', 0x46],
    ['C', '6c6c6c6c-0000-4000-8000-00000000006c', 0x76],
    ['D', '6d6d6d6d-0000-4000-8000-00000000006d', 0x96],
  ]);
  const [inviteB, inviteC, inviteD] = [B, C, D].map((who, i) => invitation(circle, A, who, 1, NOW - 3600, `3c00000${i + 1}-0000-4000-8000-00000000000${'bcd'[i]}`));
  const S = circleSecret(keys[1]);
  // r1: the web's genesis by A.
  const r1 = buildGenesis({
    circleId: circle,
    sender: A.userId,
    material: {
      ownSharing: A.sharingPk,
      ownSigning: A.signingPk,
      keyTag: (digest) => keyTag(keys[1], digest),
      newKeySecret: () => circleSecret(keys[1]),
      sign: (digest) => sodium.crypto_sign_detached(digest, A.signingSk),
    },
    now: NOW - 7200,
  });
  const four = [listed(A, 'owner'), listed(B, 'member', [inviteB]), listed(C, 'admin', [inviteC]), listed(D, 'member', [inviteD])];
  const served = (rs: Array<{ wire: WireRecord; signature: Uint8Array }>) => rs.map((r) => signedOf(r.wire, r.signature));
  // r2: owner A's browser builds a rotation.
  const owner = browser(A, circle, { 1: keys[1] });
  expect(stateOf(owner.import(served([r1]), [], four), 1)[0]).toBe('accepted');
  const r2 = owner.build('rotation', plan([[A, 'included'], [B, 'included'], [C, 'included', 'admin'], [D, 'included']]), four, keys[2]);
  const l21 = link(2, 1, keys[2], keys[1]);
  // r3: by hand, under A's name, with C's key: A ejects D.
  const r3 = byHandIn(2, circle, S, 3, recordWireChain(r2.wire, r2.signature), 2, A, C, NOW - 600,
    [[A, 'included', 'owner'], [B, 'included', 'member'], [C, 'included', 'admin'], [D, 'removed', 'member']], keys[3]);
  const l32 = link(3, 2, keys[3], keys[2]);
  // A's browser: r2 taken, r3 rejected as misattributed (key_v3 not held): A repairs from below.
  owner.store.addVerified(circle, 2, keys[2]);
  expect(stateOf(owner.import(served([r1, r2]), [l21], four), 2)[0]).toBe('accepted');
  expect(stateOf(owner.import(served([r1, r2, r3]), [l21, l32], four), 3)).toEqual(['rejected', 'misattributed']);
  const r4 = owner.build('repair', plan([[A, 'included'], [B, 'included'], [C, 'included']]), four, keys[4]);
  const l42 = link(4, 2, keys[4], keys[2]);
  // The server took it: A's browser takes it back, and publishes its head.
  owner.store.addVerified(circle, 4, keys[4]);
  expect(stateOf(owner.import(served([r1, r2, r3, r4]), [l21, l32, l42], four), 4)).toEqual(['accepted', 'none']);
  const headBytes = owner.engine.ownHeadToPublish(circle, null)!;
  const headA = { head: headBytes, signature: sodium.crypto_sign_detached(headDigest(headBytes), A.signingSk) };
  const all = served([r1, r2, r3, r4]);
  const links = [l21, l32, l42];

  const check = () => {
    expect([r1.wire.body.format, r2.wire.body.format, r3.wire.body.format, r4.wire.body.format]).toEqual([2, 2, 2, 2]);
    expect([r1.wire.body.kind, r2.wire.body.kind, r4.wire.body.kind]).toEqual(['genesis', 'rotation', 'repair']);
    expect([r2.linkTo, r4.linkTo], 'r4 from below').toEqual([1, 2]);
    expect(toHex(r4.wire.body.prevChain), 'r4 links r3\'s whole wire').toBe(toHex(recordWireChain(r3.wire, r3.signature)));
    expect(decodeHead(headBytes)).toMatchObject({ format: 2, version: 4 });
    expect(toHex(decodeHead(headBytes).chain)).toBe(toHex(recordWireChain(r4.wire, r4.signature)));
    // B's browser, step by step: keys 1, 2, never 3, then 4.
    const b = browser(B, circle, { 1: keys[1] });
    expect(stateOf(b.import(all.slice(0, 1), [], four), 1)).toEqual(['accepted', 'none']);
    b.store.addVerified(circle, 2, keys[2]);
    expect(stateOf(b.import(all.slice(0, 2), links.slice(0, 1), four), 2)).toEqual(['accepted', 'none']);
    expect(stateOf(b.import(all.slice(0, 3), links.slice(0, 2), four), 3)).toEqual(['rejected', 'misattributed']);
    expect(b.engine.sealingVersion(circle), 'behind until the repair').toBeNull();
    b.store.addVerified(circle, 4, keys[4]);
    const report = b.import(all, links, four);
    expect(report.versions.map((r) => [r.version, r.state, r.problem])).toEqual([[3, 'rejected', 'misattributed'], [4, 'accepted', 'none']]);
    expect(b.engine.sealingVersion(circle)).toBe(4);
    expect([A, C, D].map((a) => b.engine.chainRole(circle, a.userId)), 'A owner, C admin, D removed by its signer code\'s authority').toEqual(['owner', 'admin', undefined]);
    // A's head as a member's head: B's chain, no fork.
    const withHead = b.engine.importRecords(circle, all, links, four, true, null, [{ userId: A.userId, ...headA }], NOW);
    expect(withHead.forked).toBe(false);
    // A first browser of C, holding key_v4 only: its walk goes 4 -> 2 -> 1, r3 is passed over there too.
    const first = browser(C, circle, { 4: keys[4] });
    const taken = first.import(all, links, four);
    expect(taken.versions.map((r) => [r.version, r.state, r.problem])).toContainEqual([3, 'rejected', 'misattributed']);
    expect(stateOf(taken, 4)).toEqual(['accepted', 'none']);
    expect(first.engine.chainRole(circle, D.userId)).toBeUndefined();
  };

  const text = [
    '# Refresh records, format 2: WEB-BUILT vectors',
    '# r1, r2 and r4 were made by the web\'s builder, r3 by hand:',
    '#  r1 the web\'s genesis by A (format 2);',
    '#  r2 rotation by owner A: B, C (admin), D in by A\'s invitations (X_invitation, at v1);',
    '#  r3 MISATTRIBUTED: its signer entry names the owner A, the admin C\'s key signed it; it ejects D; key_v3 reached nobody;',
    '#  r4 A\'s REPAIR on A\'s browser, where r3 is rejected as MISATTRIBUTED and key_v3 is not held: from below (link 4->2),',
    '#     linking r3\'s whole wire.',
    '# head_A_v4: the head A\'s browser publishes (format 2, r4\'s wire_chain). Every record is format 2. S = derive_key(',
    '# circle_secret, key_v1). Importers the web checks (and the SDK should): B\'s device, listing A (owner), B, C (admin), D',
    '# with their invitations, holding key_v1, then key_v2, never key_v3, then key_v4: r1, r2 accepted; r3 rejected',
    '# MISATTRIBUTED (behind: nothing sealed); then r4 accepted, sealing v4; A owner, C admin, D removed (its removal counts',
    '# by the owner\'s signer code); head_A_v4 as a member\'s head: no fork. A first device of C holding key_v4 only (links',
    '# 4->2, 2->1): r3 rejected MISATTRIBUTED in its prefix, r4 accepted, D removed.',
    `circle_id=${circle}`,
    `now=${NOW}`,
    ...[1, 2, 3, 4].map((v) => `key_v${v}=${toHex(keys[v])}`),
    `S=${toHex(S)}`,
    ...memberLines([A, B, C, D]),
    ...([['B', inviteB], ['C', inviteC], ['D', inviteD]] as Array<[string, Statement]>).flatMap(([n, st]) => [
      `${n}_invitation=${st.hex}`,
      `${n}_invitation_signature=${st.signature}`,
    ]),
    ...recordLinesV2(1, r1, 'web builder'),
    ...recordLinesV2(2, r2, 'web builder'),
    ...recordLinesV2(3, r3, 'hand (signed with C\'s key)'),
    ...recordLinesV2(4, r4, 'web builder'),
    ...links.flatMap(linkLines),
    `head_A_v4=${toHex(headA.head)}`,
    `head_A_v4_signature=${toHex(headA.signature)}`,
    '',
  ].join('\n');
  return { text, check };
}

/**
 * The switch on the web: a circle whose records are format 1 (r1, r2 by
 * hand), and the web's builder writing its first format-2 record on it (r3
 * by owner A: B out, linking r2's whole wire); head_A_v3, the head A's
 * browser publishes (format 2).
 */
function v2SwitchFile(): { text: string; check: () => void } {
  const circle = 'b7e0b000-aaaa-4bbb-8ccc-ddddeeeeffff';
  const keys = [fill(32, 0), seq(0x1c), seq(0x2d), seq(0x3e)];
  const [A, B, C] = accounts([
    ['A', '7a7a7a7a-0000-4000-8000-00000000007a', 0x18],
    ['B', '7b7b7b7b-0000-4000-8000-00000000007b', 0x48],
    ['C', '7c7c7c7c-0000-4000-8000-00000000007c', 0x78],
  ]);
  const [inviteB, inviteC] = [B, C].map((who, i) => invitation(circle, A, who, 1, NOW - 3600, `3d00000${i + 1}-0000-4000-8000-00000000000${'bc'[i]}`));
  const S = circleSecret(keys[1]);
  const r1 = byHandIn(1, circle, S, 1, fill(32, 0), 0, A, A, NOW - 9000, [[A, 'included', 'owner']], keys[1]);
  const r2 = byHandIn(1, circle, S, 2, recordChain(r1.wire), 1, A, A, NOW - 8000, [[A, 'included', 'owner'], [B, 'included', 'member'], [C, 'included', 'admin']], keys[2]);
  const l21 = link(2, 1, keys[2], keys[1]);
  const three = [listed(A, 'owner'), listed(B, 'member', [inviteB]), listed(C, 'admin', [inviteC])];
  const served = (rs: Array<{ wire: WireRecord; signature: Uint8Array }>) => rs.map((r) => signedOf(r.wire, r.signature));
  // Owner A's browser takes the format-1 chain, and ejects B: the web's first format-2 record there.
  const owner = browser(A, circle, { 1: keys[1], 2: keys[2] });
  expect(stateOf(owner.import(served([r1, r2]), [l21], three), 2)[0]).toBe('accepted');
  const withoutB = three.map((m) => (m.userId === B.userId ? { ...m, listed: false } : m));
  const r3 = owner.build('rotation', plan([[A, 'included'], [B, 'removed'], [C, 'included']]), withoutB, keys[3]);
  const l32 = link(3, 2, keys[3], keys[2]);
  owner.store.addVerified(circle, 3, keys[3]);
  const after = [listed(A, 'owner'), listed(C, 'admin', [inviteC])];
  expect(stateOf(owner.import(served([r1, r2, r3]), [l21, l32], after), 3)).toEqual(['accepted', 'none']);
  const headBytes = owner.engine.ownHeadToPublish(circle, null)!;
  const headA = { head: headBytes, signature: sodium.crypto_sign_detached(headDigest(headBytes), A.signingSk) };
  const all = served([r1, r2, r3]);
  const links = [l21, l32];

  const check = () => {
    expect([r1.wire.body.format, r2.wire.body.format, r3.wire.body.format]).toEqual([1, 1, 2]);
    expect(toHex(r3.wire.body.prevChain), 'r3 links r2\'s whole wire').toBe(toHex(recordWireChain(r2.wire, r2.signature)));
    expect(toHex(decodeHead(headBytes).chain)).toBe(toHex(recordWireChain(r3.wire, r3.signature)));
    // C's browser, step by step: every version accepted, B removed.
    const c = browser(C, circle, { 1: keys[1] });
    expect(stateOf(c.import(all.slice(0, 1), [], three), 1)).toEqual(['accepted', 'none']);
    c.store.addVerified(circle, 2, keys[2]);
    expect(stateOf(c.import(all.slice(0, 2), links.slice(0, 1), three), 2)).toEqual(['accepted', 'none']);
    c.store.addVerified(circle, 3, keys[3]);
    expect(stateOf(c.import(all, links, after), 3)).toEqual(['accepted', 'none']);
    expect([A, B, C].map((a) => c.engine.chainRole(circle, a.userId))).toEqual(['owner', undefined, 'admin']);
    expect(c.engine.sealingVersion(circle)).toBe(3);
    // A's head as a member's head: no fork; one in format 1 naming r3's chain value: none either.
    expect(c.engine.importRecords(circle, all, links, after, true, null, [{ userId: A.userId, ...headA }], NOW).forked).toBe(false);
  };

  const text = [
    '# Refresh records, format 2: WEB-BUILT SWITCH vector',
    '# r1 genesis by A and r2 by A (B in, C admin, by A\'s invitations at v1) are format 1, by hand. r3 is the web\'s first',
    '# format-2 record there: owner A\'s eject of B, made by the web\'s builder, linking r2\'s whole wire.',
    '# head_A_v3: the head A\'s browser publishes (format 2, r3\'s wire_chain). S = derive_key(circle_secret, key_v1).',
    '# Importers the web checks (and the SDK should): C\'s device, holding key_vN at step N, listing A (owner), B, C (admin)',
    '# with their invitations at steps 1-2 and A, C at step 3 -> every version accepted; A owner, B removed, C admin,',
    '# sealing v3; head_A_v3 as a member\'s head: no fork.',
    `circle_id=${circle}`,
    `now=${NOW}`,
    ...[1, 2, 3].map((v) => `key_v${v}=${toHex(keys[v])}`),
    `S=${toHex(S)}`,
    ...memberLines([A, B, C]),
    ...([['B', inviteB], ['C', inviteC]] as Array<[string, Statement]>).flatMap(([n, st]) => [
      `${n}_invitation=${st.hex}`,
      `${n}_invitation_signature=${st.signature}`,
    ]),
    ...recordLinesV2(1, r1, 'hand'),
    ...recordLinesV2(2, r2, 'hand'),
    ...recordLinesV2(3, r3, 'web builder'),
    ...links.flatMap(linkLines),
    `head_A_v3=${toHex(headA.head)}`,
    `head_A_v3_signature=${toHex(headA.signature)}`,
    '',
  ].join('\n');
  return { text, check };
}

describe('the web builder\'s format-2 records, for the SDK\'s importer', () => {
  it.each([
    [V2_FILE, v2BuiltFile],
    [V2_SWITCH_FILE, v2SwitchFile],
  ])('%s: made by the web, taken by the web\'s importer as its header says, and pinned', (file, make) => {
    const { text, check } = make();
    check();
    const path = resolve(VECTORS, file);
    if (process.env.GEN_WEB_VECTORS === '1') writeFileSync(path, text);
    const committed = readFileSync(path, 'utf8');
    expect(committed).toBe(text);
    expect(createHash('sha256').update(committed).digest('hex')).toBe(PINNED[file]);
  });
});

describe('the web builder\'s records, for the SDK\'s importer', () => {
  it.each([
    [CHAIN_FILE, chainFile],
    [TRANSITION_FILE, transitionFile],
    [EJECTS_FILE, ejectsFile],
  ])('%s: the builder\'s records written in format 1 as before the switch, taken by the web\'s importer as its header says, and pinned', (file, make) => {
    const { text, check } = make();
    check();
    const path = resolve(VECTORS, file);
    if (process.env.GEN_WEB_VECTORS === '1') writeFileSync(path, text);
    const committed = readFileSync(path, 'utf8');
    expect(committed).toBe(text);
    expect(createHash('sha256').update(committed).digest('hex')).toBe(PINNED[file]);
  });
});

describe('a record whose signature fails is never passed over', () => {
  it('the ejects vector\'s r3 with one signature byte flipped: B waits at v3, D is never counted back in; the signed copy later is taken; a first browser waits too', () => {
    ejectsFile().tamperCheck();
  });
});

describe('a new circle\'s genesis by the web\'s builder is the SDK\'s, byte for byte', () => {
  it('refresh_record_v2_genesis.txt\'s r1, the SDK\'s format-2 genesis by A, rebuilt by buildGenesis from the file\'s own inputs: the same wire, signature and wire_chain', () => {
    const text = readFileSync(resolve(VECTORS, 'refresh_record_v2_genesis.txt'), 'utf8');
    expect(createHash('sha256').update(text).digest('hex'), 'the locked file, as refreshRecord.v2Vectors.test.ts pins it').toBe('8bb6e64cff778fd5b2d87a58f1c1acdcd05e6951ad310536bd08683db0029f83');
    const f = Object.fromEntries(
      text.split('\n').filter((l) => !l.startsWith('#') && l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]),
    );
    const bytes = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
    const sdkR1 = parseWire(bytes(f.r1_record_wire));
    expect([sdkR1.body.kind, sdkR1.body.format]).toEqual(['genesis', 2]);
    const key = bytes(f.key_v1);
    const pair = sodium.crypto_sign_seed_keypair(bytes(f.A_signing_seed));
    expect(toHex(pair.publicKey)).toBe(f.A_signing_pk);
    const built = buildGenesis({
      circleId: f.circle_id,
      sender: f.A_user_id,
      material: {
        ownSharing: bytes(f.A_sharing_pk),
        ownSigning: pair.publicKey,
        keyTag: (digest) => keyTag(key, digest),
        newKeySecret: () => circleSecret(key),
        sign: (digest) => sodium.crypto_sign_detached(digest, pair.privateKey),
      },
      now: Number(sdkR1.body.issuedAt),
    });
    expect(toHex(wireBytes(built.wire))).toBe(f.r1_record_wire);
    expect(toHex(built.signature)).toBe(f.r1_signature);
    expect(toHex(recordWireChain(built.wire, built.signature))).toBe(f.r1_wire_chain);
  });
});
