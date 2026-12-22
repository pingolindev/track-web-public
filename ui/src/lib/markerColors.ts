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
 * The marker colours offered under Track Settings → Marker Color, in grid order,
 * and the name a screen reader says for each swatch. Hard-coded English, like
 * the marker icons' labels beside them in MapView.
 */
export const MARKER_COLORS = [
  '#6d4aff', '#7C4DFF', '#9C27B0', '#E91E63',
  '#F44336', '#FF5722', '#FF9800', '#FFC107',
  '#CDDC39', '#8BC34A', '#4CAF50', '#009688',
  '#00BCD4', '#03A9F4', '#2196F3', '#3F51B5',
  '#795548', '#607D8B', '#9E9E9E', '#263238',
  '#F48FB1', '#CE93D8', '#80CBC4', '#FFCC80',
];

const NAMES: Readonly<Record<string, string>> = {
  '#6d4aff': 'Pingolin purple', '#7c4dff': 'Violet', '#9c27b0': 'Purple', '#e91e63': 'Pink',
  '#f44336': 'Red', '#ff5722': 'Deep orange', '#ff9800': 'Orange', '#ffc107': 'Amber',
  '#cddc39': 'Lime', '#8bc34a': 'Light green', '#4caf50': 'Green', '#009688': 'Teal',
  '#00bcd4': 'Cyan', '#03a9f4': 'Light blue', '#2196f3': 'Blue', '#3f51b5': 'Indigo',
  '#795548': 'Brown', '#607d8b': 'Blue grey', '#9e9e9e': 'Grey', '#263238': 'Charcoal',
  '#f48fb1': 'Light pink', '#ce93d8': 'Lavender', '#80cbc4': 'Light teal', '#ffcc80': 'Peach',
};

/** The colour's name, or null for one that isn't in the list (set elsewhere, or by an older list). */
export const markerColorName = (color: string): string | null => NAMES[color.toLowerCase()] ?? null;
