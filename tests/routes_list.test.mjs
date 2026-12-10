// The library's routes: what the probe finds of a vendor's program and its login, which routes the vendor brings and how far each
// is checked, the model list it keeps, the usage windows its CLI prints, the rules of the vendor's own routes list, the import
// target of a route, and the plans a model needs. Each case loads the library and a vendor fixture into the run mode and asks the
// routes (the registry's load) or the account (the panels); a short command the library runs is a scripted child the case ends.
// SPDX-License-Identifier: Apache-2.0
// This file holds the cases of: the model list read when the plugin loads; the usage windows; the conversation a route keeps; the routes list; the import target.

import { test } from "node:test";
import assert from "node:assert/strict";
import { loadVendor, provenFacts, turn, vendorFacts } from "./cli_server.mjs";

const FAR = "http://127.0.0.1:1/";

const OTHER = "http://127.0.0.1:2/";

const KEY_ENV = "BVN_ROUTE_KEY";

/** What hosted_echo's status command prints: logged in on a subscription, logged out, logged in with an API key. */
const SUBSCRIBED = '{"logged_in":true,"subscription":true,"method":"subscription"}';

const LOGGED_OUT = '{"logged_in":false,"subscription":false,"method":""}';

/** What hosted_echo's usage command prints: one window, 62 % used. */
const PRINTED = '{"windows":[{"label":"primary","used_fraction":0.62,"resets_at":1792690800}]}';

// ---- facts and settings editors ----------------------------------------------------------------------------------------------

const noListing = (facts) => { facts.list_models_args = []; };

const noStatusCommand = (facts) => { facts.status_args = []; };

const noStatus = (facts) => { noStatusCommand(facts); noListing(facts); };

const edits = (...fns) => (facts) => { for (const fn of fns) fn(facts); };

const modelEntry = (id, name, on) => ({ id, ...(name ? { name } : {}), ...(on ? { on: true } : {}) });

const setTable = (facts, entries) => { facts.models = entries; };

const entry = (register, model, address = "", keyEnv = "") => ({ register, model, ...(address ? { base_url: address } : {}), ...(keyEnv ? { api_key_env: keyEnv } : {}) });

const standIn = (one) => ({ ...one, stand_in: true });

const routesSetting = (...entries) => ({ routes: entries });

const modelsOn = (...ids) => ({ models_on: ids });

/** An engine with @p name loaded (options: settings, edit, programs); stopped when @p body ends. */
async function withRig(name, options, body) {
  const vendor = await loadVendor(name, options);
  try {
    return await body({ ...vendor, vendor });
  } finally {
    vendor.engine.stop();
  }
}

// ---- asks ------------------------------------------------------------------------------------------------------------------

/** The routes of a vendor that is asked no command: the answer comes at once. */
const routesOf = async (engine) => (await engine.routes(5000)).body.routes;

/** Ends the short command @p child with @p code and answers once the end was told to the plugin. */
async function endRun(engine, child, code = 0) {
  const told = engine.told.length + 1;
  child.exit(code);
  await engine.awaitTold(told);
}

/** A barrier on the plugin's lane: answered once everything queued before it was handled. */
const settled = (engine) => engine.ask("account", "status", {});

/** Asks the routes; the status command prints @p printed and ends. Answers { routes, child }. */
async function routesWithStatus(engine, printed) {
  const asked = engine.routes(5000);
  const child = await engine.nextSpawn();
  assert.ok(child.argv.includes("status"), `the probe ran no status command: ${JSON.stringify(child.argv)}`);
  child.line(printed);
  await endRun(engine, child);
  return { routes: (await asked).body.routes, child };
}

const keyed = (routes, key) => routes.find((route) => route.key === key);

const named = (routes, name) => routes.find((route) => route.register === name);

const keysOf = (routes) => routes.length ? routes.map((route) => `${route.key} (${route.register})`).join(", ") : "(none)";

/** How many lines of @p logs at @p level hold every one of @p words. */
const holding = (logs, level, words) => logs.filter((line) => line.includes(`[${level}`) && words.every((word) => line.includes(word))).length;

const infos = (logs, ...words) => holding(logs, "INFO ", words);

const warns = (logs, ...words) => holding(logs, "WARN ", words);

// ---- the model list read when the plugin loads -------------------------------------------------------------------------------

/** Asks the routes of a vendor with no status command and takes the model-list command the ask starts; answers { routes, child }. */
async function routesAndListing(engine) {
  const routes = await routesOf(engine);
  const child = await engine.nextSpawn();
  assert.ok(child.argv.includes("models"), `the first routes ask of the load started no model-list command: ${JSON.stringify(child.argv)}`);
  assert.equal(child.program, "/ram/bin/echo_cli");
  return { routes, child };
}

// The first routes ask of a load starts the CLI's model-list command once, after it has made its answer: the answer comes from the
// facts' table while the command is still running, and a second ask starts none.
test("CliHostRoutes.TheFirstRoutesAskOfALoadStartsTheModelListOnce", () =>
  withRig("hosted_echo", { edit: noStatusCommand }, async ({ engine }) => {
    const { routes: first, child } = await routesAndListing(engine);
    assert.equal(first.length, 2, `the first ask was not answered from the facts' table: ${keysOf(first)}`);
    child.line('{"models":["large"]}');
    await endRun(engine, child);
    await settled(engine);
    assert.ok(await engine.stateRead("hosted_echo", "models"), "the list the load read was not saved");
    const second = await routesOf(engine);
    await settled(engine);
    assert.equal(engine.spawned(), 0, "a second routes ask of the same load read the model list again");
    assert.equal(second.length, 1, `the saved list did not make the next ask's routes: ${keysOf(second)}`);
  }));

// The list the load read is the one the next ask's routes are made of: the entries the command printed are saved with their names
// and contexts, a model the user ticked that the list adds has its route under the list's name, and a model the list no longer holds has none.
test("CliHostRoutes.TheModelListTheLoadReadMakesTheNextRoutes", () =>
  withRig("hosted_echo", { settings: modelsOn("large", "huge"), edit: noStatusCommand }, async ({ engine }) => {
    const { child } = await routesAndListing(engine);
    child.line('{"models":[{"id":"huge","name":"echo-huge","context":4096},{"id":"large"}]}');
    await endRun(engine, child);
    await settled(engine);
    assert.deepEqual(await savedModels(engine), { models: [{ id: "huge", name: "echo-huge", context: 4096, usable: true }, { id: "large", usable: true }] });
    const routes = await routesOf(engine);
    assert.ok(named(routes, "echo-huge"), keysOf(routes));
    assert.ok(keyed(routes, "plugin:hosted_echo/large"), keysOf(routes));
    assert.equal(keyed(routes, "plugin:hosted_echo/small"), undefined, keysOf(routes));
  }));

// A listing the CLI printed that cannot be read keeps the table: nothing is saved, the next ask makes the same routes, no second
// command runs, and one WARN names the plugin and says the list it had is kept.
test("CliHostRoutes.AModelListThatCannotBeReadKeepsTheTableAndWarnsOnce", () =>
  withRig("hosted_echo", { edit: noStatusCommand }, async ({ engine }) => {
    engine.logStart();
    const { child } = await routesAndListing(engine);
    child.line("garbage");
    await endRun(engine, child);
    await settled(engine);
    const again = await routesOf(engine);
    assert.equal(await engine.stateRead("hosted_echo", "models"), null, "an unreadable list was saved");
    assert.equal(again.length, 2, `the table's routes were not kept: ${keysOf(again)}`);
    assert.equal(engine.spawned(), 0);
    assert.equal(warns(await engine.logTake(), "hosted_echo", "keeps the model list it had"), 1, "no single WARN named the plugin and said its list is kept");
  }));

// A model-list command that cannot be started is the same: the table stays, one WARN, no second try at the next ask.
test("CliHostRoutes.AModelListThatCannotBeStartedKeepsTheTableAndWarnsOnce", () =>
  withRig("hosted_echo", { edit: noStatusCommand }, async ({ engine }) => {
    engine.logStart();
    engine.refuseNextSpawn("the program is gone");
    await routesOf(engine);
    await engine.changed(() => engine.refusedSpawns.length === 1, "the refused model-list command");
    await settled(engine);
    const again = await routesOf(engine);
    await settled(engine);
    assert.equal(engine.refusedSpawns.length, 1, "the model list was tried again at the next ask");
    assert.equal(again.length, 2, keysOf(again));
    assert.equal(warns(await engine.logTake(), "hosted_echo", "keeps the model list it had"), 1, "no single WARN named the plugin and said its list is kept");
  }));

// ---- how often the model list is read ------------------------------------------------------------------------------------

const HOUR_MS = 3600000;

/** Keeps a model list of the one model "large" as read @p hours hours ago, as the plugin saved it. */
const keepListRead = (engine, hours) =>
  engine.stateSeed("hosted_echo", "models", { models: [{ id: "large", usable: true }], listed_at_ms: Date.now() - hours * HOUR_MS });

/** Records every child the plugin spawns, in order. With @p printed each child prints it and ends at once, so a listing that runs
 *  is answered whenever the plugin asks it. Answers the recorded children. */
function trackSpawns(engine, printed) {
  const ran = [];
  engine.onExit("spawn", (child) => {
    ran.push(child);
    if (printed !== undefined) {
      child.line(printed);
      child.exit(0);
    }
  });
  return ran;
}

/** Asks a Refresh and answers its outcome. Every listing the plugin started before it has its spawn recorded by the time this answers:
 *  the Refresh's own command is spawned, answered and told after them. */
const refreshed = async (engine) => (await engine.ask("account", "refresh", {})).body;

/** The text of the log lines of @p logs (any level) that hold every one of @p words. */
const told = (logs, ...words) => logs.filter((line) => words.every((word) => line.includes(word)));

// A load whose kept list was read less than models_every_h hours ago (24 by default) starts no model-list command, and its routes
// are made of the kept list.
test("CliHostRoutes.ALoadInsideModelsEveryHReadsNoModelList", () =>
  withRig("hosted_echo", { edit: noStatusCommand }, async ({ engine }) => {
    const ran = trackSpawns(engine, '{"models":["large"]}');
    keepListRead(engine, 1);
    const routes = await routesOf(engine);
    assert.equal((await refreshed(engine)).code, "saved");
    assert.equal(ran.length, 1, `a load read the model list it had read an hour before: ${ran.length} commands ran, the Refresh's is the one`);
    assert.equal(routes.length, 1, `the kept list did not make the routes: ${keysOf(routes)}`);
  }));

// A load whose kept list is older than models_every_h hours reads it again. (A pin: the load reads today, whatever the age; the one-line
// change that breaks it is a gate that never lets a load read.)
test("CliHostRoutes.ALoadPastModelsEveryHReadsTheModelList", () =>
  withRig("hosted_echo", { edit: noStatusCommand }, async ({ engine }) => {
    keepListRead(engine, 25);
    const { child } = await routesAndListing(engine);
    child.line('{"models":["large","huge"]}');
    await endRun(engine, child);
    await settled(engine);
    assert.equal((await savedModels(engine)).models.length, 2, "the list the old load read was not saved");
  }));

// The hours are the library's setting models_every_h: a list 25 hours old is kept when the setting says 48.
test("CliHostRoutes.ALoadReadsAsOftenAsModelsEveryHSays", async () => {
  const vendor = await loadVendor("hosted_echo", { edit: noStatusCommand, librarySettings: { cli_host: { models_every_h: 48 } } });
  try {
    const ran = trackSpawns(vendor.engine, '{"models":["large"]}');
    keepListRead(vendor.engine, 25);
    await routesOf(vendor.engine);
    assert.equal((await refreshed(vendor.engine)).code, "saved");
    assert.equal(ran.length, 1, `a load read a list younger than the setting's hours: ${ran.length} commands ran, the Refresh's is the one`);
  } finally {
    vendor.engine.stop();
  }
});

// A person's Refresh reads whatever the kept list's age. (A pin: refresh is not gated today; the change that breaks it is gating it.)
test("CliHostRoutes.ARefreshReadsWhateverTheKeptListsAge", () =>
  withRig("hosted_echo", {}, async ({ engine }) => {
    keepListRead(engine, 1);
    const outcome = await refreshWith(engine, '{"models":["large","huge"]}');
    assert.equal(outcome.code, "saved", outcome.detail);
    assert.equal(outcome.detail, "2");
  }));

// A finished update reads the model list whatever the kept list's age: nothing is read at the load, and the list is read once after
// the update.
test("CliHostRoutes.AnUpdateReadsTheModelListWhateverTheKeptListsAge", async () => {
  const edit = (facts) => {
    facts.update_args = ["selfupdate"];
    facts.update_auto = true;
    facts.list_models_args = ["models"];
    facts.status_args = [];
    facts.usage_args = [];
    facts.version_args = [];
  };
  const vendor = await loadVendor("hosted_echo_shared", { edit, librarySettings: { cli_host: { auto_update: "on" } } });
  const { engine } = vendor;
  const installs = [];
  engine.onExit("install", (frame) => new Promise((resolve) => {
    installs.push({ finish: (code) => resolve({ code }) });
    engine.poke();
  }));
  try {
    engine.logStart("trace");
    const ran = trackSpawns(engine);
    engine.stateSeed("hosted_echo_shared", "models", { models: [{ id: "large", usable: true }], listed_at_ms: Date.now() - HOUR_MS });
    assert.equal((await engine.approve("shared_cli", ["selfupdate"])).ok, true);
    await engine.routes(5000);
    await engine.changed(() => installs.length >= 1, "the update's installer run");
    assert.equal(ran.length, 0, "the load read a list it had read an hour before");
    const before = engine.told.length + 1;
    installs[0].finish(0);
    await engine.awaitTold(before);
    const again = await engine.nextSpawn();
    assert.ok(again.argv.includes("models"), "the model list was not read after the update");
    await endRun(engine, again);
    assert.ok(told(await engine.logTake(), "hosted_echo_shared", "asked by update").length >= 1, "the read after the update did not tell it asked for it");
  } finally {
    engine.stop();
  }
});

// A read asked while another runs joins it: the load's listing asked while a Refresh's command runs starts no second command, and the
// Refresh answers the outcome of the one read.
test("CliHostRoutes.TwoAsksAtOnceRunOneListing", () =>
  withRig("hosted_echo", { edit: noStatusCommand }, async ({ engine }) => {
    const ran = trackSpawns(engine);
    const asked = engine.ask("account", "refresh", {});
    const child = await engine.nextSpawn();
    assert.ok(child.argv.includes("models"), `the refresh ran no model-list command: ${JSON.stringify(child.argv)}`);
    await routesOf(engine);
    child.line('{"models":["large","huge"]}');
    await endRun(engine, child);
    const outcome = (await asked).body;
    assert.equal(outcome.code, "saved", outcome.detail);
    assert.equal(outcome.detail, "2");
    await settled(engine);
    assert.equal(ran.length, 1, `a second model-list command ran while the first was running: ${ran.length} commands ran`);
  }));

// Each read tells at TRACE who asked for it: the load's own listing says load, a Refresh says refresh.
test("CliHostRoutes.EachListingTellsWhoAskedForIt", () =>
  withRig("hosted_echo", { edit: noStatusCommand }, async ({ engine }) => {
    engine.logStart("trace");
    const { child } = await routesAndListing(engine);
    child.line('{"models":["large"]}');
    await endRun(engine, child);
    await settled(engine);
    const first = await engine.logTake();
    assert.equal(told(first, "hosted_echo", "asked by load").length, 1, "the load's listing did not tell it was asked by the load");
    assert.equal(told(first, "asked by refresh").length, 0);
    await refreshWith(engine, '{"models":["large"]}');
    const second = await engine.logTake();
    assert.equal(told(second, "hosted_echo", "asked by refresh").length, 1, "the refresh did not tell it was asked by a refresh");
  }));

// A CLI that is logged out brings no route and is not asked its models; the one command it runs is its status.
test("CliHostRoutes.ALoggedOutCliIsNotAskedItsModels", () =>
  withRig("hosted_echo", {}, async ({ engine }) => {
    const { routes } = await routesWithStatus(engine, LOGGED_OUT);
    await settled(engine);
    assert.deepEqual(routes, [], keysOf(routes));
    assert.equal(engine.spawned(), 0, "a logged-out CLI was asked for its models");
  }));

// A plugin whose facts name no model-list arguments is asked nothing at its first routes ask.
test("CliHostRoutes.APluginThatNamesNoModelListIsAskedNone", () =>
  withRig("hosted_echo_shared", { edit: noStatus }, async ({ engine }) => {
    const routes = await routesOf(engine);
    await settled(engine);
    assert.ok(routes.length > 0);
    assert.equal(engine.spawned(), 0, "a command ran for a vendor that names no model list");
  }));

/** The saved model list with the time the CLI listed taken out: the time is asserted a number above zero, the rest is returned for comparison. */
async function savedModels(engine) {
  const { listed_at_ms: listedAt, ...rest } = await engine.stateRead("hosted_echo", "models");
  assert.equal(typeof listedAt, "number", "the saved list holds no read time");
  assert.ok(listedAt > 0, "the saved list's read time is not set");
  return rest;
}

/** Asks the account to refresh; the model-list command prints @p printed. Answers the refresh's outcome. */
async function refreshWith(engine, printed) {
  const asked = engine.ask("account", "refresh", {});
  const child = await engine.nextSpawn();
  assert.ok(child.argv.includes("models"), `the refresh ran no model-list command: ${JSON.stringify(child.argv)}`);
  assert.equal(child.program, "/ram/bin/echo_cli");
  child.line(printed);
  await endRun(engine, child);
  return (await asked).body;
}

// Refresh runs the CLI's model-list command, hands what it printed to the translator, and saves the list the translator read as
// the plugin's state "models"; the answer is "saved" with the number of models.
test("CliHostRoutes.RefreshSavesTheListThePluginReadsIntoTheUserFolder", () =>
  withRig("hosted_echo", {}, async ({ engine }) => {
    const outcome = await refreshWith(engine, '{"models":["large","huge"]}');
    assert.equal(outcome.code, "saved", outcome.detail);
    assert.equal(outcome.detail, "2");
    assert.deepEqual(await savedModels(engine), { models: [{ id: "large", usable: true }, { id: "huge", usable: true }] });
  }));

// A model the translator read with its name and its context is saved with both; an entry with no id, one given twice and a name or
// a context that is not a string or a whole number above zero are left out of the entry.
test("CliHostRoutes.RefreshSavesTheNameAndTheContextTheTranslatorReads", () =>
  withRig("hosted_echo", {}, async ({ engine }) => {
    const outcome = await refreshWith(engine,
      '{"models":[{"id":"huge","name":"echo-huge","context":4096},{"name":"nameless"},{"id":"huge"},{"id":"odd","name":7,"context":-1},"plain"]}');
    assert.equal(outcome.code, "saved", outcome.detail);
    assert.equal(outcome.detail, "3");
    assert.deepEqual(await savedModels(engine), { models: [{ id: "huge", name: "echo-huge", context: 4096, usable: true }, { id: "odd", usable: true }, { id: "plain", usable: true }] });
  }));

// A model list the translator cannot read is saved nowhere, and the answer says why, naming the vendor.
test("CliHostRoutes.ARefusedAnswerSavesNothingAndSaysWhy", () =>
  withRig("hosted_echo", {}, async ({ engine }) => {
    const outcome = await refreshWith(engine, "garbage");
    assert.equal(outcome.code, "refresh_refused");
    assert.ok(outcome.detail.includes("hosted_echo"), outcome.detail);
    assert.equal(await engine.stateRead("hosted_echo", "models"), null, "a refused list was saved");
  }));

// ---- the usage windows -------------------------------------------------------------------------------------------------------

const usageEdit = edits(noStatus, (facts) => { facts.usage_args = ["usage"]; });

/** The limit reports the usage sink was handed so far. */
const limitsOf = (engine) => engine.usage.filter((one) => one.limits).map((one) => one.limits);

/** Asks the routes of a vendor whose one command is usage; the command prints @p printed. Answers the routes. */
async function routesWithUsage(engine, printed) {
  const asked = engine.routes(5000);
  const child = await engine.nextSpawn();
  assert.ok(child.argv.includes("usage"), `the probe ran no usage command: ${JSON.stringify(child.argv)}`);
  child.line(printed);
  await endRun(engine, child);
  return (await asked).body.routes;
}

// Each routes ask runs the CLI's usage command and hands the windows its translator read to the usage sink, under the vendor's id,
// learned from a command; the next ask reads them again.
test("CliHostRoutes.ReadAtProbeAndOnRefresh", () =>
  withRig("hosted_echo", { edit: usageEdit }, async ({ engine }) => {
    await routesWithUsage(engine, PRINTED);
    let reports = limitsOf(engine);
    assert.equal(reports.length, 1, "the usage command's windows did not reach the sink");
    assert.equal(reports[0].source, "hosted_echo");
    assert.equal(reports[0].from, "command");
    assert.equal(reports[0].windows.length, 1);
    assert.equal(reports[0].windows[0].label, "primary");
    assert.equal(reports[0].windows[0].used_fraction, 0.62);
    assert.equal(reports[0].windows[0].resets_at, 1792690800);

    await routesWithUsage(engine, '{"windows":[{"label":"primary","used_fraction":0.7}]}');
    reports = limitsOf(engine);
    assert.equal(reports.length, 2, "the next routes ask did not read the usage again");
    assert.equal(reports[1].windows[0].used_fraction, 0.7);
    assert.equal(reports[1].windows[0].resets_at, undefined);
  }));

// A usage command whose output the translator cannot read reports nothing, leaves the routes as they are and logs one WARN naming
// the vendor.
test("CliHostRoutes.ACommandWithNoAnswerReportsNothingAndWarnsOnce", () =>
  withRig("hosted_echo", { edit: usageEdit }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesWithUsage(engine, "no windows here");
    assert.equal(routes.length, 2, keysOf(routes));
    assert.deepEqual(limitsOf(engine), []);
    assert.equal(warns(await engine.logTake(), "hosted_echo", "usage"), 1);
  }));

// A usage command still running at the routes ask's deadline does not cost the vendor its routes: they are answered by the
// deadline from the status reading alone, checked, and the command's windows are not yet reported. When it ends, they are.
test("CliHostRoutes.AHungCommandLeavesTheRoutesRegistered", () =>
  withRig("hosted_echo", { edit: edits(noListing, (facts) => { facts.usage_args = ["usage"]; }) }, async ({ engine }) => {
    const asked = engine.routes(5000);
    const status = await engine.nextSpawn();
    assert.ok(status.argv.includes("status"));
    status.line(SUBSCRIBED);
    await endRun(engine, status);
    const usage = await engine.nextSpawn();
    assert.ok(usage.argv.includes("usage"), JSON.stringify(usage.argv));
    await engine.changed(() => engine.timers.some((timer) => timer.delay_ms === 4000), "the probe's deadline at 80 % of the ask's wait");
    engine.advance(4000);
    const routes = (await asked).body.routes;
    const large = keyed(routes, "plugin:hosted_echo/large");
    assert.ok(large, keysOf(routes));
    assert.ok(large.checked, "the status reading was lost to the hung usage command");
    assert.deepEqual(limitsOf(engine), []);

    usage.line(PRINTED);
    await endRun(engine, usage);
    await engine.awaitUsage((lines) => lines.some((one) => one.limits));
    const reports = limitsOf(engine);
    assert.equal(reports.length, 1, "the windows of a usage command that ended after the deadline were lost");
    assert.equal(reports[0].source, "hosted_echo");
    assert.equal(reports[0].windows[0].label, "primary");
  }));

// A vendor whose facts name no usage command is asked nothing.
test("CliHostRoutes.APluginWithNoUsageCommandIsAskedNothing", () =>
  withRig("hosted_echo", { edit: noStatus }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.equal(routes.length, 2, keysOf(routes));
    await settled(engine);
    assert.equal(engine.spawned(), 0, "a command ran for a vendor that names none");
    assert.deepEqual(limitsOf(engine), []);
  }));

// ---- the conversation a route keeps ------------------------------------------------------------------------------------------

/** Asserts every route of @p name on facts edited by @p edit says @p keeps about its conversation. */
async function keepsOn(name, edit, keeps, settings) {
  await withRig(name, { edit: edits(noStatus, edit), settings }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.ok(routes.length > 0, "no route was brought");
    for (const route of routes) assert.equal(route.keeps_conversation, keeps, `${route.key} keeps_conversation`);
  });
}

// A route of a vendor whose conversation mode is proven and whose processes carry no sessions keeps its conversation.
test("CliHostRoutes.KeepsItsConversation", () => keepsOn("hosted_echo", () => {}, true));

// A route keeps its conversation only on a usable conversation mode.
test("CliHostRoutes.KeepsOnlyWithAPoolAndAUsableConversationModeAProvenMode", () => keepsOn("hosted_echo", () => {}, true));

test("CliHostRoutes.KeepsOnlyWithAPoolAndAUsableConversationModeAnUnprovenMode", () =>
  keepsOn("hosted_echo", (facts) => { facts.modes.conversation.served = "unproven"; }, false));

test("CliHostRoutes.KeepsOnlyWithAPoolAndAUsableConversationModeAProcessOfSessions", () => keepsOn("hosted_echo_shared", () => {}, true));

// Keeping the conversation is the default: a vendor whose facts say it cannot keeps none, whatever modes it proves.
test("CliHostRoutes.AVendorWhoseFactsSayItCannotKeepsNoConversation", () =>
  keepsOn("hosted_echo", (facts) => { facts.no_conversation = "the made-up CLI forgets every message once it has answered it"; }, false));

// A vendor whose one process carries server sessions keeps a conversation as one of those sessions, with no conversation mode.
test("CliHostRoutes.AProcessOfServerSessionsKeepsTheConversationWithNoConversationMode", () =>
  keepsOn("hosted_echo_shared", (facts) => {
    delete facts.modes.conversation;
    facts.process.carries = facts.process.carries.filter((name) => name !== "conversation");
  }, true));

// A vendor whose one process carries every agent as a subagent of its host keeps a conversation when the host names the tool that
// continues a subagent it started.
test("CliHostRoutes.AHostThatContinuesItsSubagentsKeepsTheConversation", () =>
  keepsOn("hosted_echo_host", (facts) => { facts.process.host.continue_tool = "Resume"; }, true));

// ---- the routes list ---------------------------------------------------------------------------------------------------------

// An entry of the vendor's routes list with an address keeps its model, its address and the variable its key is read from.
test("CliHostRoutes.ARouteEntryKeepsItsModelAddressAndKeyVariable", () =>
  withRig("hosted_echo_shared", { settings: routesSetting(entry("far", "small", FAR, KEY_ENV)), edit: noStatus }, async ({ engine }) => {
    const addressed = named(await routesOf(engine), "far");
    assert.ok(addressed);
    assert.equal(addressed.model, "small");
    assert.equal(addressed.base_url, FAR);
    assert.equal(addressed.api_key_env, KEY_ENV);
  }));

// An entry with no address keeps none, and no key variable either, even when it names one: the route runs on the CLI's own login.
test("CliHostRoutes.ARouteEntryWithNoAddressKeepsNoneAndNoKeyVariable", () =>
  withRig("hosted_echo_shared", { settings: routesSetting(entry("mine", "small", "", KEY_ENV)), edit: noStatus }, async ({ engine }) => {
    const mine = named(await routesOf(engine), "mine");
    assert.ok(mine);
    assert.equal(mine.base_url, "");
    assert.equal(mine.api_key_env, "", "a route with no address kept a key variable");
  }));

// What only the library knows of an entry is checked, and a doubt is a warning that names the entry, never a refusal.
test("CliHostRoutes.ARouteEntrysEffortIsCheckedAModelTheFactsDoNotList", () =>
  withRig("hosted_echo", { settings: routesSetting(entry("mine-gamma", "gamma")), edit: noStatus }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    assert.ok(named(routes, "mine-gamma"), keysOf(routes));
    assert.equal(warns(await engine.logTake(), "mine-gamma", "gamma", "small", "large"), 1);
  }));

test("CliHostRoutes.ARouteEntrysEffortIsCheckedAnEffortOutsideTheWords", () =>
  withRig("hosted_echo", { settings: routesSetting({ ...entry("mine-extreme", "small"), effort: "extreme" }), edit: noStatus }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    assert.ok(named(routes, "mine-extreme"), keysOf(routes));
    assert.equal(warns(await engine.logTake(), "mine-extreme", "extreme", "low", "high"), 1);
  }));

test("CliHostRoutes.ARouteEntrysEffortIsCheckedAnEffortOnAModeThatTakesNone", () =>
  withRig("hosted_echo", {
    settings: routesSetting({ ...entry("mine-high", "small"), effort: "high" }),
    edit: edits(noStatus, (facts) => { for (const mode of Object.values(facts.modes)) mode.takes_effort = false; }),
  }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    assert.ok(named(routes, "mine-high"), keysOf(routes));
    assert.equal(warns(await engine.logTake(), "mine-high", "effort"), 1);
  }));

// The routes a vendor makes from its models take the shared name its facts map a model to, else "<plugin>/<model>"; a second model
// mapped to a name already taken brings no route of its own.
test("CliHostRoutes.TheGeneratedRoutesTakeTheirSharedNamesOrThePluginsPrefixSharedOrPrefixed", () =>
  withRig("hosted_echo", { edit: noStatus }, async ({ engine }) => {
    const routes = await routesOf(engine);
    const shared = keyed(routes, "plugin:hosted_echo/large");
    assert.ok(shared, keysOf(routes));
    assert.equal(shared.register, "echo-large", "a model the facts map to a shared name took another name");
    assert.equal(shared.shared_name, "echo-large");
    const prefixed = keyed(routes, "plugin:hosted_echo/small");
    assert.ok(prefixed, keysOf(routes));
    assert.equal(prefixed.register, "hosted_echo/small");
  }));

test("CliHostRoutes.TheGeneratedRoutesTakeTheirSharedNamesOrThePluginsPrefixTwoModelsOfOneName", () =>
  withRig("hosted_echo", { edit: edits(noStatus, (facts) => setTable(facts, [modelEntry("small", "echo-one", true), modelEntry("large", "echo-one", true)])) }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.equal(routes.length, 1, `two models of one shared name brought two routes of it: ${keysOf(routes)}`);
    assert.equal(routes[0].register, "echo-one");
    assert.equal(routes[0].model, "small", "the first model of the name is the one brought");
  }));

// An entry of the user's routes list on a model the vendor would make a route of replaces that route, and one INFO says which
// replaces which.
test("CliHostRoutes.AUsersEntryReplacesTheGeneratedRouteOfItsModel", () =>
  withRig("hosted_echo", { settings: routesSetting(entry("my-large", "large")), edit: noStatus }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    assert.equal(keyed(routes, "plugin:hosted_echo/large"), undefined, `the made route of the entry's model is still brought: ${keysOf(routes)}`);
    assert.ok(keyed(routes, "plugin:hosted_echo/my-large"), keysOf(routes));
    assert.ok(keyed(routes, "plugin:hosted_echo/small"), keysOf(routes));
    assert.equal(infos(await engine.logTake(), "my-large", "hosted_echo", "large", "replaces"), 1);
  }));

// An entry with an address, on a vendor whose CLI cannot be sent to one, runs on the CLI's own login: the route carries no address
// and no key variable, and one WARN names the vendor and the address.
test("CliHostRoutes.AnAddressTheCliCannotTakeRunsOnItsLoginAndIsWarned", () =>
  withRig("hosted_echo", { settings: routesSetting(entry("far", "small", FAR, KEY_ENV)), edit: noStatus }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    const onLogin = named(routes, "far");
    assert.ok(onLogin, `the entry was taken from the user: ${keysOf(routes)}`);
    assert.equal(onLogin.base_url, "", "an address the CLI cannot take was handed to it");
    assert.equal(onLogin.api_key_env, "");
    assert.equal(onLogin.stand_in, false);
    assert.equal(warns(await engine.logTake(), "hosted_echo", FAR, "own login"), 1);
  }));

// An entry that names a key variable and no address runs on the CLI's own login: its key is not used, and one INFO says so.
test("CliHostRoutes.AKeyWithNoAddressIsToldUnused", () =>
  withRig("hosted_echo_shared", { settings: routesSetting(entry("keyed", "small", "", KEY_ENV)), edit: noStatus }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    const one = named(routes, "keyed");
    assert.ok(one, keysOf(routes));
    assert.equal(one.api_key_env, "");
    assert.equal(infos(await engine.logTake(), "hosted_echo_shared", "keyed", "not used"), 1);
  }));

// Every stand-in of one vendor names the same address and the same key, as its one process does: a stand-in that differs from the
// first in either is not brought, and one WARN names it and the first.
test("CliHostRoutes.StandInsOfOnePluginMustShareOneAddressAndKey", () =>
  withRig("hosted_echo_shared", {
    settings: routesSetting(standIn(entry("stand-a", "small", FAR, KEY_ENV)), standIn(entry("stand-b", "large", OTHER, KEY_ENV)),
                            standIn(entry("stand-c", "large", FAR, "BVN_OTHER_KEY")), standIn(entry("stand-d", "large", FAR, KEY_ENV))),
    edit: noStatus,
  }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    const first = named(routes, "stand-a");
    assert.ok(first, keysOf(routes));
    assert.equal(first.stand_in, true);
    assert.ok(named(routes, "stand-d"), "a stand-in at the first's address and key was dropped");
    assert.equal(named(routes, "stand-b"), undefined, "a stand-in at another address was brought");
    assert.equal(named(routes, "stand-c"), undefined, "a stand-in with another key was brought");
    const logs = await engine.logTake();
    assert.equal(warns(logs, "stand-b", "stand-a"), 1);
    assert.equal(warns(logs, "stand-c", "stand-a"), 1);
  }));

// While a vendor brings a stand-in, the routes it makes from its own login's models are not brought, and one INFO says so.
test("CliHostRoutes.WhileAStandInIsRegisteredTheOwnLoginRoutesAreNot", () =>
  withRig("hosted_echo_shared", { settings: routesSetting(standIn(entry("stand", "small", FAR, KEY_ENV))), edit: noStatus }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    assert.ok(named(routes, "stand"), keysOf(routes));
    assert.equal(keyed(routes, "plugin:hosted_echo_shared/small"), undefined, keysOf(routes));
    assert.equal(keyed(routes, "plugin:hosted_echo_shared/large"), undefined, keysOf(routes));
    assert.equal(infos(await engine.logTake(), "hosted_echo_shared", "own login"), 1);
  }));

/** The import target the account answers for the routes list's entry @p register. */
const importTarget = async (engine, register) => (await engine.ask("account", "import_target", { register })).body;

// An entry with an address on a vendor whose CLI can be sent to one is a pass-through route: it offers the import, and its import
// target is found. A stand-in at the same address stays on its CLI on purpose: it offers no import, and its target is none, with why.
test("CliHostRoutes.APassThroughRouteOffersTheImportAndAStandInDoesNot", () =>
  withRig("hosted_echo_shared", {
    settings: routesSetting(entry("far-pass", "small", FAR, KEY_ENV), standIn(entry("far-stand", "large", FAR, KEY_ENV))),
    edit: noStatus,
  }, async ({ engine }) => {
    const routes = await routesOf(engine);
    const pass = named(routes, "far-pass");
    assert.ok(pass, keysOf(routes));
    assert.equal(pass.offers_import, true, "a pass-through route does not offer the import");
    assert.equal(pass.stand_in, false);
    assert.equal(pass.base_url, FAR);
    const stand = named(routes, "far-stand");
    assert.ok(stand, keysOf(routes));
    assert.equal(stand.offers_import, false, "a stand-in offers the import");
    assert.equal(stand.stand_in, true);
    assert.equal(stand.base_url, FAR);

    assert.ok((await importTarget(engine, "far-pass")).api_style, "the pass-through route's import target was not found");
    const none = await importTarget(engine, "far-stand");
    assert.equal(none.api_style, undefined);
    assert.ok(none.reason, "no reason for the stand-in's missing target");
  }));

// ---- the import target -------------------------------------------------------------------------------------------------------

// The import target's address is the entry's address with its trailing slashes taken off, then the path the vendor's CLI calls; an
// address that already ends with that path is used as it is.
test("CliHostRoutes.TheImportTargetJoinsTheAddressAndThePath", () =>
  withRig("hosted_echo_shared", {
    settings: routesSetting(entry("one-slash", "small", "http://127.0.0.1:1/"), entry("three-slashes", "small", "http://127.0.0.1:1///"),
                            entry("whole", "small", "http://127.0.0.1:1/v1/chat/completions")),
  }, async ({ engine }) => {
    for (const [register, endpoint] of [
      ["one-slash", "http://127.0.0.1:1/chat/completions"],
      ["three-slashes", "http://127.0.0.1:1/chat/completions"],
      ["whole", "http://127.0.0.1:1/v1/chat/completions"],
    ]) {
      const target = await importTarget(engine, register);
      assert.ok(target.api_style, `${register}: ${target.reason}`);
      assert.equal(target.api_style, "chat_completions");
      assert.equal(target.endpoint, endpoint, register);
    }
  }));

// The import target names the model of the entry, so the import writes it without reading the entry's setting.
test("CliHostRoutes.TheImportTargetNamesTheModelOfTheEntry", () =>
  withRig("hosted_echo_shared", { settings: routesSetting(entry("far", "large", FAR, KEY_ENV)) }, async ({ engine }) => {
    const target = await importTarget(engine, "far");
    assert.ok(target.api_style, target.reason);
    assert.equal(target.model, "large");
  }));

const effortEntry = () => ({ ...entry("far", "small", FAR, KEY_ENV), effort: "high" });

// The import target keeps the entry's effort for a style that sends one, and drops it for a style that sends none.
test("CliHostRoutes.AnImportTargetDropsTheEffortOfAStyleThatSendsNoneASendsNoneStyle", () =>
  withRig("hosted_echo_shared", { settings: routesSetting(effortEntry()) }, async ({ engine }) => {
    const target = await importTarget(engine, "far");
    assert.ok(target.api_style, target.reason);
    assert.equal(target.api_style, "chat_completions");
    assert.ok(!target.effort, `an effort was kept for a style that sends none: ${target.effort}`);
  }));

test("CliHostRoutes.AnImportTargetDropsTheEffortOfAStyleThatSendsNoneASendsOneStyle", () =>
  withRig("hosted_echo_shared", {
    settings: routesSetting(effortEntry()),
    edit: (facts) => { facts.route_address = { api_style: "responses", path: "/responses" }; },
  }, async ({ engine }) => {
    const target = await importTarget(engine, "far");
    assert.ok(target.api_style, target.reason);
    assert.equal(target.api_style, "responses");
    assert.equal(target.endpoint, "http://127.0.0.1:1/responses");
    assert.equal(target.effort, "high");
  }));

// A vendor whose CLI speaks, at a route's address, a format Beethoven has no client for offers no target of its own: the reason
// says the import needs a format, naming the one the CLI speaks.
test("CliHostRoutes.AnImportOfAStyleBeethovenDoesNotBuildNeedsAFormat", () =>
  withRig("hosted_echo_shared", {
    settings: routesSetting(entry("far", "small", FAR, KEY_ENV)),
    edit: (facts) => { facts.route_address = { api_style: "made_up_wire", path: "/talk" }; },
  }, async ({ engine }) => {
    const target = await importTarget(engine, "far");
    assert.equal(target.api_style, undefined, `a target of a format Beethoven does not build: ${JSON.stringify(target)}`);
    assert.ok(String(target.reason).includes("made_up_wire"), target.reason);
    assert.ok(String(target.reason).includes("format"), target.reason);
  }));

// ---- a model only the refreshed list names ----------------------------------------------------------------------------------

// A model the refreshed list marks on starts on though the facts' table never named it; one it does not mark is offered and starts off.
test("CliHostRoutes.AModelTheRefreshedListMarksOnStartsOn", () =>
  withRig("hosted_echo", { edit: (facts) => { noStatus(facts); facts.models = [modelEntry("big-low", "big", true)]; facts.effort_in_model_id = { low: "-low", high: "-high" }; } }, async ({ engine }) => {
    engine.stateSeed("hosted_echo", "models", { models: [{ id: "fresh-low", name: "fresh", on: true }, { id: "fresh-high", name: "fresh", on: true }, { id: "stale-low", name: "stale" }] });
    const routes = await routesOf(engine);
    assert.ok(named(routes, "fresh"), `the list's model marked on has no route: ${keysOf(routes)}`);
    assert.equal(named(routes, "stale"), undefined, `a model the list does not mark on started on: ${keysOf(routes)}`);
  }));

// The refresh keeps the on the translator reads, and no other member.
test("CliHostRoutes.RefreshSavesTheOnTheTranslatorReads", () =>
  withRig("hosted_echo", {}, async ({ engine }) => {
    const outcome = await refreshWith(engine, '{"models":[{"id":"a","on":true},{"id":"b","on":false},{"id":"c","on":"yes"}]}');
    assert.equal(outcome.code, "saved", outcome.detail);
    assert.deepEqual(await savedModels(engine), { models: [{ id: "a", on: true, usable: true }, { id: "b", usable: true }, { id: "c", usable: true }] });
  }));


// ---- what the models answer says of the CLI's listing -----------------------------------------------------------------------

/** What a listing of two models prints: one usable and priced, one the plugin's filter marks unusable. */
const LISTING = '{"models":[{"id":"big-low","name":"big","label":"Big (Low)","usable":true,"price":2.5,"price_in":1,"tasks":["text->text"]},' +
                '{"id":"old-high","name":"old","label":"Old (High)","usable":false}]}';

/** Facts of a plugin that declares the tasks of its listing, that its list is complete, and the effort words its ids end in. */
const listingFacts = (facts) => {
  facts.effort_in_model_id = { low: "-low", high: "-high" };
  facts.listing_tasks = ["text-generation"];
  facts.listing_complete = true;
};

// A list the CLI printed is stamped with when it was read, and the models answer says so beside what each id is: the name, the label,
// whether it is usable, its prices, the modality the listing gave, the plugin's declared tasks and the effort its id ends in. The list is
// the CLI's whole list: the id the plugin's filter marks unusable is there too.
test("CliHostRoutes.ModelsAnswersWhenTheCliListedAndWhatEachIdIs", () =>
  withRig("hosted_echo", { edit: listingFacts }, async ({ engine }) => {
    const outcome = await refreshWith(engine, LISTING);
    assert.equal(outcome.code, "saved", outcome.detail);
    const answer = await engine.ask("account", "models", { wait_ms: 5000 }).then((reply) => reply.body);
    assert.equal(typeof answer.listed_at_ms, "number", JSON.stringify(answer));
    assert.ok(answer.listed_at_ms > 0, `a read list was not stamped: ${JSON.stringify(answer)}`);
    assert.equal(answer.listing_complete, true, "the facts declare the list complete");
    assert.deepEqual(answer.entries["big-low"], { name: "big", label: "Big (Low)", usable: true, price: 2.5, price_in: 1,
                                                  tasks: ["text->text"], tasks_by_plugin: ["text-generation"], effort: "low" });
    assert.ok(answer.entries["old-high"], `an unusable id was left out of the whole list: ${JSON.stringify(answer.entries)}`);
    assert.equal(answer.entries["old-high"].usable, false);
    assert.equal(answer.entries["old-high"].effort, "high");
    const saved = await engine.stateRead("hosted_echo", "models");
    assert.equal(typeof saved.listed_at_ms, "number", `the saved list holds no read time: ${JSON.stringify(saved)}`);
    assert.ok(saved.listed_at_ms > 0, JSON.stringify(saved));
  }));

// The facts' table is no listing: with nothing read from the CLI the answer says it never listed and holds no entry, and a facts file
// that does not call its list complete says so.
test("CliHostRoutes.ModelsOfOnlyTheFactsTableSaysItNeverListed", () =>
  withRig("hosted_echo", { edit: noStatus }, async ({ engine }) => {
    const answer = (await engine.ask("account", "models", { wait_ms: 5000 })).body;
    assert.equal(answer.listed_at_ms, 0, JSON.stringify(answer));
    assert.deepEqual(answer.entries, {});
    assert.equal(answer.listing_complete, false);
    assert.ok(answer.models.length > 0, "the table's models are still offered");
  }));

// A listing time that is kept is the answer's listing time, whatever the saved list holds: a CLI that listed and printed no model leaves a
// saved list with no entries, and the account still says when it listed (the engine's drift check reads that time to decide whether to list again).
test("CliHostRoutes.ModelsAnswersTheKeptListingTimeOfAListWithNoEntries", () =>
  withRig("hosted_echo", { edit: noStatus }, async ({ engine }) => {
    const listedAt = Date.now() - 4 * HOUR_MS;
    engine.stateSeed("hosted_echo", "models", { models: [], listed_at_ms: listedAt });
    const answer = (await engine.ask("account", "models", { wait_ms: 5000 })).body;
    assert.equal(answer.listed_at_ms, listedAt, `the kept listing time was not answered: ${JSON.stringify(answer)}`);
  }));

// A saved list that holds no listing time answers 0, entries or not. (A pin: it holds today; the change that breaks it is answering the
// current time, or any other number, when no time is kept.)
test("CliHostRoutes.ModelsAnswersZeroWhenNoListingTimeIsKept", () =>
  withRig("hosted_echo", { edit: noStatus }, async ({ engine }) => {
    engine.stateSeed("hosted_echo", "models", { models: [{ id: "large", usable: true }] });
    const answer = (await engine.ask("account", "models", { wait_ms: 5000 })).body;
    assert.equal(answer.listed_at_ms, 0, JSON.stringify(answer));
  }));

// The routes are made of the usable entries only: the model the plugin's filter marks unusable is in the CLI's list and in the answer's
// entries, and has no route though the person ticked it on.
// "large" is ticked too because the facts' table names it: a load that brings no route reads no list, so the first ask needs a route of the table.
test("CliHostRoutes.RoutesAreMadeOfTheUsableEntriesOnly", () =>
  withRig("hosted_echo", { settings: modelsOn("large", "big-low", "old-high"), edit: edits(noStatusCommand, (facts) => { facts.listing_tasks = ["text-generation"]; }) }, async ({ engine }) => {
    const { child } = await routesAndListing(engine);
    child.line(LISTING);
    await endRun(engine, child);
    await settled(engine);
    const routes = await routesOf(engine);
    assert.ok(named(routes, "big"), `the usable listed model has no route: ${keysOf(routes)}`);
    assert.equal(named(routes, "old"), undefined, `an unusable listed model has a route: ${keysOf(routes)}`);
  }));
