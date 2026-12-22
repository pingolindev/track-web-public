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
import sodiumInit from 'libsodium-wrappers-sumo';
import { initCrypto, membershipStatementDigest, openKeyChainLink, verifyEd25519Digest } from './crypto';
import { encodeStatement, INVITATION_LIFETIME_SECS, type MembershipStatement } from './membershipStatement';
import {
  circleSecret,
  encodeBody,
  keyCommitment,
  keyTag,
  memberCode,
  parseWire,
  recordChain,
  signedDigest,
  uuidToBytes,
  type ChainRole,
  type EntryState,
  type RecordBody,
  type RecordKind,
} from './refreshRecord';
import {
  apply,
  applyAccepted,
  checkAgainstPrevious,
  checkAuthority,
  checkIncluded,
  contiguousRun,
  counts,
  countsCode,
  eligibility,
  hex,
  judgePrefix,
  anchorCheckOf,
  readMember,
  reinclusionsEligible,
  stepAllowed,
  walkToAnchor,
  type Facts,
  type HeldStatement,
  type HeldStep,
  type Member,
  type Overlay,
  type Previous,
  type Seen,
  type View,
  type RoleOverlay,
} from './refreshRules';

/**
 * The rules on the web: the SDK's (refresh.rs), one function at a time, over
 * real codes, commitments and signatures.
 */

const CIRCLE = 'c1c1c1c1-2222-4333-8444-555555555555';
const CIRCLE16 = uuidToBytes(CIRCLE);
const NOW = 1_790_300_000;

// Accounts are made while the suites are collected, so libsodium is ready first.
await sodiumInit.ready;
const sodium = sodiumInit;
beforeAll(async () => {
  await initCrypto();
});

interface Acct {
  uid: string;
  sk: Uint8Array;
  signing: Uint8Array;
  sharing: Uint8Array;
}

function acct(n: number): Acct {
  const h = n.toString(16).padStart(2, '0');
  const pair = sodium.crypto_sign_seed_keypair(new Uint8Array(32).fill(n));
  return {
    uid: `${h}${h}${h}${h}-0000-4000-8000-0000000000${h}`,
    sk: pair.privateKey,
    signing: pair.publicKey,
    sharing: sodium.crypto_scalarmult_base(new Uint8Array(32).fill(n ^ 0x5a)),
  };
}

const member = (a: Acct, over: Partial<Member> = {}): Member => ({
  userId: a.uid,
  uid: uuidToBytes(a.uid),
  sharing: a.sharing,
  signing: a.signing,
  confirmed: true,
  listed: true,
  listedRole: 'member',
  statements: [],
  personConfirmedKeys: false,
  serverSaysKeyless: false,
  ...over,
});

function statement(signer: Acct, kind: 1 | 2 | 3, subject: Acct | null, atVersion: number, issuedAt: number, circle = CIRCLE): HeldStatement {
  const fields: MembershipStatement = {
    kind,
    circleId: circle,
    statementId: crypto.randomUUID(),
    signerUserId: signer.uid,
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
    signature: sodium.crypto_sign_detached(membershipStatementDigest(bytes), signer.sk),
    signer: signer.uid,
    subject: subject?.uid,
  };
}

const S = new Uint8Array(32).fill(0x33);
const code = (a: Acct) => memberCode(S, uuidToBytes(a.uid));
const commitment = (a: Acct) => keyCommitment(S, code(a), a.sharing, a.signing);

function fact(
  a: Acct,
  version: number,
  state: EntryState,
  role: ChainRole,
  over: Partial<{ lastIncluded: number; departureMayCount: boolean; inclusion: string | null; lastNamedNotPending: number }> = {},
) {
  const lastIncluded = over.lastIncluded ?? (state === 'included' ? version : 0);
  return [hex(code(a)), {
    version,
    state,
    role,
    commitment: commitment(a),
    lastIncluded,
    departureMayCount: over.departureMayCount ?? true,
    // As apply() leaves it for a code included (or carried with the same keys since).
    inclusion: over.inclusion !== undefined ? over.inclusion : lastIncluded > 0 && state !== 'removed' ? hex(commitment(a)) : null,
    lastNamedNotPending: over.lastNamedNotPending ?? (state === 'pending' ? lastIncluded : version),
    vouchedKeys: null as { sharing: Uint8Array; signing: Uint8Array } | null,
  }] as const;
}

const view = (facts: Facts, members: Member[], overlay: Overlay = new Map(), v0 = 1, roleOverlay: RoleOverlay = new Map()): View => ({ circle: CIRCLE16, secret: S, v0, facts, overlay, roleOverlay, members });

function body(kind: RecordKind, version: number, signer: Acct, entries: Array<[Acct, EntryState, ChainRole]>, over: Partial<RecordBody> = {}): RecordBody {
  const es = entries
    .map(([a, state, role]) => ({ code: code(a), state, role, commitment: commitment(a) }))
    .sort((x, y) => (hex(x.code) < hex(y.code) ? -1 : 1));
  const first = kind === 'genesis' || kind === 'transition';
  return {
    format: 1,
    kind,
    circleId: CIRCLE16,
    version,
    prevVersion: first ? 0 : version - 1,
    prevChain: first ? new Uint8Array(32) : new Uint8Array(32).fill(9),
    linkTo: kind === 'genesis' ? 0 : version - 1,
    signerCode: code(signer),
    issuedAt: BigInt(NOW - 60),
    entries: es,
    ...over,
  };
}

describe('the crypto the rules use', () => {
  it('a signature over a 32-byte digest, and nothing else', () => {
    const A = acct(1);
    const digest = new Uint8Array(32).fill(4);
    const sig = sodium.crypto_sign_detached(digest, A.sk);
    expect(verifyEd25519Digest(sig, digest, A.signing)).toBe(true);
    expect(verifyEd25519Digest(sig, new Uint8Array(32).fill(5), A.signing)).toBe(false);
    expect(verifyEd25519Digest(sig, digest, acct(2).signing)).toBe(false);
    expect(verifyEd25519Digest(sig.slice(0, 63), digest, A.signing)).toBe(false);
  });

  it('a link opens to a 32-byte key under its newer key, or to nothing', () => {
    const from = new Uint8Array(32).fill(3);
    const nonce = new Uint8Array(24).fill(1);
    const seal = (plain: Uint8Array, key = from, n = nonce) => ({ nonce: hex(n), encrypted_key: hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plain, null, null, n, key)) });
    expect(hex(openKeyChainLink(from, seal(new Uint8Array(32).fill(2)))!)).toBe(hex(new Uint8Array(32).fill(2)));
    expect(openKeyChainLink(new Uint8Array(32).fill(4), seal(new Uint8Array(32).fill(2)))).toBeNull();
    expect(openKeyChainLink(from, seal(new Uint8Array(31).fill(2))), 'not a key').toBeNull();
    expect(openKeyChainLink(from, { ...seal(new Uint8Array(32).fill(2)), nonce: 'zz' })).toBeNull();
    expect(openKeyChainLink(from, { nonce: hex(new Uint8Array(12)), encrypted_key: seal(new Uint8Array(32)).encrypted_key })).toBeNull();
  });
});

describe('eligibility', () => {
  it('the chain counts them here with exactly these keys', () => {
    const A = acct(1);
    const B = acct(2);
    const v = view(new Map([fact(A, 3, 'included', 'owner'), fact(B, 3, 'included', 'member')]), [member(A), member(B)]);
    expect(eligibility(v, member(B), NOW, false)).toMatchObject({ eligible: true, basis: 'countedByChain' });
    // Other keys than the chain's: not (a).
    const C = acct(3);
    expect(eligibility(v, member(B, { sharing: C.sharing }), NOW, false).eligible).toBe(false);
    // Not confirmed here: nothing.
    expect(eligibility(v, member(B, { confirmed: false }), NOW, false).eligible).toBe(false);
  });

  it('an admission by an owner or admin in the chain, at or after their last naming and the first record', () => {
    const A = acct(1);
    const B = acct(2);
    const X = acct(4);
    const facts = new Map([fact(A, 3, 'included', 'owner'), fact(B, 3, 'included', 'member'), fact(X, 2, 'removed', 'member')]);
    const late = member(X, { statements: [statement(A, 3, X, 3, NOW - 100)] });
    const v = view(facts, [member(A), member(B), late]);
    expect(eligibility(v, late, NOW, false)).toMatchObject({ eligible: true, basis: 'admission', removedByOwnerOrAdmin: true, removedAtVersion: 2 });
    // Before the removal: not.
    const early = member(X, { statements: [statement(A, 3, X, 1, NOW - 100)] });
    expect(eligibility(view(facts, [member(A), member(B), early]), early, NOW, false).eligible).toBe(false);
    // By a plain member of the chain: not.
    const byMember = member(X, { statements: [statement(B, 3, X, 3, NOW - 100)] });
    expect(eligibility(view(facts, [member(A), member(B), byMember]), byMember, NOW, false).eligible).toBe(false);
    // Signed by a key this browser doesn't confirm for A: not.
    const unconfirmedSigner = view(facts, [member(A, { confirmed: false }), member(B), late]);
    expect(eligibility(unconfirmedSigner, late, NOW, false).eligible).toBe(false);
  });

  it('by an invitation from a chain admin, unexpired at the hand-over; the doubtful cases are flagged', () => {
    const A = acct(1);
    const B = acct(2);
    const J = acct(5);
    const facts = new Map([fact(A, 3, 'included', 'owner'), fact(B, 3, 'included', 'member')]);
    const invited = member(J, { statements: [statement(A, 1, J, 3, NOW - 100)] });
    const v = view(facts, [member(A), member(B), invited]);
    expect(eligibility(v, invited, NOW, false)).toMatchObject({ eligible: true, basis: 'invitation' });
    // Expired (past the grace): flagged, not eligible.
    const expired = eligibility(v, invited, NOW + INVITATION_LIFETIME_SECS + 301, false);
    expect(expired).toMatchObject({ eligible: false, invitationExpired: true });
    // Signed by a plain member: flagged.
    const byMember = member(J, { statements: [statement(B, 1, J, 3, NOW - 100)] });
    expect(eligibility(view(facts, [member(A), member(B), byMember]), byMember, NOW, false)).toMatchObject({ eligible: false, invitationSignerNotChainAdmin: true });
    // An address invitation with no signed id: flagged.
    const byAddress = member(J, { statements: [statement(A, 2, null, 3, NOW - 100)] });
    expect(eligibility(view(facts, [member(A), member(B), byAddress]), byAddress, NOW, false)).toMatchObject({ eligible: false, emailInvitationWithoutSignedId: true });
    // A delivery: only when the server says they hold no key.
    expect(eligibility(v, invited, NOW, true).eligible).toBe(false);
    expect(eligibility(v, { ...invited, serverSaysKeyless: true }, NOW, true).basis).toBe('invitation');
  });

  it('to be handed the key only: counted with other keys, and this person confirmed their keys', () => {
    const A = acct(1);
    const B = acct(2);
    const C = acct(3);
    const v = view(new Map([fact(A, 3, 'included', 'owner'), fact(B, 3, 'included', 'member')]), [member(A)]);
    const changed = member(B, { sharing: C.sharing, personConfirmedKeys: true });
    expect(eligibility(v, changed, NOW, true)).toMatchObject({ eligible: true, basis: 'personConfirmed' });
    expect(eligibility(v, changed, NOW, false).eligible).toBe(false);
  });

  it('a removal in a record rejected here counts, at its version', () => {
    const A = acct(1);
    const B = acct(2);
    const v = view(new Map([fact(A, 3, 'included', 'owner'), fact(B, 3, 'included', 'member')]), [member(A), member(B)], new Map([[hex(code(B)), 4]]));
    expect(eligibility(v, member(B), NOW, false)).toMatchObject({ eligible: false, removedByOwnerOrAdmin: true, removedAtVersion: 4 });
  });
});

describe('what the chain counts', () => {
  it('removed: never; departed: while listed, or a departure that may not count', () => {
    const A = acct(1);
    const v = view(new Map([fact(A, 3, 'departed', 'member')]), []);
    expect(counts(v, hex(code(A)), true)).toBe(true);
    expect(counts(v, hex(code(A)), false)).toBe(false);
    const r1 = view(new Map([fact(A, 3, 'departed', 'admin', { departureMayCount: false })]), []);
    expect(counts(r1, hex(code(A)), false)).toBe(true);
    expect(counts(view(new Map([fact(A, 3, 'removed', 'member')]), []), hex(code(A)), true)).toBe(false);
  });
});

describe('the rules that read the chain before a record (2.4)', () => {
  const A = acct(1);
  const B = acct(2);
  const C = acct(3);
  const facts = () => new Map([fact(A, 4, 'included', 'owner'), fact(B, 4, 'included', 'member'), fact(C, 4, 'pending', 'member', { lastIncluded: 2 })]);
  const prev: Previous = { version: 4, format: 1, rejected: false, misattributed: false };

  it('nobody included or pending before is dropped', () => {
    const ok = body('rotation', 5, A, [[A, 'included', 'owner'], [B, 'included', 'member'], [C, 'pending', 'member']]);
    expect(checkAgainstPrevious(ok, facts(), new Map(), prev, 1)).toBeNull();
    const drops = body('rotation', 5, A, [[A, 'included', 'owner'], [B, 'included', 'member']]);
    expect(checkAgainstPrevious(drops, facts(), new Map(), prev, 1)).toBe('structure');
  });

  it('rules 4/4a: a carried member keeps its last commitment; a removed member is never carried as pending', () => {
    const other = { ...body('rotation', 5, A, [[A, 'included', 'owner'], [B, 'included', 'member'], [C, 'pending', 'member']]) };
    other.entries = other.entries.map((e) => (hex(e.code) === hex(code(C)) ? { ...e, commitment: new Uint8Array(32).fill(1) } : e));
    expect(checkAgainstPrevious(other, facts(), new Map(), prev, 1)).toBe('structure');
    const f = facts();
    f.set(...fact(C, 4, 'removed', 'member'));
    const carried = body('rotation', 5, A, [[A, 'included', 'owner'], [B, 'included', 'member'], [C, 'pending', 'member']]);
    expect(checkAgainstPrevious(carried, f, new Map(), prev, 1)).toBe('structure');
  });

  it('link_to is at least the signer\'s last inclusion, and the anchor', () => {
    const f = facts();
    const low = body('rotation', 5, A, [[A, 'included', 'owner'], [B, 'included', 'member'], [C, 'pending', 'member']], { linkTo: 3 });
    expect(checkAgainstPrevious(low, f, new Map(), prev, 1)).toBe('floor');
    const byC = body('rotation', 5, C, [[A, 'pending', 'owner'], [B, 'pending', 'member'], [C, 'included', 'member']], { linkTo: 2 });
    expect(checkAgainstPrevious(byC, f, new Map(), prev, 1)).toBeNull();
    expect(checkAgainstPrevious(byC, f, new Map(), prev, 3)).toBe('floor');
  });
});

describe('roles and removals (2.5)', () => {
  const O = acct(1);
  const D = acct(2);
  const M = acct(3);
  const facts = () => new Map([fact(O, 4, 'included', 'owner'), fact(D, 4, 'included', 'admin'), fact(M, 4, 'included', 'member')]);
  const members = () => [member(O), member(D), member(M)];

  it('a plain member changes no role and removes nobody; an admin removes a member, never the owner', () => {
    const v = view(facts(), members());
    expect(checkAuthority(v, body('rotation', 5, M, [[O, 'included', 'owner'], [D, 'included', 'member'], [M, 'included', 'member']]), 'member')).toBe('role');
    expect(checkAuthority(v, body('rotation', 5, M, [[O, 'included', 'owner'], [D, 'removed', 'admin'], [M, 'included', 'member']]), 'member')).toBe('removal');
    expect(checkAuthority(v, body('rotation', 5, D, [[O, 'included', 'owner'], [D, 'included', 'admin'], [M, 'removed', 'member']]), 'admin')).toBeNull();
    expect(checkAuthority(v, body('rotation', 5, D, [[O, 'removed', 'owner'], [D, 'included', 'admin'], [M, 'included', 'member']]), 'admin')).toBe('removal');
    // The owner changes roles.
    expect(checkAuthority(v, body('rotation', 5, O, [[O, 'included', 'owner'], [D, 'included', 'member'], [M, 'included', 'admin']]), 'owner')).toBeNull();
  });

  it('an admin the list names owner may remove the old owner and name itself owner, in that record', () => {
    const v = view(facts(), members());
    const claim = body('rotation', 5, D, [[O, 'removed', 'owner'], [D, 'included', 'owner'], [M, 'included', 'member']]);
    expect(checkAuthority(v, claim, 'owner')).toBeNull();
    expect(checkAuthority(v, claim, 'admin'), 'without the list naming it owner: no claim').not.toBeNull();
  });
});

describe('the facts a record leaves', () => {
  it('a removal stands until an inclusion; a departure by a plain member of an admin does not count', () => {
    const O = acct(1);
    const D = acct(2);
    const M = acct(3);
    const facts: Facts = new Map([fact(O, 4, 'included', 'owner'), fact(D, 4, 'included', 'admin'), fact(M, 4, 'removed', 'member')]);
    apply(facts, body('rotation', 5, M, [[O, 'included', 'owner'], [D, 'departed', 'admin'], [M, 'pending', 'member']]), 'member');
    expect(facts.get(hex(code(M)))?.state, 'a pending entry never replaces a removal').toBe('removed');
    expect(facts.get(hex(code(D)))).toMatchObject({ state: 'departed', departureMayCount: false, lastIncluded: 4 });
    apply(facts, body('rotation', 6, O, [[O, 'included', 'owner'], [D, 'departed', 'admin'], [M, 'included', 'member']]), 'owner');
    expect(facts.get(hex(code(M)))).toMatchObject({ state: 'included', version: 6, lastIncluded: 6 });
    expect(facts.get(hex(code(D)))?.departureMayCount).toBe(true);
  });

  it('a record accepted after rejected ones takes their counting removals, at their versions, unless it includes them', () => {
    const O = acct(1);
    const X = acct(4);
    const Y = acct(5);
    const facts: Facts = new Map([fact(O, 4, 'included', 'owner'), fact(X, 4, 'included', 'member'), fact(Y, 4, 'included', 'member')]);
    const rejected = parse(body('rotation', 5, O, [[O, 'included', 'owner'], [X, 'removed', 'member'], [Y, 'removed', 'member']]));
    const seen: Seen = new Map([[5, { wire: rejected, chain: new Uint8Array(32), state: 'rejected', countingRemovals: new Set([hex(code(X)), hex(code(Y))]), signed: false }]]);
    // The repair names neither removal: X's comes from the rejected record, at v5; Y is included again.
    applyAccepted(facts, seen, 4, body('repair', 6, O, [[O, 'included', 'owner'], [Y, 'included', 'member']]), 'owner');
    expect(facts.get(hex(code(X)))).toMatchObject({ state: 'removed', version: 5, lastIncluded: 4, departureMayCount: true });
    expect(facts.get(hex(code(Y)))).toMatchObject({ state: 'included', version: 6 });
    // Only records rejected after `after` and before the accepted one.
    const later: Facts = new Map([fact(O, 4, 'included', 'owner'), fact(X, 4, 'included', 'member'), fact(Y, 4, 'included', 'member')]);
    applyAccepted(later, seen, 5, body('repair', 6, O, [[O, 'included', 'owner'], [Y, 'included', 'member']]), 'owner');
    expect(later.get(hex(code(X)))?.state).toBe('included');
  });
});

/** A record's WIRE, read (tags of zeros: the rules here don't read them). */
function parse(b: RecordBody) {
  const bytes = encodeBody(b);
  const w = new Uint8Array([...bytes, ...new Uint8Array(b.kind === 'transition' ? 64 : 32)]);
  return parseWire(w);
}

describe('whom a record may include, and including a removed member again', () => {
  it('everyone included matches a confirmed member who is eligible; a first record needs confirmation only', () => {
    const O = acct(1);
    const M = acct(3);
    const Z = acct(6);
    const v = view(new Map([fact(O, 4, 'included', 'owner'), fact(M, 4, 'included', 'member')]), [member(O), member(M), member(Z)]);
    expect(checkIncluded(v, body('rotation', 5, O, [[O, 'included', 'owner'], [M, 'included', 'member']]), NOW)).toEqual({ notAllowed: [], unmatched: 0 });
    expect(checkIncluded(v, body('rotation', 5, O, [[O, 'included', 'owner'], [M, 'included', 'member'], [Z, 'included', 'member']]), NOW).notAllowed).toEqual([Z.uid]);
    const W = acct(7);
    expect(checkIncluded(v, body('rotation', 5, O, [[O, 'included', 'owner'], [M, 'included', 'member'], [W, 'included', 'member']]), NOW).unmatched).toBe(1);
    const noFacts = view(new Map(), [member(O), member(Z)]);
    expect(checkIncluded(noFacts, body('transition', 5, O, [[O, 'included', 'owner'], [Z, 'included', 'member']], { linkTo: 4 }), NOW)).toEqual({ notAllowed: [], unmatched: 0 });
  });

  it('a removed member comes back only with an admission made after the removal', () => {
    const O = acct(1);
    const X = acct(4);
    const facts: Facts = new Map([fact(O, 4, 'included', 'owner'), fact(X, 3, 'removed', 'member')]);
    const re = body('rotation', 5, O, [[O, 'included', 'owner'], [X, 'included', 'member']]);
    expect(reinclusionsEligible(view(facts, [member(O), member(X)]), re, NOW)).toBe(false);
    const admitted = member(X, { statements: [statement(O, 3, X, 4, NOW - 50)] });
    expect(reinclusionsEligible(view(facts, [member(O), admitted]), re, NOW)).toBe(true);
  });
});

describe('the walk to the anchor', () => {
  const key = (n: number) => new Uint8Array(32).fill(n);
  function sealed(from: number, to: number, keyFrom: Uint8Array, keyTo: Uint8Array) {
    const nonce = new Uint8Array(24).fill(from * 16 + to);
    return { from_version: from, to_version: to, nonce: hex(nonce), encrypted_key: hex(sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(keyTo, null, null, nonce, keyFrom)) };
  }
  /** A genesis at v1 made with key 1, whose tag the anchor check verifies. */
  function genesisAnchor() {
    const O = acct(1);
    const b = { ...body('genesis', 1, O, [[O, 'included', 'owner']]), linkTo: 0 };
    const bytes = encodeBody(b);
    const w = parseWire(new Uint8Array([...bytes, ...keyTag(key(1), parseWire(new Uint8Array([...bytes, ...new Uint8Array(32)])).digest)]));
    return { anchor: anchorCheckOf(w), wire: w };
  }

  it('walks down one step at a time to the anchor and checks it', () => {
    const { anchor } = genesisAnchor();
    const links = [sealed(3, 2, key(3), key(2)), sealed(2, 1, key(2), key(1))];
    const r = walkToAnchor(anchor, [[3, key(3)]], links, new Map());
    expect(r && hex(r.anchorKey)).toBe(hex(key(1)));
    expect(r!.walked.map((w) => w.version)).toEqual([2, 1]);
  });

  it('a wrong anchor key (J fails) or a missing link: no walk', () => {
    const { anchor } = genesisAnchor();
    expect(walkToAnchor(anchor, [[3, key(3)]], [sealed(3, 2, key(3), key(2)), sealed(2, 1, key(2), key(9))], new Map())).toBeNull();
    expect(walkToAnchor(anchor, [[3, key(3)]], [sealed(3, 2, key(3), key(2))], new Map())).toBeNull();
  });

  it('a step of more than one version only where a held record names it', () => {
    const { anchor } = genesisAnchor();
    const O = acct(1);
    const r3 = parse(body('rotation', 3, O, [[O, 'included', 'owner']], { linkTo: 1 }));
    const seen: Seen = new Map([[3, { wire: r3, chain: new Uint8Array(32), state: 'reference', countingRemovals: new Set(), signed: false }]]);
    expect(stepAllowed(new Map(), 1, 3, 1)).toBe(false);
    expect(stepAllowed(seen, 1, 3, 1)).toBe(true);
    expect(stepAllowed(seen, 2, 3, 1), 'never below the anchor').toBe(false);
    // A held record's tag must verify the key the walk reaches for it: r3's tag is zeros here.
    expect(walkToAnchor(anchor, [[3, key(3)]], [sealed(3, 1, key(3), key(1))], seen)).toBeNull();
  });
});

describe('a chain prefix and a contiguous run', () => {
  function signed(b: RecordBody, signer: Acct, keyV: Uint8Array) {
    const bytes = encodeBody(b);
    const digest = parseWire(new Uint8Array([...bytes, ...new Uint8Array(32)])).digest;
    const tag = keyTag(keyV, digest);
    const wire = parseWire(new Uint8Array([...bytes, ...tag]));
    return { wire, signature: sodium.crypto_sign_detached(signedDigest(wire.bodyBytes, wire.keyTag), signer.sk) };
  }

  it('the prefix goes on through a refused record: a plain member\'s removal of the owner is refused, the chain continues', () => {
    const O = acct(1);
    const M = acct(3);
    const sec = circleSecret(new Uint8Array(32).fill(1));
    // Codes under the real S for this test.
    const c = (a: Acct) => memberCode(sec, uuidToBytes(a.uid));
    const cm = (a: Acct) => keyCommitment(sec, c(a), a.sharing, a.signing);
    const mk = (kind: RecordKind, v: number, signer: Acct, es: Array<[Acct, EntryState, ChainRole]>, prevChain: Uint8Array, linkTo: number) => ({
      format: 1, kind, circleId: CIRCLE16, version: v, prevVersion: kind === 'genesis' ? 0 : v - 1, prevChain, linkTo, signerCode: c(signer), issuedAt: BigInt(NOW - 60),
      entries: es.map(([a, state, role]) => ({ code: c(a), state, role, commitment: cm(a) })).sort((x, y) => (hex(x.code) < hex(y.code) ? -1 : 1)),
    }) as RecordBody;
    const r1 = signed(mk('genesis', 1, O, [[O, 'included', 'owner']], new Uint8Array(32), 0), O, new Uint8Array(32).fill(1));
    const r2 = signed(mk('rotation', 2, O, [[O, 'included', 'owner'], [M, 'included', 'member']], recordChain(r1.wire), 1), O, new Uint8Array(32).fill(2));
    const r3 = signed(mk('rotation', 3, M, [[O, 'removed', 'owner'], [M, 'included', 'member']], recordChain(r2.wire), 2), M, new Uint8Array(32).fill(3));
    const served = new Map([[1, [r1.wire, r1.signature]], [2, [r2.wire, r2.signature]], [3, [r3.wire, r3.signature]]] as const) as unknown as Map<number, [typeof r1.wire, Uint8Array]>;
    const run = contiguousRun(served, new Map(), 3)!;
    expect(run.map(([v]) => v)).toEqual([1, 2, 3]);
    const out = judgePrefix(CIRCLE16, sec, anchorCheckOf(r1.wire), run, [member(O), member(M)], false, NOW);
    expect(out.rows).toEqual([{ version: 3, state: 'rejected', problem: 'removal', notAllowed: [], unmatched: 0 }]);
    expect(out.head?.version).toBe(2);
    expect(out.facts.get(hex(c(O)))?.state).toBe('included');
    // A signature that fails under a matched signer stops the prefix there: it
    // waits, never passed over.
    const bad = { ...r2, signature: new Uint8Array(64) };
    const run2: typeof run = [run[0], [2, bad.wire, bad.signature, run[1][3]]];
    const out2 = judgePrefix(CIRCLE16, sec, anchorCheckOf(r1.wire), run2, [member(O), member(M)], false, NOW);
    expect(out2.rows[0]).toMatchObject({ version: 2, state: 'waiting', problem: 'signature' });
    expect(out2.head?.version).toBe(1);
    // A run that breaks does not reach its end.
    const gap = new Map([[1, [r1.wire, r1.signature]], [3, [r3.wire, r3.signature]]] as const) as unknown as Map<number, [typeof r1.wire, Uint8Array]>;
    expect(contiguousRun(gap, new Map(), 3)).toBeNull();
    // Contiguous versions whose chain doesn't link: no run.
    const r3x = signed(mk('rotation', 3, M, [[O, 'included', 'owner'], [M, 'included', 'member']], new Uint8Array(32).fill(7), 2), M, new Uint8Array(32).fill(3));
    const unlinked = new Map([[1, [r1.wire, r1.signature]], [2, [r2.wire, r2.signature]], [3, [r3x.wire, r3x.signature]]] as const) as unknown as Map<number, [typeof r1.wire, Uint8Array]>;
    expect(contiguousRun(unlinked, new Map(), 3)).toBeNull();
    // A run that starts above the first record starts from a record this browser holds, by its chain value.
    const fromHeld = new Map([[2, [r2.wire, r2.signature]], [3, [r3.wire, r3.signature]]] as const) as unknown as Map<number, [typeof r1.wire, Uint8Array]>;
    const held = (chain: Uint8Array): Map<number, HeldStep> => new Map([[1, { chain, format: 1 }]]);
    expect(contiguousRun(fromHeld, held(recordChain(r1.wire)), 3)?.map(([v]) => v)).toEqual([2, 3]);
    expect(contiguousRun(fromHeld, held(new Uint8Array(32).fill(8)), 3)).toBeNull();
  });
});

describe('a listed member with no published keys', () => {
  it('is read as listed and nothing more: never confirmed, whatever the app passed', () => {
    const X = acct(4);
    const zero = new Uint8Array(32);
    const both = readMember({ ...member(X), sharing: zero, signing: zero });
    expect([both.keyless, both.confirmed], 'confirmed = true is overridden').toEqual([true, false]);
    expect(readMember({ ...member(X), sharing: zero })).toMatchObject({ keyless: true, confirmed: false });
    expect(readMember({ ...member(X), signing: zero })).toMatchObject({ keyless: true, confirmed: false });
    const { sharing: _s, signing: _g, ...noKeys } = member(X);
    void _s;
    void _g;
    expect(readMember({ ...noKeys, confirmed: false })).toMatchObject({ keyless: true, confirmed: false, listed: true });
    expect(() => readMember({ ...noKeys, confirmed: true }), 'the app never calls one confirmed').toThrow(RangeError);
    expect(() => readMember({ ...member(X), signing: new Uint8Array(31) })).toThrow(RangeError);
    expect(readMember(member(X))).toMatchObject({ keyless: false, confirmed: true });
  });

  it('counts as listed: a departure the chain saw doesn\'t count while they are listed', () => {
    const D = acct(2);
    const facts: Facts = new Map([fact(D, 3, 'departed', 'member', { lastIncluded: 2 })]);
    const { sharing: _s, signing: _g, ...noKeys } = member(D);
    void _s;
    void _g;
    const listed = view(facts, [readMember({ ...noKeys, confirmed: false })]);
    expect(countsCode(listed, hex(code(D))), 'listed').toBe(true);
    const off = view(facts, [readMember({ ...noKeys, confirmed: false, listed: false })]);
    expect(countsCode(off, hex(code(D))), 'off the list').toBe(false);
    // And an admission for them makes nobody eligible: no keys to bind.
    const O = acct(1);
    const withAdmission = view(new Map([fact(O, 3, 'included', 'owner'), fact(D, 3, 'departed', 'member')]), [
      member(O),
      readMember({ ...noKeys, confirmed: false, statements: [statement(O, 3, D, 3, NOW - 60)] }),
    ]);
    const e = eligibility(withAdmission, withAdmission.members[1], NOW, false);
    expect([e.eligible, e.basis]).toEqual([false, undefined]);
  });
});
