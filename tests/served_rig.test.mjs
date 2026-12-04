// The library's hook routing and what the host sees of it: a tool call is served under the agent of the call it names, a caller no
// one is bound to is refused, the words of a refusal, a held call, a stopped call, the decision the vendor words and the relay's
// conf, all through a live call on a made-up vendor and a hook played on its relay key.
// SPDX-License-Identifier: Apache-2.0
// This file holds the cases of: the rig: calls served to agents, hooks dialled on the process's relay key; held permission requests, on hosted_scripted framed in JSON-RPC; the CLI's own settings folders (the open's frame names them: the build that adds `settings_folders` to open_key); the key's clocks: the hook clock, the held ceiling and the relay the open is given.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, libraryFile, loadVendor, server, turn } from "./cli_server.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
    // A hook that names a caller no call or carried subagent is bound to is served to no agent: it is refused, never handed to
    // the agent of another call on the process.
    assert.ok(await hookRefused(rig.hook(0, vendorInput("Grep", { pattern: "p-unbound" }, "t-unbound", "nobody-bound"))), "a hook of an unbound caller was served");
    assert.equal(rig.state.serves.length, 2, "a hook of an unbound caller reached the serve handler");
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
