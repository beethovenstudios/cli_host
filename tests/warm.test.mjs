// The warm start of chat's route: a warm-up the plugin's own close ended (the host answers every call plugin_gone once this plugin's instance is
// closing) is no failed warm-up and says no WARN; a refusal of any other token still does.
// SPDX-License-Identifier: Apache-2.0
//
// Each case runs warm.js in the plugin's module world on hosted_echo's facts (module_world.mjs). Chat's route is this plugin's, and the host's
// answer to the first op the warm start asks (folder.make, before process.start) is the case's.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor } from "./cli_server.mjs";
import { makeWorld, play, withStatusCommand } from "./module_world.mjs";

/** The route chat would use first, as the engine's fact names it: this plugin's own route of the model "small". */
const CHAT_ROUTE = "plugin:hosted_echo/small";

/** An engine with hosted_echo loaded and a module world whose folder.make is answered by @p make; stopped when @p body ends. */
async function withRig(make, body) {
  const vendor = await loadVendor("hosted_echo", { edit: withStatusCommand });
  try {
    return await body(vendor.engine, makeWorld(vendor.engine, { edit: withStatusCommand, make }));
  } finally {
    vendor.engine.stop();
  }
}

/** How many lines of @p logs at WARN name @p route. */
const warnsNaming = (logs, route) => logs.filter((line) => line.includes("[WARN") && line.includes(route)).length;

/** Plays the engine's role-routes event for chat's route, lets the warm start run to its end and answers the log lines it wrote. */
async function warmed(engine) {
  engine.logStart();
  await play(engine, `
import * as warm from "plugin:cli_host/lib/warm.js";
warm.onEvent({ topic: "engine.role_routes", payload: { routes: [{ role: "chat", provider: "hosted_echo", route: ${JSON.stringify(CHAT_ROUTE)}, model: "small" }] } });
await turn(200);
globalThis.bvnCase = "{}";
`);
  return engine.logTake();
}

// The host answers plugin_gone to the warm start's first op once the plugin's own instance is closing: the warm-up ended with the close, and no
// WARN names the route.
test("CliHostWarm.AWarmEndedByThePluginsCloseIsNoWarning", () =>
  withRig(() => ({ error: "plugin_gone" }), async (engine, world) => {
    const logs = await warmed(engine);
    assert.equal(world.argsOf("folder.make").length, 1, "the warm start did not reach the host's first op");
    assert.equal(warnsNaming(logs, CHAT_ROUTE), 0, "a warm-up the plugin's own close ended was warned about");
  }));

// Any other refusal is a failed warm-up and is warned once, naming the route: so the case above can only pass for the right reason.
test("CliHostWarm.AWarmRefusedForAnotherReasonIsWarnedOnce", () =>
  withRig(() => ({ error: "not_granted" }), async (engine, world) => {
    const logs = await warmed(engine);
    assert.equal(world.argsOf("folder.make").length, 1, "the warm start did not reach the host's first op");
    assert.equal(warnsNaming(logs, CHAT_ROUTE), 1, "a refused warm-up was not warned about once");
  }));
