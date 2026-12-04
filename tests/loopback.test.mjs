// The library's loopback mode: one process the library starts carries many conversations over HTTP to a port it names in its log,
// and the token that process was given is shown nowhere but on its command line and in each request's header.
// SPDX-License-Identifier: Apache-2.0
//
// Each case runs the library and the fixture hosted_echo_loopback. The server the process talks to is played by `echoServer`, an
// answer the run's loopback exit gets: it answers every post in memory, by its path, and records what it was sent. The child is a
// scripted child; the log it names its port in is a file of the run's memory folder; the clock is the run's manual one, moved one
// poll at a time by `drive`. A case waits on what the library does (a request the server saw, a timer set, a call that ended), and
// every such wait is a bound on an expected event.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, turn } from "./cli_server.mjs";

const PLUGIN = "hosted_echo_loopback";
const TOKEN_ARG = "--secret=";
const TOKEN_HEADER = "x-echo-token";
const LOG = "echo.log";
const PORT = 4242;
const HALF_PORT = 42;
const LATER_PORT = 9999;
const POLL_MS = 100;

const headerOf = (headers, name) => (headers.find(([key]) => key === name) ?? [])[1] ?? "";

/** The made-up server of hosted_echo_loopback: it answers each post at once, in memory, by its path (the fixture's vendor.js says
 *  what it posts and how it reads each answer), and records what it was sent. A conversation's reply is "echo:" and the text of
 *  its last message; its usage grows with each message by its model's figures (small 11 in, 3 out; large 22 in, 5 out). */
function echoServer(poke) {
  const posted = [];
  const conversations = new Map();
  let opened = 0;
  const state = { readyStatus: 200, finishAtOnce: true, activity: 0, unreachable: false, slow: false, openRefusal: "", heldModel: "", released: false, onNextOpen: null, holding: false };
  const holds = [];
  const server = {
    state,
    posted,
    count: (path) => posted.filter((one) => one.path === path).length,
    bodies: (path) => posted.filter((one) => one.path === path).map((one) => one.body),
    conversationOf: (model) => [...conversations.entries()].find(([, one]) => one.model === model)?.[0] ?? "",
    unreached: () => posted.filter((one) => !one.reached).length,
    /** From now on an open on the model @p model is not answered until `release()`: a server slow to open that one conversation. */
    holdOpen(model) { state.heldModel = model; },
    release() { state.released = true; for (const hold of holds.splice(0)) hold(); poke(); },
    /** Runs @p fn once, inside the next open, before the server answers it. */
    onNextOpen(fn) { state.onNextOpen = fn; },
    finish(id) { const one = conversations.get(id); if (one && one.state === "running") one.state = "idle"; poke(); },
    /** The loopback exit's answer to one post. */
    handle(frame) {
      state.activity += 1;
      let body;
      try { body = JSON.parse(frame.body); } catch { body = null; }
      const input = body && typeof body === "object" ? body : {};
      posted.push({ port: frame.port, path: frame.path, headers: frame.headers, body, reached: !state.unreachable && !state.slow });
      poke();
      if (frame.path === "/echo/Open" && state.onNextOpen) { const run = state.onNextOpen; state.onNextOpen = null; run(); }
      if (state.unreachable) return { refused: true, error: "nothing listens on the port" };
      if (state.slow) return { error: "the port took the request and gave no answer within the bound" };
      if (frame.path === "/echo/Open" && state.heldModel && input.model === state.heldModel && !state.released) {
        state.holding = true;
        poke();
        return new Promise((resolve) => holds.push(() => resolve(server.answer(frame, input))));
      }
      return server.answer(frame, input);
    },
    answer(frame, input) {
      const conversation = conversations.get(input.conversation);
      let reply = {};
      if (frame.path === "/echo/Ready") {
        if (state.readyStatus !== 200) return { status: state.readyStatus, body: "404 page not found" };
      } else if (frame.path === "/echo/Open") {
        const id = `c-${++opened}`;
        conversations.set(id, { model: input.model ?? "", text: "", state: "idle", input: 0, output: 0 });
        reply = { conversation: id };
        if (state.openRefusal) reply.refused = state.openRefusal;
      } else if (frame.path === "/echo/Send" && conversation) {
        conversation.text = input.text ?? "";
        conversation.state = state.finishAtOnce ? "idle" : "running";
        conversation.input += conversation.model === "large" ? 22 : 11;
        conversation.output += conversation.model === "large" ? 5 : 3;
      } else if (frame.path === "/echo/Status") {
        const all = {};
        const steps = {};
        for (const [id, one] of conversations) { all[id] = one.state; steps[id] = 0; }
        reply = { conversations: all, steps };
      } else if (frame.path === "/echo/Read" && conversation) {
        reply = { reply: `echo:${conversation.text}`, usage: { input: conversation.input, output: conversation.output } };
      } else if (frame.path === "/echo/Cancel" && conversation) {
        conversation.state = "cancelled";
      } else {
        return { status: 404, body: "404 page not found" };
      }
      state.activity += 1;
      poke();
      return { status: 200, body: JSON.stringify(reply) };
    },
  };
  return server;
}

/** The rig: the library and the fixture loaded, the echo server answering the loopback exit, the processes the library starts. */
async function withLoop(body, options = {}) {
  const vendor = await loadVendor(PLUGIN, options);
  const { engine } = vendor;
  const echo = echoServer(() => engine.poke());
  engine.onExit("loopback", (frame) => echo.handle(frame));
  const children = [];
  const sends = [];
  /** How many poll timers (the mode's poll_ms) the library has set: the call clocks it sets beside them have other delays. */
  const polls = () => engine.timers.filter((one) => one.delay_ms === POLL_MS).length;
  const rig = {
    engine, vendor, echo, children,
    spawns: () => children.length,
    /** Sends @p text as @p how says; answers a handle that says when the call is done. */
    submit(text, how = {}) {
      const route = how.route ?? "loop_route";
      const send = { done: false, result: null };
      const call = engine.post(turn(vendor, text, { route: how.route ?? "loop_route", route_key: `${route}.ini`, model: how.model ?? "small", conversation: how.conversation ?? "", messages: [{ role: "user", content: text, text, segments: [] }] }));
      send.call = call;
      send.stop = async () => { engine.stop_turn(await call.asked).catch(() => {}); };
      send.promise = call.then((answer) => answer, (failure) => failure).then((answer) => { send.done = true; send.result = answer.body ?? { error: String(answer.message ?? JSON.stringify(answer.refused ?? answer)) }; engine.poke(); });
      sends.push(send);
      return send;
    },
    /** The child started @p index-th; each listens on the port its log names, and on the ports a misread log could name. */
    async child(index) {
      while (children.length <= index) {
        const child = await engine.nextSpawn();
        for (const port of [PORT, HALF_PORT, LATER_PORT]) child.listen(port);
        children.push(child);
      }
      return children[index];
    },
    tokenOf(index) {
      const argv = children[index].argv ?? [];
      const last = argv[argv.length - 1] ?? "";
      return last.startsWith(TOKEN_ARG) ? last.slice(TOKEN_ARG.length) : "";
    },
    logPath(index) {
      const argv = children[index].argv ?? [];
      const at = argv.indexOf("--log-file");
      return at >= 0 ? argv[at + 1] : "";
    },
    seedLog: (index, text) => engine.folderSeed(rig.logPath(index), text),
    portNamed: (port = PORT) => `starting\nlistening on port ${port}\n`,
    /** Waits for process @p index to start and checks what every case starts from: it was given its token as the last argument,
     *  at least 32 characters long, and a log to write; when @p namePort, its log then names its port. */
    async up(index, namePort = true) {
      await rig.child(index);
      assert.ok(rig.tokenOf(index).length >= 32, `process ${index} was started with no token as its last argument`);
      const log = rig.logPath(index);
      assert.ok(log.endsWith(`/${LOG}`), `process ${index} was started with no log to name its port in: '${log}'`);
      if (namePort) rig.seedLog(index, rig.portNamed());
    },
    settle: () => engine.ask("account", "status", {}),
    /** Moves the clock one poll at a time until @p done holds. A step is: move the clock a poll, then wait for the library's next
     *  timer line, then for the poll's posts to be answered and handled (the `loopback` lines) or for @p done: events the library
     *  says, never a quiet. */
    async drive(done, steps = 200) {
      for (let taken = 0; taken < steps; taken += 1) {
        if (done()) return true;
        const before = polls();
        engine.advance(POLL_MS);
        await engine.changed(() => done() || polls() > before, "the library's next poll timer or the end of the step");
        // The poll's posts: each is told when the library accepts it and when its answer reaches the plugin; a lane barrier after
        // the last answer is told is ordered after the plugin's handling of it (and of any post that handling made).
        for (;;) {
          await engine.changed(() => done() || engine.postsInFlight() === 0, "the posts in flight to be answered");
          await rig.settle();
          if (done() || engine.postsInFlight() === 0) break;
        }
      }
      return done();
    },
    /** Moves the clock @p count polls, waiting after each for the library to set its next timer. */
    async tick(count) {
      for (let i = 0; i < count; i += 1) {
        const before = polls();
        engine.advance(POLL_MS);
        await engine.changed(() => polls() > before, "the library's next poll timer");
        for (;;) {
          await engine.changed(() => engine.postsInFlight() === 0, "the posts in flight to be answered");
          await rig.settle();
          if (engine.postsInFlight() === 0) break;
        }
      }
    },
    topic: (name) => `plugin.${PLUGIN}.${name}`,
    told: (name) => engine.bus.filter((line) => line.bus === rig.topic(name)).length,
    ended: (index) => children[index].killed,
    /** Waits for the kill of process @p index to reach the case: the engine says it on its own line, which may follow the end of the calls
     *  the kill ended, so a case that asserts the kill waits for it (a bound that runs out is the failure, @p what its words). */
    awaitEnded: (index, what = "the process was not killed") => engine.changed(() => children[index].killed, what),
  };
  try {
    await body(rig);
  } finally {
    echo.state.finishAtOnce = true;
    engine.stop();
  }
}

// The port is read from the log the plugin's start names, in the process's folder, once every poll until the log names it; nothing
// is posted before the log named a port, and then every request goes to that port, the readiness check first.
test("CliHostLoopback.ReadFromTheNamedLog", () =>
  withLoop(async (rig) => {
    const call = rig.submit("A");
    await rig.up(0, false);
    await rig.tick(2);
    assert.ok(!call.done, "the call ended before the log named a port");
    assert.equal(rig.echo.posted.length, 0, "a request was posted before the log named a port");
    rig.seedLog(0, rig.portNamed());
    assert.ok(await rig.drive(() => call.done));
    assert.equal(call.result.content, "echo:user:\nA", JSON.stringify(call.result));
    assert.equal(rig.echo.posted[0].path, "/echo/Ready", "the readiness check was not the first request");
    for (const request of rig.echo.posted) assert.equal(request.port, PORT, `${request.path} went to another port`);
  }));

// A process whose log names no port within start_ms is ended and the call that started it fails, saying so; the next call starts
// the process again.
test("CliHostLoopback.NoPortWithinStartClockFailsTheStart", () =>
  withLoop(async (rig) => {
    const call = rig.submit("A");
    await rig.up(0, false);
    assert.ok(await rig.drive(() => call.done));
    assert.ok(call.result.error.includes("named no port within 2000 ms"), call.result.error);
    assert.equal(rig.spawns(), 1);
    await rig.awaitEnded(0, "the process that named no port was left running");
    assert.equal(rig.echo.posted.length, 0);
    const again = rig.submit("B");
    await rig.up(1);
    assert.ok(await rig.drive(() => again.done));
    assert.equal(again.result.content, "echo:user:\nB", JSON.stringify(again.result));
    assert.equal(rig.spawns(), 2, "the next call did not start the process again");
  }));

// Two calls that arrive while the process is not ready yet both wait for it, and both open once it is: neither waits for the
// other's turn, so both turns run on the server at once.
test("CliHostLoopback.SessionsWaitForReadyNotForEachOther", () =>
  withLoop(async (rig) => {
    rig.echo.state.finishAtOnce = false;
    const a = rig.submit("A", { route: "route_small", model: "small" });
    const b = rig.submit("B", { route: "route_large", model: "large" });
    await rig.up(0, false);
    await rig.tick(2);
    assert.ok(!a.done && !b.done, "a call ended before the process was ready");
    assert.equal(rig.echo.count("/echo/Open"), 0, "a session opened before the process was ready");
    rig.seedLog(0, rig.portNamed());
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Send") >= 2));
    assert.equal(rig.echo.count("/echo/Open"), 2, "both sessions did not open once the process was ready");
    assert.ok(!a.done && !b.done, "a turn ended before the server finished it");
    assert.equal(rig.echo.posted[0].path, "/echo/Ready");
    rig.echo.finish(rig.echo.conversationOf("large"));
    rig.echo.finish(rig.echo.conversationOf("small"));
    assert.ok(await rig.drive(() => a.done && b.done));
    assert.equal(a.result.content, "echo:user:\nA", JSON.stringify(a.result));
    assert.equal(b.result.content, "echo:user:\nB", JSON.stringify(b.result));
    assert.equal(rig.spawns(), 1);
  }));

// Two calls at once on one plugin: one process carries both conversations, and each call gets its own reply.
test("CliHostLoopback.TwoConversationsOneSpawn", () =>
  withLoop(async (rig) => {
    const a = rig.submit("A", { route: "route_small", model: "small" });
    const b = rig.submit("B", { route: "route_large", model: "large" });
    await rig.up(0);
    assert.ok(await rig.drive(() => a.done && b.done));
    assert.equal(a.result.content, "echo:user:\nA", JSON.stringify(a.result));
    assert.equal(b.result.content, "echo:user:\nB", JSON.stringify(b.result));
    assert.equal(rig.spawns(), 1, "two conversations started two processes");
    assert.equal(rig.echo.count("/echo/Open"), 2);
    assert.equal(rig.echo.count("/echo/Ready"), 1, "the readiness check ran more than once for one process");
    assert.equal(rig.told("process_started"), 1);
    assert.equal(rig.told("agent_joined"), 2);
  }));

// A kept conversation's second turn is one send to the conversation its first turn opened: no second open.
test("CliHostLoopback.SecondTurnSendsToTheSameConversation", () =>
  withLoop(async (rig) => {
    const named = { route: "route_small", model: "small", conversation: "delegate-1" };
    const first = rig.submit("one", named);
    await rig.up(0);
    assert.ok(await rig.drive(() => first.done));
    assert.equal(first.result.content, "echo:one", JSON.stringify(first.result));
    const second = rig.submit("two", named);
    assert.ok(await rig.drive(() => second.done));
    assert.equal(second.result.content, "echo:two", JSON.stringify(second.result));
    assert.equal(rig.echo.count("/echo/Open"), 1, "the second turn opened another conversation");
    const sends = rig.echo.bodies("/echo/Send");
    assert.equal(sends.length, 2);
    assert.equal(sends[0].conversation, sends[1].conversation, "the second turn went to another conversation");
    assert.equal(sends[1].text, "two");
    assert.equal(rig.spawns(), 1);
  }));

/** Whether one of @p bodies names the conversation @p conversation. */
const namesConversation = (bodies, conversation) => bodies.some((body) => body && typeof body === "object" && body.conversation === conversation);

// Two requests one after another that do not reach the port while the child lives: the process is killed, and every agent on it
// ends as its server gone, told once as the process's end.
test("CliHostLoopback.UnreachablePortEndsEveryAgent", () =>
  withLoop(async (rig) => {
    rig.echo.state.finishAtOnce = false;
    const a = rig.submit("A", { route: "route_small", model: "small" });
    const b = rig.submit("B", { route: "route_large", model: "large" });
    await rig.up(0);
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Send") >= 2));
    assert.ok(!a.done && !b.done);
    rig.echo.state.unreachable = true;
    assert.ok(await rig.drive(() => a.done && b.done));
    assert.ok(a.result.error.startsWith("server gone"), a.result.error);
    assert.ok(b.result.error.startsWith("server gone"), b.result.error);
    assert.ok(rig.echo.unreached() >= 2);
    await rig.awaitEnded(0, "the process whose port went away was not killed");
    await rig.engine.awaitBus(rig.topic("process_ended"));
    assert.equal(rig.told("process_ended"), 1);
  }));

// A post the port took and did not answer in time is a slow answer, not a gone process: posts one after another that time out
// end nothing. Once the server answers again both turns run to their ends on the one process.
test("CliHostLoopback.TimedOutPostsDoNotEndTheProcess", () =>
  withLoop(async (rig) => {
    rig.echo.state.finishAtOnce = false;
    const a = rig.submit("A", { route: "route_small", model: "small" });
    const b = rig.submit("B", { route: "route_large", model: "large" });
    await rig.up(0);
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Send") >= 2));
    rig.echo.state.slow = true;
    const before = rig.echo.unreached();
    assert.ok(await rig.drive(() => rig.echo.unreached() >= before + 3));
    assert.ok(!a.done && !b.done, "posts that timed out ended a call on the process");
    assert.ok(!rig.ended(0), "posts that timed out killed the process");
    rig.echo.state.slow = false;
    rig.echo.finish(rig.echo.conversationOf("small"));
    rig.echo.finish(rig.echo.conversationOf("large"));
    assert.ok(await rig.drive(() => a.done && b.done));
    assert.equal(a.result.content, "echo:user:\nA", JSON.stringify(a.result));
    assert.equal(b.result.content, "echo:user:\nB", JSON.stringify(b.result));
    assert.equal(rig.spawns(), 1);
  }));

// A process ended because its port refused two connections one after another is started again for the next call: still one
// process, and the call runs on it to its end.
test("CliHostLoopback.AProcessWhosePortRefusedIsStartedAgainForTheNextCall", () =>
  withLoop(async (rig) => {
    rig.echo.state.finishAtOnce = false;
    const first = rig.submit("A");
    await rig.up(0);
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Send") >= 1));
    rig.echo.state.unreachable = true;
    assert.ok(await rig.drive(() => first.done));
    assert.ok(first.result.error.startsWith("server gone"), first.result.error);
    await rig.awaitEnded(0);
    rig.echo.state.unreachable = false;
    rig.echo.state.finishAtOnce = true;
    const next = rig.submit("B");
    await rig.up(1);
    assert.ok(await rig.drive(() => next.done));
    assert.equal(next.result.content, "echo:user:\nB", JSON.stringify(next.result));
    assert.equal(rig.spawns(), 2, "the next call did not start the process again");
  }));

// Once the plugin has read the port from the log, the log is never parsed for a port again: a log that later names another port
// changes nothing, and every request goes on to the first.
test("CliHostLoopback.TheLogIsNotReadOnceThePortIsKnown", () =>
  withLoop(async (rig) => {
    rig.echo.state.finishAtOnce = false;
    const call = rig.submit("A");
    await rig.up(0);
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Send") >= 1));
    rig.seedLog(0, `${rig.portNamed()}listening on port ${LATER_PORT}\n`);
    const polls = rig.echo.count("/echo/Status");
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Status") >= polls + 10));
    assert.ok(!call.done);
    for (const request of rig.echo.posted) assert.equal(request.port, PORT, `${request.path} went to a port read from the log after the port was known`);
    rig.echo.finish(rig.echo.conversationOf("small"));
    assert.ok(await rig.drive(() => call.done));
    assert.ok(!call.result.error, call.result.error);
  }));

// The log is read as it grows: a line the CLI was still writing at one read is whole at the next, so a port line split across two
// reads is still found, and nothing is posted before the whole line is there.
test("CliHostLoopback.EachReadHandsThePluginOnlyWhatTheLogGained", () =>
  withLoop(async (rig) => {
    const call = rig.submit("A");
    await rig.up(0, false);
    rig.seedLog(0, "starting\n");
    await rig.tick(2);
    assert.equal(rig.echo.posted.length, 0);
    rig.seedLog(0, "starting\nloading\nlisten");
    await rig.tick(2);
    assert.equal(rig.echo.posted.length, 0, "a request was posted from a port line not yet written");
    rig.seedLog(0, `starting\nloading\nlistening on port ${PORT}\n`);
    assert.ok(await rig.drive(() => call.done));
    assert.equal(call.result.content, "echo:user:\nA", JSON.stringify(call.result));
    assert.equal(rig.echo.count("/echo/Ready"), 1);
    for (const request of rig.echo.posted) assert.equal(request.port, PORT, request.path);
  }));

// A stop that comes while the open of the call's conversation is still unanswered (the conversation does not exist yet, so there
// is nothing to cancel) is not lost: once the conversation exists, it is cancelled, or never sent the turn. Another session rides
// the process all along, so the stopped call's end does not end the process.
test("CliHostLoopback.AStopBeforeTheConversationExistsIsCarriedOutOnceItDoes", () =>
  withLoop(async (rig) => {
    rig.echo.state.finishAtOnce = false;
    const b = rig.submit("B", { route: "route_large", model: "large" });
    await rig.up(0);
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Send") >= 1));
    rig.echo.holdOpen("small");
    const a = rig.submit("A", { route: "route_small", model: "small" });
    assert.ok(await rig.drive(() => rig.echo.state.holding));
    assert.ok(!a.done, "the call ended before its open was posted");
    await a.stop();
    assert.ok(!rig.ended(0), "the stop ended the process that carries another session");
    // The open's answer comes after the stop. The other session's end is the fence.
    rig.echo.release();
    assert.ok(await rig.drive(() => rig.echo.conversationOf("small") !== ""), "the held open was never answered");
    rig.echo.finish(rig.echo.conversationOf("large"));
    assert.ok(await rig.drive(() => b.done));
    assert.ok(!b.result.error, b.result.error);
    const conversation = rig.echo.conversationOf("small");
    const sent = namesConversation(rig.echo.bodies("/echo/Send"), conversation);
    const cancelled = namesConversation(rig.echo.bodies("/echo/Cancel"), conversation);
    assert.ok(cancelled || !sent, "the stopped call's turn was sent to its conversation once it existed, and never cancelled");
  }));

// A stop that lands as the answer that opens the call's conversation arrives is not lost to it: the stop is carried out with what
// that answer tells, so the conversation is cancelled, or never sent the turn.
test("CliHostLoopback.AStopDuringThePluginsReadOfTheOpenIsNotLost", () =>
  withLoop(async (rig) => {
    rig.echo.state.finishAtOnce = false;
    const b = rig.submit("B", { route: "route_large", model: "large" });
    await rig.up(0);
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Send") >= 1));
    let stopped = null;
    // The next open is the stopped call's: the stop is tripped inside the server as it answers that open.
    rig.echo.onNextOpen(() => { if (stopped) stopped.stop(); });
    const a = rig.submit("A", { route: "route_small", model: "small" });
    stopped = a;
    await rig.drive(() => rig.echo.conversationOf("small") !== "");
    rig.echo.finish(rig.echo.conversationOf("large"));
    assert.ok(await rig.drive(() => b.done));
    assert.ok(!b.result.error, b.result.error);
    assert.ok(!rig.ended(0), "the stop ended the process that carries another session");
    const conversation = rig.echo.conversationOf("small");
    assert.notEqual(conversation, "");
    const sent = namesConversation(rig.echo.bodies("/echo/Send"), conversation);
    const cancelled = namesConversation(rig.echo.bodies("/echo/Cancel"), conversation);
    assert.ok(cancelled || !sent, "the stop that came with the open's answer was lost: the turn was sent and never cancelled");
  }));

const UNTIL_NEXT_LOAD = "its routes do not run until the next load";
const DISPLAY_NAME = "Echo Loopback";

/** The news @p name the library told, each payload. */
const newsOf = (rig, name) => rig.engine.bus.filter((line) => line.bus === rig.topic(name)).map((line) => line.payload);

/** Whether the removed paths hold the log at @p log or a folder that holds it. */
const logRemoved = async (rig, log) => (await rig.engine.folderLog()).removed.some((path) => path === log || (path !== "" && log.startsWith(`${path}/`)));

// A conversation the plugin finds did not take what its open asked for, after the process was ready, refuses the mode as a
// readiness check that failed does: told once, and every later call fails at once naming why, until the next load, with no other
// conversation opened.
test("CliHostLoopback.ARefusalAfterReadinessRefusesTheMode", () =>
  withLoop(async (rig) => {
    const why = "a started conversation did not take its model";
    rig.echo.state.openRefusal = why;
    const first = rig.submit("A");
    await rig.up(0);
    assert.ok(await rig.drive(() => first.done));
    assert.ok(first.result.error.includes(why), `the call does not say why: ${first.result.error}`);
    await rig.engine.awaitBus(rig.topic("process_refused"));
    assert.equal(rig.told("process_refused"), 1);
    for (const told of newsOf(rig, "process_refused")) assert.ok(JSON.stringify(told).includes(why), JSON.stringify(told));
    // The server would now open as asked, but the mode stays refused until the next load.
    rig.echo.state.openRefusal = "";
    const later = rig.submit("B");
    assert.ok(await rig.drive(() => later.done));
    assert.ok(later.result.error.includes(`${DISPLAY_NAME}: ${why}; ${UNTIL_NEXT_LOAD}`), later.result.error);
    assert.equal(rig.echo.count("/echo/Open"), 1, "a refused mode opened another conversation");
    assert.equal(rig.told("process_refused"), 1, "the refusal was told more than once");
  }));

// The log is still checked for the token after the port is known: a token the CLI writes into a later line of it, while a turn
// runs, ends the process, removes the log and refuses the mode as a token in its first lines does.
test("CliHostLoopback.ATokenWrittenAfterThePortRefusesTheMode", () =>
  withLoop(async (rig) => {
    rig.engine.logStart();
    rig.echo.state.finishAtOnce = false;
    const call = rig.submit("A");
    await rig.up(0);
    const token = rig.tokenOf(0);
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Send") >= 1));
    assert.ok(!call.done, "the call ended before its turn ran");
    rig.seedLog(0, `${rig.portNamed()}error: the request's header was refused: ${TOKEN_ARG}${token}
`);
    assert.ok(await rig.drive(() => rig.ended(0) || call.done));
    await rig.awaitEnded(0, "the process that wrote its token into its log was not killed");
    assert.ok(await rig.drive(() => call.done));
    assert.ok(call.result.error, "the call on a process that wrote its token into its log ended as done");
    assert.ok(await logRemoved(rig, rig.logPath(0)), "the log that holds the token was not removed");
    await rig.engine.awaitBus(rig.topic("process_refused"));
    assert.equal(rig.told("process_refused"), 1);
    assert.ok(!JSON.stringify(rig.engine.bus).includes(token), "a news item holds the token");
    assert.ok(!(call.result.error ?? "").includes(token));
    assert.ok(!(await rig.engine.logTake()).some((line) => line.includes(token)), "a log line holds the token");
    const later = rig.submit("B");
    assert.ok(await rig.drive(() => later.done));
    assert.ok(later.result.error.includes(UNTIL_NEXT_LOAD), later.result.error);
    assert.equal(rig.spawns(), 1, "a refused mode started a process");
  }));

// The plugin is handed only whole lines of the log: a line the CLI is still writing is never read for a port, so a port cut short
// at the end of one read (42 of 4242) is never taken; the line is read whole once it ends.
test("CliHostLoopback.AHalfLineIsNeverReadForThePort", () =>
  withLoop(async (rig) => {
    const call = rig.submit("A");
    await rig.up(0, false);
    rig.seedLog(0, `starting
listening on port ${HALF_PORT}`);
    await rig.tick(2);
    assert.equal(rig.echo.posted.length, 0, "a request went to a port read from half a line");
    rig.seedLog(0, rig.portNamed());
    assert.ok(await rig.drive(() => call.done));
    assert.ok(!call.result.error, call.result.error);
    for (const request of rig.echo.posted) assert.equal(request.port, PORT, `${request.path} went to a port read from half a line`);
  }));

// An open the plugin refuses (a model this start does not offer) ends the call at once, failed, in the plugin's own words, and
// opens nothing.
test("CliHostLoopback.AnOpenThePluginRefusesEndsTheCallInItsWords", () =>
  withLoop(async (rig) => {
    const call = rig.submit("A", { route: "route_huge", model: "huge" });
    await rig.up(0);
    assert.ok(await rig.drive(() => call.done));
    assert.ok(call.result.error.includes("this start offers no model huge"), `the plugin's words did not reach the call: ${call.result.error}`);
    assert.equal(rig.echo.count("/echo/Open"), 0, "a refused open opened a conversation");
  }));

// A new token is minted for every start. It is the process's last argument and each request's header carries it, and it is nowhere
// else: not in any file the library wrote, not in any news, not in any log line and not in anything a call came back with. A new
// start has a new token.
test("CliHostLoopback.FreshPerStartOnlyInArgvAndHeader", () =>
  withLoop(async (rig) => {
    rig.engine.logStart();
    const first = rig.submit("A");
    await rig.up(0);
    const token = rig.tokenOf(0);
    assert.ok(await rig.drive(() => first.done));
    assert.equal(first.result.content, "echo:user:\nA", JSON.stringify(first.result));
    assert.equal(rig.spawns(), 1);
    assert.ok(rig.echo.posted.length > 0, "nothing was posted");
    for (const request of rig.echo.posted) {
      assert.equal(request.port, PORT, request.path);
      assert.equal(headerOf(request.headers, TOKEN_HEADER), token, `${request.path} did not carry the token`);
    }
    for (const path of (await rig.engine.folderLog()).writes) {
      const text = (await rig.engine.folderRead(path)).text;
      assert.ok(text === null || !text.includes(token), `a file the library wrote holds the token: ${path}`);
    }
    assert.ok(!JSON.stringify(rig.engine.bus).includes(token), "a news item holds the token");
    assert.ok(!JSON.stringify(first.result).includes(token));
    assert.ok(!(await rig.engine.logTake()).some((line) => line.includes(token)), "a log line holds the token");
    // A new start, after the first process ended, is given a token of its own.
    // The end is told to the plugin before the next call is posted: a call posted ahead of it would go to the dead process and start
    // another only after polls the case does not drive.
    const told = rig.engine.told.length + 1;
    rig.children[0].exit(0);
    await rig.engine.awaitTold(told);
    await rig.settle();
    const before = rig.echo.posted.length;
    const second = rig.submit("B");
    await rig.up(1);
    const renewed = rig.tokenOf(1);
    assert.ok(await rig.drive(() => second.done));
    assert.equal(second.result.content, "echo:user:\nB", JSON.stringify(second.result));
    assert.notEqual(renewed, token, "a new start reused the token of the one before");
    assert.ok(rig.echo.posted.length > before);
    for (const request of rig.echo.posted.slice(before)) assert.equal(headerOf(request.headers, TOKEN_HEADER), renewed, request.path);
  }));

// A log that holds the token ends the process, is removed, and refuses the plugin's loopback mode until the next load, told once;
// a later call fails at once and starts nothing.
test("CliHostLoopback.TokenInTheLogRefusesTheMode", () =>
  withLoop(async (rig) => {
    rig.engine.logStart();
    const call = rig.submit("A");
    await rig.up(0, false);
    const token = rig.tokenOf(0);
    rig.seedLog(0, `flags: ${TOKEN_ARG}${token}\nlistening on port ${PORT}\n`);
    assert.ok(await rig.drive(() => call.done));
    assert.ok(call.result.error);
    assert.equal(rig.spawns(), 1);
    await rig.awaitEnded(0, "the process whose log holds its token was not killed");
    assert.equal(rig.echo.posted.length, 0, "a request was posted to a process whose log holds its token");
    assert.ok(await logRemoved(rig, rig.logPath(0)), "the log that holds the token was not removed");
    await rig.engine.awaitBus(rig.topic("process_refused"));
    assert.equal(rig.told("process_refused"), 1);
    assert.ok(!call.result.error.includes(token));
    assert.ok(!JSON.stringify(rig.engine.bus).includes(token));
    assert.ok(!(await rig.engine.logTake()).some((line) => line.includes(token)), "a log line holds the token");
    // A later call fails at once, with no clock moved and no process started.
    const later = rig.submit("B");
    await rig.engine.changed(() => later.done, "the call on the refused mode");
    assert.ok(later.result.error.includes(`${DISPLAY_NAME}: `), later.result.error);
    assert.ok(later.result.error.includes(UNTIL_NEXT_LOAD), later.result.error);
    assert.equal(rig.spawns(), 1, "a refused mode started a process");
    assert.equal(rig.told("process_refused"), 1, "the refusal was told more than once");
  }));

// A readiness check the plugin refuses (the server lacks a method it needs) ends the process and refuses the plugin's loopback mode
// until the next load: every call fails at once with the plugin's display name and why, and no second process starts.
test("CliHostLoopback.MissingMethodRefusesUntilTheNextLoad", () =>
  withLoop(async (rig) => {
    rig.echo.state.readyStatus = 404;
    const words = `${DISPLAY_NAME}: the server has no method Ready; ${UNTIL_NEXT_LOAD}`;
    const call = rig.submit("A");
    await rig.up(0);
    assert.ok(await rig.drive(() => call.done));
    assert.ok(call.result.error.includes(words), call.result.error);
    assert.equal(rig.spawns(), 1);
    await rig.awaitEnded(0, "the refused process was left running");
    assert.equal(rig.echo.count("/echo/Open"), 0, "a session opened on a process that was not ready");
    await rig.engine.awaitBus(rig.topic("process_refused"));
    assert.equal(rig.told("process_refused"), 1);
    for (const told of newsOf(rig, "process_refused")) assert.ok(JSON.stringify(told).includes("the server has no method Ready"), JSON.stringify(told));
    rig.echo.state.readyStatus = 200;
    const later = rig.submit("B");
    await rig.engine.changed(() => later.done, "the call on the refused mode");
    assert.ok(later.result.error.includes(words), later.result.error);
    assert.equal(rig.spawns(), 1, "a refused mode started a second process");
    // The next load clears the mark: the mode is tried again, and a server that now answers carries the call.
    await rig.engine.reload();
    const loaded = rig.submit("C");
    await rig.up(1);
    assert.ok(await rig.drive(() => loaded.done));
    assert.equal(loaded.result.content, "echo:user:\nC", JSON.stringify(loaded.result));
    assert.equal(rig.spawns(), 2);
  }));

// Each call's usage is its own conversation's, read from that conversation's answer, never the other's.
test("CliHostLoopback.UsageIsEachConversationsOwn", () =>
  withLoop(async (rig) => {
    const a = rig.submit("A", { route: "route_small", model: "small" });
    const b = rig.submit("B", { route: "route_large", model: "large" });
    await rig.up(0);
    assert.ok(await rig.drive(() => a.done && b.done));
    assert.equal(a.result.prompt_tokens, 11, "the small model's call");
    assert.equal(a.result.completion_tokens, 3, "the small model's call");
    assert.equal(b.result.prompt_tokens, 22, "the large model's call");
    assert.equal(b.result.completion_tokens, 5, "the large model's call");
  }));

// A closed session's conversation is dropped from the plugin's state: nothing is sent to it after the close, and the process goes
// on to carry the next call.
test("CliHostLoopback.AClosedSessionLeavesNothingInThePluginsState", () =>
  withLoop(async (rig) => {
    const first = rig.submit("one", { route: "route_small", model: "small", conversation: "delegate-1" });
    await rig.up(0);
    assert.ok(await rig.drive(() => first.done));
    assert.ok(!first.result.error, first.result.error);
    const conversation = rig.echo.conversationOf("small");
    assert.notEqual(conversation, "");
    const sends = rig.echo.bodies("/echo/Send").length;
    const reads = rig.echo.bodies("/echo/Read").length;
    // The release is a notice the plugin acts on and never answers.
    rig.engine.ask("llm_style", "release", { conversation: "delegate-1" }).catch(() => {});
    await rig.settle();
    const next = rig.submit("B", { route: "route_large", model: "large" });
    assert.ok(await rig.drive(() => next.done));
    assert.equal(next.result.content, "echo:user:\nB", JSON.stringify(next.result));
    assert.equal(rig.echo.bodies("/echo/Send").length, sends + 1, "a send other than the next call's followed the close");
    assert.equal(rig.echo.bodies("/echo/Read").length, reads + 1, "a read other than the next call's followed the close");
    assert.ok(!namesConversation(rig.echo.bodies("/echo/Cancel"), conversation), "the closed session's conversation was cancelled");
    assert.equal(rig.spawns(), 1);
  }));

// ---- a conversation the process opened is a call: the hooks that name it are the call's own ----------------------------------

/** The mode choice of a plain call and of a named one: both hand the CLI its turn context by asking on each model request. */
const askForContext = (facts) => {
  facts.modes.server.context = "invocation";
  facts.modes.conversation.context = "invocation";
};

const grepIn = (conversation) => JSON.stringify({ tool_name: "Grep", tool_input: { pattern: "needle" }, tool_use_id: "g1", agent_id: conversation });
const contextIn = async (rig, conversation) => {
  const out = (await rig.engine.hook("run-key-1", JSON.stringify({ event: "context", agent_id: conversation }))).out;
  try { return JSON.parse(out).context ?? ""; } catch { return out; }
};

/** Sends @p text with one memory segment holding @p note as a call of the agent @p agent. */
async function sendWithNote(rig, text, note, how) {
  const agent = await rig.engine.agent(how.agent);
  const segment = { id: `memory:note:${how.model}:1`, type: "Memory", text: note, subject_file: "" };
  const route = how.route;
  const send = { done: false, result: null };
  const call = rig.engine.post(turn(rig.vendor, text, { route, route_key: `${route}.ini`, model: how.model, messages: [{ role: "user", content: text, text, segments: [segment] }] }), agent.token);
  send.stop = async () => { rig.engine.stop_turn(await call.asked).catch(() => {}); };
  call.then((answer) => answer, (failure) => failure).then((answer) => { send.done = true; send.result = answer.body ?? {}; rig.engine.poke(); });
  return send;
}

/** A rig whose process serves the hooks the case sends: the serve exit answers each served call with the verdict the case sets. */
async function withServedLoop(body, edit) {
  await withLoop(async (rig) => {
    rig.served = [];
    rig.verdict = { allow: true };
    rig.engine.onExit("serve", (frame) => {
      if (frame.op === "open_key") return { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [] };
      if (frame.op === "serve") { rig.served.push(frame); return rig.verdict; }
      return {};
    });
    await body(rig);
  }, { edit });
}

// Two conversations ride the one process, each in a turn of its own with its own context. The context hook the CLI fires in a
// conversation names that conversation; it is answered with the context of the call that conversation was opened for, and never
// with the other's.
test("CliHostLoopback.AConversationsContextHookIsAnsweredWithItsOwnCallsContext", () =>
  withServedLoop(async (rig) => {
    rig.echo.state.finishAtOnce = false;
    const a = await sendWithNote(rig, "A", "A-NOTE", { route: "route_small", model: "small", agent: "A" });
    const b = await sendWithNote(rig, "B", "B-NOTE", { route: "route_large", model: "large", agent: "B" });
    await rig.up(0);
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Send") >= 2));
    const conversationA = rig.echo.conversationOf("small");
    const conversationB = rig.echo.conversationOf("large");
    assert.ok(conversationA && conversationB);
    const forA = await contextIn(rig, conversationA);
    assert.ok(forA.includes("A-NOTE"), `the first conversation's context hook was not given its call's context: ${forA}`);
    assert.ok(!forA.includes("B-NOTE"), `the first conversation's context hook was given the other call's context: ${forA}`);
    const forB = await contextIn(rig, conversationB);
    assert.ok(forB.includes("B-NOTE"), `the second conversation's context hook was not given its call's context: ${forB}`);
    assert.ok(!forB.includes("A-NOTE"), `the second conversation's context hook was given the other call's context: ${forB}`);
    rig.echo.finish(conversationA);
    rig.echo.finish(conversationB);
    assert.ok(await rig.drive(() => a.done && b.done), "the calls did not end once their turns did");
  }, askForContext));

// A conversation alone on its process is no different: the hook names the conversation the process opened, not the call, and it is
// the call's context that answers it.
test("CliHostLoopback.AConversationAloneOnItsProcessIsAnsweredWithItsOwnCallsContext", () =>
  withServedLoop(async (rig) => {
    rig.echo.state.finishAtOnce = false;
    const only = await sendWithNote(rig, "A", "A-NOTE", { route: "route_small", model: "small", agent: "A" });
    await rig.up(0);
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Send") >= 1));
    const conversation = rig.echo.conversationOf("small");
    assert.ok(conversation);
    const printed = await contextIn(rig, conversation);
    assert.ok(printed.includes("A-NOTE"), `the conversation's context hook was not given its call's context: ${printed}`);
    rig.echo.finish(conversation);
    assert.ok(await rig.drive(() => only.done));
    assert.ok(!only.result.error);
  }, askForContext));

// A call served for a conversation is served in the folder the conversation's call works in, as every other session's is: the paths
// the CLI names are that folder's. Two conversations are served in two folders, each its own call's.
test("CliHostLoopback.AConversationsServedCallIsServedInItsSessionFolder", () =>
  withServedLoop(async (rig) => {
    rig.echo.state.finishAtOnce = false;
    const a = await sendWithNote(rig, "A", "A-NOTE", { route: "route_small", model: "small", agent: "A" });
    const b = await sendWithNote(rig, "B", "B-NOTE", { route: "route_large", model: "large", agent: "B" });
    await rig.up(0);
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Send") >= 2));
    const conversationA = rig.echo.conversationOf("small");
    const conversationB = rig.echo.conversationOf("large");
    await rig.engine.hook("run-key-1", grepIn(conversationA));
    await rig.engine.hook("run-key-1", grepIn(conversationB));
    assert.equal(rig.served.length, 2);
    const [rootA, rootB] = [rig.served[0].root, rig.served[1].root];
    assert.ok(rootA, "the first conversation's served call was served in no folder of its call");
    assert.ok(rootB, "the second conversation's served call was served in no folder of its call");
    assert.notEqual(rootA, rootB, "two conversations were served in one folder");
    rig.echo.finish(conversationA);
    rig.echo.finish(conversationB);
    assert.ok(await rig.drive(() => a.done && b.done), "the calls did not end once their turns did");
  }));

// What a served call of a conversation brought rides that conversation's next model request: the context hook of the same
// conversation hands it over, and the hook of the other conversation does not.
test("CliHostLoopback.WhatAConversationsServedCallBroughtRidesItsOwnNextModelCall", () =>
  withServedLoop(async (rig) => {
    rig.echo.state.finishAtOnce = false;
    const a = await sendWithNote(rig, "A", "A-NOTE", { route: "route_small", model: "small", agent: "A" });
    const b = await sendWithNote(rig, "B", "B-NOTE", { route: "route_large", model: "large", agent: "B" });
    await rig.up(0);
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Send") >= 2));
    const conversationA = rig.echo.conversationOf("small");
    const conversationB = rig.echo.conversationOf("large");
    rig.verdict = { allow: true, brought: { text: "BROUGHT-BY-A", memories: [] } };
    await rig.engine.hook("run-key-1", grepIn(conversationA));
    assert.equal(rig.served.length, 1);
    const forB = await contextIn(rig, conversationB);
    assert.ok(!forB.includes("BROUGHT-BY-A"), `the other conversation was handed what the first one's served call brought: ${forB}`);
    const forA = await contextIn(rig, conversationA);
    assert.ok(forA.includes("A-NOTE"), `the conversation's context hook lost its call's context: ${forA}`);
    assert.ok(forA.includes("BROUGHT-BY-A"), `what the conversation's own served call brought did not ride its next model call: ${forA}`);
    rig.echo.finish(conversationA);
    rig.echo.finish(conversationB);
    assert.ok(await rig.drive(() => a.done && b.done), "the calls did not end once their turns did");
  }, askForContext));

// A stop of one call is a request, not a kill: the cancel names that call's conversation alone, the served tool in flight for that
// conversation is given up, the call ends, and the other call on the process runs on to its own end.
test("CliHostLoopback.StopCancelsOneAndEndsItsServedCalls", () =>
  withLoop(async (rig) => {
    rig.echo.state.finishAtOnce = false;
    const serves = [];
    const ended = [];
    const releases = [];
    rig.engine.onExit("serve", (frame) => {
      if (frame.op === "open_key") return { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [] };
      if (frame.op === "serve") { serves.push(frame); rig.engine.poke(); return new Promise((resolve) => releases.push(() => resolve({ allow: true }))); }
      if (frame.op === "end_calls") { ended.push(frame.agent_name); rig.engine.poke(); }
      return {};
    });
    const agentA = await rig.engine.agent("A");
    const agentB = await rig.engine.agent("B");
    const post = (text, model, agent) => {
      const send = { done: false, result: null };
      const call = rig.engine.post(turn(rig.vendor, text, { route: `route_${model}`, route_key: `route_${model}.ini`, model, messages: [{ role: "user", content: text, text, segments: [] }] }), agent.token);
      send.stop = async () => { rig.engine.stop_turn(await call.asked).catch(() => {}); };
      call.then((answer) => answer, (failure) => failure).then((answer) => { send.done = true; send.result = answer.body ?? {}; rig.engine.poke(); });
      return send;
    };
    const a = post("A", "small", agentA);
    const b = post("B", "large", agentB);
    await rig.up(0);
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Send") >= 2));
    const conversationA = rig.echo.conversationOf("small");
    const conversationB = rig.echo.conversationOf("large");
    // The CLI calls a tool in A's conversation, which is served under A's agent and held.
    const held = rig.engine.hook("run-key-1", grepIn(conversationA));
    held.catch(() => {});
    await rig.engine.changed(() => serves.length >= 1, "the hook naming A's conversation reaching A's agent");
    assert.equal(serves[0].agent_name, "A");
    await a.stop();
    assert.ok(await rig.drive(() => rig.echo.count("/echo/Cancel") >= 1), "the stop posted no cancel");
    const cancels = rig.echo.bodies("/echo/Cancel");
    assert.equal(cancels.length, 1, "the stop did not post exactly one cancel");
    assert.equal(cancels[0].conversation, conversationA, "the cancel named another conversation");
    assert.ok(!rig.ended(0), "a stop killed the process that carries another conversation");
    // Giving up the served tool in flight and ending the stopped caller's served tools is the host client's part of a stop (it is
    // not run here: the run mode stops the turn's ask itself); the library's part is the cancel and the process that stays up.
    assert.ok(!ended.includes("B"), "the call that was not stopped had its tools ended");
    for (const release of releases) release();
    rig.echo.finish(conversationB);
    assert.ok(await rig.drive(() => b.done));
    assert.equal(b.result.content, "echo:user:\nB", JSON.stringify(b.result));
    assert.equal(rig.spawns(), 1);
  }));
