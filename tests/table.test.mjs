// The library's table of processes and sessions: which sessions share a process, when a process is started, renewed, swept or ended,
// what a process that ends does to the calls on it, and the pool's bounds.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads the library and a vendor fixture into the run mode and posts calls as the host's client posts them; the made-up
// server of each process is played by hand on the scripted child. The fixtures:
//
//   hosted_echo_shared  one server process carries many sessions (a process block in its facts); the fields a session sets for
//                       itself (model, effort, system prompt) do not tell two processes apart, its address and key do.
//   hosted_echo_model   no process block, one process per model; a session sits on a process of its own and the process ends
//                       when the session does.
//   hosted_echo         no process block, one process for the whole plugin.
//   hosted_echo_multi   the same as hosted_echo, with a quota of four processes: the pool cases that need several live at once.
//
// A process the library kills ends at once, as a process does, unless the case sets `ignoreKill` on it: then its exit is never read
// until the case plays it. Time is the run's manual clock: a case moves it only after the library has set the timer it means to fire.

import { test } from "node:test";
import assert from "node:assert/strict";

import { libraryFile, loadVendor, server, turn } from "./cli_server.mjs";

const SHARED = "hosted_echo_shared";
const ECHO = "hosted_echo";
const MULTI = "hosted_echo_multi";
const MODEL = "hosted_echo_model";

const ADDRESS_ONE = "http://127.0.0.1:1/";
const ADDRESS_TWO = "http://127.0.0.1:2/";
const KEY_ENV = "BVN_ROUTE_KEY";

/** The route one call is sent on: the fields the registrar posts for the access path. */
const routeOf = (name, model = "large", address = "") => ({ route: name, route_key: `${name}.ini`, model, base_url: address });

/** A route that names a key variable and holds @p key (its stamp is the key, which changes exactly when the key does). */
const keyedRoute = (name, key, address = ADDRESS_ONE) => ({
  ...routeOf(name, "large", address), api_key_env: KEY_ENV, has_key: true, key_stamp: key, key,
});

/**
 * An engine with the vendor @p name loaded; @p body gets the rig: `send(text, route)` posts a call (the post's promise, with
 * `.asked`), `process(i)` the made-up server of the i-th process (waits for it), `child(i)` its scripted child, `started` every
 * child the plugin spawned, `spawns()` how many, `peak()` the most alive at once, `killed(i)` waits for the kill of process i,
 * `settle()` a barrier on the plugin's lane. @p options: settings (the library's), edit (the facts), ownProcess (a process of its own, for a rig made while another is in use).
 */
async function withTable(name, options, body) {
  // The process is no host of subagents here: a call whose fixed field differs waits for a renewal instead of being carried on the
  // process as a subagent (the host conversation's cases are carry's).
  const edit = (facts) => {
    if (facts.process && Array.isArray(facts.process.carries)) facts.process.carries = facts.process.carries.filter((one) => one !== "subagents");
    if (options.edit) options.edit(facts);
  };
  const vendor = await loadVendor(name, { edit, librarySettings: options.settings && { cli_host: options.settings }, ownProcess: options.ownProcess });
  const { engine } = vendor;
  const started = [];
  let peak = 0;
  engine.onExit("spawn", (child) => {
    // A process the library kills ends at once unless the case holds its exit back.
    const news = child.news;
    child.news = (frame) => {
      news(frame);
      if (frame.killed && !child.ignoreKill && !child.exited) child.exit(0);
    };
    // `ignoreKill = true` makes the child outlive its kill: the run keeps it alive until the case plays its exit.
    let survives = false;
    Object.defineProperty(child, "ignoreKill", {
      get: () => survives,
      set: (value) => { survives = value === true; if (survives) child.surviveKill(); },
    });
    started.push(child);
    peak = Math.max(peak, started.filter((one) => !one.exited).length);
    engine.poke();
  });
  const rig = {
    engine, vendor, started,
    send(text, route = routeOf("table_route")) {
      const { key, ...fields } = route;
      const call = engine.post(turn(vendor, text, fields), undefined, key);
      call.catch(() => {}); // a call's own failure is in its body; a refusal is read by the case that awaits the call
      return call;
    },
    async child(index) {
      await engine.changed(() => started.length > index, `process ${index} never started`);
      return started[index];
    },
    async process(index) {
      return server(await rig.child(index));
    },
    spawns: () => started.length,
    peak: () => peak,
    killed: (index) => engine.changed(() => started[index]?.killed === true, `process ${index} was never killed`),
    settle: () => engine.ask("account", "status", {}),
    /** Answers the open line of the call @p text on @p proc and checks the call ended with that reply; @p lines is how many lines the process holds. */
    async serve(proc, call, text, lines) {
      await proc.awaitLines(lines);
      const id = proc.callOf(text);
      assert.notEqual(id, "", `no open line carries '${text}'`);
      proc.answer(id, `echo:${text}`);
      const answer = await call;
      assert.equal(answer.body.content, `echo:${text}`, `'${text}' ended with ${JSON.stringify(answer.body)}`);
    },
    /** The model the open line of the call @p text carries on @p proc. */
    modelOf(proc, text) {
      const open = proc.lines().find((line) => line && typeof line === "object" && "open" in line && String(line.text ?? "").endsWith(text));
      return open ? open.model : "";
    },
    /** Waits until the plugin has set one more timer than @p before, which proves a call waits for a place. */
    waiting: (before) => engine.awaitTimers(before + 1),
  };
  try {
    await body(rig);
  } finally {
    engine.stop();
  }
}

/** Whether the process @p child ended or was killed. */
const gone = (child) => child.killed || child.exited;

/** The end of a call whose ask may be refused (the plugin is shut down): a refusal is a failed call. */
const endOf = (call) => call.then((answer) => answer, (refusal) => ({ body: { error: String(refusal.message), refused: true } }));

/** The words of the call's error. */
const errorOf = (answer) => answer.body.error ?? "";

// ---- which sessions share a process ----------------------------------------------------------------------------------------------

// Sessions that differ only in the fields a session sets for itself (the model here) sit on the one process: two calls one after the
// other on two models start one process, and each is opened on it with its own model.
test("CliHostTable.PerSessionFieldsShareTheProcess", () =>
  withTable(SHARED, {}, async (rig) => {
    const one = rig.send("one", routeOf("route_small", "small"));
    const proc = await rig.process(0);
    await rig.serve(proc, one, "one", 1);
    const two = rig.send("two", routeOf("route_large", "large"));
    await rig.serve(proc, two, "two", 2);
    assert.equal(rig.spawns(), 1, "fields a session sets for itself started a second process");
    assert.equal(rig.modelOf(proc, "one"), "small");
    assert.equal(rig.modelOf(proc, "two"), "large");
  }));

/** Edits the facts so the plugin names a version command and none of the others, asks the routes and ends the version command with
 *  @p printed; answers once the library was told of its end. */
async function readTheVersion(rig, printed) {
  const asked = rig.engine.routes(5000);
  const child = await rig.child(0);
  assert.ok(child.argv.includes("--version"), JSON.stringify(child.argv));
  child.line(printed);
  const told = rig.engine.told.length + 1;
  child.exit(0);
  await rig.engine.awaitTold(told);
  await asked;
  await rig.settle();
}

const versionOnly = (facts) => {
  facts.version_args = ["--version"];
  facts.status_args = [];
  facts.list_models_args = [];
};

// The news of a started process names the CLI's version once a version command has answered, and no command is run for it: a
// process started before any version was read has none in its line.
test("CliHostTable.TheStartedNewsNamesTheCLIsVersionWhenItIsKnown", () =>
  withTable(SHARED, { edit: versionOnly }, async (rig) => {
    await readTheVersion(rig, "shared_cli 2.0.1");
    const one = rig.send("one", routeOf("route_small", "small"));
    // The version command was the first child (a short command is a child too), so the plugin's process is the second.
    const proc = await rig.process(1);
    await rig.serve(proc, one, "one", 1);
    const told = rig.engine.bus.filter((line) => line.bus === `plugin.${SHARED}.process_started`);
    assert.equal(told.length, 1);
    assert.equal(told[0].payload.version, "2.0.1", JSON.stringify(told[0]));
  }));

test("CliHostTable.TheStartedNewsHasNoVersionWhenNoVersionCommandHasAnswered", () =>
  withTable(SHARED, {}, async (rig) => {
    const one = rig.send("one", routeOf("route_small", "small"));
    const proc = await rig.process(0);
    await rig.serve(proc, one, "one", 1);
    const told = rig.engine.bus.filter((line) => line.bus === `plugin.${SHARED}.process_started`);
    assert.equal(told.length, 1);
    assert.ok(!("version" in told[0].payload), JSON.stringify(told[0]));
  }));

// ---- a fixed field that differs: renewal -------------------------------------------------------------------------------------------

// A call whose fixed field (the address the server is started with) differs from the running process's, while another call rides
// it, waits: the process is not restarted under the rider. When the rider is done the process is renewed from the waiting call's
// own fields and the call rides the new one.
test("CliHostTable.RestartOnlyWhenNoOneRides", () =>
  withTable(SHARED, {}, async (rig) => {
    const rider = rig.send("rider", routeOf("route_rider"));
    const first = await rig.process(0);
    await first.awaitLines(1);
    const riderId = first.callOf("rider");
    assert.notEqual(riderId, "");

    const blocked = rig.send("blocked", routeOf("route_blocked", "large", ADDRESS_ONE));
    await rig.settle();
    assert.equal(rig.spawns(), 1, "a differing fixed field started a second process while a session rides");
    assert.equal(first.killed(), false, "the process was restarted under a session that rides it");
    assert.equal(first.lines().length, 1, "the call whose fixed field differs was written to the ridden process");

    first.answer(riderId, "echo:rider");
    assert.equal((await rider).body.content, "echo:rider", "the session that rides was not kept");

    const second = await rig.process(1);
    await rig.serve(second, blocked, "blocked", 1);
    assert.ok(gone(first.child), "the old process was left running beside the new one");
    assert.equal(rig.spawns(), 2);
    assert.equal(rig.peak(), 1, "two processes of the plugin lived at once");
  }));

/** A small deterministic dice: the same sequence every run. */
function dice(seed) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 16;
  };
}

// A seeded run of calls, stopped calls, deaths and restarts: at no moment do two processes of the plugin live, and no call is left
// on a process the table no longer holds. A restart is a call whose fixed field differs. A step acts on a call only once its own open
// line is written.
test("CliHostTable.NeverTwoOfOnePlugin", () =>
  withTable(SHARED, {}, async (rig) => {
    const roll = dice(20261027);
    let hasLive = false;
    let live = 0;
    let liveAddress = "";
    let address = ADDRESS_TWO;
    for (let step = 0; step < 12; step += 1) {
      const op = roll() % 4;
      if (op === 3) address = address === ADDRESS_TWO ? ADDRESS_ONE : ADDRESS_TWO;
      const text = `step ${step}`;
      const fresh = !hasLive || address !== liveAddress;
      const index = fresh ? rig.spawns() : live;
      const before = fresh ? 0 : (await rig.process(index)).lines().length;
      const call = rig.send(text, routeOf(`route_${step}`, "large", address));
      const proc = await rig.process(index);
      hasLive = true;
      live = index;
      liveAddress = address;
      await proc.awaitCall?.(text);
      await proc.child.awaitStdin(() => proc.callOf(text) !== "");
      const id = proc.callOf(text);
      if (op === 2) {
        proc.exit(3);
        const ended = await call;
        assert.ok(["error", "stop"].includes(ended.body.finish_reason) || ended.body.error, `step ${step}: a call on a process that died was left waiting`);
        hasLive = false;
      } else if (op === 1) {
        const ask = await call.asked;
        rig.engine.stop_turn(ask).catch(() => {});
        await proc.child.awaitStdin(() => proc.linesWith("stop", id) === 1);
      } else {
        await rig.serve(proc, call, text, before + 1);
      }
      assert.ok(rig.peak() <= 1, `step ${step}: two live processes of ${SHARED}`);
    }
  }));

// The sweep ends a process, and while the process's exit is not yet read a call arrives on the same plugin: the call's process
// starts only once the swept one's exit was read, never beside it.
test("CliHostTable.AStartWaitsForTheExitOfAProcessTheSweepIsEnding", () =>
  withTable(SHARED, { settings: { idle_stop_s: 10 } }, async (rig) => {
    const first = rig.send("one", routeOf("route_one"));
    const old = await rig.process(0);
    await rig.serve(old, first, "one", 1);
    assert.ok(rig.engine.timers.some((timer) => timer.delay_ms === 10000), "no idle sweep was set");

    old.child.ignoreKill = true;
    rig.engine.advance(11000);
    await rig.killed(0);

    const second = rig.send("two", routeOf("route_two"));
    await rig.settle();
    assert.equal(rig.spawns(), 1, "the call's process started before the exit of the swept one was read");
    old.exit(0);

    const next = await rig.process(1);
    await rig.serve(next, second, "two", 1);
    assert.equal(rig.peak(), 1, "the call's process started beside the one the sweep was ending");
  }));

// A process whose exit is never read keeps the plugin from starting another: the call that needs a new process waits for the exit
// and ends at its clock with an error, nothing is spawned beside it, and a later call does not build on it.
test("CliHostTable.AnExitNeverReadKeepsThePluginFromStartingAnother", () =>
  withTable(SHARED, { settings: { call_timeout_s: 30 } }, async (rig) => {
    const first = rig.send("one", routeOf("route_one"));
    const proc = await rig.process(0);
    await rig.serve(proc, first, "one", 1);

    // The renewal's kill leaves a process whose exit is never read.
    proc.child.ignoreKill = true;
    const timers = rig.engine.timers.length;
    const renewed = rig.send("two", routeOf("route_two", "large", ADDRESS_ONE));
    await rig.waiting(timers);
    await rig.killed(0);
    rig.engine.advance(31000);
    const refused = await renewed;
    assert.notEqual(refused.body.finish_reason, "stop", "a process started while the last one's exit was never read");
    assert.equal(refused.body.finish_reason, "error");
    assert.ok(errorOf(refused));
    assert.equal(rig.spawns(), 1, "a second process of the plugin was spawned");
    assert.equal(rig.peak(), 1);
  }));

// A keyed route whose key differs from the running process's is not carried by it: while a session rides, its call waits; once
// nobody rides the process is renewed from the call's own fields, started with the route's key, and the call rides it. The key
// reaches the process through the host, never through the library.
test("CliHostTable.AKeyedRouteThatDiffersWaitsForTheRenewalThenRides", () =>
  withTable(SHARED, {}, async (rig) => {
    const rider = rig.send("rider", routeOf("route_rider", "large", ADDRESS_ONE));
    const first = await rig.process(0);
    await first.awaitLines(1);
    const riderId = first.callOf("rider");
    assert.notEqual(riderId, "");

    const keyed = rig.send("KEYED", keyedRoute("route_keyed", "key-one"));
    await rig.settle();
    assert.equal(rig.spawns(), 1, "the keyed route started a second process beside the one that is ridden");
    assert.equal(first.killed(), false);

    first.answer(riderId, "echo:rider");
    await rider;
    const second = await rig.process(1);
    await rig.serve(second, keyed, "KEYED", 1);
    assert.equal(rig.started[1].env[KEY_ENV], "key-one", "the renewed process was not started with the route's key");
    assert.equal(rig.started[0].env[KEY_ENV], undefined);
  }));

// Two keyed routes at one address with different keys are never one agent: the second call waits for the first to be done with
// the process, and the process is then started with the second route's own key.
test("CliHostTable.TwoKeysAtOneAddressNeverShareAProcess", () =>
  withTable(SHARED, {}, async (rig) => {
    const one = rig.send("K1", keyedRoute("route_chat", "key-one"));
    const first = await rig.process(0);
    await first.awaitLines(1);
    const oneId = first.callOf("K1");
    assert.notEqual(oneId, "", "the first keyed call never opened on the process");

    const two = rig.send("K2", keyedRoute("route_reviewer", "key-two"));
    await rig.settle();
    assert.equal(rig.spawns(), 1, "a call on another key was carried on the first key's process");
    assert.equal(first.lines().length, 1);

    first.answer(oneId, "echo:K1");
    assert.ok(!(await one).body.error);
    const second = await rig.process(1);
    await rig.serve(second, two, "K2", 1);
    assert.equal(rig.started[0].env[KEY_ENV], "key-one");
    assert.equal(rig.started[1].env[KEY_ENV], "key-two", "the second process was not started with the second route's key");
    assert.equal(rig.peak(), 1);
  }));

// ---- a process that ends -----------------------------------------------------------------------------------------------------------

// A process that dies under a call ends the call at once: it does not wait for its clock, and the error says the server is gone
// and how it ended.
test("CliHostTable.ACallOnAProcessThatDiedEndsBeforeItsExitIsRead", () =>
  withTable(SHARED, {}, async (rig) => {
    const call = rig.send("A", routeOf("route_a"));
    const proc = await rig.process(0);
    await proc.awaitLines(1);
    proc.exit(3);
    const reply = await call;
    assert.ok(errorOf(reply).startsWith("server gone"), errorOf(reply));
    assert.ok(errorOf(reply).includes("code 3"), errorOf(reply));
  }));

// A process the table ended to make room for a renewal is counted until its exit is read: the renewed process is not started
// beside it, and starts once the exit is read.
test("CliHostTable.AProcessKilledForATimeoutStaysCountedUntilItsExitIsRead", () =>
  withTable(SHARED, {}, async (rig) => {
    const first = rig.send("A", routeOf("route_a"));
    const old = await rig.process(0);
    await rig.serve(old, first, "A", 1);

    old.child.ignoreKill = true;
    const next = rig.send("B", routeOf("route_b", "large", ADDRESS_ONE));
    await rig.killed(0);
    await rig.settle();
    assert.equal(rig.spawns(), 1, "a process started beside one whose exit was not read");

    old.exit(0);
    const fresh = await rig.process(1);
    await rig.serve(fresh, next, "B", 1);
    assert.equal(rig.peak(), 1);
  }));

// A process of a plugin with no process block that its call gave back is counted until its exit is read: the next call of the
// plugin does not start a process beside it.
test("CliHostTable.AKeyedProcessGivenBackStaysCountedUntilItsExitIsRead", () =>
  withTable(ECHO, {}, async (rig) => {
    const first = rig.send("A", routeOf("route_a", "small"));
    const old = await rig.process(0);
    old.child.ignoreKill = true;
    await rig.serve(old, first, "A", 1);
    await rig.killed(0);

    const second = rig.send("B", routeOf("route_b", "small"));
    await rig.settle();
    assert.equal(rig.spawns(), 1, "a process started beside one whose exit was not read");
    old.exit(0);
    const fresh = await rig.process(1);
    await rig.serve(fresh, second, "B", 1);
    assert.equal(rig.peak(), 1);
  }));

// A process of a plugin with no process block that was ended for room is counted until its exit is read: a call on another model
// waits for the plugin's one process, and starts its own only after that process's exit was read.
test("CliHostTable.AKeyedProcessEndedForRoomStaysCountedUntilItsExitIsRead", () =>
  withTable(ECHO, {}, async (rig) => {
    const first = rig.send("A", routeOf("route_a", "small"));
    const old = await rig.process(0);
    await old.awaitLines(1);
    const firstId = old.callOf("A");
    assert.notEqual(firstId, "");
    old.child.ignoreKill = true;

    const second = rig.send("B", routeOf("route_b", "large"));
    await rig.settle();
    assert.equal(rig.spawns(), 1, "the plugin's second process started while the first rode");
    old.answer(firstId, "echo:A");
    await first;
    await rig.killed(0);
    await rig.settle();
    assert.equal(rig.spawns(), 1, "a process of the plugin started beside the one ended for room, whose exit was not read");

    old.exit(0);
    const fresh = await rig.process(1);
    await rig.serve(fresh, second, "B", 1);
    assert.equal(rig.peak(), 1);
  }));

// The process is keyed by the model only where the plugin cannot switch models: on a plugin whose one process serves many
// sessions two models share it; on a plugin with no process block, two models at once are two processes.
test("CliHostTable.TheProcessKeyHoldsTheModelOnlyWhereThePluginCannotSwitch_TwoModelsOfAPluginThatSwitchesShareAProcess", () =>
  withTable(SHARED, {}, async (rig) => {
    const small = rig.send("small ask", routeOf("route_small", "small"));
    const proc = await rig.process(0);
    await rig.serve(proc, small, "small ask", 1);
    const large = rig.send("large ask", routeOf("route_large", "large"));
    await rig.serve(proc, large, "large ask", 2);
    assert.equal(rig.spawns(), 1, "two models of a plugin that switches got two processes");
  }));

test("CliHostTable.TheProcessKeyHoldsTheModelOnlyWhereThePluginCannotSwitch_TwoModelsOfAPluginThatCannotAreTwoProcesses", () =>
  withTable(MODEL, {}, async (rig) => {
    rig.send("small ask", routeOf("route_small", "small"));
    rig.send("large ask", routeOf("route_large", "large"));
    const procs = [await rig.process(0), await rig.process(1)];
    await procs[0].awaitLines(1);
    await procs[1].awaitLines(1);
    // The two processes start in either order; each carries the model of the call it was started for.
    const carried = procs.map((proc) => rig.modelOf(proc, "small ask") + rig.modelOf(proc, "large ask"));
    assert.deepEqual([...carried].sort(), ["large", "small"], "each process did not carry the model of its call");
    assert.equal(rig.peak(), 2);
  }));

// A plugin whose CLI cannot switch models runs one process for each model in use: two models are two processes at once, and a
// third call on the first model waits for the first model's process, never running beside it.
test("CliHostTable.OneModelPerProcessKeysByModel", () =>
  withTable(MODEL, {}, async (rig) => {
    const small = rig.send("small ask", routeOf("route_small", "small"));
    const smallServer = await rig.process(0);
    await smallServer.awaitLines(1);
    const large = rig.send("large ask", routeOf("route_large", "large"));
    const largeServer = await rig.process(1);
    await largeServer.awaitLines(1);
    assert.equal(rig.modelOf(smallServer, "small ask"), "small");
    assert.equal(rig.modelOf(largeServer, "large ask"), "large");
    assert.equal(rig.peak(), 2);

    // The call sets its clock in the same step as it asks the table for a place: that timer proves it is waiting.
    const timers = rig.engine.timers.length;
    const third = rig.send("third ask", routeOf("route_small_again", "small"));
    await rig.waiting(timers);
    await rig.settle();
    assert.equal(rig.spawns(), 2, "a third call on the first model ran beside the first model's process");
    smallServer.answer(smallServer.callOf("small ask"), "echo:small ask");
    await small;
    const thirdServer = await rig.process(2);
    await rig.serve(thirdServer, third, "third ask", 1);
    assert.equal(rig.modelOf(thirdServer, "third ask"), "small");
    assert.equal(rig.peak(), 2);
    largeServer.answer(largeServer.callOf("large ask"), "echo:large ask");
    await large;
  }));

// A call that waits for an unread exit ends at its clock with an error, and the table is not wedged by it: once the exit is read a
// later call of the plugin starts a process and runs, however the idle sweep is paced.
test("CliHostTable.ARefusalForAnUnreadExitLeavesASweepScheduled", () =>
  withTable(SHARED, { settings: { idle_stop_s: 0, call_timeout_s: 30 } }, async (rig) => {
    const first = rig.send("KEY-A", routeOf("route_a"));
    const old = await rig.process(0);
    await rig.serve(old, first, "KEY-A", 1);

    old.child.ignoreKill = true;
    const timers = rig.engine.timers.length;
    const second = rig.send("KEY-B", routeOf("route_b", "large", ADDRESS_ONE));
    await rig.waiting(timers);
    await rig.killed(0);
    rig.engine.advance(31000);
    const refused = await second;
    assert.equal(refused.body.finish_reason, "error");
    assert.ok(errorOf(refused), "the call that waited for an unread exit ended without saying why");

    old.exit(0);
    const third = rig.send("KEY-C", routeOf("route_c", "large", ADDRESS_ONE));
    const fresh = await rig.process(1);
    await rig.serve(fresh, third, "KEY-C", 1);
  }));

// The processes of a plugin that runs one for each model do not count against max_sessions: a third model's call is served by a
// process of its own beside the two that run, and none of them is ended to make room.
test("CliHostTable.AOneModelPluginsProcessesDoNotCountAgainstMaxSessions", () =>
  withTable(MODEL, { settings: { max_sessions: 2 } }, async (rig) => {
    rig.send("one", routeOf("route_small", "small"));
    rig.send("two", routeOf("route_large", "large"));
    rig.send("three", routeOf("route_medium", "medium"));
    await rig.process(2);
    await rig.settle();
    assert.equal(rig.peak(), 3, "a process of the plugin was ended to make room for a third");
    for (let index = 0; index < 3; index += 1) assert.equal(rig.started[index].killed, false, `process ${index} was ended to make room`);
  }));

// A process that exits under two calls ends both with "server gone", and the next call of the plugin starts a new process and
// opens afresh on it, not beside the dead one.
test("CliHostTable.ProcessDeathEndsEveryAgentAndTells", () =>
  withTable(SHARED, {}, async (rig) => {
    const a = rig.send("A", routeOf("route_chat"));
    const b = rig.send("B", routeOf("route_reviewer"));
    const dying = await rig.process(0);
    await dying.awaitLines(2);
    dying.printStderr("license expired");
    dying.exit(3);
    for (const one of [a, b]) {
      const reply = await one;
      assert.ok(errorOf(reply).startsWith("server gone"), errorOf(reply));
    }
    const again = rig.send("HISTORY-AND-NEXT", routeOf("route_chat"));
    const fresh = await rig.process(1);
    await rig.serve(fresh, again, "HISTORY-AND-NEXT", 1);
    assert.equal(rig.peak(), 1, "the new process started before the dead one's exit was read");
  }));

// ---- the pool ----------------------------------------------------------------------------------------------------------------------

// Two specs that differ in a fixed field (the address, the key) get two processes, one after the other; the same spec again gets its
// process back and opens a session of its own on it, and the fields a session sets for itself never start a process.
test("CliHostPool.KeyedByEverything", () =>
  withTable(SHARED, {}, async (rig) => {
    const base = rig.send("hi", routeOf("route_base", "small", ADDRESS_ONE));
    const first = await rig.process(0);
    await rig.serve(first, base, "hi", 1);

    const again = rig.send("hi again", routeOf("route_base_again", "large", ADDRESS_ONE));
    await rig.serve(first, again, "hi again", 2);
    assert.equal(rig.spawns(), 1, "the same spec started a second process");
    assert.equal(first.lines().length, 2, "two calls on the base process, an open each");

    const moved = rig.send("moved", routeOf("route_moved", "small", ADDRESS_TWO));
    const second = await rig.process(1);
    await rig.serve(second, moved, "moved", 1);

    const keyed = rig.send("keyed", keyedRoute("route_keyed", "key-one", ADDRESS_TWO));
    const third = await rig.process(2);
    await rig.serve(third, keyed, "keyed", 1);
    assert.equal(rig.spawns(), 3, "one process for each different spec");
    assert.equal(rig.peak(), 1);
  }));

// The process is started with the plugin's own program, in a folder of its own, with the environment the plugin's facts unset.
test("CliHostPool.TheServerIsSpawnedFromTheSpec", () =>
  withTable(SHARED, {}, async (rig) => {
    const call = rig.send("hi", routeOf("route_a"));
    const proc = await rig.process(0);
    await rig.serve(proc, call, "hi", 1);
    assert.equal(rig.spawns(), 1);
    const child = rig.started[0];
    assert.equal(child.program, "/ram/bin/shared_cli");
    const log = await rig.engine.folderLog();
    assert.ok(log.made.some((path) => String(path).includes(`/sessions/${SHARED}/`)), `no folder of its own was made for the process: ${JSON.stringify(log.made)}`);
    assert.ok(child.envUnset.includes("ECHO_API_KEY"), "the variable the plugin's facts unset was left in the process's environment");
  }));

// A process nothing has used for idle_stop_s is stopped, its folder removed, and the next call starts the process again; before
// that time it is still up.
test("CliHostPool.IdleSweepStops", () =>
  withTable(SHARED, { settings: { idle_stop_s: 5 } }, async (rig) => {
    const first = rig.send("hi", routeOf("route_a"));
    const proc = await rig.process(0);
    await rig.serve(proc, first, "hi", 1);
    assert.ok(rig.engine.timers.some((timer) => timer.delay_ms === 5000), "no idle sweep was set");

    rig.engine.advance(4000);
    await rig.settle();
    assert.equal(rig.started[0].killed, false, "the process was stopped before it had been idle for idle_stop_s");
    assert.equal(rig.started[0].exited, false);

    rig.engine.advance(2000);
    await rig.killed(0);

    // Its state is gone: the next call starts the process again.
    const next = rig.send("hi again", routeOf("route_a"));
    const again = await rig.process(1);
    await rig.serve(again, next, "hi again", 1);
    const log = await rig.engine.folderLog();
    assert.ok(log.removed.includes(log.made[0]), `the stopped process's folder was left: ${JSON.stringify(log)}`);
  }));

// An idle_stop_s of 0 keeps a process until the plugin goes: no sweep is set, and time passing stops nothing.
test("CliHostPool.IdleStopOfZeroKeepsTheServer", () =>
  withTable(SHARED, { settings: { idle_stop_s: 0 } }, async (rig) => {
    const first = rig.send("hi", routeOf("route_a"));
    const proc = await rig.process(0);
    await rig.serve(proc, first, "hi", 1);
    for (let step = 0; step < 10; step += 1) rig.engine.advance(3600000);
    await rig.settle();
    assert.equal(rig.started[0].killed, false);
    assert.equal(rig.started[0].exited, false);
    for (const timer of rig.engine.timers) assert.notEqual(timer.delay_ms, 300000, "an idle sweep was set where idle_stop_s is 0");
  }));

// A call in flight when the plugin is shut down ends, the process is killed and the process's folder removed, and no process is left.
test("CliHostPool.ShutdownEndsCallsAndLeavesNothing", () =>
  withTable(SHARED, {}, async (rig) => {
    const call = rig.send("A", routeOf("route_a"));
    const proc = await rig.process(0);
    await proc.awaitLines(1);
    rig.engine.unload();
    const reply = await endOf(call);
    assert.ok(reply.body.error || reply.body.finish_reason === "error", "a call in flight was left when the plugin was shut down");
    await rig.killed(0);
    const log = await rig.engine.folderLog();
    assert.ok(log.removed.length > 0, "the process's folder was left");
  }));

// The sweep that stops an idle process leaves no timer of its own set: after the process is gone and the next call's process is up,
// exactly one sweep timer was set for each time a process went idle, not one more.
test("CliHostPool.IdleSweepLeavesNoDispatcher", () =>
  withTable(SHARED, { settings: { idle_stop_s: 5 } }, async (rig) => {
    const first = rig.send("hi", routeOf("route_a"));
    const proc = await rig.process(0);
    await rig.serve(proc, first, "hi", 1);
    for (let second = 0; second < 6; second += 1) rig.engine.advance(1000);
    await rig.killed(0);
    const next = rig.send("again", routeOf("route_a"));
    const again = await rig.process(1);
    await rig.serve(again, next, "again", 1);
    assert.equal(rig.engine.timers.filter((timer) => timer.delay_ms === 5000).length, 2, "the sweep set a timer of its own beyond the one for each idle process");
  }));

// A shutdown while a call waits for the process it needs ends that call too and starts nothing for it: only the process that was
// already up exists, and it is ended.
test("CliHostPool.AShutdownWhileACallWaitsForAProcessStartsNothingForIt", () =>
  withTable(SHARED, {}, async (rig) => {
    const rider = rig.send("rider", routeOf("route_rider"));
    const proc = await rig.process(0);
    await proc.awaitLines(1);
    const waiting = rig.send("waiting", routeOf("route_waiting", "large", ADDRESS_ONE));
    await rig.settle();
    rig.engine.unload();
    for (const one of [rider, waiting]) {
      const reply = await endOf(one);
      assert.ok(reply.body.error || reply.body.finish_reason === "error", "a call was left waiting by the shutdown");
    }
    assert.equal(rig.spawns(), 1, "the waiting call started a process on a plugin that was shut down");
    await rig.killed(0);
  }));

/** The facts of a vendor whose server mode carries more than one call. */
const concurrent = (facts) => { facts.modes.server.concurrent = true; };

// max_sessions bounds the pool: a process opened past it stops the one unused longest. Three models called one after the other on a
// bound of two: each call answers, no more than two processes are up after any of them, and the third call's process replaces the
// first one's, which no call had used since.
test("CliHostPool.MaxSessionsBoundsThePool", () =>
  withTable(MULTI, { settings: { max_sessions: 2, idle_stop_s: 0 }, edit: concurrent }, async (rig) => {
    for (let index = 0; index < 3; index += 1) {
      const model = `m${index + 1}`;
      const call = rig.send(model, routeOf(`route_${model}`, model));
      const proc = await rig.process(index);
      await rig.serve(proc, call, model, 1);
      assert.ok(rig.peak() <= 2, `after ${model}`);
    }
    assert.equal(rig.spawns(), 3);
    await rig.killed(0);
    assert.equal(gone(rig.started[1]), false);
    assert.equal(gone(rig.started[2]), false);
  }));

// With a bound of two and three calls at once on three models, the third waits and its process starts only when one of the first
// two has ended, so no more than two live at any moment.
test("CliHostPool.MaxSessionsMakesAThirdCallAtOnceWaitForASessionToEnd", () =>
  withTable(MULTI, { settings: { max_sessions: 2 } }, async (rig) => {
    const one = rig.send("m1", routeOf("route_m1", "m1"));
    const first = await rig.process(0);
    const two = rig.send("m2", routeOf("route_m2", "m2"));
    const second = await rig.process(1);
    await first.awaitLines(1);
    await second.awaitLines(1);
    const timers = rig.engine.timers.length;
    const three = rig.send("m3", routeOf("route_m3", "m3"));
    await rig.waiting(timers);
    await rig.settle();
    assert.equal(rig.spawns(), 2, "a process was started past max_sessions");

    first.answer(first.callOf("m1"), "echo:m1");
    await one;
    const thirdServer = await rig.process(2);
    await rig.serve(thirdServer, three, "m3", 1);
    assert.ok(rig.peak() <= 2, "more than max_sessions processes lived at once");
    second.answer(second.callOf("m2"), "echo:m2");
    await two;
  }));

// A session in use is never the one stopped to make room: the third call waits for the session that ended, and the process of the
// session still running is left alone.
test("CliHostPool.MaxSessionsStopsTheOneUnusedLongest", () =>
  withTable(MULTI, { settings: { max_sessions: 2 } }, async (rig) => {
    const one = rig.send("m1", routeOf("route_m1", "m1"));
    const first = await rig.process(0);
    const two = rig.send("m2", routeOf("route_m2", "m2"));
    const second = await rig.process(1);
    await first.awaitLines(1);
    await second.awaitLines(1);
    const three = rig.send("m3", routeOf("route_m3", "m3"));

    second.answer(second.callOf("m2"), "echo:m2");
    await two;
    const thirdServer = await rig.process(2);
    await rig.serve(thirdServer, three, "m3", 1);
    assert.equal(gone(first.child), false, "m1 was still in use and must stay");
    assert.ok(gone(second.child), "m2 had ended and was the one to go");
    first.answer(first.callOf("m1"), "echo:m1");
    await one;
  }));

// Everything the route carries that changes what a session is tells two processes apart: three calls at once on three different
// models, or with and without a key, get three processes.
test("CliHostPool.TheKeyHoldsTheWholeRequest", () =>
  withTable(MULTI, { settings: { max_sessions: 8 } }, async (rig) => {
    // A route's key travels only with an address, so the keyed route and the route it is told apart from share one.
    rig.send("a", routeOf("route_small", "small", ADDRESS_ONE));
    await rig.process(0);
    rig.send("b", routeOf("route_large", "large"));
    await rig.process(1);
    rig.send("c", { ...keyedRoute("route_keyed", "key-one", ADDRESS_ONE), model: "small" });
    await rig.process(2);
    assert.equal(rig.spawns(), 3, "one process for each different request");
    assert.equal(rig.peak(), 3);
  }));

// The program, the kept environment names and how the prompt is passed are the plugin's facts and the same for every session of it,
// so they never tell two processes apart; what does is the route's key.
test("CliHostPool.TheKeyHoldsTheProgramTheKeptNamesAndThePromptChannel", () =>
  withTable(MULTI, { settings: { max_sessions: 8 } }, async (rig) => {
    rig.send("a", routeOf("route_plain", "small", ADDRESS_ONE));
    await rig.process(0);
    rig.send("b", { ...keyedRoute("route_keyed", "key-one", ADDRESS_ONE), model: "small" });
    await rig.process(1);
    assert.equal(rig.started[0].program, rig.started[1].program);
    assert.equal(rig.started[0].env[KEY_ENV], undefined);
    assert.equal(rig.started[1].env[KEY_ENV], "key-one");
  }));

// ---- a call that gives up, a quota, a key edited ----------------------------------------------------------------------------------------

// A call that stopped waiting for a process has no process started for it later: when the rider is done the plugin's process stays
// up for the next call that can ride it, and is not renewed for the call that is gone.
test("CliHostTable.ACallThatGaveUpItsWaitForAProcessGetsNone", () =>
  withTable(SHARED, {}, async (rig) => {
    const rider = rig.send("rider", routeOf("route_rider"));
    const proc = await rig.process(0);
    await proc.awaitLines(1);
    const riderId = proc.callOf("rider");

    const timers = rig.engine.timers.length;
    const waiting = rig.send("waiting", routeOf("route_waiting", "large", ADDRESS_ONE));
    await rig.waiting(timers);
    await rig.settle();
    rig.engine.stop_turn(await waiting.asked).catch(() => {});
    await rig.settle();

    proc.answer(riderId, "echo:rider");
    await rider;
    const later = rig.send("later", routeOf("route_later"));
    await rig.serve(proc, later, "later", 2);
    assert.equal(rig.spawns(), 1, "the process was renewed for a call that had given up");
    assert.equal(proc.killed(), false, "the process was ended for a call that had given up");
  }));

// When the plugin's place is held by a process, the idle process ended to free it is the one that holds the place the start needs:
// on a plugin that runs one process for each model, a start refused for one model ends that model's idle process and leaves the idle
// process of another model alone.
test("CliHostTable.AQuotaRefusalEndsOnlyTheIdleProcessOfTheModelRefused", () =>
  withTable(MODEL, { edit: concurrent }, async (rig) => {
    const small = rig.send("small ask", routeOf("route_small", "small"));
    const smallServer = await rig.process(0);
    await rig.serve(smallServer, small, "small ask", 1);
    const large = rig.send("large ask", routeOf("route_large", "large"));
    const largeServer = await rig.process(1);
    await rig.serve(largeServer, large, "large ask", 1);

    // The same model at another address cannot ride the idle small process; the place the small model holds is refused.
    const remote = rig.send("far ask", routeOf("route_far", "small", ADDRESS_ONE));
    await rig.killed(0);
    const remoteServer = await rig.process(2);
    await rig.serve(remoteServer, remote, "far ask", 1);
    assert.equal(gone(largeServer.child), false, "the idle process of another model was ended");
  }));

// A key edited on a route is a different identity: the shared process that was started with the old key is not reused for the new
// one, and the new process is started with the new key.
test("CliHostTable.AnEditedKeyRenewsTheProcessThatWasStartedWithTheOldOne", () =>
  withTable(SHARED, {}, async (rig) => {
    const one = rig.send("first", keyedRoute("route_keyed", "key-one"));
    const first = await rig.process(0);
    await rig.serve(first, one, "first", 1);

    const two = rig.send("second", keyedRoute("route_keyed", "key-two"));
    const second = await rig.process(1);
    await rig.serve(second, two, "second", 1);
    assert.equal(rig.started[0].env[KEY_ENV], "key-one");
    assert.equal(rig.started[1].env[KEY_ENV], "key-two");
    assert.equal(rig.peak(), 1);
  }));

// A process that exited under a call is no process to be told to end: the call that lost it gives its place back without asking the
// host to kill a process the host has already reported gone.
test("CliHostTable.ACallThatLostItsProcessAsksNoKillOfIt", () =>
  withTable(ECHO, {}, async (rig) => {
    rig.engine.logStart("debug");
    const call = rig.send("A", routeOf("route_a", "small"));
    const proc = await rig.process(0);
    await proc.awaitLines(1);
    proc.exit(3);
    assert.ok(errorOf(await call));
    await rig.settle();
    assert.equal(rig.started[0].killed, false, "a kill was asked of a process the host had already reported gone");
    assert.equal((await rig.engine.logTake()).filter((line) => line.includes("could not be ended")).length, 0);
  }));

// The plugin's one process has exited and the host has marked it ended, but the plugin has not yet heard the exit: a plain call
// seated on it has its open refused as not live. The host's answer is the process's end for the table at once: the call is opened
// on a new process without waiting for the exit to be told, and the process the host called not live is never chosen again, so the
// next call rides the new one. The exit is held back by the child's stderr left open, so the call lands in that window every run.
test("CliHostTable.ACallWhoseOpenTheHostCallsNotLiveIsOpenedOnANewProcess", () =>
  withTable(SHARED, {}, async (rig) => {
    const ended = `plugin.${SHARED}.process_ended`;
    const one = rig.send("first", routeOf("route_first"));
    const first = await rig.process(0);
    await rig.serve(first, one, "first", 1);

    const freed = rig.engine.freed.length;
    first.exit(0, { holdStderr: true });
    await rig.engine.changed(() => rig.engine.freed.length > freed, "the service never came to wait for the ended process's stderr");
    assert.equal(rig.engine.bus.filter((line) => line.bus === ended).length, 0, "the exit was told although it was held back");

    const two = rig.send("second", routeOf("route_second"));
    const second = await rig.process(1);
    assert.equal(rig.engine.bus.filter((line) => line.bus === ended).length, 0, "the new process waited for the old process's exit to be told");
    await rig.serve(second, two, "second", 1);

    const three = rig.send("third", routeOf("route_third"));
    await rig.serve(second, three, "third", 2);
    assert.equal(rig.spawns(), 2, "the process the host called not live was chosen again");

    first.child.stderrEnd();
    await rig.engine.awaitBus(ended);
  }));

// ---- a stop, a hung process of another plugin, a facts file changed --------------------------------------------------------------

// A plugin stopped while a call's process is being started does not leave the child that start makes: the stop waits for the start
// and then ends what it made, and the call is not answered as if it had run. The case holds the start (the spawn is not answered),
// stops the plugin, sends a call meanwhile and lets the start go.
test("CliHostPool.AStopDuringAStartEndsWhatTheStartMade", () =>
  withTable(SHARED, {}, async (rig) => {
    const hold = rig.engine.holdNextSpawn();
    const call = rig.send("hi", routeOf("route_a"));
    await hold.arrived;
    rig.engine.unload();
    // A call sent now is refused by the plugin that is shutting down.
    const probe = rig.send("probe", routeOf("route_probe"));
    hold.release();
    const probed = await endOf(probe);
    assert.ok(probed.body.error || probed.body.finish_reason === "error", "a call was taken by a plugin that is shutting down");
    const reply = await endOf(call);
    assert.ok(reply.body.error || reply.body.finish_reason === "error", "a call finished on a plugin that was stopped under it");
    await rig.engine.changed(() => rig.started.length > 0 && rig.started.every((child) => gone(child)), "the child the start made was left running");
  }));

// A process of one plugin whose exit is never read does not refuse a call of another plugin (the other plugin runs in an engine of
// its own, as every plugin of a run does).
test("CliHostTable.AHungProcessOfOnePluginNeverRefusesACallOfAnother", () =>
  withTable(ECHO, {}, async (echo) => {
    const first = echo.send("KEY-A", routeOf("route_echo", "small"));
    const proc = await echo.process(0);
    proc.child.ignoreKill = true;
    await echo.serve(proc, first, "KEY-A", 1);
    await echo.killed(0);
    await withTable(SHARED, { ownProcess: true }, async (shared) => {
      const other = shared.send("OTHER-PLUGIN", routeOf("route_shared"));
      const server = await shared.process(0);
      await shared.serve(server, other, "OTHER-PLUGIN", 1);
    });
    assert.equal(echo.spawns(), 1);
  }));

// A facts file changed since the plugin was judged (edited after it loaded) fails the call at once with the host's reason in its
// words: nothing is started and no guard is waited out; the run log says it once, naming the plugin, the file and the token.
test("CliHostTable.AFactsFileChangedSinceTheLoadFailsTheCallAtOnceNamingWhy", () =>
  withTable(SHARED, {}, async (rig) => {
    rig.engine.logStart();
    rig.engine.editFile("cli.json", "{\"edited\": true}");
    const reply = await endOf(rig.send("one", routeOf("route_small", "small")));
    assert.ok(errorOf(reply).includes("changed_since_load"), errorOf(reply));
    assert.ok(errorOf(reply).includes("cli.json"), errorOf(reply));
    assert.equal(rig.spawns(), 0, "a process was started for a plugin that could not read its facts");
    const told = (await rig.engine.logTake()).filter((line) => line.includes("[WARN ") && line.includes("cli.json") && line.includes("changed_since_load") && line.includes(SHARED));
    assert.equal(told.length, 1, told.join(" | "));
  }));

// ---- the last good version of a program that loads a mod ------------------------------------------------------------------------
//
// hosted_echo_mod's program loads a mod of the plugin's and says so by the hook of its process's key; the facts here name a version
// command. The program is found at LINK, beside which the vendor's installer keeps one file for each version (share/<program>/versions).
// What is remembered is the kept state "mod_proof": {good, file, failed, failed_ms}.

const MOD = "hosted_echo_mod";
const LINK = "/ram/home/.local/bin/host_cli";
const OLD = "/ram/home/.local/share/host_cli/versions/2.0.0";
const NOT_LOADED = "did not load the part Beethoven needs";

const versions = (facts) => {
  facts.version_args = ["--version"];
  facts.status_args = [];
  facts.env.set_names.push("DISABLE_AUTOUPDATER");
};

/**
 * @p body gets the rig. options: at (where the program is found), pinned (the program is found at `at` whatever path is asked for,
 * as when the asked file is gone), version (what the installed program prints), kept (the state the plugin kept before the run).
 * A version command is answered by the rig; processes() are the others, in order.
 */
async function withVersions(options, body) {
  const at = options.at ?? LINK;
  const vendor = await loadVendor(MOD, { edit: versions, programs: { host_cli: at }, pinPrograms: options.pinned === true });
  const { engine } = vendor;
  engine.onExit("serve", (frame) => (frame.op === "open_key"
    ? { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [{ name: "echo" }] }
    : { ok: true, allow: true }));
  const started = [];
  const rig = {
    engine, vendor,
    version: options.version ?? "2.0.0",
    processes: () => started,
    post(text) {
      const call = engine.post(turn(vendor, text, { conversation: "chat", role: "chat", model: "small", route: "small_route", route_key: "small_route.ini" }));
      call.catch(() => {});
      return call;
    },
    ready: (index) => engine.hook(`run-key-${index + 1}`, '{"mod":1}', "mod_ready"),
    settle: async () => { await engine.call("onCapability", { event: "process.line", process: "settle", stream: "out", line: "" }); },
    /** The mod of the newest process says nothing for the 20 s the facts give it. */
    async silence() {
      await rig.settle();
      engine.advance(20000);
      await rig.settle();
      await rig.settle();
    },
    kept: () => engine.stateRead(MOD, "mod_proof"),
    told: (news) => engine.bus.filter((line) => line.bus === `plugin.${MOD}.${news}`).length,
  };
  engine.onExit("spawn", (child) => {
    if (child.argv.includes("--version")) {
      child.line(`${rig.version} (Echo Host)`);
      child.exit(0);
    } else {
      started.push(child);
      child.onKilled(() => { if (!child.exited) child.exit(0); });
    }
    engine.poke();
  });
  if (options.kept !== undefined) engine.stateSeed(MOD, "mod_proof", options.kept);
  try {
    await body(rig);
  } finally {
    engine.stop();
  }
}

/** Waits for the process number @p index. */
const processAt = async (rig, index) => {
  await rig.engine.changed(() => rig.processes().length > index, `process ${index} never started`);
  return rig.processes()[index];
};

/** A call whose process proves itself: answers the process. */
async function proven(rig, index = 0, text = "TEXT-OF-X") {
  rig.post(text);
  const child = await processAt(rig, index);
  await rig.ready(index);
  await rig.settle();
  return child;
}

/** The newest 2.0.1 says nothing, with 2.0.0 remembered as good. */
const NEWER = { version: "2.0.1", kept: { good: "2.0.0", file: LINK } };

async function fallen(rig) {
  const call = rig.post("TEXT-OF-X");
  const newest = await processAt(rig, 0);
  await rig.silence();
  return { call, newest };
}

test("LastGood.AProofIsRememberedWithItsVersionAndFile", () =>
  withVersions({}, async (rig) => {
    await proven(rig);
    const kept = await rig.kept();
    assert.equal(kept?.good, "2.0.0", `no proof is remembered: ${JSON.stringify(kept)}`);
    assert.equal(kept.file, LINK, JSON.stringify(kept));
  }));

test("LastGood.ANewerVersionThatDoesNotLoadGivesWayToTheLastGoodByItsPath", () =>
  withVersions(NEWER, async (rig) => {
    const { newest } = await fallen(rig);
    assert.equal(rig.processes().length, 2, "no second process was started");
    const old = rig.processes()[1];
    assert.ok(newest.killed || newest.exited, "the newest was kept");
    assert.equal(old.program, OLD);
    assert.equal(old.env.DISABLE_AUTOUPDATER, "1", JSON.stringify(old.env));
    assert.equal(newest.env.DISABLE_AUTOUPDATER, undefined, "the updater was off for the newest too");
    await rig.ready(1);
    await old.awaitStdin(() => old.lines().length > 0);
    const kept = await rig.kept();
    assert.equal(kept.good, "2.0.0", JSON.stringify(kept));
    assert.equal(kept.failed, "2.0.1", JSON.stringify(kept));
    assert.equal(typeof kept.failed_ms, "number", JSON.stringify(kept));
    const log = await rig.engine.folderLog();
    const shared = [...log.writes, ...(log.removes ?? []), ...(log.removed ?? [])].map((one) => JSON.stringify(one)).filter((one) => one.includes("/.local/"));
    assert.deepEqual(shared, [], "a file the person's own program shares was touched");
  }));

test("LastGood.ItIsToldOnceInTenLanguages", () =>
  withVersions(NEWER, async (rig) => {
    await fallen(rig);
    assert.equal(rig.told("process_last_good"), 0, "the last good version was told as used before it loaded the mod");
    await rig.ready(1);
    await rig.settle();
    assert.equal(rig.told("process_last_good"), 1, "the person was not told that the last good version is used");
    assert.equal(rig.told("process_refused"), 0, "the plugin was told as refused");
    rig.processes()[1].exit(0);
    await rig.settle();
    await proven(rig, 2, "TEXT-OF-Y");
    assert.equal(rig.told("process_last_good"), 1, "it was told twice in one load");
    const words = ["de", "en", "es", "fr", "it", "ja", "ko", "pt", "ru", "zh"].map((language) =>
      JSON.parse(libraryFile(`localization/${language}/web.json`).replace(String.fromCharCode(0xfeff), "")).web.web_cli_host__process_last_good);
    for (const one of words) {
      for (const slot of ["{name}", "{newest}", "{good}", "{hours}"]) assert.ok(one?.includes(slot), `a language holds no ${slot}: ${one}`);
    }
    assert.equal(new Set(words).size, 10, "two languages hold the same words");
  }));

test("LastGood.UntilThenAStartGoesStraightToIt", () =>
  withVersions(NEWER, async (rig) => {
    await fallen(rig);
    assert.equal(rig.processes().length, 2, "no second process was started");
    await rig.ready(1);
    rig.processes()[1].exit(0);
    await rig.settle();
    const next = await proven(rig, 2, "TEXT-OF-Y");
    assert.equal(next.program, OLD, "the newest was tried again at once");
    assert.equal(next.env.DISABLE_AUTOUPDATER, "1", JSON.stringify(next.env));
  }));

test("LastGood.BothFailingRefusesOnce", () =>
  withVersions(NEWER, async (rig) => {
    const { call } = await fallen(rig);
    assert.equal(rig.processes().length, 2, "the last good version was not tried");
    await rig.silence();
    assert.ok(String((await call).body.error).includes(NOT_LOADED), "the call did not fail with the words of a program that loads no mod");
    assert.ok(String((await rig.post("TEXT-OF-Y")).body.error).includes(NOT_LOADED), "the next call was not refused at once");
    assert.equal(rig.processes().length, 2, "a third process was started");
    assert.equal(rig.told("process_refused"), 1);
  }));

/** The newest does not load and there is nothing to start by path: refused, and the failure remembered. */
async function refusedOutright(rig) {
  const { call } = await fallen(rig);
  assert.ok(String((await call).body.error).includes(NOT_LOADED));
  assert.equal(rig.processes().length, 1, "another program was started in place of the last good version");
  const kept = await rig.kept();
  assert.equal(kept?.failed, "2.0.1", `the failure is not remembered: ${JSON.stringify(kept)}`);
}

test("LastGood.AGoneFileRefuses", () => withVersions({ ...NEWER, pinned: true }, refusedOutright));

test("LastGood.AProgramFoundElsewhereRefuses", () => withVersions({ ...NEWER, at: "/ram/opt/homebrew/bin/host_cli" }, refusedOutright));

test("LastGood.AProgramInstalledAnotherWayRefuses", () =>
  withVersions({ ...NEWER, at: "/ram/home/.local/lib/node_modules/.bin/host_cli" }, refusedOutright));

test("LastGood.ANewInstalledVersionTriesTheNewestAgain", () =>
  withVersions({ version: "2.0.2", kept: { good: "2.0.0", file: LINK, failed: "2.0.1", failed_ms: Date.now() } }, async (rig) => {
    const child = await proven(rig);
    assert.equal(child.program, LINK, "a version that has not failed was passed over");
    const kept = await rig.kept();
    assert.equal(kept.good, "2.0.2", `the newest proved itself and is not remembered: ${JSON.stringify(kept)}`);
  }));

test("LastGood.TheHoursGoneByTryTheNewestAgain", () =>
  withVersions({ version: "2.0.1", kept: { good: "2.0.0", file: LINK, failed: "2.0.1", failed_ms: 0 } }, async (rig) => {
    const child = await proven(rig);
    assert.equal(child.program, LINK, "the newest was not tried again");
    const kept = await rig.kept();
    assert.equal(kept.good, "2.0.1", `the newest proved itself and is not remembered: ${JSON.stringify(kept)}`);
  }));

// A version tried again is tried by a new process: the one at work is left to its work, whatever the hours say.
test("LastGood.AProcessAtWorkIsNotEndedToTryTheNewest", () =>
  withVersions(NEWER, async (rig) => {
    await fallen(rig);
    await rig.ready(1);
    const old = rig.processes()[1];
    await old.awaitStdin(() => old.lines().length > 0);
    rig.engine.stateSeed(MOD, "mod_proof", { good: "2.0.0", file: LINK, failed: "2.0.1", failed_ms: 0 });
    // A call of another conversation: it asks for a seat while the first is at work.
    const other = rig.engine.post(turn(rig.vendor, "TEXT-OF-Y", { conversation: "reviewer", role: "reviewer", model: "small", route: "small_route", route_key: "small_route.ini" }));
    other.catch(() => {});
    // One order is out at a time: the other call's is written once the first one's outcome is read.
    await old.line(JSON.stringify({ events: [{ name: "outcome", n: 1 }] }));
    await old.awaitStdin(() => old.lines().length > 1);
    assert.equal(rig.processes().length, 2, "a process was started beside the one at work");
    assert.ok(!old.killed && !old.exited, "the process at work was ended to try the newest");
  }));

// The program's init line says which version runs, whatever the last version command said before it updated itself.
test("LastGood.TheProgramsOwnWordOfItsVersionIsRemembered", () =>
  withVersions({}, async (rig) => {
    const child = await proven(rig);
    await child.line(JSON.stringify({ events: [{ name: "init", model: "small", served: [], own: [], version: "2.0.3" }] }));
    await rig.settle();
    assert.equal((await rig.kept())?.good, "2.0.3");
  }));

// A file named for its version is that version, and no command is asked (the command here would print another).
test("LastGood.AFileNamedForItsVersionNeedsNoVersionCommand", () =>
  withVersions({ at: OLD, version: "9.9.9" }, async (rig) => {
    await proven(rig);
    assert.equal((await rig.kept())?.good, "2.0.0");
  }));

// The program updated itself after its version was read: the failure is judged by what is installed now.
test("LastGood.AnUpdateSinceTheVersionWasReadIsSeenAtTheFailure", () =>
  withVersions({}, async (rig) => {
    const first = await proven(rig);
    first.exit(0);
    await rig.settle();
    rig.version = "2.0.1";
    rig.post("TEXT-OF-Y");
    await processAt(rig, 1);
    await rig.silence();
    const old = await processAt(rig, 2);
    assert.equal(old.program, OLD);
    const kept = await rig.kept();
    assert.equal(kept.failed, "2.0.1", JSON.stringify(kept));
    assert.equal(kept.good, "2.0.0", JSON.stringify(kept));
  }));

// The newest failing again after the hours is remembered again and told no second time.
test("LastGood.ASecondFailureInOneLoadIsNotToldAgain", () =>
  withVersions(NEWER, async (rig) => {
    await fallen(rig);
    await rig.ready(1);
    rig.processes()[1].exit(0);
    await rig.settle();
    rig.engine.stateSeed(MOD, "mod_proof", { good: "2.0.0", file: LINK, failed: "2.0.1", failed_ms: 0 });
    rig.post("TEXT-OF-Y");
    await processAt(rig, 2);
    await rig.silence();
    const again = await processAt(rig, 3);
    assert.equal(again.program, OLD);
    assert.equal(rig.told("process_last_good"), 1, "it was told twice in one load");
  }));

// The older version failing too says nothing against it: what is remembered as failed stays the newest.
test("LastGood.AFailureOfTheOlderOneLeavesTheNewestAsTheFailedOne", () =>
  withVersions(NEWER, async (rig) => {
    const { call } = await fallen(rig);
    await rig.silence();
    await call;
    assert.equal((await rig.kept())?.failed, "2.0.1");
  }));

/** The older version fails as `fail` makes it: the person reads the one refusal, and nothing of an older version before it. */
async function oneRefusalOnly(rig, fail) {
  const { call } = await fallen(rig);
  await processAt(rig, 1);
  await fail(rig.processes()[1]);
  assert.ok(String((await call).body.error).includes(NOT_LOADED), "the call did not fail with the words of a program that loads no mod");
  assert.equal(rig.told("process_last_good"), 0, "the person was told of an older version that never loaded the mod");
  assert.equal(rig.told("process_refused"), 1);
}

test("LastGood.AnOlderOneThatCannotRunIsNeverToldAsUsed", () =>
  withVersions(NEWER, (rig) => oneRefusalOnly(rig, async (old) => {
    // The file is gone: the start by its path ends at once, having said nothing.
    old.exit(1);
    await rig.settle();
  })));

test("LastGood.AnOlderOneThatDoesNotLoadIsNeverToldAsUsed", () => {
  let held;
  return withVersions(NEWER, (rig) => {
    held = rig;
    return oneRefusalOnly(rig, () => held.silence());
  });
});

// The news of a started process names the version that runs: the older one's own where it was started by its path.
test("LastGood.TheNewsOfAProcessStartedByItsPathNamesThatVersion", () =>
  withVersions(NEWER, async (rig) => {
    await fallen(rig);
    await processAt(rig, 1);
    await rig.ready(1);
    await rig.settle();
    const started = rig.engine.bus.filter((line) => line.bus === `plugin.${MOD}.process_started`);
    assert.equal(started.length, 2, JSON.stringify(started));
    assert.equal(started[0].payload.version, "2.0.1", "the newest was not named for itself");
    assert.equal(started[1].payload.version, "2.0.0", "the process of the older version was told as the newest");
  }));
