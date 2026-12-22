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
 * What holds this browser's durable artifacts open: the geocoder's database and its workers (stores/geocoding). A
 * sign-out, or a session that ends here, lets go of them first (authStore.clearDurableArtifacts), so the deletes that
 * follow are not left waiting behind an open connection, and nothing of the account stays in memory or is written back
 * after them. Kept free of imports, so the auth store and the geocoder need not know each other.
 */
const holders = new Set<() => void>();

/** `release` lets go of what it holds; called before the durable artifacts are deleted. Returns how to stop. */
export function holdDurableArtifacts(release: () => void): () => void {
  holders.add(release);
  return () => {
    holders.delete(release);
  };
}

/** Every holder lets go, each on its own: one that fails does not keep the others holding on. */
export function releaseDurableArtifacts(): void {
  for (const release of [...holders]) {
    try {
      release();
    } catch {
      // Best-effort: the deletes still run.
    }
  }
}
