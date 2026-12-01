// The table's seat wait (lib/table.js awaitSeat): which end a wait for a seat comes to, from the stop and the clock.
// SPDX-License-Identifier: Apache-2.0
//
// Each case runs a script in the plugin's module world through the run mode's module frame; the host's calls the script makes
// (the facts file, the clock, a timer, a process start) are answered by the case's double of the host (hostDouble).

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, hostDouble } from "./cli_server.mjs";

/** The script of a seat case: the library's facts, a bound vendor that plans an empty start, a seat spec, `input(stopped)` (a
 *  stop promise settled already when @p stopped, with `release` to settle it later), `settle()` (lets queued work run) and
 *  `report(said)` (the answer as JSON: whether a seat was answered, the outcome's end, error and opened_fresh, the seats held,
 *  the processes started). The body leaves its answer through `report`. */
const script = (body) => `
import * as table from "plugin:cli_host/lib/table.js";
import * as facts from "plugin:cli_host/lib/facts.js";
import * as hold from "plugin:cli_host/lib/hold.js";
import * as reactor from "plugin:cli_host/lib/reactor.js";
facts.configure({ plugin_id: "fake", prompts: { "cli_host.no_process_in_time": "no process in time" } });
facts.bindVendor({ cliStart: function () { return { args: [], files: [], stdin_lines: [] }; } });
const spec = { mode: "server", program: "", model: "m", effort: "", system_prompt: "", cwd: "", max_turns: 0, base_url: "", key_env: "", role: "worker", route: "r", request: {} };
function input(stopped) {
  const stop = reactor.deferred();
  if (stopped) { stop.resolve(); }
  return { stop: stop.promise, isStopped: function () { return stopped; }, timeout_ms: 5000, release: stop.resolve };
}
async function settle() { for (let i = 0; i < 20; i += 1) { await Promise.resolve(); } }
function report(said) {
  globalThis.bvnCase = JSON.stringify({
    seat: said.seat !== null,
    outcome: said.outcome === null ? null : { end: said.outcome.end, error: said.outcome.error, opened_fresh: said.outcome.opened_fresh },
    riders: table.riders(),
    started: bvn.call("case.started", {}).result.count,
  });
}
${body}`;

/** Runs @p body as a seat case; answers what it reported. */
async function seatRun(body) {
  const vendor = await loadVendor("hosted_echo_shared");
  try {
    hostDouble(vendor.engine);
    const answer = await vendor.engine.script(script(body));
    assert.equal(answer.error, undefined, answer.error);
    return answer.value;
  } finally {
    vendor.engine.stop();
  }
}

const options = (fresh, recheck) => `{ fresh: ${fresh}, recheck: "${recheck}" }`;

// A seat that comes while the call is not stopped is answered held, with no outcome, whichever recheck the caller asks for; the
// process is started once and the seat is a rider on it.
test("CliHostTable.AwaitSeatAnswersTheSeatWhenNoStopCame", async () => {
  for (const recheck of ["at_wait", "after_held"]) {
    const said = await seatRun(`report(await table.awaitSeat(spec, input(false), ${options(false, recheck)}));\n`);
    assert.deepEqual(said, { seat: true, outcome: null, riders: 1, started: 1 }, recheck);
  }
});

// A stop that comes while the seat is waited for ends the wait stopped, whichever recheck is asked for, and the outcome says
// whether the session counted as freshly opened. The seat that was waited for is never taken: nothing starts once the plugin is
// let go.
test("CliHostTable.AwaitSeatStopWhileWaitingAnswersStoppedAsFreshOrNot", async () => {
  for (const fresh of [false, true]) {
    for (const recheck of ["at_wait", "after_held"]) {
      const said = await seatRun(`
const held = await hold.take("login");
const stopping = input(false);
const waiting = table.awaitSeat(spec, stopping, ${options(fresh, recheck)});
await settle();
stopping.release();
const answer = await waiting;
hold.release(held);
await settle();
report(answer);
`);
      assert.deepEqual(said, { seat: false, outcome: { end: "stopped", error: "stopped", opened_fresh: fresh }, riders: 0, started: 0 }, `fresh ${fresh}, ${recheck}`);
    }
  }
});

// A clock that runs out while the seat is waited for ends the wait failed, with the library's words, and the outcome says
// whether the session counted as freshly opened; the seat is never taken.
test("CliHostTable.AwaitSeatClockRunningOutAnswersFailedAsFreshOrNot", async () => {
  for (const fresh of [false, true]) {
    for (const recheck of ["at_wait", "after_held"]) {
      const said = await seatRun(`
const held = await hold.take("login");
const waiting = table.awaitSeat(spec, input(false), ${options(fresh, recheck)});
await settle();
reactor.dispatch({ event: "timer", id: bvn.call("case.timer", {}).result.id });
const answer = await waiting;
hold.release(held);
await settle();
report(answer);
`);
      assert.deepEqual(said, { seat: false, outcome: { end: "failed", error: "no process in time", opened_fresh: fresh }, riders: 0, started: 0 }, `fresh ${fresh}, ${recheck}`);
    }
  }
});

// A seat that comes as the stop did, with the recheck at the wait, is given straight back: the answer is stopped with no seat,
// and no rider is left on the process. The seat's own promise stands ahead of the stop in the race, so the seat is the first to
// settle here.
test("CliHostTable.AwaitSeatRecheckedAtTheWaitGivesBackASeatThatCameWithTheStop", async () => {
  for (const fresh of [false, true]) {
    const said = await seatRun(`report(await table.awaitSeat(spec, input(true), ${options(fresh, "at_wait")}));\n`);
    assert.deepEqual(said, { seat: false, outcome: { end: "stopped", error: "stopped", opened_fresh: fresh }, riders: 0, started: 1 }, `fresh ${fresh}`);
  }
});

// A seat that comes as the stop did, with the recheck after the held session is known, is answered held: the caller looks at the
// stop and gives the seat back itself.
test("CliHostTable.AwaitSeatRecheckedAfterHeldAnswersTheSeatThatCameWithTheStop", async () => {
  for (const fresh of [false, true]) {
    const said = await seatRun(`report(await table.awaitSeat(spec, input(true), ${options(fresh, "after_held")}));\n`);
    assert.deepEqual(said, { seat: true, outcome: null, riders: 1, started: 1 }, `fresh ${fresh}`);
  }
});
