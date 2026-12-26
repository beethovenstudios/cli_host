// The orders Beethoven writes to a process that loads its mod: a subagent is started and continued by one line each, with no model
// between, and each order's outcome settles it.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads hosted_echo_mod, a vendor whose process loads a mod of the plugin's and takes orders: {v, n, do, agent, title, text}
// starts a subagent and {v, n, do, id, text} continues one, each written as one line "bvn-order:{...}". The made-up CLI prints what the
// real one prints for an order: the subagent's start under its title, the order's outcome {n, id, refused}, the line's result with what
// the main conversation spent, then the subagent's own words and its end. The mod says it is loaded by the hook of the process's key
// with the moment "mod_ready". The clock moves only by engine.advance.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn } from "./cli_server.mjs";

/** The words of a process that did not load its mod. */
const NOT_LOADED = "did not load the part Beethoven needs";

/**
 * An engine with @p options.vendor (default hosted_echo_mod) loaded; @p body gets the rig: post(conversation, text, opts) posts a turn
 * (no conversation: a plain call), process(i) the made-up server of the i-th process, ready(i) the mod's word that it is loaded,
 * hook(i, input) the CLI's hook before a tool, settle() a barrier on the plugin's lane.
 */
async function withMod(options, body) {
  const vendor = await loadVendor(options.vendor ?? "hosted_echo_mod", { edit: options.edit });
  const { engine } = vendor;
  engine.onExit("serve", (frame) => {
    if (frame.op === "open_key") {
      return { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [{ name: "echo" }] };
    }
    engine.poke();
    return frame.op === "serve" || frame.op === "spawn" ? { allow: true } : { ok: true };
  });
  const started = [];
  engine.onExit("spawn", (child) => {
    started.push(child);
    child.onKilled(() => { if (!child.exited) child.exit(0); });
    engine.poke();
  });
  const installs = [];
  engine.onExit("install", () => new Promise((resolve) => {
    installs.push({ finish: (code) => resolve({ code }) });
    engine.poke();
  }));
  const rig = {
    engine, vendor, installs,
    spawns: () => started.length,
    post(conversation, text, opts = {}) {
      const params = {
        conversation, role: opts.role ?? (conversation || "reviewer"), model: opts.model ?? "small", route: `${opts.model ?? "small"}_route`,
        route_key: `${opts.model ?? "small"}_route.ini`, messages: opts.messages ?? [{ role: "user", content: text, text, segments: [] }],
      };
      const call = engine.post(turn(vendor, text, params));
      call.catch(() => {});
      return call;
    },
    async process(index) {
      await engine.changed(() => started.length > index, `process ${index} never started`);
      return server(started[index]);
    },
    ready: (index) => engine.hook(`run-key-${index + 1}`, '{"mod":1}', "mod_ready"),
    async hook(index, input) {
      const answer = await engine.hook(`run-key-${index + 1}`, JSON.stringify(input));
      try {
        return JSON.parse(answer.out).allow === true;
      } catch {
        // expected: a hook answered with no JSON allowed nothing.
        return false;
      }
    },
    settle: async () => { await engine.call("onCapability", { event: "process.line", process: "settle", stream: "out", line: "" }); },
  };
  try {
    await body(rig);
  } finally {
    engine.stop();
  }
}

/** Whether @p child was ended. */
const ended = (proc) => Boolean(proc.child.killed || proc.child.exited);

/** The line number @p at written to @p proc, once it is written. */
async function lineAt(proc, at) {
  await proc.child.awaitStdin(() => proc.lines().length > at);
  return proc.lines()[at];
}

/** The order that line number @p at written to @p proc is. */
async function orderAt(proc, at) {
  const line = await lineAt(proc, at);
  assert.ok(typeof line === "string" && line.startsWith("bvn-order:"), `not an order: ${JSON.stringify(line)}`);
  return JSON.parse(line.slice("bvn-order:".length));
}

/** The process ${index} of @p rig, proven, with nothing written to it before the proof. */
async function proven(rig, index = 0) {
  const proc = await rig.process(index);
  await rig.ready(index);
  return proc;
}

/** The hook's input for the start or the continue @p order makes. */
const toolOf = (order, useId) => (order.do === "start"
  ? { tool_name: "Task", tool_input: { subagent_type: order.agent, prompt: order.text, description: order.title }, tool_use_id: useId }
  : { tool_name: "SendMessage", tool_input: { to: order.id, message: order.text }, tool_use_id: useId });

/** What the main conversation spent on one line: @p tokens of input. */
const lineResult = (tokens = 0) => [{ name: "usage", host_own: true, input: tokens, cached: 0, output: 0 }, { name: "turn_end", host_own: true }];

/** The made-up CLI carries @p order as the subagent @p id: the hook, the start under its title, the outcome and the line's result. */
async function carry(rig, proc, order, id, index = 0) {
  const useId = `use-${order.n}`;
  assert.ok(await rig.hook(index, toolOf(order, useId)), `the hook refused the open order ${order.n}`);
  proc.say([{ name: "spawned", call_id: useId, caller: id, title: order.title ?? "" },
            order.do === "start" ? { name: "outcome", n: order.n, id } : { name: "outcome", n: order.n }, ...lineResult()]);
  return useId;
}

/** The subagent @p id says @p words and ends. */
const finish = (proc, id, useId, words) => proc.say([{ name: "reply_delta", caller: id, text: words }, { name: "tool_done", call_id: useId, caller: "" }]);

test("Orders.AStartIsOneOrderAndItsSubagentsWordsAreTheReply", () =>
  withMod({}, async (rig) => {
    const call = rig.post("chat", "TEXT-OF-X");
    const proc = await proven(rig);
    const order = await orderAt(proc, 0);
    assert.equal(order.v, 1);
    assert.equal(order.n, 1);
    assert.equal(order.do, "start");
    assert.ok(typeof order.agent === "string" && order.agent !== "", JSON.stringify(order));
    assert.ok(order.title.endsWith(" 1"), `the title does not end with the order's number: ${order.title}`);
    assert.ok(order.text.includes("TEXT-OF-X"), order.text);
    finish(proc, "a1", await carry(rig, proc, order, "a1"), "REPLY-ONE");
    assert.equal((await call).body.content, "REPLY-ONE");
    assert.equal(proc.lines().length, 1, `something else was written: ${JSON.stringify(proc.lines())}`);
  }));

test("Orders.ARefusedStartFailsItsCallWithTheReason", () =>
  withMod({}, async (rig) => {
    const call = rig.post("chat", "TEXT-OF-X");
    const proc = await proven(rig);
    const order = await orderAt(proc, 0);
    proc.say([{ name: "outcome", n: order.n, refused: "no agent of that name" }, ...lineResult()]);
    const body = (await call).body;
    assert.equal(body.finish_reason, "error", JSON.stringify(body));
    assert.ok(body.error.includes("no agent of that name"), body.error);
  }));

test("Orders.AConversationGoesOnWithAContinueOfTheNewWordsAlone", () =>
  withMod({}, async (rig) => {
    const first = rig.post("chat", "TEXT-ONE");
    const proc = await proven(rig);
    const start = await orderAt(proc, 0);
    finish(proc, "a1", await carry(rig, proc, start, "a1"), "REPLY-ONE");
    await first;
    const second = rig.post("chat", "TEXT-TWO", { messages: [
      { role: "user", content: "TEXT-ONE", text: "TEXT-ONE", segments: [] },
      { role: "assistant", content: "REPLY-ONE", text: "REPLY-ONE", segments: [] },
      { role: "user", content: "TEXT-TWO", text: "TEXT-TWO", segments: [] },
    ] });
    const next = await orderAt(proc, 1);
    assert.equal(next.do, "continue");
    assert.equal(next.id, "a1");
    assert.equal(next.n, 2);
    assert.ok(next.text.includes("TEXT-TWO") && !next.text.includes("TEXT-ONE"), next.text);
    finish(proc, "a1", await carry(rig, proc, next, "a1"), "REPLY-TWO");
    assert.equal((await second).body.content, "REPLY-TWO");
  }));

// A conversation whose history is replaced (a planner that goes from its questions to its chapters) is sent the new history once,
// and from then on only what each turn adds to it.
test("Orders.AReplacedHistoryIsSentOnceAndThenOnlyWhatIsAdded", () =>
  withMod({}, async (rig) => {
    const say = (messages) => rig.post("plan", messages[messages.length - 1].content,
      { messages: messages.map((m) => ({ ...m, text: m.content, segments: [] })) });
    const user = (content) => ({ role: "user", content });
    const reply = (content) => ({ role: "assistant", content });
    const first = say([user("QUESTIONS")]);
    const proc = await proven(rig);
    const one = await orderAt(proc, 0);
    finish(proc, "a1", await carry(rig, proc, one, "a1"), "ANSWERS");
    await first;
    const second = say([user("CHAPTER-ONE")]);
    const two = await orderAt(proc, 1);
    finish(proc, "a1", await carry(rig, proc, two, "a1"), "TEXT-ONE");
    await second;
    const third = say([user("CHAPTER-ONE"), reply("TEXT-ONE"), user("CHAPTER-TWO")]);
    const three = await orderAt(proc, 2);
    assert.ok(three.text.includes("CHAPTER-TWO"), three.text);
    assert.ok(!three.text.includes("CHAPTER-ONE"), `the subagent was sent again what it holds: ${three.text}`);
    finish(proc, "a1", await carry(rig, proc, three, "a1"), "TEXT-TWO");
    assert.equal((await third).body.content, "TEXT-TWO");
  }));

test("Orders.ARefusedContinueOpensTheConversationAfreshOnce", () =>
  withMod({}, async (rig) => {
    const first = rig.post("chat", "TEXT-ONE");
    const proc = await proven(rig);
    const start = await orderAt(proc, 0);
    finish(proc, "a1", await carry(rig, proc, start, "a1"), "REPLY-ONE");
    await first;
    const second = rig.post("chat", "TEXT-TWO", { messages: [
      { role: "user", content: "TEXT-ONE", text: "TEXT-ONE", segments: [] },
      { role: "assistant", content: "REPLY-ONE", text: "REPLY-ONE", segments: [] },
      { role: "user", content: "TEXT-TWO", text: "TEXT-TWO", segments: [] },
    ] });
    const goOn = await orderAt(proc, 1);
    proc.say([{ name: "outcome", n: goOn.n, refused: "was stopped and was not resumed" }, ...lineResult()]);
    const afresh = await orderAt(proc, 2);
    assert.equal(afresh.do, "start");
    assert.ok(afresh.text.includes("TEXT-ONE") && afresh.text.includes("TEXT-TWO"), afresh.text);
    proc.say([{ name: "outcome", n: afresh.n, refused: "no room" }, ...lineResult()]);
    const body = (await second).body;
    assert.equal(body.finish_reason, "error", JSON.stringify(body));
    assert.equal(proc.lines().length, 3, "a refused start was tried again");
  }));

// A busy program joins the lines that wait into one prompt, so one order is out at a time: the next goes out on the outcome of the last.
test("Orders.TheNextOrderIsWrittenOnlyOnceTheLastHasItsOutcome", () =>
  withMod({}, async (rig) => {
    const x = rig.post("", "TEXT-OF-X");
    const proc = await proven(rig);
    const one = await orderAt(proc, 0);
    const y = rig.post("", "TEXT-OF-Y");
    await rig.settle();
    assert.equal(proc.lines().length, 1, "a second order was written while the first had no outcome");
    const first = await carry(rig, proc, one, "a1");
    const two = await orderAt(proc, 1);
    finish(proc, "a1", first, "REPLY-X");
    finish(proc, "a2", await carry(rig, proc, two, "a2"), "REPLY-Y");
    assert.equal((await x).body.content, "REPLY-X");
    assert.equal((await y).body.content, "REPLY-Y");
  }));

// A line that came to nothing is a fault of the carrying, not of a model: every order with no outcome is carried on a fresh process.
test("Orders.AnOrderWithNoOutcomeIsCarriedAgainOnAFreshProcess", () =>
  withMod({}, async (rig) => {
    const x = rig.post("", "TEXT-OF-X");
    const proc = await proven(rig);
    await orderAt(proc, 0);
    const y = rig.post("", "TEXT-OF-Y");
    proc.say(lineResult());
    const next = await proven(rig, 1);
    const one = await orderAt(next, 0);
    finish(next, "b1", await carry(rig, next, one, "b1", 1), "REPLY-ONE");
    const two = await orderAt(next, 1);
    finish(next, "b2", await carry(rig, next, two, "b2", 1), "REPLY-TWO");
    const bodies = [(await x).body, (await y).body];
    assert.deepEqual(bodies.map((body) => body.content).sort(), ["REPLY-ONE", "REPLY-TWO"], JSON.stringify(bodies));
    await rig.settle();
    assert.ok(ended(proc), "a process whose mod no longer works was kept");
  }));

test("Orders.AFreshProcessThatTakesNoOrderEitherIsJudgedAsAModThatDidNotLoad", () =>
  withMod({}, async (rig) => {
    const call = rig.post("", "TEXT-OF-X");
    const proc = await proven(rig);
    await orderAt(proc, 0);
    proc.say(lineResult());
    const next = await proven(rig, 1);
    await orderAt(next, 0);
    next.say(lineResult());
    const body = (await call).body;
    assert.equal(body.finish_reason, "error", JSON.stringify(body));
    assert.ok(String(body.error).includes(NOT_LOADED), body.error);
  }));

test("Orders.TokensSpentByTheMainConversationEndTheProcessAndCarryTheOrderAgain", () =>
  withMod({}, async (rig) => {
    const call = rig.post("", "TEXT-OF-X");
    const proc = await proven(rig);
    await orderAt(proc, 0);
    proc.say(lineResult(17000));
    const next = await proven(rig, 1);
    const order = await orderAt(next, 0);
    finish(next, "b1", await carry(rig, next, order, "b1", 1), "REPLY-X");
    assert.equal((await call).body.content, "REPLY-X");
    await rig.settle();
    assert.ok(ended(proc), "a process whose main conversation was asked was kept");
  }));

test("Orders.AnOutcomeWithAnotherIdThanTheStartLineFails", () =>
  withMod({}, async (rig) => {
    const call = rig.post("chat", "TEXT-OF-X");
    const proc = await proven(rig);
    const order = await orderAt(proc, 0);
    assert.ok(await rig.hook(0, toolOf(order, "use-1")));
    proc.say([{ name: "spawned", call_id: "use-1", caller: "a1", title: order.title }, { name: "outcome", n: order.n, id: "a2" }, ...lineResult()]);
    const body = (await call).body;
    assert.equal(body.finish_reason, "error", JSON.stringify(body));
    assert.equal(await rig.hook(0, { tool_name: "Grep", tool_input: { pattern: "x" }, tool_use_id: "g1", agent_id: "a1" }), false,
                 "a call of the subagent nobody can name was allowed");
  }));

test("Orders.AnOrderOfOneByteTooManyFailsAndIsNotWritten", () =>
  withMod({ edit: (facts) => { facts.process.host.order_bytes = 4000; } }, async (rig) => {
    const call = rig.post("chat", "n".repeat(5000));
    const proc = await rig.process(0);
    await rig.ready(0);
    await rig.settle();
    assert.equal(proc.lines().length, 0, `an order past the limit was written: ${String(proc.lines()[0]).slice(0, 80)}`);
    const body = (await call).body;
    assert.equal(body.finish_reason, "error", JSON.stringify(body));
    assert.ok(body.error.includes("4000"), `the reason does not name the limit: ${body.error}`);
  }));

test("Orders.OneOrderMoreThanAtOnceWaitsForASubagentToEnd", () =>
  withMod({ edit: (facts) => { facts.process.host.at_once = 1; } }, async (rig) => {
    const x = rig.post("", "TEXT-OF-X");
    const proc = await proven(rig);
    const one = await orderAt(proc, 0);
    const y = rig.post("", "TEXT-OF-Y");
    const useId = await carry(rig, proc, one, "a1");
    await rig.settle();
    assert.equal(proc.lines().length, 1, "a second order was written while the one subagent was at work");
    finish(proc, "a1", useId, "REPLY-X");
    await x;
    const two = await orderAt(proc, 1);
    assert.ok(two.text.includes("TEXT-OF-Y"), two.text);
    finish(proc, "a2", await carry(rig, proc, two, "a2"), "REPLY-Y");
    assert.equal((await y).body.content, "REPLY-Y");
  }));

// A stop ends the one subagent, not the others; a message for it waits until its end is read, and then opens the conversation
// afresh, since a subagent ended so is never resumed.
test("Orders.AStoppedSubagentIsEndedAloneAndItsNextMessageWaitsForItsEnd", () =>
  withMod({}, async (rig) => {
    const first = rig.post("chat", "TEXT-ONE");
    const proc = await proven(rig);
    const start = await orderAt(proc, 0);
    const useId = await carry(rig, proc, start, "a1");
    await rig.settle();
    rig.engine.stop_turn(await first.asked).catch(() => {});
    const stop = await lineAt(proc, 1);
    assert.deepEqual(stop && stop.request, { subtype: "stop_task", task_id: "a1" }, `the subagent was not ended: ${JSON.stringify(stop)}`);
    rig.post("chat", "TEXT-TWO", { messages: [
      { role: "user", content: "TEXT-ONE", text: "TEXT-ONE", segments: [] },
      { role: "user", content: "TEXT-TWO", text: "TEXT-TWO", segments: [] },
    ] });
    await rig.settle();
    assert.equal(proc.lines().length, 2, "a message went before the stopped subagent's end was read");
    proc.say([{ name: "subagent_failed", caller: "a1", text: "stopped" }, { name: "tool_done", call_id: useId, caller: "" }]);
    const next = await orderAt(proc, 2);
    assert.equal(next.do, "start", "a stopped subagent was continued");
    assert.ok(!ended(proc), "the process was ended for one subagent's stop");
  }));

// The hook lets the main conversation start or send only what an open order says, word for word.
test("Orders.TheHookAllowsOnlyAnOpenOrdersText", () =>
  withMod({}, async (rig) => {
    rig.post("chat", "TEXT-OF-X");
    const proc = await proven(rig);
    const order = await orderAt(proc, 0);
    const other = { ...order, text: order.text + " and more" };
    assert.equal(await rig.hook(0, toolOf(other, "u1")), false, "a start of other words was allowed");
    assert.equal(await rig.hook(0, { tool_name: "SendMessage", tool_input: { to: "a1", message: order.text }, tool_use_id: "u2", agent_id: "a9" }), false,
                 "a subagent's own send was allowed");
    assert.ok(await rig.hook(0, toolOf(order, "u3")), "the open order's own start was refused");
  }));

test("Orders.ASubagentsOwnStartIsRefused", () =>
  withMod({}, async (rig) => {
    rig.post("chat", "TEXT-OF-X");
    await proven(rig);
    assert.equal(await rig.hook(0, { tool_name: "Task", tool_input: { subagent_type: "bvn_0", prompt: "go", description: "d" }, tool_use_id: "u1", agent_id: "a1" }), false);
  }));

test("Orders.TheRoutesSayTheirConversationsAreKept", () =>
  // With no status command the routes are told at once, with no program to run first.
  withMod({ edit: (facts) => { facts.status_args = []; } }, async (rig) => {
    const routes = (await rig.engine.routes(5000)).body.routes;
    assert.ok(routes.length > 0, "no route");
    assert.equal(routes[0].keeps_conversation, true, JSON.stringify(routes[0]));
  }));

// An order the program's input queue has no room for is not lost: it is written when the order before it has its outcome.
test("Orders.AnOrderWithNoRoomWaitsAndIsWrittenWhenThereIsRoom", () =>
  withMod({}, async (rig) => {
    const first = rig.post("chat", "TEXT-OF-X");
    const proc = await proven(rig);
    const one = await orderAt(proc, 0);
    const second = rig.post("", "NO-ROOM-ONCE");
    await rig.settle();
    assert.equal(proc.lines().length, 1, `an order with no room was written: ${proc.lines().length} lines`);
    const firstUse = await carry(rig, proc, one, "a1");
    const two = await orderAt(proc, 1);
    assert.equal(two.n, 2);
    assert.ok(two.text.includes("NO-ROOM-ONCE"), two.text);
    finish(proc, "a1", firstUse, "REPLY-ONE");
    finish(proc, "a2", await carry(rig, proc, two, "a2"), "REPLY-TWO");
    assert.equal((await first).body.content, "REPLY-ONE");
    assert.equal((await second).body.content, "REPLY-TWO");
  }));

// The bound is on the line the program's queue holds: a vendor's envelope escapes every quote and line end of the order once more.
test("Orders.AnOrderOfQuotesAndLineEndsIsMeasuredAsTheLineItIsWrittenAs", () =>
  withMod({ edit: (facts) => { facts.process.host.order_bytes = 4000; } }, async (rig) => {
    const call = rig.post("", "AS-ENVELOPE" + '"\n'.repeat(600));
    const proc = await proven(rig);
    await rig.settle();
    assert.equal(proc.lines().length, 0, `a line past the bound was written: ${JSON.stringify(proc.lines()[0] ?? "").length} characters`);
    const said = String((await call).body.error);
    assert.ok(said.includes("4000"), said);
  }));
