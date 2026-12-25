// The library's turn context: how the segments a turn carries reach the CLI (the invocation, the prompt or the message), what a
// served call brings back to a later turn, and what a restart carries.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads hosted_echo (no process block, so each named conversation owns a process) with the context channel and the
// after-tool switch its facts name, plays the made-up CLI from the case (the hook it sends on its process's relay key, a read it
// makes) and reads the lines the library wrote to the process. A conversation's message is its words.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn } from "./cli_server.mjs";

const CONVERSATION = "agent-1#1";

const has = (text, part) => text.includes(part);
const memory = (id, text, subjectFile = "") => ({ id, type: "Memory", text, subject_file: subjectFile });
const message = (role, content, segments = []) => ({ role, content, text: content, segments });

/** The text of one line the library wrote: a line that is not JSON is its own text, an object is its dump. */
const textOf = (line) => (typeof line === "string" ? line : JSON.stringify(line));

/** Every line the library wrote to the process, joined with line breaks (an open's transcript is not a second write). */
const joined = (process) => process.lines().map((line) => {
  if (line && typeof line === "object" && !Array.isArray(line)) { const { transcript, ...rest } = line; return textOf(rest); }
  return textOf(line);
}).join("\n") + "\n";

/** The text of the message that ends with @p lastWords, starting after the message that ended at @p from. */
const messageEnding = (text, from, lastWords) => {
  const at = text.indexOf(lastWords, from);
  return at < 0 ? "" : text.slice(from, at + lastWords.length);
};

const countOf = (text, part) => text.split(part).length - 1;

/** The context a hook printed: the member "context" of an object, else the printed text as it is. */
const contextOf = (printed) => {
  let parsed;
  try { parsed = JSON.parse(printed); } catch { return printed; }
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed.context ?? "") : "";
};

const vendorRead = (useId, caller = "") => JSON.stringify({ tool_name: "Read", tool_input: { file_path: "src/a.cpp" }, tool_use_id: useId, agent_id: caller });
const contextHook = (caller = "") => JSON.stringify(caller ? { event: "context", agent_id: caller } : { event: "context" });

const kFinding = "FINDING-1 a.cpp has a long line";
const broughtMemory = (text = "MEM-READ the file a.cpp is the lease") => ({ id: "memory:fact:9:1", text });
const listedMemory = (text = "MEM-READ the file a.cpp is the lease") => memory("memory:fact:9:1", text, "src/a.cpp");

/**
 * A named conversation on hosted_echo, on a mode whose context channel and after-tool switch the case sets. A turn is played
 * from the made-up CLI's side: once the library has written the turn's line, the CLI asks for the turn's context once when the
 * channel is a hook, reads a file and asks for the after-tool context of that read when the case says so, and prints its reply.
 */
async function withContext(channel, afterTool, body) {
  const vendor = await loadVendor("hosted_echo", {
    edit: (facts) => {
      facts.tools.Read = { form: "read" };
      facts.modes.conversation.context = channel;
      facts.modes.conversation.after_tool = afterTool;
    },
  });
  const { engine } = vendor;
  const agent = await engine.agent("agent-agent");
  // The serve exit answers the keys the library opens and each served read: the verdict a case sets is the answer.
  const state = { verdict: { allow: true }, reads: 0, brings: null, served: [] };
  engine.onExit("serve", (frame) => {
    if (frame.op === "open_key") return { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [] };
    if (frame.op === "serve") {
      state.served.push(frame);
      return state.verdict;
    }
    return {};
  });
  const children = [];
  const rig = {
    engine, vendor, state, children,
    hookChannel: channel === "invocation" || channel === "prompt",
    contexts: [], afterToolContext: "", lateContext: "",
    readInTurn: false, contextAfterRead: false, inTurn: null,
    spawns: () => children.length,
    server: (index) => children[index],
    /** The first served read brings @p finding and @p memories. */
    firstReadBrings(finding, memories) { state.brings = { text: finding, memories }; },
    readsServed: () => state.served.filter((frame) => frame.served_tool === "read_file").length,
    /** The hook the made-up CLI sends on the relay key of process @p index, answered by the library. */
    async hookOn(index, input) { return (await engine.hook(`run-key-${index + 1}`, input)).out; },
    async contextOn(index, caller = "") { return contextOf(await rig.hookOn(index, contextHook(caller))); },
    /** Plays one turn over @p history on process number @p index: waits for the library's lines, plays the CLI's requests and
     *  prints a reply of "re:" and the turn's last text. The answer of the call. */
    async turn(history, index) {
      // With no index the turn goes to the process that answers for it: the first one, or a new one started in its place.
      const anyProcess = index === null;
      if (anyProcess) index = 0;
      let before = children[index] ? children[index].lines().length : 0;
      const last = history[history.length - 1].content;
      const call = engine.post(turn(vendor, last, { conversation: CONVERSATION, messages: history }), agent.token);
      if (!children[index]) children[index] = server(await engine.nextSpawn());
      else if (anyProcess) {
        const never = () => new Promise(() => {});
        const started = await Promise.race([engine.nextSpawn().catch(never), children[index].awaitLines(before + 1).then(() => null, never)]);
        if (started !== null) {
          index = 1;
          before = 0;
          children[index] = server(started);
        }
      }
      const child = children[index];
      await child.awaitLines(before + 1);
      if (rig.hookChannel) rig.contexts.push(await rig.contextOn(index));
      if (rig.inTurn) await rig.inTurn(index);
      if (rig.readInTurn) {
        state.verdict = { allow: true };
        if (state.brings && rig.reads === 0) state.verdict = { allow: true, brought: state.brings };
        const useId = `c${++rig.reads}`;
        await rig.hookOn(index, vendorRead(useId));
        if (afterTool) rig.afterToolContext = contextOf(await rig.hookOn(index, JSON.stringify({ event: "after_tool", tool_use_id: useId })));
        if (rig.contextAfterRead) rig.lateContext = await rig.contextOn(index);
      }
      child.say([{ name: "reply", text: `re:${last}` }, { name: "turn_end" }]);
      return (await call).body;
    },
    reads: 0,
  };
  try {
    await body(rig);
  } finally {
    engine.stop();
  }
}

// A segment that arrives or leaves never ends the session, because the conversation is compared without its segments; each
// turn's hook hands the CLI the segments that are live then. A new system front does end it.
test("CliHostContext.SegmentsNeverEndTheSession", () =>
  withContext("invocation", false, async (rig) => {
    const a = memory("memory:fact:1:1", "MEM-A the lease runs to May");
    const b = memory("memory:fact:2:1", "MEM-B the tenant is called Emma");
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [a])], 0);
    const second = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [a]), message("assistant", first.content), message("user", "TWO-TEXT")], 0);
    // A has left and B has arrived, on messages the CLI already holds and on a new one.
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT"),
                    message("assistant", second.content), message("user", "THREE-TEXT", [b])], 0);
    assert.equal(rig.spawns(), 1, "a segment arriving or leaving ended the session");
    assert.equal(rig.contexts.length, 3, "the CLI's hook runs once per turn");
    assert.ok(has(rig.contexts[0], "MEM-A"));
    assert.ok(has(rig.contexts[1], "MEM-A"));
    assert.ok(!has(rig.contexts[2], "MEM-A"), "a segment that left is not sent again");
    assert.ok(has(rig.contexts[2], "MEM-B"));
    for (const line of rig.server(0).lines()) assert.ok(!has(textOf(line), "MEM-"), `an ephemeral channel keeps the context out of the messages: ${textOf(line)}`);
    // A new system front still starts a new session.
    await rig.turn([message("system", "OTHER"), message("user", "ONE-TEXT")], 1);
    assert.equal(rig.spawns(), 2);
  }));

// An invocation or prompt channel hands the CLI's hook every segment live in the history, in the history's order, and sends none
// of them in a message.
for (const channel of ["invocation", "prompt"]) {
  test(`CliHostContext.InvocationChannelCarriesTheLiveSegments_On${channel === "invocation" ? "TheInvocation" : "ThePrompt"}Channel`, () =>
    withContext(channel, false, async (rig) => {
      const a = memory("memory:fact:1:1", "MEM-A the lease runs to May");
      const b = memory("memory:fact:2:1", "MEM-B the tenant is called Emma");
      const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [a])], 0);
      await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [a]), message("assistant", first.content), message("user", "TWO-TEXT", [b])], 0);
      assert.equal(rig.contexts.length, 2, channel);
      assert.ok(has(rig.contexts[0], "MEM-A"), channel);
      assert.ok(!has(rig.contexts[0], "MEM-B"), channel);
      const atA = rig.contexts[1].indexOf("MEM-A");
      const atB = rig.contexts[1].indexOf("MEM-B");
      assert.notEqual(atB, -1, `${channel}: ${rig.contexts[1]}`);
      if (channel === "prompt") {
        // The text a prompt hook adds stays in the CLI's history with the message it joined: it is not added again.
        assert.equal(atA, -1, `the CLI already holds A: ${rig.contexts[1]}`);
      } else {
        assert.notEqual(atA, -1, "a live segment is carried every turn");
        assert.ok(atA < atB, "the history's order");
      }
      for (const line of rig.server(0).lines()) assert.ok(!has(textOf(line), "MEM-"), `${channel}: ${textOf(line)}`);
    }));
}

// With no hook, the turn's new segments are written at the head of the turn's message; a segment the CLI already holds is not
// written again.
test("CliHostContext.MessageChannelLeadsTheTurn", () =>
  withContext("message", false, async (rig) => {
    const a = memory("memory:fact:1:1", "MEM-A the lease runs to May");
    const b = memory("memory:fact:2:1", "MEM-B the tenant is called Emma");
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [a])], 0);
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [a]), message("assistant", first.content), message("user", "TWO-TEXT", [b])], 0);
    assert.equal(rig.contexts.length, 0, "a message channel has no hook");
    assert.equal(rig.spawns(), 1);
    // The messages the conversation wrote, read as messages: the opening ends with the first turn's words, the next with the second's.
    const written = joined(rig.server(0));
    const opening = messageEnding(written, 0, "ONE-TEXT");
    const next = messageEnding(written, opening.length, "TWO-TEXT");
    assert.notEqual(opening, "", written);
    assert.notEqual(next, "", written);
    assert.ok(has(opening, "MEM-A"), opening);
    assert.ok(opening.indexOf("MEM-A") < opening.indexOf("ONE-TEXT"), "the opening leads with its context");
    assert.ok(has(next, "MEM-B"), next);
    assert.ok(next.indexOf("MEM-B") < next.indexOf("TWO-TEXT"), "the turn's context leads the turn's message");
    assert.ok(!has(next, "MEM-A"), "the CLI already holds A");
  }));

// A segment that leaves after a message channel sent it ends the session before the next turn: the session restarts with the
// history less that segment, so the CLI's next request never holds it.
test("CliHostContext.LeftSegmentOnAKeptChannelRestarts", () =>
  withContext("message", false, async (rig) => {
    const a = memory("memory:fact:1:1", "MEM-A the lease runs to May");
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [a])], 0);
    const second = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [a]), message("assistant", first.content), message("user", "TWO-TEXT")], 0);
    assert.equal(rig.spawns(), 1, "A is still live: the session goes on");
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT"),
                    message("assistant", second.content), message("user", "THREE-TEXT")], 1);
    assert.equal(rig.spawns(), 2, "A left after the CLI kept it in its history");
    assert.ok(rig.server(0).killed() || rig.server(0).child.exited, "the old session was left running");
    const opening = joined(rig.server(1));
    assert.ok(has(opening, "ONE-TEXT") && has(opening, "TWO-TEXT") && has(opening, "THREE-TEXT"));
    assert.ok(!has(opening, "MEM-A"), `the CLI's next request holds a memory Beethoven removed: ${opening}`);
  }));

/** A segment that rides the message it came with: the turn it was added to sends it, and no later one holds or sends it again. */
const bound = (id, text) => ({ id, type: "Front", text, bound: true });

// A bound segment never ends the conversation: the same id may come back with other words (a front that changed), and on a channel that
// keeps its history the session goes on, the turn that added the new words sending them and no turn sending the old ones again.
test("CliHostContext.ABoundSegmentNeverEndsTheConversation", () =>
  withContext("message", false, async (rig) => {
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [bound("front", "FRONT-ONE")])], 0);
    // The front changes under the same id: the history's first message is now shown with the new words.
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [bound("front", "FRONT-TWO")]), message("assistant", first.content),
                    message("user", "TWO-TEXT", [bound("front", "FRONT-TWO")])], 0);
    assert.equal(rig.spawns(), 1, "a bound segment under a reused id ended the conversation");
    const written = joined(rig.server(0));
    assert.equal(countOf(written, "FRONT-ONE"), 1, `the first front was sent again: ${written}`);
    assert.equal(countOf(written, "FRONT-TWO"), 1, `the changed front was not sent exactly once: ${written}`);
    const opening = messageEnding(written, 0, "ONE-TEXT");
    const next = messageEnding(written, opening.length, "TWO-TEXT");
    assert.ok(has(opening, "FRONT-ONE"), opening);
    assert.ok(has(next, "FRONT-TWO"), next);
  }));

// A bound segment that leaves the history (the message it rode is cut by the window) ends nothing either: the CLI holds it with its
// message, and an unbound one would restart the session.
test("CliHostContext.ABoundSegmentThatLeavesEndsNothing", () =>
  withContext("message", false, async (rig) => {
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [bound("front", "FRONT-ONE")])], 0);
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT")], 0);
    assert.equal(rig.spawns(), 1, "a bound segment that left ended the conversation");
  }));

// On an invocation channel (nothing stays in the CLI's history) a bound segment goes with its own turn only: an unbound one is carried
// every turn it is live, a bound one is not.
test("CliHostContext.ABoundSegmentIsSentOnceOnAnInvocationChannel", () =>
  withContext("invocation", false, async (rig) => {
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [bound("front", "FRONT-ONE")])], 0);
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [bound("front", "FRONT-ONE")]), message("assistant", first.content), message("user", "TWO-TEXT")], 0);
    assert.ok(has(rig.contexts[0], "FRONT-ONE"), rig.contexts[0]);
    assert.ok(!has(rig.contexts[1], "FRONT-ONE"), `a bound segment rode a later turn: ${rig.contexts[1]}`);
  }));

// Each turn sends only the bound segment it added, whatever the earlier turns' were, on a channel that keeps its history and on one
// that does not.
for (const channel of ["message", "invocation"]) {
  test(`CliHostContext.EachTurnSendsOnlyItsOwnBoundSegment_On${channel === "message" ? "AMessage" : "AnInvocation"}Channel`, () =>
    withContext(channel, false, async (rig) => {
      const one = message("user", "ONE-TEXT", [bound("a", "BOUND-A")]);
      const first = await rig.turn([message("system", "SYS"), one], 0);
      const two = message("user", "TWO-TEXT", [bound("b", "BOUND-B")]);
      const second = await rig.turn([message("system", "SYS"), one, message("assistant", first.content), two], 0);
      const three = message("user", "THREE-TEXT", [bound("c", "BOUND-C")]);
      await rig.turn([message("system", "SYS"), one, message("assistant", first.content), two, message("assistant", second.content), three], 0);
      assert.equal(rig.spawns(), 1, channel);
      const seen = channel === "message" ? joined(rig.server(0)) : rig.contexts.join(" | ");
      for (const id of ["BOUND-A", "BOUND-B", "BOUND-C"]) assert.equal(countOf(seen, id), 1, `${channel}: ${id} was not sent exactly once: ${seen}`);
      if (channel === "invocation") {
        assert.ok(has(rig.contexts[2], "BOUND-C") && !has(rig.contexts[2], "BOUND-A") && !has(rig.contexts[2], "BOUND-B"), rig.contexts[2]);
      }
    }));
}

// The memories and findings of a served call come back through the after-tool hook of that call, and the call is not served
// again to answer it.
test("CliHostContext.AfterToolCarriesTheCallsMemories", () =>
  withContext("invocation", true, async (rig) => {
    rig.readInTurn = true;
    rig.firstReadBrings(kFinding, [broughtMemory("MEM-READ the file a.cpp is the lease")]);
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT")], 0);
    assert.ok(has(rig.afterToolContext, "MEM-READ"), rig.afterToolContext);
    assert.ok(has(rig.afterToolContext, "FINDING-1"), rig.afterToolContext);
    assert.equal(rig.readsServed(), 1, "the after-tool hook is answered, never served as a call");
  }));

// On a mode with no after-tool channel and a context hook, a served call's memories and findings ride the next invocation's
// context, once.
test("CliHostContext.ServedCallMemoriesRideTheNextInvocation", () =>
  withContext("invocation", false, async (rig) => {
    rig.readInTurn = true;
    rig.contextAfterRead = true;
    rig.firstReadBrings(kFinding, [broughtMemory()]);
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT")], 0);
    assert.ok(has(rig.lateContext, "MEM-READ"), rig.lateContext);
    assert.ok(has(rig.lateContext, "FINDING-1"), rig.lateContext);
    assert.ok(rig.contexts.length >= 1);
    assert.ok(!has(rig.contexts[0], "MEM-READ"), "the memory came after the first ask");
    assert.equal(rig.readsServed(), 1);
  }));

// On the message channel the same memories lead the next turn's message, once.
test("CliHostContext.ServedCallMemoriesCoordinatorTheNextTurnOnTheMessageChannel", () =>
  withContext("message", false, async (rig) => {
    rig.readInTurn = true;
    rig.firstReadBrings(kFinding, [broughtMemory()]);
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT")], 0);
    const second = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT")], 0);
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT"),
                    message("assistant", second.content), message("user", "THREE-TEXT")], 0);
    const written = joined(rig.server(0));
    const opening = messageEnding(written, 0, "ONE-TEXT");
    const next = messageEnding(written, opening.length, "TWO-TEXT");
    const last = messageEnding(written, opening.length + next.length, "THREE-TEXT");
    assert.ok(opening !== "" && next !== "" && last !== "", written);
    assert.ok(!has(opening, "MEM-READ"), "the memory came during the first turn");
    assert.ok(has(next, "MEM-READ"), next);
    assert.ok(next.indexOf("MEM-READ") < next.indexOf("TWO-TEXT"));
    assert.ok(has(next, "FINDING-1"));
    assert.ok(!has(last, "MEM-READ"), "carried once");
  }));

// A memory a served read brought on the after-tool channel stays in the CLI's own history, so it is tracked like any segment of
// the list: the list holds it too once the agent has attached it, it is not sent a second time, and when the conversation has
// moved past its file and it leaves the list, the session restarts without it.
test("CliHostContext.AServedMemoryThatLeavesIsGoneAfterTheToolChannel", () =>
  withContext("invocation", true, async (rig) => {
    rig.readInTurn = true;
    rig.firstReadBrings("", [broughtMemory()]);
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT")], 0);
    assert.ok(has(rig.afterToolContext, "MEM-READ"), "the memory rode the after-tool channel");
    const second = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT", [listedMemory()])], 0);
    assert.equal(rig.spawns(), 1);
    assert.ok(rig.contexts.length >= 2);
    assert.ok(!has(rig.contexts[1], "MEM-READ"), "the CLI already holds it: it is not sent a second time");
    // The conversation moved on: the memory is no longer in the list.
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT"),
                    message("assistant", second.content), message("user", "THREE-TEXT")], 1);
    assert.equal(rig.spawns(), 2, "a memory the CLI holds in its history left, and the session went on");
    assert.ok(!has(joined(rig.server(1)), "MEM-READ"));
  }));

// The same memory on a mode with no after-tool channel rides the next message once, even when the list holds it too, and
// leaves likewise.
test("CliHostContext.AServedMemoryThatLeavesIsGoneAfterTheCarriedChannel", () =>
  withContext("message", false, async (rig) => {
    rig.readInTurn = true;
    rig.firstReadBrings("", [broughtMemory()]);
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT")], 0);
    const second = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT", [listedMemory()])], 0);
    assert.equal(rig.spawns(), 1);
    const written = joined(rig.server(0));
    const opening = messageEnding(written, 0, "ONE-TEXT");
    const next = messageEnding(written, opening.length, "TWO-TEXT");
    assert.notEqual(next, "", written);
    assert.equal(countOf(next, "MEM-READ"), 1, `the memory was carried and listed, and the CLI holds one copy: ${next}`);
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT"),
                    message("assistant", second.content), message("user", "THREE-TEXT")], 1);
    assert.equal(rig.spawns(), 2, "the carried memory left and the session went on");
    assert.ok(!has(joined(rig.server(1)), "MEM-READ"));
  }));

// Carried memories that no turn took yet ride the opening of a restarted session, once.
test("CliHostContext.CarriedMemoriesRideTheOpeningOfARestart", () =>
  withContext("message", false, async (rig) => {
    rig.readInTurn = true;
    rig.firstReadBrings("", [broughtMemory()]);
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT")], 0);
    // A new system front: the session starts again, and the memory the first turn's read brought was never taken.
    await rig.turn([message("system", "OTHER"), message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT")], 1);
    assert.equal(rig.spawns(), 2);
    assert.equal(countOf(joined(rig.server(1)), "MEM-READ"), 1);
  }));

// A memory line that is rewritten keeps its id and changes its text: the CLI holds the old text, so the session starts again
// with the new one.
test("CliHostContext.ARewrittenSegmentIsNotTheSegmentTheCLIHolds", () =>
  withContext("message", false, async (rig) => {
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [memory("memory:fact:1:1", "MEM-OLD the lease runs to May")])], 0);
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [memory("memory:fact:1:1", "MEM-NEW the lease runs to June")]),
                    message("assistant", first.content), message("user", "TWO-TEXT")], 1);
    assert.equal(rig.spawns(), 2, "the CLI would have gone on holding the old text");
    const restarted = joined(rig.server(1));
    assert.ok(has(restarted, "MEM-NEW"), restarted);
    assert.ok(!has(restarted, "MEM-OLD"), restarted);
  }));

// A prompt hook's text stays in the CLI's history with the message it joined, so a segment that leaves after it was sent so ends
// the session, as on the message channel.
test("CliHostContext.APromptSegmentThatLeavesRestartsTheSession", () =>
  withContext("prompt", false, async (rig) => {
    const a = memory("memory:fact:1:1", "MEM-A the lease runs to May");
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [a])], 0);
    const second = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [a]), message("assistant", first.content), message("user", "TWO-TEXT")], 0);
    assert.equal(rig.spawns(), 1, "A is still live");
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT"),
                    message("assistant", second.content), message("user", "THREE-TEXT")], 1);
    assert.equal(rig.spawns(), 2, "A left after the CLI kept it in its history");
    assert.ok(rig.contexts.length >= 3);
    assert.ok(!has(rig.contexts[rig.contexts.length - 1], "MEM-A"));
  }));

// A served memory that is rewritten (same id, new text) is the old one leaving and a new one arriving: the CLI holds the old
// text, so the session starts again and the new text goes in.
test("CliHostContext.ARewrittenServedMemoryReplacesTheOldInTheCLIsHistory", () =>
  withContext("invocation", true, async (rig) => {
    rig.readInTurn = true;
    rig.firstReadBrings("", [broughtMemory("MEM-OLD the lease runs to May")]);
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT")], 0);
    const second = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT"), message("assistant", first.content),
                                   message("user", "TWO-TEXT", [listedMemory("MEM-OLD the lease runs to May")])], 0);
    assert.equal(rig.spawns(), 1);
    // The memory store rewrote the line: the id is the same and the text is not.
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT"),
                    message("assistant", second.content), message("user", "THREE-TEXT", [listedMemory("MEM-NEW the lease runs to June")])], 1);
    assert.equal(rig.spawns(), 2, "the CLI went on holding the old text");
    assert.ok(rig.contexts.length >= 3);
    assert.ok(has(rig.contexts[rig.contexts.length - 1], "MEM-NEW"), "the new text was filtered out as already held");
    assert.ok(!has(joined(rig.server(1)), "MEM-OLD"));
  }));

const kAsked = "The user was asked whether a.txt may be read.";
const kAnswer = "The user allowed reading a.txt for task 3; its writer may read it";
const kAnswerPart = "its writer may read it";

// A served call that met a question for the user is refused now; the user's answer is held by the session and reaches the CLI
// with the next turn, and the retry is served under the grant the answer stored.
test("CliHostContext.AnswerRidesTheNextContext", () =>
  withContext("message", false, async (rig) => {
    let refused = "";
    let retried = "";
    let hooked = false;
    // The CLI makes its tool call during the first turn: the hook is refused as asked, the user's answer comes while the turn is
    // still running, and the retry is served under the grant it stored.
    rig.inTurn = async (index) => {
      if (hooked) return;
      hooked = true;
      rig.state.verdict = { allow: false, reason: kAsked };
      refused = await rig.hookOn(index, vendorRead("c1"));
      const served = rig.state.served[rig.state.served.length - 1];
      rig.engine.answer(served.agent, "", kAnswer);
      rig.state.verdict = { allow: true };
      retried = await rig.hookOn(index, vendorRead("c2"));
    };
    const first = await rig.turn([message("user", "ONE-TEXT")], 0);
    assert.ok(hooked);
    const refusal = JSON.parse(refused);
    assert.ok(!(refusal && refusal.allow === true), refused);
    assert.ok(has(refused, kAsked), refused);
    assert.equal(JSON.parse(retried).allow, true, `the retry is served under the grant: ${retried}`);
    rig.inTurn = null;
    const second = await rig.turn([message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT")], 0);
    const sent = joined(rig.server(0));
    assert.ok(has(sent, kAnswerPart), `the answer reached the CLI with the next turn: ${sent}`);
    assert.ok(has(sent, "TWO-TEXT"));
    // It is delivered once.
    await rig.turn([message("user", "ONE-TEXT"), message("assistant", first.content), message("user", "TWO-TEXT"), message("assistant", second.content), message("user", "THREE-TEXT")], 0);
    assert.equal(countOf(joined(rig.server(0)), kAnswerPart), 1, "the answer is not sent twice");
  }));

// The callback a turn set is cleared when the turn ends: a hook that arrives later is served nothing.
test("CliHostContext.AHookAfterTheTurnEndsIsRefused", () =>
  withContext("message", false, async (rig) => {
    await rig.turn([message("user", "ONE-TEXT")], 0);
    const printed = JSON.parse(await rig.hookOn(0, vendorRead("late1")));
    assert.ok(!(printed && printed.allow === true), `a hook after the turn was served through the turn's callback: ${JSON.stringify(printed)}`);
    assert.equal(rig.state.served.length, 0, "a hook after the turn reached the agent of the ended turn");
  }));

/** An engine on hosted_echo_shared (one process carries several sessions) whose conversation mode takes the context channel
 *  @p channel; the calls @p body sends are served to the agents it names. */
async function withShared(channel, body) {
  const vendor = await loadVendor("hosted_echo_shared", { edit: (facts) => { facts.modes.conversation.context = channel; } });
  const { engine } = vendor;
  const served = [];
  engine.onExit("serve", (frame) => {
    if (frame.op === "open_key") return { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [] };
    if (frame.op === "serve") { served.push(frame); return served.verdict ?? { allow: true }; }
    return {};
  });
  try {
    await body({ vendor, engine, served });
  } finally {
    engine.stop();
  }
}

/** The call id of the first open or send line that holds @p part; empty when none does. */
const callHolding = (process, part) => {
  for (const line of process.lines()) {
    if (line && typeof line === "object" && (line.open || line.send) && has(textOf(line), part)) return line.open || line.send;
  }
  return "";
};

const vendorGrep = (useId, caller) => JSON.stringify({ tool_name: "Grep", tool_input: { pattern: "needle" }, tool_use_id: useId, agent_id: caller });

// Two sessions on the plugin's one process, each in a turn of its own: a model request of each is handed the context its own
// turn's input carried and none of the other's, and a session's context ends with its turn.
test("CliHostContext.ASessionsTurnContextIsItsOwn", () =>
  withShared("invocation", async ({ vendor, engine }) => {
    const a = await engine.agent("agent-a");
    const b = await engine.agent("agent-b");
    const aTurn = engine.post(turn(vendor, "A-TEXT", { conversation: "delegate-a", messages: [message("user", "A-TEXT", [memory("memory:note:1:1", "A-NOTE")])] }), a.token);
    const bTurn = engine.post(turn(vendor, "B-TEXT", { conversation: "reviewer-b", messages: [message("user", "B-TEXT")] }), b.token);
    const process = server(await engine.nextSpawn());
    await process.awaitLines(2);
    const aCall = callHolding(process, "A-TEXT");
    const bCall = callHolding(process, "B-TEXT");
    assert.ok(aCall && bCall);
    const context = async (caller) => contextOf((await engine.hook("run-key-1", contextHook(caller))).out);
    assert.equal(await context(aCall), "A-NOTE", "a model request of the session was not handed its turn's context");
    assert.equal(await context(bCall), "", "a model request of the other session was handed the first's context");
    process.answer(aCall, "a done");
    assert.ok(!(await aTurn).body.error);
    assert.equal(await context(aCall), "", "the session's turn context outlived its turn");
    process.answer(bCall, "b done");
    assert.ok(!(await bTurn).body.error);
  }));

// A conversation on a plugin whose turn context rides the message, carried by the plugin's one process beside another agent: what
// its own served calls brought in one turn leads its next turn's message, once, and what the other agent's served calls
// brought never does.
test("CliHostContext.AMessageSessionsNextTurnCoordinatorsWithWhatItsOwnServedCallsBrought", () =>
  withShared("message", async ({ vendor, engine, served }) => {
    const a = await engine.agent("agent-a");
    const other = await engine.agent("agent-other");
    const first = engine.post(turn(vendor, "A-FIRST", { conversation: "delegate-a", messages: [message("user", "A-FIRST")] }), a.token);
    const otherTurn = engine.post(turn(vendor, "OTHER", { conversation: "", messages: [message("user", "OTHER")] }), other.token);
    const process = server(await engine.nextSpawn());
    await process.awaitLines(2);
    const aCall = callHolding(process, "A-FIRST");
    const otherCall = callHolding(process, "OTHER");
    assert.ok(aCall && otherCall);
    // Each agent's model searches in its turn: each call is served under its own call and brings a memory.
    served.verdict = { allow: true, brought: { text: "", memories: [{ id: "memory:fact:a:1", text: "MEMORY-OF-A" }] } };
    assert.equal(JSON.parse((await engine.hook("run-key-1", vendorGrep("ra", aCall))).out).allow, true);
    served.verdict = { allow: true, brought: { text: "", memories: [{ id: "memory:fact:o:1", text: "MEMORY-OF-OTHER" }] } };
    assert.equal(JSON.parse((await engine.hook("run-key-1", vendorGrep("ro", otherCall))).out).allow, true);
    process.answer(aCall, "a done");
    await first;
    const second = engine.post(turn(vendor, "A-SECOND", {
      conversation: "delegate-a", messages: [message("user", "A-FIRST"), message("assistant", "a done"), message("user", "A-SECOND")],
    }), a.token);
    await process.awaitLines(3);
    const line = textOf(process.lines().find((l) => has(textOf(l), "A-SECOND")));
    assert.ok(has(line, "MEMORY-OF-A"), `what the conversation's own served call brought did not lead its next message: ${line}`);
    assert.ok(!has(line, "MEMORY-OF-OTHER"), `the conversation's message carried what another agent's served call brought: ${line}`);
    process.answer(callHolding(process, "A-SECOND"), "a again");
    await second;
    process.answer(otherCall, "other done");
    await otherTurn;
  }));

// The start request's messages carry what the transcript carries: the context head leads the first message.
test("CliHostContext.TheStartRequestsMessagesHoldTheContextHead", () =>
  withContext("message", false, async (rig) => {
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [memory("memory:fact:1:1", "MEM-A the lease runs to May")])], 0);
    const { writes } = await rig.engine.folderLog();
    let written = "";
    for (const path of writes) {
      if (path.endsWith("/request.json")) {
        written = (await rig.engine.folderRead(path)).text ?? "";
        if (written) break;
      }
    }
    const request = JSON.parse(written || "null");
    assert.ok(request && Array.isArray(request.messages) && request.messages.length > 0, `the plugin received a start request: ${written}`);
    const content = request.messages[0].content;
    assert.ok(has(content, "MEM-A"), content);
    assert.ok(content.indexOf("MEM-A") < content.indexOf("ONE-TEXT"), "the head leads the message");
  }));

// An open whose plugin returns files of the session (the mark a coordinator's session folder holds, say) has them written into
// the session's own folder before the open's line reaches the process, never into the process's folder, which every session of
// the process shares; they go with the session's folder. The vendor's translator adds the file .bvn/context_hook, holding MARK,
// to the open whose text holds MARKED.
test("CliHostContext.AnOpensFilesAreWrittenInTheSessionsOwnFolderBeforeItsFirstMessage", () =>
  withShared("invocation", async ({ vendor, engine }) => {
    const delegate = await engine.agent("agent-delegate");
    const turnCall = engine.post(turn(vendor, "MARKED", { conversation: "delegate", messages: [message("user", "MARKED")] }), delegate.token);
    const process = server(await engine.nextSpawn());
    await process.awaitLines(1);
    const mark = "/.bvn/context_hook";
    const processFile = "/system.md";
    const { writes } = await engine.folderLog();
    const own = writes.filter((path) => path.endsWith(mark)).map((path) => path.slice(0, -mark.length)).pop() ?? "";
    const sharedDir = writes.filter((path) => path.endsWith(processFile)).map((path) => path.slice(0, -processFile.length)).pop() ?? "";
    assert.notEqual(own, "", "the open's file was not written before its line reached the process");
    assert.notEqual(sharedDir, "", "the process's own files were not written");
    assert.notEqual(own, sharedDir, "the session has no folder of its own");
    assert.equal((await engine.folderRead(own + mark)).text, "MARK\n", "the open's file was not written in the session's folder");
    assert.equal((await engine.folderRead(sharedDir + mark)).text, null, "the open's file was written in the process's folder, which marks every session of the process");
    process.answer(callHolding(process, "MARKED"), "marked done");
    await turnCall;
    // The release stops the session; the process is told, and the session's folder goes.
    // A release is a notice the plugin acts on and never answers, so the ask is left standing.
    engine.ask("llm_style", "release", { conversation: "delegate" }).catch(() => {});
    await process.awaitLines(2);
    // The lane's jobs run in order: an ask after the release is answered once the release's work is done.
    await engine.ask("account", "status", {});
    const { removed } = await engine.folderLog();
    assert.ok(removed.includes(own), "the session's folder outlived its release");
  }));

/** An engine on hosted_echo_shared whose server mode (the mode a plain call takes on that plugin's one process) takes the context channel
 *  @p channel; the calls @p body sends are served to the agents it names. */
async function withSharedServer(channel, body) {
  const vendor = await loadVendor("hosted_echo_shared", { edit: (facts) => { facts.modes.server.context = channel; } });
  const { engine } = vendor;
  engine.onExit("serve", (frame) => {
    if (frame.op === "open_key") return { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [] };
    if (frame.op === "serve") return { allow: true };
    return {};
  });
  try {
    await body({ vendor, engine });
  } finally {
    engine.stop();
  }
}

/** Sends one plain call (no named conversation) whose last message carries @p segments, waits until the process holds its open line, reads the
 *  context its model request is handed, and answers and ends the call before it returns that context. */
async function plainCallContext({ vendor, engine }, text, segments) {
  const call = engine.post(turn(vendor, text, { messages: [message("user", text, segments)] }));
  const process = server(await engine.nextSpawn());
  const id = await process.awaitCall(text);
  assert.ok(id, "the process was never given the plain call's open line");
  const context = contextOf((await engine.hook("run-key-1", contextHook(id))).out);
  process.answer(id, "done");
  assert.ok(!(await call).body.error);
  return context;
}

// A plain call that holds no conversation plans like the carried and the conversation paths: its bound segment rides its own turn, so the
// model request's context holds it.
test("CliHostContext.APlainCallsBoundSegmentReachesItsContext", () =>
  withSharedServer("invocation", async (rig) => {
    const context = await plainCallContext(rig, "PLAIN-TEXT", [bound("front", "FRONT-OF-THE-PLAIN-CALL")]);
    assert.ok(has(context, "FRONT-OF-THE-PLAIN-CALL"), `a plain call's bound segment never reached its plan: ${context}`);
  }));

// The same plain call with a live (unbound) segment: it reaches the context as it always did.
test("CliHostContext.APlainCallsLiveSegmentReachesItsContext", () =>
  withSharedServer("invocation", async (rig) => {
    const context = await plainCallContext(rig, "PLAIN-TEXT", [memory("memory:fact:5:1", "MEM-OF-THE-PLAIN-CALL")]);
    assert.ok(has(context, "MEM-OF-THE-PLAIN-CALL"), `a plain call's live segment did not reach its context: ${context}`);
  }));

/** A segment a page or a file wrote, under its name. */
const filed = (id, text, name) => ({ id, type: "Attachment", text, subject_file: "", author: "page", author_name: name });

// A memory stands bare and a file's words stand in the page's tag, whether the mode names a channel for context or none.
for (const channel of ["message", ""]) {
  test(`CliHostContext.AFileStandsInThePagesTag_On${channel === "" ? "NoChannel" : "AMessageChannel"}`, () =>
    withContext(channel, false, async (rig) => {
      const words = { role: "user", content: "MEM-A the lease\n\nFILE-WORDS\n\nONE-TEXT", text: "ONE-TEXT",
                      pieces: [{ author: "person", author_name: "", text: "ONE-TEXT" }],
                      segments: [memory("memory:fact:1:1", "MEM-A the lease"), filed("attachment:1", "FILE-WORDS", "log.txt")] };
      await rig.turn([message("system", "SYS"), words], 0);
      const written = joined(rig.server(0)).replaceAll("\\n", "\n").replaceAll('\\"', '"');
      assert.match(written, /<from-page name="log\.txt">\s*FILE-WORDS\s*<\/from-page>/, written);
      assert.match(written, /<from-person>\s*ONE-TEXT\s*<\/from-person>/, written);
      assert.ok(has(written, "MEM-A the lease"), written);
      assert.doesNotMatch(written, /<from-[a-z]+[^>]*>\s*MEM-A/, written);
    }));
}

// The same words under another writer are another segment: a CLI that holds them as Beethoven's is started again.
test("CliHostContext.AChangedWriterIsSentAgain", () =>
  withContext("message", false, async (rig) => {
    const ours = memory("memory:fact:1:1", "MEM-A the lease runs to May");
    const theirs = { ...ours, author: "page", author_name: "a.html" };
    const first = await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [ours])], 0);
    await rig.turn([message("system", "SYS"), message("user", "ONE-TEXT", [theirs]), message("assistant", first.content), message("user", "TWO-TEXT")], null);
    assert.equal(rig.spawns(), 2, "the CLI kept the words under their old writer");
  }));
