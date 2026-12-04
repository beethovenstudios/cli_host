// The library's routes: what the probe finds of a vendor's program and its login, which routes the vendor brings and how far each
// is checked, the model list it keeps, the usage windows its CLI prints, the rules of the vendor's own routes list, the import
// target of a route, and the plans a model needs. Each case loads the library and a vendor fixture into the run mode and asks the
// routes (the registry's load) or the account (the panels); a short command the library runs is a scripted child the case ends.
// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, provenFacts, turn, vendorFacts } from "./cli_server.mjs";

const FAR = "http://127.0.0.1:1/";
const OTHER = "http://127.0.0.1:2/";
const KEY_ENV = "BVN_ROUTE_KEY";

/** What hosted_echo's status command prints: logged in on a subscription, logged out, logged in with an API key. */
const SUBSCRIBED = '{"logged_in":true,"subscription":true,"method":"subscription"}';
const LOGGED_OUT = '{"logged_in":false,"subscription":false,"method":""}';
const API_KEY = '{"logged_in":true,"subscription":false,"method":"api_key"}';
/** What hosted_echo's usage command prints: one window, 62 % used. */
const PRINTED = '{"windows":[{"label":"primary","used_fraction":0.62,"resets_at":1792690800}]}';

// ---- facts and settings editors ----------------------------------------------------------------------------------------------

const noListing = (facts) => { facts.list_models_args = []; };
const noStatusCommand = (facts) => { facts.status_args = []; };
const noStatus = (facts) => { noStatusCommand(facts); noListing(facts); };
const edits = (...fns) => (facts) => { for (const fn of fns) fn(facts); };
const modelEntry = (id, name, on) => ({ id, ...(name ? { name } : {}), ...(on ? { on: true } : {}) });
const setTable = (facts, entries) => { facts.models = entries; };
const everyMode = (facts, served) => { for (const mode of Object.values(facts.modes)) mode.served = served; };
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
const keySet = (routes) => new Set(routes.map((route) => route.key));

/** How many lines of @p logs at @p level hold every one of @p words. */
const holding = (logs, level, words) => logs.filter((line) => line.includes(`[${level}`) && words.every((word) => line.includes(word))).length;
const infos = (logs, ...words) => holding(logs, "INFO ", words);
const warns = (logs, ...words) => holding(logs, "WARN ", words);

/** The account's models answer: { models, starts_on, lapsed }. */
const accountModels = async (engine) => (await engine.ask("account", "models", { wait_ms: 5000 })).body;

// ---- the verdicts ------------------------------------------------------------------------------------------------------------

// A vendor whose program is not installed, whose CLI is logged out, or whose login is an API key brings no route at all, the
// routes of its own routes list included: one INFO names the vendor, the reason and the command to log in with.
test("CliHostRoutes.MissingOrLoggedOutIsNotRegisteredAMissingProgram", () =>
  withRig("hosted_echo", { settings: routesSetting(entry("mine", "large")), programs: {} }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    assert.deepEqual(routes, [], `routes were brought: ${keysOf(routes)}`);
    assert.equal(engine.spawned(), 0, "a program that is nowhere was started");
    assert.equal(infos(await engine.logTake(), "hosted_echo", "not installed", "login"), 1);
  }));

for (const [name, printed, reason] of [
  ["ALoggedOutCli", LOGGED_OUT, "logged out"],
  ["AnApiKeyLogin", API_KEY, "not a subscription"],
]) {
  test(`CliHostRoutes.MissingOrLoggedOutIsNotRegistered${name}`, () =>
    withRig("hosted_echo", { settings: routesSetting(entry("mine", "large")) }, async ({ engine }) => {
      engine.logStart();
      const { routes } = await routesWithStatus(engine, printed);
      assert.deepEqual(routes, [], `routes were brought: ${keysOf(routes)}`);
      assert.equal(infos(await engine.logTake(), "hosted_echo", reason, "login"), 1);
    }));
}

// The status command cannot be started: the probe starts nothing else, brings the routes unchecked, and says once that the status
// could not be read. A call whose program cannot be started fails, and the only program it tried to start is the CLI itself.
test("CliHostRoutes.AFailedSpawnIsReportedAndOnlyTheCliIsSpawned", () =>
  withRig("hosted_echo", { edit: noListing }, async ({ engine, vendor }) => {
    engine.logStart();
    engine.refuseNextSpawn("the program is gone");
    const routes = await routesOf(engine);
    assert.equal(engine.refusedSpawns.length, 1, "the probe did not try its status command alone");
    assert.equal(engine.refusedSpawns[0].program, "/ram/bin/echo_cli");
    assert.equal(routes.length, 2, keysOf(routes));
    for (const route of routes) assert.equal(route.checked, false, `${route.key} is checked though its status was never read`);
    assert.equal(warns(await engine.logTake(), "hosted_echo", "status"), 1, "the failed status command was not told once");

    engine.refuseNextSpawn("the program is gone");
    const call = await engine.post(turn(vendor, "hello"));
    assert.equal(call.body.finish_reason, "error");
    assert.ok(call.body.error, "the failed call said nothing");
    assert.ok(engine.refusedSpawns.length >= 2, "the call tried to start nothing");
    for (const one of engine.refusedSpawns) assert.equal(one.program, "/ram/bin/echo_cli", "the call started something besides its CLI");
  }));

// A logged-in subscription is checked and prepaid. While the vendor's process runs and no turn on it has ended, the next routes
// ask runs no status: the routes keep the verdict the last status read gave, so a prepaid route stays prepaid.
test("CliHostRoutes.AReloadDuringTheFirstTurnKeepsTheLastLoginVerdict", () =>
  withRig("hosted_echo", { edit: noListing }, async ({ engine, vendor }) => {
    const first = (await routesWithStatus(engine, SUBSCRIBED)).routes;
    const large = keyed(first, "plugin:hosted_echo/large");
    assert.ok(large, keysOf(first));
    assert.ok(large.checked && large.prepaid);

    // The vendor's process starts for a call; the call is not answered, so no turn on it has ended.
    engine.post(turn(vendor, "hello")).catch(() => {});
    await engine.nextSpawn();
    const again = await routesOf(engine);
    assert.equal(engine.spawned(), 0, "a status command ran beside the vendor's live process");
    const kept = keyed(again, "plugin:hosted_echo/large");
    assert.ok(kept, keysOf(again));
    assert.ok(kept.checked, "a reload during the first turn dropped the login verdict");
    assert.ok(kept.prepaid, "a prepaid route lost its rank across a reload during the first turn");
  }));

// A running process is the verdict: the routes are brought, unchecked, whatever the last status read, a logged-out CLI or one
// logged in on something other than a subscription.
for (const [name, printed] of [["ALoggedOutVerdict", LOGGED_OUT], ["ANoSubscriptionVerdict", API_KEY]]) {
  test(`CliHostRoutes.ALiveProcessBringsTheRoutesAfter${name}`, () =>
    withRig("hosted_echo", { edit: noListing }, async ({ engine, vendor }) => {
      const first = (await routesWithStatus(engine, printed)).routes;
      assert.deepEqual(first, [], `the status's verdict brought routes: ${keysOf(first)}`);
      engine.post(turn(vendor, "hello")).catch(() => {});
      await engine.nextSpawn();
      const again = await routesOf(engine);
      assert.equal(engine.spawned(), 0, "a status command ran beside the vendor's live process");
      assert.equal(again.length, 2, `a live process brought no route after the last status's verdict: ${keysOf(again)}`);
      for (const route of again) assert.equal(route.checked, false, `${route.key} is checked though no turn on the live process has ended`);
    }));
}

// ---- the program the probe looks for: the library's side of a pin and a hint ------------------------------------------------------

/** The host's module ops of a script that runs the probe on the facts of @p name with the settings @p config: the facts file, an
 *  empty plan state, and `process.locate` answered by @p locate (the frame's args to the op's answer). Answers what was asked. */
function probeHost(engine, name, locate) {
  const seen = { locate: [], other: [] };
  const ok = (result = {}) => ({ ok: true, result, error_token: "" });
  engine.onExit("module_op", (frame) => {
    switch (frame.op) {
      case "asset.read": return ok({ text: provenFacts(name) });
      case "folder.state_read": return ok({ value: null });
      case "process.locate": seen.locate.push(frame.args); return locate(frame.args);
      default: seen.other.push(frame.op); return { ok: false, result: null, error_token: "unavailable" };
    }
  });
  return seen;
}

/** Runs the probe's routes ask in the plugin's module world on @p name's facts with @p config; answers the routes. */
async function probeRoutes(engine, name, config) {
  const answer = await engine.script(`
import * as facts from "plugin:cli_host/lib/facts.js";
import * as probe from "plugin:cli_host/lib/probe.js";
facts.configure({ plugin_id: "${name}", config: ${JSON.stringify(config)} });
const said = await probe.routes({ params: { wait_ms: 0 } });
globalThis.bvnCase = JSON.stringify(said.routes);
`);
  assert.equal(answer.error, undefined, answer.error);
  return answer.value;
}

const refusedAsPinned = () => ({ ok: false, result: null, error_token: "pinned_mismatch" });

// A program path that is no file is not an installed program: the probe asks for the program with the vendor's program setting
// as its hint, finds nothing, and brings no route and starts nothing.
test("CliHostRoutes.AHintThatIsNoFileIsNotAnInstalledProgram", () =>
  withRig("hosted_echo", {}, async ({ engine }) => {
    const seen = probeHost(engine, "hosted_echo", () => ({ ok: true, result: { path: "" }, error_token: "" }));
    const routes = await probeRoutes(engine, "hosted_echo", { program: "/not/here/echo_cli" });
    assert.deepEqual(routes, [], `routes were brought for a program that is nowhere: ${keysOf(routes)}`);
    assert.deepEqual(seen.other, [], "the probe started something");
    assert.ok(seen.locate.length > 0, "the probe never asked where the program is");
    assert.equal(seen.locate[0].program, "echo_cli");
    assert.equal(seen.locate[0].hint, "/not/here/echo_cli", "the vendor's program setting was not the hint");
  }));

// A user plugin's program is checked against the path its approval pinned: found anywhere else, the vendor brings no route and one
// INFO names the vendor and says its program is not the one approved. The pin is compared before the program runs.
test("CliHostRoutes.UserPluginBinaryPinCheckedFoundElsewhere", () =>
  withRig("hosted_echo", { settings: routesSetting(entry("mine", "large")) }, async ({ engine }) => {
    engine.logStart();
    const seen = probeHost(engine, "hosted_echo", refusedAsPinned);
    const routes = await probeRoutes(engine, "hosted_echo", routesSetting(entry("mine", "large")));
    assert.deepEqual(routes, [], `a program other than the approved one brought routes: ${keysOf(routes)}`);
    assert.equal(infos(await engine.logTake(), "hosted_echo", "approv"), 1, "no single INFO named the vendor and the program its approval pinned");
    assert.ok(seen.locate.length > 0);
  }));

test("CliHostRoutes.UserPluginBinaryPinCheckedFoundAtThePin", () =>
  withRig("hosted_echo", { edit: noListing }, async ({ engine }) => {
    const { routes } = await routesWithStatus(engine, SUBSCRIBED);
    assert.ok(keyed(routes, "plugin:hosted_echo/large"), `the approved program brought no route: ${keysOf(routes)}`);
  }));

test("CliHostRoutes.ThePinIsCheckedBeforeTheProgramRuns", () =>
  withRig("hosted_echo", {}, async ({ engine }) => {
    const seen = probeHost(engine, "hosted_echo", refusedAsPinned);
    const routes = await probeRoutes(engine, "hosted_echo", {});
    assert.deepEqual(routes, [], `a program other than the approved one brought routes: ${keysOf(routes)}`);
    assert.deepEqual(seen.other, [], "a program other than the approved one was started");
    assert.ok(seen.locate.length > 0, "the probe never asked where the program is");
    assert.equal(seen.locate[0].program, "echo_cli");
  }));

// The program found at its pin is probed as any other: its status command runs that program, once, and the reading checks the
// vendor's routes.
test("CliHostRoutes.TheApprovedProgramIsProbed", () =>
  withRig("hosted_echo", { edit: noListing }, async ({ engine }) => {
    const { routes, child } = await routesWithStatus(engine, SUBSCRIBED);
    assert.equal(child.program, "/ram/bin/echo_cli");
    assert.equal(engine.spawned(), 0, "the approved program was started more than once for its status");
    assert.equal(routes.length, 2, keysOf(routes));
    for (const route of routes) assert.ok(route.checked, `${route.key} is unchecked though the approved program's status was read`);
  }));

// A pinned vendor registers only once its program was compared with the pin: a program that could not be compared, because it is
// nowhere, brings no route.
test("CliHostRoutes.ASlowProbeRegistersAPinnedPluginNowhereNeverCompared", () =>
  withRig("hosted_echo", { programs: {} }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.deepEqual(routes, [], `a pinned plugin registered with its program never compared: ${keysOf(routes)}`);
    assert.equal(engine.spawned(), 0);
  }));

/** The slow probe: the status command is still running at the routes ask's deadline (80 % of its wait, on the host clock); the
 *  routes are answered by the deadline, unchecked. */
async function slowProbe(engine) {
  const asked = engine.routes(5000);
  const child = await engine.nextSpawn();
  assert.ok(child.argv.includes("status"));
  await engine.changed(() => engine.timers.some((timer) => timer.delay_ms === 4000), "the probe's deadline at 80 % of the ask's wait");
  let answered = false;
  asked.then(() => { answered = true; }, () => {});
  assert.equal(answered, false, "the routes were answered before the status or the deadline");
  engine.advance(4000);
  const routes = (await asked).body.routes;
  assert.equal(routes.length, 2, keysOf(routes));
  for (const route of routes) assert.equal(route.checked, false, `${route.key} is checked though its status was not read in time`);
  child.line(SUBSCRIBED);
  await endRun(engine, child);
}

test("CliHostRoutes.ASlowProbeRegistersAPinnedPluginNowhereComparedAndSlow", () =>
  withRig("hosted_echo", { edit: noListing }, ({ engine }) => slowProbe(engine)));

test("CliHostRoutes.ASlowProbeStillRegistersAnUnpinnedPlugin", () =>
  withRig("hosted_echo", { edit: noListing }, ({ engine }) => slowProbe(engine)));

// A vendor whose text mode is not proven but whose server mode is brings its routes; a vendor with no proven mode brings none,
// and one INFO says why.
test("CliHostRoutes.AKeptModeAloneRegistersTheRoutesTheServerMode", () =>
  withRig("hosted_echo", { edit: edits(noStatus, (facts) => { everyMode(facts, "unproven"); facts.modes.server.served = "proven"; }) }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.equal(routes.length, 2, `a proven server mode alone brought no route: ${keysOf(routes)}`);
  }));

test("CliHostRoutes.AKeptModeAloneRegistersTheRoutesNoModeProven", () =>
  withRig("hosted_echo", { edit: edits(noStatus, (facts) => everyMode(facts, "unproven")) }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    assert.deepEqual(routes, [], `a vendor with no proven mode brought routes: ${keysOf(routes)}`);
    assert.equal(infos(await engine.logTake(), "hosted_echo", "proven"), 1);
  }));

// One rule says whether a mode is usable: a mode that runs behind a hook when the facts serve no tool cannot start, so a vendor
// whose only proven mode is such a mode brings none; the same mode with a tool the facts serve is usable.
test("CliHost.AModeTheCallRefusesIsNotProbedUsable", () =>
  withRig("hosted_echo", {
    edit: edits(noStatus, (facts) => {
      everyMode(facts, "unproven");
      facts.modes.server.served = "proven";
      facts.modes.server.hook_shell = "argv";
      facts.tools = {};
    }),
  }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.deepEqual(routes, [], `a hooked mode with no served tool brought routes a call would refuse: ${keysOf(routes)}`);
  }));

test("CliHost.AHookedModeWithAServedToolIsProbedUsable", () =>
  withRig("hosted_echo", {
    edit: edits(noStatus, (facts) => {
      everyMode(facts, "unproven");
      facts.modes.server.served = "proven";
      facts.modes.server.hook_shell = "argv";
    }),
  }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.equal(routes.length, 2, `a hooked mode with a served tool brought: ${keysOf(routes)}`);
  }));

// Each product vendor is usable on the mode of its one process alone, whatever else is proven: that mode is the mcp block for
// Claude Code and the server mode for the others. Each brings routes as it ships, and none once that one mode is unproven.
test("CliHost.EachProductVendorIsProbedUsableOnItsProcessModeAlone", async () => {
  const vendors = [["claude_code_cli", "mcp"], ["opencode_cli", "server"], ["grok_cli", "server"], ["codex_cli", "server"], ["antigravity_cli", "server"]];
  for (const [product, mode] of vendors) {
    for (const spoiled of [false, true]) {
      const own = vendorFacts(product);
      const edit = (facts) => {
        for (const key of Object.keys(facts)) delete facts[key];
        Object.assign(facts, structuredClone(own));
        noStatus(facts);
        facts.binary = "shared_cli"; // the fixture's granted program: the probe looks for the facts' binary
        for (const one of Object.values(facts.modes ?? {})) one.served = "proven";
        if (facts.mcp) facts.mcp.served = "proven";
        if (spoiled) {
          if (mode === "mcp") facts.mcp.served = "unproven";
          else facts.modes[mode].served = "unproven";
        }
      };
      await withRig("hosted_echo_shared", { edit }, async ({ engine }) => {
        const routes = await routesOf(engine);
        if (spoiled) assert.deepEqual(routes, [], `${product} brought routes with its process mode unproven: ${keysOf(routes)}`);
        else assert.ok(routes.length > 0, `${product} brought no route as it ships`);
      });
    }
  }
});

// ---- the account -------------------------------------------------------------------------------------------------------------

// A vendor whose translator gives no install command for this platform offers no install: its status says so, and the install
// question shows no command.
test("CliHostRoutes.AnAccountWithNoInstallCommandForThisPlatformOffersNone", () =>
  withRig("hosted_echo_loopback", {}, async ({ engine }) => {
    const status = (await engine.ask("account", "status", {})).body;
    assert.equal(status.install, false, "an install is offered with no install command for this platform");
    const question = (await engine.ask("account", "install_argv", {})).body;
    assert.deepEqual(question.argv ?? [], [], "the question shows a command the translator never gave");
  }));

// ---- the model list ----------------------------------------------------------------------------------------------------------

/** The state "models" of hosted_echo seeded with the ids @p list. */
const seedModels = (engine, list) => engine.stateSeed("hosted_echo", "models", { models: list });

// A model list the user refreshed (the plugin's state "models") stands in for the facts' own: a new model the user ticked gets a
// route, and a model it dropped has none.
test("CliHostRoutes.ASavedModelListRegistersItsNewModel", () =>
  withRig("hosted_echo", { settings: modelsOn("large", "huge"), edit: noStatus }, async ({ engine }) => {
    seedModels(engine, ["large", "huge"]);
    const routes = await routesOf(engine);
    assert.ok(keyed(routes, "plugin:hosted_echo/large"), keysOf(routes));
    assert.ok(keyed(routes, "plugin:hosted_echo/huge"), `the refreshed list's new model has no route: ${keysOf(routes)}`);
    assert.equal(keyed(routes, "plugin:hosted_echo/small"), undefined, `the facts' model is still brought beside the saved list: ${keysOf(routes)}`);
  }));

test("CliHostRoutes.NoSavedListKeepsTheManifestsModels", () =>
  withRig("hosted_echo", { edit: noStatus }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.ok(keyed(routes, "plugin:hosted_echo/large"), keysOf(routes));
    assert.ok(keyed(routes, "plugin:hosted_echo/small"), keysOf(routes));
  }));

// ---- the models that are on --------------------------------------------------------------------------------------------------

// With the user's setting at its declared null (no choice made), the starting ticks of the facts' model table are in force.
test("CliHostRoutes.WithNoUserChoiceTheTablesTicksAreInForce", () =>
  withRig("hosted_echo", { edit: edits(noStatus, (facts) => setTable(facts, [modelEntry("small", "", true), modelEntry("large", "echo-large", false)])) }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.ok(keyed(routes, "plugin:hosted_echo/small"), `a model the table starts on has no route: ${keysOf(routes)}`);
    assert.equal(keyed(routes, "plugin:hosted_echo/large"), undefined, `a model the table does not start on has a route: ${keysOf(routes)}`);
  }));

// A user's list is the exact list of models that are on.
test("CliHostRoutes.AModelNotInTheUsersListBringsNoRoute", () =>
  withRig("hosted_echo", { settings: modelsOn("large"), edit: noStatus }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.ok(keyed(routes, "plugin:hosted_echo/large"), keysOf(routes));
    assert.equal(keyed(routes, "plugin:hosted_echo/small"), undefined, `a model the user's list leaves out has a route: ${keysOf(routes)}`);
  }));

// An empty user's list is a choice (every model off): no route is made of the models, and the account still offers every model.
test("CliHostRoutes.AnEmptyUsersListBringsNoRouteFromTheModels", () =>
  withRig("hosted_echo", { settings: modelsOn(), edit: noStatus }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.deepEqual(routes, [], `an empty list of models that are on brought routes: ${keysOf(routes)}`);
    assert.deepEqual((await accountModels(engine)).models, ["small", "large"], "the account's models were cut to the user's choice");
  }));

// An entry of the user's own routes list is kept whatever is ticked, and is not warned about as naming a model the CLI does not offer.
test("CliHostRoutes.AUsersEntryOnAModelThatIsOffIsStillBrought", () =>
  withRig("hosted_echo", {
    settings: routesSetting(entry("mine", "small")),
    edit: edits(noStatus, (facts) => setTable(facts, [modelEntry("small", "", false), modelEntry("large", "echo-large", true)])),
  }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    assert.ok(named(routes, "mine"), `the user's entry on a model that is off was not brought: ${keysOf(routes)}`);
    assert.ok(keyed(routes, "plugin:hosted_echo/large"), keysOf(routes));
    assert.equal(keyed(routes, "plugin:hosted_echo/small"), undefined, keysOf(routes));
    const logs = await engine.logTake();
    assert.equal(warns(logs, "mine", "small"), 0, "an entry on an offered model that is off was warned about");
    assert.equal(infos(logs, "mine", "replaces"), 0, "an entry replaced a route that is not brought");
  }));

// An id in the user's list that the CLI does not offer is ignored without a word.
test("CliHostRoutes.AnIdTheCliDoesNotOfferIsIgnoredQuietly", () =>
  withRig("hosted_echo", { settings: modelsOn("large", "gone-model"), edit: noStatus }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    assert.ok(keyed(routes, "plugin:hosted_echo/large"), keysOf(routes));
    assert.equal(keyed(routes, "plugin:hosted_echo/gone-model"), undefined, keysOf(routes));
    const logs = await engine.logTake();
    assert.equal(warns(logs, "gone-model"), 0);
    assert.equal(infos(logs, "gone-model"), 0);
  }));

// A model the refreshed list adds that the table does not name starts off, and the account offers it, unticked at the start.
test("CliHostRoutes.AModelTheRefreshedListAddsStartsOff", () =>
  withRig("hosted_echo", { edit: noStatus }, async ({ engine }) => {
    seedModels(engine, ["large", "huge"]);
    const routes = await routesOf(engine);
    assert.ok(keyed(routes, "plugin:hosted_echo/large"), keysOf(routes));
    assert.equal(keyed(routes, "plugin:hosted_echo/huge"), undefined, `a model the table does not name started on: ${keysOf(routes)}`);
    const offered = await accountModels(engine);
    assert.deepEqual(offered.models, ["large", "huge"]);
    assert.deepEqual(offered.starts_on, ["large"]);
  }));

// A model the table does not name is registered under the plugin's prefix, not a shared name.
test("CliHostRoutes.AnIdTheTableDoesNotNameTakesThePluginsPrefix", () =>
  withRig("hosted_echo", { settings: modelsOn("huge"), edit: noStatus }, async ({ engine }) => {
    seedModels(engine, ["large", "huge"]);
    const huge = keyed(await routesOf(engine), "plugin:hosted_echo/huge");
    assert.ok(huge);
    assert.equal(huge.register, "hosted_echo/huge");
    assert.equal(huge.shared_name, "");
  }));

// The account's models answer is every model offered and the offered ones the table starts on; the user's choice cuts neither.
test("CliHostRoutes.TheAccountsModelsAreEveryModelOfferedWithTheTablesStartingTicks", () =>
  withRig("hosted_echo", {
    settings: modelsOn("large"),
    edit: edits(noStatus, (facts) => setTable(facts, [modelEntry("small", "", true), modelEntry("large", "echo-large", false)])),
  }, async ({ engine }) => {
    const offered = await accountModels(engine);
    assert.deepEqual(offered.models, ["small", "large"]);
    assert.deepEqual(offered.starts_on, ["small"]);
  }));

test("CliHostRoutes.TheAccountsModelsAreTheRefreshedListWhenOneIsSaved", () =>
  withRig("hosted_echo", { edit: noStatus }, async ({ engine }) => {
    seedModels(engine, ["large", "huge"]);
    const offered = await accountModels(engine);
    assert.deepEqual(offered.models, ["large", "huge"]);
    assert.deepEqual(offered.starts_on, ["large"]);
  }));

// A table entry with no id names no model: it is skipped, and one WARN names the vendor and the missing id, however many times
// the routes are asked.
test("CliHostRoutes.ATableEntryWithNoIdIsSkippedAndToldOnce", () =>
  withRig("hosted_echo", {
    edit: edits(noStatus, (facts) => setTable(facts, [{ name: "nameless", on: true }, modelEntry("small", "", true), modelEntry("large", "echo-large", true)])),
  }, async ({ engine }) => {
    engine.logStart();
    const first = await routesOf(engine);
    const second = await routesOf(engine);
    assert.equal(first.length, 2, keysOf(first));
    assert.equal(second.length, 2, keysOf(second));
    assert.equal(warns(await engine.logTake(), "hosted_echo", "models", "id"), 1, "no single WARN named the vendor and the table entry that has no id");
  }));

// A vendor that declares no models_on setting still brings its table's ticks, with no warning about the missing setting.
test("CliHostRoutes.AVendorWithNoModelsOnSettingBringsItsTablesTicks", () =>
  withRig("hosted_echo_multi", { edit: edits(noStatus, (facts) => setTable(facts, [modelEntry("small", "", true), modelEntry("large", "echo-large", false)])) }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    assert.ok(keyed(routes, "plugin:hosted_echo_multi/small"), keysOf(routes));
    assert.equal(keyed(routes, "plugin:hosted_echo_multi/large"), undefined, keysOf(routes));
    assert.equal(warns(await engine.logTake(), "hosted_echo_multi", "models_on"), 0);
  }));

// A saved list whose members carry a name and a context stands in for the facts' models as one of strings does.
test("CliHostRoutes.ASavedListOfEntriesBringsItsModelsUnderTheirNames", () =>
  withRig("hosted_echo", { settings: modelsOn("large", "huge", "odd"), edit: noStatus }, async ({ engine }) => {
    seedModels(engine, [{ id: "large", name: "from-the-list" }, { id: "huge", name: "echo-huge", context: 4096 }, { id: "odd" }]);
    const routes = await routesOf(engine);
    const large = keyed(routes, "plugin:hosted_echo/large");
    assert.ok(large, keysOf(routes));
    assert.equal(large.register, "echo-large", "the list's name was taken over the table's");
    const huge = keyed(routes, "plugin:hosted_echo/huge");
    assert.ok(huge, `the saved list's model has no route: ${keysOf(routes)}`);
    assert.equal(huge.register, "echo-huge");
    assert.equal(huge.shared_name, "echo-huge");
    const odd = keyed(routes, "plugin:hosted_echo/odd");
    assert.ok(odd, keysOf(routes));
    assert.equal(odd.register, "hosted_echo/odd", "an entry with no name did not take the plugin's prefix");
    assert.equal(keyed(routes, "plugin:hosted_echo/small"), undefined, keysOf(routes));
    assert.deepEqual((await accountModels(engine)).models, ["large", "huge", "odd"]);
  }));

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
    assert.deepEqual(await engine.stateRead("hosted_echo", "models"), { models: [{ id: "huge", name: "echo-huge", context: 4096 }, { id: "large" }] });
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
    assert.deepEqual(await engine.stateRead("hosted_echo", "models"), { models: [{ id: "large" }, { id: "huge" }] });
  }));

// A model the translator read with its name and its context is saved with both; an entry with no id, one given twice and a name or
// a context that is not a string or a whole number above zero are left out of the entry.
test("CliHostRoutes.RefreshSavesTheNameAndTheContextTheTranslatorReads", () =>
  withRig("hosted_echo", {}, async ({ engine }) => {
    const outcome = await refreshWith(engine,
      '{"models":[{"id":"huge","name":"echo-huge","context":4096},{"name":"nameless"},{"id":"huge"},{"id":"odd","name":7,"context":-1},"plain"]}');
    assert.equal(outcome.code, "saved", outcome.detail);
    assert.equal(outcome.detail, "3");
    assert.deepEqual(await engine.stateRead("hosted_echo", "models"), { models: [{ id: "huge", name: "echo-huge", context: 4096 }, { id: "odd" }, { id: "plain" }] });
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

// ---- the registered list -----------------------------------------------------------------------------------------------------

// The routes of the vendor's list that the registry registered, as it told the vendor, are what a host session defines its
// subagents from, each with the identity of its key the registry computed: an entry the registry did not register defines none. The
// routes the vendor makes from its models are defined as before. (The library's own list of routes; the session's request file is
// the host conversation's.)
test("CliHostRoutes.TheRegisteredListDefinesTheHostsSubagents", () =>
  withRig("hosted_echo_shared", {}, async ({ engine }) => {
    probeHost(engine, "hosted_echo_shared", () => ({ ok: false, result: null, error_token: "unavailable" }));
    const answer = await engine.script(`
import * as facts from "plugin:cli_host/lib/facts.js";
import * as routes from "plugin:cli_host/lib/routes.js";
facts.configure({ plugin_id: "hosted_echo_shared", config: ${JSON.stringify(routesSetting(entry("far/a", "small", FAR, KEY_ENV), entry("far/b", "small", FAR, KEY_ENV)))} });
routes.registered([{ register: "far/a", key: "plugin:hosted_echo_shared/far/a", model: "small", base_url: "${FAR}", key_env: "${KEY_ENV}", key_id: "id-a" }]);
globalThis.bvnCase = JSON.stringify(routes.list());
`);
    assert.equal(answer.error, undefined, answer.error);
    const defined = answer.value;
    const addressed = [...new Set(defined.filter((one) => one.base_url === FAR).map((one) => one.key_id))].sort();
    assert.deepEqual(addressed, ["id-a"], `the definitions at the address are not the registered route's alone: ${JSON.stringify(defined)}`);
    assert.ok(defined.some((one) => one.model === "large"), `the routes made from the models define no subagent: ${JSON.stringify(defined)}`);
  }));

// Every route's key is the vendor's own: a route it makes from a model is keyed by the model, whatever name it is registered under,
// and an entry of its list by the entry's name, each under "plugin:<vendor>/".
test("CliHostRoutes.ARouteKeyIsThePluginsOwn", () =>
  withRig("hosted_echo", { settings: routesSetting(entry("mine", "small")), edit: noStatus }, async ({ engine }) => {
    const routes = await routesOf(engine);
    const shared = named(routes, "echo-large");
    assert.ok(shared, keysOf(routes));
    assert.equal(shared.key, "plugin:hosted_echo/large", "a made route is not keyed by its model");
    const mine = named(routes, "mine");
    assert.ok(mine, keysOf(routes));
    assert.equal(mine.key, "plugin:hosted_echo/mine");
    for (const route of routes) assert.ok(route.key.startsWith("plugin:hosted_echo/"), route.key);
  }));

// ---- the calls a route takes at once -----------------------------------------------------------------------------------------

// A vendor whose calls ride a pool of processes serves as many calls of a route at once as the library's max_sessions.
test("CliHostRoutes.APoolsRoutesTakeAsManyCallsAtOnceAsItsSessions", () =>
  withRig("hosted_echo", { librarySettings: { cli_host: { max_sessions: 3 } }, edit: noStatus }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.equal(routes.length, 2, keysOf(routes));
    for (const route of routes) assert.equal(route.concurrent_requests, 3, `${route.key} does not take max_sessions calls at once`);
  }));

// A vendor whose one process carries every call is cut neither to max_sessions nor to one call at once.
test("CliHostRoutes.ACarriedClisRoutesAreNotCutToItsSessions", () =>
  withRig("hosted_echo_host", { librarySettings: { cli_host: { max_sessions: 1 } }, edit: noStatus }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.ok(routes.length > 0, "the carried CLI brought no route");
    for (const route of routes) assert.ok(route.concurrent_requests >= 2, `${route.key} of a carried CLI was cut below its grant's max_live`);
  }));

// One CLI login may carry calls to several providers, its model ids beginning with the provider. The facts' providers table names
// each by the longest prefix a model id begins with, with the provider's number when the table gives one; a model the table does
// not name, and a route at an address of its own, name no provider.
test("CliHostRoutes.ARouteNamesTheProviderItsModelsCallsEndAt", () =>
  withRig("hosted_echo", {
    settings: routesSetting(entry("addressed", "ollama-cloud/glm", FAR)),
    edit: edits(noStatus, (facts) => {
      facts.route_address = { api_style: "chat_completions" };
      setTable(facts, [modelEntry("ollama-cloud/glm", "", true), modelEntry("ollama-cloud/turbo/qwen", "", true), modelEntry("zai/glm", "", true), modelEntry("large", "echo-large", true)]);
      facts.providers = [
        { model_prefix: "ollama-cloud/", provider: "ollama.com", at_once: 6 },
        { model_prefix: "ollama-cloud/turbo/", provider: "turbo.ollama.com" },
        { model_prefix: "zai/", provider: "api.z.ai", at_once: 9 },
      ];
    }),
  }, async ({ engine }) => {
    const routes = await routesOf(engine);
    const ollama = keyed(routes, "plugin:hosted_echo/ollama-cloud/glm");
    const turbo = keyed(routes, "plugin:hosted_echo/ollama-cloud/turbo/qwen");
    const zai = keyed(routes, "plugin:hosted_echo/zai/glm");
    const own = keyed(routes, "plugin:hosted_echo/large");
    const addressed = keyed(routes, "plugin:hosted_echo/addressed");
    for (const one of [ollama, turbo, zai, own, addressed]) assert.ok(one, keysOf(routes));
    assert.equal(ollama.service, "ollama.com");
    assert.equal(ollama.service_at_once, 6);
    assert.equal(turbo.service, "turbo.ollama.com", "a shorter prefix won over the longest");
    assert.equal(turbo.service_at_once, 0, "a provider the table gives no number came with one");
    assert.equal(zai.service, "api.z.ai");
    assert.equal(zai.service_at_once, 9);
    assert.equal(own.service, "", "a model the table does not name was given a provider");
    assert.equal(own.service_at_once, 0);
    assert.equal(addressed.service, "", "a route at an address of its own named a provider other than its address's");
  }));

// ---- the keys of the routes list ---------------------------------------------------------------------------------------------

// An entry whose key would be the key of a route the vendor makes from a model is not brought: the made route keeps its key alone,
// every key is brought once, and one WARN names the made route and the key.
test("CliHostRoutes.AnEntryKeyedAsAMadeRouteIsRefusedAndWarned", () =>
  withRig("hosted_echo_shared", {
    settings: routesSetting(entry("small", "large", FAR, KEY_ENV)),
    edit: edits(noStatus, (facts) => setTable(facts, [modelEntry("small", "shared-small", true), modelEntry("large", "", true)])),
  }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    assert.equal(new Set(routes.map((route) => route.key)).size, routes.length, `two routes share a key: ${keysOf(routes)}`);
    assert.equal(named(routes, "small"), undefined, `an entry keyed as a made route was brought: ${keysOf(routes)}`);
    const made = keyed(routes, "plugin:hosted_echo_shared/small");
    assert.ok(made, keysOf(routes));
    assert.equal(made.register, "shared-small", "the made route lost its key to the entry");
    assert.equal(warns(await engine.logTake(), "shared-small", "plugin:hosted_echo_shared/small"), 1);
  }));

// ---- the program the status command runs -------------------------------------------------------------------------------------

// The program found for the probe is the program its commands run and the routes it checks name. (Where the host finds it, by the
// setting's hint, is the host's rule; the library asks with the hint, see AHintThatIsNoFileIsNotAnInstalledProgram.)
test("CliHostRoutes.TheStatusCommandRunsTheProgramTheSettingFinds", () =>
  withRig("hosted_echo", { settings: { program: "/opt/echo/echo_cli" }, edit: noListing, programs: { echo_cli: "/opt/echo/echo_cli" } }, async ({ engine }) => {
    const { routes, child } = await routesWithStatus(engine, SUBSCRIBED);
    assert.equal(child.program, "/opt/echo/echo_cli", "the status command did not run the program the vendor's setting finds");
    assert.equal(routes.length, 2, keysOf(routes));
    for (const route of routes) {
      assert.ok(route.checked, route.key);
      assert.equal(route.program, "/opt/echo/echo_cli", route.key);
    }
  }));

// ---- a CLI that writes its efforts into its model ids ------------------------------------------------------------------------

/** The facts of a CLI whose modes take no effort word and whose model ids end with the effort they run at: three ids of the shared
 *  name "big", ticked, and the suffix of each effort. It names no effort words of its own. */
const effortsInIds = (facts) => {
  noStatus(facts);
  delete facts.effort;
  for (const mode of Object.values(facts.modes)) mode.takes_effort = false;
  setTable(facts, [modelEntry("big-low", "big", true), modelEntry("big-medium", "big", true), modelEntry("big-high", "big", true)]);
  facts.effort_in_model_id = { low: "-low", medium: "-medium", high: "-high" };
};

// A CLI that writes its efforts into its model ids offers the efforts its suffixes name.
test("CliHostRoutes.ACliThatWritesEffortsIntoItsIdsOffersThoseEfforts", () =>
  withRig("hosted_echo", { edit: effortsInIds }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.equal(routes.length, 1, `three ids of one shared name brought other than one route: ${keysOf(routes)}`);
    const big = named(routes, "big");
    assert.ok(big, keysOf(routes));
    assert.deepEqual([...big.efforts].sort(), ["high", "low", "medium"], "the route does not offer the efforts the ids' suffixes name");
  }));

// An entry whose effort is one the ids' suffixes name is sound, though the CLI's modes take no effort word; an effort no suffix names
// is still warned about.
test("CliHostRoutes.ARouteEntryEffortOfAnIdSuffixIsNoWarning", () =>
  withRig("hosted_echo", {
    settings: routesSetting({ ...entry("mine-high", "big-low"), effort: "high" }, { ...entry("mine-extreme", "big-low"), effort: "extreme" }),
    edit: effortsInIds,
  }, async ({ engine }) => {
    engine.logStart();
    const routes = await routesOf(engine);
    assert.ok(named(routes, "mine-high"), keysOf(routes));
    assert.ok(named(routes, "mine-extreme"), keysOf(routes));
    const logs = await engine.logTake();
    assert.equal(warns(logs, "mine-high", "effort"), 0, "an effort one of the ids' suffixes names was warned about");
    assert.equal(warns(logs, "mine-extreme", "effort"), 1, "an effort no suffix names went unwarned");
  }));

// ---- the plans a model needs, and the lapses a call or a status found --------------------------------------------------------

/** When the lapses the cases seed were first recorded: 2025-10-20 22:40 UTC. */
const LAPSED_SINCE = 1761000000000;
const statusOfPlan = (plan) => JSON.stringify({ logged_in: true, subscription: true, method: "subscription", plan });
const planned = (one, ...plans) => ({ ...one, plans });
const SMALL = "plugin:hosted_echo/small";
const LARGE = "plugin:hosted_echo/large";
const FREE = "plugin:hosted_echo/free";

/** The facts with two plans (gold and silver), the words a CLI says when one lapses, and three models that start on: small needs
 *  gold, large needs silver, free needs no plan. The status command stays. */
const plannedFacts = (facts) => {
  noListing(facts);
  facts.plans = [{ id: "gold", name: "Gold" }, { id: "silver", name: "Silver" }];
  facts.lapse_words = ["plan has lapsed"];
  setTable(facts, [planned(modelEntry("small", "", true), "gold"), planned(modelEntry("large", "", true), "silver"), modelEntry("free", "", true)]);
};
const plannedUnchecked = edits(plannedFacts, noStatus);

/** The state the plugin keeps its lapses in, holding a lapse of each of @p plans first recorded at LAPSED_SINCE. */
const lapseState = (...plans) => ({
  lapsed: Object.fromEntries(plans.map((plan) => [plan, { since_ms: LAPSED_SINCE, by: "call", words: "Your plan has lapsed" }])),
});
const seedLapses = (engine, ...plans) => engine.stateSeed("hosted_echo", "plans", lapseState(...plans));
/** The lapses hosted_echo's state holds now, by plan id. */
const lapsesHeld = async (engine) => (await engine.stateRead("hosted_echo", "plans"))?.lapsed ?? {};

// A model that names no plan needs none: whichever plans have lapsed, its route is brought.
test("CliHostRoutes.AModelWithNoPlansIsNeverTurnedOffByALapse", () =>
  withRig("hosted_echo", { edit: plannedUnchecked }, async ({ engine }) => {
    seedLapses(engine, "gold", "silver");
    assert.deepEqual([...keySet(await routesOf(engine))], [FREE]);
  }));

// A plan that has lapsed turns off the models that name it and no other.
test("CliHostRoutes.ALapsedPlanTurnsOffTheModelsOnlyItCovered", () =>
  withRig("hosted_echo", { edit: plannedUnchecked }, async ({ engine }) => {
    seedLapses(engine, "gold");
    assert.deepEqual([...keySet(await routesOf(engine))].sort(), [LARGE, FREE].sort());
  }));

// A model that names two plans stays while either one has not lapsed, and goes off once both have.
test("CliHostRoutes.AModelIsOffOnlyWhenEveryPlanItNamesHasLapsed", async (t) => {
  for (const [name, lapsed, brought] of [["OnePlanLapsed", ["gold"], true], ["BothPlansLapsed", ["gold", "silver"], false]]) {
    await t.test(name, () =>
      withRig("hosted_echo", {
        edit: edits(plannedUnchecked, (facts) => setTable(facts, [planned(modelEntry("small", "", true), "gold", "silver"), modelEntry("free", "", true)])),
      }, async ({ engine }) => {
        seedLapses(engine, ...lapsed);
        const keys = keySet(await routesOf(engine));
        assert.equal(keys.has(SMALL), brought, "the model naming two plans is wrong");
        assert.ok(keys.has(FREE), "the model with no plan was turned off");
      }));
  }
});

// With "Allow pay as you go" ticked a model whose plan lapsed is brought back, checked as the login was read and no longer prepaid;
// a model another plan covers keeps its prepaid rank.
test("CliHostRoutes.WithPayAsYouGoOnALapsedModelIsBroughtMetered", () =>
  withRig("hosted_echo", { settings: { allow_pay_as_you_go: true }, edit: plannedFacts }, async ({ engine }) => {
    seedLapses(engine, "gold");
    const { routes } = await routesWithStatus(engine, SUBSCRIBED);
    const small = keyed(routes, SMALL);
    assert.ok(small, `a lapsed model was not brought back with pay as you go on: ${keysOf(routes)}`);
    assert.ok(small.checked);
    assert.equal(small.prepaid, false, "a model brought back on pay as you go is still ranked prepaid");
    assert.ok(keyed(routes, LARGE)?.prepaid, "a model its plan still covers lost its prepaid rank");
  }));

// The models a lapse leaves covered keep the verdict the status gave, and the lapsed one is not brought at all.
test("CliHostRoutes.ACoveredModelKeepsTheStatusPrepaidVerdict", () =>
  withRig("hosted_echo", { edit: plannedFacts }, async ({ engine }) => {
    seedLapses(engine, "gold");
    const { routes } = await routesWithStatus(engine, SUBSCRIBED);
    assert.deepEqual([...keySet(routes)].sort(), [LARGE, FREE].sort());
    for (const key of [LARGE, FREE]) {
      const covered = keyed(routes, key);
      assert.ok(covered.checked, key);
      assert.ok(covered.prepaid, `${key} lost the prepaid verdict of the status`);
    }
  }));

// A status that names the plan a lapse was recorded for says the plan is held again: the lapse is forgotten, in the state as well.
test("CliHostRoutes.AStatusNamingAPlanHeldClearsItsLapse", () =>
  withRig("hosted_echo", {
    edit: edits(plannedFacts, (facts) => {
      facts.plans = [{ id: "gold", name: "Gold" }];
      setTable(facts, [planned(modelEntry("small", "", true), "gold"), modelEntry("large", "", true)]);
    }),
  }, async ({ engine }) => {
    seedLapses(engine, "gold");
    const { routes } = await routesWithStatus(engine, statusOfPlan("gold"));
    assert.ok(keyed(routes, SMALL), keysOf(routes));
    assert.deepEqual(await lapsesHeld(engine), {}, "the lapse of a plan the status names held is still in the state");
  }));

// A status that names one plan says the others are not held: each other plan of the table is lapsed, in the state as well.
test("CliHostRoutes.AStatusNamingAnotherPlanLapsesTheOnesItDoesNotName", () =>
  withRig("hosted_echo", { edit: plannedFacts }, async ({ engine }) => {
    const { routes } = await routesWithStatus(engine, statusOfPlan("silver"));
    assert.deepEqual([...keySet(routes)].sort(), [LARGE, FREE].sort());
    const held = await lapsesHeld(engine);
    assert.deepEqual(Object.keys(held), ["gold"]);
    assert.equal(held.gold.by, "status");
  }));

// A plan word the table does not name changes nothing: the lapses stay, and one WARN names the vendor and the word however many
// times the routes are asked.
test("CliHostRoutes.AStatusPlanTheTableDoesNotNameChangesNothingAndIsToldOnce", () =>
  withRig("hosted_echo", { edit: plannedFacts }, async ({ engine }) => {
    seedLapses(engine, "gold");
    engine.logStart();
    for (let ask = 1; ask <= 2; ask += 1) {
      const { routes } = await routesWithStatus(engine, statusOfPlan("platinum"));
      assert.deepEqual([...keySet(routes)].sort(), [LARGE, FREE].sort(), `ask ${ask}`);
    }
    assert.deepEqual(Object.keys(await lapsesHeld(engine)), ["gold"]);
    assert.equal(warns(await engine.logTake(), "hosted_echo", "platinum"), 1, "the unknown plan word was not told once");
  }));

// With "Allow pay as you go" ticked an API-key login is taken: the routes are brought, checked and not prepaid.
test("CliHostRoutes.AnApiKeyLoginRegistersMeteredWithPayAsYouGoOn", () =>
  withRig("hosted_echo", { settings: { allow_pay_as_you_go: true } }, async ({ engine }) => {
    const { routes } = await routesWithStatus(engine, API_KEY);
    assert.equal(routes.length, 2, `an API-key login brought no route with pay as you go on: ${keysOf(routes)}`);
    for (const route of routes) {
      assert.ok(route.checked, `${route.key} is unchecked though its login was read`);
      assert.equal(route.prepaid, false, `${route.key} is prepaid though its login is an API key`);
    }
  }));

/** The `lapsed` list the account answers its models ask with, for the settings @p settings and a lapse of gold. */
async function lapsedAnswer(settings) {
  return withRig("hosted_echo", { settings, edit: plannedUnchecked }, async ({ engine }) => {
    seedLapses(engine, "gold");
    return (await accountModels(engine)).lapsed;
  });
}

// The account's models answer names each model a lapse reached, with the plans it names, when the lapse was first recorded, what
// recorded it, and whether pay as you go brought it back metered.
test("CliHostRoutes.TheAccountsModelsNameEachLapsedModelAndItsPlans", async () => {
  const off = await lapsedAnswer({});
  assert.ok(Array.isArray(off) && off.length === 1, `the models answer lacks the lapsed model: ${JSON.stringify(off)}`);
  assert.equal(off[0].model, "small");
  assert.deepEqual(off[0].plans, ["gold"]);
  assert.equal(off[0].since_ms, LAPSED_SINCE);
  assert.equal(off[0].by, "call");
  assert.equal(off[0].metered, false);
  const metered = await lapsedAnswer({ allow_pay_as_you_go: true });
  assert.ok(Array.isArray(metered) && metered.length === 1, JSON.stringify(metered));
  assert.equal(metered[0].model, "small");
  assert.equal(metered[0].metered, true);
});

// The account's forget_lapses ask drops every lapse the plugin holds: its state names none and the models they turned off are
// brought again.
test("CliHostRoutes.ForgetLapsesForgetsEveryLapse", () =>
  withRig("hosted_echo", { edit: plannedUnchecked }, async ({ engine }) => {
    seedLapses(engine, "gold", "silver");
    await engine.ask("account", "forget_lapses", {});
    assert.deepEqual(await lapsesHeld(engine), {}, "a lapse survived the ask");
    assert.deepEqual([...keySet(await routesOf(engine))].sort(), [SMALL, LARGE, FREE].sort());
  }));

// A login whose window opened is the user fixing the account: every lapse is forgotten when its console opens.
test("CliHostRoutes.ALoginThatOpenedForgetsTheLapses", () =>
  withRig("hosted_echo", { edit: plannedUnchecked }, async ({ engine }) => {
    seedLapses(engine, "gold", "silver");
    let closeWindow = null;
    engine.onExit("console", (frame) => {
      if (frame.op === "start") return { ok: true, reason: "" };
      return new Promise((resolve) => { closeWindow = () => resolve({}); engine.poke(); });
    });
    const login = engine.ask("account", "login", { login_id: await engine.mintLogin() });
    await engine.changed(() => closeWindow !== null, "the login's console never opened");
    closeWindow();
    const outcome = (await login).body;
    assert.equal(outcome.code, "login_opened", outcome.detail);
    assert.deepEqual(await lapsesHeld(engine), {}, "a login that opened left the lapses in the state");
  }));

// The status command keeps the names the facts keep out of the secret-name scrub (env.keep): a CLI that keeps its own login in an
// inherited variable with a secret-like name reads as logged in.
test("CliHostRoutes.TheStatusCommandKeepsTheNamesTheFactsKeep", () =>
  withRig("hosted_echo", {}, async ({ engine }) => {
    const { child } = await routesWithStatus(engine, SUBSCRIBED);
    assert.ok(child.envKeep.includes("ECHO_TOKEN"), `the status command dropped the names the facts keep from the scrub: ${JSON.stringify(child.envKeep)}`);
  }));

// The account's status notice is a list of key parts: the vendor's own, then one for the lapse naming the plan by its name and the
// day it was first recorded, under the key of what recorded it.
test("CliHostRoutes.TheAccountStatusNoticeNamesALapse", () =>
  withRig("hosted_echo", { edit: plannedUnchecked }, async ({ engine }) => {
    seedLapses(engine, "gold");
    const notice = (await engine.ask("account", "status", { wait_ms: 5000 })).body.notice;
    assert.deepEqual(notice, [
      { key: "web_hosted_echo__notice" },
      { key: "web_cli_host__plan_lapsed_call_fmt", fill: { plan: "Gold", day: "2025-10-20" } },
    ]);
  }));

// A lapse with no known day is its own key, which names no day.
test("CliHostRoutes.ALapseWithNoKnownDayIsItsOwnNoticeKey", () =>
  withRig("hosted_echo", { edit: plannedUnchecked }, async ({ engine }) => {
    engine.stateSeed("hosted_echo", "plans", { lapsed: { gold: { since_ms: 0, by: "status", words: "" } } });
    const notice = (await engine.ask("account", "status", { wait_ms: 5000 })).body.notice;
    assert.deepEqual(notice, [
      { key: "web_hosted_echo__notice" },
      { key: "web_cli_host__plan_lapsed_status_no_day_fmt", fill: { plan: "Gold" } },
    ]);
  }));

// ---- what the account's status says of its name, its notice and its state ----------------------------------------------------

// The display name is the key of the plugin's pack; the notice has the vendor's own key when its facts say it has one, and no
// lapse part when none lapsed.
test("CliHostRoutes.TheStatusAnswersItsNameAndItsNoticeAsKeys", () =>
  withRig("hosted_echo", { edit: noStatus }, async ({ engine }) => {
    const status = (await engine.ask("account", "status", {})).body;
    assert.equal(status.display_name, "web_hosted_echo__display_name");
    assert.deepEqual(status.notice, [{ key: "web_hosted_echo__notice" }]);
  }));

// A vendor whose facts say no notice has no vendor part.
test("CliHostRoutes.AVendorWithNoNoticeAnswersNoNoticePart", () =>
  withRig("hosted_echo", { edit: edits(noStatus, (facts) => { facts.notice = false; }) }, async ({ engine }) => {
    const status = (await engine.ask("account", "status", {})).body;
    assert.deepEqual(status.notice, []);
  }));

/** The state the account's status answers now. */
const stateOf = async (engine) => (await engine.ask("account", "status", {})).body.state;

// The state is unchecked until a routes ask read the login, and then the verdict that ask came to.
test("CliHostRoutes.TheStatusStateIsUncheckedBeforeAnyRoutesAsk", () =>
  withRig("hosted_echo", {}, async ({ engine }) => {
    assert.equal(await stateOf(engine), "unchecked");
  }));

for (const [name, printed, state] of [
  ["Ready", SUBSCRIBED, "ready"],
  ["LoggedOut", LOGGED_OUT, "logged_out"],
  ["NotSubscription", API_KEY, "not_subscription"],
]) {
  test(`CliHostRoutes.TheStatusStateIs${name}AfterTheRoutesAskReadTheLogin`, () =>
    withRig("hosted_echo", {}, async ({ engine }) => {
      await routesWithStatus(engine, printed);
      assert.equal(await stateOf(engine), state);
    }));
}

test("CliHostRoutes.TheStatusStateIsNotInstalledWhenTheProgramIsNowhere", () =>
  withRig("hosted_echo", { programs: {} }, async ({ engine }) => {
    await routesOf(engine);
    assert.equal(await stateOf(engine), "not_installed");
  }));

test("CliHostRoutes.TheStatusStateIsProgramMovedWhenTheProgramIsNotTheOnePinned", () =>
  withRig("hosted_echo", { pinnedPrograms: { echo_cli: "/elsewhere/not_the_program" } }, async ({ engine }) => {
    await routesOf(engine);
    assert.equal(await stateOf(engine), "program_moved");
  }));

test("CliHostRoutes.TheStatusStateIsNoModeWhenNoModeIsProven", () =>
  withRig("hosted_echo", { edit: (facts) => { for (const mode of Object.values(facts.modes)) mode.served = "unproven"; } }, async ({ engine }) => {
    await routesOf(engine);
    assert.equal(await stateOf(engine), "no_mode");
  }));

// ---- what a route says of its setting, its declined setting and its label ----------------------------------------------------

// An entry of the routes list says the setting that holds it, an empty label, and no notice of its own; a route made from a model
// names no setting, and every route answers an empty label.
test("CliHostRoutes.AnEntryOfTheRoutesListDeclaresItsSetting", () =>
  withRig("hosted_echo", { settings: routesSetting(entry("mine", "large")), edit: noStatus }, async ({ engine }) => {
    const routes = await routesOf(engine);
    const mine = named(routes, "mine");
    assert.ok(mine, keysOf(routes));
    assert.equal(mine.setting, "routes");
    const made = keyed(routes, "plugin:hosted_echo/small");
    assert.ok(made, keysOf(routes));
    assert.ok(!("setting" in made), `a route made from a model names a setting: ${made.setting}`);
    for (const one of routes) {
      assert.equal(one.label, "", `${one.key} answers a label`);
      assert.ok(!("notice" in one), `${one.key} still answers a notice`);
    }
  }));

// A declined setting is answered only by an entry that offers the import, and only by a vendor whose settings hold that list.
test("CliHostRoutes.AnEntryThatOffersTheImportDeclaresWhereDeclinedImportsAreKept", () =>
  withRig("hosted_echo_shared", {
    settings: routesSetting(entry("far-pass", "small", FAR, KEY_ENV), standIn(entry("far-stand", "large", FAR, KEY_ENV)), entry("near", "small")),
    edit: noStatus,
  }, async ({ engine }) => {
    const routes = await routesOf(engine);
    const pass = named(routes, "far-pass");
    assert.ok(pass, keysOf(routes));
    assert.equal(pass.offers_import, true);
    assert.equal(pass.declined_setting, "native_declined");
    for (const register of ["far-stand", "near"]) {
      const one = named(routes, register);
      assert.ok(one, keysOf(routes));
      assert.ok(!("declined_setting" in one), `${register} names a declined setting though it offers no import`);
    }
    for (const one of routes.filter((route) => !route.register.includes("far") && route.register !== "near")) {
      assert.ok(!("declined_setting" in one), `a route made from a model names a declined setting: ${one.key}`);
    }
  }));

test("CliHostRoutes.AVendorWhoseSettingsHoldNoDeclinedListDeclaresNone", () =>
  withRig("hosted_echo_host", { settings: routesSetting(entry("far-pass", "small", FAR, KEY_ENV)), edit: noStatus }, async ({ engine }) => {
    const pass = named(await routesOf(engine), "far-pass");
    assert.ok(pass);
    assert.equal(pass.offers_import, true);
    assert.ok(!("declined_setting" in pass), `a declined setting was named though the vendor holds none: ${pass.declined_setting}`);
  }));

// An entry of the routes list with an address is never turned off by a plan, and ranks metered whatever the login is; an entry with
// no address runs on the CLI's own login and follows the plan of its model.
test("CliHostRoutes.ARouteEntryWithAnAddressIsNeverTurnedOffByAPlan", () =>
  withRig("hosted_echo", {
    settings: routesSetting(entry("far", "small", FAR), entry("mine", "small")),
    edit: edits(plannedFacts, (facts) => { facts.route_address = { api_style: "chat_completions", path: "/chat/completions" }; }),
  }, async ({ engine }) => {
    seedLapses(engine, "gold");
    const { routes } = await routesWithStatus(engine, SUBSCRIBED);
    const far = named(routes, "far");
    assert.ok(far, `the entry with an address was turned off by a plan: ${keysOf(routes)}`);
    assert.equal(far.base_url, FAR);
    assert.equal(far.prepaid, false, "a route at an address of its own is ranked prepaid");
    assert.equal(named(routes, "mine"), undefined, `the entry on the CLI's own login was brought though its model's plan lapsed: ${keysOf(routes)}`);
    assert.equal(keyed(routes, SMALL), undefined, keysOf(routes));
  }));

// ---- what a route entry says -------------------------------------------------------------------------------------------------

// The library answers a routes ask with entries that say nothing of leading a compose from outside: that was the retired slot's
// word, and Beethoven's own coordinator is built for every route.
test("CliHostRoutes.ARouteEntryCarriesNoWordOfCoordinatingOrDelegating", () =>
  withRig("hosted_echo", { edit: noStatus }, async ({ engine }) => {
    const routes = await routesOf(engine);
    assert.ok(routes.length > 0);
    for (const one of routes) {
      for (const word of ["coordinates", "coordinates_reason", "delegate"]) assert.ok(!(word in one), `a route entry still carries ${word}: ${JSON.stringify(one)}`);
    }
  }));
