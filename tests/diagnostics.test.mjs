// What the library says when a turn goes wrong: an empty turn's warning carries the last lines the CLI printed (bounded), and the process's end
// says its exit code and its stderr, at WARN when it failed or left a turn open, at DEBUG when it ended well.
// SPDX-License-Identifier: Apache-2.0
//
// Each case plays the CLI's server on the scripted child, as events.test.mjs does, and reads the engine's log.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn } from "./cli_server.mjs";

const eventOf = (call, name, fields = {}) => ({ ...fields, name, call });

/** Plays one call: @p make builds the events for its id; @p options: stderr (printed first), exit (code), level (the log's), noEnd (do not
 *  wait for the call: the process ends while the turn is open). Answers { body, logs }. */
async function played(make, options = {}) {
  const vendor = await loadVendor("hosted_echo_shared");
  try {
    const { engine } = vendor;
    engine.logStart(options.level ?? "debug");
    const call = engine.post(turn(vendor, "ask"));
    const child = await engine.nextSpawn();
    const process = server(child);
    const id = await process.awaitCall("ask");
    if (options.stderr) process.printStderr(options.stderr);
    for (const events of make(id)) process.say(events);
    if (options.exit !== undefined) process.exit(options.exit);
    const answered = await call.catch((failure) => failure);
    // The exit is read when the plugin is told of it (its bus line), not when the call returns.
    if (options.exit !== undefined) await engine.awaitBus(`plugin.${vendor.id}.process_ended`);
    return { body: answered.body ?? {}, logs: await engine.logTake() };
  } finally {
    vendor.engine.stop();
  }
}

const warned = (logs, text) => logs.filter((line) => line.includes("[WARN ") && line.includes(text));

// An empty turn's warning carries the last lines the CLI printed, so the cause reads at WARN, below trace.
test("CliHostDiagnostics.AnEmptyTurnWarnsWithTheLinesTheCliPrinted", async () => {
  const { logs } = await played((id) => [[eventOf(id, "init", { model: "TAILMARK-3" })], [eventOf(id, "reply", { text: "" }), eventOf(id, "turn_end")]]);
  const said = warned(logs, "gave no text");
  assert.equal(said.length, 1, logs.join("\n"));
  assert.ok(said[0].includes("TAILMARK-3"), `the warning did not carry the stream's tail: ${said[0]}`);
});

// The tail is bounded: about twenty lines and four kilobytes, the newest kept.
test("CliHostDiagnostics.TheTailOfAnEmptyTurnIsBounded", async () => {
  const lines = Array.from({ length: 80 }, (_, n) => [eventOf("x", "init", { model: `LINEMARK-${n}-${"p".repeat(120)}` })]);
  const { logs } = await played((id) => [...lines.map((one) => one.map((event) => ({ ...event, call: id }))), [eventOf(id, "reply", { text: "" }), eventOf(id, "turn_end")]]);
  const said = warned(logs, "gave no text");
  assert.equal(said.length, 1, logs.join("\n"));
  assert.ok(said[0].includes("LINEMARK-79-"), "the newest line was dropped from the tail");
  assert.ok(!said[0].includes("LINEMARK-0-"), "the oldest line stayed in the tail");
  assert.ok(said[0].length < 4096 + 600, `the warning's length is not bounded: ${said[0].length}`);
});

// A process that exits with a code other than zero says its code and its stderr at WARN.
test("CliHostDiagnostics.AFailedExitSaysItsCodeAndItsStderrAtWarn", async () => {
  const { logs } = await played((id) => [[eventOf(id, "init")], [eventOf(id, "reply", { text: "fine" }), eventOf(id, "turn_end")]], { exit: 3, stderr: "STDERRMARK-5\n" });
  const said = warned(logs, "the CLI process ended");
  assert.equal(said.length, 1, logs.join("\n"));
  assert.ok(said[0].includes("code 3"), said[0]);
  assert.ok(said[0].includes("STDERRMARK-5"), said[0]);
});

// A process that ends well says so at DEBUG, with its code, and warns of nothing.
test("CliHostDiagnostics.AnExitThatEndedTheTurnWellIsDebugNotWarn", async () => {
  const { logs } = await played((id) => [[eventOf(id, "init")], [eventOf(id, "reply", { text: "fine" }), eventOf(id, "turn_end")]], { exit: 0 });
  assert.equal(warned(logs, "the CLI process ended").length, 0, logs.join("\n"));
  const said = logs.filter((line) => line.includes("[DEBUG") && line.includes("the CLI process ended"));
  assert.equal(said.length, 1, logs.join("\n"));
  assert.ok(said[0].includes("code 0"), said[0]);
});

// A process that ends while a turn is open (no turn end seen) warns even with code zero, and says the turn was open.
test("CliHostDiagnostics.AnExitWithATurnStillOpenWarns", async () => {
  const { logs } = await played((id) => [[eventOf(id, "init")]], { exit: 0 });
  const said = warned(logs, "the CLI process ended");
  assert.equal(said.length, 1, logs.join("\n"));
  assert.ok(said[0].includes("code 0"), said[0]);
  assert.ok(said[0].includes("turn still open"), said[0]);
});
