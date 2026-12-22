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
 * Which screen stands in front of the app for an account the server hasn't
 * approved (auth /me `registration_status`):
 * - 'pending': an assisted-lane account awaiting an admin's review;
 * - 'rejected': refused ("Your application wasn't approved");
 *   the server deletes it 30 days after the decision.
 * null: approved, or a status this page doesn't know,
 * which lets the app through; the server's audience gate
 * still refuses a token that isn't approved.
 */
export type RegistrationGate = 'pending' | 'rejected' | 'awaiting_parent';

export function registrationGate(status: unknown): RegistrationGate | null {
  return status === 'pending' || status === 'rejected' ? status : null;
}

/**
 * A child's account no parent has approved yet (auth /me `minor`): any
 * `minor` whose state isn't "approved", a state this page doesn't know
 * included. null for an adult (no `minor`) or an approved child's account.
 */
export function parentGate(minor: unknown): 'awaiting_parent' | null {
  if (minor === null || typeof minor !== 'object') return null;
  return (minor as { state?: unknown }).state === 'approved' ? null : 'awaiting_parent';
}

/** The page a child's account links for "What happens to your location", by age group; null for one this page doesn't know. */
export function parentAboutUrl(accountBase: string, ageGroup: unknown): string | null {
  const page = ({ under_13: 'under-13', '13_15': '13-15', '16_17': '16-17' } as Record<string, string>)[String(ageGroup)];
  return page ? `${accountBase.replace(/\/+$/, '')}/family/about/${page}` : null;
}
