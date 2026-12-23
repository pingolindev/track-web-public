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
 * Notifications store for SolidJS.
 *
 * Manages in-app notifications with polling, toast queue, and read state.
 */

import { createSignal } from 'solid-js';
import { apiGet, apiPost, apiDelete, isApiSuccess } from '../lib/apiClient';
import { circleIdFromServer } from '../lib/canonicalId';
import { earlierResponders } from '../lib/notificationFacts';
import { NAMED_TYPES, placeAlertIsArrival, type NamedFacts } from '../lib/notificationCopy';
import { refreshWhileVisible } from '../lib/visibleRefresh';
import { errorLine } from '../lib/errorLine';

export interface Notification {
  id: string;
  circleId?: string;
  notificationType: string;
  title: string;
  body?: string;
  metadata?: Record<string, unknown>;
  isRead: boolean;
  createdAt: string;
}

/** A toast's one button (e.g. "View on map"): pressing it runs `run` and dismisses the toast. */
export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: string;
  notification: Notification;
  dismissedAt?: number;
  action?: ToastAction;
}

// State
const [notifications, setNotifications] = createSignal<Notification[]>([]);
const [unreadCount, setUnreadCount] = createSignal(0);
const [toastQueue, setToastQueue] = createSignal<Toast[]>([]);
const [isLoading, setIsLoading] = createSignal(false);
const [error, setError] = createSignal<string | null>(null);
const [isInitialized, setIsInitialized] = createSignal(false);
const [lastFetchedAt, setLastFetchedAt] = createSignal<Date | null>(null);

// Configuration
const POLL_INTERVAL = 30000; // 30 seconds
const TOAST_AUTO_DISMISS = 5000; // 5 seconds
const MAX_TOASTS = 3;
const MAX_SEEN_IDS = 1000; // Limit seen IDs to prevent memory leak

let stopPoll: (() => void) | null = null;
let seenNotificationIds = new Set<string>();
let toastTimeoutIds = new Map<string, number>(); // Track toast timeouts for cleanup

/**
 * Names in notifications: who and where each row is about, as this browser can
 * name them, by row id. Filled after each fetch; the bell and the toasts read
 * it through `notificationCopy`.
 */
const [facts, setFacts] = createSignal<Record<string, NamedFacts>>({});
const naming = new Set<string>();

/**
 * What this store asks of the rest of the app, wired by
 * stores/namedNotifications.ts: importing the circle, place or evaluator
 * stores here would close a module cycle (the evaluator imports this store).
 */
interface NotificationsContext {
  /** Who and where a row is about (`lib/notificationFacts`); null for a type with nothing to name. */
  resolveFacts?: (n: Notification) => Promise<NamedFacts | null>;
  /**
   * A "needs attention" row's facts from what the page holds now, with no
   * request: its toast goes straight after the banner's read.
   */
  attentionFactsNow?: (n: Notification) => NamedFacts | null;
  /**
   * A person's name as the rosters hold it now, for a row whose lookup came
   * back unnamed: a later roster pass names it without another read.
   */
  nameNow?: (circleId: string | null, userId: string) => string | null;
  /**
   * A place's name as this page holds it now, for a row whose lookup came back
   * without one: the places read after it (a reload's first fetch can name the
   * bell before the places are in; a place made or shared since the page read
   * them) name it without another lookup.
   */
  placeNameNow?: (placeId: string) => string | null;
  /**
   * The place-alert cross-path claim (`claimServerPlaceCrossing`): false when
   * this page already showed the same crossing from a position it opened, so
   * the row's toast would repeat it.
   */
  claimPlaceCrossing?: (placeId: string | null, userId: string | null, isArrival: boolean) => boolean;
  /** "Needs attention" rows arrived (raised or resolved): bring the banner up to date before the toasts. */
  onAttentionRows?: (rows: Notification[]) => Promise<void> | void;
  /** Whether the banner's last read holds alert `sosId`: its row then needs no 5 s toast. */
  holdsAttention?: (sosId: string) => boolean;
  /** Each poll of the bell, and its first fetch. */
  onTick?: () => void;
  /**
   * New invitation rows arrived (not the first fetch's): the page reads its
   * received invitations again, so the way to accept them shows without a
   * reload.
   */
  onInvitationRows?: (rows: Notification[]) => void;
  /**
   * New takeover rows arrived (asked, refused, or the circle handed over): the
   * page reads those circles' claims again, so an open panel neither keeps a
   * refused request on screen ("You asked to take over this circle … 14 days
   * left") nor misses a new one, until a circle change or a reload.
   */
  onOwnershipRows?: (rows: Notification[]) => void;
}

/** The rows that change a circle's takeover: a claim asked, refused, or completed. */
const OWNERSHIP_TYPES = new Set(['circle_ownership_claim', 'circle_ownership_refused', 'circle_ownership_transferred']);

let ctx: NotificationsContext = {};

export function configureNotifications(next: NotificationsContext): void {
  ctx = { ...ctx, ...next };
}

/** Look up the facts for the rows that have names to fill and none yet. */
async function nameRows(rows: Notification[]): Promise<void> {
  const resolve = ctx.resolveFacts;
  if (!resolve) return;
  await Promise.all(rows.map(async (n) => {
    if (!NAMED_TYPES.has(n.notificationType) || facts()[n.id] || naming.has(n.id)) return;
    naming.add(n.id);
    try {
      const found = await resolve(n);
      if (found) setFacts((prev) => ({ ...prev, [n.id]: found }));
    } catch (err) {
      console.warn('[Notifications] could not name a row:', errorLine(err));
    } finally {
      naming.delete(n.id);
    }
  }));
}

/** The types whose words name a circle ("… in {circle}"). */
const CIRCLE_TYPES = new Set([
  'member_joined',
  'circle_ownership_claim',
  'circle_ownership_transferred',
  'sos_alert',
  'sos_acknowledged',
  'sos_resolved',
]);

/**
 * What a later lookup may still fill in a row's facts: the person, when the lookup found no one (a
 * check-in's sender opens only with the circle's key; an alert's asker likewise), a crossing's
 * sealed time, which opens with the same key, or the circle's name, when the page had none for it
 * yet. A row named while the page was still loading kept "A member …", or lost its circle, until a
 * reload. A row that lacks none of these is complete and is never looked up again.
 */
function shortOf(n: Notification, found: NamedFacts): boolean {
  if (!found.personId && !found.isSelf) return true;
  if (found.crossedAt === null) return true;
  return !!n.circleId && !found.circle && CIRCLE_TYPES.has(n.notificationType);
}

/** Whether a second lookup filled something the first didn't. */
function fillsMore(next: NamedFacts, before: NamedFacts | undefined): boolean {
  if (!before) return true;
  return (!!next.personId && !before.personId)
    || (!!next.person && !before.person)
    || (!!next.circle && !before.circle)
    || (!!next.isSelf && !before.isSelf)
    || (!!next.crossedAt && !before.crossedAt);
}

/** The second lookup's facts, keeping what only the first one found. */
function filledFacts(next: NamedFacts, before: NamedFacts | undefined): NamedFacts {
  const found = Object.entries(next).filter(([, value]) => value !== null && value !== undefined);
  return { ...next, ...before, ...Object.fromEntries(found) };
}

/**
 * Look the short rows up again, once the page holds more than it did at their
 * first lookup: called when the circle list has been read, the keys imported
 * and the circle names noted. Only short rows, and not one still being looked
 * up; an answer replaces the facts only when it fills more. Nothing here reads
 * the circle list, so it cannot call itself.
 */
async function nameAgain(): Promise<void> {
  const resolve = ctx.resolveFacts;
  if (!resolve) return;
  const held = facts();
  const short = notifications().filter((n) => {
    const found = held[n.id];
    return NAMED_TYPES.has(n.notificationType) && !!found && !naming.has(n.id) && shortOf(n, found);
  });
  await Promise.all(short.map(async (n) => {
    naming.add(n.id);
    try {
      const found = await resolve(n);
      if (found && fillsMore(found, facts()[n.id])) setFacts((prev) => ({ ...prev, [n.id]: filledFacts(found, prev[n.id]) }));
    } catch (err) {
      console.warn('[Notifications] could not name a row again:', errorLine(err));
    } finally {
      naming.delete(n.id);
    }
  }));
}

/**
 * Whether a new row gets the 5 s toast. A "needs attention" row the banner
 * holds does not: the banner stays until it is answered. One the banner could
 * not read (a failed read, an alert already over) still toasts. A place
 * crossing this page already showed from a position it opened does not either:
 * the bell keeps the row, the toast would repeat it.
 */
function toastsFor(n: Notification): boolean {
  if (n.notificationType === 'sos_alert') {
    const sosId = typeof n.metadata?.sos_id === 'string' ? n.metadata.sos_id : null;
    try {
      return !(sosId && ctx.holdsAttention?.(sosId));
    } catch {
      return true;
    }
  }
  if (n.notificationType === 'place_alert' && ctx.claimPlaceCrossing) {
    const arrival = placeAlertIsArrival(n);
    if (arrival === null) return true;
    const placeId = typeof n.metadata?.place_id === 'string' ? n.metadata.place_id : null;
    const userId = typeof n.metadata?.target_user_id === 'string' ? n.metadata.target_user_id : null;
    try {
      return ctx.claimPlaceCrossing(placeId, userId, arrival);
    } catch {
      return true;
    }
  }
  return true;
}

interface NotificationsApiResponse {
  notifications: Array<{
    id: string;
    circle_id?: string;
    notification_type: string;
    title: string;
    body?: string;
    metadata?: Record<string, unknown>;
    is_read: boolean;
    created_at?: string;
    created_day_bucket?: number;
  }>;
  unread_count: number;
}

/**
 * Fetch notifications from the API.
 *
 * Always the full list, never `unread_only`. The response replaces
 * `notifications()` wholesale, so an unread-only fetch would delete every
 * already-read notification from the panel. The server's `unread_only` filter
 * is fine for a client that keeps two lists; this store keeps one, and renders
 * read and unread together.
 *
 * The count is not derived from this page. `unread_count` comes back on the
 * response from a CTE over the user's whole `notifications` table, so it stays
 * right regardless of the 50-row limit.
 */
async function fetchNotifications(): Promise<void> {
  setIsLoading(true);
  setError(null);

  try {
    const params = new URLSearchParams();
    params.set('limit', '50');

    const response = await apiGet<NotificationsApiResponse>(`/api/v1/notifications?${params}`);

    if (!isApiSuccess(response)) {
      throw new Error(response.error || 'Failed to fetch notifications');
    }

    const fetchedNotifications: Notification[] = response.data.notifications.map((n) => ({
      id: n.id,
      // A circle's canonical id; none for one that names no circle.
      circleId: circleIdFromServer(n.circle_id) ?? undefined,
      notificationType: n.notification_type,
      title: n.title,
      body: n.body,
      metadata: n.metadata,
      isRead: n.is_read,
      createdAt: n.created_at || (n.created_day_bucket
        ? new Date(n.created_day_bucket * 86400000).toISOString()
        : new Date().toISOString()),
    }));

    // New since the last fetch get a toast; the first fetch only marks what is there as seen.
    const newNotifications = lastFetchedAt() !== null
      ? fetchedNotifications.filter(n => !n.isRead && !seenNotificationIds.has(n.id))
      : [];
    for (const n of lastFetchedAt() !== null ? newNotifications : fetchedNotifications) {
      addSeenId(n.id);
    }

    setNotifications(fetchedNotifications);
    setUnreadCount(response.data.unread_count);
    setLastFetchedAt(new Date());

    const invitations = newNotifications.filter((n) => n.notificationType === 'circle_invite');
    if (invitations.length > 0) {
      try {
        ctx.onInvitationRows?.(invitations);
      } catch (err) {
        console.warn('[Notifications] could not read the invitations again:', errorLine(err));
      }
    }
    const ownership = newNotifications.filter((n) => OWNERSHIP_TYPES.has(n.notificationType));
    if (ownership.length > 0) {
      try {
        ctx.onOwnershipRows?.(ownership);
      } catch (err) {
        console.warn('[Notifications] could not read the circle\'s takeover again:', errorLine(err));
      }
    }
    const attention = newNotifications.filter((n) => n.notificationType === 'sos_alert' || n.notificationType === 'sos_resolved');
    if (attention.length > 0 && ctx.onAttentionRows) {
      try {
        await ctx.onAttentionRows(attention);
      } catch (err) {
        console.warn('[Notifications] could not bring the needs-attention banner up to date:', errorLine(err));
      }
    }
    // A "needs attention" row toasts straight after the banner's read, named
    // from what the page holds: no other row's lookup (a roster read can take
    // the API's 30 s) may hold it back.
    const urgent = newNotifications.filter((n) => n.notificationType === 'sos_alert');
    for (const n of urgent) {
      try {
        const now = ctx.attentionFactsNow?.(n);
        if (now && !facts()[n.id]) setFacts((prev) => ({ ...prev, [n.id]: now }));
      } catch (err) {
        console.warn('[Notifications] could not name a needs-attention row:', errorLine(err));
      }
      if (toastsFor(n)) addToast(n);
    }
    // The rest are named before they show, so a toast never changes its words under the reader.
    const rest = newNotifications.filter((n) => n.notificationType !== 'sos_alert');
    await nameRows(rest);
    for (const notification of rest) {
      if (toastsFor(notification)) addToast(notification);
    }
    void nameRows(fetchedNotifications);
  } catch (err) {
    setError(err instanceof Error ? err.message : 'Failed to fetch notifications');
  } finally {
    setIsLoading(false);
  }
}

/**
 * Add a notification ID to the seen set with LRU-style eviction
 */
function addSeenId(id: string): void {
  // If at max capacity, remove oldest entries (FIFO)
  if (seenNotificationIds.size >= MAX_SEEN_IDS) {
    const iterator = seenNotificationIds.values();
    // Remove 10% of oldest entries to avoid frequent evictions
    const toRemove = Math.floor(MAX_SEEN_IDS * 0.1);
    for (let i = 0; i < toRemove; i++) {
      const oldest = iterator.next().value;
      if (oldest) seenNotificationIds.delete(oldest);
    }
  }
  seenNotificationIds.add(id);
}

/**
 * Fetch just the unread count (lightweight poll)
 */
async function fetchUnreadCount(): Promise<void> {
  try {
    const response = await apiGet<{ count: number }>('/api/v1/notifications/unread-count');

    if (isApiSuccess(response)) {
      const newCount = response.data.count;
      const oldCount = unreadCount();

      // If the count went up, refetch the list so the new ones appear. The
      // full list: `unread_only` would replace the panel's contents with just
      // the unread ones.
      if (newCount > oldCount) {
        await fetchNotifications();
      } else {
        setUnreadCount(newCount);
      }
    }
  } catch {
    // Silently fail: not critical
  }
}

/**
 * Add a notification to the toast queue
 */
function addToast(notification: Notification, action?: ToastAction): void {
  const currentToasts = toastQueue();

  // Don't add duplicates
  if (currentToasts.some(t => t.notification.id === notification.id)) {
    return;
  }

  const toast: Toast = {
    id: `toast-${notification.id}`,
    notification,
    ...(action ? { action } : {}),
  };

  // Add to queue (limit to MAX_TOASTS)
  const newQueue = [toast, ...currentToasts].slice(0, MAX_TOASTS);
  setToastQueue(newQueue);

  // Auto-dismiss after timeout; track the timeout ID for cleanup
  const timeoutId = window.setTimeout(() => {
    dismissToast(toast.id);
  }, TOAST_AUTO_DISMISS);
  toastTimeoutIds.set(toast.id, timeoutId);
}

/**
 * Dismiss a toast
 */
function dismissToast(toastId: string): void {
  // Clear the auto-dismiss timeout if it exists
  const timeoutId = toastTimeoutIds.get(toastId);
  if (timeoutId !== undefined) {
    clearTimeout(timeoutId);
    toastTimeoutIds.delete(toastId);
  }
  setToastQueue(prev => prev.filter(t => t.id !== toastId));
}

/**
 * Mark a notification as read
 */
async function markAsRead(notificationId: string): Promise<boolean> {
  try {
    const response = await apiPost(`/api/v1/notifications/${notificationId}/read`);

    if (isApiSuccess(response)) {
      // Update local state
      setNotifications(prev =>
        prev.map(n =>
          n.id === notificationId ? { ...n, isRead: true } : n
        )
      );
      setUnreadCount(prev => Math.max(0, prev - 1));
      return true;
    }
    return false;
  } catch (err) {
    console.error('Failed to mark notification as read:', errorLine(err));
    return false;
  }
}

/**
 * Mark all notifications as read
 */
async function markAllAsRead(): Promise<boolean> {
  try {
    const response = await apiPost('/api/v1/notifications/read-all');

    if (isApiSuccess(response)) {
      // Update local state
      setNotifications(prev =>
        prev.map(n => ({ ...n, isRead: true }))
      );
      setUnreadCount(0);
      return true;
    }
    return false;
  } catch (err) {
    console.error('Failed to mark all notifications as read:', errorLine(err));
    return false;
  }
}

/**
 * Delete a notification
 */
async function deleteNotification(notificationId: string): Promise<boolean> {
  try {
    const response = await apiDelete(`/api/v1/notifications/${notificationId}`);

    if (isApiSuccess(response)) {
      const notification = notifications().find(n => n.id === notificationId);
      const wasUnread = notification && !notification.isRead;

      // Update local state
      setNotifications(prev => prev.filter(n => n.id !== notificationId));
      if (wasUnread) {
        setUnreadCount(prev => Math.max(0, prev - 1));
      }
      return true;
    }
    return false;
  } catch (err) {
    console.error('Failed to delete notification:', errorLine(err));
    return false;
  }
}

/**
 * Poll the bell while the tab is visible: every 30 s, at once when it is shown
 * again, and never while it is hidden. Nobody reads a hidden bell or banner,
 * and web push still shows what matters (sw.js). The first fetch is `init`'s
 * own.
 */
function startPolling(): void {
  if (stopPoll !== null) return;

  stopPoll = refreshWhileVisible(() => {
    fetchUnreadCount();
    ctx.onTick?.();
  }, { intervalMs: POLL_INTERVAL, immediate: false });
}

/**
 * Stop polling for notifications
 */
function stopPolling(): void {
  stopPoll?.();
  stopPoll = null;
}

export const notificationsStore = {
  // Reactive getters
  notifications,
  unreadCount,
  toastQueue,
  facts,

  /**
   * Who and where `n` is about, once looked up; undefined before. A person the
   * lookup couldn't name is named from the rosters as they are now, and a
   * place from the places as they are now: the bell and the toasts read this
   * at render, so either is named the moment the page holds it.
   */
  factsFor(n: Notification): NamedFacts | undefined {
    const found = facts()[n.id];
    if (!found) return found;
    let named = found;
    if (!found.person && !found.isSelf && found.personId && ctx.nameNow) {
      const person = ctx.nameNow(n.circleId ?? null, found.personId);
      if (person) named = { ...named, person };
    }
    if (!found.closer && !found.closerIsSelf && found.closerId && ctx.nameNow) {
      const closer = ctx.nameNow(n.circleId ?? null, found.closerId);
      if (closer) named = { ...named, closer };
    }
    // How many others responded to the same alert before this row, from the
    // bell's own rows; the bell and the toast say the same.
    if (n.notificationType === 'sos_acknowledged') {
      const others = earlierResponders(n, notifications());
      if (others > 0) named = { ...named, othersResponding: others };
    }
    const placeId = typeof n.metadata?.place_id === 'string' ? n.metadata.place_id : null;
    if (!found.place && placeId && ctx.placeNameNow) {
      const place = ctx.placeNameNow(placeId);
      if (place) named = { ...named, place };
    }
    return named;
  },
  /** Look up again the rows a first lookup left short, once the circle list has been read. */
  nameAgain,
  isLoading,
  error,
  isInitialized,

  /**
   * Initialize the notifications store
   */
  async init(): Promise<void> {
    if (isInitialized()) return;

    await fetchNotifications();
    startPolling();
    setIsInitialized(true);
    ctx.onTick?.();
  },

  /**
   * Refresh notifications (manual fetch)
   */
  async refresh(): Promise<void> {
    await fetchNotifications();
  },

  /**
   * Mark a notification as read
   */
  markAsRead,

  /**
   * Mark all notifications as read
   */
  markAllAsRead,

  /**
   * Delete a notification
   */
  deleteNotification,

  /**
   * Dismiss a toast
   */
  dismissToast,

  /**
   * Add a toast manually (for local notifications)
   */
  addToast(notification: Notification): void {
    addToast(notification);
  },

  /**
   * Show a simple toast message (creates ephemeral notification), with one
   * button when `action` is given.
   */
  showToast(title: string, body?: string, type = 'info', action?: ToastAction): void {
    const notification: Notification = {
      id: `local-${Date.now()}`,
      notificationType: type,
      title,
      body,
      isRead: false,
      createdAt: new Date().toISOString(),
    };
    addToast(notification, action);
  },

  /**
   * Cleanup (call on logout/unmount)
   */
  destroy(): void {
    stopPolling();
    // Clear all toast auto-dismiss timeouts
    for (const timeoutId of toastTimeoutIds.values()) {
      clearTimeout(timeoutId);
    }
    toastTimeoutIds.clear();
    setNotifications([]);
    setUnreadCount(0);
    setToastQueue([]);
    setFacts({});
    naming.clear();
    seenNotificationIds.clear();
    setIsInitialized(false);
    setLastFetchedAt(null);
  },
};
