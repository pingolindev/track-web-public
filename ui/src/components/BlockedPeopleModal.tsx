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
 * Blocked people: the list of addresses whose owners may not invite this
 * person to a circle, with a field to add one.
 *
 * Opened from Track settings. The words are in en.json (`blockedPeople`).
 * What a block does is the server's work and is described in
 * lib/blockedPeople.
 */
import { Component, createEffect, createSignal, For, Match, Show, Switch } from 'solid-js';
import { useT } from '../lib/i18n';
import {
  addressToBlock, blockedListView, blockPerson, inListOrder, listAsKnown, listBlockedPeople, unblockPerson,
  type BlockedPerson, type Settled,
} from '../lib/blockedPeople';
import Dialog from './Dialog';

interface BlockedPeopleModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** The signed-in person's own address: it cannot be blocked. */
  ownEmail?: string | null;
}

const BlockedPeopleModal: Component<BlockedPeopleModalProps> = (props) => {
  const t = useT();
  // null = not read yet, or the read failed: never shown as "nobody is blocked".
  const [people, setPeople] = createSignal<BlockedPerson[] | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [typed, setTyped] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  /** The last block was refused because the list is full (lib/blockedPeople `BlockOutcome`). */
  const [full, setFull] = createSignal(false);

  /** The blocks and unblocks the server took since the dialog opened: a read
   *  can add to them and never take one back (lib/blockedPeople `listAsKnown`). */
  const settled = new Map<string, Settled>();

  const load = async () => {
    setLoading(true);
    const list = await listBlockedPeople();
    setPeople(list === null ? null : listAsKnown(list, [], settled));
    if (list === null) setFailed(true);
    setLoading(false);
  };

  createEffect(() => {
    if (props.isOpen) {
      setFailed(false);
      setFull(false);
      setTyped('');
      settled.clear();
      void load();
    }
  });

  /** After a block or an unblock the server took: on screen at once, then the
   *  list read again. A read that fails then changes nothing: the request went
   *  through, and nothing here says otherwise. */
  const showTaken = async (address: string, blocked: boolean) => {
    settled.set(address.toLowerCase(), { blocked, address, at: new Date().toISOString() });
    setPeople((prev) => listAsKnown(null, prev ?? [], settled));
    const list = await listBlockedPeople();
    setPeople((prev) => listAsKnown(list, prev ?? [], settled));
  };

  const ready = () => addressToBlock(typed(), people() ?? [], props.ownEmail);

  const block = async (e: Event) => {
    e.preventDefault();
    const address = ready();
    if (!address || busy() || people() === null) return;
    setBusy(true);
    setFailed(false);
    setFull(false);
    try {
      const outcome = await blockPerson(address);
      if (outcome === 'blocked') {
        setTyped('');
        await showTaken(address, true);
      } else if (outcome === 'full') {
        setFull(true);
      } else {
        setFailed(true);
      }
    } finally {
      setBusy(false);
    }
  };

  const unblock = async (email: string) => {
    if (busy()) return;
    setBusy(true);
    setFailed(false);
    setFull(false);
    try {
      if (await unblockPerson(email)) {
        await showTaken(email, false);
      } else {
        setFailed(true);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Show when={props.isOpen}>
      <div class="modal-overlay" onClick={props.onClose}>
        <Dialog class="modal blocked-people-modal" labelledBy="blocked-people-title" onEscape={props.onClose}>
          <div class="modal-header">
            <h2 id="blocked-people-title">{t('blockedPeople.title')}</h2>
            <button class="modal-close" onClick={props.onClose} aria-label={t('common.close')}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <div class="modal-body">
            <p class="hint-text blocked-people-description">{t('blockedPeople.description')}</p>

            <form class="blocked-people-add" onSubmit={block}>
              <label for="blocked-people-address">{t('blockedPeople.emailLabel')}</label>
              <div class="blocked-people-add-row">
                <input
                  id="blocked-people-address"
                  class="form-input"
                  type="email"
                  autocomplete="off"
                  autocapitalize="off"
                  spellcheck={false}
                  value={typed()}
                  onInput={(e) => { setTyped(e.currentTarget.value); setFailed(false); setFull(false); }}
                />
                <button type="submit" class="btn btn-primary" disabled={!ready() || busy() || people() === null}>
                  {t('blockedPeople.block')}
                </button>
              </div>
            </form>

            <Show when={failed()}>
              <div class="error-message" role="alert">{t('circles.answerFailed')}</div>
            </Show>
            <Show when={full()}>
              <div class="error-message" role="alert">{t('blockedPeople.full')}</div>
            </Show>

            {/* What stands here is decided in lib/blockedPeople `blockedListView`: a list
                that could not be read shows nothing (the failure is said above), and "You
                haven't blocked anyone." is said only of a list that was read. */}
            <Switch>
              <Match when={blockedListView(people(), loading()) === 'loading'}>
                <div class="loading-state">
                  <span class="spinner" />
                  <span>{t('common.loading')}</span>
                </div>
              </Match>
              <Match when={blockedListView(people(), loading()) === 'nobody'}>
                <p class="hint-text blocked-people-empty">{t('blockedPeople.empty')}</p>
              </Match>
              <Match when={blockedListView(people(), loading()) === 'people'}>
                <ul class="blocked-people-list">
                  <For each={inListOrder(people() ?? [])}>
                    {(person) => (
                      <li class="blocked-people-item">
                        <span class="blocked-people-address" title={person.blocked_email}>{person.blocked_email}</span>
                        <button
                          class="btn btn-secondary btn-sm"
                          disabled={busy()}
                          aria-label={`${t('blockedPeople.unblock')} ${person.blocked_email}`}
                          onClick={() => void unblock(person.blocked_email)}
                        >
                          {t('blockedPeople.unblock')}
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </Match>
            </Switch>
          </div>

          <div class="modal-footer">
            <button class="btn btn-secondary" onClick={props.onClose}>
              {t('common.close')}
            </button>
          </div>
        </Dialog>
      </div>
    </Show>
  );
};

export default BlockedPeopleModal;
