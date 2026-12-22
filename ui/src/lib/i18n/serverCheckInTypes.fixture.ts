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
 * Every value the server will accept for a check-in, for the tests that need the list.
 *
 * Not web's own `CheckInType` union: that union is three-valued and omits
 * `general`, while `decryptCheckIn` casts the wire value into it unchecked
 * (`response.check_in_type as CheckInType`). A domain derived from the client's
 * own type would agree with the client and miss the value it lacks.
 *
 * The label has to exist for everything the server can send, not for everything
 * this app admits it can receive.
 *
 * In step with VALID_CHECK_IN_TYPES in the server's routes/check_ins.rs.
 */
export const SERVER_CHECK_IN_TYPES = ['safe_arrival', 'arrived', 'general', 'emergency_ok'] as const;
