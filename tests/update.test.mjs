// update.js: the program's version read when the routes are asked, shown by the account's status with the recorded one and a
// notice when the majors differ. And what a load does about updating (the auto_update setting, when an update is due).
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads the library and hosted_echo_shared with edited facts; a short command is a scripted child the case ends.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn } from "./cli_server.mjs";

const FACTS_NOTICE = "Echo Shared answers with what it was sent.";

/** Edits the facts so the plugin names a version command and records @p recorded; the status, usage and list commands are none. */
const withVersionCommand = (recorded) => (facts) => {
  facts.version_args = ["--version"];
  facts.recorded_version = recorded;
  facts.status_args = [];
  facts.list_models_args = [];
};

/** An engine with the shared vendor loaded on facts edited by @p edit; stopped when @p body ends. */
async function withVendor(edit, body) {
  const vendor = await loadVendor("hosted_echo_shared", { edit });
  try {
    await body(vendor);
  } finally {
    vendor.engine.stop();
  }
}

/** The account's status answer. */
const status = async (engine) => (await engine.ask("account", "status", {})).body;

/** Asks the routes, ends the version command the ask runs with @p printed, and answers the command it ran. */
async function routesWithVersion(engine, printed) {
  const asked = engine.routes(5000);
  const child = await engine.nextSpawn();
  child.line(printed);
  await endRun(engine, child);
  await asked;
  return child;
}

// The routes ask of a load runs the version command the facts name, once and with the facts' arguments; what the vendor's
// translator reads of its output is the version the account's status shows from then on.
test("CliHostUpdate.TheVersionIsReadWhenTheRoutesAreAskedAndTheStatusShowsIt", () =>
  withVendor(withVersionCommand("2.0.0"), async ({ engine }) => {
    assert.ok(!(await status(engine)).version, "a version was shown before any was read");
    const child = await routesWithVersion(engine, "shared_cli 2.0.1");
    assert.deepEqual(child.argv, ["--version"], "the version command did not run with the facts' arguments");
    const shown = await status(engine);
    assert.equal(shown.version, "2.0.1", "the version the translator read is not the one the status shows");
    assert.equal(shown.recorded_version, "2.0.0");
  }));

// A vendor whose facts name no version command runs none, and its status shows no version; the recorded version is still the
// facts' own.
test("CliHostUpdate.AVendorWithNoVersionCommandShowsNoVersionAndItsRecordedOne", () =>
  withVendor((facts) => {
    facts.recorded_version = "1.4.0";
    facts.status_args = [];
    facts.list_models_args = [];
  }, async ({ engine }) => {
    await engine.routes(5000);
    const shown = await status(engine);
    assert.ok(!shown.version);
    assert.equal(shown.recorded_version, "1.4.0", "the status does not carry the version the facts were recorded on");
  }));

// An installed major version that is not the recorded one is the account's notice, beside the facts' own: it names both
// versions. A version of the recorded major adds nothing to the notice.
test("CliHostUpdate.AnInstalledMajorBeyondTheRecordedOneIsTheAccountsNotice", async () => {
  await withVendor(withVersionCommand("1.4.0"), async ({ engine }) => {
    await routesWithVersion(engine, "shared_cli 2.0.1");
    const shown = await status(engine);
    assert.ok(shown.notice.includes("2.0.1"), `the notice does not name the installed version: ${shown.notice}`);
    assert.ok(shown.notice.includes("1.4.0"), `the notice does not name the recorded version: ${shown.notice}`);
    assert.ok(shown.notice.includes(FACTS_NOTICE), `the facts' own notice was replaced: ${shown.notice}`);
  });
  await withVendor(withVersionCommand("1.4.0"), async ({ engine }) => {
    await routesWithVersion(engine, "shared_cli 1.9.3");
    const shown = await status(engine);
    assert.equal(shown.version, "1.9.3");
    assert.equal(shown.notice, FACTS_NOTICE, "a version of the recorded major changed the notice");
  });
});

// ---- what a load does about updating ----------------------------------------------------------------------------------

/** The program and arguments the fixture's update stands for once the installer service resolved the program. */
const UPDATE_ARGV = ["/ram/bin/shared_cli", "selfupdate"];

/** Edits the facts so the plugin may be updated by itself: an update command, update_auto true, a model-list command, and no
 *  version, status or usage command, so a load runs no short command but the model list. */
const withUpdater = (more = () => {}) => (facts) => {
  facts.update_args = ["selfupdate"];
  facts.update_auto = true;
  facts.list_models_args = ["models"];
  facts.status_args = [];
  facts.usage_args = [];
  facts.version_args = [];
  more(facts);
};

/** An engine with the vendor loaded for the update cases: the user's auto_update setting @p setting (none: ask), the facts
 *  edited by withUpdater and @p more. The installer's runs are the exit `install`: each is held until the case finishes it. */
async function withUpdateVendor(setting, more, body) {
  // auto_update is the library's setting (a load's own settings are the loaded plugin's), in place before the plugin starts.
  const vendor = await loadVendor("hosted_echo_shared", { edit: withUpdater(more), librarySettings: setting ? { cli_host: { auto_update: setting } } : undefined });
  const installs = [];
  const waiting = [];
  vendor.engine.onExit("install", (frame) => new Promise((resolve) => {
    const run = { plugin: frame.plugin, argv: frame.argv, finish: (code) => resolve({ code }) };
    installs.push(run);
    for (const one of waiting.splice(0)) one(run);
  }));
  /** Answers once @p count installer runs were asked. */
  const awaitRuns = (count) => {
    const bound = Number(process.env.BVN_RUN_BOUND_MS ?? 20000);
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${count} installer run(s) were not asked within ${bound} ms`)), bound); timer.unref(); });
    const asked = new Promise((resolve) => {
      const check = () => (installs.length >= count ? resolve(installs) : waiting.push(check));
      check();
    });
    return Promise.race([asked, late]).finally(() => clearTimeout(timer));
  };
  try {
    await body({ ...vendor, installs, awaitRuns });
  } finally {
    vendor.engine.stop();
  }
}

/** Ends the short command @p child with @p code and answers once the end was told to the plugin: what is asked after is ordered
 *  after the end on the plugin's lane. */
async function endRun(engine, child, code = 0) {
  const told = engine.told.length + 1;
  child.exit(code);
  await engine.awaitTold(told);
}

/** Finishes the installer run @p run with @p code and answers once the end was told to the plugin. */
async function finishInstall(engine, run, code) {
  const told = engine.told.length + 1;
  run.finish(code);
  await engine.awaitTold(told);
}

/** Asks the routes and answers the short command the load ran, which must be the model-list command. */
async function routesAndList(engine) {
  await engine.routes(5000);
  const child = await engine.nextSpawn();
  assert.ok(child.argv.includes("models"), `the model list was not read at once: ${JSON.stringify(child.argv)}`);
  await endRun(engine, child);
  return child;
}

// A vendor whose facts name no update command is never offered, asked about or updated, whatever the setting says; its model
// list is read at once.
test("CliHostUpdateAtLoad.AVendorWithNoUpdateCommandIsNeitherAskedAboutNorUpdated", () =>
  withUpdateVendor("on", (facts) => { delete facts.update_args; }, async ({ engine, installs }) => {
    await routesAndList(engine);
    assert.deepEqual(engine.dialogs, [], "a vendor with no update command asked a question");
    assert.deepEqual(installs, [], "a vendor with no update command was updated");
  }));

// A vendor whose facts do not say update_auto is true is never updated by itself nor asked about, whatever the setting says; its
// model list is read at once.
test("CliHostUpdateAtLoad.AVendorThatMayNotUpdateAutomaticallyIsNeitherAskedAboutNorUpdated", () =>
  withUpdateVendor("on", (facts) => { facts.update_auto = false; }, async ({ engine, installs }) => {
    assert.equal((await engine.approve("shared_cli", ["selfupdate"])).ok, true);
    await routesAndList(engine);
    assert.deepEqual(engine.dialogs, []);
    assert.deepEqual(installs, [], "a vendor that may not update by itself was updated");
  }));

// With off nothing is asked and nothing runs at load; the model list is read at once.
test("CliHostUpdateAtLoad.WithOffNothingIsAskedNorRunAndTheListIsReadAtOnce", () =>
  withUpdateVendor("off", () => {}, async ({ engine, installs }) => {
    assert.equal((await engine.approve("shared_cli", ["selfupdate"])).ok, true);
    await routesAndList(engine);
    assert.deepEqual(engine.dialogs, [], "a question was asked with auto_update off");
    assert.deepEqual(installs, [], "an update ran with auto_update off");
  }));

// With ask the plugin offers its update command to the installer and asks one question: the two choices on and off, and a line
// that names the CLI and gives the exact command the offer stored. The model list is read at once and nothing is updated before
// the question is answered.
test("CliHostUpdateAtLoad.WithAskOneQuestionNamesTheExactCommandAndTheListIsReadAtOnce", () =>
  withUpdateVendor(undefined, () => {}, async ({ engine, installs }) => {
    await routesAndList(engine);
    const [asked, ...more] = await engine.awaitDialogs(1);
    assert.equal(more.length, 0);
    assert.ok(asked.title && asked.body);
    assert.deepEqual(asked.choices.map((c) => c.id), ["on", "off"]);
    assert.equal(asked.lines.length, 1);
    assert.equal(asked.lines[0].plugin, "hosted_echo_shared");
    assert.ok(asked.lines[0].line.includes("Echo Shared"), `the line does not name the CLI by its display name: ${asked.lines[0].line}`);
    assert.deepEqual(asked.lines[0].commands, ["/ram/bin/shared_cli selfupdate"], "the question does not show the exact command that would run");
    assert.deepEqual(installs, [], "an update ran before the question was answered");
  }));

// With ask, a second routes ask of the same load (the registry asking again) asks nothing more: the question is one per load.
test("CliHostUpdateAtLoad.WithAskASecondRoutesAskAsksNothingMore", () =>
  withUpdateVendor(undefined, () => {}, async ({ engine }) => {
    await routesAndList(engine);
    await engine.awaitDialogs(1);
    await engine.routes(5000);
    assert.equal(engine.dialogs.length, 1, "the second routes ask asked again");
  }));

// An answer on, given later in the load, makes the choice standing for this command, writes the setting, and runs the update
// then: the installer runs exactly the offered command, and the model list is read once more after the update.
test("CliHostUpdateAtLoad.AnAnswerOnGivenLaterRunsTheUpdateThenAndTheListIsReadOnceMore", () =>
  withUpdateVendor(undefined, () => {}, async ({ engine, awaitRuns }) => {
    await routesAndList(engine);
    const [asked] = await engine.awaitDialogs(1);
    engine.answerDialog(asked.id, "on");
    const runs = await awaitRuns(1);
    assert.equal(runs[0].plugin, "hosted_echo_shared");
    assert.deepEqual(runs[0].argv, UPDATE_ARGV, "the installer ran another command than the one shown");
    assert.equal((await engine.settings("cli_host")).values.auto_update, "on");
    await finishInstall(engine, runs[0], 0);
    const again = await engine.nextSpawn();
    assert.ok(again.argv.includes("models"), "the model list was not read again after the update");
    await endRun(engine, again);
  }));

// An answer off, given later in the load, runs nothing and keeps the model list that was read.
test("CliHostUpdateAtLoad.AnAnswerOffGivenLaterRunsNothing", () =>
  withUpdateVendor(undefined, () => {}, async ({ engine, installs }) => {
    await routesAndList(engine);
    const [asked] = await engine.awaitDialogs(1);
    engine.answerDialog(asked.id, "off");
    // The answer is told to the plugin before this ask is, so the plugin has acted on it by the time the ask returns.
    await engine.ask("account", "status", {});
    assert.deepEqual(installs, [], "an update ran after the answer off");
  }));

// With on, due, the CLI free and the offer approved the update runs at load: the installer runs the offered command, nothing is
// read before it ends, and the model list is read once, after it.
test("CliHostUpdateAtLoad.WithOnDueFreeAndApprovedTheUpdateRunsAndTheListIsReadOnceAfterIt", () =>
  withUpdateVendor("on", () => {}, async ({ engine, awaitRuns }) => {
    assert.equal((await engine.approve("shared_cli", ["selfupdate"])).ok, true);
    await engine.routes(5000);
    const runs = await awaitRuns(1);
    assert.deepEqual(runs[0].argv, UPDATE_ARGV);
    assert.deepEqual(engine.dialogs, [], "an approved command was asked about");
    assert.equal(engine.spawned(), 0, "the model list was read before the update ended");
    await finishInstall(engine, runs[0], 0);
    const list = await engine.nextSpawn();
    assert.ok(list.argv.includes("models"), "the model list was not read after the update");
    await endRun(engine, list);
    const kept = await engine.stateRead("hosted_echo_shared", "update");
    assert.equal(kept?.outcome, "updated", "the update's try was not kept");
    assert.ok("tried_ms" in kept);
  }));

// With on, due, free and the offer not approved, the command is asked about as a question that lists it, and nothing runs; the
// model list is read at once.
test("CliHostUpdateAtLoad.WithOnDueFreeAndNotApprovedTheCommandIsAskedAboutAndNothingRuns", () =>
  withUpdateVendor("on", () => {}, async ({ engine, installs }) => {
    await routesAndList(engine);
    const [asked] = await engine.awaitDialogs(1);
    assert.equal(asked.lines.length, 1);
    assert.deepEqual(asked.lines[0].commands, ["/ram/bin/shared_cli selfupdate"]);
    assert.deepEqual(installs, [], "an update ran before its command was approved");
  }));

/** Seeds the update state the plugin keeps: a try at @p tried_ms with @p outcome. A try "a moment ago" is Date.now(), inside the
 *  24 h window; "due" is no state, or a try at 0. */
const seedUpdate = (engine, triedMs, outcome) =>
  engine.stateSeed("hosted_echo_shared", "update", { tried_ms: triedMs, version: "1.0.0", outcome });

/** Approves the update command as the user's earlier choice. */
const approveUpdate = async (engine) => assert.equal((await engine.approve("shared_cli", ["selfupdate"])).ok, true);

// The answer of the routes ask is sent before the question is posted: a question's offer and post never hold the registry's
// wait. The routes are answered with the question still unanswered.
test("CliHostUpdateAtLoad.TheRoutesAnswerIsSentBeforeTheQuestionIsPosted", () =>
  withUpdateVendor(undefined, () => {}, async ({ engine }) => {
    await routesAndList(engine);
    assert.equal((await engine.awaitDialogs(1)).length, 1);
  }));

// A question whose setting was answered meanwhile (the user chose on in another place) is answered at once: when the command is
// approved already the plugin goes on as on, asks nothing, and updates. The setting is "ask" at the load and "on" by the time
// the routes are asked.
test("CliHostUpdateAtLoad.AnAnswerGivenAtOnceGoesOnAsOnWhenTheCommandIsApproved", () =>
  withUpdateVendor(undefined, () => {}, async ({ engine, awaitRuns }) => {
    await approveUpdate(engine);
    engine.writeSettings("cli_host", { auto_update: "on" });
    await engine.routes(5000);
    const runs = await awaitRuns(1);
    assert.deepEqual(runs[0].argv, UPDATE_ARGV);
    assert.deepEqual(engine.dialogs, [], "a question was asked though the setting was answered");
  }));

// With on and an update not due (tried a moment ago) nothing is asked or run; the model list is read at once.
test("CliHostUpdateAtLoad.WithOnAndNotDueNothingRunsAndTheListIsReadAtOnce", () =>
  withUpdateVendor("on", () => {}, async ({ engine, installs }) => {
    await approveUpdate(engine);
    seedUpdate(engine, Date.now(), "updated");
    await routesAndList(engine);
    assert.deepEqual(installs, [], "an update ran inside its interval");
    assert.deepEqual(engine.dialogs, []);
  }));

// With on, due, and the CLI in use by an agent the update is put off to the next load and the try is not kept, so the next load
// looks again.
test("CliHostUpdateAtLoad.WithOnDueAndTheCliInUseTheUpdateIsPutOffAndNotKept", () =>
  withUpdateVendor("on", () => {}, async ({ engine, installs, id, route, ...vendor }) => {
    await approveUpdate(engine);
    const call = engine.post(turn({ id }, "RIDING"));
    const riding = server(await engine.nextSpawn());
    const callId = await riding.awaitCall("RIDING");
    await engine.routes(5000);
    // There is no event for an update that is not run (the model list is answered from the live process, no spawn), so the ask
    // is a barrier: the plugin's lane runs its jobs in order and the load's decision is one chain of them.
    await engine.ask("account", "status", {});
    riding.answer(callId, "done");
    await call;
    assert.deepEqual(installs, [], "an update ran while an agent rode the CLI");
    assert.equal(await engine.stateRead("hosted_echo_shared", "update"), null, "a try was kept for an update that was put off");
  }));

// An update that fails is kept as failed with its try's time, and the model list there was stays: it is not read again after a
// failed update.
test("CliHostUpdateAtLoad.AFailedUpdateIsKeptAsFailedAndTheListThereWasStays", () =>
  withUpdateVendor("on", () => {}, async ({ engine, awaitRuns }) => {
    await approveUpdate(engine);
    await engine.routes(5000);
    const runs = await awaitRuns(1);
    await finishInstall(engine, runs[0], 1);
    const kept = await engine.stateRead("hosted_echo_shared", "update");
    assert.equal(kept?.outcome, "update_failed", "a failed update's try was not kept");
    assert.ok("tried_ms" in kept);
    // A model-list command would be a spawn nobody has taken; none was started. There is no event for a thing that does not
    // happen, so the ask is a barrier: the plugin's lane runs its jobs in order, and the end of the install is one job.
    await engine.ask("account", "status", {});
    assert.equal(engine.spawned(), 0, "the model list was read after a failed update");
  }));

// A failed update is not tried again at a load inside update_every_h.
test("CliHostUpdateAtLoad.AFailedUpdateIsNotTriedAgainInsideTheInterval", () =>
  withUpdateVendor("on", () => {}, async ({ engine, installs }) => {
    await approveUpdate(engine);
    seedUpdate(engine, Date.now(), "update_failed");
    await routesAndList(engine);
    assert.deepEqual(installs, [], "a failed update was tried again inside the interval");
  }));

// A failed update is tried again at a load after update_every_h: its try was long ago.
test("CliHostUpdateAtLoad.AFailedUpdateIsTriedAgainAfterTheInterval", () =>
  withUpdateVendor("on", () => {}, async ({ engine, awaitRuns }) => {
    await approveUpdate(engine);
    seedUpdate(engine, 0, "update_failed");
    await engine.routes(5000);
    const runs = await awaitRuns(1);
    assert.deepEqual(runs[0].argv, UPDATE_ARGV, "a failed update was not tried again after the interval");
  }));
