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
 * Circle store: manages circle data and operations
 *
 * This store handles:
 * - Fetching and caching circles
 * - Creating, joining, and leaving circles
 * - Circle invitations
 * - Member management
 */

import { Accessor, createSignal, createRoot } from 'solid-js';
import {
  hasCircleKeyInUse,
  hasCircleKey,
  storeCircleKey,
  decryptDataV2,
  decryptCircleFieldInUse,
  encryptDataV2,
  prepareCircleCreation,
  finalizeCircleCreation,
  finalizeNewCircle,
  circleIdKnownHere,
  newCircleInstallable,
  deleteCircleKey,
  wrapCircleKeyForMember,
  sealCircleKeyForMember,
  getMyPublicKeyHex,
  getSigningPublicKeyHex,
  createKeyChainLink,
  createKeyChainLinkDown,
  recordMaterial,
  newestHeldKeyVersion,
  refreshKeyViews,
  initCrypto,
  hasUserKeys,
  pinMemberKeys,
  pinMemberMldsaKey,
  memberPqOnly,
  memberHeldToSeals,
  ownHeldToPairs,
  keepMemberPqOnly,
  getPinnedMldsaKey,
  approveMemberKeyChange,
  checkMemberKeys,
  getPinnedKeysOrIdentity,
  getIdentityPin,
  retainMemberPins,
  forgetCircle,
  signOwnWrap,
  verifyWrap,
  getActiveKeyVersion,
  noteCircleKeyVersion,
  hasAuthoritativeSigningKey,
  computeSafetyNumber,
  getPreviousSharingPublicKeysHex,
  getPreviousSigningPublicKeysHex,
  DOMAIN_CIRCLE_MEMBER_WRAP,
  DOMAIN_ROTATION_MEMBER_WRAP,
  ensureMlDsa,
  type CircleCreationData,
} from '../lib/crypto';
import { pinListedMldsaKeys, type MlDsaPinPassDeps } from '../lib/mldsaPinPass';
import { sealAloneQuery, ruledCopyFields, sealWireFields, READS_SEAL_ALONE, type SealFields } from '../lib/sealAlone';
import {
  applyPinSeed,
  approvedInAnotherCircle,
  forgetInviteesNoLongerPending,
  askedRecently,
  circlesWithTrust,
  forgetDeliveryApprovals,
  forgetInvitee,
  readCircleTrust,
  recordApproval,
  recordAsked,
  recordCircleCreated,
  recordInvitee,
  trustPersisted,
  trustStrict,
  updateCircleTrust,
  MAX_BACKFILL_IDS,
  noteConfirmingStatements,
  type CircleTrust,
} from '../lib/deliveryApprovals';
import {
  confirmMembers,
  isOwnerOrAdmin,
  isShown,
  keptOutCount,
  keysEqual,
  legacyQuestionFor,
  planBackfill,
  planDeliveries,
  planRecordedDeliveries,
  planRefresh,
  recordConfirmations,
  retireDeparted,
  settleInvitees,
  withdrawOwnPending,
  type ConfirmationResult,
  type DeviceState,
  type MemberKeys,
  type Role,
  type RosterEntry,
  type StoredWrap,
  type Verdict,
} from '../lib/membershipConfirmation';
import {
  INVITATION_LIFETIME_SECS,
  INVITATION_TO_ACCOUNT,
  normalizeInvitationEmail,
  parseStatementHex,
  signAdmission,
  signInvitationToAccount,
  signInvitationToEmail,
  signRenewal,
  verifyStatementHex,
  type MembershipStatement,
  type SignedStatement,
} from '../lib/membershipStatement';
import { clearVerified } from '../lib/memberVerification';
import { ensurePreviousIdentities } from '../lib/previousIdentities';
import { apiGet, apiPost, apiPut, apiDelete, isApiSuccess, isTransientFailure, withRetries, formatApiError, type ApiError } from '../lib/apiClient';
import { limitFromResponse, type LimitInfo } from '../lib/limits';
import { awaitCircleKey, ensureCircleKey } from '../lib/circleKeyHeal';
import { anyUndecided, importAfterRosterPass, importRefreshRecords, noteCircleCreatedWithoutRecords, noteOwnLink, refreshRecords } from '../lib/refreshRecords';
import { recordMembers } from '../lib/refreshMembers';
import {
  askedName,
  invitationOf,
  joinedWith,
  lateJoinerClosed,
  lateJoinerLines,
  lateJoinerQuestion,
  lateJoinerQuestions,
  ranOutForJoiner,
  resetAdmission,
  standingOf,
  type LateJoinerAnswer,
  type LateJoinerCandidate,
  type LateJoinerCase,
  type LateJoinerInvitation,
  type LateJoinerLine,
} from '../lib/lateJoiner';
import { keepLateJoinerAnswer, lateJoinerAnswered } from '../lib/lateJoinerAnswers';
import { roleChangesDueFor, rolesToSettle, settledAtTake } from '../lib/ownerRoleChanges';
import { hex, type ChainLink, type ListedMember, type MemberEligibility } from '../lib/refreshRules';
import { RecordRefused, type BuiltRecord } from '../lib/refreshBuild';
import { wireBytes, type ChainRole } from '../lib/refreshRecord';
import { claimsOwner, repairable, rotationPlan, transitionPlan } from '../lib/recordedRotation';
import { clearHandOver, clearRemoval, mayRepair, noteHandOver, noteRemoval, noteRemovalAgain, noteRoleChange, readLedger, rejectedFor, rejectedSeenAfter, removalsStanding, settleRoleChanges, settleRunOut, updateLedger, type LedgerHandOver, type LedgerRemoval } from '../lib/refreshLedger';
import type { RefreshRecordsReport } from '../lib/refreshImport';
import type { VersionStatus } from '../lib/refreshRules';
import { lines, renderLine } from '../lib/pending/lines';
import { appWords } from '../lib/i18n/appWords';
import { refusal } from '../lib/pending/live';
import type { LineRef, LiveResult, PendingChange, RunContext } from '../lib/pending/model';
import { authStore } from './auth';
import { noteSignInNeeded } from '../lib/storeHealth';
import { catchUpDelays, circleLabel, keepInstead, knownCircleName, pendingChangesOn, pendingChangesStore, registerPendingKind, tooManyText } from './pendingChanges';
import { canonicalIdOrNull, circleIdFromServer, circleRowsFromServer, idKey, namesPersonalSlot, sameId } from '../lib/canonicalId';
import { pqSealWritersEnabled, pqSealAloneWritersEnabled } from '../lib/pqWriters';
import { adoptSpellings, type SpellingStore } from '../lib/accountSpellings';
import { sharingStatusFromRoster, type SharingStatus } from '../lib/memberSharing';
import { errorLine } from '../lib/errorLine';

/** `idKey`, passing an absent id through. */
const idKeyOrUndefined = (id: string | null | undefined): string | undefined => (id ? idKey(id) : undefined);

// Types
export interface Circle {
  id: string;
  name: string;
  memberCount: number;
  isOwner: boolean;
  keyRotationNeeded: boolean;
  keyVersion: number;
  /** Whether the current user can rotate this circle's keys. */
  canRotateKeys: boolean;
  /**
   * Why a rotation is pending (the server's `key_rotation_cause`), while one
   * is: `member_left` / `member_removed` mean someone who is gone still holds
   * the live key; owners and admins are told so until the circle is re-keyed.
   */
  keyRotationCause?: string;
  /**
   * Some other member is owed the circle's current key: they hold none, an
   * older one, or asked for a fresh copy (the server's `delivery_needed`). The
   * web gets no push for this, so this is what tells it to look.
   */
  deliveryNeeded?: boolean;
  /**
   * Owners and admins: a pending invitation of this circle wants renewing
   * (the server's `invites_need_renewal`): its invitee reset since, or its
   * wrap is of a key the circle has rotated past.
   */
  invitesNeedRenewal?: boolean;
  /**
   * Pingolin hid this circle's name after a report (the server's `name_withheld`): `name` is the
   * neutral word, and the hidden name is never sealed again from here (`reEncryptCircleName`). Only
   * the owner's rename takes the mark off.
   */
  nameWithheld?: boolean;
}

export interface CircleMember {
  id: string;
  name: string;
  lastSeen: string;
  isOnline: boolean;
  role: 'owner' | 'admin' | 'member';
  /** The member's X25519 sharing public key (hex). */
  sharingPublicKey?: string;
  /** The member's Ed25519 signing public key (hex). */
  signingPublicKey?: string;
  /** Signature on this member's wrap of the circle key (hex, 64 bytes). */
  wrapSignature?: string;
  /** Whether this member is allowed to rotate the circle key. */
  canRotateKeys?: boolean;
}

/**
 * The name a circle whose name Pingolin hid shows (the server's `name_withheld`): the neutral word
 * in the page's language, in that language's quotes, so a sentence that slots it in still reads it
 * as a name. Everything that names a circle reads `Circle.name`, so lists, the map, notifications
 * and sentences all show it. Where a language's text quotes the name itself, `translate` puts the
 * bare word in (lib/i18n/hiddenCircleName.ts).
 */
export function shownCircleName(_row: { name_withheld?: boolean }): string {
  return appWords('circles.nameWithheldQuoted');
}

interface CircleApiResponse {
  id: string;
  owner_id: string;
  encrypted_name?: { nonce: string; ciphertext: string };
  member_count?: number;
  key_rotation_needed?: boolean;
  key_version?: number;
  /** The key version `encrypted_name` is sealed under; absent when not known. */
  name_key_version?: number;
  /** Pingolin hid the name after a report: shown as the neutral word, never sealed again. */
  name_withheld?: boolean;
  /** Some other member is owed the current key. */
  delivery_needed?: boolean;
  /** Owners/admins: a pending invitation wants renewing. */
  invites_need_renewal?: boolean;
  // E2EE circle key (from circle_members JOIN), hex-encoded
  encrypted_circle_key?: string;
  circle_key_nonce?: string;
  ephemeral_public_key?: string;
  // Who signed this member's wrap + the wrap signature (hex). Both omitted
  // for a legacy wrap (no recorded signer), which storeCircleKey takes
  // only in a few cases.
  sender_user_id?: string;
  wrap_signature?: string;
  /** Post-quantum: the same key sealed to this account's X-Wing key, and its signature. */
  pq_wrap?: string;
  pq_wrap_signature?: string;
  /** That signature's ML-DSA half, when its signer made one. */
  pq_wrap_signature_mldsa?: string;
  /** Version of the caller's own wrap: label our wrap with this, not key_version. */
  member_key_version?: number;
  /** Why a rotation is pending, while one is (see Circle.keyRotationCause). */
  key_rotation_cause?: string;
}

interface PaginatedResponse<T> {
  items: T[];
  next_cursor?: string;
  has_more: boolean;
}

/** A signed membership statement as the roster serves it. */
interface StatementApi {
  statement: string;
  signature: string;
  /** The signature's ML-DSA half (hex), when its signer made one. */
  signature_mldsa?: string;
  signer_user_id?: string;
}

interface MemberApiResponse {
  id?: string;
  user_id?: string;
  name?: string;
  display_name?: string;
  /** The name encrypted with the circle key. The server suppresses the
   *  plaintext `display_name` whenever this is present. */
  encrypted_display_name?: { nonce: string; ciphertext: string };
  last_seen?: string;
  is_online?: boolean;
  role?: string;
  /** Member's X25519 sharing public key (hex). */
  sharing_public_key?: string;
  /** Member's Ed25519 signing public key (hex). */
  signing_public_key?: string;
  /**
   * The member has made their post-quantum-only statement for Track: true, or absent. Only
   * a reason to ask for the statement itself (lib/mldsaPinPass): absent says nothing about
   * a statement kept here.
   */
  pq_only?: boolean;
  /** Signature on this member's wrap of the circle key (hex). */
  wrap_signature?: string;
  /** Rotation rights flag. */
  can_rotate_keys?: boolean;
  /** This member's stored wrap (empty strings when they hold none). */
  encrypted_circle_key?: { nonce: string; ciphertext: string };
  ephemeral_public_key?: string;
  /** Version of this member's stored wrap; absent when they hold none. */
  key_version?: number;
  /** Who made and signed this member's stored wrap. */
  wrap_signer_user_id?: string;
  /** The signed invitation they joined with; absent: joined without one. */
  invitation?: StatementApi;
  /** Admissions (kind 3) owners and admins signed about them. */
  vouches?: StatementApi[];
  /** Their app asked for a fresh copy of the circle key. */
  access_requested?: boolean;
  /** They have been told their app is too old, and still is. */
  update_requested?: boolean;
  /** Why their location may not be updating: "on" | "paused" | "off";
   *  absent from an older server, which means "on" (lib/memberSharing). */
  location_sharing?: string;
  /** End of a timed pause (RFC 3339, UTC); null otherwise. */
  sharing_paused_until?: string | null;
  /** Their picture in this circle (its id; stores/avatars); absent when they share none here. */
  avatar_id?: string | null;
}

/** One entry of GET /circles/{id}/member-public-keys (open to any member). */
interface MemberKeyInfo {
  user_id: string;
  sharing_public_key: string;
  signing_public_key?: string;
  /** The member's X-Wing key and their signature over it, as auth lists them (post-quantum):
   *  a seal goes to the key only once that signature verifies under the signing
   *  key this browser confirmed for them (crypto sealCircleKeyForMember). */
  kem_public_key?: string;
  kem_key_signature?: string;
  /** The member's Track readiness, when they publish an X-Wing key (bit 8: reads a seal alone). */
  pq_reads?: number | null;
  /** With `include_mldsa=1` only: their ML-DSA key and account statement (lib/mldsaPinPass). */
  mldsa_public_key?: string;
  pq_keys_signature?: string;
  pq_keys_mldsa_signature?: string;
  /**
   * The member's post-quantum-only statement for Track: `pq_only` (true or absent) on every
   * answer, its two signatures (hex) with `include_mldsa=1`.
   */
  pq_only?: boolean;
  pq_only_signature?: string;
  pq_only_mldsa_signature?: string;
  /**
   * A classical copy of a key for this member would be refused from this account: the
   * member has made their statement, or this account has, and the server's switch is on.
   * True or absent. Read as `pq_only` is in the writers' rule: the seal alone, or no copy.
   */
  no_classical_copy?: boolean;
  wrap_signature?: string;
  can_rotate_keys?: boolean;
  /** Version of the member's stored wrap; absent when they hold none. */
  key_version?: number;
  wrap_signer_user_id?: string;
  /** Owners and admins only: their address, for the questions about them. */
  email?: string;
}

/**
 * A question this browser asks its user about one member. The server alone
 * decides who is listed; these are the decisions it cannot make for us.
 *
 * - `reset`: their keys changed since this browser confirmed them (a password
 *   reset, or somebody pretending): "Is this really {name}?". Any member is
 *   asked; the answer holds for this browser only.
 * - `let-in`, for an owner or admin: a member whose inviter cannot be confirmed
 *   here (`unconfirmed-inviter`). A member with no statement at all is never
 *   asked about: hidden, and counted as kept out. Or
 *   (`own-pre-reset`) one the chain can't count
 *   whose only basis here is this account's own statement from before its
 *   password reset: the yes signs their admission with the key in use. Or
 *   (`late-joiner`) one confirmed here whom the chain doesn't let have the
 *   key (their invitation ran out, its signer isn't a chain owner or admin,
 *   or it went to an address): the yes signs their admission for the keys
 *   confirmed for them, and either answer covers the invitation for good.
 * - `promote`: making a member admin whose invitation went to an email
 *   address: their number is shown first.
 * - `renew`, for the inviter, about someone they invited whose account changed
 *   since: "Is this really {email}?". Asked once per invitation.
 */
export interface MembershipQuestion {
  kind: 'reset' | 'let-in' | 'promote' | 'renew';
  reason?: 'unconfirmed-inviter' | 'own-pre-reset' | 'late-joiner';
  /** `late-joiner`: which of its cases, the approved lines it shows, and the invitation its answer covers. */
  lateCase?: LateJoinerCase;
  lateLines?: LateJoinerLine[];
  invitation?: LateJoinerInvitation;
  circleId: string;
  /** The circle's own name, or '' when this page can't read it (`questionCircleName`). */
  circleName: string;
  userId: string;
  name: string;
  email?: string;
  sharingKeyHex: string;
  signingKeyHex: string;
  /** Confirmed through an invitation to an email only: stays so after "It's them". */
  receiveOnly?: boolean;
  /** Their safety number, to check another way. */
  number: string;
  /**
   * `renew`: an invitee of ours whose account changed its keys after we
   * invited them (a password reset). "It's them" renews this invitation for
   * exactly the keys shown (`sharingKeyHex` / `signingKeyHex`, read from the
   * directory when asked); "It's not them" withdraws it, for good. The
   * invitation and its original signed statement:
   */
  renewInviteId?: string;
  renewStatementHex?: string;
  renewSignatureHex?: string;
}

/**
 * The name a question gives its circle: the one this page could read (the
 * names MapView notes for pending changes, never a placeholder), else ''. The
 * circle list carries "Locked circle" or "Name unavailable" for a circle it
 * can't read, and a question copying that read it as a name: "Let Maya into
 * Locked circle?". The question says "this circle" instead.
 */
export const questionCircleName = (circleId: string): string => knownCircleName(circleId) ?? '';

/** What the member list shows for one circle. */
export interface CircleMembershipView {
  circleId: string;
  verdicts: Map<string, Verdict>;
  /** Member ids shown (me, confirmed members, and a member whose keys changed). */
  shown: Set<string>;
  /** Confirmed, but not holding the circle's current key yet: "{name} · Joining…". */
  joining: Set<string>;
  /** Owner/admin only: people kept out who weren't properly invited. */
  keptOut: number;
  isOwnerOrAdmin: boolean;
}

/**
 * Why a rotation did not happen, when it did not. `skipped` is not an error:
 * nothing needed a new key (a join is handled by handing over the current
 * one), or a plain member left it to an owner or admin.
 */
export type RotationOutcome = 'rotated' | 'skipped' | 'lost-race';

/**
 * A live answer's request refused by the server, as the app tells it (never the
 * server's text): no longer an owner or admin (a 403), the member no longer in
 * the circle (`circle_target_not_member`), or not done.
 */
export type LiveRefusal = 'notOwnerOrAdmin' | 'memberLeft' | 'notDone';

/**
 * The line for a refused live answer, in the reader's language
 * (lib/i18n/appWords, which App.tsx installs).
 */
export function liveRefusalText(refused: LiveRefusal, what: 'letIn' | 'promote', name: string, circle: string): string {
  const subject = appWords(`pending.what.${what}`, { name });
  if (refused === 'notOwnerOrAdmin') return appWords('pending.notOwnerOrAdmin', { what: subject, circle });
  if (refused === 'memberLeft') return appWords('pending.memberLeft', { what: subject, name, circle });
  return appWords('pending.notDone', { what: subject });
}

/**
 * The server allows one rotation per circle every 30 s (`MIN_ROTATION_INTERVAL_SECS`)
 * and answered 429. `retryAfterMs` is its "try again in Ns", plus a second.
 */
/**
 * A key change with its record the server refused for a reason other than a
 * moved chain or a rate limit: its status and code, for a caller that tells
 * a refusal for good from one a later attempt gets past (the hand-over). The
 * message stays WAITING_TO_SYNC; the server's words stay in the log.
 */
export class ChangeRefused extends Error {
  constructor(readonly status: number | undefined, readonly errorCode: string | undefined) {
    super(WAITING_TO_SYNC);
    this.name = 'ChangeRefused';
  }
}

export class RotationRateLimitedError extends Error {
  readonly retryAfterMs: number;
  constructor(message: string) {
    super(message);
    this.name = 'RotationRateLimitedError';
    const secs = Number(/try again in (\d+)s/.exec(message)?.[1] ?? 30);
    this.retryAfterMs = (Number.isFinite(secs) ? secs + 1 : 31) * 1000;
  }
}

/**
 * What an invitee sees while the circle renews an invitation that did not name
 * them (usually: they reset their password after being invited). Replaces "Ask
 * {inviter} to invite you again": nobody is sent anywhere.
 */
export const INVITATION_RENEWING =
  "This invitation is being renewed. It will work as soon as the circle confirms it's you.";

/**
 * An invitation that names another account or another address. An honest
 * server never serves one, so nothing is reported and nobody is asked to
 * renew it: it is only said.
 */
export const INVITATION_OTHER_ADDRESS = 'This invitation was sent to a different address.';

/**
 * An invitation whose sender is no longer an owner or admin of the circle:
 * nobody can renew it (`invite_not_renewable`). The line says they "can no
 * longer invite", as "is no longer in the circle" would be wrong for a
 * demoted inviter. It asks nothing of the reader. The same on all three
 * clients.
 */
export const INVITATION_INVITER_GONE =
  "This invitation can't be used any more: the person who sent it can no longer invite people to this circle.";

/**
 * Said when a change needs the account's real signing key and this browser
 * holds only the stand-in, even after asking the account page for it
 * silently. The one question left is the password, asked in place
 * (`needsPassword` → `authStore.unlockSigningAtAccountPage`): never "sign
 * in again". Automatic changes are left to another member's app.
 */
export const ROTATION_NEEDS_REAL_SIGNING_KEY = 'To make this change here, this browser needs your password once.';

/**
 * Said when a change is refused because this browser is behind the circle
 * (it neither signs nor hands anything over until it has caught up). Only
 * what is true about the refused change, with no "try again" and no
 * promise; the same line on all three clients. The other text ("Awaiting
 * sync for circle settings…", `circles.waitingToSyncBody`) stays for the
 * circle's state and locations.
 */
export const WAITING_TO_SYNC =
  "Not done: this browser is still waiting to sync this circle's settings from another member.";

/**
 * Said when a choice can't be kept in this browser: its trust records can't be
 * read, or a circle's doesn't read in full. The banner offers the sign-in that
 * clears it.
 */
export const syncErrorText = (): string => appWords('sync.error');

/**
 * For the runner: the person's details changed again after the one
 * question this change asked, so it is dropped. Not a server code; the
 * kind words it.
 */
const KEEPS_CHANGING = 'pending:keeps_changing';
/** For the runner: the invitation to renew was withdrawn, accepted or ran out. */
const INVITATION_ENDED = 'pending:invitation_ended';
/** For the runner: this account can no longer invite here. */
const NOT_OWNER_OR_ADMIN = 'pending:not_owner_or_admin';
/** For the runner: the chain removed them after the person decided; nothing signed. */
const MEMBER_LEFT = 'pending:member_left';

/**
 * A roster or member row's user id in its canonical spelling, null when it
 * isn't a UUID: every compare with this account, a pin or another list goes
 * through this form.
 */
const rowId = (m: { user_id?: string; id?: string }): string | null => canonicalIdOrNull(m.user_id || m.id);

/** The invitations waiting to be renewed, per account (`loadRenewalWaits`). */
const RENEWAL_WAITS_PREFIX = 'pingolin.invite_renewal_waits';

/**
 * Waits kept under other spellings of the account: every invitation's wait;
 * one waited on under two spellings keeps the first read (the canonical
 * key's), the other only in the verbatim copy.
 */
const RENEWAL_WAITS_SPELLINGS: SpellingStore<Record<string, unknown>> = {
  prefix: RENEWAL_WAITS_PREFIX,
  parse: (text) => {
    try {
      const v: unknown = JSON.parse(text);
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  },
  text: (value) => JSON.stringify(value),
  fold: (sources) => {
    const value: Record<string, unknown> = {};
    const from: Record<string, string> = {};
    const lost = new Set<string>();
    for (const s of sources) {
      for (const [id, w] of Object.entries(s.value)) {
        if (!(id in value)) {
          value[id] = w;
          from[id] = s.key;
        } else if (JSON.stringify(value[id]) !== JSON.stringify(w)) {
          lost.add(from[id]);
          lost.add(s.key);
        }
      }
    }
    return { value, lost };
  },
  settled: () => true,
};

/**
 * How the invite route's refusal ends an invitation the runner sends: a resend
 * of the same change, a pending invitation or a member already there are
 * "already"; a look at the circle's lists then decides whose they are.
 *
 * Past the inviter's allowance of invitation e-mails it ends, with its own
 * line: that 429 lasts up to a day. Waited on like any other 429, it would
 * be sent again and again and go out by itself once the window slid, hours
 * after the person decided. Every other 429 still waits.
 */
function inviteRefusal(res: ApiError): LiveResult {
  if (res.errorCode === 'request_already_done' || res.errorCode === 'invite_already_exists' || res.errorCode === 'circle_already_member') {
    return { status: 'already', code: res.errorCode };
  }
  if (res.errorCode === 'invite_limit_reached') {
    return { status: 'permanent', code: res.errorCode, httpStatus: res.status };
  }
  return refusal(res);
}

export interface PendingInvite {
  id: string;
  inviteType: string;
  email: string | null;
  status: string;
  createdAt: Date;
  expiresAt: Date;
  hasEncryptedKey: boolean;
  /** The id of the statement it carries; withdrawing it retires that id here. */
  statementId?: string;
}

export interface ReceivedInvite {
  id: string;
  circleId: string;
  invitedBy: string;
  inviteType: string;
  createdAt: Date;
  expiresAt: Date;
  hasEncryptedKey: boolean;
  circleName?: string;
  inviterDisplayName?: string;
  encryptedCircleName?: string;
  circleNameNonce?: string;
  /** The signed invitation (hex); absent on an unsigned one (an older app). */
  statement?: string;
  statementSignature?: string;
  /** That signature's ML-DSA half (hex), when its signer made one. */
  statementSignatureMldsa?: string;
  /** Waiting to be renewed by the circle (it did not name this account). */
  renewalRequested?: boolean;
  /**
   * It can't be renewed and can't be used: the person who sent it is no
   * longer an owner or admin of the circle (`invite_not_renewable`).
   */
  notRenewable?: boolean;
}

interface InviteApiResponse {
  id: string;
  invite_type: string;
  target_email?: string;
  status: string;
  created_day_bucket: number;
  expires_day_bucket: number;
  has_encrypted_key: boolean;
  // For renewing it.
  invited_by?: string;
  target_user_id?: string;
  statement?: string;
  statement_signature?: string;
  /** That signature's ML-DSA half (hex). */
  statement_signature_mldsa?: string;
  key_version?: number;
  renewal_requested?: boolean;
  needs_renewal?: boolean;
}

/**
 * Recipient identity resolved from an email lookup: who a signed invitation
 * names (kind 1) and what the invitation's key is wrapped to.
 */
interface RecipientKeyLookup {
  /** X25519 sharing public key (hex) to wrap the circle key to; null when none is published yet. */
  sharingPublicKey: string | null;
  /** Pseudonymous user id; null if the (untrusted) server omitted it. */
  userId: string | null;
  /** Ed25519 signing public key (hex); null when auth has none. */
  signingPublicKey: string | null;
  /** The account's X-Wing key (hex) and its statement's signature, when it published one
   *  (post-quantum): what an invitation's seal goes to (sealCircleKeyForMember checks the
   *  statement under the signing key above). */
  kemPublicKey?: string | null;
  kemKeySignature?: string | null;
  /** The account's Track readiness, listed with its X-Wing key (bit 8: reads a seal alone). */
  pqReads?: number | null;
  /** The lookup says the account has made its post-quantum-only statement.
   *  Unverified, and enough to be stricter: its copy is then a seal alone or
   *  none (the writers' rule). */
  pqOnly?: boolean;
  /** The lookup says a classical copy for them would be refused from this account (the
   *  member's statement, or this account's own, with the server's switch on). Read the same way. */
  noClassicalCopy?: boolean;
}

/**
 * What an invitation needs before it can be sent: the address belongs to an
 * account whose keys changed since this browser last saw them. The inviter
 * is shown their number and decides.
 */
export interface InviteeConfirmation {
  userId: string;
  email: string;
  sharingKeyHex: string;
  signingKeyHex: string;
  number: string;
}

/** One confirmation pass over a complete roster, with what acting on it needs. */
interface RosterPass {
  circleId: string;
  entries: RosterEntry[];
  raw: MemberApiResponse[];
  result: ConfirmationResult;
  trust: CircleTrust;
  device: DeviceState;
}

// Create store in a root scope for proper cleanup
function createCirclesStore() {
  // State
  const [circles, setCircles] = createSignal<Circle[]>([]);

  /**
   * Adopt the circle list MapView fetched and decrypted as the store's own.
   *
   * MapView fetches /api/v1/circles itself and keeps its own `circles` signal;
   * `fetchCircles` below runs only after this store's own actions. So MapView
   * calls this right after it sets its own signal, and the two lists agree.
   * Without it this list could stay empty for what reads it: `createInvite`'s
   * name lookup, the circle pickers in PlaceEditModal and PlaceAlertModal,
   * HistoryExpiryBanner's circle name and PrivacySettingsModal's title.
   *
   * `canRotateKeys` is the one field learned elsewhere (fetchMembers reads the
   * current user's own row), so a value already learned for a circle survives
   * the 20 s re-fetch instead of being reset to "owner only" on every poll.
   */
  const replaceCircles = (next: Circle[]) => {
    setCircles((prev) => next.map((c) => {
      const known = prev.find((p) => p.id === c.id);
      return known ? { ...c, canRotateKeys: known.canRotateKeys } : c;
    }));
  };
  const [selectedCircleId, setSelectedCircleId] = createSignal<string | null>(null);
  const [members, setMembers] = createSignal<CircleMember[]>([]);
  const [pendingInvites, setPendingInvites] = createSignal<PendingInvite[]>([]);
  const [receivedInvites, setReceivedInvites] = createSignal<ReceivedInvite[]>([]);
  // The circle a minor has just joined, whose other members they're asked about, once, right after
  // the join: null otherwise, and nothing sets it again.
  const [locationChoiceCircle, setLocationChoiceCircle] = createSignal<string | null>(null);
  const [isLoading, setIsLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Structured subscription-gate info from the most recent gated action (402 with
  // error_code/quota). Set alongside `error`; drives the shared LimitPrompt.
  const [limitError, setLimitError] = createSignal<LimitInfo | null>(null);
  // Questions about members for this browser's user (one-at-a-time UI queue).
  const [questions, setQuestions] = createSignal<MembershipQuestion[]>([]);
  // What each circle's member list shows, from its last complete roster.
  const [membershipViews, setMembershipViews] = createSignal<Record<string, CircleMembershipView>>({});
  /**
   * Every circle's confirmed members by the name this browser opened, from each
   * circle's last roster pass, for the names in notifications. The passes run
   * for every circle the person is in, once per page load (`syncMembership`),
   * not only for the circle on screen: `members()` holds one circle, too little
   * for the notifications of the others. Only names opened here, never the
   * plaintext a server sends, and nobody the pass doesn't show.
   */
  const [memberNames, setMemberNames] = createSignal<Record<string, Record<string, string>>>({});
  /** A member is asked about at most once a day on this browser. */
  const QUESTION_WINDOW_MS = 24 * 60 * 60 * 1000;

  // Get current user ID
  const getCurrentUserId = () => authStore.user()?.id;
  /** This account's id as every store here keys it, or undefined when signed out. */
  const myIdKey = (): string | undefined => {
    const me = getCurrentUserId();
    return me ? idKey(me) : undefined;
  };

  /** Queue a question. Dedupes on circle + member. */
  const enqueueQuestion = (q: MembershipQuestion) => {
    setQuestions((prev) =>
      prev.some((p) => p.circleId === q.circleId && p.userId === q.userId) ? prev : [...prev, q],
    );
  };

  const dropQuestion = (circleId: string, userId: string) => {
    setQuestions((prev) => prev.filter((q) => !(q.circleId === circleId && q.userId === userId)));
  };

  /** The member list for a circle, as of its last complete roster; undefined before one. */
  const membershipView = (circleId: string): CircleMembershipView | undefined => membershipViews()[circleId];

  /**
   * Fetch all circles the user belongs to
   */
  const fetchCircles = async (): Promise<Circle[]> => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await apiGet<PaginatedResponse<CircleApiResponse>>(`/api/v1/circles${sealAloneQuery()}`);

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      const currentUserId = getCurrentUserId();
      // Only rows that name a circle, by its canonical id: the nil id is the
      // personal key's slot, never a circle to store a wrap in, note a
      // version for, or re-key.
      const items = circleRowsFromServer(response.data.items || [], 'the circle list');

      // Make any recovered pre-reset identity available before unwrapping. After
      // an email password reset every existing wrap was made for the old public
      // key, so without this the circles below import nothing and go silent with
      // all their data intact and unreadable.
      await ensurePreviousIdentities(import.meta.env.VITE_API_URL || '/api/v1').catch(() => {});

      // Import circle keys from the response before decrypting names. The backend JOINs
      // circle_members to include each user's encrypted circle key. A seal signature's ML-DSA
      // half is checked by code loaded on demand: load it first.
      if (items.some((c) => c.pq_wrap_signature_mldsa)) await ensureMlDsa();
      for (const c of items) {
        if (typeof c.key_version === 'number') noteCircleKeyVersion(c.id, c.key_version);
        if (!hasCircleKeyInUse(c.id) && ((c.encrypted_circle_key && c.circle_key_nonce && c.ephemeral_public_key) || (!c.encrypted_circle_key && c.pq_wrap && c.pq_wrap_signature))) {
          try {
            // A row whose copy is a seal alone (asked for with seal_alone=1) has no classical wrap.
            storeCircleKey(c.id, c.encrypted_circle_key && c.circle_key_nonce ? { nonce: c.circle_key_nonce, ciphertext: c.encrypted_circle_key } : null,
              c.ephemeral_public_key ?? null, {
              senderUserId: c.sender_user_id,
              recipientUserId: currentUserId,
              wrapSignatureHex: c.wrap_signature,
              // Our wrap's version: `key_version` is where the circle has
              // moved to, and differs for a member a rotation left pending.
              keyVersion: c.member_key_version ?? c.key_version,
              pqWrapHex: c.pq_wrap,
              pqWrapSignatureHex: c.pq_wrap_signature,
              pqWrapSignatureMldsaHex: c.pq_wrap_signature_mldsa,
            });
          } catch (err) {
            console.warn(`[CirclesStore] Failed to import key for circle ${c.id}:`, errorLine(err));
          }
        }
      }
      // A key import is followed by the records read. Here only when a listed
      // circle still waits for this load's import (a new one): a circle the
      // records have decided about keeps its decision.
      if (anyUndecided(items.map((c) => c.id))) {
        await importRefreshRecords().catch((e) => console.error('[CirclesStore] the records import failed:', errorLine(e)));
      }

      const circleList: Circle[] = items.map((c) => {
        let name = 'Circle';

        // A name Pingolin hid shows as the neutral word, and is not opened (shownCircleName).
        if (c.name_withheld) {
          name = shownCircleName(c);
        } else if (c.encrypted_name && hasCircleKey(c.id)) {
          try {
            name = decryptDataV2(c.id, {
              nonce: c.encrypted_name.nonce,
              ciphertext: c.encrypted_name.ciphertext,
            }, 'name');
          } catch (err) {
            console.error(`Failed to decrypt name for circle ${c.id}:`, errorLine(err));
          }
        }

        return {
          id: c.id,
          name,
          memberCount: c.member_count || 0,
          isOwner: sameId(c.owner_id, currentUserId),
          keyRotationNeeded: c.key_rotation_needed || false,
          keyVersion: c.key_version || 1,
          // Owners always can rotate; admins/members are answered by the per-member
          // can_rotate_keys flag fetched via fetchMembers (defaults conservatively).
          canRotateKeys: sameId(c.owner_id, currentUserId),
          keyRotationCause: c.key_rotation_cause,
          nameWithheld: c.name_withheld === true,
        };
      });

      setCircles(circleList);

      // Auto-select first circle if none selected
      if (circleList.length > 0 && !selectedCircleId()) {
        setSelectedCircleId(circleList[0].id);
      }

      // Auto-rotate keys for owned circles that need rotation.
      // This happens when a new member joined via link invite and needs the real circle key.
      const ownedNeedingRotation = circleList.filter(c => c.isOwner && c.keyRotationNeeded && hasCircleKeyInUse(c.id));
      for (const circle of ownedNeedingRotation) {
        try {
          await rotateCircleKeys(circle.id, { cause: circle.keyRotationCause });
          console.log(`[CirclesStore] Auto-rotated keys for circle ${circle.id}`);
        } catch (err) {
          console.warn(`[CirclesStore] Auto-rotation failed for circle ${circle.id}:`, errorLine(err));
        }
      }
      // Re-fetch circles after rotation so names are up-to-date
      if (ownedNeedingRotation.length > 0) {
        try {
          // Quick re-fetch without recursing auto-rotation
          const refreshResponse = await apiGet<PaginatedResponse<CircleApiResponse>>(`/api/v1/circles${sealAloneQuery()}`);
          if (isApiSuccess(refreshResponse)) {
            const currentUserId = getCurrentUserId();
            const refreshedItems = circleRowsFromServer(refreshResponse.data.items || [], 'the circle list');
            // Import keys from refresh response too
            if (refreshedItems.some((c) => c.pq_wrap_signature_mldsa)) await ensureMlDsa();
            for (const c of refreshedItems) {
              if (!hasCircleKeyInUse(c.id) && ((c.encrypted_circle_key && c.circle_key_nonce && c.ephemeral_public_key) || (!c.encrypted_circle_key && c.pq_wrap && c.pq_wrap_signature))) {
                try {
                  // A row whose copy is a seal alone (asked for with seal_alone=1) has no classical
                  // wrap.
                  storeCircleKey(c.id, c.encrypted_circle_key && c.circle_key_nonce ? { nonce: c.circle_key_nonce, ciphertext: c.encrypted_circle_key } : null,
                    c.ephemeral_public_key ?? null, {
                    senderUserId: c.sender_user_id,
                    recipientUserId: currentUserId,
                    wrapSignatureHex: c.wrap_signature,
                    keyVersion: c.member_key_version ?? c.key_version,
                    pqWrapHex: c.pq_wrap,
                    pqWrapSignatureHex: c.pq_wrap_signature,
                    pqWrapSignatureMldsaHex: c.pq_wrap_signature_mldsa,
                  });
                } catch { /* non-critical */ }
              }
            }
            const refreshedList: Circle[] = refreshedItems.map((c) => {
              let name = 'Circle';
              if (c.name_withheld) {
                name = shownCircleName(c);
              } else if (c.encrypted_name && hasCircleKey(c.id)) {
                try {
                  name = decryptDataV2(c.id, { nonce: c.encrypted_name.nonce, ciphertext: c.encrypted_name.ciphertext }, 'name');
                } catch { /* use default */ }
              }
              return {
                id: c.id,
                name,
                memberCount: c.member_count || 0,
                isOwner: sameId(c.owner_id, currentUserId),
                keyRotationNeeded: c.key_rotation_needed || false,
                keyVersion: c.key_version || 1,
                canRotateKeys: sameId(c.owner_id, currentUserId),
                keyRotationCause: c.key_rotation_cause,
                nameWithheld: c.name_withheld === true,
              };
            });
            setCircles(refreshedList);
          }
        } catch { /* non-critical */ }
      }

      return circleList;
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      console.error('[CirclesStore] fetchCircles error:', errorLine(err));
      return [];
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Sign the creator's own wrap and store the signature.
   *
   * The signature binds the circle id, which the server assigns in the create
   * request, so it cannot travel with it. Until it is stored, the owner's other
   * devices take the creation wrap on trust at first contact; afterwards a
   * substitute fails. Best-effort: a failure here loses nothing, and the next
   * key import signs it on a later load.
   */
  const signCreationWrap = async (
    circleId: string,
    creation: { encryptedCircleKey: { nonce: string; ciphertext: string }; ephemeralPublicKey: string },
  ): Promise<void> => {
    const me = getCurrentUserId();
    if (!me) return;
    try {
      const signature = signOwnWrap(circleId, me, 1, creation.encryptedCircleKey, creation.ephemeralPublicKey);
      if (!signature) return;
      const res = await apiPut(`/api/v1/circles/${circleId}/wrap-signature`, {
        key_version: 1,
        encrypted_circle_key: creation.encryptedCircleKey,
        ephemeral_public_key: creation.ephemeralPublicKey,
        wrap_signature: signature,
      });
      if (!isApiSuccess(res)) {
        console.info(`[CirclesStore] creation-wrap signature not stored for ${circleId}: ${res.error}`);
      }
    } catch (e) {
      console.info(`[CirclesStore] could not sign the creation wrap for ${circleId}:`, errorLine(e));
    }
  };

  /**
   * Everything this browser does once the server has given a new circle its id:
   * record it as created here (seeded with its creator only, so every later
   * member needs this user's invite or "Give access" before they are handed the
   * key), and sign the creation wrap.
   */
  const adoptCreatedCircle = async (
    circleId: string,
    creation: { encryptedCircleKey: { nonce: string; ciphertext: string }; ephemeralPublicKey: string },
  ): Promise<void> => {
    recordCircleCreated(getCurrentUserId(), circleId);
    await signCreationWrap(circleId, creation);
  };

  /**
   * Create a new circle
   */
  /**
   * Create a circle. Creating one is agreeing to the location notice: the caller
   * has shown it and the creator agreed; the grant (`noticeVersion`, the version
   * that was on screen) travels with the create and the server records it with
   * the circle in one transaction.
   */
  const createCircle = async (
    name: string,
    noticeVersion: string,
  ): Promise<{ success: boolean; circleId?: string; error?: string; errorKey?: 'needsUnlock' }> => {
    // The record this builds is signed as a pair: the ML-DSA code first.
    await loadMlDsa();
    setIsLoading(true);
    setError(null);
    setLimitError(null);

    try {
      // Initialize crypto if needed
      await initCrypto();

      // Wait for auth store to finish key restoration (up to 15s)
      if (!authStore.keysLoaded()) {
        for (let i = 0; i < 150; i++) {
          await new Promise(r => setTimeout(r, 100));
          if (authStore.keysLoaded()) break;
        }
      }
      // No keys in this tab: run the silent handoff again rather than ask the
      // person to sign out and back in. Only when that fails too is the
      // "Unlock" notice up, and the caller says where to look.
      if (!hasUserKeys() && !(await authStore.retryKeyHandoff({ remind: true }))) {
        return {
          success: false,
          errorKey: 'needsUnlock',
          error: "The circle can't be created until your data is unlocked.",
        };
      }

      // While the kept records can't be read no new circle would be installed
      // here, so none is made on the server, with or without a genesis.
      if (!newCircleInstallable()) {
        console.warn('[CirclesStore] the kept record state can\'t be read: no circle created');
        throw new Error('The circle could not be created.');
      }

      // A new circle comes with its genesis, under an id the server reserved,
      // from a browser that can sign it (the account's real signing key);
      // otherwise without one, and an owner's or admin's browser writes its
      // first record later.
      const records = refreshRecords();
      const me = getCurrentUserId();
      const withGenesis = !!records && !!me && hasAuthoritativeSigningKey();
      // The circles this browser knows before it asks for a new one: listed,
      // or with a trust record here. A create answered with one of them would
      // install a new key over it and mark it made here, which widens who is
      // handed its key. Read now, not at the answer: the circle poll may list
      // the new circle while the create is on its way.
      const knownBefore = new Set([...circles().map((c) => c.id), ...circlesWithTrust(me)]);
      let created: { circleId: string; creationData: CircleCreationData; genesis: BuiltRecord | null } | null = null;
      for (let attempt = 0; !created; attempt++) {
        // Prepare circle creation: generates circle key and encrypts it
        const creationData = prepareCircleCreation();
        let reservedId: string | null = null;
        let genesis: BuiltRecord | null = null;
        if (withGenesis) {
          const reserved = await apiPost<{ circle_id: string }>('/api/v1/circles/reserve-id', {});
          if (!isApiSuccess(reserved) || !reserved.data?.circle_id) {
            deleteCircleKey(creationData.tempCircleId);
            console.warn(`[CirclesStore] no circle id reserved (${isApiSuccess(reserved) ? 'no id in the answer' : `${reserved.status ?? 'no answer'} ${reserved.errorCode ?? ''}`}): nothing created`);
            throw new Error('The circle could not be created.');
          }
          reservedId = circleIdFromServer(reserved.data.circle_id);
          // An id this browser already knows is never a new circle's (the SDK
          // refuses it too), and nothing is created under it; nor under one
          // that names no circle; nor once another account signed in here.
          let refused = 'this browser already knows the reserved circle id';
          if (refreshRecords() !== records) {
            refused = 'another account signed in meanwhile';
          } else if (reservedId === null) {
            refused = 'the reserved id names no circle';
          } else if (!knownBefore.has(reservedId) && !circleIdKnownHere(reservedId)) {
            try {
              genesis = records!.prepareGenesis({ circleId: reservedId, sender: me!, material: recordMaterial(creationData.tempCircleId), now: Math.floor(Date.now() / 1000) });
            } catch (err) {
              refused = err instanceof Error ? err.message : String(err);
            }
          }
          if (!genesis) {
            deleteCircleKey(creationData.tempCircleId);
            // Why stays in the log; the screen says only that nothing was created.
            console.warn(`[CirclesStore] no genesis for the reserved circle id: ${refused}`);
            throw new Error('The circle could not be created.');
          }
        }

        // Encrypt the circle name with the new circle key (using temp ID)
        const encryptedName = encryptDataV2(creationData.tempCircleId, name, 'name');

        // The creator's seal goes with its ML-DSA half.
        if (reservedId && me && pqSealWritersEnabled()) await loadMlDsa();
        // Post-quantum: the creator's own copy sealed to its X-Wing key. The seal binds the
        // circle's id, so only with a reserved one; else the first rotation adds it.
        const ownSeal = reservedId && me && pqSealWritersEnabled()
          ? sealWireFields(sealCircleKeyForMember({
            heldUnder: creationData.tempCircleId, circleId: reservedId, senderUserId: me, recipientUserId: me,
            keyVersion: 1, domain: DOMAIN_CIRCLE_MEMBER_WRAP, self: true,
          }))
          : {};
        // Post-quantum only: the copy of an account held to pairs, for itself, is that seal
        // alone, signed by both halves; without it no circle is made.
        const creatorHeld = !!me && ownHeldToPairs(me);
        const ownCopy = ruledCopyFields(
          {
            encrypted_circle_key: {
              nonce: creationData.encryptedCircleKey.nonce,
              ciphertext: creationData.encryptedCircleKey.ciphertext,
            },
            ephemeral_public_key: creationData.ephemeralPublicKey,
          },
          ownSeal,
          { alone: false, recipientHeld: creatorHeld, senderHeld: creatorHeld },
        );
        if (!ownCopy) {
          deleteCircleKey(creationData.tempCircleId);
          console.warn('[CirclesStore] no circle created: only a seal may go for this account and none could be made');
          throw new Error('The circle could not be created.');
        }
        const response = await apiPost<{ id: string }>('/api/v1/circles', {
          encrypted_name: {
            nonce: encryptedName.nonce,
            ciphertext: encryptedName.ciphertext,
          },
          ...ownCopy,
          location_consent: { client_notice_version: noticeVersion, surface: 'web' },
          ...(genesis ? {
            circle_id: reservedId,
            genesis: {
              record: hex(wireBytes(genesis.wire)), signature: hex(genesis.signature),
              ...(genesis.signatureMldsa ? { signature_mldsa: hex(genesis.signatureMldsa) } : {}),
            },
          } : {}),
        });

        if (!isApiSuccess(response) || !response.data?.id) {
          deleteCircleKey(creationData.tempCircleId);
          // The reservation ran out (or was used): one more, once.
          if (genesis && !isApiSuccess(response) && response.errorCode === 'circle_id_not_reserved' && attempt === 0) continue;
          if (!isApiSuccess(response)) setLimitError(limitFromResponse(response));
          // A child's account a parent hasn't approved: /auth/me again, and its screen takes over.
          if (!isApiSuccess(response) && response.errorCode === 'parent_approval_needed') void authStore.recheckMinor();
          // The server's own words stay in the log.
          console.warn(`[CirclesStore] no circle created (${isApiSuccess(response) ? 'no id in the answer' : `${response.status ?? 'no answer'} ${response.errorCode ?? ''}: ${response.error}`})`);
          if (genesis && !isApiSuccess(response) && response.errorCode === 'key_refresh_record_invalid') {
            await answerRefusedRecord().catch((e) => console.error('[CirclesStore] reading this account\'s signing key again failed:', errorLine(e)));
          }
          throw new Error('The circle could not be created.');
        }
        // A new circle, by its canonical id: with a genesis the reserved one or
        // nothing of ours; never the personal key's slot, and never a circle
        // this browser knew before it asked.
        const answered = circleIdFromServer(response.data.id);
        if (answered === null || knownBefore.has(answered) || (genesis && answered !== reservedId)) {
          deleteCircleKey(creationData.tempCircleId);
          console.warn(`[CirclesStore] the server answered ${response.data.id} for a new circle${genesis ? `, not the reserved ${reservedId}` : ''}: nothing installed`);
          throw new Error('The circle could not be created.');
        }
        created = { circleId: answered, creationData, genesis };
      }
      const { circleId, creationData, genesis } = created;
      // Another account signed in while the create was on its way: nothing of
      // this one's is installed or noted here.
      if (refreshRecords() !== records) {
        deleteCircleKey(creationData.tempCircleId);
        console.warn(`[CirclesStore] another account signed in while circle ${circleId} was created: nothing installed`);
        throw new Error('The circle could not be created.');
      }

      // Remap temp circle ID to real circle ID. An id this browser already knows
      // (a key held, records, a latch) is never a new circle: nothing installed
      // over it, since the server chose the id.
      if (!finalizeNewCircle(creationData.tempCircleId, circleId)) {
        console.warn(`[CirclesStore] the server answered a circle id this browser already knows (${circleId}) for a new circle: nothing installed`);
        throw new Error('The circle could not be created.');
      }
      const newHere = !circles().some((c) => c.id === circleId);
      if (genesis) {
        // Its genesis is this browser's first record: the chain starts there,
        // and the key seals at once (a failure here leaves it to the next import).
        if (!records!.takeGenesis(circleId, genesis)) console.warn(`[CirclesStore] circle ${circleId}: its genesis wasn't taken here; the next records import brings it`);
        refreshKeyViews([circleId]);
      } else if (newHere) {
        // Created without a genesis: no records, so its key seals at once. Only for an id
        // this browser knew nothing of: the server chose it, and a circle with records is
        // never made record-less here on its word.
        noteCircleCreatedWithoutRecords(circleId);
      }

      // Seed its delivery approvals with us, and sign our creation wrap now that
      // the circle id exists.
      await adoptCreatedCircle(circleId, creationData);

      // E2EE: Encrypt and upload display name for this circle
      await uploadEncryptedDisplayName(circleId);

      // Refresh circles list
      await fetchCircles();

      return { success: true, circleId };
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      return { success: false, error: message };
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Whether this member said yes to sharing with this circle: a live
   * `presented` grant. The privacy dialog shows its "Location sharing"
   * section only then, like both apps. A membership from before the notice
   * (`implied`, none, or a withdrawal that stayed) is left alone, so there is
   * nothing to show it and nothing to ask. A failed read counts as no.
   */
  const sharesLocationWith = async (circleId: string): Promise<boolean> => {
    const res = await apiGet<{ status: string; mode?: string }>(
      `/api/v1/consent/location/circles/${circleId}`,
    );
    return isApiSuccess(res) && res.data.status === 'granted' && res.data.mode === 'presented';
  };

  /**
   * Leave a circle
   */
  const leaveCircle = async (circleId: string): Promise<{ success: boolean; error?: string }> => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await apiPost(`/api/v1/circles/${circleId}/leave`);

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      // Securely erase the circle key from memory
      deleteCircleKey(circleId);
      // …and what this browser trusted about the circle: its pins, key memory
      // and delivery approvals. Kept, they refuse the key of a later re-invite
      // into the same circle.
      forgetCircle(circleId);
      forgetDeliveryApprovals(getCurrentUserId(), circleId);
      // …and what this browser kept to do there: gone, with no line shown.
      void pendingChangesStore.forgetCircle(circleId);

      // Clear selection if leaving selected circle
      if (selectedCircleId() === circleId) {
        setSelectedCircleId(null);
      }

      // Refresh circles list
      await fetchCircles();

      return { success: true };
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      return { success: false, error: message };
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Look up a recipient's public identity by email for invite-time
   * pre-encryption.
   *
   * GET /api/v1/users/public-key?email=<email> returns the recipient's
   * `sharing_public_key` plus their pseudonymous `user_id` and (when auth has
   * one) `signing_public_key`. The `user_id` is what lets `createInvite` key
   * the TOFU pin `(circleId, user_id)` so a server that substitutes the sharing
   * key on a re-invite of an already-pinned member is caught (see the pin gate
   * in `createInvite`).
   *
   * Returns `null` when the user isn't found / the endpoint errors; the invite
   * then rides the lazy post-join key exchange. A user without a published
   * sharing key still comes back with their `user_id`: that is who the inviter
   * chose, which `createInvite` records as approved even though there is
   * nothing to pre-encrypt to yet. `userId`/`signingPublicKey` are null only
   * if the (untrusted) server omitted them.
   */
  const lookupRecipientPublicKey = async (email: string): Promise<RecipientKeyLookup | null> => {
    const looked = await lookupRecipient(email);
    return looked.answered ? looked.recipient : null;
  };

  /**
   * The same lookup, telling "no account" (the server answered, 200 with
   * nulls) from no answer at all, and that from a refusal:
   *  - no answer (`unavailable`): offline, a timeout (a 408 included), a 5xx,
   *    the server's 503 `lookup_unavailable` (it couldn't ask the account
   *    service), and a 429 (the server or a proxy asking to try later). Never
   *    "no account": an invitation waits for the check instead;
   *    - any other 4xx: a refusal, never "couldn't check".
   */
  const lookupRecipient = async (email: string): Promise<
    { answered: false; unavailable: boolean } | { answered: true; recipient: RecipientKeyLookup | null }
  > => {
    try {
      const response = await apiGet<{
        sharing_public_key?: string | null;
        user_id?: string;
        signing_public_key?: string;
        kem_public_key?: string | null;
        kem_key_signature?: string | null;
        pq_reads?: number | null;
        /** The account has made its post-quantum-only statement for Track (true or absent). */
        pq_only?: boolean;
        /** A classical copy for them would be refused from this account (true or absent). */
        no_classical_copy?: boolean;
      }>(
        `/api/v1/users/public-key?email=${encodeURIComponent(email)}`
      );
      if (!isApiSuccess(response)) {
        const status = response.status;
        return {
          answered: false,
          unavailable: status === undefined || status === 0 || status === 408 || status === 429 || status >= 500,
        };
      }
      if (response.data?.sharing_public_key || response.data?.user_id) {
        // The id in its canonical spelling, the one pins are kept by, so another
        // spelling can't miss a pin. One that isn't a UUID is no answer: the
        // invitation waits for a check, never "no account".
        const served = response.data.user_id;
        const userId = served === undefined || served === null ? null : canonicalIdOrNull(served);
        if (served !== undefined && served !== null && userId === null) return { answered: false, unavailable: true };
        return {
          answered: true,
          recipient: {
            sharingPublicKey: response.data.sharing_public_key || null,
            userId,
            signingPublicKey: response.data.signing_public_key ?? null,
            kemPublicKey: response.data.kem_public_key ?? null,
            kemKeySignature: response.data.kem_key_signature ?? null,
            pqReads: response.data.pq_reads ?? null,
            pqOnly: response.data.pq_only === true,
            noClassicalCopy: response.data.no_classical_copy === true,
          },
        };
      }
      return { answered: true, recipient: null };
    } catch {
      return { answered: false, unavailable: true };
    }
  };

  /**
   * Their number (the safety number) for a member or invitee, with these keys.
   * Empty when it cannot be computed.
   */
  const numberFor = (userId: string, keys: MemberKeys): string => {
    const me = getCurrentUserId();
    if (!me) return '';
    try {
      return computeSafetyNumber(me, userId, keys.sharingKeyHex, keys.signingKeyHex);
    } catch {
      return '';
    }
  };

  const isKeyHex = (v: string | null | undefined): v is string => !!v && /^[0-9a-fA-F]{64}$/.test(v);

  /**
   * Invite someone to a circle.
   *
   * The invitation is signed with this account's signing key, so every member's
   * app can check that someone with the authority invited this person and let
   * them in without asking anybody:
   *   - kind 1 when the address belongs to an account with published keys:
   *     the statement names that account and exactly the keys looked up, and
   *     the invitation carries the circle's current key, wrapped to them and
   *     signed, so the circle opens as soon as they accept;
   *   - kind 2 otherwise: the statement names the address.
   *
   * Nothing is signed while this browser is behind the circle: the statement
   * says which version of the circle it was made at, and a stale one would be
   * refused. The invite dialog shows "Waiting to sync" instead.
   *
   * If the looked-up keys differ from what this browser pinned for that account
   * (a password reset, or a server swapping them), nothing is sent: the inviter
   * is shown their number first (`needsConfirmation`), and `confirmInvitee`
   * records the answer for this browser.
   *
   * `circleName` is the decrypted name the caller holds. It travels in the
   * clear, so it goes only to an address the lookup answered has no account:
   * the server puts it in that person's invitation e-mail, which is all they
   * can read before they sign up. Someone with an account gets no name, not
   * even one without keys (invited by address, kind 2, but still an account),
   * nor does anyone when the lookup didn't answer. Their app shows who
   * invited them ("… invited you to join a circle") until they join.
   */
  const createInvite = async (
    circleId: string,
    email: string,
    circleName?: string,
    /**
     * When the runner sends an invitation kept while this browser was behind:
     * its `run`, the version the person decided at, and the keys the person
     * already said "It's them" to: the invitation is signed for exactly
     * those, or not at all.
     */
    opts?: {
      run?: RunContext;
      decidedAt?: number;
      confirmed?: { userId: string; sharingKeyHex: string; signingKeyHex: string };
      /** The person shows the newcomer the circle's past too (`share_past`); kept with a kept invitation. */
      sharePast?: boolean;
    },
  ): Promise<{
    success: boolean;
    error?: string;
    warning?: string;
    waitingToSync?: boolean;
    needsPassword?: boolean;
    needsConfirmation?: InviteeConfirmation;
    /** Kept, to go out as soon as this browser catches up. */
    kept?: boolean;
    /** Not kept: 20 changes already wait for this circle. */
    tooMany?: boolean;
    /** "It's them" was about an account the address no longer gives: nothing sent. */
    detailsChanged?: boolean;
    /** The account behind the address couldn't be checked now: nothing sent. */
    couldNotCheck?: boolean;
    /** Kept because the address couldn't be checked: it waits for the check. */
    waitsForCheck?: boolean;
    /** The invite route's code when it refused: the dialog words it, never the server's text (`inviteRefusalText`). */
    errorCode?: string;
    /**
     * How far the invitation got (the server's `delivery`): "notified" (an
     * account: pushed and listed, e-mailed only if they asked) or
     * "emailed_no_account". The dialog says which (`inviteSentText`).
     */
    delivery?: string;
  }> => {
    const run = opts?.run;
    // Taken now, before anything is awaited; a run without one: 0.
    const decidedAt = run ? opts?.decidedAt ?? 0 : decidedAtNow(circleId);
    setIsLoading(true);
    // A run's (the runner's) never touches this store's error: no one tapped
    // anything, and a dialog open meanwhile would show it.
    if (!run) setError(null);
    let refusedCode: string | undefined;

    try {
      const me = getCurrentUserId();
      if (!me) throw new Error('Not signed in');
      // An invitation is this browser's choice, kept with it: not while it
      // can't be kept; a kept one waits (its re-check).
      if (!run && trustStrict(me, circleId)) return { success: false, error: syncErrorText() };
      // The caller's name, else one this page could read: never the list's
      // placeholder, which would reach a no-account invitee's e-mail as the
      // circle's name ("…to Locked circle") and a waiting change's line.
      const name = circleName || questionCircleName(circleId) || undefined;
      const version = await currentOrBehind(circleId, run);
      if (version === null) {
        if (run) {
          run.result = { status: 'behind' };
          return { success: false, waitingToSync: true, error: WAITING_TO_SYNC };
        }
        // Behind this circle only: kept, and signed and sent as soon as this
        // browser catches up, at the version current then.
        const kept = await keepInstead({
          circleId,
          kind: 'invite',
          inputs: {
            email,
            decidedAtVersion: decidedAt,
            ...(opts?.sharePast ? { sharePast: true } : {}),
            labels: { email, circle: circleLabel(circleId, name) },
          },
        });
        if (kept && 'kept' in kept) return { success: false, kept: true };
        if (kept) return { success: false, tooMany: true, error: tooManyText(circleId) };
        return { success: false, waitingToSync: true, error: WAITING_TO_SYNC };
      }
      if (!hasAuthoritativeSigningKey() && !(await authStore.upgradeSigningKey())) {
        if (run) run.result = { status: 'needsPerson', needs: 'password' };
        return { success: false, needsPassword: true, error: ROTATION_NEEDS_REAL_SIGNING_KEY };
      }
      // The statement's signature goes as a pair: the ML-DSA code is loaded before the
      // section below that awaits nothing up to the signature.
      await loadMlDsa();

      const body: Record<string, unknown> = { email };
      // Off unless asked: a newcomer sees what the circle shares from when they join.
      if (opts?.sharePast) body.share_past = true;
      const confirmed = opts?.confirmed;
      const looked = await lookupRecipient(email);
      // The name in the clear only for an address with no account, as the
      // server answered it: keyed on "no account", never on the kind of
      // statement.
      if (looked.answered && looked.recipient === null && name) body.circle_name = name;
      if (!looked.answered && run) {
        // A kept invitation never becomes one by address because the lookup
        // didn't answer: it waits (backoff, up to its age limit).
        run.result = { status: 'transient', sent: false };
        return { success: false };
      }
      if (!looked.answered && looked.unavailable) {
        // The address couldn't be checked: the invitation waits for the check,
        // as a change kept here, never as an error and never by address.
        // Nothing is pinned, approved or signed now: an "It's them" travels in
        // the change and is taken at the run. The version held now is kept
        // with it.
        const kept = await keepInstead({
          circleId,
          kind: 'invite',
          inputs: {
            email,
            waitsFor: 'check',
            decidedAtVersion: decidedAt,
            ...(confirmed ? { confirmed } : {}),
            ...(opts?.sharePast ? { sharePast: true } : {}),
            labels: { email, circle: circleLabel(circleId, name) },
          },
        });
        if (kept && 'kept' in kept) return { success: false, kept: true, waitsForCheck: true };
        if (kept) return { success: false, tooMany: true, error: tooManyText(circleId) };
        return { success: false, couldNotCheck: true };
      }
      if (!looked.answered && confirmed) return { success: false, couldNotCheck: true };
      const recipient = looked.answered ? looked.recipient : null;
      // "It's them" was about exactly one account with exactly these keys: an
      // invitation goes to them or to nobody: never to another account (a
      // first contact), never by address.
      const detailsChanged = () => {
        if (run) run.result = { status: 'permanent', code: KEEPS_CHANGING };
        return { success: false, detailsChanged: !run };
      };
      let signed: SignedStatement;
      let invitee: { userId: string; keys: MemberKeys } | null = null;

      if (recipient?.userId && isKeyHex(recipient.sharingPublicKey) && isKeyHex(recipient.signingPublicKey)) {
        const keys = {
          sharingKeyHex: recipient.sharingPublicKey.toLowerCase(),
          signingKeyHex: recipient.signingPublicKey.toLowerCase(),
        };
        if (confirmed) {
          // Exactly those keys, or the details changed again: a kept change is
          // dropped (it asks once), the dialog says so.
          if (!sameId(confirmed.userId, recipient.userId) || !keysEqual(confirmed, keys)) {
            return detailsChanged();
          }
          confirmInvitee(circleId, { userId: recipient.userId, email, ...keys, number: '' });
        }
        const pinned = getPinnedKeysOrIdentity(circleId, recipient.userId);
        if (pinned && !keysEqual({ sharingKeyHex: pinned.sharingPubkeyHex, signingKeyHex: pinned.signingPubkeyHex }, keys)) {
          if (run) {
            // The live path's own "Is this really {email}?", asked once for this change.
            run.result = { status: 'needsPerson', needs: 'question', seen: { question: { userId: idKey(recipient.userId), ...keys } } };
            return { success: false };
          }
          return {
            success: false,
            needsConfirmation: { userId: recipient.userId, email, ...keys, number: numberFor(recipient.userId, keys) },
          };
        }
        // An invitation would let its invitee have the key: not someone the
        // chain removed after the person decided. Nothing is awaited from
        // here to the signature.
        const removed = removedAfter(circleId, recipient.userId, decidedAt);
        if (removed === 'unknown') {
          if (run) run.result = { status: 'transient', sent: false };
          return { success: false, waitingToSync: true, error: WAITING_TO_SYNC };
        }
        if (removed) {
          if (run) run.result = { status: 'permanent', code: MEMBER_LEFT };
          return {
            success: false,
            error: renderLine(appWords, lines.memberLeft({ kind: 'invite', inputs: { labels: { email, circle: circleLabel(circleId, name) } } })),
          };
        }
        signed = signInvitationToAccount({
          circleId,
          signerUserId: me,
          atVersion: version,
          subjectUserId: recipient.userId,
          subjectSharingKeyHex: keys.sharingKeyHex,
          subjectSigningKeyHex: keys.signingKeyHex,
        });
        invitee = { userId: recipient.userId, keys };
        if (invitationCarriesKey(circleId, me, version)) {
          try {
            // Signed, binding sender, recipient, circle and the version of the key
            // it carries: this is the newcomer's first key, and it is taken only
            // from a member their app confirms.
            const wrapped = wrapCircleKeyForMember(circleId, keys.sharingKeyHex, {
              senderUserId: me,
              recipientUserId: recipient.userId,
              recipientSigningPubkeyHex: keys.signingKeyHex,
              keyVersion: version,
              domain: DOMAIN_CIRCLE_MEMBER_WRAP,
            });
            body.encrypted_circle_key = {
              nonce: wrapped.encryptedCircleKey.nonce,
              ciphertext: wrapped.encryptedCircleKey.ciphertext,
            };
            body.ephemeral_public_key = wrapped.ephemeralPublicKey;
            if (wrapped.wrapSignature) body.wrap_signature = wrapped.wrapSignature;
            await loadMlDsa();
            Object.assign(body, inviteeSealFields(circleId, me, recipient, keys, version));
            inviteCopyRuled(body, circleId, me, recipient);
          } catch (cryptoErr) {
            // Without the wrap any member hands the key over once they accept.
            console.warn('[CirclesStore] Failed to pre-encrypt circle key for invite:', errorLine(cryptoErr));
          }
        } else {
          console.info(`[CirclesStore] circle ${circleId}: the invitation goes without a key; the invitee waits`);
        }
      } else {
        if (confirmed) return detailsChanged();
        const normalized = normalizeInvitationEmail(email);
        if (!normalized) {
          if (run) run.result = { status: 'permanent', code: 'validation_invalid_email' };
          return { success: false, error: "This email address can't be used for an invitation." };
        }
        signed = signInvitationToEmail({ circleId, signerUserId: me, atVersion: version, email: normalized });
      }
      body.statement = signed.statementHex;
      body.statement_signature = signed.signatureHex;
      // The signature's ML-DSA half, when this tab made one.
      if (signed.signatureMldsaHex) body.statement_signature_mldsa = signed.signatureMldsaHex;
      if (run) {
        // This statement's id is kept before the request goes out; a resend
        // of this change is answered "already done".
        body.client_request_id = run.requestId;
        await run.beforeSend?.({
          id: signed.statement.statementId,
          subject: invitee?.userId ?? null,
          expiresAt: signed.statement.expiresAt * 1000,
        });
      }

      const response = await apiPost<{ invite_token: string; delivery?: string }>(
        `/api/v1/circles/${circleId}/invite/email`,
        body
      );

      if (!isApiSuccess(response) || !response.data?.invite_token) {
        if (run) run.result = isApiSuccess(response) ? { status: 'permanent' } : inviteRefusal(response);
        if (!isApiSuccess(response)) refusedCode = response.errorCode;
        throw new Error(isApiSuccess(response) ? 'Invalid response format' : response.error);
      }

      // This user chose them, through this invitation, until it expires: the
      // invitee record, never an approval, so no roster pass can tombstone
      // someone who is not a member yet. An account's keys are pinned here
      // now.
      updateCircleTrust(me, circleId, (t) => {
        recordInvitee(t, signed.statement.statementId, invitee?.userId ?? null, signed.statement.expiresAt * 1000);
        if (invitee) delete t.tombstones[idKey(invitee.userId)];
      });
      // This person changed their mind about someone they removed.
      if (invitee) {
        clearRemoval(me, circleId, invitee.userId, signed.statement.issuedAt, { statementId: signed.statement.statementId, expiresAt: signed.statement.expiresAt });
        clearPageRemoval(circleId, invitee.userId, signed.statement.issuedAt);
      }
      if (invitee) {
        try {
          const check = checkMemberKeys(circleId, invitee.userId, invitee.keys.sharingKeyHex, invitee.keys.signingKeyHex);
          if (check.state === 'NewPinning' || check.state === 'Matched') {
            pinMemberKeys(circleId, invitee.userId, invitee.keys.sharingKeyHex, invitee.keys.signingKeyHex);
          }
        } catch (e) {
          console.warn('[CirclesStore] could not pin the invitee:', errorLine(e));
        }
      }

      if (run) run.result = { status: 'done', heldId: signed.statement.statementId };
      return { success: true, delivery: typeof response.data.delivery === 'string' ? response.data.delivery : undefined };
    } catch (err) {
      if (run) run.result ??= { status: 'transient', sent: false };
      const message = formatApiError(err);
      if (!run) setError(message);
      return { success: false, error: message, errorCode: refusedCode };
    } finally {
      setIsLoading(false);
    }
  };

  /** When each circle's pending invitations were last looked at for a renewal. */
  const renewalPassAt = new Map<string, number>();
  const RENEWAL_PASS_MIN_GAP_MS = 60_000;

  /**
   * The one invitation renewal there is, for an invitee whose account changed
   * its keys after we invited them. It starts with a question. This pass only
   * asks; nothing is signed here, and nothing is renewed silently.
   *
   * It runs when the circle list says one of our invitations has a renewal
   * requested (`invites_need_renewal`: the invitee's accept was refused, or its
   * app reported it). For each such invitation it asks "Is this really
   * {email}?" only when all of these hold:
   *   - it is our invitation to an account (kind 1), its signed original
   *     verifying under our own signing key, for this circle, not expired;
   *     never an address invitation, never anyone else's, never what the
   *     server lists instead of the original;
   *   - we are still its owner or admin (`createdHere`, else the circle
   *     list's role), and hold the real signing key, so "It's them" can sign;
   *   - this browser sent it: its invitee record is here, pending,
   *     unexpired, for that account, and its id is not dead
   *     (withdrawn, refused or admitted);
   *   - it was never asked about before (once per statement id);
   *   - the directory, read here, gives the same account keys that differ from
   *     the ones the original names; the report alone is never enough.
   */
  /**
   * Is this account an owner or admin of the circle, as this browser knows it
   * (sdk `renewInvitation`'s facts): it created the circle here, or the circle
   * list says owner, or the member list's role says owner or admin. Not
   * `canRotateKeys`: that is a permission to refresh the key, not the role.
   */
  const mayRenewIn = (me: string, circle: Circle): boolean =>
    readCircleTrust(me, circle.id).createdHere === true || circle.isOwner || membershipView(circle.id)?.isOwnerOrAdmin === true;

  /**
   * The facts a renewal rests on, checked when asking and again when "It's
   * them" is answered (a withdrawal in between must stop it): our own kind-1
   * invitation for this circle, unexpired, its id not dead, and its invitee
   * record here (this browser sent it, and it is still pending, for that
   * account). The record, not a tombstone: a pending invitee was never a
   * member, and nothing tombstones them.
   */
  const renewalFactsHold = (me: string, circleId: string, original: ReturnType<typeof parseStatementHex>): boolean => {
    if (!original || original.kind !== INVITATION_TO_ACCOUNT || !original.subjectUserId) return false;
    if (!sameId(original.signerUserId, me) || !sameId(original.circleId, circleId)) return false;
    if (original.expiresAt * 1000 <= Date.now()) return false;
    const trust = readCircleTrust(me, circleId);
    const id = idKey(original.statementId);
    const rec = trust.invitees[id];
    return !trust.deadStatementIds.includes(id)
      && rec !== undefined
      && sameId(rec.userId, original.subjectUserId)
      && Date.now() < rec.expiresAt;
  };

  const askAboutRenewals = async (circleId: string): Promise<number> => {
    const last = renewalPassAt.get(circleId) ?? 0;
    if (Date.now() - last < RENEWAL_PASS_MIN_GAP_MS) return 0;
    renewalPassAt.set(circleId, Date.now());
    const me = myIdKey();
    if (!me || !hasAuthoritativeSigningKey()) return 0;
    const circle = circles().find((c) => c.id === circleId);
    if (!circle || !mayRenewIn(me, circle)) return 0;
    const listed = await apiGet<InviteApiResponse[]>(`/api/v1/circles/${circleId}/invites`);
    if (!isApiSuccess(listed)) return 0;
    settleAbsentInvitees(circleId, listed.data);
    // A statement's ML-DSA half is checked by code loaded on demand.
    if (listed.data.some((i) => i.statement_signature_mldsa)) await loadMlDsa();
    let asked = 0;
    for (const inv of listed.data) {
      if (!inv.renewal_requested || !inv.statement || !inv.statement_signature || !inv.target_email) continue;
      const original = parseStatementHex(inv.statement);
      if (!original || !original.subjectUserId || !renewalFactsHold(me, circleId, original)) continue;
      // Ours: signed by the key in use or, if made before a password reset, by
      // the identity restored with its signing key.
      const { statement, statement_signature: signature } = inv;
      const ours = [getSigningPublicKeyHex(), ...getPreviousSigningPublicKeysHex()];
      if (!ours.some((k) => verifyStatementHex(statement, signature, k, inv.statement_signature_mldsa))) continue;
      const statementId = idKey(original.statementId);
      const subject = idKey(original.subjectUserId);
      if (readCircleTrust(me, circleId).askedAt[`renew:${statementId}`] !== undefined) continue;
      const recipient = await lookupRecipientPublicKey(inv.target_email);
      if (!recipient?.userId || !sameId(recipient.userId, subject)) continue;
      if (!isKeyHex(recipient.sharingPublicKey) || !isKeyHex(recipient.signingPublicKey)) continue;
      const keys = {
        sharingKeyHex: recipient.sharingPublicKey.toLowerCase(),
        signingKeyHex: recipient.signingPublicKey.toLowerCase(),
      };
      if (keys.sharingKeyHex === original.subjectSharingKeyHex && keys.signingKeyHex === original.subjectSigningKeyHex) continue;
      enqueueQuestion({
        kind: 'renew',
        circleId,
        circleName: questionCircleName(circleId),
        userId: subject,
        name: inv.target_email,
        email: inv.target_email,
        sharingKeyHex: keys.sharingKeyHex,
        signingKeyHex: keys.signingKeyHex,
        number: numberFor(subject, keys),
        renewInviteId: inv.id,
        renewStatementHex: inv.statement,
        renewSignatureHex: inv.statement_signature,
      });
      updateCircleTrust(me, circleId, (t) => {
        t.askedAt[`renew:${statementId}`] = Date.now();
      });
      asked++;
    }
    return asked;
  };

  /**
   * "It's them" to a `renew` question: renew that invitation for exactly the
   * keys the question showed, if the directory still gives them; if it has
   * changed since, ask again instead. The id, issue time, expiry and account
   * are the original's (`signRenewal`); only the keys, the version and the
   * signer change. The current circle key goes with it, wrapped for the new
   * keys. The invitee's app accepts once it is renewed. Nothing here touches
   * a tombstone.
   */
  const renewInvitation = async (
    q: MembershipQuestion,
    /**
     * When the runner renews a "yes" kept while this browser was behind: its
     * `run`, the version the person decided at, and whether this change
     * already asked again. The original is the one fetched and verified at
     * run time.
     */
    opts?: { run?: RunContext; decidedAt?: number; asked?: boolean },
  ): Promise<{ ok: boolean; error?: string; waitingToSync?: boolean; needsPassword?: boolean; kept?: boolean; tooMany?: boolean; refused?: LiveRefusal }> => {
    const run = opts?.run;
    // Taken now, before anything is awaited; a run without one: 0.
    const decidedAt = run ? opts?.decidedAt ?? 0 : decidedAtNow(q.circleId);
    const me = myIdKey();
    if (!me || !q.renewInviteId || !q.renewStatementHex || !q.email) {
      if (run) run.result = { status: 'permanent', code: INVITATION_ENDED };
      return { ok: false };
    }
    const original = parseStatementHex(q.renewStatementHex);
    const circle = circles().find((c) => c.id === q.circleId);
    // The facts again, now: still ours to renew, not withdrawn, not expired,
    // its invitee not removed since the question.
    if (!original || !circle || !mayRenewIn(me, circle) || !renewalFactsHold(me, q.circleId, original)) {
      if (run) {
        run.result = { status: 'permanent', code: circle && original && !mayRenewIn(me, circle) ? NOT_OWNER_OR_ADMIN : INVITATION_ENDED };
        return { ok: false };
      }
      dropQuestion(q.circleId, q.userId);
      return { ok: true };
    }
    // A lookup with no answer is not "the account changed": nothing is signed,
    // and a kept renewal waits. Answered live, the "It's them" is kept for
    // exactly the keys shown and waits for the check; a 4xx is a refusal.
    const couldNotCheck = (): { ok: boolean } => {
      if (run) run.result = { status: 'transient', sent: false };
      return { ok: false };
    };
    const keepForCheck = async (): Promise<{ ok: boolean; kept?: boolean; tooMany?: boolean; error?: string }> => {
      const kept = await keepInstead({
        circleId: q.circleId,
        kind: 'renew',
        inputs: {
          inviteId: q.renewInviteId,
          statementId: idKey(original.statementId),
          userId: q.userId,
          email: q.email,
          waitsFor: 'check',
          decidedAtVersion: decidedAt,
          labels: { email: q.email, circle: circleLabel(q.circleId, q.circleName) },
        },
        seen: { sharingKeyHex: q.sharingKeyHex, signingKeyHex: q.signingKeyHex },
        expiresAt: original.expiresAt * 1000,
      });
      if (kept && 'kept' in kept) {
        dropQuestion(q.circleId, q.userId);
        return { ok: true, kept: true };
      }
      if (kept) return { ok: false, tooMany: true, error: tooManyText(q.circleId) };
      return { ok: false };
    };
    const looked = await lookupRecipient(q.email);
    if (!looked.answered) return run || !looked.unavailable ? couldNotCheck() : keepForCheck();
    let recipient = looked.recipient;
    let keys = {
      sharingKeyHex: (recipient?.sharingPublicKey ?? '').toLowerCase(),
      signingKeyHex: (recipient?.signingPublicKey ?? '').toLowerCase(),
    };
    /**
     * The directory moved on since the question: never sign what nobody was
     * asked about. Ask about what it says now, once more per invitation,
     * remembered here; a directory that keeps changing (which a hacked server
     * controls) gets no third question, and the invitation is left as it is.
     */
    const askAgainOnce = (): { ok: boolean } => {
      dropQuestion(q.circleId, q.userId);
      const again = `renew-again:${idKey(original.statementId)}`;
      const sameAccount = sameId(recipient?.userId, q.userId);
      if (readCircleTrust(me, q.circleId).askedAt[again] === undefined && sameAccount && isKeyHex(keys.sharingKeyHex) && isKeyHex(keys.signingKeyHex)) {
        updateCircleTrust(me, q.circleId, (t) => {
          t.askedAt[again] = Date.now();
        });
        enqueueQuestion({ ...q, ...keys, number: numberFor(q.userId, keys) });
      } else {
        console.info(`[CirclesStore] invitation ${q.renewInviteId}: the account changed again; not asked a third time`);
      }
      return { ok: true };
    };
    /** The runner's form of the same rule: this change asks once, then it is dropped. */
    const askAgainKept = (): { ok: boolean } => {
      const sameAccount = sameId(recipient?.userId, q.userId);
      if (opts?.asked || !sameAccount || !isKeyHex(keys.sharingKeyHex) || !isKeyHex(keys.signingKeyHex)) {
        run!.result = { status: 'permanent', code: KEEPS_CHANGING };
      } else {
        run!.result = { status: 'needsPerson', needs: 'question', seen: { question: { userId: q.userId, ...keys } } };
      }
      return { ok: false };
    };
    if (!sameId(recipient?.userId, q.userId) || keys.sharingKeyHex !== q.sharingKeyHex || keys.signingKeyHex !== q.signingKeyHex) {
      return run ? askAgainKept() : askAgainOnce();
    }
    const version = await currentOrBehind(q.circleId, run);
    if (version === null) {
      if (run) {
        run.result = { status: 'behind' };
        return { ok: false, waitingToSync: true, error: WAITING_TO_SYNC };
      }
      // Behind: the "It's them" is kept for exactly the keys shown, and the
      // renewal signed once this browser catches up, until the invitation's
      // own expiry.
      const kept = await keepInstead({
        circleId: q.circleId,
        kind: 'renew',
        inputs: {
          inviteId: q.renewInviteId,
          statementId: idKey(original.statementId),
          userId: q.userId,
          email: q.email,
          decidedAtVersion: decidedAt,
          labels: { email: q.email, circle: circleLabel(q.circleId, q.circleName) },
        },
        seen: { sharingKeyHex: keys.sharingKeyHex, signingKeyHex: keys.signingKeyHex },
        expiresAt: original.expiresAt * 1000,
      });
      if (kept && 'kept' in kept) {
        dropQuestion(q.circleId, q.userId);
        return { ok: true, kept: true };
      }
      if (kept) return { ok: false, tooMany: true, error: tooManyText(q.circleId) };
      return { ok: false, waitingToSync: true, error: WAITING_TO_SYNC };
    }
    if (!hasAuthoritativeSigningKey() && !(await authStore.upgradeSigningKey())) {
      if (run) run.result = { status: 'needsPerson', needs: 'password' };
      return { ok: false, needsPassword: true, error: ROTATION_NEEDS_REAL_SIGNING_KEY };
    }
    // The renewal's signature goes as a pair: the ML-DSA code first.
    await loadMlDsa();
    // Its invitee is not someone the chain removed after the person
    // decided. Nothing is awaited from here to the signature.
    const removed = removedAfter(q.circleId, q.userId, decidedAt);
    if (removed === 'unknown') {
      if (run) run.result = { status: 'transient', sent: false };
      return { ok: false, waitingToSync: true, error: WAITING_TO_SYNC };
    }
    if (removed) {
      if (run) {
        run.result = { status: 'permanent', code: MEMBER_LEFT };
        return { ok: false };
      }
      // Answered live: as the facts above, nothing is left to renew.
      dropQuestion(q.circleId, q.userId);
      return { ok: true };
    }
    let signed: SignedStatement;
    try {
      signed = signRenewal(original, keys, version, me);
    } catch (e) {
      if (run) run.result = { status: 'permanent' };
      return { ok: false, error: formatApiError(e) };
    }
    const body: Record<string, unknown> = {
      statement: signed.statementHex, statement_signature: signed.signatureHex,
      ...(signed.signatureMldsaHex ? { statement_signature_mldsa: signed.signatureMldsaHex } : {}),
    };
    if (invitationCarriesKey(q.circleId, me, version)) {
      try {
        const wrapped = wrapCircleKeyForMember(q.circleId, keys.sharingKeyHex, {
          senderUserId: me,
          recipientUserId: q.userId,
          recipientSigningPubkeyHex: keys.signingKeyHex,
          keyVersion: version,
          domain: DOMAIN_CIRCLE_MEMBER_WRAP,
        });
        body.encrypted_circle_key = { nonce: wrapped.encryptedCircleKey.nonce, ciphertext: wrapped.encryptedCircleKey.ciphertext };
        body.ephemeral_public_key = wrapped.ephemeralPublicKey;
        if (wrapped.wrapSignature) body.wrap_signature = wrapped.wrapSignature;
        await loadMlDsa();
        Object.assign(body, inviteeSealFields(q.circleId, me, recipient, keys, version));
        inviteCopyRuled(body, q.circleId, me, recipient);
      } catch (e) {
        // Without the wrap any member hands the key over once they accept.
        console.warn('[CirclesStore] could not wrap the circle key for a renewal:', errorLine(e));
      }
    } else {
      console.info(`[CirclesStore] circle ${q.circleId}: the renewal goes without a key; the invitee waits`);
    }
    if (run) {
      // Marked "may have gone out" before it does; a failed write sends nothing.
      try {
        await run.beforeRequest?.();
      } catch {
        run.result = { status: 'transient', sent: false };
        return { ok: false };
      }
    }
    // Retried by itself on a network or server failure: the person answered once.
    const res = await withRetries(() => apiPut(`/api/v1/circles/${q.circleId}/invites/${q.renewInviteId}/statement`, body));
    if (!isApiSuccess(res)) {
      if (res.errorCode === 'invite_lookup_changed') {
        // The keys moved between our read and the server's: the same rule,
        // one more question at most, about what the directory says now.
        const again = await lookupRecipient(q.email);
        if (!again.answered) return run || !again.unavailable ? couldNotCheck() : keepForCheck();
        recipient = again.recipient;
        keys = {
          sharingKeyHex: (recipient?.sharingPublicKey ?? '').toLowerCase(),
          signingKeyHex: (recipient?.signingPublicKey ?? '').toLowerCase(),
        };
        return run ? askAgainKept() : askAgainOnce();
      }
      if (res.errorCode === 'invite_changed' || res.errorCode === 'invite_not_found' || res.errorCode === 'invite_not_renewable') {
        // Accepted, withdrawn or renewed meanwhile, or no longer renewable:
        // nothing left to do here. For the runner, "not found" alone proves
        // nothing: the next re-check reads the whole invitation list.
        if (run) {
          run.result = res.errorCode === 'invite_not_found'
            ? { status: 'couldNotRun', httpStatus: res.status }
            : { status: 'permanent', code: res.errorCode === 'invite_not_renewable' ? NOT_OWNER_OR_ADMIN : INVITATION_ENDED };
          return { ok: false };
        }
        dropQuestion(q.circleId, q.userId);
        return { ok: true };
      }
      if (run) run.result = refusal(res);
      // Refused for good: the dialog's own line ("Renewing {email}'s invitation
      // wasn't done."), never the server's, which has key talk in it.
      return isTransientFailure(res) ? { ok: false } : { ok: false, refused: 'notDone' };
    }
    // "It's them": this browser now knows these keys as theirs, as when
    // inviting. The invitee record stands as it is, since a renewal keeps
    // the id and the expiry, and it chooses them when they appear with it.
    approveMemberKeyChange(q.circleId, q.userId, keys.sharingKeyHex, keys.signingKeyHex);
    clearVerified(getCurrentUserId(), q.circleId, q.userId);
    dropQuestion(q.circleId, q.userId);
    console.info(`[CirclesStore] circle ${q.circleId}: invitation ${q.renewInviteId} renewed for its invitee's new keys`);
    if (run) run.result = { status: 'done' };
    return { ok: true };
  };

  /**
   * "It's not them" to a `renew` question: the invitation is withdrawn, its id
   * recorded as dead here and its invitee record gone. That is final.
   */
  const withdrawInvitation = async (q: MembershipQuestion): Promise<{ ok: boolean; error?: string }> => {
    const me = getCurrentUserId();
    if (!me || !q.renewInviteId) return { ok: false };
    const original = q.renewStatementHex ? parseStatementHex(q.renewStatementHex) : null;
    if (original) updateCircleTrust(me, q.circleId, (t) => forgetInvitee(t, original.statementId));
    const res = await withRetries(() => apiDelete(`/api/v1/circles/${q.circleId}/invites/${q.renewInviteId}`));
    if (!isApiSuccess(res) && res.errorCode !== 'invite_not_found' && res.status !== 404) {
      return { ok: false, error: isTransientFailure(res) ? undefined : res.error || 'Could not withdraw the invitation' };
    }
    // A removal this invitation took back stands again.
    if (original) noteRemovalAgain(me, q.circleId, original.statementId);
    setPendingInvites((prev) => prev.filter((inv) => inv.id !== q.renewInviteId));
    dropQuestion(q.circleId, q.userId);
    return { ok: true };
  };

  /**
   * The inviter looked at the invitee's number and says it is them, at invite
   * time: this browser now pins these keys, so the invitation can name them.
   * Nothing is sent anywhere; other members' apps decide for themselves.
   */
  const confirmInvitee = (circleId: string, c: InviteeConfirmation): void => {
    approveMemberKeyChange(circleId, c.userId, c.sharingKeyHex, c.signingKeyHex);
    clearVerified(getCurrentUserId(), circleId, c.userId);
  };

  /**
   * An invitation of ours that a fresh, complete list of the circle's pending
   * invitations no longer shows loses its invitee record: the trust only,
   * never its id (`forgetInviteesNoLongerPending`). One sent in the last two
   * minutes waits for the next list.
   */
  const statementIdsOf = (listed: InviteApiResponse[]): string[] =>
    listed.flatMap((inv) => {
      const id = inv.statement ? parseStatementHex(inv.statement)?.statementId : undefined;
      return id ? [idKey(id)] : [];
    });
  const JUST_SENT_SECS = 120;
  /** The server lists at most this many (`LIMIT 1000` in list_invites): a full page may not be all. */
  const INVITES_LIST_LIMIT = 1000;
  const settleAbsentInvitees = (circleId: string, listed: InviteApiResponse[]): void => {
    const me = myIdKey();
    if (!me || listed.length >= INVITES_LIST_LIMIT) return;
    if (Object.keys(readCircleTrust(me, circleId).invitees).length === 0) return;
    const pendingStatementIds = statementIdsOf(listed);
    const recentFloor = Date.now() + (INVITATION_LIFETIME_SECS - JUST_SENT_SECS) * 1000;
    updateCircleTrust(me, circleId, (t) => {
      const gone = forgetInviteesNoLongerPending(t, pendingStatementIds, recentFloor);
      if (gone.length) console.info(`[CirclesStore] circle ${circleId}: ${gone.length} invitation(s) of ours no longer pending; their record goes`);
    });
  };

  /**
   * Fetch pending invites for a circle: null when they couldn't be read, which
   * the dialog says, rather than "No pending invites".
   */
  const fetchPendingInvites = async (circleId: string): Promise<PendingInvite[] | null> => {
    try {
      const response = await apiGet<InviteApiResponse[]>(`/api/v1/circles/${circleId}/invites`);

      if (!isApiSuccess(response)) {
        console.error(`Failed to fetch invites: ${response.error}`);
        return null;
      }

      // day_bucket is days since Unix epoch: convert to Date
      const dayBucketToDate = (bucket: number) => new Date(bucket * 86400 * 1000);

      const invites = response.data.map((inv) => ({
        id: inv.id,
        inviteType: inv.invite_type,
        email: inv.target_email || null,
        status: inv.status,
        createdAt: dayBucketToDate(inv.created_day_bucket),
        expiresAt: dayBucketToDate(inv.expires_day_bucket),
        hasEncryptedKey: inv.has_encrypted_key,
        statementId: idKeyOrUndefined(inv.statement ? parseStatementHex(inv.statement)?.statementId : undefined),
      }));

      setPendingInvites(invites);
      settleAbsentInvitees(circleId, response.data);
      return invites;
    } catch (err) {
      console.error('[CirclesStore] fetchPendingInvites error:', errorLine(err));
      return null;
    }
  };

  /**
   * Revoke a pending invite
   */
  const revokeInvite = async (
    circleId: string,
    inviteId: string
  ): Promise<{ success: boolean; error?: string }> => {
    setError(null);

    try {
      const statementId = pendingInvites().find((inv) => inv.id === inviteId)?.statementId;
      const response = await apiDelete(`/api/v1/circles/${circleId}/invites/${inviteId}`);

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      // Withdrawn: its statement never confirms anyone here again, and it
      // chooses nobody. One this page never listed lapses at its expiry
      // instead. A removal it took back stands again.
      const me = getCurrentUserId();
      if (me && statementId) {
        updateCircleTrust(me, circleId, (t) => forgetInvitee(t, statementId));
        noteRemovalAgain(me, circleId, statementId);
      }

      // Remove from local state
      setPendingInvites((prev) => prev.filter((inv) => inv.id !== inviteId));

      return { success: true };
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      return { success: false, error: message };
    }
  };

  /**
   * Remove a member from a circle.
   *
   * Legacy two-step flow (DELETE /members/:id then rotate). The backend has
   * replaced this with the atomic /eject-and-rotate endpoint and returns
   * 410 Gone for /members/:id when ejecting another user. Callers should
   * prefer `ejectAndRotate` directly; this thin wrapper exists to surface
   * a "Please update your client" toast if a 410 ever leaks through.
   */
  const removeMember = async (
    circleId: string,
    userId: string
  ): Promise<{ success: boolean; error?: string }> => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await apiDelete(`/api/v1/circles/${circleId}/members/${userId}`);

      if (!isApiSuccess(response)) {
        if (response.status === 410) {
          return {
            success: false,
            error: 'Reload the page and try again.',
          };
        }
        throw new Error(response.error);
      }

      // Refresh members list
      await fetchMembers(circleId);

      return { success: true };
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      return { success: false, error: message };
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * How ownership is handed over in this circle: 'yes', by the server's
   * transfer alone (no refresh records); 'recorded', with a record where this
   * account is the records' owner (`handOverWithRecord`). 'unknown' while this
   * load's records import can't tell (it is run first when it hasn't).
   */
  const transferHere = async (circleId: string): Promise<'yes' | 'recorded' | 'unknown'> => {
    const records = refreshRecords();
    if (!records) return 'unknown';
    if (records.sealingDecision(circleId).kind === 'unknown') {
      await importRefreshRecords().catch((e) => console.error('[CirclesStore] the records import failed:', errorLine(e)));
    }
    const kind = records.sealingDecision(circleId).kind;
    return kind === 'legacy' ? 'yes' : kind === 'recorded' ? 'recorded' : 'unknown';
  };

  /**
   * The owner's hand-overs this page keeps because the ledger's write didn't
   * hold (as `pageRemovals`): written into the ledger at the next sweep.
   */
  const pageHandOvers = new Map<string, LedgerHandOver>();

  /** The hand-over of the circle this browser started and hasn't seen done; null: none. */
  const handOverKept = (circleId: string): LedgerHandOver | null => {
    const me = getCurrentUserId();
    if (!me) return null;
    return readLedger(me, circleId)?.handOver ?? pageHandOvers.get(idKey(circleId)) ?? null;
  };

  const keepHandOver = (me: string, circleId: string, target: string, version: number): void => {
    const id = idKey(circleId);
    if (noteHandOver(me, circleId, target, version)) {
      pageHandOvers.delete(id);
      return;
    }
    console.warn(`[CirclesStore] circle ${circleId}: the hand-over couldn't be kept in the browser; this page keeps it`);
    pageHandOvers.set(id, { target: idKey(target), version });
  };

  const forgetHandOver = (me: string, circleId: string, why: string): void => {
    pageHandOvers.delete(idKey(circleId));
    if (!clearHandOver(me, circleId)) console.warn(`[CirclesStore] circle ${circleId}: the ended hand-over couldn't be taken out of the browser's ledger; the next sweep reads it back again`);
    console.info(`[CirclesStore] circle ${circleId}: the hand-over ${why}`);
  };

  /** A read-back that finds no hand-over kept any more: nothing more to do here. */
  const orNotNow = (outcome: 'done' | 'pending' | 'notNow' | 'none'): 'done' | 'pending' | 'notNow' => (outcome === 'none' ? 'notNow' : outcome);

  /** A refusal no later attempt gets past: the member gone, not this account's circle, ownership moved, the circle gone. */
  const refusedForGood = (status: number | undefined, errorCode: string | undefined): boolean =>
    errorCode !== 'key_refresh_record_invalid' && errorCode !== 'key_refresh_record_stale' && errorCode !== 'key_refresh_record_required'
    && (status === 400 || status === 403 || status === 404 || status === 409);

  /**
   * The owner's hand-over of a circle with refresh records. Nothing is sent
   * unless all of this holds: this account is the records' owner, the circle
   * isn't forked and no wait is kept (the builder refuses those), this browser
   * holds its current version, the ledger reads, and the record includes the
   * member (on the complete list, confirmed, with keys, and eligible). The
   * record goes first, naming that member owner and this account member from
   * the person's tap alone, sent as rotate-keys with `transfer_to`, so the
   * server moves the ownership in the same transaction. Kept in the ledger
   * (circle, the record's version, member) from before the send until the
   * circle reads back that member as its owner (`finishHandOver`). One per
   * circle: a kept hand-over to another member starts nothing. 'notNow':
   * nothing sent; 'pending': sent, not seen done yet (the sweep finishes it);
   * 'done'.
   */
  const handOverWithRecord = async (circleId: string, target: string, opts: { again?: boolean } = {}): Promise<'done' | 'pending' | 'notNow'> => {
    // The record this builds is signed as a pair: the ML-DSA code first.
    await loadMlDsa();
    const me = getCurrentUserId();
    const records = refreshRecords();
    if (!me || !records) return 'notNow';
    const kept = handOverKept(circleId);
    if (kept && !opts.again) return idKey(kept.target) === idKey(target) ? orNotNow(await finishHandOver(circleId)) : 'notNow';
    // Strict, as for removals: nothing starts while the ledger can't be read.
    if (!readLedger(me, circleId)) return 'notNow';
    try {
      if (!hasCircleKeyInUse(circleId) || records.chainRole(circleId, me) !== 'owner') return 'notNow';
      const row = await readCircleRow(circleId);
      const currentVersion = await currentKeyVersion(circleId, row);
      const senderUserId = rotationPreconditions(circleId, currentVersion);
      const roster = await fetchFullRoster(circleId);
      const pass = roster ? confirmRoster(circleId, roster, currentVersion) : null;
      if (!pass || rotationMode(circleId) !== 'recorded') return 'notNow';
      const change = prepareRecordedChange(circleId, senderUserId, pass, { handOverTo: target });
      if (!change) return 'notNow';
      keepHandOver(me, circleId, target, change.built.version);
      const memberKeys = await fetchMemberKeys(circleId);
      const active = [...pass.entries.map((e) => e.userId), ...memberKeys.map((m) => m.user_id)];
      let outcome: Awaited<ReturnType<typeof sendRecordedChange>>;
      try {
        outcome = await sendRecordedChange(circleId, senderUserId, row, currentVersion, change, active, undefined, target);
      } catch (err) {
        if (err instanceof ChangeRefused && refusedForGood(err.status, err.errorCode)) {
          forgetHandOver(me, circleId, `was refused for good (${err.status ?? 'no status'} ${err.errorCode ?? ''})`);
          return 'notNow';
        }
        // No answer, or a refusal a later attempt may get past: kept.
        console.warn(`[CirclesStore] circle ${circleId}: the hand-over's key change didn't go through; the sweep finishes it:`, errorLine(err));
        return 'pending';
      }
      if (outcome === 'rotated') recordedChangeTaken(circleId, senderUserId, change);
      if (outcome === 'stale' || outcome === 'required') {
        await importRefreshRecords().catch((e) => console.error('[CirclesStore] the records import failed:', errorLine(e)));
      }
      return orNotNow(await finishHandOver(circleId, { rebuild: false }));
    } catch (err) {
      console.warn(`[CirclesStore] circle ${circleId}: the hand-over didn't go through:`, errorLine(err));
      return handOverKept(circleId) ? 'pending' : 'notNow';
    }
  };

  /**
   * A kept hand-over, read back:
   * at once after its send, and at every sweep.
   * - The circle's owner reads back as that member: done, the memory goes.
   *   If this browser's own record isn't in its chain, the server moved the
   *   ownership some other way: logged; nothing here writes that owner.
   * - The circle is no longer this account's: stops, logged.
   * - This browser's record is in the chain (that member is its records'
   *   owner here) but the server's owner isn't them (a server that dropped
   *   the transfer): the plain transfer, again at every sweep while it gets
   *   no answer; refused for good: stops, logged.
   * - The record isn't in the chain: built again on the current head, with
   *   the transfer, while the conditions of `handOverWithRecord` hold (`rebuild`).
   */
  const finishHandOver = async (circleId: string, opts: { rebuild?: boolean } = {}): Promise<'done' | 'pending' | 'notNow' | 'none'> => {
    const me = getCurrentUserId();
    const records = refreshRecords();
    const kept = handOverKept(circleId);
    if (!me || !records || !kept) return 'none';
    const target = kept.target;
    const row = await readCircleRow(circleId);
    if (!row) return 'pending';
    // Canonical: any spelling of the target reads as the target; an owner id that
    // isn't a UUID is no answer, not another owner.
    const owner = canonicalIdOrNull(row.owner_id);
    if (owner === null) return 'pending';
    if (owner === canonicalIdOrNull(target)) {
      if (records.chainRole(circleId, target) !== 'owner') {
        console.warn(`[CirclesStore] circle ${circleId}: the server moved its ownership without this browser's record; its records keep their owner`);
      }
      forgetHandOver(me, circleId, 'is done');
      return 'done';
    }
    if (owner !== canonicalIdOrNull(me)) {
      forgetHandOver(me, circleId, 'stops: the circle has another owner now');
      return 'notNow';
    }
    if (records.chainRole(circleId, target) === 'owner') {
      const response = await apiPost(`/api/v1/circles/${circleId}/transfer-ownership`, { new_owner_id: target }).catch(() => null);
      if (response && isApiSuccess(response)) {
        const again = await readCircleRow(circleId);
        if (sameId(again?.owner_id, target)) {
          forgetHandOver(me, circleId, 'is done');
          return 'done';
        }
        return 'pending';
      }
      if (response && refusedForGood(response.status, response.errorCode)) {
        forgetHandOver(me, circleId, `was refused for good (${response.status})`);
        return 'notNow';
      }
      return 'pending';
    }
    if (opts.rebuild === false) return 'pending';
    return handOverWithRecord(circleId, target, { again: true });
  };

  /**
   * Transfer circle ownership to another member. On a circle with refresh
   * records whose records' owner is this account: the hand-over with its
   * record (`handOverWithRecord`); elsewhere the server's transfer alone.
   */
  const transferOwnership = async (
    circleId: string,
    newOwnerId: string
  ): Promise<{ success: boolean; error?: string; errorKey?: 'notNow' | 'willFinish' }> => {
    const here = await transferHere(circleId);
    if (here === 'unknown') return { success: false };
    if (here === 'recorded') {
      const me = getCurrentUserId();
      if (me && refreshRecords()?.chainRole(circleId, me) === 'owner') {
        setIsLoading(true);
        setError(null);
        try {
          const outcome = await handOverWithRecord(circleId, newOwnerId);
          if (outcome === 'done') {
            await fetchCircles();
            await fetchMembers(circleId);
            return { success: true };
          }
          return { success: false, errorKey: outcome === 'pending' ? 'willFinish' : 'notNow' };
        } finally {
          setIsLoading(false);
        }
      }
      // A claimant's circle (its records' owner is someone else): the
      // server's transfer alone; the records keep their owner (frozen, which
      // is safe).
      console.info(`[CirclesStore] circle ${circleId}: handed over on the server alone; its records keep their owner`);
    }

    setIsLoading(true);
    setError(null);

    try {
      const response = await apiPost(`/api/v1/circles/${circleId}/transfer-ownership`, {
        new_owner_id: newOwnerId,
      });

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      // Refresh circles and members list
      await fetchCircles();
      await fetchMembers(circleId);

      return { success: true };
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      return { success: false, error: message };
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * A member's name as the roster serves it: the copy encrypted with the
   * circle key, decrypted here, or the plaintext fallback.
   *
   * The server suppresses `display_name` whenever an encrypted one exists, and
   * every current client uploads one, so reading only the plaintext fields
   * would name every member "Member" in the circle dialog, the key-changed
   * alert, place-alert notifications and shared-destination attribution. Same
   * field tag the upload uses.
   */
  const memberDisplayName = (circleId: string, m: MemberApiResponse): string => {
    if (m.encrypted_display_name && hasCircleKey(circleId)) {
      try {
        return decryptDataV2(circleId, m.encrypted_display_name, 'display_name');
      } catch {
        // Fall through to whatever plaintext the server still serves.
      }
    }
    return m.display_name || m.name || 'Member';
  };

  /**
   * A member's name as this browser opens it, or null: never the plaintext a
   * server sends beside it (names in notifications: the server could name a
   * genuine alert with it).
   */
  const openedMemberName = (circleId: string, m: MemberApiResponse): string | null => {
    if (!m.encrypted_display_name || !hasCircleKey(circleId)) return null;
    try {
      const name = decryptDataV2(circleId, m.encrypted_display_name, 'display_name').trim();
      return name.length > 0 ? name : null;
    } catch {
      return null;
    }
  };

  /** The name this browser opened for `userId` in `circleId`, or null. */
  const memberName = (circleId: string, userId: string): string | null => {
    const id = canonicalIdOrNull(userId);
    return id ? memberNames()[circleId]?.[idKey(id)] ?? null : null;
  };

  /** The same from whichever circle names them, for a position that names no circle. */
  const memberNameAnywhere = (userId: string): string | null => {
    const id = canonicalIdOrNull(userId);
    if (!id) return null;
    for (const names of Object.values(memberNames())) {
      const name = names[idKey(id)];
      if (name) return name;
    }
    return null;
  };

  /** The roster read a name miss started, per circle, and when. */
  const nameRefetches = new Map<string, { at: number; done: Promise<void> }>();
  const NAME_REFETCH_GAP_MS = 60_000;

  /**
   * The name for `userId` in `circleId`, reading that circle's roster again on
   * a miss: once, and at most once a minute per circle; misses meanwhile wait
   * for that read and look again. Null after that: the copy says "A member"
   * (someone who left, or isn't confirmed here, stays unnamed).
   */
  const resolveMemberName = async (circleId: string, userId: string): Promise<string | null> => {
    const known = memberName(circleId, userId);
    if (known) return known;
    let refetch = nameRefetches.get(circleId);
    if (!refetch || Date.now() - refetch.at >= NAME_REFETCH_GAP_MS) {
      refetch = { at: Date.now(), done: confirmCircleRoster(circleId).then(() => undefined, () => undefined) };
      nameRefetches.set(circleId, refetch);
    }
    await refetch.done;
    return memberName(circleId, userId);
  };

  /**
   * Whether `userId` is a member of `circleId` by that circle's last roster
   * pass, for every circle, not only the one on screen. Listed and not
   * shown here (not confirmed): no. Null before a pass, and for someone the
   * last pass didn't list (they joined since): "not known", which the
   * place-alert rules treat as "don't narrow".
   */
  const isMemberOfCircle = (circleId: string, userId: string): boolean | null => {
    const view = membershipView(circleId);
    const id = canonicalIdOrNull(userId);
    if (!view || !id) return null;
    if (view.shown.has(id)) return true;
    return view.verdicts.has(id) ? false : null;
  };

  /**
   * The complete roster, every page, or null on any failure. Pins are retired
   * against it and a rotation checks its wrap set against it, so a partial
   * list must never pass for the whole one.
   */
  const fetchFullRoster = async (circleId: string): Promise<MemberApiResponse[] | null> => {
    const all: MemberApiResponse[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const qs = new URLSearchParams({ limit: '100' });
      if (cursor) qs.set('cursor', cursor);
      const res = await apiGet<PaginatedResponse<MemberApiResponse>>(
        `/api/v1/circles/${circleId}/members?${qs.toString()}`,
      );
      if (!isApiSuccess(res)) return null;
      all.push(...(res.data.items || []));
      if (!res.data.has_more) {
        // The statements' ML-DSA halves are checked by code loaded on demand: load it with the
        // roster, before the confirmation rules read it.
        if (all.some((m) => m.invitation?.signature_mldsa || (m.vouches ?? []).some((v) => v?.signature_mldsa))) await loadMlDsa();
        return all;
      }
      if (!res.data.next_cursor) return null;
      cursor = res.data.next_cursor;
    }
    return null;
  };

  /** A roster row as the confirmation rules read it. */
  const toRosterEntry = (m: MemberApiResponse): RosterEntry => {
    // Canonical, so every compare with this account or another list agrees
    // whatever spelling the server sends; one that isn't a UUID is left out of
    // the pass.
    const userId = rowId(m) ?? '';
    const sharing = m.sharing_public_key;
    const signing = m.signing_public_key;
    const hasWrap = !!m.encrypted_circle_key?.ciphertext;
    // A creation-era row holds a wrap with no recorded version: the first one.
    const wrapVersion = typeof m.key_version === 'number' ? m.key_version : (hasWrap ? 1 : undefined);
    const statement = (s: StatementApi) => ({
      statementHex: s.statement, signatureHex: s.signature, ...(s.signature_mldsa ? { signatureMldsaHex: s.signature_mldsa } : {}),
    });
    return {
      userId,
      role: (m.role as Role) || 'member',
      keys: isKeyHex(sharing) && isKeyHex(signing)
        ? { sharingKeyHex: sharing.toLowerCase(), signingKeyHex: signing.toLowerCase() }
        : undefined,
      wrapVersion,
      wrap: hasWrap && m.ephemeral_public_key && wrapVersion !== undefined
        ? {
            nonceHex: m.encrypted_circle_key!.nonce,
            ciphertextHex: m.encrypted_circle_key!.ciphertext,
            ephemeralPublicKeyHex: m.ephemeral_public_key,
            signatureHex: m.wrap_signature,
            signerUserId: canonicalIdOrNull(m.wrap_signer_user_id) ?? undefined,
            version: wrapVersion,
          }
        : undefined,
      accessRequested: m.access_requested === true,
      invitation: m.invitation?.statement && m.invitation.signature ? statement(m.invitation) : undefined,
      vouches: (m.vouches ?? []).filter((v) => v?.statement && v.signature).map(statement),
    };
  };

  /** This account's own keys as the statements about it must name them. */
  const myKeysFor = (entries: RosterEntry[], me: string): MemberKeys | null => {
    let sharing = '';
    try {
      sharing = getMyPublicKeyHex();
    } catch {
      return null;
    }
    // Our signing public key: the loaded one when it is the account's real key;
    // with only the stand-in loaded, what the roster lists for us (it cannot be
    // checked here; the sharing key, which is ours locally, still is).
    const signing = hasAuthoritativeSigningKey()
      ? getSigningPublicKeyHex()
      : entries.find((e) => e.userId === me)?.keys?.signingKeyHex;
    return sharing && signing ? { sharingKeyHex: sharing.toLowerCase(), signingKeyHex: signing.toLowerCase() } : null;
  };

  /** The last complete pass per circle (the roster's keys, for anchoring on a first key). */
  const lastPass = new Map<string, RosterPass>();

  /**
   * Circles this account's encrypted name is owed to: its upload found the
   * circle's key not in use yet (a circle with records seals nothing until
   * this browser accepts them, as often after a join), or a pass found the
   * list showing none for us. Sent after the import that puts the key in use
   * (`sendOwedNames`); `namesSent`: uploaded in this page load.
   */
  const namesOwed = new Set<string>();
  const namesSent = new Set<string>();

  /**
   * This account's name as the profile gave it (`noteOwnName`), or as it was changed here (`ownNameChanged`): the
   * account has one name, which auth holds. Undefined until then, when the session's stands in. Null: no name.
   */
  const [profileName, setProfileName] = createSignal<string | null | undefined>(undefined);

  /** The name this account goes by here: the profile's once read, else the session's. Null: none. */
  const ownName = (): string | null => {
    const known = profileName();
    const name = known === undefined ? authStore.user()?.display_name : known;
    return name?.trim() || null;
  };

  /** The name sealed for the circles: the account's, else its address. */
  const ownSealedName = (): string => ownName() || authStore.user()?.email || 'Member';

  /** The profile read (`GET /api/v1/profile`): its name counts only as the account's own (`name_source`). */
  const noteOwnName = (name: string | null | undefined, source: string | undefined): void => {
    if (source === 'account') setProfileName(name?.trim() || null);
  };

  /** A rename on this page, taken by the server: the new name is sealed again in every circle at once. */
  const ownNameChanged = (name: string | null): void => {
    setProfileName(name?.trim() || null);
    for (const circle of circles()) void uploadEncryptedDisplayName(circle.id);
  };

  /** When each (circle, sealed name) was last checked against the profile (`checkOwnName`). */
  const nameChecks = new Map<string, number>();
  const NAME_CHECK_GAP_MS = 10 * 60 * 1000;

  /**
   * This account's own row opens to another name than this page holds: renamed elsewhere (another device, the
   * account page, Note), or this page's name is the one out of date. The profile is asked first, and only the account's
   * own name counts: its name is taken, and sealed only where the row shows another. Never the row's text, and nothing
   * at all for a name from before (`track`) or while auth doesn't answer.
   */
  const checkOwnName = (circleId: string, row: MemberApiResponse): void => {
    const sealed = openedMemberName(circleId, row);
    if (sealed === null || sealed === ownSealedName()) return;
    const key = `${idKey(circleId)}|${sealed}`;
    const last = nameChecks.get(key);
    if (last !== undefined && Date.now() - last < NAME_CHECK_GAP_MS) return;
    nameChecks.set(key, Date.now());
    void (async () => {
      const response = await apiGet<{ display_name?: string | null; name_source?: string }>('/api/v1/profile');
      if (!isApiSuccess(response) || response.data?.name_source !== 'account') return;
      noteOwnName(response.data.display_name ?? null, 'account');
      if (ownSealedName() !== sealed) await uploadEncryptedDisplayName(circleId);
    })().catch((e) => console.warn('[CirclesStore] Checking this account\'s name failed:', errorLine(e)));
  };

  /**
   * One confirmation pass over a circle's complete roster:
   *  1. retire the departed first: their pins, then their approvals, which
   *     become tombstones with their statement ids and this browser's version;
   *  2. confirm who is in (lib/membershipConfirmation);
   *  3. remember it, pin exactly the members confirmed (never on view) and
   *     retire every other pin in the circle, any made on view included;
   *  4. publish what the member list shows, and queue the questions.
   * Deliveries and the backfill act on the result (`actOnPass`).
   */
  const confirmRoster = (circleId: string, roster: MemberApiResponse[], circleVersion?: number): RosterPass | null => {
    // The personal key's slot has no roster: a pass over one a server lists
    // for a nil "circle" is how it would be delivered, re-keyed or vouched
    // for. Every pass stops here.
    if (namesPersonalSlot(circleId)) {
      console.warn('[CirclesStore] a roster for the personal key\'s slot is no circle\'s: no pass');
      return null;
    }
    const me = canonicalIdOrNull(getCurrentUserId());
    if (!me) return null;
    const entries = roster.map(toRosterEntry).filter((e) => e.userId.length > 0);
    if (entries.length === 0) return null;
    const ids = entries.map((e) => e.userId);
    // The circle's version: as the caller read it, else as the list says, else
    // the newest wrap anyone holds (never above the circle's).
    const version = circleVersion
      ?? circles().find((c) => c.id === circleId)?.keyVersion
      ?? Math.max(1, ...entries.map((e) => e.wrapVersion ?? 1));
    const activeVersion = getActiveKeyVersion(circleId);

    // 1. Retire first, after the one-time pin seed meets its first
    //    complete roster, which approves only the pinned users it lists.
    retainMemberPins(circleId, ids);
    let trust = updateCircleTrust(me, circleId, (t) => {
      applyPinSeed(t, ids);
      const gone = retireDeparted(t, ids, activeVersion ?? version, me);
      if (gone.length > 0) console.info(`[CirclesStore] circle ${circleId}: ${gone.length} member(s) left; their invitations are retired here`);
    });

    // 2. Confirm.
    const result = confirmMembers({
      circleId,
      me,
      myKeys: myKeysFor(entries, me),
      myEmail: authStore.user()?.email ?? null,
      myPreviousSharingKeys: getPreviousSharingPublicKeysHex(),
      myPreviousSigningKeys: getPreviousSigningPublicKeysHex(),
      roster: entries,
      trust,
      pinOf: (uid) => {
        const p = getPinnedKeysOrIdentity(circleId, uid);
        return p ? { sharingKeyHex: p.sharingPubkeyHex, signingKeyHex: p.signingPubkeyHex } : null;
      },
      identityAnchor: (uid, listed) => {
        const p = getIdentityPin(uid);
        return !!p
          && keysEqual({ sharingKeyHex: p.sharingPubkeyHex, signingKeyHex: p.signingPubkeyHex }, listed)
          && approvedInAnotherCircle(me, uid, circleId);
      },
      verify: verifyStatementHex,
    });

    // 3. Remember; pin the confirmed and nobody else. Our invitees who
    //    appeared with our invitation become our choice. No owner or admin
    //    any more: our pending invitations were withdrawn by the server, and
    //    are taken as withdrawn here.
    const listedRole = entries.find((e) => e.userId === me)?.role;
    trust = updateCircleTrust(me, circleId, (t) => {
      recordConfirmations(t, result, me, hasAuthoritativeSigningKey());
      settleInvitees(t, entries, result, Date.now());
      if (listedRole && !isOwnerOrAdmin(listedRole)) {
        const gone = withdrawOwnPending(t, entries);
        if (gone.length > 0) console.info(`[CirclesStore] circle ${circleId}: ${gone.length} invitation(s) of ours withdrawn with our role`);
      }
    });
    const pinned: string[] = [me];
    for (const [uid, v] of result.verdicts) {
      if (v.status !== 'confirmed' || v.receiveOnly || !v.keys || uid === me) continue;
      try {
        const check = checkMemberKeys(circleId, uid, v.keys.sharingKeyHex, v.keys.signingKeyHex);
        if (check.state === 'NewPinning' || check.state === 'Matched') {
          pinMemberKeys(circleId, uid, v.keys.sharingKeyHex, v.keys.signingKeyHex);
          pinned.push(uid);
        }
      } catch (e) {
        console.warn(`[CirclesStore] could not pin ${uid}:`, errorLine(e));
      }
    }
    const retired = retainMemberPins(circleId, pinned);
    if (retired > 0) console.info(`[CirclesStore] circle ${circleId}: retired ${retired} pin(s) of members not confirmed here`);
    // Post-quantum signatures: their ML-DSA keys beside the keys just pinned, in the
    // background; nothing here waits for it (lib/mldsaPinPass). The same pass keeps the
    // post-quantum-only statement of a member the roster says has made one.
    const saidPqOnly = roster.filter((m) => m.pq_only === true).map((m) => rowId(m)).filter((id): id is string => !!id);
    void pinListedMldsaKeys(circleId, pinned.filter((uid) => uid !== me), mldsaPinPassDeps, saidPqOnly)
      .catch((e) => console.warn('[CirclesStore] ML-DSA pin pass failed:', errorLine(e)));

    // 4. What the list shows.
    const myRole = entries.find((e) => e.userId === me)?.role ?? 'member';
    const ownerOrAdmin = isOwnerOrAdmin(myRole);
    const shown = new Set<string>();
    const joining = new Set<string>();
    for (const e of entries) {
      const v = result.verdicts.get(e.userId);
      if (!isShown(v)) continue;
      shown.add(e.userId);
      if (e.userId !== me && v?.status === 'confirmed' && (typeof e.wrapVersion !== 'number' || e.wrapVersion < version)) {
        joining.add(e.userId);
      }
    }
    const keptOut = ownerOrAdmin ? keptOutCount(result) : 0;
    if (keptOut > 0) {
      // Diagnostics: who, and why, without any key material.
      const why = Array.from(result.verdicts.entries())
        .filter(([, v]) => v.status === 'invalid' || v.status === 'unconfirmable')
        .map(([uid, v]) => `${uid.slice(0, 8)}:${'why' in v ? v.why : v.status}`);
      console.warn(`[CirclesStore] circle ${circleId}: kept ${keptOut} person(s) out who weren't properly invited`, why);
    }
    setMembershipViews((prev) => ({
      ...prev,
      [circleId]: { circleId, verdicts: result.verdicts, shown, joining, keptOut, isOwnerOrAdmin: ownerOrAdmin },
    }));
    // The names notifications use: the shown members whose sealed name opens here.
    const names: Record<string, string> = {};
    for (const m of roster) {
      const uid = rowId(m);
      if (!uid || !shown.has(uid)) continue;
      const name = openedMemberName(circleId, m);
      if (name) names[idKey(uid)] = name;
    }
    setMemberNames((prev) => ({ ...prev, [circleId]: names }));

    // Our own name, when the list shows none for us: owed. One that opens to another name: asked about.
    const myRow = roster.find((m) => rowId(m) === me);
    if (myRow && !myRow.encrypted_display_name && !namesSent.has(circleId)) namesOwed.add(circleId);
    else if (myRow?.encrypted_display_name) checkOwnName(circleId, myRow);

    const pass: RosterPass = {
      circleId,
      entries,
      raw: roster,
      result,
      trust,
      device: { me, myRole, circleVersion: version, activeVersion, nowSecs: Math.floor(Date.now() / 1000) },
    };
    // On a circle with records, this account's own receive-only lifts exactly
    // when the records make its own row eligible (after a reset: its own
    // admission served, the chain counting it owner or admin), never on a
    // statement alone.
    if (result.selfReceiveOnly && rotationMode(circleId) === 'recorded' && ownRowEligible(pass)) {
      pass.result = { ...result, selfReceiveOnly: false };
    }
    lastPass.set(circleId, pass);
    raiseQuestions(pass);
    // The records are judged again with the list this pass judged.
    importAfterRosterPass();
    // After every pass, on the eligibility this load's records give.
    raiseLateJoinerQuestions(pass);
    return pass;
  };

  /**
   * The members the records are judged against, from the circle's last
   * complete roster pass (lib/refreshMembers); `complete: false` when no pass
   * ran in this load.
   *
   * This account is confirmed with its own keys only while its real signing
   * key is loaded: with the stand-in, the signing key the list shows for us is
   * the server's word, and a record matched to us under it would be taken on
   * that word. Then we are listed with the list's keys, unconfirmed, and the
   * list goes as not complete, so whatever names us waits (never refused for
   * our own missing key) until the real key is here.
   */
  const recordMembersOf = (circleId: string): { members: ListedMember[]; complete: boolean } => {
    const pass = lastPass.get(circleId);
    if (!pass) return { members: [], complete: false };
    return { members: membersOfPass(pass), complete: hasAuthoritativeSigningKey() };
  };

  /**
   * A pass's members for the records, with the person's own choices as the
   * confirmation; this account with its own keys only while its real signing
   * key is loaded (`recordMembersOf`).
   */
  const membersOfPass = (pass: RosterPass): ListedMember[] => {
    const me = pass.device.me;
    return recordMembers({
      entries: pass.entries,
      verdicts: pass.result.verdicts,
      me,
      myKeys: hasAuthoritativeSigningKey() ? myKeysFor(pass.entries, me) : null,
      personConfirmed: (uid) => {
        const v = pass.result.verdicts.get(idKey(uid));
        return v?.status === 'confirmed' && v.via === 'approval' && pass.trust.approvals[idKey(uid)]?.origin === 'own';
      },
      // The pin as it stands now.
      pinOf: (uid) => {
        const p = getPinnedKeysOrIdentity(pass.circleId, uid);
        return p ? { sharingKeyHex: p.sharingPubkeyHex, signingKeyHex: p.signingPubkeyHex } : null;
      },
    });
  };

  /**
   * Whether the records make this account's own row on the pass's list
   * eligible: eligible, not, or not known yet. Not known is never "not": no
   * records import in this page load, its secret not derived yet (before a
   * restore, say), the chain forked, or the read failed.
   */
  const ownRowE = (pass: RosterPass, forked = false): 'eligible' | 'not' | 'unknown' => {
    try {
      const records = refreshRecords();
      if (!records || forked || rotationMode(pass.circleId) !== 'recorded' || !records.importedHere(pass.circleId)) return 'unknown';
      const answer = records.refreshEligibility(pass.circleId, membersOfPass(pass), 'include', pass.device.nowSecs);
      if (!answer.ok) return 'unknown';
      const mine = answer.members.find((e) => idKey(e.userId) === idKey(pass.device.me));
      if (!mine) return 'unknown';
      return mine.eligible ? 'eligible' : 'not';
    } catch (e) {
      console.warn(`[CirclesStore] circle ${pass.circleId}: eligibility for this account's own row can't be read now:`, errorLine(e));
      return 'unknown';
    }
  };
  const ownRowEligible = (pass: RosterPass): boolean => ownRowE(pass) === 'eligible';

  /**
   * The eligibility of every member on the pass's list and the chain's roles,
   * as lib/lateJoiner reads them; null while it can't be read in this load (no
   * import here, no records, forked, an error).
   */
  type LateJoinerView = { eligibility: Map<string, MemberEligibility>; chainRole: (userId: string) => ChainRole | undefined };
  const lateJoinerView = (pass: RosterPass): LateJoinerView | null => {
    try {
      const records = refreshRecords();
      if (!records || rotationMode(pass.circleId) !== 'recorded' || !records.importedHere(pass.circleId)) return null;
      const answer = records.refreshEligibility(pass.circleId, membersOfPass(pass), 'include', pass.device.nowSecs);
      if (!answer.ok || answer.forked) return null;
      return {
        eligibility: new Map(answer.members.map((m) => [idKey(m.userId), m])),
        chainRole: (userId) => records.chainRole(pass.circleId, userId),
      };
    } catch (e) {
      console.warn(`[CirclesStore] circle ${pass.circleId}: who is eligible can't be read now:`, errorLine(e));
      return null;
    }
  };

  /** For one member of a pass: ask "Let them in?" (lib/lateJoiner). */
  const lateJoinerOn = (pass: RosterPass, view: LateJoinerView | null, userId: string): LateJoinerAnswer => {
    const uid = idKey(userId);
    const entry = pass.entries.find((e) => e.userId === uid);
    if (!entry) return 'no';
    if (!view) return 'unknown';
    const myKeys = myKeysFor(pass.entries, pass.device.me);
    return lateJoinerQuestion({
      me: pass.device.me,
      myChainRole: view.chainRole(pass.device.me),
      entry,
      verdict: pass.result.verdicts.get(uid),
      verified: pass.result.verified.get(uid) ?? [],
      byPreviousOwnKey: pass.result.byPreviousOwnKey,
      approval: pass.trust.approvals[uid],
      eligibility: view.eligibility.get(uid),
      // Not known with only the stand-in key loaded: taken as verifying (no question on the server's word).
      verifiesUnderMyCurrentKey: (statementHex, signatureHex, signatureMldsaHex) =>
        !myKeys || !hasAuthoritativeSigningKey() || verifyStatementHex(statementHex, signatureHex, myKeys.signingKeyHex, signatureMldsaHex),
    });
  };

  /** Could a member be a late joiner at all (the cheap part of the test), before eligibility is read for the pass? */
  const lateJoinerCandidate = (pass: RosterPass, userId: string): boolean => {
    const v = pass.result.verdicts.get(userId);
    if (v?.status !== 'confirmed' || v.receiveOnly) return false;
    if (v.via === 'statement') return (pass.result.verified.get(userId) ?? []).some((st) => pass.result.byPreviousOwnKey.has(idKey(st.statementId)));
    return v.via === 'approval' && (pass.trust.approvals[userId]?.statementIds?.length ?? 0) > 0;
  };

  /**
   * Who this browser hands the key to after a pass: on a circle with refresh
   * records, the records' eligibility decides, before every delivery; nobody
   * while it is forked; nobody while this load's import hasn't said whether
   * the circle has records; on a circle it found none for, the confirmed
   * list decides. With no account's records wired, nobody (fail closed).
   */
  const deliveriesFor = (pass: RosterPass) => {
    const records = refreshRecords();
    if (!records) return [];
    // Nobody while the trust records can't be read or kept here, on any circle:
    // the confirmed list goes by them, and so does the confirmation eligibility
    // needs (a removal before a circle's first record lives only in their dead
    // ids).
    if (trustStrict(pass.device.me, pass.circleId)) return [];
    const kind = records.sealingDecision(pass.circleId).kind;
    if (kind === 'legacy') return planDeliveries(pass.device, pass.entries, pass.result, pass.trust);
    if (kind === 'unknown') return [];
    const answer = records.refreshEligibility(pass.circleId, membersOfPass(pass), 'deliver', pass.device.nowSecs);
    if (!answer.ok) return [];
    return planRecordedDeliveries(pass.device, pass.entries, pass.result, answer.members);
  };

  /** Update requests filed by this page, by `circle:member` → when (ms). */
  const updateRequestedAt = new Map<string, number>();
  const UPDATE_REQUEST_BACKOFF_MS = 24 * 60 * 60 * 1000;

  /**
   * A member listed with a sharing key and no signing key has an app from
   * before signing keys (usually after a password reset), and nobody can let
   * them back in until they update. Nobody here is asked to pass that on: the
   * server tells them (push + email), and the roster's `update_requested`
   * then shows "{name} has been asked to update Pingolin". Once per member
   * per circle per day from this page; the server keeps its own day too, and
   * checks the claim.
   */
  const requestMemberUpdate = (circleId: string, userId: string): void => {
    const key = `${circleId}:${userId}`;
    const last = updateRequestedAt.get(key) ?? 0;
    if (Date.now() - last < UPDATE_REQUEST_BACKOFF_MS) return;
    updateRequestedAt.set(key, Date.now());
    void apiPost(`/api/v1/circles/${circleId}/members/${userId}/update-request`)
      .then((res) => {
        if (!isApiSuccess(res)) console.info(`[CirclesStore] update request for ${userId.slice(0, 8)} not filed: ${res.error}`);
      })
      .catch(() => updateRequestedAt.delete(key));
  };

  /** The questions a pass leaves for this browser's user. */
  const raiseQuestions = (pass: RosterPass): void => {
    const { circleId, entries, result, trust, device } = pass;
    const me = device.me;
    const circleName = questionCircleName(circleId);
    const ownerOrAdmin = isOwnerOrAdmin(device.myRole);
    const asked: { kind: string; userId: string }[] = [];
    const letIn: MembershipQuestion[] = [];
    // Eligibility is read for the pass only when someone may be a late joiner.
    let view: LateJoinerView | null | undefined;
    const lateJoiner = (userId: string): LateJoinerAnswer => {
      if (view === undefined) view = lateJoinerView(pass);
      return lateJoinerOn(pass, view, userId);
    };
    for (const e of entries) {
      if (e.userId === me) continue;
      if (!e.keys) {
        // No question can be answered about keys that are not all there. A
        // sharing key without a signing key is an app too old to be let back
        // in: the server tells them, not us.
        const raw = pass.raw.find((m) => rowId(m) === e.userId);
        if (raw && isKeyHex(raw.sharing_public_key ?? '') && !isKeyHex(raw.signing_public_key ?? '')
            && raw.update_requested !== true && isShown(result.verdicts.get(e.userId))) {
          requestMemberUpdate(circleId, e.userId);
        }
        continue;
      }
      const v = result.verdicts.get(e.userId);
      const raw = pass.raw.find((m) => rowId(m) === e.userId);
      const name = raw ? memberDisplayName(circleId, raw) : 'Member';
      const base = {
        circleId,
        circleName,
        userId: e.userId,
        name,
        sharingKeyHex: e.keys.sharingKeyHex,
        signingKeyHex: e.keys.signingKeyHex,
        number: numberFor(e.userId, e.keys),
      };
      if (v?.status === 'conflict') {
        if (askedRecently(trust, 'reset', e.userId, QUESTION_WINDOW_MS)) continue;
        enqueueQuestion({ ...base, kind: 'reset', receiveOnly: trust.approvals[e.userId]?.receiveOnly === true });
        asked.push({ kind: 'reset', userId: e.userId });
      } else if (ownerOrAdmin) {
        // Asked again on the next load until answered: nobody but an owner or
        // admin can let this member in, so only "Not now" puts it off (a day).
        // Also asked for a member the chain can't count whose only basis here
        // is this account's own statement from before its reset; the same
        // question, with no line of its own.
        const reason = legacyQuestionFor(v)
          ?? (lateJoinerCandidate(pass, e.userId) && lateJoiner(e.userId) === 'due' ? 'own-pre-reset' : null);
        if (!reason || askedRecently(trust, 'let-in', e.userId, QUESTION_WINDOW_MS)) continue;
        // A "yes" kept for them here is the answer, until it runs.
        if (keptYesFor(circleId, e.userId)) continue;
        letIn.push({ ...base, kind: 'let-in', reason });
      }
    }
    // A late joiner's question goes once its reason does (an admission from
    // any device, a removal, this account no longer an owner or admin).
    for (const q of questions()) {
      if (q.circleId !== circleId || q.kind !== 'let-in' || q.reason !== 'own-pre-reset') continue;
      const now = ownerOrAdmin ? lateJoiner(q.userId) : 'no';
      if (now === 'eligible' || now === 'no') dropQuestion(circleId, q.userId);
    }
    if (asked.length > 0) {
      updateCircleTrust(me, circleId, (t) => {
        for (const a of asked) recordAsked(t, a.kind, a.userId);
      });
    }
    if (letIn.length === 0) return;
    // Owners and admins see who asked to be let in by address (the email is
    // theirs to see); the question goes up with or without it.
    void fetchMemberKeys(circleId)
      .then((keys) => new Map(keys.map((k) => [idKey(k.user_id), k.email])))
      .catch(() => new Map<string, string | undefined>())
      .then((emails) => {
        for (const q of letIn) enqueueQuestion({ ...q, email: emails.get(q.userId) ?? undefined });
      });
  };

  /** This browser's localStorage, or null where it can't be reached (the late-joiner answers then read as unreadable). */
  const browserStorage = (): Storage | null => {
    try {
      return typeof localStorage === 'undefined' ? null : localStorage;
    } catch {
      return null;
    }
  };

  /**
   * After a roster pass, and again once the circle's records are imported
   * (eligibility can't be read before): the late joiner's one question, "Let
   * {name} into {circle}?" (lib/lateJoiner `lateJoinerQuestions`; track-android
   * raiseLateJoinerQuestions, iOS askLateJoinerQuestions). Only on a circle
   * whose records this load imported, not forked, on the browser of an owner or
   * admin in the chain; nothing while this account's answers can't be read. A
   * raised question that closed (they are eligible now, or they left the list)
   * goes, and its invitation stays answered. The pass's set then replaces the
   * circle's raised ones.
   */
  const raiseLateJoinerQuestions = (pass: RosterPass): void => {
    const { circleId, entries, result, device } = pass;
    const me = device.me;
    const view = lateJoinerView(pass);
    if (!view) return;
    const myChainRole = view.chainRole(me);
    if (myChainRole !== 'owner' && myChainRole !== 'admin') return;
    const storage = browserStorage();
    const answered = lateJoinerAnswered(storage, me, circleId);
    if (!answered) return;
    const ours = (q: MembershipQuestion) => q.circleId === circleId && q.reason === 'late-joiner';
    const raised = questions().filter(ours);
    const closed = lateJoinerClosed(
      raised.flatMap((q) => (q.invitation ? [[q.userId, q.invitation] as const] : [])),
      Array.from(view.eligibility.values()),
    );
    for (const invitation of closed) {
      if (!keepLateJoinerAnswer(storage, me, circleId, invitation)) {
        console.warn(`[CirclesStore] circle ${circleId}: a closed late-joiner question's answer wasn't kept`);
      }
    }
    const candidates: LateJoinerCandidate[] = [];
    for (const e of entries) {
      if (e.userId === me) continue;
      // Confirmed here, receive-only included (an address invitee is one).
      if (result.verdicts.get(e.userId)?.status !== 'confirmed') continue;
      // A "yes" kept for them is the answer until it runs.
      if (keptYesFor(circleId, e.userId)) continue;
      const eligibility = view.eligibility.get(e.userId);
      const statement = joinedWith(result.verified.get(e.userId) ?? [], e.userId, circleId);
      if (!eligibility || !statement) continue;
      const signerRow = pass.raw.find((m) => rowId(m) === idKey(statement.signerUserId));
      candidates.push({
        userId: e.userId,
        invitation: invitationOf(statement),
        standing: standingOf(eligibility),
        signerChainRole: view.chainRole(statement.signerUserId),
        // An inviter not on this browser's list isn't named.
        signerName: signerRow ? memberDisplayName(circleId, signerRow) : null,
        listedKeys: e.keys ?? null,
      });
    }
    const asks = lateJoinerQuestions({
      me,
      myChainRole,
      candidates,
      answered: [...answered, ...closed],
      raised: new Set(raised.map((q) => q.userId)),
    });
    const circleName = questionCircleName(circleId);
    const wanted: MembershipQuestion[] = [];
    for (const { userId, ask } of asks) {
      const v = result.verdicts.get(userId);
      // The keys confirmed for them here (an address invitee's are the ones
      // recorded with their receive-only approval): what the yes admits.
      if (v?.status !== 'confirmed' || !v.keys) continue;
      const row = pass.raw.find((m) => rowId(m) === userId);
      wanted.push({
        kind: 'let-in',
        reason: 'late-joiner',
        circleId,
        circleName,
        userId,
        name: row ? memberDisplayName(circleId, row) : 'Member',
        sharingKeyHex: v.keys.sharingKeyHex,
        signingKeyHex: v.keys.signingKeyHex,
        receiveOnly: v.receiveOnly,
        // The phones show no number with this question: only its own lines.
        number: '',
        lateCase: ask.kind,
        lateLines: lateJoinerLines(ask),
        invitation: ask.invitation,
      });
    }
    // The same question, worded the same: one asked before the circle's name
    // opened here ("this circle") is asked again by name.
    const same = (a: MembershipQuestion, b: MembershipQuestion) =>
      a.circleName === b.circleName
      && a.lateCase === b.lateCase
      && JSON.stringify(a.lateLines) === JSON.stringify(b.lateLines)
      && a.invitation?.statementId === b.invitation?.statementId
      && keysEqual(a, b);
    setQuestions((prev) => {
      const next: MembershipQuestion[] = [];
      for (const q of prev) {
        if (!ours(q)) {
          next.push(q);
          continue;
        }
        const w = wanted.find((x) => x.userId === q.userId);
        if (w) next.push(same(q, w) ? q : w);
      }
      for (const w of wanted) {
        if (!next.some((q) => q.circleId === circleId && q.userId === w.userId)) next.push(w);
      }
      return next;
    });
  };

  /** Does a member's stored wrap verify under `signerKeyHex` (either wrap domain)? */
  const storedWrapVerifies = (circleId: string, signerKeyHex: string, wrap: StoredWrap, recipientUserId: string): boolean => {
    if (!wrap.signatureHex || !wrap.signerUserId) return false;
    for (const domain of [DOMAIN_CIRCLE_MEMBER_WRAP, DOMAIN_ROTATION_MEMBER_WRAP]) {
      try {
        if (verifyWrap(signerKeyHex, wrap.signatureHex, {
          domain,
          senderUserId: wrap.signerUserId,
          recipientUserId,
          circleId,
          placeId: '',
          keyVersion: wrap.version,
          ephemeralPubkeyHex: wrap.ephemeralPublicKeyHex,
          wrapNonceHex: wrap.nonceHex,
          wrapCiphertextHex: wrap.ciphertextHex,
        })) return true;
      } catch {
        // malformed: does not verify
      }
    }
    return false;
  };

  const actingOn = new Set<string>();

  /**
   * Hand the circle's current key to the members this browser may deliver to
   * now, one `PUT …/access` each: no rotation, no question. The first
   * delivery wins on the server; another member's app having been first is
   * fine. Then, on an owner/admin browser, re-vouch the members nothing else
   * vouches for. Returns how many were delivered.
   */
  const actOnPass = async (pass: RosterPass): Promise<number> => {
    const { circleId, device } = pass;
    if (actingOn.has(circleId) || !hasAuthoritativeSigningKey()) return 0;
    actingOn.add(circleId);
    let delivered = 0;
    try {
      const kems = await memberKemKeys(circleId);
      for (const d of deliveriesFor(pass)) {
        let wrapped;
        try {
          wrapped = wrapCircleKeyForMember(circleId, d.keys.sharingKeyHex, {
            senderUserId: device.me,
            recipientUserId: d.userId,
            recipientSigningPubkeyHex: d.keys.signingKeyHex,
            keyVersion: device.activeVersion ?? undefined,
            domain: DOMAIN_CIRCLE_MEMBER_WRAP,
          });
        } catch (e) {
          console.warn(`[CirclesStore] could not wrap the key for ${d.userId}:`, errorLine(e));
          continue;
        }
        if (!wrapped.wrapSignature) break;
        const copy = memberCopy(
          {
            encrypted_circle_key: wrapped.encryptedCircleKey,
            ephemeral_public_key: wrapped.ephemeralPublicKey,
            wrap_signature: wrapped.wrapSignature,
          },
          sealFields(kems, circleId, circleId, device.me, d.userId, d.keys, device.activeVersion, DOMAIN_CIRCLE_MEMBER_WRAP),
          kems, circleId, device.me, d.userId,
        );
        if (!copy) {
          // Only a seal may go and none could be made here: they wait for another pass or another
          // member's app.
          console.info(`[CirclesStore] circle ${circleId}: no copy for ${d.userId.slice(0, 8)} yet; only a seal may go`);
          continue;
        }
        const res = await apiPut(`/api/v1/circles/${circleId}/members/${d.userId}/access`, {
          key_version: device.activeVersion,
          ...copy,
        });
        if (isApiSuccess(res)) {
          delivered++;
          console.info(`[CirclesStore] circle ${circleId}: let ${d.userId.slice(0, 8)} in (${d.why})`);
          continue;
        }
        // Another member's app was first: nothing to do.
        if (res?.errorCode === 'key_already_delivered') continue;
        // The circle moved on: the next pass catches up first.
        if (res?.errorCode === 'key_version_mismatch') break;
        console.info(`[CirclesStore] circle ${circleId}: delivery to ${d.userId.slice(0, 8)} refused: ${res?.error}`);
      }

      // Nobody is vouched for while the trust records can't be read or kept here.
      const backfill = trustStrict(device.me, circleId) ? [] : planBackfill(device, pass.entries, pass.result, pass.trust,
        (signerKey, wrap, recipient) => storedWrapVerifies(circleId, signerKey, wrap, recipient));
      // The admissions below go as pairs: the ML-DSA code first.
      if (backfill.length > 0) await loadMlDsa();
      for (const b of backfill.filter((x) => backfillFollowsChain(circleId, device.me, x.userId))) {
        const uid = idKey(b.userId);
        // Done once the server holds one of the admissions signed here for
        // them; at most MAX_BACKFILL_IDS each.
        const saved = readCircleTrust(device.me, circleId).backfillIds[uid] ?? [];
        const held = new Set((pass.result.seen[uid] ?? []).map(idKey));
        if (saved.some((id) => held.has(id))) {
          updateCircleTrust(device.me, circleId, (t) => {
            if (!t.backfilled.includes(uid)) t.backfilled.push(uid);
          });
          continue;
        }
        if (saved.length >= MAX_BACKFILL_IDS) {
          console.info(`[CirclesStore] circle ${circleId}: ${MAX_BACKFILL_IDS} admissions signed for ${uid.slice(0, 8)} and none stored; not signing more`);
          continue;
        }
        let signed: SignedStatement;
        try {
          signed = signAdmission({
            circleId,
            signerUserId: device.me,
            atVersion: device.activeVersion as number,
            subjectUserId: b.userId,
            subjectSharingKeyHex: b.keys.sharingKeyHex,
            subjectSigningKeyHex: b.keys.signingKeyHex,
          });
        } catch (e) {
          console.warn('[CirclesStore] could not sign an admission:', errorLine(e));
          break;
        }
        // Kept before it goes out: every statement signed here must be known here.
        const statementId = idKey(signed.statement.statementId);
        updateCircleTrust(device.me, circleId, (t) => {
          t.backfillIds[uid] = [...(t.backfillIds[uid] ?? []), statementId].slice(-MAX_BACKFILL_IDS);
        });
        if (!trustPersisted(device.me, circleId)) break;
        const res = await apiPut(`/api/v1/circles/${circleId}/members/${b.userId}/statement`, {
          statement: signed.statementHex,
          statement_signature: signed.signatureHex,
          ...(signed.signatureMldsaHex ? { statement_signature_mldsa: signed.signatureMldsaHex } : {}),
        });
        // Once each: a refusal (their keys moved on meanwhile) is not retried.
        if (isApiSuccess(res) || res?.status === 400 || res?.status === 403 || res?.status === 404) {
          updateCircleTrust(device.me, circleId, (t) => {
            if (!t.backfilled.includes(b.userId)) t.backfilled.push(b.userId);
          });
        }
        if (isApiSuccess(res)) console.info(`[CirclesStore] circle ${circleId}: vouched for ${b.userId.slice(0, 8)}, who joined before signed invitations`);
      }
    } finally {
      actingOn.delete(circleId);
    }
    return delivered;
  };

  /**
   * The invitation's key is a delivery. On a circle with refresh records an
   * invitation (or a renewal) carries the key only when its invitee is eligible
   * by this browser's own fresh invitation: this account is an owner or admin
   * in the chain, and this browser holds the version it signs at, in use.
   * Otherwise it goes without a key; the invitee waits. Without records: when
   * the key in use is still the version it signs at. With no account's records
   * wired, no key (fail closed).
   */
  const invitationCarriesKey = (circleId: string, me: string, version: number): boolean => {
    const records = refreshRecords();
    if (!records) return false;
    // The wrap takes the key in use, labelled `version`: only when they are the
    // same (on any circle the version in use can move while the address is
    // looked up).
    const inUse = hasCircleKeyInUse(circleId) && getActiveKeyVersion(circleId) === version;
    const kind = records.sealingDecision(circleId).kind;
    if (kind === 'legacy') return inUse;
    if (kind === 'unknown') return false;
    const mine = records.chainRole(circleId, me);
    return (mine === 'owner' || mine === 'admin') && inUse;
  };

  /**
   * Signatures no one decides now: on a circle with refresh records the
   * backfill signs an admission for `userId` only while the chain counts them,
   * only as an owner or admin in the chain, and never while the circle waits
   * (forked, or nothing accepted to seal under); behind is
   * `mayActForCircle`'s. On a circle this load's import hasn't decided,
   * nobody; on one without records, the rules for such circles. With no
   * account's records wired, nobody (fail closed).
   */
  const backfillFollowsChain = (circleId: string, me: string, userId: string): boolean => {
    const records = refreshRecords();
    if (!records) return false;
    const kind = records.sealingDecision(circleId).kind;
    if (kind === 'legacy') return true;
    if (kind === 'unknown' || records.sealingVersion(circleId) === null) return false;
    const mine = records.chainRole(circleId, me);
    return (mine === 'owner' || mine === 'admin') && records.chainRole(circleId, userId) !== undefined;
  };

  /**
   * A signature for `userId` that the person decided on is not made when the
   * chain's last word on them is a counting removal in a record above
   * `decidedAt`, the version this browser had accepted when the person
   * decided. 'unknown': this load's records can't tell yet, or no account's
   * records are wired (fail closed); it waits. Read right before the
   * signature, after the version it signs at: a removal accepted while that
   * version was read is seen.
   */
  const removedAfter = (circleId: string, userId: string, decidedAt: number): boolean | 'unknown' => {
    const records = refreshRecords();
    if (!records) return 'unknown';
    const kind = records.sealingDecision(circleId).kind;
    if (kind === 'legacy') return false;
    if (kind === 'unknown') return 'unknown';
    const said = records.removedAbove(circleId, userId, decidedAt);
    return said === undefined ? 'unknown' : said;
  };

  /** A kept change's `decidedAtVersion` (none kept: 0, so every removal counts as after it). */
  const decidedAtOf = (c: PendingChange): number => {
    const decided = Number(c.inputs.decidedAtVersion);
    return Number.isInteger(decided) && decided > 0 ? decided : 0;
  };

  /** The re-check's form: a kept change that would sign for `userId` ends when they were removed since. */
  const removedSinceDecided = (c: PendingChange, userId: string): boolean | 'unknown' =>
    removedAfter(c.circleId, userId, decidedAtOf(c));

  /**
   * The version this browser seals under now: taken when the person decides,
   * before anything is awaited, and kept with a change as the one the person
   * decided at.
   */
  const decidedAtNow = (circleId: string): number => getActiveKeyVersion(circleId) ?? 0;

  /**
   * Read a circle's complete roster, confirm it, and act on it (deliveries,
   * backfill). Resolves with whether the roster was read in full and whether
   * anybody besides this user is confirmed here: false means nothing can be
   * confirmed yet, so a first key may be taken on trust once.
   */
  const confirmCircleRoster = async (circleId: string): Promise<{ complete: boolean; anchored: boolean }> => {
    const roster = await fetchFullRoster(circleId);
    if (!roster) return { complete: false, anchored: false };
    const pass = confirmRoster(circleId, roster);
    if (!pass) return { complete: false, anchored: false };
    void actOnPass(pass);
    return { complete: true, anchored: pass.result.anchored };
  };

  /**
   * The first key for a circle came from `senderUserId` on trust, because
   * nothing here could be confirmed: anchor on them (approve and pin the
   * keys the roster lists for them), so the circle is confirmed from here
   * on.
   */
  const anchorOnFirstKey = (circleId: string, senderUserId: string | undefined): void => {
    const me = canonicalIdOrNull(getCurrentUserId());
    const sender = canonicalIdOrNull(senderUserId);
    if (!me || !sender || sender === me) return;
    const entry = lastPass.get(circleId)?.entries.find((e) => e.userId === sender);
    if (!entry?.keys) return;
    try {
      const check = checkMemberKeys(circleId, sender, entry.keys.sharingKeyHex, entry.keys.signingKeyHex);
      if (check.state !== 'NewPinning' && check.state !== 'Matched') return;
      pinMemberKeys(circleId, sender, entry.keys.sharingKeyHex, entry.keys.signingKeyHex);
      updateCircleTrust(me, circleId, (t) => recordApproval(t, sender, { origin: 'first-key' }));
      console.warn(`[CirclesStore] circle ${circleId}: nothing here could be confirmed, so the first key was taken on trust from ${sender.slice(0, 8)}`);
    } catch (e) {
      console.warn('[CirclesStore] could not anchor on the first key:', errorLine(e));
    }
  };

  /** Access requests filed by this page, by circle → when (ms). */
  const accessRequestedAt = new Map<string, number>();
  const ACCESS_REQUEST_BACKOFF_MS = 10 * 60 * 1000;

  /**
   * This browser cannot use its copy of a circle's key (refused, unreadable, or
   * behind): ask the other members' apps for a fresh one. At most once per
   * circle per 10 minutes; the server ignores repeats inside that too.
   */
  const requestAccess = async (circleId: string): Promise<void> => {
    const last = accessRequestedAt.get(circleId) ?? 0;
    if (Date.now() - last < ACCESS_REQUEST_BACKOFF_MS) return;
    accessRequestedAt.set(circleId, Date.now());
    try {
      const res = await apiPost(`/api/v1/circles/${circleId}/access/request`);
      if (!isApiSuccess(res)) console.info(`[CirclesStore] access request for ${circleId} not filed: ${res.error}`);
    } catch (e) {
      console.info(`[CirclesStore] access request for ${circleId} failed:`, errorLine(e));
    }
  };

  /** When each circle's roster was last confirmed by the sweep below. */
  const lastConfirmedAt = new Map<string, number>();
  const SWEEP_MIN_GAP_MS = 15_000;

  /**
   * A circle's records wait on a list no pass in this load has judged (a
   * circle just joined, say): judge it now, as the sweep would, at most
   * once per gap.
   */
  const judgeRosterForRecords = (circleId: string): void => {
    // A pass ran in this load: the records wait on something else (this
    // account's real signing key, say), which another pass won't bring.
    if (lastPass.has(circleId)) return;
    const seen = lastConfirmedAt.get(circleId);
    if (seen !== undefined && Date.now() - seen < SWEEP_MIN_GAP_MS) return;
    lastConfirmedAt.set(circleId, Date.now());
    void confirmCircleRoster(circleId).catch((e) => console.warn(`[CirclesStore] the roster pass for ${circleId} failed:`, errorLine(e)));
  };

  /**
   * Keep every circle's membership current from the circle list the page
   * polls: each circle once per page load, and again whenever the server says
   * a member is owed the key or a refresh is pending. This is what lets a
   * newcomer in within a minute with the owner's device off: the web gets no
   * push for it, so the list's `delivery_needed` is its wake-up.
   */
  const syncMembership = async (list: Circle[]): Promise<void> => {
    for (const c of list) {
      // One of our invitations has a renewal requested: ask "Is this
      // really {email}?" (nothing is signed until the answer).
      if (c.invitesNeedRenewal) void askAboutRenewals(c.id).catch(() => 0);
      const seen = lastConfirmedAt.get(c.id);
      const due = seen === undefined || c.deliveryNeeded || c.keyRotationNeeded;
      if (!due || (seen !== undefined && Date.now() - seen < SWEEP_MIN_GAP_MS)) continue;
      lastConfirmedAt.set(c.id, Date.now());
      try {
        await confirmCircleRoster(c.id);
      } catch (e) {
        console.warn(`[CirclesStore] membership sync for ${c.id} failed:`, errorLine(e));
      }
    }
  };

  /**
   * Fetch members of a circle, confirming the roster as it arrives: only
   * members this browser confirms are listed.
   */
  const fetchMembers = async (circleId: string): Promise<CircleMember[]> => {
    try {
      const memberItems = await fetchFullRoster(circleId);
      if (!memberItems) {
        console.error(`Failed to fetch members for circle ${circleId}`);
        return [];
      }

      const currentUserId = getCurrentUserId();
      const pass = confirmRoster(circleId, memberItems);
      if (pass) void actOnPass(pass);
      const view = membershipView(circleId);
      const memberList: CircleMember[] = memberItems
        .filter((m) => !view || view.shown.has(rowId(m) ?? ''))
        .map((m) => {
          const userId = rowId(m) ?? m.user_id ?? m.id ?? '';
          return {
            id: userId,
            name: memberDisplayName(circleId, m),
            lastSeen: m.last_seen || 'Unknown',
            isOnline: m.is_online || false,
            role: (m.role as 'owner' | 'admin' | 'member') || 'member',
            sharingPublicKey: m.sharing_public_key,
            signingPublicKey: m.signing_public_key,
            wrapSignature: m.wrap_signature,
            canRotateKeys: m.can_rotate_keys ?? false,
          };
        });

      // Update `canRotateKeys` on the matching circle from the current user's row.
      if (currentUserId) {
        const me = memberList.find(m => m.id === canonicalIdOrNull(currentUserId));
        if (me) {
          setCircles((prev) => prev.map(c => c.id === circleId ? { ...c, canRotateKeys: me.canRotateKeys ?? c.isOwner } : c));
        }
      }

      setMembers(memberList);
      return memberList;
    } catch (err) {
      console.error('[CirclesStore] fetchMembers error:', errorLine(err));
      return [];
    }
  };

  /**
   * Look up a circle's members for read-only display, e.g. attributing a
   * shared destination to its creator. Unlike [fetchMembers] this has no side
   * effects (no TOFU pinning, no global members/circles signal writes), so it
   * can be called for an arbitrary circle without clobbering the app's
   * currently-selected-circle member list.
   */
  const fetchMemberNames = async (circleId: string): Promise<{ id: string; name: string; sharing: SharingStatus }[]> => {
    try {
      const response = await apiGet<PaginatedResponse<MemberApiResponse>>(`/api/v1/circles/${circleId}/members`);
      if (!isApiSuccess(response)) return [];
      return (response.data.items || []).map((m) => ({
        id: m.user_id || m.id || '',
        name: memberDisplayName(circleId, m),
        // Whether their position is still coming (their destinations
        // say so).
        sharing: sharingStatusFromRoster(m),
      }));
    } catch (err) {
      console.error('[CirclesStore] fetchMemberNames error:', errorLine(err));
      return [];
    }
  };

  /**
   * A circle's members as this page shows them (the shown rows of its
   * membership view), for a dialog about a circle other than the map's: the
   * place dialog's Alert circle. No side effects, like fetchMemberNames; null
   * when the roster can't be read, or no pass has built the circle's view yet
   * (listing every roster row then could show someone this page would keep
   * out).
   */
  const readMemberNames = async (circleId: string): Promise<{ id: string; displayName: string; nameKnown: boolean }[] | null> => {
    try {
      const rows = await fetchFullRoster(circleId);
      if (!rows) return null;
      const view = membershipView(circleId);
      if (!view) return null;
      return rows
        // The name as the map's list shows it: opened here, else their plain
        // one, else the list's own "Member", translated (memberDisplayName's
        // fallback is English). Known only when opened here, as on the map.
        .map((m) => {
          const opened = openedMemberName(circleId, m);
          return { id: rowId(m) ?? '', displayName: opened ?? (m.display_name || m.name || appWords('circles.member')), nameKnown: opened !== null };
        })
        .filter((m) => m.id && view.shown.has(m.id));
    } catch (err) {
      console.error('[CirclesStore] readMemberNames error:', errorLine(err));
      return null;
    }
  };

  /**
   * Select a circle
   */
  const selectCircle = (circleId: string | null) => {
    setSelectedCircleId(circleId);
    if (circleId) {
      fetchMembers(circleId);
    } else {
      setMembers([]);
    }
  };

  /**
   * Get the currently selected circle
   */
  const selectedCircle = () => {
    const id = selectedCircleId();
    if (!id) return null;
    return circles().find((c) => c.id === id) || null;
  };

  /**
   * The circle as the server sees it right now: its current key version, why a
   * rotation is pending, and its sealed name. Read fresh for every rotation:
   * the optimistic lock (`expected_key_version`) and the key-chain link both
   * depend on it being current, and the store's copy lags by a poll.
   */
  const readCircleRow = async (circleId: string): Promise<CircleApiResponse | null> => {
    const res = await apiGet<PaginatedResponse<CircleApiResponse>>(`/api/v1/circles${sealAloneQuery()}`);
    if (!isApiSuccess(res)) return null;
    return circleRowsFromServer(res.data.items || [], 'the circle row').find((c) => c.id === circleId) ?? null;
  };

  /**
   * The circle's current key_version, as the server sees it.
   *
   * `circles()` lags the server by up to a poll, and the server rotates under
   * an optimistic lock (`UPDATE ... WHERE id = $1 AND key_version = $4`), so a
   * stale value makes the rotation miss. The server row wins; the store's copy
   * is only the fallback when the server cannot be read.
   */
  const currentKeyVersion = async (circleId: string, row?: CircleApiResponse | null): Promise<number> => {
    const fresh = row === undefined ? await readCircleRow(circleId) : row;
    if (typeof fresh?.key_version === 'number' && fresh.key_version > 0) return fresh.key_version;
    const local = circles().find(c => c.id === circleId)?.keyVersion;
    if (typeof local === 'number' && local > 0) return local;
    return 1;
  };

  /**
   * The circle's version when this browser may sign for it now (the key in
   * use, at the circle's current version), else null: behind. A button, not
   * the runner, first waits the short catch-up for a handover already on its
   * way.
   */
  const currentOrBehind = async (circleId: string, run?: RunContext): Promise<number | null> => {
    let version = await currentKeyVersion(circleId);
    if (hasCircleKeyInUse(circleId) && getActiveKeyVersion(circleId) === version) return version;
    if (run || !pendingChangesOn()) return null;
    if (!(await awaitCircleKey(circleId, catchUpDelays()))) return null;
    version = await currentKeyVersion(circleId);
    return hasCircleKeyInUse(circleId) && getActiveKeyVersion(circleId) === version ? version : null;
  };

  /** Who the server lists in a circle now (every page), or null when it can't be read (a runner's re-check). */
  const memberIdsNow = async (circleId: string): Promise<Set<string> | null> => {
    const roster = await fetchFullRoster(circleId);
    return roster ? new Set(roster.map((m) => idKey(m.user_id || m.id || '')).filter((id) => id.length > 0)) : null;
  };

  /** A "yes" kept here for this member: the same question isn't asked again meanwhile. */
  const keptYesFor = (circleId: string, userId: string): boolean =>
    pendingChangesStore
      .forCircle(circleId)
      .some((c) => (c.kind === 'letIn' || c.kind === 'promote') && idKey(String(c.inputs.userId)) === idKey(userId));

  /**
   * Re-seal a circle's name under a freshly generated rotation key.
   *
   * The plaintext is recovered from the server's current ciphertext, never from
   * a display name: a display name falls back to a placeholder whenever the key
   * could not be imported, so re-encrypting it would overwrite the real name
   * for good. Anything we cannot decrypt, we do not rewrite.
   *
   * Only a name that opens under the key in use, while that key is the version
   * the rotation replaces (`fromVersion`), is re-sealed: one sealed under an
   * older version (which a removed member still holds, and could have written)
   * is never carried under the new key. So an eject from below (the key in use
   * is below the circle's version) and a repair of a version rejected here
   * (never the key in use) go without the name.
   *
   * Returns `undefined` when the name cannot be recovered. Both rotate-keys and
   * eject-and-rotate take `encrypted_name` as optional, so omitting it leaves the
   * name sealed under the previous key: readable through the key chain, and
   * fixable by a later rename. That is the recoverable failure; writing a
   * placeholder over it is not.
   */
  const reEncryptCircleName = async (
    circleId: string,
    newKeyId: string,
    fromVersion: number,
    row?: CircleApiResponse | null,
  ): Promise<{ nonce: string; ciphertext: string } | undefined> => {
    try {
      const fresh = row === undefined ? await readCircleRow(circleId) : row;
      // A name Pingolin hid stays where it is until the owner renames the circle: never carried under a new key.
      if (fresh?.name_withheld) return undefined;
      const sealed = fresh?.encrypted_name;
      if (!sealed) return undefined;
      const plaintext = decryptCircleFieldInUse(
        circleId,
        fromVersion,
        { nonce: sealed.nonce, ciphertext: sealed.ciphertext },
        'name',
      );
      return encryptDataV2(newKeyId, plaintext, 'name');
    } catch (err) {
      console.warn(
        `[CirclesStore] Could not re-seal the name for circle ${circleId} — leaving it under the previous key:`,
        errorLine(err),
      );
      return undefined;
    }
  };

  /**
   * Everything both rotation paths must establish before minting a key: a
   * signer the other devices can verify, a user id to keep our own slot on our
   * own key, and proof that the key this browser holds is the circle's current
   * one. Rotating from a stale key would seal it into the chain under the wrong
   * version label.
   */
  const rotationPreconditions = (circleId: string, currentVersion: number): string => {
    const senderUserId = getCurrentUserId();
    // Fail closed: the self-slot protection keys on `member.user_id ===
    // senderUserId`. A falsy senderUserId matches no row, so the self slot
    // would silently fall back to the server-supplied sharing key, exactly the
    // substitution the self-wrap guards against.
    if (!senderUserId) throw new Error('Cannot rotate: no current user id, refusing rotation');
    // Who gets the new key is what the trust records say: not while they can't
    // be read or kept here. It waits for a sign-in.
    if (trustStrict(senderUserId, circleId)) throw new Error(syncErrorText());
    // A wrap signed with the stand-in key is refused by every member who pinned
    // us, which would lock them out of the new key.
    if (!hasAuthoritativeSigningKey()) throw new Error(ROTATION_NEEDS_REAL_SIGNING_KEY);
    const held = getActiveKeyVersion(circleId);
    if (held !== currentVersion) {
      // Behind the circle: the page catches up on its own clock (the circle
      // poll imports the current key), and nothing asks anyone to reload.
      console.info(`[CirclesStore] not rotating ${circleId}: this browser holds v${held ?? 'none'}, the circle is at v${currentVersion}`);
      throw new Error(WAITING_TO_SYNC);
    }
    return senderUserId;
  };

  const wrapFor = (
    tempId: string,
    circleId: string,
    senderUserId: string,
    userId: string,
    keys: MemberKeys | null,
    newVersion: number,
  ) => {
    // Our own slot is wrapped to our locally-held public key, never the
    // server-supplied one: an attacker who substitutes only our key would
    // otherwise receive the new circle key. getMyPublicKeyHex throws if our key
    // is unavailable, and the rotation then aborts (fail closed). Everyone else
    // gets the keys this browser confirmed for them, never the server's latest
    // word. Canonical on both sides: a roster that spells this account
    // otherwise still wraps its slot to its own key.
    const selfId = canonicalIdOrNull(senderUserId);
    const self = selfId !== null && canonicalIdOrNull(userId) === selfId;
    if (!self && !keys) throw new Error(`no confirmed keys for ${userId}`);
    return wrapCircleKeyForMember(tempId, self ? getMyPublicKeyHex() : keys!.sharingKeyHex, {
      senderUserId,
      recipientUserId: userId,
      recipientSigningPubkeyHex: self ? undefined : keys!.signingKeyHex,
      keyVersion: newVersion,
      domain: DOMAIN_ROTATION_MEMBER_WRAP,
      // The new key is held under the temp id; the signature must bind the
      // real circle, or it verifies for nobody.
      signCircleId: circleId,
    });
  };

  /** What the ML-DSA pin pass reads and writes (lib/mldsaPinPass). */
  const mldsaPinPassDeps: MlDsaPinPassDeps = {
    fetchListed: async (circleId) => {
      const res = await apiGet<MemberKeyInfo[]>(`/api/v1/circles/${circleId}/member-public-keys?include_mldsa=1`);
      if (!isApiSuccess(res) || !res.data) throw new Error('member public keys not listed');
      return res.data;
    },
    // Read when a pass runs, not when the store is made (tests mock lib/crypto by name).
    pinnedKey: (circleId, userId) => getPinnedMldsaKey(circleId, userId),
    pin: (circleId, userId, served) => pinMemberMldsaKey(circleId, userId, served),
    // Members' post-quantum-only statements, verified under their pins and kept.
    kept: (circleId, userId) => memberPqOnly(circleId, userId).state,
    keep: (circleId, userId, served) => keepMemberPqOnly(circleId, userId, served),
    canonical: (id) => canonicalIdOrNull(id),
    now: () => Date.now(),
    asked: new Map(),
  };

  const fetchMemberKeys = async (circleId: string): Promise<MemberKeyInfo[]> => {
    const res = await apiGet<MemberKeyInfo[]>(`/api/v1/circles/${circleId}/member-public-keys`);
    if (!isApiSuccess(res) || !res.data) throw new Error('Failed to fetch member public keys');
    // Canonical ids, as the roster pass and this account's own id are: one
    // that isn't a UUID stays as sent, matches nobody, and is left pending.
    return res.data.map((m) => ({ ...m, user_id: canonicalIdOrNull(m.user_id) ?? m.user_id }));
  };

  /**
   * The ML-DSA code, loaded before a write that seals, so the seal's signature goes as a pair.
   * Should it not load, a member's seal goes with its Ed25519 half alone, and this account's
   * own copy goes unsealed (lib/crypto `sealCircleKeyForMember`).
   */
  const loadMlDsa = async (): Promise<void> => {
    try {
      await ensureMlDsa();
    } catch (e) {
      console.warn('[CirclesStore] ML-DSA code not loaded; members\' seals go with their Ed25519 half alone, our own copy unsealed:', errorLine(e));
    }
  };

  /**
   * Post-quantum writers: the members' listed X-Wing keys by id; null when the list can't be
   * had: the classical wraps then go alone, and a member held to seals gets no copy. Read
   * whatever this browser's writer switch says: the switch is asked per member
   * (`sealFields`), because a member held to seals is sealed to either way (the writers'
   * rule).
   */
  const memberKemKeys = async (circleId: string, listed?: MemberKeyInfo[]): Promise<Map<string, MemberKeyInfo> | null> => {
    // The seals these keys are for go with their ML-DSA halves.
    await loadMlDsa();
    try {
      const list = listed ?? await fetchMemberKeys(circleId);
      // Members with an X-Wing key to seal to, and any member the list says no classical copy is
      // taken for from this account: with no key to seal to they get no copy, and the writer has
      // to know that rather than send a wrap the server refuses.
      return new Map(
        list.filter((m) => (m.kem_public_key && m.kem_key_signature) || m.no_classical_copy === true).map((m) => [idKey(m.user_id), m]),
      );
    } catch (e) {
      console.warn('[CirclesStore] no X-Wing keys for this change; classical wraps only:', errorLine(e));
      return null;
    }
  };

  /** A member entry's seal fields beside its classical wrap, or none (sealCircleKeyForMember). */
  const sealFields = (
    kems: Map<string, MemberKeyInfo> | null,
    heldUnder: string,
    circleId: string,
    senderUserId: string,
    userId: string,
    keys: MemberKeys | null,
    keyVersion: number | null | undefined,
    domain: string,
  ): SealFields => {
    if (!kems || typeof keyVersion !== 'number') return {};
    // This browser's switch turns nothing off for a member held to seals, or once this account
    // is held to pairs (pqSealWritersEnabled answers for that itself).
    if (!pqSealWritersEnabled() && !heldToSeals(kems, circleId, userId)) return {};
    const selfId = canonicalIdOrNull(senderUserId);
    const self = selfId !== null && canonicalIdOrNull(userId) === selfId;
    const listed = kems.get(idKey(userId));
    const sealed = sealCircleKeyForMember({
      heldUnder, circleId, senderUserId, recipientUserId: userId, keyVersion, domain, self,
      recipientSharingHex: keys?.sharingKeyHex, recipientSigningHex: keys?.signingKeyHex,
      recipientKemHex: listed?.kem_public_key, kemStatementSignatureHex: listed?.kem_key_signature,
    });
    return sealWireFields(sealed);
  };

  /**
   * Post-quantum: an invitation's seal beside its classical wrap, to the X-Wing key the
   * invitee's directory entry lists under a statement that verifies against the keys the wrap
   * went to. None when this page writes no seals, or the invitee published no key: the wrap
   * then goes alone.
   */
  const inviteeSealFields = (
    circleId: string, me: string, recipient: RecipientKeyLookup | null, keys: MemberKeys, keyVersion: number,
  ): SealFields => {
    if (!recipient?.userId || !recipient.kemPublicKey || !recipient.kemKeySignature) return {};
    if (!pqSealWritersEnabled() && !inviteeHeldToSeals(circleId, recipient)) return {};
    const sealed = sealCircleKeyForMember({
      heldUnder: circleId, circleId, senderUserId: me, recipientUserId: recipient.userId, keyVersion,
      domain: DOMAIN_CIRCLE_MEMBER_WRAP, self: false,
      recipientSharingHex: keys.sharingKeyHex, recipientSigningHex: keys.signingKeyHex,
      recipientKemHex: recipient.kemPublicKey, kemStatementSignatureHex: recipient.kemKeySignature,
    });
    return sealWireFields(sealed);
  };

  /** Whether `userId`'s copy goes as the seal alone: they read one, and this page writes them. */
  const readsAlone = (kems: Map<string, MemberKeyInfo> | null, userId: string): boolean =>
    pqSealAloneWritersEnabled() && ((kems?.get(idKey(userId))?.pq_reads ?? 0) & READS_SEAL_ALONE) !== 0;

  /**
   * The writers' rule for post-quantum-only accounts: whether the member is held to seals. By
   * what this browser has kept for the identity pinned now (a statement kept, or an entry it
   * cannot read), or by the list just served: its `pq_only` is unverified, and being stricter
   * on a server's word is safe. So is `no_classical_copy`, the server saying it would refuse a
   * classical copy for them from this account (the switch holds both ends: the member's
   * statement, or this account's own). Read when the copy is made, after the lookups.
   */
  const heldToSeals = (kems: Map<string, MemberKeyInfo> | null, circleId: string, userId: string): boolean => {
    const listed = kems?.get(idKey(userId));
    return listed?.pq_only === true || listed?.no_classical_copy === true || memberHeldToSeals(circleId, userId);
  };

  /** The same for an invitee: by the lookup's word, or by what is kept for a member invited again. */
  const inviteeHeldToSeals = (circleId: string, recipient: RecipientKeyLookup | null): boolean =>
    recipient?.pqOnly === true || recipient?.noClassicalCopy === true
    || (!!recipient?.userId && memberHeldToSeals(circleId, recipient.userId));

  /**
   * One member's copy as it goes on the wire, or null for none (lib/sealAlone `ruledCopyFields`):
   * the seal alone or nothing to a member held to seals, this account's own copy included once it
   * is held to pairs; from then on its seals go only signed by both halves. For anyone else,
   * alone for a reader of seals alone, else beside the wrap.
   */
  const memberCopy = <C extends object>(
    classical: C, seal: SealFields, kems: Map<string, MemberKeyInfo> | null, circleId: string, me: string, userId: string,
  ): (Partial<C> & SealFields) | null => {
    const senderHeld = ownHeldToPairs(me);
    const own = canonicalIdOrNull(me) !== null && canonicalIdOrNull(userId) === canonicalIdOrNull(me);
    return ruledCopyFields(classical, seal, {
      alone: readsAlone(kems, userId),
      recipientHeld: (own && senderHeld) || heldToSeals(kems, circleId, userId),
      senderHeld,
    });
  };

  /**
   * An invitation's or a renewal's copy under the same rule, in place in `body`: the seal alone
   * for an invitee who reads seals alone or is held to seals, a seal only with both halves once
   * this account is held to pairs, and no copy at all where the rule gives none (the invitee
   * then joins without one, and a member's app hands the key over).
   */
  const inviteCopyRuled = (body: Record<string, unknown>, circleId: string, me: string, recipient: RecipientKeyLookup | null): void => {
    const classical = {
      encrypted_circle_key: body.encrypted_circle_key, ephemeral_public_key: body.ephemeral_public_key, wrap_signature: body.wrap_signature,
    };
    const seal: SealFields = {
      pq_wrap: body.pq_wrap as string | undefined, pq_wrap_signature: body.pq_wrap_signature as string | undefined,
      pq_wrap_signature_mldsa: body.pq_wrap_signature_mldsa as string | undefined,
    };
    const copy = ruledCopyFields(classical, seal, {
      alone: pqSealAloneWritersEnabled() && ((recipient?.pqReads ?? 0) & READS_SEAL_ALONE) !== 0,
      recipientHeld: inviteeHeldToSeals(circleId, recipient),
      senderHeld: ownHeldToPairs(me),
    });
    for (const field of ['encrypted_circle_key', 'ephemeral_public_key', 'wrap_signature', 'pq_wrap', 'pq_wrap_signature', 'pq_wrap_signature_mldsa']) {
      delete body[field];
    }
    if (!copy) {
      console.info(`[CirclesStore] circle ${circleId}: the invitation goes without a key; only a seal may go and none could be made`);
      return;
    }
    for (const [field, value] of Object.entries(copy)) {
      if (value !== undefined) body[field] = value;
    }
  };

  /** The version a repair is due for, by circle: decided after each records import. */
  const repairsDue = new Map<string, VersionStatus>();

  /**
   * Removals this person made that the ledger couldn't keep (a write that
   * didn't hold): kept for this page, so its next record still names them
   * removed, never only departed.
   */
  const pageRemovals = new Map<string, LedgerRemoval[]>();

  /**
   * At every sweep: what only this page keeps, because the ledger's write
   * didn't hold, is written into the ledger once a write holds, so a reload
   * never loses it. A removal the ledger holds at that time or later is kept
   * already; a role change on the page is always the newest (a later write
   * that holds takes it off).
   */
  const keepPageLedger = (): void => {
    const me = getCurrentUserId();
    if (!me) return;
    for (const [id, removals] of [...pageRemovals]) {
      const left = removals.filter((r) => {
        const kept = readLedger(me, id)?.removals.some((k) => idKey(k.userId) === idKey(r.userId) && k.at >= r.at);
        return !kept && !noteRemoval(me, id, r.userId, r.at);
      });
      if (left.length) pageRemovals.set(id, left);
      else pageRemovals.delete(id);
    }
    for (const [id, roles] of [...pageRoleChanges]) {
      for (const [uid, role] of [...roles]) if (noteRoleChange(me, id, uid, role)) roles.delete(uid);
      if (!roles.size) pageRoleChanges.delete(id);
    }
    for (const [id, handOver] of [...pageHandOvers]) {
      if (noteHandOver(me, id, handOver.target, handOver.version)) pageHandOvers.delete(id);
    }
  };

  /** This person changed their mind (a re-invite or a let-in at `decidedAt`): a page-kept removal made before it goes. */
  const clearPageRemoval = (circleId: string, userId: string, decidedAt: number): void => {
    const id = idKey(circleId);
    // Taking a removal back admits the member again: only an account that is surely theirs does it.
    const left = (pageRemovals.get(id) ?? []).filter((r) => !(sameId(r.userId, userId) && r.at < decidedAt));
    if (left.length) pageRemovals.set(id, left);
    else pageRemovals.delete(id);
  };

  /**
   * Role changes this person made that the ledger couldn't keep (a write that
   * didn't hold): kept for this page, by circle and member, so its next record
   * still carries them (as `pageRemovals`).
   */
  const pageRoleChanges = new Map<string, Map<string, ChainRole>>();

  /**
   * The role changes this person made that no record of this browser's carries
   * yet, by member (lower case), the ledger's and this page's: null while the
   * ledger can't be read (no key change is planned then).
   */
  const ownRoleChanges = (me: string, circleId: string): Map<string, ChainRole> | null => {
    const ledger = readLedger(me, circleId);
    if (!ledger) return null;
    const changes = new Map(Object.entries(ledger.roles ?? {}));
    for (const [uid, role] of pageRoleChanges.get(idKey(circleId)) ?? []) changes.set(uid, role);
    return changes;
  };

  /**
   * This person gave a member a role on the server, on a circle whose records
   * may carry it: kept (for this page when the ledger can't keep it), and the
   * chain owner's browser writes it in its next record (the sweep's
   * `roleChangesDue`).
   */
  const noteOwnRoleChange = (circleId: string, userId: string, role: ChainRole): void => {
    const me = getCurrentUserId();
    if (!me) return;
    const id = idKey(circleId);
    const uid = idKey(userId);
    const onPage = pageRoleChanges.get(id) ?? new Map<string, ChainRole>();
    if (noteRoleChange(me, circleId, uid, role)) {
      onPage.delete(uid);
    } else {
      console.warn(`[CirclesStore] circle ${circleId}: a role change wasn't kept in the ledger; this page keeps it`);
      onPage.set(uid, role);
    }
    if (onPage.size) pageRoleChanges.set(id, onPage);
    else pageRoleChanges.delete(id);
  };

  /**
   * These role changes, by member and role, are written in a record the server
   * took, or never can be from here: each leaves this page and the ledger only
   * while they still hold that same role (a "Remove admin" made while the
   * promotion's record was on its way stays owed).
   */
  const settleOwnRoleChanges = (me: string, circleId: string, changes: Array<[string, ChainRole]>): void => {
    if (changes.length === 0) return;
    const onPage = pageRoleChanges.get(idKey(circleId));
    if (onPage) {
      for (const [uid] of settledAtTake(changes, onPage)) onPage.delete(idKey(uid));
      if (onPage.size === 0) pageRoleChanges.delete(idKey(circleId));
    }
    if (!settleRoleChanges(me, circleId, changes)) {
      console.warn(`[CirclesStore] circle ${circleId}: the ledger's role changes could not be settled after a record`);
    }
  };

  /**
   * The listed members the record this browser's next record goes on names
   * whom the chain doesn't count here: the rejected tip's newcomers, not
   * eligible or unmatched (the report has no id for the unmatched ones).
   */
  const uncountedNamedOf = (circleId: string, listed: ListedMember[]): string[] => {
    const records = refreshRecords();
    if (!records) return [];
    return records.namedByTip(circleId, listed)
      .filter((uid) => records.chainRole(circleId, uid) === undefined)
      .map((uid) => idKey(uid));
  };

  /**
   * After a records import: the versions each circle's report rejected for
   * whom they include are remembered for the next pass, and the first one the
   * budget allows is due for a repair now (it was rejected on an earlier pass
   * too). Nothing while the ledger can't be read.
   */
  const noteRecordsImported = (reports: Map<string, RefreshRecordsReport>): void => {
    const me = getCurrentUserId();
    if (!me) return;
    const now = Math.floor(Date.now() / 1000);
    for (const [circleId, report] of reports) {
      const id = idKey(circleId);
      void emitSelfAdmissionIfDue(circleId, report.forked);
      // Eligibility can be read now, for the list the last pass judged.
      const lastOfCircle = lastPass.get(circleId) ?? lastPass.get(id);
      if (lastOfCircle) raiseLateJoinerQuestions(lastOfCircle);
      const before = readLedger(me, id);
      if (!before) {
        repairsDue.delete(id);
        continue;
      }
      const pass = lastPass.get(circleId) ?? lastPass.get(id);
      const uncounted = pass ? uncountedNamedOf(id, membersOfPass(pass)) : [];
      const due = report.forked ? undefined : repairable(report.versions).find((v) => mayRepair(v, before, now, uncounted));
      if (due) repairsDue.set(id, due);
      else repairsDue.delete(id);
      const seen = rejectedSeenAfter(report.versions);
      if (seen.join(',') !== before.rejectedSeen.join(',')) updateLedger(me, id, (c) => { c.rejectedSeen = seen; });
    }
  };

  /**
   * This account's own admission, per circle, with its retry rule: `done` at a
   * key version (a 200); `forbidden` at a key version and listed role (a 403);
   * the last failed attempt (any other answer, or none, is tried again at most
   * once per 10 minutes). Kept per account in the browser; this page keeps it
   * only when the browser can't.
   */
  interface SelfAdmissionState { done?: number; forbidden?: { version: number; role: string }; triedAt?: number }
  const SELF_ADMISSION_SENT = 'pingolin.self_admission_sent.';
  const SELF_ADMISSION_RETRY_MS = 10 * 60_000;
  const selfAdmissionsHere = new Map<string, SelfAdmissionState>();
  const selfAdmissionsInFlight = new Set<string>();

  const selfAdmissionOf = (me: string, circleId: string): SelfAdmissionState => {
    const here = selfAdmissionsHere.get(`${idKey(me)}:${idKey(circleId)}`);
    if (here) return here;
    try {
      const raw = localStorage.getItem(`${SELF_ADMISSION_SENT}${idKey(me)}`);
      const kept: unknown = raw ? JSON.parse(raw) : null;
      const st = kept && typeof kept === 'object' && !Array.isArray(kept) ? (kept as Record<string, unknown>)[idKey(circleId)] : undefined;
      if (!st || typeof st !== 'object') return {};
      const { done, forbidden, triedAt } = st as SelfAdmissionState;
      return {
        ...(typeof done === 'number' ? { done } : {}),
        ...(forbidden && typeof forbidden.version === 'number' && typeof forbidden.role === 'string' ? { forbidden } : {}),
        ...(typeof triedAt === 'number' ? { triedAt } : {}),
      };
    } catch {
      return {};
    }
  };

  const keepSelfAdmission = (me: string, circleId: string, state: SelfAdmissionState): void => {
    const key = `${SELF_ADMISSION_SENT}${idKey(me)}`;
    try {
      const raw = localStorage.getItem(key);
      const parsed: unknown = raw ? JSON.parse(raw) : {};
      const kept = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
      const text = JSON.stringify({ ...kept, [idKey(circleId)]: state });
      localStorage.setItem(key, text);
      if (localStorage.getItem(key) === text) {
        selfAdmissionsHere.delete(`${idKey(me)}:${idKey(circleId)}`);
        return;
      }
    } catch {
      // Not kept in the browser: this page keeps it.
    }
    selfAdmissionsHere.set(`${idKey(me)}:${idKey(circleId)}`, state);
  };

  /**
   * After this account's password reset, the circle's records name it with
   * other keys, so its own row isn't eligible and its builder refuses every
   * key change. As an owner or admin the page then signs an admission of its
   * current keys with its current signing key, at the circle's current
   * version, and stores it; its own row carries it only once a member read
   * serves it. Due only when the records say the own row isn't eligible (not
   * known yet is never due), the server lists this account owner or admin,
   * and its key in use is the circle's version. The retry rule as above.
   */
  const emitSelfAdmissionIfDue = async (circleId: string, forked = false): Promise<void> => {
    // The admission's signature goes as a pair: the ML-DSA code first, so every check below
    // runs with nothing awaited up to the signature.
    await loadMlDsa();
    const id = idKey(circleId);
    const me = canonicalIdOrNull(getCurrentUserId());
    const pass = lastPass.get(circleId) ?? lastPass.get(id);
    if (!me || !pass || selfAdmissionsInFlight.has(id)) return;
    const role = pass.device.myRole;
    if (!isOwnerOrAdmin(role) || !hasAuthoritativeSigningKey()) return;
    const version = pass.device.circleVersion;
    // Behind, the server would refuse it (it takes only the circle's current version).
    if (getActiveKeyVersion(circleId) !== version) return;
    const state = selfAdmissionOf(me, id);
    if (state.done === version) return;
    if (state.forbidden && state.forbidden.version === version && state.forbidden.role === role) return;
    if (state.triedAt !== undefined && Date.now() - state.triedAt < SELF_ADMISSION_RETRY_MS) return;
    if (ownRowE(pass, forked) !== 'not') return;
    const keys = myKeysFor(pass.entries, me);
    if (!keys) return;
    selfAdmissionsInFlight.add(id);
    const tried = { ...state, triedAt: Date.now() };
    keepSelfAdmission(me, id, tried);
    try {
      const signed = signAdmission({
        circleId,
        signerUserId: me,
        atVersion: version,
        subjectUserId: me,
        subjectSharingKeyHex: keys.sharingKeyHex,
        subjectSigningKeyHex: keys.signingKeyHex,
      });
      const res = await withRetries(() => apiPut(`/api/v1/circles/${circleId}/members/${me}/statement`, {
        statement: signed.statementHex,
        statement_signature: signed.signatureHex,
        ...(signed.signatureMldsaHex ? { statement_signature_mldsa: signed.signatureMldsaHex } : {}),
      }));
      if (isApiSuccess(res)) {
        keepSelfAdmission(me, id, { done: version });
        console.info(`[CirclesStore] circle ${circleId}: this account's admission of its current keys is stored at v${version}`);
        // Served, never assumed: a member read brings it to the own row.
        void confirmCircleRoster(circleId).catch((e) => console.warn(`[CirclesStore] the roster pass for ${circleId} failed:`, errorLine(e)));
      } else if (res.status === 403) {
        // Not an owner or admin on the server: not again until the role or the version changes.
        keepSelfAdmission(me, id, { forbidden: { version, role } });
        console.warn(`[CirclesStore] circle ${circleId}: this account's admission of its current keys was refused (403)`);
      } else {
        console.warn(`[CirclesStore] circle ${circleId}: this account's admission of its current keys wasn't stored (${res.status} ${res.errorCode ?? ''}); tried again in 10 minutes`);
      }
    } catch (e) {
      console.warn(`[CirclesStore] circle ${circleId}: this account's admission of its current keys wasn't sent; tried again in 10 minutes:`, errorLine(e));
    } finally {
      selfAdmissionsInFlight.delete(id);
    }
  };

  /** Whether a repair of the circle is due here: the caller decides who may make it. */
  const repairDue = (circleId: string): boolean => repairsDue.has(idKey(circleId));

  /**
   * Whether this person's removals the chain doesn't carry yet call for this
   * browser's next record of the circle, whatever the server's flag says:
   * some stand, and this account is an owner or admin in the chain, which
   * counts one of them still.
   */
  const removalsOwed = (circleId: string): boolean => {
    const me = getCurrentUserId();
    const records = refreshRecords();
    if (!me || !records || rotationMode(circleId) !== 'recorded' || !removesInTheChain(circleId, me)) return false;
    const ledger = readLedger(me, circleId);
    const removals = [...(ledger?.removals ?? []), ...(pageRemovals.get(idKey(circleId)) ?? [])];
    return !!ledger && removals.some((r) => records.chainRole(circleId, r.userId) !== undefined);
  };

  /**
   * Whether a role this person gave as the chain's owner calls for this
   * browser's next record of the circle (the owner rotates right after a
   * promotion or demotion, or at its next rotation while it can't):
   * lib/ownerRoleChanges `roleChangesDueFor`. For a member the chain counts,
   * any role it doesn't show; for one it never named (everyone who joined
   * after its last record), a promotion, once they are eligible (the
   * promotion's own admission) and the list shows their keys: the record then
   * names them included, as admin (as track-ios records it at once). Never on
   * a browser whose account isn't the chain's owner: those changes stay the
   * server's (ownership claims), and its next record lets them go.
   */
  const roleChangesDue = (circleId: string): boolean => {
    const me = getCurrentUserId();
    const records = refreshRecords();
    if (!me || !records || rotationMode(circleId) !== 'recorded') return false;
    const owed = ownRoleChanges(me, circleId);
    if (!owed || owed.size === 0) return false;
    const pass = lastPass.get(circleId) ?? lastPass.get(idKey(circleId));
    let eligible = new Set<string>();
    if (pass) {
      try {
        const answer = records.refreshEligibility(circleId, membersOfPass(pass), 'include', Math.floor(Date.now() / 1000));
        if (answer.ok) eligible = new Set(answer.members.filter((e) => e.eligible).map((e) => idKey(e.userId)));
      } catch {
        // Eligibility can't be read now: no never-named member is due.
      }
    }
    const listed = new Map((pass?.entries ?? []).map((e) => [e.userId, e]));
    return roleChangesDueFor({
      myChainRole: records.chainRole(circleId, me),
      owed,
      members: [...owed.keys()].map((uid) => ({
        userId: uid,
        listed: listed.has(idKey(uid)),
        hasKeys: !!listed.get(idKey(uid))?.keys,
        eligible: eligible.has(idKey(uid)),
        chainRole: records.chainRole(circleId, uid),
      })),
    });
  };

  /**
   * Whether a role this person gives in the circle can reach its records: on a
   * circle with records only the chain's owner writes roles, so a browser that
   * isn't (a claimant, an owner only on the server's word) isn't offered role
   * changes as if they would take effect.
   */
  const roleChangesTakeEffect = (circleId: string): boolean => {
    const mode = rotationMode(circleId);
    if (mode === 'legacy') return true;
    // While this load hasn't decided: a change made now would stay the server's
    // while the chain kept the old role, as iOS's `.wait`.
    if (mode === 'wait') return false;
    const me = getCurrentUserId();
    return !!me && refreshRecords()?.chainRole(circleId, me) === 'owner';
  };

  /**
   * Whether an invitation this person signs counts in the circle (iOS
   * `invitesTakeEffect`). On a circle with records an invitation counts only
   * when an owner or admin in its chain signed it (refreshRules
   * `invitationSignerNotChainAdmin`), and deliveries and the backfill follow
   * the chain, so an admin only on the server's word would invite someone no
   * app ever hands the key. Without records the roster decides; while this load
   * hasn't decided, nobody is invited from here.
   */
  const invitesTakeEffect = (circleId: string): boolean => {
    const mode = rotationMode(circleId);
    if (mode === 'legacy') return true;
    if (mode === 'wait') return false;
    const me = getCurrentUserId();
    return !!me && removesInTheChain(circleId, me);
  };

  /**
   * Before a role change on the server: on a circle whose records may carry it
   * (not one this load found without records, whose transition takes the
   * list's roles), the change must be kept here to reach them, so nothing is
   * signed or sent while the ledger can't be read.
   */
  const roleChangeKeepable = (circleId: string): boolean => {
    if (rotationMode(circleId) === 'legacy') return true;
    const me = getCurrentUserId();
    return !!me && readLedger(me, circleId) !== null;
  };

  /** After the server took a role change: kept for the circle's records (none on a circle without records). */
  const roleChanged = (circleId: string, userId: string, role: ChainRole): void => {
    if (rotationMode(circleId) === 'legacy') return;
    noteOwnRoleChange(circleId, userId, role);
  };

  /**
   * How this browser changes a circle's key now. `legacy`: this load's import
   * found no records (a change without one); `recorded`: it has records, so
   * every key change carries one (the server refuses one without:
   * `key_refresh_record_required`); `wait`: this load hasn't decided yet, or no
   * account's records are wired, so nothing is changed here.
   */
  const rotationMode = (circleId: string): 'legacy' | 'recorded' | 'wait' => {
    const kind = refreshRecords()?.sealingDecision(circleId).kind;
    return kind === 'legacy' ? 'legacy' : kind === 'recorded' ? 'recorded' : 'wait';
  };

  /** A key change with its record, built: what it sends, and what it carries of this browser's ledger. */
  interface RecordedChange {
    built: BuiltRecord;
    tempCircleId: string;
    /** The ledger's removals (and this page's) when it was planned: each leaves once the server takes it. */
    carried: LedgerRemoval[];
    /** The role changes, by member and role (the ledger's and this page's), that leave once the server takes it. */
    rolesSettle?: Array<[string, ChainRole]>;
    /** The version this repairs, when it is a repair. */
    repairing?: VersionStatus;
    /** A repair's tip's listed names the chain doesn't count here (`uncountedNamedOf`): stops back-and-forth repairs. */
    uncountedNamed?: string[];
  }

  /** Whether this account may name anyone removed in the circle's records: an owner or admin in its chain. */
  const removesInTheChain = (circleId: string, me: string): boolean => {
    const role = refreshRecords()?.chainRole(circleId, me);
    return role === 'owner' || role === 'admin';
  };

  /**
   * This person's removals of the circle's members that still stand, judged
   * against the statements the pass read: null while the ledger can't be
   * read (nothing is planned then).
   */
  const standingRemovals = (circleId: string, me: string, pass: RosterPass): { standing: LedgerRemoval[]; all: LedgerRemoval[] } | null => {
    // A re-invite that ran out unused gives its removal back, unless the
    // member is on the complete list (they joined with it).
    const listedIds = new Set(pass.entries.map((e) => idKey(e.userId)));
    settleRunOut(me, circleId, pass.device.nowSecs, (uid) => listedIds.has(idKey(uid)));
    const ledger = readLedger(me, circleId);
    if (!ledger) return null;
    const all = [...ledger.removals, ...(pageRemovals.get(idKey(circleId)) ?? [])];
    const statements = new Map(pass.entries.map((e) => [e.userId, [e.invitation, ...(e.vouches ?? [])].filter((st): st is NonNullable<typeof st> => !!st)]));
    const standing = removalsStanding(all, me, circleId, statements, pass.trust.deadStatementIds,
      (statementHex, signatureHex, signatureMldsaHex) => hasAuthoritativeSigningKey()
        && verifyStatementHex(statementHex, signatureHex, getSigningPublicKeyHex(), signatureMldsaHex));
    return { standing, all };
  };

  /**
   * Plan and build a key change that carries its refresh record, from the
   * roster pass the change just ran: this account and the eligible members
   * included; the chain's other members, and the listed members a record
   * rejected here names, pending; the member an eject removes, and this
   * person's removals that still stand (when this account is an owner or admin
   * in the chain), named "removed" (or not at all, if the chain never counted
   * them), an eject's member passed off the list. The engine builds it and
   * checks it as every other device will. Null when it can't be built here
   * (the reason goes to the log only), and while this browser's ledger can't
   * be read; `leaveToAdmins`: a plain member's refresh that would leave anyone
   * listed pending is left to an owner or admin. The caller sends it, then
   * takes or deletes the new key under `tempCircleId`.
   */
  const prepareRecordedChange = (
    circleId: string,
    senderUserId: string,
    pass: RosterPass,
    opts: { eject?: string; leaveToAdmins?: boolean; repairing?: VersionStatus; handOverTo?: string } = {},
  ): RecordedChange | null => {
    const records = refreshRecords();
    if (!records) return null;
    const owed = standingRemovals(circleId, senderUserId, pass);
    if (!owed) {
      console.info(`[CirclesStore] circle ${circleId}: this browser's refresh ledger can't be read; no key change until it can`);
      return null;
    }
    // The eject's member is unlisted by it: an id that names no account is
    // refused, never compared as a string that matches nobody.
    const eject = opts.eject === undefined ? undefined : canonicalIdOrNull(opts.eject);
    if (eject === null) {
      console.warn(`[CirclesStore] circle ${circleId}: the member to remove names no account; no key change`);
      return null;
    }
    const passMembers = membersOfPass(pass);
    const listed = passMembers.map((m) => (idKey(m.userId) === eject ? { ...m, listed: false } : m));
    const answer = records.refreshEligibility(circleId, listed, 'include', pass.device.nowSecs);
    if (!answer.ok) {
      console.info(`[CirclesStore] circle ${circleId}: its records can't plan a key change here yet (${answer.reason})`);
      return null;
    }
    // Only an owner or admin in the chain names anyone removed; this person's
    // removals as a server-only admin are recorded as departures by whoever
    // rotates, and leave the ledger here with this change.
    const removing = new Set(removesInTheChain(circleId, senderUserId) ? owed.standing.map((r) => r.userId) : []);
    if (opts.eject) removing.add(opts.eject);
    const counted = new Map<string, ChainRole>();
    for (const uid of [...passMembers.map((m) => m.userId), ...removing]) {
      const role = records.chainRole(circleId, uid);
      if (role) counted.set(uid, role);
    }
    // The role changes this person made as the chain's owner are written with
    // this change; anyone else's stay the server's, and go with it.
    const myChainRole = records.chainRole(circleId, senderUserId);
    const chainOwner = myChainRole === 'owner';
    const roleChanges = ownRoleChanges(senderUserId, circleId) ?? new Map<string, ChainRole>();
    // An admin in the chain whom the list shows as the owner names itself owner
    // in the record that removes the chain's owner, or once no owner counts. A
    // claim the builder refuses (that owner's departure doesn't count yet) goes
    // without it, once, never looped.
    const claims = !opts.handOverTo && claimsOwner({ myChainRole, myListedRole: pass.device.myRole, removing, counted });
    const removesChainOwner = [...removing].some((uid) => [...counted].some(([id, role]) => role === 'owner' && idKey(id) === idKey(uid)));
    const listedIds = new Set(listed.filter((m) => m.listed).map((m) => idKey(m.userId)));
    // Removed too when the record this one goes on names them, counted or
    // not: never left to the departure fill.
    const tipNamed = records.tipNames(circleId, removing);
    const planFor = (claim: boolean) => rotationPlan({
      me: senderUserId,
      roster: listed.filter((m) => m.listed).map((m) => ({ userId: m.userId, role: m.listedRole ?? 'member', hasKeys: !!m.sharing && !!m.signing })),
      includable: answer.members.filter((e) => e.eligible).map((e) => e.userId),
      counted,
      removing,
      rejectedIncluded: records.namedByTip(circleId, listed),
      roleChanges: chainOwner ? roleChanges : undefined,
      claimsOwner: claim,
      handOverTo: opts.handOverTo,
      tipNamed,
    });
    let planned = planFor(claims);
    // A hand-over only to a member this record includes: on the complete
    // list, confirmed, with keys, and eligible.
    const handOverTo = opts.handOverTo === undefined ? undefined : idKey(opts.handOverTo);
    if (handOverTo && (!chainOwner || !planned.some((p) => idKey(p.userId) === handOverTo && p.state === 'included' && p.role === 'owner'))) {
      console.info(`[CirclesStore] circle ${circleId}: the member it would be handed to isn't included here (or this account isn't its records' owner): nothing is handed over`);
      return null;
    }
    if (opts.leaveToAdmins && !isOwnerOrAdmin(pass.device.myRole) && planned.some((e) => e.state === 'pending')) {
      console.info(`[CirclesStore] Refresh of ${circleId} left to an owner or admin: its record would leave a member pending`);
      return null;
    }
    const creation = prepareCircleCreation();
    try {
      const build = () => records.prepareRecordedRotation({
        circleId,
        sender: senderUserId,
        kind: opts.repairing ? 'repair' : 'rotation',
        planned,
        listed,
        rosterComplete: hasAuthoritativeSigningKey(),
        material: recordMaterial(creation.tempCircleId),
        now: pass.device.nowSecs,
      });
      let built: BuiltRecord;
      try {
        built = build();
      } catch (err) {
        if (!(err instanceof RecordRefused) || !claims || removesChainOwner) throw err;
        console.info(`[CirclesStore] circle ${circleId}: the claim to the chain's ownership isn't taken here yet (${errorLine(err)}); the record goes without it`);
        planned = planFor(false);
        built = build();
      }
      // Settled once the server takes it: the changes it writes, those of
      // members off the list, and all of them where this account isn't the
      // chain's owner.
      const rolesSettle = rolesToSettle({ chainOwner, owed: roleChanges, listed: listedIds, planned });
      return {
        built,
        tempCircleId: creation.tempCircleId,
        carried: owed.all,
        rolesSettle,
        repairing: opts.repairing,
        uncountedNamed: opts.repairing ? uncountedNamedOf(circleId, listed) : undefined,
      };
    } catch (err) {
      deleteCircleKey(creation.tempCircleId);
      if (err instanceof RecordRefused) {
        console.warn(`[CirclesStore] circle ${circleId}: the record for this key change was refused here: ${errorLine(err)}`);
        return null;
      }
      throw err;
    }
  };

  /** The list a circle's first record was refused for, by circle: that list is never tried again. */
  const transitionRefusedFor = new Map<string, string>();

  /** A circle's list as a transition judges it: who is listed, with what role, with keys or not, confirmed or not. */
  const transitionListing = (listed: ListedMember[]): string =>
    listed
      .filter((m) => m.listed)
      .map((m) => `${idKey(m.userId)} ${m.listedRole ?? '-'} ${!!m.sharing && !!m.signing} ${m.confirmed}`)
      .sort()
      .join(',');

  /**
   * The transition of a circle made without refresh records: its first record,
   * written by an owner's or admin's browser (the server takes a first record
   * only from one), on a circle this load's import found without records. In
   * it: this account and every member confirmed here included, every other
   * listed member with keys pending, every role exactly as the list shows it;
   * a member with no keys left out; the member an eject removes passed off the
   * list. None now (logged, never retried for the same list) when the list has
   * no owner with keys, not exactly one owner, or the builder refuses it, and
   * none from a browser whose own membership is receive-only: the circle stays
   * as it is.
   */
  const prepareTransition = (circleId: string, senderUserId: string, pass: RosterPass, opts: { eject?: string } = {}): RecordedChange | null => {
    const records = refreshRecords();
    if (!records || rotationMode(circleId) !== 'legacy' || !isOwnerOrAdmin(pass.device.myRole)) return null;
    // A browser whose own membership is receive-only never writes a
    // circle's first record; its change goes without a record.
    if (pass.result.selfReceiveOnly) {
      console.info(`[CirclesStore] circle ${circleId}: no first record from a browser whose own membership is receive-only`);
      return null;
    }
    const id = idKey(circleId);
    // As in prepareRecordedChange: an eject that names no account is refused.
    const eject = opts.eject === undefined ? undefined : canonicalIdOrNull(opts.eject);
    if (eject === null) {
      console.warn(`[CirclesStore] circle ${circleId}: the member to remove names no account; no first record`);
      return null;
    }
    const listed = membersOfPass(pass).map((m) => (idKey(m.userId) === eject ? { ...m, listed: false } : m));
    const listing = transitionListing(listed);
    if (transitionRefusedFor.get(id) === listing) return null;
    const planned = transitionPlan({
      me: senderUserId,
      roster: listed.filter((m) => m.listed).map((m) => ({ userId: m.userId, role: m.listedRole ?? 'member', hasKeys: !!m.sharing && !!m.signing })),
      confirmed: listed.filter((m) => m.listed && m.confirmed).map((m) => m.userId),
    });
    if (!planned) {
      console.info(`[CirclesStore] circle ${circleId}: no first record now (its list has no owner with keys, or not exactly one owner)`);
      return null;
    }
    const creation = prepareCircleCreation();
    try {
      const built = records.prepareRecordedRotation({
        circleId,
        sender: senderUserId,
        kind: 'transition',
        planned,
        listed,
        rosterComplete: hasAuthoritativeSigningKey(),
        material: recordMaterial(creation.tempCircleId),
        now: pass.device.nowSecs,
      });
      return { built, tempCircleId: creation.tempCircleId, carried: [] };
    } catch (err) {
      deleteCircleKey(creation.tempCircleId);
      if (err instanceof RecordRefused) {
        transitionRefusedFor.set(id, listing);
        console.warn(`[CirclesStore] circle ${circleId}: its first record was refused for this list: ${errorLine(err)}`);
        return null;
      }
      throw err;
    }
  };

  /**
   * Whether this browser owes a circle made without refresh records its
   * transition now: an owner or admin on its last complete roster pass,
   * holding the circle's current key, with the real signing key, and a list a
   * transition can be written for (not one refused before). Never from a
   * browser whose own membership is receive-only: it writes no first record
   * (prepareTransition), so the sweep's pass could only end skipped.
   */
  const transitionDue = (circleId: string): boolean => {
    const pass = lastPass.get(circleId);
    const me = getCurrentUserId();
    if (!pass || !me || rotationMode(circleId) !== 'legacy' || !isOwnerOrAdmin(pass.device.myRole) || pass.result.selfReceiveOnly) return false;
    if (!hasCircleKeyInUse(circleId) || !hasAuthoritativeSigningKey()) return false;
    const listed = membersOfPass(pass);
    if (transitionRefusedFor.get(idKey(circleId)) === transitionListing(listed)) return false;
    return transitionPlan({
      me,
      roster: listed.filter((m) => m.listed).map((m) => ({ userId: m.userId, role: m.listedRole ?? 'member', hasKeys: !!m.sharing && !!m.signing })),
      confirmed: listed.filter((m) => m.listed && m.confirmed).map((m) => m.userId),
    }) !== null;
  };

  /**
   * The server took a key change with its record: what it carried leaves this
   * browser's ledger (a removal it named, or one it couldn't name and never
   * will), and a repair counts in the budget.
   */
  const recordedChangeTaken = (circleId: string, me: string, change: RecordedChange): void => {
    const taken = new Set(change.carried.map((r) => `${r.userId}:${r.at}`));
    const id = idKey(circleId);
    const onPage = (pageRemovals.get(id) ?? []).filter((r) => !taken.has(`${r.userId}:${r.at}`));
    if (onPage.length) pageRemovals.set(id, onPage);
    else pageRemovals.delete(id);
    const ok = updateLedger(me, circleId, (c) => {
      c.removals = c.removals.filter((r) => !taken.has(`${r.userId}:${r.at}`));
      if (change.repairing) {
        c.repaired = [...new Set([...c.repaired, change.repairing.version])];
        c.lastRepairAt = Math.floor(Date.now() / 1000);
        c.repairs[String(change.built.version)] = rejectedFor(change.repairing, change.uncountedNamed);
      }
    });
    if (!ok) console.warn(`[CirclesStore] circle ${circleId}: the refresh ledger could not be updated after v${change.built.version}`);
    settleOwnRoleChanges(me, circleId, change.rolesSettle ?? []);
    repairsDue.delete(idKey(circleId));
  };

  /**
   * A record of ours refused as `key_refresh_record_invalid`: the server
   * checks its signature under this account's current signing key, so this
   * page's key may be stale, changed on another device. The account's
   * current key is read again first. If it is this page's, the cause is
   * another, and the sweep keeps trying. If it is another key and the
   * account page's copy for this browser opens with what this page holds, it
   * is taken, and the next attempt builds with it. Only when that needs the
   * password: "Sync error. Please sign in again." Nothing is marked done
   * either way. Which of this account's keys is current is the server's
   * word, by design: a copy holding an older key of the same account is
   * refused only because /auth/me names the newer one.
   */
  const answerRefusedRecord = async (): Promise<'same' | 'taken' | 'signIn' | 'unknown'> => {
    if (!hasAuthoritativeSigningKey()) return 'unknown';
    const current = await authStore.currentSigningPublicKeyHex();
    if (!current) return 'unknown';
    if (getSigningPublicKeyHex().toLowerCase() === current.toLowerCase()) return 'same';
    if (await authStore.takeCurrentSigningKey(current)) {
      console.warn('[CirclesStore] this account\'s signing key changed on another device: the new one is taken here');
      return 'taken';
    }
    console.warn('[CirclesStore] this account\'s signing key changed on another device: a sign-in brings it here');
    noteSignInNeeded();
    return 'signIn';
  };

  /**
   * Send a key change with its record: rotate-keys, or eject-and-rotate for
   * `ejectUserId`. The new key is wrapped for exactly the members the record
   * includes, to the keys it commits to; its link goes down to the version the
   * record names; every other active member is pending. On the server's 200
   * the record is this browser's own and its key the one it seals under; on
   * anything else the new key goes. `stale`: the chain moved (fetch the
   * records, build again); `required`: the server holds records this browser
   * hasn't taken.
   */
  const sendRecordedChange = async (
    circleId: string,
    senderUserId: string,
    row: CircleApiResponse | null,
    currentVersion: number,
    change: { built: BuiltRecord; tempCircleId: string },
    active: string[],
    ejectUserId?: string,
    transferTo?: string,
    opts: { omitName?: boolean } = {},
  ): Promise<'rotated' | 'lost-race' | 'stale' | 'required'> => {
    const { built, tempCircleId } = change;
    const records = refreshRecords();
    let response;
    /** The link sent with the record: once the server takes the change, the imports take it too. */
    let link: ChainLink | null = null;
    try {
      // The record goes on the chain's head, which is the circle's version:
      // anything else is a chain this browser can't send on.
      if (!records || built.version !== currentVersion + 1) throw new Error(WAITING_TO_SYNC);
      const kems = await memberKemKeys(circleId);
      const self = canonicalIdOrNull(senderUserId);
      const wraps = built.wrapTo.flatMap((w) => {
        const keys = { sharingKeyHex: hex(w.sharing), signingKeyHex: hex(w.signing) };
        const bundle = wrapFor(tempCircleId, circleId, senderUserId, w.userId, keys, built.version);
        const pq = sealFields(kems, tempCircleId, circleId, senderUserId, w.userId, keys, built.version, DOMAIN_ROTATION_MEMBER_WRAP);
        // Decided here, once, for either route: null is no copy. The member is then pending
        // below; this account's own copy has to go, so without it the change is not sent.
        const copies = {
          eject: memberCopy(
            {
              encrypted_circle_key: bundle.encryptedCircleKey.ciphertext,
              circle_key_nonce: bundle.encryptedCircleKey.nonce,
              ephemeral_public_key: bundle.ephemeralPublicKey,
              wrap_signature: bundle.wrapSignature || undefined,
            },
            pq, kems, circleId, senderUserId, w.userId,
          ),
          rotate: memberCopy(
            {
              encrypted_circle_key: bundle.encryptedCircleKey,
              ephemeral_public_key: bundle.ephemeralPublicKey,
              wrap_signature: bundle.wrapSignature || undefined,
            },
            pq, kems, circleId, senderUserId, w.userId,
          ),
        };
        if (!copies.eject || !copies.rotate) {
          if (self !== null && canonicalIdOrNull(w.userId) === self) throw new Error(WAITING_TO_SYNC);
          console.info(`[CirclesStore] circle ${circleId}: ${w.userId.slice(0, 8)} is left pending; only a seal may go and none could be made`);
          return [];
        }
        return [{ userId: w.userId, eject: copies.eject, rotate: copies.rotate }];
      });
      link = createKeyChainLinkDown(circleId, tempCircleId, built.version, built.linkTo);
      if (!link) throw new Error(WAITING_TO_SYNC);
      // `omitName`: the name stays as the server keeps it (the recoverable
      // failure reEncryptCircleName describes).
      const encryptedName = opts.omitName ? undefined : await reEncryptCircleName(circleId, tempCircleId, currentVersion, row);
      const wrapped = new Set(wraps.map((w) => idKey(w.userId)));
      const skip = new Set([idKey(senderUserId), idKeyOrUndefined(ejectUserId)]);
      const pending = [...new Set(active.map(idKey))].filter((id) => !wrapped.has(id) && !skip.has(id));
      const refreshRecord = {
        record: hex(wireBytes(built.wire)), signature: hex(built.signature),
        ...(built.signatureMldsa ? { signature_mldsa: hex(built.signatureMldsa) } : {}),
      };
      response = ejectUserId
        ? await apiPost<{ new_key_version: number; already_rotated?: boolean }>(`/api/v1/circles/${circleId}/members/eject-and-rotate`, {
            eject_user_id: ejectUserId,
            new_key_version: built.version,
            member_wraps: wraps.map((w) => ({ user_id: w.userId, ...w.eject })),
            ...(encryptedName ? { encrypted_name: encryptedName } : {}),
            key_chain_link: link,
            pending_members: pending,
            refresh_record: refreshRecord,
          })
        : await apiPost<{ new_key_version: number; already_rotated?: boolean }>(`/api/v1/circles/${circleId}/rotate-keys`, {
            ...(encryptedName ? { encrypted_name: encryptedName } : {}),
            member_keys: wraps.map((w) => ({ user_id: w.userId, ...w.rotate })),
            expected_key_version: currentVersion,
            key_chain_link: link,
            pending_members: pending,
            refresh_record: refreshRecord,
            // The owner's hand-over, in this rotation's own transaction.
            ...(transferTo ? { transfer_to: transferTo } : {}),
          });
    } catch (err) {
      deleteCircleKey(tempCircleId);
      throw err;
    }
    if (!isApiSuccess(response)) {
      deleteCircleKey(tempCircleId);
      if (response.errorCode === 'key_refresh_record_stale') return 'stale';
      if (response.errorCode === 'key_refresh_record_required') return 'required';
      if (response.status === 429) throw new RotationRateLimitedError(response.error || 'Key rotation rate limit');
      // The server's own words stay in the log.
      console.warn(`[CirclesStore] circle ${circleId}: the key change with its record was not taken (${response.status} ${response.errorCode ?? ''}): ${response.error ?? ''}`);
      if (response.errorCode === 'key_refresh_record_invalid') await answerRefusedRecord().catch((e) => console.error('[CirclesStore] reading this account\'s signing key again failed:', errorLine(e)));
      throw new ChangeRefused(response.status, response.errorCode);
    }
    // A lost race stores nothing of ours, the record included; another answer
    // than the version the record names, or another account signed in
    // meanwhile, takes nothing either: the next import brings what is there.
    const answered = response.data?.new_key_version;
    if (response.data?.already_rotated || (answered !== undefined && answered !== built.version) || refreshRecords() !== records) {
      deleteCircleKey(tempCircleId);
      console.warn(`[CirclesStore] circle ${circleId}: our key change v${built.version} was not taken as sent; discarded our candidate key`);
      return 'lost-race';
    }
    records.takeOwnRecord(circleId, built);
    // Its record is accepted here only once an import judges the server's copy
    // with this link, and the next one (a roster pass's) has no key import's
    // chain that serves it yet: until then the record waits and the builder
    // refuses this browser's next change.
    if (link) noteOwnLink(circleId, link);
    finalizeCircleCreation(tempCircleId, circleId, built.version);
    console.log(`[CirclesStore] circle ${circleId}: v${currentVersion} → v${built.version} with its record${ejectUserId ? ' (a member removed)' : ''}`);
    return 'rotated';
  };

  /**
   * Refresh a circle: a new key for everyone this browser confirms. Any
   * member's app may do it while the server has flagged the circle; an
   * unflagged one still needs rotation rights.
   *
   * Everyone else the server lists (a key change not answered yet, anyone this
   * browser does not confirm, anyone listed for wrapping who is not on the
   * roster) is named in `pending_members`: they keep what they hold and get the
   * new key once confirmed. A plain member refreshes only when nobody would be
   * left pending, and otherwise leaves it to an owner or admin.
   *
   * On a circle with refresh records the refresh carries its record:
   * eligibility decides who is included, and the chain who is carried
   * (`prepareRecordedChange`); nothing while this load hasn't decided.
   *
   * A join is no reason for a new key any more: the newcomer is handed the
   * current one (`member_joined` → deliveries, 'skipped').
   */
  const rotateCircleKeys = async (
    circleId: string,
    opts: { cause?: string; retried?: boolean; transitionOnly?: boolean } = {},
  ): Promise<RotationOutcome> => {
    // The record this builds is signed as a pair: the ML-DSA code first.
    await loadMlDsa();
    // The personal key is in use under the nil id, but never a circle's to re-key:
    // before anything is asked for.
    if (namesPersonalSlot(circleId)) {
      throw new Error('Cannot rotate: the personal key\'s slot is no circle');
    }
    if (!hasCircleKeyInUse(circleId)) {
      throw new Error('Cannot rotate: no circle key');
    }
    const row = await readCircleRow(circleId);
    const currentVersion = await currentKeyVersion(circleId, row);
    const senderUserId = rotationPreconditions(circleId, currentVersion);
    const cause = opts.cause ?? row?.key_rotation_cause;

    // Who is in, as this browser confirms it: departed members retired first.
    const roster = await fetchFullRoster(circleId);
    if (!roster) throw new Error('Cannot rotate: the member list could not be read in full');
    const pass = confirmRoster(circleId, roster, currentVersion);
    if (!pass) throw new Error('Cannot rotate: the member list could not be read');

    if (cause === 'member_joined' || cause === 'delivery') {
      await actOnPass(pass);
      return 'skipped';
    }

    const memberKeys = await fetchMemberKeys(circleId);
    const mode = rotationMode(circleId);
    if (mode === 'wait') {
      console.info(`[CirclesStore] Refresh of ${circleId} waits: this load's records import hasn't decided about it`);
      return 'skipped';
    }
    if (mode === 'recorded') {
      // A browser whose own membership is receive-only leaves the refresh to
      // the others.
      if (pass.result.selfReceiveOnly) return 'skipped';
      const change = prepareRecordedChange(circleId, senderUserId, pass, { leaveToAdmins: true });
      if (!change) return 'skipped';
      const active = [...pass.entries.map((e) => e.userId), ...memberKeys.map((m) => m.user_id)];
      const outcome = await sendRecordedChange(circleId, senderUserId, row, currentVersion, change, active);
      if (outcome === 'rotated') recordedChangeTaken(circleId, senderUserId, change);
      if (outcome !== 'stale' && outcome !== 'required') return outcome;
      await importRefreshRecords().catch((e) => console.error('[CirclesStore] the records import failed:', errorLine(e)));
      // The chain moved: built again once, on what the records say now.
      return outcome === 'stale' && !opts.retried ? rotateCircleKeys(circleId, { ...opts, retried: true }) : 'skipped';
    }
    // A circle made without refresh records: an owner's or admin's browser
    // writes its first record with this change; none now, the refresh goes
    // without one (and one made only for the transition doesn't go).
    const transition = prepareTransition(circleId, senderUserId, pass);
    if (transition) {
      const active = [...pass.entries.map((e) => e.userId), ...memberKeys.map((m) => m.user_id)];
      const outcome = await sendRecordedChange(circleId, senderUserId, row, currentVersion, transition, active);
      if (outcome === 'rotated') recordedChangeTaken(circleId, senderUserId, transition);
      if (outcome !== 'stale' && outcome !== 'required') return outcome;
      await importRefreshRecords().catch((e) => console.error('[CirclesStore] the records import failed:', errorLine(e)));
      // Someone else's first record came first: built again once, on what the records say now.
      return outcome === 'stale' && !opts.retried ? rotateCircleKeys(circleId, { ...opts, retried: true }) : 'skipped';
    }
    if (opts.transitionOnly) return 'skipped';
    const plan = planRefresh(pass.device, pass.entries, pass.result, memberKeys.map((m) => m.user_id));
    if (!plan.mayRefresh) {
      console.info(
        `[CirclesStore] Refresh of ${circleId} left to an owner or admin: ${plan.pending.length} member(s) this browser cannot confirm`,
      );
      return 'skipped';
    }

    // The new key, its wraps, the chain link, and the name re-sealed from the
    // server's ciphertext (never a display fallback).
    const creationData = prepareCircleCreation();
    const newVersion = currentVersion + 1;
    const kems = await memberKemKeys(circleId, memberKeys);
    let memberKeysOut;
    /** Members the rule gives no copy: named pending, with those this browser cannot confirm. */
    const sealless: string[] = [];
    try {
      const self = canonicalIdOrNull(senderUserId);
      memberKeysOut = plan.wrap.flatMap((w) => {
        const bundle = wrapFor(creationData.tempCircleId, circleId, senderUserId, w.userId, w.keys, newVersion);
        const copy = memberCopy(
          {
            encrypted_circle_key: bundle.encryptedCircleKey,
            ephemeral_public_key: bundle.ephemeralPublicKey,
            wrap_signature: bundle.wrapSignature || undefined,
          },
          sealFields(kems, creationData.tempCircleId, circleId, senderUserId, w.userId, w.keys, newVersion, DOMAIN_ROTATION_MEMBER_WRAP),
          kems, circleId, senderUserId, w.userId,
        );
        if (!copy) {
          // This account's own copy has to go: without it the refresh is not sent.
          if (self !== null && canonicalIdOrNull(w.userId) === self) throw new Error('Key rotation failed: no copy for this account');
          console.info(`[CirclesStore] circle ${circleId}: ${w.userId.slice(0, 8)} is left pending; only a seal may go and none could be made`);
          sealless.push(w.userId);
          return [];
        }
        return [{ user_id: w.userId, ...copy }];
      });
    } catch (err) {
      deleteCircleKey(creationData.tempCircleId);
      throw err;
    }
    const keyChainLink = createKeyChainLink(circleId, creationData.tempCircleId, currentVersion);
    const encryptedName = await reEncryptCircleName(circleId, creationData.tempCircleId, currentVersion, row);

    // The response is `RotateKeysResponse { new_key_version, already_rotated? }`.
    let response;
    try {
      response = await apiPost<{ new_key_version: number; already_rotated?: boolean }>(
        `/api/v1/circles/${circleId}/rotate-keys`,
        {
          ...(encryptedName ? { encrypted_name: encryptedName } : {}),
          member_keys: memberKeysOut,
          expected_key_version: currentVersion,
          key_chain_link: keyChainLink,
          pending_members: [...plan.pending, ...sealless],
        },
      );
    } catch (err) {
      deleteCircleKey(creationData.tempCircleId);
      throw err;
    }

    if (!isApiSuccess(response)) {
      deleteCircleKey(creationData.tempCircleId);
      if (response.status === 429) throw new RotationRateLimitedError(response.error || 'Key rotation rate limit');
      throw new Error(response.error || 'Key rotation failed');
    }

    // The server answers 200 with `already_rotated` when the optimistic lock
    // lost: another client rotated first, so it rolled back and distributed
    // nothing of ours. Installing our freshly generated key anyway is worse than
    // a no-op: this client would then encrypt under a key no other member holds.
    // Drop ours and let the next fetch import the winner's.
    if (response.data?.already_rotated) {
      deleteCircleKey(creationData.tempCircleId);
      console.warn(
        `[CirclesStore] Rotation for ${circleId} skipped — another client rotated first ` +
        `(now v${response.data.new_key_version}); discarded our candidate key`,
      );
      return 'lost-race';
    }

    // Install the new key at the version the server assigned.
    finalizeCircleCreation(creationData.tempCircleId, circleId, response.data?.new_key_version ?? newVersion);

    console.log(
      `[CirclesStore] Key rotation successful for circle ${circleId} ` +
      `(v${currentVersion} → v${response.data?.new_key_version ?? newVersion}` +
      `${plan.pending.length > 0 ? `, ${plan.pending.length} member(s) pending` : ''})`,
    );
    return 'rotated';
  };

  /**
   * Repair a circle: its current version's record was rejected here for whom
   * it includes or as misattributed, the budget allows a repair now
   * (`repairDue`), and this browser holds that version's key (after a
   * misattribution, any version: see below): the next version goes on it with
   * a repair record, including only members who are eligible against this
   * browser's last accepted record, carrying the rejected record's listed
   * names pending and its removals that count. Nobody is asked. Any member on
   * a flagged circle, owners and admins at any time (the caller decides).
   */
  const repairCircle = async (circleId: string): Promise<RotationOutcome> => {
    // The record this builds is signed as a pair: the ML-DSA code first.
    await loadMlDsa();
    const due = repairsDue.get(idKey(circleId));
    if (!due) return 'skipped';
    const senderUserId = getCurrentUserId();
    if (!senderUserId || trustStrict(senderUserId, circleId) || !hasAuthoritativeSigningKey()) return 'skipped';
    const row = await readCircleRow(circleId);
    const currentVersion = await currentKeyVersion(circleId, row);
    // The repair goes on the rejected version, the circle's version, with that
    // version's key held here (a repair uses the key of the version it
    // repairs). A version rejected as misattributed is repaired from below at
    // once, on any version held: its key was made by the member who signed it
    // and may have reached nobody, and no member's own app seals under it.
    const held = newestHeldKeyVersion(circleId);
    const keyForIt = held !== null && (due.problem === 'misattributed' || held === currentVersion);
    if (due.version !== currentVersion || !keyForIt || rotationMode(circleId) !== 'recorded') {
      console.info(`[CirclesStore] not repairing ${circleId}: v${due.version} isn't the circle's v${currentVersion} held here`);
      return 'skipped';
    }
    const roster = await fetchFullRoster(circleId);
    if (!roster) return 'skipped';
    const pass = confirmRoster(circleId, roster, currentVersion);
    if (!pass) return 'skipped';
    // Any member on a flagged circle, an owner or admin at any time.
    if (row?.key_rotation_needed !== true && !isOwnerOrAdmin(pass.device.myRole)) {
      console.info(`[CirclesStore] repair of ${circleId} left to an owner or admin: the circle isn't flagged`);
      return 'skipped';
    }
    const memberKeys = await fetchMemberKeys(circleId);
    const change = prepareRecordedChange(circleId, senderUserId, pass, { repairing: due });
    if (!change) return 'skipped';
    const active = [...pass.entries.map((e) => e.userId), ...memberKeys.map((m) => m.user_id)];
    // A repair after a misattributed version is never held back by the
    // circle's name, and that record's name moves nothing: the name sealed
    // under its key is never re-sealed. With no other name known here, none
    // goes, and the name stays sealed as it is, fixable by a rename (never
    // a placeholder over it).
    const outcome = await sendRecordedChange(circleId, senderUserId, row, currentVersion, change, active, undefined, undefined, { omitName: due.problem === 'misattributed' });
    if (outcome === 'rotated') {
      recordedChangeTaken(circleId, senderUserId, change);
      return 'rotated';
    }
    // The chain moved, or the server holds records not taken here: the next
    // import and pass decide again.
    if (outcome === 'stale' || outcome === 'required') {
      await importRefreshRecords().catch((e) => console.error('[CirclesStore] the records import failed:', errorLine(e)));
      return 'skipped';
    }
    return outcome;
  };

  /**
   * An eject from below: a browser that doesn't hold the circle's current key
   * may still eject, as an owner or admin in the chain, when the circle's
   * version is its records' head, taken as accepted or as the reference, not
   * forked: its record links down to the highest version it holds (the data
   * sealed under the versions above that is the cost). The name it can't read
   * goes unchanged.
   */
  const ejectsFromBelow = (circleId: string, currentVersion: number): boolean => {
    const me = getCurrentUserId();
    const records = refreshRecords();
    return !!me && !!records && rotationMode(circleId) === 'recorded' && removesInTheChain(circleId, me)
      && records.fromBelowAllowed(circleId, currentVersion);
  };

  /** What an eject from below must establish: the same as a rotation's, but the key of the circle's version. */
  const fromBelowPreconditions = (circleId: string): string => {
    const senderUserId = getCurrentUserId();
    if (!senderUserId) throw new Error('Cannot rotate: no current user id, refusing rotation');
    if (trustStrict(senderUserId, circleId)) throw new Error(syncErrorText());
    if (!hasAuthoritativeSigningKey()) throw new Error(ROTATION_NEEDS_REAL_SIGNING_KEY);
    return senderUserId;
  };

  /**
   * Atomically eject a member and give the circle a new key (owner/admin).
   *
   * The new key is wrapped for everyone else this browser confirms; the rest
   * are named as pending (a key change not answered yet no longer blocks the
   * removal). An owner/admin's removal goes ahead even from a browser whose own
   * membership is receive-only. The server runs the eject and the new key in
   * one transaction. On a circle with refresh records it carries its record,
   * naming them removed.
   */
  const ejectAndRotate = async (
    circleId: string,
    ejectUserId: string,
    opts: { retried?: boolean } = {},
  ): Promise<{ success: boolean; error?: string; waitingToSync?: boolean }> => {
    // The record this builds is signed as a pair: the ML-DSA code first.
    await loadMlDsa();
    // Behind the circle, an owner's or admin's eject may still go from below on
    // a circle with records: decided once the version is read.
    if (!hasCircleKeyInUse(circleId) && rotationMode(circleId) !== 'recorded') {
      return { success: false, waitingToSync: true, error: WAITING_TO_SYNC };
    }
    setIsLoading(true);
    setError(null);

    try {
      const row = await readCircleRow(circleId);
      const currentVersion = await currentKeyVersion(circleId, row);
      const behind = !hasCircleKeyInUse(circleId) || getActiveKeyVersion(circleId) !== currentVersion;
      const fromBelow = behind && ejectsFromBelow(circleId, currentVersion);
      if (behind && !fromBelow) {
        return { success: false, waitingToSync: true, error: WAITING_TO_SYNC };
      }
      const senderUserId = fromBelow ? fromBelowPreconditions(circleId) : rotationPreconditions(circleId, currentVersion);
      const newVersion = currentVersion + 1;

      // Who remains, and who this browser confirms.
      const roster = await fetchFullRoster(circleId);
      if (!roster) throw new Error('The member list could not be read in full. Try again.');
      const pass = confirmRoster(circleId, roster, currentVersion);
      if (!pass) throw new Error('The member list could not be read. Try again.');
      const memberKeys = await fetchMemberKeys(circleId);
      // On a circle with records the removal carries its record, naming them
      // removed; nothing while this load hasn't decided. Whatever can't be done
      // here goes as a removal without a new key (the caller's revoke).
      const mode = rotationMode(circleId);
      if (mode === 'wait') return { success: false, waitingToSync: true, error: WAITING_TO_SYNC };
      if (mode === 'recorded') {
        const change = prepareRecordedChange(circleId, senderUserId, pass, { eject: ejectUserId });
        if (!change) return { success: false, waitingToSync: true, error: WAITING_TO_SYNC };
        const active = [...pass.entries.map((e) => e.userId), ...memberKeys.map((m) => m.user_id)];
        let outcome;
        try {
          outcome = await sendRecordedChange(circleId, senderUserId, row, currentVersion, change, active, ejectUserId);
        } catch (err) {
          console.warn(`[CirclesStore] circle ${circleId}: the removal with its record didn't go through:`, errorLine(err));
          return { success: false, waitingToSync: true, error: WAITING_TO_SYNC };
        }
        if (outcome === 'rotated') {
          recordedChangeTaken(circleId, senderUserId, change);
          await fetchCircles();
          await fetchMembers(circleId);
          return { success: true };
        }
        if (outcome === 'stale' || outcome === 'required') {
          await importRefreshRecords().catch((e) => console.error('[CirclesStore] the records import failed:', errorLine(e)));
          // The chain moved: built again once, on what the records say now.
          if (outcome === 'stale' && !opts.retried) return ejectAndRotate(circleId, ejectUserId, { retried: true });
        }
        return { success: false, waitingToSync: true, error: WAITING_TO_SYNC };
      }
      // A circle made without refresh records: an owner's or admin's removal
      // writes its first record, the member removed passed off the list; none
      // now, the removal goes without one.
      const transition = prepareTransition(circleId, senderUserId, pass, { eject: ejectUserId });
      if (transition) {
        const active = [...pass.entries.map((e) => e.userId), ...memberKeys.map((m) => m.user_id)];
        let outcome;
        try {
          outcome = await sendRecordedChange(circleId, senderUserId, row, currentVersion, transition, active, ejectUserId);
        } catch (err) {
          console.warn(`[CirclesStore] circle ${circleId}: the removal with its first record didn't go through:`, errorLine(err));
          return { success: false, waitingToSync: true, error: WAITING_TO_SYNC };
        }
        if (outcome === 'rotated') {
          recordedChangeTaken(circleId, senderUserId, transition);
          await fetchCircles();
          await fetchMembers(circleId);
          return { success: true };
        }
        if (outcome === 'stale' || outcome === 'required') {
          await importRefreshRecords().catch((e) => console.error('[CirclesStore] the records import failed:', errorLine(e)));
          if (outcome === 'stale' && !opts.retried) return ejectAndRotate(circleId, ejectUserId, { retried: true });
        }
        return { success: false, waitingToSync: true, error: WAITING_TO_SYNC };
      }
      const plan = planRefresh(pass.device, pass.entries, pass.result, memberKeys.map((m) => m.user_id), {
        explicit: true,
        exclude: ejectUserId,
      });
      if (!plan.mayRefresh) throw new Error('Only an owner or admin can remove members.');

      // The new key, wrapped+signed for each confirmed survivor.
      const creationData = prepareCircleCreation();
      let memberWraps;
      try {
        memberWraps = plan.wrap.map((w) => {
          const bundle = wrapFor(creationData.tempCircleId, circleId, senderUserId, w.userId, w.keys, newVersion);
          return {
            user_id: w.userId,
            encrypted_circle_key: bundle.encryptedCircleKey.ciphertext,
            circle_key_nonce: bundle.encryptedCircleKey.nonce,
            ephemeral_public_key: bundle.ephemeralPublicKey,
            wrap_signature: bundle.wrapSignature || undefined,
          };
        });
      } catch (err) {
        deleteCircleKey(creationData.tempCircleId);
        throw err;
      }

      // The N+1 -> N rung of the key chain: the previous key sealed under the
      // new one. An eject is a rotation: without the rung, everything sealed
      // under earlier versions becomes unreadable to anyone not already holding
      // those keys: every web client, every fresh install, every later joiner.
      const keyChainLink = createKeyChainLink(circleId, creationData.tempCircleId, currentVersion);

      // The circle name, re-sealed under the new key.
      const encryptedName = await reEncryptCircleName(circleId, creationData.tempCircleId, currentVersion, row);

      let response;
      try {
        response = await apiPost<{ new_key_version: number; ejected_user_id: string }>(
          `/api/v1/circles/${circleId}/members/eject-and-rotate`,
          {
            eject_user_id: ejectUserId,
            new_key_version: newVersion,
            member_wraps: memberWraps,
            encrypted_name: encryptedName,
            key_chain_link: keyChainLink ?? undefined,
            pending_members: plan.pending,
          },
        );
      } catch (err) {
        deleteCircleKey(creationData.tempCircleId);
        throw err;
      }

      if (!isApiSuccess(response)) {
        deleteCircleKey(creationData.tempCircleId);
        throw new Error(response.error || appWords('circles.removeFailed'));
      }

      // Install the new key at its version.
      finalizeCircleCreation(creationData.tempCircleId, circleId, response.data?.new_key_version ?? newVersion);

      // Refresh circle + members.
      await fetchCircles();
      await fetchMembers(circleId);

      return { success: true };
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      return { success: false, error: message };
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Hand the current key to whoever this browser may deliver to now, after
   * its user answered a question, say. Quietly does nothing when there is
   * nobody, or this browser cannot (behind, or receive-only).
   */
  const deliverNow = async (circleId: string): Promise<number> => {
    const version = await currentKeyVersion(circleId);
    const roster = await fetchFullRoster(circleId);
    if (!roster) return 0;
    const pass = confirmRoster(circleId, roster, version);
    return pass ? actOnPass(pass) : 0;
  };

  /**
   * Answer a question about a member.
   *
   * - "It's them" (reset): this browser now trusts their new keys, through its pin
   *   (or, for a member invited by email, the keys it wraps to), and hands
   *   them the key. Nothing is signed or sent to other members; each member's
   *   app asks its own user.
   * - "Let them in": an owner/admin signs an admission (kind 3) for the keys
   *   they have now, only from a browser holding the circle's current key,
   *   and hands them the key.
   * - "Make admin" (promote): the role changes and the same admission lifts
   *   their receive-only status.
   * - "Not now": asked again tomorrow at the earliest.
   */
  const answerQuestion = async (
    q: MembershipQuestion,
    yes: boolean,
  ): Promise<{ ok: boolean; error?: string; waitingToSync?: boolean; needsPassword?: boolean; kept?: boolean; tooMany?: boolean; refused?: LiveRefusal }> => {
    const me = getCurrentUserId();
    if (!me) return { ok: false };
    const uid = idKey(q.userId);
    if (q.kind === 'renew') {
      // A renewal checks the facts this browser keeps: not while they can't be read.
      if (yes && trustStrict(me, q.circleId)) return { ok: false, error: syncErrorText() };
      return yes ? renewInvitation(q) : withdrawInvitation(q);
    }
    if (!yes) {
      // "Not now" is the late joiner's answer, for good; they stay waiting
      // until someone invites them again.
      if (q.reason === 'late-joiner') keepLateJoinerAnswerFor(me, q);
      else updateCircleTrust(me, q.circleId, (t) => recordAsked(t, q.kind, uid));
      dropQuestion(q.circleId, q.userId);
      return { ok: true };
    }
    // A choice this browser can't keep isn't made: it says so, and the question
    // stays. A promotion is kept for the records too.
    if (trustStrict(me, q.circleId)) return { ok: false, error: syncErrorText() };
    if (q.kind === 'promote' && !roleChangeKeepable(q.circleId)) return { ok: false, error: syncErrorText() };

    if (q.kind === 'reset') {
      if (q.receiveOnly) {
        updateCircleTrust(me, q.circleId, (t) => {
          recordApproval(t, uid, { origin: 'own', receiveOnly: true, sharingKeyHex: q.sharingKeyHex, signingKeyHex: q.signingKeyHex });
          delete t.tombstones[uid];
        });
      } else {
        approveMemberKeyChange(q.circleId, uid, q.sharingKeyHex, q.signingKeyHex);
        // The earlier "checked another way" no longer covers these keys.
        clearVerified(getCurrentUserId(), q.circleId, uid);
        updateCircleTrust(me, q.circleId, (t) => {
          recordApproval(t, uid, { origin: 'own' });
          delete t.tombstones[uid];
        });
      }
      // For a member the chain doesn't count, the yes also admits the keys
      // shown (in the stuck state only); not done, the question stays.
      const admitted = await admitResetMember(q);
      if (admitted && !admitted.ok) return admitted;
      if (admitted?.kept) {
        dropQuestion(q.circleId, q.userId);
        return { ok: true, kept: true };
      }
      dropQuestion(q.circleId, q.userId);
      void deliverNow(q.circleId);
      return { ok: true };
    }

    // A late joiner's yes signs only for the keys still listed for them; else
    // nothing is signed, and the next pass asks what applies now. The same for
    // either kind of late joiner.
    if (q.kind === 'let-in' && (q.reason === 'own-pre-reset' || q.reason === 'late-joiner')) {
      const listed = await listedKeysNow(q.circleId, uid);
      if (listed === undefined) return { ok: false };
      if (!keysEqual(listed, { sharingKeyHex: q.sharingKeyHex, signingKeyHex: q.signingKeyHex })) {
        dropQuestion(q.circleId, q.userId);
        void deliverNow(q.circleId);
        return { ok: false };
      }
    }

    const decidedAt = decidedAtNow(q.circleId);
    const admitted = await admit(q.circleId, uid, { sharingKeyHex: q.sharingKeyHex, signingKeyHex: q.signingKeyHex }, decidedAt);
    if (!admitted.ok) {
      if (admitted.waitingToSync) {
        // Behind: the "yes" is kept, bound to exactly the keys this question
        // showed, and signed once this browser catches up. The question closes;
        // nothing is approved or pinned until it runs.
        const kept = await keepInstead({
          circleId: q.circleId,
          kind: q.kind === 'promote' ? 'promote' : 'letIn',
          inputs: {
            userId: uid,
            decidedAtVersion: decidedAt,
            labels: { name: q.name, email: q.email, circle: circleLabel(q.circleId, q.circleName) },
            // A late joiner's kept yes re-checks as the live question.
            ...(q.kind === 'let-in' && (q.reason === 'own-pre-reset' || q.reason === 'late-joiner') ? { reason: q.reason } : {}),
          },
          seen: { sharingKeyHex: q.sharingKeyHex, signingKeyHex: q.signingKeyHex, receiveOnly: q.receiveOnly === true },
        });
        if (kept && 'kept' in kept) {
          // The answer covers the invitation, whatever becomes of the change.
          if (q.reason === 'late-joiner') keepLateJoinerAnswerFor(me, q);
          dropQuestion(q.circleId, q.userId);
          return { ok: true, kept: true };
        }
        if (kept) return { ok: false, tooMany: true, error: tooManyText(q.circleId) };
      }
      return admitted;
    }
    if (q.kind === 'promote') {
      const role = await withRetries(() => apiPut(`/api/v1/circles/${q.circleId}/members/${uid}/role`, { role: 'admin' }));
      if (!isApiSuccess(role)) return isTransientFailure(role) ? { ok: false } : { ok: false, refused: liveRefusal(role) };
      roleChanged(q.circleId, uid, 'admin');
    }
    if (q.reason === 'late-joiner') keepLateJoinerAnswerFor(me, q);
    dropQuestion(q.circleId, q.userId);
    void deliverNow(q.circleId);
    return { ok: true };
  };

  /**
   * For the joiner's own screen: when the invitation this account joined
   * `circleId` with ran out before any member's app handed it the circle, who
   * has been asked to let it in ({ asked: null } when they have no name here).
   * Null: the usual waiting line. Only an invitation that verifies under the
   * key this browser pinned for its signer counts (track-android
   * invitationRanOutAsked); the names and roles are this browser's member list,
   * the server's word, for display only.
   */
  const joinerRanOut = (circleId: string): { asked: string | null } | null => {
    const pass = lastPass.get(circleId) ?? lastPass.get(idKey(circleId));
    if (!pass) return null;
    const me = pass.device.me;
    const signed = pass.entries.find((e) => e.userId === me)?.invitation;
    const st = signed ? parseStatementHex(signed.statementHex) : null;
    if (!signed || !st || idKey(st.circleId) !== idKey(circleId)) return null;
    if (st.kind !== 2 && !(st.kind === 1 && idKey(st.subjectUserId ?? '') === me)) return null;
    const pin = getPinnedKeysOrIdentity(circleId, st.signerUserId);
    if (!pin || !verifyStatementHex(signed.statementHex, signed.signatureHex, pin.signingPubkeyHex, signed.signatureMldsaHex)) return null;
    const ranOut = ranOutForJoiner({
      expiresAt: st.expiresAt,
      nowSecs: Math.floor(Date.now() / 1000),
      holdsKey: hasCircleKey(circleId),
      hasRecords: refreshRecords()?.circleHasRefreshRecords(circleId) === true,
    });
    if (!ranOut) return null;
    // A name the list holds, opened here or as the server lists it; never the "Member" stand-in.
    const nameOf = (userId: string | undefined): string | null => {
      const row = userId ? pass.raw.find((m) => rowId(m) === userId) : undefined;
      if (!row) return null;
      return (openedMemberName(circleId, row) ?? (row.display_name || row.name || '').trim()) || null;
    };
    const inviter = pass.entries.find((e) => e.userId === idKey(st.signerUserId));
    const owner = pass.entries.find((e) => e.role === 'owner');
    return { asked: askedName({ inviterRole: inviter?.role, inviterName: nameOf(inviter?.userId), ownerName: nameOf(owner?.userId) }) };
  };

  /** Keep a late joiner's invitation as answered here ("Let them in" or "Not now"). */
  const keepLateJoinerAnswerFor = (me: string, q: MembershipQuestion): void => {
    if (!q.invitation) return;
    if (!keepLateJoinerAnswer(browserStorage(), me, q.circleId, q.invitation)) {
      console.warn(`[CirclesStore] circle ${q.circleId}: a late-joiner answer wasn't kept; it may be asked again`);
    }
  };

  /** The keys a member is listed with on a complete roster read now: null when not listed or keyless, undefined when not read. */
  const listedKeysNow = async (circleId: string, userId: string): Promise<MemberKeys | null | undefined> => {
    try {
      return (await freshMemberFacts(circleId, userId)).entry?.keys ?? null;
    } catch {
      return undefined;
    }
  };

  /**
   * After "It's them" about a member the chain doesn't count, the re-pin alone
   * hands them nothing, since the records count new keys only with an admission
   * of them. On an owner's or admin's browser the yes also admits exactly the
   * keys shown, through the let-in admission (the key in use, the version
   * current now, kept when behind and re-checked as the live question then),
   * only in the stuck state (lib/lateJoiner `resetAdmission`). Null: none is
   * due here (or it can't be told now: nothing is admitted).
   */
  const admitResetMember = async (
    q: MembershipQuestion,
  ): Promise<{ ok: boolean; error?: string; waitingToSync?: boolean; needsPassword?: boolean; kept?: boolean; tooMany?: boolean; refused?: LiveRefusal } | null> => {
    const uid = idKey(q.userId);
    const shown = { sharingKeyHex: q.sharingKeyHex, signingKeyHex: q.signingKeyHex };
    let facts: Awaited<ReturnType<typeof freshMemberFacts>>;
    try {
      facts = await freshMemberFacts(q.circleId, uid);
    } catch {
      return null;
    }
    if (!isOwnerOrAdmin(facts.pass.device.myRole)) return null;
    const view = lateJoinerView(facts.pass);
    const due = resetAdmission({
      myChainRole: view?.chainRole(facts.pass.device.me),
      memberChainRole: view?.chainRole(uid),
      listedKeys: facts.entry?.keys,
      shownKeys: shown,
      receiveOnly: q.receiveOnly === true,
      eligibility: view?.eligibility.get(uid),
    });
    if (due !== 'due') return null;
    const decidedAt = decidedAtNow(q.circleId);
    const admitted = await admit(q.circleId, uid, shown, decidedAt);
    if (admitted.ok || !admitted.waitingToSync) return admitted;
    const kept = await keepInstead({
      circleId: q.circleId,
      kind: 'letIn',
      inputs: { userId: uid, decidedAtVersion: decidedAt, reason: 'reset-admit', labels: { name: q.name, email: q.email, circle: circleLabel(q.circleId, q.circleName) } },
      seen: { ...shown, receiveOnly: false },
    });
    if (kept && 'kept' in kept) return { ok: true, kept: true };
    if (kept) return { ok: false, tooMany: true, error: tooManyText(q.circleId) };
    return admitted;
  };

  /**
   * An owner/admin admits a member with these exact keys: a signed admission
   * (kind 3) stored on the server, which every other member's app can
   * follow; here, the member is approved and pinned.
   */
  const admit = async (
    circleId: string,
    userId: string,
    keys: MemberKeys,
    /** The version this browser had accepted when the person decided (a kept change's own). */
    decidedAt: number,
    /** The runner's. The admission's id is kept before it goes out. */
    run?: RunContext,
  ): Promise<{ ok: boolean; error?: string; waitingToSync?: boolean; needsPassword?: boolean; refused?: LiveRefusal }> => {
    const me = getCurrentUserId();
    if (!me) return { ok: false };
    const version = await currentOrBehind(circleId, run);
    if (version === null) {
      if (run) run.result = { status: 'behind' };
      return { ok: false, waitingToSync: true, error: WAITING_TO_SYNC };
    }
    if (!hasAuthoritativeSigningKey() && !(await authStore.upgradeSigningKey())) {
      if (run) run.result = { status: 'needsPerson', needs: 'password' };
      return { ok: false, needsPassword: true, error: ROTATION_NEEDS_REAL_SIGNING_KEY };
    }
    // The admission's signature goes as a pair: the ML-DSA code first.
    await loadMlDsa();
    // Nothing is awaited from here to the signature.
    const removed = removedAfter(circleId, userId, decidedAt);
    if (removed === 'unknown') {
      if (run) run.result = { status: 'transient', sent: false };
      return { ok: false, waitingToSync: true, error: WAITING_TO_SYNC };
    }
    if (removed) {
      if (run) run.result = { status: 'permanent', code: MEMBER_LEFT };
      return { ok: false, refused: 'memberLeft' };
    }
    let signed: SignedStatement;
    try {
      signed = signAdmission({
        circleId,
        signerUserId: me,
        atVersion: version,
        subjectUserId: userId,
        subjectSharingKeyHex: keys.sharingKeyHex,
        subjectSigningKeyHex: keys.signingKeyHex,
      });
    } catch (e) {
      if (run) run.result = { status: 'permanent' };
      return { ok: false, error: formatApiError(e) };
    }
    if (run) {
      try {
        await run.beforeSend?.({ id: signed.statement.statementId, subject: userId });
      } catch {
        // Not kept, so not sent: every statement signed here must be known here.
        run.result = { status: 'transient', sent: false };
        return { ok: false };
      }
    }
    // Retried by itself on a network or server failure: the person
    // answered once, and storing the same signed admission again is
    // harmless (one per signer and member).
    const res = await withRetries(() => apiPut(`/api/v1/circles/${circleId}/members/${userId}/statement`, {
      statement: signed.statementHex,
      statement_signature: signed.signatureHex,
      ...(signed.signatureMldsaHex ? { statement_signature_mldsa: signed.signatureMldsaHex } : {}),
    }));
    if (!isApiSuccess(res)) {
      if (run) run.result = refusal(res);
      // No choice and no delivery either way, for a live answer too.
      return isTransientFailure(res) ? { ok: false } : { ok: false, refused: liveRefusal(res) };
    }
    chooseAdmitted(me, circleId, userId, keys, signed.statement.statementId);
    if (run) run.result = { status: 'done', heldId: signed.statement.statementId };
    return { ok: true };
  };

  /**
   * How a live answer's refused request is told: in the app's own words,
   * never the server's text. A 403 is this account no longer being an owner
   * or admin; the member no longer listed is `circle_target_not_member`;
   * anything else "wasn't done". No answer is not a refusal: the question
   * stays.
   */
  const liveRefusal = (res: ApiError): LiveRefusal =>
    res.status === 403 ? 'notOwnerOrAdmin' : res.errorCode === 'circle_target_not_member' ? 'memberLeft' : 'notDone';

  /**
   * "Let them in", this browser's side once the admission is stored: they are
   * pinned with these keys and chosen here, which keeps them owed the key
   * after a rotation past the admission's version, when the admission no
   * longer counts and their invitation may have expired. True once the choice
   * reads back as stored in the browser (a full quota keeps it for this page
   * load only).
   */
  const chooseAdmitted = (
    me: string,
    circleId: string,
    userId: string,
    keys: MemberKeys,
    /** The admission of ours that let them in. */
    statementId?: string,
  ): boolean => {
    try {
      const check = checkMemberKeys(circleId, userId, keys.sharingKeyHex, keys.signingKeyHex);
      if (check.state === 'NewPinning' || check.state === 'Matched') {
        pinMemberKeys(circleId, userId, keys.sharingKeyHex, keys.signingKeyHex);
      }
    } catch (e) {
      console.warn('[CirclesStore] could not pin an admitted member:', errorLine(e));
    }
    updateCircleTrust(me, circleId, (t) => {
      recordApproval(t, userId, { origin: 'own' });
      if (statementId) noteConfirmingStatements(t, userId, [idKey(statementId)]);
      delete t.tombstones[userId];
    });
    // This person changed their mind about someone they removed.
    const decidedAt = Math.floor(Date.now() / 1000);
    clearRemoval(me, circleId, userId, decidedAt);
    clearPageRemoval(circleId, userId, decidedAt);
    return choiceHeld(me, circleId, userId);
  };

  /** This browser's choice of them, stored in the browser (read back). */
  const choiceHeld = (me: string, circleId: string, userId: string): boolean =>
    trustPersisted(me, circleId) && readCircleTrust(me, circleId).approvals[idKey(userId)]?.origin === 'own';

  /**
   * Promote a member to admin, or demote them back.
   *
   * Owner-only on the server. This is the thing that keeps a circle working
   * when its owner stops being reachable: promoting grants `can_rotate_keys`
   * in the same statement, and rotation rights are what `eject-and-rotate`,
   * `/rotate-keys` and `revoke-access` all gate on. Without an admin, every
   * one of those is owner-only in practice.
   *
   * A promotion also signs an admission for the member's current keys, so
   * every member's app can follow what they sign as an admin. A member invited
   * by email only is receive-only until then, so their number is shown first:
   * the promotion becomes a `promote` question.
   */
  const updateMemberRole = async (
    circleId: string,
    userId: string,
    role: 'admin' | 'member'
  ): Promise<{ success: boolean; error?: string; asked?: boolean; kept?: boolean; tooMany?: boolean; needsPassword?: boolean }> => {
    setIsLoading(true);
    setError(null);
    try {
      const uid = idKey(userId);
      const decidedAt = decidedAtNow(circleId);
      // A promotion is a choice this browser keeps (its admission first): not while it can't.
      if (role === 'admin' && trustStrict(getCurrentUserId(), circleId)) return { success: false, error: syncErrorText() };
      // Kept before it's made, for the circle's records: a change this browser
      // can't remember would never reach them.
      if (!roleChangeKeepable(circleId)) return { success: false, error: syncErrorText() };
      const pass = lastPass.get(circleId);
      const verdict = pass?.result.verdicts.get(uid);
      const entry = pass?.entries.find((e) => e.userId === uid);
      if (role === 'admin' && verdict?.status === 'confirmed' && verdict.receiveOnly && entry?.keys) {
        const raw = pass!.raw.find((m) => idKey(m.user_id || m.id || '') === uid);
        enqueueQuestion({
          kind: 'promote',
          circleId,
          circleName: questionCircleName(circleId),
          userId: uid,
          name: raw ? memberDisplayName(circleId, raw) : 'Member',
          sharingKeyHex: entry.keys.sharingKeyHex,
          signingKeyHex: entry.keys.signingKeyHex,
          receiveOnly: true,
          number: numberFor(uid, entry.keys),
        });
        return { success: true, asked: true };
      }
      if (role === 'admin' && verdict?.status === 'confirmed' && verdict.keys) {
        // The admission first, then the role: an admin every member's app can
        // follow, or no promotion.
        const admitted = await admit(circleId, uid, verdict.keys, decidedAt);
        if (!admitted.ok) {
          if (admitted.waitingToSync) {
            // Behind: kept for exactly the keys this browser confirmed them
            // with, and made once it catches up.
            const raw = pass!.raw.find((m) => idKey(m.user_id || m.id || '') === uid);
            const kept = await keepInstead({
              circleId,
              kind: 'promote',
              inputs: { userId: uid, decidedAtVersion: decidedAt, labels: { name: raw ? memberDisplayName(circleId, raw) : undefined, circle: circleLabel(circleId) } },
              seen: { sharingKeyHex: verdict.keys.sharingKeyHex, signingKeyHex: verdict.keys.signingKeyHex, receiveOnly: false },
            });
            if (kept && 'kept' in kept) return { success: true, kept: true };
            if (kept) return { success: false, tooMany: true, error: tooManyText(circleId) };
          }
          const raw = pass!.raw.find((m) => idKey(m.user_id || m.id || '') === uid);
          return {
            success: false,
            needsPassword: admitted.needsPassword,
            error: admitted.refused
              ? liveRefusalText(admitted.refused, 'promote', raw ? memberDisplayName(circleId, raw) : '', circleLabel(circleId) ?? '')
              : admitted.error || (admitted.needsPassword ? ROTATION_NEEDS_REAL_SIGNING_KEY : WAITING_TO_SYNC),
          };
        }
      }
      const response = await apiPut(`/api/v1/circles/${circleId}/members/${userId}/role`, { role });
      if (!isApiSuccess(response)) {
        throw new Error(response.error || 'Could not change that role');
      }
      // The chain owner's browser writes it in its next record, at once where
      // it can (the rotation sweep's roleChangesDue).
      roleChanged(circleId, uid, role);
      await fetchMembers(circleId);
      return { success: true };
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      return { success: false, error: message };
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Remove somebody without rotating the circle key.
   *
   * Only for when `ejectAndRotate` has actually failed. It cannot assemble the
   * wrap set it needs when a remaining member's key is unresolvable or their
   * safety number is unverified. Without this there would then be no way to
   * remove anybody, when the person clicking is usually acting on a device
   * they no longer trust.
   *
   * The server returns the warning text and we show its words, because all four
   * clients have to say the same true thing: "they no longer have access" would
   * be easy to write, and wrong.
   */
  const revokeAccess = async (
    circleId: string,
    userId: string
  ): Promise<{ success: boolean; error?: string; warning?: string }> => {
    setIsLoading(true);
    setError(null);
    try {
      const response = await apiPost<{ warning?: string }>(
        `/api/v1/circles/${circleId}/members/${userId}/revoke-access`,
        {}
      );
      if (!isApiSuccess(response)) {
        throw new Error(response.error || 'Could not remove that member');
      }
      // Removed without a new key: this browser's next record of the circle
      // names them removed.
      const me = getCurrentUserId();
      const at = Math.floor(Date.now() / 1000);
      if (me && !noteRemoval(me, circleId, userId, at)) {
        // Kept for this page at least: its next record names them removed.
        const id = idKey(circleId);
        const subject = canonicalIdOrNull(userId);
        if (subject === null) {
          console.warn(`[CirclesStore] circle ${circleId}: the removed member names no account; nothing to keep`);
        } else {
          pageRemovals.set(id, [...(pageRemovals.get(id) ?? []).filter((r) => idKey(r.userId) !== subject), { userId: subject, at }]);
          console.warn(`[CirclesStore] circle ${circleId}: the removal could not be kept in the browser; kept for this page`);
        }
      }
      await fetchCircles();
      await fetchMembers(circleId);
      return { success: true, warning: response.data?.warning };
    } catch (err) {
      const message = formatApiError(err);
      setError(message);
      return { success: false, error: message };
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Fetch invites received by the current user
   */
  const fetchReceivedInvites = async (): Promise<ReceivedInvite[]> => {
    try {
      const response = await apiGet<Array<{
        id: string;
        circle_id: string;
        invited_by: string;
        invite_type: string;
        created_day_bucket: number;
        expires_day_bucket: number;
        has_encrypted_key: boolean;
        circle_name?: string;
        inviter_display_name?: string;
        encrypted_circle_name?: string;
        circle_name_nonce?: string;
        statement?: string;
        statement_signature?: string;
        statement_signature_mldsa?: string;
        renewal_requested?: boolean;
      }>>('/api/v1/invites/received');

      if (!isApiSuccess(response)) {
        console.error(`Failed to fetch received invites: ${response.error}`);
        return [];
      }
      // An invitation's ML-DSA half is checked by code loaded on demand.
      if ((response.data ?? []).some((inv) => inv.statement_signature_mldsa)) await loadMlDsa();

      const dayBucketToDate = (bucket: number) => new Date(bucket * 86400 * 1000);

      // Only invitations into a circle, by its canonical id: one naming the
      // nil id would have this browser join the personal key's slot as a
      // circle. Dropped and counted.
      const intoCircles = response.data.flatMap((inv) => {
        const circleId = circleIdFromServer(inv.circle_id);
        return circleId === null ? [] : [{ ...inv, circle_id: circleId }];
      });
      if (intoCircles.length < response.data.length) {
        console.warn(`[CirclesStore] dropped ${response.data.length - intoCircles.length} invitation(s) that name no circle`);
      }
      const invites = intoCircles.map((inv) => ({
        id: inv.id,
        circleId: inv.circle_id,
        invitedBy: inv.invited_by,
        inviteType: inv.invite_type,
        createdAt: dayBucketToDate(inv.created_day_bucket),
        expiresAt: dayBucketToDate(inv.expires_day_bucket),
        hasEncryptedKey: inv.has_encrypted_key,
        circleName: inv.circle_name,
        inviterDisplayName: inv.inviter_display_name,
        encryptedCircleName: inv.encrypted_circle_name,
        circleNameNonce: inv.circle_name_nonce,
        statement: inv.statement,
        statementSignature: inv.statement_signature,
        statementSignatureMldsa: inv.statement_signature_mldsa,
        renewalRequested: inv.renewal_requested === true,
      }));

      setReceivedInvites(invites);
      return invites;
    } catch (err) {
      console.error('[CirclesStore] fetchReceivedInvites error:', errorLine(err));
      return [];
    }
  };

  /**
   * Does this signed invitation name me? Kind 1: my account and my current
   * keys; kind 2: my account's email. Signed by whoever the invitation says
   * invited me, for this circle; and, when this browser already pinned the
   * inviter, verifying under that pin. An unsigned invitation (an older app)
   * is not checked here: the circle confirms its members later.
   *
   * `my-old-keys` is the one mismatch that is reported: an invitation to my
   * account naming keys it had before a password reset; its inviter is asked
   * about renewing it. Anything else that does not name me (another account
   * or address, another circle or signer, a signature that fails) is
   * `not-mine`: nothing to report, nothing to wait for.
   */
  const invitationCheck = (invite: ReceivedInvite): 'names-me' | 'my-old-keys' | 'not-mine' => {
    if (!invite.statement || !invite.statementSignature) return 'names-me';
    const me = canonicalIdOrNull(getCurrentUserId());
    const s = parseStatementHex(invite.statement);
    if (!me || !s || s.kind === 3) return 'not-mine';
    if (!sameId(s.circleId, invite.circleId) || !sameId(s.signerUserId, invite.invitedBy)) return 'not-mine';
    const inviterPin = getIdentityPin(s.signerUserId);
    if (inviterPin && !verifyStatementHex(invite.statement, invite.statementSignature, inviterPin.signingPubkeyHex, invite.statementSignatureMldsa)) {
      return 'not-mine';
    }
    if (s.kind === 1) {
      if (s.subjectUserId !== me) return 'not-mine';
      let mySharing = '';
      try {
        mySharing = getMyPublicKeyHex().toLowerCase();
      } catch {
        return 'not-mine';
      }
      if (s.subjectSharingKeyHex !== mySharing) return 'my-old-keys';
      if (hasAuthoritativeSigningKey() && s.subjectSigningKeyHex !== getSigningPublicKeyHex().toLowerCase()) return 'my-old-keys';
      return 'names-me';
    }
    const myEmail = normalizeInvitationEmail(authStore.user()?.email ?? '');
    return myEmail && s.subjectEmail === myEmail ? 'names-me' : 'not-mine';
  };
  const invitationNamesMe = (invite: ReceivedInvite): boolean => invitationCheck(invite) === 'names-me';

  /**
   * Invitations this page is waiting to see renewed, by invite id: the notice
   * version the person agreed to, and the statement it did not accept.
   * `retryRenewedInvites` accepts each by itself once a renewed statement names
   * this account.
   */
  type RenewalWait = {
    noticeVersion: string;
    statement?: string;
    since: number;
    /** The renewed statement last tried, and when to try it again after a failure. */
    triedStatement?: string;
    tries?: number;
    nextTryAt?: number;
  };
  const renewalWaits = new Map<string, RenewalWait>();
  /** A failed accept of a renewed invitation is tried again after 1, 2, 4… minutes, at most hourly. */
  const renewalRetryDelayMs = (tries: number) => Math.min(60 * 60 * 1000, 60_000 * 2 ** Math.max(0, tries - 1));
  const RENEWAL_WAIT_MAX_MS = 7 * 24 * 60 * 60 * 1000;
  // Kept by the account's canonical id; with no account, in this page's memory
  // only, never under a shared key.
  const renewalAccount = (): string | null => canonicalIdOrNull(getCurrentUserId());
  let renewalWaitsLoadedFor: string | null | undefined;
  /**
   * The waits outlive a reload: the person has agreed to join, and the
   * renewal can take as long as the inviter takes to answer "Is this really…?".
   * Kept per account in this browser, at most 7 days (an invitation's life).
   */
  const loadRenewalWaits = (): void => {
    const account = renewalAccount();
    if (renewalWaitsLoadedFor === account) return;
    renewalWaitsLoadedFor = account;
    renewalWaits.clear();
    if (!account) return;
    try {
      const saved = adoptSpellings(localStorage, RENEWAL_WAITS_SPELLINGS, account) ?? {};
      for (const [id, w] of Object.entries(saved as Record<string, RenewalWait>)) {
        if (w && typeof w.noticeVersion === 'string' && Date.now() - (w.since ?? 0) < RENEWAL_WAIT_MAX_MS) renewalWaits.set(id, w);
      }
    } catch {
      // Unreadable storage: the waits of this page load still work.
    }
  };
  const saveRenewalWaits = (): void => {
    const account = renewalAccount();
    if (!account) return;
    try {
      localStorage.setItem(`${RENEWAL_WAITS_PREFIX}.${account}`, JSON.stringify(Object.fromEntries(renewalWaits)));
    } catch {
      // Private mode or full: the waits of this page load still work.
    }
  };

  /**
   * Remember an invitation to accept once it is renewed, and when this page
   * found the mismatch itself, tell the server, which asks the circle for the
   * renewal (`POST /invites/{id}/mismatch`). An accept refused as out of date
   * has asked already. The report is best-effort: the wait holds either way,
   * and an owner's app also renews on its own.
   */
  const waitForRenewal = async (
    inviteId: string,
    noticeVersion: string,
    statement: string | undefined,
    report: boolean,
  ): Promise<void> => {
    loadRenewalWaits();
    renewalWaits.set(inviteId, { noticeVersion, statement, since: Date.now() });
    saveRenewalWaits();
    setReceivedInvites((prev) => prev.map((inv) => (inv.id === inviteId ? { ...inv, renewalRequested: true } : inv)));
    if (!report) return;
    try {
      const res = await withRetries(() => apiPost(`/api/v1/invites/${inviteId}/mismatch`));
      if (!isApiSuccess(res) && res.errorCode === 'invite_not_renewable') {
        // Nobody can renew it: nothing to wait for, and the person is told so.
        markNotRenewable(inviteId);
      } else if (!isApiSuccess(res)) {
        console.info(`[CirclesStore] mismatch report for ${inviteId} not filed: ${res.error}`);
      }
    } catch (e) {
      console.info(`[CirclesStore] mismatch report for ${inviteId} failed:`, errorLine(e));
    }
  };

  /** Stop waiting for an invitation nobody can renew, and say so on it. */
  const markNotRenewable = (inviteId: string): void => {
    loadRenewalWaits();
    if (renewalWaits.delete(inviteId)) saveRenewalWaits();
    setReceivedInvites((prev) =>
      prev.map((inv) => (inv.id === inviteId ? { ...inv, renewalRequested: false, notRenewable: true } : inv)),
    );
  };

  /**
   * Accept, by itself, every invitation this page was waiting to see renewed
   * once its renewed statement names this account, with the consent the
   * person already gave (the notice's "Join and share my location"). Run on
   * the page's own clock; returns the ids accepted.
   */
  const retryRenewedInvites = async (): Promise<string[]> => {
    loadRenewalWaits();
    if (renewalWaits.size === 0) return [];
    const invites = await fetchReceivedInvites();
    const accepted: string[] = [];
    for (const [inviteId, wait] of Array.from(renewalWaits.entries())) {
      const invite = invites.find((i) => i.id === inviteId);
      if (!invite || Date.now() - wait.since > RENEWAL_WAIT_MAX_MS) {
        // Accepted elsewhere, declined, revoked or expired: nothing to wait for.
        renewalWaits.delete(inviteId);
        saveRenewalWaits();
        continue;
      }
      if (invite.statement === wait.statement || !invitationNamesMe(invite)) continue;
      // Once per distinct renewed statement; a failed try again only after a
      // growing pause.
      if (wait.triedStatement === invite.statement && Date.now() < (wait.nextTryAt ?? 0)) continue;
      const result = await acceptReceivedInvite(inviteId, wait.noticeVersion);
      if (result.success) {
        accepted.push(inviteId);
        continue;
      }
      const still = renewalWaits.get(inviteId);
      if (still) {
        const tries = still.triedStatement === invite.statement ? (still.tries ?? 0) + 1 : 1;
        renewalWaits.set(inviteId, { ...still, triedStatement: invite.statement, tries, nextTryAt: Date.now() + renewalRetryDelayMs(tries) });
        saveRenewalWaits();
      }
    }
    if (accepted.length > 0) await fetchCircles();
    return accepted;
  };

  /**
   * Accept a received invite, with the location consent that allowed it.
   *
   * `noticeVersion` is the version that was on screen when the user agreed. The
   * caller must not call this at all until they have: declining means nothing
   * here runs and the invite is left exactly as it was.
   *
   * The consent travels with the accept and the server records it with the
   * join, in one transaction.
   *
   * The invitation is checked first. One that does not name this account as it
   * is now (most often: this account reset its password after being invited),
   * or that the server refuses as naming keys it no longer has
   * (`invite_out_of_date`), is not something to send the person back to their
   * inviter about any more: it is reported, the circle renews it (an owner's
   * or admin's app, after "Is this really…?"), and `retryRenewedInvites`
   * accepts it once it does. `errorKey: 'invitationRenewing'` + `inviter` says
   * so.
   */
  const acceptReceivedInvite = async (
    inviteId: string,
    noticeVersion: string,
  ): Promise<{
    success: boolean;
    error?: string;
    errorKey?: 'invitationRenewing' | 'invitationOtherAddress' | 'invitationInviterGone';
    inviter?: string;
  }> => {
    setLimitError(null);
    try {
      // Read the circle off the invite before it is dropped from local state
      // below: the accept response does not carry it.
      const invite = receivedInvites().find((inv) => inv.id === inviteId);
      const circleId = invite?.circleId;

      // Fail closed. Without the id there is nothing to record the consent
      // against, and accepting anyway would leave a member with no consent row,
      // whose locations are then refused from every device they own with
      // nothing to explain it. Not reachable today (`circle_id` is always on
      // the invite), but it must not become a silent skip.
      if (!circleId || !invite) {
        return {
          success: false,
          error: "Couldn't read which circle this invite is for. Reopen your invites and try again.",
        };
      }

      const inviter = invite.inviterDisplayName || '';
      if (invite.notRenewable) {
        return { success: false, errorKey: 'invitationInviterGone', error: INVITATION_INVITER_GONE };
      }
      const check = invitationCheck(invite);
      if (check === 'my-old-keys') {
        await waitForRenewal(inviteId, noticeVersion, invite.statement, true);
        return { success: false, errorKey: 'invitationRenewing', inviter, error: INVITATION_RENEWING };
      }
      if (check === 'not-mine') {
        return { success: false, errorKey: 'invitationOtherAddress', error: INVITATION_OTHER_ADDRESS };
      }

      // The consent comes with the accept (the notice's "Join the circle"),
      // and the server records it with the join in one transaction: a member
      // without a consent is not a state this can leave behind, so there is
      // nothing to record afterwards and nothing to undo.
      const response = await apiPost(`/api/v1/invites/${inviteId}/accept`, {
        location_consent: { client_notice_version: noticeVersion, surface: 'web' },
      });

      if (!isApiSuccess(response)) {
        // A child's account a parent hasn't approved: /auth/me again, and its screen takes over.
        if (response.errorCode === 'parent_approval_needed') void authStore.recheckMinor();
        if (response.errorCode === 'invite_out_of_date') {
          // The server asked the circle for the renewal itself; wait for it.
          await waitForRenewal(inviteId, noticeVersion, invite.statement, false);
          return { success: false, errorKey: 'invitationRenewing', inviter, error: INVITATION_RENEWING };
        }
        if (response.errorCode === 'invite_not_renewable') {
          markNotRenewable(inviteId);
          return { success: false, errorKey: 'invitationInviterGone', error: INVITATION_INVITER_GONE };
        }
        setLimitError(limitFromResponse(response));
        throw new Error(response.error);
      }

      // Remove from local state
      loadRenewalWaits();
      if (renewalWaits.delete(inviteId)) saveRenewalWaits();
      setReceivedInvites((prev) => prev.filter((inv) => inv.id !== inviteId));

      // Refresh circles and keys to pick up the new circle
      await fetchCircles();
      // A circle with records: the key import brings its key chain, which the
      // records' first import here needs (the circle list carries none).
      await ensureCircleKey(circleId, { force: true }).catch(() => false);

      // A minor chooses who in the circle they just joined sees their location: here, once; nothing
      // asks again.
      if (authStore.user()?.minor) setLocationChoiceCircle(circleId);

      // E2EE: upload the display name for the circle just joined, matching
      // createCircle and track-android's acceptInvite. Nothing else uploads it,
      // so without this anyone who joined from the received-invites list would
      // show to every other member as the generic "Member".
      //
      // Ordered after fetchCircles on purpose: fetchCircles is what imports the
      // key. On a circle with records it is in use only once they are accepted
      // here; until then the name is owed, and goes as soon as it is.
      await uploadEncryptedDisplayName(circleId);

      return { success: true };
    } catch (err) {
      const message = formatApiError(err);
      return { success: false, error: message };
    }
  };

  /**
   * Decline a received invite
   */
  const declineReceivedInvite = async (inviteId: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const response = await apiPost(`/api/v1/invites/${inviteId}/decline`);

      if (!isApiSuccess(response)) {
        throw new Error(response.error);
      }

      // Remove from local state
      setReceivedInvites((prev) => prev.filter((inv) => inv.id !== inviteId));

      return { success: true };
    } catch (err) {
      const message = formatApiError(err);
      return { success: false, error: message };
    }
  };

  /**
   * Block beside Decline and Join (`POST /api/v1/invites/{id}/block`): whoever
   * sent the invitation goes on Blocked people, and the invitation goes. They
   * are not told. `listFull`: Blocked people is full.
   */
  const blockReceivedInviteSender = async (inviteId: string): Promise<{ success: boolean; listFull?: boolean }> => {
    try {
      const response = await apiPost(`/api/v1/invites/${inviteId}/block`);
      if (!isApiSuccess(response)) {
        return { success: false, listFull: response.errorCode === 'blocked_people_limit' };
      }
      setReceivedInvites((prev) => prev.filter((inv) => inv.id !== inviteId));
      return { success: true };
    } catch {
      return { success: false };
    }
  };

  /**
   * E2EE: Encrypt the user's display name with the circle key and upload it.
   * Called after creating or joining a circle. While the circle's key isn't in
   * use here, the name is owed instead (`namesOwed`).
   */
  const uploadEncryptedDisplayName = async (circleId: string) => {
    if (!hasCircleKeyInUse(circleId)) {
      namesOwed.add(circleId);
      return;
    }
    namesOwed.delete(circleId);
    try {
      const encrypted = encryptDataV2(circleId, ownSealedName(), 'display_name');
      const response = await apiPut(`/api/v1/circles/${circleId}/display-name`, {
        encrypted_display_name: { nonce: encrypted.nonce, ciphertext: encrypted.ciphertext },
      });
      if (isApiSuccess(response)) namesSent.add(circleId);
    } catch (e) {
      console.warn('[CirclesStore] Failed to upload encrypted display name:', errorLine(e));
    }
  };

  /** After a records import: the names owed to circles whose keys are in use now. */
  const sendOwedNames = (): void => {
    for (const circleId of Array.from(namesOwed)) {
      if (hasCircleKeyInUse(circleId)) void uploadEncryptedDisplayName(circleId);
    }
  };

  /**
   * Persist the user's circle display order server-side (per-user
   * circle_members.position). Returns false on failure so callers can revert.
   */
  const reorderCircles = async (circleIds: string[]): Promise<boolean> => {
    try {
      const response = await apiPost<void>('/api/v1/circles/reorder', { circle_ids: circleIds });
      if (!isApiSuccess(response)) throw new Error(response.error);
      // Keep the store's own circle list in sync for any other consumer.
      setCircles((prev) => {
        if (prev.length === 0) return prev;
        const map = new Map(prev.map((c) => [c.id, c]));
        const reordered = circleIds
          .map((id) => map.get(id))
          .filter((c): c is Circle => c !== undefined);
        const missing = prev.filter((c) => !circleIds.includes(c.id));
        return [...reordered, ...missing];
      });
      return true;
    } catch (err) {
      console.error('[CirclesStore] reorderCircles error:', errorLine(err));
      return false;
    }
  };

  // ---------------------------------------------------------------------------
  // The runner carries out what this store keeps through the
  // same functions the buttons and questions call, which keep their own gates.
  // ---------------------------------------------------------------------------

  /** The keys a kept "yes" is bound to: what the person saw, or null. */
  const seenKeys = (c: PendingChange): MemberKeys | null => {
    const s = c.seen as { sharingKeyHex?: unknown; signingKeyHex?: unknown };
    return typeof s.sharingKeyHex === 'string' && typeof s.signingKeyHex === 'string' && isKeyHex(s.sharingKeyHex) && isKeyHex(s.signingKeyHex)
      ? { sharingKeyHex: s.sharingKeyHex.toLowerCase(), signingKeyHex: s.signingKeyHex.toLowerCase() }
      : null;
  };

  /** Their keys changed since what the person saw: asked once more for this change, then dropped. */
  const askOnceMore = (c: PendingChange, userId: string, keys: MemberKeys): { status: 'drop'; line: LineRef } | { status: 'needsPerson'; needs: 'question'; seen: Record<string, unknown> } =>
    (c.seen as { asked?: unknown }).asked === true
      ? { status: 'drop', line: lines.keepsChanging(c) }
      : { status: 'needsPerson', needs: 'question', seen: { question: { userId: idKey(userId), ...keys } } };

  /**
   * The line a refusal of a kept change ends with, from the codes above or
   * the server's, never its text. A 403 or 404 is no line: it couldn't run,
   * and the next re-check decides from the whole roster.
   */
  const membershipRefusalLine = (c: PendingChange, r: Extract<LiveResult, { status: 'permanent' }>): LineRef => {
    if (r.code === KEEPS_CHANGING) return lines.keepsChanging(c);
    if (r.code === INVITATION_ENDED) return lines.invitationEnded(c);
    if (r.code === NOT_OWNER_OR_ADMIN) return lines.notOwnerOrAdmin(c);
    if (r.code === MEMBER_LEFT) return lines.memberLeft(c);
    if (r.code === 'invite_limit_reached') return lines.inviteLimitReached(c);
    if (r.quota) return lines.limitReached(c, r.quota);
    return lines.notDone(c);
  };

  /**
   * Kept changes wait while the trust records they keep and read can't be
   * read or kept here: nothing is signed, nothing dropped.
   */
  const waitWhileTrustStrict = (c: PendingChange): void => {
    if (trustStrict(getCurrentUserId(), c.circleId)) throw new Error('this browser can\'t keep the circle\'s records now');
  };

  /** The re-check for a member: a fresh, complete roster pass, as the member list itself reads it. */
  const freshMemberFacts = async (circleId: string, userId: string) => {
    const roster = await fetchFullRoster(circleId);
    if (!roster) throw new Error('the roster could not be read');
    const pass = confirmRoster(circleId, roster, await currentKeyVersion(circleId));
    if (!pass) throw new Error('the roster could not be confirmed');
    const uid = idKey(userId);
    return { pass, entry: pass.entries.find((e) => e.userId === uid), verdict: pass.result.verdicts.get(uid) };
  };

  // Invite. Still an owner or admin, as the whole roster read now says; the
  // rest (already a member, already invited, the member limit) the server
  // answers with stable codes, and a look at the circle's lists says whose
  // it is.
  registerPendingKind('invite', {
    recheck: async (c) => {
      waitWhileTrustStrict(c);
      const me = myIdKey();
      const roster = await fetchFullRoster(c.circleId);
      const mine = roster?.find((m) => idKey(m.user_id || m.id || '') === me);
      // Unread, or not listing this account while the circle list does: unknown, so it waits.
      if (!me || !mine) throw new Error('the roster could not be read');
      if (!isOwnerOrAdmin((mine.role as Role) || 'member')) return { status: 'drop', line: lines.notOwnerOrAdmin(c) };
      // An invitation would let its invitee have the key: not someone the
      // chain removed after the person decided. Only a circle with
      // records can say so; the address is looked up only then. The run
      // checks again right before it signs.
      const records = refreshRecords();
      if (!records) throw new Error('the records can\'t tell yet');
      if (records.sealingDecision(c.circleId).kind === 'legacy') return { status: 'run' };
      const k = (c.inputs as { confirmed?: { userId?: unknown } }).confirmed;
      let invitee = k && typeof k.userId === 'string' ? k.userId : null;
      if (!invitee) {
        const looked = await lookupRecipient(String(c.inputs.email));
        if (!looked.answered) throw new Error('the address could not be checked');
        invitee = looked.recipient?.userId ?? null;
      }
      const removed = invitee ? removedSinceDecided(c, invitee) : false;
      if (removed === 'unknown') throw new Error('the records can\'t tell yet');
      if (removed) return { status: 'drop', line: lines.memberLeft(c) };
      return { status: 'run' };
    },
    run: async (c, ctx) => {
      const k = (c.inputs as { confirmed?: { userId?: unknown; sharingKeyHex?: unknown; signingKeyHex?: unknown } }).confirmed;
      const confirmed = k && typeof k.userId === 'string' && typeof k.sharingKeyHex === 'string' && typeof k.signingKeyHex === 'string'
        ? { userId: k.userId, sharingKeyHex: k.sharingKeyHex, signingKeyHex: k.signingKeyHex }
        : undefined;
      const sharePast = (c.inputs as { sharePast?: unknown }).sharePast === true;
      await createInvite(c.circleId, String(c.inputs.email), undefined, { run: ctx, decidedAt: decidedAtOf(c), confirmed, sharePast });
      const r = ctx.result;
      if (r?.status === 'already') {
        ctx.result = {
          status: 'already',
          line: r.code === 'invite_already_exists' ? lines.alreadyInvited(c) : r.code === 'circle_already_member' ? lines.alreadyMember(c) : undefined,
        };
      }
    },
    refusalLine: membershipRefusalLine,
  });

  /**
   * For "Let them in": what this change's own stored admission names, from the
   * whole roster read now: its keys, 'gone' when the member is no longer listed
   * (nobody to choose), or 'unknown' when that can't be told now (unread, or
   * the admission not listed yet).
   */
  type HeldAdmission = { status: 'unknown' } | { status: 'gone' } | { status: 'names'; keys: MemberKeys };
  const heldAdmission = async (circleId: string, userId: string, statementId: string): Promise<HeldAdmission> => {
    const roster = await fetchFullRoster(circleId);
    if (!roster) return { status: 'unknown' };
    const pass = confirmRoster(circleId, roster, await currentKeyVersion(circleId));
    if (!pass) return { status: 'unknown' };
    const uid = idKey(userId);
    if (!pass.entries.some((e) => e.userId === uid)) return { status: 'gone' };
    return namedBy(pass.result.verified.get(uid), statementId);
  };
  const namedBy = (verified: MembershipStatement[] | undefined, statementId: string): HeldAdmission => {
    const own = verified?.find((s) => idKey(s.statementId) === idKey(statementId));
    if (!own || own.kind !== 3 || !isKeyHex(own.subjectSharingKeyHex) || !isKeyHex(own.subjectSigningKeyHex)) return { status: 'unknown' };
    return { status: 'names', keys: { sharingKeyHex: own.subjectSharingKeyHex.toLowerCase(), signingKeyHex: own.subjectSigningKeyHex.toLowerCase() } };
  };

  // "Let them in". Still in the circle; then its own admission stored (after
  // a stop between the store and the choice), which leaves only this
  // browser's choice, never "already let in", and before "owner or admin",
  // which gates signing only; then still an owner or admin, and the keys the
  // question showed.
  registerPendingKind('letIn', {
    recheck: async (c, look) => {
      waitWhileTrustStrict(c);
      const keys = seenKeys(c);
      if (!keys) return { status: 'drop', line: lines.notDone(c) };
      const { pass, entry, verdict } = await freshMemberFacts(c.circleId, String(c.inputs.userId));
      if (!entry) return { status: 'drop', line: lines.memberLeft(c) };
      const removed = removedSinceDecided(c, entry.userId);
      if (removed === 'unknown') throw new Error('the records can\'t tell yet');
      if (removed) return { status: 'drop', line: lines.memberLeft(c) };
      if (look?.admissionHeld) {
        const held = namedBy(pass.result.verified.get(entry.userId), look.admissionHeld);
        if (held.status !== 'names') throw new Error('its stored admission is not listed yet');
        if (keysEqual(held.keys, keys)) return { status: 'run' };
        // It names other keys (it was stored late, after they changed and the
        // person answered again): the admission for these keys, as below.
      }
      if (!isOwnerOrAdmin(pass.device.myRole)) return { status: 'drop', line: lines.notOwnerOrAdmin(c) };
      // A kept yes about a late joiner, or the admission that goes with "It's
      // them", re-checks as the live question would, with the same keys: run
      // while it still holds, else dropped. Such a member is confirmed here all
      // along, so "already let in" can't decide.
      const reason = (c.inputs as { reason?: unknown }).reason;
      if (reason === 'own-pre-reset' || reason === 'reset-admit') {
        if (!entry.keys || !keysEqual(entry.keys, keys)) return { status: 'drop', line: lines.notDone(c) };
        const view = lateJoinerView(pass);
        const now = reason === 'own-pre-reset'
          ? lateJoinerOn(pass, view, entry.userId)
          : resetAdmission({
            myChainRole: view?.chainRole(pass.device.me),
            memberChainRole: view?.chainRole(entry.userId),
            listedKeys: entry.keys,
            shownKeys: keys,
            receiveOnly: false,
            eligibility: view?.eligibility.get(entry.userId),
          });
        if (now === 'unknown') throw new Error('the records can\'t tell yet');
        if (now === 'eligible') return { status: 'alreadyDone', line: lines.alreadyLetIn(c) };
        return now === 'due' ? { status: 'run' } : { status: 'drop', line: lines.notDone(c) };
      }
      // A kept yes about a late joiner re-checks as the live question would
      // (track-android lateJoinerNow): let in meanwhile (an admission from
      // any device) is done; still waiting on one of the late joiner's three
      // flags, with the keys the question showed, runs; else it's dropped.
      // Confirmed here all along, so "already let in" can't decide.
      if (reason === 'late-joiner') {
        const e = lateJoinerView(pass)?.eligibility.get(entry.userId);
        if (!e) throw new Error('the records can\'t tell yet');
        if (e.eligible) return { status: 'alreadyDone', line: lines.alreadyLetIn(c) };
        if (!e.invitationExpired && !e.invitationSignerNotChainAdmin && !e.emailInvitationWithoutSignedId) {
          return { status: 'drop', line: lines.notDone(c) };
        }
        const confirmed = verdict?.status === 'confirmed' ? verdict.keys : undefined;
        return keysEqual(confirmed, keys) ? { status: 'run' } : { status: 'drop', line: lines.notDone(c) };
      }
      if (verdict?.status === 'confirmed') return { status: 'alreadyDone', line: lines.alreadyLetIn(c) };
      if (!entry.keys) return { status: 'drop', line: lines.notDone(c) };
      if (!keysEqual(entry.keys, keys)) return askOnceMore(c, entry.userId, entry.keys);
      return { status: 'run' };
    },
    run: async (c, ctx) => {
      const keys = seenKeys(c);
      const uid = idKey(String(c.inputs.userId));
      const me = getCurrentUserId();
      if (!keys) {
        ctx.result = { status: 'permanent' };
        return;
      }
      if (ctx.admissionHeld) {
        const held = await heldAdmission(c.circleId, uid, ctx.admissionHeld);
        if (held.status === 'gone') {
          ctx.result = { status: 'done', heldId: ctx.admissionHeld };
          return;
        }
        if (held.status === 'unknown' || !me) {
          ctx.result = { status: 'transient', sent: false };
          return;
        }
        if (keysEqual(held.keys, keys)) {
          // Stored, for exactly these keys: nothing is signed again; only this
          // browser's choice is left. A write that doesn't hold waits and runs
          // again.
          ctx.result = chooseAdmitted(me, c.circleId, uid, keys, ctx.admissionHeld)
            ? { status: 'done', heldId: ctx.admissionHeld }
            : { status: 'transient', sent: false };
          if (ctx.result.status === 'done') void deliverNow(c.circleId);
          return;
        }
      }
      await admit(c.circleId, uid, keys, decidedAtOf(c), ctx);
      if (ctx.result?.status !== 'done') return;
      // The admission is stored; the choice must hold too, or the change waits
      // and runs again (its look then finds the admission held).
      if (!me || !choiceHeld(me, c.circleId, uid)) {
        ctx.result = { status: 'transient', sent: true };
        return;
      }
      // As the live answer: whoever is owed the key now gets it.
      void deliverNow(c.circleId);
    },
    chooseHeld: async (c, heldId) => {
      const uid = idKey(String(c.inputs.userId));
      const me = getCurrentUserId();
      const held = await heldAdmission(c.circleId, uid, heldId);
      if (held.status === 'gone') return true;
      if (held.status === 'unknown' || !me) return false;
      return chooseAdmitted(me, c.circleId, uid, held.keys, heldId);
    },
    refusalLine: membershipRefusalLine,
  });

  // Make admin. Only the owner may; the admission for the keys the person saw
  // is stored first, then the role. "The role already changed" is done only
  // once that admission is stored: it is found there (`admissionHeld`) or
  // this run stores it.
  registerPendingKind('promote', {
    recheck: async (c) => {
      waitWhileTrustStrict(c);
      // Kept for the circle's records before it's made.
      if (!roleChangeKeepable(c.circleId)) throw new Error('this browser can\'t keep the circle\'s role changes now');
      const keys = seenKeys(c);
      if (!keys) return { status: 'drop', line: lines.notDone(c) };
      const { pass, entry, verdict } = await freshMemberFacts(c.circleId, String(c.inputs.userId));
      if (!entry) return { status: 'drop', line: lines.memberLeft(c) };
      const removed = removedSinceDecided(c, entry.userId);
      if (removed === 'unknown') throw new Error('the records can\'t tell yet');
      if (removed) return { status: 'drop', line: lines.memberLeft(c) };
      if (pass.device.myRole !== 'owner') return { status: 'drop', line: lines.notOwnerOrAdmin(c) };
      // Confirmed: with the keys it confirms them with; for a receive-only
      // member, the recorded keys behind the number shown, never the list's.
      if (verdict?.status === 'confirmed' && verdict.keys) {
        return keysEqual(verdict.keys, keys) ? { status: 'run' } : askOnceMore(c, entry.userId, verdict.keys);
      }
      if (verdict?.status === 'conflict' && entry.keys) return askOnceMore(c, entry.userId, entry.keys);
      return { status: 'drop', line: lines.notDone(c) };
    },
    run: async (c, ctx) => {
      const keys = seenKeys(c);
      const uid = idKey(String(c.inputs.userId));
      if (!keys) {
        ctx.result = { status: 'permanent' };
        return;
      }
      let heldId: string | undefined;
      if (!ctx.admissionHeld) {
        const admission: RunContext = { requestId: ctx.requestId, beforeSend: ctx.beforeSend };
        await admit(c.circleId, uid, keys, decidedAtOf(c), admission);
        if (admission.result?.status !== 'done') {
          ctx.result = admission.result ?? { status: 'transient', sent: false };
          return;
        }
        heldId = admission.result.heldId;
      }
      try {
        await ctx.beforeRequest?.();
      } catch {
        ctx.result = { status: 'transient', sent: false };
        return;
      }
      const role = await withRetries(() => apiPut(`/api/v1/circles/${c.circleId}/members/${uid}/role`, { role: 'admin' }));
      if (!isApiSuccess(role)) {
        ctx.result = refusal(role);
        return;
      }
      roleChanged(c.circleId, uid, 'admin');
      void fetchMembers(c.circleId);
      void deliverNow(c.circleId);
      ctx.result = { status: 'done', heldId };
    },
    refusalLine: membershipRefusalLine,
    wentOut: async (c) => {
      const roster = await fetchFullRoster(c.circleId);
      if (!roster) return null;
      const uid = idKey(String(c.inputs.userId));
      const row = roster.find((m) => idKey(m.user_id || m.id || '') === uid);
      // The promotion went out with its answer lost: kept for the records as a made one is.
      if (row?.role === 'admin') roleChanged(c.circleId, uid, 'admin');
      return row?.role === 'admin' || row?.role === 'owner';
    },
  });

  // Renew an invitation ("It's them" about an invitee). The invitation is
  // still pending and ours, its original fetched and verified now; the facts
  // and the directory are checked again by renewInvitation itself.
  const renewalsToRun = new Map<string, MembershipQuestion>();
  registerPendingKind('renew', {
    recheck: async (c) => {
      renewalsToRun.delete(c.id);
      waitWhileTrustStrict(c);
      const keys = seenKeys(c);
      if (!keys) return { status: 'drop', line: lines.notDone(c) };
      const listed = await apiGet<InviteApiResponse[]>(`/api/v1/circles/${c.circleId}/invites`);
      if (!isApiSuccess(listed) || !Array.isArray(listed.data)) throw new Error('the invitations could not be read');
      // The server lists at most INVITES_LIST_LIMIT: a full list may not be all, and absence proves nothing then.
      if (listed.data.length >= INVITES_LIST_LIMIT) throw new Error('the invitation list may not be whole');
      const inv = listed.data.find((i) => i.id === c.inputs.inviteId);
      if (!inv?.statement || !inv.statement_signature || !inv.target_email) return { status: 'drop', line: lines.invitationEnded(c) };
      // A statement's ML-DSA half is checked by code loaded on demand.
      if (inv.statement_signature_mldsa) await loadMlDsa();
      const original = parseStatementHex(inv.statement);
      if (!original || !original.subjectUserId || idKey(original.statementId) !== idKey(String(c.inputs.statementId))
          || !sameId(original.subjectUserId, String(c.inputs.userId))) {
        return { status: 'drop', line: lines.invitationEnded(c) };
      }
      const ours = [getSigningPublicKeyHex(), ...getPreviousSigningPublicKeysHex()];
      if (!ours.some((k) => verifyStatementHex(inv.statement!, inv.statement_signature!, k, inv.statement_signature_mldsa))) {
        return { status: 'drop', line: lines.invitationEnded(c) };
      }
      const removed = removedSinceDecided(c, original.subjectUserId);
      if (removed === 'unknown') throw new Error('the records can\'t tell yet');
      if (removed) return { status: 'drop', line: lines.memberLeft(c) };
      renewalsToRun.set(c.id, {
        kind: 'renew',
        circleId: c.circleId,
        circleName: questionCircleName(c.circleId),
        userId: idKey(original.subjectUserId),
        name: inv.target_email,
        email: inv.target_email,
        ...keys,
        number: '',
        renewInviteId: inv.id,
        renewStatementHex: inv.statement,
        renewSignatureHex: inv.statement_signature,
      });
      return { status: 'run' };
    },
    run: async (c, ctx) => {
      const q = renewalsToRun.get(c.id);
      renewalsToRun.delete(c.id);
      if (!q) {
        ctx.result = { status: 'transient', sent: false };
        return;
      }
      await renewInvitation(q, { run: ctx, decidedAt: decidedAtOf(c), asked: (c.seen as { asked?: unknown }).asked === true });
    },
    refusalLine: membershipRefusalLine,
  });

  /**
   * The question a kept change asks, as its sealed record keeps it: whose
   * details, and exactly the keys shown. Null when it holds none.
   */
  const keptQuestion = (c: PendingChange): { userId: string; sharingKeyHex: string; signingKeyHex: string } | null => {
    const q = (c.seen as { question?: { userId?: unknown; sharingKeyHex?: unknown; signingKeyHex?: unknown } | null }).question;
    if (!q || typeof q.userId !== 'string' || typeof q.sharingKeyHex !== 'string' || typeof q.signingKeyHex !== 'string') return null;
    if (!isKeyHex(q.sharingKeyHex) || !isKeyHex(q.signingKeyHex)) return null;
    return { userId: idKey(q.userId), sharingKeyHex: q.sharingKeyHex.toLowerCase(), signingKeyHex: q.signingKeyHex.toLowerCase() };
  };

  /**
   * "It's them" (or "Let them in") to a kept change's question: the change
   * goes on with exactly the keys the question showed, and it is not asked
   * again: keys that change after this answer drop it. Cancel is the "no".
   * The question of a kept "Make admin" is the reset question, so its answer
   * is also the live reset answer: this browser now knows these keys as
   * theirs.
   */
  const answerKeptQuestion = async (change: PendingChange): Promise<void> => {
    const asked = await pendingChangesStore.answer(change.id, (c) => {
      const q = keptQuestion(c);
      if (!q) return null;
      if (c.kind === 'invite') return { inputs: { confirmed: q }, seen: { question: null } };
      return { seen: { sharingKeyHex: q.sharingKeyHex, signingKeyHex: q.signingKeyHex, asked: true, question: null } };
    });
    const q = asked ? keptQuestion(asked) : null;
    const me = myIdKey();
    if (!asked || !q || asked.kind !== 'promote' || !me) return;
    await answerQuestion({
      kind: 'reset',
      circleId: asked.circleId,
      circleName: '',
      userId: q.userId,
      name: '',
      sharingKeyHex: q.sharingKeyHex,
      signingKeyHex: q.signingKeyHex,
      receiveOnly: readCircleTrust(me, asked.circleId).approvals[q.userId]?.receiveOnly === true,
      number: '',
    }, true);
  };

  /**
   * A minor's answer about one member of a circle: whether that member sees their location there
   * (PUT /circles/{id}/members/{user_id}/location-choice). True once saved.
   */
  const setLocationChoice = async (circleId: string, memberId: string, shared: boolean): Promise<boolean> => {
    try {
      const response = await apiPut(`/api/v1/circles/${circleId}/members/${memberId}/location-choice`, { shared });
      return isApiSuccess(response);
    } catch (err) {
      console.error('[CirclesStore] setLocationChoice error:', errorLine(err));
      return false;
    }
  };

  return {
    // State (read-only)
    circles,
    replaceCircles,
    members,
    locationChoiceCircle,
    setLocationChoiceCircle,
    setLocationChoice,
    pendingInvites,
    receivedInvites,
    selectedCircleId,
    selectedCircle,
    isLoading,
    error,
    limitError,

    // Actions
    fetchCircles,
    reorderCircles,
    createCircle,
    sharesLocationWith,
    retryRenewedInvites,
    leaveCircle,
    createInvite,
    confirmInvitee,
    fetchPendingInvites,
    revokeInvite,
    removeMember,
    ejectAndRotate,
    revokeAccess,
    updateMemberRole,
    fetchMembers,
    fetchMemberNames,
    readMemberNames,
    selectCircle,
    transferOwnership,
    transferHere,
    rotateCircleKeys,
    repairCircle,
    repairDue,
    removalsOwed,
    keepPageLedger,
    handOverKept,
    finishHandOver,
    roleChangesDue,
    roleChangesTakeEffect,
    invitesTakeEffect,
    transitionDue,
    noteRecordsImported,
    adoptCreatedCircle,
    fetchReceivedInvites,
    acceptReceivedInvite,
    declineReceivedInvite,
    blockReceivedInviteSender,

    // Membership: who this browser confirms, and what follows.
    membershipView,
    joinerRanOut,
    confirmCircleRoster,
    recordMembersOf,
    memberNames,
    memberName,
    memberNameAnywhere,
    resolveMemberName,
    isMemberOfCircle,
    judgeRosterForRecords,
    sendOwedNames,
    ownName,
    /** The account's name once the profile gave it or it changed here; undefined before. */
    accountName: profileName,
    noteOwnName,
    ownNameChanged,
    // A roster already read in full elsewhere (MapView): confirm it and act on it.
    confirmRosterItems: (circleId: string, items: MemberApiResponse[]): CircleMembershipView | undefined => {
      const pass = confirmRoster(circleId, items);
      if (pass) void actOnPass(pass);
      return membershipView(circleId);
    },
    syncMembership,
    // Every page of the roster, as the server lists it (null on any failure),
    // for a reader that confirms nothing: MapView's sharing-status refresh.
    fetchFullRoster,
    deliverNow,
    anchorOnFirstKey,
    requestAccess,
    // Questions about members (one at a time, see MembershipQuestionModal).
    questions: questions as Accessor<MembershipQuestion[]>,
    answerQuestion,
    // Drop a question without answering it (its circle went away, say).
    dismissQuestion: dropQuestion,
    // Their number with these keys, for a question a kept change asks.
    numberFor,
    keptQuestion,
    answerKeptQuestion,
    memberIdsNow,
  };
}

// Export singleton store
export const circlesStore = createRoot(createCirclesStore);
