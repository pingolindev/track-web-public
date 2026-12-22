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
 * A session that ends while Track is open, and an account erased in
 * another tab of this browser.
 *
 * Without this an open tab would keep the circle, its members and places on
 * screen after "Sign out" from the portal, or after the account is erased
 * there, while every request is answered 401: a refused refresh alone reads as
 * an ordinary error, and nothing tells the page the session or the account is
 * gone.
 *
 * The page ends its session itself on two signals only:
 *   - the refresh is refused and /auth/me then says, in JSON, that
 *     nobody is signed in (`sessionIsGone`): a WAF page, a 5xx or no
 *     answer never ends it (the same rule as the start-up check);
 *   - another Track tab of this browser says this account signed out or was
 *     erased (`announceSessionEnd`, a BroadcastChannel: same origin only, so
 *     only Track's own pages, the forget route among them, can say it).
 * What the session's end does (the auth store's `endSessionHere`): no
 * request goes out, the keys and everything this tab holds for the account
 * go, and the page shows why, with "Sign in" back to the same place.
 */

export type SessionEnd = 'signedOut' | 'erased';

/** The channel Track's pages of one browser tell each other on. */
export const SESSION_CHANNEL = 'pingolin.session';

interface ChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

const browserChannel = (name: string): ChannelLike | null => {
  try {
    return typeof BroadcastChannel === 'undefined' ? null : (new BroadcastChannel(name) as unknown as ChannelLike);
  } catch {
    return null;
  }
};

/** Tell this browser's other Track tabs (best-effort: no channel, nothing told). */
export function announceSessionEnd(kind: SessionEnd, account: string, open: (name: string) => ChannelLike | null = browserChannel): void {
  const channel = open(SESSION_CHANNEL);
  if (!channel) return;
  try {
    channel.postMessage({ type: kind, account });
  } catch { /* nothing told */ }
  try {
    channel.close();
  } catch { /* closed */ }
}

/** Hear the other tabs; returns the stop. Anything but the two kinds, with an account, is ignored. */
export function hearSessionEnds(onEnd: (kind: SessionEnd, account: string) => void, open: (name: string) => ChannelLike | null = browserChannel): () => void {
  const channel = open(SESSION_CHANNEL);
  if (!channel) return () => {};
  channel.onmessage = (event) => {
    const m = event.data as { type?: unknown; account?: unknown } | null;
    if (!m || (m.type !== 'signedOut' && m.type !== 'erased') || typeof m.account !== 'string' || !m.account) return;
    onEnd(m.type, m.account);
  };
  return () => {
    try {
      channel.close();
    } catch { /* closed */ }
  };
}

/**
 * After a refused refresh: is the session really gone? Only a JSON 401/403
 * from /auth/me says so. Another tab may have just rotated the cookie (then /me
 * answers 200), a WAF challenge answers HTML, a 5xx or no answer says nothing.
 */
export async function sessionIsGone(me: () => Promise<Response>): Promise<boolean> {
  try {
    const r = await me();
    const json = r.headers.get('content-type')?.includes('application/json') ?? false;
    return (r.status === 401 || r.status === 403) && json;
  } catch {
    return false;
  }
}
