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

import { createUniqueId, Component, createSignal, createEffect, Show, For } from 'solid-js';
import { useT } from '../lib/i18n';
import { CIRCLE_NOT_OPEN_HERE } from '../lib/circleKeyHeal';
import { destinationsStore, type Destination } from '../stores/destinations';
import { KEPT, knownCircleName, tooManyText } from '../stores/pendingChanges';
import { PendingChangesFor } from './PendingChanges';
import { circlesStore } from '../stores/circles';
import { geocodingStore } from '../stores/geocoding';
import type { GeocodingResult } from '../lib/geocoding/types';
import LimitPrompt from './LimitPrompt';
import {
  hiddenDestinationIds,
  isDestinationHidden,
  hideDestination,
  unhideDestination,
} from '../lib/hiddenDestinations';
import Dialog from './Dialog';
import { sharingRowText, type SharingStatus } from '../lib/memberSharing';
import { sameId } from '../lib/canonicalId';
import { preferencesStore } from '../stores/preferences';
import ReportModal from './ReportModal';
import type { ReportSubject } from '../lib/reports';
import { errorLine } from '../lib/errorLine';

interface Circle {
  id: string;
  name: string;
}

interface DestinationModalProps {
  show: boolean;
  circles: Circle[];
  currentUserId: string;
  onClose: () => void;
  currentLat?: number;
  currentLng?: number;
  /** Pre-fill form when a place is selected as destination */
  prefillLocation?: { lat: number; lng: number; name: string; address?: string } | null;
}

const DestinationModal: Component<DestinationModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [activeDestinations, setActiveDestinations] = createSignal<Destination[]>([]);
  // Selected circle's members (id -> name), for attributing each destination to
  // its creator. Loaded side-effect-free so it never clobbers app-wide state.
  const [circleMembers, setCircleMembers] = createSignal<{ id: string; name: string; sharing?: SharingStatus }[]>([]);

  // Form state
  const [selectedCircle, setSelectedCircle] = createSignal('');
  const [destAddress, setDestAddress] = createSignal('');
  const [destLat, setDestLat] = createSignal('');
  const [destLng, setDestLng] = createSignal('');
  const [destName, setDestName] = createSignal('');
  const [notifyArrival, setNotifyArrival] = createSignal(true);
  const [activeTab, setActiveTab] = createSignal<'create' | 'active'>('create');
  // Someone else's destination can be reported: its name reaches every member of the circle.
  const [reporting, setReporting] = createSignal<ReportSubject | null>(null);

  // Geocoding state
  const [searchResults, setSearchResults] = createSignal<GeocodingResult[]>([]);
  const [isSearching, setIsSearching] = createSignal(false);
  const [showResults, setShowResults] = createSignal(false);
  const [coordsResolved, setCoordsResolved] = createSignal(false);
  let searchTimeout: ReturnType<typeof setTimeout> | null = null;

  // Load active destinations when modal opens
  createEffect(() => {
    if (props.show && selectedCircle()) {
      loadActiveDestinations(selectedCircle());
    }
  });

  // Pre-fill form when a place is selected as destination
  createEffect(() => {
    if (props.show && props.prefillLocation) {
      setDestLat(props.prefillLocation.lat.toFixed(6));
      setDestLng(props.prefillLocation.lng.toFixed(6));
      setDestName(props.prefillLocation.name);
      setDestAddress(props.prefillLocation.address || props.prefillLocation.name);
      setCoordsResolved(true);
    }
  });

  const loadActiveDestinations = async (circleId: string) => {
    if (!circleId) return;
    try {
      const [destinations, memberList] = await Promise.all([
        destinationsStore.fetchCircleDestinations(circleId),
        circlesStore.fetchMemberNames(circleId),
      ]);
      setActiveDestinations(destinations.filter(d => d.status === 'active'));
      setCircleMembers(memberList);
    } catch (e) {
      console.error('Failed to load destinations:', errorLine(e));
    }
  };

  /** "Your destination" / "Alice's destination" / fallback when the member
   *  isn't resolvable. */
  const creatorLabel = (dest: Destination): string => {
    if (sameId(dest.userId, props.currentUserId)) {
      return t('destinations.yourDestination');
    }
    const name = circleMembers().find(m => sameId(m.id, dest.userId))?.name;
    return name
      ? t('destinations.namedDestination', { name })
      : t('destinations.sharedByMember');
  };

  /**
   * While whoever set it has paused or turned off location sharing, the server
   * keeps their destination active but no position comes, so the row says why
   * it isn't moving ("Location sharing off", "Paused until …"). null for your
   * own and while they share.
   */
  const creatorSharing = (dest: Destination): string | null => {
    if (sameId(dest.userId, props.currentUserId)) return null;
    const sharing = circleMembers().find(m => sameId(m.id, dest.userId))?.sharing;
    return sharingRowText(t, sharing, new Date(), {
      locale: preferencesStore.locale(),
      hour12: preferencesStore.timeFormat() !== '24h',
    });
  };

  const handleAddressInput = (value: string) => {
    setDestAddress(value);
    setCoordsResolved(false);
    setDestLat('');
    setDestLng('');

    // Debounce geocoding search
    if (searchTimeout) clearTimeout(searchTimeout);
    if (value.trim().length < 3) {
      setSearchResults([]);
      setShowResults(false);
      return;
    }

    searchTimeout = setTimeout(async () => {
      setIsSearching(true);
      try {
        const results = await geocodingStore.search(value.trim(), 5);
        setSearchResults(results);
        setShowResults(results.length > 0);
      } catch (err) {
        console.error('Geocoding search failed:', errorLine(err));
        setSearchResults([]);
      } finally {
        setIsSearching(false);
      }
    }, 300);
  };

  const selectSearchResult = (result: GeocodingResult) => {
    setDestAddress(result.text || result.name || '');
    setDestLat(result.lat.toFixed(6));
    setDestLng(result.lng.toFixed(6));
    setCoordsResolved(true);
    setShowResults(false);
    setSearchResults([]);
    // Auto-fill destination name if empty
    if (!destName()) {
      setDestName(result.name || '');
    }
  };

  const validateCoordinates = (): boolean => {
    const dLat = parseFloat(destLat());
    const dLng = parseFloat(destLng());

    if (isNaN(dLat) || dLat < -90 || dLat > 90) {
      setError(t('destinations.invalidLatitude'));
      return false;
    }
    if (isNaN(dLng) || dLng < -180 || dLng > 180) {
      setError(t('destinations.invalidLongitude'));
      return false;
    }
    return true;
  };

  /** The store's refusal, in the person's language where the screen knows it. */
  const refusalText = (circleId: string): string => {
    const err = destinationsStore.error();
    if (err === CIRCLE_NOT_OPEN_HERE) return t('destinations.noCircleKey') || CIRCLE_NOT_OPEN_HERE;
    // Never the list's placeholder ("Locked circle"): it reads as a name.
    if (err === tooManyText(circleId)) return t('pending.tooMany', { circle: knownCircleName(circleId) ?? t('circles.thisCircle') });
    return err || t('destinations.failedToCreate');
  };

  const handleSubmit = async () => {
    // The circle chosen as Send was pressed: what it was sent to, re-read and
    // named afterwards, whatever the picker shows by then.
    const circleId = selectedCircle();
    if (!circleId) {
      setError(t('destinations.selectCircle'));
      return;
    }
    if (!validateCoordinates()) return;

    setLoading(true);
    setError(null);

    try {
      const destinationId = await destinationsStore.createDestination({
        circleId,
        userId: props.currentUserId,
        name: destName().trim() || undefined,
        location: {
          lat: parseFloat(destLat()),
          lng: parseFloat(destLng()),
        },
        notifyArrival: notifyArrival(),
      });

      if (destinationId) {
        // Reset form
        setDestAddress('');
        setDestLat('');
        setDestLng('');
        setDestName('');
        setNotifyArrival(true);
        setCoordsResolved(false);
        // Reload active destinations. One kept while this browser is behind
        // the circle shows at the top of that list, waiting.
        if (destinationId !== KEPT) await loadActiveDestinations(circleId);
        setActiveTab('active');
      } else {
        setError(refusalText(circleId));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : t('destinations.failedToCreate'));
    } finally {
      setLoading(false);
    }
  };

  const handleCancel = async (destinationId: string) => {
    const success = await destinationsStore.cancelDestination(destinationId);
    if (success) {
      setActiveDestinations(prev => prev.filter(d => d.id !== destinationId));
    }
  };

  const handleArrive = async (dest: Destination) => {
    const success = await destinationsStore.reportArrival(dest.id, dest.circleId, props.currentUserId);
    // Kept: the row stays, and says the arrival is waiting to go out.
    if (success === true) {
      setActiveDestinations(prev => prev.filter(d => d.id !== dest.id));
    } else if (!success) {
      setError(refusalText(dest.circleId));
    }
  };

  const useCurrentLocation = async () => {
    if (props.currentLat !== undefined && props.currentLng !== undefined) {
      setDestLat(props.currentLat.toFixed(6));
      setDestLng(props.currentLng.toFixed(6));
      setCoordsResolved(true);
      // Reverse geocode to fill address
      try {
        const result = await geocodingStore.reverseGeocode(props.currentLat, props.currentLng);
        if (result) {
          setDestAddress(result.text || result.name || `${props.currentLat.toFixed(6)}, ${props.currentLng.toFixed(6)}`);
        } else {
          setDestAddress(`${props.currentLat.toFixed(6)}, ${props.currentLng.toFixed(6)}`);
        }
      } catch {
        setDestAddress(`${props.currentLat.toFixed(6)}, ${props.currentLng.toFixed(6)}`);
      }
    }
  };

  return (
    <Show when={props.show}>
      <div class="modal-overlay" onClick={() => props.onClose()}>
        <Dialog class="modal destination-modal" labelledBy={titleId} onEscape={() => props.onClose()}>
          <div class="modal-header">
            <h2 id={titleId}>{t('destinations.createDestination')}</h2>
            <button class="modal-close" onClick={() => props.onClose()} aria-label={t('common.close')}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          {/* Tab Navigation */}
          <div class="modal-tabs">
            <button
              class={`tab-btn ${activeTab() === 'create' ? 'active' : ''}`}
              onClick={() => setActiveTab('create')}
            >
              {t('destinations.createDestination')}
            </button>
            <button
              class={`tab-btn ${activeTab() === 'active' ? 'active' : ''}`}
              onClick={() => setActiveTab('active')}
            >
              {t('destinations.activeDestinations')}
              <Show when={activeDestinations().length > 0}>
                <span class="badge">{activeDestinations().length}</span>
              </Show>
            </button>
          </div>

          <Show when={error()}>
            <Show when={destinationsStore.limitError()} fallback={<div class="error-message">{error()}</div>}>
              {(li) => (
                <LimitPrompt errorCode={li().errorCode} quota={li().quota} error={li().error} />
              )}
            </Show>
          </Show>

          <Show when={activeTab() === 'create'}>
            <div class="modal-body">
              <p class="modal-subtitle">{t('destinations.shareYourDestination')}</p>
              <p class="hint-text" style="margin-bottom: 16px;">{t('destinations.formHint')}</p>

              {/* Circle Selection */}
              <div class="form-group">
                <label>{t('destinations.circle')}</label>
                <select
                  class="form-select"
                  value={selectedCircle()}
                  onChange={(e) => setSelectedCircle(e.currentTarget.value)}
                >
                  <option value="">{t('destinations.selectCircle')}</option>
                  {/* A circle whose key this tab
                      hasn't fetched yet can still
                      be picked: submitting fetches
                      the key first, and an error
                      shows only if that fails. */}
                  <For each={props.circles}>
                    {(circle) => (
                      <option value={circle.id}>
                        {circle.name}
                      </option>
                    )}
                  </For>
                </select>
              </div>

              {/* Destination Name */}
              <div class="form-group">
                <label>{t('destinations.destinationName')}</label>
                <input
                  type="text"
                  class="form-input"
                  value={destName()}
                  onInput={(e) => setDestName(e.currentTarget.value)}
                  placeholder={t('destinations.destinationNamePlaceholder')}
                />
              </div>

              {/* Address / Location */}
              <Show when={props.prefillLocation}>
                <div class="location-display">
                  <Show when={props.prefillLocation?.address}>
                    <div class="location-address">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                        <circle cx="12" cy="10" r="3" />
                      </svg>
                      <span>{props.prefillLocation?.address}</span>
                    </div>
                  </Show>
                  <div class="location-coords-display">
                    <span class="coords-label">{t('common.labelColon', { label: t('search.coordinates') })}</span>
                    <span class="coords-value">{props.prefillLocation?.lat.toFixed(6)}, {props.prefillLocation?.lng.toFixed(6)}</span>
                  </div>
                </div>
              </Show>
              <Show when={!props.prefillLocation}>
                {/* Address search: primary input */}
                <div class="form-group" style="position: relative;">
                  <label>{t('destinations.address')}</label>
                  <input
                    type="text"
                    class="form-input"
                    value={destAddress()}
                    onInput={(e) => handleAddressInput(e.currentTarget.value)}
                    onFocus={() => { if (searchResults().length > 0) setShowResults(true); }}
                    onBlur={() => { setTimeout(() => setShowResults(false), 200); }}
                    placeholder={t('destinations.addressPlaceholder')}
                  />
                  {isSearching() && (
                    <div class="search-indicator">
                      {t('common.searching')}
                    </div>
                  )}
                  {/* Geocoding search results dropdown */}
                  <Show when={showResults() && searchResults().length > 0}>
                    <div class="geocoding-results-dropdown">
                      <For each={searchResults()}>
                        {(result) => (
                          <button
                            class="geocoding-result-item"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              selectSearchResult(result);
                            }}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink: 0; margin-top: 2px;">
                              <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                              <circle cx="12" cy="10" r="3" />
                            </svg>
                            <div class="geocoding-result-text">
                              <span class="geocoding-result-name">{result.name || result.text}</span>
                              <Show when={result.text && result.text !== result.name}>
                                <span class="geocoding-result-detail">{result.text}</span>
                              </Show>
                            </div>
                          </button>
                        )}
                      </For>
                    </div>
                  </Show>
                </div>

                {/* Resolved coordinates display */}
                <Show when={coordsResolved() && destLat() && destLng()}>
                  <div class="location-coords-display" style="margin-bottom: 12px;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink: 0;">
                      <circle cx="12" cy="12" r="10" />
                      <line x1="2" y1="12" x2="22" y2="12" />
                      <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
                    </svg>
                    <span class="coords-value">{destLat()}, {destLng()}</span>
                  </div>
                </Show>

                {/* Manual coordinate entry (collapsed by default) */}
                <Show when={!coordsResolved()}>
                  <div class="form-row">
                    <div class="form-group">
                      <label>{t('common.latitude')}</label>
                      <input
                        type="text"
                        class="form-input"
                        value={destLat()}
                        onInput={(e) => {
                          setDestLat(e.currentTarget.value);
                          setCoordsResolved(!!e.currentTarget.value && !!destLng());
                        }}
                        placeholder={t('destinations.latitudeRange')}
                      />
                    </div>
                    <div class="form-group">
                      <label>{t('common.longitude')}</label>
                      <input
                        type="text"
                        class="form-input"
                        value={destLng()}
                        onInput={(e) => {
                          setDestLng(e.currentTarget.value);
                          setCoordsResolved(!!e.currentTarget.value && !!destLat());
                        }}
                        placeholder={t('destinations.longitudeRange')}
                      />
                    </div>
                  </div>
                </Show>
                <Show when={props.currentLat !== undefined && props.currentLng !== undefined}>
                  <button class="btn btn-link btn-sm" onClick={useCurrentLocation}>
                    {t('destinations.useCurrentLocation')}
                  </button>
                </Show>
              </Show>

              {/* Notify on arrival */}
              <label class="toggle-row" onClick={() => setNotifyArrival(!notifyArrival())}>
                <span>{t('destinations.notifyOnArrival')}</span>
                <input
                  type="checkbox"
                  checked={notifyArrival()}
                  onChange={(e) => setNotifyArrival(e.currentTarget.checked)}
                />
              </label>
            </div>

            <div class="modal-footer">
              <button class="btn btn-secondary" onClick={() => props.onClose()}>
                {t('common.cancel')}
              </button>
              <button
                class="btn btn-primary"
                onClick={handleSubmit}
                disabled={loading() || !selectedCircle() || !destLat() || !destLng()}
              >
                {loading() ? t('destinations.creating') : t('destinations.createDestination')}
              </button>
            </div>
          </Show>

          <Show when={activeTab() === 'active'}>
            <div class="modal-body">
              <Show when={selectedCircle()}>
                <PendingChangesFor circleId={selectedCircle()} which={(c) => c.kind === 'destination'} />
              </Show>
              <Show
                when={activeDestinations().length > 0}
                fallback={
                  <div class="empty-state">
                    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                      <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                      <circle cx="12" cy="10" r="3" />
                    </svg>
                    <p>{t('destinations.noActiveDestinations')}</p>
                  </div>
                }
              >
                <div class="destinations-list">
                  <For each={activeDestinations()}>
                    {(dest) => (
                      <div class="destination-item">
                        <div class="destination-info">
                          <div class="destination-name">
                            {dest.name || t('destinations.unnamedDestination')}
                            <Show when={(hiddenDestinationIds(), isDestinationHidden(dest.id))}>
                              <span class="badge">{t('destinations.hidden')}</span>
                            </Show>
                          </div>
                          <Show when={dest.location}>
                            <div class="destination-coords">
                              {dest.location!.lat.toFixed(4)}, {dest.location!.lng.toFixed(4)}
                            </div>
                          </Show>
                          <div class="destination-owner" style="font-size: 12px; color: var(--text-secondary, #888); margin-top: 2px;">
                            {creatorLabel(dest)}
                          </div>
                          <Show when={creatorSharing(dest)}>
                            {(line) => <div class="destination-owner-sharing">{line()}</div>}
                          </Show>
                          <PendingChangesFor circleId={dest.circleId} which={(c) => c.kind === 'arrived' && c.inputs.destinationId === dest.id} />
                        </div>
                        <div class="destination-actions">
                          {/* Only the creator can report arrival / cancel (backend
                              enforces ownership), so those show only on own rows. */}
                          <Show when={sameId(dest.userId, props.currentUserId)}>
                            <button
                              class="btn btn-primary btn-sm"
                              onClick={() => handleArrive(dest)}
                            >
                              {t('destinations.iveArrived')}
                            </button>
                            <button
                              class="btn btn-danger btn-sm"
                              onClick={() => handleCancel(dest.id)}
                            >
                              {t('destinations.cancelDestination')}
                            </button>
                          </Show>
                          <Show when={!sameId(dest.userId, props.currentUserId)}>
                            <button
                              class="btn btn-secondary btn-sm"
                              onClick={() =>
                                setReporting({ kind: 'destination', circleId: dest.circleId, subjectId: dest.id, copyText: dest.name })
                              }
                            >
                              {t('reports.report')}
                            </button>
                          </Show>
                          {/* Hiding is available on any row,
                              including other members', which
                              you cannot cancel. A hidden
                              destination stays visible in this
                              list, so it can be shown again. */}
                          <button
                            class="btn btn-secondary btn-sm"
                            onClick={() =>
                              isDestinationHidden(dest.id)
                                ? unhideDestination(dest.id)
                                : hideDestination(dest.id, dest.circleId)
                            }
                          >
                            {isDestinationHidden(dest.id)
                              ? t('destinations.unhide')
                              : t('destinations.ignore')}
                          </button>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>
        </Dialog>
      </div>
      <Show when={reporting()}>
        {(subject) => <ReportModal subject={subject()} onClose={() => setReporting(null)} />}
      </Show>
    </Show>
  );
};

export default DestinationModal;
