// The library's host sessions: a process that hosts sessions starts with the definitions of its plugin's routes, carries a call whose
// fixed field differs as a subagent of its host session, carries every coordinator agent the same way, holds lines while a turn runs,
// and files the usage of every turn where it belongs.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads the library and one vendor fixture into the run mode and plays the made-up CLI by hand on the scripted child: it
// reads the lines the library wrote, calls the CLI's subagent tool through the relay's hook track (`hook`), and prints the events
// the CLI would print. hosted_echo_host is a conversation that carries other agents as subagents; hosted_echo_shared is a server that
// carries many sessions and a host session among them.
//
// A carried request is a call on a named conversation whose model differs from the host's. The line the library writes for it holds
// a ticket (32 hexadecimal digits); the CLI's model starts the subagent with the ticket in its prompt.

import { test } from "node:test";
import assert from "node:assert/strict";

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { fixture, libraryFile, loadVendor, productFolder, server, turn } from "./cli_server.mjs";
import { caseEngine } from "./beethoven.mjs";

const HOST = "hosted_echo_host";
const SHARED = "hosted_echo_shared";
const FAR = "http://127.0.0.1:1/";
const WORKING_DIR_WORDS = "Your project is your working directory.";

// ---- the events the made-up CLI prints ---------------------------------------------------------------------------------------

const spawnedEvent = (useId, caller) => ({ name: "spawned", call_id: useId, caller });
const deltaEvent = (caller, text) => ({ name: "reply_delta", caller, text });
const doneEvent = (useId) => ({ name: "tool_done", call_id: useId });
/** The end of the host conversation's own turn (it names no call). */
const hostEnd = () => ({ name: "turn_end" });
/** The end of a host session's turn on a server, which names the host session's call. */
const hostEndOf = (call) => ({ name: "turn_end", call });
const usageEvent = (input, cached, output) => ({ name: "usage", input, cached, output });
const hostOwnUsage = () => ({ ...usageEvent(4, 4612, 166), host_own: true });

// ---- tickets and lines -------------------------------------------------------------------------------------------------------

/** The first run of 32 hexadecimal digits in @p text (a ticket), or "". */
const firstTicket = (text) => (/[0-9a-fA-F]{32}/.exec(text) ?? [""])[0];

/** The message texts written to a process: a host's user lines, a server's open and send texts. */
function textsOf(proc) {
  const out = [];
  for (const line of proc.lines()) {
    if (!line || typeof line !== "object") continue;
    if (typeof line.user === "string") out.push(line.user);
    else if (typeof line.text === "string") out.push(line.text);
  }
  return out;
}

/** The ticket of every message written that holds one, in order. */
const ticketsOf = (proc) => textsOf(proc).map(firstTicket).filter((one) => one !== "");
const distinct = (all) => [...new Set(all)];
const written = (proc, needle) => textsOf(proc).some((text) => text.includes(needle));

/** Waits until @p done holds, re-tested after every line the process is written. */
async function awaitUntil(proc, done) {
  for (;;) {
    const seen = proc.lines().length;
    if (done()) return;
    await proc.child.awaitStdin(() => proc.lines().length > seen);
  }
}
const awaitTickets = (proc, count) => awaitUntil(proc, () => distinct(ticketsOf(proc)).length >= count);

/** The call id of the open line whose text holds @p needle, or "". */
const openHolding = (proc, needle) => proc.lines().find((line) => line && typeof line === "object" && "open" in line && String(line.text ?? "").includes(needle))?.open ?? "";
/** The call id of the open line of a host session (an open that carries definitions), or "". */
const hostCallOf = (proc) => proc.lines().find((line) => line && typeof line === "object" && "open" in line && line.host === true)?.open ?? "";
/** The call id of the send line whose text holds @p needle, or "". */
const sendHolding = (proc, needle) => proc.lines().find((line) => line && typeof line === "object" && "send" in line && String(line.text ?? "").includes(needle))?.send ?? "";
/** How many lines written to the process are interrupts of the host's own. */
const interruptsOf = (proc) => proc.lines().filter((line) => line && typeof line === "object" && "interrupt" in line).length;

// ---- the CLI's tool calls ----------------------------------------------------------------------------------------------------

/** The CLI's model calling its subagent tool @p tool for the subagent @p agent with @p prompt. */
const spawnInput = (tool, agent, prompt, useId, caller = "") => ({
  tool_name: tool, tool_input: { subagent_type: agent, prompt, description: "a subagent" }, tool_use_id: useId, agent_id: caller,
});
/** A search a subagent named @p caller makes (the host's own call when @p caller is empty). */
const grepInput = (pattern, useId, caller) => ({ tool_name: "Grep", tool_input: { pattern }, tool_use_id: useId, agent_id: caller });

/** The routes list entry for a route on @p model at @p address. */
const routeEntry = (name, model, address = "", keyEnv = "", keyId = "") => ({
  register: name, model, ...(address ? { base_url: address } : {}), ...(keyEnv ? { api_key_env: keyEnv } : {}), ...(keyId ? { api_key: keyId } : {}),
});
const routesSetting = (...entries) => ({ routes: entries });

/** The edit that takes "subagents" out of a process block's carries. */
const dropSubagents = (facts) => { facts.process.carries = facts.process.carries.filter((one) => one !== "subagents"); };

// ---- the rig -----------------------------------------------------------------------------------------------------------------

/**
 * An engine with @p vendorName loaded (options: settings, edit, librarySettings, programs); @p body gets the rig:
 * `call(conversation, text, opts)` posts a call under the conversation (a plain call when empty) and answers the post's promise
 * (opts: model, effort, route, routeKey, agent, system, baseUrl, keyEnv, apiKey, jobId, segments), `process(i)` the made-up server of
 * the i-th process, `hook(i, input)` plays the CLI's hook on the key of process i and answers what it printed, `served(tag)` how many
 * calls the serve exit served for the agent @p tag, `state` what the serve exit saw, `settle()` a barrier on the plugin's lane.
 */
async function withHost(vendorName, options, body) {
  const vendor = await loadVendor(vendorName, {
    edit: options.edit, settings: options.settings, programs: options.programs,
    librarySettings: options.library && { cli_host: options.library },
  });
  const { engine } = vendor;
  const state = { verdict: { allow: true }, spawnVerdict: { allow: true }, opens: [], serves: [], spawns: [], dones: [], ended: [], bound: [] };
  engine.onExit("serve", (frame) => {
    switch (frame.op) {
      case "open_key":
        state.opens.push(frame);
        return { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: WORKING_DIR_WORDS, server_name: "bvn", served: [{ name: "echo" }] };
      case "serve":
        state.serves.push(frame);
        engine.poke();
        return typeof state.verdict === "function" ? state.verdict(frame) : state.verdict;
      case "spawn":
        state.spawns.push(frame);
        engine.poke();
        return typeof state.spawnVerdict === "function" ? state.spawnVerdict(frame) : state.spawnVerdict;
      case "done":
        state.dones.push(frame);
        engine.poke();
        return {};
      case "end_calls":
        state.ended.push(frame.agent_name);
        engine.poke();
        return {};
      case "bind":
        state.bound.push(frame);
        return { ok: true };
      default:
        return {};
    }
  });
  // The routes of the user's routes list are told to the library as the registry tells the routes it registered.
  const listed = Array.isArray(options.settings?.routes) ? options.settings.routes : [];
  if (listed.length > 0) {
    await engine.registered(listed.map((one) => ({
      register: one.register, key: `plugin:${vendor.id}/${one.register}`, model: one.model, base_url: one.base_url ?? "",
      key_env: one.api_key_env ?? "", key_id: one.api_key ?? "", effort: one.effort ?? "",
    })));
  }
  const started = [];
  engine.onExit("spawn", (child) => { started.push(child); engine.poke(); });
  const agents = new Map();
  const calls = [];
  // The agents the cases name, declared before any call is posted.
  for (const name of ["x", "y", "agent-x"]) agents.set(name, (await engine.agent(name)).token);
  const rig = {
    engine, vendor, state, started,
    /** Posts a call; answers the post's promise (an answer { body } or a refusal). The agents a call may name were declared up front. */
    call(conversation, text, opts = {}) {
      const route = opts.route ?? `${conversation}_route`;
      const params = {
        conversation, role: conversation || undefined, model: opts.model ?? "large", route, route_key: opts.routeKey ?? `${route}.ini`,
        base_url: opts.baseUrl ?? "", api_key_env: opts.keyEnv ?? "", has_key: Boolean(opts.apiKey), key_stamp: opts.apiKey ?? "",
        effort: opts.effort ?? "",
        messages: [...(opts.system ? [{ role: "system", content: opts.system, text: opts.system, segments: [] }] : []),
                   { role: "user", content: text, text, segments: opts.segments ?? [] }],
      };
      if (params.role === undefined) delete params.role;
      const token = opts.agent ? agents.get(opts.agent) : undefined;
      if (opts.agent && token === undefined) throw new Error(`the agent ${opts.agent} was not declared`);
      const post = engine.post(turn(vendor, text, params), token, opts.apiKey);
      post.catch(() => {});
      calls.push(post);
      return post;
    },
    async process(index) {
      await engine.changed(() => started.length > index, `process ${index} never started`);
      return server(started[index]);
    },
    spawns: () => started.length,
    hook: async (index, input) => {
      const answer = await engine.hook(`run-key-${index + 1}`, JSON.stringify(input));
      let printed = {};
      try { printed = JSON.parse(answer.out); } catch { printed = {}; }
      return { answered: true, allow: printed.allow === true, input: printed.input ?? {}, reason: printed.reason ?? "" };
    },
    // A round trip through the vendor's VM: everything the host queued for it before the call is done when it returns.
    settle: async () => { await engine.call("onCapability", { event: "process.line", process: "settle", stream: "out", line: "" }); },
    served: (tag) => state.serves.filter((one) => one.agent_name === tag).length,
    /** The files the plugin wrote, by path. */
    writes: async () => (await engine.folderLog()).writes,
    /** The text of the file @p name the process @p index's start wrote in its session folder. */
    async sessionFile(index, name) {
      const log = await engine.folderLog();
      const path = log.writes.filter((one) => one.endsWith(`/${name}`))[index];
      return path ? (await engine.folderRead(path)).text : null;
    },
    /** The definitions the process's start was given, from the file the vendor's start wrote. */
    async definitions(index, file = "agents.json") {
      const text = await rig.sessionFile(index, file);
      if (text === null || text === undefined) return null;
      const parsed = JSON.parse(text);
      return file === "request.json" ? parsed.subagents : parsed;
    },
    /** The request the process was started with. */
    async startRequest(index) {
      const text = await rig.sessionFile(index, "request.json");
      return text ? JSON.parse(text) : null;
    },
  };
  try {
    await body(rig);
  } finally {
    engine.stop();
  }
}

/** Plays the CLI's model for the request whose ticket is @p ticket: it starts the subagent, and when the start is allowed prints the
 *  subagent's text, its end and the end of the host's turn. Answers what the hook printed. */
async function runSubagent(rig, proc, index, ticket, useId, caller, answer) {
  const printed = await rig.hook(index, spawnInput("Task", "general", `go ${ticket}`, useId));
  if (printed.allow) proc.say([spawnedEvent(useId, caller), deltaEvent(caller, answer), doneEvent(useId), hostEnd()]);
  return printed;
}

/** Whether @p definitions holds a definition on @p model. */
const defines = (definitions, model) => Array.isArray(definitions) && definitions.some((one) => one && one.model === model);
const definitionNamed = (definitions, name) => (Array.isArray(definitions) ? definitions.find((one) => one && one.name === name) : undefined);

// ---- a host session carries requests -----------------------------------------------------------------------------------------

// The line linking a carried subagent to its start binds its caller to the request that asked for it: its calls are served under that
// request's own tools and no other, a caller no request started is served by no one, and each subagent's text returns its own call.
test("CliHostCarry.CarriedSubagentIsServedUnderItsRequester", () =>
  withHost(HOST, {}, async (rig) => {
    const x = rig.call("chat", "TEXT-OF-X", { agent: "x" });
    const y = rig.call("reviewer", "TEXT-OF-Y", { agent: "y" });
    const proc = await rig.process(0);
    await awaitTickets(proc, 2);
    const tickets = distinct(ticketsOf(proc));
    const first = await rig.hook(0, spawnInput("Task", "general", `go ${tickets[0]}`, "u1"));
    const second = await rig.hook(0, spawnInput("Task", "general", `go ${tickets[1]}`, "u2"));
    assert.ok(first.allow, first.reason);
    assert.ok(second.allow, second.reason);
    const firstIsX = String(first.input.prompt ?? "").includes("TEXT-OF-X");
    const [xCaller, yCaller] = firstIsX ? ["a1", "a2"] : ["a2", "a1"];
    const [xUse, yUse] = firstIsX ? ["u1", "u2"] : ["u2", "u1"];
    proc.say([spawnedEvent("u1", "a1"), spawnedEvent("u2", "a2")]);
    await rig.settle();

    await rig.hook(0, grepInput("needle", "gx", xCaller));
    await rig.hook(0, grepInput("needle", "gy", yCaller));
    assert.equal(rig.served("x"), 1, "a call was served under the wrong requester");
    assert.equal(rig.served("y"), 1, "a call was served under the wrong requester");
    const stranger = await rig.hook(0, grepInput("needle", "gz", "a9"));
    assert.equal(stranger.allow, false);
    assert.equal(rig.served("x"), 1, "a caller no request started was served");
    assert.equal(rig.served("y"), 1, "a caller no request started was served");

    proc.say([deltaEvent(yCaller, "for y"), doneEvent(yUse), deltaEvent(xCaller, "for x"), doneEvent(xUse), hostEnd()]);
    assert.equal((await x).body.content, "for x");
    assert.equal((await y).body.content, "for y");
    assert.equal(rig.spawns(), 1);
  }));

// A start the host made for a ticket is a served call of the request that minted the ticket: when the CLI says that start ended, the
// serve handler is told it is over (serve.done) under the agent of that request and on the relay key it came on, so no agent the host
// carried is lost track of.
test("CliHostCarry.TheEndOfACarriedStartIsToldToTheHandlerUnderItsRequestsAgent", () =>
  withHost(HOST, {}, async (rig) => {
    const x = rig.call("chat", "TEXT-OF-X", { agent: "x" });
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    const started = await runSubagent(rig, proc, 0, distinct(ticketsOf(proc))[0], "u1", "a1", "for x");
    assert.ok(started.allow, started.reason);
    assert.equal((await x).body.content, "for x");
    await rig.settle();
    const { dones } = rig.state;
    assert.equal(dones.length, 1, "the end of the carried start was never told to the serve handler");
    assert.equal(dones[0].agent_name, "x", "the end was told under an agent other than the request's");
    assert.equal(dones[0].call, "u1");
    assert.equal(dones[0].key, "run-key-1");
  }));

// A request made while the host is in a turn is written into that turn: the host starts a second subagent while the first runs, in the
// one process.
test("CliHostCarry.SecondRequestJoinsTheRunningTurn", () =>
  withHost(HOST, {}, async (rig) => {
    const x = rig.call("chat", "TEXT-OF-X");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    const first = await rig.hook(0, spawnInput("Task", "general", `go ${distinct(ticketsOf(proc))[0]}`, "u1"));
    assert.ok(first.allow, first.reason);
    proc.say([spawnedEvent("u1", "a1")]);

    const y = rig.call("reviewer", "TEXT-OF-Y");
    await awaitTickets(proc, 2);
    const second = await rig.hook(0, spawnInput("Task", "general", `go ${distinct(ticketsOf(proc))[1]}`, "u2"));
    assert.ok(second.allow, `the second subagent was refused while the first runs: ${second.reason}`);
    let xDone = false;
    x.then(() => { xDone = true; });
    await rig.settle();
    assert.equal(xDone, false, "the first request ended before its subagent did");

    proc.say([spawnedEvent("u2", "a2"), deltaEvent("a2", "for y"), doneEvent("u2"), deltaEvent("a1", "for x"), doneEvent("u1"), hostEnd()]);
    assert.equal((await x).body.content, "for x");
    assert.equal((await y).body.content, "for y");
    assert.equal(rig.spawns(), 1, "two subagents at once took a second process");
  }));

// A request no start names by the host's next turn end is written once more; a second miss fails the call with the words the walk
// reads as a failed call.
test("CliHostCarry.MissedRequestIsAskedOnceMoreThenFails", () =>
  withHost(HOST, { library: { start_asks: 2 } }, async (rig) => {
    const x = rig.call("chat", "TEXT-OF-X");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    const ticket = distinct(ticketsOf(proc))[0];

    proc.say([hostEnd()]);
    await awaitUntil(proc, () => ticketsOf(proc).length >= 2);
    const asked = ticketsOf(proc);
    assert.equal(asked.length, 2);
    assert.equal(asked[1], ticket, "the request written again is not the one that was missed");
    let xDone = false;
    x.then(() => { xDone = true; }, () => { xDone = true; });
    await rig.settle();
    assert.equal(xDone, false, "the call failed at the first miss");

    proc.say([hostEnd()]);
    const answer = await x;
    assert.equal(answer.body.finish_reason, "error");
    assert.ok(String(answer.body.error).includes("the host session did not start the subagent"), answer.body.error);
    assert.equal(ticketsOf(proc).length, 2, "the request was written a third time");
  }));

// A missed request whose host never called the hook to start a subagent fails saying so: no start of it came to the hook in its turns.
test("CliHostCarry.AMissedRequestWithNoStartAtTheHookSaysSo", () =>
  withHost(HOST, { library: { start_asks: 2 } }, async (rig) => {
    const x = rig.call("chat", "TEXT-OF-X");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    proc.say([hostEnd()]);
    await awaitUntil(proc, () => ticketsOf(proc).length >= 2);
    proc.say([hostEnd()]);
    const answer = await x;
    assert.equal(answer.body.finish_reason, "error");
    assert.ok(String(answer.body.error).includes("the host session did not start the subagent"), answer.body.error);
    assert.ok(String(answer.body.error).includes("no start of it came to the hook"), `the failure does not say that no start reached the hook: ${answer.body.error}`);
  }));

// A missed request whose start the hook allowed by its ticket, but whose host never said the subagent began, fails saying the start was
// allowed: the fault is past the hook.
test("CliHostCarry.AMissedRequestWhoseStartWasAllowedSaysSo", () =>
  withHost(HOST, { library: { start_asks: 2 } }, async (rig) => {
    const x = rig.call("chat", "TEXT-OF-X");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    const ticket = distinct(ticketsOf(proc))[0];
    const allowed = await rig.hook(0, spawnInput("Task", "general", `go ${ticket}`, "u1"));
    assert.ok(allowed.allow, `the start that carries the ticket is allowed: ${allowed.reason}`);
    proc.say([hostEnd()]);
    await awaitUntil(proc, () => ticketsOf(proc).length >= 2);
    proc.say([hostEnd()]);
    const answer = await x;
    assert.equal(answer.body.finish_reason, "error");
    assert.ok(String(answer.body.error).includes("the host session did not start the subagent"), answer.body.error);
    assert.ok(String(answer.body.error).includes("allowed at the hook"), `the failure does not say the start was allowed at the hook: ${answer.body.error}`);
  }));

// A route the plugin's routes setting holds on a model the facts do not list (a refreshed model list, or an endpoint file) is defined
// in the host session from the start, so its call is carried like any other instead of refused.
test("CliHostCarry.ARouteOnAModelTheManifestDoesNotListIsCarried", () =>
  withHost(HOST, { settings: routesSetting(routeEntry("hosted_echo_host/medium", "medium")) }, async (rig) => {
    const chat = rig.call("chat", "TEXT-OF-M", { model: "medium", route: "hosted_echo_host/medium" });
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    assert.ok((await runSubagent(rig, proc, 0, distinct(ticketsOf(proc))[0], "u1", "a1", "carried-medium")).allow);
    assert.equal((await chat).body.content, "carried-medium");
    assert.equal(rig.spawns(), 1);
    assert.ok(defines(await rig.definitions(0), "medium"), `the host's start defined no subagent on the registered model: ${JSON.stringify(await rig.definitions(0))}`);
  }));

// A model the table does not start on, and the user has not ticked, is neither a route's model nor a subagent the host defines.
test("CliHostCarry.AModelThatIsOffIsNeitherARouteModelNorASubagent", () =>
  withHost(HOST, { edit: (facts) => { facts.models = [{ id: "small", on: true }, { id: "large" }]; } }, async (rig) => {
    const chat = rig.call("chat", "TEXT-OF-S", { model: "small" });
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    assert.ok((await runSubagent(rig, proc, 0, distinct(ticketsOf(proc))[0], "u1", "a1", "carried-small")).allow);
    await chat;
    const definitions = await rig.definitions(0);
    assert.ok(defines(definitions, "small"), `the host's start defined no subagent on the model that is on: ${JSON.stringify(definitions)}`);
    assert.ok(!defines(definitions, "large"), `the host's start defined a subagent on a model that is off: ${JSON.stringify(definitions)}`);
  }));

// A plugin that writes the effort into its model ids: the host's definitions hold one subagent per effort id of each registered route,
// so a carried call that names "<model>-low" finds its definition instead of being refused.
test("CliHostCarry.ACarriedCallOnAnEffortIdFindsItsDefinition", () =>
  withHost(HOST, {
    edit: (facts) => {
      facts.effort_in_model_id = { low: "-low", high: "-high" };
      const model = (id, name, on) => ({ id, name, ...(on ? { on: true } : {}) });
      facts.models = [model("small", "echo-s", true), model("large", "echo-l", true), model("small-low", "echo-s", false), model("small-high", "echo-s", false),
                      model("large-low", "echo-l", false), model("large-high", "echo-l", false)];
    },
  }, async (rig) => {
    const reviewer = rig.call("reviewer", "TEXT-OF-R", { model: "large-low" });
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    assert.ok((await runSubagent(rig, proc, 0, distinct(ticketsOf(proc))[0], "u1", "a1", "done 1")).allow);
    assert.equal((await reviewer).body.content, "done 1");
    assert.equal(rig.spawns(), 1);
    const definitions = await rig.definitions(0);
    for (const id of ["large-low", "large-high"]) assert.ok(defines(definitions, id), `the host defines no subagent on the effort id ${id}: ${JSON.stringify(definitions)}`);
  }));

// Two routes at one address that hold different keys are two definitions: the key's fingerprint is part of what a definition is for.
test("CliHostCarry.TwoKeyedRoutesAtOneAddressAreTwoDefinitions", () =>
  withHost(HOST, { settings: routesSetting(routeEntry("far/id-one", "small", FAR, "BVN_ROUTE_KEY", "id-one"), routeEntry("far/id-two", "small", FAR, "BVN_ROUTE_KEY", "id-two")) }, async (rig) => {
    const chat = rig.call("chat", "TEXT-OF-C");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    assert.ok((await runSubagent(rig, proc, 0, distinct(ticketsOf(proc))[0], "u1", "a1", "carried")).allow);
    await chat;
    const definitions = await rig.definitions(0);
    const keys = [];
    for (const one of Array.isArray(definitions) ? definitions : []) {
      if (one && one.base_url === FAR) {
        assert.ok(one.key_env, `a keyed definition holds no key variable: ${JSON.stringify(one)}`);
        keys.push(one.key_id);
      }
    }
    assert.deepEqual(distinct(keys).sort(), ["id-one", "id-two"], `two keys at one address were folded into one definition: ${JSON.stringify(definitions)}`);
  }));

// The host's own usage (a host turn nobody asked for) is filed under the route key of the host's model among the plugin's routes,
// whoever started the host. It is never filed with an empty key, which charges no route.
test("CliHostCarry.TheHostsOwnUsageCarriesTheRouteKeyOfTheHostsModel_ACarriedCallStartsTheHost", () =>
  withHost(HOST, {}, async (rig) => {
    rig.call("chat", "CHAT-ASKS", { route: "hosted_echo_host/large", routeKey: "plugin:hosted_echo_host/large" });
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    proc.say([hostOwnUsage()]);
    await rig.engine.awaitUsage((lines) => lines.some((one) => one.tokens_in === 4));
    const filed = rig.engine.usage.filter((record) => record.tokens_in === 4);
    assert.equal(filed.length, 1);
    assert.equal(filed[0].route, `plugin:${HOST}/small`, "the host's own usage was not filed under the route key of the host's model");
    assert.equal(filed[0].model, `${HOST}/small`, "the host's own usage was not filed under the register name of the host's model");
  }));

// ---- a server carries a host session -----------------------------------------------------------------------------------------

// A call whose fixed field (an address the server is started with) differs from the running process's, while another call is on it,
// runs as a subagent of the server's host session: the host is asked with a ticket, the start of the subagent is rewritten to the call's
// own definition and prompt, its text comes back as the call's reply, and nothing waits for the other call.
test("CliHostCarry.FixedFieldIsCarriedAsASubagent", () =>
  withHost(SHARED, { settings: routesSetting(routeEntry("far/small", "small", FAR)) }, async (rig) => {
    const a = rig.call("", "A");
    const proc = await rig.process(0);
    await proc.awaitLines(1);

    const b = rig.call("", "REVIEW-ME", { route: "far/small", model: "small", baseUrl: FAR, system: "SYSTEM-R" });
    await awaitTickets(proc, 1);
    assert.equal(rig.spawns(), 1, "a differing fixed field started a second process");
    const hostCall = hostCallOf(proc);
    assert.notEqual(hostCall, "", "no host session was opened in the server");

    const started = await rig.hook(0, spawnInput("Spawn", "general", `go ${distinct(ticketsOf(proc))[0]}`, "u1"));
    assert.ok(started.allow, started.reason);
    assert.ok(String(started.input.subagent_type ?? "").startsWith("bvn_"), JSON.stringify(started.input));
    assert.ok(String(started.input.prompt ?? "").includes("REVIEW-ME"), JSON.stringify(started.input));

    proc.say([spawnedEvent("u1", "a1"), deltaEvent("a1", "carried"), doneEvent("u1"), hostEndOf(hostCall)]);
    assert.equal((await b).body.content, "carried");
    let aDone = false;
    a.then(() => { aDone = true; }, () => { aDone = true; });
    await rig.settle();
    assert.equal(aDone, false, "the first call ended before it was answered");
    assert.equal(rig.spawns(), 1);
    const joined = rig.engine.bus.filter((line) => line.bus === `plugin.${SHARED}.agent_joined`).map((line) => line.payload);
    assert.ok(joined.some((one) => one.role !== "" && one.how === "a subagent"), "the joining of the carried call did not say it is carried as a subagent");

    proc.answer(proc.callOf("A"), "echo:A");
    assert.equal((await a).body.content, "echo:A");
  }));

// A session whose spec names the role orchestrator is an orchestrator in every line the library tells of it: its joining is told with
// the role orchestrator and no news of it says coordinator.
test("CliHostCarry.AnOrchestratorsSessionIsNamedOrchestratorInTheNews", () =>
  withHost(SHARED, {}, async (rig) => {
    const x = rig.call("orchestrator", "TEXT-OF-X");
    const proc = await rig.process(0);
    await proc.awaitLines(1);
    await rig.settle();
    let told = false;
    for (const name of ["agent_joined", "process_started", "process_renewed", "process_waiting"]) {
      for (const line of rig.engine.bus.filter((one) => one.bus === `plugin.${SHARED}.${name}`)) {
        assert.ok(!JSON.stringify(line.payload).includes("coordinator"), `the news ${name} of an orchestrator says coordinator: ${JSON.stringify(line.payload)}`);
        told = told || (name === "agent_joined" && line.payload.role === "orchestrator");
      }
    }
    assert.ok(told, "the joining of the orchestrator's session did not name the role orchestrator");
    void x;
  }));

// A subagent carried for its address runs on a definition that carries the address, the model and the effort it was carried for.
test("CliHostCarry.ACarriedSubagentRunsOnEveryFieldItWasCarriedFor", () =>
  withHost(SHARED, { settings: routesSetting(routeEntry("hosted_echo_shared/small", "small"), routeEntry("far/small", "small", FAR)) }, async (rig) => {
    const a = rig.call("", "A");
    const proc = await rig.process(0);
    await proc.awaitLines(1);

    const b = rig.call("", "REVIEW-ME", { route: "far/small", model: "small", effort: "high", baseUrl: FAR, system: "SYSTEM-R" });
    await awaitTickets(proc, 1);
    const hostCall = hostCallOf(proc);
    assert.notEqual(hostCall, "");
    const started = await rig.hook(0, spawnInput("Spawn", "general", `go ${distinct(ticketsOf(proc))[0]}`, "u1"));
    assert.ok(started.allow, started.reason);
    const agent = started.input.subagent_type;
    const chosen = definitionNamed(await rig.definitions(0, "request.json"), agent);
    assert.ok(chosen, `the start names ${agent}, which the host does not define`);
    assert.equal(chosen.model, "small");
    assert.equal(chosen.effort, "high");
    assert.equal(chosen.base_url, FAR, "the subagent carried for its address runs on a definition without it");

    proc.say([spawnedEvent("u1", "a1"), deltaEvent("a1", "carried"), doneEvent("u1"), hostEndOf(hostCall)]);
    assert.equal((await b).body.content, "carried");
    proc.answer(proc.callOf("A"), "echo:A");
    await a;
  }));

/** Releases the conversation @p name, as the caller does when its work is over. */
/** A release is a notice the plugin never answers: it is posted, not awaited. */
const release = (rig, name) => { rig.engine.ask("llm_style", "release", { conversation: name }).catch(() => {}); };
/** Stops the call @p post (a turn's own ask): the library writes its stop; the answer is never read. */
const stopCall = async (rig, post) => rig.engine.stop_turn(await post.asked).catch(() => {});
/** Answers once the call @p post has an answer (true) or still has none after the plugin's lane went quiet (false). */
async function doneAfterSettle(rig, post) {
  let done = false;
  post.then(() => { done = true; }, () => { done = true; });
  await rig.settle();
  return done;
}

// A block that lacks a key a call differs in, reached at run time while a session rides, leaves that call waiting for the renewal and
// writes no ERROR: the work is neither refused nor sent elsewhere because the CLI is in use. A trip of the call's own stop ends the wait.
test("CliHostCarry.ABlockThatCannotCarryAFieldLeavesTheCallWaitingNotRefused", () =>
  withHost(SHARED, { edit: dropSubagents }, async (rig) => {
    rig.engine.logStart();
    const rider = rig.call("delegate", "one");
    const proc = await rig.process(0);
    await proc.awaitLines(1);
    proc.answer(openHolding(proc, "one"), "echo:one");
    await rider;

    const waiting = rig.call("", "B", { baseUrl: FAR });
    assert.equal(await doneAfterSettle(rig, waiting), false, "the call was ended instead of left waiting for the renewal");
    assert.equal((await rig.engine.logTake()).filter((line) => line.includes("[ERROR")).length, 0, "the call was refused with an ERROR line");
    assert.equal(rig.spawns(), 1);
    await stopCall(rig, waiting);
    await rig.settle();
    assert.equal(rig.spawns(), 1);
  }));

// A call whose fixed field differs never restarts the process while a conversation rides it; the moment nobody rides it, the process is
// renewed from the call's own fields, the old process's exit is read before the new one starts, and the renewal is told once.
test("CliHostCarry.ARestartWaitsForTheConversationRidersToLeave", () =>
  withHost(SHARED, { edit: dropSubagents }, async (rig) => {
    const first = rig.call("delegate", "one");
    const proc = await rig.process(0);
    await proc.awaitLines(1);
    proc.answer(openHolding(proc, "one"), "echo:one");
    await first;

    const blocked = rig.call("", "B", { baseUrl: FAR });
    assert.equal(await doneAfterSettle(rig, blocked), false, "a call whose fixed field differs was ended while a session rides, not left waiting");
    assert.equal(rig.spawns(), 1, "a differing fixed field started a second process while a session rides");
    assert.equal(proc.killed(), false, "the process was restarted under a session that rides it");
    const renewed = () => rig.engine.bus.filter((line) => line.bus === `plugin.${SHARED}.process_renewed`).length;
    assert.equal(renewed(), 0);

    const second = rig.call("delegate", "two");
    await awaitUntil(proc, () => sendHolding(proc, "two") !== "");
    proc.answer(sendHolding(proc, "two"), "re:two");
    assert.equal((await second).body.content, "re:two", "the session that rides was not kept");

    // The conversation's caller lets it go (its work is over): only then does nobody ride the process.
    release(rig, "delegate");
    const next = await rig.process(1);
    assert.ok(rig.started[0].killed || rig.started[0].exited, "the new process started before the old one's exit was read");
    await next.awaitLines(1);
    next.answer(openHolding(next, "B"), "echo:B");
    assert.equal((await blocked).body.content, "echo:B");
    assert.equal(renewed(), 1);
  }));

// The host half of a stop of one agent: a stopped carried subagent's request ends as stopped, its later calls are refused and never
// served, nothing interrupts the host (which would end every subagent in it), and the other subagent runs on to its own end.
test("CliHostCarry.StopOfOneCarriedAgentLeavesTheOthers", () =>
  withHost(HOST, {}, async (rig) => {
    const x = rig.call("chat", "TEXT-OF-X", { agent: "x" });
    const y = rig.call("reviewer", "TEXT-OF-Y", { agent: "y" });
    const proc = await rig.process(0);
    await awaitTickets(proc, 2);
    const tickets = distinct(ticketsOf(proc));
    const first = await rig.hook(0, spawnInput("Task", "general", `go ${tickets[0]}`, "u1"));
    const second = await rig.hook(0, spawnInput("Task", "general", `go ${tickets[1]}`, "u2"));
    assert.ok(first.allow, first.reason);
    assert.ok(second.allow, second.reason);
    const firstIsX = String(first.input.prompt ?? "").includes("TEXT-OF-X");
    const [xCaller, yCaller] = firstIsX ? ["a1", "a2"] : ["a2", "a1"];
    const yUse = firstIsX ? "u2" : "u1";
    proc.say([spawnedEvent("u1", "a1"), spawnedEvent("u2", "a2")]);
    await rig.settle();
    await rig.hook(0, grepInput("needle", "gy", yCaller));
    assert.equal(rig.served("y"), 1, "the reviewer's subagent was never served under the reviewer");

    await stopCall(rig, x);
    await rig.settle();
    assert.equal(interruptsOf(proc), 0, "the stop of one subagent interrupted the host");
    const after = await rig.hook(0, grepInput("needle", "gx", xCaller));
    assert.equal(after.allow, false);
    assert.ok(after.reason, "a stopped subagent's call was refused with no words");
    assert.equal(rig.served("x"), 0, "a stopped subagent's call was served");
    assert.equal(await doneAfterSettle(rig, y), false, "the other subagent's request ended with the stopped one");

    proc.say([deltaEvent(yCaller, "y-done"), doneEvent(yUse), hostEnd()]);
    assert.equal((await y).body.content, "y-done");
    assert.equal(rig.spawns(), 1, "the host process was started again");
  }));

// ---- the definitions a host starts with --------------------------------------------------------------------------------------

// The routes are read when a host is made, not on the seats of a host that was already made: three carried calls one after another ride
// one host, started once, with the definitions it started with.
test("CliHostCarry.TheRoutesCallbackIsAskedOnlyWhenAHostIsMade", () =>
  withHost(HOST, {}, async (rig) => {
    let startedWith = null;
    for (let i = 0; i < 3; i += 1) {
      const chat = rig.call("chat", `TEXT ${i}`);
      const proc = await rig.process(0);
      await awaitTickets(proc, i + 1);
      assert.ok((await runSubagent(rig, proc, 0, distinct(ticketsOf(proc)).at(-1), `u${i}`, `a${i}`, "done")).allow);
      assert.equal((await chat).body.content, "done");
      if (i === 0) startedWith = await rig.definitions(0);
    }
    assert.equal(rig.spawns(), 1);
    assert.deepEqual(await rig.definitions(0), startedWith, "the host's definitions were written again on a seat of a host already made");
  }));

// A sessions block that carries subagents starts its process with the subagent definitions, whoever starts it: a CLI that reads its agent
// definitions only when it starts has every one of them from the first start, a plain call's included, one for each model its routes can ask for.
test("CliHostCarry.ASessionsBlockThatCarriesSubagentsStartsWithTheirDefinitions", () =>
  withHost(SHARED, {}, async (rig) => {
    rig.call("", "PLAIN");
    await rig.process(0);
    const definitions = await rig.definitions(0, "request.json");
    assert.ok(Array.isArray(definitions) && definitions.length > 0, `the start of a sessions block that carries subagents named no definition: ${JSON.stringify(definitions)}`);
    for (const model of ["small", "large"]) assert.ok(defines(definitions, model), `the start defined no subagent on the route model ${model}: ${JSON.stringify(definitions)}`);
    for (const one of definitions) {
      assert.ok(String(one.name).startsWith("bvn_"), JSON.stringify(one));
      assert.ok(one.prompt, `a definition holds no prompt: ${JSON.stringify(one)}`);
    }
  }));

// A start lists every route model of its plugin (the registered routes beyond the facts' own included), whether or not the block carries
// subagents.
for (const [name, carries] of [["InABlockThatCarriesSubagents", true], ["InABlockThatDoesNot", false]]) {
  test(`CliHostCarry.AStartListsEveryRouteModelOfItsPlugin_${name}`, () =>
    withHost(SHARED, {
      settings: routesSetting(routeEntry("hosted_echo_shared/medium", "medium"), routeEntry("hosted_echo_shared/large-again", "large")),
      edit: carries ? undefined : dropSubagents,
    }, async (rig) => {
      rig.call("", "PLAIN");
      await rig.process(0);
      assert.deepEqual((await rig.startRequest(0)).route_models, ["small", "large", "medium"], "the start did not list its plugin's route models");
    }));
}

// A call whose clock runs out beside another session times out alone: the process is not killed, one WARN names why, and the other
// session runs on to its own end on the same process. The second call is sent later, so only the first call's clock has run out.
test("CliHostCarry.AnIdleCallBesideAnotherSessionTimesOutAlone", () =>
  withHost(SHARED, {}, async (rig) => {
    const a = rig.call("", "A");
    const proc = await rig.process(0);
    await proc.awaitLines(1);
    await rig.settle();
    rig.engine.advance(500000);
    const b = rig.call("", "B");
    await proc.awaitLines(2);
    const bCall = proc.callOf("B");

    rig.engine.logStart();
    rig.engine.advance(401000);
    const ended = await a;
    assert.equal(ended.body.finish_reason, "timeout", ended.body.error);
    assert.equal(proc.killed(), false, "one call's clock killed a process that carries another session");
    assert.equal(await doneAfterSettle(rig, b), false, "the session that was not idle ended with the idle one");
    assert.equal((await rig.engine.logTake()).filter((line) => line.includes("[WARN ") && line.includes(SHARED)).length, 1, "the call that timed out was not told once");

    proc.answer(bCall, "echo:B");
    assert.equal((await b).body.content, "echo:B");
    assert.equal(rig.spawns(), 1, "the process was started again");
  }));

// The host's process has exited and the host has marked it ended, but the plugin has not yet heard the exit: a call carried as a
// subagent in that window is seated on the host and its request's line is refused as not live. The host's answer is the process's end:
// the request is carried on a new host process at once, without waiting for the exit to be told, and the call does not fail.
test("CliHostCarry.ACarriedCallWhoseHostTheHostCallsNotLiveIsCarriedOnANewHost", () =>
  withHost(HOST, {}, async (rig) => {
    const ended = `plugin.${HOST}.process_ended`;
    const first = rig.call("chat", "REQ-ONE");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    assert.ok((await runSubagent(rig, proc, 0, distinct(ticketsOf(proc))[0], "u1", "a1", "carried one")).allow);
    assert.equal((await first).body.content, "carried one");

    const freed = rig.engine.freed.length;
    proc.exit(0, { holdStderr: true });
    await rig.engine.changed(() => rig.engine.freed.length > freed, "the service never came to wait for the ended process's stderr");
    assert.equal(rig.engine.bus.filter((line) => line.bus === ended).length, 0, "the exit was told although it was held back");

    const second = rig.call("reviewer", "REQ-TWO");
    const renewed = await rig.process(1);
    assert.equal(rig.engine.bus.filter((line) => line.bus === ended).length, 0, "the new host waited for the old host's exit to be told");
    await awaitTickets(renewed, 1);
    assert.equal(await doneAfterSettle(rig, second), false, "the carried call ended before its subagent ran");

    proc.child.stderrEnd();
    await rig.engine.awaitBus(ended);
  }));

// ---- a served process leaves nothing behind ----------------------------------------------------------------------------------

// A served process that exits leaves no relay key open: a hook that arrives on its key afterwards is answered with a denial and
// reaches no agent.
test("CliHostCarry.AServedProcessThatExitsLeavesNoRelayKeyOpen", () =>
  withHost(SHARED, {}, async (rig) => {
    const call = rig.call("", "A", { agent: "x" });
    const proc = await rig.process(0);
    await proc.awaitLines(1);
    proc.exit(0);
    await call;
    await rig.settle();
    const before = rig.state.serves.length;
    let allowed = false;
    try {
      allowed = (await rig.hook(0, grepInput("needle", "late", ""))).allow;
    } catch (failure) {
      allowed = failure instanceof Error ? false : true; // no answer at all: the key is gone
    }
    assert.equal(allowed, false, "a hook on the key of an exited process was allowed");
    assert.equal(rig.state.serves.length, before, "a hook on the key of an exited process reached the serve handler");
  }));

// The open of a server's host session is given the line asked of the host as its transcript as well as its opening, so a CLI that reads
// either is written the same words.
test("CliHostCarry.TheHostsOpenIsGivenItsLineAsTheTranscript", () =>
  withHost(SHARED, { settings: routesSetting(routeEntry("far/small", "small", FAR)) }, async (rig) => {
    const a = rig.call("", "A");
    const proc = await rig.process(0);
    await proc.awaitLines(1);
    rig.call("", "REVIEW-ME", { route: "far/small", model: "small", baseUrl: FAR, system: "SYSTEM-R" });
    await awaitTickets(proc, 1);
    const hostOpen = proc.lines().filter((line) => line && typeof line === "object" && "open" in line && line.host === true).at(-1);
    assert.ok(hostOpen, "no host session was opened in the server");
    assert.ok(hostOpen.text);
    assert.ok(hostOpen.transcript, "the host's open request carried no transcript");
    assert.equal(hostOpen.transcript, hostOpen.text, "the host's transcript and opening are not the same words");
    proc.answer(proc.callOf("A"), "echo:A");
    await a;
  }));

// ---- a host conversation runs on its block's mode ----------------------------------------------------------------------------

const startMode = async (rig, index) => (await rig.startRequest(index)).start_mode ?? "";
const startText = (request, member) => (request && typeof request[member] === "string" ? request[member] : "");

// A plain call of a vendor whose block names a host conversation takes the block's mode and is carried: its words go to the host as a
// request for a subagent, and the subagent's text is the call's answer.
test("CliHostCarry.APlainCallOfAHostConversationRunsAsItsSubagent", () =>
  withHost(HOST, {}, async (rig) => {
    const plain = rig.call("", "PLAIN-ASKS");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    assert.ok((await runSubagent(rig, proc, 0, distinct(ticketsOf(proc))[0], "u1", "a1", "plain answer")).allow);
    const answer = await plain;
    assert.ok(!answer.body.error, answer.body.error);
    assert.equal(answer.body.content, "plain answer");
    assert.equal(rig.spawns(), 1);
  }));

// The host conversation is one process, started on the mode its block names, whoever starts it.
test("CliHostCarry.AHostConversationStartsOnItsBlocksMode_APlainCallStartsIt", () =>
  withHost(HOST, {}, async (rig) => {
    rig.call("", "PLAIN-ASKS");
    await rig.process(0);
    assert.equal(await startMode(rig, 0), "mcp", "the host was started on another mode than its block names");
  }));

test("CliHostCarry.AHostConversationStartsOnItsBlocksMode_ANamedConversationStartsIt", () =>
  withHost(HOST, {}, async (rig) => {
    rig.call("chat", "CHAT-ASKS");
    await rig.process(0);
    assert.equal(await startMode(rig, 0), "mcp", "the host was started on another mode than its block names");
  }));

// The host a call starts is given none of the call's words: the call's words travel in the subagent's request, and the host's first
// message is not theirs.
test("CliHostCarry.AHostAPlainCallStartsIsGivenNoWordsOfTheCall", () =>
  withHost(HOST, {}, async (rig) => {
    rig.call("chat", "CALLERS-WORDS");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    const request = await rig.startRequest(0);
    assert.ok(request && typeof request === "object", "the vendor's start wrote no request");
    assert.equal(startText(request, "opening"), "", JSON.stringify(request));
    assert.equal(startText(request, "transcript"), "", `the start carries the call's transcript: ${JSON.stringify(request)}`);
    assert.ok(!request.messages || request.messages.length === 0, `the start carries the call's messages: ${JSON.stringify(request)}`);
    assert.equal(written(proc, "CALLERS-WORDS"), false, "the host's first message holds the call's words");
  }));

// The host a call starts runs at the host's own effort. A host that names none runs at none, not at the call's.
test("CliHostCarry.AHostAPlainCallStartsRunsAtTheHostsOwnEffort", () =>
  withHost(HOST, { edit: (facts) => { delete facts.process.host.effort; } }, async (rig) => {
    rig.call("chat", "CHAT-ASKS", { effort: "high" });
    await rig.process(0);
    const request = await rig.startRequest(0);
    assert.ok(request && typeof request === "object", "the vendor's start wrote no request");
    assert.equal(startText(request, "effort"), "", `the host runs at the call's effort: ${JSON.stringify(request)}`);
  }));

// A carried call's prompt holds its context segments where the call put them: those before the call's words ahead of them, those after
// behind them.
test("CliHostCarry.ACarriedCallsPromptHoldsItsContextInPlace", () =>
  withHost(HOST, { edit: (facts) => { facts.modes.conversation.context = "message"; facts.mcp.context = "message"; } }, async (rig) => {
    const segments = [
      { id: "memory:note:1:1", type: "Memory", text: "MEM-BEFORE" },
      { id: "memory:note:2:1", type: "Memory", text: "MEM-AFTER", place: "after" },
    ];
    rig.call("chat", "ASK-WORDS", { segments });
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    const started = await rig.hook(0, spawnInput("Task", "general", `go ${distinct(ticketsOf(proc))[0]}`, "u1"));
    assert.ok(started.allow, started.reason);
    const prompt = String(started.input.prompt ?? "");
    const first = prompt.indexOf("MEM-BEFORE");
    const words = prompt.indexOf("ASK-WORDS");
    const last = prompt.indexOf("MEM-AFTER");
    assert.notEqual(words, -1, `the subagent's prompt lacks the call's words: ${prompt}`);
    assert.notEqual(first, -1, `the subagent's prompt lacks the segment placed before: ${prompt}`);
    assert.notEqual(last, -1, `the subagent's prompt lacks the segment placed after: ${prompt}`);
    assert.ok(first < words, prompt);
    assert.ok(words < last, prompt);
  }));

// ---- a host start names Beethoven's server -----------------------------------------------------------------------------------

/** Checks that the start request names Beethoven's MCP server, lists the served tool as served and carries the relay's MCP command
 *  beside its hook command. */
function expectStartNamesTheBeethovenServer(request) {
  assert.ok(request && typeof request === "object", "the vendor's start wrote no request");
  assert.equal(startText(request, "server_name"), "bvn", `the start names no server for Beethoven: ${JSON.stringify(request)}`);
  const served = (request.served ?? []).map((one) => (typeof one === "string" ? one : one?.name));
  assert.ok(served.includes("echo"), `the start lists no served tools: ${JSON.stringify(request)}`);
  const relay = request.relay && typeof request.relay === "object" ? request.relay : {};
  assert.ok(Array.isArray(relay.mcp) && relay.mcp.length >= 2, `the start lacks the relay's MCP command: ${JSON.stringify(relay)}`);
}

// A host that a plain call starts is given Beethoven's server by name and the tools it serves, as a host a coordinator starts is: the key
// it opens carries the relay's MCP command and the serve handler answers with the server and its tools.
test("CliHostCarry.AHostAPlainCallStartsNamesBeethovensServerAndItsServedTools", () =>
  withHost(HOST, {}, async (rig) => {
    rig.call("", "PLAIN-ASKS");
    await rig.process(0);
    expectStartNamesTheBeethovenServer(await rig.startRequest(0));
  }));

test("CliHostCarry.AHostANamedConversationStartsNamesBeethovensServer", () =>
  withHost(HOST, {}, async (rig) => {
    rig.call("chat", "CHAT-ASKS");
    await rig.process(0);
    expectStartNamesTheBeethovenServer(await rig.startRequest(0));
  }));

// ---- a model whose plan has lapsed -------------------------------------------------------------------------------------------

// A model whose plan has lapsed (pay as you go is off) is neither a route's model nor a subagent the host defines: the host's start
// defines the model its plan still covers and not the lapsed one.
test("CliHostCarry.ALapsedModelIsNotDefinedAsASubagent", () =>
  withHost(HOST, {
    edit: (facts) => {
      facts.plans = [{ id: "gold", name: "Gold" }, { id: "silver", name: "Silver" }];
      facts.lapse_words = ["plan has lapsed"];
      facts.models = [{ id: "small", on: true, plans: ["gold"] }, { id: "large", on: true, plans: ["silver"] }];
    },
  }, async (rig) => {
    rig.engine.stateSeed(HOST, "plans", { lapsed: { gold: { since_ms: 1761000000000, by: "call", words: "Your plan has lapsed" } } });
    const chat = rig.call("chat", "TEXT-OF-L", { model: "large" });
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    assert.ok((await runSubagent(rig, proc, 0, distinct(ticketsOf(proc))[0], "u1", "a1", "carried-large")).allow);
    await chat;
    const definitions = await rig.definitions(0);
    assert.ok(defines(definitions, "large"), `the host's start defined no subagent on the model its plan covers: ${JSON.stringify(definitions)}`);
    assert.ok(!defines(definitions, "small"), `the host's start defined a subagent on a model whose plan lapsed: ${JSON.stringify(definitions)}`);
  }));

// ---- the host's queue of turns stays in step ---------------------------------------------------------------------------------

/** How many of the messages written to the process hold the ticket @p ticket. */
const timesAsked = (proc, ticket) => ticketsOf(proc).filter((one) => one === ticket).length;

/** Plays the made-up CLI for request number @p index of process @p process: waits for its ticket, starts the subagent @p caller for it
 *  by the call @p useId, and ends the host's turn for the ticket. Answers what the start's hook printed. */
async function startSubagent(rig, proc, index, useId, caller, process = 0) {
  await awaitTickets(proc, index + 1);
  const printed = await rig.hook(process, spawnInput("Task", "general", `go ${distinct(ticketsOf(proc))[index]}`, useId));
  if (printed.allow) proc.say([spawnedEvent(useId, caller), hostEnd()]);
  return printed;
}

// A host turn nobody asked for (the CLI begins one on a background subagent's end) ends with a turn end the plugin marks host_own. That
// end ends no call's turn and takes no place in the host's queue of turns: the turn end that follows it is still the turn end of the line
// the host was written last. Its usage is the host's own.
test("CliHostCarry.AHostTurnNobodyAskedForEndsNoCallsTurnAndTakesNoPlaceInTheQueue", () =>
  withHost(HOST, {}, async (rig) => {
    const x = rig.call("chat", "TEXT-OF-X");
    const proc = await rig.process(0);
    assert.ok((await startSubagent(rig, proc, 0, "u1", "a1")).allow);

    const probe = rig.call("reviewer", "TEXT-OF-PROBE");
    await awaitTickets(proc, 2);
    const probeTicket = distinct(ticketsOf(proc))[1];
    proc.say([hostOwnUsage(), { name: "turn_end", host_own: true }]);
    assert.equal(await doneAfterSettle(rig, x), false, "the end of a turn nobody asked for ended a call's turn");
    assert.equal(await doneAfterSettle(rig, probe), false);
    assert.equal(timesAsked(proc, probeTicket), 1, "the end of a turn nobody asked for was taken for a line's turn end");
    // The line's own turn ends with nothing started: the request is asked once more.
    proc.say([hostEnd()]);
    await awaitUntil(proc, () => timesAsked(proc, probeTicket) >= 2);
    await rig.settle();
    assert.equal(rig.engine.usage.filter((record) => record.tokens_in === 4).length, 1);
  }));

/** The mark a request's text asks the vendor to write back on the carried line it is given. */
const mark = (text) => `[mark:${text}]`;
const NO_TURN = "[no-turn]";
const RPC = "[rpc]";

// A carried subagent's usage is the share of a call the host already counted: it is filed under the subagent's route with counts_call
// false, so the day's call count does not move for it; the host's own turn is one more call.
test("CliHostCarry.ACarriedSubagentsUsageIsFiledAsNotCountingACall", () =>
  withHost(HOST, {}, async (rig) => {
    const x = rig.call("chat", "TEXT-OF-X");
    const proc = await rig.process(0);
    assert.ok((await startSubagent(rig, proc, 0, "u1", "a1")).allow);
    proc.say([{ ...usageEvent(7, 0, 3), caller: "a1" }, hostOwnUsage()]);
    await rig.engine.awaitUsage((lines) => lines.some((one) => one.tokens_in === 4) && lines.some((one) => one.tokens_in === 7));
    for (const record of rig.engine.usage) {
      if (record.tokens_in === 7) assert.equal(record.counts_call, false, "a carried subagent's usage counted as one more call");
      if (record.tokens_in === 4) assert.equal(record.counts_call, true, "the host's own turn did not count as a call");
    }
    assert.equal(await doneAfterSettle(rig, x), false);
  }));

// The host's own usage arriving after its turn's own record is filed is figures only: the first usage of a turn counts as a call, a
// second one before the turn ends does not, and the first of the next turn counts again.
test("CliHostCarry.AUsageAfterItsTurnsRecordIsFiledAsNotCountingACall", () =>
  withHost(HOST, {}, async (rig) => {
    const x = rig.call("chat", "TEXT-OF-X");
    const proc = await rig.process(0);
    assert.ok((await startSubagent(rig, proc, 0, "u1", "a1")).allow);
    proc.say([usageEvent(4, 0, 1), usageEvent(9, 0, 2), { name: "turn_end", host_own: true }, usageEvent(11, 0, 3)]);
    await rig.engine.awaitUsage((lines) => [4, 9, 11].every((tokens) => lines.some((one) => one.tokens_in === tokens)));
    for (const record of rig.engine.usage) {
      if (record.tokens_in === 4 || record.tokens_in === 11) assert.equal(record.counts_call, true, `the first usage of a turn (${record.tokens_in}) did not count as a call`);
      if (record.tokens_in === 9) assert.equal(record.counts_call, false, "a usage after its turn's own record counted as one more call");
    }
    assert.equal(await doneAfterSettle(rig, x), false);
  }));

// A line of a carried request that was partly written (its lines went to the process, then its rpc was refused) leaves the host's reading
// of it unknown: the host's process is ended, its riders told, and no place in the queue of turns is kept for the line. A later call rides
// a new process, whose queue is clean.
test("CliHostCarry.APartlyWrittenCarriedLineEndsTheHostsProcessAndKeepsNoPlace", () =>
  withHost(HOST, {}, async (rig) => {
    const chat = rig.call("chat", "REQ-ONE");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    assert.ok((await rig.hook(0, spawnInput("Task", "general", `go ${distinct(ticketsOf(proc))[0]}`, "t1"))).allow);

    const partial = rig.call("reviewer", `REQ-TWO ${mark(RPC)}`);
    assert.equal((await partial).body.finish_reason, "error");
    await rig.engine.changed(() => rig.started[0].killed || rig.started[0].exited, "the host's process went on after a line of it was only partly written");
    const riding = await chat;
    assert.ok(String(riding.body.error).startsWith("server gone"), riding.body.error);

    rig.call("planner", "REQ-THREE");
    const renewed = await rig.process(1);
    await awaitTickets(renewed, 1);
    const probeTicket = distinct(ticketsOf(renewed))[0];
    // The new host's first turn end is the later call's own: with nothing started, its request is asked once more.
    renewed.say([hostEnd()]);
    await awaitUntil(renewed, () => timesAsked(renewed, probeTicket) >= 2);
  }));

// A carried request's line asked for while another request's host turn runs (the plugin's plan for it begins no turn) is never written
// into that turn: it is held until that turn's end arrives, then written once, as a turn of its own. The host's queue of turns does not
// fall behind: the turn end after the held line's own is the turn end of the line written after it.
test("CliHostCarry.ACarriedLineAskedForWhileATurnRunsIsHeldAndTakesATurnOfItsOwn", () =>
  withHost(HOST, {}, async (rig) => {
    const x = rig.call("chat", "TEXT-OF-X");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    assert.ok((await rig.hook(0, spawnInput("Task", "general", `go ${distinct(ticketsOf(proc))[0]}`, "u1"))).allow);

    const y = rig.call("reviewer", `TEXT-OF-Y ${mark(NO_TURN)}`);
    await rig.settle();
    assert.equal(distinct(ticketsOf(proc)).length, 1, "the second request's line was written into the running turn");

    proc.say([spawnedEvent("u1", "a1"), deltaEvent("a1", "carried x"), doneEvent("u1"), hostEnd()]);
    assert.equal((await x).body.content, "carried x");
    await awaitTickets(proc, 2);
    const tickets = distinct(ticketsOf(proc));
    assert.ok((await rig.hook(0, spawnInput("Task", "general", `go ${tickets[1]}`, "u2"))).allow);

    rig.call("planner", "TEXT-OF-Z");
    await awaitTickets(proc, 3);
    const probeTicket = distinct(ticketsOf(proc))[2];
    proc.say([spawnedEvent("u2", "a2"), hostEnd()]);
    await rig.settle();
    assert.equal(timesAsked(proc, probeTicket), 1, "the held line's turn end was taken for a later line's");
    proc.say([hostEnd()]);
    await awaitUntil(proc, () => timesAsked(proc, probeTicket) >= 2);
    assert.equal(timesAsked(proc, tickets[1]), 1, "the held line was written more than once");
    assert.equal(await doneAfterSettle(rig, y), false, "the held request ended before its subagent did");
  }));

// ---- a start the host did not make -------------------------------------------------------------------------------------------

/** The end of a turn the CLI began itself (a background subagent ended) although a line of the library was written before it. */
const hostBegunEnd = () => ({ name: "turn_end", host_begun: true });

// A host turn that ends without the asked start is the host's miss, not the end of the agent's turn: the request is asked again at each
// such turn end, as often as the setting says, and the call is served when the start comes.
test("CliHostCarry.AMissedStartIsAskedAgainAsOftenAsItsSettingSaysAndServedWhenTheStartComes", () =>
  withHost(HOST, { library: { start_asks: 4 } }, async (rig) => {
    const x = rig.call("reviewer", "TEXT-OF-X");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    const ticket = distinct(ticketsOf(proc))[0];
    for (let missed = 1; missed <= 3; missed += 1) {
      proc.say([hostEnd()]);
      assert.equal(await doneAfterSettle(rig, x), false, `the call ended at miss number ${missed} of the four the setting allows`);
      await awaitUntil(proc, () => timesAsked(proc, ticket) >= missed + 1);
    }
    assert.equal(distinct(ticketsOf(proc)).length, 1, "a missed request was asked again under another ticket");
    assert.ok((await runSubagent(rig, proc, 0, ticket, "u1", "a1", "served at last")).allow);
    const answer = await x;
    assert.ok(!answer.body.error, `the call the host started late was not served: ${answer.body.error}`);
    assert.equal(answer.body.content, "served at last");
    assert.equal(timesAsked(proc, ticket), 4, "the request was asked again after its start came");
  }));

// Past the setting the call fails, once, as any failed call of a route does: no answer, the finish reason "error", the words that say the
// host did not start the subagent, and no limit named.
test("CliHostCarry.PastItsSettingAMissedStartIsAFailedCallLikeAnyOther", () =>
  withHost(HOST, { library: { start_asks: 3 } }, async (rig) => {
    const x = rig.call("reviewer", "TEXT-OF-X");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    const ticket = distinct(ticketsOf(proc))[0];
    for (let missed = 1; missed <= 3; missed += 1) {
      proc.say([hostEnd()]);
      await rig.settle();
    }
    const answer = await x;
    assert.equal(timesAsked(proc, ticket), 3, "the request was not asked the three times the setting says");
    assert.equal(answer.body.finish_reason, "error");
    assert.ok(String(answer.body.error).includes("the host session did not start the subagent"), answer.body.error);
    assert.ok(!answer.body.limit, "a missed start was read as a limit of the route");
  }));

// The first time the host misses a start is said aloud: an ERROR that names the host, the agent whose start was missed (its role) and how
// many times of how many it has been asked.
test("CliHostCarry.TheFirstMissedStartIsAnErrorNamingTheHostTheAgentAndTheCount", () =>
  withHost(HOST, { library: { start_asks: 3 } }, async (rig) => {
    rig.engine.logStart();
    const x = rig.call("reviewer", "TEXT-OF-X");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    const ticket = distinct(ticketsOf(proc))[0];
    proc.say([hostEnd()]);
    await rig.settle();
    await awaitUntil(proc, () => timesAsked(proc, ticket) >= 2);
    const said = (await rig.engine.logTake()).filter((line) => line.includes("[ERROR") && line.includes("did not start the subagent")).at(-1) ?? "";
    assert.notEqual(said, "", "the first missed start of the host was not logged as an ERROR");
    assert.ok(said.includes(HOST), `the ERROR does not name the host: ${said}`);
    assert.ok(said.includes("reviewer"), `the ERROR does not name the agent: ${said}`);
    assert.ok(said.includes("asked 1 of 3"), `the ERROR does not say how many times it was asked: ${said}`);
    assert.equal(await doneAfterSettle(rig, x), false);
  }));

// Three requests are written to the host and it starts only the second: at their turn ends each of the other two is asked again, the
// started one is not, and when their starts come every call is served by its own subagent.
test("CliHostCarry.OfSeveralRequestsTheHostStartsOnlySomeTheOthersAreAskedAgainAndNoneTwice", () =>
  withHost(HOST, {}, async (rig) => {
    const x = rig.call("chat", "TEXT-OF-X");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    const y = rig.call("reviewer", "TEXT-OF-Y");
    await awaitTickets(proc, 2);
    const z = rig.call("planner", "TEXT-OF-Z");
    await awaitTickets(proc, 3);
    const tickets = distinct(ticketsOf(proc));
    assert.equal(tickets.length, 3);

    assert.ok((await rig.hook(0, spawnInput("Task", "general", `go ${tickets[1]}`, "u2"))).allow);
    proc.say([spawnedEvent("u2", "a2"), hostEnd(), hostEnd(), hostEnd()]);
    await awaitUntil(proc, () => timesAsked(proc, tickets[0]) >= 2 && timesAsked(proc, tickets[2]) >= 2);
    await rig.settle();
    assert.equal(timesAsked(proc, tickets[0]), 2);
    assert.equal(timesAsked(proc, tickets[2]), 2);
    assert.equal(timesAsked(proc, tickets[1]), 1, "the request the host started was asked again");
    assert.equal(await doneAfterSettle(rig, x), false, "a request the host did not start was lost");
    assert.equal(await doneAfterSettle(rig, z), false, "a request the host did not start was lost");

    assert.ok((await rig.hook(0, spawnInput("Task", "general", `go ${tickets[0]}`, "u1"))).allow);
    assert.ok((await rig.hook(0, spawnInput("Task", "general", `go ${tickets[2]}`, "u3"))).allow);
    proc.say([spawnedEvent("u1", "a1"), spawnedEvent("u3", "a3"), deltaEvent("a1", "for x"), doneEvent("u1"), deltaEvent("a2", "for y"), doneEvent("u2"),
              deltaEvent("a3", "for z"), doneEvent("u3"), hostEnd(), hostEnd()]);
    assert.equal((await x).body.content, "for x");
    assert.equal((await y).body.content, "for y");
    assert.equal((await z).body.content, "for z");
  }));

// The end of a turn the CLI began itself, read while a request's line waits to be read by the host, is not that line's turn end: the host
// has not seen the line yet, so nothing was missed. The request is not asked again, its call does not fail however many such turns end,
// and it is served when the host reaches the line and starts it.
test("CliHostCarry.TheEndOfATurnTheHostBeganItselfIsNoMissOfTheLineWrittenBeforeIt", () =>
  withHost(HOST, {}, async (rig) => {
    const x = rig.call("reviewer", "TEXT-OF-X");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    const ticket = distinct(ticketsOf(proc))[0];
    for (let own = 1; own <= 3; own += 1) {
      proc.say([hostBegunEnd()]);
      await rig.settle();
      assert.equal(timesAsked(proc, ticket), 1, `the end of the host's own turn number ${own} was counted as a miss of the line written before it`);
      assert.equal(await doneAfterSettle(rig, x), false, `the end of the host's own turn number ${own} failed the call`);
    }
    assert.ok((await runSubagent(rig, proc, 0, ticket, "u1", "a1", "read at last")).allow);
    const answer = await x;
    assert.ok(!answer.body.error, answer.body.error);
    assert.equal(answer.body.content, "read at last");
  }));

// ---- the words a carried request fails with ----------------------------------------------------------------------------------

/** The words of the library's section @p id with its slots put in; "" when the section is absent. */
function sectionWords(id, values = {}) {
  const xml = libraryFile("prompts/system/cli_host.en.xml");
  const at = xml.indexOf(`id="${id}"`);
  if (at < 0) return "";
  const open = xml.indexOf("<p>", at);
  const close = xml.indexOf("</p>", open);
  let words = xml.slice(open + 3, close);
  for (const [name, value] of Object.entries(values)) words = words.split(`{${name}}`).join(value);
  return words;
}
/** The words of a request asked twice and missed. */
const missedWords = (id, more = {}) => sectionWords(id, { asked: "2", ...more });

/** A plain call on the host, owned by a caller that serves its tools, taken to its second miss; @p between runs once the host was asked
 *  and before the first miss. Answers the error the failed call ended in. */
async function errorAfterTwoMisses(rig, between) {
  const x = rig.call("chat", "TEXT-OF-X", { agent: "agent-x" });
  const proc = await rig.process(0);
  await awaitTickets(proc, 1);
  if (between) await between(proc);
  proc.say([hostEnd()]);
  await awaitUntil(proc, () => ticketsOf(proc).length >= 2);
  proc.say([hostEnd()]);
  const answer = await x;
  assert.equal(answer.body.finish_reason, "error");
  return String(answer.body.error);
}

/** The hook of a start that carries no ticket, which the serve handler is to refuse. */
const startWithNoTicket = async (rig, useId) => {
  const refused = await rig.hook(0, spawnInput("Task", "general", "go with no ticket", useId));
  assert.equal(refused.allow, false, "a start that carries no ticket is refused");
  return refused;
};

// A request whose host never reached the hook with a start fails in the section cli_host.start_missed_unheard.
test("CliHostCarryWords.AMissedRequestWithNoStartAtTheHookFailsInTheSectionsWords", () =>
  withHost(HOST, { library: { start_asks: 2 } }, async (rig) => {
    const words = missedWords("cli_host.start_missed_unheard");
    assert.notEqual(words, "", "the library's prompts hold no section cli_host.start_missed_unheard");
    const error = await errorAfterTwoMisses(rig);
    assert.ok(error.includes(words), `the failure is not the section's words (${words}): ${error}`);
  }));

// A request whose start the hook allowed fails in the section cli_host.start_missed_allowed.
test("CliHostCarryWords.AMissedRequestWhoseStartWasAllowedFailsInTheSectionsWords", () =>
  withHost(HOST, { library: { start_asks: 2 } }, async (rig) => {
    const words = missedWords("cli_host.start_missed_allowed");
    assert.notEqual(words, "");
    const error = await errorAfterTwoMisses(rig, async (proc) => {
      const allowed = await rig.hook(0, spawnInput("Task", "general", `go ${distinct(ticketsOf(proc))[0]}`, "u1"));
      assert.ok(allowed.allow, `the start that carries the ticket is allowed: ${allowed.reason}`);
    });
    assert.ok(error.includes(words), `the failure is not the section's words (${words}): ${error}`);
  }));

// A request whose start the hook refused, with a reason, fails in the section cli_host.start_missed_refused carrying that reason.
test("CliHostCarryWords.AMissedRequestWhoseStartWasRefusedFailsInTheSectionsWordsWithTheReason", () =>
  withHost(HOST, { library: { start_asks: 2 } }, async (rig) => {
    rig.state.spawnVerdict = { allow: false, reason: "REASON-OF-THE-HANDLER" };
    const words = missedWords("cli_host.start_missed_refused", { reason: "REASON-OF-THE-HANDLER" });
    assert.notEqual(words, "");
    const error = await errorAfterTwoMisses(rig, () => startWithNoTicket(rig, "u1"));
    assert.ok(error.includes(words), `the failure is not the section's words (${words}): ${error}`);
  }));

// An allowed start is not replaced by a refusal heard after it: the request still fails in the words of an allowed start.
test("CliHostCarryWords.AnAllowedStartIsNotReplacedByARefusalHeardAfterIt", () =>
  withHost(HOST, { library: { start_asks: 2 } }, async (rig) => {
    rig.state.spawnVerdict = { allow: false, reason: "REASON-OF-THE-HANDLER" };
    const words = missedWords("cli_host.start_missed_allowed");
    assert.notEqual(words, "");
    const error = await errorAfterTwoMisses(rig, async (proc) => {
      assert.ok((await rig.hook(0, spawnInput("Task", "general", `go ${distinct(ticketsOf(proc))[0]}`, "u1"))).allow);
      await startWithNoTicket(rig, "u2");
    });
    assert.ok(error.includes(words), `the failure is not the allowed start's words (${words}): ${error}`);
  }));

// A refusal is replaced by an allowed start heard after it.
test("CliHostCarryWords.ARefusalIsReplacedByAnAllowedStartHeardAfterIt", () =>
  withHost(HOST, { library: { start_asks: 2 } }, async (rig) => {
    rig.state.spawnVerdict = { allow: false, reason: "REASON-OF-THE-HANDLER" };
    const words = missedWords("cli_host.start_missed_allowed");
    assert.notEqual(words, "");
    const error = await errorAfterTwoMisses(rig, async (proc) => {
      await startWithNoTicket(rig, "u1");
      assert.ok((await rig.hook(0, spawnInput("Task", "general", `go ${distinct(ticketsOf(proc))[0]}`, "u2"))).allow);
    });
    assert.ok(error.includes(words), `the failure is not the allowed start's words (${words}): ${error}`);
  }));

// A refusal that gave no reason is told in the section cli_host.no_reason_given, put where the reason goes.
test("CliHostCarryWords.AMissedRequestWhoseStartWasRefusedWithNoReasonSaysSoInTheSectionsWords", () =>
  withHost(HOST, { library: { start_asks: 2 } }, async (rig) => {
    rig.state.spawnVerdict = { allow: false, reason: "" };
    const none = sectionWords("cli_host.no_reason_given");
    assert.notEqual(none, "");
    const words = missedWords("cli_host.start_missed_refused", { reason: none });
    assert.notEqual(words, "");
    const error = await errorAfterTwoMisses(rig, () => startWithNoTicket(rig, "u1"));
    assert.ok(error.includes(words), `the failure is not the section's words (${words}): ${error}`);
  }));

// A call on a model the host was not started with a definition for (a route registered after the host's start) fails in the section
// cli_host.no_subagent_model, which names the model.
test("CliHostCarryWords.ACallOnAModelTheHostHasNoSubagentForFailsInTheSectionsWords", () =>
  withHost(HOST, {}, async (rig) => {
    const first = rig.call("chat", "TEXT-OF-S", { model: "small" });
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    assert.ok(!defines(await rig.definitions(0), "medium"), "the case's premise: the host was started with no subagent on medium");
    // A route on a model the host's start did not define: it is registered now, after the host's definitions were made.
    const second = rig.call("reviewer", "TEXT-OF-M", { model: "medium", route: "hosted_echo_host/medium" });
    const answer = await second;
    assert.equal(answer.body.finish_reason, "error");
    const words = sectionWords("cli_host.no_subagent_model", { model: "medium" });
    assert.notEqual(words, "");
    assert.ok(String(answer.body.error).includes(words), `the failure is not the section's words (${words}): ${answer.body.error}`);
    await stopCall(rig, first);
  }));

// ---- the fact that a process sends the plugin's route models at a session's open ---------------------------------------------

const dropHost = (facts) => { delete facts.process.host; };
const dropMcpWord = (facts) => { facts.process.carries = facts.process.carries.filter((one) => one !== "mcp"); };

// A session on a vendor whose process carries sessions and hosts no subagents still opens with the plugin's route models.
test("CliHostCarry.ASessionsProcessWithNoHostStillOpensWithTheRouteModels", () =>
  withHost(SHARED, { edit: dropHost }, async (rig) => {
    rig.call("", "PLAIN");
    await rig.process(0);
    const request = await rig.startRequest(0);
    assert.ok(request && typeof request === "object", "the vendor's start wrote no request");
    assert.deepEqual(request.route_models, ["small", "large"], `the start did not list its plugin's route models: ${JSON.stringify(request)}`);
    assert.ok(!("subagents" in request), `a process with no host block was given definitions: ${JSON.stringify(request)}`);
  }));

// The fact has a name of its own: a process block that says sends_route_models opens its sessions with the route models, though its
// carries hold no word of the retired slot.
test("CliHostCarry.AProcessThatSaysItSendsRouteModelsOpensItsSessionsWithThem", () =>
  withHost(SHARED, { edit: (facts) => { dropHost(facts); dropMcpWord(facts); facts.process.sends_route_models = true; } }, async (rig) => {
    rig.call("", "PLAIN");
    await rig.process(0);
    assert.deepEqual((await rig.startRequest(0)).route_models, ["small", "large"], "the start did not list its plugin's route models though its process says it sends them");
  }));

// A process that does not say it sends them opens its sessions without them: the carries list alone decides nothing.
test("CliHostCarry.AProcessThatDoesNotSaySoOpensItsSessionsWithNoRouteModels", () =>
  withHost(SHARED, { edit: (facts) => { dropHost(facts); dropMcpWord(facts); delete facts.process.sends_route_models; } }, async (rig) => {
    rig.call("", "PLAIN");
    await rig.process(0);
    assert.ok(!("route_models" in (await rig.startRequest(0))), "a process that does not say it sends route models sent them");
  }));

// ---- the server and the tools a session is opened with -----------------------------------------------------------------------
//
// A session's request names them in one of two forms: a request that names Beethoven's server lists the tools it serves in `served` (each
// a name, or an object that names itself), and a plain call whose caller serves tools lists their names in `served_tools`. The library
// reads them in relay.js, carry.js and the four vendors that start a session with the server. Each case runs one reader's own export on a
// request, as a module of the product plugin that owns it, with nothing started and nothing written.

const BVN_SERVER = "bvn";
const serverWords = () => ["relay.exe", "--session", "key"];

/** A session's request: @p served and @p servedTools as it lists them, @p serverName as it names the server ("" names none). */
const sessionRequest = (served, servedTools, serverName, mode = "server") => ({
  dir: "/ram/session", mode, server_name: serverName, served, served_tools: servedTools, transcript: "t", opening: "t", system_prompt: "s",
  relay: { mcp: serverWords(), hook: [], hook_line: "hook" },
  subagents: [{ name: "a", description: "d", prompt: "p" }],
});
/** A request that names the server and lists the tools it serves as objects: a coordinator's form. */
const namingRequest = (mode = "server") => sessionRequest([{ name: "read_file" }, { name: "done" }], [], BVN_SERVER, mode);
/** A plain call whose caller serves tools: it names no server and lists the tools' names. */
const plainServingRequest = () => sessionRequest([], ["read_file", "history", "done"], "");
/** A plain call whose caller serves no tools. */
const plainBareRequest = () => sessionRequest([], [], "");
/** A request that names the server and lists its tools as a name, an object and the same name again as an object. */
const mixedRequest = () => sessionRequest(["read_file", { name: "done" }, { name: "read_file" }], [], BVN_SERVER);

/** An engine with the product plugin @p id loaded (this library's own copy of it, tests/fixtures/product_plugins/<id>/; the library's folder for cli_host); @p body gets it with `run(imports, body)`,
 *  a module of that plugin's world whose answer is the JSON the body leaves in globalThis.bvnCase. The host answers the plugin's own
 *  facts file and nothing else. */
async function withProduct(id, body) {
  const folder = productFolder(id);
  const manifest = JSON.parse(readFileSync(join(folder, "plugin.json"), "utf8"));
  const engine = await caseEngine();
  try {
    engine.onExit("serve", (frame) => (frame.op === "open_key" ? { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [] } : {}));
    const programs = {};
    for (const program of manifest.capabilities?.process?.programs ?? []) programs[program] = `/ram/bin/${program}`;
    await engine.load({ folder, libraries: { cli_host: engine.library("cli_host") }, programs });
    const facts = existsSync(join(folder, "cli.json")) ? readFileSync(join(folder, "cli.json"), "utf8") : "{}";
    engine.onExit("module_op", (frame) => (frame.op === "asset.read" ? { ok: true, result: { text: facts }, error_token: "" } : { ok: false, result: null, error_token: "unavailable" }));
    await body({
      engine,
      async run(imports, source) {
        const answer = await engine.script(`${imports}\nif (typeof globalThis.console === "undefined") { globalThis.console = { log() {}, warn() {}, error() {} }; }\n${source}`);
        assert.equal(answer.error, undefined, `${id}: ${answer.error}`);
        return answer.value;
      },
    });
  } finally {
    engine.stop();
  }
}

const RELAY = 'import * as relay from "plugin:cli_host/lib/relay.js";';
const CARRY = 'import * as carry from "plugin:cli_host/lib/carry.js";';
const VENDOR = 'import * as v from "./lib/vendor.js";';
const answerOf = (value) => `globalThis.bvnCase = JSON.stringify(${value});`;

/** The relay words of the session of @p request, as the library gives them to a session's server. */
const relayWordsFor = (host, request) => host.run(RELAY, answerOf(`relay.forSession({ mcp: ${JSON.stringify(serverWords())} }, ${JSON.stringify(request)}).mcp`));
/** The words the library gives a session's server when the request lists @p tools. */
const relayWordsListing = (tools) => [...serverWords(), "--tools", tools];
/** The tools of @p request a host's subagents are listed, as the carrying module reads them off its spec. */
const carriedToolsOf = (host, request) => host.run(CARRY, answerOf(`carry.missingTools({ subagentTools: [] }, { request: ${JSON.stringify(request)} })`));

const OPENCODE_SESSION = (request, server) => `const made = v.cliOpen({ call: "c1", state: { sessions: {}, pending: {}, server: ${JSON.stringify(server)} }, request: ${JSON.stringify(request)} });
const held = made.state.pending.c1;
globalThis.bvnCase = JSON.stringify({ server: held.server, tools: held.tools, coordinator: held.coordinator });`;
const GROK_SESSION = (request, server) => `const made = v.cliOpen({ call: "c1", state: { sessions: {}, pending: {}, server: ${JSON.stringify(server)} }, request: ${JSON.stringify(request)} });
const held = made.state.pending.c1;
globalThis.bvnCase = JSON.stringify({ server: held.server, tools: held.tools });`;
const CLAUDE_TOOLS = (request) => `const made = v.cliStart({ mode: "mcp", request: ${JSON.stringify(request)} });
const file = made.files.find((f) => f.path === "agents.json");
globalThis.bvnCase = JSON.stringify(JSON.parse(file.text).a.tools);`;
const CODEX_SERVERS = (request, server) => `const state = { mode: "server", hooks: "trusted", server: ${JSON.stringify(server)}, calls: {}, turns: {}, waiting: {}, kept: {}, threads: {}, mcp: {} };
const made = v.cliOpen({ call: "c1", state, request: ${JSON.stringify(request)} });
const config = made.rpc[0].params.config;
globalThis.bvnCase = JSON.stringify(config && config.mcp_servers ? Object.keys(config.mcp_servers) : []);`;

// The library has one reader of a session's server and tools, and it answers each request form the same way: a request that names the
// server gives its name and the names of the tools it lists, a plain call gives no server and the tools its caller serves, a call that
// serves none gives neither. A tool listed as a name, as an object, or twice, is one tool, in the order it was first listed. Every place
// the library reads them gives what that reader gives for the same request.
test("CliHost.TheSessionsServerAndToolsComeFromOneReader", async () => {
  await withProduct("cli_host", async (host) => {
    const read = (request) => host.run(RELAY, answerOf(`relay.sessionServerAndTools(${JSON.stringify(request)})`));
    assert.deepEqual(await read(namingRequest()), { server: BVN_SERVER, tools: ["read_file", "done"] });
    assert.deepEqual(await read(plainServingRequest()), { server: "", tools: ["read_file", "history", "done"] });
    assert.deepEqual(await read(plainBareRequest()), { server: "", tools: [] });
    assert.deepEqual(await read(mixedRequest()), { server: BVN_SERVER, tools: ["read_file", "done"] });
    const mixed = mixedRequest();
    assert.deepEqual(await relayWordsFor(host, mixed), relayWordsListing("read_file,done"), "the relay's words list a tool twice or not at all");
    assert.deepEqual(await carriedToolsOf(host, mixed), ["read_file", "done"]);
  });
  await withProduct("claude_code_cli", async (host) => {
    assert.deepEqual(await host.run(VENDOR, CLAUDE_TOOLS(mixedRequest())), ["mcp__bvn__read_file", "mcp__bvn__done"], "Claude Code's host defines its subagent with a tool twice");
  });
  await withProduct("opencode_cli", async (host) => {
    assert.deepEqual((await host.run(VENDOR, OPENCODE_SESSION(mixedRequest(), BVN_SERVER))).tools, ["read_file", "done"], "OpenCode's session reads the tools of a request its own way");
  });
  await withProduct("grok_cli", async (host) => {
    assert.deepEqual((await host.run(VENDOR, GROK_SESSION(mixedRequest(), BVN_SERVER))).tools, ["read_file", "done"], "Grok's session reads the tools of a request its own way");
  });
});

// A request that lists the tools its server serves and a plain call that lists the tools its caller serves are each written into the relay's
// words as the tools of the session's agent; a call that serves none leaves the words as the process had them.
test("CliHost.TheRelaysWordsListTheToolsOfTheSessionsRequest", () =>
  withProduct("cli_host", async (host) => {
    assert.deepEqual(await relayWordsFor(host, namingRequest()), relayWordsListing("read_file,done"));
    assert.deepEqual(await relayWordsFor(host, plainServingRequest()), relayWordsListing("read_file,history,done"));
    assert.deepEqual(await relayWordsFor(host, plainBareRequest()), serverWords());
  }));

// A host lists its subagents the tools the session's request serves, once each.
test("CliHost.ACarriedSessionsToolsAreTheToolsItsRequestLists", () =>
  withProduct("cli_host", async (host) => {
    assert.deepEqual(await carriedToolsOf(host, namingRequest()), ["read_file", "done"]);
    assert.deepEqual(await carriedToolsOf(host, mixedRequest()), ["read_file", "done"]);
  }));

// Claude Code's host defines each subagent with the tools of Beethoven's server it was started naming: one for each tool its start lists.
test("CliHost.ClaudesHostDefinesItsSubagentsWithTheToolsOfTheStartsRequest", () =>
  withProduct("claude_code_cli", async (host) => {
    assert.deepEqual(await host.run(VENDOR, CLAUDE_TOOLS(namingRequest("mcp"))), ["mcp__bvn__read_file", "mcp__bvn__done"]);
  }));

// OpenCode's session is given the server its request names (a coordinator's), or the one its process was started with when a plain call
// serves tools, and the tools of whichever form the request lists them in; a call that serves none is given no server.
test("CliHost.OpencodesSessionIsGivenTheServerAndToolsOfItsRequest", () =>
  withProduct("opencode_cli", async (host) => {
    assert.deepEqual(await host.run(VENDOR, OPENCODE_SESSION(namingRequest(), "")), { server: BVN_SERVER, tools: ["read_file", "done"], coordinator: true });
    assert.deepEqual(await host.run(VENDOR, OPENCODE_SESSION(plainServingRequest(), BVN_SERVER)), { server: BVN_SERVER, tools: ["read_file", "history", "done"], coordinator: false });
    assert.deepEqual(await host.run(VENDOR, OPENCODE_SESSION(plainBareRequest(), BVN_SERVER)), { server: "", tools: [], coordinator: false });
  }));

// Grok's session is given the server and tools the same way.
test("CliHost.GroksSessionIsGivenTheServerAndToolsOfItsRequest", () =>
  withProduct("grok_cli", async (host) => {
    assert.deepEqual(await host.run(VENDOR, GROK_SESSION(namingRequest(), "")), { server: BVN_SERVER, tools: ["read_file", "done"] });
    assert.deepEqual(await host.run(VENDOR, GROK_SESSION(plainServingRequest(), BVN_SERVER)), { server: BVN_SERVER, tools: ["read_file", "history", "done"] });
    assert.deepEqual(await host.run(VENDOR, GROK_SESSION(plainBareRequest(), BVN_SERVER)), { server: "", tools: [] });
  }));

// Codex's thread is given Beethoven's server when its request is a coordinator's, and when a plain call's caller serves tools (the process's
// server then); a plain call that serves none is given no server.
test("CliHost.CodexsThreadIsGivenTheServerOfARequestThatServesTools", () =>
  withProduct("codex_cli", async (host) => {
    assert.deepEqual(await host.run(VENDOR, CODEX_SERVERS(namingRequest("mcp"), "")), [BVN_SERVER]);
    assert.deepEqual(await host.run(VENDOR, CODEX_SERVERS(plainServingRequest(), BVN_SERVER)), [BVN_SERVER]);
    assert.deepEqual(await host.run(VENDOR, CODEX_SERVERS(plainBareRequest(), BVN_SERVER)), []);
  }));

// ---- a vendor's tool entry may name aliases for the tool's arguments, and the library reads them for every vendor's hook input --------------

/** The generic call plugin @p id's cliHook reads from @p input, given the facts @p vendorFacts and a state that holds nothing. */
async function hookCallOf(host, input, vendorFacts) {
  const read = await host.run(`${VENDOR}\nimport * as hostFacts from "plugin:cli_host/lib/facts.js";`,
    `hostFacts.bindVendor(v);\nglobalThis.bvnCase = JSON.stringify(v.cliHook({ state: {}, input: ${JSON.stringify(input)}, facts: ${JSON.stringify(vendorFacts)}, shell: "" }));`);
  return read && typeof read === "object" && read.call ? read.call : {};
}

/** The vendors other than OpenCode, each with an input that uses an alias its entry lists and one argument it does not. */
const ALIASED_HOOKS = [
  {
    id: "claude_code_cli",
    input: { hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "u1", tool_input: { path: "a.txt", note: "x" } },
    facts: { tools: { Read: { form: "read", tool: "read_file", aliases: { file_path: ["path", "file"] }, args: { path: "file_path" } } } },
    args: { file_path: "a.txt", note: "x" }, served: { path: "a.txt" },
  },
  {
    id: "codex_cli",
    input: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "u1", session_id: "s", tool_input: { cmd: "ls", note: "x" } },
    facts: { tools: { shell_command: { form: "command", hook_name: "Bash", tool: "run", aliases: { command: ["cmd"] }, args: { line: "command" }, set: { cwd: "" } } } },
    args: { command: "ls", note: "x" }, served: { line: "ls", cwd: "" },
  },
  {
    id: "grok_cli",
    input: { hookEventName: "pre_tool_use", toolName: "read_file", toolUseId: "u1", sessionId: "s", toolInput: { path: "a.txt", note: "x" } },
    facts: { tools: { read_file: { form: "read", tool: "read_file", aliases: { target_file: ["path"] }, args: { path: "target_file" } } } },
    args: { target_file: "a.txt", note: "x" }, served: { path: "a.txt" },
  },
  {
    id: "antigravity_cli",
    input: { hook_moment: "pre_tool", stepIdx: 1, toolCall: { name: "view_file", args: { Path: "a.txt", note: "x" } } },
    facts: { tools: { view_file: { form: "read", tool: "read_file", aliases: { AbsolutePath: ["Path", "path"] }, args: { path: "AbsolutePath" } } } },
    args: { AbsolutePath: "a.txt", note: "x" }, served: { path: "a.txt" },
  },
];

// A hook input that names an argument by an alias its tool entry lists reaches the served call under the argument's own name, on every
// vendor and not only OpenCode: the vendor's handler reads the argument by its own name, the alias is gone, and an argument the entry does
// not list stays in the call as the model sent it. The fixture vendor's facts carry an alias too, read by the library's own function.
test("CliHost.AnyVendorsToolEntryMayNameAliases", async () => {
  for (const hook of ALIASED_HOOKS) {
    await withProduct(hook.id, async (host) => {
      const call = await hookCallOf(host, hook.input, hook.facts);
      assert.deepEqual(call.args, hook.args, `${hook.id} did not read the aliased argument under its own name: ${JSON.stringify(call)}`);
      assert.deepEqual(call.served_args, hook.served, `${hook.id}'s handler did not read the aliased argument: ${JSON.stringify(call)}`);
    });
  }
  const fixtureFacts = JSON.parse(readFileSync(join(fixture(HOST), "cli.json"), "utf8"));
  await withProduct("cli_host", async (host) => {
    const named = await host.run('import * as facts from "plugin:cli_host/lib/facts.js";', answerOf(`facts.namedArguments("Grep", { query: "alpha", glob: "*.h" }, ${JSON.stringify(fixtureFacts)})`));
    assert.deepEqual(named, { pattern: "alpha", glob: "*.h" }, "the fixture vendor's alias for Grep's pattern was not applied, or the unlisted argument was dropped");
  });
});

// OpenCode's own hook inputs are mapped as they were when the mapping was its own: its read tool's filePath is found under path, the alias
// is gone and the argument it does not list stays.
test("CliHost.OpencodesHookInputsAreMappedByItsToolEntriesAliases", () =>
  withProduct("opencode_cli", async (host) => {
    const call = await hookCallOf(host, { tool: "read", callID: "c1", sessionID: "s", args: { path: "a.txt", note: "x" } },
      { tools: { read: { form: "read", tool: "read_file", aliases: { filePath: ["path", "file_path", "file"] }, args: { path: "filePath" } } } });
    assert.deepEqual(call.args, { filePath: "a.txt", note: "x" }, JSON.stringify(call));
    assert.deepEqual(call.served_args, { path: "a.txt" }, JSON.stringify(call));
  }));

// Aliases only rename: an entry that lists aliases and says no `args` serves no argument. The alias is still applied to the call's own args,
// and what the served tool is given is exactly what the entry's mapping members say, here nothing.
test("CliHost.AnEntryWithAliasesAndNoArgsServesNoArgument", () =>
  withProduct("opencode_cli", async (host) => {
    const call = await hookCallOf(host, { tool: "read", callID: "c1", sessionID: "s", args: { path: "a.txt" } },
      { tools: { read: { form: "read", tool: "read_file", aliases: { filePath: ["path", "file_path", "file"] } } } });
    assert.deepEqual(call.args, { filePath: "a.txt" }, JSON.stringify(call));
    assert.deepEqual(call.served_args, {}, JSON.stringify(call));
  }));

// A request's line that cannot be written leaves no place in the host's turns: the call whose line failed ends as failed, and the end of a
// turn the host owes goes to the line written after it, not to the line that was never written.
test("CliHostCarry.AFailedWriteOfACarriedRequestLeavesNoPlaceInTheHostsTurns", () =>
  withHost(HOST, {}, async (rig) => {
    rig.call("chat", "REQ-ONE");
    const proc = await rig.process(0);
    await awaitTickets(proc, 1);
    assert.ok((await rig.hook(0, spawnInput("Task", "general", `go ${distinct(ticketsOf(proc))[0]}`, "t1"))).allow);

    rig.started[0].failNextWrite();
    const failed = await (rig.call("reviewer", "REQ-TWO"));
    assert.equal(failed.body.finish_reason, "error", failed.body.error);

    rig.call("planner", "REQ-THREE");
    await awaitTickets(proc, 2);
    const probeTicket = distinct(ticketsOf(proc))[1];
    proc.say([spawnedEvent("t1", "a1"), hostEnd()]);
    await rig.settle();
    assert.equal(timesAsked(proc, probeTicket), 1, "the first request's turn end was taken for a later line's");
    // The end of the turn the host owes the third request, with nothing started: that request is asked once more.
    proc.say([hostEnd()]);
    await awaitUntil(proc, () => timesAsked(proc, probeTicket) >= 2);
  }));
