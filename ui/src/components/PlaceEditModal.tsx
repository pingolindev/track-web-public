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
 * PlaceEditModal: modal for creating/editing a single place The places list
 * is shown in the sidebar, this modal is only for the form.
 *
 * Place saves and alert saves are independent operations.
 * Sharing uses envelope encryption: the per-place key is wrapped for each circle.
 */

import { createUniqueId, Component, createSignal, Show, For, createEffect, createMemo, createResource, untrack } from 'solid-js';
import { placesStore, PLACE_ICONS, PLACE_COLORS, type Place } from '../stores/places';
import { placeAlertsStore } from '../stores/placeAlerts';
import { circlesStore } from '../stores/circles';
import { notificationsStore } from '../stores/notifications';
import { encryptData } from '../lib/crypto';
import { KEPT, knownCircleName, pendingChangesStore, tooManyText } from '../stores/pendingChanges';
import { PendingChangeItem } from './PendingChanges';
import { placeDialogSubject, seedOnOpen } from '../lib/dialogSeed';
import { useT } from '../lib/i18n';
import LimitPrompt from './LimitPrompt';
import { prefersReducedMotion, revealFirstFailure } from '../lib/revealFailure';
import { alertsCircleMoved, ticksNotListed } from '../lib/placeAlertCircle';
import { sameId } from '../lib/canonicalId';
import Dialog from './Dialog';
import { createPlaceSearch } from './PlaceCreateModal';
import { countsAsMove } from '../lib/placeAlertRules';
import { errorLine } from '../lib/errorLine';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  selectedCircleId: string | null;
  selectedCircleName?: string | null;
  userId: string | null;
  // For creating a place at a specific location
  initialLocation?: { lat: number; lng: number; address?: string; name?: string } | null;
  // For editing an existing place
  editingPlace?: Place | null;
  onSaved?: () => void;
  // Circle members for alert creation
  // `nameKnown`: a name this page opened, not the list's stand-in or the server's plain one.
  members?: { id: string; displayName: string; nameKnown?: boolean }[];
  // All circles the user belongs to (for alert circle dropdown)
  circles?: { id: string; name: string }[];
  // Whether a circle missing from `circles` has gone: the whole list, from the
  // newest read (the map's). Nothing is judged gone without it.
  circlesComplete?: boolean;
  /** This person's own position, to rank the search for a new spot by. */
  userLocation?: { lat: number; lng: number };
  /**
   * "Pick on map" while editing: the host sets `pickingOnMap`, which puts the
   * open dialog out of the way with everything typed in it kept, and hands back
   * the spot clicked as `pickedOnMap` (a new object each time).
   */
  onPickOnMap?: () => void;
  pickingOnMap?: boolean;
  pickedOnMap?: { lat: number; lng: number; address: string } | null;
}

const PlaceEditModal: Component<Props> = (props) => {
  const t = useT();
  const titleId = createUniqueId();

  // Alert circle dropdown: which circle the boundary alert applies to
  const [alertCircleId, setAlertCircleId] = createSignal<string | null>(null);

  // Available circles for the alert dropdown
  const availableCircles = createMemo(() => {
    if (props.circles && props.circles.length > 0) return props.circles;
    // Fallback to circlesStore if circles prop is not provided
    return circlesStore.circles().map(c => ({ id: c.id, name: c.name }));
  });

  // The Alert circle chosen in the open dialog left the list (deleted, or this
  // person removed from it): it is never re-picked silently, which would make
  // the alerts for another circle with only the select showing it. The dialog
  // says so, keeps the ticks on screen, and saves nothing until a circle is
  // chosen.
  const [alertCircleGone, setAlertCircleGone] = createSignal(false);

  // Initialize alertCircleId when modal opens or circles change
  createEffect(() => {
    const circles = availableCircles();
    const currentId = alertCircleId();
    if (currentId && circles.some((c) => sameId(c.id, currentId))) return;
    if (props.isOpen && (currentId || alertCircleGone())) {
      // Gone only by the whole list: a partial read keeps the circle chosen.
      if (!props.circlesComplete) return;
      setAlertCircleGone(true);
      setAlertCircleId(null);
      return;
    }
    if (circles.length === 0) {
      setAlertCircleId(null);
      return;
    }
    // Default to the currently map-selected circle if it's in the list, otherwise first circle
    if (props.selectedCircleId && circles.some((c) => sameId(c.id, props.selectedCircleId))) {
      setAlertCircleId(props.selectedCircleId);
    } else {
      setAlertCircleId(circles[0].id);
    }
  });

  /**
   * The circle new alerts are for: a circle place's own (the server takes no
   * other for it, and the dropdown is locked to it), else the one chosen under
   * "Alert circle".
   */
  const alertsCircle = (): string | null => props.editingPlace?.circleId ?? alertCircleId();

  /** The Alert circle a new place starts with: the map's circle when it's listed, else the first. */
  const defaultAlertCircle = (): string | null => {
    const circles = availableCircles();
    if (props.selectedCircleId && circles.some((c) => sameId(c.id, props.selectedCircleId))) return props.selectedCircleId;
    return circles[0]?.id ?? null;
  };

  /**
   * A circle as a sentence names it: its own name when this page could read
   * it, else "this circle", never the list's placeholder ("Locked circle"),
   * which reads as a name.
   */
  const circleWords = (circleId: string | null | undefined): string =>
    (circleId ? knownCircleName(circleId) : undefined) ?? t('circles.thisCircle');

  /**
   * The people a per-member alert can be about: the Alert circle's members,
   * not the map's. The map's list is that circle's when the two are the
   * same; another circle's is read for it. null while it isn't known.
   */
  const [otherCircleMembers] = createResource(
    () => {
      const c = alertsCircle();
      return props.isOpen && c && !sameId(c, props.selectedCircleId) ? c : false;
    },
    (circleId) => circlesStore.readMemberNames(circleId),
  );
  const alertMembers = (): { id: string; displayName: string; nameKnown?: boolean }[] | null => {
    const c = alertsCircle();
    if (!c) return null;
    if (sameId(c, props.selectedCircleId)) return props.members ?? null;
    return otherCircleMembers.loading ? null : (otherCircleMembers() ?? null);
  };

  /** What a save that leaves the dialog open says, in the order they render. */
  const SAVE_FAILURE = '[data-testid="place-alerts-waiting"], [data-testid="place-share-not-done"], [data-testid="place-not-saved"], .limit-prompt';
  let dialogEl: HTMLDivElement | undefined;
  /**
   * A save that leaves the dialog open brings its first failure message into
   * view: the words sit at the end of the form, and a dialog scrolled to its
   * alerts would show only "Create" turning into "Save" (lib/revealFailure).
   * Focus stays on the button.
   */
  const showFailure = () => {
    requestAnimationFrame(() => revealFirstFailure(dialogEl, SAVE_FAILURE, prefersReducedMotion()));
  };

  /**
   * Why a refused alert can't be made by trying again, in plain words: the
   * person turned off alerts about them, or isn't in that circle. null when
   * Save again may work.
   */
  const refusalWords = (): string | null => {
    // A removal the server refused: the alerts weren't turned off, or the old
    // ones a change replaced are still there.
    const removal = placeAlertsStore.removalFailed();
    if (removal === 'off') return t('places.alertsNotTurnedOff');
    if (removal === 'replaced') return t('places.oldAlertsNotRemoved');
    const refusal = placeAlertsStore.saveRefusal();
    if (!refusal || refusal.reason === 'other') return null;
    // Someone outside the Alert circle (their ticks stay when none of the ticked
    // is in it: lib/placeAlertCircle) is named as any circle here knows them; a
    // listed row's label counts only when this page opened that name. With no
    // name at all, the line says "this member".
    const listed = alertMembers()?.find((m) => sameId(m.id, refusal.targetUserId));
    const name = (listed?.nameKnown ? listed.displayName : null)
      ?? (refusal.targetUserId ? circlesStore.memberNameAnywhere(refusal.targetUserId) : null);
    const circle = circleWords(alertsCircle());
    if (refusal.reason === 'optedOut') {
      return name ? t('places.alertRefusedOptedOut', { name }) : t('places.alertRefusedOptedOutUnnamed');
    }
    return name ? t('places.alertRefusedNotInCircle', { name, circle }) : t('places.alertRefusedNotInCircleUnnamed', { circle });
  };

  // Resolve the circle name from the dropdown selection
  const alertCircleName = createMemo(() => {
    const id = alertCircleId();
    if (!id) return null;
    const circle = availableCircles().find(c => c.id === id);
    return circle?.name || null;
  });

  const hasCircles = createMemo(() => availableCircles().length > 0);

  // Form state
  const [name, setName] = createSignal('');
  const [address, setAddress] = createSignal('');
  const [notes, setNotes] = createSignal('');
  const [lat, setLat] = createSignal(0);
  const [lng, setLng] = createSignal(0);
  const [icon, setIcon] = createSignal('home');
  const [color, setColor] = createSignal('#2196F3');
  const [isSaving, setIsSaving] = createSignal(false);
  const [isDeleting, setIsDeleting] = createSignal(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = createSignal(false);
  const [addBoundary, setAddBoundary] = createSignal(false);
  const [boundaryRadius, setBoundaryRadius] = createSignal(150);
  const [alertOnEnter, setAlertOnEnter] = createSignal(true);
  const [alertOnExit, setAlertOnExit] = createSignal(false);
  const [showMemberTargeting, setShowMemberTargeting] = createSignal(false);
  const [selectedMemberIds, setSelectedMemberIds] = createSignal<Set<string>>(new Set());
  // Ticked people the Alert circle's list doesn't show: visible rows, never
  // dropped by the page (lib/placeAlertCircle).
  const ticksOutside = (): string[] => ticksNotListed(selectedMemberIds(), alertMembers());
  // "For specific members" stays open while it would hide one of those rows:
  // the save is refused for that person, and the refusal's "untick" needs them
  // on screen. Its button can't close it meanwhile.
  const memberListHeldOpen = (): boolean => ticksOutside().length > 0;
  /** The first such row's "Not in {circle}": why the button can't close the list. */
  const firstOutsideNoteId = createUniqueId();
  const memberListOpen = (): boolean => showMemberTargeting() || memberListHeldOpen();

  // Moving the place: another spot chosen in this opening, null while none is.
  // Only its owner can (the server refuses anyone else's edit).
  const [newSpot, setNewSpot] = createSignal<{ lat: number; lng: number; address: string; pickedOnMap: boolean } | null>(null);
  const canMove = (): boolean => props.editingPlace?.isOwner === true;
  const chooseSpot = (spot: { lat: number; lng: number; address: string; pickedOnMap: boolean }) => {
    const place = placesStore.places().find((p) => p.id === props.editingPlace?.id) ?? props.editingPlace;
    if (!place || !canMove()) return;
    setNewSpot(spot);
    // Its address as the save will leave it: a click within the margin of where the place is keeps the place's own.
    setAddress(spot.pickedOnMap && !countsAsMove(place, spot, boundaryRadius()) ? place.address ?? '' : spot.address);
    spotSearch.clear();
  };
  const spotSearch = createPlaceSearch({
    get isOpen() { return props.isOpen && canMove(); },
    get userLocation() { return props.userLocation; },
    // Around the place itself, as "New place" searches around the map.
    get mapFocus() {
      const place = props.editingPlace;
      return newSpot() ?? (place ? { lat: place.lat, lng: place.lng } : undefined);
    },
    onPicked: (spot) => chooseSpot({ lat: spot.lat, lng: spot.lng, address: spot.address ?? '', pickedOnMap: false }),
    get onPickOnMap() { return props.onPickOnMap; },
  });
  // The spot clicked on the map, once each: nothing else it reads makes it run.
  createEffect(() => {
    const spot = props.pickedOnMap;
    if (spot) untrack(() => { if (props.isOpen) chooseSpot({ ...spot, pickedOnMap: true }); });
  });

  // Sharing state
  const [shareCircleId, setShareCircleId] = createSignal<string | null>(null);
  const [isSharing, setIsSharing] = createSignal(false);
  /** The last share was refused because this browser is behind that circle. */
  /** A share refused because this browser is behind that circle and couldn't keep it (or 20 already wait). */
  const [shareWaiting, setShareWaiting] = createSignal<{ circleId: string; tooMany: boolean } | null>(null);
  /**
   * The alerts part of a save that didn't happen: refused while behind their
   * circle, because it replaces alerts (the current ones stay), or failed
   * outright ('failed', e.g. the server refused it). The dialog stays open on
   * it, with the place's own part saved.
   */
  const [alertsWaiting, setAlertsWaiting] = createSignal<'behind' | 'tooMany' | 'failed' | null>(null);
  /**
   * The place this opening created, when the rest of its save didn't all go
   * through and the dialog stayed open: Save again finishes that place, never
   * a second one.
   */
  const [createdPlaceId, setCreatedPlaceId] = createSignal<string | null>(null);
  /** Circles a new place was shared with (or the share kept) in this opening: not asked again. */
  const [sharesDone, setSharesDone] = createSignal<string[]>([]);
  /** Circles a new place couldn't be shared with on the last Save. */
  // A share that didn't go out as asked, and why: refused (no retry changes
  // it), unanswered (kept; this browser finds out by itself), unknown (it may
  // be shared and can't be kept: neither said), or not done (Save is the
  // person's step: too many waiting, or it can't be kept here).
  const [sharesFailed, setSharesFailed] = createSignal<Array<{ circleId: string; why: 'refused' | 'unanswered' | 'unknown' | 'notDone' }>>([]);
  /**
   * What this opening has saved so far, when the dialog stayed open on a part
   * that didn't go through: Save again sends only what changed since, so a
   * made place or alert isn't made twice. The opening's own seed stays as it was.
   */
  const [placeSavedAs, setPlaceSavedAs] = createSignal<{
    name: string; icon: string; color: string; boundaryRadius: number | null; notes: string;
  } | null>(null);
  const [alertsSavedAs, setAlertsSavedAs] = createSignal<{
    addBoundary: boolean;
    alertOnEnter: boolean; alertOnExit: boolean;
    selectedMemberIds: Set<string>;
    alertCircleId: string | null;
  } | null>(null);
  // For a brand-new place we can't call sharePlaceWithCircle until after the
  // place exists on the server, so the chip-picker queues circle IDs here
  // and handleSave fans them out right after the createPlace call succeeds.
  // Cleared in resetForm so the queue doesn't leak between open sessions.
  const [pendingShareCircles, setPendingShareCircles] = createSignal<string[]>([]);

  // Track original place data for dirty checking
  const [originalPlaceData, setOriginalPlaceData] = createSignal<{
    name: string; icon: string; color: string; boundaryRadius: number | null; notes: string;
  } | null>(null);

  // Track original alert data for dirty checking. `alertCircleId`: the one
  // circle the place's alerts are for, null when none or several.
  // `addBoundary`: "Alert me when members enter or leave" as it opened.
  const [originalAlertData, setOriginalAlertData] = createSignal<{
    addBoundary: boolean;
    alertOnEnter: boolean; alertOnExit: boolean;
    selectedMemberIds: Set<string>;
    alertCircleId: string | null;
  } | null>(null);

  // Seeded when the dialog opens, or opens on another place or spot, and never
  // again while it stays open (lib/dialogSeed.ts). This reads the alerts list,
  // which the map re-reads in the background; a re-seed would put back every
  // field the person was editing, and Save would write the old values.
  seedOnOpen(() => placeDialogSubject(props), () => {
    const initialLocation = props.initialLocation;
    const editingPlace = props.editingPlace;
    setNewSpot(null);
    spotSearch.clear();

    if (editingPlace) {
      // Editing existing place
      setName(editingPlace.name);
      setAddress(editingPlace.address || '');
      setNotes(editingPlace.notes || '');
      setLat(editingPlace.lat);
      setLng(editingPlace.lng);
      setIcon(editingPlace.icon || 'home');
      setColor(editingPlace.color || '#2196F3');
      // Collapse: the alert area is the place radius. "Alert me when members
      // enter or leave" is whether this person has alerts for the place (made,
      // paused, or kept to go out), the same rule as the place's bell. The
      // place's alerts_enabled means anyone's active alert, so it can't stand
      // in: another member's alert would tick it.
      const hasAlerts = placeAlertsStore.hasAlertsForPlace(editingPlace.id);
      setAddBoundary(hasAlerts);
      setBoundaryRadius(editingPlace.radiusMeters);

      // Store original place data for dirty checking
      setOriginalPlaceData({
        name: editingPlace.name,
        icon: editingPlace.icon || 'home',
        color: editingPlace.color || '#2196F3',
        boundaryRadius: editingPlace.radiusMeters,
        notes: editingPlace.notes || '',
      });

      // Load existing alerts for this place
      const existingAlerts = placeAlertsStore.getAlertsForPlace(editingPlace.id);
      // The Alert circle they are for: a circle place's own, else the one
      // circle its alerts already use, not the map's selection.
      const alertsCircles = [...new Set(existingAlerts.map((a) => a.circleId).filter((c): c is string => !!c))];
      if (editingPlace.circleId) setAlertCircleId(editingPlace.circleId);
      else if (alertsCircles.length === 1) setAlertCircleId(alertsCircles[0]);
      // No alerts yet: the map's circle, as for a new place, not whichever the
      // dialog last held.
      else if (alertsCircles.length === 0) setAlertCircleId(defaultAlertCircle());
      if (existingAlerts.length > 0) {
        setAlertOnEnter(existingAlerts.some(a => a.alertOnArrival));
        setAlertOnExit(existingAlerts.some(a => a.alertOnDeparture));
        // Check if alerts target specific users (not circle-wide "all")
        const targetedIds = existingAlerts
          .filter(a => a.targetUserId && a.targetUserId !== 'all')
          .map(a => a.targetUserId!);
        if (targetedIds.length > 0) {
          setSelectedMemberIds(new Set(targetedIds));
          setShowMemberTargeting(true);
        } else {
          setSelectedMemberIds(new Set<string>());
          setShowMemberTargeting(false);
        }
      } else {
        setAlertOnEnter(true);
        setAlertOnExit(false);
        setSelectedMemberIds(new Set<string>());
        setShowMemberTargeting(false);
      }

      // Store original alert data for dirty checking
      setOriginalAlertData({
        addBoundary: hasAlerts,
        alertOnEnter: existingAlerts.some(a => a.alertOnArrival) || (existingAlerts.length === 0),
        alertOnExit: existingAlerts.some(a => a.alertOnDeparture),
        selectedMemberIds: new Set(
          existingAlerts
            .filter(a => a.targetUserId && a.targetUserId !== 'all')
            .map(a => a.targetUserId!)
        ),
        alertCircleId: alertsCircles.length === 1 ? alertsCircles[0] : null,
      });
    } else if (initialLocation) {
      // Creating new place
      setName(initialLocation.name || '');
      setAddress(initialLocation.address || '');
      setNotes('');
      setLat(initialLocation.lat);
      setLng(initialLocation.lng);
      setIcon('home');
      setColor('#2196F3');
      setAddBoundary(false);
      setBoundaryRadius(150);
      setAlertOnEnter(true);
      setAlertOnExit(false);
      setSelectedMemberIds(new Set<string>());
      setShowMemberTargeting(false);
      setOriginalPlaceData(null);
      setOriginalAlertData(null);
      // The circle on the map as the dialog opens, not whichever it last held.
      setAlertCircleId(defaultAlertCircle());
    }
    setShowDeleteConfirm(false);
    setShareCircleId(null);
    setPendingShareCircles([]);
    // A refusal shown in an earlier opening doesn't carry over, nor a gone Alert circle.
    setAlertCircleGone(false);
    setAlertsWaiting(null);
    setShareWaiting(null);
    setCreatedPlaceId(null);
    setSharesDone([]);
    setSharesFailed([]);
    setPlaceSavedAs(null);
    setAlertsSavedAs(null);
  });

  const resetForm = () => {
    setNewSpot(null);
    spotSearch.clear();
    setAlertCircleGone(false);
    setAlertsWaiting(null);
    setCreatedPlaceId(null);
    setSharesDone([]);
    setSharesFailed([]);
    setPlaceSavedAs(null);
    setAlertsSavedAs(null);
    setName('');
    setAddress('');
    setNotes('');
    setLat(0);
    setLng(0);
    setIcon('home');
    setColor('#2196F3');
    setAddBoundary(false);
    setBoundaryRadius(150);
    setAlertOnEnter(true);
    setAlertOnExit(false);
    setShowMemberTargeting(false);
    setSelectedMemberIds(new Set<string>());
    setShowDeleteConfirm(false);
    setOriginalPlaceData(null);
    setOriginalAlertData(null);
    setShareCircleId(null);
    setPendingShareCircles([]);
    // Reset alert circle to default (will be re-initialized by createEffect)
    setAlertCircleId(defaultAlertCircle());
  };

  const formatRadius = (meters: number): string => {
    if (meters >= 1000) {
      return `${(meters / 1000).toFixed(1)} km`;
    }
    return `${meters} m`;
  };

  /** Check if place data has changed from the original */
  const isPlaceDataDirty = (): boolean => {
    const orig = placeSavedAs() ?? originalPlaceData();
    if (!orig) return true; // New place, always save
    return (
      newSpot() !== null ||
      name().trim() !== orig.name ||
      icon() !== orig.icon ||
      color() !== orig.color ||
      boundaryRadius() !== orig.boundaryRadius ||
      (notes().trim() || '') !== orig.notes
    );
  };

  /** Check if alert settings have changed from the original */
  const isAlertDataDirty = (): boolean => {
    const orig = alertsSavedAs() ?? originalAlertData();
    if (!orig) return true; // New place, always save alerts if requested
    return (
      // Unticking "Alert me when members enter or leave" alone is a change,
      // or the place would keep alerting.
      addBoundary() !== orig.addBoundary ||
      alertOnEnter() !== orig.alertOnEnter ||
      alertOnExit() !== orig.alertOnExit ||
      // Who: the ticks alone. Opening or closing "For specific members" only
      // shows or hides them, and changes nothing.
      !setsEqual(selectedMemberIds(), orig.selectedMemberIds) ||
      // Another "Alert circle" for alerts all in one: a circle place's dropdown
      // is locked to its own, so only a personal place's can move.
      alertsCircleMoved(orig.alertCircleId, alertsCircle())
    );
  };

  /** Helper: compare two Sets for equality */
  const setsEqual = (a: Set<string>, b: Set<string>): boolean => {
    if (a.size !== b.size) return false;
    for (const item of a) {
      if (!b.has(item)) return false;
    }
    return true;
  };

  const handleSave = async () => {
    if (!name().trim()) return;

    setIsSaving(true);

    let success = false;
    let savedPlaceId: string | null = null;

    // ---- Part 1: Save place data (only if changed) ----
    const placeDataChanged = isPlaceDataDirty();
    // A new place this opening already created, when the rest of that save
    // didn't all go through: this Save finishes it, never makes a second one.
    const placeIdSoFar = props.editingPlace?.id ?? createdPlaceId();

    if (placeDataChanged) {
      const params = {
        name: name().trim(),
        // The geofence radius is the place radius: the place's own radius, whatever the
        // alert box says, so unticking the box never shrinks the place. A new place
        // starts at 150.
        radiusMeters: boundaryRadius(),
        // Send notes as an (encryptable) empty string when the user clears them, not
        // undefined: the backend COALESCEs an omitted encrypted_notes (preserving the old
        // value), so omit-means-preserve / empty-means-clear only works if a cleared field
        // travels as "" and updatePlace encrypts it. Undefined would silently bring the
        // old note back on the next save.
        notes: notes().trim(),
        icon: icon(),
        color: color(),
        // A place keeps its original circle association: the editing place's own circle, or
        // personal (undefined) for a new place. The alert circle (from the dropdown) is
        // separate: it controls which circle gets notified and doesn't affect place
        // ownership.
        circleId: props.editingPlace?.circleId || undefined,
        userId: props.userId || undefined,
      };

      if (placeIdSoFar) {
        // Kept while this browser is behind its circle: the dialog goes on as if it were
        // saved; the edit shows on the place until it is. Only what was changed here goes to
        // the store, which lays it over the place as the server has it at that moment: a
        // rename can't undo a move made on another device.
        const orig = placeSavedAs() ?? originalPlaceData();
        const changed = {
          name: params.name === orig?.name ? undefined : params.name,
          radiusMeters: params.radiusMeters === orig?.boundaryRadius ? undefined : params.radiusMeters,
          notes: params.notes === orig?.notes ? undefined : params.notes,
          icon: params.icon === orig?.icon ? undefined : params.icon,
          color: params.color === orig?.color ? undefined : params.color,
          circleId: params.circleId,
          userId: params.userId,
          ...(newSpot() ?? {}),
        };
        success = (await placesStore.updatePlace(placeIdSoFar, changed)) !== false;
        // Saved (or kept to go out): Save again doesn't move it a second time.
        if (success) setNewSpot(null);
        savedPlaceId = placeIdSoFar;
      } else {
        const id = await placesStore.createPlace({ ...params, lat: lat(), lng: lng(), address: address().trim() });
        success = !!id;
        savedPlaceId = id;
        if (id) {
          setCreatedPlaceId(id);
          // What it was created with: Save again sends only what changed since.
          setPlaceSavedAs({
            name: params.name,
            icon: params.icon,
            color: params.color,
            boundaryRadius: boundaryRadius(),
            notes: params.notes,
          });
        }
      }
    } else {
      // No place data change: still mark success so alert saving can proceed
      success = true;
      savedPlaceId = placeIdSoFar ?? null;
    }

    // Drain queued shares from the create-flow's Place Visibility picker now
    // that the place has a real id, one circle at a time: the placeKey
    // decryptPlace cached on the fresh row, wrapped under the circle's key. A
    // circle this browser is behind on keeps the share to go out once it
    // catches up. Unanswered, it is tried again by itself and then kept to be
    // settled here (shareNotDone; placesStore.shareFromSave); what didn't go
    // out as asked is said below, with Save the person's step only where it
    // really is.
    const sharesNotDone: Array<{ circleId: string; why: 'refused' | 'unanswered' | 'unknown' | 'notDone' }> = [];
    if (success && savedPlaceId && !props.editingPlace) {
      for (const circleId of pendingShareCircles()) {
        if (sharesDone().includes(circleId)) continue;
        // Tried again by itself while unanswered, then kept (shareNotDone).
        let shared: Awaited<ReturnType<typeof placesStore.shareFromSave>> = 'notKept';
        try {
          // No more tries once the dialog is closed, or this circle is taken off the place's list
          // here.
          shared = await placesStore.shareFromSave(
            savedPlaceId,
            circleId,
            () => props.isOpen && pendingShareCircles().some((id) => sameId(id, circleId)),
          );
        } catch (err) {
          console.error('[PlaceEditModal] Failed to share new place with', circleId, errorLine(err));
        }
        // Kept unanswered, it is this browser's to settle; maybe stored and not kept, it may be
        // shared: a second Save must not send either again.
        if (shared === true || shared === KEPT || shared === 'unanswered' || shared === 'unknown') setSharesDone((done) => [...done, circleId]);
        if (shared === 'refused' || shared === 'unanswered' || shared === 'unknown') sharesNotDone.push({ circleId, why: shared });
        else if (shared === 'tooMany' || shared === 'notKept') sharesNotDone.push({ circleId, why: 'notDone' });
      }
    }
    setSharesFailed(sharesNotDone);

    // ---- Part 2: Save alert settings (only if changed) ----
    // One step per save (placeAlertsStore.saveAlertsForPlace):
    // alerts it replaces are deleted only when their replacements
    // go out now; while this browser is behind their circle, a save
    // that replaces alerts is refused and the current ones stay.
    const alertDataChanged = isAlertDataDirty();
    // Alerts moved to another circle are made there and then the old ones
    // removed, like any replace: an update in place keeps their circle.
    const circleMoved = alertsCircleMoved((alertsSavedAs() ?? originalAlertData())?.alertCircleId, alertsCircle());
    let alertsOutcome: Awaited<ReturnType<typeof placeAlertsStore.saveAlertsForPlace>> | null = null;
    setAlertsWaiting(null);
    // Its words come from this save, never an earlier one's refusal.
    placeAlertsStore.clearSaveOutcome();

    if (success && savedPlaceId && alertDataChanged) {
      const existingAlerts = placeAlertsStore.getAlertsForPlace(savedPlaceId);
      const removeAll = existingAlerts.map((a) => a.id);
      if (addBoundary()) {
        const wantAlerts = alertOnEnter() || alertOnExit();
        const selected = selectedMemberIds();
        // The ticks say who, whether "For specific members" is open or not:
        // closing it only hides them. No ticks: everyone, which only unticking
        // them all chooses.
        const hasSpecificMembers = selected.size > 0;

        if (wantAlerts) {
          if (hasSpecificMembers) {
            // Per-user alerts: they replace whatever is there.
            alertsOutcome = await placeAlertsStore.saveAlertsForPlace(savedPlaceId, {
              remove: removeAll,
              // The circle chosen under "Alert circle".
              circleId: alertsCircle(),
              create: [...selected].map((memberId) => ({
                targetUserId: memberId,
                targetName: alertMembers()?.find((m) => m.id === memberId)?.displayName,
                alertOnArrival: alertOnEnter(),
                alertOnDeparture: alertOnExit(),
                isRecurring: true,
              })),
            });
          } else if (existingAlerts.length > 0) {
            // Check if switching from per-user back to circle-wide
            const hasPerUserAlerts = existingAlerts.some(
              a => a.targetUserId && a.targetUserId !== 'all'
            );
            if (hasPerUserAlerts || circleMoved) {
              // A circle-wide alert replaces the per-user ones, or the ones in
              // the circle they moved from.
              alertsOutcome = await placeAlertsStore.saveAlertsForPlace(savedPlaceId, {
                remove: removeAll,
                circleId: alertsCircle(),
                create: [{ alertOnArrival: alertOnEnter(), alertOnDeparture: alertOnExit(), isRecurring: true }],
              });
            } else {
              // Update existing circle-wide alerts; one that isn't updated is
              // a failed save, said below like any other.
              for (const alert of existingAlerts) {
                const updated = await placeAlertsStore.updateAlert(alert.id, {
                  alertOnArrival: alertOnEnter(),
                  alertOnDeparture: alertOnExit(),
                  // Round-trip the existing schedule + expiry: updateAlert requires
                  // these and the backend UPDATE is full-replace, so omitting them
                  // would clear a schedule/expiry another client set on this alert.
                  activeDays: alert.activeDays,
                  activeStartTime: alert.activeStartTime,
                  activeEndTime: alert.activeEndTime,
                  notifyPush: alert.notifyPush,
                  notifyEmail: alert.notifyEmail,
                  notifySms: alert.notifySms,
                  isRecurring: alert.isRecurring,
                  // Round-trip isActive too: a place edit must not re-arm an alert
                  // the user paused (same full-replace clobber family as the fields
                  // above). This modal edits the place, not the alert's paused state.
                  isActive: alert.isActive,
                  expiresAt: alert.expiresAt,
                });
                if (!updated) alertsOutcome = 'failed';
              }
            }
          } else {
            // No existing alerts: create circle-wide
            alertsOutcome = await placeAlertsStore.saveAlertsForPlace(savedPlaceId, {
              remove: [],
              circleId: alertsCircle(),
              create: [{ alertOnArrival: alertOnEnter(), alertOnDeparture: alertOnExit(), isRecurring: true }],
            });
          }
        } else if (placeAlertsStore.hasAlertsForPlace(savedPlaceId)) {
          // Remove all alerts for this place, and the ones kept to go out
          alertsOutcome = await placeAlertsStore.saveAlertsForPlace(savedPlaceId, { remove: removeAll, create: [] });
        }
      } else if (placeAlertsStore.hasAlertsForPlace(savedPlaceId)) {
        // Boundary removed: delete any existing alerts, and the ones kept to go out
        alertsOutcome = await placeAlertsStore.saveAlertsForPlace(savedPlaceId, { remove: removeAll, create: [] });
      }
    }

    setIsSaving(false);

    // Alerts made (or kept to go out): Save again doesn't make them twice.
    if (alertsOutcome === 'done' || alertsOutcome === 'kept') {
      setAlertsSavedAs({
        addBoundary: addBoundary(),
        alertOnEnter: alertOnEnter(),
        alertOnExit: alertOnExit(),
        selectedMemberIds: new Set(selectedMemberIds()),
        alertCircleId: alertsCircle(),
      });
    }

    // Whatever of the save didn't happen is said here, and the dialog stays
    // open on it, with the place's own part saved (or kept): never closed as
    // if all of it were saved.
    if (alertsOutcome === 'behind' || alertsOutcome === 'tooMany' || alertsOutcome === 'failed') {
      setAlertsWaiting(alertsOutcome);
      showFailure();
      return;
    }
    if (sharesNotDone.length > 0) {
      showFailure();
      return;
    }

    if (success) {
      resetForm();
      props.onSaved?.();
      props.onClose();
    } else {
      showFailure();
    }
  };

  const handleDelete = async () => {
    if (!props.editingPlace) return;

    setIsDeleting(true);
    const success = await placesStore.deletePlace(props.editingPlace.id);
    setIsDeleting(false);

    if (success) {
      resetForm();
      props.onClose();
    }
  };

  const handleClose = () => {
    resetForm();
    props.onClose();
  };

  // A circle place whose circle leaves the list while the dialog is open: the
  // place went with it (deleted, or this person removed), and its Alert circle
  // is locked to that circle, so nothing here could be saved. The dialog
  // closes and says so, saving nothing, as the map's circle dialogs and iOS's
  // place sheet do.
  createEffect(() => {
    const own = props.editingPlace?.circleId;
    if (!props.isOpen || !own || !props.circlesComplete) return;
    if (availableCircles().some((c) => sameId(c.id, own))) return;
    notificationsStore.showToast(t('circles.notOnThisDevice'), undefined, 'info');
    handleClose();
  });

  /** Share place with a circle using envelope encryption */
  const handleShareWithCircle = async (circleId: string) => {
    // Create-flow: the place doesn't exist on the server yet. Stash the
    // chosen circle locally and render it as a chip; handleSave drains
    // the queue into real share requests once the place has an ID.
    if (!props.editingPlace) {
      setPendingShareCircles(prev => prev.includes(circleId) ? prev : [...prev, circleId]);
      setShareCircleId(null);
      return;
    }

    const place = props.editingPlace;
    setIsSharing(true);
    setShareWaiting(null);

    try {
      // Wrap the place's per-place key under the target circle's key (a
      // legacy place gets its key on the way). Behind that circle, the share
      // is kept and goes out once this browser catches up; it shows below,
      // waiting. It is refused only when it can't be kept, with a line that
      // says so.
      const shared = await placesStore.shareWithCircle(place.id, circleId);
      if (shared === 'behind' || shared === 'tooMany') setShareWaiting({ circleId, tooMany: shared === 'tooMany' });
    } finally {
      setIsSharing(false);
      setShareCircleId(null);
    }
  };

  /** Unshare place from a circle */
  const handleUnshareFromCircle = async (circleId: string) => {
    // Create-flow: just drop it from the pending queue.
    if (!props.editingPlace) {
      setPendingShareCircles(prev => prev.filter(id => id !== circleId));
      return;
    }
    const place = props.editingPlace;
    await placesStore.unsharePlaceFromCircle(place.id, circleId);
  };

  /** Get current shared circles reactively from the store (not stale props).
   *  For a new place still being created, falls back to the local pending queue. */
  const currentSharedCircles = createMemo(() => {
    const place = props.editingPlace;
    if (!place) return pendingShareCircles();
    // Read from store for live updates after share/unshare
    const storePlace = placesStore.places().find(p => p.id === place.id);
    return storePlace?.sharedCircles || place.sharedCircles || [];
  });

  /** Circles available for new shares (not already shared with) */
  const unshairedCircles = createMemo(() => {
    const shared = new Set(currentSharedCircles());
    return availableCircles().filter(c => !shared.has(c.id));
  });

  // See PlaceCreateModal for rationale: ignore overlay clicks whose
  // mousedown originated inside the modal so a text-selection drag in
  // an input doesn't dismiss the dialog when the user releases outside.
  let overlayMouseDown = false;
  const onOverlayMouseDown = (e: MouseEvent & { currentTarget: HTMLElement }) => {
    overlayMouseDown = e.target === e.currentTarget;
  };
  const onOverlayClick = (e: MouseEvent & { currentTarget: HTMLElement }) => {
    if (overlayMouseDown && e.target === e.currentTarget) {
      handleClose();
    }
    overlayMouseDown = false;
  };

  return (
    <Show when={props.isOpen && !props.pickingOnMap}>
      <div class="modal-overlay" onMouseDown={onOverlayMouseDown} onClick={onOverlayClick}>
        <Dialog class="modal place-edit-modal" ref={dialogEl} labelledBy={titleId} onEscape={handleClose}>
          <div class="modal-header">
            <h2 id={titleId}>
              {props.editingPlace ? t('places.editPlace') : t('places.newPlace')}
            </h2>
            <button class="modal-close" onClick={handleClose} aria-label={t('common.close')}>
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <div class="modal-content">
            <div class="place-form">
              {/* Show the full address whenever we have one, both when
                  creating from a search hit / map click and when
                  editing an existing place. The user picks a place by
                  the human-readable address; hiding it in edit mode
                  makes them guess what they originally selected. */}
              <Show when={address()}>
                <div class="place-address-display">
                  <div class="address-label">{t('places.address')}</div>
                  <div class="address-value">{address()}</div>
                </div>
              </Show>

              {/* Another spot for the place: the same search as "New place", and the map. */}
              <Show when={canMove()}>
                <div class="form-group" data-testid="place-move">
                  <spotSearch.Search />
                  <Show when={props.editingPlace?.alertsEnabled}>
                    <div class="form-helper" data-testid="place-alerts-move">{t('places.alertsMoveWithIt')}</div>
                  </Show>
                </div>
              </Show>

              {/* Label input */}
              <div class="form-group">
                <label>{t('places.label')}</label>
                <input
                  type="text"
                  class="form-input"
                  value={name()}
                  onInput={(e) => setName(e.currentTarget.value)}
                  placeholder={t('places.labelPlaceholder')}
                  maxLength={50}
                />
                <div class="form-helper">{t('places.labelHelper')}</div>
              </div>

              {/* Notes input */}
              <div class="form-group">
                <label>{t('places.notes')}</label>
                <textarea
                  class="form-input form-textarea"
                  value={notes()}
                  onInput={(e) => setNotes(e.currentTarget.value)}
                  placeholder={t('places.notesPlaceholder')}
                  maxLength={500}
                  rows={3}
                />
              </div>

              {/* Icon selection */}
              <div class="form-group">
                <label>{t('places.icon')}</label>
                <div class="icon-grid-6col">
                  <For each={PLACE_ICONS}>
                    {(iconOption) => (
                      <button
                        class={`icon-btn ${icon() === iconOption.id ? 'selected' : ''}`}
                        onClick={() => setIcon(iconOption.id)}
                        title={t(iconOption.labelKey)}
                      >
                        {iconOption.emoji}
                      </button>
                    )}
                  </For>
                </div>
              </div>

              {/* Color selection */}
              <div class="form-group">
                <label>{t('places.color')}</label>
                <div class="color-row">
                  <For each={PLACE_COLORS}>
                    {(colorOption) => (
                      <button
                        class={`color-btn-circle ${color() === colorOption ? 'selected' : ''}`}
                        style={{ background: colorOption }}
                        onClick={() => setColor(colorOption)}
                      />
                    )}
                  </For>
                </div>
              </div>

              {/* Boundary checkbox + radius slider */}
              <div class="form-group">
                <label class="boundary-checkbox-label">
                  <input
                    type="checkbox"
                    checked={addBoundary()}
                    onChange={(e) => setAddBoundary(e.currentTarget.checked)}
                  />
                  <span>{t('places.addBoundary')}</span>
                </label>
                <Show when={addBoundary()}>
                  <div class="boundary-config">
                    <div class="boundary-radius-header">
                      <span class="boundary-radius-label">{t('places.boundarySize')}</span>
                      <span class="boundary-radius-value">{formatRadius(boundaryRadius())}</span>
                    </div>
                    <input
                      type="range"
                      class="boundary-slider"
                      min={100}
                      max={5000}
                      step={100}
                      value={boundaryRadius()}
                      onInput={(e) => setBoundaryRadius(parseInt(e.currentTarget.value))}
                    />
                    <div class="boundary-slider-labels">
                      <span>100 m</span>
                      <span>5 km</span>
                    </div>
                    <div class="boundary-hint">{t('places.boundaryHint')}</div>

                    <div class="boundary-alerts-section">
                      <div class="boundary-alerts-header">{t('places.boundaryAlerts')}</div>
                      <Show when={availableCircles().length > 0}>
                        <div class="form-group alert-circle-selector">
                          <label class="alert-circle-label">{t('places.alertCircle')}</label>
                          <select
                            class="form-input alert-circle-select"
                            classList={{ 'alert-circle-unchosen': !alertsCircle() }}
                            value={alertsCircle() || ''}
                            disabled={!!props.editingPlace?.circleId}
                            title={props.editingPlace?.circleId ? t('places.alertCircleIsPlaces') : undefined}
                            onChange={(e) => {
                              setAlertCircleGone(false);
                              setAlertCircleId(e.currentTarget.value || null);
                            }}
                          >
                            {/* None chosen (its circle went): say what to do, and why Save waits. */}
                            <Show when={!alertsCircle()}>
                              <option value="" disabled>{t('places.chooseCircle')}</option>
                            </Show>
                            <For each={availableCircles()}>
                              {(c) => <option value={c.id}>{c.name}</option>}
                            </For>
                          </select>
                        </div>
                      </Show>
                      <Show when={alertCircleGone()}>
                        <div class="error-message" role="alert" data-testid="place-alert-circle-gone">{t('circles.notOnThisDevice')}</div>
                      </Show>
                      <Show when={!hasCircles()}>
                        <div class="boundary-alerts-no-circles">{t('places.noCirclesForAlerts')}</div>
                      </Show>
                      <label class="boundary-alert-toggle">
                        <input
                          type="checkbox"
                          checked={alertOnEnter()}
                          onChange={(e) => setAlertOnEnter(e.currentTarget.checked)}
                          disabled={!hasCircles()}
                        />
                        <span>{t('places.alertOnEnter')}</span>
                      </label>
                      <label class="boundary-alert-toggle">
                        <input
                          type="checkbox"
                          checked={alertOnExit()}
                          onChange={(e) => setAlertOnExit(e.currentTarget.checked)}
                          disabled={!hasCircles()}
                        />
                        <span>{t('places.alertOnExit')}</span>
                      </label>

                      {/* Per-user alert targeting (advanced) */}
                      <Show when={(alertMembers()?.length ?? 0) > 0 || selectedMemberIds().size > 0}>
                        {/* A disclosure: it shows or hides the ticks, and never changes who the alerts are about. */}
                        <button
                          class="member-targeting-toggle"
                          aria-expanded={memberListOpen()}
                          aria-disabled={memberListHeldOpen() ? 'true' : undefined}
                          aria-describedby={memberListHeldOpen() && alertMembers() ? firstOutsideNoteId : undefined}
                          onClick={() => {
                            if (!memberListHeldOpen()) setShowMemberTargeting(!showMemberTargeting());
                          }}
                        >
                          {t('places.forSpecificMembers')}
                          <span class={`toggle-arrow ${memberListOpen() ? 'expanded' : ''}`} aria-hidden="true">&#9662;</span>
                        </button>
                        <Show when={memberListOpen()}>
                          <div class="member-targeting-list">
                            <For each={alertMembers() ?? []}>
                              {(member) => (
                                <label class="member-targeting-item">
                                  <input
                                    type="checkbox"
                                    checked={selectedMemberIds().has(member.id)}
                                    onChange={(e) => {
                                      const updated = new Set(selectedMemberIds());
                                      if (e.currentTarget.checked) {
                                        updated.add(member.id);
                                      } else {
                                        updated.delete(member.id);
                                      }
                                      setSelectedMemberIds(updated);
                                    }}
                                  />
                                  <span>{member.displayName}</span>
                                </label>
                              )}
                            </For>
                            <For each={ticksOutside()}>
                              {(id, i) => (
                                <label class="member-targeting-item member-targeting-outside">
                                  <input
                                    type="checkbox"
                                    checked
                                    onChange={(e) => {
                                      if (e.currentTarget.checked) return;
                                      const updated = new Set(selectedMemberIds());
                                      updated.delete(id);
                                      setSelectedMemberIds(updated);
                                    }}
                                  />
                                  <span>
                                    {/* A name this page could read, else the list's own "Member". */}
                                    {circlesStore.memberNameAnywhere(id) ?? t('circles.member')}
                                    <Show when={alertMembers()}>
                                      <span id={i() === 0 ? firstOutsideNoteId : undefined} class="member-targeting-note">{t('places.notInCircle', { circle: circleWords(alertsCircle()) })}</span>
                                    </Show>
                                  </span>
                                </label>
                              )}
                            </For>
                            <Show when={selectedMemberIds().size === 0}>
                              <div class="member-targeting-hint">{t('places.allMembersDefault')}</div>
                            </Show>
                          </div>
                        </Show>
                      </Show>
                    </div>
                  </div>
                </Show>
              </div>

              {/* Place Visibility: who can see this place on their map.
                  Available in both create and edit flows; the create flow
                  queues sharing operations locally and handleSave dispatches
                  them right after the place is successfully created. */}
              <Show when={availableCircles().length > 0}>
                <div class="form-group shared-circles-section">
                  <h4 class="section-divider-label">{t('places.visibilityTitle')}</h4>
                  <p class="section-hint">{t('places.visibilityHint')}</p>
                  <div class="shared-circles-list">
                    <Show when={currentSharedCircles() && currentSharedCircles().length > 0}>
                      <For each={currentSharedCircles()}>
                        {(sharedCircleId) => {
                          const circleName = () => {
                            const c = availableCircles().find(c => c.id === sharedCircleId);
                            return c?.name || sharedCircleId.slice(0, 8);
                          };
                          return (
                            <span class="shared-circle-chip">
                              {circleName()}
                              <button
                                class="shared-circle-remove"
                                onClick={() => handleUnshareFromCircle(sharedCircleId)}
                                title={t('places.visibilityRemove')}
                              >
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                  <line x1="18" y1="6" x2="6" y2="18" />
                                  <line x1="6" y1="6" x2="18" y2="18" />
                                </svg>
                              </button>
                            </span>
                          );
                        }}
                      </For>
                    </Show>
                    <Show when={!currentSharedCircles() || currentSharedCircles().length === 0}>
                      <span class="shared-circles-empty">{t('places.visibilityNone')}</span>
                    </Show>
                  </div>
                  <Show when={unshairedCircles().length > 0}>
                    <div class="share-add-row">
                      <select
                        class="form-input share-circle-select"
                        value={shareCircleId() || ''}
                        onChange={(e) => setShareCircleId(e.currentTarget.value || null)}
                      >
                        <option value="">{t('places.visibilityAddCircle')}</option>
                        <For each={unshairedCircles()}>
                          {(c) => <option value={c.id}>{c.name}</option>}
                        </For>
                      </select>
                      <button
                        class="btn btn-secondary btn-sm"
                        disabled={!shareCircleId() || isSharing()}
                        onClick={() => shareCircleId() && handleShareWithCircle(shareCircleId()!)}
                      >
                        {isSharing() ? t('places.visibilitySharing') : t('places.visibilityShare')}
                      </button>
                    </div>
                  </Show>
                  {/* Kept shares of this place, each where it will show once made. */}
                  <Show when={props.editingPlace}>
                    {(place) => (
                      <For each={pendingChangesStore.changes().filter((c) => c.kind === 'sharePlace' && c.inputs.placeId === place().id)}>
                        {(c) => <PendingChangeItem change={c} />}
                      </For>
                    )}
                  </Show>
                  <Show when={shareWaiting()}>
                    {(w) => (
                      <div class="error-message" role="alert">
                        {w().tooMany
                          ? t('pending.tooMany', { circle: circleWords(w().circleId) })
                          : t('circles.notDoneWaitingToSync')}
                      </div>
                    )}
                  </Show>
                </div>
              </Show>

              <Show when={alertsWaiting()}>
                {(w) => (
                  <Show
                    when={w() === 'failed' && placeAlertsStore.limitError()}
                    fallback={
                      <div class="error-message" role="alert" data-testid="place-alerts-waiting">
                        {w() === 'failed'
                          ? refusalWords() ?? t('places.alertNotSaved')
                          : w() === 'tooMany'
                            ? t('pending.tooMany', { circle: t('circles.thisCircle') })
                            : t('circles.notDoneWaitingToSync')}
                      </div>
                    }
                  >
                    {(li) => <LimitPrompt errorCode={li().errorCode} quota={li().quota} error={li().error} />}
                  </Show>
                )}
              </Show>

              <For each={sharesFailed()}>
                {(failed) => (
                  <div class="error-message" role="alert" data-testid="place-share-not-done">
                    {failed.why === 'refused'
                      ? t('places.shareRefused', { circle: circleWords(failed.circleId) })
                      : failed.why === 'unanswered'
                        ? t('places.shareUnanswered', { circle: circleWords(failed.circleId) })
                        : failed.why === 'unknown'
                          ? t('places.shareUnknown', { circle: circleWords(failed.circleId) })
                          : t('places.shareNotDone', { circle: circleWords(failed.circleId) })}
                  </div>
                )}
              </For>

              {/* Its edit, kept until this browser catches up. */}
              <Show when={props.editingPlace}>
                {(place) => (
                  <For each={pendingChangesStore.changes().filter((c) => c.kind === 'editPlace' && c.inputs.placeId === place().id)}>
                    {(c) => <PendingChangeItem change={c} />}
                  </For>
                )}
              </Show>

              <Show when={placesStore.error()}>
                <Show
                  when={placesStore.limitError()}
                  fallback={
                    <div class="error-message" role="alert" data-testid="place-not-saved">
                      {props.editingPlace?.circleId && placesStore.error() === tooManyText(props.editingPlace.circleId)
                        ? t('pending.tooMany', { circle: circleWords(props.editingPlace?.circleId) })
                        : placesStore.error()}
                    </div>
                  }
                >
                  {(li) => (
                    <LimitPrompt errorCode={li().errorCode} quota={li().quota} error={li().error} />
                  )}
                </Show>
              </Show>

              <div class="form-actions">
                <Show when={props.editingPlace}>
                  <Show when={!showDeleteConfirm()}>
                    <button
                      class="btn btn-danger"
                      onClick={() => setShowDeleteConfirm(true)}
                    >
                      {t('places.delete')}
                    </button>
                  </Show>
                  <Show when={showDeleteConfirm()}>
                    <div class="delete-confirm">
                      <span>{t('places.deleteConfirm')}</span>
                      <button
                        class="btn btn-danger"
                        onClick={handleDelete}
                        disabled={isDeleting()}
                      >
                        {isDeleting() ? t('common.deleting') : t('common.yes')}
                      </button>
                      <button
                        class="btn btn-secondary"
                        onClick={() => setShowDeleteConfirm(false)}
                      >
                        {t('common.no')}
                      </button>
                    </div>
                  </Show>
                </Show>
                <button
                  class="btn btn-primary"
                  onClick={handleSave}
                  disabled={!name().trim() || isSaving() || (alertCircleGone() && addBoundary() && (alertOnEnter() || alertOnExit()))}
                >
                  {/* Once this opening has created the place, the button saves it (the messages say "Save"). */}
                  {isSaving() ? t('common.saving') : props.editingPlace || createdPlaceId() ? t('common.save') : t('places.create')}
                </button>
              </div>
            </div>
          </div>
        </Dialog>
      </div>
    </Show>
  );
};

export default PlaceEditModal;
