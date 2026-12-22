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
 * A dialog's form is seeded when it opens, never again because something the
 * seed read changed meanwhile: a background re-read would otherwise undo the
 * person's unsaved edits.
 */
import { describe, expect, it } from 'vitest';
import { createRoot, createSignal } from 'solid-js';
import { resolve } from 'path';
import { alertDialogSubject, placeDialogSubject, seedOnOpen } from './dialogSeed';
import { readCode } from './readCode.fixture';

type Alert = { placeId: string; targetUserId: string };
type PlaceRow = { id: string; name: string };

/**
 * The place dialog's shape: open on a place the map hands over, seeded from it
 * and from the alerts list, both of which the map replaces on a re-read.
 */
function placeDialog() {
  return createRoot((dispose) => {
    const [isOpen, setOpen] = createSignal(false);
    const [editingPlace, setEditingPlace] = createSignal<PlaceRow | null>(null);
    const [initialLocation, setInitialLocation] = createSignal<{ lat: number; lng: number } | null>(null);
    const [alerts, setAlerts] = createSignal<Alert[]>([{ placeId: 'p1', targetUserId: 'all' }]);
    const [name, setName] = createSignal('');
    const [chosen, setChosen] = createSignal<Set<string>>(new Set());
    let seeds = 0;
    seedOnOpen(
      () => placeDialogSubject({ isOpen: isOpen(), editingPlace: editingPlace(), initialLocation: initialLocation() }),
      () => {
        seeds++;
        const place = editingPlace();
        setName(place?.name ?? '');
        const mine = place ? alerts().filter((a) => a.placeId === place.id) : [];
        setChosen(new Set(mine.filter((a) => a.targetUserId !== 'all').map((a) => a.targetUserId)));
      },
    );
    return {
      dispose,
      setOpen,
      setEditingPlace,
      setInitialLocation,
      setAlerts,
      name,
      setName,
      chosen,
      setChosen,
      seeds: () => seeds,
    };
  });
}

describe('seedOnOpen: a dialog is seeded when it opens, never by a re-read', () => {
  it('an alerts re-read while the place dialog is open keeps the person\'s edits', () => {
    const d = placeDialog();
    d.setEditingPlace({ id: 'p1', name: 'Home' });
    d.setOpen(true);
    expect(d.seeds()).toBe(1);
    expect(d.name()).toBe('Home');

    // The person edits the name and picks a member for the alert.
    d.setName('Home, new door');
    d.setChosen(new Set(['u2']));

    // The map re-reads: a new alerts list, and a fresh object for the same place.
    d.setAlerts([{ placeId: 'p1', targetUserId: 'all' }]);
    d.setAlerts([{ placeId: 'p1', targetUserId: 'all' }, { placeId: 'p2', targetUserId: 'u3' }]);
    d.setEditingPlace({ id: 'p1', name: 'Home' });

    expect(d.seeds()).toBe(1);
    expect(d.name()).toBe('Home, new door');
    expect([...d.chosen()]).toEqual(['u2']);
    d.dispose();
  });

  it('opening again, or on another place, seeds afresh', () => {
    const d = placeDialog();
    d.setEditingPlace({ id: 'p1', name: 'Home' });
    d.setOpen(true);
    d.setName('Home, new door');

    d.setOpen(false);
    expect(d.seeds()).toBe(1);
    d.setOpen(true);
    expect(d.seeds()).toBe(2);
    expect(d.name()).toBe('Home');

    d.setAlerts([{ placeId: 'p2', targetUserId: 'u3' }]);
    d.setEditingPlace({ id: 'p2', name: 'Work' });
    expect(d.seeds()).toBe(3);
    expect(d.name()).toBe('Work');
    expect([...d.chosen()]).toEqual(['u3']);
    d.dispose();
  });

  it('a new place: typing survives re-reads; another spot is a new form', () => {
    const d = placeDialog();
    const spot = { lat: 52.5, lng: 13.4 };
    d.setInitialLocation(spot);
    d.setOpen(true);
    expect(d.seeds()).toBe(1);
    d.setName('Gym');
    d.setAlerts([]);
    d.setInitialLocation(spot);
    expect(d.seeds()).toBe(1);
    expect(d.name()).toBe('Gym');

    d.setInitialLocation({ lat: 48.1, lng: 11.6 });
    expect(d.seeds()).toBe(2);
    expect(d.name()).toBe('');
    d.dispose();
  });

  it('the new-alert dialog: a new member list (the location poll) keeps the person\'s choices', () => {
    const d = createRoot((dispose) => {
      const [isOpen, setOpen] = createSignal(false);
      const [members, setMembers] = createSignal([{ id: 'u1' }, { id: 'u2' }]);
      const [place, setPlace] = createSignal<{ id: string } | null>({ id: 'p1' });
      const [target, setTarget] = createSignal<string | null>(null);
      let seeds = 0;
      seedOnOpen(
        () => alertDialogSubject({ isOpen: isOpen(), editingAlert: null, place: place() }),
        () => {
          seeds++;
          setTarget(members()[0]?.id ?? null);
        },
      );
      return { dispose, setOpen, setMembers, setPlace, target, setTarget, seeds: () => seeds };
    });
    d.setOpen(true);
    expect(d.target()).toBe('u1');
    d.setTarget('u2');
    // Every member who moves hands the dialog a new list.
    d.setMembers([{ id: 'u1' }, { id: 'u2' }]);
    d.setMembers([{ id: 'u3' }, { id: 'u1' }]);
    d.setPlace({ id: 'p1' });
    expect(d.seeds()).toBe(1);
    expect(d.target()).toBe('u2');

    d.setPlace({ id: 'p2' });
    expect(d.seeds()).toBe(2);
    expect(d.target()).toBe('u3');
    d.dispose();
  });

  it('what each dialog is open on', () => {
    expect(placeDialogSubject({ isOpen: false, editingPlace: { id: 'p1' } })).toBeNull();
    expect(placeDialogSubject({ isOpen: true, editingPlace: { id: 'p1' } })).toBe('place:p1');
    const spot = { lat: 1, lng: 2 };
    expect(placeDialogSubject({ isOpen: true, editingPlace: null, initialLocation: spot })).toBe(spot);
    expect(placeDialogSubject({ isOpen: true })).toBe('new');
    expect(alertDialogSubject({ isOpen: false, editingAlert: { id: 'a1' } })).toBeNull();
    expect(alertDialogSubject({ isOpen: true, editingAlert: { id: 'a1' }, place: { id: 'p1' } })).toBe('alert:a1');
    expect(alertDialogSubject({ isOpen: true, editingAlert: null, place: { id: 'p1' } })).toBe('new:p1');
  });
});

describe('both dialogs seed through seedOnOpen, and nothing else resets their forms', () => {
  const source = (file: string) => readCode(resolve(__dirname, '../components', file));

  it('the place dialog', () => {
    const s = source('PlaceEditModal.tsx');
    const seedAt = s.indexOf('  seedOnOpen(() => placeDialogSubject(props), () => {');
    const resetAt = s.indexOf('  const resetForm = () => {');
    expect(seedAt).toBeGreaterThan(0);
    // Every seeding write sits inside that one call, before resetForm.
    for (const line of ['setName(editingPlace.name);', 'placeAlertsStore.getAlertsForPlace(editingPlace.id)', 'setOriginalAlertData({']) {
      expect(s.split(line).length - 1).toBe(1);
      expect(s.indexOf(line)).toBeGreaterThan(seedAt);
      expect(s.indexOf(line)).toBeLessThan(resetAt);
    }
    // A refusal shown in an earlier opening is cleared when it opens again.
    const seed = s.slice(seedAt, resetAt);
    expect(seed).toContain('setAlertsWaiting(null);');
    expect(seed).toContain('setShareWaiting(null);');
    // The only other effects: one picks an alert circle when none is chosen;
    // one closes the dialog for a circle place whose circle went; one takes
    // the spot clicked on the map for a move, and sets that alone.
    expect(s.split('createEffect(').length - 1).toBe(3);
    expect(s).toContain('const spot = props.pickedOnMap;\n    if (spot) untrack(() => { if (props.isOpen) chooseSpot({ ...spot, pickedOnMap: true }); });');
  });

  it('the alert dialog', () => {
    const s = source('PlaceAlertModal.tsx');
    const seedAt = s.indexOf('  seedOnOpen(() => alertDialogSubject(props), () => {');
    const resetAt = s.indexOf('  const resetForm = () => {');
    expect(seedAt).toBeGreaterThan(0);
    for (const line of ['setTargetUserId(props.editingAlert.targetUserId);', 'setTargetUserId(props.members[0].id);']) {
      expect(s.split(line).length - 1).toBe(1);
      expect(s.indexOf(line)).toBeGreaterThan(seedAt);
      expect(s.indexOf(line)).toBeLessThan(resetAt);
    }
    expect(s.split('createEffect(').length - 1).toBe(0);
  });
});
