// The vendor fixtures that run on the library (hosted_echo, hosted_echo_model, hosted_ship, ...): each loads and reaches Started
// beside the library, provides the `cli` request style, a route source and an account, is granted the installer and the console,
// declares its routes list and names its account's commands; and the hook words of the shared fixture's translator.
// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { loadVendor, fixture, libraryFile } from "./cli_server.mjs";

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

/** The translator's export @p which of the shared fixture, called with @p params through its onRequest. */
async function vendorExport(engine, which, params) {
  const answer = await engine.call("onRequest", { body: { export: which, params } });
  assert.equal(answer.error, undefined, `${which}: ${answer.error}`);
  return answer.value;
}

const vendorInput = (tool, args, id, agent = "") => ({ tool_name: tool, tool_input: args, tool_use_id: id, agent_id: agent });

/** Runs @p body with the shared fixture loaded. */
async function withShared(body) {
  const { engine } = await loadVendor("hosted_echo_shared");
  try {
    await body(engine);
  } finally {
    engine.stop();
  }
}

test("CliHostFixtures.HookReadsTheGenericCall", () =>
  withShared(async (engine) => {
    const body = await vendorExport(engine, "cliHook", { state: {}, input: vendorInput("Grep", { pattern: "alpha" }, "u1") });
    const call = body.call;
    assert.equal(call.hook, "tool");
    assert.equal(call.tool, "Grep");
    assert.equal(call.served_tool, "search");
    assert.deepEqual(call.served_args, { text: "alpha", path: "" });
    assert.deepEqual(call.args, { pattern: "alpha" });
    assert.equal(call.call_id, "u1");
    assert.equal(call.caller ?? "x", "");
    // The spawn tool is a start of a subagent, named and worded by the input, and its caller is the agent the input names.
    const spawn = await vendorExport(engine, "cliHook", { state: {}, input: vendorInput("Spawn", { subagent_type: "reviewer", prompt: "look" }, "u2", "a1") });
    assert.equal(spawn.call.spawn, "reviewer");
    assert.equal(spawn.call.spawn_prompt, "look");
    assert.equal(spawn.call.caller, "a1");
  }));

test("CliHostFixtures.HookReplyWritesTheVerdict", () =>
  withShared(async (engine) => {
    const allowed = await vendorExport(engine, "cliHookReply", {
      decision: { allow: true, args: { agent: "reviewer", prompt: "look", description: "d", background: true }, reason: "" },
    });
    assert.equal(allowed.exit_code, 0);
    const printed = JSON.parse(allowed.stdout);
    assert.equal(printed.allow, true);
    assert.deepEqual(printed.input, { subagent_type: "reviewer", prompt: "look", description: "d", run_in_background: true });
    const denied = await vendorExport(engine, "cliHookReply", { decision: { allow: false, reason: "no such tool" } });
    assert.equal(denied.exit_code, 2);
    const refusal = JSON.parse(denied.stdout);
    assert.equal(refusal.allow, false);
    assert.equal(refusal.reason, "no such tool");
  }));

test("CliHostFixtures.HookRoundTripThroughTheHost", () =>
  withShared(async (engine) => {
    // The whole hook: vendor input in, a call out; the call's words in a decision, the stdout and exit code out.
    const read = await vendorExport(engine, "cliHook", { state: {}, input: vendorInput("Spawn", { subagent_type: "reviewer", prompt: "look" }, "u1") });
    const decision = { allow: true, args: { agent: read.call.spawn, prompt: read.call.spawn_prompt, description: "", background: false }, reason: "" };
    const reply = await vendorExport(engine, "cliHookReply", { decision });
    assert.equal(reply.exit_code, 0);
    assert.equal(JSON.parse(reply.stdout).input.subagent_type, "reviewer");
    // A tool the translator does not name is a call that serves and spawns nothing, so the host denies it.
    const odd = await vendorExport(engine, "cliHook", { state: {}, input: vendorInput("Frobnicate", {}, "u2") });
    assert.equal(odd.call.served_tool ?? "x", "");
    assert.equal(odd.call.spawn ?? "x", "");
    // Input that is no tool call is no call: the export answers its own name, never a call.
    const garbage = await vendorExport(engine, "cliHook", { state: {}, input: "not json at all" });
    assert.equal(garbage.call, undefined);
  }));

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

// The library's own sentences are keys of its pack, one for each sentence in each of its ten languages.
test("CliHostFixtures.EveryLanguageOfTheLibraryHoldsItsFiveKeys", () => {
  const KEYS = ["plan_lapsed_call_fmt", "plan_lapsed_status_fmt", "plan_lapsed_call_no_day_fmt", "plan_lapsed_status_no_day_fmt",
                "update_major_fmt"];
  for (const language of ["de", "en", "es", "fr", "it", "ja", "ko", "pt", "ru", "zh"]) {
    const pack = JSON.parse(libraryFile(`localization/${language}/web.json`)).web;
    for (const key of KEYS) assert.equal(typeof pack[`web_cli_host__${key}`], "string", `${language} lacks web_cli_host__${key}`);
  }
});

test("CliHostFixtures.TheSharedTranslatorGivesItsInstallCommand", () =>
  withShared(async (engine) => {
    assert.deepEqual(await vendorExport(engine, "installArgv", { platform: "windows" }), { argv: ["shared_cli_setup.exe", "--quiet"] });
    assert.deepEqual(await vendorExport(engine, "installArgv", { platform: "posix" }), { argv: ["shared_cli_setup", "--quiet"] });
  }));
