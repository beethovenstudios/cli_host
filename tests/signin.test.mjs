// The offer of a CLI's login at start: when the account reads logged out and the manifest registered a login, the plugin asks the person once, and a
// yes opens the login in the engine's Terminal tab after a fresh check; a standing answer, a later answer, a refusal and every state that is not
// logged out each have their own end.
// SPDX-License-Identifier: Apache-2.0
//
// Each case runs the library's modules in the plugin's module world on hosted_echo's facts (module_world.mjs): the host's ops (console.ask,
// console.open, folder.home_present, process.run) are answered by the case, and the script plays the host's events (console.answered,
// console.closed, run.done) through the reactor. The account reads logged out through the status command the facts name, as Claude Code's does.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor } from "./cli_server.mjs";
import { LOGGED_OUT, SUBSCRIBED, makeWorld, play, withStatusCommand } from "./module_world.mjs";

/** An engine with hosted_echo loaded (the module world's host is the case's own); stopped when @p body ends. */
async function withRig(options, body) {
  const vendor = await loadVendor("hosted_echo", { edit: withStatusCommand, ...options.load });
  try {
    return await body(vendor.engine, makeWorld(vendor.engine, { edit: withStatusCommand, ...options.world }));
  } finally {
    vendor.engine.stop();
  }
}

/** The opens the case's host saw, as their args. */
const opensOf = (world) => world.argsOf("console.open");

// A logged out plugin with a registered login asks the person once, naming its login target and nothing else; nothing is opened by the ask.
test("CliHostSignin.ALoggedOutPluginWithALoginTargetAsksOnce", () =>
  withRig({}, async (engine, world) => {
    await play(engine, `
await statusIs(${JSON.stringify(LOGGED_OUT)});
await signin.atLoad();
await turn();
globalThis.bvnCase = "{}";
`);
    assert.deepEqual(world.argsOf("console.ask"), [{ target: "login" }]);
    assert.deepEqual(opensOf(world), [], "the ask itself opened a login");
  }));

// The handler of the person's later answer is registered before the question is asked: an answer told while the ask is still being made reaches it.
test("CliHostSignin.TheAnswerHandlerIsRegisteredBeforeTheQuestionIsAsked", () =>
  withRig({}, async (engine, world) => {
    await play(engine, `
await statusIs(${JSON.stringify(LOGGED_OUT)});
const realCall = bvn.call;
bvn.call = (name, req) => { const said = realCall.call(bvn, name, req); if (name === "console.ask") answered("yes"); return said; };
const offered = signin.atLoad();
await turn();
ran("run2", ${JSON.stringify(LOGGED_OUT)});
await turn();
closed("c1");
await offered;
globalThis.bvnCase = "{}";
`);
    assert.equal(world.argsOf("console.ask").length, 1);
    assert.equal(opensOf(world).length, 1, "an answer told during the ask was lost");
  }));

// Ready, not installed and not a subscription are states the plugin does not offer a login for; nor does a plugin with no login target.
for (const [name, edit, state] of [
  ["Ready", {}, "ready"],
  ["NotInstalled", { program: "" }, "not_installed"],
]) {
  test(`CliHostSignin.A${name}AccountAsksNothing`, () =>
    withRig({ world: edit }, async (engine, world) => {
      const value = await play(engine, `
await statusIs(${JSON.stringify(SUBSCRIBED)});
await signin.atLoad();
await turn();
globalThis.bvnCase = JSON.stringify({ state: probe.summary().state });
`);
      assert.equal(value.state, state, "the case did not reach the state it means to test");
      assert.deepEqual(world.argsOf("console.ask"), [], `a login was offered to a ${state} account`);
    }));
}

test("CliHostSignin.ANotSubscriptionAccountAsksNothing", () =>
  withRig({}, async (engine, world) => {
    const value = await play(engine, `
await statusIs(${JSON.stringify('{"logged_in":true,"subscription":false,"method":"api_key"}')});
await signin.atLoad();
await turn();
globalThis.bvnCase = JSON.stringify({ state: probe.summary().state });
`);
    assert.equal(value.state, "not_subscription");
    assert.deepEqual(world.argsOf("console.ask"), []);
  }));

test("CliHostSignin.APluginWithNoLoginTargetAsksNothing", () =>
  withRig({ world: { targets: ["update"] } }, async (engine, world) => {
    const value = await play(engine, `
await statusIs(${JSON.stringify(LOGGED_OUT)});
await signin.atLoad();
await turn();
globalThis.bvnCase = JSON.stringify({ state: probe.summary().state });
`);
    assert.equal(value.state, "logged_out", "the case did not reach the state it means to test");
    assert.deepEqual(world.argsOf("console.ask"), []);
  }));

// A standing yes is the reply alone and runs the login action once, waiting for its turn at the console.
test("CliHostSignin.AStandingYesRunsTheLoginActionOnce", () =>
  withRig({ world: { ask: () => ({ result: { answered: "yes" } }) } }, async (engine, world) => {
    await play(engine, `
await statusIs(${JSON.stringify(LOGGED_OUT)});
const offered = signin.atLoad();
await turn();
ran("run2", ${JSON.stringify(LOGGED_OUT)});
await turn();
closed("c1");
await offered;
await turn();
globalThis.bvnCase = "{}";
`);
    assert.equal(world.argsOf("console.ask").length, 1);
    assert.deepEqual(opensOf(world), [{ target: "login", wait_turn: true }]);
  }));

// A later yes runs it once, and a second yes event for the same ask does nothing: the handler forgets the question at its first event.
test("CliHostSignin.ALaterYesRunsTheLoginOnceNeverTwiceForOneAsk", () =>
  withRig({}, async (engine, world) => {
    await play(engine, `
await statusIs(${JSON.stringify(LOGGED_OUT)});
await signin.atLoad();
await turn();
answered("yes");
await turn();
ran("run2", ${JSON.stringify(LOGGED_OUT)});
await turn();
closed("c1");
await turn();
answered("yes");
await turn();
globalThis.bvnCase = "{}";
`);
    assert.deepEqual(opensOf(world), [{ target: "login", wait_turn: true }]);
    assert.equal(world.argsOf("process.run").length, 2, "the state was read again other than once");
  }));

// A no, standing or later, runs nothing.
test("CliHostSignin.ANoRunsNothing", () =>
  withRig({ world: { ask: () => ({ result: { answered: "no" } }) } }, async (engine, world) => {
    await play(engine, `
await statusIs(${JSON.stringify(LOGGED_OUT)});
await signin.atLoad();
await turn();
globalThis.bvnCase = "{}";
`);
    assert.equal(world.argsOf("console.ask").length, 1, "the standing no was not asked");
    assert.deepEqual(opensOf(world), []);
  }));

test("CliHostSignin.ALaterNoRunsNothing", () =>
  withRig({}, async (engine, world) => {
    await play(engine, `
await statusIs(${JSON.stringify(LOGGED_OUT)});
await signin.atLoad();
await turn();
answered("no");
await turn();
globalThis.bvnCase = "{}";
`);
    assert.equal(world.argsOf("console.ask").length, 1, "nothing was asked");
    assert.deepEqual(opensOf(world), []);
    assert.equal(world.argsOf("process.run").length, 1, "the state was read again for a no");
  }));

// A yes opens nothing when the fresh check reads the account signed in (another way, before the answer).
test("CliHostSignin.AYesAfterTheCheckReadsReadyRunsNothing", () =>
  withRig({}, async (engine, world) => {
    await play(engine, `
await statusIs(${JSON.stringify(LOGGED_OUT)});
await signin.atLoad();
await turn();
answered("yes");
await turn();
ran("run2", ${JSON.stringify(SUBSCRIBED)});
await turn();
globalThis.bvnCase = "{}";
`);
    assert.equal(world.argsOf("console.ask").length, 1, "nothing was asked");
    assert.equal(world.argsOf("process.run").length, 2, "the answer did not check the state again");
    assert.deepEqual(opensOf(world), [], "a login was opened for a signed in account");
  }));

// A yes opens nothing when this plugin's own Login was opened after the question was asked: the person is in that sign-in already.
test("CliHostSignin.AYesAfterThisPluginsOwnLoginWasOpenedRunsNothing", () =>
  withRig({}, async (engine, world) => {
    const value = await play(engine, `
await statusIs(${JSON.stringify(LOGGED_OUT)});
await signin.atLoad();
await turn();
const own = hold.login(null);
await turn();
closed("c1");
await own;
const since = hold.lastLogin();
answered("yes");
await turn();
globalThis.bvnCase = JSON.stringify({ since });
`);
    assert.equal(world.argsOf("console.ask").length, 1, "nothing was asked");
    assert.equal(typeof value.since, "number", "hold.lastLogin does not say when the login opened");
    assert.equal(opensOf(world).length, 1, "a second login was opened beside the person's own");
    assert.equal(world.argsOf("process.run").length, 1, "the state was read again for a yes that runs nothing");
  }));

// A refusal of the ask (the switch is off, no consent book, the capability not granted, the target not registered) asks nothing and throws nothing.
for (const token of ["offer_off", "unavailable", "capability_not_granted", "unregistered_target"]) {
  test(`CliHostSignin.AnAskRefused_${token}_OpensNothingAndThrowsNothing`, () =>
    withRig({ world: { ask: () => ({ error: token }) } }, async (engine, world) => {
      const value = await play(engine, `
await statusIs(${JSON.stringify(LOGGED_OUT)});
let thrown = "";
try { await signin.atLoad(); } catch (failure) { thrown = String(failure && (failure.error || failure.message) || failure); }
await turn();
answered("yes");
await turn();
globalThis.bvnCase = JSON.stringify({ thrown });
`);
      assert.equal(value.thrown, "");
      assert.equal(world.argsOf("console.ask").length, 1, "nothing was asked");
      assert.deepEqual(opensOf(world), []);
    }));
}

// A VM asks once: a second atLoad asks nothing.
test("CliHostSignin.ASecondAtLoadAsksNothing", () =>
  withRig({}, async (engine, world) => {
    await play(engine, `
await statusIs(${JSON.stringify(LOGGED_OUT)});
await signin.atLoad();
await signin.atLoad();
await turn();
globalThis.bvnCase = "{}";
`);
    assert.equal(world.argsOf("console.ask").length, 1);
  }));

// A routes answer with no routes (a logged out CLI that brings none) still has the offer made, and the update owes nothing then.
test("CliHostSignin.ARoutesAnswerWithNoRoutesStillMakesTheOffer", () =>
  withRig({ load: { edit: () => {} }, world: { edit: () => {} } }, async (engine, world) => {
    await play(engine, `
const cli = runCli(translator);
cli.start({ plugin_id: "hosted_echo", config: {}, prompts: {} });
cli.onProvide({ slot: "route_source", call: "routes", id: "r1", params: { wait_ms: 0 } });
await turn();
ran("run1", ${JSON.stringify(LOGGED_OUT)});
await turn(200);
globalThis.bvnCase = "{}";
`);
    assert.equal(world.argsOf("console.ask").length, 1, "a routes answer with no routes made no offer");
    assert.equal(world.argsOf("process.run").length, 1, "the update read the version or the model list for an answer with no routes");
  }));

// A routes answer with routes of a signed in account makes no offer, and the update still has its turn.
test("CliHostSignin.ARoutesAnswerWithRoutesOfASignedInAccountMakesNoOfferAndTheUpdateRuns", () =>
  withRig({ load: { edit: () => {} }, world: { edit: () => {} } }, async (engine, world) => {
    await play(engine, `
const cli = runCli(translator);
cli.start({ plugin_id: "hosted_echo", config: {}, prompts: {} });
cli.onProvide({ slot: "route_source", call: "routes", id: "r1", params: { wait_ms: 0 } });
await turn();
ran("run1", ${JSON.stringify(SUBSCRIBED)});
await turn(200);
globalThis.bvnCase = "{}";
`);
    assert.deepEqual(world.argsOf("console.ask"), []);
    assert.ok(world.argsOf("process.run").length >= 2, "the update did not run after a routes answer with routes");
  }));

// The Login action waits for a running Refresh to end, then runs; it never vanishes behind it.
test("CliHostSignin.SectionRunWaitsForARunningRefreshThenRunsTheLogin", () =>
  withRig({ load: { edit: (facts) => { facts.status_args = []; } }, world: { edit: (facts) => { facts.status_args = []; } } }, async (engine, world) => {
    await play(engine, `
section.start();
reactor.dispatch({ event: "section.pressed", node: "refresh" });
await turn();
const waiting = section.run("login", { wait_turn: true });
await turn();
mark("before_the_refresh_ended");
ran("run1", "");
await turn(100);
closed("c1");
await waiting;
globalThis.bvnCase = "{}";
`);
    const order = world.seen.map((one) => (one.op === "world.mark" ? one.args.name : one.op));
    assert.deepEqual(world.argsOf("console.open"), [{ target: "login", wait_turn: true }], "the login did not run after the refresh");
    assert.ok(order.indexOf("console.open") > order.indexOf("before_the_refresh_ended"), "the login opened while the refresh still ran");
  }));

// hold.login passes wait_turn to the open, and reads an open that failed as a login that failed, in the plugin's own words.
test("CliHostSignin.HoldLoginSendsWaitTurnAndReadsAFailedOpenAsLoginFailed", () =>
  withRig({}, async (engine, world) => {
    const value = await play(engine, `
const first = hold.login(null, { wait_turn: true });
await turn();
closed("c1", { ended: "failed" });
const result = await first;
globalThis.bvnCase = JSON.stringify({ result });
`);
    assert.deepEqual(world.argsOf("console.open"), [{ target: "login", wait_turn: true }]);
    assert.deepEqual(value.result, { code: "login_failed", detail: "no terminal could be opened for the login" });
  }));

// Without the option the open carries no wait_turn: the Login button's open refuses a console that is already open, as it always did.
test("CliHostSignin.HoldLoginWithNoOptionsSendsNoWaitTurn", () =>
  withRig({}, async (engine, world) => {
    await play(engine, `
const first = hold.login(null);
await turn();
closed("c1");
await first;
globalThis.bvnCase = "{}";
`);
    assert.deepEqual(world.argsOf("console.open"), [{ target: "login" }]);
  }));
