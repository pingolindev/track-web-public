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

import { Component, createSignal, createEffect } from 'solid-js';
import { preferencesStore } from '../stores/preferences';

interface TimeInputProps {
  value: Date | null;
  onChange: (date: Date | null) => void;
  placeholder?: string;
}

type Segment = 'hour' | 'minute' | 'ampm';

const TimeInput: Component<TimeInputProps> = (props) => {
  const is24h = () => preferencesStore.timeFormat() === '24h';

  const [selectedSegment, setSelectedSegment] = createSignal<Segment | null>(null);
  const [hourBuffer, setHourBuffer] = createSignal('');
  const [minuteBuffer, setMinuteBuffer] = createSignal('');

  let containerRef: HTMLDivElement | undefined;

  // Extract time components from value
  const hours = () => props.value?.getHours() ?? null;
  const minutes = () => props.value?.getMinutes() ?? null;

  const displayHour = () => {
    const h = hours();
    if (h === null) return '--';
    if (is24h()) {
      return h.toString().padStart(2, '0');
    }
    const h12 = h % 12 || 12;
    return h12.toString().padStart(2, '0');
  };

  const displayMinute = () => {
    const m = minutes();
    if (m === null) return '--';
    return m.toString().padStart(2, '0');
  };

  const displayAmPm = () => {
    const h = hours();
    if (h === null) return 'AM';
    return h < 12 ? 'AM' : 'PM';
  };

  const updateTime = (newHour: number, newMinute: number) => {
    const base = props.value ? new Date(props.value) : new Date();
    base.setHours(newHour, newMinute, 0, 0);
    props.onChange(new Date(base));
  };

  const handleSegmentClick = (segment: Segment) => {
    setSelectedSegment(segment);
    setHourBuffer('');
    setMinuteBuffer('');
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    const segment = selectedSegment();
    if (!segment) return;

    const currentHour = hours() ?? 0;
    const currentMinute = minutes() ?? 0;

    // Handle Tab to move between segments
    if (e.key === 'Tab') {
      e.preventDefault();
      if (e.shiftKey) {
        // Move backwards
        if (segment === 'ampm') setSelectedSegment('minute');
        else if (segment === 'minute') setSelectedSegment('hour');
        else if (segment === 'hour' && !is24h()) setSelectedSegment('ampm');
      } else {
        // Move forwards
        if (segment === 'hour') setSelectedSegment('minute');
        else if (segment === 'minute' && !is24h()) setSelectedSegment('ampm');
        else if (segment === 'minute' && is24h()) setSelectedSegment('hour');
        else if (segment === 'ampm') setSelectedSegment('hour');
      }
      setHourBuffer('');
      setMinuteBuffer('');
      return;
    }

    // Handle arrow keys
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const delta = e.key === 'ArrowUp' ? 1 : -1;

      if (segment === 'hour') {
        const maxHour = is24h() ? 23 : 23;
        let newHour = currentHour + delta;
        if (newHour < 0) newHour = maxHour;
        if (newHour > maxHour) newHour = 0;
        updateTime(newHour, currentMinute);
      } else if (segment === 'minute') {
        let newMinute = currentMinute + delta;
        if (newMinute < 0) newMinute = 59;
        if (newMinute > 59) newMinute = 0;
        updateTime(currentHour, newMinute);
      } else if (segment === 'ampm') {
        // Toggle AM/PM (add/subtract 12 hours)
        const newHour = currentHour < 12 ? currentHour + 12 : currentHour - 12;
        updateTime(newHour, currentMinute);
      }
      return;
    }

    // Handle AM/PM segment
    if (segment === 'ampm') {
      if (e.key.toLowerCase() === 'a') {
        e.preventDefault();
        if (currentHour >= 12) {
          updateTime(currentHour - 12, currentMinute);
        }
      } else if (e.key.toLowerCase() === 'p') {
        e.preventDefault();
        if (currentHour < 12) {
          updateTime(currentHour + 12, currentMinute);
        }
      }
      return;
    }

    // Handle numeric input for hour/minute
    if (/^[0-9]$/.test(e.key)) {
      e.preventDefault();

      if (segment === 'hour') {
        const newBuffer = hourBuffer() + e.key;
        setHourBuffer(newBuffer);

        let newHour = parseInt(newBuffer, 10);
        const _maxHour = is24h() ? 23 : 12; // Reserved for future validation
        const _minHour = is24h() ? 0 : 1; // Reserved for future validation

        if (newBuffer.length >= 2 || newHour > (is24h() ? 2 : 1)) {
          // Commit the value
          if (!is24h()) {
            // Convert 12h to 24h
            const isPM = currentHour >= 12;
            if (newHour === 12) {
              newHour = isPM ? 12 : 0;
            } else {
              newHour = isPM ? newHour + 12 : newHour;
            }
          }
          newHour = Math.max(0, Math.min(is24h() ? 23 : 23, newHour));
          updateTime(newHour, currentMinute);
          setHourBuffer('');
          setSelectedSegment('minute');
        }
      } else if (segment === 'minute') {
        const newBuffer = minuteBuffer() + e.key;
        setMinuteBuffer(newBuffer);

        let newMinute = parseInt(newBuffer, 10);

        if (newBuffer.length >= 2 || newMinute > 5) {
          // Commit the value
          newMinute = Math.max(0, Math.min(59, newMinute));
          updateTime(currentHour, newMinute);
          setMinuteBuffer('');
          if (!is24h()) {
            setSelectedSegment('ampm');
          } else {
            setSelectedSegment(null);
          }
        }
      }
      return;
    }

    // Handle backspace
    if (e.key === 'Backspace') {
      e.preventDefault();
      if (segment === 'hour' && hourBuffer()) {
        setHourBuffer(hourBuffer().slice(0, -1));
      } else if (segment === 'minute' && minuteBuffer()) {
        setMinuteBuffer(minuteBuffer().slice(0, -1));
      }
      return;
    }
  };

  // Handle click outside to deselect
  const handleClickOutside = (e: MouseEvent) => {
    if (containerRef && !containerRef.contains(e.target as Node)) {
      setSelectedSegment(null);
      setHourBuffer('');
      setMinuteBuffer('');
    }
  };

  createEffect(() => {
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  });

  return (
    <div
      ref={containerRef}
      class="segmented-time-input"
      onKeyDown={handleKeyDown}
      tabIndex={-1}
    >
      <span
        class={`time-segment ${selectedSegment() === 'hour' ? 'selected' : ''}`}
        onClick={() => handleSegmentClick('hour')}
      >
        {hourBuffer() || displayHour()}
      </span>
      <span class="time-separator">:</span>
      <span
        class={`time-segment ${selectedSegment() === 'minute' ? 'selected' : ''}`}
        onClick={() => handleSegmentClick('minute')}
      >
        {minuteBuffer() || displayMinute()}
      </span>
      {!is24h() && (
        <>
          <span class="time-separator"> </span>
          <span
            class={`time-segment ampm ${selectedSegment() === 'ampm' ? 'selected' : ''}`}
            onClick={() => handleSegmentClick('ampm')}
          >
            {displayAmPm()}
          </span>
        </>
      )}
    </div>
  );
};

export default TimeInput;
