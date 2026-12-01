// The library's hook routing: which agent a hook of the shared process reaches (lib/router.js), and the record a caller has
// (lib/relay.js with lib/router.js and lib/table.js).
// SPDX-License-Identifier: Apache-2.0
//
// The router keeps its state in the plugin's module world, so each case runs one script there against a fresh engine, as acp's
// cases do: no process, no session, only the text an agent is to the library. A case's script leaves its answer in
// globalThis.bvnCase as JSON.

import { test } from "node:test";
import assert from "node:assert/strict";

import { fixture, hostDouble, libraryFile, loadVendor, server, turn } from "./cli_server.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const FIRST_TICKET = "0123456789abcdef0123456789abcdef";
const SECOND_TICKET = "fedcba9876543210fedcba9876543210";

/** The prelude every router script starts with: the library's modules and the steps a case takes, named as the C++ rig named them. */
const PRELUDE = `
import * as router from "plugin:cli_host/lib/router.js";
import * as relay from "plugin:cli_host/lib/relay.js";
import * as table from "plugin:cli_host/lib/table.js";
import * as facts from "plugin:cli_host/lib/facts.js";
import * as transcript from "plugin:cli_host/lib/transcript.js";
const FIRST_TICKET = ${JSON.stringify(FIRST_TICKET)};
const SECOND_TICKET = ${JSON.stringify(SECOND_TICKET)};
const searchFrom = (caller, callId = "g1") => ({ hook: "tool", tool: "Grep", served_tool: "search", caller, call_id: callId });
const startOf = (ticket, callId) => ({ hook: "tool", tool: "Task", spawn: "general", spawn_prompt: "go " + ticket, call_id: callId,
  caller: "", args: { subagent_type: "general", prompt: "go " + ticket } });
const bind = (name, agent) => router.bind(name, agent);
const expectStart = (ticket, agent) => router.expect(ticket, { agent: "bvn_1", prompt: "a prompt" }, agent);
const routeRaw = (caller, callId = "g1") => router.route(searchFrom(caller, callId));
const route = (caller, callId = "g1") => { const a = routeRaw(caller, callId); return typeof a === "string" ? a : ""; };
const admits = (ticket, callId) => router.admitsSpawn(startOf(ticket, callId)) === true;
const proc = { handle: "process-1", calls: new Map() };
const done = (value) => { globalThis.bvnCase = JSON.stringify(value); };
`;

/** Runs @p body after the prelude in a fresh engine's module world and answers { said, logged }: the JSON it left and the log lines
 *  the engine wrote while it ran. */
async function playLogged(body) {
  const vendor = await loadVendor("hosted_echo_shared");
  hostDouble(vendor.engine);
  try {
    vendor.engine.logStart();
    const answer = await vendor.engine.script(PRELUDE + body);
    assert.equal(answer.error, undefined, answer.error);
    return { said: answer.value, logged: await vendor.engine.logTake() };
  } finally {
    vendor.engine.stop();
  }
}

/** Runs @p body after the prelude in a fresh engine's module world and answers the JSON it left. */
async function play(body) {
  return (await playLogged(body)).said;
}

// Two starts are admitted by their tickets, each for its own agent. While either is unbound, a caller no one has bound is not
// served; each bound caller reaches its own agent, and a caller bound once both starts are bound reaches the agent it was bound to.
test("CliHostRouter.UnknownCallersWaitUntilEveryAdmittedStartIsBound", async () => {
  const said = await play(`
expectStart(FIRST_TICKET, "FIRST");
expectStart(SECOND_TICKET, "SECOND");
const admitted = [admits(FIRST_TICKET, "u1"), admits(SECOND_TICKET, "u2")];
const steps = [];
steps.push(route("x1"));
bind("a2", "SECOND");
steps.push(route("x1"));
steps.push(route("a2"));
bind("a1", "FIRST");
steps.push(route("a1"));
bind("x1", "THIRD");
steps.push(route("x1"));
done({ admitted, steps });`);
  assert.deepEqual(said.admitted, [true, true]);
  assert.equal(said.steps[0], "", "an unbound caller was served while two admitted starts are unbound");
  assert.equal(said.steps[1], "", "the second agent's caller settled the first agent's start");
  assert.equal(said.steps[2], "SECOND");
  assert.equal(said.steps[3], "FIRST");
  assert.equal(said.steps[4], "THIRD", "a caller bound once every admitted start was bound was not served by the agent it was bound to");
});

// A caller no one has bound is not given to the agent of another call; bound, it is that agent's.
test("CliHostRouter.ACallerNoOneBoundIsAskedToCallAgainWhenNoTurnRuns", async () => {
  const said = await play(`
bind("call-first", "FIRST");
bind("call-second", "SECOND");
const before = route("caller-1");
bind("caller-1", "SECOND");
done({ before, after: route("caller-1", "g2") });`);
  assert.equal(said.before, "", "a caller nobody bound was given to the agent of another call");
  assert.equal(said.after, "SECOND");
});

// A conversation on a loopback mode names its own id as the caller of every hook it fires. Once the conversation's id is bound to
// the agent of the session that opened it, a hook naming that id reaches that agent and no other; a hook naming a conversation
// no one bound is refused, never handed to the agent of another session on the process.
test("CliHostRouter.LoopbackCallerReachesItsAgent", async () => {
  const said = await play(`
bind("call-1", "FIRST");
bind("call-2", "SECOND");
bind("conversation-x", "FIRST");
bind("conversation-y", "SECOND");
done({ x: route("conversation-x"), y: route("conversation-y", "g2"), z: route("conversation-z", "g3") });`);
  assert.equal(said.x, "FIRST");
  assert.equal(said.y, "SECOND");
  assert.equal(said.z, "", "a hook of a conversation no one bound was served");
});

// The router hands each hook to the agent of the call or the carried subagent it names, and refuses a served call that names
// neither, or names one no longer bound.
test("CliHostRouter.ServesEachCallItsOwnAgent", async () => {
  const said = await play(`
bind("call-A", "A");
bind("call-B", "B");
bind("caller-C", "C");
const first = [route("call-A"), route("call-B"), route("caller-C"), route(""), route("call-Z")];
router.unbind("call-A");
done({ first, after: [route("call-A"), route("call-B"), route("caller-C")] });`);
  assert.deepEqual(said.first, ["A", "B", "C", "", ""], "a call reached the wrong agent or an unnamed one was served");
  assert.deepEqual(said.after, ["", "B", "C"], "a call was served after its caller was unbound");
});

// A caller no one binds is asked to call again for the router's bound only: after it, its calls are refused as ones that cannot
// be served, so the model stops asking. The bound is the router's setting; a bound spent is a bound of 0.
test("CliHostRouter.ACallerNoOneBindsIsAskedToCallAgainOnlyForTheBound", async () => {
  const said = await play(`
bind("call-coordinator", "LEAD");
router.setCallAgainBound(30000);
const asked = [routeRaw("writer-1"), routeRaw("writer-1", "g2")];
router.setCallAgainBound(0);
done({ asked, spent: routeRaw("writer-1", "g3"), lead: route("call-coordinator") });`);
  assert.deepEqual(said.asked, [{ again: true }, { again: true }], "an unbound caller was not asked to call again before the bound");
  assert.equal(said.spent, "", "a caller no one bound was asked to call again past the bound");
  assert.equal(said.lead, "LEAD");
});

// A bound of zero is not "no bound": a caller no one binds is refused at once as one that cannot be served, and is never asked
// to call again.
test("CliHostRouter.AZeroBoundRefusesAnUnboundCallerAtOnce", async () => {
  const said = await play(`
bind("call-coordinator", "LEAD");
router.setCallAgainBound(0);
done({ raw: routeRaw("writer-1") });`);
  assert.equal(said.raw, "", "a caller no one bound was asked to call again under a bound of zero");
});

// A start is admitted by the ticket its request carries, as the whole of a ticket: a prompt that holds a longer run of
// hexadecimal digits that merely begins with the expected ticket is some other text and admits nothing.
test("CliHostRouter.ATicketAdmitsAStartOnlyAsAWholeTicket", async () => {
  const said = await play(`
expectStart(FIRST_TICKET, "first");
done({ longer: admits(FIRST_TICKET + "00", "w0"), whole: admits(FIRST_TICKET, "w1") });`);
  assert.equal(said.longer, false, "a longer run of digits that begins with the ticket admitted a start");
  assert.equal(said.whole, true, "the whole ticket did not admit its start");
});

const record = (agent, role, leads) => ({ agent, role, leads });

// A caller's agent, the role its session was opened for and whether that role leads other agents are one record, written by
// relay.bindCaller and read through the router: a coordinator's and an orchestrator's session lead, any other role does not, a
// caller bound to no agent still has its role, and the agent the router already answers for the name is the record's.
test("CliHostRouter.ACallerHasOneRecord", async () => {
  const said = await play(`
relay.bindCaller(proc, "c1", "AGENT-1", "coordinator");
relay.bindCaller(proc, "c2", "AGENT-2", "writer");
relay.bindCaller(proc, "c3", "", "worker");
relay.bindCaller(proc, "c4", "AGENT-4", "orchestrator");
done({ records: [router.recordOf("c1"), router.recordOf("c2"), router.recordOf("c3"), router.recordOf("c4"), router.recordOf("nobody")],
        agent: router.agentOf("c1") });`);
  assert.deepEqual(said.records, [record("AGENT-1", "coordinator", true), record("AGENT-2", "writer", false),
    record("", "worker", false), record("AGENT-4", "orchestrator", true), null]);
  assert.equal(said.agent, "AGENT-1", "the router's own answer for the name moved");
});

// A carried subagent is a caller with no slot on any process: it has a record like any caller, and ending it takes the record away.
test("CliHostRouter.ACarriedSubagentHasARecordAndNoSlot", async () => {
  const said = await play(`
relay.bindCaller(proc, "sub-1", "LEAD", "coordinator");
const during = { slot: table.findCall("sub-1") === null, record: router.recordOf("sub-1") };
relay.endCaller(proc, "sub-1");
done({ during, after: router.recordOf("sub-1") });`);
  assert.deepEqual(said.during, { slot: true, record: record("LEAD", "coordinator", true) });
  assert.equal(said.after, null);
});

// A call that runs on a process of its own is bound twice, under the slot's id and under the call's own id: both bindings give the
// same record, and ending one leaves the other.
test("CliHostRouter.TheTwoBindingsOfOneCallAgree", async () => {
  const said = await play(`
relay.bindCaller(proc, "once-call-1", "AGENT", "orchestrator");
relay.bindCaller(proc, "call-1", "AGENT", "orchestrator");
const both = [router.recordOf("once-call-1"), router.recordOf("call-1")];
relay.endCaller(proc, "once-call-1");
done({ both, slotAfter: router.recordOf("once-call-1"), callAfter: router.recordOf("call-1") });`);
  assert.deepEqual(said.both, [record("AGENT", "orchestrator", true), record("AGENT", "orchestrator", true)]);
  assert.equal(said.slotAfter, null);
  assert.deepEqual(said.callAfter, record("AGENT", "orchestrator", true));
});

// ---- the rig: calls served to agents, hooks dialled on the process's relay key -------------------------------------------------

/** The sentence the serve handler's open gives for the CLI's working directory (the library adds it to the system prompt). */
const WORKING_DIR_WORDS = "Your project is your working directory.";

const message = (role, content) => ({ role, content, text: content, segments: [] });

/** A vendor hook input: the tool, its input, the tool use id and the agent the CLI names. */
const vendorInput = (tool, args, id, agent) => JSON.stringify({ tool_name: tool, tool_input: args, tool_use_id: id, agent_id: agent });

/** An event of the call @p call. */
const eventOf = (call, name, fields = {}) => ({ ...fields, name, call });

/** Marks exactly the modes in @p modes proven in @p facts and every other mode unproven. */
function proveOnly(facts, modes) {
  for (const [name, mode] of Object.entries(facts.modes ?? {})) mode.served = modes.includes(name) ? "proven" : "unproven";
}

/** Whether a hook on a key got no allow: the relay answered it as refused, or gave no answer at all (the key is gone). */
async function hookRefused(hooked) {
  try {
    return printedOf(await hooked).allow !== true;
  } catch (failure) {
    return failure instanceof Error;  // the helper rejects when no answer came: the key is closed
  }
}

/** What the printed text of a hook is, as an object (an empty one when it is not JSON). */
function printedOf(answer) {
  try {
    const parsed = JSON.parse(answer.out);
    return parsed !== null && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * An engine with @p vendorName loaded on facts edited by @p edit; @p body gets the rig. The serve exit records every key the library
 * opens (`opens`) and every serve (`serves`) and answers `state.verdict` (an object, or a function of the frame); `state.refusal`
 * refuses the next opens with that text. `send(text, agentName, conversation)` posts a call served to an agent of that name (none
 * when empty) and answers the post's promise; `process(index)` the process the library started; `hook(index, input)` plays the CLI's
 * hook command on the key of process @p index.
 */
async function withServed(vendorName, edit, body, extra = {}) {
  const vendor = await loadVendor(vendorName, { edit, ...extra });
  const { engine } = vendor;
  const state = { verdict: { allow: true }, refusal: "", refuseUnsaid: false, opens: [], serves: [], ended: [], released: [] };
  engine.onExit("serve", (frame) => {
    if (frame.op === "open_key") {
      state.opens.push(frame);
      if (state.refusal) return { ok: false, refusal: state.refusal };
      if (state.refuseUnsaid) return { ok: false };
      return { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: WORKING_DIR_WORDS, server_name: "bvn", served: [] };
    }
    if (frame.op === "release") {
      state.released.push(frame.agent_name);
      engine.poke();
      return {};
    }
    if (frame.op === "end_calls") {
      state.ended.push(frame.agent_name);
      engine.poke();
      return {};
    }
    if (frame.op === "serve") {
      state.serves.push(frame);
      engine.poke();
      return typeof state.verdict === "function" ? state.verdict(frame) : state.verdict;
    }
    return {};
  });
  const children = [];
  const rig = {
    engine, vendor, state, children,
    async process(index) {
      while (children.length <= index) children.push(server(await engine.nextSpawn()));
      return children[index];
    },
    async send(text, agentName = "", conversation = "", messages = [message("user", text)]) {
      const token = agentName ? (await engine.agent(agentName)).token : undefined;
      const call = engine.post(turn(vendor, text, { conversation, messages }), token);
      call.catch(() => {});
      return { call };  // wrapped: an async function would otherwise wait for the post's own answer
    },
    hook: (index, input) => engine.hook(`run-key-${index + 1}`, input),
    serveCount: (count) => engine.changed(() => state.serves.length >= count, `${count} serve(s)`),
    /** The folder paths the plugin wrote so far. */
    writes: async () => (await engine.folderLog()).writes,
    /** The folder the library wrote system.md into: the session folder of the first process it started; empty when none. */
    async sessionDir() {
      const path = (await rig.writes()).find((one) => one.endsWith("/system.md"));
      return path ? path.slice(0, -"/system.md".length) : "";
    },
  };
  try {
    await body(rig);
  } finally {
    engine.stop();
  }
}

/** The made-up process of a one-process-per-call mode answers: a reply, the end of the turn, and it exits. */
function finishOnce(process, text) {
  process.say([{ name: "reply", text }, { name: "turn_end" }]);
  process.exit(0);
}

// Two calls overlap on one concurrent process, each offering its tools to an agent of its own. A tool call is served under its own
// call's agent and subject, routed by the relay key and the caller the hook names, never by whichever call began last.
test("CliHostServed.EveryToolCallIsServedUnderItsOwnCallsSubject", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call: first } = await rig.send("call-one", "first");
    const { call: second } = await rig.send("call-two", "second");
    const process = await rig.process(0);
    await process.awaitLines(2);
    const named = [[process.callOf("call-one"), "first"], [process.callOf("call-two"), "second"]];
    assert.ok(named.every(([id]) => id), "the calls were not both opened on the process");
    for (const [id, agent] of named) {
      const printed = printedOf(await rig.hook(0, vendorInput("Grep", { pattern: `p-${id}` }, `t-${id}`, id)));
      assert.equal(printed.allow, true, `${agent}: ${JSON.stringify(printed)}`);
    }
    await rig.serveCount(2);
    for (const [id, agent] of named) {
      const found = rig.state.serves.find((one) => one.call_id === `t-${id}`);
      assert.ok(found, `the hook of ${id} never reached the serve handler`);
      assert.equal(found.agent_name, agent, `the call ${id} is not served under its own agent`);
      assert.equal(found.caller, id, `the call ${id} is not served under the subject its hook named`);
      assert.equal(found.key, "run-key-1");
      assert.equal(found.served_tool, "search");
      assert.equal(found.args.text, `p-${id}`);
    }
    for (const [id] of named) {
      process.say([eventOf(id, "tool_seen", { tool: "Grep", call_id: `t-${id}`, caller: id })]);
      process.answer(id, `done ${id}`);
    }
    const replies = [(await first).body, (await second).body];
    for (const reply of replies) assert.ok(!reply.error, reply.error);
  }));

// A served command goes through the relay: the library opens the process's key with the tools the vendor's facts serve, the
// command's hook reaches the serve handler as a command form naming its caller and its line, and the hook is allowed.
test("CliHostServed.RelayConfIsWrittenAndACommandRunsThroughIt", () =>
  withServed("hosted_echo", (facts) => { facts.tools.Bash = { form: "command", shell: "argv", tell: "serve.tell_command" }; }, async (rig) => {
    rig.state.verdict = { allow: true, ticket: "ticket-1", run_line: "bvn_relay run ticket-1", args: { command: ["bvn_relay", "run", "ticket-1"] } };
    const { call } = await rig.send("ping", "runner");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const id = process.callOf("ping");
    assert.ok(id);
    assert.equal(rig.state.opens.length, 1, "the process's key was not opened with the vendor's served facts");
    assert.equal(rig.state.opens[0].tools.command?.shell, "argv", "the command form was not offered to the serve handler");
    const printed = printedOf(await rig.hook(0, vendorInput("Bash", { command: "make all" }, "u1", id)));
    assert.equal(printed.allow, true, JSON.stringify(printed));
    await rig.serveCount(1);
    const served = rig.state.serves[0];
    assert.equal(served.agent_name, "runner");
    assert.equal(served.form, "command");
    assert.equal(served.served_tool, "run");
    assert.equal(served.args.line, "make all");
    assert.equal(served.caller, id, "under the subject the hook named");
    process.say([eventOf(id, "tool_seen", { tool: "Bash", call_id: "u1", caller: id })]);
    process.answer(id, "built");
    assert.ok(!(await call).body.error);
  }));

// The process's relay key is registered with the host while the call runs and reaches the child through its environment; a tool
// call the hook decided passes the stream check and reaches the call's agent.
test("CliHostServed.SessionIsRegisteredWithTheHost", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("ping", "agent-ping");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const id = process.callOf("ping");
    assert.ok(id);
    assert.deepEqual(rig.state.opens.map((one) => one.key), ["run-key-1"], "the library opened no relay key for the process");
    assert.ok(Object.values(process.child.env).includes("run-key-1"), "the child is started without the session key in its environment: " + JSON.stringify({ env: process.child.env, argv: process.child.argv, folder: process.child.folder, opens: rig.state.opens }));
    assert.equal(rig.state.opens[0].plugin, rig.vendor.id, "the key is not registered with the host for the plugin that runs the child");
    const printed = printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "needle" }, "c1", id)));
    assert.equal(printed.allow, true, JSON.stringify(printed));
    process.say([eventOf(id, "tool_seen", { tool: "Grep", call_id: "c1", caller: id })]);
    process.answer(id, "echo: ping");
    const reply = (await call).body;
    assert.ok(!reply.error, reply.error);
    assert.equal(reply.content, "echo: ping");
    await rig.serveCount(1);
    assert.equal(rig.state.serves[0].agent_name, "agent-ping", "the hook did not reach the call's agent");
  }));

// A native tool call the stream shows that no hook decided fails the call, naming the tool.
test("CliHostServed.ToolCallNoHookDecidedFailsTheCall", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("ping", "agent-ping");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const id = process.callOf("ping");
    assert.ok(id);
    process.say([eventOf(id, "tool_seen", { tool: "Grep", call_id: "c1", caller: id })]);
    process.answer(id, "echo: ping");
    const reply = (await call).body;
    assert.ok(reply.error, "a tool no hook decided did not fail the call");
    assert.ok(reply.error.includes("without Beethoven deciding it"), reply.error);
    assert.ok(reply.error.includes("Grep"), reply.error);
  }));

// A served process starts its CLI in the stage root, the working directory the CLI's paths are checked against, not in the session
// folder itself.
test("CliHostServed.AServedServerStartsInTheStageRoot", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("ping", "agent-ping");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const id = process.callOf("ping");
    const session = await rig.sessionDir();
    assert.ok(session, "the library wrote no system prompt for the process");
    assert.ok(process.child.folder, "the process was started with no working directory");
    assert.notEqual(process.child.folder, session, "the process starts in the session folder, not in the stage root");
    process.answer(id, "done");
    assert.ok(!(await call).body.error);
  }));

// The relay key of a call on the one-process mode reaches the child through its environment and is registered with the host while
// the child runs.
test("CliHostServed.TextModeSessionKeyReachesTheChild", () =>
  withServed("hosted_echo", (facts) => proveOnly(facts, ["text"]), async (rig) => {
    const { call } = await rig.send("ping");
    const process = await rig.process(0);
    assert.deepEqual(rig.state.opens.map((one) => one.key), ["run-key-1"], "the library opened no relay key for the process");
    assert.ok(Object.values(process.child.env).includes("run-key-1"), "the key does not reach the child through its environment");
    finishOnce(process, "echo: ping");
    assert.ok(!(await call).body.error);
  }));

// A served mode starts its CLI in the session's stage root: the CLI checks a path against the one the model named before its hook
// runs, so the paths the model names have to be stage paths. The one-process mode is one such mode.
test("CliHostServed.TheWorkingDirectoryIsTheStageRoot", () =>
  withServed("hosted_echo", (facts) => proveOnly(facts, ["text"]), async (rig) => {
    const { call } = await rig.send("ping");
    const process = await rig.process(0);
    const session = await rig.sessionDir();
    assert.ok(session);
    assert.ok(process.child.folder);
    assert.notEqual(process.child.folder, session, "the CLI starts in the session folder, not the stage root");
    finishOnce(process, "pong");
    assert.ok(!(await call).body.error);
  }));

// A verdict that never comes: the hook ends as the relay's own failure answer at the hook's clock, and the library holds no waiter
// for it, so the next hook on the key is served. The serve handler's `serve` is held until the case releases it.
test("CliHostServed.AVerdictThatNeverComesEndsTheHookAtTheHooksClock", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("ping", "agent-ping");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const id = process.callOf("ping");
    rig.engine.holdServes();
    const stuck = rig.hook(0, vendorInput("Grep", { pattern: "a" }, "h1", id));
    stuck.catch(() => {});
    await rig.engine.changed(() => rig.engine.held.length >= 1, "the serve never reached the serve handler");
    await rig.engine.awaitTimers(1);
    rig.engine.advance(35000);
    const answer = await stuck;
    assert.ok(!answer.out.includes('"allow":true'), answer.out);
    rig.engine.releaseServes();
    assert.equal(printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "b" }, "h2", id))).allow, true,
      "the next hook on the key was not served: a waiter of the earlier one is left");
    process.say([eventOf(id, "tool_seen", { tool: "Grep", call_id: "h2", caller: id })]);
    process.answer(id, "done");
    assert.ok(!(await call).body.error);
  }));

// ---- held permission requests, on hosted_scripted framed in JSON-RPC ---------------------------------------------------------------
// The fixture's cliLine reads a request whose method is session/request_permission as the event {name: "permission", ...params.fields}
// with no reply, and its cliHookReply words a decision of a permission hook as {reply: {result: {allow, reason}}}. The serve exit
// holds a permit until the case releases it.

/** hosted_scripted with its server and conversation modes framed in JSON-RPC. */
function frameInRpc(facts) {
  for (const mode of ["server", "conversation"]) {
    facts.modes[mode].framing = "jsonrpc";
    facts.modes[mode].jsonrpc_version = true;
  }
}

/** One line of a JSON-RPC process: a request of the CLI asking permission for a search, naming @p caller. */
const permissionRequest = (id, caller, more = {}) => JSON.stringify({
  jsonrpc: "2.0", id, method: "session/request_permission",
  params: { fields: { hook: "permission", tool: "Grep", served_tool: "search", served_args: { text: "a", path: "" }, rewrite_key: "path",
    args: { pattern: "a" }, caller, ...more } },
});

/** The response of the process to the request @p open, answering @p text. */
const openResponse = (open, text) => JSON.stringify({ jsonrpc: "2.0", id: open.id, result: { text } });

/** The session/open request the process received for the call whose opening is @p text; undefined when none. */
const openRequestOf = (process, text) =>
  process.lines().find((line) => line && typeof line === "object" && line.method === "session/open" && String(line.params?.text ?? "").endsWith(text));

/** The responses the process received under request id @p id (a response holds no method). */
const answersTo = (process, id) => process.lines().filter((line) => line && typeof line === "object" && line.id === id && line.method === undefined);

/**
 * hosted_scripted with JSON-RPC modes and one call, opened and waiting. The serve exit holds each permit until `release()`;
 * `held` counts the permits that reached it. @p body gets the rig, the call and the process, and the open request.
 */
async function withHeld(conversation, body) {
  await withServed("hosted_scripted", frameInRpc, async (rig) => {
    const permits = { held: 0, release: null, gate: null, frames: [] };
    permits.gate = new Promise((resolve) => { permits.release = resolve; });
    rig.engine.onExit("serve", (frame) => {
      if (frame.op === "open_key") return { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [] };
      if (frame.op === "permit") {
        permits.held += 1;
        permits.frames.push(frame);
        rig.engine.poke();
        return permits.gate.then(() => ({ allow: true }));
      }
      return { allow: true };
    });
    const { call } = await rig.send("ping", "agent-ping", conversation);
    const process = await rig.process(0);
    await process.awaitLines(2);
    const open = openRequestOf(process, "ping");
    assert.ok(open, "no session/open reached the process: " + JSON.stringify(process.lines()).slice(0, 800));
    const awaitHeld = (count) => rig.engine.changed(() => permits.held >= count, "the decision never reached the serve handler");
    await body({ rig, call, process, open, permits, awaitHeld, id: open.params.call });
  });
}

// A request that needs a decision does not stop the reader and is not answered at once: its answer is written later, once, under
// the request's own id, when the decision is made.
const heldThenAnswered = (conversation) => () =>
  withHeld(conversation, async ({ call, process, open, permits, awaitHeld, id }) => {
    process.child.line(permissionRequest(77, id));
    await awaitHeld(1);
    assert.equal(answersTo(process, 77).length, 0, "the request is held, not answered on the reader thread");
    permits.release();
    await process.child.awaitStdin(() => answersTo(process, 77).length > 0);
    const answered = answersTo(process, 77);
    assert.equal(answered.length, 1, "written once");
    assert.equal(answered[0].result?.allow, true, JSON.stringify(answered[0]));
    process.child.line(openResponse(open, "done"));
    assert.ok(!(await call).body.error);
  });

test("CliHostServed.HeldRequestAnsweredLater", heldThenAnswered(""));
test("CliHostServedConversation.HeldRequestAnsweredLater", heldThenAnswered("agent-1#1"));

// While a request is held, the reader goes on: another call on the same process is read to its end.
test("CliHostServed.ReaderGoesOnWhileARequestIsHeld", () =>
  withHeld("", async ({ rig, call, process, open, permits, awaitHeld, id }) => {
    process.child.line(permissionRequest(77, id));
    await awaitHeld(1);
    const { call: other } = await rig.send("second call", "agent-second");
    await process.awaitLines(3);
    const otherOpen = openRequestOf(process, "second call");
    assert.ok(otherOpen);
    process.child.line(openResponse(otherOpen, "second done"));
    const reply = (await other).body;
    assert.ok(!reply.error, "the second call was never read to its end while the request was held: " + reply.error);
    assert.equal(answersTo(process, 77).length, 0, "the held request is still unanswered");
    permits.release();
    await process.child.awaitStdin(() => answersTo(process, 77).length > 0);
    process.child.line(openResponse(open, "first done"));
    assert.ok(!(await call).body.error);
  }));

// A request held past the hook's clock is answered as refused.
test("CliHostServed.HeldRequestPastItsDeadlineIsAnsweredRefused", () =>
  withHeld("", async ({ rig, call, process, open, permits, awaitHeld, id }) => {
    const timers = rig.engine.timers.length;
    process.child.line(permissionRequest(77, id));
    await awaitHeld(1);
    assert.equal(answersTo(process, 77).length, 0, "nothing is answered before the decision or its deadline");
    await rig.engine.awaitTimers(timers + 1);
    rig.engine.advance(35000);
    await process.child.awaitStdin(() => answersTo(process, 77).length > 0);
    const answered = answersTo(process, 77);
    assert.equal(answered.length, 1);
    assert.notEqual(answered[0].result?.allow, true, "refused: " + JSON.stringify(answered[0]));
    permits.release();
    process.child.line(openResponse(open, "done"));
    assert.ok(!(await call).body.error);
  }));

// A request still held when the process ends is dropped: nothing is written for it.
test("CliHostServed.HeldRequestStillHeldWhenTheServerEndsIsDropped", () =>
  withHeld("", async ({ rig, call, process, permits, awaitHeld, id }) => {
    rig.engine.logStart();
    process.child.line(permissionRequest(78, id));
    await awaitHeld(1);
    assert.equal(answersTo(process, 78).length, 0, "held");
    process.exit(0);
    await call.catch(() => {});
    permits.release();
    await rig.engine.ask("account", "status", {});
    assert.equal(answersTo(process, 78).length, 0);
    const logged = await rig.engine.logTake();
    assert.equal(logged.filter((line) => line.includes("[WARN ") && line.includes("could not be written")).length, 0, "a write was even tried");
  }));

// A request still held when its own call ends is dropped: nothing is written for it afterwards.
test("CliHostServed.HeldRequestIsDroppedWhenItsCallEnds", () =>
  withHeld("", async ({ rig, call, process, open, permits, awaitHeld, id }) => {
    process.child.line(permissionRequest(78, id));
    await awaitHeld(1);
    process.child.line(openResponse(open, "done"));
    assert.ok(!(await call).body.error);
    permits.release();
    await rig.engine.ask("account", "status", {});
    assert.equal(answersTo(process, 78).length, 0, "an answer was written for a request whose call had ended");
  }));

// ---- the CLI's own settings folders (the open's frame names them: the build that adds `settings_folders` to open_key) ----------------

// A served CLI loads settings of its own from some folders of its working directory, which is the stage root: the library hands the
// serve handler the vendor's settings folders when it opens the key, so a start whose stage root already holds one is refused before
// anything runs. (The refusal itself is the serve handler's.)
test("CliHostServed.AServedStartIsRefusedWhenTheStageRootHoldsTheCliSettingsFolder_TheHandlerIsToldTheFolders", () =>
  withServed("hosted_echo", (facts) => { proveOnly(facts, ["text"]); facts.settings_folders = [".claude"]; }, async (rig) => {
    const { call } = await rig.send("ping");
    const process = await rig.process(0);
    assert.equal(rig.state.opens.length, 1);
    assert.deepEqual(rig.state.opens[0].settings_folders, [".claude"], "the serve handler was not told which folders the CLI loads settings from");
    finishOnce(process, "pong");
    await call;
  }));

// A serve handler that refuses the open (the stage root holds the folder): the call fails, names the folder, starts nothing.
test("CliHostServed.AServedStartIsRefusedWhenTheStageRootHoldsTheCliSettingsFolder_AHandlerThatRefusesTheOpen", () =>
  withServed("hosted_echo", (facts) => { proveOnly(facts, ["text"]); facts.settings_folders = [".claude"]; }, async (rig) => {
    rig.state.refusal = "the stage root holds the CLI's settings folder .claude";
    const { call } = await rig.send("ping");
    const reply = (await call).body;
    assert.ok(reply.error, "the call was left without an error on a start the serve handler refused");
    assert.ok(reply.error.includes(".claude"), reply.error);
    assert.equal(rig.engine.spawned(), 0, "the CLI was started in a stage root that holds its settings folder");
  }));

// A CLI that loads settings of its own from folders of its working directory is started in the stage root, so the files the plugin
// returned for those folders sit under the stage root, where the CLI looks for them. A file for any other place stays in the session
// folder, beside the prompt. The fixture's start plan writes `.agents/hooks.json` and `.agents/agents/coordinator.md` besides system.md.
test("CliHostServed.TheFilesForTheCliSettingsFoldersLandUnderItsWorkingDirectory", () =>
  withServed("hosted_scripted", (facts) => {
    proveOnly(facts, ["text"]);
    facts.settings_folders = [".agents"];
    delete facts.process; // the text mode of a plugin with a process block is refused
  }, async (rig) => {
    const { call } = await rig.send("ping");
    const process = await rig.process(0);
    const stage = "/ram/served/run-key-1/project";
    const session = await rig.sessionDir();
    assert.ok(session);
    const writes = await rig.writes();
    assert.ok(writes.includes(`${stage}/.agents/hooks.json`), "the CLI starts in the stage root and finds no hooks there: " + JSON.stringify(writes));
    assert.ok(writes.includes(`${stage}/.agents/agents/coordinator.md`));
    assert.ok(!writes.includes(`${session}/.agents/hooks.json`), "the settings folder was written beside the stage");
    assert.ok(writes.includes(`${session}/system.md`), "a file outside every settings folder moved with them");
    assert.ok(!writes.includes(`${stage}/system.md`));
    assert.equal((await rig.engine.folderRead(`${stage}/.agents/hooks.json`)).text, "HOOKS-TEXT");
    finishOnce(process, "pong");
    await call;
  }));

// A served process is started with what its relay key's open answered: in the stage folder, with the hook command the CLI runs for
// each tool call in the request the vendor reads.
test("CliHostServed.AServedProcessStartsWithTheHookSettingsTheOpenGave", () =>
  withServed("hosted_echo", (facts) => proveOnly(facts, ["text"]), async (rig) => {
    const { call } = await rig.send("ping");
    const process = await rig.process(0);
    const session = await rig.sessionDir();
    assert.ok(session);
    assert.notEqual(process.child.folder, session, "the process was not started in the stage folder the open gave");
    const request = JSON.parse((await rig.engine.folderRead(`${session}/request.json`)).text);
    const hook = request.relay?.hook;
    assert.ok(Array.isArray(hook) && hook.length > 0, "the request carries no hook command: " + JSON.stringify(request));
    assert.equal(hook[0], "/opt/bvn/bvn_relay");
    finishOnce(process, "pong");
    assert.ok(!(await call).body.error);
  }));

// An init event that lists tools: the tools the vendor's table serves pass quietly, and a tool the table does not name is noted by
// name, and the call goes on to its reply in both cases.
for (const [name, tools, noted] of [["AToolTheTableServesPassesQuietly", ["Grep", "Spawn"], false],
                                    ["AToolTheTableDoesNotNameIsNotedByName", ["Frobnicator"], true]]) {
  test(`CliHostServed.InitToolsChecked_${name}`, () =>
    withServed("hosted_echo_shared", undefined, async (rig) => {
      rig.engine.logStart();
      const { call } = await rig.send("listed");
      const process = await rig.process(0);
      await process.awaitLines(1);
      const id = process.callOf("listed");
      process.say([eventOf(id, "init", { tools })]);
      process.answer(id, "ok");
      const reply = (await call).body;
      assert.ok(!reply.error, reply.error);
      const logged = (await rig.engine.logTake()).join("\n");
      assert.equal(logged.includes(tools[0]), noted, noted ? "a tool the table does not name was not noted" : "a tool the table serves was noted as unserved");
    }));
}

// A stopped carried subagent's calls are refused with the stop tell, and that refusal is the only thing that can end it: the CLI's
// own interrupt would end every subagent in the process. So the tell says plainly to halt, make no more tool calls, end the turn and
// wait. The tell is read out of the library's product prompt file.
test("CliHostServed.TheStopTellSaysToHaltAndStandBy", () => {
  const xml = libraryFile("prompts/system/cli_host.en.xml");
  const section = xml.indexOf('id="cli_host.stopped"');
  assert.ok(section >= 0, "the library's prompts hold no stop tell");
  const open = xml.indexOf("<p>", section);
  const close = xml.indexOf("</p>", open);
  assert.equal(xml.slice(open + 3, close),
    "*HALT PLEASE AND STANDBY.* Beethoven has stopped this work. Make no more tool calls and start nothing new. End your turn now with " +
    "one short line, and wait for Beethoven's next message.");
});

// A request stopped before the host reported the subagent it started leaves an unbound entry. If the host's line naming the subagent
// does not come within the stop bound, the entry ends; a caller no one has bound is still never given to any agent, and stays unowned
// until a start names it.
test("CliHostServed.AStoppedRequestsUnboundEntryEndsAndTheCallerStaysUnownedUntilAStartNamesIt", async () => {
  const said = await play(`
expectStart(FIRST_TICKET, "CHAT");
const admitted = admits(FIRST_TICKET, "u1");
router.stop(FIRST_TICKET, "CHAT", 0);
const first = route("w1");
const second = route("w1", "g2");
expectStart(SECOND_TICKET, "OTHER");
const admittedSecond = admits(SECOND_TICKET, "u2");
bind("w1", "OTHER");
done({ admitted, first, second, admittedSecond, named: route("w1", "g3"), none: route("", "g4") });`);
  assert.equal(said.admitted, true, "the start carrying the ticket was not admitted");
  assert.equal(said.first, "", "the stopped subagent's first call was served");
  assert.equal(said.second, "", "a caller no one has bound was given to an agent after the stop bound");
  assert.equal(said.admittedSecond, true);
  assert.equal(said.named, "OTHER", "a start that names the caller did not give it its agent");
  assert.equal(said.none, "", "a hook naming no caller was given an agent");
});

// A relay key ends with its process: the host allows a plugin a bounded number of open keys, so every process that exited must have
// given its key back. A hook on the key of a process that exited is refused.
test("CliHostServed.AServedProcessThatExitedLeavesNoRelayKeyOpen", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("call-one");
    const process = await rig.process(0);
    await process.awaitLines(1);
    assert.deepEqual(rig.state.opens.map((one) => one.key), ["run-key-1"]);
    process.exit(0);
    await call.catch(() => {});
    await rig.engine.ask("account", "status", {});
    assert.ok(await hookRefused(rig.hook(0, vendorInput("Grep", { pattern: "late" }, "late", ""))), "a hook on the key of a process that exited was allowed");
    assert.equal(rig.state.serves.length, 0, "a hook on the key of a process that exited reached the serve handler");
  }));

// A start that fails after its relay key was opened gives the key back: the host's bound on open keys is not spent by starts that
// never ran.
test("CliHostServed.AFailedStartLeavesNoRelayKeyOpen", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    rig.engine.refuseNextSpawn("the program could not be started");
    const { call } = await rig.send("call-one");
    const reply = (await call).body;
    assert.ok(reply.error, "the call was left without an error on a start that failed");
    await rig.engine.ask("account", "status", {});
    assert.equal(rig.state.opens.length, 1, "the start opened no relay key before it failed");
    assert.ok(await hookRefused(rig.hook(0, vendorInput("Grep", { pattern: "late" }, "late", ""))), "a hook on the key of the start that failed was allowed");
  }));

// A hook is read with the state the plugin's last open and last read left: a hook after a call's open sees that open, and one after
// a line the server wrote for the call sees that line's reading. The fixture's cliHook copies its state into the served arguments as
// `saw_state`; its open stores the call as `opened` and a line carrying a `mark` stores it as `read` (and writes {"after_read": mark}
// to the process).
test("CliHostServed.AHookIsReadWithTheStateTheLastOpenAndReadLeft", () =>
  withServed("hosted_scripted", undefined, async (rig) => {
    const { call } = await rig.send("ping", "agent-ping");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const id = process.callOf("ping");
    assert.ok(id);
    assert.equal(printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "a" }, "h1", id))).allow, true);
    await rig.serveCount(1);
    assert.equal(rig.state.serves[0].args.saw_state?.opened, id,
      "the hook was read with the state the start left, not the one the call's open left: " + JSON.stringify(rig.state.serves[0].args));
    process.child.line(JSON.stringify({ events: [eventOf(id, "reply_delta", { text: "x" })], mark: "read-1" }));
    await process.awaitLines(2);
    assert.equal(printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "b" }, "h2", id))).allow, true);
    await rig.serveCount(2);
    assert.equal(rig.state.serves[1].args.saw_state?.read, "read-1", "the hook was read with a state from before the server's last line");
    process.say([eventOf(id, "tool_seen", { tool: "Grep", call_id: "h1", caller: id }), eventOf(id, "tool_seen", { tool: "Grep", call_id: "h2", caller: id })]);
    process.answer(id, "done");
    assert.ok(!(await call).body.error);
  }));

// ---- the key's clocks: the hook clock, the held ceiling and the relay the open is given ---------------------------------------------

/** One plain call on @p rig (its agent offers its tools), waited until the process is up; answers the process. */
async function startPlainCall(rig) {
  const { call } = await rig.send("ping", "agent-ping");
  call.catch(() => {});
  const process = await rig.process(0);
  await process.awaitLines(1);
  return process;
}

/** The vendor's start request (the request.json of the process's session folder), the relay's conf the hook command names and the
 *  whole seconds the start was given as the hook clock (-1 when none). */
async function startOf(rig) {
  const session = await rig.sessionDir();
  assert.ok(session, "the start wrote no session folder");
  const request = JSON.parse((await rig.engine.folderRead(`${session}/request.json`)).text);
  const hook = request.relay?.hook ?? [];
  const confPath = hook[hook.indexOf("--conf") + 1];
  assert.ok(confPath, "the start's hook command names no conf: " + JSON.stringify(request.relay));
  const conf = JSON.parse((await rig.engine.folderRead(confPath)).text);
  return { request, conf, clock: typeof request.relay?.hook_timeout_s === "number" ? request.relay.hook_timeout_s : -1 };
}

/** The key's two numbers after a plain call on a vendor whose facts @p edit changed: the hook clock the CLI's start was given and
 *  the ceiling the relay wrote into the conf. */
async function clocksUnder(edit) {
  let clocks;
  await withServed("hosted_echo_shared", edit, async (rig) => {
    await startPlainCall(rig);
    const started = await startOf(rig);
    clocks = [started.clock, started.conf.held_ceiling_s, started.conf.hook_timeout_s];
  });
  return clocks;
}

/** A hook held at the serve exit: the verdict timer's delay is read from the timers the library set. */
async function holdOneHook(rig, process, hookMs) {
  const id = process.callOf("ping");
  rig.engine.holdServes();
  const before = rig.engine.timers.length;
  const hooked = rig.hook(0, vendorInput("Grep", { pattern: "a" }, "h1", id));
  hooked.catch(() => {});
  await rig.engine.changed(() => rig.engine.held.length >= 1, "the serve never reached the serve handler");
  await rig.engine.awaitTimers(before + 1);
  assert.ok(rig.engine.timers.slice(before).some((timer) => timer.delay_ms === hookMs), "the verdict timer is not the hook clock: " + JSON.stringify(rig.engine.timers.slice(before)));
  return { id, hooked };
}

// Pin: a key of a process that carries no coordinator keeps the hook clock everywhere: the CLI's start is given the hook clock, the
// relay's ceiling for the key is that clock, and the verdict timer is that clock.
test("CliHostServed.AnOrdinaryKeyKeepsTheHookClockAtEveryClock", () =>
  withServed("hosted_echo", undefined, async (rig) => {
    const process = await startPlainCall(rig);
    const { conf, clock } = await startOf(rig);
    assert.equal(conf.held_ceiling_s, conf.hook_timeout_s, "an ordinary key was given a ceiling above the hook clock");
    assert.equal(clock, conf.hook_timeout_s, "the CLI's own hook clock is not the hook clock");
    const { id } = await holdOneHook(rig, process, conf.hook_timeout_s * 1000);
    rig.engine.releaseServes();
    process.answer(id, "done");
  }));

// A key of a process that carries a coordinator is given the held ceiling: the relay writes it into the conf and the CLI's own hook
// clock is that ceiling, which is not under the hook clock. The verdict timer stays the hook clock, so an ordinary call keeps its guard.
test("CliHostServed.ACoordinatorsKeyIsGivenTheCeilingAndItsVerdictTimerStaysTheHookClock", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const process = await startPlainCall(rig);
    const { conf, clock } = await startOf(rig);
    assert.ok(conf.hook_timeout_s < conf.held_ceiling_s, `the key that can carry a coordinator was not opened as held: ${JSON.stringify(conf)}`);
    assert.equal(conf.held_ceiling_s, 600, "the fixture's hook_timeout_max_s is 600");
    assert.equal(clock, 600, "the CLI's own hook clock is not the key's ceiling");
    const { id, hooked } = await holdOneHook(rig, process, conf.hook_timeout_s * 1000);
    rig.engine.advance((conf.hook_timeout_s + 5) * 1000);
    assert.ok(await hookRefused(hooked), "an ordinary call was not refused at the hook clock");
    rig.engine.releaseServes();
    process.answer(id, "done");
  }));

// A key opened for a process that only hosts subagents, which a coordinator may join later, is held too: it can carry a
// coordinator, so it is opened with the ceiling and the CLI's own clock is that ceiling.
test("CliHostServed.AKeyOfAProcessThatOnlyHostsSubagentsIsGivenTheCeilingToo", () =>
  withServed("hosted_echo_host", undefined, async (rig) => {
    await startPlainCall(rig);
    const { conf, clock } = await startOf(rig);
    assert.equal(conf.held_ceiling_s, 600, "the host's key was not opened as held");
    assert.equal(clock, 600, "the host's start was not given the ceiling as its CLI's hook clock");
  }));

// The ceiling is read from the facts of the mcp block: the most the setting allows, under the longest hook timeout the CLI takes less
// its start margin, and never under the hook clock. A block that names no longest takes the whole setting.
test("CliHostServed.TheCeilingIsReadFromTheMcpFactsAndNeverUnderTheHookClock", async () => {
  const margined = await clocksUnder((facts) => { facts.mcp.hook_timeout_max_s = 120; facts.mcp.hook_start_margin_s = 5; });
  assert.equal(margined[1], 115, "the ceiling is not the CLI's longest less its start margin");
  assert.equal(margined[0], 115);
  const unnamed = await clocksUnder((facts) => { delete facts.mcp.hook_timeout_max_s; });
  assert.equal(unnamed[1], 3600, "a CLI that names no longest was not given the whole setting");
  const hookClock = (await clocksUnder(undefined))[2];
  assert.ok(hookClock > 1);
  const short = await clocksUnder((facts) => { facts.mcp.hook_timeout_max_s = hookClock - 1; facts.mcp.hook_start_margin_s = 0; });
  assert.equal(short[1], hookClock, "the ceiling fell under the hook clock");
  assert.equal(short[0], hookClock);
});

// Every open on a served process is given the process's relay, as the old engine gave every served session its relay: the hook
// command and its clock the start was given, and the stage folder the process works in.
test("CliHostServed.AnOpenOnAServedProcessIsGivenItsRelay", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("ping", "agent-ping");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const id = process.callOf("ping");
    const { request } = await startOf(rig);
    assert.ok(request.relay && request.relay.hook, "the start was given no relay: " + JSON.stringify(request));
    const open = process.lines().find((line) => line && typeof line === "object" && line.open === id);
    assert.ok(open, "the call's open line was not written");
    assert.ok(open.relay && typeof open.relay === "object", "the open on a served process was given no relay: " + JSON.stringify(open));
    assert.deepEqual(open.relay.hook, request.relay.hook, "the open's hook command is not the process's");
    assert.equal(open.relay.hook_timeout_s, request.relay.hook_timeout_s);
    assert.ok(open.relay.cwd, "the open's relay names no stage folder: " + JSON.stringify(open.relay));
    process.answer(id, "done");
    assert.ok(!(await call).body.error);
  }));

// ---- what a hook is given and what the serve handler is asked of it ------------------------------------------------------------------

/** The call "ping" of the agent @p agent (none when empty), opened on the vendor's process: { call, process, id }. */
async function openPing(rig, agent = "agent-ping") {
  const { call } = await rig.send("ping", agent);
  call.catch(() => {});
  const process = await rig.process(0);
  await process.awaitLines(1);
  const id = process.callOf("ping");
  assert.ok(id, "the call was not opened on the process");
  return { call, process, id };
}

/** The CLI reports the tool calls @p seen ({ tool, call_id }) it ran for the call, answers the call, and the call ends. */
async function endPing(open, seen) {
  open.process.say(seen.map((one) => eventOf(open.id, "tool_seen", { tool: one.tool, call_id: one.call_id, caller: open.id })));
  open.process.answer(open.id, "done");
  const reply = (await open.call).body;
  assert.ok(!reply.error, reply.error);
}

/** The words of the library's prompt section @p id; empty when the file holds no such section. */
function libraryPromptWords(id) {
  const xml = libraryFile("prompts/system/cli_host.en.xml");
  const section = xml.indexOf(`id="${id}"`);
  if (section < 0) return "";
  const open = xml.indexOf("<p>", section);
  const close = open < 0 ? -1 : xml.indexOf("</p>", open);
  return close < 0 ? "" : xml.slice(open + 3, close);
}

// A mode with an after-tool channel gives the key of its process an after-tool channel: the serve handler is told so when the key is opened.
test("CliHostServed.AnAfterToolModeGivesItsKeyAnAfterToolChannel", () =>
  withServed("hosted_echo_shared", (facts) => { facts.modes.server.after_tool = true; }, async (rig) => {
    const open = await openPing(rig);
    assert.equal(rig.state.opens.length, 1, "the process's key was not opened with the vendor's served facts");
    assert.ok(rig.state.opens[0].after_tool, "the key of a mode with an after-tool channel was opened without one");
    await endPing(open, []);
  }));

// A mode whose CLI edits a file it never read tells the key of its process so: the serve handler serves such an edit without asking
// for a read first.
test("CliHostServed.AModeThatEditsWithoutReadingTellsItsKeySo", () =>
  withServed("hosted_echo_shared", (facts) => { facts.modes.server.no_read_before_edit = true; }, async (rig) => {
    const open = await openPing(rig);
    assert.equal(rig.state.opens[0].no_read_before_edit, true, "the key of a mode that edits without reading was not told so");
    await endPing(open, []);
  }));

// The shell a key's hook line is built for is the one of the mode the process is served by, not the shell the vendor's mcp block
// names: the serve handler is told the mode's.
test("CliHostServed.TheHookShellIsTheModesOwn", () =>
  withServed("hosted_echo_shared", (facts) => { facts.modes.server.hook_shell = "posix_sh"; facts.mcp.hook_shell = "cmd"; }, async (rig) => {
    const open = await openPing(rig);
    assert.equal(rig.state.opens[0].hook_shell, "posix_sh", "the key was opened with another mode's hook shell");
    await endPing(open, []);
  }));

// A served call of a session that has a folder of its own is served in that folder: the CLI works in the folder its open named, so
// the paths it names are that folder's. The open line carries the request's dir.
test("CliHostServed.AServedCallOfASessionRunsUnderItsSessionsFolder", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const open = await openPing(rig);
    const line = open.process.lines().find((one) => one && typeof one === "object" && one.open === open.id);
    assert.ok(line, "the call's open line was not written");
    assert.equal(printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "needle" }, "c1", open.id))).allow, true);
    await rig.serveCount(1);
    const root = rig.state.serves[0].root;
    assert.ok(root, "the session's served call was served in the key's folder, not the session's own");
    assert.equal(root, line.dir, "the served call's folder is not the one the session's open named");
    await endPing(open, [{ tool: "Grep", call_id: "c1" }]);
  }));

// A native tool call of a process whose every call offers no tools to anyone can never be served: it is refused at once with words
// that say so and tell the model to answer from what it was given, never asked to make the same call again.
test("CliHostServed.AToolCallOfACallThatOffersNoToolsIsRefusedAtOnceAsOneThatIsNeverServed", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const open = await openPing(rig, "");
    const printed = printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "needle" }, "n1", "writer-x")));
    assert.notEqual(printed.allow, true, JSON.stringify(printed));
    const reason = printed.reason ?? "";
    assert.ok(!reason.includes("same call again"), "a call that will never be served was asked to be made again: " + reason);
    assert.ok(reason.includes("answer"), "the refusal does not tell the model to answer from what it was given: " + reason);
    const words = libraryPromptWords("cli_host.never_served");
    assert.ok(words, "the library's prompts hold no never-served tell");
    assert.equal(reason, words);
    await endPing(open, [{ tool: "Grep", call_id: "n1" }]);
  }));

// A caller that will be bound (a writer the host has not yet reported, riding a process whose call does offer its tools) is still
// asked to make the same call again.
test("CliHostServed.AToolCallOfACallerThatWillBeBoundIsStillAskedToCallAgain", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const open = await openPing(rig);
    const printed = printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "needle" }, "n1", "writer-x")));
    assert.notEqual(printed.allow, true, JSON.stringify(printed));
    assert.ok((printed.reason ?? "").includes("same call again"), "a caller that will be bound was not asked to call again: " + printed.reason);
    await endPing(open, [{ tool: "Grep", call_id: "n1" }]);
  }));

// A process can carry a call that offers its tools and a call that offers none. A hook of the call that offers none is refused as one
// that is never served, in the words that tell it to answer from what it was given: the other call's tools do not make it a caller
// that will be bound.
test("CliHostServed.AToolCallOfASessionThatOffersNoToolsIsNeverServedOnAProcessThatServesOthers", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call: first } = await rig.send("call-one", "first");
    const { call: second } = await rig.send("call-two", "");
    const process = await rig.process(0);
    await process.awaitLines(2);
    const firstId = process.callOf("call-one");
    const secondId = process.callOf("call-two");
    assert.ok(firstId && secondId);
    const printed = printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "needle" }, "n1", secondId)));
    assert.notEqual(printed.allow, true, JSON.stringify(printed));
    const reason = printed.reason ?? "";
    assert.ok(!reason.includes("same call again"), "a session that is served no tools was asked to make the same call again: " + reason);
    assert.equal(reason, libraryPromptWords("cli_host.never_served"));
    process.say([eventOf(secondId, "tool_seen", { tool: "Grep", call_id: "n1", caller: secondId })]);
    process.answer(firstId, "done");
    process.answer(secondId, "done");
    assert.ok(!(await first).body.error);
    assert.ok(!(await second).body.error);
  }));

// What a hook learned of its process is kept and laid over the process's state for every later hook: the fixture's cliHook answers its
// state with the members of the input's `learn` laid on, and its Grep carries the state it was read with as `saw_state`.
test("CliHostServed.WhatAHookLearnsIsKeptForEveryLaterHookOfItsProcess", () =>
  withServed("hosted_scripted", undefined, async (rig) => {
    const open = await openPing(rig);
    const learning = JSON.parse(vendorInput("Grep", { pattern: "a" }, "k1", open.id));
    learning.learn = { subagents: { "sub-1": "parent-1" } };
    assert.equal(printedOf(await rig.hook(0, JSON.stringify(learning))).allow, true);
    assert.equal(printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "b" }, "k2", open.id))).allow, true);
    await rig.serveCount(2);
    assert.deepEqual(rig.state.serves[1].args.saw_state?.subagents, { "sub-1": "parent-1" }, "a later hook was read without what an earlier hook learned");
    await endPing(open, [{ tool: "Grep", call_id: "k1" }, { tool: "Grep", call_id: "k2" }]);
  }));

// What a hook learned is not the agent's state: a line the server writes afterwards hands the library a new state, and the hook after
// it is read with both that state and what the earlier hook learned.
test("CliHostServed.ALaterLineOrOpenDoesNotDropWhatAHookLearned", () =>
  withServed("hosted_scripted", undefined, async (rig) => {
    const open = await openPing(rig);
    const learning = JSON.parse(vendorInput("Grep", { pattern: "a" }, "k1", open.id));
    learning.learn = { subagents: { "sub-1": "parent-1" } };
    assert.equal(printedOf(await rig.hook(0, JSON.stringify(learning))).allow, true);
    open.process.child.line(JSON.stringify({ events: [eventOf(open.id, "reply_delta", { text: "x" })], mark: "read-1" }));
    await open.process.awaitLines(2);
    assert.equal(printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "b" }, "k2", open.id))).allow, true);
    await rig.serveCount(2);
    const later = rig.state.serves[1].args.saw_state ?? {};
    assert.equal(later.read, "read-1", "the hook was read without the agent's newest state");
    assert.deepEqual(later.subagents, { "sub-1": "parent-1" }, "the agent's newer state dropped what the earlier hook learned");
    await endPing(open, [{ tool: "Grep", call_id: "k1" }, { tool: "Grep", call_id: "k2" }]);
  }));

// A call the vendor reads and finds Beethoven cannot serve as asked is put to the serve handler with the vendor's tell, so the serve
// handler refuses it in that tell's words, naming the CLI's own tool. The fixture's cliHook names the input's `refusal` as the call's.
test("CliHostServed.ACallTheVendorRefusesIsAskedOfTheHandlerWithItsTell", () =>
  withServed("hosted_scripted", undefined, async (rig) => {
    const open = await openPing(rig);
    const refused = JSON.parse(vendorInput("Grep", { pattern: "a" }, "r1", open.id));
    refused.refusal = "serve.no_interactive";
    await rig.hook(0, JSON.stringify(refused));
    await rig.serveCount(1);
    assert.equal(rig.state.serves[0].refusal, "serve.no_interactive", "the vendor's refusal was not passed to the serve handler");
    assert.equal(rig.state.serves[0].vendor_tool, "Grep", "the call was not named by the CLI's own tool");
    await endPing(open, [{ tool: "Grep", call_id: "r1" }]);
  }));

// Each denied tool is put to the serve handler under its own name and with the tell its own entry gives, not the tell of whichever
// denied tool the facts list last.
test("CliHostServed.ADeniedToolIsAskedOfTheHandlerUnderItsOwnNameAndTell", () =>
  withServed("hosted_scripted", (facts) => {
    facts.tools.Nope = { form: "deny", tell: "serve.denied" };
    facts.tools.Later = { form: "deny", tell: "serve.no_background" };
  }, async (rig) => {
    const open = await openPing(rig);
    await rig.hook(0, vendorInput("Nope", {}, "d1", open.id));
    await rig.hook(0, vendorInput("Later", {}, "d2", open.id));
    await rig.serveCount(2);
    const [first, second] = rig.state.serves;
    assert.deepEqual([first.form, first.vendor_tool, first.refusal], ["deny", "Nope", "serve.denied"]);
    assert.deepEqual([second.form, second.vendor_tool, second.refusal], ["deny", "Later", "serve.no_background"]);
    await endPing(open, [{ tool: "Nope", call_id: "d1" }, { tool: "Later", call_id: "d2" }]);
  }));

// A rewrite the serve handler allows is laid over the CLI's own input with only the member it names replaced: the answer the CLI is
// given still holds every other member of the input it called with.
test("CliHostServed.AnAllowedRewriteRunsOnTheCliOwnInputWithTheMemberReplaced", () =>
  withServed("hosted_scripted", undefined, async (rig) => {
    const open = await openPing(rig);
    rig.state.verdict = { allow: true, rewrite_key: "path", args: { path: "/ram/stage/x" } };
    const printed = printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "needle", path: "src/a.cpp", glob: "*.cpp" }, "w1", open.id)));
    assert.equal(printed.allow, true, JSON.stringify(printed));
    assert.deepEqual(printed.input, { pattern: "needle", path: "/ram/stage/x", glob: "*.cpp" }, "the rewrite replaced the CLI's whole input instead of the one member");
    await endPing(open, [{ tool: "Grep", call_id: "w1" }]);
  }));

// A tool whose form rewrites a member of the CLI's input (a read, a write, an edit, a command) is refused when the call's input lacks
// that member, before the serve handler is asked: the native tool would otherwise run on its own input.
test("CliHostServed.ACallWhoseInputLacksTheMemberItsFormRewritesIsRefused", () =>
  withServed("hosted_scripted", (facts) => { facts.tools.Grep = { form: "read" }; }, async (rig) => {
    const open = await openPing(rig);
    const printed = printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "needle" }, "m1", open.id)));
    assert.notEqual(printed.allow, true, "a call with no member to rewrite was allowed: " + JSON.stringify(printed));
    assert.equal(rig.state.serves.length, 0, "the serve handler was asked for a call that cannot be rewritten");
    await endPing(open, [{ tool: "Grep", call_id: "m1" }]);
  }));

// A process of a mode that runs behind a hook on a command interpreter is started with the hook command line built for that shell,
// beside the hook's words.
test("CliHostServed.AStartOnACmdModeIsGivenTheHookLine", () =>
  withServed("hosted_echo", (facts) => { proveOnly(facts, ["text"]); facts.modes.text.hook_shell = "cmd"; }, async (rig) => {
    const { call } = await rig.send("ping");
    const process = await rig.process(0);
    const { request } = await startOf(rig);
    const line = request.relay?.hook_line ?? "";
    assert.ok(line.includes("bvn_relay"), "the start carries no hook line: " + JSON.stringify(request.relay));
    assert.ok(line.includes("hook"), "the hook line does not run the relay's hook mode: " + line);
    finishOnce(process, "pong");
    assert.ok(!(await call).body.error);
  }));

// A tool named by its hook name: the declaration is found by key and then by that hook name, and the call is put to the serve
// handler under the declaration's form.
test("CliHostServed.AToolNamedByItsHookNameIsServedByItsEntry", () =>
  withServed("hosted_scripted", (facts) => { delete facts.tools.Grep; facts.tools.search = { form: "answer", hook_name: "Grep" }; }, async (rig) => {
    const open = await openPing(rig);
    await rig.hook(0, vendorInput("Grep", { pattern: "a" }, "h1", open.id));
    await rig.serveCount(1);
    assert.equal(rig.state.serves[0].form, "answer", "the tool was not found by its hook name");
    await endPing(open, [{ tool: "Grep", call_id: "h1" }]);
  }));

// A denied tool named by its hook name is told its own declaration's tell, as one named by its key is.
test("CliHostServed.ADeniedToolNamedByItsHookNameIsToldItsOwnTell", () =>
  withServed("hosted_scripted", (facts) => { facts.tools.blocked = { form: "deny", hook_name: "Nope", tell: "serve.denied" }; }, async (rig) => {
    const open = await openPing(rig);
    await rig.hook(0, vendorInput("Nope", {}, "d1", open.id));
    await rig.serveCount(1);
    assert.equal(rig.state.serves[0].form, "deny");
    assert.equal(rig.state.serves[0].refusal, "serve.denied", "the denied tool was not told the tell of the declaration its hook name finds");
    await endPing(open, [{ tool: "Nope", call_id: "d1" }]);
  }));

// A tool whose declaration gives the start form is a start of a subagent when the hook names it by the declaration's hook name: it is
// put to the agent as a start, never as a served call.
test("CliHostServed.AStartNamedByItsHookNameIsAStart", () =>
  withServed("hosted_scripted", (facts) => { facts.tools.start = { form: "spawn", hook_name: "Task" }; }, async (rig) => {
    const spawns = [];
    const open = await openPing(rig);
    rig.engine.onExit("serve", (frame) => {
      if (frame.op === "spawn") { spawns.push(frame); return { allow: false, reason: "no" }; }
      if (frame.op === "serve") rig.state.serves.push(frame);
      return { allow: true };
    });
    await rig.hook(0, vendorInput("Task", { prompt: "go" }, "s1", open.id));
    assert.equal(rig.state.serves.length, 0, "a start named by its hook name was served as a call");
    assert.equal(spawns.length, 1, "a start named by its hook name was not put to the agent as a start");
    await endPing(open, []);
  }));

// The decision the vendor words carries everything the serve handler's verdict named: the ticket a served command runs against, the
// stage the native tool is pointed at, the line it runs and the answer a refused native call is given as its reason.
test("CliHostServed.TheDecisionCarriesWhatTheVerdictNamed", () =>
  withServed("hosted_scripted", undefined, async (rig) => {
    const open = await openPing(rig);
    rig.state.verdict = { allow: true, ticket: "TICKET-1", stage_path: "/ram/stage/p", run_line: "relay run TICKET-1", answer: "ANSWER-1" };
    const printed = printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "a" }, "v1", open.id)));
    assert.equal(printed.ticket, "TICKET-1", JSON.stringify(printed));
    assert.equal(printed.stage_path, "/ram/stage/p");
    assert.equal(printed.run_line, "relay run TICKET-1");
    assert.equal(printed.answer, "ANSWER-1");
    await endPing(open, [{ tool: "Grep", call_id: "v1" }]);
  }));

// A call the serve handler allows and rewrites nothing of runs on the input the CLI called with, not on an empty one.
test("CliHostServed.AnInertCallIsAllowedOnTheCliOwnInput", () =>
  withServed("hosted_scripted", undefined, async (rig) => {
    const open = await openPing(rig);
    const own = { pattern: "needle", glob: "*.cpp" };
    const printed = printedOf(await rig.hook(0, vendorInput("Grep", own, "i1", open.id)));
    assert.equal(printed.allow, true, JSON.stringify(printed));
    assert.deepEqual(printed.input, own, "an allowed call that rewrites nothing lost its input");
    await endPing(open, [{ tool: "Grep", call_id: "i1" }]);
  }));

// The relay carries the word a CLI's hook command passes for the moment it runs at, and the library hands it to the vendor as the
// input's hook_moment: a CLI whose hook input names no event is told which hook it is by that word alone.
test("CliHostServed.TheMomentTheRelayCarriesReachesTheVendorAsHookMoment", () =>
  withServed("hosted_scripted", undefined, async (rig) => {
    const open = await openPing(rig);
    await rig.engine.hook("run-key-1", vendorInput("Grep", { pattern: "a" }, "m1", open.id), "pre_tool");
    await rig.engine.hook("run-key-1", vendorInput("Grep", { pattern: "b" }, "m2", open.id), "word-of-another-moment");
    await rig.serveCount(2);
    assert.equal(rig.state.serves[0].args.saw_moment, "pre_tool", "the vendor was not told the moment the first hook ran at");
    assert.equal(rig.state.serves[1].args.saw_moment, "word-of-another-moment", "the vendor was not told the moment the second hook ran at");
    await endPing(open, [{ tool: "Grep", call_id: "m1" }, { tool: "Grep", call_id: "m2" }]);
  }));

// The word the relay carries is the moment; a hook_moment the CLI's own input holds is dropped, whatever it says, and a hook that
// carries no word is read with none, never with the CLI's.
test("CliHostServed.AHookMomentInTheClisOwnInputIsDropped", () =>
  withServed("hosted_scripted", undefined, async (rig) => {
    const open = await openPing(rig);
    const claimed = JSON.parse(vendorInput("Grep", { pattern: "a" }, "d1", open.id));
    claimed.hook_moment = "the-clis-own-claim";
    await rig.engine.hook("run-key-1", JSON.stringify(claimed), "pre_tool");
    const unworded = JSON.parse(vendorInput("Grep", { pattern: "b" }, "d2", open.id));
    unworded.hook_moment = "the-clis-own-claim";
    await rig.engine.hook("run-key-1", JSON.stringify(unworded), "");
    await rig.serveCount(2);
    assert.equal(rig.state.serves[0].args.saw_moment, "pre_tool", "the CLI's own hook_moment beat the word the relay carried");
    assert.notEqual(rig.state.serves[1].args.saw_moment, "the-clis-own-claim", "a hook that carried no word was read with the CLI's own claim");
    await endPing(open, [{ tool: "Grep", call_id: "d1" }, { tool: "Grep", call_id: "d2" }]);
  }));

// A hook the vendor reads as no call at all is a hook the library cannot judge, so it fails closed as the relay itself does: the
// answer is the facts' own hook_fail (its stdout and exit code), nothing is asked of the serve handler.
test("CliHostServed.AHookTheVendorReadsAsNoCallGetsTheRelaysFailAnswer", () =>
  withServed("hosted_scripted", (facts) => { facts.mcp.hook_fail = { exit_code: 7, stdout: "FAILED-CLOSED" }; }, async (rig) => {
    const open = await openPing(rig);
    const reply = await rig.engine.hook("run-key-1", JSON.stringify({ nothing: "the vendor can read" }), "pre_tool");
    assert.equal(reply.out, "FAILED-CLOSED", "a hook read as no call was not answered with the facts' fail stdout");
    assert.equal(reply.exit_code, 7, "a hook read as no call did not carry the facts' fail exit code");
    assert.equal(rig.state.serves.length, 0, "a hook read as no call was asked of the serve handler");
    await endPing(open, []);
  }));

// ---- the library's words are corpus sections and nothing else ----------------------------------------------------------------------

/** The ERROR lines of @p logged that name the prompt section @p id. */
const errorsNaming = (logged, id) => logged.filter((line) => line.includes("[ERROR") && line.includes(id)).length;

// A section the library was started without answers nothing and is named on the log at ERROR: the words of a prompt are the corpus's,
// so a miss is a fault to be fixed there and never a sentence the library says in its place.
test("CliHostPrompts.ASectionTheLibraryWasNotGivenAnswersNothingAndIsNamedAtError", async () => {
  const { said, logged } = await playLogged(`
facts.configure({ prompts: {} });
done({ said: facts.prompt("cli_host.stopped") });`);
  assert.equal(said.said, "", "a section that was not given answered something");
  assert.ok(errorsNaming(logged, "cli_host.stopped") >= 1, "the miss was not named at ERROR: " + logged.join("\n"));
});

// Pin: a section the library was given is answered as it is, and nothing is logged.
test("CliHostPrompts.ASectionTheLibraryWasGivenIsAnsweredAsItIsAndNothingIsLogged", async () => {
  const { said, logged } = await playLogged(`
facts.configure({ prompts: { "cli_host.stopped": "HALT {x}" } });
done({ said: facts.prompt("cli_host.stopped") });`);
  assert.equal(said.said, "HALT {x}");
  assert.equal(logged.filter((line) => line.includes("[ERROR")).length, 0, logged.join("\n"));
});

// The transcript of a call whose library has no transcript form says nothing in its place: no "user:" head the library made up, and
// the miss is named at ERROR.
test("CliHostPrompts.ATranscriptWithNoFormSectionHoldsNoWordsOfTheLibrarysOwn", async () => {
  const { said, logged } = await playLogged(`
facts.configure({ prompts: {} });
done({ text: transcript.transcriptOf([{ role: "user", content: "hello there" }], {}) });`);
  assert.equal(typeof said.text, "string");
  assert.ok(!said.text.includes("user:"), "the library formed a turn with a head of its own: " + said.text);
  assert.ok(errorsNaming(logged, "cli_host.transcript") >= 1, logged.join("\n"));
});

// A transcript cut to a limit with no section for the line that says how many turns were left out carries no such line, and names
// the section at ERROR. The form is given, so only the left-out line is missing.
test("CliHostPrompts.ALeftOutLineWithNoSectionIsAbsentAndNamed", async () => {
  const { said, logged } = await playLogged(`
facts.configure({ prompts: { "cli_host.transcript": "{content}" } });
const turns = [{ role: "user", content: "a".repeat(100) }, { role: "assistant", content: "b".repeat(100) }, { role: "user", content: "c".repeat(100) }];
done({ text: transcript.transcriptOf(turns, { limit: 150 }) });`);
  assert.ok(said.text.includes("c".repeat(100)), "the newest turn was cut: " + said.text);
  assert.ok(!said.text.includes("left out"), "the library said how many turns were left out in its own words: " + said.text);
  assert.ok(errorsNaming(logged, "cli_host.transcript_left_out") >= 1, logged.join("\n"));
});

// The line naming the earlier briefs is the same: a transcript led past a start that follows turns left out, with no section for it,
// carries no such line and names the section at ERROR.
test("CliHostPrompts.TheEarlierBriefsLineWithNoSectionIsAbsentAndNamed", async () => {
  const { said, logged } = await playLogged(`
facts.configure({ prompts: { "cli_host.transcript": "{content}" } });
const turns = [{ role: "user", content: "first request", brief: 1, opens: true }, { role: "user", content: "second request", brief: 2, opens: true }];
done({ text: transcript.transcriptOf(turns, {}) });`);
  assert.ok(said.text.includes("second request"), said.text);
  assert.ok(!said.text.includes("read_brief"), "the library named the earlier briefs in its own words: " + said.text);
  assert.ok(errorsNaming(logged, "cli_host.transcript_earlier") >= 1, logged.join("\n"));
});

// Every section the library asks for by its id alone: asked with none given, each answers nothing and is named at ERROR.
test("CliHostPrompts.EverySectionTheLibraryAsksForAnswersNothingWhenItIsMissing", async () => {
  const ids = ["cli_host.stopped", "cli_host.never_served", "cli_host.not_ready", "cli_host.continue", "cli_host.request",
    "cli_host.transcript", "cli_host.transcript_left_out", "cli_host.transcript_earlier", "cli_host.cannot_serve", "cli_host.no_agent",
    "cli_host.verdict_late"];
  const { said, logged } = await playLogged(`
facts.configure({ prompts: {} });
done({ answers: ${JSON.stringify(ids)}.map((id) => facts.prompt(id)) });`);
  assert.deepEqual(said.answers, ids.map(() => ""), "a section answered something with none given");
  for (const id of ids) assert.ok(errorsNaming(logged, id) >= 1, `${id} was not named at ERROR`);
});

// A call whose form the library cannot serve as the CLI called it (a read with no path to rewrite) is refused in the words of the
// section cli_host.cannot_serve, with the CLI's own tool named where the section puts {tool}.
test("CliHostPrompts.ACallTheLibraryCannotServeIsRefusedInTheSectionsWords", () =>
  withServed("hosted_scripted", (facts) => { facts.tools.Grep.form = "read"; }, async (rig) => {
    const open = await openPing(rig);
    const printed = printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "needle" }, "c1", open.id)));
    assert.notEqual(printed.allow, true, JSON.stringify(printed));
    const words = libraryPromptWords("cli_host.cannot_serve");
    assert.ok(words, "the library's prompts hold no cannot-serve refusal");
    assert.equal(printed.reason, words.split("{tool}").join("Grep"));
    await endPing(open, [{ tool: "Grep", call_id: "c1" }]);
  }));

// A caller no one binds, once the bound it was asked to call again for is spent, is refused in the words of the section
// cli_host.no_agent, on a process that serves others.
test("CliHostPrompts.ACallerNoOneBindsPastTheBoundIsRefusedInTheSectionsWords", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const open = await openPing(rig);
    const first = printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "needle" }, "n1", "writer-x")));
    assert.ok((first.reason ?? "").includes("same call again"), "the caller was not first asked to call again: " + JSON.stringify(first));
    rig.engine.advance(35000);
    const printed = printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "needle" }, "n2", "writer-x")));
    assert.notEqual(printed.allow, true, JSON.stringify(printed));
    const words = libraryPromptWords("cli_host.no_agent");
    assert.ok(words, "the library's prompts hold no refusal for a caller no one binds");
    assert.equal(printed.reason, words);
    await endPing(open, [{ tool: "Grep", call_id: "n1" }, { tool: "Grep", call_id: "n2" }]);
  }));

// A permission request whose verdict does not come within the key's hook clock is answered refused, and the CLI is told the section
// cli_host.verdict_late as the reason.
test("CliHostPrompts.APermissionRequestWhoseVerdictIsLateIsRefusedInTheSectionsWords", () =>
  withHeld("", async ({ rig, call, process, open, permits, awaitHeld, id }) => {
    const timers = rig.engine.timers.length;
    process.child.line(permissionRequest(77, id));
    await awaitHeld(1);
    await rig.engine.awaitTimers(timers + 1);
    rig.engine.advance(35000);
    await process.child.awaitStdin(() => answersTo(process, 77).length > 0);
    const answered = answersTo(process, 77);
    assert.equal(answered.length, 1);
    assert.notEqual(answered[0].result?.allow, true, JSON.stringify(answered[0]));
    const words = libraryPromptWords("cli_host.verdict_late");
    assert.ok(words, "the library's prompts hold no section cli_host.verdict_late");
    assert.equal(answered[0].result?.reason, words);
    permits.release();
    process.child.line(openResponse(open, "done"));
    assert.ok(!(await call).body.error);
  }));

// ---- the words of a failed call ---------------------------------------------------------------------------------------------------------
// The call's error is read by a model and by a user, so each is a corpus section, filled in by the library with the plugin's id and
// the values it names.

/** Whether @p text is the section @p words with each `{name}` of @p known put in and every other `{name}` standing for any text: the
 *  section's fixed fragments appear in @p text in order, the first at its very start. */
function fitsSection(text, words, known = {}) {
  let filled = words;
  for (const [name, value] of Object.entries(known)) filled = filled.split(`{${name}}`).join(value);
  const fragments = filled.split(/\{[^}]*\}/);
  let cursor = 0;
  for (let at = 0; at < fragments.length; at++) {
    if (fragments[at] === "") continue;
    const found = text.indexOf(fragments[at], cursor);
    if (found < 0 || (at === 0 && found !== 0)) return false;
    cursor = found + fragments[at].length;
  }
  return true;
}

/** The program name the fixture vendor @p name's facts give. */
const fixtureBinary = (name) => JSON.parse(readFileSync(join(fixture(name), "cli.json"), "utf8")).binary;

/** Asserts the error of a failed call is the section @p id with @p known put in. */
function assertErrorIs(error, id, known = {}) {
  const words = libraryPromptWords(id);
  assert.ok(words, `the library's prompts hold no section ${id}`);
  assert.ok(fitsSection(error ?? "", words, known), `the call's error is not the section's words: ${error} (section: ${words})`);
}

// A program the locator cannot find is told to the user and to the model above the call in the section's words, which name the plugin
// and the program and send the user to the Endpoints panel.
test("CliHostCallErrors.AProgramThatIsNowhereIsToldInTheSectionsWords", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("ping");
    assertErrorIs((await call).body.error, "cli_host.not_installed", { plugin: "hosted_echo_shared", program: fixtureBinary("hosted_echo_shared") });
  }, { programs: {} }));

// A call that names no role is refused in the section's words, which name the plugin and the call.
test("CliHostCallErrors.ACallThatNamesNoRoleIsToldInTheSectionsWords", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const reply = await rig.engine.post(turn(rig.vendor, "ping", { role: "" }));
    assertErrorIs(reply.body.error, "cli_host.no_role", { plugin: "hosted_echo_shared" });
  }));

// A vendor whose facts say it keeps no conversation refuses a call that names one, in the section's words with the vendor's own reason put in.
test("CliHostCallErrors.ANamedConversationOnAVendorThatKeepsNoneIsToldInTheSectionsWords", () =>
  withServed("hosted_echo_shared", (facts) => { facts.no_conversation = "its CLI holds none"; }, async (rig) => {
    const { call } = await rig.send("ping", "", "c1");
    assertErrorIs((await call).body.error, "cli_host.no_conversation", { plugin: "hosted_echo_shared", reason: "its CLI holds none" });
  }));

// A vendor with no proven mode takes no call; the call's error is the section's words.
test("CliHostCallErrors.ACallOnAVendorWithNoProvenModeIsToldInTheSectionsWords", () =>
  withServed("hosted_echo_shared", (facts) => proveOnly(facts, []), async (rig) => {
    const { call } = await rig.send("ping");
    assertErrorIs((await call).body.error, "cli_host.no_mode", { plugin: "hosted_echo_shared" });
  }));

// A process that ends under a call fails it in the section's words, which begin "server gone" and carry how the process ended.
test("CliHostCallErrors.AProcessThatEndsUnderACallIsToldInTheSectionsWords", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("alpha");
    const process = await rig.process(0);
    await process.awaitLines(1);
    process.exit(3);
    assertErrorIs((await call).body.error, "cli_host.server_gone");
  }));

// A text call whose process outlives the call's own clock ends at the clock, and its error is the section cli_host.time_limit.
test("CliHostCallErrors.ATextCallThatRunsPastItsClockIsToldInTheSectionsWords", () =>
  withServed("hosted_echo", (facts) => proveOnly(facts, ["text"]), async (rig) => {
    const { call } = await rig.send("ping");
    const process = await rig.process(0);
    await process.awaitLines(1);
    await rig.engine.ask("account", "status", {});
    rig.engine.advance(31000);
    const reply = (await call).body;
    assert.equal(reply.finish_reason, "timeout", reply.error);
    assertErrorIs(reply.error, "cli_host.time_limit");
  }, { librarySettings: { cli_host: { call_timeout_s: 30 } } }));

// A call that waits for a process seat the plugin's quota does not give it, past the call's clock, ends in the section
// cli_host.no_process_in_time. The call that holds the one seat is watched, so its own clock never cuts it and only the waiter's
// clock runs out.
test("CliHostCallErrors.ACallThatWaitsForASeatPastItsClockIsToldInTheSectionsWords", () =>
  withServed("hosted_echo", (facts) => proveOnly(facts, ["text"]), async (rig) => {
    const first = rig.engine.post(turn(rig.vendor, "one", { watched: true, messages: [message("user", "one")] }));
    first.catch(() => {});
    const process = await rig.process(0);
    await process.awaitLines(1);
    await rig.engine.ask("account", "status", {});
    const { call: second } = await rig.send("two");
    await rig.engine.changed(() => rig.engine.timers.filter((timer) => timer.delay_ms === 30000).length >= 2, "the waiting call set no clock for its wait");
    rig.engine.advance(31000);
    const reply = (await second).body;
    assert.ok(reply.error, "the call that waits for a seat did not end at its clock");
    assertErrorIs(reply.error, "cli_host.no_process_in_time");
    finishOnce(process, "one");
    assert.ok(!(await first).body.error);
  }, { librarySettings: { cli_host: { call_timeout_s: 30, max_sessions: 1 } } }));

// A plain call that can only run on the one-process text mode, on a plugin whose block says one process carries its sessions, is told
// in the section cli_host.once_not_taken.
test("CliHostCallErrors.ATextCallOnAPluginWhoseOneProcessCarriesItsSessionsIsToldInTheSectionsWords", () =>
  withServed("hosted_echo_shared", (facts) => proveOnly(facts, ["text"]), async (rig) => {
    const { call } = await rig.send("ping");
    assertErrorIs((await call).body.error, "cli_host.once_not_taken", { plugin: "hosted_echo_shared" });
  }));

// A start the serve handler refuses, with a reason, fails the call in the section cli_host.relay_refused, which names the plugin and
// carries the handler's reason.
test("CliHostCallErrors.AStartTheServeHandlerRefusesIsToldInTheSectionsWords", () =>
  withServed("hosted_echo", (facts) => proveOnly(facts, ["text"]), async (rig) => {
    rig.state.refusal = "the stage root holds the CLI's settings folder .claude";
    const { call } = await rig.send("ping");
    assertErrorIs((await call).body.error, "cli_host.relay_refused", { plugin: "hosted_echo", why: rig.state.refusal });
  }));

// The same start refused with no reason fails the call in the section cli_host.relay_refused_unsaid.
test("CliHostCallErrors.AStartTheServeHandlerRefusesWithNoReasonIsToldInTheSectionsWords", () =>
  withServed("hosted_echo", (facts) => proveOnly(facts, ["text"]), async (rig) => {
    rig.state.refuseUnsaid = true;
    const { call } = await rig.send("ping");
    assertErrorIs((await call).body.error, "cli_host.relay_refused_unsaid", { plugin: "hosted_echo" });
  }));

// ---- the working directory in the system prompt, and the same on a named conversation -------------------------------------------------

/** Checks that, in @p prompt, the caller's own words come first and the served mode's working-directory words after. */
function assertWorkingDirAfterOwnWords(prompt) {
  const own = prompt.indexOf("be brief");
  const told = prompt.indexOf(WORKING_DIR_WORDS);
  assert.ok(own >= 0, prompt);
  assert.ok(told >= 0, "the system prompt does not say the project is the working directory: " + prompt);
  assert.ok(own < told, "the caller's own prompt comes first");
}

/** The system prompt the library wrote for the process it started. */
async function systemPromptOf(rig) {
  const dir = await rig.sessionDir();
  assert.ok(dir, "the library wrote no system prompt for the process");
  return (await rig.engine.folderRead(`${dir}/system.md`)).text;
}

const withSystem = (text) => [message("system", "be brief"), message("user", text)];

// A served CLI starts in the stage root and its paths are relative to it, so the system prompt it is given says the project is its
// working directory, in the words of the served mode's tell, after the caller's own prompt.
test("CliHostServed.AServedModesSystemPromptSaysTheProjectIsTheWorkingDirectory", () =>
  withServed("hosted_echo", (facts) => proveOnly(facts, ["text"]), async (rig) => {
    const { call } = await rig.send("ping", "", "", withSystem("ping"));
    const process = await rig.process(0);
    assertWorkingDirAfterOwnWords(await systemPromptOf(rig));
    finishOnce(process, "pong");
    assert.ok(!(await call).body.error);
  }));

// The server mode starts in the stage root as well, so its prompt says the project is its working directory too.
test("CliHostServed.AServedServerModesSystemPromptSaysTheProjectIsTheWorkingDirectory", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("ping", "agent-ping", "", withSystem("ping"));
    const process = await rig.process(0);
    await process.awaitLines(1);
    const id = process.callOf("ping");
    assertWorkingDirAfterOwnWords(await systemPromptOf(rig));
    process.answer(id, "done");
    assert.ok(!(await call).body.error);
  }));

// And the kept conversation, whose start builds its own prompt from the messages it was given.
test("CliHostServed.AServedConversationModesSystemPromptSaysTheProjectIsTheWorkingDirectory", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("ping", "agent-ping", "agent-1#1", withSystem("ping"));
    const process = await rig.process(0);
    await process.awaitLines(1);
    const id = process.callOf("ping");
    assertWorkingDirAfterOwnWords(await systemPromptOf(rig));
    process.answer(id, "done");
    assert.ok(!(await call).body.error);
  }));

// The relay key is registered with the host while the turn runs, reaches the child through its environment, and a tool call the hook
// decided passes the stream check and reaches the turn's agent.
test("CliHostServedConversation.SessionIsRegisteredWithTheHost", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("ping", "agent-ping", "agent-1#1");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const id = process.callOf("ping");
    assert.ok(id);
    assert.deepEqual(rig.state.opens.map((one) => one.key), ["run-key-1"], "the library opened no relay key for the process it started");
    assert.ok(Object.values(process.child.env).includes("run-key-1"), "the child is started without the session key in its environment");
    assert.equal(printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "needle" }, "c1", id))).allow, true);
    process.say([eventOf(id, "tool_seen", { tool: "Grep", call_id: "c1", caller: id })]);
    process.answer(id, "re: ping");
    const reply = (await call).body;
    assert.ok(!reply.error, reply.error);
    assert.equal(reply.content, "re: ping");
    await rig.serveCount(1);
    assert.equal(rig.state.serves[0].agent_name, "agent-ping", "the hook did not reach the turn's agent");
  }));

// A native tool call the stream shows that no hook decided fails the turn.
test("CliHostServedConversation.ToolCallNoHookDecidedFailsTheTurn", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("ping", "agent-ping", "agent-1#1");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const id = process.callOf("ping");
    process.say([eventOf(id, "tool_seen", { tool: "Grep", call_id: "c1", caller: id })]);
    process.answer(id, "re: ping");
    const reply = (await call).body;
    assert.ok(reply.error, "a tool no hook decided did not fail the turn");
    assert.ok(reply.error.includes("without Beethoven deciding it"), reply.error);
  }));

// A served kept conversation starts its CLI in the stage root of its session as well.
test("CliHostServedConversation.AServedConversationStartsInTheStageRoot", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("hi", "agent-hi", "agent-1#1");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const id = process.callOf("hi");
    const session = await rig.sessionDir();
    assert.ok(session);
    assert.ok(process.child.folder);
    assert.notEqual(process.child.folder, session, "the conversation's process starts in the session folder, not in the stage root");
    process.answer(id, "done");
    assert.ok(!(await call).body.error);
  }));

// A mode that runs behind a hook cannot start without a relay key. A plugin whose facts serve no tool is given none, so its named call
// does not take the hooked conversation mode and goes the one-process mode instead of failing every time.
test("CliHostServed.AHookedModeWithNoHostIsNotKeptAndFallsBackToText", () =>
  withServed("hosted_echo", (facts) => { facts.tools = {}; facts.modes.conversation.hook_shell = "posix_sh"; }, async (rig) => {
    const { call } = await rig.send("ping", "", "agent-1#1");
    const process = await rig.process(0);
    const given = process.child.stdin;
    assert.ok(!given.includes('"open"'), "a session was opened on a mode no hook could serve");
    const session = await rig.sessionDir();
    const request = JSON.parse((await rig.engine.folderRead(`${session}/request.json`)).text);
    assert.equal(request.mode, "text");
    finishOnce(process, "pong");
    assert.ok(!(await call).body.error);
  }));

// ---- what the vendor is handed to word a decision, where a permission goes, how a stream's tool call finds its decision -----------------

// The vendor words a tool hook's answer with the state the process's last open and read left, and a decision that names the argument
// the call's rewrite replaces. hosted_scripted's open keeps the call it opened in the state as `opened`, its Grep names `path` as its
// rewrite key, and its cliHookReply prints the rewrite key and the state it was given.
test("CliHostServed.AHookReplyIsGivenTheProcessStateAndTheCallsRewriteKey", () =>
  withServed("hosted_scripted", undefined, async (rig) => {
    const open = await openPing(rig);
    const printed = printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "a" }, "h1", open.id)));
    assert.equal(printed.allow, true, JSON.stringify(printed));
    assert.equal(printed.rewrite_key, "path", "the decision the vendor worded did not name the call's rewrite key");
    assert.equal(printed.saw_state?.opened, open.id, "the vendor worded the answer without the state the call's open left");
    await endPing(open, [{ tool: "Grep", call_id: "h1" }]);
  }));

// A held permission request is answered in the vendor's words from the request it answers: a CLI's request names the options it
// offers, and the vendor picks one of them for the decision. The fixture's permission reply carries the request it was given.
test("CliHostServed.APermissionReplyIsGivenTheRequestItAnswers", () =>
  withHeld("", async ({ call, process, open, permits, awaitHeld, id }) => {
    process.child.line(permissionRequest(77, id, { allow_option: "ALLOW-ONCE" }));
    await awaitHeld(1);
    permits.release();
    await process.child.awaitStdin(() => answersTo(process, 77).length > 0);
    const answered = answersTo(process, 77);
    assert.equal(answered.length, 1, "written once");
    assert.equal(answered[0].result?.request?.allow_option, "ALLOW-ONCE", "the vendor worded the permission's answer without the request it answers: " + JSON.stringify(answered[0]));
    process.child.line(openResponse(open, "done"));
    assert.ok(!(await call).body.error);
  }));

// A permission request that names no caller belongs to the call it names, whatever else rides the process: it is put to that call's
// agent under that call. Two calls are open, so the one call on the process cannot decide it.
test("CliHostServed.APermissionThatNamesNoCallerGoesToTheAgentOfTheCallItNames", () =>
  withHeld("", async ({ rig, call, process, open, permits, awaitHeld }) => {
    const { call: other } = await rig.send("second call", "agent-second");
    await process.awaitLines(3);
    const otherOpen = openRequestOf(process, "second call");
    assert.ok(otherOpen, "the second call was never opened");
    const secondId = otherOpen.params.call;
    process.child.line(permissionRequest(78, "", { call: secondId }));
    await awaitHeld(1);
    assert.equal(permits.frames[0].agent_name, "agent-second", "the request did not reach the agent of the call it names");
    assert.equal(permits.frames[0].call, secondId, "the request was not put under the call it names");
    permits.release();
    await process.child.awaitStdin(() => answersTo(process, 78).length > 0);
    process.child.line(openResponse(otherOpen, "second done"));
    assert.ok(!(await other).body.error);
    process.child.line(openResponse(open, "first done"));
    assert.ok(!(await call).body.error);
  }));

// A call id names one tool call, whichever caller the stream gives it: the tool_seen of a CLI that names no caller finds the decision
// its hook made under the caller the hook named, so the call passes the stream check.
test("CliHostServed.AToolSeenFindsItsDecisionByItsCallIdWhicheverCallerItNames", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const open = await openPing(rig);
    assert.equal(printedOf(await rig.hook(0, vendorInput("Grep", { pattern: "needle" }, "c1", open.id))).allow, true);
    open.process.say([eventOf(open.id, "tool_seen", { tool: "Grep", call_id: "c1", caller: "" })]);
    open.process.answer(open.id, "echo: ping");
    const reply = (await open.call).body;
    assert.ok(!reply.error, "a tool call its hook decided failed the stream check for the caller the stream gave it: " + reply.error);
  }));

// ---- a call held for the coordinator: the library stops its verdict timer and tells the relay; a give-up cancels one call --------------
// These wait for the run mode's held-serve announcement, `cancelled` frame and `hook_held` notice.

// A call the serve handler announces held stops the verdict timer, and the library tells the relay the hook is held (relay.hold with the
// hook's frame), so the relay waits on. Past the hook's clock nothing is refused and nothing is cancelled, and the call still gets its
// verdict when the serve handler has one.
test("CliHostServed.AHeldCallStopsTheVerdictTimerAndTheRelayIsToldTheHookIsHeld", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const open = await openPing(rig);
    rig.engine.holdServes(true);
    const hooked = rig.hook(0, vendorInput("Grep", { pattern: "a" }, "h1", open.id));
    hooked.catch(() => {});
    await rig.engine.changed(() => rig.engine.heldHooks.includes(hooked.tag), "the relay was never told the hook is held: the library did not call relay.hold");
    rig.engine.advance(35000);
    await rig.engine.ask("account", "status", {});
    assert.equal(rig.engine.cancelled.length, 0, "the verdict timer ran out on a held call and cancelled it");
    assert.deepEqual(rig.state.ended, [], "the verdict timer ended the agent's calls");
    rig.engine.releaseServes();
    assert.equal(printedOf(await hooked).allow, true, "a held call past the hook's clock was refused");
    await endPing(open, [{ tool: "Grep", call_id: "h1" }]);
  }));

// A verdict that does not come by the hook's clock is a refusal, and the served call the host is still working on for that hook is
// given up with it: the held serve is cancelled, not left running for a hook that was answered. Only that one call is cancelled; the
// calls of its agent are not ended.
test("CliHostServed.AHookWhoseVerdictTimesOutCancelsTheHostsServedCall", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const open = await openPing(rig);
    rig.engine.holdServes();
    const hooked = rig.hook(0, vendorInput("Grep", { pattern: "a" }, "h1", open.id));
    hooked.catch(() => {});
    await rig.engine.changed(() => rig.engine.held.length >= 1, "the serve never reached the serve handler");
    await rig.engine.awaitTimers(1);
    rig.engine.advance(35000);
    assert.ok(await hookRefused(hooked), "the hook was left without a refusal past the hook's clock");
    await rig.engine.changed(() => rig.engine.cancelled.length >= 1, "the host went on serving a call whose hook had been answered as refused");
    assert.deepEqual(rig.engine.cancelled.map((one) => one.call_id), ["h1"]);
    assert.deepEqual(rig.state.ended, [], "the hook's give-up ended every call of its agent, not only its own");
    rig.engine.releaseServes();
    await endPing(open, []);
  }));

// A hook whose relay went away while its call was held is not worth finishing: the library cancels the call of that hook's frame, and
// no other call of its agent. The same for a hook still waiting on its verdict.
for (const [name, announced] of [["AHeldHooksRelayGoingAwayCancelsItsCall", true], ["AWaitingHooksRelayGoingAwayCancelsItsCall", false]]) {
  test(`CliHostServed.${name}`, () =>
    withServed("hosted_echo_shared", undefined, async (rig) => {
      const open = await openPing(rig);
      rig.engine.holdServes(announced);
      const hooked = rig.hook(0, vendorInput("Grep", { pattern: "a" }, "h1", open.id));
      hooked.catch(() => {});
      await rig.engine.changed(() => rig.engine.held.length >= 1, "the serve never reached the serve handler");
      if (announced) await rig.engine.changed(() => rig.engine.heldHooks.includes(hooked.tag), "the relay was never told the hook is held");
      rig.engine.hookClose(hooked.tag);
      await rig.engine.changed(() => rig.engine.cancelled.length >= 1, "a hook whose relay is gone left its call running");
      assert.deepEqual(rig.engine.cancelled.map((one) => one.call_id), ["h1"]);
      assert.deepEqual(rig.state.ended, [], "the give-up ended every call of the agent, not only its own");
      rig.engine.releaseServes();
      await endPing(open, []);
    }));
}

// A stopped call ends its own agent, and with it the served calls of its hooks (two of them). The other call's hook, held at the serve
// handler at the same time, is untouched and is answered when the serve handler lets it go.
test("CliHostServed.AStoppedCallEndsOnlyItsOwnAgentsServedCalls", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call: first } = await rig.send("call-one", "first");
    const { call: second } = await rig.send("call-two", "second");
    const process = await rig.process(0);
    await process.awaitLines(2);
    const firstId = process.callOf("call-one");
    const secondId = process.callOf("call-two");
    rig.engine.holdServes();
    const hooks = [
      rig.hook(0, vendorInput("Grep", { pattern: "a" }, "t1", firstId)),
      rig.hook(0, vendorInput("Grep", { pattern: "b" }, "t2", firstId)),
      rig.hook(0, vendorInput("Grep", { pattern: "c" }, "t3", secondId)),
    ];
    hooks.forEach((one) => one.catch(() => {}));
    await rig.engine.changed(() => rig.engine.held.length >= 3, "the three serves did not all reach the serve handler");
    // A stopped call ends its turn's agent (the run mode cancels the turn's own ask and leaves that end to the caller, as the host's
    // client does): the agent is ended as the caller names it.
    rig.engine.endAgent("first");
    await rig.engine.changed(() => rig.state.ended.includes("first"), "the stopped call's agent was not ended");
    assert.ok(!rig.state.ended.includes("second"), "the other call's agent was ended");
    assert.ok(await hookRefused(hooks[0]) && await hookRefused(hooks[1]), "the stopped call's served calls were not given up with its agent");
    rig.engine.releaseServes();
    assert.equal(printedOf(await hooks[2]).allow, true, "the other call's hook was refused");
    process.answer(secondId, "done");
    assert.ok(!(await second).body.error);
    first.catch(() => {});
  }));

// The library ends the served calls of a caller before the process they write to is killed, so no served tool is still running when
// the child goes.
test("CliHostServed.TheCallsAreEndedBeforeTheChildIsKilled", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const open = await openPing(rig, "agent-x");
    rig.engine.unload();
    await rig.engine.changed(() => rig.state.released.includes("agent-x"), "the caller's served calls were not voided when the plugin went");
    await rig.engine.changed(() => open.process.child.killed || open.process.child.exited, "the child was left running");
  }));

// ---- run settings: the relay's path, a section's own text, a pin that disagrees with the locator (the run mode's load frame) --------------

// A start on a mode that runs behind a hook is refused when the relay gave no line for its shell: the CLI would otherwise run its
// tools with nothing in front of them. The relay's program here has a percent sign in its path, which no quoting makes safe for the
// command interpreter, so the relay can build no line.
test("CliHostServed.AStartOnAHookedModeWithNoHookLineIsRefused", () =>
  withServed("hosted_echo", (facts) => { proveOnly(facts, ["text"]); facts.modes.text.hook_shell = "cmd"; }, async (rig) => {
    const { call } = await rig.send("ping");
    const reply = (await call).body;
    assert.ok(reply.error, "a hooked mode was started with no hook line");
    assert.ok(reply.error.includes("hook line"), reply.error);
    assert.equal(rig.engine.spawned(), 0, "the CLI was started with nothing in front of its tools");
  }, { relayImage: "/opt/bvn/100%_relay" }));

// A start on a mode behind a hook with no hook line is refused in the section's words.
test("CliHostCallErrors.AStartWithNoHookLineIsToldInTheSectionsWords", () =>
  withServed("hosted_echo", (facts) => { proveOnly(facts, ["text"]); facts.modes.text.hook_shell = "cmd"; }, async (rig) => {
    const { call } = await rig.send("ping");
    assertErrorIs((await call).body.error, "cli_host.no_hook_line", { plugin: "hosted_echo" });
  }, { relayImage: "/opt/bvn/100%_relay" }));

// A plain call's opening, formed from a form section the library was not given, holds no turn head of the library's own and the miss is
// named at ERROR. An empty section is a missing one.
test("CliHostPrompts.APlainCallWithNoTranscriptFormOpensWithNoWordsOfTheLibrarysOwn", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    rig.engine.logStart();
    const { call } = await rig.send("ping");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const first = process.lines()[0];
    assert.ok(first && typeof first === "object" && "open" in first, JSON.stringify(first));
    assert.ok(!String(first.text ?? "").includes("user:"), "the opening carried a turn head the library made up: " + JSON.stringify(first));
    assert.ok(errorsNaming(await rig.engine.logTake(), "cli_host.transcript") >= 1, "the missing form was not named at ERROR");
    process.answer(first.open, "done");
    assert.ok(!(await call).body.error);
  }, { prompts: { "cli_host.transcript": "" } }));

// A program the host's grant, the locator and the plugin's pin cannot agree on (the located path is not the one the user's approval
// pinned) is told in the section cli_host.program_unusable, which names the plugin and the program and carries the host's own reason.
test("CliHostCallErrors.AProgramTheHostRefusesToLocateIsToldInTheSectionsWords", () =>
  withServed("hosted_echo_shared", undefined, async (rig) => {
    const { call } = await rig.send("ping");
    assertErrorIs((await call).body.error, "cli_host.program_unusable",
      { plugin: "hosted_echo_shared", program: fixtureBinary("hosted_echo_shared") });
  }, { pinnedPrograms: { [fixtureBinary("hosted_echo_shared")]: "/elsewhere/not_the_program" } }));
