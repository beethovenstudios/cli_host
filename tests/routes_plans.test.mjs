// The library's routes: what the probe finds of a vendor's program and its login, which routes the vendor brings and how far each
// is checked, the model list it keeps, the usage windows its CLI prints, the rules of the vendor's own routes list, the import
// target of a route, and the plans a model needs. Each case loads the library and a vendor fixture into the run mode and asks the
// routes (the registry's load) or the account (the panels); a short command the library runs is a scripted child the case ends.
// SPDX-License-Identifier: Apache-2.0
// This file holds the cases of: the registered list; the calls a route takes at once; the keys of the routes list; the program the status command runs; a CLI that writes its efforts into its model ids; the plans a model needs, and the lapses a call or a status found; what the account's status says of its name, its notice and its state; what a route says of its setting and its label; what a route entry says.

import { test } from "node:test";
import assert from "node:assert/strict";
import { loadVendor, provenFacts, turn, vendorFacts } from "./cli_server.mjs";
import { makeWorld, play, withLoginFile, withStatusCommand } from "./module_world.mjs";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FAR = "http://127.0.0.1:1/";

const KEY_ENV = "BVN_ROUTE_KEY";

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

const entry = (register, model, address = "", keyEnv = "") => ({ register, model, ...(address ? { base_url: address } : {}), ...(keyEnv ? { api_key_env: keyEnv } : {}) });

const standIn = (one) => ({ ...one, stand_in: true });

const routesSetting = (...entries) => ({ routes: entries });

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

const keySet = (routes) => new Set(routes.map((route) => route.key));

/** How many lines of @p logs at @p level hold every one of @p words. */
const holding = (logs, level, words) => logs.filter((line) => line.includes(`[${level}`) && words.every((word) => line.includes(word))).length;

const warns = (logs, ...words) => holding(logs, "WARN ", words);

/** The account's models answer: { models, starts_on, lapsed }. */
const accountModels = async (engine) => (await engine.ask("account", "models", { wait_ms: 5000 })).body;

// ---- the registered list -----------------------------------------------------------------------------------------------------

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

// The status command keeps the names the facts keep out of the secret-name scrub (env.keep): a CLI that keeps its own login in an
// inherited variable with a secret-like name reads as logged in.
test("CliHostRoutes.TheStatusCommandKeepsTheNamesTheFactsKeep", () =>
  withRig("hosted_echo", {}, async ({ engine }) => {
    const { child } = await routesWithStatus(engine, SUBSCRIBED);
    assert.ok(child.envKeep.includes("ECHO_TOKEN"), `the status command dropped the names the facts keep from the scrub: ${JSON.stringify(child.envKeep)}`);
  }));

// ---- what the account's status says of its name, its notice and its state ----------------------------------------------------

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

// ---- a program nowhere: the status says so by itself ----------------------------------------------------------------------------

/** Where a program installed after the case began is found: the vendor's program setting names it, and no program is pinned to a path. */
const INSTALLED_AT = "/opt/echo/echo_cli";

/** The facts of a vendor none of whose modes is proven. */
const nothingProven = (facts) => { for (const mode of Object.values(facts.modes)) mode.served = "unproven"; };

// The status looks for the program itself: with the program nowhere and no routes ask made, it answers not_installed.
test("CliHostRoutes.TheStatusOfAProgramNowhereIsNotInstalledBeforeAnyRoutesAsk", () =>
  withRig("hosted_echo", { programs: {} }, async ({ engine }) => {
    const status = (await engine.ask("account", "status", {})).body;
    assert.equal(status.state, "not_installed", "the status did not look for its program");
  }));

// A vendor whose routes ask stops at no_mode never looks for its program there: the status still says the program is not installed.
test("CliHostRoutes.TheStatusIsNotInstalledWhereTheRoutesAskStoppedAtNoMode", () =>
  withRig("hosted_echo", { programs: {}, edit: nothingProven }, async ({ engine }) => {
    await routesOf(engine);
    assert.equal(await stateOf(engine), "not_installed", "the status answered the routes ask's no_mode for a program that is nowhere");
  }));

/**
 * The host's module ops of a script that runs the probe in the plugin's module world on hosted_echo's facts: the facts file, an
 * empty plan state, the installer started, and `process.locate` answering nothing the first time it is asked and @p INSTALLED_AT
 * every time after (the program is installed between the first look and the second). Answers what was asked.
 */
function programAppearsAfterTheFirstLook(engine) {
  const seen = { locate: [], other: [] };
  const ok = (result = {}) => ({ ok: true, result, error_token: "" });
  engine.onExit("module_op", (frame) => {
    switch (frame.op) {
      case "asset.read": return ok({ text: provenFacts("hosted_echo") });
      case "folder.state_read": return ok({ value: null });
      case "installer.run": return ok();
      case "process.locate":
        seen.locate.push(frame.args);
        return ok({ path: seen.locate.length === 1 ? "" : INSTALLED_AT });
      default: seen.other.push(frame.op); return { ok: false, result: null, error_token: "unavailable" };
    }
  });
  return seen;
}

/** The state the status answers in a script (or why it threw), as a function of the module world. */
const SCRIPT_PROLOGUE = `
import * as facts from "plugin:cli_host/lib/facts.js";
import * as probe from "plugin:cli_host/lib/probe.js";
import * as hold from "plugin:cli_host/lib/hold.js";
import * as reactor from "plugin:cli_host/lib/reactor.js";
facts.configure({ plugin_id: "hosted_echo", config: {} });
const stateNow = async () => {
  try {
    return (await probe.status({})).state;
  } catch (failure) {
    return "threw: " + String(failure && (failure.error || failure.message) || failure);
  }
};
`;

// A program installed by hand is seen at the next routes ask: the status remembers that the program is nowhere and does not look again
// of itself; the routes ask clears what it remembered, looks, and finds the program.
test("CliHostRoutes.AProgramInstalledByHandIsSeenAtTheNextRoutesAsk", () =>
  withRig("hosted_echo", { programs: {}, edit: noStatus }, async ({ engine }) => {
    const seen = programAppearsAfterTheFirstLook(engine);
    const answer = await engine.script(`${SCRIPT_PROLOGUE}
const states = [await stateNow(), await stateNow()];
let routesFailed = "";
try {
  await probe.routes({ params: { wait_ms: 0 } });
} catch (failure) {
  routesFailed = String(failure && (failure.error || failure.message) || failure);
}
states.push(await stateNow());
globalThis.bvnCase = JSON.stringify({ states, routesFailed });
`);
    assert.equal(answer.error, undefined, answer.error);
    const { states } = answer.value;
    assert.equal(states[0], "not_installed", "the status did not look for its program");
    assert.equal(states[1], "not_installed", "the remembered answer was looked up again with no routes ask");
    assert.ok(!String(states[2]).startsWith("threw"), `the status could not be read: ${JSON.stringify(answer.value)}`);
    assert.notEqual(states[2], "not_installed", `the routes ask did not clear the remembered answer: ${JSON.stringify(answer.value)}`);
    assert.equal(seen.locate.length, 2, "the program was looked for other than once by the status and once by the routes ask");
  }));

// ---- what a route says of its setting and its label ----------------------------------------------------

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

// The engine's consent book keeps a declined import, so no route names a setting for it, whatever the vendor's settings hold.
test("CliHostRoutes.NoRouteNamesWhereDeclinedImportsAreKept", () =>
  withRig("hosted_echo_shared", {
    settings: routesSetting(entry("far-pass", "small", FAR, KEY_ENV), entry("near", "small")),
    edit: noStatus,
  }, async ({ engine }) => {
    const routes = await routesOf(engine);
    const pass = named(routes, "far-pass");
    assert.ok(pass, keysOf(routes));
    assert.equal(pass.offers_import, true);
    for (const one of routes) {
      assert.ok(!("declined_setting" in one), `${one.key} names a declined setting: ${one.declined_setting}`);
    }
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

// ---- a login file: a plugin with no status command reads logged out while its file is absent ---------------------------------------------

/** An engine with hosted_echo loaded and the module world's host answering for it; @p world are the host's options. */
async function withModuleWorld(edit, world, body) {
  const vendor = await loadVendor("hosted_echo", { edit });
  try {
    return await body(vendor.engine, makeWorld(vendor.engine, { edit, ...world }));
  } finally {
    vendor.engine.stop();
  }
}

/** The state the account shows and how the routes of an ask came (checked or not), after the routes ask in @p body's script. */
const AFTER_ROUTES = `
const routes = await routesAsk();
globalThis.bvnCase = JSON.stringify({ state: probe.summary().state, routes: routes.routes.map((one) => ({ checked: one.checked })) });
`;

// No status command and a login file whose link the grant names: the file absent reads logged out, and the routes are still brought, unchecked,
// exactly as they are with no status command today; only the state word changes. The presence is asked of the link the facts name.
test("CliHostRoutes.AnAbsentLoginFileReadsLoggedOutAndTheRoutesAreStillBroughtUnchecked", () =>
  withModuleWorld(withLoginFile, { present: false }, async (engine, world) => {
    const value = await play(engine, AFTER_ROUTES);
    assert.deepEqual(world.argsOf("folder.home_present"), [{ link: "login" }]);
    assert.equal(value.state, "logged_out");
    assert.ok(value.routes.length > 0, "a logged out plugin with a login file brought no route");
    assert.ok(value.routes.every((one) => one.checked === false), "the routes were checked on the strength of an absent file");
  }));

// A file that is there proves nothing (a token can have expired), and a refusal of the ask is not a finding: both read as today, unchecked.
for (const [name, present] of [["APresentLoginFile", true], ["ARefusedPresenceAsk", "refuse"]]) {
  test(`CliHostRoutes.${name}LeavesTheStateUnchecked`, () =>
    withModuleWorld(withLoginFile, { present }, async (engine, world) => {
      const value = await play(engine, AFTER_ROUTES);
      assert.equal(world.argsOf("folder.home_present").length, 1, "the file was not asked about");
      assert.equal(value.state, "unchecked");
      assert.ok(value.routes.length > 0);
    }));
}

// A named status command always wins: the file is not asked about, and the command's reading is the state.
test("CliHostRoutes.ANamedStatusCommandWinsOverTheLoginFile", () =>
  withModuleWorld((facts) => { withStatusCommand(facts); facts.login_file = "login"; }, {}, async (engine, world) => {
    const value = await play(engine, `
await statusIs(${JSON.stringify(SUBSCRIBED)});
globalThis.bvnCase = JSON.stringify({ state: probe.summary().state });
`);
    assert.equal(value.state, "ready");
    assert.deepEqual(world.argsOf("folder.home_present"), [], "the file was asked about beside a status command");
  }));

// The check made at a person's answer: with no status command it asks the file again, and the state the section shows is the new one.
test("CliHostRoutes.RecheckAsksTheLoginFileAgainAndSetsTheState", () =>
  withModuleWorld(withLoginFile, { present: false }, async (engine, world) => {
    const value = await play(engine, `
await routesAsk();
const before = probe.summary().state;
bvn.call("world.set", { present: true });
const now = await probe.recheck();
globalThis.bvnCase = JSON.stringify({ before, now, shown: probe.summary().state });
`);
    assert.equal(value.before, "logged_out");
    assert.equal(value.now, "unchecked", "recheck did not read the file again");
    assert.equal(value.shown, "unchecked", "the state the section shows was not set by the check");
    assert.equal(world.argsOf("folder.home_present").length, 2);
  }));

// With a status command, the check runs the command again (its new reading is the state); one that did not run now keeps the last verdict.
test("CliHostRoutes.RecheckRunsTheStatusCommandAgainAndSetsTheState", () =>
  withModuleWorld(withStatusCommand, {}, async (engine, world) => {
    const value = await play(engine, `
await statusIs(${JSON.stringify(LOGGED_OUT)});
const before = probe.summary().state;
const again = probe.recheck();
await turn();
ran("run2", ${JSON.stringify(SUBSCRIBED)});
const now = await again;
globalThis.bvnCase = JSON.stringify({ before, now, shown: probe.summary().state });
`);
    assert.equal(value.before, "logged_out");
    assert.equal(value.now, "ready", "recheck did not run the status command again");
    assert.equal(value.shown, "ready");
    assert.equal(world.argsOf("process.run").length, 2);
  }));

// ---- the plugins that name a login file ---------------------------------------------------------------------------------------------

/** The folder holding the plugins' clones: BVN_PLUGIN_CHECKOUTS, else the folder beside this library's. */
const CHECKOUTS = process.env.BVN_PLUGIN_CHECKOUTS ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const factsOf = (plugin) => JSON.parse(readFileSync(join(CHECKOUTS, plugin, "cli.json"), "utf8"));
const manifestOf = (plugin) => JSON.parse(readFileSync(join(CHECKOUTS, plugin, "plugin.json"), "utf8"));

// Grok and Codex have no status command: each names the link its grant holds for the CLI's login file, with the line that says where it comes from.
for (const plugin of ["grok_cli", "codex_cli"]) {
  test(`CliHostRoutes.${plugin}NamesTheLoginLinkItsGrantHolds`, () => {
    const all = factsOf(plugin);
    assert.equal(all.login_file, "login", `${plugin} names no login file`);
    assert.deepEqual(all.status_args ?? [], [], "a status command wins over the file, which would then never be read");
    assert.ok(Object.hasOwn(manifestOf(plugin).capabilities.folder.home_links, "login"), "the grant holds no link of that name");
    assert.ok(typeof all.sources?.login_file === "string" && all.sources.login_file !== "", `${plugin} gives no source for login_file`);
  });
}

// No other plugin gains it: Claude Code, Antigravity, Copilot and OpenCode read their state by their own commands.
for (const plugin of ["claude_code_cli", "antigravity_cli", "copilot_cli", "opencode_cli"]) {
  test(`CliHostRoutes.${plugin}NamesNoLoginFile`, () => {
    assert.ok(!("login_file" in factsOf(plugin)), `${plugin} names a login file`);
  });
}
