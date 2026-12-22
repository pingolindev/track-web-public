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
 * A per-account store kept under another spelling of the account id (another
 * case, no hyphens) is adopted into the key of the canonical spelling, the
 * restrictive way and with nothing dropped:
 *  - the sources are the canonical key, when there, and every other key under
 *    the store's prefix whose suffix is a spelling of the same account; a source
 *    whose text can't be read is left as it is;
 *  - the store's `fold` merges them, the canonical key's first, and names the
 *    sources that held a value in conflict (the one kept and the one not);
 *  - when anything conflicted, every source's text is first copied verbatim
 *    to `<key>.premerge`, never overwritten once there;
 *  - the merged value is written to the canonical key, and another spelling is
 *    removed only once that write reads back identical, and only when it held
 *    no conflict.
 * A storage that throws adopts nothing and removes nothing: this load uses what
 * the canonical key holds.
 */

import { canonicalIdOrNull } from './canonicalId';

export const PREMERGE_SUFFIX = '.premerge';

export interface SpellingSource<T> {
  key: string;
  value: T;
}

export interface Folded<T> {
  value: T;
  /** The source keys that held a value in conflict: the one kept, and every one discarded. */
  lost: Set<string>;
}

export interface SpellingStore<T> {
  /** Keys are `${prefix}.${account}`. */
  prefix: string;
  /** The stored text read back, or null when it doesn't read. */
  parse(text: string): T | null;
  text(value: T): string;
  /** The sources merged, the canonical key's first (when there). */
  fold(sources: Array<SpellingSource<T>>): Folded<T>;
  /** The canonical key's value alone is already as `fold` would leave it (nothing to rewrite). */
  settled(value: T): boolean;
}

/** Every key under `prefix` that names `account` (canonical) in another spelling, in a fixed order. */
export function otherSpellings(storage: Storage, prefix: string, account: string): string[] {
  const canonicalKey = `${prefix}.${account}`;
  const out: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key || key === canonicalKey || !key.startsWith(`${prefix}.`)) continue;
    if (canonicalIdOrNull(key.slice(prefix.length + 1)) === account) out.push(key);
  }
  return out.sort();
}

/** The account's value of the store, other spellings adopted (see above); null when nothing is kept. */
export function adoptSpellings<T>(storage: Storage, store: SpellingStore<T>, account: string): T | null {
  const canonicalKey = `${store.prefix}.${account}`;
  let canonicalText: string | null;
  try {
    canonicalText = storage.getItem(canonicalKey);
  } catch {
    return null;
  }
  const canonical = canonicalText === null ? null : store.parse(canonicalText);
  // The canonical key itself is unreadable: nothing is merged into it or written
  // over it.
  if (canonicalText !== null && canonical === null) return null;
  const sources: Array<SpellingSource<T> & { text: string }> = [];
  if (canonicalText !== null && canonical !== null) sources.push({ key: canonicalKey, value: canonical, text: canonicalText });
  try {
    for (const key of otherSpellings(storage, store.prefix, account)) {
      const text = storage.getItem(key);
      if (text === null) continue;
      const value = store.parse(text);
      if (value !== null) sources.push({ key, value, text });
    }
  } catch {
    return canonical;
  }
  if (sources.length === 0) return null;
  if (sources.length === 1 && sources[0].key === canonicalKey && store.settled(sources[0].value)) return sources[0].value;

  const folded = store.fold(sources.map(({ key, value }) => ({ key, value })));
  try {
    if (folded.lost.size > 0) {
      for (const s of sources) {
        const kept = `${s.key}${PREMERGE_SUFFIX}`;
        if (storage.getItem(kept) === null) storage.setItem(kept, s.text);
      }
      console.warn(`[store] ${store.prefix}: ${folded.lost.size} spelling(s) of this account held values that conflict; the earlier kept, every source copied to ${PREMERGE_SUFFIX}`);
    }
    const merged = store.text(folded.value);
    storage.setItem(canonicalKey, merged);
    if (storage.getItem(canonicalKey) === merged) {
      for (const s of sources) {
        if (s.key !== canonicalKey && !folded.lost.has(s.key)) storage.removeItem(s.key);
      }
    }
  } catch {
    // Not written: every source stays, and this load uses the merged value.
  }
  return folded.value;
}
