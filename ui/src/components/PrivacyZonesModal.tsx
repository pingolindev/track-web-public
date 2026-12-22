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
 * Privacy zones: the list of the account's zones and an editor for one. While a
 * phone is in a zone, every circle sees the zone's center; the phones apply
 * that, and this dialog only changes the list they read (stores/privacyZones,
 * lib/privacyZones).
 *
 * Opened from Track settings, or from the map's menu on a point ("Make a privacy
 * zone here", as a long press on the phones' map). The editor keeps the center
 * under a fixed pin: the map moves, the pin stays. The browser's own position is
 * used only to move this map, never sent.
 */
import { Component, createEffect, createSignal, For, Match, on, onCleanup, onMount, Show, Switch } from 'solid-js';
import * as maplibregl from 'maplibre-gl';
import { useT } from '../lib/i18n';
import { hasSelfKey } from '../lib/crypto';
import {
  DEFAULT_RADIUS_M, MAX_NAME, MAX_RADIUS_M, MAX_ZONES, MIN_RADIUS_M, RADIUS_STEP_M,
  deleteZone, newZoneId, upsertZone, wrapLongitude, zoneCoordinate, zonePixelRadius, zoneRadius, zoneRing, zoneSizeText, zoneZoom,
  type PrivacyZone,
} from '../lib/privacyZones';
import { privacyZonesStore, type ZonesSaveOutcome } from '../stores/privacyZones';
import { ensureConfigLoaded, getMapStyleAsync } from '../stores/config';
import { themeStore } from '../stores/theme';
import Dialog from './Dialog';

interface PrivacyZonesModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Where a new zone starts from the list: the main map's center. */
  mapCenter?: () => { lat: number; lng: number } | null;
  /** Open on a new zone at this point (the map's menu). */
  startAt?: { lat: number; lng: number } | null;
}

/** The zone being edited: `id` null for a new one. */
interface Draft {
  id: string | null;
  name: string;
  lat: number;
  lng: number;
  radiusM: number;
}

/** The app's accent, as the place and member markers draw it. */
const ZONE_COLOR = '#6d4aff';
/** Where a new zone starts when nothing says where. */
const FALLBACK_CENTER = { lat: 37.7749, lng: -122.4194 };

const PrivacyZonesModal: Component<PrivacyZonesModalProps> = (props) => {
  const t = useT();
  const [editing, setEditing] = createSignal<Draft | null>(null);

  createEffect(on(() => props.isOpen, (open) => {
    if (!open) {
      setEditing(null);
      return;
    }
    void privacyZonesStore.load();
    const at = props.startAt;
    setEditing(at ? { id: null, name: '', lat: at.lat, lng: at.lng, radiusM: DEFAULT_RADIUS_M } : null);
  }));

  // The personal key can arrive after the dialog opened: read the list then.
  createEffect(on(hasSelfKey, (has, had) => {
    if (props.isOpen && has && !had && !privacyZonesStore.known()) void privacyZonesStore.load();
  }, { defer: true }));

  const zones = () => privacyZonesStore.zones();
  const full = () => (zones()?.length ?? 0) >= MAX_ZONES;

  const addZone = () => {
    const c = props.mapCenter?.() ?? FALLBACK_CENTER;
    setEditing({ id: null, name: '', lat: c.lat, lng: c.lng, radiusM: DEFAULT_RADIUS_M });
  };

  const close = () => props.onClose();

  return (
    <Show when={props.isOpen}>
      <div class="modal-overlay" onClick={close}>
        <Dialog class="modal privacy-zones-modal" labelledBy="privacy-zones-title" onEscape={() => (editing() ? setEditing(null) : close())}>
          <div class="modal-header">
            <h2 id="privacy-zones-title">
              {editing() ? (editing()!.id ? t('privacyZones.editTitle') : t('privacyZones.newTitle')) : t('privacyZones.title')}
            </h2>
            <button class="modal-close" onClick={close} aria-label={t('common.close')}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <Show
            when={editing()}
            keyed
            fallback={
              <>
                <div class="modal-body">
                  <p class="hint-text privacy-zones-summary">{t('privacyZones.summary')}</p>
                  {/* A list that was never read here is not "no zones" (stores/privacyZones). */}
                  <Switch>
                    <Match when={zones() === null && privacyZonesStore.loading()}>
                      <div class="loading-state">
                        <span class="spinner" />
                        <span>{t('common.loading')}</span>
                      </div>
                    </Match>
                    <Match when={zones() === null}>
                      <div class="error-message" role="alert">{t('privacyZones.notLoaded')}</div>
                      <button class="btn btn-secondary btn-sm" onClick={() => void privacyZonesStore.load()}>
                        {t('common.retry')}
                      </button>
                    </Match>
                    <Match when={zones()!.length === 0}>
                      <p class="hint-text privacy-zones-empty">{t('privacyZones.empty')}</p>
                    </Match>
                    <Match when={zones()!.length > 0}>
                      <ul class="privacy-zones-list">
                        <For each={zones()!}>
                          {(zone) => (
                            <li>
                              <button
                                type="button"
                                class="privacy-zones-item"
                                onClick={() => setEditing({ ...zone })}
                              >
                                <span class="privacy-zones-name">{zone.name || t('privacyZones.unnamed')}</span>
                                <span class="privacy-zones-size">{zoneSizeText(zone.radiusM)}</span>
                              </button>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Match>
                  </Switch>
                  <Show when={zones() !== null && full()}>
                    <p class="hint-text">{t('privacyZones.full')}</p>
                  </Show>
                </div>
                <div class="modal-footer">
                  <button class="btn btn-secondary" onClick={close}>{t('common.close')}</button>
                  <button class="btn btn-primary" disabled={zones() === null || full()} onClick={addZone}>
                    {t('privacyZones.add')}
                  </button>
                </div>
              </>
            }
          >
            {(draft) => <ZoneEditor draft={draft} onDone={() => setEditing(null)} />}
          </Show>
        </Dialog>
      </div>
    </Show>
  );
};

const ZoneEditor: Component<{ draft: Draft; onDone: () => void }> = (props) => {
  const t = useT();
  // A new zone's id is chosen once, so a save tried again (or retried after
  // another device's save) adds the same zone, never a second one.
  const id = props.draft.id ?? newZoneId();
  const [name, setName] = createSignal(props.draft.name);
  const [radius, setRadius] = createSignal(props.draft.radiusM);
  const [center, setCenter] = createSignal({ lat: props.draft.lat, lng: wrapLongitude(props.draft.lng) });
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = createSignal(false);
  const [locating, setLocating] = createSignal(false);
  const [noLocation, setNoLocation] = createSignal(false);
  const [mapFailed, setMapFailed] = createSignal(false);
  const canLocate = typeof navigator !== 'undefined' && 'geolocation' in navigator;

  let mapEl!: HTMLDivElement;
  let map: maplibregl.Map | undefined;
  let disposed = false;

  const ringData = () => {
    const c = center();
    return {
      type: 'FeatureCollection' as const,
      features: [{
        type: 'Feature' as const,
        properties: {},
        geometry: { type: 'Polygon' as const, coordinates: [zoneRing(c.lat, c.lng, radius())] },
      }],
    };
  };

  /** The map's shorter side, in pixels. */
  const viewPx = () => Math.min(mapEl?.clientWidth || 400, mapEl?.clientHeight || 260);

  /** After a size change: back to a zoom that shows the whole circle when it no longer fits, or has become tiny. */
  const keepZoneInView = () => {
    if (!map) return;
    const c = center();
    const px = zonePixelRadius(c.lat, radius(), map.getZoom());
    if (px > 0.45 * viewPx() || px < 0.08 * viewPx()) map.easeTo({ zoom: zoneZoom(c.lat, radius(), viewPx()), duration: 300 });
  };

  onMount(() => {
    const start = center();
    ensureConfigLoaded()
      .then(() => getMapStyleAsync(themeStore.isDark()))
      .then((style) => {
        if (disposed) return;
        map = new maplibregl.Map({
          container: mapEl,
          style: style as maplibregl.StyleSpecification,
          center: [start.lng, start.lat],
          zoom: zoneZoom(start.lat, radius(), viewPx()),
          attributionControl: false,
          locale: {
            'NavigationControl.ZoomIn': t('map.zoomIn'),
            'NavigationControl.ZoomOut': t('map.zoomOut'),
            'AttributionControl.ToggleAttribution': t('map.toggleCredits'),
          },
        });
        map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
        // The credits in the other corner from the zoom buttons, off the circle around the pin.
        map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');
        map.on('load', () => {
          if (!map) return;
          map.addSource('privacy-zone', { type: 'geojson', data: ringData() });
          map.addLayer({ id: 'privacy-zone-fill', type: 'fill', source: 'privacy-zone', paint: { 'fill-color': ZONE_COLOR, 'fill-opacity': 0.15 } });
          map.addLayer({ id: 'privacy-zone-line', type: 'line', source: 'privacy-zone', paint: { 'line-color': ZONE_COLOR, 'line-width': 2 } });
        });
        map.on('move', () => {
          if (!map) return;
          const c = map.getCenter().wrap();
          setCenter({ lat: c.lat, lng: c.lng });
        });
      })
      .catch(() => {
        if (!disposed) setMapFailed(true);
      });
  });

  onCleanup(() => {
    disposed = true;
    map?.remove();
    map = undefined;
  });

  // The zone's edge follows the pin and the size.
  createEffect(() => {
    const data = ringData();
    const source = map?.getSource('privacy-zone') as maplibregl.GeoJSONSource | undefined;
    source?.setData(data);
  });

  const useCurrentLocation = () => {
    setNoLocation(false);
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocating(false);
        if (disposed) return;
        const at = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        if (map) map.jumpTo({ center: [at.lng, at.lat] });
        else setCenter(at);
      },
      () => {
        setLocating(false);
        setNoLocation(true);
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
    );
  };

  const finish = (outcome: ZonesSaveOutcome) => {
    setBusy(false);
    if (outcome === 'saved') props.onDone();
    else if (outcome === 'not_loaded') setProblem(t('privacyZones.notLoaded'));
    else if (outcome === 'full') setProblem(t('privacyZones.full'));
    else setProblem(t('privacyZones.saveFailed'));
  };

  const save = async () => {
    if (busy()) return;
    setBusy(true);
    setProblem(null);
    const c = center();
    const zone: PrivacyZone = {
      id,
      name: name().trim(),
      lat: zoneCoordinate(c.lat),
      lng: zoneCoordinate(c.lng),
      radiusM: zoneRadius(radius()),
    };
    finish(await privacyZonesStore.save((list) => upsertZone(list, zone)));
  };

  const remove = async () => {
    if (busy() || props.draft.id === null) return;
    setBusy(true);
    setProblem(null);
    const doomed = props.draft.id;
    finish(await privacyZonesStore.save((list) => deleteZone(list, doomed)));
  };

  return (
    <>
      <div class="modal-body">
        <div class="privacy-zone-map">
          <div class="privacy-zone-map-canvas" ref={mapEl} />
          <svg class="privacy-zone-pin" aria-hidden="true" width="32" height="32" viewBox="0 0 24 24" fill="currentColor" stroke="#fff" stroke-width="1.5">
            <path d="M12 23s-8-7.2-8-13a8 8 0 0 1 16 0c0 5.8-8 13-8 13z" />
            <circle cx="12" cy="10" r="3" fill="#fff" stroke="none" />
          </svg>
          <Show when={mapFailed()}>
            <div class="privacy-zone-map-failed">{t('map.loadError')}</div>
          </Show>
        </div>

        <Show when={canLocate}>
          <button type="button" class="btn btn-secondary btn-sm privacy-zone-locate" disabled={locating()} onClick={useCurrentLocation}>
            {t('privacyZones.useCurrentLocation')}
          </button>
          <Show when={noLocation()}>
            <p class="hint-text" role="status">{t('privacyZones.locationUnavailable')}</p>
          </Show>
        </Show>

        <p class="hint-text privacy-zone-hint">{t('privacyZones.hint')}</p>

        <div class="form-group">
          <label for="privacy-zone-name">{t('privacyZones.nameLabel')}</label>
          <input
            id="privacy-zone-name"
            class="form-input"
            type="text"
            maxLength={MAX_NAME}
            autocomplete="off"
            value={name()}
            onInput={(e) => setName(e.currentTarget.value)}
          />
        </div>

        <div class="form-group">
          <div class="boundary-radius-header">
            <span class="boundary-radius-label">{t('privacyZones.size', { size: zoneSizeText(radius()) })}</span>
          </div>
          <input
            type="range"
            class="boundary-slider"
            aria-label={t('privacyZones.sizeLabel')}
            aria-valuetext={zoneSizeText(radius())}
            min={MIN_RADIUS_M}
            max={MAX_RADIUS_M}
            step={RADIUS_STEP_M}
            value={radius()}
            onInput={(e) => setRadius(zoneRadius(Number(e.currentTarget.value)))}
            onChange={keepZoneInView}
          />
          <div class="boundary-slider-labels">
            <span>{zoneSizeText(MIN_RADIUS_M)}</span>
            <span>{zoneSizeText(MAX_RADIUS_M)}</span>
          </div>
        </div>

        <Show when={problem()}>
          <div class="error-message" role="alert">{problem()}</div>
        </Show>
      </div>

      <div class="modal-footer privacy-zone-actions">
        <Show when={props.draft.id !== null}>
          <Show
            when={confirmingDelete()}
            fallback={
              <button class="btn btn-danger privacy-zone-delete" disabled={busy()} onClick={() => setConfirmingDelete(true)}>
                {t('privacyZones.delete')}
              </button>
            }
          >
            <div class="privacy-zone-delete-confirm">
              <span>{t('privacyZones.deleteConfirm')}</span>
              <button class="btn btn-secondary btn-sm" disabled={busy()} onClick={() => setConfirmingDelete(false)}>
                {t('common.cancel')}
              </button>
              <button class="btn btn-danger btn-sm" disabled={busy()} onClick={() => void remove()}>
                {busy() ? t('common.deleting') : t('privacyZones.deleteAction')}
              </button>
            </div>
          </Show>
        </Show>
        <Show when={!confirmingDelete()}>
          <button class="btn btn-secondary" disabled={busy()} onClick={props.onDone}>{t('common.cancel')}</button>
          <button class="btn btn-primary" disabled={busy()} onClick={() => void save()}>
            {busy() ? t('common.saving') : t('common.save')}
          </button>
        </Show>
      </div>
    </>
  );
};

export default PrivacyZonesModal;
