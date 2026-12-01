// A kept conversation: what the library sends a session on each turn (the whole history first, then only what is new), when a
// session starts again, what ends a process, and how several named conversations stay apart.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads a vendor, sends the turns of a named conversation and plays the made-up CLI's process (tests/cli_server.mjs).
// A vendor with no process block gives each conversation a process of its own: a transcript line is a role, a break and the
// content, so a one-message turn is two lines on the process's input.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn } from "./cli_server.mjs";

const AGENT_ONE = "agent-1#1";
const AGENT_TWO = "agent-2#1";

const message = (role, content) => ({ role, content, text: content, segments: [] });
const history = (...pairs) => pairs.map(([role, content]) => message(role, content));

/** The lines the library wrote to a process, as text (an object keeps its dump). */
const textLines = (process) => process.lines().map((line) => (typeof line === "string" ? line : JSON.stringify(line)));
const joined = (process) => `${textLines(process).join("\n")}\n`;
const openLines = (process) => process.lines().filter((line) => line && typeof line === "object" && "open" in line);

/**
 * An engine with @p vendorName loaded on facts edited by @p edit; @p body gets the rig: `call(messages, conversation, model)`
 * posts a turn and answers the post's promise (with `.asked` for the ask id), `turnOnOwnProcess` plays a whole turn on the
 * process number it names, `children` are the processes the library started, and `release(name)` releases a conversation.
 */
async function withRig(vendorName, edit, body) {
  const vendor = await loadVendor(vendorName, { edit });
  const { engine } = vendor;
  const children = [];
  const rig = {
    engine, vendor, children,
    spawns: () => children.length,
    /** The process number @p index, waiting for the library to start it when it has not yet. */
    async process(index) {
      while (children.length <= index) children.push(server(await engine.nextSpawn()));
      return children[index];
    },
    call: (messages, conversation, model = "large") => engine.post(turn(vendor, messages[messages.length - 1].content, { conversation, model, messages })),
    /** Sends @p messages as a turn of @p name at @p model on the vendor whose conversation owns its process (number @p index),
     *  waits until the process has been written @p breaks lines, prints @p reply and answers the call's body. */
    async turnOnOwnProcess(messages, name, index, breaks, reply, model = "large") {
      const call = rig.call(messages, name, model);
      const process = await rig.process(index);
      await process.awaitLines(breaks);
      process.say([{ name: "reply", text: reply }, { name: "turn_end" }]);
      return (await call).body;
    },
    release: (name) => engine.ask("llm_style", "release", { conversation: name }).catch(() => {}),
    killed: (index) => children[index].child.awaitStdin((c) => c.killed),
  };
  try {
    await body(rig);
  } finally {
    engine.stop();
  }
}

// Three steps of a tool loop on a named conversation: the first call sends the whole history (its system message is the session's
// system prompt, not a transcript line), each later one only the messages past the previous call's messages and reply. Once the
// history no longer extends what the CLI holds (an earlier view rewritten) a new session starts with the whole history, and the old
// process is ended.
test("CliHostConversation.DeltaWhenThePrefixHolds", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    let messages = history(["system", "SYSTEM-TEXT"], ["user", "task"]);
    const first = await rig.turnOnOwnProcess(messages, AGENT_ONE, 0, 2, "re:user:task");
    assert.equal(first.content, "re:user:task");
    const server0 = rig.children[0];
    assert.deepEqual(textLines(server0), ["user:", "task"]);

    messages = [...messages, message("assistant", first.content), message("user", "VIEW-ONE")];
    const second = await rig.turnOnOwnProcess(messages, AGENT_ONE, 0, 4, "re:VIEW-ONE");
    assert.deepEqual(textLines(server0), ["user:", "task", "user:", "VIEW-ONE"]);

    messages = [...messages, message("assistant", second.content), message("user", "VIEW-TWO")];
    const third = await rig.turnOnOwnProcess(messages, AGENT_ONE, 0, 6, "re:VIEW-TWO");
    assert.deepEqual(textLines(server0), ["user:", "task", "user:", "VIEW-ONE", "user:", "VIEW-TWO"]);
    assert.equal(rig.spawns(), 1, "the three steps ran on one process");

    // The window is applied after all: the first view is rewritten, the history no longer extends what the CLI holds.
    messages[3] = message("user", "VIEW-CLOSED a.cpp 1 10");
    messages = [...messages, message("assistant", third.content), message("user", "STEP-FOUR")];
    await rig.turnOnOwnProcess(messages, AGENT_ONE, 1, 2, "re:fresh");
    assert.equal(rig.spawns(), 2, "a changed prefix must start a new session");
    const everything = joined(rig.children[1]);
    assert.ok(everything.includes("task"), everything);
    assert.ok(everything.includes("VIEW-CLOSED"), "the rewritten view is part of the whole history");
    assert.ok(everything.includes("STEP-FOUR"));
    await rig.killed(0);
  }));

// A call whose system prompt differs starts a new session, even when the other messages extend the last. Each session is started with
// the system prompt of its own call, then the serve handler's working-directory words.
test("CliHostConversation.AChangedSystemPromptStartsANewSession", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    const words = "Your project is your working directory.";
    rig.engine.onExit("serve", (frame) => (frame.op === "open_key"
      ? { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: words, server_name: "bvn", served: [] } : {}));
    const systemPrompts = async () => {
      const writes = (await rig.engine.folderLog()).writes.filter((path) => path.endsWith("/system.md"));
      return Promise.all(writes.map(async (path) => (await rig.engine.folderRead(path)).text));
    };
    const first = await rig.turnOnOwnProcess(history(["system", "SYSTEM-ONE"], ["user", "first"]), AGENT_ONE, 0, 2, "re:first");
    const firstPrompts = await systemPrompts();
    await rig.turnOnOwnProcess([...history(["system", "SYSTEM-TWO"], ["user", "first"]), message("assistant", first.content), message("user", "second")], AGENT_ONE, 1, 2, "re:second");
    assert.equal(rig.spawns(), 2);
    const everything = joined(rig.children[1]);
    assert.ok(everything.includes("first"), "the new session did not get the whole history");
    assert.ok(everything.includes("second"));
    assert.equal(firstPrompts.length, 1);
    assert.ok(firstPrompts[0].startsWith("SYSTEM-ONE"), firstPrompts[0]);
    assert.ok(firstPrompts[0].endsWith(words), "what follows the role's own part is not exactly the serve handler's working-directory words: " + firstPrompts[0]);
    const now = await systemPrompts();
    assert.equal(now.length, 2);
    assert.ok(now[1].startsWith("SYSTEM-TWO"), now[1]);
    assert.ok(now[1].endsWith(words), now[1]);
  }));

// A call that is not an extension of the last, such as a shorter history, also starts a new session.
test("CliHostConversation.AShorterHistoryStartsANewSession", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    await rig.turnOnOwnProcess(history(["user", "first"]), AGENT_ONE, 0, 2, "re:first");
    await rig.turnOnOwnProcess(history(["user", "unrelated"]), AGENT_ONE, 1, 2, "re:unrelated");
    assert.equal(rig.spawns(), 2);
    assert.deepEqual(textLines(rig.children[1]), ["user:", "unrelated"]);
  }));

// Two callers that name one conversation and differ only in the system prompt get the one conversation: the conversation itself
// starts a new session when its system prompt changes, and the old process ends. The name and the model are the key.
test("CliHostConversation.TheKeyOfAConversationDoesNotHoldItsSystemPrompt", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    const first = await rig.turnOnOwnProcess(history(["system", "SYSTEM-ONE"], ["user", "first"]), AGENT_ONE, 0, 2, "re:first");
    await rig.turnOnOwnProcess([...history(["system", "SYSTEM-TWO"], ["user", "first"]), message("assistant", first.content), message("user", "second")], AGENT_ONE, 1, 2, "re:second");
    assert.equal(rig.spawns(), 2);
    await rig.killed(0);
  }));

// The model still tells two conversations of one name apart: each owns a process of its own, the second does not end the first,
// and each process is written only its own conversation.
test("CliHostConversation.ADifferentModelIsAnotherConversation", () =>
  withRig("hosted_echo_multi", undefined, async (rig) => {
    await rig.turnOnOwnProcess(history(["user", "from-light"]), AGENT_ONE, 0, 2, "re:light", "small");
    await rig.turnOnOwnProcess(history(["user", "from-heavy"]), AGENT_ONE, 1, 2, "re:heavy", "large");
    assert.equal(rig.spawns(), 2);
    assert.ok(!rig.children[0].killed(), "the conversation of the other model ended this one");
    assert.deepEqual(textLines(rig.children[0]), ["user:", "from-light"]);
    assert.deepEqual(textLines(rig.children[1]), ["user:", "from-heavy"]);
  }));

// A conversation its caller still holds is never ended by the idle sweep, however long it waits between turns: its seat keeps its
// process ridden. The caller's release ends it.
test("CliHostConversation.AnIdleConversationItsCallerHoldsIsNeverSwept", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    await rig.turnOnOwnProcess(history(["user", "hi"]), AGENT_ONE, 0, 2, "re:hi");
    assert.ok(!rig.children[0].child.exited, "the kept conversation's process ended with its turn");
    rig.engine.advance(301000);
    rig.engine.advance(301000);
    // The advance is a frame like the release below: the release is the barrier, and the process was not killed before it.
    assert.ok(!rig.children[0].killed(), "the sweep ended a conversation its caller still holds");
    await rig.release(AGENT_ONE);
    await rig.killed(0);
  }));

// A stopped turn writes the vendor's interrupt and is answered "stopped" at once; the library then waits out interrupt_grace_ms
// for the CLI to end its turn, and the process is killed only past it.
test("CliHostConversation.AStoppedTurnWaitsOutTheInterruptGrace", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    const call = rig.call(history(["user", "hi"]), AGENT_ONE);
    const process = await rig.process(0);
    await process.awaitLines(2);
    // The run mode cancels the turn's own ask when it stops it (the client's own answer, "stopped", is the host's), so the call is
    // not awaited: the library's part is the interrupt it writes and the process it ends past the grace.
    call.catch(() => {});
    rig.engine.stop_turn(await call.asked).catch(() => {});
    await process.awaitLines(3);
    const written = process.lines();
    assert.ok(written[2] && typeof written[2] === "object" && "stop" in written[2], JSON.stringify(written[2]));
    assert.ok(!process.killed(), "the process was killed inside the grace");
    rig.engine.advance(3500);
    await rig.killed(0);
  }));

// Releasing a name ends that conversation's process and no other: the other conversation's process stays, and a name already
// released or never made ends nothing.
test("CliHostConversation.ReleaseEndsTheNamedConversationOnly", () =>
  withRig("hosted_echo_multi", undefined, async (rig) => {
    await rig.turnOnOwnProcess(history(["user", "one"]), AGENT_ONE, 0, 2, "re:one");
    await rig.turnOnOwnProcess(history(["user", "two"]), AGENT_TWO, 1, 2, "re:two");
    assert.equal(rig.spawns(), 2);
    await rig.release(AGENT_ONE);
    await rig.killed(0);
    assert.ok(!rig.children[1].killed(), "the release reached the other conversation");
    // A name already released and a name never made are not an error and end nothing: a third conversation started after them is
    // the barrier that shows the releases were handled.
    rig.release(AGENT_ONE);
    rig.release("never-made");
    await rig.turnOnOwnProcess(history(["user", "three"]), "agent-3#1", 2, 2, "re:three");
    assert.ok(!rig.children[1].killed());
    assert.equal(rig.spawns(), 3);
  }));

// Two callers with two names get two conversations that do not see each other's messages: each process is written only its own
// history, and a later turn of one is sent to its process only.
test("CliHostConversation.TwoNamedConversationsStaySeparate", () =>
  withRig("hosted_echo_multi", undefined, async (rig) => {
    const one = await rig.turnOnOwnProcess(history(["user", "one"]), AGENT_ONE, 0, 2, "re:one");
    await rig.turnOnOwnProcess(history(["user", "two"]), AGENT_TWO, 1, 2, "re:two");
    assert.equal(rig.spawns(), 2);
    assert.deepEqual(textLines(rig.children[0]), ["user:", "one"]);
    assert.deepEqual(textLines(rig.children[1]), ["user:", "two"]);
    await rig.turnOnOwnProcess([message("user", "one"), message("assistant", one.content), message("user", "more")], AGENT_ONE, 0, 4, "re:more");
    assert.deepEqual(textLines(rig.children[0]), ["user:", "one", "user:", "more"]);
    assert.deepEqual(textLines(rig.children[1]), ["user:", "two"], "a turn reached the other conversation");
    assert.equal(rig.spawns(), 2);
  }));

// A caller that names a conversation on a vendor whose one process carries many sessions gets its kept session: the first call
// opens it with the history, the next sends only what is new under the same call id. A call that names none opens a session of
// its own on the server mode.
test("CliHostConversation.ConversationModeWhenTheCallerNamesOne", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    const first = rig.call(history(["user", "ping"]), AGENT_ONE);
    const process = await rig.process(0);
    await process.awaitLines(1);
    const opened = openLines(process);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].mode, "conversation");
    assert.equal(opened[0].text, "user:\nping");
    const id = opened[0].open;
    process.answer(id, "re:ping");
    const firstReply = (await first).body;
    assert.equal(firstReply.content, "re:ping");

    const second = rig.call([message("user", "ping"), message("assistant", firstReply.content), message("user", "again")], AGENT_ONE);
    await process.awaitLines(2);
    assert.deepEqual(process.lines()[1], { send: id, text: "user:\nagain" });
    process.answer(id, "re:again");
    assert.equal((await second).body.content, "re:again");

    const plain = rig.call(history(["user", "solo"]), "");
    await process.awaitLines(3);
    const now = openLines(process);
    assert.equal(now.length, 2, "the call that names no conversation opened no session of its own");
    assert.equal(now[1].mode, "server");
    assert.equal(now[1].text, "user:\nsolo");
    process.answer(now[1].open, "echo:solo");
    await plain;
    assert.equal(rig.spawns(), 1);
  }));

/** The facts of a vendor with its conversation mode taken out. */
const withoutConversationMode = (facts) => {
  delete facts.modes.conversation;
  facts.process.carries = facts.process.carries.filter((name) => name !== "conversation");
};

// A vendor whose facts say it cannot keep a conversation (no_conversation, with the reason) keeps none: a caller that names one is
// refused with the reason, no process starts and no session opens.
test("CliHostConversation.AVendorWithNoConversationModeKeepsNoConversation", () =>
  withRig("hosted_echo_shared", (facts) => {
    facts.no_conversation = "the made-up CLI forgets every message once it has answered it";
    withoutConversationMode(facts);
  }, async (rig) => {
    const first = (await rig.call(history(["user", "ping"]), AGENT_ONE).catch((failure) => failure)).body;
    assert.ok(["error", "empty"].includes(first.finish_reason) && first.error, "the refusal says nothing");
    const second = (await rig.call([message("user", "ping"), message("assistant", "re:ping"), message("user", "again")], AGENT_ONE).catch((failure) => failure)).body;
    assert.equal(second.finish_reason, "error");
    assert.equal(rig.engine.spawned(), 0, "a process was started for a conversation the vendor cannot keep");
  }));

// Keeping the conversation is the default: on a vendor whose one process carries server sessions and that has no conversation mode
// (the Grok and Codex form), a named conversation is one server session, opened by its first turn, and a later turn is sent to
// that session under its call id.
test("CliHostConversation.ANamedConversationRidesOneServerSessionWhereTheVendorHasNoConversationMode", () =>
  withRig("hosted_echo_shared", withoutConversationMode, async (rig) => {
    const first = rig.call(history(["user", "ping"]), AGENT_ONE);
    const process = await rig.process(0);
    await process.awaitLines(1);
    const opened = openLines(process);
    assert.equal(opened.length, 1);
    const id = opened[0].open;
    process.answer(id, "re:ping");
    assert.ok(!(await first).body.error);
    const second = rig.call([message("user", "ping"), message("assistant", "re:ping"), message("user", "again")], AGENT_ONE);
    await process.awaitLines(2);
    assert.deepEqual(process.lines()[1], { send: id, text: "user:\nagain" }, "the later turn did not go to the session its first turn opened");
    process.answer(id, "re:again");
    assert.equal((await second).body.content, "re:again");
  }));

/** How many lines naming @p field with the value @p call the process was written. */
const linesWith = (process, field, call) => process.lines().filter((line) => line && typeof line === "object" && line[field] === call).length;

// A kept session is given up only when it is gone: the process that carried it died between two turns, so the next turn opens a
// fresh session with the conversation's transcript, the turn is answered, and the log says the kept session was gone.
test("CliHostConversation.ALostSessionIsOpenedAgainWithItsTranscriptAndTheLogSaysSo", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    rig.engine.logStart();
    const first = rig.call(history(["user", "ping"]), AGENT_ONE);
    const process = await rig.process(0);
    await process.awaitLines(1);
    process.answer(openLines(process)[0].open, "re:ping");
    await first;
    process.exit(1);
    const second = rig.call([message("user", "ping"), message("assistant", "re:ping"), message("user", "again")], AGENT_ONE);
    const next = await rig.process(1);
    await next.awaitLines(1);
    const reopened = openLines(next);
    assert.equal(reopened.length, 1);
    assert.ok(reopened[0].text.includes("ping"), `the fresh session was not given the conversation: ${reopened[0].text}`);
    assert.ok(reopened[0].text.includes("again"), reopened[0].text);
    next.answer(reopened[0].open, "re:again");
    assert.ok(!(await second).body.error);
    const logs = await rig.engine.logTake();
    assert.ok(logs.some((line) => line.includes("[INFO ") && line.includes("is gone")), "the log does not say the kept session was gone");
  }));

// On a vendor whose one process carries many sessions, releasing a name ends that conversation's session and no other: the
// vendor's stop is written under its call id only, the process and the other conversation stay, and a name already released or
// never made writes nothing.
test("CliHostConversation.ReleaseEndsOnlyTheNamedSessionOnOneProcess", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    const one = rig.call(history(["user", "one"]), AGENT_ONE);
    const two = rig.call(history(["user", "two"]), AGENT_TWO);
    const process = await rig.process(0);
    await process.awaitLines(2);
    const oneId = process.callOf("user:\none");
    const twoId = process.callOf("user:\ntwo");
    assert.ok(oneId && twoId);
    process.answer(oneId, "re:one");
    process.answer(twoId, "re:two");
    await one;
    await two;
    rig.release(AGENT_ONE);
    await process.awaitLines(3);
    assert.equal(linesWith(process, "stop", oneId), 1);
    assert.equal(linesWith(process, "stop", twoId), 0, "the release reached the other conversation");
    assert.ok(!process.killed(), "the process the other conversation sits on was killed");
    // A name already released and a name never made write nothing: a third conversation opened after them is the next line.
    rig.release(AGENT_ONE);
    rig.release("never-made");
    const three = rig.call(history(["user", "three"]), "agent-3#1");
    await process.awaitLines(4);
    assert.equal(linesWith(process, "stop", oneId), 1, "a second release wrote a second stop");
    assert.equal(linesWith(process, "stop", twoId), 0);
    const threeId = process.callOf("user:\nthree");
    assert.ok(threeId);
    process.answer(threeId, "re:three");
    await three;
  }));

// Two conversations on the one process that carries many sessions do not see each other's messages: each opens under its own call
// id with only its own history, and a later turn of one is sent under its id only.
test("CliHostConversation.TwoNamedConversationsShareOneProcessAndStaySeparate", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    const one = rig.call(history(["user", "one"]), AGENT_ONE);
    const two = rig.call(history(["user", "two"]), AGENT_TWO);
    const process = await rig.process(0);
    await process.awaitLines(2);
    const oneId = process.callOf("user:\none");
    const twoId = process.callOf("user:\ntwo");
    assert.ok(oneId && twoId);
    assert.notEqual(oneId, twoId);
    for (const open of openLines(process)) assert.ok(open.text === "user:\none" || open.text === "user:\ntwo", `an opening carried the other conversation: ${open.text}`);
    process.answer(oneId, "re:one");
    process.answer(twoId, "re:two");
    const oneReply = (await one).body;
    await two;
    const again = rig.call([message("user", "one"), message("assistant", oneReply.content), message("user", "more")], AGENT_ONE);
    await process.awaitLines(3);
    assert.equal(linesWith(process, "send", oneId), 1);
    assert.equal(linesWith(process, "send", twoId), 0, "a turn of one conversation reached the other");
    process.answer(oneId, "re:more");
    await again;
    assert.equal(rig.spawns(), 1, "the two conversations did not share the vendor's one process");
  }));

/** A message of @p role holding @p content that is brief @p brief, opening work when @p opens (0: no brief). */
const marked = (role, content, brief, opens) => ({ ...message(role, content), brief, opens });

// A conversation that cannot extend the session it holds opens a fresh one at the newest request that opens work, led by the line
// naming the earlier briefs, never with the whole history; while the session holds, the next turn is sent only its new messages.
test("CliHostConversation.AFreshOpeningStartsAtTheNewestWorkOpeningRequest", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    let messages = [message("system", "SYSTEM-TEXT"), marked("user", "REQUEST-ONE the red", 1, true)];
    const first = await rig.turnOnOwnProcess(messages, AGENT_ONE, 0, 2, "re:one");
    // The session holds: the next request is sent alone, with no line naming the earlier briefs.
    messages = [...messages, message("assistant", first.content), marked("user", "REQUEST-TWO the green", 2, true)];
    const second = await rig.turnOnOwnProcess(messages, AGENT_ONE, 0, 4, "re:two");
    assert.deepEqual(textLines(rig.children[0]), ["user:", "REQUEST-ONE the red", "user:", "REQUEST-TWO the green"], "the held session was not sent only its new message");
    // The earlier request is rewritten (a window closed a view in it): the history no longer extends the session.
    messages[1] = { ...messages[1], content: "REQUEST-ONE rewritten", text: "REQUEST-ONE rewritten" };
    messages = [...messages, message("assistant", second.content), marked("user", "NUDGE go on", 0, false)];
    await rig.turnOnOwnProcess(messages, AGENT_ONE, 1, 2, "re:fresh");
    assert.equal(rig.spawns(), 2, "a changed prefix must start a new session");
    const opening = joined(rig.children[1]);
    assert.ok(!opening.includes("REQUEST-ONE"), `the fresh session replayed the earlier request: ${opening}`);
    assert.ok(opening.includes("briefs 1 to 1"), `no line names the earlier briefs: ${opening}`);
    const lead = opening.indexOf("read_brief");
    const green = opening.indexOf("REQUEST-TWO the green");
    const nudge = opening.indexOf("NUDGE go on");
    assert.ok(lead >= 0 && green >= 0 && nudge >= 0, opening);
    assert.ok(lead < green && green < nudge, opening);
  }));

// A kept conversation its agent moved to another model of its role is the same name at that model: the library opens a fresh
// session for it there, given the transcript from the newest request that opens work, led by the line naming the earlier briefs,
// and sends nothing of the moved turn to the session it left, which stays until the agent's release. The release ends every
// session of the name.
test("CliHostConversation.AKeptConversationMovedToAnotherModelOpensAFreshSessionWithTheTranscript", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    let messages = [message("system", "SYSTEM-TEXT"), marked("user", "REQUEST-ONE write the parser", 1, true)];
    const first = rig.call(messages, AGENT_ONE, "large");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const largeId = process.callOf("REQUEST-ONE write the parser");
    assert.ok(largeId, joined(process));
    process.answer(largeId, "re:one");
    const one = (await first).body;
    // The session holds: the next request is its next message.
    messages = [...messages, message("assistant", one.content), marked("user", "REQUEST-TWO test the parser", 2, true)];
    const second = rig.call(messages, AGENT_ONE, "large");
    await process.awaitLines(2);
    assert.equal(linesWith(process, "send", largeId), 1, "the held session was not sent its next request");
    process.answer(largeId, "re:two");
    const two = (await second).body;
    // The next turn is moved: the same history, under the same name, goes to the role's other model.
    messages = [...messages, message("assistant", two.content), message("user", "RESULT of the read")];
    const moved = rig.call(messages, AGENT_ONE, "small");
    await process.awaitLines(3);
    const opened = openLines(process);
    assert.equal(opened.length, 2, `the moved turn opened no session of its own: ${joined(process)}`);
    const smallId = opened[1].open;
    assert.ok(smallId && smallId !== largeId);
    assert.equal(opened[1].model, "small");
    const opening = opened[1].text;
    assert.ok(!opening.includes("REQUEST-ONE"), `the fresh session replayed the earlier request: ${opening}`);
    const lead = opening.indexOf("briefs 1 to 1");
    const start = opening.indexOf("REQUEST-TWO test the parser");
    const result = opening.indexOf("RESULT of the read");
    assert.ok(lead >= 0 && start >= 0 && result >= 0 && lead < start && start < result, opening);
    assert.equal(linesWith(process, "send", largeId), 1, "the moved turn was sent to the session it left");
    assert.equal(linesWith(process, "stop", largeId), 0, "the move ended the session it left");
    process.answer(smallId, "re:moved");
    assert.equal((await moved).body.content, "re:moved");
    // The agent's release ends every session of its name: the one it left and the one it moved to.
    rig.release(AGENT_ONE);
    await process.awaitLines(5);
    assert.equal(linesWith(process, "stop", largeId), 1, "the session left was not ended by the release");
    assert.equal(linesWith(process, "stop", smallId), 1, "the session moved to was not ended by the release");
  }));

// A CLI given more than it takes cuts the request from its end, so every text the library sends a conversation is bound by the
// longest prompt the plugin's CLI takes (the facts' prompt_chars): the newest message whole and last, the turns before it while
// they fit, newest first.
test("CliHostConversation.AKeptConversationsTranscriptIsBound", () =>
  withRig("hosted_echo_shared", (facts) => { facts.prompt_chars = 400; }, async (rig) => {
    const limit = 400;
    const newest = `NEWEST-ASK ${"n".repeat(120)}`;
    const messages = [message("system", "SYSTEM-TEXT"), message("user", `FIRST-DIRECTIVE ${"r".repeat(150)}`), message("assistant", `FIRST-REPLY ${"a".repeat(150)}`),
                      message("user", `SECOND-ASK ${"s".repeat(40)}`), message("assistant", `SECOND-REPLY ${"b".repeat(40)}`), message("user", newest)];
    const first = rig.call(messages, AGENT_ONE, "large");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const opened = openLines(process);
    assert.equal(opened.length, 1, joined(process));
    const id = opened[0].open;
    const opening = opened[0].text;
    assert.ok(opening.length <= limit, `the fresh session was opened with more than the CLI takes: ${opening}`);
    assert.ok(!opening.includes("FIRST-DIRECTIVE"), `the oldest turn was kept: ${opening}`);
    assert.ok(opening.includes(newest), `the newest message was cut: ${opening}`);
    assert.equal(opening.lastIndexOf(newest), opening.length - newest.length, `the newest message is not last: ${opening}`);
    process.answer(id, "re:first");
    await first;
    // The kept session: the history grew by three messages past the limit between two turns.
    const latest = `LATEST-ASK ${"l".repeat(100)}`;
    const grown = [...messages, message("assistant", "re:first"), message("user", `MIDDLE-ASK ${"m".repeat(150)}`), message("assistant", `MIDDLE-REPLY ${"k".repeat(150)}`), message("user", latest)];
    const second = rig.call(grown, AGENT_ONE, "large");
    await process.awaitLines(2);
    const sent = process.lines()[1];
    assert.equal(sent.send, id, JSON.stringify(sent));
    assert.ok(sent.text.length <= limit, `the kept session was sent more than the CLI takes: ${sent.text}`);
    assert.ok(!sent.text.includes("MIDDLE-ASK"), `the oldest turn since the last was kept: ${sent.text}`);
    assert.ok(sent.text.includes(latest), `the newest message was cut: ${sent.text}`);
    assert.equal(sent.text.lastIndexOf(latest), sent.text.length - latest.length, `the newest message is not last: ${sent.text}`);
    process.answer(id, "re:second");
    assert.ok(!(await second).body.error);
  }));

/** Sends @p messages as a turn of @p name (process @p index), waits until the process was written @p breaks lines, prints @p events. */
async function turnPrinting(rig, messages, name, index, breaks, events) {
  const call = rig.call(messages, name);
  const process = await rig.process(index);
  await process.awaitLines(breaks);
  process.say(events);
  return (await call).body;
}

// A turn that ended with no text is kept by the tool loop as no reply: its next history is the messages it sent plus the kick, with
// no assistant message between. The session was sent the first turn and nothing of the empty reply, so it is sent the kick alone.
test("CliHostConversation.AKickAfterAReplyWithNoTextIsTheSessionsNextMessage", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    const messages = history(["system", "SYSTEM-TEXT"], ["user", "task"]);
    const first = await turnPrinting(rig, messages, AGENT_ONE, 0, 2, [{ name: "turn_end" }]);
    assert.equal(first.finish_reason, "empty", first.error);
    await rig.turnOnOwnProcess([...messages, message("user", "Continue.")], AGENT_ONE, 0, 4, "re:kick");
    assert.equal(rig.spawns(), 1, `the kick opened a fresh session: ${joined(rig.children[0])}`);
    assert.deepEqual(textLines(rig.children[0]), ["user:", "task", "user:", "Continue."], "the live session was sent more than the kick");
  }));

// A reply of white space only is no text to the loop either, so the history that follows it holds no assistant message and the
// session stays in step.
test("CliHostConversation.AReplyOfWhiteSpaceOnlyKeepsTheSessionInStep", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    const messages = history(["system", "SYSTEM-TEXT"], ["user", "task"]);
    await rig.turnOnOwnProcess(messages, AGENT_ONE, 0, 2, " \n ");
    await rig.turnOnOwnProcess([...messages, message("user", "Continue.")], AGENT_ONE, 0, 4, "re:kick");
    assert.equal(rig.spawns(), 1, `a reply of white space made the session restart: ${joined(rig.children[0])}`);
    assert.deepEqual(textLines(rig.children[0]), ["user:", "task", "user:", "Continue."]);
  }));

// The loop may keep a reply in other words than the session said it. The assistant message standing first among the new ones is
// the loop's record of the session's own reply, whatever it holds: it is not sent back, and what follows it is sent alone.
test("CliHostConversation.AReplyKeptInOtherWordsKeepsTheSessionInStep", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    const messages = history(["system", "SYSTEM-TEXT"], ["user", "task"]);
    await rig.turnOnOwnProcess(messages, AGENT_ONE, 0, 2, "what the session said");
    await rig.turnOnOwnProcess([...messages, message("assistant", "the same reply in other words"), message("user", "NEXT")], AGENT_ONE, 0, 4, "re:next");
    assert.equal(rig.spawns(), 1, `a reply kept in other words made the session restart: ${joined(rig.children[0])}`);
    assert.deepEqual(textLines(rig.children[0]), ["user:", "task", "user:", "NEXT"], "the session was sent the loop's copy of its own reply");
  }));

// A history that is what the session was sent plus its own reply has nothing new: the turn is refused in words, and nothing is
// written to the session.
test("CliHostConversation.AHistoryWithNothingNewIsRefused", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    const messages = history(["system", "SYSTEM-TEXT"], ["user", "task"]);
    await rig.turnOnOwnProcess(messages, AGENT_ONE, 0, 2, "what the session said");
    const refused = (await rig.call([...messages, message("assistant", "what the session said")], AGENT_ONE).catch((failure) => failure)).body;
    assert.ok(["error", "empty"].includes(refused.finish_reason), JSON.stringify(refused));
    assert.ok(refused.error.includes("was sent nothing new"), refused.error);
    assert.equal(rig.spawns(), 1, "the refused turn opened a session");
    assert.deepEqual(textLines(rig.children[0]), ["user:", "task"], "the refused turn wrote to the session");
  }));

// Two conversations on one shared vendor (a coordinator and an orchestrator) keep their own sessions and histories side by side
// without crossing.
test("CliHostConversation.TwoOnOneVendorKeepTheirOwnConversations", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    let coord = history(["system", "COORD-SYS"], ["user", "coord open"]);
    const coordOne = rig.call(coord, "coordinator#1");
    const process = await rig.process(0);
    await process.awaitLines(1);
    const coordId = process.lines()[process.lines().length - 1].open;
    assert.ok(coordId);
    process.answer(coordId, "coord first");
    await coordOne;
    const orchOne = rig.call(history(["system", "ORCH-SYS"], ["user", "orch open"]), "orchestrator#1");
    await process.awaitLines(2);
    const orchId = process.lines()[process.lines().length - 1].open;
    assert.ok(orchId);
    assert.notEqual(orchId, coordId);
    process.answer(orchId, "orch first");
    await orchOne;
    coord = [...coord, message("assistant", "coord first"), message("user", "coord next")];
    const coordTwo = rig.call(coord, "coordinator#1");
    await process.awaitLines(3);
    const send = process.lines()[process.lines().length - 1];
    assert.equal(send.send, coordId);
    assert.equal(send.text, "user:\ncoord next");
    process.answer(coordId, "coord second");
    assert.equal((await coordTwo).body.content, "coord second");
  }));

/** The facts of hosted_scripted with its server and conversation modes framed in JSON-RPC. */
const framedInJsonRpc = (facts) => {
  for (const mode of ["server", "conversation"]) {
    facts.modes[mode].framing = "jsonrpc";
    facts.modes[mode].jsonrpc_version = true;
    facts.modes[mode].concurrent = false;
  }
};

/** The session/open requests the library wrote to a JSON-RPC process. */
const sessionOpens = (process) => process.lines().filter((line) => line && typeof line === "object" && line.method === "session/open");

// Lines a CLI prints that are no message are warned once per reason, not once per line, on a conversation whose process frames in
// JSON-RPC: the open is a request the library numbered, and the turn ends on its response.
test("CliHostConversation.JunkLinesAreWarnedOncePerReason", () =>
  withRig("hosted_scripted", framedInJsonRpc, async (rig) => {
    rig.engine.logStart();
    const call = rig.call(history(["user", "hi"]), AGENT_ONE);
    const process = await rig.process(0);
    await process.child.awaitStdin(() => sessionOpens(process).length >= 1);
    const open = sessionOpens(process)[0];
    assert.equal(open.params.text, "user:\nhi");
    process.child.line("a banner");
    process.child.line("[1]");
    process.child.line("another banner");
    process.child.line("[2]");
    process.child.line(JSON.stringify({ jsonrpc: "2.0", id: open.id, result: { text: "ok" } }));
    const response = (await call).body;
    assert.ok(!response.error, response.error);
    assert.equal(response.content, "ok");
    const warnings = (await rig.engine.logTake()).filter((line) => line.includes("[WARN ") && line.includes("dropped"));
    assert.equal(warnings.length, 2, "one warning for the lines that are not JSON and one for the elements that are not objects");
  }));

// A request from the CLI during a turn reaches the vendor; the reply it gives is written back under the CLI's own id, and the turn
// goes on to its end.
test("CliHostConversation.ARequestFromTheCliIsAnsweredUnderItsOwnId", () =>
  withRig("hosted_scripted", framedInJsonRpc, async (rig) => {
    const call = rig.call(history(["user", "hi"]), AGENT_ONE);
    const process = await rig.process(0);
    await process.child.awaitStdin(() => sessionOpens(process).length >= 1);
    const open = sessionOpens(process)[0];
    process.child.line(JSON.stringify({ jsonrpc: "2.0", id: "srv-9", method: "permission/ask", params: { what: "write" } }));
    await process.child.awaitStdin(() => process.lines().some((line) => line && typeof line === "object" && line.id === "srv-9"));
    process.child.line(JSON.stringify({ jsonrpc: "2.0", id: open.id, result: { text: "ok" } }));
    assert.ok(!(await call).body.error);
    const answer = process.lines().filter((line) => line && typeof line === "object" && line.id === "srv-9").pop();
    assert.ok(!("method" in answer));
    assert.equal(answer.result.allow, true, JSON.stringify(answer));
    assert.equal(answer.result.what, "write");
  }));

// The process that carried a kept session has exited and the host has marked it ended, but the plugin has not yet heard the exit
// (its stderr is still open): the next turn's write is refused as not live. The host's answer is the process's end for the library
// at once: the turn opens a fresh session with the conversation's transcript on a new process, without waiting for the exit to be
// told, and the old process is never chosen again. The exit is told later all the same, and the plugin still hears it.
test("CliHostConversation.ATurnWhoseKeptProcessTheHostCallsNotLiveOpensAgainAtOnce", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    rig.engine.logStart();
    const first = rig.call(history(["user", "ping"]), AGENT_ONE);
    const process = await rig.process(0);
    await process.awaitLines(1);
    process.answer(openLines(process)[0].open, "re:ping");
    await first;
    process.exit(1, { holdStderr: true });
    // The service has read the exit and the process refuses a write from now on, while the plugin is not told yet.
    await rig.engine.changed(() => rig.engine.freed.length >= 1, "the process's place to be freed");
    const topic = `plugin.${rig.vendor.id}.process_ended`;
    assert.ok(!rig.engine.bus.some((line) => line.bus === topic), "the exit was told although it was held back");
    const second = rig.call([message("user", "ping"), message("assistant", "re:ping"), message("user", "again")], AGENT_ONE);
    const next = await rig.process(1);
    assert.ok(!rig.engine.bus.some((line) => line.bus === topic), "the new process waited for the old process's exit to be told");
    await next.awaitLines(1);
    const reopened = openLines(next);
    assert.equal(reopened.length, 1);
    assert.ok(reopened[0].text.includes("ping") && reopened[0].text.includes("again"), `the fresh session was not given the conversation: ${reopened[0].text}`);
    next.answer(reopened[0].open, "re:again");
    assert.equal((await second).body.content, "re:again");
    assert.ok((await rig.engine.logTake()).some((line) => line.includes("is gone")), "the log does not say the kept session was gone");
    assert.equal(rig.spawns(), 2);
    process.child.stderrEnd();
    await rig.engine.awaitBus(topic);
  }));

// A conversation whose first turn comes while the plugin's one process has exited, its exit not yet told, is seated on that
// process, and its open is refused as not live. The open that was refused is opened at once on a new process, with the turn's
// transcript, without waiting for the exit to be told.
test("CliHostConversation.ANewConversationWhoseOpenTheHostCallsNotLiveOpensOnANewProcess", () =>
  withRig("hosted_echo_shared", undefined, async (rig) => {
    const first = rig.call(history(["user", "ping"]), AGENT_ONE);
    const process = await rig.process(0);
    await process.awaitLines(1);
    process.answer(openLines(process)[0].open, "re:ping");
    await first;
    process.exit(1, { holdStderr: true });
    await rig.engine.changed(() => rig.engine.freed.length >= 1, "the process's place to be freed");
    const topic = `plugin.${rig.vendor.id}.process_ended`;
    const other = rig.call(history(["user", "hello"]), AGENT_TWO);
    const next = await rig.process(1);
    assert.ok(!rig.engine.bus.some((line) => line.bus === topic), "the new process waited for the old process's exit to be told");
    await next.awaitLines(1);
    const reopened = openLines(next);
    assert.equal(reopened.length, 1);
    assert.equal(reopened[0].text, "user:\nhello");
    next.answer(reopened[0].open, "re:hello");
    assert.equal((await other).body.content, "re:hello");
    process.child.stderrEnd();
    await rig.engine.awaitBus(topic);
  }));

// A named turn that is stopped while it waits for a process of its own is ended there: and when a place frees up no process is
// started for the turn that is gone, so the next conversation's process is the next one the plugin starts.
test("CliHostConversation.AStoppedTurnStillWaitingForItsProcessEndsThere", () =>
  withRig("hosted_echo", undefined, async (rig) => {
    await rig.turnOnOwnProcess(history(["user", "one"]), AGENT_ONE, 0, 2, "re:one");
    const timers = rig.engine.timers.length;
    const two = rig.call(history(["user", "two"]), AGENT_TWO);
    await rig.engine.awaitTimers(timers + 1);
    await rig.engine.ask("account", "status", {});
    two.catch(() => {});
    rig.engine.stop_turn(await two.asked).catch(() => {});
    rig.children[0].exit(0);
    const three = rig.call(history(["user", "three"]), "agent-3#1");
    const second = await rig.process(1);
    await second.awaitLines(2);
    assert.deepEqual(textLines(second), ["user:", "three"], "the process the place freed went to the turn that was stopped");
    second.say([{ name: "reply", text: "re:three" }, { name: "turn_end" }]);
    assert.ok(!(await three).body.error);
    assert.equal(rig.spawns(), 2);
  }));

// A turn has one clock: the time it waited for a process of its own is spent from the clock the turn then runs on. With a clock
// of 100 s, a turn that waited 60 s for its process times out 40 s into the turn, not 100 s.
test("CliHostConversation.ATurnHasOneClockForItsWaitForAProcessAndItsRun", async () => {
  const vendor = await loadVendor("hosted_echo", { librarySettings: { cli_host: { call_timeout_s: 100 } } });
  const { engine } = vendor;
  const children = [];
  try {
    const first = engine.post(turn(vendor, "one", { conversation: AGENT_ONE, model: "large", messages: history(["user", "one"]) }));
    children.push(server(await engine.nextSpawn()));
    await children[0].awaitLines(2);
    children[0].say([{ name: "reply", text: "re:one" }, { name: "turn_end" }]);
    await first;
    const timers = engine.timers.length;
    const two = engine.post(turn(vendor, "two", { conversation: AGENT_TWO, model: "large", messages: history(["user", "two"]) }));
    await engine.awaitTimers(timers + 1);
    await engine.ask("account", "status", {});
    engine.advance(60000);
    children[0].exit(0);
    children.push(server(await engine.nextSpawn()));
    await children[1].awaitLines(2);
    await engine.ask("account", "status", {});
    engine.advance(41000);
    const response = (await two.catch((failure) => failure)).body;
    assert.equal(response.finish_reason, "timeout", response.error);
  } finally {
    engine.stop();
  }
});

// A served call of a later turn of a conversation is served in the folder the conversation's session was opened in, as the first
// turn's are: the CLI keeps working there, so the paths it names are that folder's.
test("CliHostConversation.ALaterTurnsServedCallRunsUnderTheSessionsFolder", async () => {
  const vendor = await loadVendor("hosted_echo_shared");
  const { engine } = vendor;
  const served = [];
  engine.onExit("serve", (frame) => {
    if (frame.op === "open_key") return { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [] };
    if (frame.op === "serve") { served.push(frame); return { allow: true }; }
    return {};
  });
  try {
    const first = engine.post(turn(vendor, "one", { conversation: AGENT_ONE, messages: history(["user", "one"]) }), (await engine.agent("agent-first")).token);
    const process = server(await engine.nextSpawn());
    await process.awaitLines(1);
    const id = process.callOf("user:\none");
    const folder = openLines(process)[0].dir;
    assert.ok(id && folder, "the session's open did not name its folder");
    process.answer(id, "re:one");
    const reply = (await first).body;
    const again = engine.post(turn(vendor, "more", { conversation: AGENT_ONE, messages: [message("user", "one"), message("assistant", reply.content), message("user", "more")] }), (await engine.agent("agent-second")).token);
    await process.awaitLines(2);
    assert.equal(linesWith(process, "send", id), 1);
    const hook = await engine.hook("run-key-1", JSON.stringify({ tool_name: "Grep", tool_input: { pattern: "needle" }, tool_use_id: "c2", agent_id: id }));
    assert.ok(hook.out !== undefined, "the hook was never answered");
    assert.equal(served[0].root, folder, "the later turn's served call was served in the process's folder, not the session's own");
    process.answer(id, "re:more");
    await again;
  } finally {
    engine.stop();
  }
});
