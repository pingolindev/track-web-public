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
 * Pingolin Track's service worker: shows push notifications, opens the page they are about, and keeps the push
 * subscription registered. It caches nothing.
 */

/** An error for the console: the words of this file's own errors, only the name of others, which can quote the push. */
function errorName(e) {
  if (!(e instanceof Error)) return typeof e;
  return e.name === 'Error' ? e.message : e.name;
}

// Take over from an older worker at once.
self.addEventListener('install', (event) => {
  self.skipWaiting();
});

// Control the pages that are already open.
self.addEventListener('activate', (event) => {
  event.waitUntil(clients.claim());
});

// Show a push as a notification, or pass it on to the open pages.
self.addEventListener('push', (event) => {
  let data = {
    title: 'Pingolin Track',
    body: 'You have a new notification',
    icon: '/favicon.png',
    badge: '/favicon.png',
    alert_type: 'unknown',
    alert_id: '',
    circle_id: '',
  };

  if (event.data) {
    try {
      data = { ...data, ...event.data.json() };
    } catch (e) {
      console.warn('[SW] Failed to parse push data:', errorName(e));
      data.body = event.data.text();
    }
  }

  // A push of type "data" is a signal, not a message: {type: "data", data: {...}}. Two kinds are passed on to the
  // open pages, and nothing is shown for any of them. That includes `alerts_check`, which asks a device to look at its
  // battery and inactivity rules: this browser doesn't read battery levels, and the phone that can judge the rule gets
  // the same signal and shows the notification.
  if (data.type === 'data') {
    // Data from before a password reset has been restored to the account. The open pages look again at the keys
    // from before the reset.
    const inner = data.data || {};
    if (inner.type === 'identities_check' || inner.alert_type === 'identities_check') {
      event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true })
          .then((list) => {
            for (const client of list) client.postMessage({ type: 'identities-check' });
          })
          .catch(() => {}),
      );
      return;
    }
    // This person's circles changed elsewhere: one was deleted, they were removed from one, or a privacy setting
    // was changed on another device. The open pages read their circles again now, not at their next poll.
    if (inner.type === 'privacy_check' || inner.alert_type === 'privacy_check') {
      event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true })
          .then((list) => {
            for (const client of list) client.postMessage({ type: 'privacy-check' });
          })
          .catch(() => {}),
      );
      return;
    }
    return;
  }

  // A push service can hold a message for weeks while the browser is offline. An SOS sent more than a day ago is
  // over, and isn't shown. The time inside the alert is encrypted and not opened here, so this goes by `sent_at`,
  // when the server sent it.
  if (sosTooOldToShow(data)) {
    return;
  }

  const options = {
    body: stampIfTimed(data),
    icon: data.icon || '/favicon.png',
    badge: data.badge || '/favicon.png',
    // The tag an open page gives the same crossing, so the browser replaces one notification with the other when
    // both are shown: with two tabs open, or a page that answers too late.
    tag: crossingTag(data) || data.alert_type + '-' + (data.alert_id || Date.now()),
    requireInteraction: ['sos', 'emergency', 'inactivity', 'boundary_enter', 'boundary_exit'].includes(data.alert_type),
    data: {
      alert_type: data.alert_type,
      alert_id: data.alert_id,
      circle_id: data.circle_id,
      url: getNotificationUrl(data),
    },
    actions: getNotificationActions(data.alert_type),
  };

  event.waitUntil(
    (async () => {
      if (!(await pageWantsThisCrossingShown(data))) {
        return;
      }
      // Silent for a follow-up, and for a kind this browser has muted.
      const silent = await notificationIsSilent(data.alert_type);
      await self.registration.showNotification(data.title, silent ? { ...options, silent: true } : options);
    })()
  );
});

/**
 * Each alert type's kind, for the sound settings: the same table as src/lib/sound-rule-vectors.json. A unit test
 * compares the two.
 */
const SOUND_KIND_OF_TYPE = {
  sos: 'sos', sos_alert: 'sos', emergency: 'sos',
  place_alert: 'place_alert', place_alert_enter: 'place_alert', place_alert_exit: 'place_alert',
  boundary_enter: 'place_alert', boundary_exit: 'place_alert', place_arrival: 'place_alert', place_departure: 'place_alert',
  check_in: 'check_in', missed_check_in: 'check_in',
  inactivity: 'safety_alert', inactivity_alert: 'safety_alert', inactivity_recovered: 'safety_alert',
  battery_low: 'safety_alert', low_battery: 'safety_alert', offline: 'safety_alert',
  destination_shared: 'destination', destination_arrival: 'destination', route_arrival: 'destination',
  circle_invite: 'circle_invite',
  member_joined: 'member_joined',
};

/** The follow-ups to an SOS never make a sound. */
const SILENT_FOLLOW_UPS = ['sos_acknowledged', 'sos_resolved'];

/**
 * The kinds muted in this browser, as the page keeps them in IndexedDB (src/lib/notificationSounds.ts). Empty when
 * nothing is stored or the read fails, so a failure never silences a notification.
 */
function readMutedSoundKinds() {
  return new Promise((resolve) => {
    const none = new Set();
    const idb = self.indexedDB;
    if (!idb) {
      resolve(none);
      return;
    }
    let opening;
    try {
      opening = idb.open('track-notification-sounds', 1);
    } catch (e) {
      resolve(none);
      return;
    }
    opening.onupgradeneeded = () => {
      if (!opening.result.objectStoreNames.contains('prefs')) opening.result.createObjectStore('prefs');
    };
    opening.onerror = () => resolve(none);
    opening.onblocked = () => resolve(none);
    opening.onsuccess = () => {
      const db = opening.result;
      try {
        const request = db.transaction('prefs', 'readonly').objectStore('prefs').get('mute');
        request.onsuccess = () => {
          db.close();
          const record = request.result;
          const muted = new Set();
          if (record && record.v === 1 && Array.isArray(record.muted)) {
            for (const kind of record.muted) {
              if (typeof kind === 'string' && kind !== 'sos') muted.add(kind);
            }
          }
          resolve(muted);
        };
        request.onerror = () => {
          db.close();
          resolve(none);
        };
      } catch (e) {
        db.close();
        resolve(none);
      }
    };
  });
}

/** Whether a push of `alertType` is shown without a sound. An SOS never is. */
async function notificationIsSilent(alertType) {
  const type = typeof alertType === 'string' ? alertType.toLowerCase() : '';
  if (SILENT_FOLLOW_UPS.includes(type)) return true;
  const kind = SOUND_KIND_OF_TYPE[type];
  if (!kind || kind === 'sos') return false;
  return (await readMutedSoundKinds()).has(kind);
}

/** The alert types of an SOS. */
const SOS_ALERT_TYPES = ['sos', 'emergency'];

/** How old an SOS may be and still be shown. The phone apps sound no alarm past the same age. */
const MAX_SOS_ALARM_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Whether an SOS push is older than MAX_SOS_ALARM_AGE_MS. One whose time is missing, unreadable or in the future is
 * not, so it is shown.
 */
function sosTooOldToShow(data) {
  if (!SOS_ALERT_TYPES.includes(data.alert_type) || !data.sent_at) return false;
  const sent = new Date(data.sent_at).getTime();
  if (isNaN(sent)) return false;
  return Date.now() - sent > MAX_SOS_ALARM_AGE_MS;
}

/** The alert types of someone arriving at a place (true) or leaving it (false). */
const PLACE_CROSSING_DIRECTION = {
  place_alert_enter: true,
  place_arrival: true,
  place_alert_exit: false,
  place_departure: false,
};

/**
 * The notification tag an open page uses for this crossing (`tagFor` in src/stores/placeAlertEvaluator.ts), so the
 * two never show side by side. Null for anything else, or without the ids: those get a tag of their own.
 *
 * The time of the crossing is not part of the tag: a push only says when it was sent.
 */
function crossingTag(data) {
  const isArrival = PLACE_CROSSING_DIRECTION[data.alert_type];
  if (isArrival === undefined || !data.place_id || !data.crossing_user_id) return null;
  return `place-alert:${data.place_id}:${data.crossing_user_id}:${isArrival ? 'enter' : 'exit'}`;
}

/**
 * Whether to show this crossing: false when an open page has already shown it.
 *
 * A page works out crossings itself, from the locations it decrypts, and remembers which ones it showed. It keeps
 * that list in memory only (src/lib/placeAlertLedger.ts), because it says who was where and when, and the computer
 * may be shared. The worker can't read a page's memory, so it asks.
 *
 * With no page open, or no answer in time, the crossing is shown: seeing an alert twice is better than missing it.
 */
const CLAIM_TIMEOUT_MS = 1500;

async function pageWantsThisCrossingShown(data) {
  if (PLACE_CROSSING_DIRECTION[data.alert_type] === undefined) return true;
  if (!data.place_id || !data.crossing_user_id) return true;

  let clients;
  try {
    clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  } catch (err) {
    console.warn('[SW] clients.matchAll failed, showing:', errorName(err));
    return true;
  }
  if (clients.length === 0) return true;

  const crossing = {
    placeId: data.place_id,
    userId: data.crossing_user_id,
    isArrival: PLACE_CROSSING_DIRECTION[data.alert_type],
  };

  // Every tab is asked, and one that has shown the crossing is enough.
  const answers = await Promise.all(clients.map((client) => askClient(client, crossing)));
  return !answers.includes(false);
}

function askClient(client, crossing) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    // A tab that is slow or stuck must not hold an alert back.
    const timer = setTimeout(() => finish(true), CLAIM_TIMEOUT_MS);
    try {
      const channel = new MessageChannel();
      channel.port1.onmessage = (event) => {
        clearTimeout(timer);
        finish(event.data && event.data.show !== false);
      };
      client.postMessage({ type: 'place-alert-claim', crossing }, [channel.port2]);
    } catch (err) {
      clearTimeout(timer);
      console.warn('[SW] claim postMessage failed, showing:', errorName(err));
      finish(true);
    }
  });
}

/**
 * The notification's text with a short date and time after it, for place and destination alerts:
 * "Tap to view · 7/28, 7:25 PM". Other types keep their text as it is.
 *
 * The time is `sent_at`, when the server sent the push, or now if there is none. It is formatted here because only
 * the browser knows the person's time zone and language. The phone apps, and the page in
 * src/stores/placeAlertEvaluator.ts (stampBody), write it the same way.
 */
const STAMPED_ALERT_TYPES = [
  'place_alert',
  'place_alert_enter',
  'place_alert_exit',
  'place_arrival',
  'place_departure',
  'boundary_enter',
  'boundary_exit',
  'destination_shared',
  'destination_arrival',
  'route_arrival',
];

function stampIfTimed(data) {
  if (!STAMPED_ALERT_TYPES.includes(data.alert_type)) return data.body;
  const sent = data.sent_at ? new Date(data.sent_at) : new Date();
  const when = isNaN(sent.getTime()) ? new Date() : sent;
  try {
    const date = new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric' }).format(when);
    const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(when);
    return `${data.body} \u00b7 ${date}, ${time}`;
  } catch (e) {
    // Without the time, the notification is still shown.
    console.warn('[SW] stamp failed:', errorName(e));
    return data.body;
  }
}

// A click focuses an open page and tells it which notification it was, or opens a new page.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const url = event.notification.data?.url || '/';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // A page that is already open.
      for (const client of clientList) {
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          client.focus();
          client.postMessage({
            type: 'NOTIFICATION_CLICK',
            data: event.notification.data,
          });
          return;
        }
      }
      // None is open.
      if (clients.openWindow) {
        return clients.openWindow(url);
      }
    })
  );
});

// The page to open for a notification.
function getNotificationUrl(data) {
  switch (data.alert_type) {
    case 'sos':
    case 'emergency':
      return `/?circle=${data.circle_id}&sos=${data.alert_id}`;
    case 'boundary_enter':
    case 'boundary_exit':
      return `/?circle=${data.circle_id}&boundary=${data.alert_id}`;
    case 'inactivity':
      return `/?circle=${data.circle_id}&inactivity=${data.alert_id}`;
    case 'check_in':
    case 'quick_note':
    case 'message':
      return `/?circle=${data.circle_id}`;
    case 'destination_shared':
    case 'destination_arrival':
      // The circle's map, where the destination is marked.
      return `/?circle=${data.circle_id}`;
    default:
      return '/';
  }
}

/**
 * Bytes as base64url without padding, the form RFC 8291 asks for in `p256dh` and `auth` and the only one the server
 * takes. `btoa()` writes standard base64, so its result is translated.
 *
 * The same function is in src/lib/webpush.ts. This file is served as it is, not bundled, so it can't import it: keep
 * the two in step.
 */
function toBase64Url(buffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

// The push service replaced this browser's subscription: subscribe again and send the new one to the server, so
// notifications keep coming without a visit to the page.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      let newSubscription = null;
      try {
        // The server's public key for push.
        const vapidRes = await fetch('/api/v1/push/vapid-public-key');
        if (!vapidRes.ok) return;
        const vapidData = await vapidRes.json();
        const publicKey = vapidData.data?.public_key;
        if (!publicKey) return;

        // From base64url to bytes.
        const padding = '='.repeat((4 - publicKey.length % 4) % 4);
        const base64 = (publicKey + padding).replace(/-/g, '+').replace(/_/g, '/');
        const rawData = atob(base64);
        const applicationServerKey = new Uint8Array(rawData.length);
        for (let i = 0; i < rawData.length; ++i) {
          applicationServerKey[i] = rawData.charCodeAt(i);
        }

        // Subscribe under the same key.
        newSubscription = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: applicationServerKey,
        });

        // Send the new subscription to the server.
        const response = await fetch('/api/v1/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            endpoint: newSubscription.endpoint,
            keys: {
              p256dh: toBase64Url(newSubscription.getKey('p256dh')),
              auth: toBase64Url(newSubscription.getKey('auth')),
            },
            user_agent: navigator.userAgent || '',
          }),
        });

        if (!response.ok) {
          throw new Error(`/push/subscribe returned ${response.status}`);
        }

      } catch (err) {
        console.error('[SW] Failed to re-subscribe:', errorName(err));
        // Drop a subscription the server didn't take: the browser would keep one that no push reaches. The next
        // visit subscribes again.
        if (newSubscription) {
          try {
            await newSubscription.unsubscribe();
          } catch (unsubErr) {
            console.error('[SW] Could not drop the rejected subscription:', errorName(unsubErr));
          }
        }
      }
    })()
  );
});

// The buttons on a notification.
function getNotificationActions(alertType) {
  switch (alertType) {
    // None for an SOS. A click opens the page, where it can be acknowledged; a button here could only look as if
    // it had.
    case 'sos':
    case 'emergency':
      return [];
    case 'inactivity':
      return [
        { action: 'view', title: 'View' },
        { action: 'dismiss', title: 'Dismiss' },
      ];
    case 'boundary_enter':
    case 'boundary_exit':
      return [
        { action: 'view', title: 'View' },
      ];
    default:
      return [];
  }
}
