// The library's hook routing and what the host sees of it: a tool call is served under the agent of the call it names, a caller no
// one is bound to is refused, the words of a refusal, a held call, a stopped call, the decision the vendor words and the relay's
// conf, all through a live call on a made-up vendor and a hook played on its relay key.
// SPDX-License-Identifier: Apache-2.0
// This file holds the cases of: the working directory in the system prompt, and the same on a named conversation; what the vendor is handed to word a decision, where a permission goes, how a stream's tool call finds its decision; a call held for the coordinator: the library stops its verdict timer and tells the relay; a give-up cancels one call; run settings: the relay's path, a section's own text, a pin that disagrees with the locator (the run mode's load frame).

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

// ---- the library's words are corpus sections and nothing else ----------------------------------------------------------------------

/** The ERROR lines of @p logged that name the prompt section @p id. */
const errorsNaming = (logged, id) => logged.filter((line) => line.includes("[ERROR") && line.includes(id)).length;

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
