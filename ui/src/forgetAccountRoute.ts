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
 * `/forget-account#r=<receipt>`: the account portal sends the browser here
 * after an account's erasure, and from here to Note web's route, which ends at
 * the portal's sign-in.
 *
 * It runs instead of the app (index.tsx): no sign-in check, no request, no app
 * init that writes storage. In order:
 *   1. the fragment is read and stripped before anything else; the receipt
 *      and the id are never logged;
 *   2. the receipt is verified (lib/erasureReceipt), under the keys of this
 *      page's exact host;
 *   3. verified, what this browser kept for the erased
 *      account goes (lib/forgetAccount); refused, nothing
 *      does. The route waits for it at most FORGET_WAIT_MS: a
 *      store another tab holds up never stalls the chain;
 *   4. the page leaves for the next hop, from its own host and never from the
 *      request, whether or not the receipt held.
 */
import { halfShaped, receiptKeysFor, receiptMldsaKeysFor, receiptShaped, TRACK_WEB, verifyReceipt } from './lib/erasureReceipt';
import { forgetAccountData, type ForgetDeps } from './lib/forgetAccount';

/**
 * The longest the route waits for steps 2 and 3 before it moves on anyway:
 * room for a slow device to verify, never an endless wait.
 */
export const FORGET_WAIT_MS = 5000;

/** The next hop, from this page's exact host: Note web's route, with the same receipt; elsewhere, this origin's own start. */
export function nextHop(host: string, receipt: string | null, half: string | null = null): string {
  const note = ({ 'track.pingolin.com': 'https://note.pingolin.com', 'track.pingolindev.com': 'https://note.pingolindev.com' } as Record<string, string>)[host];
  if (!note) return '/';
  // The receipt signature's ML-DSA half goes on beside it, when it is shaped like one.
  const m = half && halfShaped(half) ? `&m=${half}` : '';
  return receipt && receiptShaped(receipt) ? `${note}/forget-account#r=${receipt}${m}` : `${note}/forget-account`;
}

export interface RouteWindow {
  location: { hash: string; pathname: string; search: string; hostname: string; replace(url: string): void };
  history: { replaceState(data: unknown, unused: string, url?: string): void };
}

export async function runForgetAccount(
  win: RouteWindow = window,
  deps?: ForgetDeps,
  now = () => Math.floor(Date.now() / 1000),
  keysFor: (host: string) => readonly string[] = receiptKeysFor,
  waitMs = FORGET_WAIT_MS,
  mldsaKeysFor: (host: string) => readonly string[] = receiptMldsaKeysFor,
): Promise<void> {
  // 1. Read the receipt (and its signature's ML-DSA half) and strip the fragment before anything else.
  let receipt: string | null = null;
  let half: string | null = null;
  try {
    const fragment = new URLSearchParams(win.location.hash.replace(/^#/, ''));
    receipt = fragment.get('r');
    half = fragment.get('m');
  } catch { /* no receipt */ }
  try {
    win.history.replaceState(null, '', win.location.pathname + win.location.search);
  } catch { /* the fragment stays; the page leaves anyway */ }

  // 2. and 3. Verified: the erased account's data goes. Refused: nothing does.
  const host = win.location.hostname;
  const step = (async () => {
    try {
      const check = receipt ? await verifyReceipt(receipt, keysFor(host), now(), TRACK_WEB, half, mldsaKeysFor(host)) : null;
      if (check?.ok) await forgetAccountData(check.sub, deps);
      else console.info('[forget] nothing forgotten here:', check ? check.rule : 'no receipt');
    } catch (e) {
      console.warn('[forget] could not finish:', e instanceof Error ? e.name : 'error');
    }
    return true;
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([step, new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), waitMs); })]);
  clearTimeout(timer);
  if (!finished) console.warn(`[forget] still forgetting after ${waitMs} ms: moving on`);

  // 4. On, whatever happened here.
  win.location.replace(nextHop(host, receipt, half));
}
