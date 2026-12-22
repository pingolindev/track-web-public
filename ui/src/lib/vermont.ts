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
 * Whether this browser is in Vermont, for an account under 18.
 *
 * In Vermont a minor's notifications are off until they turn a kind on, and none arrive from midnight until 6:01
 * (9 V.S.A. 2449d(a)(1)(H), 2449f(a)(5)). The servers hold the pushes; this page only says whether this browser is in
 * Vermont, from one yes or no the region Worker answers (Cloudflare places the connection; nothing else is asked or
 * kept), and sends that answer with its push subscription. An adult's page never asks.
 *
 * Kept here: the last answer and when it was asked. Asked at most every 30 minutes. Can't tell: the last answer
 * stands; never known: not in Vermont.
 */

const STORE_KEY = 'pingolin.vermont';
const CHECK_EVERY_MS = 30 * 60 * 1000;

export interface VermontAnswer {
  vermont: boolean;
  checkedAt: number;
}

/** The region Worker for this site; none on a local or unknown host. */
export function regionUrl(host: string = location.hostname): string | null {
  if (host === 'pingolin.com' || host.endsWith('.pingolin.com')) return 'https://region.pingolin.com/v1/vermont';
  if (host === 'pingolindev.com' || host.endsWith('.pingolindev.com')) return 'https://region.pingolindev.com/v1/vermont';
  return null;
}

export function lastAnswer(storage: Storage = localStorage): VermontAnswer | null {
  try {
    const raw = storage.getItem(STORE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<VermontAnswer>;
    return typeof value.vermont === 'boolean' && typeof value.checkedAt === 'number'
      ? { vermont: value.vermont, checkedAt: value.checkedAt }
      : null;
  } catch {
    return null;
  }
}

/**
 * Asks the region Worker, at most every 30 minutes unless `force`, and keeps the answer. Returns the answer, or the
 * last one when it can't tell (offline, no Worker for this host), or false when none was ever had.
 */
export async function checkVermont(
  opts: { force?: boolean; now?: number; fetchImpl?: typeof fetch; storage?: Storage; host?: string } = {},
): Promise<boolean> {
  const storage = opts.storage ?? localStorage;
  const now = opts.now ?? Date.now();
  const last = lastAnswer(storage);
  if (!opts.force && last && now - last.checkedAt < CHECK_EVERY_MS) return last.vermont;
  const url = regionUrl(opts.host);
  if (!url) return last?.vermont ?? false;
  try {
    const response = await (opts.fetchImpl ?? fetch)(url, { cache: 'no-store', credentials: 'omit' });
    if (!response.ok) return last?.vermont ?? false;
    const body = (await response.json()) as { vermont?: unknown };
    if (typeof body.vermont !== 'boolean') return last?.vermont ?? false;
    storage.setItem(STORE_KEY, JSON.stringify({ vermont: body.vermont, checkedAt: now }));
    return body.vermont;
  } catch {
    return last?.vermont ?? false;
  }
}

/** Forgets the answer: at sign-out, and when the account is no longer a minor. */
export function forgetVermont(storage: Storage = localStorage): void {
  try {
    storage.removeItem(STORE_KEY);
  } catch {
    /* nothing kept */
  }
}

/**
 * What a push subscription carries: for a minor, whether this browser is in Vermont (the last answer); for anyone
 * else, nothing, so the server leaves the subscription unmarked.
 */
let report: boolean | undefined;

export function setVermontReport(isMinor: boolean, storage: Storage = localStorage): void {
  report = isMinor ? (lastAnswer(storage)?.vermont ?? false) : undefined;
}

export function vermontReport(): boolean | undefined {
  return report;
}

/** A minor whose browser is in Vermont: no prompt to turn notifications on, and the per-kind switches. */
export function isVermontMinor(isMinor: boolean, storage: Storage = localStorage): boolean {
  return isMinor && (lastAnswer(storage)?.vermont ?? false);
}

/** The kinds a minor turns on, in the order the settings list them. */
export const MINOR_PUSH_KINDS = [
  'circle_invite',
  'member_joined',
  'place_alert',
  'safety_alert',
  'destination',
  'check_in',
  'sos',
  'account',
  'other',
] as const;

export type MinorPushKind = (typeof MINOR_PUSH_KINDS)[number];
