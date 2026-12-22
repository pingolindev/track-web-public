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
 * "Waiting to sync": a change this browser keeps until it has caught up
 * with its circle, shown where the finished one would be, with Cancel; and
 * the circle's list of them, with the notices of the ones that weren't
 * made.
 *
 * The words never talk about keys. On the web every waiting line is followed
 * by "It goes out while Track is open in this browser.", except a maybe-sent
 * place share's, and a maybe-sent change's kept past its limit for a look:
 * they never go out again, and their lines say what happens while Track is
 * open.
 */

import { Component, createSignal, For, Match, Show, Switch } from 'solid-js';
import { useT } from '../lib/i18n';
import { labelsOf, renderLine, waitingLine, waitingSaysTabOpen } from '../lib/pending/lines';
import type { LineRef, PendingChange, PendingNotice } from '../lib/pending/model';
import { authStore } from '../stores/auth';
import { circlesStore } from '../stores/circles';
import { knownCircleName, pendingChangesStore } from '../stores/pendingChanges';

/** {circle} in a line: the name this page can read, else the one kept with it, else "this circle". */
function useCircleName() {
  const t = useT();
  return (circleId: string, kept?: string) => knownCircleName(circleId) || kept || t('circles.thisCircle');
}

/** One line of copy, rendered with {what} and {circle} filled in. */
export function useLine() {
  const t = useT();
  const circleName = useCircleName();
  return (line: LineRef, circleId: string) =>
    renderLine(t, line, { circle: circleName(circleId, typeof line.params?.circle === 'string' ? line.params.circle : undefined) });
}

/** A kept change: the tag, its line, when it goes out, its state, and Cancel while it can be. */
export const PendingChangeItem: Component<{ change: PendingChange }> = (props) => {
  const t = useT();
  const line = useLine();
  const [cancelling, setCancelling] = createSignal(false);
  const cancellable = () => (props.change.state === 'waiting' || props.change.state === 'needsPerson') && !cancelling();
  const cancel = async () => {
    setCancelling(true);
    try {
      await pendingChangesStore.cancel(props.change.id);
    } finally {
      setCancelling(false);
    }
  };
  return (
    <div class="pending-change" data-testid="pending-change" data-kind={props.change.kind} data-state={props.change.state}>
      <div>
        <span class="badge pending">{t('circles.waitingToSyncTitle')}</span>
      </div>
      <p>
        {line(waitingLine(props.change), props.change.circleId)}
        <Show when={waitingSaysTabOpen(props.change)}>{' '}{t('pending.tabOpen')}</Show>
      </p>
      <Switch>
        <Match when={props.change.state === 'running'}>
          <p class="hint">{t('pending.sending')}</p>
        </Match>
        <Match when={props.change.state === 'cancelling' || cancelling()}>
          <p class="hint">{t('pending.cancelling')}</p>
        </Match>
        <Match when={props.change.state === 'needsPerson' && props.change.needs === 'password'}>
          <p class="hint">{t('pending.waitingForPassword')}</p>
          <div class="pending-change-actions">
            <button class="btn primary small" onClick={() => void authStore.unlockSigningAtAccountPage()}>
              {t('circles.enterPassword')}
            </button>
          </div>
        </Match>
        <Match when={props.change.state === 'needsPerson' && props.change.needs === 'question'}>
          <PendingQuestion change={props.change} />
        </Match>
      </Switch>
      <Show when={cancellable()}>
        <div class="pending-change-actions">
          <button class="btn secondary small" data-testid="pending-cancel" onClick={() => void cancel()}>
            {t('circles.cancel')}
          </button>
        </div>
      </Show>
    </div>
  );
};

/**
 * The question a kept change asks the person again (an invitation, a
 * promotion or letting someone in; nothing else ever asks), in the live
 * question's own words and with their number: the yes goes on with exactly
 * the details shown; Cancel is the no.
 */
const PendingQuestion: Component<{ change: PendingChange }> = (props) => {
  const t = useT();
  const circleName = useCircleName();
  const [busy, setBusy] = createSignal(false);
  const q = () => circlesStore.keptQuestion(props.change);
  const params = () => {
    const l = labelsOf(props.change);
    const name = l.name || l.email || '';
    return { name, email: l.email || name, circle: circleName(props.change.circleId, l.circle) };
  };
  const title = () => {
    switch (props.change.kind) {
      case 'promote':
        return t('circles.resetTitle', params());
      case 'letIn':
        return t('circles.letInTitle', params());
      default:
        return t('circles.inviteeChangedTitle', params());
    }
  };
  const body = () => {
    switch (props.change.kind) {
      case 'promote':
        return t('circles.resetBody', params());
      case 'letIn':
        return labelsOf(props.change).email ? t('circles.letInUnconfirmedInviter', params()) : t('circles.letInUnconfirmedInviterNoEmail', params());
      default:
        return t('circles.inviteeChangedBody', params());
    }
  };
  const number = () => {
    const k = q();
    return k ? circlesStore.numberFor(k.userId, k) : '';
  };
  const yes = async () => {
    setBusy(true);
    try {
      await circlesStore.answerKeptQuestion(props.change);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Show when={q()}>
      <div class="pending-question" data-testid="pending-question" role="group">
        <p><strong>{title()}</strong></p>
        <p>{body()}</p>
        <Show when={props.change.kind === 'promote'}>
          <p>{t('circles.checkAnotherWay', params())}</p>
        </Show>
        <Show when={number()}>
          <p class="hint">{t('circles.theirNumber')}</p>
          <div class="pending-question-number">{number()}</div>
        </Show>
        <div class="pending-change-actions">
          <button class="btn primary small" data-testid="pending-question-yes" disabled={busy()} onClick={() => void yes()}>
            {props.change.kind === 'letIn' ? t('circles.letThemIn') : t('circles.itsThem')}
          </button>
        </div>
      </div>
    </Show>
  );
};

/** A change that wasn't made: its one line, until seen. */
export const PendingNoticeItem: Component<{ notice: PendingNotice }> = (props) => {
  const t = useT();
  const line = useLine();
  return (
    <div class="pending-change" data-testid="pending-notice" role="status">
      <p>{line(props.notice.line, props.notice.circleId)}</p>
      <div class="pending-change-actions">
        <button class="btn secondary small" onClick={() => void pendingChangesStore.dismissNotice(props.notice.id)}>
          {t('circles.gotIt')}
        </button>
      </div>
    </div>
  );
};

/** Kept changes of one circle, in place: those `which` picks. */
export const PendingChangesFor: Component<{ circleId: string; which: (c: PendingChange) => boolean }> = (props) => (
  <For each={pendingChangesStore.forCircle(props.circleId).filter(props.which)}>
    {(c) => <PendingChangeItem change={c} />}
  </For>
);

/**
 * On the circle: how many changes wait to go out from this browser, each
 * with Cancel, and the notices of those that weren't made.
 */
export const CirclePendingChanges: Component<{ circleId: string }> = (props) => {
  const t = useT();
  const waiting = () => pendingChangesStore.forCircle(props.circleId);
  const notices = () => pendingChangesStore.noticesFor(props.circleId);
  return (
    <Show when={waiting().length > 0 || notices().length > 0}>
      <div class="sidebar-section" data-testid="circle-pending-changes">
        <div class="self-tracking-notice warning" role="status">
          <strong>{t('circles.waitingToSyncTitle')}</strong>
          <Show when={waiting().length > 0}>
            <div class="hint">{t('pending.count', { n: waiting().length })}</div>
          </Show>
        </div>
        <For each={waiting()}>{(c) => <PendingChangeItem change={c} />}</For>
        <For each={notices()}>{(n) => <PendingNoticeItem notice={n} />}</For>
      </div>
    </Show>
  );
};

/** The count of waiting changes alone, for a circle's row in the list. */
export const PendingCount: Component<{ circleId: string }> = (props) => {
  const t = useT();
  const n = () => pendingChangesStore.forCircle(props.circleId).length;
  return (
    <Show when={n() > 0}>
      <span class="hint pending-count" data-testid="pending-count">{t('pending.count', { n: n() })}</span>
    </Show>
  );
};

/** The labels a change kept, for screens that show its subject. */
export { labelsOf };
