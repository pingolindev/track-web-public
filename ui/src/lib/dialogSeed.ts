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
 * Seeding a dialog's form once per opening (the place dialog, the alert dialog).
 *
 * A form-seeding `createEffect(() => { ... })` runs again whenever any signal
 * it reads changes, not only when its dialog opens. The place dialog reads
 * the alerts list while seeding, and the map re-reads places and alerts while
 * a dialog is open; the new-alert dialog reads the member list, which the
 * location poll replaces whenever a member moves. In a plain effect each
 * re-read would put every field back as it was when the dialog opened, and a
 * Save would then write the old values.
 */
import { createEffect, createMemo, on, type Accessor } from 'solid-js';

/**
 * Run `seed` when `subject` (what the dialog is open on; null while it is
 * closed) becomes something else: when the dialog opens, or opens on another
 * place or alert. Nothing `seed` reads makes it run again: it runs untracked.
 * Whether the place or alert changed on the server meanwhile is for the save
 * to decide (its own checks), never for a re-read to impose on what the
 * person is editing.
 */
export function seedOnOpen<K>(subject: Accessor<K | null>, seed: (subject: K) => void): void {
  const current = createMemo(subject);
  createEffect(
    on(current, (open) => {
      if (open !== null) seed(open);
    }),
  );
}

/**
 * What the place dialog is open on: a place, by its id (the map hands it a
 * fresh object for the same place), or the spot a new place is made at.
 */
export function placeDialogSubject(p: {
  isOpen: boolean;
  editingPlace?: { id: string } | null;
  initialLocation?: object | null;
}): string | object | null {
  if (!p.isOpen) return null;
  if (p.editingPlace) return `place:${p.editingPlace.id}`;
  return p.initialLocation ?? 'new';
}

/** What the alert dialog is open on: an alert, by its id, or a new alert for a place. */
export function alertDialogSubject(p: {
  isOpen: boolean;
  editingAlert?: { id: string } | null;
  place?: { id: string } | null;
}): string | null {
  if (!p.isOpen) return null;
  if (p.editingAlert) return `alert:${p.editingAlert.id}`;
  return `new:${p.place?.id ?? ''}`;
}
