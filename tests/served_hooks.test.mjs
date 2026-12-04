// The library's hook routing and what the host sees of it: a tool call is served under the agent of the call it names, a caller no
// one is bound to is refused, the words of a refusal, a held call, a stopped call, the decision the vendor words and the relay's
// conf, all through a live call on a made-up vendor and a hook played on its relay key.
// SPDX-License-Identifier: Apache-2.0
// This file holds the cases of: what a hook is given and what the serve handler is asked of it; the library's words are corpus sections and nothing else; the words of a failed call.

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
