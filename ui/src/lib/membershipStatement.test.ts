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
import {
  initCrypto,
  importSigningPrivateKey,
  installSigningKeyFromSharingKey,
  importPrivateKey,
  getSigningPublicKeyHex,
  membershipStatementDigest,
} from './crypto';
import {
  encodeStatement,
  parseStatement,
  parseStatementHex,
  signStatement,
  verifyStatementHex,
  normalizeInvitationEmail,
  signInvitationToAccount,
  signAdmission,
  signRenewal,
  INVITATION_LIFETIME_SECS,
  type MembershipStatement,
} from './membershipStatement';

/**
 * The web mirror of the SDK's statement format 2. V1 to V3 are the SDK's
 * locked vectors (V1 at_version 7, V2 at 1, V3 at 1000000): the SDK asserts
 * them byte for byte, they were reproduced independently with @noble/curves +
 * @noble/hashes, and the server's `ring` verifier checks the same bytes
 * (track-backend membership_statement tests). Signing is deterministic
 * (Ed25519), so libsodium must reproduce the signatures exactly.
 */

const SEED_B64 = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('base64');
const SIGNER_PUB = '03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8';
const CIRCLE = '11111111-2222-4333-8444-555555555555';
const SIGNER = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const SUBJECT = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const ISSUED = 1790208000;
const seq = (start: number) => Array.from({ length: 32 }, (_, i) => ((start + i) & 255).toString(16).padStart(2, '0')).join('');

const V1 = '0201111111112222433384445555555555550f1e2d3c4b5a4987a6b5c4d3e2f1a0b966666666777748889999aaaaaaaaaaaa0068b46a0000000080a2bd6a0000000007000000bbbbbbbbcccc4ddd8eeeffffffffffff404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f';
const V1_SIG = '2e344b8660536b8a820b187afb5a605da203e3515931c7f98d8891e6ba4d4f3fec2b9c2cb826b86ebb2d297d4570d9cd3daa791855bfa16bc96e6461164de804';
const V2 = '020211111111222243338444555555555555a1b2c3d4e5f64a7b8c9d0e1f2a3b4c5d66666666777748889999aaaaaaaaaaaa0068b46a0000000080a2bd6a000000000100000013696e7669746565406578616d706c652e636f6d';
const V2_SIG = 'a1b897f4fcef800fc690f8f4577a25158aeec8ac9e8d66daeb22341b5c814edf93c422e0bf15281969a7834f9982862cbdca7b50e3eb66c4fd6d57e92b028a02';
const V3 = '0203111111112222433384445555555555555a5a5a5a6b6b4c7c8d8d9e9e9e9e9e9e66666666777748889999aaaaaaaaaaaa0068b46a00000000000000000000000040420f00bbbbbbbbcccc4ddd8eeeffffffffffff404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f';
const V3_SIG = 'd346b7033fdc54b406daf9c1e6992000eb265a9b8726adf64a4c6d8610b6489421935f0df36c06ce80385bb651e37bd8eec88d07fbacb4670083a418e1564f00';

const v1: MembershipStatement = {
  kind: 1,
  circleId: CIRCLE,
  statementId: '0f1e2d3c-4b5a-4987-a6b5-c4d3e2f1a0b9',
  signerUserId: SIGNER,
  issuedAt: ISSUED,
  expiresAt: ISSUED + INVITATION_LIFETIME_SECS,
  atVersion: 7,
  subjectUserId: SUBJECT,
  subjectSharingKeyHex: seq(0x40),
  subjectSigningKeyHex: seq(0x60),
};
const v2: MembershipStatement = {
  kind: 2,
  circleId: CIRCLE,
  statementId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  signerUserId: SIGNER,
  issuedAt: ISSUED,
  expiresAt: ISSUED + INVITATION_LIFETIME_SECS,
  atVersion: 1,
  subjectEmail: '  Invitee@Example.COM \n',
};
const v3: MembershipStatement = { ...v1, kind: 3, statementId: '5a5a5a5a-6b6b-4c7c-8d8d-9e9e9e9e9e9e', expiresAt: 0, atVersion: 1_000_000 };

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const unhex = (h: string) => Uint8Array.from(Buffer.from(h, 'hex'));

describe('membership statements (format 2)', () => {
  beforeAll(async () => {
    await initCrypto();
    importSigningPrivateKey(SEED_B64);
  });

  it('the vector seed gives the shared signer key', () => {
    expect(getSigningPublicKeyHex()).toBe(SIGNER_PUB);
  });

  it('encodes, signs and parses the three vectors byte for byte', () => {
    importSigningPrivateKey(SEED_B64);
    for (const [s, bytes, sig] of [[v1, V1, V1_SIG], [v2, V2, V2_SIG], [v3, V3, V3_SIG]] as const) {
      expect(hex(encodeStatement(s))).toBe(bytes);
      const signed = signStatement(s);
      expect(signed.statementHex).toBe(bytes);
      expect(signed.signatureHex).toBe(sig);
      expect(verifyStatementHex(bytes, sig, SIGNER_PUB)).toBe(true);
    }
    expect(parseStatementHex(V2)?.subjectEmail).toBe('invitee@example.com');
    expect(parseStatementHex(V1)).toMatchObject({ kind: 1, atVersion: 7, subjectUserId: SUBJECT, subjectSharingKeyHex: seq(0x40) });
    expect(parseStatementHex(V3)).toMatchObject({ kind: 3, expiresAt: 0, atVersion: 1_000_000 });
  });

  it('every flipped bit fails, and the wrong domain fails', () => {
    for (const [bytes, sig] of [[V1, V1_SIG], [V2, V2_SIG], [V3, V3_SIG]]) {
      const b = unhex(bytes);
      for (let i = 0; i < b.length * 8; i++) {
        const t = b.slice();
        t[i >> 3] ^= 1 << (i & 7);
        expect(verifyStatementHex(hex(t), sig, SIGNER_PUB), `bit ${i}`).toBe(false);
      }
    }
    // A statement signature is not a wrap signature (different digest).
    expect(hex(membershipStatementDigest(unhex(V1)))).not.toBe(V1.slice(0, 64));
    // Another key never verifies.
    expect(verifyStatementHex(V1, V1_SIG, seq(0x60))).toBe(false);
  });

  it('kind, length, version and range confusion is malformed', () => {
    const relabel = (h: string, kind: number) => { const b = unhex(h); b[1] = kind; return b; };
    expect(() => parseStatement(relabel(V1, 2))).toThrow();
    expect(() => parseStatement(relabel(V2, 1))).toThrow();
    expect(() => parseStatement(relabel(V1, 3))).toThrow();
    expect(() => parseStatement(relabel(V3, 1))).toThrow();
    expect(() => parseStatement(unhex(V1 + '00'))).toThrow();
    expect(() => parseStatement(unhex(V1).subarray(0, 149))).toThrow();
    const format1 = unhex(V1); format1[0] = 1;
    expect(() => parseStatement(format1)).toThrow();
    for (const bad of [0, 1_000_001]) {
      const b = unhex(V1);
      new DataView(b.buffer).setUint32(66, bad, true);
      expect(() => parseStatement(b), `at_version ${bad}`).toThrow();
    }
    const shouty = unhex(V2); shouty[71] = 'I'.charCodeAt(0);
    expect(() => parseStatement(shouty)).toThrow();
  });

  it('normalizes emails exactly as the SDK and the server do', () => {
    expect(normalizeInvitationEmail('  Invitee@Example.COM \n')).toBe('invitee@example.com');
    expect(normalizeInvitationEmail('dön@example.com')).toBeNull();
    expect(normalizeInvitationEmail('   ')).toBeNull();
    expect(normalizeInvitationEmail('no-at-sign')).toBeNull();
  });

  it('the kind-specific signers fill a fresh id, now, the expiry and the version', () => {
    importSigningPrivateKey(SEED_B64);
    const a = signInvitationToAccount({
      circleId: CIRCLE, signerUserId: SIGNER, atVersion: 3,
      subjectUserId: SUBJECT, subjectSharingKeyHex: seq(0x40).toUpperCase(), subjectSigningKeyHex: seq(0x60),
    });
    expect(a.statement.expiresAt - a.statement.issuedAt).toBe(INVITATION_LIFETIME_SECS);
    expect(a.statement.atVersion).toBe(3);
    expect(a.statement.subjectSharingKeyHex).toBe(seq(0x40));
    expect(verifyStatementHex(a.statementHex, a.signatureHex, SIGNER_PUB)).toBe(true);
    const b = signAdmission({
      circleId: CIRCLE, signerUserId: SIGNER, atVersion: 3,
      subjectUserId: SUBJECT, subjectSharingKeyHex: seq(0x40), subjectSigningKeyHex: seq(0x60),
    });
    expect(b.statement.expiresAt).toBe(0);
    expect(b.statement.statementId).not.toBe(a.statement.statementId);
  });

  it('refuses to sign with the stand-in signing key', () => {
    importPrivateKey(Buffer.from(Array.from({ length: 32 }, () => 7)).toString('base64'));
    installSigningKeyFromSharingKey();
    expect(() => signStatement(v1)).toThrow();
    importSigningPrivateKey(SEED_B64);
  });
});

/**
 * The one renewal (the SDK's `renewInvitation`): the same invitation for its
 * invitee's new keys. Only the keys, the version and the signer change; the
 * id, issue time, expiry, kind and account are the original's, so a renewal
 * can never extend an invitation or revive one under a new id. Track refuses
 * anything else too.
 */
describe('signRenewal', () => {
  beforeAll(async () => {
    await initCrypto();
    importSigningPrivateKey(SEED_B64);
  });

  const newKeys = { sharingKeyHex: seq(0x90), signingKeyHex: seq(0xb0) };

  it('changes only the keys, the version and the signer', () => {
    const renewed = signRenewal(v1, newKeys, 9, SIGNER);
    const s = parseStatementHex(renewed.statementHex)!;
    expect(s).toEqual({ ...v1, atVersion: 9, subjectSharingKeyHex: newKeys.sharingKeyHex, subjectSigningKeyHex: newKeys.signingKeyHex });
    expect(verifyStatementHex(renewed.statementHex, renewed.signatureHex, SIGNER_PUB)).toBe(true);
  });

  it('never renews an address invitation, the same keys, or to an older version', () => {
    expect(() => signRenewal(v2, newKeys, 9, SIGNER)).toThrow(/only an invitation to an account/);
    expect(() => signRenewal(v1, { sharingKeyHex: v1.subjectSharingKeyHex!, signingKeyHex: v1.subjectSigningKeyHex! }, 9, SIGNER)).toThrow(
      /same keys need none/,
    );
    expect(() => signRenewal(v1, newKeys, 6, SIGNER)).toThrow(/older version/);
  });
});

/**
 * This account never signs a statement naming the personal key's slot as
 * its circle. Its signature naming someone into a nil "circle" would
 * confirm them there for every device, which is how a server's puppet would
 * be handed the personal key.
 */
describe('no statement for the personal key\'s slot', () => {
  beforeAll(async () => {
    await initCrypto();
    importSigningPrivateKey(SEED_B64);
  });

  const NIL = '00000000-0000-0000-0000-000000000000';
  const subject = { signerUserId: SIGNER, atVersion: 1, subjectUserId: SUBJECT, subjectSharingKeyHex: seq(0x40), subjectSigningKeyHex: seq(0x60) };

  it('admissions, invitations, renewals and explicit statements are all refused, in any spelling of the nil id', () => {
    for (const circleId of [NIL, NIL.replace(/-/g, ''), NIL.toUpperCase()]) {
      expect(() => signAdmission({ circleId, ...subject }), circleId).toThrow(/personal key/);
      expect(() => signInvitationToAccount({ circleId, ...subject }), circleId).toThrow(/personal key/);
      expect(() => signStatement({ ...v1, circleId }), circleId).toThrow(/personal key/);
      expect(() => signRenewal({ ...v1, circleId }, { sharingKeyHex: seq(0x90), signingKeyHex: seq(0xb0) }, 9, SIGNER), circleId).toThrow(/personal key/);
    }
    // A circle's own statement still goes.
    expect(signAdmission({ circleId: CIRCLE, ...subject }).statement.circleId).toBe(CIRCLE);
  });
});

describe('an owner\'s or admin\'s own admission of its current keys, signer = subject, byte for byte', () => {
  // The SDK's locked V4 (mobile-sdk tests/membership_statements.rs
  // the_self_admission_vector_is_locked; reproduced independently with @noble).
  const V4 = '0203111111112222433384445555555555557c7c7c7c8d8d4e9eafafb0b0b0b0b0b066666666777748889999aaaaaaaaaaaa0068b46a0000000000000000000000000200000066666666777748889999aaaaaaaaaaaa358072d6365880d1aeea329adf9121383851ed21a28e3b75e965d0d2cd16625403a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8';
  const V4_DIGEST = '6db95d95fb49068f0aeff6a3471c799feacfd07ad208198e15de815cbe4283e9';
  const V4_SIG = 'bfc123405c7f3a3e3323580880ae9820782403e537235926cc415bc10939e0fa07b6e9c567839857dec6b350faef9a297db2b178250a2d40b932e4b4b7e7a903';
  const SUBJECT_SHARING = '358072d6365880d1aeea329adf9121383851ed21a28e3b75e965d0d2cd166254';
  const v4: MembershipStatement = {
    kind: 3,
    circleId: CIRCLE,
    statementId: '7c7c7c7c-8d8d-4e9e-afaf-b0b0b0b0b0b0',
    signerUserId: SIGNER,
    issuedAt: ISSUED,
    expiresAt: 0,
    atVersion: 2,
    subjectUserId: SIGNER,
    subjectSharingKeyHex: SUBJECT_SHARING,
    subjectSigningKeyHex: SIGNER_PUB,
  };

  /** The X25519 public key of the seed start..start+31. */
  const sodiumScalarBaseOf = (start: number) => sodiumInit.crypto_scalarmult_base(Uint8Array.from({ length: 32 }, (_, i) => (start + i) & 255));

  beforeAll(async () => {
    await initCrypto();
    await sodiumInit.ready;
    importSigningPrivateKey(SEED_B64);
  });

  it('every flipped bit fails, and another key never verifies', () => {
    const b = unhex(V4);
    for (let i = 0; i < b.length * 8; i++) {
      const t = b.slice();
      t[i >> 3] ^= 1 << (i & 7);
      expect(verifyStatementHex(hex(t), V4_SIG, SIGNER_PUB), `bit ${i}`).toBe(false);
    }
    expect(verifyStatementHex(V4, V4_SIG, seq(0x60))).toBe(false);
  });

  it('its bytes, digest and signature are the shared vector\'s; the subject\'s sharing key is the X25519 key of seed 0x20..0x3f', () => {
    expect(getSigningPublicKeyHex()).toBe(SIGNER_PUB);
    expect(hex(encodeStatement(v4))).toBe(V4);
    expect(hex(membershipStatementDigest(unhex(V4)))).toBe(V4_DIGEST);
    const signed = signStatement(v4);
    expect([signed.statementHex, signed.signatureHex]).toEqual([V4, V4_SIG]);
    expect(verifyStatementHex(V4, V4_SIG, SIGNER_PUB)).toBe(true);
    expect(parseStatement(unhex(V4))).toEqual(v4);
    expect(Buffer.from(sodiumScalarBaseOf(0x20)).toString('hex')).toBe(SUBJECT_SHARING);
  });

  it('signAdmission passes signer = subject straight through: the same kind-3 fields, a fresh id and time aside', () => {
    const signed = signAdmission({ circleId: CIRCLE, signerUserId: SIGNER, atVersion: 2, subjectUserId: SIGNER, subjectSharingKeyHex: SUBJECT_SHARING, subjectSigningKeyHex: SIGNER_PUB });
    expect({ ...parseStatementHex(signed.statementHex)!, statementId: v4.statementId, issuedAt: ISSUED }).toEqual(v4);
    expect(verifyStatementHex(signed.statementHex, signed.signatureHex, SIGNER_PUB)).toBe(true);
  });
});
