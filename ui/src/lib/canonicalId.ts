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
 * The one spelling of an id this browser keys anything by: the UUID's bytes,
 * written lower case and hyphenated. The server may serve the same id in
 * another case or without hyphens (an invitation parses either into the same
 * bytes), so every per-account store and the pin and key-memory boundary key
 * by this form: a spelling can't open a fresh, empty namespace, and a pin
 * can't be missed.
 */

import { bytesToUuid, uuidToBytes } from './refreshRecord';

/** `id` in its canonical spelling; anything that isn't a UUID throws. */
export function canonicalId(id: string): string {
  if (typeof id !== 'string') throw new Error('not a UUID');
  return bytesToUuid(uuidToBytes(id));
}

/** `canonicalId`, or null for anything that isn't a UUID. */
export function canonicalIdOrNull(id: unknown): string | null {
  if (typeof id !== 'string') return null;
  try {
    return canonicalId(id);
  } catch {
    return null;
  }
}

/**
 * The key an id is kept or compared under: its canonical spelling where it is a
 * UUID, else trimmed and lower-cased (older keys, the `${kind}:${uid}` question
 * keys). It never throws: a page map may hold whatever a kept change held.
 */
export function idKey(id: string): string {
  return canonicalIdOrNull(id) ?? String(id).trim().toLowerCase();
}

/** Whether two ids name the same UUID, whatever their spelling; nothing that isn't a UUID matches anything. */
export function sameId(a: unknown, b: unknown): boolean {
  const x = canonicalIdOrNull(a);
  return x !== null && x === canonicalIdOrNull(b);
}

/**
 * Whether `id` is the nil UUID in any spelling a parser here or the SDK's
 * takes: hyphens anywhere or none, braces, `urn:uuid:`, any case, padded. It
 * is the slot the personal key is kept under (crypto.ts SELF_CIRCLE_ID),
 * never a circle: a server that lists a "circle" with that id could otherwise
 * reach the personal key through the circle-key paths, by a rotation that
 * links it under a key it holds or a delivery that wraps it to an account of
 * its own. Wider than `canonicalId` on purpose: crypto.ts's own uuidToBytes
 * takes braces, so a signature over "{nil}" binds the nil bytes too.
 */
export function namesPersonalSlot(id: unknown): boolean {
  if (typeof id !== 'string') return false;
  return /^0{32}$/.test(id.trim().toLowerCase().replace(/^urn:uuid:/, '').replace(/[{}-]/g, ''));
}

/**
 * A circle id as a server names one, in its canonical spelling; null for one
 * that isn't a UUID and for the personal key's slot in any spelling: such an
 * entry is no circle, and is dropped or refused where it comes in.
 */
export function circleIdFromServer(id: unknown): string | null {
  const canonical = canonicalIdOrNull(id);
  return canonical === null || namesPersonalSlot(id) ? null : canonical;
}

/**
 * The rows of a circle list a server served that name a circle, each with its
 * id canonical, in the order served. Any other row is dropped, and how many is
 * logged (never the ids): the rest of the list is used.
 */
export function circleRowsFromServer<T extends { id?: unknown }>(rows: readonly T[], where: string): Array<T & { id: string }> {
  const kept: Array<T & { id: string }> = [];
  for (const row of rows) {
    const id = circleIdFromServer(row?.id);
    if (id !== null) kept.push({ ...row, id });
  }
  if (kept.length < rows.length) console.warn(`[circles] ${where}: dropped ${rows.length - kept.length} row(s) that name no circle`);
  return kept;
}

/**
 * `rows` without any whose id (in its canonical spelling) is served more than
 * once: every row with such an id goes, and the count is logged. A place's id
 * isn't bound in its AAD, so a replayed or shared row carrying my place's id
 * ahead of mine would steer every first-match lookup, the alert geometry
 * included. Failing closed: an id served twice names nothing.
 */
export function rowsWithUniqueIds<T extends { id: string }>(rows: readonly T[], where: string): T[] {
  const idOf = (id: string) => canonicalIdOrNull(id) ?? id;
  const served = new Map<string, number>();
  for (const row of rows) served.set(idOf(row.id), (served.get(idOf(row.id)) ?? 0) + 1);
  const kept = rows.filter((row) => served.get(idOf(row.id)) === 1);
  if (kept.length < rows.length) console.warn(`[places] ${where}: ${rows.length - kept.length} row(s) share an id: none of them is used`);
  return kept;
}
