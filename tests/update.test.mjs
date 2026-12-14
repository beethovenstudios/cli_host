// update.js: the program's version read when the routes are asked, shown by the account's status with the recorded one and a
// notice when the majors differ. And what a load does about updating (when an update is due, the person is asked about its command).
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads the library and hosted_echo_shared with edited facts; a short command is a scripted child the case ends.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn } from "./cli_server.mjs";

/** The facts' own notice as the account answers it: the key of the plugin's pack. */
const FACTS_NOTICE = { key: "web_hosted_echo_shared__notice" };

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

/** An engine with the vendor loaded for the update cases: the facts edited by withUpdater and @p more, and @p librarySettings in
 *  place of the library's own settings. The installer's runs are the exit `install`: each is held until the case finishes it. */
async function withUpdateVendor(more, body, librarySettings = undefined) {
  const vendor = await loadVendor("hosted_echo_shared", { edit: withUpdater(more), librarySettings });
  const installs = [];
  vendor.engine.onExit("install", (frame) => new Promise((resolve) => {
    const run = { plugin: frame.plugin, argv: frame.argv, purpose: frame.purpose, finish: (code) => resolve({ code }) };
    installs.push(run);
    vendor.engine.poke();
  }));
  /** Answers once @p count installer runs were asked. */
  const awaitRuns = (count) => vendor.engine.changed(() => installs.length >= count, `${count} installer run(s) asked`).then(() => installs);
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

/** Answers once the plugin was told the engine's answer to its question (one more event on its lane). */
async function afterTheAnswer(engine) {
  await engine.ask("account", "status", {});
}

// A vendor whose facts do not say update_auto is true is never updated by itself nor asked about, even for a command the person
// approved for good; its model list is read at once.
test("CliHostUpdateAtLoad.AVendorThatMayNotUpdateAutomaticallyIsNeitherAskedAboutNorUpdated", () =>
  withUpdateVendor((facts) => { facts.update_auto = false; }, async ({ engine, installs }) => {
    assert.equal((await engine.approve("shared_cli", ["selfupdate"])).ok, true);
    await routesAndList(engine);
    assert.deepEqual(engine.consents, []);
    assert.deepEqual(installs, [], "a vendor that may not update by itself was updated");
  }));

// The setting auto_update is gone: a person's old value is read by nothing, so a load asks as it would with none, and nothing
// runs before the answer.
test("CliHostUpdateAtLoad.AnOldAutoUpdateSettingChangesNothing", () =>
  withUpdateVendor(() => {}, async ({ engine, installs }) => {
    await routesAndList(engine);
    const [asked] = await engine.awaitConsents(1);
    assert.equal(asked.act, "run_command");
    assert.deepEqual(installs, [], "an update ran on the strength of an old setting");
  }, { cli_host: { auto_update: "on" } }));

// A due update whose command is not approved is one consent question: the plugin as the asker, the act run_command, the exact
// command that would run, and the box offered. The model list is read at once and nothing runs before the answer.
test("CliHostUpdateAtLoad.TheUpdateIsOneQuestionNamingTheExactCommandAndTheListIsReadAtOnce", () =>
  withUpdateVendor(() => {}, async ({ engine, installs }) => {
    await routesAndList(engine);
    const [asked, ...more] = await engine.awaitConsents(1);
    assert.equal(more.length, 0);
    assert.equal(asked.act, "run_command");
    assert.equal(asked.asker_name, "hosted_echo_shared");
    assert.equal(asked.target_text, "/ram/bin/shared_cli selfupdate", "the question does not show the exact command that would run");
    assert.equal(asked.offers_standing, true);
    assert.deepEqual(engine.dialogs, [], "the update asked through a dialog");
    assert.deepEqual(installs, [], "an update ran before the question was answered");
  }));

// A second routes ask of the same load (the registry asking again) asks nothing more: the question is one per load.
test("CliHostUpdateAtLoad.ASecondRoutesAskAsksNothingMore", () =>
  withUpdateVendor(() => {}, async ({ engine }) => {
    await routesAndList(engine);
    await engine.awaitConsents(1);
    await engine.routes(5000);
    assert.equal(engine.consents.length, 1, "the second routes ask asked again");
  }));

// A yes, given later in the load, runs the update then: the installer runs exactly the offered command as an update, and the
// model list is read once more after it.
test("CliHostUpdateAtLoad.AYesGivenLaterRunsTheUpdateInTheSameLoadAndTheListIsReadOnceMore", () =>
  withUpdateVendor(() => {}, async ({ engine, awaitRuns }) => {
    await routesAndList(engine);
    const [asked] = await engine.awaitConsents(1);
    engine.answerConsent(asked.id, "yes");
    const runs = await awaitRuns(1);
    assert.equal(runs[0].plugin, "hosted_echo_shared");
    assert.deepEqual(runs[0].argv, UPDATE_ARGV, "the installer ran another command than the one shown");
    assert.equal(runs[0].purpose, "update", "the load's update was offered to the installer as something other than an update");
    await finishInstall(engine, runs[0], 0);
    const again = await engine.nextSpawn();
    assert.ok(again.argv.includes("models"), "the model list was not read again after the update");
    await endRun(engine, again);
    const kept = await engine.stateRead("hosted_echo_shared", "update");
    assert.equal(kept?.outcome, "updated", "the update's try was not kept");
  }));

// A no runs nothing and keeps the model list that was read; the offer is voided, and the update is not asked again at this load.
test("CliHostUpdateAtLoad.ANoRunsNothingAndIsNotAskedAgain", () =>
  withUpdateVendor(() => {}, async ({ engine, installs }) => {
    await routesAndList(engine);
    const [asked] = await engine.awaitConsents(1);
    engine.answerConsent(asked.id, "no");
    await afterTheAnswer(engine);
    assert.deepEqual(installs, [], "an update ran after the answer no");
    await engine.routes(5000);
    assert.equal(engine.consents.length, 1, "a refused update was asked again at the same load");
  }));

// A yes with the box ticked is the book's standing answer: the update runs in this load, and at the next due update the same
// command runs with no question.
test("CliHostUpdateAtLoad.AStandingYesRunsTheUpdateAtLoadUnasked", () =>
  withUpdateVendor(() => {}, async ({ engine, awaitRuns }) => {
    assert.equal((await engine.approve("shared_cli", ["selfupdate"])).ok, true);
    await engine.routes(5000);
    const runs = await awaitRuns(1);
    assert.deepEqual(runs[0].argv, UPDATE_ARGV);
    assert.deepEqual(engine.consents, [], "an approved command was asked about");
    assert.equal(engine.spawned(), 0, "the model list was read before the update ended");
    await finishInstall(engine, runs[0], 0);
    const list = await engine.nextSpawn();
    assert.ok(list.argv.includes("models"), "the model list was not read after the update");
    await endRun(engine, list);
    const kept = await engine.stateRead("hosted_echo_shared", "update");
    assert.equal(kept?.outcome, "updated", "the update's try was not kept");
    assert.ok("tried_ms" in kept);
  }));

// The answer of the routes ask is sent before the question is posted: a question's offer and post never hold the registry's wait.
test("CliHostUpdateAtLoad.TheRoutesAnswerIsSentBeforeTheQuestionIsPosted", () =>
  withUpdateVendor(() => {}, async ({ engine }) => {
    await routesAndList(engine);
    assert.equal((await engine.awaitConsents(1)).length, 1);
  }));

/** Seeds the update state the plugin keeps: a try at @p tried_ms with @p outcome. A try "a moment ago" is Date.now(), inside the
 *  24 h window; "due" is no state, or a try at 0. */
const seedUpdate = (engine, triedMs, outcome) =>
  engine.stateSeed("hosted_echo_shared", "update", { tried_ms: triedMs, version: "1.0.0", outcome });

/** Approves the update command as the user's earlier choice. */
const approveUpdate = async (engine) => assert.equal((await engine.approve("shared_cli", ["selfupdate"])).ok, true);

// With an update not due (tried a moment ago) nothing is asked or run; the model list is read at once.
test("CliHostUpdateAtLoad.WhenNotDueNothingRunsAndTheListIsReadAtOnce", () =>
  withUpdateVendor(() => {}, async ({ engine, installs }) => {
    await approveUpdate(engine);
    seedUpdate(engine, Date.now(), "updated");
    await routesAndList(engine);
    assert.deepEqual(installs, [], "an update ran inside its interval");
    assert.deepEqual(engine.consents, []);
  }));

// With the CLI in use by an agent the update is put off to the next load and the try is not kept, so the next load looks again;
// nothing is asked while it is in use.
test("CliHostUpdateAtLoad.WhenDueAndTheCliInUseTheUpdateIsPutOffAndNotKept", () =>
  withUpdateVendor(() => {}, async ({ engine, installs, id, route, ...vendor }) => {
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
    assert.deepEqual(engine.consents, [], "a question was asked while the CLI was in use");
    assert.equal(await engine.stateRead("hosted_echo_shared", "update"), null, "a try was kept for an update that was put off");
  }));

// A yes given while an agent rides the CLI is kept: the update does not run then, and runs once, with the command shown, when the
// process that held the CLI ends.
test("CliHostUpdateAtLoad.AnApprovedUpdatePutOffWhileTheCliIsInUseRunsOnceWhenItIsFree", () =>
  withUpdateVendor(() => {}, async ({ engine, installs, awaitRuns, id }) => {
    await routesAndList(engine);
    const [asked] = await engine.awaitConsents(1);
    const call = engine.post(turn({ id }, "RIDING"));
    const riding = server(await engine.nextSpawn());
    const callId = await riding.awaitCall("RIDING");
    engine.answerConsent(asked.id, "yes");
    await afterTheAnswer(engine);
    assert.deepEqual(installs, [], "an update ran while an agent rode the CLI");
    riding.answer(callId, "done");
    await call;
    riding.exit(0);
    const runs = await awaitRuns(1);
    assert.deepEqual(runs[0].argv, UPDATE_ARGV, "the update that waited ran another command than the one shown");
    await finishInstall(engine, runs[0], 0);
    assert.equal(installs.length, 1, "the update ran more than once");
  }));

// A CLI whose facts say its updater runs beside running instances (the update_beside_running fact) is updated at once on the
// person's yes, whatever of the plugin is open: the update is never put off, and no agent riding the CLI is ended or waited for.
test("CliHostUpdateAtLoad.AnUpdateThatMayRunBesideTheCliRunsAtOnceWhileAnAgentRidesIt", () =>
  withUpdateVendor((facts) => { facts.update_beside_running = true; }, async ({ engine, awaitRuns, id }) => {
    await routesAndList(engine);
    const [asked] = await engine.awaitConsents(1);
    const call = engine.post(turn({ id }, "RIDING"));
    const riding = server(await engine.nextSpawn());
    const callId = await riding.awaitCall("RIDING");
    engine.answerConsent(asked.id, "yes");
    const runs = await awaitRuns(1);
    assert.deepEqual(runs[0].argv, UPDATE_ARGV, "the update that ran beside the CLI ran another command than the one shown");
    assert.equal(runs[0].purpose, "update");
    // The agent that rode the CLI was not ended by the update: it still answers its call.
    riding.answer(callId, "done");
    await call;
    await finishInstall(engine, runs[0], 0);
    const kept = await engine.stateRead("hosted_echo_shared", "update");
    assert.equal(kept?.outcome, "updated", "the update's try was not kept");
  }));

// A CLI whose updater cannot run beside running instances takes the plugin's hold at the yes: an agent that arrives while the update
// waits for the agents already riding is held at the gate and starts no process, and the update runs when the riding agent ends.
test("CliHostUpdateAtLoad.AnUpdateThatMustWaitHoldsTheCliAtOnceSoNoNewAgentJoinsIt", () =>
  withUpdateVendor(() => {}, async ({ engine, awaitRuns, id }) => {
    await routesAndList(engine);
    const [asked] = await engine.awaitConsents(1);
    const call = engine.post(turn({ id }, "RIDING"));
    const riding = server(await engine.nextSpawn());
    const callId = await riding.awaitCall("RIDING");
    engine.answerConsent(asked.id, "yes");
    await afterTheAnswer(engine);
    const newcomer = engine.post(turn({ id }, "NEWCOMER"));
    newcomer.catch(() => {});
    await afterTheAnswer(engine);
    assert.equal(riding.callOf("NEWCOMER"), "", "an agent joined the CLI while the update waited for the agents riding it");
    assert.equal(engine.spawned(), 0, "an agent started a process while the update waited for the agents riding it");
    riding.answer(callId, "done");
    await call;
    riding.exit(0);
    const runs = await awaitRuns(1);
    assert.deepEqual(runs[0].argv, UPDATE_ARGV, "the update that waited ran another command than the one shown");
    await finishInstall(engine, runs[0], 0);
  }));

// An update that fails is kept as failed with its try's time, and the model list there was stays: it is not read again after a
// failed update.
test("CliHostUpdateAtLoad.AFailedUpdateIsKeptAsFailedAndTheListThereWasStays", () =>
  withUpdateVendor(() => {}, async ({ engine, awaitRuns }) => {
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
  withUpdateVendor(() => {}, async ({ engine, installs }) => {
    await approveUpdate(engine);
    seedUpdate(engine, Date.now(), "update_failed");
    await routesAndList(engine);
    assert.deepEqual(installs, [], "a failed update was tried again inside the interval");
  }));

// A failed update is tried again at a load after update_every_h: its try was long ago.
test("CliHostUpdateAtLoad.AFailedUpdateIsTriedAgainAfterTheInterval", () =>
  withUpdateVendor(() => {}, async ({ engine, awaitRuns }) => {
    await approveUpdate(engine);
    seedUpdate(engine, 0, "update_failed");
    await engine.routes(5000);
    const runs = await awaitRuns(1);
    assert.deepEqual(runs[0].argv, UPDATE_ARGV, "a failed update was not tried again after the interval");
  }));
