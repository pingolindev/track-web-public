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
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { createHash } from 'crypto';
import sodiumInit from 'libsodium-wrappers-sumo';
import { initCrypto, verifyEd25519Digest } from './crypto';
import {
  anchorTagMatches,
  circleSecret,
  decodeHead,
  encodeBody,
  encodeHead,
  headDigest,
  keyCommitment,
  keyTagMatches,
  memberCode,
  parseWire,
  recordChain,
  recordWireChain,
  uuidToBytes,
  wireBytes,
  type RecordFormat,
  type WireRecord,
} from './refreshRecord';

/**
 * The format-2 vectors, made by an independent generator. The web pins each
 * file by sha256 and rebuilds every value in it with its own code, every one
 * read, as the SDK's `mod v2_vectors` does (refresh_record.rs).
 * refreshImport.v2.test.ts runs them through the importer.
 */

const VECTORS = resolve(__dirname, '__vectors__');
const LOCKED: Record<string, string> = {
  'refresh_record_v2_switch.txt': '8e4029feeff6740a4f8cbefeb32f588041b4449444bbcc81ff9de51708f043b4',
  'refresh_record_v2_genesis.txt': '8bb6e64cff778fd5b2d87a58f1c1acdcd05e6951ad310536bd08683db0029f83',
  'refresh_record_v2_transition.txt': '116bcf72636ddba6612a62136563641a6cecbfab78a73b28245a4f02d7c66449',
  'refresh_record_v2_misattributed.txt': '1a1df096102a7278f11c943890aba1bfb893707d2c770a5fe75813d2c8148d11',
  'refresh_record_v2_format_down.txt': '641c63d79bf17e0a3a6b5093b94445ec6192893931058f0bdae027c54190343a',
};

let sodium: typeof sodiumInit;
beforeAll(async () => {
  await sodiumInit.ready;
  sodium = sodiumInit;
  await initCrypto();
});

const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** A vector file, and every name read from it. */
class VectorFile {
  private readonly values = new Map<string, string>();
  private readonly read = new Set<string>();

  constructor(text: string) {
    for (const line of text.split('\n')) {
      if (!line || line.startsWith('#')) continue;
      const at = line.indexOf('=');
      if (at < 0) throw new Error('name=value');
      this.values.set(line.slice(0, at), line.slice(at + 1));
    }
  }

  str(name: string): string {
    const value = this.values.get(name);
    if (value === undefined) throw new Error(`${name} is missing`);
    this.read.add(name);
    return value;
  }

  has(name: string): boolean {
    return this.values.has(name);
  }

  bytes(name: string): Uint8Array {
    const value = this.str(name);
    if (!/^(?:[0-9a-f]{2})*$/.test(value)) throw new Error(`${name} is not hex`);
    return Uint8Array.from(Buffer.from(value, 'hex'));
  }

  b32(name: string): Uint8Array {
    const b = this.bytes(name);
    if (b.length !== 32) throw new Error(`${name} is not 32 bytes`);
    return b;
  }

  wire(name: string): [WireRecord, Uint8Array] {
    return [parseWire(this.bytes(`${name}_record_wire`)), this.bytes(`${name}_signature`)];
  }

  allRead(): string[] {
    return [...this.values.keys()].filter((k) => !this.read.has(k)).sort();
  }
}

function file(name: string): VectorFile {
  return new VectorFile(readFileSync(resolve(VECTORS, name), 'utf8'));
}

/**
 * What a file holds: its records in chain order (name, the one before it, who
 * signed it: the named signer unless it says otherwise), its copies (name, of,
 * how it differs, the record after the original), its links and its heads
 * (name, whose, the record at its version).
 */
interface Plan {
  records: Array<[string, string | null, string | null]>;
  copies: Array<[string, string, string, string]>;
  links: Array<[number, number]>;
  heads: Array<[string, string, string]>;
  /** A format-1 record after a format-2 one: the file's format going down. */
  formatDown: string | null;
}

/** Every value of `f`, rebuilt with the web's own code. */
function check(f: VectorFile, plan: Plan): void {
  const circle = uuidToBytes(f.str('circle_id'));
  expect(Number.isInteger(Number(f.str('now')))).toBe(true);
  const anchor = Number(f.str('anchor'));
  const key = (v: number) => f.b32(`key_v${v}`);
  const secret = circleSecret(key(anchor));
  expect(toHex(secret), 'S from the anchor key').toBe(toHex(f.b32('S')));
  const members = new Map<string, [string, Uint8Array]>();
  const signingKeyOf = (who: string) => sodium.crypto_sign_seed_keypair(f.b32(`${who}_signing_seed`)).publicKey;
  for (const who of ['A', 'B', 'C', 'D']) {
    const uid = uuidToBytes(f.str(`${who}_user_id`));
    const signing = signingKeyOf(who);
    expect(toHex(signing), `${who}'s signing key`).toBe(toHex(f.b32(`${who}_signing_pk`)));
    const code = memberCode(secret, uid);
    expect(toHex(code), `${who}'s code`).toBe(toHex(f.b32(`${who}_code`)));
    const commitment = keyCommitment(secret, code, f.b32(`${who}_sharing_pk`), signing);
    expect(toHex(commitment), `${who}'s commitment`).toBe(toHex(f.b32(`${who}_commitment`)));
    members.set(toHex(code), [who, signing]);
  }
  // The record a format going down links: its chain value is printed.
  const downLinks = plan.formatDown ? plan.records.find(([n]) => n === plan.formatDown)?.[1] ?? null : null;
  const read = new Map<string, [WireRecord, Uint8Array]>();
  const each = (name: string, signedBy: string | null, keyTagHolds: boolean): [WireRecord, Uint8Array] => {
    const [wire, signature] = f.wire(name);
    expect(toHex(wireBytes(wire)), `${name} as it travels`).toBe(toHex(f.bytes(`${name}_record_wire`)));
    const body = f.bytes(`${name}_body`);
    expect(toHex(wire.bodyBytes), `${name}'s body`).toBe(toHex(body));
    expect(toHex(encodeBody(wire.body)), `${name}'s body, encoded again`).toBe(toHex(body));
    expect(toHex(wire.body.circleId), `${name}'s circle`).toBe(toHex(circle));
    const format = Number(f.str(`${name}_format`)) as RecordFormat;
    expect(wire.body.format, `${name}'s format`).toBe(format);
    expect(toHex(wire.digest), `${name}'s digest`).toBe(toHex(f.b32(`${name}_record_digest`)));
    expect(toHex(wire.keyTag), `${name}'s key tag`).toBe(toHex(f.b32(`${name}_key_tag`)));
    expect(keyTagMatches(wire, key(wire.body.version)), `${name}'s key tag under its key`).toBe(keyTagHolds);
    const anchorName = `${name}_anchor_tag`;
    expect(wire.anchorTag ? toHex(wire.anchorTag) : null, `${name}'s anchor tag`).toBe(f.has(anchorName) ? toHex(f.b32(anchorName)) : null);
    expect(toHex(wire.signedDigest), `${name}'s signed digest`).toBe(toHex(f.b32(`${name}_signed_digest`)));
    const chainName = `${name}_chain`;
    if (format === 1 || downLinks === name) {
      expect(toHex(recordChain(wire)), `${name}'s chain value`).toBe(toHex(f.b32(chainName)));
    } else {
      expect(f.has(chainName), 'only a format-1 record prints its chain value').toBe(false);
    }
    expect(toHex(recordWireChain(wire, signature)), `${name}'s wire_chain`).toBe(toHex(f.b32(`${name}_wire_chain`)));
    // Who its signature verifies under: whoever signed it, and the member its
    // signer entry names only when that is the same one.
    const named = members.get(toHex(wire.body.signerCode))![0];
    for (const [who] of members.values()) {
      const verifies = verifyEd25519Digest(signature, wire.signedDigest, signingKeyOf(who));
      expect(verifies, `${name} under ${who}'s key (named: ${named})`).toBe(signedBy === who);
    }
    return [wire, signature];
  };
  for (const [name, , signedBy] of plan.records) {
    const named = members.get(toHex(f.wire(name)[0].body.signerCode))![0];
    read.set(name, each(name, signedBy ?? named, true));
  }
  // Each links the one before by its own format; a genesis or a transition
  // none; formats only go up but where the file says.
  for (const [name, before] of plan.records) {
    const [wire] = read.get(name)!;
    if (before === null) {
      expect(['genesis', 'transition'], `${name} starts the chain`).toContain(wire.body.kind);
      expect(toHex(wire.body.prevChain), `${name} links nothing`).toBe(toHex(new Uint8Array(32)));
    } else {
      const [prev, prevSignature] = read.get(before)!;
      expect(wire.body.prevVersion, `${name} moves off ${before}`).toBe(prev.body.version);
      const linked = wire.body.format === 2 ? recordWireChain(prev, prevSignature) : recordChain(prev);
      expect(toHex(wire.body.prevChain), `${name} links ${before} by its format`).toBe(toHex(linked));
      expect(wire.body.format < prev.body.format, `${name}'s format against ${before}'s`).toBe(plan.formatDown === name);
    }
  }
  for (const [name, of, how, successor] of plan.copies) {
    const [original, originalSignature] = read.get(of)!;
    const signedBy = how.startsWith('resigned by ') ? how.slice('resigned by '.length) : null;
    const [copy, signature] = each(name, signedBy, how !== 'key tag');
    expect(toHex(copy.bodyBytes), `${name} is a copy of ${of}'s body`).toBe(toHex(original.bodyBytes));
    if (how === 'signature') {
      expect(toHex(copy.keyTag) === toHex(original.keyTag) && toHex(signature) !== toHex(originalSignature), `${name}: only its signature differs`).toBe(true);
    } else if (how === 'key tag' || how === 'anchor tag') {
      expect(toHex(signature), `${name}: its signature is ${of}'s`).toBe(toHex(originalSignature));
    } else {
      expect(signedBy !== null && toHex(signature) !== toHex(originalSignature), `${name}: signed again`).toBe(true);
    }
    expect(toHex(recordChain(copy)), `${name} has ${of}'s body chain`).toBe(toHex(recordChain(original)));
    expect(toHex(recordWireChain(copy, signature)), `${name}'s wire differs`).not.toBe(toHex(recordWireChain(original, originalSignature)));
    const [next] = read.get(successor)!;
    expect(toHex(next.body.prevChain), `${successor} links ${of}`).toBe(toHex(recordWireChain(original, originalSignature)));
    expect(toHex(next.body.prevChain), `${successor} never links ${name}`).not.toBe(toHex(recordWireChain(copy, signature)));
  }
  for (const [from, to] of plan.links) {
    const nonce = f.bytes(`link_${from}_${to}_nonce`);
    const sealed = f.bytes(`link_${from}_${to}_encrypted_key`);
    const opened = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, sealed, null, nonce, key(from));
    expect(toHex(opened), `link ${from} → ${to} carries key ${to}`).toBe(toHex(key(to)));
  }
  for (const [name, who, record] of plan.heads) {
    const bytes = f.bytes(name);
    const head = decodeHead(bytes);
    const [wire, signature] = read.get(record)!;
    const value = head.format === 2 ? recordWireChain(wire, signature) : recordChain(wire);
    expect([toHex(head.circleId), toHex(head.userId), head.version, toHex(head.chain)], `${name} names ${record} in its own format`)
      .toEqual([toHex(circle), toHex(uuidToBytes(f.str(`${who}_user_id`))), wire.body.version, toHex(value)]);
    expect(toHex(encodeHead(head)), `${name}, encoded again`).toBe(toHex(bytes));
    const digest = headDigest(bytes);
    expect(toHex(digest), `${name}'s digest`).toBe(toHex(f.b32(`${name}_digest`)));
    expect(verifyEd25519Digest(f.bytes(`${name}_signature`), digest, signingKeyOf(who)), `${name} under ${who}'s key`).toBe(true);
  }
  expect(f.allRead(), 'values nobody checked').toEqual([]);
}

describe('the format-2 vectors: every value, rebuilt by the web', () => {
  it('the five v2 files are the locked bytes', () => {
    for (const [name, sha] of Object.entries(LOCKED)) {
      expect(createHash('sha256').update(readFileSync(resolve(VECTORS, name))).digest('hex'), name).toBe(sha);
    }
  });

  it('the switch links format-1 history and then whole wires', () => {
    const f = file('refresh_record_v2_switch.txt');
    check(f, {
      records: [['r1', null, null], ['r2', 'r1', null], ['r3', 'r2', null], ['r4', 'r3', null]],
      copies: [],
      links: [[2, 1], [3, 2], [4, 3]],
      heads: [['head_B_v2_format1', 'B', 'r2'], ['head_B_v2_format2', 'B', 'r2'], ['head_A_v4_format2', 'A', 'r4']],
      formatDown: null,
    });
  });

  it('a format-2 genesis and the copies of its eject that must not link', () => {
    const f = file('refresh_record_v2_genesis.txt');
    check(f, {
      records: [['r1', null, null], ['r2', 'r1', null], ['r3', 'r2', null], ['r4', 'r3', null]],
      copies: [
        ['r3_copy_flipped_signature', 'r3', 'signature', 'r4'],
        ['r3_copy_flipped_key_tag', 'r3', 'key tag', 'r4'],
        ['r3_copy_resigned_by_C', 'r3', 'resigned by C', 'r4'],
      ],
      links: [[2, 1], [3, 2], [4, 3]],
      heads: [['head_C_v4_format2', 'C', 'r4']],
      formatDown: null,
    });
  });

  it('a format-2 transition and the copies that must not link', () => {
    const f = file('refresh_record_v2_transition.txt');
    const [r5] = f.wire('r5');
    expect(anchorTagMatches(r5, f.b32('key_v4')), 'the anchor tag, over the anchor key').toBe(true);
    check(f, {
      records: [['r5', null, null], ['r6', 'r5', null]],
      copies: [['r5_copy_flipped_anchor_tag', 'r5', 'anchor tag', 'r6'], ['r5_copy_flipped_key_tag', 'r5', 'key tag', 'r6']],
      links: [[2, 1], [3, 2], [4, 3], [5, 4], [6, 4]],
      heads: [['head_C_v6_format2', 'C', 'r6']],
      formatDown: null,
    });
  });

  it('a misattributed record is linked by the record after it', () => {
    const f = file('refresh_record_v2_misattributed.txt');
    // r3's signer entry names the owner A; C's key signed it.
    check(f, {
      records: [['r1', null, null], ['r2', 'r1', null], ['r3', 'r2', 'C'], ['r4', 'r3', null]],
      copies: [],
      links: [[2, 1], [3, 2], [4, 3]],
      heads: [['head_A_v4_format2', 'A', 'r4']],
      formatDown: null,
    });
    const [r3] = f.wire('r3');
    const [r4] = f.wire('r4');
    expect([r3.body.entries.filter((e) => e.state === 'removed').length, r4.body.kind]).toEqual([1, 'repair']);
  });

  it('a format-1 record after a format-2 one breaks only the format rule', () => {
    const f = file('refresh_record_v2_format_down.txt');
    check(f, {
      records: [['r1', null, null], ['r2', 'r1', null], ['r3', 'r2', null]],
      copies: [],
      links: [[2, 1], [3, 2]],
      heads: [],
      formatDown: 'r3',
    });
    const [r2] = f.wire('r2');
    const [r3] = f.wire('r3');
    const same = (w: WireRecord) => w.body.entries.map((e) => [toHex(e.code), e.state, e.role, toHex(e.commitment)]);
    expect(same(r3), 'it names everyone r2 names, as r2 names them').toEqual(same(r2));
  });
});
