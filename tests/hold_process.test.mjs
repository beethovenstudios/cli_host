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
// This file holds the cases of: an install holds the plugin; a process whose exit was never read; the kept folder; a process counted until its exit is read; short commands owed while the CLI's process runs.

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
