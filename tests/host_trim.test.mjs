// The trimmed host: the definitions a host session starts with are the ones the roles use, each with its role's tools, its model, its effort and
// its cache lifetime, and nothing else; the same roles give the same bytes however the engine lists them.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads hosted_echo_host with the engine's fact `engine.role_routes` answered at load (the load frame's `role_routes`: one flat
// array of {role, route, model, provider, effort, tools, cache_lifetime_s} in each role's walk order), posts one carried call so the host
// starts, and reads the definitions out of the request the start wrote. Only routes whose provider is the plugin count. Nothing is written
// but what the plugin writes in its own session folder, which the scripted engine keeps in memory.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn } from "./cli_server.mjs";

const PLUGIN = "hosted_echo_host";

/** The map from a lifetime in seconds to the word the CLI takes, which the vendor's facts give. */
const withLifetimeWords = (facts) => { facts.process.host.cache_ttl = { 300: "5m", 3600: "1h" }; };

const entry = (role, model, effort, tools, seconds, provider = PLUGIN, route = `${role}-${model}`) =>
  ({ role, route, model, provider, effort, tools, cache_lifetime_s: seconds });

/** The roles of the first cases: chat on small at low effort for an hour, a file worker on large at high effort for five minutes. */
const roles = () => [
  entry("chat", "small", "low", ["read_file", "echo"], 3600),
  entry("file_worker", "large", "high", ["echo"], 300),
  entry("web", "small", "low", ["echo"], 300, "another_plugin"),
];

/**
 * Loads the plugin with @p routes as the engine's role routes, posts one carried call (@p call: model, effort, role, cache_lifetime_s) and
 * answers the started host: { definitions, request }, read from the request the start wrote.
 */
async function startedWith(routes, call = {}) {
  const vendor = await loadVendor(PLUGIN, { edit: withLifetimeWords, roleRoutes: { routes } });
  const { engine } = vendor;
  try {
    engine.onExit("serve", (frame) => (frame.op === "open_key"
      ? { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [{ name: "echo" }] }
      : {}));
    const children = [];
    engine.onExit("spawn", (child) => { children.push(child); engine.poke(); });
    const token = (await engine.agent("x")).token;
    const post = engine.post(turn(vendor, "THE-WORDS", { conversation: "chat", role: "chat", route: "chat-small", route_key: "chat-small.ini", model: "small", effort: "low",
      cache_lifetime_s: 3600, ...call }), token);
    post.catch(() => {});
    await engine.changed(() => children.length >= 1, "the host never started");
    const log = await engine.folderLog();
    const path = log.writes.find((one) => one.endsWith("/request.json"));
    assert.ok(path, "the start wrote no request");
    const request = JSON.parse((await engine.folderRead(path)).text);
    return { engine, request, definitions: request.subagents ?? [] };
  } catch (failure) {
    engine.stop();
    throw failure;
  }
}

const find = (definitions, model, effort) => definitions.find((one) => one.model === model && (one.effort ?? "") === effort);

// A host starts with one definition for each (tools, model, effort, lifetime) its roles use: the tools are the role's own and only its own,
// a role of another plugin has none, and the server lists the union of every carried role's tools.
test("CliHostTrim.DefinitionsAreTheTriplesTheRolesUse", async () => {
  const { engine, definitions, request } = await startedWith(roles());
  try {
    assert.equal(definitions.length, 2, `one definition for each role of this plugin: ${JSON.stringify(definitions)}`);
    const chat = find(definitions, "small", "low");
    const worker = find(definitions, "large", "high");
    assert.ok(chat, JSON.stringify(definitions));
    assert.ok(worker, JSON.stringify(definitions));
    assert.deepEqual([...chat.tools].sort(), ["echo", "read_file"], "chat's definition lists other than chat's tools");
    assert.deepEqual(worker.tools, ["echo"], "the file worker's definition lists other than its own tool");
    assert.deepEqual([...request.subagent_served].sort(), ["echo", "read_file"], "the host's server lists other than the union of the carried roles' tools");
  } finally {
    engine.stop();
  }
});

// Each definition names the cache lifetime of its role as the CLI's word for it: an hour for chat, five minutes for a file worker.
test("CliHostTrim.EachDefinitionNamesItsRolesLifetime", async () => {
  const { engine, definitions } = await startedWith([...roles(), entry("coordinator", "large", "low", ["echo"], 3600)]);
  try {
    assert.equal(find(definitions, "small", "low")?.cache_ttl, "1h");
    assert.equal(find(definitions, "large", "high")?.cache_ttl, "5m");
    assert.equal(find(definitions, "large", "low")?.cache_ttl, "1h", "the coordinator's definition does not hold its hour");
  } finally {
    engine.stop();
  }
});

// A role's walk may reach the plugin by more than one route, and each is defined, not only the first.
test("CliHostTrim.EveryRouteOfARolesWalkIsDefined", async () => {
  const { engine, definitions } = await startedWith([
    entry("chat", "small", "low", ["echo"], 3600, PLUGIN, "chat-first"),
    entry("chat", "large", "high", ["echo"], 3600, "another_plugin", "chat-second"),
    entry("chat", "large", "low", ["echo"], 3600, PLUGIN, "chat-third"),
  ]);
  try {
    assert.ok(find(definitions, "small", "low"), JSON.stringify(definitions));
    assert.ok(find(definitions, "large", "low"), `a later route of the walk is not defined: ${JSON.stringify(definitions)}`);
    assert.ok(!find(definitions, "large", "high"), "a route of another plugin was defined");
  } finally {
    engine.stop();
  }
});

// A carried call whose entry no role listed brings its own definition: its model, effort, lifetime and the tools it was opened with.
test("CliHostTrim.ACarriedCallsOwnEntryJoinsTheStart", async () => {
  const { engine, definitions } = await startedWith([], { model: "large", effort: "high", cache_lifetime_s: 300 });
  try {
    const own = find(definitions, "large", "high");
    assert.ok(own, `the call's own entry is not defined: ${JSON.stringify(definitions)}`);
    assert.equal(own.cache_ttl, "5m");
    assert.deepEqual(own.tools, ["echo"]);
  } finally {
    engine.stop();
  }
});

// The same roles, listed in another order by the engine, give the same bytes: the definitions, their names and the tool list the server is
// given are sorted and carry no time and no id.
test("CliHostTrim.TheDefinitionsAndToolsAreByteIdenticalAcrossTwoStarts", async () => {
  const first = await startedWith(roles());
  const one = JSON.stringify([first.request.subagents, first.request.subagent_served]);
  first.engine.stop();
  const second = await startedWith(roles().reverse());
  try {
    assert.equal(JSON.stringify([second.request.subagents, second.request.subagent_served]), one);
    assert.ok(second.definitions.length > 0, "no definition to compare");
    for (const one of second.definitions) assert.ok(Array.isArray(one.tools) && typeof one.cache_ttl === "string", `a definition names no tools or lifetime: ${JSON.stringify(one)}`);
  } finally {
    second.engine.stop();
  }
});
