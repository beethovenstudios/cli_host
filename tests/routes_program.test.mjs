// The library's routes: what the probe finds of a vendor's program and its login, which routes the vendor brings and how far each
// is checked, the model list it keeps, the usage windows its CLI prints, the rules of the vendor's own routes list, the import
// target of a route, and the plans a model needs. Each case loads the library and a vendor fixture into the run mode and asks the
// routes (the registry's load) or the account (the panels); a short command the library runs is a scripted child the case ends.
// SPDX-License-Identifier: Apache-2.0
// This file holds the cases of: the verdicts; the program the probe looks for: the library's side of a pin and a hint; the account; the model list; the models that are on.

import { test } from "node:test";
import assert from "node:assert/strict";
import { loadVendor, provenFacts, turn, vendorFacts } from "./cli_server.mjs";

/** What hosted_echo's status command prints: logged in on a subscription, logged out, logged in with an API key. */
const SUBSCRIBED = '{"logged_in":true,"subscription":true,"method":"subscription"}';

const LOGGED_OUT = '{"logged_in":false,"subscription":false,"method":""}';

const API_KEY = '{"logged_in":true,"subscription":false,"method":"api_key"}';

// ---- facts and settings editors ----------------------------------------------------------------------------------------------

const noListing = (facts) => { facts.list_models_args = []; };

const noStatusCommand = (facts) => { facts.status_args = []; };

const noStatus = (facts) => { noStatusCommand(facts); noListing(facts); };

const edits = (...fns) => (facts) => { for (const fn of fns) fn(facts); };

const modelEntry = (id, name, on) => ({ id, ...(name ? { name } : {}), ...(on ? { on: true } : {}) });

const setTable = (facts, entries) => { facts.models = entries; };

const everyMode = (facts, served) => { for (const mode of Object.values(facts.modes)) mode.served = served; };

const entry = (register, model, address = "", keyEnv = "") => ({ register, model, ...(address ? { base_url: address } : {}), ...(keyEnv ? { api_key_env: keyEnv } : {}) });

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
