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
 * useMapLayers hook: manages map feature visibility
 *
 * Handles toggling visibility of app features on the map:
 * circle members, location history trails, places, destinations, your location.
 */

import { createSignal, Accessor } from 'solid-js';

// Feature categories that can be toggled on/off on the map
export const FEATURE_CATEGORIES = [
  { id: 'members', nameKey: 'map.featureMembers' },
  { id: 'destinations', nameKey: 'map.featureDestinations' },
  { id: 'places', nameKey: 'map.featurePlaces' },
  { id: 'sharedPlaces', nameKey: 'map.featureSharedPlaces' },
  { id: 'boundaries', nameKey: 'map.featureBoundaries' },
] as const;

export type FeatureCategoryId = (typeof FEATURE_CATEGORIES)[number]['id'];

export interface FeatureVisibility {
  members: boolean;
  places: boolean;
  /** Places another circle member shared with this user (wrap_via_circle
   *  is set on the server response). Toggled independently from
   *  user-owned places so a user can declutter the map by hiding
   *  received shares. */
  sharedPlaces: boolean;
  destinations: boolean;
  boundaries: boolean;
}

const DEFAULT_VISIBILITY: FeatureVisibility = {
  members: true,
  places: true,
  sharedPlaces: true,
  destinations: true,
  boundaries: true,
};

export interface MapLayersState {
  // UI state
  showLayerFilter: Accessor<boolean>;
  setShowLayerFilter: (show: boolean) => void;

  // Feature visibility state
  featureVisibility: Accessor<FeatureVisibility>;

  // Feature categories
  featureCategories: typeof FEATURE_CATEGORIES;

  // Actions
  toggleFeatureCategory: (categoryId: string) => void;
  setFeatureVisibility: (visibility: FeatureVisibility) => void;
  isFeatureVisible: (categoryId: FeatureCategoryId) => boolean;
}

/**
 * Create map layers state and handlers
 */
export function useMapLayers(): MapLayersState {
  // UI state
  const [showLayerFilter, setShowLayerFilter] = createSignal(false);

  // Feature visibility state
  const [featureVisibility, setFeatureVisibility] = createSignal<FeatureVisibility>(DEFAULT_VISIBILITY);

  // Toggle a feature category
  const toggleFeatureCategory = (categoryId: string) => {
    setFeatureVisibility(prev => {
      const newValue = !prev[categoryId as keyof FeatureVisibility];
      const updated = { ...prev, [categoryId]: newValue };
      // Unchecking places also unchecks boundaries (boundaries depend on places)
      if (categoryId === 'places' && !newValue) {
        updated.boundaries = false;
      }
      return updated;
    });
  };

  // Check if a feature is visible
  const isFeatureVisible = (categoryId: FeatureCategoryId): boolean => {
    return featureVisibility()[categoryId] ?? true;
  };

  return {
    // UI state
    showLayerFilter,
    setShowLayerFilter,

    // Feature visibility state
    featureVisibility,

    // Feature categories
    featureCategories: FEATURE_CATEGORIES,

    // Actions
    toggleFeatureCategory,
    setFeatureVisibility,
    isFeatureVisible,
  };
}
