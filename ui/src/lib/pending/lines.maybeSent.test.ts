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
 * The waiting card of a place share that may already have gone out.
 *
 * Such a share is never sent again: it is found shared, or dropped with its line. So its card says
 * neither "{place} will be shared with {circle} as soon as this browser catches up." nor "It goes
 * out while Track is open in this browser.", since neither is true of it. It says what does happen.
 */
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { renderLine, waitingLine, waitingSaysTabOpen } from './lines';
import { translate } from '../i18n/translate';
import type { PendingChange } from './model';
import { readCode } from '../readCode.fixture';

const change = (kind: PendingChange['kind'], marks: PendingChange['marks'] = {}, signed: PendingChange['signed'] = []) =>
  ({ kind, inputs: { placeId: 'p1', labels: { place: 'Gym', circle: 'Family' } }, marks, signed }) as unknown as PendingChange;

describe('a maybe-sent place share\'s waiting card', () => {
  it('says the browser doesn\'t know yet, with its place and circle', () => {
    expect(waitingLine(change('sharePlace', { sent: true }))).toEqual({
      key: 'pending.waiting.sharePlaceMaybeSent',
      params: { email: '', name: '', place: 'Gym', circle: 'Family' },
    });
  });

  it('reads, in English, as written', () => {
    const t = (key: string, params?: Record<string, string | number>) => translate('en', key, params);
    expect(renderLine(t, waitingLine(change('sharePlace', { sent: true })))).toBe(
      "Waiting to sync. It isn't clear yet whether Gym is shared with Family. While Track is open, it checks and tells you if it isn't.",
    );
  });

  it('a share that never went out still says it will be shared', () => {
    expect(waitingLine(change('sharePlace')).key).toBe('pending.waiting.sharePlace');
    expect(waitingLine(change('sharePlace', { sent: false })).key).toBe('pending.waiting.sharePlace');
  });

  it('has no "It goes out while Track is open" after it; every other card keeps it', () => {
    expect(waitingSaysTabOpen(change('sharePlace', { sent: true }))).toBe(false);
    expect(waitingSaysTabOpen(change('sharePlace'))).toBe(true);
    // Another kind that may have gone out does go out again (a resend under the same request id): its tail stays.
    expect(waitingSaysTabOpen(change('destination', { sent: true }))).toBe(true);
    expect(waitingLine(change('destination', { sent: true })).key).toBe('pending.waiting.destination');
  });

  it('the card shows the tail only where waitingSaysTabOpen says so', () => {
    const card = readCode(join(__dirname, '..', '..', 'components', 'PendingChanges.tsx'));
    expect(card).toContain("<Show when={waitingSaysTabOpen(props.change)}>{' '}{t('pending.tabOpen')}</Show>");
    // Nowhere else on the card is the tail written unconditionally.
    expect(card.match(/t\('pending\.tabOpen'\)/g)).toHaveLength(1);
  });
});
