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
 * HistoryExpiryBanner: the deadline before location history is destroyed.
 *
 * When a circle's premium ends, older location history stops being readable
 * immediately but is not destroyed for another 30 days. Re-subscribing inside
 * that window restores it intact; once the window closes it is gone. This shows
 * the countdown, as Android and iOS do on their plan card.
 *
 *   It is a banner rather than a plan card because track-web deliberately has no
 *   plan UI: subscriptions are managed in the account app. This is the warning,
 *   not the billing screen, so it links to the billing page rather than
 *   reproducing it.
 *
 * What decides whether it shows
 *   `history_expires_in_days` from GET /api/v1/quota, which the
 *   server sets only for someone who is on the free tier now
 *   and was premium recently. A premium user, and a user who
 *   never had premium, both get null: nothing is counting down.
 */

import { Component, Show, createSignal, onMount } from 'solid-js';
import { circlesStore } from '../stores/circles';
import { apiGet, isApiSuccess } from '../lib/apiClient';
import { getBillingUrl } from '../stores/config';
import { useT } from '../lib/i18n';

interface QuotaResponse {
  history_days: number;
  history_expires_in_days: number | null;
  /** Which circle the countdown belongs to; null means personal history. */
  history_expires_circle_id?: string | null;
}

const DISMISS_KEY = 'history_expiry_banner_dismissed_on';

const HistoryExpiryBanner: Component = () => {
  const t = useT();
  const [daysLeft, setDaysLeft] = createSignal<number | null>(null);
  const [expiringCircleId, setExpiringCircleId] = createSignal<string | null>(null);
  /** The circle's decrypted name, when it is one we hold a key for. */
  const expiringCircleName = () => {
    const id = expiringCircleId();
    if (!id) return null;
    return circlesStore.circles().find((c) => c.id === id)?.name ?? null;
  };
  const [keptDays, setKeptDays] = createSignal<number>(0);
  const [dismissed, setDismissed] = createSignal(false);

  /**
   * Dismissal lasts for the calendar day, not the session and not forever.
   * A deadline that silently stops mentioning itself is the failure this
   * component exists to prevent, but re-appearing on every route change would
   * teach people to click it away without reading.
   */
  const dismissedToday = () => {
    try {
      return localStorage.getItem(DISMISS_KEY) === new Date().toDateString();
    } catch {
      return false;
    }
  };

  onMount(async () => {
    if (dismissedToday()) setDismissed(true);
    try {
      const res = await apiGet<QuotaResponse>('/api/v1/quota');
      if (!isApiSuccess(res) || !res.data) return;
      // Explicit null check, not a truthy one: 0 is a real value meaning the
      // history goes today, and is the single most urgent case there is.
      if (res.data.history_expires_in_days === null || res.data.history_expires_in_days === undefined) return;
      setDaysLeft(res.data.history_expires_in_days);
      // Name the circle: a member of two lapsing circles needs to know
      // which one the number is for.
      setExpiringCircleId(res.data.history_expires_circle_id ?? null);
      setKeptDays(res.data.history_days ?? 0);
    } catch {
      // A quota fetch that fails must not break the map. Showing nothing is the
      // safe direction: the countdown reappears on the next load.
    }
  });

  const when = () => {
    const d = daysLeft();
    if (d === null) return '';
    if (d <= 0) return t('history.expiryToday');
    if (d === 1) return t('history.expiryTomorrow');
    return t('history.expiryInDays').replace('{{days}}', String(d));
  };

  return (
    <Show when={daysLeft() !== null && !dismissed()}>
      <div class="history-expiry-banner" role="alert">
        <div class="history-expiry-content">
          <svg class="history-expiry-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="10" />
            <path d="M12 6v6l4 2" />
          </svg>
          <span class="history-expiry-text">
            {/*
              Name the circle when we can resolve it. A raw uuid would be worse
              than silence, so an unknown id falls back to the generic wording.
            */}
            <Show when={expiringCircleName()}>
              <span class="font-semibold">{expiringCircleName()}: </span>
            </Show>
            {t('history.expiryWarning')
              .replace('{{kept}}', String(keptDays()))
              .replace('{{when}}', when())}
          </span>
        </div>
        <div class="history-expiry-actions">
          <a class="history-expiry-btn history-expiry-upgrade" href={getBillingUrl()} target="_blank" rel="noopener noreferrer">
            {t('history.expiryUpgrade')}
          </a>
          <button
            class="history-expiry-btn history-expiry-dismiss"
            onClick={() => {
              setDismissed(true);
              try {
                localStorage.setItem(DISMISS_KEY, new Date().toDateString());
              } catch {
                // Private-browsing modes reject writes. Dismissing for this view
                // still works; it simply returns on the next load, which is the
                // right way to fail for a deadline.
              }
            }}
          >
            {t('common.dismiss')}
          </button>
        </div>
      </div>
    </Show>
  );
};

export default HistoryExpiryBanner;
