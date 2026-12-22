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

/**
 * The records import: what a browser does with a circle's refresh records once
 * its keys are imported. The web port of the CryptoManager side of the mobile
 * SDK's refresh.rs, function for function: the checks of every new record (its
 * structure, links and signature, then whom it includes), the version states,
 * the fork rule, the anchor check and the circle's secret S, the version this
 * browser seals under, and eligibility and the chain's roles for the rest of
 * the app.
 *
 * The keys stay the web's (lib/crypto), reached through `KeyStore`; the state a
 * later load needs is kept per account (lib/refreshState); S lives in memory
 * only and is derived again on each load, after the anchor check.
 *
 * This browser's own records are built by lib/refreshBuild and taken here
 * once the server took them. Not here yet: the heads it publishes, and the
 * settlement of a fork. A forked circle waits.
 */

import { verifyEd25519Digest } from './crypto';
import { buildGenesis, buildRecord, RecordRefused, type BuildRequest, type BuiltRecord, type RecordMaterial } from './refreshBuild';
import {
  chainValue,
  circleSecret,
  ctEqual,
  decodeHead,
  encodeHead,
  entryOf,
  headDigest,
  keyCommitment,
  keyTagMatches,
  keyTagVerifies,
  memberCode,
  parseWire,
  recordChain,
  recordWireChain,
  uuidToBytes,
  wireBytes,
  type ChainRole,
  type Head,
  type RecordFormat,
  type WireRecord,
} from './refreshRecord';
import {
  anchorCheckOf,
  anchorKeyOk,
  applyAccepted,
  checkAgainstPrevious,
  checkAuthority,
  checkIncluded,
  contiguousRun,
  eligibility,
  halfCounts,
  refuseUnvouchedRecords,
  hex,
  judgePrefix,
  linksTo,
  matchSigner,
  misattributedTo,
  namedBefore,
  previousOf,
  recordSignatureVerifies,
  refuseFailingHalf,
  removalsByItsSignerCode,
  removalsOfARefusedClaim,
  roleOf,
  roleOfCode,
  sameAnchor,
  signatureVerifiedHere,
  vouchIncludedKeys,
  thenRejected,
  tipAccepted,
  statusOf,
  stepAllowed,
  unhex,
  vouchesForItsTag,
  walkToAnchor,
  type AnchorCheck,
  type ChainHead,
  type ChainLink,
  type Facts,
  readMember,
  type ListedMember,
  type Member,
  type MemberEligibility,
  type Overlay,
  type OwnPrevious,
  type PrefixOutcome,
  type RoleOverlay,
  type RecordProblem,
  type RecordVersionState,
  type Seen,
  type SeenRecord,
  type Served,
  type Tip,
  type VersionStatus,
} from './refreshRules';
import {
  forgetRecordState,
  MAX_KEPT_CHAINS,
  readRecordState,
  recordStateBad,
  recordStateLatchedMark,
  recordStateLeft,
  recordStateReadable,
  writeRecordState,
  type StoredChain,
} from './refreshState';

/** The web's circle keys, as the import reads and changes them. */
export interface KeyStore {
  /** Every key held for the circle, at a version >= 1. */
  held(circleId: string): Array<[number, Uint8Array]>;
  /**
   * Drop the key held for (circle, version): a copy whose record's tag it fails is
   * never used again, to seal or to read. Whether one was held.
   */
  drop(circleId: string, version: number): boolean;
  /** Store a key the walk verified for a version not held yet; never overwrites. */
  addVerified(circleId: string, version: number, key: Uint8Array): boolean;
}

/** One version of this browser's chain, as the fork rule reads it. */
export interface ChainStep {
  chain: Uint8Array;
  signer: Uint8Array;
  /**
   * Kept: the wire_chain of the copy this browser took here (its signature
   * verified here, or taken on the account's own head's word): what a format-2
   * record after it links. Undefined: not known here (a state kept before
   * format 2); the head's is learned again from the head record served again
   * (`headVersions`).
   */
  wire?: Uint8Array;
  /** Kept (format 1 when not known): formats only go up within a circle. */
  format: RecordFormat;
  /**
   * What vouched for its key here: kept when its record vouched for its tag
   * (taken, its signature verified), so that after a reload a copy of the
   * version's key is checked against it, served again or not.
   */
  kept?: KeptTag;
}

/** A record's key tag and digest: enough to check a copy of its key. */
export interface KeptTag {
  tag: Uint8Array;
  digest: Uint8Array;
}

/** Everything this browser keeps about one circle's chain. */
export class CircleChain {
  /** Kept. None: no record taken yet. */
  head: ChainHead | null = null;
  /**
   * The lowest accepted version whose record's ML-DSA half verified here under its signer's key (or
   * this browser's own paired genesis): from it on, an X-Wing seal of the circle's key needs its
   * half. Only goes down; kept (`StoredChain.pairsFrom`).
   */
  pairsFrom: number | null = null;
  /** Kept: the version this browser may seal under (0: none). */
  sealing = 0;
  /** Kept (an entry exists): records exist for this circle, so it is never legacy again. */
  latched = false;
  /** Kept: a fork was seen; the circle waits until it settles. */
  forked = false;
  /** Kept. */
  anchor: AnchorCheck | null = null;
  /** Kept, as of the head. */
  facts: Facts = new Map();
  /** S, set only after the anchor check; this page load only, never stored. */
  secret: Uint8Array | null = null;
  /** This page load only: the records held, by version. */
  seen: Seen = new Map();
  /** This page load only: the records were imported at least once. */
  imported = false;
  /** This page load only: this browser's own record, until the server serves it back. */
  own: { wire: WireRecord } | null = null;
  /** Kept: this browser's chain values and signers up to its head, the last 100. */
  history = new Map<number, ChainStep>();
  /** The last write of this state didn't hold: nothing is sealed until one does. */
  unsaved = false;
  /**
   * Kept: every version above the head where a record waits here (on its
   * signature, missing under a served one, a link or a walk), each with the
   * chain value of that record. No record is built while any waits, as
   * while forked: a rotation on the stale head would include whoever that
   * record removed. Each is decided only by its own record (`decides`):
   * taken, or refused once it can be judged, or the head passing its
   * version through it. An import that withholds it, a reload, another
   * page's state, or another record served for that version (a second
   * candidate: the version waits as a fork) decides nothing. A wait found
   * later is added, never a replacement.
   */
  waiting = new Map<number, Uint8Array>();
  /**
   * Kept: every version passed over above the head (a record rejected here,
   * for whom it includes or as MISATTRIBUTED), each with its record's chain
   * value, exactly as a wait is kept. Settled only when the head reaches that
   * version through it (`passes`). After a reload it waits for its own
   * record: until this load judges that record again, nothing is built on the
   * head and nothing is sealed (`pendingPassOvers`), and what it counted (its
   * removals, and the roles a rejection for whom it includes moved) still
   * counts (`overlays`), or a server withholding it would have its removals
   * forgotten. Another record served for that version is a second candidate,
   * as for a wait.
   */
  passedOver = new Map<number, PassOver>();
  /**
   * The entry kept for this circle doesn't hold together: it stays as it is,
   * never written over, and the circle is held latched and forked (it
   * waits).
   */
  strict = false;
  /**
   * This page load only: latched only because the kept state couldn't be read
   * when this browser imported the circle. Never written; once the state
   * reads again the chain is dropped and the circle loaded as kept, so a
   * circle without records isn't left waiting for a first record and one with
   * records kept is never decided legacy.
   */
  provisionalLatch = false;
  /** What is kept for this circle as this page last read or wrote it (`keptText`); null: nothing. */
  keptText: string | null = null;

  /** A circle with records, or latched by a head: never legacy. */
  isRecorded(): boolean {
    return this.latched || this.head !== null || this.own !== null;
  }

  /**
   * Whether `key` is `version`'s key, by what vouches for that version here:
   * up to the head, the tag kept of a record that vouched for it (after a
   * reload too, served again or not) comes first, so a signed copy of the same
   * body with another tag never outranks it; else a record held that vouches
   * for its tag. Undefined: nothing vouches for that version here.
   */
  keyVouched(version: number, key: Uint8Array): boolean | undefined {
    if (this.head && version <= this.head.version) {
      const kept = this.history.get(version)?.kept;
      if (kept) return keyTagVerifies(key, kept.digest, kept.tag);
    }
    const seen = this.seen.get(version);
    return seen && vouchesForItsTag(seen) ? keyTagMatches(seen.wire, key) : undefined;
  }

  /** Whether the record waited on at `version` was judged here (taken or refused), or the head passed that version through it. */
  decides(version: number, waitedOn: Uint8Array): boolean {
    const step = this.history.get(version);
    return !!step && ctEqual(step.chain, waitedOn);
  }

  /** A version passed over is settled only once the head reaches it through its own record. */
  passes(version: number, passedOn: PassOver): boolean {
    return (this.head?.version ?? 0) >= version && this.decides(version, passedOn.chain);
  }

  /**
   * The versions passed over whose own record this load hasn't judged again
   * (rejected, with the kept chain value): while any is, no record is built
   * and nothing is sealed.
   */
  pendingPassOvers(): number[] {
    return [...this.passedOver]
      .filter(([version, kept]) => {
        const seen = this.seen.get(version);
        return !(seen && seen.state === 'rejected' && ctEqual(seen.chain, kept.chain));
      })
      .map(([version]) => version);
  }

  /** The record this browser keeps for a version above the head: a wait's, or a pass-over's. */
  keptAbove(version: number): Uint8Array | undefined {
    return this.waiting.get(version) ?? this.passedOver.get(version)?.chain;
  }

  /**
   * Behind is this browser's own knowledge: a version it waits on, or passed
   * over and kept (judged in this load or not), above its head, or above its
   * own record not served back yet. Also a head taken without opening it (a
   * reference: its key not held here, or on the account's word a record not
   * verified here) above the version sealed under, with nothing of this
   * browser's own above it: the version below is one a member that head's
   * record removed may still hold.
   */
  knowsAVersionAbove(): boolean {
    const top = Math.max(this.head?.version ?? 0, this.own?.wire.body.version ?? 0);
    if ([...this.waiting.keys(), ...this.passedOver.keys()].some((version) => version > top)) return true;
    return !!this.head && top === this.head.version && this.head.version > this.sealing;
  }

  /**
   * Note a record this browser placed in its chain. `vouches`: it vouches for
   * its tag here, so its tag is kept. `takenWire`: the wire_chain of the copy
   * taken, when this browser took that copy (its signature verified here, or
   * on the account's own head's word). A step keeps the tag and the wire it
   * has for the same chain value (a format-2 successor fixes one copy); another
   * chain value never takes another branch's.
   */
  noteStep(wire: WireRecord, chainValue: Uint8Array, vouches: boolean, takenWire?: Uint8Array): void {
    const version = wire.body.version;
    const step = this.history.get(version);
    const same = step && ctEqual(step.chain, chainValue) ? step : undefined;
    this.history.set(version, {
      chain: chainValue,
      signer: wire.body.signerCode,
      kept: same?.kept ?? (vouches ? { tag: wire.keyTag, digest: wire.digest } : undefined),
      wire: same?.wire ?? takenWire,
      format: wire.body.format,
    });
    while (this.history.size > MAX_KEPT_CHAINS) this.history.delete(Math.min(...this.history.keys()));
  }

  /**
   * What this browser holds at `version` (a record held in this load), in a
   * head's `format`: format 1, its chain value; format 2, the wire_chain of
   * the copy taken there (the step's, when the step is that record's), else
   * the held copy's. Undefined: no record held there, or its wire not known
   * here: nothing to compare.
   */
  valueAt(version: number, format: RecordFormat): Uint8Array | undefined {
    const seen = this.seen.get(version);
    if (!seen) return undefined;
    if (format === 1) return seen.chain;
    const step = this.history.get(version);
    if (step && ctEqual(step.chain, seen.chain) && step.wire) return step.wire;
    return seen.signature ? recordWireChain(seen.wire, seen.signature) : undefined;
  }

  /** The anchor of the first record as served; a different one than before drops S (the anchor check runs again). */
  setAnchor(anchor: AnchorCheck): void {
    if (!sameAnchor(this.anchor, anchor)) this.secret = null;
    this.anchor = anchor;
  }
}

/** What an import found (the SDK's `RefreshRecordsReport`). */
export interface RefreshRecordsReport {
  versions: VersionStatus[];
  /** The version this browser now seals under; null: none. */
  sealingVersion: number | null;
  /** Ask the members for a fresh copy (the existing access request). */
  askForFreshCopy: boolean;
  forked: boolean;
  /** The listed members the account's own head vouches for. */
  headConfirmedMembers: string[];
}

/** A record as the records read serves it. */
export interface SignedRecord {
  wire: Uint8Array;
  signature: Uint8Array;
  /** The signature's ML-DSA half, when its signer made one. */
  signatureMldsa?: Uint8Array;
}

/** A head as served, and whose it is. */
export interface SignedHead {
  head: Uint8Array;
  signature: Uint8Array;
  /** The signature's ML-DSA half, when its signer made one. */
  signatureMldsa?: Uint8Array;
}

/**
 * The ML-DSA keys the import checks halves under. The default knows none, so every
 * signature stands on its Ed25519 half (as in tests that don't ask).
 */
export interface MlDsaKeys {
  /** The key pinned for `userId` in `circleId` with `signingKey` (lib/crypto `pinnedMldsaKeyBytes`). */
  pinned(circleId: string, userId: string, signingKey: Uint8Array): Uint8Array | null;
  /** This account's own, from its root. */
  own(): Uint8Array | null;
  /**
   * Whether the member with `signingKey` is held to pairs here (a post-quantum-only statement
   * of theirs is kept), and the ML-DSA key their halves are then checked under (lib/crypto
   * `heldMemberKey`): the one kept with the statement, or null when nothing can check a half of
   * theirs. Null: not held.
   */
  held?(circleId: string, userId: string, signingKey: Uint8Array): { key: Uint8Array | null } | null;
  /** The same for this account: its own statement is kept here (lib/crypto `thisAccountHeldToPairs`). */
  ownHeld?(): boolean;
}

const NO_MLDSA_KEYS: MlDsaKeys = { pinned: () => null, own: () => null };

export interface MemberHead extends SignedHead {
  userId: string;
}

export type EligibilityPurpose = 'include' | 'deliver';

export type EligibilityAnswer =
  /**
   * `forked`: the chain forked here, so every member reads as not eligible with
   * no reason: not known, never a member's own state.
   */
  | { ok: true; members: MemberEligibility[]; forked?: true }
  /**
   * `legacy`: this load's import found no records, the rules without
   * records apply; `notImported`: nothing kept and no import yet in this
   * load, or S isn't known in this load yet.
   */
  | { ok: false; reason: 'legacy' | 'notImported' };

/** What vouches for the key a link yields, or why the link is refused (the SDK's `LinkRule`). */
export type LinkRule =
  | { rule: 'legacy' }
  | { rule: 'refuse'; why: string }
  | { rule: 'checked'; verifies: (key: Uint8Array) => boolean };

type SecretProblem = 'chainWalk' | 'anchorMismatch';

interface Judgement {
  state: RecordVersionState;
  problem: RecordProblem;
  notAllowed: string[];
  unmatched: number;
  countingRemovals: Set<string>;
  /** Its signature verified here (its signer found and matched). */
  signed: boolean;
  /** Rejected here only for whom it includes (everything else in it held): its roles move the chain's. */
  movesRoles: boolean;
}

const refused = (problem: RecordProblem, signed = false): Judgement => ({ state: 'rejected', problem, notAllowed: [], unmatched: 0, countingRemovals: new Set(), signed, movesRoles: false });
const waiting = (problem: RecordProblem): Judgement => ({ state: 'waiting', problem, notAllowed: [], unmatched: 0, countingRemovals: new Set(), signed: false, movesRoles: false });

const isFirstKind = (wire: WireRecord) => wire.body.kind === 'genesis' || wire.body.kind === 'transition';

const refuseBuild = (why: string): never => {
  throw new RecordRefused(why);
};

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The record the next one is judged against: the head this browser took, with the wire and format of its step. */
function tipAtHead(chain: CircleChain): Tip | undefined {
  if (!chain.head) return undefined;
  const step = chain.history.get(chain.head.version);
  const same = step && ctEqual(step.chain, chain.head.chain) ? step : undefined;
  return {
    version: chain.head.version,
    chain: chain.head.chain,
    wire: same?.wire,
    format: same?.format ?? 1,
    body: chain.seen.get(chain.head.version)?.wire.body,
    rejected: false,
    misattributed: false,
    overlay: new Map(),
    roles: new Map(),
  };
}

/**
 * A version passed over above the head, kept: its record's chain value,
 * and what it counted: the removals that counted in it, and the roles it
 * moved when rejected only for whom it includes.
 */
export interface PassOver {
  chain: Uint8Array;
  removals: Set<string>;
  roles: Map<string, ChainRole>;
}

/**
 * The overlays everything that reads the chain's last word applies
 * (eligibility, chain roles, member heads): the rejected tip's, then what
 * each version passed over and still pending here counted (its record not
 * judged again in this load; once it is, its own overlay is the tip's, from
 * the same body).
 */
function overlaysOf(chain: CircleChain): { overlay: Overlay; roles: RoleOverlay } {
  const tip = tipAfterRejected(chain);
  const overlay: Overlay = new Map(tip?.overlay ?? []);
  const roles: RoleOverlay = new Map(tip?.roles ?? []);
  for (const version of chain.pendingPassOvers().sort((x, y) => x - y)) {
    const kept = chain.passedOver.get(version)!;
    for (const code of kept.removals) overlay.set(code, version);
    for (const [code, role] of kept.roles) roles.set(code, role);
  }
  return { overlay, roles };
}

/**
 * Where the next record goes: the head, then every record rejected here after
 * it in a row (a repair links the last one), with the removals that count in
 * them, and the roles those rejected only for whom they include moved.
 */
function tipAfterRejected(chain: CircleChain): Tip | undefined {
  let tip = tipAtHead(chain);
  if (!tip) return undefined;
  for (;;) {
    const next = chain.seen.get(tip.version + 1);
    if (!next || next.state !== 'rejected') return tip;
    const wire = next.signature ? recordWireChain(next.wire, next.signature) : undefined;
    tip = thenRejected(tip, next.wire.body.version, next.chain, wire, next.wire.body, next.countingRemovals, next.movesRoles === true, next.misattributed === true);
  }
}

/** A served record read, or the version to report it under when it doesn't read. */
function readRecord(record: SignedRecord, circle: Uint8Array): [WireRecord, Uint8Array] | number {
  const bytes = record.wire;
  const hint = () => {
    if (bytes.length < 22) return 0;
    const v = (bytes[18] | (bytes[19] << 8) | (bytes[20] << 16) | (bytes[21] << 24)) >>> 0;
    return v <= 0x7fffffff ? v : 0;
  };
  let wire: WireRecord;
  try {
    wire = parseWire(bytes);
  } catch {
    return hint();
  }
  if (!ctEqual(wire.body.circleId, circle)) return wire.body.version;
  if (record.signature.length !== 64) return wire.body.version;
  return [wire, record.signature];
}

/**
 * A head, if it verifies under `signingKey`, with its ML-DSA half under `mldsa` when both are
 * known; from a signer held to pairs (`held`) only as a pair.
 */
function verifiedHead(signed: SignedHead, signingKey: Uint8Array | null, mldsa?: Uint8Array | null, held?: boolean): Head | null {
  if (!signingKey) return null;
  try {
    const head = decodeHead(signed.head);
    const digest = headDigest(signed.head);
    return verifyEd25519Digest(signed.signature, digest, signingKey) && halfCounts(digest, signed.signatureMldsa, mldsa, held) ? head : null;
  } catch {
    return null;
  }
}

function toStored(chain: CircleChain): StoredChain {
  const headVersion = chain.head?.version ?? 0;
  const facts: StoredChain['facts'] = {};
  for (const [code, f] of chain.facts) {
    facts[code] = {
      version: f.version,
      state: f.state,
      role: f.role,
      commitment: hex(f.commitment),
      lastIncluded: f.lastIncluded,
      departureMayCount: f.departureMayCount,
      inclusion: f.inclusion,
      lastNamedNotPending: f.lastNamedNotPending,
      ...(f.vouchedKeys ? { vouched: { sharing: hex(f.vouchedKeys.sharing), signing: hex(f.vouchedKeys.signing) } } : {}),
    };
  }
  const history: StoredChain['history'] = {};
  for (const [v, step] of chain.history) {
    if (v > headVersion) continue;
    history[String(v)] = {
      chain: hex(step.chain),
      signer: hex(step.signer),
      ...(step.kept ? { tag: hex(step.kept.tag), digest: hex(step.kept.digest) } : {}),
      // Format 2: the wire of the copy taken there, and the format, kept even
      // without a wire (formats only go up after a reload too).
      ...(step.wire ? { wire: hex(step.wire) } : {}),
      ...(step.format === 2 ? { format: 2 as const } : {}),
    };
  }
  return {
    head: chain.head ? { version: chain.head.version, chain: hex(chain.head.chain), digest: hex(chain.head.digest) } : null,
    sealing: chain.sealing,
    forked: chain.forked,
    ...(chain.pairsFrom !== null ? { pairsFrom: chain.pairsFrom } : {}),
    anchor: chain.anchor
      ? { v0: chain.anchor.v0, anchor: chain.anchor.anchor, digest: hex(chain.anchor.digest), tag: hex(chain.anchor.tag) }
      : null,
    facts,
    history,
    ...(chain.own ? { own: hex(wireBytes(chain.own.wire)) } : {}),
    ...(chain.waiting.size ? { waiting: Object.fromEntries([...chain.waiting].map(([v, value]) => [String(v), hex(value)])) } : {}),
    ...(chain.passedOver.size
      ? {
          passed: Object.fromEntries([...chain.passedOver].map(([v, kept]) => [
            String(v),
            { chain: hex(kept.chain), removals: [...kept.removals].sort(), roles: Object.fromEntries([...kept.roles].sort(([x], [y]) => (x < y ? -1 : 1))) },
          ])),
        }
      : {}),
  };
}

/**
 * The kept state as text in one fixed order, so two pages that kept the same
 * state read the same text, whatever order their maps were filled in.
 */
function keptText(s: StoredChain | null): string | null {
  if (!s) return null;
  const facts = Object.keys(s.facts)
    .sort()
    .map((code) => {
      const f = s.facts[code];
      return [code, f.version, f.state, f.role, f.commitment, f.lastIncluded, f.departureMayCount, f.inclusion ?? null, f.lastNamedNotPending ?? null, f.vouched ? [f.vouched.sharing, f.vouched.signing] : null];
    });
  const history = Object.keys(s.history)
    .map(Number)
    .sort((x, y) => x - y)
    .map((v) => {
      const step = s.history[String(v)];
      const base = step.tag !== undefined || step.digest !== undefined ? [v, step.chain, step.signer, step.tag, step.digest] : [v, step.chain, step.signer];
      return step.wire !== undefined || step.format !== undefined ? [...base, step.wire ?? null, step.format ?? null] : base;
    });
  return JSON.stringify([
    s.head && [s.head.version, s.head.chain, s.head.digest],
    s.sealing,
    s.forked,
    s.anchor && [s.anchor.v0, s.anchor.anchor, s.anchor.digest, s.anchor.tag],
    facts,
    history,
    s.own ?? null,
    s.waiting ? Object.keys(s.waiting).map(Number).sort((x, y) => x - y).map((v) => [v, s.waiting![String(v)]]) : null,
    s.passed
      ? Object.keys(s.passed).map(Number).sort((x, y) => x - y).map((v) => {
          const kept = s.passed![String(v)];
          return [v, kept.chain, [...kept.removals].sort(), Object.keys(kept.roles).sort().map((code) => [code, kept.roles[code]])];
        })
      : null,
  ]);
}

function fromStored(s: StoredChain, circleId: string): CircleChain {
  const chain = new CircleChain();
  chain.latched = true;
  chain.head = s.head ? { version: s.head.version, chain: unhex(s.head.chain), digest: unhex(s.head.digest) } : null;
  chain.sealing = s.sealing;
  chain.forked = s.forked;
  chain.pairsFrom = Number.isSafeInteger(s.pairsFrom) && (s.pairsFrom as number) >= 1 ? (s.pairsFrom as number) : null;
  chain.anchor = s.anchor ? { v0: s.anchor.v0, anchor: s.anchor.anchor, digest: unhex(s.anchor.digest), tag: unhex(s.anchor.tag) } : null;
  for (const [code, f] of Object.entries(s.facts)) {
    chain.facts.set(code, {
      version: f.version,
      state: f.state,
      role: f.role,
      commitment: unhex(f.commitment),
      lastIncluded: f.lastIncluded,
      departureMayCount: f.departureMayCount,
      // Kept by an older build without these fields, read fail-closed: an
      // inclusion stands only for a fact that is an inclusion (a pending or
      // departed one waits for an admission), and the last naming that spends
      // an invitation is the fact's own version.
      inclusion: f.inclusion !== undefined ? f.inclusion : f.state === 'included' ? f.commitment : null,
      lastNamedNotPending: f.lastNamedNotPending ?? f.version,
      // The keys kept with an inclusion; none kept by an older build
      // (the signer then waits).
      vouchedKeys: f.vouched ? { sharing: unhex(f.vouched.sharing), signing: unhex(f.vouched.signing) } : null,
    });
  }
  for (const [v, step] of Object.entries(s.history)) {
    chain.history.set(Number(v), {
      chain: unhex(step.chain),
      signer: unhex(step.signer),
      ...(step.wire !== undefined ? { wire: unhex(step.wire) } : {}),
      format: step.format ?? 1,
    });
  }
  bindKeptTags(chain, s, circleId);
  // This browser's own record, kept since the server took it: for this
  // circle, or the entry doesn't hold together (it waits, never sealing older).
  if (s.own !== undefined) {
    const own = parseWire(unhex(s.own));
    let ours = false;
    try {
      ours = ctEqual(own.body.circleId, uuidToBytes(circleId));
    } catch {
      ours = false;
    }
    if (!ours) {
      console.warn(`[refresh] the record kept as this browser's own for circle ${circleId} is another circle's: the circle waits`);
      return strictChain();
    }
    chain.own = { wire: own };
  }
  for (const [v, value] of Object.entries(s.waiting ?? {})) chain.waiting.set(Number(v), unhex(value));
  for (const [v, kept] of Object.entries(s.passed ?? {})) {
    chain.passedOver.set(Number(v), { chain: unhex(kept.chain), removals: new Set(kept.removals), roles: new Map(Object.entries(kept.roles)) });
  }
  chain.keptText = keptText(s);
  return chain;
}

/**
 * Each kept tag goes to its step when its digest gives that step's chain value
 * (from what the step's record linked: the step before it's wire for a
 * format-2 record, its chain value for a format-1 one; nothing for the
 * circle's first record); any other is dropped, logged (the SDK's
 * `finish_persisted`). A dropped tag loosens nothing: without it nothing
 * vouches for that version's key.
 */
function bindKeptTags(chain: CircleChain, s: StoredChain, circleId: string): void {
  let circle: Uint8Array;
  try {
    circle = uuidToBytes(circleId);
  } catch {
    return;
  }
  const isHex32 = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
  for (const [v, stored] of Object.entries(s.history)) {
    if (stored.tag === undefined && stored.digest === undefined) continue;
    const version = Number(v);
    const step = chain.history.get(version);
    const before = chain.history.get(version - 1);
    const previous = version === chain.anchor?.v0 ? new Uint8Array(32) : step?.format === 2 ? before?.wire : before?.chain;
    if (step && previous && isHex32(stored.tag) && isHex32(stored.digest)
        && ctEqual(chainValue(circle, previous, unhex(stored.digest)), step.chain)) {
      step.kept = { tag: unhex(stored.tag), digest: unhex(stored.digest) };
    } else {
      console.warn(`[refresh] ignoring a kept record tag for circle ${circleId} v${version} that matches no step of its history`);
    }
  }
}

/**
 * A circle whose kept entry doesn't hold together: held latched and forked,
 * nothing sealed, delivered or rotated there, and the entry never written
 * over. It waits.
 */
function strictChain(): CircleChain {
  const chain = new CircleChain();
  chain.latched = true;
  chain.forked = true;
  chain.strict = true;
  chain.unsaved = true;
  return chain;
}

/**
 * A circle this account left after it had records here, re-joined or not:
 * the latch alone, with no head, S, facts, history or fork. It counts as
 * having records whatever the server serves: nothing is sealed or delivered
 * until this browser accepts one of its records (taken as a first device's
 * prefix), and an import that finds none never clears it.
 */
function latchedOnlyChain(): CircleChain {
  const chain = new CircleChain();
  chain.latched = true;
  return chain;
}

/**
 * One account's refresh records on this browser: every circle's chain, kept
 * for `me`.
 *
 * Every open page of the account keeps the same state. A page never writes
 * over a change another page made since it last read or wrote that state: it
 * takes the other page's state instead, and imports that circle's records
 * again, whole (`refreshFromStorage` does the same when the browser says the
 * state changed).
 */
export class RefreshRecords {
  private readonly chains = new Map<string, CircleChain>();

  constructor(
    private readonly me: string,
    private readonly keys: KeyStore,
    /** This account's current signing key (its own head is checked under it). */
    private readonly ownSigningKey: () => Uint8Array | null,
    /**
     * This account's key pairs restored from before a password reset (public
     * keys), read at each import. Its own entries are matched by them, by
     * commitment only; never a head (that stays `ownSigningKey`'s).
     */
    private readonly ownPreviousPairs: () => Array<{ sharing: Uint8Array; signing: Uint8Array }> = () => [],
    /** The ML-DSA keys halves are checked under (none by default). */
    private readonly mldsa: MlDsaKeys = NO_MLDSA_KEYS,
  ) {}

  /**
   * Each member's ML-DSA key: this account's own for its row with its current signing key, else
   * the one pinned for them here with the signing key the app gives.
   */
  private attachMldsaKeys(circleId: string, members: Member[]): void {
    const ownSigning = this.ownSigningKey();
    for (const m of members) {
      if (m.keyless) continue;
      const own = !!ownSigning && m.userId.toLowerCase() === this.me.toLowerCase() && ctEqual(m.signing, ownSigning);
      if (own) {
        m.mldsa = this.mldsa.own();
        m.held = this.ownHeld();
        continue;
      }
      // A member whose post-quantum-only statement is kept here is held to pairs, under the
      // ML-DSA key kept with it.
      const held = this.mldsa.held?.(circleId, m.userId, m.signing) ?? null;
      if (held) {
        m.mldsa = held.key;
        m.held = true;
      } else {
        m.mldsa = this.mldsa.pinned(circleId, m.userId, m.signing);
      }
    }
  }

  /** This account is held to pairs (its own statement is kept here). */
  private ownHeld(): boolean {
    return this.mldsa.ownHeld?.() ?? false;
  }

  /**
   * The restored pairs beside this account's own row, for the signer test, this
   * account's own entry in a record and a removed member included again
   * (lib/refreshRules `ownByPair`). None unless the row is on the list and
   * confirmed: with only the stand-in signing key loaded it isn't
   * (stores/circles `recordMembersOf`).
   */
  private ownPreviousOf(members: Member[]): OwnPrevious | undefined {
    const row = members.find((m) => m.confirmed && m.listed && !m.keyless && m.userId.toLowerCase() === this.me.toLowerCase());
    if (!row) return undefined;
    const key = (k: Uint8Array) => k.length === 32 && k.some((b) => b !== 0);
    const pairs = this.ownPreviousPairs().filter((p) => key(p.sharing) && key(p.signing));
    return pairs.length ? { row, pairs } : undefined;
  }

  /** The circle's chain, from memory or as kept; undefined when there is none. */
  private loaded(circleId: string): CircleChain | undefined {
    const id = circleId.toLowerCase();
    let chain = this.chains.get(id);
    // A latch taken only because the kept state couldn't be read stood in for
    // what is kept: once it reads again, what is kept decides (a state, a bad
    // entry, a latched mark, or nothing), never the stand-in, or a circle
    // with records kept would be decided legacy.
    if (chain?.provisionalLatch && recordStateReadable(this.me)) {
      this.chains.delete(id);
      chain = undefined;
    }
    if (!chain) {
      const stored = readRecordState(this.me, id);
      if (stored) chain = fromStored(stored, id);
      else if (recordStateBad(this.me, id)) chain = strictChain();
      else if (recordStateLatchedMark(this.me, id)) chain = latchedOnlyChain();
      else return undefined;
      this.chains.set(id, chain);
    }
    return chain;
  }

  private chainOf(circleId: string): CircleChain {
    const id = circleId.toLowerCase();
    let chain = this.loaded(id);
    if (!chain) {
      chain = new CircleChain();
      this.chains.set(id, chain);
    }
    return chain;
  }

  /**
   * Take what is kept for the circle, as another page left it; its records are
   * imported again, whole. A fork this page saw stays: `forked` is a latch that
   * only the import settling the fork clears, never another page's write, so it
   * is written back over what the other page kept (or kept again, when that
   * page kept nothing). Only this account's own leave (or delete) wins over it:
   * the circle is no longer the account's. The settlement, when it comes, must
   * tell a page whose fork it settled from one that never saw it.
   */
  private adopt(circleId: string): void {
    const id = circleId.toLowerCase();
    const mine = this.chains.get(id);
    this.chains.delete(id);
    const stored = readRecordState(this.me, id);
    let chain = stored ? fromStored(stored, id) : undefined;
    if (!chain && recordStateLeft(this.me, id)) return;
    if (mine?.forked && !chain?.forked) {
      chain = chain ?? mine;
      chain.forked = true;
      const ok = writeRecordState(this.me, id, toStored(chain));
      chain.unsaved = !ok;
      chain.keptText = ok ? keptText(readRecordState(this.me, id)) : chain.keptText;
    }
    // Every record this page waits on stays a wait: only an import that
    // decides it clears it, never another page's write; the waits are written
    // back, as a fork is. The other page's chain through another record at
    // that version, or its wait on another one there, or its pass-over of
    // another one, is two records for one version: a fork.
    if (chain && mine?.waiting.size) {
      let changed = false;
      for (const [version, value] of mine.waiting) {
        if (chain.decides(version, value)) continue;
        const theirs = chain.waiting.get(version);
        if (theirs && ctEqual(theirs, value)) continue;
        const theirPass = chain.passedOver.get(version)?.chain;
        changed = true;
        if (theirs || (theirPass && !ctEqual(theirPass, value)) || chain.history.has(version) || (chain.head?.version ?? 0) >= version) {
          console.warn(`[refresh] another page holds another record for circle ${id} v${version} than the one this page waits on: the circle waits`);
          chain.forked = true;
        } else {
          chain.waiting.set(version, value);
        }
      }
      if (changed) {
        const ok = writeRecordState(this.me, id, toStored(chain));
        chain.unsaved = !ok;
        chain.keptText = ok ? keptText(readRecordState(this.me, id)) : chain.keptText;
      }
    }
    // Every version this page passed over stays kept the same way: only the
    // head reaching it through that record settles it, and only another
    // pass-over of that record keeps it already. The other page's wait on the
    // same record keeps it beside the pass-over: a wait holds nothing of what
    // the pass-over counted, so D would be eligible again. The other page's
    // chain through another record there, or its wait on or pass-over of
    // another one, is two records for one version: a fork.
    if (chain && mine?.passedOver.size) {
      let changed = false;
      for (const [version, value] of mine.passedOver) {
        if (chain.passes(version, value)) continue;
        const theirs = chain.passedOver.get(version)?.chain;
        if (theirs && ctEqual(theirs, value.chain)) continue;
        const theirWait = chain.waiting.get(version);
        changed = true;
        if (theirs || (theirWait && !ctEqual(theirWait, value.chain)) || chain.history.has(version) || (chain.head?.version ?? 0) >= version) {
          console.warn(`[refresh] another page holds another record for circle ${id} v${version} than the one this page passed over: the circle waits`);
          chain.forked = true;
        } else {
          chain.passedOver.set(version, value);
        }
      }
      if (changed) {
        const ok = writeRecordState(this.me, id, toStored(chain));
        chain.unsaved = !ok;
        chain.keptText = ok ? keptText(readRecordState(this.me, id)) : chain.keptText;
      }
    }
    // This page's own record, taken by the server and not in the other page's
    // chain yet, stays this page's: it seals under it until it is served back.
    const own = mine?.own;
    if (own && chain && (chain.head?.version ?? 0) < own.wire.body.version) chain.own = own;
    if (chain) this.chains.set(id, chain);
  }

  /**
   * Keep a recorded circle's state, unless another page changed it since this
   * one read or wrote it: then that state stands here too. A write that
   * doesn't hold seals nothing until one does.
   */
  private save(circleId: string, chain: CircleChain): void {
    if (!chain.isRecorded()) return;
    if (chain.strict || !recordStateReadable(this.me)) {
      // Nothing is written over an entry that doesn't hold together, or over
      // kept text that can't be read: this page keeps what it holds, and
      // seals nothing it couldn't keep.
      chain.unsaved = true;
      return;
    }
    if (keptText(readRecordState(this.me, circleId)) !== chain.keptText) {
      console.warn(`[refresh] another page changed the record state for circle ${circleId}: taking it`);
      this.adopt(circleId);
      return;
    }
    const ok = writeRecordState(this.me, circleId, toStored(chain));
    if (!ok) console.warn(`[refresh] the record state for circle ${circleId} could not be kept: nothing is sealed for it until it can`);
    chain.unsaved = !ok;
    if (ok) chain.keptText = keptText(readRecordState(this.me, circleId));
  }

  /** The browser says the kept state changed (another page): take every circle's that did. */
  refreshFromStorage(): void {
    if (!recordStateReadable(this.me)) {
      // Text that can't be read is nobody's state: what this page holds
      // stays, and seals nothing until it can be kept.
      for (const chain of this.chains.values()) if (chain.isRecorded()) chain.unsaved = true;
      return;
    }
    for (const [id, chain] of [...this.chains]) {
      if (keptText(readRecordState(this.me, id)) !== chain.keptText) this.adopt(id);
    }
  }

  /**
   * The import, right after every key import, with the records read's reply for
   * the circle (all of it, the first time in a page load: `headVersions`).
   * `links`: the circle's key chain from the key import. `members`: everyone on
   * this browser's list, with what it confirms (this account included; one with
   * no published keys passed without them). `rosterComplete`: the list is
   * complete, so a member a record includes who is still not allowed makes it
   * rejected, not waiting. `ownHead`: this account's own head for the circle;
   * `memberHeads`: the heads of the members this browser confirms.
   */
  importRecords(
    circleId: string,
    records: SignedRecord[],
    links: ChainLink[],
    listed: ListedMember[],
    rosterComplete: boolean,
    ownHead: SignedHead | null,
    memberHeads: MemberHead[],
    now: number,
  ): RefreshRecordsReport {
    const id = circleId.toLowerCase();
    const circle = uuidToBytes(id);
    const members = listed.map(readMember);
    this.attachMldsaKeys(id, members);
    const ownPrevious = this.ownPreviousOf(members);
    const report: RefreshRecordsReport = { versions: [], sealingVersion: null, askForFreshCopy: false, forked: false, headConfirmedMembers: [] };

    // What was served, by version. Two different records for one version are a fork.
    const served = new Map<number, [WireRecord, Uint8Array]>();
    const alternatives = new Map<number, Array<[WireRecord, Uint8Array]>>();
    for (const record of records) {
      const read = readRecord(record, circle);
      if (typeof read === 'number') {
        report.versions.push(statusOf(read, 'rejected', 'structure'));
        continue;
      }
      const [wire] = read;
      // A half that does not verify under its signer's ML-DSA key unsigns the record.
      refuseFailingHalf(members, wire, read[1], record.signatureMldsa);
      const version = wire.body.version;
      const held = served.get(version);
      if (!held) {
        served.set(version, read);
      } else if (!sameBytes(wireBytes(held[0]), wireBytes(wire))) {
        const others = alternatives.get(version) ?? [];
        if (!others.some(([other]) => sameBytes(wireBytes(other), wireBytes(wire)))) others.push(read);
        alternatives.set(version, others);
      }
    }
    // The account's own head, under its current signing key; once this account is held to
    // pairs, only as one.
    const own = ownHead ? verifiedHead(ownHead, this.ownSigningKey(), this.mldsa.own(), this.ownHeld()) : null;
    const ownHere = own && ctEqual(own.circleId, circle) ? own : null;
    // A record of a member held to pairs that is no pair counts only under that member's
    // own paired head. Nothing at or below this browser's head is judged again.
    if (members.some((m) => m.held)) {
      const ownSigning = this.ownSigningKey();
      const heads = new Map<string, Head[]>();
      for (const m of members) {
        if (!m.held) continue;
        const theirs: Head[] = [];
        for (const memberHead of memberHeads) {
          if (memberHead.userId.toLowerCase() !== m.userId.toLowerCase()) continue;
          const head = verifiedHead(memberHead, m.signing, m.mldsa, true);
          if (head && ctEqual(head.circleId, circle) && ctEqual(head.userId, m.uid)) theirs.push(head);
        }
        // This account's own head, checked above, for its own row.
        const mine = !!ownSigning && m.userId.toLowerCase() === this.me.toLowerCase() && ctEqual(m.signing, ownSigning);
        if (mine && ownHere && ctEqual(ownHere.userId, m.uid)) theirs.push(ownHere);
        heads.set(m.userId.toLowerCase(), theirs);
      }
      refuseUnvouchedRecords(members, served, alternatives, heads, this.loaded(id)?.head?.version ?? null);
    }

    // A latch taken only because the state couldn't be read is gone once it
    // reads again: the circle comes back as kept before this import decides.
    const chain = this.chainOf(id);
    if (served.size > 0 || ownHere) {
      chain.latched = true;
      chain.provisionalLatch = false;
    } else if (!chain.latched && !recordStateReadable(this.me)) {
      // While the kept state can't be read, no circle is decided legacy: its
      // latch is exactly what can't be read (the SDK's LOAD_FAILED is as
      // strict). This page only: never kept.
      chain.latched = true;
      chain.provisionalLatch = true;
    }
    chain.imported = true;
    // Two records for one version: past this browser's head, the loop below
    // settles it (a record refused on every device can't stand); at or below
    // it, or with no head, the circle waits.
    const headVersion = chain.head?.version;
    if ([...alternatives.keys()].some((v) => headVersion === undefined || v <= headVersion)) {
      console.warn(`[refresh] two different records for one version of circle ${id}`);
      chain.forked = true;
    }
    if (!chain.forked) this.verifyServed(id, circle, chain, served, alternatives, links, members, rosterComplete, ownHere, now, report, ownPrevious);
    // Every record waited on above the head holds every build until an import
    // decides that record: taken or refused once it can be judged, or the
    // head passing its version through it. Withheld again, or another record
    // served for its version (the walk waits there as a fork), it stays. Each
    // wait this import found is added with the chain value of the record
    // served there; one kept for that version already stays as it is. (With
    // none served there, nothing is added: that is a circle with no head yet,
    // where no record is built anyway.)
    const headNow = chain.head?.version ?? 0;
    for (const [version, value] of [...chain.waiting]) if (chain.decides(version, value)) chain.waiting.delete(version);
    for (const row of report.versions) {
      // A version passed over is kept already, with its own record's chain
      // value: another record waiting there is a second candidate, never the
      // record kept.
      if (row.state !== 'waiting' || row.version <= headNow || chain.waiting.has(row.version) || chain.passedOver.has(row.version)) continue;
      const known = served.get(row.version);
      if (known) chain.waiting.set(row.version, recordChain(known[0]));
    }
    // A version passed over above the head is kept the same way, with the chain
    // value of the record this load rejected there, and settled only once the
    // head reaches it through that record; one kept already stays as it is.
    for (const [version, value] of [...chain.passedOver]) if (chain.passes(version, value)) chain.passedOver.delete(version);
    for (const [version, held] of chain.seen) {
      if (held.state !== 'rejected' || version <= headNow || chain.passedOver.has(version)) continue;
      // What it counted, as thenRejected counts it: its counting removals, and
      // the roles of one rejected only for whom it includes.
      const roles = new Map<string, ChainRole>(held.movesRoles ? held.wire.body.entries.map((e) => [hex(e.code), e.role] as [string, ChainRole]) : []);
      chain.passedOver.set(version, { chain: held.chain, removals: new Set(held.countingRemovals), roles });
    }
    // The tags kept up to the head are checked too, whether the server served
    // those records again or not (never while forked: a copy that fails this
    // side's record may be the other side's key).
    if (!chain.forked) {
      const dropped = this.dropContradictedKeys(id, chain);
      if (dropped.length) {
        report.askForFreshCopy = true;
        if (dropped.includes(chain.sealing)) chain.sealing = 0;
      }
    }
    // The circle's secret, when this browser has none yet for the chain it
    // holds: eligibility and the heads below need it, and this call has the
    // key chain.
    if (!chain.forked && chain.head && !chain.secret) {
      if (this.ensureSecret(id, chain, links) === 'chainWalk') report.askForFreshCopy = true;
    }
    if (!chain.forked) this.compareMemberHeads(id, circle, chain, memberHeads, members);
    // This account's own served head, under its current key, goes through the
    // same comparison: another chain value at a version held here means the
    // account's own devices diverged, a fork. It is compared in its own
    // format: a format-1 head with the chain value, a format-2 head with the
    // wire of the copy taken there.
    const ownChain = ownHere ? chain.valueAt(ownHere.version, ownHere.format) : undefined;
    if (!chain.forked && ownHere && ownChain && !ctEqual(ownChain, ownHere.chain)) {
      console.warn(`[refresh] this account's own head for circle ${id} v${ownHere.version} contradicts this browser's chain: the circle waits`);
      chain.forked = true;
    }
    // The lowest accepted version whose record's ML-DSA half verified here under its signer's
    // key; from it on, a seal of the circle's key needs its half.
    if (!chain.forked) {
      for (const row of report.versions) {
        if (row.state !== 'accepted') continue;
        const signature = served.get(row.version)?.[1];
        const paired = !!signature && members.some((m) => m.pairedRecords?.has(hex(signature)));
        if (paired && (chain.pairsFrom === null || row.version < chain.pairsFrom)) chain.pairsFrom = row.version;
      }
    }
    this.save(id, chain);
    report.forked = this.loaded(id)?.forked ?? false;
    report.sealingVersion = this.sealingVersion(id);
    return report;
  }

  /** The version from which a seal of `circleId`'s key needs its ML-DSA half, or null. */
  pairsFrom(circleId: string): number | null {
    return this.loaded(circleId.toLowerCase())?.pairsFrom ?? null;
  }

  private verifyServed(
    id: string,
    circle: Uint8Array,
    chain: CircleChain,
    served: Map<number, [WireRecord, Uint8Array]>,
    alternatives: Map<number, Array<[WireRecord, Uint8Array]>>,
    links: ChainLink[],
    members: Member[],
    rosterComplete: boolean,
    ownHead: Head | null,
    now: number,
    report: RefreshRecordsReport,
    own?: OwnPrevious,
  ): void {
    const versions = [...served.keys()].sort((a, b) => a - b);
    // Records at or below the head: this browser's own history. They are held
    // (for tags and links) only when they chain up to the head it took; a
    // record at the head that differs is a fork.
    let tip: Tip | undefined;
    let start = 1;
    if (chain.head) {
      const head = chain.head;
      // A served record at or below the head that is not this browser's own:
      // two records for one version.
      const other = versions.some((v) => {
        const step = v <= head.version ? chain.history.get(v) : undefined;
        return !!step && !ctEqual(step.chain, recordChain(served.get(v)![0]));
      });
      if (other) {
        console.warn(`[refresh] circle ${id} serves another record for a version this browser holds`);
        chain.forked = true;
        return;
      }
      const atHead = served.get(head.version);
      if (atHead) {
        if (!ctEqual(atHead[0].digest, head.digest) || !ctEqual(recordChain(atHead[0]), head.chain)) {
          console.warn(`[refresh] circle ${id} serves another record at this browser's head`);
          chain.forked = true;
          return;
        }
        // Our own record, served back.
        if (chain.own && chain.own.wire.body.version <= head.version) chain.own = null;
      }
      const run = contiguousRun(served, chain.history, head.version);
      if (run) {
        const held = this.keys.held(id);
        let unverified = false;
        for (const [version, wire, signature, value] of run) {
          // The same body can come with another tag and signature (the chain
          // value covers the body alone): a copy whose signature doesn't verify
          // here never replaces one that did. (A tag kept for the version still
          // decides about its key.) Its wire is learned only from a copy whose
          // signature verifies here under the signer its entry names.
          const signed = chain.secret ? signatureVerifiedHere(chain.secret, wire, signature, members, chain.facts, own) : false;
          chain.noteStep(wire, value, signed, signed ? recordWireChain(wire, signature) : undefined);
          const kept = chain.seen.get(version);
          if (!signed && kept && ctEqual(kept.chain, value) && kept.signed) continue;
          const state: RecordVersionState =
            version <= chain.sealing && held.some(([v, k]) => v === version && keyTagMatches(wire, k)) ? 'accepted' : 'reference';
          chain.seen.set(version, { wire, chain: value, state, countingRemovals: new Set(), signed, signature });
          // A copy that verifies here now vouches, and the reference it is
          // opens with its held key (the pass below opens only the unsigned
          // ones): never left below the head for good.
          if (signed) this.acceptReferenceIn(id, chain, version);
          if (!signed) unverified = true;
        }
        // The web keeps S per page load: on a load's first import it isn't
        // derived yet, so the run's signatures are checked (below) once it is.
        if (!chain.secret && unverified) this.ensureSecret(id, chain, links);
        // Every copy held for a version below the head is checked too, as soon
        // as this browser holds the record, taken here with its signature
        // verified.
        const dropped = this.dropContradictedKeys(id, chain);
        if (dropped.length) {
          report.askForFreshCopy = true;
          // The version it sealed under is no longer held.
          if (dropped.includes(chain.sealing)) chain.sealing = 0;
        }
      }
      // A record held up to the head that no signature vouched for yet (a
      // signer not confirmed when it came, served or not since): checked again
      // against the members confirmed now. One that verifies now vouches,
      // keeps its tag, and a reference it vouches for opens with its held key,
      // with no reload and no new record.
      if (chain.secret) {
        const secret = chain.secret;
        const nowSigned = [...chain.seen].filter(([v, seen]) =>
          v <= head.version && !seen.signed && seen.state !== 'rejected' && !!seen.signature
          && signatureVerifiedHere(secret, seen.wire, seen.signature, members, chain.facts, own));
        for (const [version, seen] of nowSigned) {
          seen.signed = true;
          chain.noteStep(seen.wire, seen.chain, true, seen.signature ? recordWireChain(seen.wire, seen.signature) : undefined);
          this.acceptReferenceIn(id, chain, version);
        }
      }
      tip = tipAtHead(chain);
      start = head.version + 1;
    } else if (versions.length) {
      // No head yet. The chain must start with its first record.
      const firstVersion = versions[0];
      const first = served.get(firstVersion)![0];
      if (!isFirstKind(first)) {
        report.versions.push(statusOf(firstVersion, 'waiting', 'recordMissing'));
        return;
      }
      const run = contiguousRun(served, new Map(), versions[versions.length - 1]) ?? [];
      let prefixEnd: [number, boolean] | null = null;
      if (ownHead) {
        // The account's own head: the chain up to it is its own.
        const at = run.find(([v]) => v === ownHead.version);
        if (!at) {
          report.versions.push(statusOf(ownHead.version, 'waiting', 'recordMissing'));
          return;
        }
        // In the head's own format: format 2 names that very copy.
        if (!ctEqual(ownHead.format === 2 ? recordWireChain(at[1], at[2]) : at[3], ownHead.chain)) {
          console.warn(`[refresh] circle ${id}'s served chain contradicts this account's own head`);
          chain.forked = true;
          return;
        }
        prefixEnd = [ownHead.version, true];
      } else if (run.length > 1) {
        // The account's first device in the circle: the whole served chain
        // checked for structure, links and signatures, anchored on the latest
        // record. A lone first record is judged like any other, whom it
        // includes too.
        prefixEnd = [run[run.length - 1][0], false];
      }
      chain.setAnchor(anchorCheckOf(first));
      if (prefixEnd) {
        const [end, byAccount] = prefixEnd;
        const prefix = run.filter(([v]) => v <= end);
        if (!this.acceptPrefix(id, circle, chain, prefix, links, members, byAccount, ownHead, now, report, own)) return;
        tip = tipAtHead(chain);
        start = chain.head!.version + 1;
      } else {
        start = firstVersion;
      }
    }

    // Every later record, in order: its structure, links and signature,
    // then whom it includes.
    for (const version of versions.filter((v) => v >= start)) {
      let [wire, signature] = served.get(version)!;
      // Two records for this version: one that every device refuses can't
      // stand; of two that pass, the one that removes the other's signer
      // stands. Otherwise it is a fork, and the circle waits. A candidate
      // whose signature fails, or whose signer isn't found, is never dropped:
      // it makes the version wait, forked, with no winner: a spoiled real
      // record beside an insider's fake must never let the fake stand.
      const others = alternatives.get(version);
      if (others) {
        const candidates: Array<[WireRecord, Uint8Array]> = [[wire, signature], ...others];
        const problems = candidates.map(([candidate, candidateSignature]) => this.hardRefusal(chain, circle, tip, candidate, candidateSignature, members, own));
        if (problems.some((problem) => problem === 'unjudged')) {
          console.warn(`[refresh] circle ${id} v${version}: a record served beside another can't be checked here: the circle waits`);
          chain.forked = true;
          report.versions.push(statusOf(version, 'waiting', 'fork'));
          return;
        }
        const standing = candidates.filter((_, i) => {
          const problem = problems[i];
          if (problem && problem !== 'unjudged') report.versions.push(statusOf(version, 'rejected', problem));
          return !problem;
        });
        const removes = (one: WireRecord, other: WireRecord) => entryOf(one.body, other.body.signerCode)?.state === 'removed';
        let winner: [WireRecord, Uint8Array] | undefined;
        if (standing.length === 1) {
          winner = standing[0];
        } else if (standing.length === 2) {
          const [a, b] = standing;
          if (removes(a[0], b[0]) && !removes(b[0], a[0])) winner = a;
          else if (removes(b[0], a[0]) && !removes(a[0], b[0])) winner = b;
        }
        if (!winner) {
          console.warn(`[refresh] two records stand for circle ${id} v${version}: the circle waits`);
          chain.forked = true;
          report.versions.push(statusOf(version, 'waiting', 'fork'));
          return;
        }
        [wire, signature] = winner;
      }
      // A version this browser judged on one copy and passed over keeps that
      // copy: another copy of the same record (another signature, verified or
      // not) never takes its place, and the record after it links that copy
      // or nothing.
      const heldCopy = chain.seen.get(version);
      let judgedBefore = false;
      if (heldCopy && heldCopy.state === 'rejected' && heldCopy.signature && ctEqual(heldCopy.chain, recordChain(wire))) {
        [wire, signature] = [heldCopy.wire, heldCopy.signature];
        judgedBefore = true;
      }
      // Only the record this browser waits on at this version ends that
      // wait. Another served here is a second candidate, and while the kept
      // one isn't there to be judged the version waits as a fork.
      const waitedOn = chain.keptAbove(version);
      if (waitedOn && !ctEqual(recordChain(wire), waitedOn)) {
        console.warn(`[refresh] circle ${id} v${version}: another record than the one this browser waits on there: it waits`);
        report.versions.push(statusOf(version, 'waiting', 'fork'));
        break;
      }
      const isFirst = isFirstKind(wire);
      if (tip && version !== tip.version + 1) {
        report.versions.push(statusOf(version, 'waiting', 'recordMissing'));
        break;
      }
      if (tip && isFirst) {
        console.warn(`[refresh] a second first record for circle ${id}`);
        chain.forked = true;
        report.versions.push(statusOf(version, 'rejected', 'fork'));
        return;
      }
      // A format going down is refused, and is never the record at this
      // version here: no record held, no wait, no step, and nothing links it;
      // the version stays open for a format-2 record.
      if (tip && wire.body.format < tip.format) {
        console.warn(`[refresh] circle ${id} v${version} is in format 1 after a format-2 record: refused`);
        report.versions.push(statusOf(version, 'rejected', 'structure'));
        break;
      }
      const linked = tip ? linksTo(wire.body, tip) : true;
      if (linked === false) {
        console.warn(`[refresh] circle ${id} v${version} links to a record this browser does not hold`);
        chain.forked = true;
        report.versions.push(statusOf(version, 'rejected', 'fork'));
        return;
      }
      // A format-2 record after a copy whose wire this browser doesn't know (a
      // state kept before format 2): it waits, kept, until the record below it
      // is served again and tells it (`headVersions` asks for it).
      if (linked === undefined) {
        report.versions.push(statusOf(version, 'waiting', 'recordMissing'));
        break;
      }
      if (!tip && !isFirst) {
        report.versions.push(statusOf(version, 'waiting', 'recordMissing'));
        break;
      }
      if (isFirst) chain.setAnchor(anchorCheckOf(wire));
      const value = recordChain(wire);
      chain.seen.set(version, { wire, chain: value, state: 'waiting', countingRemovals: new Set(), signed: false, signature });
      // What the format-2 record served after it links; for a copy judged and
      // passed over before, that very copy.
      const next = served.get(version + 1)?.[0];
      const successor = judgedBefore ? recordWireChain(wire, signature) : next?.body.format === 2 ? next.body.prevChain : undefined;
      const outcome = this.judge(id, circle, chain, tip, wire, signature, successor, links, members, rosterComplete, now, own);
      const seen = chain.seen.get(version);
      if (seen) {
        seen.state = outcome.state;
        seen.countingRemovals = outcome.countingRemovals;
        seen.signed = outcome.signed;
        seen.movesRoles = outcome.movesRoles;
        seen.misattributed = outcome.problem === 'misattributed';
      }
      // Only now: a held copy goes only for a record this browser took, with
      // its signature verified (checked first). A record made up for this
      // version drops nothing, and the real copy stays.
      const dropped = this.dropContradictedKeys(id, chain);
      if (dropped.length) report.askForFreshCopy = true;
      const problem = outcome.state === 'reference' && dropped.includes(version) ? 'keyTag' : outcome.problem;
      const row = statusOf(version, outcome.state, problem);
      row.notAllowed = outcome.notAllowed;
      row.unmatched = outcome.unmatched;
      if (outcome.problem === 'chainWalk' || outcome.problem === 'keyTag') report.askForFreshCopy = true;
      report.versions.push(row);
      if (outcome.state !== 'waiting') chain.noteStep(wire, value, !!seen && vouchesForItsTag(seen), recordWireChain(wire, signature));
      if (outcome.state === 'accepted' || outcome.state === 'reference') {
        tip = tipAccepted(version, value, wire, signature);
      } else if (outcome.state === 'rejected') {
        // A repair keeps the counting removals of every rejected record since the
        // last accepted one, and the roles of those rejected only for whom they
        // include.
        tip = thenRejected(tip, version, value, recordWireChain(wire, signature), wire.body, outcome.countingRemovals, outcome.movesRoles, outcome.problem === 'misattributed');
      } else {
        chain.seen.delete(version);
        break;
      }
    }
  }

  /**
   * Take a prefix of the chain without judging whom it includes: the
   * account's own head's (by its word), or the latest record for the
   * account's first device (structure, links and signatures over it all; a
   * signer it cannot match is taken on first sight). Sets the head.
   */
  private acceptPrefix(
    id: string,
    circle: Uint8Array,
    chain: CircleChain,
    prefix: Served[],
    links: ChainLink[],
    members: Member[],
    byAccount: boolean,
    ownHead: Head | null,
    now: number,
    report: RefreshRecordsReport,
    own?: OwnPrevious,
  ): boolean {
    // Held for the walk to the anchor below; no copy is dropped until
    // the prefix is judged.
    for (const [version, wire, , value] of prefix) {
      chain.seen.set(version, { wire, chain: value, state: 'reference', countingRemovals: new Set(), signed: false });
    }
    // Nothing is taken before the anchor's key is checked and S derived.
    const problem = this.ensureSecret(id, chain, links);
    if (problem) {
      const last = prefix.length ? prefix[prefix.length - 1][0] : 0;
      report.versions.push(statusOf(last, 'waiting', problem));
      if (problem === 'chainWalk') report.askForFreshCopy = true;
      chain.seen.clear();
      return false;
    }
    // For both: a kept wait's record, and a kept pass-over's.
    const kept = new Map([...[...chain.passedOver].map(([v, p]) => [v, p.chain] as [number, Uint8Array]), ...chain.waiting]);
    const outcome = judgePrefix(circle, chain.secret!, chain.anchor!, prefix, members, byAccount, now, kept, own);
    if (!outcome.head) {
      report.versions.push(...outcome.rows);
      return false;
    }
    this.takePrefix(id, chain, outcome, report);
    // Who the account's own head vouches for: a listed member whose code and
    // commitment match an entry its record includes.
    const secret = chain.secret;
    const record = ownHead ? chain.seen.get(ownHead.version) : undefined;
    if (secret && record) {
      for (const m of members.filter((x) => x.listed && !x.keyless)) {
        const code = memberCode(secret, m.uid);
        const e = entryOf(record.wire.body, code);
        if (e?.state === 'included' && ctEqual(e.commitment, keyCommitment(secret, code, m.sharing, m.signing))) {
          report.headConfirmedMembers.push(m.userId);
        }
      }
    }
    return true;
  }

  /**
   * Make a judged prefix this browser's chain: its facts, records, history and
   * head, and the version it seals under: the highest one, not refused here,
   * with a held copy that verifies its record's tag.
   */
  private takePrefix(id: string, chain: CircleChain, outcome: PrefixOutcome, report: RefreshRecordsReport): void {
    const head = outcome.head!;
    // A record past the head is judged again, whom it includes too, right
    // after the prefix: its row comes from there, once.
    report.versions.push(...outcome.rows.filter((row) => row.version <= head.version));
    chain.facts = outcome.facts;
    chain.seen = outcome.seen;
    // (The SDK's take_prefix also lets a record whose tag was kept vouch here,
    // for its fork settlement; the web takes a prefix only with no head, so
    // with no history, and settles no fork yet.) Now that the prefix is
    // judged: only its records taken with their signature verified here drop a
    // held copy.
    if (this.dropContradictedKeys(id, chain).length) report.askForFreshCopy = true;
    chain.history.clear();
    for (const [v, record] of [...chain.seen].sort(([a], [b]) => a - b)) {
      if (v <= head.version) chain.noteStep(record.wire, record.chain, vouchesForItsTag(record), record.signature ? recordWireChain(record.wire, record.signature) : undefined);
    }
    chain.head = head;
    if (chain.own && chain.own.wire.body.version <= head.version) chain.own = null;
    // A version is accepted, and sealed under, only with a held copy that
    // verifies its record's tag: a copy that stayed because its record is
    // unverified here opens nothing. On the account's own head's word only a
    // record whose signature verified here opens: the head covers the body
    // alone, so a copy of it with a tag made for another key, and a wrap of
    // that key, would pick the key sealed under. (A first device trusts the
    // first chain it sees, as it trusts a member's key at first contact.)
    const held = this.keys.held(id);
    const opens = (version: number, s: SeenRecord) =>
      s.state !== 'rejected' && (!outcome.byAccount || s.signed) && held.some(([v, key]) => v === version && keyTagMatches(s.wire, key));
    const usable = [...chain.seen].filter(([v, s]) => v <= head.version && opens(v, s)).map(([v]) => v);
    chain.sealing = usable.length ? Math.max(...usable) : 0;
    for (const [version, seen] of chain.seen) {
      if (version <= head.version && opens(version, seen)) seen.state = 'accepted';
    }
    const headOpens = chain.seen.get(head.version)?.state === 'accepted';
    report.versions.push(statusOf(head.version, headOpens ? 'accepted' : 'reference', 'none'));
  }

  /**
   * The refusals no chain can survive, for two records at one version: the
   * problem; null when it stands; `unjudged` when it can't be judged here
   * (whether it links isn't known, its signer isn't found, or its signature
   * fails under the one found, a misattribution included): never dropped, and
   * beside it no candidate wins.
   */
  private hardRefusal(
    chain: CircleChain,
    circle: Uint8Array,
    tip: Tip | undefined,
    wire: WireRecord,
    signature: Uint8Array,
    members: Member[],
    own?: OwnPrevious,
  ): RecordProblem | 'unjudged' | null {
    const { anchor, secret } = chain;
    if (!anchor || !secret || !tip) return null;
    const linked = linksTo(wire.body, tip);
    if (linked === false) return 'fork';
    if (linked === undefined) return 'unjudged';
    const problem = checkAgainstPrevious(wire.body, chain.facts, tip.overlay, previousOf(tip), anchor.anchor);
    if (problem) return problem;
    const view = { circle, secret, v0: anchor.v0, facts: chain.facts, overlay: tip.overlay, roleOverlay: tip.roles, members, ownPrevious: own };
    const signer = matchSigner(secret, wire.body, members, chain.facts, tip, own);
    if (!signer || !recordSignatureVerifies(wire, signature, signer.signing, members)) return 'unjudged';
    return checkAuthority(view, wire.body, signer.listedRole);
  }

  /**
   * One record above the head judged: its structure, links and
   * signature, then whom it includes. `successor`: what the record
   * served after it links, when that one is in format 2.
   */
  private judge(
    id: string,
    circle: Uint8Array,
    chain: CircleChain,
    tip: Tip | undefined,
    wire: WireRecord,
    signature: Uint8Array,
    successor: Uint8Array | undefined,
    links: ChainLink[],
    members: Member[],
    rosterComplete: boolean,
    now: number,
    own?: OwnPrevious,
  ): Judgement {
    const body = wire.body;
    const isFirst = isFirstKind(wire);
    const anchor = chain.anchor;
    if (!anchor) return waiting('chainWalk');
    const linked = () => links.some((l) => l.from_version === body.version && l.to_version === body.linkTo);
    // First, the rules that read the chain before it (its format too).
    if (tip) {
      const problem = checkAgainstPrevious(body, chain.facts, tip.overlay, previousOf(tip), anchor.anchor);
      if (problem) return refused(problem);
      // The link the record names is served.
      if (!linked()) return waiting('linkMissing');
    }
    // For a transition: its own link, down to the anchor, is served.
    if (body.kind === 'transition' && !linked()) return waiting('linkMissing');
    // The secret, to match codes.
    const secretProblem = this.ensureSecret(id, chain, links);
    if (secretProblem) return waiting(secretProblem);
    const secret = chain.secret!;
    const view = {
      circle, secret, v0: anchor.v0, facts: chain.facts,
      overlay: tip?.overlay ?? new Map<string, number>(), roleOverlay: tip?.roles ?? new Map<string, ChainRole>(), members,
      ownPrevious: own,
    };
    // The signer, found by matching, and its signature. A signature that fails
    // under the found, confirmed signer's key (a flipped key tag lands here
    // too) is never passed over: the chain waits at this version, as for a
    // missing record, and the next import reads it again (no key copy is asked
    // for: it would cure nothing). Passed over, the records after it would
    // link through it with none of its removals counting: a server could undo
    // an eject by flipping one byte. A signer this browser can't find waits
    // too, on a complete list as well: who is found depends on the list the
    // server serves, so a server hiding the signer, or serving other keys for
    // them, would otherwise have the chain go on through this record with none
    // of its removals counting. A signer off the list is found with keys a
    // record accepted here included, while that inclusion stands; a carry
    // vouches for nothing. With no row at all, by the keys kept when the
    // record before, accepted here, included them.
    const signer = matchSigner(secret, body, members, chain.facts, tip, own);
    if (!signer) return waiting('signerUnknown');
    if (!recordSignatureVerifies(wire, signature, signer.signing, members)) {
      // Unless it is signed with the key of another member this browser
      // confirms, and a record after it fixes these very bytes (it is in
      // format 2, or the record served after it is and links this copy): then
      // it is rejected and passed over, its removals counting by its signer
      // code's role and nothing else moving. A copy the record after it
      // doesn't link isn't the chain's: it waits, as a spoiled copy does.
      const fixed = body.format === 2 || successor !== undefined;
      const thisCopy = successor === undefined || ctEqual(successor, recordWireChain(wire, signature));
      if (fixed && thisCopy && !isFirst) {
        const by = misattributedTo(members, wire, signature, signer.signing);
        if (by) {
          console.warn(`[refresh] circle ${id} v${body.version} is signed with ${by.userId}'s key, not by the member its signer entry names: rejected, passed over`);
          return { ...refused('misattributed'), countingRemovals: removalsByItsSignerCode(view, body) };
        }
      }
      return waiting('signature');
    }
    // Roles and removals: hard refusals.
    if (!isFirst) {
      const problem = checkAuthority(view, body, signer.listedRole);
      if (problem) {
        // Refused only because this browser's list doesn't show the member who
        // claims the ownership as the owner: the removals its signer may make
        // as an admin still count, at its version; the claim, its role changes
        // and a removal of the owner (which needs the claim) move nothing. The
        // claim rests on the list, the server's word.
        return { ...refused(problem, true), countingRemovals: removalsOfARefusedClaim(view, body) };
      }
    }
    // Everyone it includes must be allowed here.
    const r2 = checkIncluded(view, body, now);
    const signerRole = roleOfCode(view, hex(body.signerCode));
    const countingRemovals =
      signerRole === 'owner' || signerRole === 'admin'
        ? new Set(body.entries.filter((e) => e.state === 'removed').map((e) => hex(e.code)))
        : new Set<string>();
    if (r2.unmatched > 0 || r2.notAllowed.length > 0) {
      // When its only failure is its own signer's entry, the signer an owner
      // or admin in the chain, found among the confirmed rows (not by a
      // restored pair or the record before's vouch) and its signature
      // verified above, the record waits, and is judged again at the next
      // import: a member read from before the signer's own admission of its
      // new keys was served must not reject it. A newcomer, an ejected
      // member or a pending carry never holds the chain this way.
      const signerOnly = !isFirst && signer.byRow === true && (signerRole === 'owner' || signerRole === 'admin')
        && r2.unmatched === 0 && r2.notAllowed.length === 1
        && ctEqual(memberCode(secret, uuidToBytes(r2.notAllowed[0])), body.signerCode);
      const rejected = rosterComplete && !signerOnly;
      return {
        state: rejected ? 'rejected' : 'waiting',
        problem: r2.unmatched > 0 ? 'r2UnmatchedEntry' : 'r2NotAllowed',
        notAllowed: r2.notAllowed,
        unmatched: r2.unmatched,
        countingRemovals,
        signed: true,
        // Rejected only for whom it includes (everything else in it held):
        // its roles move the chain's, as its counting removals count.
        movesRoles: rejected,
      };
    }
    // Accepted: the facts move on, and the version is sealed under when this
    // browser holds a copy of its key that verifies the tag.
    applyAccepted(chain.facts, chain.seen, chain.head?.version ?? 0, body, isFirst ? undefined : signerRole);
    vouchIncludedKeys(chain.facts, body, secret, members);
    chain.head = { version: body.version, chain: recordChain(wire), digest: wire.digest };
    if (chain.own && chain.own.wire.body.version <= body.version) chain.own = null;
    const held = this.keys.held(id).some(([v, key]) => v === body.version && keyTagMatches(wire, key));
    if (held) chain.sealing = body.version;
    return { state: held ? 'accepted' : 'reference', problem: 'none', notAllowed: [], unmatched: 0, countingRemovals: new Set(), signed: true, movesRoles: false };
  }

  /** A head of a member the chain still counts, at a version held here, with another chain value, is a fork. */
  private compareMemberHeads(id: string, circle: Uint8Array, chain: CircleChain, memberHeads: MemberHead[], members: Member[]): void {
    const secret = chain.secret;
    if (!secret) return;
    // A removal in a record rejected here is their last word too, and in one
    // passed over that this load hasn't judged again.
    const { overlay } = overlaysOf(chain);
    for (const memberHead of memberHeads) {
      const member = members.find((m) => m.confirmed && m.userId.toLowerCase() === memberHead.userId.toLowerCase());
      if (!member) continue;
      const code = hex(memberCode(secret, member.uid));
      if (chain.facts.get(code)?.state === 'removed' || overlay.has(code)) continue;
      const head = verifiedHead(memberHead, member.signing, member.mldsa, member.held);
      if (!head || !ctEqual(head.circleId, circle) || !ctEqual(head.userId, member.uid)) continue;
      // In the head's own format, with what is known here.
      const ours = chain.valueAt(head.version, head.format);
      if (ours && !ctEqual(ours, head.chain)) {
        console.warn(`[refresh] a member's head for circle ${id} v${head.version} contradicts this browser's chain: the circle waits`);
        chain.forked = true;
        return;
      }
    }
  }

  /**
   * Drop every held key that fails what vouches for its version here: a
   * record taken here with its signature verified, or the tag kept of one. A
   * record rejected or waiting here never drops a key.
   */
  private dropContradictedKeys(id: string, chain: CircleChain): number[] {
    const dropped: number[] = [];
    for (const [version, key] of this.keys.held(id)) {
      if (chain.keyVouched(version, key) === false && this.keys.drop(id, version)) {
        console.warn(`[refresh] DROPPED this browser's copy of circle ${id} v${version}: it does not verify the record's tag`);
        dropped.push(version);
      }
    }
    return dropped;
  }

  /**
   * Derive S if this browser has not yet in this load: check the anchor key,
   * from the key held for the anchor if one is, else by walking the chain down
   * to it (each key checked against its record on the way, keeping the keys
   * the walk verified). A held anchor key that fails the check is never
   * replaced on the first record's word: the circle waits.
   */
  private ensureSecret(id: string, chain: CircleChain, links: ChainLink[]): SecretProblem | null {
    if (chain.secret) return null;
    const anchor = chain.anchor;
    if (!anchor) return 'chainWalk';
    const held = this.keys.held(id);
    const own = held.find(([v]) => v === anchor.anchor);
    let anchorKey: Uint8Array;
    if (own) {
      if (!anchorKeyOk(anchor, own[1])) {
        console.warn(`[refresh] circle ${id}'s first record was made over another key for v${anchor.anchor} than this browser's: the circle waits here`);
        return 'anchorMismatch';
      }
      anchorKey = own[1];
    } else {
      const walk = walkToAnchor(anchor, held, links, chain.seen);
      if (!walk) {
        console.warn(`[refresh] circle ${id}'s key chain does not reach a key that verifies its anchor`);
        return 'chainWalk';
      }
      for (const w of walk.walked) if (w.checked) this.keys.addVerified(id, w.version, w.key);
      anchorKey = walk.anchorKey;
    }
    try {
      chain.secret = circleSecret(anchorKey);
    } catch {
      return 'chainWalk';
    }
    return null;
  }

  /**
   * The version to seal under. On a circle with records: the highest version
   * this browser accepted whose key it holds, and nothing while its chain is
   * forked or its state couldn't be kept. On a circle this load's import
   * found none for: the highest version held, as without records. On a circle
   * with nothing kept and no import yet in this load: nothing.
   */
  sealingVersion(circleId: string): number | null {
    const id = circleId.toLowerCase();
    const chain = this.loaded(id);
    const keys = this.keys.held(id);
    const held = keys.map(([v]) => v);
    // Nothing kept, and not imported in this load: a fresh install (or a state
    // lost), whose circle may have records not yet read. Nothing is sealed
    // until this load's import says which it is.
    if (!chain) return null;
    if (!chain.isRecorded()) return held.length ? Math.max(...held) : null;
    if (chain.forked || chain.unsaved) return null;
    // A version passed over whose record this load hasn't judged again: its
    // removals aren't counted here yet, so nothing is sealed.
    if (chain.pendingPassOvers().length) return null;
    // Behind is this browser's own knowledge: a version above the head that
    // waits here, or was passed over and kept, holds every seal and every
    // write (the key in use is none, so the writes are kept), whatever key
    // version the server lists: a server that spoils an eject's record and
    // lists the circle below it would otherwise have this browser seal under a
    // key the removed member holds. Reads keep every key. (An SOS is exempt:
    // the web neither raises nor reads one; it relays the server's generic
    // notice.)
    if (chain.knowsAVersionAbove()) return null;
    // This browser's own record, taken by the server and not taken back here
    // yet: its new version, with the key the record was made for (the SDK's
    // sealing_version), and nothing without that key (after a reload, before
    // the key import brings it back): never the old key a removed member holds.
    const own = chain.own?.wire;
    if (own) return keys.some(([v, key]) => v === own.body.version && keyTagMatches(own, key)) ? own.body.version : null;
    if (chain.sealing < 1) return null;
    return held.includes(chain.sealing) ? chain.sealing : null;
  }

  /**
   * The builder (lib/refreshBuild): the record for this browser's next
   * rotation of the circle, checked exactly as every other device will check
   * it. A transition only on a circle this load's import decided has no
   * records; anything else only on one whose records were taken here. Nothing
   * changes here until the server takes it (`takeOwnRecord`).
   */
  prepareRecordedRotation(req: BuildRequest): BuiltRecord {
    const id = req.circleId.toLowerCase();
    const chain = this.loaded(id) ?? refuseBuild('this circle\'s records are not imported in this load yet');
    if (req.kind === 'transition') {
      if (!chain.imported || chain.isRecorded()) refuseBuild('a transition only on a circle this load found without records');
      return buildRecord(req, chain, undefined, () => null, this.keys.held(id));
    }
    if (!chain.imported) refuseBuild('this circle\'s records are not imported in this load yet');
    return buildRecord(req, chain, tipAfterRejected(chain), () => (this.ensureSecret(id, chain, []) ? null : chain.secret), this.keys.held(id));
  }

  /**
   * Whether an owner's or admin's eject may go from below here: the circle's
   * version `circleVersion` is this browser's head, taken as accepted or as
   * the reference (never waiting or rejected, and no record rejected after
   * it), in this load, not forked, and kept. The builder then links down to
   * the highest version held, within the floors.
   */
  fromBelowAllowed(circleId: string, circleVersion: number): boolean {
    const chain = this.loaded(circleId);
    if (!chain || !chain.imported || chain.forked || chain.unsaved || !chain.head) return false;
    const head = chain.head;
    const state = chain.seen.get(head.version)?.state;
    return head.version === circleVersion
      && (state === 'accepted' || state === 'reference')
      && tipAfterRejected(chain)?.version === head.version;
  }

  /**
   * The listed members the record this browser's next record goes on names
   * included or pending, by user id: that record must name each of them again.
   * One the chain doesn't count here (a record rejected here included them: the
   * eligibility check refused them, or nobody here matched them) is carried
   * pending. Empty while S isn't known here.
   */
  namedByTip(circleId: string, listed: ListedMember[]): string[] {
    const chain = this.loaded(circleId);
    const secret = chain?.secret;
    const tip = chain ? tipAfterRejected(chain) : undefined;
    if (!chain || !secret || !tip) return [];
    const before = new Set(namedBefore(chain.facts, previousOf(tip)));
    return listed.filter((m) => m.listed).flatMap((m) => {
      try {
        return before.has(hex(memberCode(secret, uuidToBytes(m.userId)))) ? [m.userId] : [];
      } catch {
        return [];
      }
    });
  }

  /**
   * Of these user ids, those the record this browser's next record goes on
   * names (its head, or a record rejected here after it: included or
   * pending there), listed or not: an eject or a removal of one is named
   * "removed", never left to the departure fill. Empty while S isn't known
   * here.
   */
  tipNames(circleId: string, userIds: Iterable<string>): string[] {
    const chain = this.loaded(circleId);
    const secret = chain?.secret;
    const tip = chain ? tipAfterRejected(chain) : undefined;
    if (!chain || !secret || !tip) return [];
    const before = new Set(namedBefore(chain.facts, previousOf(tip)));
    return [...userIds].filter((uid) => {
      try {
        return before.has(hex(memberCode(secret, uuidToBytes(uid))));
      } catch {
        return false;
      }
    });
  }

  /**
   * A new circle's genesis (lib/refreshBuild's buildGenesis), for the id the
   * server reserved: only for an id this browser knows nothing of (no state
   * kept, no latched mark, no leave, no key held; the SDK's reserved-id rule),
   * and never while the kept state can't be read (what it holds about the id
   * can't be told). Nothing changes here until the server created the circle
   * (`takeGenesis`).
   */
  prepareGenesis(req: { circleId: string; sender: string; material: RecordMaterial; now: number }): BuiltRecord {
    const id = req.circleId.toLowerCase();
    if (!recordStateReadable(this.me)) refuseBuild('the kept record state can\'t be read: no new circle now');
    if (this.loaded(id) || recordStateLeft(this.me, id) || this.keys.held(id).length > 0) refuseBuild('this browser already knows that circle id');
    return buildGenesis(req);
  }

  /**
   * The server created the circle with this browser's genesis, and its key is
   * held at version 1 now: the chain starts there, as the SDK's
   * prepare_recorded_circle_creation_at starts it (latched, the anchor, the
   * facts, the head, sealing v1, S, the step), and is kept: the state a first
   * import of the genesis keeps. (The SDK also keeps it as its own record;
   * here one is kept as its own only above the head, and the genesis is the
   * head.) False, and nothing taken, for another circle's genesis, when the id
   * is known here by now, or when the key held at v1 isn't the one the genesis
   * was made for.
   */
  takeGenesis(circleId: string, built: BuiltRecord): boolean {
    const id = circleId.toLowerCase();
    if (built.kind !== 'genesis' || built.version !== 1 || this.loaded(id) || recordStateLeft(this.me, id)) return false;
    let ours = false;
    try {
      ours = ctEqual(built.wire.body.circleId, uuidToBytes(id));
    } catch {
      ours = false;
    }
    if (!ours) return false;
    const key = this.keys.held(id).find(([v]) => v === 1)?.[1];
    if (!key || !keyTagMatches(built.wire, key)) return false;
    const chain = new CircleChain();
    const value = recordChain(built.wire);
    chain.latched = true;
    chain.setAnchor(anchorCheckOf(built.wire));
    chain.secret = circleSecret(key);
    applyAccepted(chain.facts, chain.seen, 0, built.wire.body, undefined);
    // The keys it includes this browser's account with, as an import of it
    // keeps them (the SDK's own keys at its genesis).
    const own = built.wrapTo.map((w) => ({
      userId: w.userId, uid: uuidToBytes(w.userId), sharing: w.sharing, signing: w.signing,
      confirmed: true, listed: true, statements: [], personConfirmedKeys: false, serverSaysKeyless: false,
    }));
    vouchIncludedKeys(chain.facts, built.wire.body, chain.secret, own);
    chain.head = { version: 1, chain: value, digest: built.wire.digest };
    chain.sealing = 1;
    // A genesis signed as a pair: seals of the circle's key need their ML-DSA half from its
    // first version.
    chain.pairsFrom = built.signatureMldsa ? 1 : null;
    chain.seen.set(1, { wire: built.wire, chain: value, state: 'accepted', countingRemovals: new Set(), signed: true, signature: built.signature });
    chain.noteStep(built.wire, value, true, recordWireChain(built.wire, built.signature));
    this.chains.set(id, chain);
    this.save(id, chain);
    return true;
  }

  /**
   * The server took this browser's record (a 200 that isn't `already_rotated`):
   * it is its own, and kept, until an import takes a record at or above its
   * version, and the circle seals under its version meanwhile, or under nothing
   * (`sealingVersion`), after a reload too. A transition latches the circle for
   * good: it has records now.
   */
  takeOwnRecord(circleId: string, built: BuiltRecord): void {
    const id = circleId.toLowerCase();
    const chain = this.chainOf(id);
    chain.own = { wire: built.wire };
    chain.latched = true;
    this.save(id, chain);
  }

  /**
   * What lib/crypto's seal gate asks: `unknown` (nothing kept and no import yet
   * in this load: nothing is sealed), `legacy` (this load's import found no
   * records: the rule without records), or a recorded circle's
   * `sealingVersion`.
   */
  sealingDecision(circleId: string): { kind: 'unknown' } | { kind: 'legacy' } | { kind: 'recorded'; version: number | null } {
    const chain = this.loaded(circleId);
    if (!chain) return { kind: 'unknown' };
    if (!chain.isRecorded()) return { kind: 'legacy' };
    return { kind: 'recorded', version: this.sealingVersion(circleId) };
  }

  /** Eligibility for every member on the list. */
  refreshEligibility(circleId: string, listed: ListedMember[], purpose: EligibilityPurpose, now: number): EligibilityAnswer {
    const id = circleId.toLowerCase();
    const members = listed.map(readMember);
    const chain = this.loaded(id);
    if (!chain) return { ok: false, reason: 'notImported' };
    if (!chain.isRecorded()) return { ok: false, reason: 'legacy' };
    if (chain.forked) {
      return {
        ok: true,
        forked: true,
        members: members.map((m) => ({
          userId: m.userId,
          eligible: false,
          invitationExpired: false,
          invitationSignerNotChainAdmin: false,
          removedByOwnerOrAdmin: false,
          removedAtVersion: undefined,
          emailInvitationWithoutSignedId: false,
        })),
      };
    }
    if (this.ensureSecret(id, chain, [])) return { ok: false, reason: 'notImported' };
    // The same overlays the builder applies: removals that count in the records
    // rejected here since the head, and the roles those rejected only for whom
    // they include moved.
    const { overlay, roles } = overlaysOf(chain);
    const view = {
      circle: uuidToBytes(id), secret: chain.secret!, v0: chain.anchor?.v0 ?? 1, facts: chain.facts,
      overlay, roleOverlay: roles, members,
    };
    return { ok: true, members: members.map((m) => eligibility(view, m, now, purpose === 'deliver')) };
  }

  /**
   * The chain's role for `userId`, if the chain counts them: a removal in a
   * record rejected here counts, and a departure counts as gone (this call has
   * no member list).
   */
  chainRole(circleId: string, userId: string): ChainRole | undefined {
    const chain = this.loaded(circleId);
    if (!chain?.secret) return undefined;
    let uid: Uint8Array;
    try {
      uid = uuidToBytes(userId);
    } catch {
      return undefined;
    }
    const code = hex(memberCode(chain.secret, uid));
    // A removal that counts in a record rejected here is their last word until
    // a repair; a role a record rejected here only for whom it includes gave
    // them is their role.
    const { overlay, roles } = overlaysOf(chain);
    if (overlay.has(code)) return undefined;
    const fact = chain.facts.get(code);
    if (!fact) return undefined;
    const counted = fact.state === 'removed' ? false : fact.state === 'departed' ? !fact.departureMayCount : true;
    return counted ? roles.get(code) ?? fact.role : undefined;
  }

  /**
   * Whether the chain's last word on `userId` is a removal that counts, in a
   * record for a version above `version` (a removal in a record rejected here
   * counts too). False on a circle without records; undefined when this browser
   * can't tell in this load (its records not imported yet, or S not derived),
   * and for an id that isn't one (fail closed).
   */
  removedAbove(circleId: string, userId: string, version: number): boolean | undefined {
    const chain = this.loaded(circleId);
    if (!chain) return undefined;
    if (!chain.isRecorded()) return false;
    if (!chain.secret) return undefined;
    let uid: Uint8Array;
    try {
      uid = uuidToBytes(userId);
    } catch {
      return undefined;
    }
    const code = hex(memberCode(chain.secret, uid));
    const rejectedAt = overlaysOf(chain).overlay.get(code);
    if (rejectedAt !== undefined && rejectedAt > version) return true;
    const fact = chain.facts.get(code);
    return fact?.state === 'removed' && fact.version > version;
  }

  /**
   * The account head this browser publishes for a circle after its import, or
   * null. The head of the chain it took (a waiting or rejected version is
   * never its head), when the server serves no own head, one that doesn't
   * verify under the account's current key (after a password reset: the same
   * head, to be signed again), one for another circle or account, or an older
   * one. Nothing while the circle is forked (an own head that contradicts
   * this chain forked it at the import), before this load's import, or while
   * its state couldn't be kept. The caller signs it (the account's key) and
   * publishes it at most once per import.
   *
   * In format 2: the wire_chain of the copy this browser took at its
   * head. While that isn't known here (a state kept before format 2,
   * until the head record is served again), none.
   *
   * `wantPair`, for the sweep before an account publishes its post-quantum-only statement: a
   * served head with the Ed25519 half alone counts as none, so it goes again with its ML-DSA
   * half. An account held to pairs is read that way whatever is asked. When that served head is
   * this chain's head, the same bytes go again, whatever their format: the server keeps a head
   * at the same version unless it is the same head, which only gains a half it was kept
   * without. A format-2 head beside a stored format-1 one of the same version would be dropped,
   * and the stored one would stay with one half until the circle's next key change.
   */
  ownHeadToPublish(circleId: string, served: SignedHead | null, wantPair = false): Uint8Array | null {
    const id = circleId.toLowerCase();
    const chain = this.loaded(id);
    const head = chain?.head;
    if (!chain || !head || !chain.imported || chain.forked || chain.unsaved) return null;
    const circle = uuidToBytes(id);
    const me = uuidToBytes(this.me);
    const pairOnly = this.ownHeld() || wantPair;
    const own = served ? verifiedHead(served, this.ownSigningKey(), this.mldsa.own(), pairOnly) : null;
    if (own && ctEqual(own.circleId, circle) && ctEqual(own.userId, me) && own.version >= head.version) return null;
    if (pairOnly && served && !served.signatureMldsa) {
      const oneHalf = verifiedHead({ head: served.head, signature: served.signature }, this.ownSigningKey(), null, false);
      if (oneHalf && ctEqual(oneHalf.circleId, circle) && ctEqual(oneHalf.userId, me) && oneHalf.version === head.version) {
        const ours = chain.valueAt(oneHalf.version, oneHalf.format);
        if (ours && ctEqual(ours, oneHalf.chain)) return served.head;
      }
    }
    const step = chain.history.get(head.version);
    const wire = step && ctEqual(step.chain, head.chain) ? step.wire : undefined;
    if (!wire) {
      console.info(`[refresh] circle ${id}: the head's record isn't known here in full yet: no head published until it is served again`);
      return null;
    }
    return encodeHead({ format: 2, circleId: circle, userId: me, version: head.version, chain: wire });
  }

  /**
   * The sweep before an account publishes its post-quantum-only
   * statement: where this account's own head for a circle stands, against
   * the head the server serves for it.
   *  - `no-chain`: the circle has no records here; there is no head to sign.
   *  - `not-at-head`: this load has not imported its records, the chain is forked, a version
   *    waits, or its state could not be kept. The account does not vouch for a chain this
   *    browser cannot read to its head.
   *  - `unpaired`: at its head, and the server serves no head of this account's for it signed
   *    as a pair at that version on this chain.
   *  - `paired`: it does.
   */
  ownHeadState(circleId: string, served: SignedHead | null): 'no-chain' | 'not-at-head' | 'unpaired' | 'paired' {
    const id = circleId.toLowerCase();
    if (!this.circleHasRefreshRecords(id)) return 'no-chain';
    const chain = this.loaded(id);
    const head = chain?.head;
    if (!chain || !head || !chain.imported || chain.forked || chain.unsaved || chain.waiting.size > 0) return 'not-at-head';
    const own = served ? verifiedHead(served, this.ownSigningKey(), this.mldsa.own(), true) : null;
    if (!own || !ctEqual(own.circleId, uuidToBytes(id)) || !ctEqual(own.userId, uuidToBytes(this.me))) return 'unpaired';
    if (own.version !== head.version) return 'unpaired';
    const ours = chain.valueAt(own.version, own.format);
    return ours && ctEqual(ours, own.chain) ? 'paired' : 'unpaired';
  }

  /**
   * The `since` map for the records read: each circle with records, and the
   * version to ask from: 0 until its records were imported in this load, and
   * while its chain is forked (the whole chain is what settles it); then the
   * head this browser took, or the version below it while the head's wire
   * isn't known here (a state kept before format 2): its record is served
   * again, and a format-2 record links it by that wire.
   */
  headVersions(kept: string[]): Record<string, number> {
    for (const id of kept) this.loaded(id);
    const out: Record<string, number> = {};
    for (const [id, chain] of this.chains) {
      if (!chain.isRecorded()) continue;
      const head = chain.head;
      const step = head ? chain.history.get(head.version) : undefined;
      const wireKnown = !!head && !!step && ctEqual(step.chain, head.chain) && !!step.wire;
      const from = head ? (wireKnown ? head.version : head.version - 1) : 0;
      out[id] = chain.imported && !chain.forked ? from : 0;
    }
    return out;
  }

  /**
   * This browser just created the circle, without a genesis (the web creates
   * record-less circles until it makes records): it has none, as this load's
   * import would find. A circle that has records already stays as it is, and
   * one this account left is never taken for a new one (the server chose the id).
   */
  noteCreatedWithoutRecords(circleId: string): void {
    // A leave that can't be read can't be ruled out: the import decides.
    if (!recordStateReadable(this.me) || recordStateLeft(this.me, circleId)) return;
    // A chain with nothing in it is that decision (legacy), until an import finds records.
    this.chainOf(circleId);
  }

  /** A head was seen for this circle, so records exist; it is never legacy again here. */
  noteCircleHasRecords(circleId: string): void {
    const id = circleId.toLowerCase();
    const chain = this.chainOf(id);
    if (chain.latched && !chain.provisionalLatch) return;
    chain.latched = true;
    chain.provisionalLatch = false;
    this.save(id, chain);
  }

  /** Whether this load's records import ran for the circle: eligibility answers only then. */
  importedHere(circleId: string): boolean {
    return this.loaded(circleId)?.imported === true;
  }

  /** Whether eligibility and the recorded rotation apply to this circle. */
  circleHasRefreshRecords(circleId: string): boolean {
    return this.loaded(circleId)?.isRecorded() ?? false;
  }

  /**
   * Whether this browser holds the record for (circle, version), one that
   * vouches for its tag, and `key` fails that tag: the copy is refused. A
   * record made up for the version never refuses the real copy.
   */
  copyContradictsRecord(circleId: string, version: number, key: Uint8Array): boolean {
    return this.loaded(circleId)?.keyVouched(version, key) === false;
  }

  /**
   * A version taken as the reference without a verified key is accepted once a
   * copy that verifies its tag is held, when the record held for it vouches for
   * that tag: a record made up for the version, with a wrap from a member
   * confirmed here, never picks the key sealed under.
   */
  acceptReferenceWithKey(circleId: string, version: number): void {
    const id = circleId.toLowerCase();
    const chain = this.loaded(id);
    if (chain && this.acceptReferenceIn(id, chain, version)) this.save(id, chain);
  }

  /**
   * The same, with the chain in hand: only what vouches for the version here
   * opens it, the kept tag included. Whether it now seals higher.
   */
  private acceptReferenceIn(id: string, chain: CircleChain, version: number): boolean {
    const seen = chain.seen.get(version);
    if (!seen || seen.state !== 'reference' || version > (chain.head?.version ?? 0)) return false;
    if (!this.keys.held(id).some(([v, key]) => v === version && chain.keyVouched(version, key) === true)) return false;
    seen.state = 'accepted';
    if (version <= chain.sealing) return false;
    chain.sealing = version;
    return true;
  }

  /** What `importKeyChain` may do with a link on this circle. */
  linkRule(circleId: string, fromVersion: number, toVersion: number): LinkRule {
    const chain = this.loaded(circleId);
    if (!chain || !chain.isRecorded()) return { rule: 'legacy' };
    const anchor = chain.anchor;
    if (!anchor) return { rule: 'refuse', why: "this circle's records are not held here yet" };
    if (!Number.isInteger(fromVersion) || !Number.isInteger(toVersion) || fromVersion < 0 || toVersion < 0) {
      return { rule: 'refuse', why: 'a link steps down between versions >= 1' };
    }
    if (toVersion < anchor.anchor) return { rule: 'legacy' };
    if (!stepAllowed(chain.seen, anchor.anchor, fromVersion, toVersion)) return { rule: 'refuse', why: 'no record held here names this step' };
    // A step onto a transition's anchor: its anchor tag vouches.
    if (toVersion === anchor.anchor && anchor.anchor < anchor.v0) return { rule: 'checked', verifies: (key) => anchorKeyOk(anchor, key) };
    const record = chain.seen.get(toVersion);
    if (!record) return { rule: 'refuse', why: 'the record for the version it leads to is not held here yet' };
    return { rule: 'checked', verifies: (key) => keyTagMatches(record.wire, key) };
  }

  /**
   * This user is no longer in the circle: its record state goes (the SDK's
   * `forgetCircle`, the state part). A circle that had records here keeps a
   * latched mark: a re-join counts as having records.
   */
  forgetCircle(circleId: string): void {
    const id = circleId.toLowerCase();
    const hadRecords = this.loaded(id)?.isRecorded() ?? false;
    this.chains.delete(id);
    forgetRecordState(this.me, id, { latched: hadRecords });
  }
}
