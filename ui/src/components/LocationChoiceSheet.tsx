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
 * The one question Track asks a minor about who sees their location: right after they join a
 * circle, about the members there other than the one whose invitation they accepted (Vermont 9
 * V.S.A. 2449d(a)(1)(E)). Each person is named, with Share and Not now, and "Share with everyone
 * listed" shares with exactly the people listed.
 *
 * Answered or closed, it doesn't come back (9 V.S.A. 2449d(a)(2)(B): no prompt to make a privacy
 * setting less protective). The choice stays on each member's row, the "Sees your location" switch.
 */

import { Component, createResource, createSignal, createUniqueId, For, Show } from 'solid-js';
import { useT } from '../lib/i18n';
import { circlesStore } from '../stores/circles';
import { peopleToAsk } from '../lib/locationChoice';
import Dialog from './Dialog';

interface LocationChoiceSheetProps {
  circleId: string;
  circleName: string;
  /** The sheet is done: answered, or closed. */
  onClose: () => void;
  /** A choice was saved: the members list should be read again. */
  onChanged: () => void;
}

const LocationChoiceSheet: Component<LocationChoiceSheetProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();
  const [people] = createResource(() => props.circleId, (id) => circlesStore.fetchMemberNames(id));
  const [answered, setAnswered] = createSignal<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);

  const asked = () => peopleToAsk(people() ?? [], answered());

  const done = (ids: string[]) => {
    const next = new Set(answered());
    ids.forEach((id) => next.add(id));
    setAnswered(next);
    if (peopleToAsk(people() ?? [], next).length === 0) props.onClose();
  };

  /** Share with these people; each saved one leaves the list. */
  const share = async (ids: string[]) => {
    setBusy(true);
    setFailed(false);
    const saved: string[] = [];
    for (const id of ids) {
      if (await circlesStore.setLocationChoice(props.circleId, id, true)) saved.push(id);
    }
    setBusy(false);
    if (saved.length > 0) props.onChanged();
    if (saved.length < ids.length) setFailed(true);
    done(saved);
  };

  return (
    <div class="modal-overlay" onClick={() => props.onClose()}>
      <Dialog class="modal" style="max-width: 440px;" labelledBy={titleId} onEscape={() => props.onClose()}
        onClick={(e: MouseEvent) => e.stopPropagation()}>
        <h3 id={titleId}>{t('locationChoice.title')}</h3>
        <p class="hint">{props.circleName}</p>
        <Show when={asked().length > 0}>
          <ul class="location-choice-list">
            <For each={asked()}>
              {(person) => (
                <li>
                  <span>{person.name}</span>
                  <button class="btn secondary small" disabled={busy()} onClick={() => done([person.id])}>
                    {t('locationChoice.notNow')}
                  </button>
                  <button class="btn primary small" disabled={busy()} onClick={() => void share([person.id])}>
                    {t('locationChoice.share')}
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={failed()}>
          <p class="error-message" role="alert">{t('locationChoice.saveFailed')}</p>
        </Show>
        <div class="modal-actions">
          <button class="btn secondary" disabled={busy()} onClick={() => props.onClose()}>
            {t('locationChoice.notNow')}
          </button>
          <Show when={asked().length > 1}>
            <button class="btn primary" disabled={busy()} onClick={() => void share(asked().map((p) => p.id))}>
              {t('locationChoice.shareWithAll')}
            </button>
          </Show>
        </div>
      </Dialog>
    </div>
  );
};

export default LocationChoiceSheet;
