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
 * Coordinate Export Modal Component
 *
 * Displays location coordinates for the selected time range in JSON format.
 * Supports filtering by member and exporting to a .json file.
 */

import { createUniqueId, Component, createSignal, createMemo, Show, For } from 'solid-js';
import { useT } from '../lib/i18n';
import Dialog from './Dialog';

interface LocationPoint {
  lat: number;
  lng: number;
  timestamp: Date;
}

interface MemberData {
  id: string;
  name: string;
  circleName?: string;
  lat?: number;
  lng?: number;
  locationHistory?: LocationPoint[];
}

interface CoordinateExportModalProps {
  members: MemberData[];
  personalLocationHistory: LocationPoint[];
  currentUserName: string;
  startTime: Date | null;
  endTime: Date | null;
  currentUserId: string | null;
  onClose: () => void;
}

interface ExportEntry {
  member: string;
  lat: number;
  lng: number;
  timestamp: string;
}

const CoordinateExportModal: Component<CoordinateExportModalProps> = (props) => {
  const t = useT();
  const titleId = createUniqueId();

  const FILTER_ALL = '__all__';
  const FILTER_YOU = '__you__';
  const [selectedFilter, setSelectedFilter] = createSignal(FILTER_ALL);

  // Filter location points by the time range
  const filterByTimeRange = (points: LocationPoint[]): LocationPoint[] => {
    const start = props.startTime;
    const end = props.endTime;
    const now = new Date();

    return points.filter(point => {
      const pointTime = point.timestamp.getTime();
      const startCheck = start ? pointTime >= start.getTime() : true;
      const endCheck = end ? pointTime <= end.getTime() : pointTime <= now.getTime();
      return startCheck && endCheck;
    });
  };

  // Build the coordinate data based on filter selection
  const coordinateData = createMemo((): ExportEntry[] => {
    const filter = selectedFilter();
    const entries: ExportEntry[] = [];

    // Include personal location history for "All" or "You" filters
    if (filter === FILTER_ALL || filter === FILTER_YOU) {
      const filtered = filterByTimeRange(props.personalLocationHistory);
      for (const point of filtered) {
        entries.push({
          member: props.currentUserName || 'You',
          lat: point.lat,
          lng: point.lng,
          timestamp: point.timestamp.toISOString(),
        });
      }
    }

    // Include circle members' history. In FILTER_ALL we skip the current user
    // here because their points were already pushed from
    // personalLocationHistory above; the mobile client sends every fix to
    // both SELF_CIRCLE and the shared circle (two rows per event in
    // ClickHouse), so iterating `props.members` unfiltered would double-count
    // the user.
    const membersToProcess = filter === FILTER_ALL
      ? props.members.filter(m => m.id !== props.currentUserId)
      : filter === FILTER_YOU
        ? []
        : props.members.filter(m => m.id === filter);

    for (const member of membersToProcess) {
      if (member.locationHistory && member.locationHistory.length > 0) {
        const filtered = filterByTimeRange(member.locationHistory);
        for (const point of filtered) {
          entries.push({
            member: member.circleName ? `${member.circleName} - ${member.name}` : member.name,
            lat: point.lat,
            lng: point.lng,
            timestamp: point.timestamp.toISOString(),
          });
        }
      }
    }

    // Sort by timestamp
    entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    return entries;
  });

  const jsonString = createMemo(() => JSON.stringify(coordinateData(), null, 2));

  const totalPoints = createMemo(() => coordinateData().length);

  const handleExport = () => {
    const blob = new Blob([jsonString()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `coordinates-${new Date().toISOString().split('T')[0]}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div class="modal-overlay" onClick={() => props.onClose()}>
      <Dialog class="modal coord-export-modal" labelledBy={titleId} onEscape={() => props.onClose()}>
        <div class="coord-export-header">
          <h3 id={titleId}>{t('coordExport.title')}</h3>
          <button class="modal-close-btn" onClick={() => props.onClose()}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        {/* Member filter */}
        <div class="coord-export-filter">
          <label>{t('coordExport.selectMember')}</label>
          <select
            class="form-select"
            value={selectedFilter()}
            onChange={(e) => setSelectedFilter(e.currentTarget.value)}
          >
            <option value={FILTER_ALL}>{t('coordExport.allMembers')}</option>
            <option value={FILTER_YOU}>{t('coordExport.you')}</option>
            <For each={props.members.filter(m => m.id !== props.currentUserId)}>
              {(member) => (
                <option value={member.id}>
                  {member.circleName ? `${member.circleName} - ${member.name}` : member.name}
                </option>
              )}
            </For>
          </select>
          <span class="coord-export-count">
            {totalPoints()} {t('coordExport.points')}
          </span>
        </div>

        {/* JSON display */}
        <div class="coord-export-json">
          <Show
            when={totalPoints() > 0}
            fallback={
              <div class="coord-export-empty">
                {t('coordExport.noData')}
              </div>
            }
          >
            <pre>{jsonString()}</pre>
          </Show>
        </div>

        {/* Actions */}
        <div class="modal-actions">
          <button class="btn secondary" onClick={() => props.onClose()}>
            {t('common.cancel')}
          </button>
          <button
            class="btn primary"
            onClick={handleExport}
            disabled={totalPoints() === 0}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
            {t('coordExport.exportJson')}
          </button>
        </div>
      </Dialog>
    </div>
  );
};

export default CoordinateExportModal;
