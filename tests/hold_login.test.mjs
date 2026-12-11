// The library's short commands and holds (lib/hold.js, lib/probe.js, lib/update.js): a status, usage or model-list command is
// answered from a live process or owed until the plugin is free, an arriving agent or a hold ends a command and it is owed again,
// an install or a login holds the plugin's CLI alone, the kept folder is filled under an install's hold, a process whose exit was
// never read keeps its label broken until a reap reads it, and a login waits out its cooldown.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads the library and a vendor fixture, reaches the library as the engine does (a call through the registrar, the routes
// ask, the account's install, login, refresh and update) and plays the made-up server, the short commands, the installer and the
// login console by hand. A short command is a child the engine spawns in the mode `run`; a process of a call is one it spawns in
// the mode `start`. News is read on the bus under the plugin's own topics. The clock moves only by `engine.advance`.
// This file holds the cases of: the login; the broken news; the program a start runs; an update.

import { test } from "node:test";
import assert from "node:assert/strict";
import { loadVendor, server, turn } from "./cli_server.mjs";

const ADDRESS_ONE = "http://127.0.0.1:1/";

const msg = (content) => ({ role: "user", content, text: content, segments: [] });

const kept = (facts) => { facts.kept_folder = true; };

const withUpdateCommands = (facts) => { facts.update_args = ["upgrade"]; facts.version_args = ["--version"]; facts.list_models_args = ["models"]; };

const keptUpdate = (facts) => {
  facts.kept_folder = true;
  facts.update_args = ["upgrade"];
  facts.version_args = ["--version"];
  facts.status_args = [];
  facts.list_models_args = [];
};

/** Several edits as one. */
const all = (...edits) => (facts) => { for (const edit of edits) edit(facts); };

/**
 * An engine with @p options.vendor (default hosted_echo_shared) loaded on facts edited by @p options.edit (@p options.ownProcess: a process of its own, for a rig made while another is in use); @p body gets the rig:
 * `post(text, extra)` a call (the post's promise, with `.asked`, `.deltas` and `.done`), `server(i)` the made-up server of the i-th
 * process of a call (waits for it), `run(i)` the i-th short command's child, `finishRun(printed, code)` ends the oldest short command
 * still running (and answers once its end was told to the plugin), `runs`/`servers`/`started` what was spawned, `installs` the
 * installer's runs, `consoles` the login console, `settle()` a barrier on the plugin's lane, `bus(name)` the news told under the
 * plugin's topic, `peak()` the most processes alive at once.
 */
async function withHold(options, body) {
  const { vendor: name = "hosted_echo_shared", edit, settings, librarySettings, programs, pinPrograms, ownProcess, exitWaitMs } = options;
  const vendor = await loadVendor(name, { edit, settings, librarySettings, programs, pinPrograms, ownProcess, exitWaitMs });
  const { engine } = vendor;
  const started = [];
  const runs = [];
  const servers = [];
  let peak = 0;
  engine.onExit("spawn", (child, frame) => {
    started.push(child);
    (frame.mode === "run" ? runs : servers).push(child);
    peak = Math.max(peak, started.filter((one) => !one.exited).length);
    // A child the library kills ends with its kill, unless the case says it outlives it (child.ignoreKill).
    child.onKilled(() => { if (!child.ignoreKill && !child.exited) child.exit(0); });
    engine.poke();
  });
  const installs = [];
  engine.onExit("install", (frame) => new Promise((resolve) => {
    installs.push({ plugin: frame.plugin, argv: frame.argv, purpose: frame.purpose, finish: (code) => resolve({ code }) });
    engine.poke();
  }));
  const consoles = { opened: [], windows: [], closed: 0, early: [] };
  engine.onExit("console", (frame) => {
    if (frame.op === "start") {
      consoles.opened.push({ program: frame.program, args: frame.args });
      engine.poke();
      return { ok: true };
    }
    // The window closed before the library began to wait for it: the wait ends at once.
    if (consoles.early.length > 0) return consoles.early.shift();
    return new Promise((resolve) => { consoles.windows.push(resolve); });
  });
  let finished = 0;
  const rig = {
    engine, vendor, runs, servers, started, installs, consoles,
    id: vendor.id,
    post(text, extra = {}) {
      const call = engine.post(turn(vendor, text, { messages: [msg(text)], heartbeat_note_ms: 5000, ...extra }));
      call.done = false;
      call.then(() => { call.done = true; engine.poke(); }, () => { call.done = true; engine.poke(); });
      return call;
    },
    /** The process of a call number @p index (waits for it); a made-up server. */
    async server(index) {
      await engine.changed(() => servers.length > index, `process ${index} of a call`);
      return server(servers[index]);
    },
    /** Waits until @p count short commands were started. */
    awaitRuns: (count) => engine.changed(() => runs.length >= count, `${count} short command(s)`),
    async finishRun(printed = "", code = 0) {
      await engine.changed(() => runs.some((one) => !one.exited), "a short command to end");
      const child = runs.find((one) => !one.exited);
      if (printed !== "") child.line(printed);
      const told = engine.told.length + 1;
      child.exit(code);
      await engine.awaitTold(told);
    },
    awaitInstalls: (count) => engine.changed(() => installs.length >= count, `${count} installer run(s)`),
    awaitOpened: (count) => engine.changed(() => consoles.opened.length >= count, `${count} console(s) opened`),
    /** The login window closes; @p how is what the host's wait is answered with (`{ended, code}`), none for a console nobody watches. */
    closeWindow(how = {}) {
      consoles.closed += 1;
      const waiting = consoles.windows.splice(0);
      if (waiting.length === 0) consoles.early.push(how);
      for (const one of waiting) one(how);
    },
    /** How many short commands were started with @p arg among their arguments. */
    runsWith: (arg) => runs.filter((one) => one.argv.includes(arg)).length,
    settle: () => engine.ask("account", "status", {}),
    topic: (news) => `plugin.${vendor.id}.${news}`,
    bus: (news) => engine.bus.filter((line) => line.bus === `plugin.${vendor.id}.${news}`).map((line) => line.payload),
    peak: () => peak,
    /** The id the installer stores @p program with @p args under, approved as the user's standing choice. */
    async approved(program, args) {
      const answer = await engine.approve(program, args);
      assert.equal(answer.ok, true, `the command was not approved: ${JSON.stringify(answer)}`);
      return answer.install_id;
    },
    /** An install of the plugin's own program, approved: the account ask (its promise has `.asked` and `.deltas`). */
    async install(args = ["install"]) {
      return pending(engine.ask("account", "install", { install_id: await rig.approved(rig.program(), args) }));
    },
    async update() {
      const id = (await engine.ask("account", "update_argv", {})).body.install_id;
      assert.ok(id, "no update command was stored for the question");
      await rig.approved(rig.program(), ["upgrade"]);
      return pending(engine.ask("account", "update", { install_id: id }));
    },
    async login(extra = {}) {
      return pending(engine.ask("account", "login", { login_id: await engine.mintLogin(), program: "", ...extra }));
    },
    refresh: () => engine.ask("account", "refresh", { program: "" }),
    program: () => (vendor.id === "hosted_echo" || vendor.id === "hosted_echo_model" ? "echo_cli" : "shared_cli"),
    /** What the account asked for so far (the words an ask told it waits for). */
    words: (ask) => ask.deltas.map((delta) => delta.waiting).filter((word) => word !== undefined),
    /** The newest start request the vendor was given. */
    async request() {
      const writes = (await engine.folderLog()).writes.filter((path) => path.endsWith("/request.json"));
      return JSON.parse((await engine.folderRead(writes[writes.length - 1])).text);
    },
  };
  void finished;
  try {
    await body(rig);
  } finally {
    engine.stop();
  }
}

/** An account ask in flight, held in an object (an async function that returned the promise itself would wait for its end): `p` is
 *  the ask's promise, `asked` its id, `deltas` what it told on the way. */
const pending = (ask) => ({ p: ask, asked: ask.asked, deltas: ask.deltas });

/** Waits for the call @p text to be opened on @p process, answers it with "echo:<text>" and checks the call ended with that reply. */
async function serve(process, call, text) {
  await process.awaitLines(1);
  const id = process.callOf(text);
  assert.notEqual(id, "", `no open line carries '${text}'`);
  process.answer(id, `echo:${text}`);
  const answered = (await call).body;
  assert.equal(answered.content, `echo:${text}`, `'${text}' ended with '${answered.content}': ${answered.error}`);
}

/** Waits until @p call (a post's promise) has set its queued mark, which a call does once it reached the table's seat and waits. */
const reachedTheSeat = (rig, call) => rig.engine.changed(() => call.deltas.some((delta) => delta.queued === true), "the call at the table's seat");

/** Checks the library parked @p call, which reached the seat: a round trip later it has started nothing beyond @p spawns processes
 *  and has not ended. */
async function assertParked(rig, call, spawns, why) {
  await rig.settle();
  assert.equal(rig.started.length, spawns, `${why}: a process was started while the plugin was held`);
  assert.equal(call.done, false, `${why}: the call ended while the plugin was held`);
}

/** Ends @p child with an exit the system cannot read: the plugin's last process is one whose exit was never read. */
function endUnread(child) {
  child.unreadExit();
  child.exit(0);
}

// ---- a process whose exit was never read --------------------------------------------------------------------------------------

/** Ends the plugin's first process unread and waits until the plugin is told it is broken. */
async function breakTheFirstProcess(rig) {
  const first = rig.post("one");
  const process = await rig.server(0);
  await serve(process, first, "one");
  endUnread(process.child);
  await rig.engine.awaitBus(rig.topic("process_broken"));
  return process;
}

/** The exit of the first process can be read again: the reload reads it, runs its status command and answers the routes. */
async function reloadAfterTheExitCanBeRead(rig, process) {
  process.child.unreadExit(false);
  process.child.stderrEnd();
  const reload = rig.engine.routes(5000);
  reload.catch(() => {});
  await rig.awaitRuns(1);
  await rig.finishRun("", 0);
  await reload;
}

/** The run's wait for an exit, longer than the login hold (600 s) the cases below move the clock past while the console's window is held. */
const LOGIN_HOLD_CLOCK_MS = 700000;

// ---- the login ----------------------------------------------------------------------------------------------------------------

// ---- the broken news ----------------------------------------------------------------------------------------------------------

// A process whose exit is never read is told once, however many calls are refused for it, and the news names the plugin and the
// process, by its handle under the name of what it is, never as a pid. Once the exit can be read, a reload clears the mark and a
// call runs again.
test("CliHostHold.TheBrokenMarkIsToldOnceNamingThePluginAndItsProcess", () =>
  withHold({}, async (rig) => {
    const process = await breakTheFirstProcess(rig);
    assert.equal((await rig.post("two", { base_url: ADDRESS_ONE, route: "far_route" })).body.finish_reason, "error");
    assert.equal((await rig.post("three")).body.finish_reason, "error");
    await rig.settle();
    const told = rig.bus("process_broken");
    assert.equal(told.length, 1, "the user was not told once that the CLI is off");
    assert.equal(told[0].plugin, rig.id, JSON.stringify(told[0]));
    assert.ok(!("pid" in told[0]), `the news calls the process's handle a pid: ${JSON.stringify(told[0])}`);
    assert.ok(typeof told[0].process === "string" && told[0].process !== "", `the news did not name the process whose exit was never read: ${JSON.stringify(told[0])}`);
    assert.equal(rig.started.length, 1);

    await reloadAfterTheExitCanBeRead(rig, process);
    const before = rig.servers.length;
    const again = rig.post("four");
    await serve(await rig.server(before), again, "four");
  }));

// The sentence the user is shown for a process whose exit was never read names the model when the process was started for one: the
// news carries the model and the line is the packs' own `_model` variant of the sentence.
test("CliHostHold.TheBrokenNewsNamesTheModelWhenOneIsKnown", () =>
  withHold({}, async (rig) => {
    rig.engine.logStart();
    const first = rig.post("one", { model: "large" });
    const process = await rig.server(0);
    await serve(process, first, "one");
    endUnread(process.child);
    await rig.engine.awaitBus(rig.topic("process_broken"));
    await rig.settle();
    const told = rig.bus("process_broken");
    assert.equal(told.length, 1);
    assert.equal(told[0].model, "large", JSON.stringify(told[0]));
    const logs = await rig.engine.logTake();
    assert.ok(logs.some((line) => line.includes(`${rig.id} (large): its process`)), `the sentence shown does not name the model: ${logs.join("\n")}`);
  }));

// A process started for no model is told with the bare sentence: no parenthesis names the library's own label for none.
test("CliHostHold.TheBrokenNewsNamesNoModelWhenNoneIsKnown", () =>
  withHold({}, async (rig) => {
    rig.engine.logStart();
    const first = rig.post("one", { model: "" });
    const process = await rig.server(0);
    await serve(process, first, "one");
    endUnread(process.child);
    await rig.engine.awaitBus(rig.topic("process_broken"));
    await rig.settle();
    const logs = await rig.engine.logTake();
    assert.ok(logs.some((line) => line.includes(`${rig.id}: its process`)), `the bare sentence was not shown: ${logs.join("\n")}`);
    assert.ok(!logs.some((line) => line.includes(`${rig.id} (plugin): its process`)), "the library's label for no model was shown as a model");
  }));

// ---- the program a start runs -------------------------------------------------------------------------------------------------

const SET_PROGRAM = "/opt/echo/echo_cli";

// An agent's process of a vendor whose program setting names where its program is starts that program, the one the probe found: the
// setting is the hint every start resolves the program with.
test("CliHostHold.AStartRunsTheProgramTheVendorsSettingFinds", () =>
  withHold({ vendor: "hosted_echo", settings: { program: SET_PROGRAM }, pinPrograms: false }, async (rig) => {
    const call = rig.post("HELLO");
    const process = await rig.server(0);
    assert.equal(process.child.program, SET_PROGRAM, "the start did not run the program the vendor's setting finds");
    await serve(process, call, "HELLO");
  }));

// An agent's process keeps the names the facts keep out of the secret-name scrub (env.keep): a CLI that keeps its own login in an
// inherited variable with a secret-like name still has it.
test("CliHostHold.AStartKeepsTheNamesTheFactsKeep", () =>
  withHold({ vendor: "hosted_echo" }, async (rig) => {
    const call = rig.post("HELLO");
    const process = await rig.server(0);
    assert.ok(process.child.envKeep.includes("ECHO_TOKEN"), "the start dropped the names the facts keep from the scrub");
    await serve(process, call, "HELLO");
  }));

// ---- an update ----------------------------------------------------------------------------------------------------------------
