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

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { createHash } from 'crypto';
import { resolve } from 'path';
import { roleChangesDueFor, rolesToSettle, settledAtTake, type RoleMember } from './ownerRoleChanges';
import { rotationPlan } from './recordedRotation';
import type { ChainRole } from './refreshRecord';

/**
 * The chain owner's role changes: the shared vector, which track-ios and
 * track-android run too, copied into __vectors__ and pinned. Every case runs:
 * `due`, the `plan` (the rotation plan the store builds with), what the record
 * `settles` when the server takes it, and what stays owed after.
 */

const FILE = resolve(__dirname, '__vectors__', 'role-changes-vector.json');
const PINNED = 'd7ac0420bcb83c2f60e5292ad3c81f559e2ca5788fb212a8b4bee5d2fd31cf93';
const raw = readFileSync(FILE);
const vector = JSON.parse(raw.toString('utf8'));

interface VMember { userId: string; listed: boolean; hasKeys: boolean; eligible: boolean; chainRole: ChainRole | null }
const roles = (o: Record<string, string> | undefined) => new Map(Object.entries(o ?? {}) as Array<[string, ChainRole]>);

describe('the chain owner\'s role changes: the shared vector, every case', () => {
  it('is the pinned file, byte for byte, with 12 cases', () => {
    expect(createHash('sha256').update(raw).digest('hex')).toBe(PINNED);
    expect(vector.cases).toHaveLength(12);
  });

  for (const c of vector.cases) {
    it(c.name, () => {
      const i = c.input;
      const owed = roles(i.owed);
      const members: RoleMember[] = (i.members as VMember[]).map((m) => ({ ...m, chainRole: m.chainRole ?? undefined }));
      expect(roleChangesDueFor({ myChainRole: i.myChainRole, owed, members }), 'due').toBe(c.expect.due);

      const chainOwner = i.myChainRole === 'owner';
      const planned = rotationPlan({
        me: i.me,
        roster: members.filter((m) => m.listed).map((m) => ({ userId: m.userId, role: 'member', hasKeys: m.hasKeys })),
        includable: members.filter((m) => m.eligible).map((m) => m.userId),
        counted: new Map(members.filter((m) => m.chainRole !== undefined).map((m) => [m.userId, m.chainRole as ChainRole])),
        removing: [],
        roleChanges: chainOwner ? owed : undefined,
      });
      for (const [userId, want] of Object.entries(c.expect.plan as Record<string, { state: string; role: string | null }>)) {
        const entry = planned.find((p) => p.userId.toLowerCase() === userId);
        expect(entry ? { state: entry.state, role: entry.role ?? null } : { state: 'absent', role: null }, `plan ${userId}`).toEqual(want);
      }

      const toSettle = rolesToSettle({ chainOwner, owed, listed: new Set(members.filter((m) => m.listed).map((m) => m.userId)), planned });
      const atTake = i.ledgerAtTake ? roles(i.ledgerAtTake) : owed;
      const settles = settledAtTake(toSettle, atTake);
      expect(Object.fromEntries(settles), 'settles').toEqual(c.expect.settles);
      const after = new Map([...atTake].map(([id, role]) => [id.toLowerCase(), role]));
      for (const [id, role] of settles) if (after.get(id) === role) after.delete(id);
      expect(Object.fromEntries(after), 'owedAfter').toEqual(c.expect.owedAfter);
    });
  }
});
