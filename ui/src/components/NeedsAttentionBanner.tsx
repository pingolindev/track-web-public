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
 * "{name} needs attention": a member asked their circle to check on them.
 *
 * Stays on screen, unlike the 5 s toast, until this person acknowledges it,
 * the alert is closed, or it leaves the active list (`needsAttentionStore`).
 * Acknowledge tells the raiser someone is responding; View on map shows where
 * they are, as their phone last sent it (the page draws and flies to it).
 *
 * Their phone may send a newer position while the alert is open. The rows are
 * keyed by the alert's id, so an update changes a row in place: who asked, in
 * which circle and when is the row's alert (role="alert", announced once),
 * the position line under it is not, and a newer position is said politely.
 * An alert acknowledged here is off the banner, so a newer position for it is
 * a quiet toast instead.
 *
 * Named by this browser alone: the person from the alert's own sealed id and
 * the circle's confirmed roster, the circle from its opened name. Never "SOS".
 */
import { Component, For, Show, createEffect, createMemo, createSignal, on, onCleanup } from 'solid-js';
import { useT } from '../lib/i18n';
import { askedAtLabel, attentionWhereLine } from '../lib/attentionWhere';
import { circlesStore } from '../stores/circles';
import { needsAttentionStore, positionMoved, type AttentionAlert } from '../stores/needsAttention';
import { notificationsStore } from '../stores/notifications';
import { knownCircleName } from '../stores/pendingChanges';

interface Props {
  onViewOnMap: (alert: AttentionAlert) => void;
}

/** Who asked, by the name this browser opened for them in that circle; `fallback` otherwise. */
export function attentionPersonName(alert: AttentionAlert, fallback: string): string {
  return (alert.raiserId && circlesStore.memberName(alert.circleId, alert.raiserId)) || fallback;
}

/** How long a polite message stays cleared before it is set again, so the same words are said again. */
const SAY_AGAIN_MS = 100;

const NeedsAttentionBanner: Component<Props> = (props) => {
  const t = useT();
  const [busy, setBusy] = createSignal<string | null>(null);

  const circleOf = (alert: AttentionAlert): string | null => knownCircleName(alert.circleId) ?? null;
  const personOf = (alert: AttentionAlert): string => attentionPersonName(alert, t('namedNotifications.aMember'));

  const acknowledge = async (alert: AttentionAlert) => {
    setBusy(alert.id);
    try {
      await needsAttentionStore.acknowledge(alert.id);
    } finally {
      setBusy(null);
    }
  };

  // A newer position for an alert acknowledged here: no longer on the banner, so a quiet toast.
  onCleanup(needsAttentionStore.onLocationUpdated((alert) => {
    notificationsStore.showToast(t('needsAttention.locationUpdatedFor', { person: personOf(alert) }), undefined, 'info', {
      label: t('needsAttention.viewOnMap'),
      run: () => needsAttentionStore.requestFocus(alert.id),
    });
  }));

  const showingIds = () => needsAttentionStore.showing().map((a) => a.id);

  return (
    <Show when={showingIds().length > 0}>
      <div class="attention-banners">
        <For each={showingIds()}>
          {(id) => {
            // The alert as the store holds it now (the last one seen, while its row goes).
            const alert = createMemo<AttentionAlert>((last) => needsAttentionStore.showing().find((a) => a.id === id) ?? last!);
            const circle = () => circleOf(alert());
            const where = () => attentionWhereLine(t, alert());

            // A newer position, said politely: the row's alert is not announced again.
            const [said, setSaid] = createSignal('');
            let sayTimer: number | undefined;
            const say = (words: string) => {
              setSaid('');
              window.clearTimeout(sayTimer);
              sayTimer = window.setTimeout(() => setSaid(words), SAY_AGAIN_MS);
            };
            onCleanup(() => window.clearTimeout(sayTimer));
            createEffect(on(alert, (now, was) => {
              if (!was || now === was) return;
              if (positionMoved(was, now)) say(t('needsAttention.locationUpdatedFor', { person: personOf(now) }));
              else if (now.marker && now.marker !== was.marker) say(attentionWhereLine(t, now) ?? '');
            }));

            return (
              <div class="attention-banner" data-testid="needs-attention-banner">
                <div class="attention-banner-text">
                  <div class="attention-banner-said" role="alert">
                    <strong class="attention-banner-title">
                      {t('namedNotifications.needsAttention', { person: personOf(alert()) })}
                    </strong>
                    <span class="attention-banner-detail">
                      {circle()
                        ? t('namedNotifications.askedToCheckIn', { circle: circle()! })
                        : t('namedNotifications.askedToCheck')}
                      <Show when={alert().askedAt}>
                        {' · '}{t('needsAttention.askedAt', { time: askedAtLabel(alert().askedAt!) })}
                      </Show>
                    </span>
                  </div>
                  <Show when={where()}>
                    <span class="attention-banner-where" data-testid="needs-attention-where">{where()}</span>
                  </Show>
                  <span class="visually-hidden" aria-live="polite">{said()}</span>
                  <Show when={needsAttentionStore.failedFor(id)}>
                    <span class="attention-banner-error" role="alert">{t('needsAttention.couldNotSend')}</span>
                  </Show>
                </div>
                <div class="attention-banner-actions">
                  <Show when={alert().point}>
                    <button type="button" class="btn secondary" onClick={() => props.onViewOnMap(alert())}>
                      {t('needsAttention.viewOnMap')}
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="btn primary"
                    disabled={busy() === id}
                    onClick={() => void acknowledge(alert())}
                  >
                    {t('needsAttention.acknowledge')}
                  </button>
                </div>
              </div>
            );
          }}
        </For>
      </div>
    </Show>
  );
};

export default NeedsAttentionBanner;
