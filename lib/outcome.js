// outcome.js: the outcome of one turn, read from the facts its slot kept. The three runners that run a turn on a seat
// (session.js, conversation.js, carry.js) end it with the same ladder; this is the one place that reads it.
//
//   ofTurn(proc, slot)   answers {end, error, events, stderr_tail, opened_fresh, not_live, proc} for a turn that ran on
//                        @p proc and kept its facts on @p slot ({ended, failed, stopped, gone, timedOut, notLive, events}).
//                        The first fact that holds names the end, in this order:
//                          ended      "turn_end"     error ""
//                          failed     "failed"       error the slot's own words
//                          stopped    "stopped"      error "stopped"
//                          gone       "server_gone"  error the library's server_gone words with the process's exit text
//                          timedOut   "timeout"      error the library's time_limit words
//                        and a slot holding none of them is a "turn_end". not_live is true only on a "server_gone" whose
//                        process the host had called not live and that printed a line before (table.seatsAgain), so its
//                        caller seats the turn again on another process.
//
// call.js's runOnce keeps its own reading: a turn that owns its process alone ends by the process's exit.

import * as facts from "./facts.js";
import * as table from "./table.js";

/** The ladder, first fact that holds first: the slot's fact, the end it names and the words of its error. */
const LADDER = [
  { holds: (slot) => slot.ended === true, end: "turn_end", error: () => "" },
  { holds: (slot) => slot.failed !== "", end: "failed", error: (proc, slot) => slot.failed },
  { holds: (slot) => slot.stopped === true, end: "stopped", error: () => "stopped" },
  { holds: (slot) => slot.gone === true, end: "server_gone", error: (proc) => facts.words("cli_host.server_gone", { exit: proc.exitText }) },
  { holds: (slot) => slot.timedOut === true, end: "timeout", error: () => facts.prompt("cli_host.time_limit") },
];

export function ofTurn(proc, slot) {
  const rung = LADDER.find(function (one) {
    return one.holds(slot);
  });
  const end = rung === undefined ? "turn_end" : rung.end;
  return {
    end: end,
    error: rung === undefined ? "" : rung.error(proc, slot),
    events: slot.events,
    stderr_tail: proc.stderr.join("\n"),
    stream_tail: Array.isArray(proc.stream) ? proc.stream.join("\n") : "",
    opened_fresh: false,
    not_live: end === "server_gone" && slot.notLive === true && table.seatsAgain(proc),
    proc: proc,
  };
}
