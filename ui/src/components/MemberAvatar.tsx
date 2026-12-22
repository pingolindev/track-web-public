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
 * A person's avatar in a list: their picture when there is one to show, else
 * their letters.
 *
 * Its fill says whether their location is live, in the marker's own colours. A
 * picture never hides that: the fill stays round it as a ring, and the picture
 * of someone who isn't live is gray.
 */

import { Component, Show } from 'solid-js';

interface MemberAvatarProps {
  /** The letters, when there is no picture. */
  initials: string;
  /** The picture (stores/avatars), or null. */
  picture: string | null;
  /** Whether their location is live; absent where a list doesn't say. */
  live?: boolean;
}

const MemberAvatar: Component<MemberAvatarProps> = (props) => (
  <div
    class="member-avatar"
    style={props.live === undefined ? undefined : { background: props.live ? '#6d4aff' : '#6e6e6e' }}
  >
    <Show when={props.picture} fallback={props.initials}>
      {/* The name stands beside it: nothing to read out. */}
      {(src) => <img class="avatar-picture" classList={{ 'not-live': props.live === false }} src={src()} alt="" />}
    </Show>
  </div>
);

export default MemberAvatar;
