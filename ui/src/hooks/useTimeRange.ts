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
 * useTimeRange hook: manages time range selection for location history
 *
 * Handles preset time ranges, custom date/time inputs, and format preferences.
 */

import { createSignal, createEffect, Accessor } from 'solid-js';
import { preferencesStore } from '../stores/preferences';

// Time range presets
export type TimePreset = 'live' | 'last-hour' | 'last-24h' | 'today' | 'yesterday' | 'last-week' | 'custom';

/**
 * Get start/end times for a preset
 */
export const getPresetTimes = (preset: TimePreset): { start: Date | null; end: Date | null } => {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  switch (preset) {
    case 'live':
      return { start: null, end: null }; // null means "now"
    case 'last-hour':
      return { start: new Date(now.getTime() - 60 * 60 * 1000), end: null };
    case 'last-24h':
      return { start: new Date(now.getTime() - 24 * 60 * 60 * 1000), end: null };
    case 'today':
      return { start: today, end: null };
    case 'yesterday': {
      const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
      return { start: yesterday, end: today };
    }
    case 'last-week':
      return { start: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000), end: null };
    case 'custom':
    default:
      return { start: null, end: null };
  }
};

/**
 * Format date for input display using user's preferred format
 */
export const formatDateInput = (date: Date | null): string => {
  if (!date) return '';
  const day = date.getDate().toString().padStart(2, '0');
  const month = (date.getMonth() + 1).toString().padStart(2, '0');
  const year = date.getFullYear();

  switch (preferencesStore.dateFormat()) {
    case 'dmy': return `${day}/${month}/${year}`;
    case 'ymd': return `${year}-${month}-${day}`;
    default: return `${month}/${day}/${year}`; // mdy
  }
};

/**
 * Format time for input display using user's preferred format
 */
export const formatTimeInput = (date: Date | null): string => {
  if (!date) return '';
  const hours = date.getHours();
  const minutes = date.getMinutes().toString().padStart(2, '0');

  if (preferencesStore.timeFormat() === '24h') {
    return `${hours.toString().padStart(2, '0')}:${minutes}`;
  }
  const h12 = hours % 12 || 12;
  const ampm = hours < 12 ? 'AM' : 'PM';
  return `${h12}:${minutes} ${ampm}`;
};

/**
 * Parse date string in user's preferred format
 */
export const parseDateInput = (value: string): Date | null => {
  if (!value.trim()) return null;

  const format = preferencesStore.dateFormat();
  let day: number, month: number, year: number;

  try {
    if (format === 'ymd') {
      const parts = value.split('-');
      if (parts.length !== 3) return null;
      year = parseInt(parts[0], 10);
      month = parseInt(parts[1], 10) - 1;
      day = parseInt(parts[2], 10);
    } else {
      const parts = value.split('/');
      if (parts.length !== 3) return null;
      if (format === 'dmy') {
        day = parseInt(parts[0], 10);
        month = parseInt(parts[1], 10) - 1;
        year = parseInt(parts[2], 10);
      } else { // mdy
        month = parseInt(parts[0], 10) - 1;
        day = parseInt(parts[1], 10);
        year = parseInt(parts[2], 10);
      }
    }

    if (isNaN(day) || isNaN(month) || isNaN(year)) return null;
    const date = new Date(year, month, day);
    if (isNaN(date.getTime())) return null;
    return date;
  } catch {
    return null;
  }
};

/**
 * Parse time string in user's preferred format
 */
export const parseTimeInput = (value: string, baseDate: Date): Date | null => {
  if (!value.trim()) return null;

  try {
    let hours: number, minutes: number;

    if (preferencesStore.timeFormat() === '24h') {
      const parts = value.split(':');
      if (parts.length !== 2) return null;
      hours = parseInt(parts[0], 10);
      minutes = parseInt(parts[1], 10);
    } else {
      // Parse 12h format like "2:30 PM" or "2:30PM"
      const match = value.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
      if (!match) return null;
      hours = parseInt(match[1], 10);
      minutes = parseInt(match[2], 10);
      const ampm = match[3]?.toUpperCase();
      if (ampm === 'PM' && hours !== 12) hours += 12;
      if (ampm === 'AM' && hours === 12) hours = 0;
    }

    if (isNaN(hours) || isNaN(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
      return null;
    }

    const result = new Date(baseDate);
    result.setHours(hours, minutes, 0, 0);
    return result;
  } catch {
    return null;
  }
};

export interface TimeRangeState {
  // Current preset
  timePreset: Accessor<TimePreset>;
  setTimePreset: (preset: TimePreset) => void;

  // Actual time values
  startTime: Accessor<Date | null>;
  endTime: Accessor<Date | null>;

  // Input field values (formatted strings)
  startDateInput: Accessor<string>;
  startTimeInput: Accessor<string>;
  endDateInput: Accessor<string>;
  endTimeInput: Accessor<string>;

  // UI state
  showTimeDetails: Accessor<boolean>;
  setShowTimeDetails: (show: boolean) => void;

  // Computed values
  isLive: Accessor<boolean>;
  datePlaceholder: Accessor<string>;

  // Actions
  handleDateInputChange: (type: 'start' | 'end', value: string) => void;
  handleTimeInputChange: (type: 'start' | 'end', value: string) => void;
  handleNativeDateChange: (type: 'start' | 'end', value: string) => void;
  handleNativeTimeChange: (type: 'start' | 'end', value: string) => void;
  setStartTimeFromPicker: (date: Date | null) => void;
  setEndTimeFromPicker: (date: Date | null) => void;
  clearStartTime: () => void;
  clearEndTime: () => void;

  // Utilities
  toNativeDateFormat: (date: Date) => string;
  getMidnightTimeStr: () => string;
}

/**
 * Create time range state and handlers
 */
export function useTimeRange(): TimeRangeState {
  // Time range state
  const [timePreset, setTimePreset] = createSignal<TimePreset>('live');
  const [startTime, setStartTime] = createSignal<Date | null>(null);
  const [endTime, setEndTime] = createSignal<Date | null>(null);
  const [showTimeDetails, setShowTimeDetails] = createSignal(false);

  // Custom date/time input state (separate strings for date and time)
  const [startDateInput, setStartDateInput] = createSignal('');
  const [startTimeInput, setStartTimeInput] = createSignal('');
  const [endDateInput, setEndDateInput] = createSignal('');
  const [endTimeInput, setEndTimeInput] = createSignal('');

  // Get midnight time string in user's format
  const getMidnightTimeStr = (): string => {
    return preferencesStore.timeFormat() === '24h' ? '00:00' : '12:00 AM';
  };

  // Reactive placeholders based on user's format preferences
  const datePlaceholder = () => {
    switch (preferencesStore.dateFormat()) {
      case 'dmy': return 'DD/MM/YYYY';
      case 'ymd': return 'YYYY-MM-DD';
      default: return 'MM/DD/YYYY';
    }
  };

  // Computed isLive
  const isLive = () => startTime() === null && endTime() === null;

  // Sync input fields when startTime/endTime changes from presets
  createEffect(() => {
    const start = startTime();
    if (start) {
      setStartDateInput(formatDateInput(start));
      setStartTimeInput(formatTimeInput(start));
    } else {
      setStartDateInput('');
      setStartTimeInput('');
    }
  });

  createEffect(() => {
    const end = endTime();
    if (end) {
      setEndDateInput(formatDateInput(end));
      setEndTimeInput(formatTimeInput(end));
    } else {
      setEndDateInput('');
      setEndTimeInput('');
    }
  });

  // Update times when preset changes
  createEffect(() => {
    const preset = timePreset();
    if (preset !== 'custom') {
      const { start, end } = getPresetTimes(preset);
      setStartTime(start);
      setEndTime(end);
    }
  });

  // Handle date input change: auto-fill time with midnight if empty
  const handleDateInputChange = (type: 'start' | 'end', value: string) => {
    setTimePreset('custom');
    if (type === 'start') {
      setStartDateInput(value);
      // Auto-fill time with midnight if date is entered and time is empty
      if (value && !startTimeInput()) {
        setStartTimeInput(getMidnightTimeStr());
      }
      // Parse and update the combined datetime
      const parsedDate = parseDateInput(value);
      if (parsedDate) {
        const timeStr = startTimeInput() || getMidnightTimeStr();
        const combined = parseTimeInput(timeStr, parsedDate);
        setStartTime(combined || parsedDate);
      } else if (!value) {
        setStartTime(null);
        setStartTimeInput('');
      }
    } else {
      setEndDateInput(value);
      // Auto-fill time with midnight if date is entered and time is empty
      if (value && !endTimeInput()) {
        setEndTimeInput(getMidnightTimeStr());
      }
      // Parse and update the combined datetime
      const parsedDate = parseDateInput(value);
      if (parsedDate) {
        const timeStr = endTimeInput() || getMidnightTimeStr();
        const combined = parseTimeInput(timeStr, parsedDate);
        setEndTime(combined || parsedDate);
      } else if (!value) {
        setEndTime(null);
        setEndTimeInput('');
      }
    }
  };

  // Handle time input change
  const handleTimeInputChange = (type: 'start' | 'end', value: string) => {
    setTimePreset('custom');
    if (type === 'start') {
      setStartTimeInput(value);
      const dateStr = startDateInput();
      if (dateStr) {
        const parsedDate = parseDateInput(dateStr);
        if (parsedDate) {
          const combined = parseTimeInput(value, parsedDate);
          if (combined) {
            setStartTime(combined);
          }
        }
      }
    } else {
      setEndTimeInput(value);
      const dateStr = endDateInput();
      if (dateStr) {
        const parsedDate = parseDateInput(dateStr);
        if (parsedDate) {
          const combined = parseTimeInput(value, parsedDate);
          if (combined) {
            setEndTime(combined);
          }
        }
      }
    }
  };

  // Clear start time
  const clearStartTime = () => {
    setStartTime(null);
    setStartDateInput('');
    setStartTimeInput('');
    setTimePreset('custom');
  };

  // Clear end time
  const clearEndTime = () => {
    setEndTime(null);
    setEndDateInput('');
    setEndTimeInput('');
    setTimePreset('custom');
  };

  // Set start time from date picker (e.g., TimeInput component)
  const setStartTimeFromPicker = (date: Date | null) => {
    setTimePreset('custom');
    setStartTime(date);
    if (date) {
      setStartTimeInput(formatTimeInput(date));
      if (!startDateInput()) {
        setStartDateInput(formatDateInput(date));
      }
    }
  };

  // Set end time from date picker (e.g., TimeInput component)
  const setEndTimeFromPicker = (date: Date | null) => {
    setTimePreset('custom');
    setEndTime(date);
    if (date) {
      setEndTimeInput(formatTimeInput(date));
      if (!endDateInput()) {
        setEndDateInput(formatDateInput(date));
      }
    }
  };

  // Convert Date to native date input format (YYYY-MM-DD)
  const toNativeDateFormat = (date: Date): string => {
    const year = date.getFullYear();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  // Handle native date picker change
  const handleNativeDateChange = (type: 'start' | 'end', value: string) => {
    if (!value) return;
    setTimePreset('custom');

    // Parse native format (YYYY-MM-DD)
    const [year, month, day] = value.split('-').map(Number);
    const newDate = new Date(year, month - 1, day);

    // Update the formatted text input
    const formattedDate = formatDateInput(newDate);

    if (type === 'start') {
      setStartDateInput(formattedDate);
      // Preserve existing time or default to midnight
      const existingTime = startTime();
      if (existingTime) {
        newDate.setHours(existingTime.getHours(), existingTime.getMinutes());
      }
      setStartTime(newDate);
      if (!startTimeInput()) {
        setStartTimeInput(getMidnightTimeStr());
      }
    } else {
      setEndDateInput(formattedDate);
      // Preserve existing time or default to midnight
      const existingTime = endTime();
      if (existingTime) {
        newDate.setHours(existingTime.getHours(), existingTime.getMinutes());
      }
      setEndTime(newDate);
      if (!endTimeInput()) {
        setEndTimeInput(getMidnightTimeStr());
      }
    }
  };

  // Handle native time picker change
  const handleNativeTimeChange = (type: 'start' | 'end', value: string) => {
    if (!value) return;
    setTimePreset('custom');

    const [hours, minutes] = value.split(':').map(Number);

    if (type === 'start') {
      const current = startTime() || new Date();
      current.setHours(hours, minutes, 0, 0);
      setStartTime(new Date(current));
      setStartTimeInput(formatTimeInput(current));
      // If no date set, set today
      if (!startDateInput()) {
        setStartDateInput(formatDateInput(current));
      }
    } else {
      const current = endTime() || new Date();
      current.setHours(hours, minutes, 0, 0);
      setEndTime(new Date(current));
      setEndTimeInput(formatTimeInput(current));
      // If no date set, set today
      if (!endDateInput()) {
        setEndDateInput(formatDateInput(current));
      }
    }
  };

  return {
    // State
    timePreset,
    setTimePreset,
    startTime,
    endTime,
    startDateInput,
    startTimeInput,
    endDateInput,
    endTimeInput,
    showTimeDetails,
    setShowTimeDetails,

    // Computed
    isLive,
    datePlaceholder,

    // Actions
    handleDateInputChange,
    handleTimeInputChange,
    handleNativeDateChange,
    handleNativeTimeChange,
    setStartTimeFromPicker,
    setEndTimeFromPicker,
    clearStartTime,
    clearEndTime,

    // Utilities
    toNativeDateFormat,
    getMidnightTimeStr,
  };
}
