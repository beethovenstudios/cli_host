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

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn } from "./cli_server.mjs";

const ADDRESS_ONE = "http://127.0.0.1:1/";

/** What a usage command prints: one window, as hosted_echo's translator reads it. */
const WINDOWS_PRINTED = '{"windows":[{"label":"session","used":3,"cap":10,"used_fraction":0.3,"resets_at":1700000360}]}';

const msg = (content) => ({ role: "user", content, text: content, segments: [] });

// ---- the facts the cases edit -------------------------------------------------------------------------------------------------

const noStatus = (facts) => { facts.status_args = []; };
const noList = (facts) => { facts.list_models_args = []; };
const withList = (facts) => { facts.list_models_args = ["models"]; };
const withUsage = (facts) => { facts.usage_args = ["usage"]; facts.list_models_args = []; };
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
  const { vendor: name = "hosted_echo_shared", edit, settings, librarySettings, programs, pinPrograms, ownProcess } = options;
  const vendor = await loadVendor(name, { edit, settings, librarySettings, programs, pinPrograms, ownProcess });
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
    installs.push({ plugin: frame.plugin, argv: frame.argv, finish: (code) => resolve({ code }) });
    engine.poke();
  }));
  const consoles = { opened: [], windows: [], closed: 0, early: 0 };
  engine.onExit("console", (frame) => {
    if (frame.op === "start") {
      consoles.opened.push({ program: frame.program, args: frame.args });
      engine.poke();
      return { ok: true };
    }
    // The window closed before the library began to wait for it: the wait ends at once.
    if (consoles.early > 0) { consoles.early -= 1; return {}; }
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
    /** The login window closes. */
    closeWindow() {
      consoles.closed += 1;
      const waiting = consoles.windows.splice(0);
      if (waiting.length === 0) consoles.early += 1;
      for (const one of waiting) one({});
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

/** The process outlives its kill: the engine leaves its end to the case, as to a process that ignores the signal. */
function survive(child) {
  child.ignoreKill = true;
  child.surviveKill();
}

/** Ends @p child with an exit the system cannot read: the plugin's last process is one whose exit was never read. */
function endUnread(child) {
  child.unreadExit();
  child.exit(0);
}

// ---- an install holds the plugin ----------------------------------------------------------------------------------------------

// The user presses Install while a call rides the plugin's one process: the install waits, says so once on the bus and to the
// account's caller, and the process the call rides is not ended. When the call ends the process carries no one: it is ended, its exit
// read, and only then does the installer run. A call that would join while the install holds the plugin parks, starting nothing; once
// the installer ends it goes on and starts the plugin's next process.
test("CliHostHold.InstallWaitsForNoOneCarriedAndBlocksJoins", () =>
  withHold({}, async (rig) => {
    const riding = rig.post("RIDING");
    const process = await rig.server(0);
    await process.awaitLines(1);
    const ridingCall = process.callOf("RIDING");
    assert.notEqual(ridingCall, "", "the call never opened on the plugin's process");

    const install = await rig.install();
    await rig.engine.changed(() => rig.words(install).length >= 1, "the install's wait");
    assert.equal(rig.words(install)[0], "install");
    assert.deepEqual(rig.installs, [], "the installer ran while an agent rode the plugin's process");
    assert.equal(rig.bus("process_waiting").length, 1, "the install's wait was not told once");
    assert.equal(process.killed(), false, "the install's wait ended the process an agent rode");

    process.answer(ridingCall, "done");
    assert.equal((await riding).body.content, "done");
    await rig.awaitInstalls(1);
    assert.ok(process.killed() || process.child.exited, "the install began beside the process whose program it replaces");
    assert.equal(rig.bus("process_waiting").length, 1, "the install's wait was told more than once");
    assert.equal(rig.words(install).length, 1, "the install's wait was told to the caller more than once");

    const joining = rig.post("JOINING");
    await reachedTheSeat(rig, joining);
    await assertParked(rig, joining, 1, "an agent's call ran while the install held the plugin");

    rig.installs[0].finish(0);
    assert.equal((await install.p).body.code, "installed", (await install.p).body.detail);
    await serve(await rig.server(1), joining, "JOINING");
    assert.equal(rig.peak(), 1, "a process of the plugin started before the last one's exit was read");
  }));

// A named conversation whose turn has ended is still a rider of the plugin: the user's Install waits, told once, while the
// conversation is held, and begins when its run releases it.
test("CliHostHold.AConversationOfAPluginWithNoBlockHoldsTheInstallBack", () =>
  withHold({}, async (rig) => {
    const first = rig.post("RUN", { conversation: "run-1" });
    const process = await rig.server(0);
    await process.awaitLines(1);
    process.answer(process.callOf("RUN"), "echo:RUN");
    assert.equal((await first).body.finish_reason, "stop");

    const install = await rig.install();
    await rig.engine.changed(() => rig.words(install).length >= 1, "the install's wait");
    assert.deepEqual(rig.installs, [], "the install began while a conversation of the plugin was held");
    assert.equal(rig.bus("process_waiting").length, 1);

    // A release is a notice the plugin never answers.
    rig.engine.ask("llm_style", "release", { conversation: "run-1" }).catch(() => {});
    await rig.awaitInstalls(1);
    rig.installs[0].finish(0);
    assert.equal((await install.p).body.code, "installed", (await install.p).body.detail);
  }));

// Two refreshes of the model list ask while the user's Install holds the plugin: neither runs, each is told the list waits for the
// CLI, and the second folds into the first. Once the hold is let go one listing runs, not two, with the facts' model-list arguments.
test("CliHostHold.AnOwedCommandRunsTheNewestAsk", () =>
  withHold({ edit: withList }, async (rig) => {
    const install = await rig.install();
    await rig.awaitInstalls(1);
    assert.equal((await rig.refresh()).body.code, "list_waiting", "the first ask was not told its listing waits for the CLI");
    assert.equal((await rig.refresh()).body.code, "list_waiting", "the second ask was not told an earlier one is owed");
    assert.equal(rig.started.length, 0, "a listing ran while the install held the plugin");

    rig.installs[0].finish(0);
    await install.p;
    await rig.awaitRuns(1);
    assert.equal(rig.runsWith("models"), 1);
    await rig.finishRun("", 0);
    await rig.settle();
    assert.equal(rig.runsWith("models"), 1, "the two asks ran two listings");
  }));

// A usage command owed behind the user's Install runs once the hold is let go; an agent arriving while it runs ends it at once, and
// it is owed again: it runs when the agent's process ends, with no other ask.
test("CliHostHold.AnOwedCommandAnAgentEndedRunsAgainWhenTheProcessEnds", () =>
  withHold({ vendor: "hosted_echo", edit: all(noStatus, withUsage) }, async (rig) => {
    const install = await rig.install();
    await rig.awaitInstalls(1);
    await rig.engine.routes(5000);
    assert.equal(rig.runsWith("usage"), 0, "the usage command ran while the install held the plugin");

    rig.installs[0].finish(0);
    await install.p;
    await rig.awaitRuns(1);

    const agent = rig.post("AGENT");
    await serve(await rig.server(0), agent, "AGENT");
    assert.ok(rig.runs[0].killed, "the usage command was not ended when the agent arrived");
    await rig.awaitRuns(2);
    assert.equal(rig.runsWith("usage"), 2);
    await rig.finishRun(WINDOWS_PRINTED, 0);
  }));

// The same owed usage command: when it runs again after the agent's process ends, what it prints reaches the usage sink, under the
// plugin, from its command, though the ask that owed it returned long before.
test("CliHostHold.AnOwedCommandAnAgentEndedHandsItsOutputToTheAskThatOwedIt", () =>
  withHold({ vendor: "hosted_echo", edit: all(noStatus, withUsage) }, async (rig) => {
    const install = await rig.install();
    await rig.awaitInstalls(1);
    await rig.engine.routes(5000);
    rig.installs[0].finish(0);
    await install.p;
    await rig.awaitRuns(1);

    const agent = rig.post("AGENT");
    await serve(await rig.server(0), agent, "AGENT");
    await rig.awaitRuns(2);
    assert.deepEqual(rig.engine.usage, [], "the command an agent ended was read as answered");

    await rig.finishRun(WINDOWS_PRINTED, 0);
    await rig.engine.awaitUsage((usage) => usage.length >= 1);
    assert.equal(rig.engine.usage.length, 1, "the output of the owed command reached no one");
    const report = rig.engine.usage[0].limits;
    assert.equal(report.source, rig.id);
    assert.equal(report.from, "command");
    assert.equal(report.windows.length, 1);
    assert.equal(report.windows[0].label, "session");
  }));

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

// A reload (the registry's routes ask) while the plugin's last process's exit is still unread starts nothing beside it: the exit is
// tried again, and while it cannot be read the plugin stays broken and a call is refused. Once the exit can be read, the next routes
// ask lets the plugin start a process again.
test("CliHostHold.AReloadNeverStartsAProcessBesideOneWhoseExitIsStillUnread", () =>
  withHold({}, async (rig) => {
    const process = await breakTheFirstProcess(rig);
    await rig.engine.routes(5000);
    const during = (await rig.post("three")).body;
    assert.equal(during.finish_reason, "error", "a reload let a call run beside a process whose exit was never read");
    assert.equal(rig.started.length, 1, "a second process of the plugin was spawned after a reload");

    await reloadAfterTheExitCanBeRead(rig, process);
    const before = rig.servers.length;
    const later = rig.post("four");
    await serve(await rig.server(before), later, "four");
    assert.equal(rig.peak(), 1);
  }));

// A reload forgets the broken mark of the plugin it probes and of no other: with two plugins broken and both exits readable again,
// the routes ask of one leaves the other broken, so its call is refused and starts nothing, while the probed plugin runs a call
// again. The run mode loads one plugin in an engine: the two plugins are two engines, each with its own library.
test("CliHostHold.AReloadForgetsOnlyTheMarkOfThePluginItProbes", () =>
  withHold({}, async (shared) => {
    await withHold({ vendor: "hosted_echo", ownProcess: true }, async (echo) => {
      const sharedProcess = await breakTheFirstProcess(shared);
      const echoCall = echo.post("two", { model: "small" });
      const echoProcess = await echo.server(0);
      await echoProcess.awaitLines(1);
      endUnread(echoProcess.child);
      await echoCall.catch(() => {});
      await echo.engine.awaitBus(echo.topic("process_broken"));

      await reloadAfterTheExitCanBeRead(shared, sharedProcess);
      const before = echo.started.length;
      const again = (await echo.post("again", { model: "small" })).body;
      assert.equal(again.finish_reason, "error", "the reload of one plugin cleared another plugin's broken mark");
      await echo.settle();
      assert.equal(echo.started.length, before, "the reload of one plugin let a process start for another broken plugin");

      const four = shared.post("four");
      await serve(await shared.server(shared.servers.length), four, "four");
    });
  }));

// A process whose exit is never read marks its plugin broken: the user is told once, on the bus, however many calls are refused for
// it (one on another address included). Once the exit can be read, a reload clears the mark and a call runs again.
test("CliHostHold.TheBrokenMarkIsToldOnceAndClearedOnAReload", () =>
  withHold({}, async (rig) => {
    const process = await breakTheFirstProcess(rig);
    const two = (await rig.post("two", { base_url: ADDRESS_ONE, route: "far_route" })).body;
    assert.equal(two.finish_reason, "error");
    const three = (await rig.post("three")).body;
    assert.equal(three.finish_reason, "error");
    await rig.settle();
    assert.equal(rig.bus("process_broken").length, 1, "the user was not told once that the CLI is off");
    assert.equal(rig.started.length, 1);

    await reloadAfterTheExitCanBeRead(rig, process);
    const before = rig.servers.length;
    const again = rig.post("four");
    await serve(await rig.server(before), again, "four");
  }));

// The user's Install holds a plugin alone: every process of the plugin, one for each model, is ended with its exit read before the
// installer runs. While one exit is still unread the installer waits; once both are read it runs, and after it a call starts one
// process again.
test("CliHostHold.HoldAloneEndsEveryProcessOfAPlugin", () =>
  withHold({ vendor: "hosted_echo_model" }, async (rig) => {
    const small = rig.post("one", { model: "small", route: "small_route" });
    const large = rig.post("two", { model: "large", route: "large_route" });
    const first = await rig.server(0);
    const second = await rig.server(1);
    survive(first.child);
    survive(second.child);

    const install = await rig.install();
    await rig.engine.changed(() => rig.words(install).length >= 1, "the install's wait");
    for (const process of [first, second]) {
      await process.awaitLines(1);
      for (const text of ["one", "two"]) {
        const id = process.callOf(text);
        if (id !== "") process.answer(id, `echo:${text}`);
      }
    }
    await small;
    await large;
    await first.child.awaitStdin((child) => child.killed);
    await second.child.awaitStdin((child) => child.killed);
    await rig.settle();
    assert.deepEqual(rig.installs, [], "the installer ran before any exit was read");

    const read = rig.engine.freed.length + 1;
    first.exit(0);
    await rig.engine.changed(() => rig.engine.freed.length >= read, "the first exit read");
    await rig.settle();
    assert.deepEqual(rig.installs, [], "the installer ran while a process of the plugin was still unread");
    second.exit(0);
    await rig.awaitInstalls(1);
    rig.installs[0].finish(0);
    assert.equal((await install.p).body.code, "installed", (await install.p).body.detail);

    const before = rig.started.length;
    const nextIndex = rig.servers.length;
    const again = rig.post("three", { model: "small", route: "small_route" });
    await serve(await rig.server(nextIndex), again, "three");
    assert.equal(rig.started.length, before + 1);
  }));

// A plugin with a process for each model: while both run, a status is answered from them and a usage command is owed, so no short
// command starts; once no process of the plugin runs, the owed usage command runs, once.
test("CliHostHold.ACommandOfAPluginWithTwoProcesses", () =>
  withHold({ vendor: "hosted_echo_model", edit: withUsage }, async (rig) => {
    const small = rig.post("one", { model: "small", route: "small_route" });
    const large = rig.post("two", { model: "large", route: "large_route" });
    const first = await rig.server(0);
    const second = await rig.server(1);
    await first.awaitLines(1);
    await second.awaitLines(1);

    const routes = (await rig.engine.routes(5000)).body.routes;
    assert.ok(routes.length > 0);
    await rig.settle();
    assert.equal(rig.started.length, 2, "a short command was spawned beside the plugin's running processes");

    for (const process of [first, second]) {
      for (const text of ["one", "two"]) {
        const id = process.callOf(text);
        if (id !== "") process.answer(id, `echo:${text}`);
      }
    }
    await small;
    await large;
    await rig.awaitRuns(1);
    assert.equal(rig.runsWith("usage"), 1);
    await rig.finishRun(WINDOWS_PRINTED, 0);
  }));

// ---- the kept folder ----------------------------------------------------------------------------------------------------------

// The kept folder is named, as one path, in the install step the user's Install runs (in the kept folder, under the install's hold)
// and in every start of the plugin's process. A plugin with no install step has nothing run for it.
test("CliHostHold.TheKeptFolderIsNamedInTheInstallStepAndEveryStartNoInstallStep", () =>
  withHold({}, async (rig) => {
    const install = await rig.install();
    await rig.awaitInstalls(1);
    rig.installs[0].finish(0);
    assert.equal((await install.p).body.code, "installed", (await install.p).body.detail);
    await rig.settle();
    assert.equal(rig.started.length, 0, "a plugin with no install step had something run for it");
  }));

test("CliHostHold.TheKeptFolderIsNamedInTheInstallStepAndEveryStartAnInstallStep", () =>
  withHold({ vendor: "hosted_echo", edit: kept }, async (rig) => {
    const install = await rig.install();
    await rig.awaitInstalls(1);
    rig.installs[0].finish(0);
    await rig.awaitRuns(1);
    const step = rig.runs[0];
    assert.ok(step.argv.includes(step.folder), "the install step was not given the plugin's kept folder");
    assert.equal(step.folder, step.argv[step.argv.length - 1], "the install step did not run in the plugin's kept folder");
    assert.equal(install.done ?? false, false);
    await rig.finishRun("", 0);
    assert.equal((await install.p).body.code, "installed", (await install.p).body.detail);

    const call = rig.post("AFTER-INSTALL");
    const process = await rig.server(0);
    await process.awaitLines(1);
    const request = await rig.request();
    await serve(process, call, "AFTER-INSTALL");
    assert.equal(request.kept_dir, step.folder, "the install step and the start named two folders");
  }));

// The kept folder is filled only under the user's Install: a login's hold runs no install step, though the plugin has one. The login
// holds the plugin while its window is open: a call parks, and goes on once the window closes.
test("CliHostHold.TheKeptFolderIsNotFilledUnderAHoldThatIsNotAnInstall", () =>
  withHold({ vendor: "hosted_echo", edit: kept }, async (rig) => {
    const login = await rig.login();
    await rig.awaitOpened(1);

    const during = rig.post("DURING");
    await reachedTheSeat(rig, during);
    await assertParked(rig, during, 0, "a call ran while the login held the plugin");
    let ended = false;
    login.p.then(() => { ended = true; });
    assert.equal(ended, false, "the login ended while its window was open");

    rig.closeWindow();
    assert.equal((await login.p).body.code, "login_opened", (await login.p).body.detail);
    const process = await rig.server(0);
    await serve(process, during, "DURING");
    assert.equal(rig.runs.length, 0, "the plugin's install step ran under a login's hold");
    assert.equal(rig.started.length, 1);
  }));

/** One variant of EveryStartSaysWhetherTheKeptFolderWasFilled: whether an install runs, its step's exit, the answer. */
async function startSaysFilled({ install: installs, exit, filled }) {
  await withHold({ vendor: "hosted_echo", edit: kept }, async (rig) => {
    if (installs) {
      const install = await rig.install();
      await rig.awaitInstalls(1);
      rig.installs[0].finish(0);
      await rig.awaitRuns(1);
      await rig.finishRun("", exit);
      await install.p;
    }
    const call = rig.post("AFTER-INSTALL");
    const process = await rig.server(0);
    await process.awaitLines(1);
    const request = await rig.request();
    await serve(process, call, "AFTER-INSTALL");
    assert.ok("kept_ready" in request, `the start did not say whether the kept folder was filled: ${JSON.stringify(request)}`);
    assert.equal(request.kept_ready, filled);
  });
}

// Every start of the plugin's process says whether its kept folder was filled: true only after an install step that ran to a clean
// end, false with no install and after an install step that failed.
test("CliHostHold.EveryStartSaysWhetherTheKeptFolderWasFilledNoInstall", () => startSaysFilled({ install: false, exit: 0, filled: false }));
test("CliHostHold.EveryStartSaysWhetherTheKeptFolderWasFilledACleanInstallStep", () => startSaysFilled({ install: true, exit: 0, filled: true }));
test("CliHostHold.EveryStartSaysWhetherTheKeptFolderWasFilledAFailedInstallStep", () => startSaysFilled({ install: true, exit: 3, filled: false }));

/** One variant of AFailedReinstallLeavesTheKeptFolderUnfilled: the second install step's exit, and the answer. */
async function reinstallLeaves(secondCode, filled) {
  await withHold({ vendor: "hosted_echo", edit: kept }, async (rig) => {
    let count = 0;
    for (const code of [0, secondCode]) {
      const install = await rig.install();
      count += 1;
      await rig.awaitInstalls(count);
      rig.installs[count - 1].finish(0);
      await rig.awaitRuns(count);
      await rig.finishRun("", code);
      await install.p;
    }
    const call = rig.post("AFTER-INSTALL");
    const process = await rig.server(0);
    await process.awaitLines(1);
    const request = await rig.request();
    await serve(process, call, "AFTER-INSTALL");
    assert.equal(request.kept_ready, filled, "the start was told a wrong answer about the kept folder after the reinstall");
  });
}

// An install step run again over a folder an earlier one filled leaves it filled only when it ends clean: after a reinstall that
// failed, the next start is told the kept folder is not filled.
test("CliHostHold.AFailedReinstallLeavesTheKeptFolderUnfilledACleanReinstall", () => reinstallLeaves(0, true));
test("CliHostHold.AFailedReinstallLeavesTheKeptFolderUnfilledAFailedReinstall", () => reinstallLeaves(3, false));

// ---- a process counted until its exit is read ---------------------------------------------------------------------------------

// A process the library ended for want of use (the idle sweep) is counted until its exit is read: a status asked in that window is
// answered from the process, and no command of the CLI starts beside it. Once the exit is read, the next status runs its command.
test("CliHostHold.AProcessKilledForATimeoutStaysCountedUntilItsExitIsRead", () =>
  withHold({ librarySettings: { cli_host: { idle_stop_s: 10 } } }, async (rig) => {
    const first = rig.post("A");
    const process = await rig.server(0);
    await serve(process, first, "A");
    await rig.engine.changed(() => rig.engine.timers.some((timer) => timer.delay_ms === 10000), "the idle sweep's timer");
    survive(process.child);
    rig.engine.advance(11000);
    await process.child.awaitStdin((child) => child.killed);

    const during = rig.engine.routes(5000);
    during.catch(() => {});
    await rig.settle();
    assert.equal(rig.started.length, 1, "a command of the CLI started beside a process whose exit was not read");

    process.exit(0);
    await rig.engine.awaitBus(rig.topic("process_ended"));
    const later = rig.engine.routes(5000);
    await rig.awaitRuns(1);
    await rig.finishRun("", 0);
    await later;
    assert.ok((await during).body.routes.length > 0);
  }));

// A process of a plugin with no process block that its call gave back is counted until its exit is read: a status asked in the window
// between the give-back and the exit read is answered from the process, and no command starts beside it. Once the exit is read, the
// next status runs its command.
test("CliHostHold.AKeyedProcessGivenBackStaysCountedUntilItsExitIsRead", () =>
  withHold({ vendor: "hosted_echo", edit: noList }, async (rig) => {
    const first = rig.post("A", { model: "small" });
    const process = await rig.server(0);
    survive(process.child);
    await serve(process, first, "A");
    await process.child.awaitStdin((child) => child.killed);

    const during = rig.engine.routes(5000);
    during.catch(() => {});
    await rig.settle();
    assert.equal(rig.started.length, 1, "a command of the CLI started beside a process whose exit was not read");

    process.exit(0);
    await rig.engine.awaitBus(rig.topic("process_ended"));
    const later = rig.engine.routes(5000);
    await rig.awaitRuns(1);
    await rig.finishRun("", 0);
    await later;
    assert.ok((await during).body.routes.length > 0);
  }));

// ---- short commands owed while the CLI's process runs -------------------------------------------------------------------------

// While the CLI's process runs, a routes ask starts no status command: the process answers for it. Before any turn on the process
// has ended, the login is not counted as checked; once a turn has ended on it without a login error, the routes count as checked.
test("CliHostHold.StatusOfARunningCliComesFromItsProcess", () =>
  withHold({}, async (rig) => {
    const riding = rig.post("RIDING");
    const process = await rig.server(0);
    await process.awaitLines(1);
    const call = process.callOf("RIDING");
    assert.notEqual(call, "");

    const before = (await rig.engine.routes(5000)).body.routes;
    await rig.settle();
    assert.equal(rig.started.length, 1, "a status command started beside the CLI's running process");
    assert.ok(before.length > 0, "the running CLI's routes were not brought");
    for (const route of before) assert.equal(route.checked, false, `${route.key}: the login counted as checked before any turn on the process ended`);

    process.answer(call, "done");
    assert.equal((await riding).body.finish_reason, "stop");
    const after = (await rig.engine.routes(5000)).body.routes;
    await rig.settle();
    assert.equal(rig.started.length, 1, "a status command started beside the CLI's running process");
    assert.ok(after.length > 0);
    for (const route of after) assert.equal(route.checked, true, `${route.key}: a turn ended on the process without a login error, yet the login is not checked`);
    assert.ok(!process.killed() && !process.child.exited, "the routes ask ended the CLI's process");
  }));

// While the CLI's process runs, its usage command is owed, never started beside it: two routes asks while it runs start none, and
// once the process ends the command runs, once. A later process of the same CLI, used and ended, owes nothing more.
test("CliHostHold.UsageCommandIsOwedUntilTheProcessEnds", () =>
  withHold({ vendor: "hosted_echo", edit: all(noStatus, withUsage) }, async (rig) => {
    const riding = rig.post("RIDING");
    const process = await rig.server(0);
    await process.awaitLines(1);
    const call = process.callOf("RIDING");
    assert.notEqual(call, "");
    await rig.engine.routes(5000);
    await rig.engine.routes(5000);
    await rig.settle();
    assert.equal(rig.runsWith("usage"), 0, "a usage command started beside the CLI's running process");

    process.answer(call, "done");
    await riding;
    await rig.awaitRuns(1);
    await rig.finishRun(WINDOWS_PRINTED, 0);
    await rig.settle();
    assert.equal(rig.runsWith("usage"), 1, "the usage command ran more than once for what two asks owed");

    const before = rig.started.length;
    const nextIndex = rig.servers.length;
    const again = rig.post("AGAIN");
    const next = await rig.server(nextIndex);
    await serve(next, again, "AGAIN");
    await next.child.awaitStdin((child) => child.killed);
    await rig.settle();
    assert.equal(rig.runsWith("usage"), 1, "the usage command ran again with nothing owed");
    assert.equal(rig.started.length, before + 1);
    assert.equal(rig.peak(), 1, "a command of the CLI started beside its process");
  }));

/** A usage command that waited for the CLI's process to end, was then ended by an arriving agent, and runs again when that agent's
 *  process ends: the engine, once the second run was asked. */
async function usageAgentEnded(rig) {
  const riding = rig.post("RIDING");
  const process = await rig.server(0);
  await process.awaitLines(1);
  const call = process.callOf("RIDING");
  assert.notEqual(call, "");
  await rig.engine.routes(5000);
  process.answer(call, "done");
  await riding;
  await rig.awaitRuns(1);

  const agent = rig.post("AGENT");
  await serve(await rig.server(1), agent, "AGENT");
  await rig.awaitRuns(2);
}

// A usage command that waited for the CLI's process to end, was then ended by an arriving agent, and runs again when that agent's
// process ends, hands what it printed to the usage sink: the output is not dropped because the ask that owed it had returned.
test("CliHostHold.AnOwedUsageCommandAnAgentEndedReachesTheUsageSink", () =>
  withHold({ vendor: "hosted_echo", edit: all(noStatus, withUsage) }, async (rig) => {
    await usageAgentEnded(rig);
    await rig.finishRun(WINDOWS_PRINTED, 0);
    await rig.engine.awaitUsage((usage) => usage.length >= 1);
    for (const report of rig.engine.usage) {
      assert.equal(report.limits.source, rig.id);
      assert.equal(report.limits.from, "command");
    }
  }));

// A usage command that was owed and that an arriving agent ended is owed again and answers when the agent's process ends: it is not
// a command that gave no answer, so no WARN says so; one INFO says it is asked again when the CLI is free.
test("CliHostHold.AnOwedUsageCommandAnAgentEndedIsNotWarnedAboutAndIsToldAsAskedAgain", () =>
  withHold({ vendor: "hosted_echo", edit: all(noStatus, withUsage) }, async (rig) => {
    rig.engine.logStart();
    await usageAgentEnded(rig);
    await rig.finishRun(WINDOWS_PRINTED, 0);
    await rig.settle();
    const logs = await rig.engine.logTake();
    for (const line of logs.filter((one) => one.includes("[WARN ")))
      assert.ok(!line.includes("gave no answer"), `a command that is asked again was warned about as one that gave no answer: ${line}`);
    const told = logs.filter((line) => line.includes("[INFO ") && line.includes(rig.id) && line.includes("asked again when the CLI is free")).length;
    assert.equal(told, 1, "no INFO said the usage command is asked again when the CLI is free");
  }));

// An agent that arrives while the CLI's status command runs (no process of the CLI was running) never waits for it: the command is
// ended at once and read as not answered, so the routes come back with the login not checked, told once at INFO; and the agent's
// process starts as soon as the command's exit is read, never beside it.
test("CliHostHold.AgentArrivingDuringAStatusCommandDoesNotWait", () =>
  withHold({}, async (rig) => {
    rig.engine.logStart();
    const loading = rig.engine.routes(5000);
    await rig.awaitRuns(1);

    const agent = rig.post("AGENT");
    const process = await rig.server(0);
    await serve(process, agent, "AGENT");
    assert.ok(rig.runs[0].killed, "the status command was not ended when the agent arrived");
    assert.equal(rig.peak(), 1, "the agent's process started before the status command's exit was read");

    const routes = (await loading).body.routes;
    assert.ok(routes.length > 0, "a status command an agent ended cost the CLI its routes");
    for (const route of routes) assert.equal(route.checked, false, `${route.key}: a status command an agent ended was read as an answer`);
    const told = (await rig.engine.logTake()).filter((line) => line.includes("[INFO ") && line.includes(rig.id) && line.includes("next load")).length;
    assert.equal(told, 1, "no INFO said the CLI's status is tried again at the next load");
  }));

// A model listing that the user's Install needed the CLI from is ended at once, and the refresh is told so (list_ended_by_agent), not
// as a listing that failed; the installer runs once the listing's exit is read.
test("CliHostHold.ARefreshTheCliWasNeededFromSaysSo", () =>
  withHold({ edit: withList }, async (rig) => {
    const refresh = rig.refresh();
    await rig.awaitRuns(1);
    const install = await rig.install();
    const answered = (await refresh).body;
    assert.equal(answered.code, "list_ended_by_agent", `a listing that was ended for another's use was told as ${answered.code}`);
    assert.ok(rig.runs[0].killed, "the listing was not ended");
    await rig.awaitInstalls(1);
    rig.installs[0].finish(0);
    assert.equal((await install.p).body.code, "installed", (await install.p).body.detail);
  }));

// A refresh folded into an ask of the same use that is already owed (the plugin is held by a login) is answered as waiting for the
// CLI, not as a listing that failed; once the login lets the plugin go, one listing runs.
test("CliHostHold.ARefreshFoldedIntoAnOwedAskIsNotToldAsFailed", () =>
  withHold({ edit: withList }, async (rig) => {
    const login = await rig.login();
    await rig.awaitOpened(1);
    await rig.refresh();
    const folded = (await rig.refresh()).body;
    assert.notEqual(folded.code, "list_failed", "a refresh whose answer is owed was told as a failed listing");
    assert.equal(folded.code, "list_waiting", folded.detail);
    assert.equal(rig.started.length, 0, "a listing ran while the login held the plugin");

    rig.closeWindow();
    await login.p;
    await rig.awaitRuns(1);
    assert.equal(rig.runsWith("models"), 1);
    await rig.finishRun("", 0);
  }));

// ---- the login ----------------------------------------------------------------------------------------------------------------

// The user closes the login window just after the login's hold has timed out: the login is told once, as one thing. The hold running
// out answers it then, login_hold_ended; the window closing afterwards tells nothing more. The plugin is free when the answer comes:
// a call runs at once.
test("CliHostHold.ALoginWhoseWindowClosesAsItsHoldTimesOutIsToldOnceAndReloadsAfterTheRelease", () =>
  withHold({}, async (rig) => {
    const from = rig.engine.timers.length;
    const login = await rig.login();
    await rig.awaitOpened(1);
    await rig.engine.changed(() => rig.engine.timers.slice(from).some((timer) => timer.delay_ms === 600000), "the login's hold timer");

    rig.engine.advance(601000);
    await rig.settle(); // the hold's time has run out for the library before the window closes
    rig.closeWindow();
    const answered = (await login.p).body;
    assert.equal(answered.code, "login_hold_ended", `a login whose hold ran out before its window closed was told as ${answered.code}`);
    assert.ok(rig.words(login).length <= 1);

    const call = rig.post("AFTER-LOGIN");
    await serve(await rig.server(0), call, "AFTER-LOGIN");
  }));

// A second login within login_cooldown_s of the plugin's last opens no second console and is not told as opened; once the cooldown
// has passed on the host clock, a login opens its console again.
test("CliHostHold.ALoginWithinTheCooldownOpensNoSecondConsole", () =>
  withHold({}, async (rig) => {
    const first = await rig.login();
    await rig.awaitOpened(1);
    rig.closeWindow();
    assert.equal((await first.p).body.code, "login_opened", (await first.p).body.detail);

    const second = (await (await rig.login()).p).body;
    assert.notEqual(second.code, "login_opened", "a login within the cooldown was told as opened");
    assert.equal(rig.consoles.opened.length, 1, "a login within the cooldown opened a second console");

    rig.engine.advance(301000);
    const third = await rig.login();
    await rig.awaitOpened(2);
    rig.closeWindow();
    assert.equal((await third.p).body.code, "login_opened", (await third.p).body.detail);
  }));

// An install runs exactly the command of the id it was given, through the installer, and answers only when the installer ends: with
// the exit code in its detail when the installer fails. An id the account never minted runs nothing. Once the install has ended the
// plugin is free: a call runs.
test("CliHostHold.AnInstallRunsTheIdItWasGivenAndAnswersWhenItsInstallerEnds", () =>
  withHold({}, async (rig) => {
    const refused = (await rig.engine.ask("account", "install", { install_id: "never-minted" })).body;
    assert.equal(refused.code, "install_failed", JSON.stringify(refused));
    assert.deepEqual(rig.installs, [], "an install id the account never minted ran a command");

    const install = await rig.install(["setup"]);
    await rig.awaitInstalls(1);
    assert.equal(rig.installs.length, 1);
    assert.equal(rig.installs[0].plugin, rig.id);
    assert.deepEqual(rig.installs[0].argv, ["/ram/bin/shared_cli", "setup"], "the installer ran another command than the id was minted for");
    let ended = false;
    install.p.then(() => { ended = true; });
    await rig.settle();
    assert.equal(ended, false, "the install ended before its installer did");

    rig.installs[0].finish(3);
    const answered = (await install.p).body;
    assert.equal(answered.code, "install_failed");
    assert.ok(answered.detail.includes("3"), answered.detail);

    const call = rig.post("AFTER-INSTALL");
    await serve(await rig.server(0), call, "AFTER-INSTALL");
  }));

// A login holds the plugin first: while a call rides it, the login says it waits and opens no console. Once the call ends, the
// console opens for the login the account minted, running the plugin's program with the facts' login arguments, and the login is
// answered once its window closes. A login ask naming an id nobody minted opens nothing.
test("CliHostHold.ALoginOpensTheConsoleForTheIdItWasGiven", () =>
  withHold({}, async (rig) => {
    const refused = (await rig.engine.ask("account", "login", { login_id: "never-minted", program: "" })).body;
    assert.equal(refused.code, "login_failed", JSON.stringify(refused));
    assert.deepEqual(rig.consoles.opened, [], "a login id nobody minted opened a console");

    const riding = rig.post("RIDING");
    const process = await rig.server(0);
    await process.awaitLines(1);
    const call = process.callOf("RIDING");
    assert.notEqual(call, "");
    const login = await rig.login();
    await rig.engine.changed(() => rig.words(login).length >= 1, "the login's wait");
    assert.equal(rig.words(login)[0], "login");
    assert.deepEqual(rig.consoles.opened, [], "the login opened its console while an agent rode the plugin");

    process.answer(call, "done");
    await riding;
    await rig.awaitOpened(1);
    assert.equal(rig.consoles.opened.length, 1);
    assert.equal(rig.consoles.opened[0].program, "/ram/bin/shared_cli");
    assert.deepEqual(rig.consoles.opened[0].args, ["login"]);
    let ended = false;
    login.p.then(() => { ended = true; });
    await rig.settle();
    assert.equal(ended, false, "the login ended while its window was open");
    rig.closeWindow();
    assert.equal((await login.p).body.code, "login_opened", (await login.p).body.detail);
  }));

// The user stops an install while its installer runs: the stop is answered at once, but the plugin stays held until the installer
// ends, since the installer may be replacing the program a process would run. A call that would join meanwhile parks and starts
// nothing. Once the installer ends, the kept folder is filled as it would have been, and only then does the call go on.
test("CliHostHold.AStoppedInstallHoldsThePluginUntilItsInstallerEnds", () =>
  withHold({ vendor: "hosted_echo", edit: kept }, async (rig) => {
    const install = await rig.install();
    await rig.awaitInstalls(1);
    await rig.engine.ask("account", "stop", { ask: await install.asked });
    const stopped = (await install.p).body;
    assert.equal(stopped.code, "install_failed");
    assert.equal(stopped.detail, "stopped");
    await rig.settle();

    const joining = rig.post("JOINING");
    await reachedTheSeat(rig, joining);
    await assertParked(rig, joining, 0, "an agent's call ran while a stopped install's installer still ran");

    rig.installs[0].finish(0);
    await rig.awaitRuns(1);
    assert.equal(rig.runs[0].folder, rig.runs[0].argv[rig.runs[0].argv.length - 1], "the install step did not run in the plugin's kept folder");
    assert.equal(joining.done, false, "the call went on before the kept folder was filled");
    await rig.finishRun("", 0);
    await serve(await rig.server(0), joining, "JOINING");
  }));

// A login whose hold runs out while its window stays open is answered then, login_hold_ended: its caller is not left waiting on a
// window that may never close, and the plugin is free for a call at once.
test("CliHostHold.ALoginWhoseHoldRunsOutWithItsWindowOpenIsAnsweredThen", () =>
  withHold({}, async (rig) => {
    const from = rig.engine.timers.length;
    const login = await rig.login();
    await rig.awaitOpened(1);
    await rig.engine.changed(() => rig.engine.timers.slice(from).some((timer) => timer.delay_ms === 600000), "the login's hold timer");
    let ended = false;
    login.p.then(() => { ended = true; });
    await rig.settle();
    assert.equal(ended, false, "the login ended while its window was open and its hold ran");

    rig.engine.advance(601000);
    assert.equal((await login.p).body.code, "login_hold_ended", (await login.p).body.detail);

    const call = rig.post("AFTER-HOLD");
    await serve(await rig.server(0), call, "AFTER-HOLD");
    rig.closeWindow();
  }));

// The editor's Login on a provided route hands the route's program: the console opens the program the grant names, found at the
// route's program (the hint), with the facts' login arguments, and the login is answered once its window closes.
test("CliHostHold.ALoginForARoutesProgramOpensTheGrantedProgramFoundAtIt", () =>
  withHold({ pinPrograms: false }, async (rig) => {
    const program = "/opt/shared/shared_cli";
    const login = await rig.login({ program });
    await rig.awaitOpened(1);
    assert.equal(rig.consoles.opened.length, 1);
    assert.equal(rig.consoles.opened[0].program, program, "the console did not open the program the route's program found");
    assert.deepEqual(rig.consoles.opened[0].args, ["login"]);
    rig.closeWindow();
    assert.equal((await login.p).body.code, "login_opened", (await login.p).body.detail);
  }));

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

// The install step that fills the kept folder runs the program the vendor's setting finds, and keeps the names the facts keep out of
// the secret-name scrub, as every other run of the vendor's program does.
test("CliHostHold.TheInstallStepRunsTheProgramTheSettingFindsAndKeepsTheFactsNames", () =>
  withHold({ vendor: "hosted_echo", edit: kept, settings: { program: SET_PROGRAM }, pinPrograms: false }, async (rig) => {
    const install = await rig.install();
    await rig.awaitInstalls(1);
    rig.installs[0].finish(0);
    await rig.awaitRuns(1);
    const step = rig.runs[0];
    assert.equal(step.program, SET_PROGRAM, "the install step did not run the program the vendor's setting finds");
    assert.ok(step.envKeep.includes("ECHO_TOKEN"), "the install step dropped the names the facts keep from the scrub");
    await rig.finishRun("", 0);
    assert.equal((await install.p).body.code, "installed", (await install.p).body.detail);
  }));

// ---- an update ----------------------------------------------------------------------------------------------------------------

// The user presses Update while a call rides the plugin's one process: the update waits, says so once on the bus and to the account's
// caller as "update", and the process the call rides is not ended. When the call ends the process carries no one: it is ended, and
// only then does the installer run the id. Once the installer has ended the plugin is let go and the library reads, one command after
// another, the version, the model list and the status, and only then does the update answer "updated"; the account's status shows
// the version that was read.
test("CliHostHold.AnUpdateWaitsForTheRidersHoldsTheCliAloneAndReadsTheVersionTheModelsAndTheStatusInOrder", () =>
  withHold({ edit: withUpdateCommands }, async (rig) => {
    const riding = rig.post("RIDING");
    const process = await rig.server(0);
    await process.awaitLines(1);
    const ridingCall = process.callOf("RIDING");
    assert.notEqual(ridingCall, "");

    const update = await rig.update();
    await rig.engine.changed(() => rig.words(update).length >= 1, "the update's wait");
    assert.equal(rig.words(update)[0], "update");
    assert.deepEqual(rig.installs, [], "the installer ran while an agent rode the plugin's process");
    assert.equal(rig.bus("process_waiting").length, 1, "the update's wait was not told once");
    assert.equal(process.killed(), false, "the update's wait ended the process an agent rode");

    process.answer(ridingCall, "done");
    await riding;
    await rig.awaitInstalls(1);
    assert.deepEqual(rig.installs[0].argv, ["/ram/bin/shared_cli", "upgrade"], "the installer ran another command than the id stands for");
    assert.ok(process.killed() || process.child.exited, "the update began beside the process whose program it replaces");
    assert.equal(rig.started.length, 1, "something was run before the installer ended");

    rig.installs[0].finish(0);
    await rig.awaitRuns(1);
    assert.ok(rig.runs[0].argv.includes("--version"), "the first thing read after the update was not the version");
    assert.equal(update.done ?? false, false);
    await rig.finishRun("shared_cli 2.0.1", 0);
    await rig.awaitRuns(2);
    assert.ok(rig.runs[1].argv.includes("models"), "the second thing read after the update was not the model list");
    await rig.finishRun("", 0);
    await rig.awaitRuns(3);
    assert.ok(rig.runs[2].argv.includes("status"), "the third thing read after the update was not the status");
    await rig.finishRun("", 0);
    const answered = (await update.p).body;
    assert.equal(answered.code, "updated", answered.detail);
    assert.equal((await rig.settle()).body.version, "2.0.1", "the version read after the update is not shown");
  }));

// An installer that ends with a failure answers update_failed with its exit code, and the plugin is let go all the same: the version
// is read once more (the program may no longer answer), and the model list is not read again, so the list the plugin saved stays.
test("CliHostHold.AFailedUpdateAnswersItsExitCodeReadsTheVersionAndKeepsTheSavedList", () =>
  withHold({ edit: withUpdateCommands }, async (rig) => {
    const update = await rig.update();
    await rig.awaitInstalls(1);
    rig.installs[0].finish(3);
    await rig.awaitRuns(1);
    assert.ok(rig.runs[0].argv.includes("--version"));
    await rig.finishRun("shared_cli 1.0.0", 0);
    const answered = (await update.p).body;
    assert.equal(answered.code, "update_failed");
    assert.ok(answered.detail.includes("3"), answered.detail);
    await rig.settle();
    assert.equal(rig.runsWith("models"), 0, "the model list was read again after an update that failed");
    assert.equal(rig.started.length, 1, "more than the version was read after an update that failed");
  }));

// An id the installer does not know is refused by it: the update answers update_failed naming the refusal, runs nothing, and the
// plugin is let go, so a call that comes after it starts its process.
test("CliHostHold.AnUpdateTheInstallerRefusesReleasesThePluginAndAnswersWhyItFailed", () =>
  withHold({ edit: withUpdateCommands }, async (rig) => {
    const refused = (await rig.engine.ask("account", "update", { install_id: "never-offered" })).body;
    assert.equal(refused.code, "update_failed", JSON.stringify(refused));
    assert.ok((refused.detail ?? "").includes("unknown_install"), `the failure does not name the installer's refusal: ${JSON.stringify(refused)}`);
    assert.deepEqual(rig.installs, [], "an id nobody stored ran a command");

    const call = rig.post("AFTER-UPDATE");
    await serve(await rig.server(0), call, "AFTER-UPDATE");
  }));

// A seat that arrives while the update runs waits at the gate and starts nothing; once the installer has ended it goes on and starts
// the plugin's next process.
test("CliHostHold.ASeatThatArrivesDuringAnUpdateGoesOnAfterIt", () =>
  withHold({ edit: (facts) => { facts.update_args = ["upgrade"]; facts.status_args = []; facts.list_models_args = []; } }, async (rig) => {
    const update = await rig.update();
    await rig.awaitInstalls(1);

    const joining = rig.post("JOINING");
    await reachedTheSeat(rig, joining);
    await assertParked(rig, joining, 0, "an agent's call ran while the update held the plugin");

    rig.installs[0].finish(0);
    const answered = (await update.p).body;
    assert.equal(answered.code, "updated", answered.detail);
    await serve(await rig.server(0), joining, "JOINING");
  }));

// The kept folder is filled once the installer of an update has ended well, under the update's own hold as under an install's: the
// install step runs in the kept folder before the version is read.
test("CliHostHold.TheKeptFolderIsFilledAfterACleanEndOfAnUpdate", () =>
  withHold({ vendor: "hosted_echo", edit: keptUpdate }, async (rig) => {
    const update = await rig.update();
    await rig.awaitInstalls(1);
    rig.installs[0].finish(0);
    await rig.awaitRuns(1);
    const step = rig.runs[0];
    assert.equal(step.folder, step.argv[step.argv.length - 1], "the install step did not run in the plugin's kept folder");
    await rig.finishRun("", 0);
    await rig.awaitRuns(2);
    assert.ok(rig.runs[1].argv.includes("--version"));
    await rig.finishRun("echo_cli 3.1.0", 0);
    const answered = (await update.p).body;
    assert.equal(answered.code, "updated", answered.detail);
  }));

// The kept folder is not filled when the installer of an update failed: nothing is run in it, and the only command that follows is
// the version.
test("CliHostHold.TheKeptFolderIsNotFilledAfterAFailedUpdate", () =>
  withHold({ vendor: "hosted_echo", edit: keptUpdate }, async (rig) => {
    const update = await rig.update();
    await rig.awaitInstalls(1);
    rig.installs[0].finish(3);
    await rig.awaitRuns(1);
    assert.ok(rig.runs[0].argv.includes("--version"), "the first command after a failed update was not the version");
    await rig.finishRun("echo_cli 3.0.0", 0);
    assert.equal((await update.p).body.code, "update_failed");
    await rig.settle();
    assert.equal(rig.started.length, 1, "something beside the version ran after a failed update");
  }));
