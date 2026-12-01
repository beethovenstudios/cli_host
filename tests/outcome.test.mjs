// The library's one reading of a turn's outcome (lib/outcome.js): which end a turn came to, from the facts its slot holds.
// SPDX-License-Identifier: Apache-2.0
//
// The library runs in the vendor's VM; each case runs an export of lib/outcome.js through the run mode's module frame, with
// the library's facts configured by hand. A process is a plain object: two stderr lines, the exit text "code 3", whether the
// host marked it lost, and whether it printed a line.

import { test } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import { loadVendor } from "./cli_server.mjs";

/** The outcome the library reads for a turn whose slot holds @p slotFacts, on a process that printed two stderr lines, ended
 *  with the exit text "code 3" and whose host answer is marked lost, having printed a line or not (@p heard). */
async function outcomeOf(slotFacts, { heard = true, lost = true } = {}) {
  const vendor = await loadVendor("hosted_echo_shared");
  try {
    const { engine } = vendor;
    // configure answers nothing, so the frame says "no answer"; what it configured stays in the plugin's VM.
    await engine.module("plugin:cli_host/lib/facts.js", "configure", [
      { plugin_id: "fake", prompts: { "cli_host.server_gone": "gone {exit}", "cli_host.time_limit": "out of time" } },
    ]);
    const proc = { stderr: ["first", "second"], exitText: "code 3", lost, heard };
    const slot = { ended: false, failed: "", stopped: false, gone: false, timedOut: false, notLive: false, events: [{ name: "reply" }], ...slotFacts };
    const answer = await engine.module("plugin:cli_host/lib/outcome.js", "ofTurn", [proc, slot]);
    assert.equal(answer.error, undefined, answer.error);
    const said = answer.value;
    return { end: said.end, error: said.error, events: said.events, stderr_tail: said.stderr_tail, opened_fresh: said.opened_fresh, not_live: said.not_live, same_proc: isDeepStrictEqual(said.proc, proc) };
  } finally {
    vendor.engine.stop();
  }
}

/** The outcome a turn ends with, whole, for a process that printed two stderr lines. */
const whole = (end, error, notLive = false) => ({
  end, error, events: [{ name: "reply" }], stderr_tail: "first\nsecond", opened_fresh: false, not_live: notLive, same_proc: true,
});

// A slot whose turn ended reads "turn_end" with no error; the events, the process's stderr as one text and the process itself
// come back with it, and the turn did not open fresh.
test("CliHostOutcome.AnEndedTurnIsTurnEnd", async () => {
  assert.deepEqual(await outcomeOf({ ended: true }), whole("turn_end", ""));
});

// A slot that holds none of the facts reads "turn_end" too: the ladder's last word is the turn's end.
test("CliHostOutcome.ASlotHoldingNoFactIsTurnEnd", async () => {
  assert.deepEqual(await outcomeOf({}), whole("turn_end", ""));
});

// A slot with failure words reads "failed" with those words.
test("CliHostOutcome.AFailureIsFailedWithItsWords", async () => {
  assert.deepEqual(await outcomeOf({ failed: "the write broke" }), whole("failed", "the write broke"));
});

// A slot whose turn was stopped reads "stopped", with the error "stopped".
test("CliHostOutcome.AStoppedTurnIsStopped", async () => {
  assert.deepEqual(await outcomeOf({ stopped: true }), whole("stopped", "stopped"));
});

// A slot whose process went reads "server_gone" with the library's words and the process's exit text put in.
test("CliHostOutcome.AGoneProcessIsServerGoneWithItsExit", async () => {
  assert.deepEqual(await outcomeOf({ gone: true }), whole("server_gone", "gone code 3"));
});

// A slot whose clock ran out reads "timeout" with the library's time-limit words.
test("CliHostOutcome.ARunOutClockIsTimeout", async () => {
  assert.deepEqual(await outcomeOf({ timedOut: true }), whole("timeout", "out of time"));
});

// A gone process the host called not live, that printed a line before, is marked not_live: its caller seats the turn again.
test("CliHostOutcome.AGoneProcessThatPrintedAndWasCalledNotLiveIsNotLive", async () => {
  assert.deepEqual(await outcomeOf({ gone: true, notLive: true }, { heard: true, lost: true }), whole("server_gone", "gone code 3", true));
});

// A gone process that printed nothing may never have started: the host's not_live answer for it is not marked, so the turn is
// not seated again.
test("CliHostOutcome.AGoneProcessThatNeverPrintedIsNotMarkedNotLive", async () => {
  assert.deepEqual(await outcomeOf({ gone: true, notLive: true }, { heard: false, lost: true }), whole("server_gone", "gone code 3", false));
});

// Only a "server_gone" is ever not_live: a stopped turn on a process the host called not live is not.
test("CliHostOutcome.OnlyAGoneProcessIsMarkedNotLive", async () => {
  assert.deepEqual(await outcomeOf({ stopped: true, notLive: true }), whole("stopped", "stopped", false));
});

// When several facts hold, the first of ended, failed, stopped, gone, timed out names the end.
test("CliHostOutcome.TheFirstFactThatHoldsNamesTheEnd", async () => {
  assert.equal((await outcomeOf({ ended: true, failed: "x", stopped: true, gone: true, timedOut: true })).end, "turn_end");
  assert.equal((await outcomeOf({ failed: "x", stopped: true, gone: true, timedOut: true })).end, "failed");
  assert.equal((await outcomeOf({ stopped: true, gone: true, timedOut: true })).end, "stopped");
  assert.equal((await outcomeOf({ gone: true, timedOut: true })).end, "server_gone");
});
