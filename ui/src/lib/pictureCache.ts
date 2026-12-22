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
 * The decrypted pictures of other people, in memory only: object URLs by key
 * (stores/avatars: the person and the picture), the least recently listed
 * going first when there are too many. Every URL that leaves is revoked, so
 * its bytes go with it.
 */
export class PictureCache {
  /** Least recently used first. */
  private readonly held = new Map<string, string>();

  constructor(
    private readonly max: number,
    private readonly revoke: (url: string) => void,
  ) {}

  get size(): number {
    return this.held.size;
  }

  has(id: string): boolean {
    return this.held.has(id);
  }

  get(id: string): string | null {
    return this.held.get(id) ?? null;
  }

  /** Used now: the last to go. */
  touch(id: string): void {
    const url = this.held.get(id);
    if (url === undefined) return;
    this.held.delete(id);
    this.held.set(id, url);
  }

  put(id: string, url: string): void {
    this.drop(id);
    this.held.set(id, url);
    for (const oldest of this.held.keys()) {
      if (this.held.size <= this.max) break;
      this.drop(oldest);
    }
  }

  drop(id: string): boolean {
    const url = this.held.get(id);
    if (url === undefined) return false;
    this.held.delete(id);
    this.revoke(url);
    return true;
  }

  clear(): void {
    for (const id of Array.from(this.held.keys())) this.drop(id);
  }
}
