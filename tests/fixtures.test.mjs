// The vendor fixtures that run on the library (hosted_echo, hosted_echo_model, hosted_ship, ...): each loads and reaches Started
// beside the library, provides the `cli` request style, a route source and an account, is granted the installer and the console,
// declares its routes list and names its account's commands.
// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { loadVendor, fixture } from "./cli_server.mjs";

const VENDORS = ["hosted_echo", "hosted_echo_host", "hosted_echo_loopback", "hosted_echo_model", "hosted_echo_multi",
                 "hosted_echo_shared", "hosted_scripted", "hosted_ship"];

/** The committed JSON file @p file of fixture @p id, parsed. */
const committed = (id, file) => JSON.parse(readFileSync(join(fixture(id), file), "utf8"));

/** Loads fixture @p id beside the library and answers what the engine started; stops the engine. */
async function started(id) {
  const vendor = await loadVendor(id);
  vendor.engine.stop();
  return vendor.started;
}

/** Whether the fixture's manifest provides @p slot (with the style @p style when given). */
const provides = (id, slot, style) => {
  const entry = committed(id, "plugin.json").provides?.[slot];
  return entry !== undefined && (style === undefined || (entry.styles ?? []).includes(style));
};

for (const [name, id] of [
  ["HostedEchoLoadsStartedAndProvidesCli", "hosted_echo"],
  ["HostedEchoModelLoadsStartedAndProvidesCli", "hosted_echo_model"],
  ["HostedShipLoadsStartedAndProvidesCli", "hosted_ship"],
  ["HostedEchoMultiLoadsStartedAndProvidesCli", "hosted_echo_multi"],
  ["HostedEchoHostLoadsStartedAndProvidesCli", "hosted_echo_host"],
  ["HostedEchoLoopbackLoadsStartedAndProvidesCli", "hosted_echo_loopback"],
]) {
  test(`CliHostFixtures.${name}`, async () => {
    assert.equal((await started(id)).id, id, `${id} did not start`);
    assert.ok(provides(id, "llm_style", "cli"), `${id} provides no llm_style cli`);
  });
}

test("CliHostFixtures.HostedRouterLoadsStarted", async () => {
  assert.equal((await started("hosted_router")).id, "hosted_router");
});

for (const id of VENDORS) {
  // The manifest provides a route source and an account beside its request style, and grants the installer (an install command
  // C++ minted) and the console (a login window), so the registrar hands both out; the fixture loads started.
  test(`CliHostFixtures.${id.split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join("")}ProvidesARouteSourceAndAnAccount`, async () => {
    assert.equal((await started(id)).id, id, `${id} is no provider`);
    assert.ok(provides(id, "route_source"), `${id} provides no route source`);
    assert.ok(provides(id, "account"), `${id} provides no account`);
    const granted = committed(id, "plugin.json").capabilities ?? {};
    assert.ok("installer" in granted, `${id} is not granted the installer`);
    assert.ok("console" in granted, `${id} is not granted the console`);
  });
}

// Each vendor declares its own settings: an empty routes list keyed by register, whose entry has the fields of a hand-written
// route, the inline key a secret the plugin is never handed, and the program setting; no native_endpoints choice.
test("CliHostFixtures.EveryVendorDeclaresItsRoutesListKeyedByRegister", () => {
  for (const id of VENDORS) {
    const config = committed(id, "config.json");
    assert.deepEqual(config.routes.value, [], id);
    assert.equal(config.routes.key, "register", id);
    const entry = config.routes.entry;
    for (const named of ["register", "model"]) {
      assert.equal(entry[named].required, true, `${id} ${named}`);
      assert.equal(entry[named].form, "name", `${id} ${named}`);
    }
    for (const text of ["effort", "base_url", "api_key_env", "api_key", "program"]) {
      assert.equal(entry[text].type, "string", `${id} ${text}`);
      assert.ok(!entry[text].required, `${id} ${text}`);
    }
    for (const flag of ["delegate", "stand_in"]) assert.equal(entry[flag].type, "boolean", `${id} ${flag}`);
    assert.equal(entry.program.form, "absolute_path", id);
    assert.equal(entry.api_key.secret, true, `${id}: an inline key would be handed to the plugin`);
    assert.ok(!("remove" in entry), `${id}: remove is the list rule's, not a field of an entry`);
    assert.equal(config.program.value, "", id);
    assert.ok(!("native_endpoints" in config), `${id}: the offer to call natively is Beethoven's, never a setting`);
  }
});

// Each vendor's facts name what its account runs and shows: a display name, the status, login, model-list and usage arguments,
// the install facts of both platforms and a notice. The shared and host vendors also say what their CLI speaks at an address.
test("CliHostFixtures.EveryVendorsFactsNameItsAccountsCommands", () => {
  for (const id of VENDORS) {
    const facts = committed(id, "cli.json");
    assert.equal(typeof facts.display_name, "string", id);
    for (const args of ["status_args", "login_args", "list_models_args", "usage_args"]) assert.ok(Array.isArray(facts[args]), `${id} ${args}`);
    assert.ok("windows_ps_url" in facts.install && "posix_sh_cmd" in facts.install, id);
    assert.equal(facts.notice, true, `${id}: the notice is a key of the plugin's pack, which the facts say it has with true`);
    assert.equal("route_address" in facts, id === "hosted_echo_shared" || id === "hosted_echo_host", id);
  }
});
