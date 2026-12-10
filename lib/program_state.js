// program_state.js: what the library last found of its vendor's program on this machine, kept apart from the routes ask's verdict so a
// program that is nowhere is said by the status whether or not a routes ask ever reached the program. A leaf module: the probe
// (which looks, and reads it) and the hold (which clears it when an installer ends) both import it, and it imports nothing.
//
//   undefined      not looked for yet, or cleared: the next status looks.
//   "ok"           the program was found.
//   "not_installed" the program is nowhere.
//   "program_moved" the program found is not the one an approval pinned.
//   "failed"       the look-up itself failed for another reason; the status does not look again until it is cleared, so the failure
//                  is told once per install state.
// SPDX-License-Identifier: Apache-2.0

let state;

/** The state, or undefined when the program has not been looked for since the last clear. */
export function get() {
  return state;
}

/** Remembers what a look-up found: one of "ok", "not_installed", "program_moved", "failed". */
export function set(found) {
  state = found;
}

/** Forgets the answer: the next status looks for the program again. */
export function clear() {
  state = undefined;
}
