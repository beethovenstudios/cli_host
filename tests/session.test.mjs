// Several sessions on one process, and what a stop, a clock that runs out or a kill answer does to one call without ending the
// others that ride the same process.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads a vendor, sends its calls, plays the made-up CLI's process and moves the run's clock (engine.advance).

import { test } from "node:test";
import assert from "node:assert/strict";

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { fixture, loadVendor, server, turn } from "./cli_server.mjs";

const message = (role, content) => ({ role, content, text: content, segments: [] });
const linesWith = (process, field, call) => process.lines().filter((line) => line && typeof line === "object" && line[field] === call).length;

/** The calls' clock of 900 s, and the interrupt's grace of 3 s, passed. */
const PAST_THE_CALL_CLOCK = 901000;
const PAST_THE_GRACE = 3500;

/**
 * An engine with @p vendorName loaded on facts edited by @p edit; @p body gets the rig: `send(text, conversation)` posts a call
 * (the post's promise, with `.asked`), `process(index)` the process the library started, `settle()` a barrier on the plugin's
 * lane, `stop(call)` stops a call's turn (the run mode cancels the turn's own ask, so the stopped call's own answer is not read:
 * the library's part is what it writes and ends), `killed(index)` waits for the process to be killed.
 */
async function withRig(vendorName, edit, body) {
  const vendor = await loadVendor(vendorName, { edit });
  const { engine } = vendor;
  const children = [];
  const rig = {
    engine, vendor, children,
    spawns: () => children.length,
    async process(index) {
      while (children.length <= index) children.push(server(await engine.nextSpawn()));
      return children[index];
    },
    send: (text, conversation = "") => {
      const call = engine.post(turn(vendor, text, { conversation, messages: [message("user", text)] }));
      call.catch(() => {});
      return call;
    },
    async stop(call) { engine.stop_turn(await call.asked).catch(() => {}); },
    async settle() { await engine.ask("account", "status", {}); },
    killed: (index) => children[index].child.awaitStdin((c) => c.killed),
    advance: (ms) => engine.advance(ms),
  };
  try {
    await body(rig);
  } finally {
    engine.stop();
  }
}

/** The WARN lines of the log that hold @p text. */
const warned = (logs, text) => logs.filter((line) => line.includes("[WARN ") && line.includes(text)).length;

// A plugin that answers a stop with a kill (it knows no session of the call to interrupt) is never obeyed on its one process while
// that process carries another session: the stopped call alone ends, one WARN names the plugin's answer, and the other session
// runs on to its own end on the same process.
test("CliHostSession.AKillAnswerForACallBesideAnotherSessionEndsOnlyThatCall", () =>
  withRig("hosted_scripted", undefined, async (rig) => {
    const a = rig.send('{"text":"A","stop":{"kill":true}}');
    const b = rig.send("B");
    const process = await rig.process(0);
    await process.awaitLines(2);
    const bCall = process.callOf("B");
    assert.ok(bCall);
    rig.engine.logStart();
    await rig.stop(a);
    await rig.settle();
    assert.ok(!process.killed(), "the plugin's kill for one call was carried out on a process that carries another");
    assert.equal(warned(await rig.engine.logTake(), "kill"), 1, "the plugin's kill that was not obeyed was not told once");
    process.answer(bCall, "echo: B");
    const reply = (await b).body;
    assert.equal(reply.content, "echo: B");
    assert.equal(rig.spawns(), 1, "the process was started again");
  }));

// A kill stays a kill on a process that carries only the stopped call: the process is the call's own, and nothing else rides it.
test("CliHostSession.AKillAnswerForTheOnlySessionOfAProcessKillsIt", () =>
  withRig("hosted_scripted", undefined, async (rig) => {
    const a = rig.send('{"text":"A","stop":{"kill":true}}');
    const process = await rig.process(0);
    await process.awaitLines(1);
    await rig.stop(a);
    await rig.killed(0);
  }));

// A start the CLI never answers does not hang: the call that started the process ends at its own clock, timed out.
test("CliHostSession.AStartTheCliNeverAnswersEndsAtTheCallsClock", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    const call = rig.send("NEVER-ANSWERED");
    const process = await rig.process(0);
    await process.awaitLines(1);
    rig.advance(PAST_THE_CALL_CLOCK);
    const reply = (await call.catch((failure) => failure)).body;
    assert.equal(reply.finish_reason, "timeout", reply.error);
  }));

// A stopped call whose turn the CLI never ends within the interrupt's grace ends alone when its plugin's one process carries
// another session: the process is not killed, one WARN names why, and the other session runs on to its own end.
test("CliHostSession.AStopPastItsGraceBesideAnotherSessionEndsOnlyThatCall", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    const a = rig.send("A");
    const b = rig.send("B");
    const process = await rig.process(0);
    await process.awaitLines(2);
    const aCall = process.callOf("A");
    const bCall = process.callOf("B");
    assert.ok(aCall && bCall);
    rig.engine.logStart();
    await rig.stop(a);
    await process.awaitLines(3);
    assert.equal(linesWith(process, "stop", aCall), 1, "the interrupt did not name A alone");
    assert.equal(linesWith(process, "stop", bCall), 0);
    // The CLI never ends A's turn: the grace runs out.
    rig.advance(PAST_THE_GRACE);
    await rig.settle();
    assert.ok(!process.killed(), "the grace of one call's interrupt killed a process that carries another session");
    assert.equal(warned(await rig.engine.logTake(), "interrupt's grace"), 1, "the call ended past its grace was not told once");
    process.answer(bCall, "echo: B");
    assert.equal((await b).body.content, "echo: B");
    assert.equal(rig.spawns(), 1, "the process was started again");
  }));

// A call whose clock runs out beside another session has its turn stopped on the process: the CLI is told to stop that call's
// turn, the process is not killed, and the other session runs on to its own end. The second call is sent later, so only the
// first call's clock has run out.
test("CliHostSession.AnIdleCallBesideAnotherSessionHasItsTurnStoppedOnTheProcess", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    const a = rig.send("A");
    const process = await rig.process(0);
    await process.awaitLines(1);
    rig.advance(500000);
    const b = rig.send("B");
    await process.awaitLines(2);
    const aCall = process.callOf("A");
    const bCall = process.callOf("B");
    assert.ok(aCall && bCall);
    rig.advance(401000);
    assert.equal((await a.catch((failure) => failure)).body.finish_reason, "timeout");
    await process.awaitLines(3);
    assert.equal(linesWith(process, "stop", aCall), 1, "the turn of the call that timed out runs on in the shared process");
    assert.equal(linesWith(process, "stop", bCall), 0);
    assert.ok(!process.killed(), "one call's clock killed a process that carries another");
    process.answer(bCall, "echo: B");
    assert.equal((await b).body.content, "echo: B");
  }));

// A conversation whose turn was cut short on a process that carries another session (its clock ran out, its stop outlasted the
// interrupt's grace, or its plugin answered the stop with a kill that was not carried out) opens a fresh vendor session at its
// next turn: the next message is never sent into a session whose turn may still be running.
for (const [what, clockRunsOut, firstText] of [
  ["ItsClockRanOut", true, "FIRST"],
  ["ItsStopOutlastedTheGrace", false, "FIRST"],
  ["ItsPluginAnsweredWithAKill", false, '{"text":"FIRST","stop":{"kill":true}}'],
]) {
  test(`CliHostSession.AConversationCutShortBesideAnotherSessionOpensFreshAtItsNextTurn_${what}`, () =>
    withRig("hosted_scripted", undefined, async (rig) => {
      const first = rig.send(firstText, "delegate-1");
      const process = await rig.process(0);
      await process.awaitLines(1);
      if (clockRunsOut) rig.advance(500000);
      const other = rig.send("OTHER");
      await process.awaitLines(2);
      const otherCall = process.callOf("OTHER");
      assert.ok(otherCall);
      if (clockRunsOut) {
        rig.advance(401000);
        await first.catch(() => {});
      } else {
        await rig.stop(first);
        rig.advance(PAST_THE_GRACE);
      }
      await rig.settle();
      assert.ok(!process.killed(), "the process that carries another session was killed");
      const second = rig.send("SECOND", "delegate-1");
      await process.child.awaitStdin(() => process.lines().some((line) => line && typeof line === "object" && line.text === "user:\nSECOND"));
      const nextCall = process.callOf("user:\nSECOND");
      assert.ok(nextCall, "the next turn was sent into the vendor session whose turn was cut short and may still be running");
      process.answer(nextCall, "echo: SECOND");
      assert.equal((await second).body.content, "echo: SECOND");
      process.answer(otherCall, "echo: OTHER");
      assert.ok(!(await other).body.error);
      assert.equal(rig.spawns(), 1, "the process was started again");
    }));
}

/** The call-ending event of call @p call, as the made-up server prints it when it honours an interrupt. */
const turnEndOf = (call) => [{ name: "turn_end", call }];

/** The facts of a mode made concurrent. */
const concurrentMode = (mode) => (facts) => { facts.modes[mode].concurrent = true; };

// The turn after one that timed out on a process carrying another session is a new vendor session of its own: a reply of the
// timed-out turn that arrives late, naming that turn's call, is never read as the new turn's answer.
test("CliHostSession.ALateLineOfATurnThatTimedOutIsNeverReadAsTheNextTurns", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    const first = rig.send("FIRST", "delegate-1");
    const process = await rig.process(0);
    await process.awaitLines(1);
    rig.advance(500000);
    const other = rig.send("OTHER");
    await process.awaitLines(2);
    const firstCall = process.callOf("user:\nFIRST");
    const otherCall = process.callOf("OTHER");
    assert.ok(firstCall && otherCall);
    rig.advance(401000);
    assert.equal((await first.catch((failure) => failure)).body.finish_reason, "timeout");
    const second = rig.send("SECOND", "delegate-1");
    await process.child.awaitStdin(() => process.lines().some((line) => line && typeof line === "object" && line.text === "user:\nSECOND"));
    const nextCall = process.callOf("user:\nSECOND");
    assert.ok(nextCall);
    // The timed-out turn's own reply arrives now, late, and only then the new turn's.
    process.answer(firstCall, "LATE");
    process.answer(nextCall, "echo: SECOND");
    assert.equal((await second).body.content, "echo: SECOND", "the late reply of the turn that timed out was read as the next turn's");
    process.answer(otherCall, "echo: OTHER");
    assert.ok(!(await other).body.error);
  }));

// A stop ends one agent alone: the plugin's interrupt is written for the stopped call only and the other call completes on the
// same process.
test("CliHostSession.StopOfOneAgentLeavesTheOthers", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    const a = rig.send("A");
    const b = rig.send("B");
    const process = await rig.process(0);
    await process.awaitLines(2);
    const aCall = process.callOf("A");
    const bCall = process.callOf("B");
    assert.ok(aCall && bCall);
    await rig.stop(a);
    await process.awaitLines(3);
    assert.equal(linesWith(process, "stop", aCall), 1, "the interrupt did not name the stopped call alone");
    process.say(turnEndOf(aCall));
    assert.ok(!process.killed(), "an interrupt that was honoured killed the process");
    process.answer(bCall, "echo: B");
    assert.equal((await b).body.content, "echo: B");
    assert.equal(linesWith(process, "stop", bCall), 0, "the call that was not stopped was interrupted");
  }));

// On a mode that is not concurrent a second call waits for the first: its session is opened only after the first call's turn has
// ended, and both ride the one process.
test("CliHostSession.OneCallAtATimeUntilConcurrent", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    const first = rig.send("A");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const aCall = process.callOf("A");
    assert.ok(aCall);
    const second = rig.send("B");
    await rig.settle();
    assert.equal(process.lines().length, 1, "the second call opened its session while the first was still on the process");
    process.answer(aCall, "echo: A");
    assert.equal((await first).body.content, "echo: A");
    await process.awaitLines(2);
    const bCall = process.callOf("B");
    assert.ok(bCall);
    process.answer(bCall, "echo: B");
    assert.equal((await second).body.content, "echo: B");
    assert.equal(rig.spawns(), 1, "both calls ran on one process");
  }));

// On a concurrent mode both calls are open at once, and each reads only the events that name it, whatever order the server
// answers in.
test("CliHostSession.ConcurrentCallsOverlapAndEachReadsItsOwnEvents", () =>
  withRig("hosted_echo", concurrentMode("server"), async (rig) => {
    const first = rig.send("A");
    const second = rig.send("B");
    const process = await rig.process(0);
    await process.awaitLines(2);
    const aCall = process.callOf("A");
    const bCall = process.callOf("B");
    assert.ok(aCall && bCall);
    assert.equal(rig.spawns(), 1);
    // The server answers the second call first.
    process.answer(bCall, "echo: B");
    process.answer(aCall, "echo: A");
    assert.equal((await first).body.content, "echo: A");
    assert.equal((await second).body.content, "echo: B");
  }));

// A stop writes the plugin's stop lines for the stopped call only: the other call on the process goes on and completes, and the
// process is not killed.
test("CliHostSession.StopInterruptsOnlyThatTurn", () =>
  withRig("hosted_echo", concurrentMode("server"), async (rig) => {
    const first = rig.send("A");
    const second = rig.send("B");
    const process = await rig.process(0);
    await process.awaitLines(2);
    const aCall = process.callOf("A");
    const bCall = process.callOf("B");
    assert.ok(aCall && bCall);
    await rig.stop(first);
    await process.awaitLines(3);
    assert.equal(linesWith(process, "stop", aCall), 1, "the interrupt names the stopped call only");
    process.say(turnEndOf(aCall));
    assert.ok(!process.killed(), "an interrupt that was honoured leaves the process up");
    process.answer(bCall, "echo: B");
    assert.equal((await second).body.content, "echo: B");
    assert.equal(linesWith(process, "stop", bCall), 0, "the call that was not stopped was never interrupted");
  }));

// An interrupt the server does not honour within the grace ends in a kill when the process carries no block of sessions: the
// stopped call ends stopped, the other call on the process fails as server gone, and the process is killed.
test("CliHostSession.StopPastTheGraceKillsTheServer", () =>
  withRig("hosted_echo", concurrentMode("server"), async (rig) => {
    const first = rig.send("A");
    const second = rig.send("B");
    const process = await rig.process(0);
    await process.awaitLines(2);
    await rig.stop(first);
    await process.awaitLines(3);
    // The server says nothing more. Time passes past the grace.
    rig.advance(PAST_THE_GRACE);
    const reply = (await second.catch((failure) => failure)).body;
    assert.ok(reply.error.startsWith("server gone"), reply.error);
    await rig.killed(0);
  }));

// A process that ends under a call fails that call as server gone, leaves the table, and a later call starts a new process.
test("CliHostSession.ServerGoneFailsTheCallInFlight", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    const first = rig.send("A");
    const process = await rig.process(0);
    await process.awaitLines(1);
    process.exit(3);
    const gone = (await first.catch((failure) => failure)).body;
    assert.equal(gone.finish_reason, "error");
    assert.ok(gone.error.startsWith("server gone"), gone.error);
    assert.ok(gone.error.includes("code 3"), `the error does not carry the process's exit: ${gone.error}`);
    const later = rig.send("C");
    const fresh = await rig.process(1);
    await fresh.awaitLines(1);
    const cCall = fresh.callOf("C");
    assert.ok(cCall);
    fresh.answer(cCall, "echo: C");
    assert.equal((await later).body.content, "echo: C");
  }));

// A process that ends under a call hands back what it wrote on stderr.
test("CliHostSession.AServerThatEndsReportsItsStderr", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    const call = rig.send("A");
    const process = await rig.process(0);
    await process.awaitLines(1);
    process.printStderr("license expired\n");
    process.exit(3);
    const reply = (await call.catch((failure) => failure)).body;
    assert.ok(reply.error.startsWith("server gone"), reply.error);
    assert.ok(reply.error.includes("license expired"), `the process's stderr was not reported: ${reply.error}`);
  }));

// ---- the JSON-RPC framing ---------------------------------------------------------------------------------------------

/** The edit of hosted_scripted whose server mode is framed in JSON-RPC. */
const rpcFacts = (concurrent = true, version = true) => (facts) => {
  const mode = facts.modes.server;
  mode.framing = "jsonrpc";
  mode.jsonrpc_version = version;
  mode.concurrent = concurrent;
};

/** One line of a JSON-RPC process. */
const rpcLine = (process, message) => process.child.line(JSON.stringify(message));
const rpcAnswer = (id, result, version = true) => (version ? { jsonrpc: "2.0", id, result } : { id, result });

/** The parsed lines the process was written, the objects among them whose method is @p method, in order. */
const withMethod = (process, method) => process.lines().filter((line) => line && typeof line === "object" && line.method === method);
const awaitRequests = (process, method, count) => process.child.awaitStdin(() => withMethod(process, method).length >= count);
/** Waits for @p count lines whose member @p field is @p value (the made-up CLI echoes what it saw as such lines). */
const awaitMarks = (process, field, value, count) => process.child.awaitStdin(() => process.lines().filter((line) => line && typeof line === "object" && line[field] === value).length >= count);
const tagsSeen = (process) => process.lines().filter((line) => line && typeof line === "object" && typeof line.saw_tag === "string").map((line) => line.saw_tag);
const withRpc = (concurrent, version, body) => withRig("hosted_scripted", rpcFacts(concurrent, version), body);

// A request the vendor returns in rpc carries no id; the library writes one. Two calls on a shared process get two different
// integer ids, the vendor's tag stays on the library's side of the wire, and each response is paired to its request by the id
// alone: answering the second request first still gives each call its own text.
test("CliHostRpc.IdsAllocatedByCpp", () =>
  withRpc(true, true, async (rig) => {
    const first = rig.send("A");
    const second = rig.send("B");
    const process = await rig.process(0);
    await awaitRequests(process, "session/open", 2);
    const opens = withMethod(process, "session/open");
    assert.equal(opens.length, 2);
    const ids = new Set();
    for (const open of opens) {
      assert.ok(Number.isInteger(open.id), JSON.stringify(open));
      ids.add(open.id);
      assert.equal(open.jsonrpc, "2.0");
      assert.ok(!("tag" in open), "the vendor's tag is kept by the library, never written");
      assert.ok(!("call" in open));
    }
    assert.equal(ids.size, 2, "two requests, two ids");
    // Answer the later request first: the pairing is by id, not by order.
    for (const open of [...opens].reverse()) rpcLine(process, rpcAnswer(open.id, { text: `echo:${open.params.text}` }));
    assert.equal((await first).body.content, "echo:user:\nA");
    assert.equal((await second).body.content, "echo:user:\nB");
  }));

// A request from the CLI (a permission ask under a string id of the CLI's own) reaches the vendor; the reply the vendor returns
// goes back to the CLI as a response under that same id, and the call whose open was waiting then ends.
test("CliHostRpc.ServerRequestAnswered", () =>
  withRpc(false, true, async (rig) => {
    const call = rig.send("hi");
    const process = await rig.process(0);
    await awaitRequests(process, "session/open", 1);
    const open = withMethod(process, "session/open")[0];
    rpcLine(process, { jsonrpc: "2.0", id: "srv-1", method: "permission/ask", params: { what: "write" } });
    await process.child.awaitStdin(() => process.lines().some((line) => line && typeof line === "object" && line.id === "srv-1"));
    rpcLine(process, rpcAnswer(open.id, { text: "echo:hi" }));
    assert.equal((await call).body.content, "echo:hi");
    const answer = process.lines().filter((line) => line && typeof line === "object" && line.id === "srv-1").pop();
    assert.ok(!("method" in answer), JSON.stringify(answer));
    assert.equal(answer.jsonrpc, "2.0");
    assert.equal(answer.result.allow, true);
    assert.equal(answer.result.what, "write");
  }));

// The process's end fails every call in flight on it: both calls come back failed as server gone, with no wait for a clock.
test("CliHostRpc.ServerGoneFailsEveryCallInFlight", () =>
  withRpc(true, true, async (rig) => {
    const first = rig.send("A");
    const second = rig.send("B");
    const process = await rig.process(0);
    await awaitRequests(process, "session/open", 2);
    process.exit(3);
    for (const one of [first, second]) {
      const reply = (await one.catch((failure) => failure)).body;
      assert.ok(reply.error.startsWith("server gone"), reply.error);
    }
  }));

// The version field is a fact of the mode. A mode whose vendor does not carry it gets no jsonrpc member on any line the library
// writes and reads messages with or without it.
test("CliHostRpc.VersionFieldPerMode_AModeWhoseVendorDoesNotCarryIt", () =>
  withRpc(false, false, async (rig) => {
    const one = rig.send("one");
    const process = await rig.process(0);
    await awaitRequests(process, "session/open", 1);
    // The first answer carries the version field, the second does not.
    rpcLine(process, rpcAnswer(withMethod(process, "session/open")[0].id, { text: "echo:one" }, true));
    assert.equal((await one).body.content, "echo:one");
    const two = rig.send("two");
    await awaitRequests(process, "session/open", 2);
    rpcLine(process, rpcAnswer(withMethod(process, "session/open")[1].id, { text: "echo:two" }, false));
    assert.equal((await two).body.content, "echo:two");
    assert.equal(rig.spawns(), 1);
    const notes = withMethod(process, "initialized");
    assert.equal(notes.length, 1, "the start's notification must be written");
    assert.ok(!("id" in notes[0]));
    assert.equal(withMethod(process, "session/open").length, 2);
    for (const line of process.lines()) assert.ok(!(line && typeof line === "object" && "jsonrpc" in line), `this mode's vendor does not carry the field: ${JSON.stringify(line)}`);
  }));

// A mode whose vendor does carry it gets "jsonrpc":"2.0" on every line, and the notification has no id.
test("CliHostRpc.VersionFieldPerMode_AModeWhoseVendorCarriesIt", () =>
  withRpc(false, true, async (rig) => {
    const one = rig.send("one");
    const process = await rig.process(0);
    await awaitRequests(process, "session/open", 1);
    rpcLine(process, rpcAnswer(withMethod(process, "session/open")[0].id, { text: "echo:one" }));
    assert.ok(!(await one).body.error);
    const notes = withMethod(process, "initialized");
    assert.equal(notes.length, 1, "the start's notification must be written");
    assert.ok(!("id" in notes[0]), "a notification has no id");
    assert.equal(withMethod(process, "session/open").length, 1);
    for (const line of process.lines()) assert.equal(line.jsonrpc, "2.0", JSON.stringify(line));
  }));

// A message that names a call the process has no such call on is dropped with one warning naming the call; the real call is
// unharmed and gets only its own events.
test("CliHostRpc.UnplaceableMessageDropped", () =>
  withRpc(true, true, async (rig) => {
    rig.engine.logStart();
    const call = rig.send("hi");
    const process = await rig.process(0);
    await awaitRequests(process, "session/open", 1);
    rpcLine(process, { jsonrpc: "2.0", method: "progress", params: { call: "call-nobody", text: "stray" } });
    rpcLine(process, rpcAnswer(withMethod(process, "session/open")[0].id, { text: "echo:hi" }));
    assert.equal((await call).body.content, "echo:hi", "the stray reply belongs to no call on this process");
    assert.equal(warned(await rig.engine.logTake(), "call-nobody"), 1);
  }));

// A vendor that asks for rpc on a lines mode cannot be obeyed: its rpc is refused with the mode named, and the call fails instead
// of writing a line the mode does not speak.
test("CliHostRpc.RpcOnALinesModeFailsTheCall", () =>
  withRig("hosted_scripted", undefined, async (rig) => {
    const reply = (await rig.send('{"rpc":[{"method":"x","tag":"t"}]}').catch((failure) => failure)).body;
    assert.equal(reply.finish_reason, "error");
    assert.ok(reply.error.includes("lines mode"), reply.error);
  }));

// Two strays for one call name are one warning.
test("CliHostRpc.TwoStraysOfOneCallAreWarnedOnce", () =>
  withRpc(true, true, async (rig) => {
    rig.engine.logStart();
    const call = rig.send("hi");
    const process = await rig.process(0);
    await awaitRequests(process, "session/open", 1);
    const stray = { method: "progress", params: { call: "call-nobody", text: "stray" } };
    rpcLine(process, stray);
    rpcLine(process, stray);
    rpcLine(process, rpcAnswer(withMethod(process, "session/open")[0].id, { text: "echo:hi" }));
    assert.ok(!(await call).body.error);
    assert.equal(warned(await rig.engine.logTake(), "call-nobody"), 1);
  }));

// A list with one refused element writes nothing and spends no id: the next list starts at 1.
test("CliHostRpc.ARefusedListSpendsNoId", () =>
  withRpc(true, true, async (rig) => {
    const bad = (await rig.send('{"rpc":[{"method":"a","tag":"t","params":{}},{"method":"b","id":5}]}').catch((failure) => failure)).body;
    assert.ok(bad.error);
    const process = await rig.process(0);
    assert.equal(withMethod(process, "a").length, 0, "a refused list was partly written");
    assert.equal(withMethod(process, "b").length, 0, "a refused list was partly written");
    const good = rig.send('{"rpc":[{"method":"c","tag":"t","params":{}}]}');
    await awaitRequests(process, "c", 1);
    assert.equal(withMethod(process, "c")[0].id, 1, "the refused list spent an id");
    await rig.stop(good);
  }));

// A batch line is unpacked in order, each response finding its own request by id.
test("CliHostRpc.ABatchIsUnpackedInOrder", () =>
  withRpc(true, true, async (rig) => {
    const call = rig.send('{"rpc":[{"method":"a","tag":"first","params":{}},{"method":"b","tag":"second","params":{}}]}');
    const process = await rig.process(0);
    await awaitRequests(process, "b", 1);
    const aId = withMethod(process, "a")[0].id;
    const bId = withMethod(process, "b")[0].id;
    process.child.line(JSON.stringify([{ id: bId, result: {} }, { id: aId, result: {} }]));
    await awaitMarks(process, "saw_tag", "first", 1);
    assert.deepEqual(tagsSeen(process), ["second", "first"]);
    await rig.stop(call);
  }));

// Ids are integers, written and read as integers: a response whose id is the text of the number pairs with nothing, and the
// request still waits for its integer-numbered response.
test("CliHostRpc.AnIdEchoedAsTextPairsWithNothing", () =>
  withRpc(true, true, async (rig) => {
    rig.engine.logStart();
    const call = rig.send('{"rpc":[{"method":"a","tag":"t","params":{}}]}');
    const process = await rig.process(0);
    await awaitRequests(process, "a", 1);
    const id = withMethod(process, "a")[0].id;
    rpcLine(process, { id: String(id), result: {} });
    rpcLine(process, { method: "ping" });
    await awaitMarks(process, "saw", "ping", 1);
    assert.deepEqual(tagsSeen(process), [], "an id echoed as text was paired with a request");
    assert.equal(warned(await rig.engine.logTake(), "dropped"), 1);
    rpcLine(process, { id, result: {} });
    await awaitMarks(process, "saw_tag", "t", 1);
    await rig.stop(call);
  }));

// The reason a response was dropped is the same words for any id, so it is said once.
test("CliHostRpc.TheSameReasonReadsTheSameWhateverTheMessage", () =>
  withRpc(true, true, async (rig) => {
    rig.engine.logStart();
    const call = rig.send('{"rpc":[{"method":"hold","tag":"t"}]}');
    const process = await rig.process(0);
    await awaitRequests(process, "hold", 1);
    rpcLine(process, { id: 7, result: {} });
    rpcLine(process, { id: 8, result: {} });
    rpcLine(process, { method: "ping" });
    await awaitMarks(process, "saw", "ping", 1);
    assert.equal(warned(await rig.engine.logTake(), "dropped"), 1, "the same reason was said more than once");
    await rig.stop(call);
  }));

// A stop the process honours: the vendor's interrupt reaches the process as an rpc notification, and the call ends on a process
// that stays up. A response that comes late for that call is dropped before it reaches the vendor: its request was forgotten with
// the call.
test("CliHostRpc.ALateResponseOfAStoppedCallNeverReachesThePlugin", () =>
  withRpc(true, true, async (rig) => {
    const call = rig.send('{"text":"hi","stop":{"rpc":[{"method":"session/cancel"}]}}');
    const process = await rig.process(0);
    await awaitRequests(process, "session/open", 1);
    const open = withMethod(process, "session/open")[0];
    await rig.stop(call);
    await awaitRequests(process, "session/cancel", 1);
    assert.ok(!process.killed(), "an interrupt that was honoured leaves the process up");
    // The response comes late, then a notification that shows the reader got past it.
    await rig.settle();
    rpcLine(process, rpcAnswer(open.id, { text: "late" }));
    rpcLine(process, { method: "ping" });
    await awaitMarks(process, "saw", "ping", 1);
    assert.deepEqual(tagsSeen(process), [], "a response to a request of a call that is over was handed to the vendor");
  }));

// A request the library wrote for no call of its own (the interrupt's request) is not waited for once the turn that wrote it is
// over: its response, if it ever comes, is dropped as a response to no request of ours, and the plugin is never handed a stale one.
test("CliHostRpc.AResponseToTheInterruptsRequestAfterTheTurnIsOverNeverReachesThePlugin", () =>
  withRpc(true, true, async (rig) => {
    const call = rig.send('{"text":"hi","stop":{"rpc":[{"method":"session/cancel","tag":"cancel"}]}}');
    const process = await rig.process(0);
    await awaitRequests(process, "session/open", 1);
    await rig.stop(call);
    await awaitRequests(process, "session/cancel", 1);
    const cancel = withMethod(process, "session/cancel")[0];
    assert.ok("id" in cancel, `the interrupt's request carries no id: ${JSON.stringify(cancel)}`);
    await rig.settle();
    rpcLine(process, rpcAnswer(cancel.id, { cancelled: true }));
    rpcLine(process, { method: "ping" });
    await awaitMarks(process, "saw", "ping", 1);
    assert.deepEqual(tagsSeen(process), [], "a response to a request of a turn that is over was handed to the vendor");
  }));

// A line that is not JSON and an element that is not an object are left out, each named; a message with a method and no id is a
// notification, and a response nothing is waiting for is dropped.
test("CliHostRpc.ReadLineLeavesOutWhatIsNoMessage", () =>
  withRpc(true, true, async (rig) => {
    rig.engine.logStart();
    const call = rig.send('{"rpc":[{"method":"hold","tag":"t"}]}');
    const process = await rig.process(0);
    await awaitRequests(process, "hold", 1);
    process.child.line("a banner the CLI printed");
    process.child.line('[1, {"method":"ping"}]');
    rpcLine(process, { id: 9, result: {} });
    rpcLine(process, { method: "ping" });
    await awaitMarks(process, "saw", "ping", 2);
    const logs = await rig.engine.logTake();
    assert.equal(warned(logs, "dropped"), 3, "one warning for each reason: not JSON, not an object, no request of ours");
    assert.equal(warned(logs, '"id":9'), 1, "the dropped response was not named");
    for (const line of process.lines()) assert.ok(!(line && typeof line === "object" && ("result" in line || "error" in line)), `a method without an id was answered as if it were a request: ${JSON.stringify(line)}`);
    await rig.stop(call);
  }));

// The requests of a call that ended are dropped by its name: its late response is then a response to nothing, and the other call's
// request is untouched.
test("CliHostRpc.ForgettingACallDropsItsRequests", () =>
  withRpc(true, true, async (rig) => {
    const one = rig.send('{"rpc":[{"method":"a","tag":"one","params":{}},{"method":"b","tag":"two","params":{}}]}');
    const process = await rig.process(0);
    await awaitRequests(process, "b", 1);
    const other = rig.send('{"rpc":[{"method":"c","tag":"three","params":{}}]}');
    await awaitRequests(process, "c", 1);
    const aId = withMethod(process, "a")[0].id;
    const cId = withMethod(process, "c")[0].id;
    await rig.stop(one);
    await rig.settle();
    rig.engine.logStart();
    rpcLine(process, { id: aId, result: {} });
    rpcLine(process, { id: cId, result: {} });
    rpcLine(process, { method: "ping" });
    await awaitMarks(process, "saw", "ping", 1);
    assert.deepEqual(tagsSeen(process), ["three"], "a forgotten request was paired, or a live one was lost");
    assert.equal(warned(await rig.engine.logTake(), "dropped"), 1, "the late response of the forgotten call was not dropped");
    await rig.stop(other);
  }));

// A call that never ended is no limit either: the CLI reported a limit and its tokens, then said nothing more, and the call's clock
// ran out. It is a plain timeout; it carries no limit and keeps the tokens it reported.
test("CliHostSession.AFailureThatIsNoLimitCarriesNoLimitAndKeepsItsTokens", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    const call = rig.send("A");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const aCall = process.callOf("A");
    assert.ok(aCall);
    process.say([{ name: "limit", call: aCall, which: "usage" }, { name: "usage", call: aCall, input: 120, cached: 20, output: 30 }]);
    await rig.settle();
    rig.advance(PAST_THE_CALL_CLOCK);
    const response = (await call.catch((failure) => failure)).body;
    assert.equal(response.finish_reason, "timeout", response.error);
    assert.equal(response.limit, "", `a call that never ended was blamed on the limit: ${response.limit}`);
    assert.equal(response.prompt_tokens, 120);
    assert.equal(response.completion_tokens, 30);
    assert.equal(response.cached_tokens, 20);
  }));

// A request the library wrote when it started the process belongs to the process, not to any call: two calls ride the process,
// the second one's turn ends before the response to the start request has come, and that response still reaches the vendor.
test("CliHostRpc.AnotherCallsTurnEndKeepsTheStartRequestOfTheProcess", () =>
  withRpc(true, true, async (rig) => {
    const first = rig.send('{"text":"A","start_rpc":[{"method":"initialize","tag":"init","params":{}}]}');
    const process = await rig.process(0);
    await awaitRequests(process, "initialize", 1);
    await awaitRequests(process, "session/open", 1);
    const second = rig.send("B");
    await awaitRequests(process, "session/open", 2);
    const initId = withMethod(process, "initialize")[0].id;
    const secondOpen = withMethod(process, "session/open")[1].id;
    // The second call's turn ends; the response to the start request is still to come.
    await rig.settle();
    rpcLine(process, rpcAnswer(secondOpen, { text: "b done" }));
    assert.ok(!(await second).body.error);
    // The start request's response comes now, then a notification that shows the reader got past it.
    await rig.settle();
    rpcLine(process, rpcAnswer(initId, { capabilities: {} }));
    rpcLine(process, { method: "ping" });
    await awaitMarks(process, "saw", "ping", 1);
    assert.ok(tagsSeen(process).includes("init"), "the end of a call's turn forgot the start request of the process");
    await rig.stop(first);
  }));

// Each session of the plugin's one process is opened in a folder of its own, named to the vendor in the open's request as `dir`,
// and the open's files are written in that folder before its line reaches the process: never the process's folder, which every
// session shares, and never another session's. The folder goes when its call is over.
test("CliHostSession.EachSessionOfACarriedProcessIsOpenedInAFolderOfItsOwn", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    const one = rig.send("MARKED-ONE");
    const two = rig.send("MARKED-TWO");
    const process = await rig.process(0);
    await process.awaitLines(2);
    const oneCall = process.callOf("MARKED-ONE");
    const twoCall = process.callOf("MARKED-TWO");
    assert.ok(oneCall && twoCall);
    const dirOf = (call) => process.lines().find((line) => line && typeof line === "object" && line.open === call)?.dir ?? "";
    const oneDir = dirOf(oneCall);
    const twoDir = dirOf(twoCall);
    const { writes } = await rig.engine.folderLog();
    const processFile = "/system.md";
    const processDir = writes.filter((path) => path.endsWith(processFile)).map((path) => path.slice(0, -processFile.length)).pop() ?? "";
    assert.notEqual(processDir, "", "the process's own files were not written");
    assert.ok(oneDir && twoDir, "an open named no folder");
    assert.notEqual(oneDir, twoDir, "two sessions of the process were opened in one folder");
    assert.notEqual(oneDir, processDir, "a session was opened in the process's folder, which every session shares");
    assert.notEqual(twoDir, processDir, "a session was opened in the process's folder, which every session shares");
    assert.equal((await rig.engine.folderRead(`${oneDir}/.bvn/context_hook`)).text, "MARK\n", "the first open's file is not in the folder its request named");
    assert.equal((await rig.engine.folderRead(`${twoDir}/.bvn/context_hook`)).text, "MARK\n", "the second open's file is not in the folder its request named");
    process.answer(oneCall, "one done");
    process.answer(twoCall, "two done");
    await one;
    await two;
    await rig.settle();
    const { removed } = await rig.engine.folderLog();
    assert.ok(removed.includes(oneDir), "the first session's folder outlived its call");
    assert.ok(removed.includes(twoDir), "the second session's folder outlived its call");
  }));

/** The text of the committed file @p relative of fixture @p id. */
const fixtureText = (id, relative) => readFileSync(join(fixture(id), relative), "utf8");

// A file entry of a plan may name a file of the plugin's own ship folder by `from`. The start's plan puts the ship file in the
// process's folder; an open's plan puts it in the session's own folder, before the open's line reaches the process, never in the
// process's folder, and the session's folder goes when the call is over. A file one folder down in ship is copied as well.
test("CliHostSession.AShipFileEntryIsCopiedIntoTheFolderOfThePlan", () =>
  withRig("hosted_ship", undefined, async (rig) => {
    const gate = fixtureText("hosted_ship", "ship/gate.mjs");
    const part = fixtureText("hosted_ship", "ship/nested/part.mjs");
    assert.ok(gate && part);
    const call = rig.send("gate.mjs");
    const process = await rig.process(0);
    // The start's line and the open's line, each the opening.
    await process.child.awaitStdin((child) => child.stdin.split("\n").length >= 3);
    const { writes } = await rig.engine.folderLog();
    let processFolder = "";
    let sessionFolder = "";
    for (const path of writes) {
      if (path.endsWith("/gate.mjs")) {
        processFolder = path.slice(0, -"/gate.mjs".length);
        assert.equal((await rig.engine.folderRead(path)).text, gate, "the start's file is not the ship file's text");
      } else if (path.endsWith("/open.mjs")) {
        sessionFolder = path.slice(0, -"/open.mjs".length);
        assert.equal((await rig.engine.folderRead(path)).text, gate, "the open's file is not the ship file's text");
      }
    }
    assert.notEqual(processFolder, "", "the start wrote no gate.mjs into the process's folder");
    assert.notEqual(sessionFolder, "", "the open wrote no open.mjs into a folder");
    assert.notEqual(sessionFolder, processFolder, "the open's file went into the process's folder, which every session shares");
    await rig.stop(call);
    await rig.settle();
    assert.ok((await rig.engine.folderLog()).removed.includes(sessionFolder), "the session's folder outlived its call");
    // A file one folder down is copied as well: the next process starts with the nested file as its gate.
    const nested = rig.send("nested/part.mjs");
    await rig.process(1);
    let found = false;
    for (const path of (await rig.engine.folderLog()).writes) {
      if (path.endsWith("/gate.mjs") && (await rig.engine.folderRead(path)).text === part) found = true;
    }
    assert.ok(found, "no gate.mjs holds the nested ship file's text");
    await rig.stop(nested);
  }));

// Every type of element the framing refuses is refused with its reason and no id is spent; no rpc at all is nothing to write.
test("CliHostRpc.ElementsThatAreNoRequestAreRefused", () =>
  withRpc(true, true, async (rig) => {
    const refused = ['{"rpc":{}}', '{"rpc":[3]}', '{"rpc":[{"params":{}}]}', '{"rpc":[{"method":7}]}', '{"rpc":[{"method":"a","tag":4}]}'];
    for (const text of refused) {
      const reply = (await rig.send(text).catch((failure) => failure)).body;
      assert.equal(reply.finish_reason, "error", text);
      assert.ok(reply.error, text);
    }
    const process = await rig.process(0);
    for (const line of process.lines()) assert.equal(line && typeof line === "object" ? line.method : undefined, "initialized", `a refused element was written: ${JSON.stringify(line)}`);
    const nothing = rig.send('{"rpc":null,"lines":["plain"]}');
    await process.child.awaitStdin(() => process.lines().includes("plain"));
    await rig.stop(nothing);
  }));

// A request the vendor writes in answer to a response belongs to the call whose request was answered, so another call's turn end
// on the same process never forgets it. hosted_product_acp writes each session's prompt when the CLI answers its session/new: two
// calls ride its one concurrent JSON-RPC process, B's prompt is written in answer to B's session, A's turn ends while B's prompt
// is still in flight, and B's answer still reaches B, which ends with its reply.
test("CliHostRpc.AnotherCallsTurnEndKeepsARequestTheVendorWroteInAnswerToAResponse", () =>
  withRig("hosted_product_acp", undefined, async (rig) => {
    const chunk = (session, words) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: session, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words } } } });
    const a = rig.send("A");
    const process = await rig.process(0);
    // A's session is named, and the vendor writes A's prompt in answer.
    await awaitRequests(process, "session/new", 1);
    rpcLine(process, rpcAnswer(withMethod(process, "session/new")[0].id, { sessionId: "S-A" }));
    await awaitRequests(process, "session/prompt", 1);
    // B rides the same process; its prompt, too, is written in answer to its session's response.
    const b = rig.send("B");
    await awaitRequests(process, "session/new", 2);
    rpcLine(process, rpcAnswer(withMethod(process, "session/new")[1].id, { sessionId: "S-B" }));
    await awaitRequests(process, "session/prompt", 2);
    const bPrompt = withMethod(process, "session/prompt")[1];
    assert.equal(bPrompt.params.sessionId, "S-B");
    // A's turn ends while B's prompt is still in flight.
    rpcLine(process, chunk("S-A", "a done"));
    rpcLine(process, rpcAnswer(withMethod(process, "session/prompt")[0].id, { stopReason: "end_turn" }));
    assert.ok(!(await a).body.error);
    // B's answer comes after A's end, and still reaches B.
    rpcLine(process, chunk("S-B", "b done"));
    rpcLine(process, rpcAnswer(bPrompt.id, { stopReason: "end_turn" }));
    const reply = (await b).body;
    assert.ok(!reply.error, "another call's turn end forgot B's prompt, so B's answer was dropped");
    assert.equal(reply.content, "b done");
  }));

// Lines a CLI prints that are no message are warned once per reason, not once per line.
test("CliHostRpc.JunkLinesAreWarnedOncePerReason", () =>
  withRpc(true, true, async (rig) => {
    rig.engine.logStart();
    const call = rig.send("hi");
    const process = await rig.process(0);
    await awaitRequests(process, "session/open", 1);
    for (const junk of ["a banner", "[1]", "another banner", "[2]"]) process.child.line(junk);
    rpcLine(process, rpcAnswer(withMethod(process, "session/open")[0].id, { text: "echo:hi" }));
    assert.ok(!(await call).body.error);
    assert.equal(warned(await rig.engine.logTake(), "dropped"), 2, "one warning for the lines that are not JSON and one for the elements that are not objects");
  }));
