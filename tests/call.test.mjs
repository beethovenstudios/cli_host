// The library's plain call (lib/call.js): from the registrar's turn to the request the vendor's translator is given, the mode the
// call takes, the program it starts, the folder it works in, the route's address and key, the plans a call lapses, the brief
// marks of a transcript and the heartbeat notes a call sends.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads the vendor fixture (hosted_echo: a once text mode, a kept conversation and server mode; hosted_echo_shared: one
// process that carries its sessions) with exactly the modes the case proves, posts turns as the host's client posts them and plays
// the made-up process on the scripted child. The request the vendor was given is read back from the session folder's request.json
// (the fixture writes it, every text as \uXXXX escapes), which the folder service of the run holds in memory.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { libraryDir, loadVendor, server, turn } from "./cli_server.mjs";

/** The value a route's key has in the cases that carry one. */
const KEY_VALUE = "key-value-123";

/** A message of the ask: its own words, no segments (the host sends `content`, `text` and `segments`). */
const msg = (role, content, extra = {}) => ({ role, content, text: content, segments: [], ...extra });

/** A message that is brief @p brief, opening work when @p opens. */
const marked = (role, content, brief, opens) => msg(role, content, brief > 0 ? { brief, ...(opens ? { opens: true } : {}) } : {});

/** Facts edit: exactly @p modes proven, every other mode unproven, then @p more. */
const proving = (modes, more) => (facts) => {
  for (const [name, mode] of Object.entries(facts.modes)) mode.served = modes.includes(name) ? "proven" : "unproven";
  if (more) more(facts);
};

/** The route of the cases about an address and a key: a model served at an address of its own. */
const SERVED = { route: "served_route", base_url: "http://127.0.0.1:11434/v1", api_key_env: "ECHO_MODEL_KEY", has_key: true, route_key: "served_route.ini", key_stamp: "stamp-1" };

/** The lines of the log that are of @p level and hold @p text. */
const lines = (logs, level, text) => logs.filter((line) => line.includes(`[${level.padEnd(5)}]`) && line.includes(text));

/** Facts for a CLI that writes the effort into its model ids. */
function effortInIds(facts) {
  const entry = (id, name, on) => ({ id, ...(name ? { name } : {}), ...(on ? { on: true } : {}) });
  facts.models = [entry("small", "", true), entry("large", "", true), entry("small-low", "small", false), entry("small-medium", "small", false), entry("small-high", "small", false), entry("solo-medium", "solo", false)];
  facts.effort_in_model_id = { low: "-low", medium: "-medium", high: "-high" };
}

/**
 * An engine with the vendor loaded on exactly the modes @p options.modes; @p body gets the rig: `post(what, extra, key)` posts a call
 * (what: a text or a list of messages; the post's promise, with `.asked` and `.deltas`), `child(i)` the made-up server of the i-th
 * process (waits for it), `spawns()` how many processes were started, `peak()` the most alive at once, `request(i)` the request the
 * vendor was given for process i, `file(name, i)` a file of its session folder, `finishOnce(child, text)` the end of a text-mode call,
 * `settle()` a barrier on the plugin's lane.
 */
async function withCall(options, body) {
  const { vendor: name = "hosted_echo", modes = ["text"], more, settings, librarySettings, programs, workingDir } = options;
  const vendor = await loadVendor(name, { edit: proving(modes, more), settings, librarySettings: librarySettings && { cli_host: librarySettings }, programs });
  const { engine } = vendor;
  const started = [];
  let peak = 0;
  engine.onExit("spawn", (child) => {
    started.push(child);
    peak = Math.max(peak, started.filter((one) => !one.exited).length);
  });
  if (workingDir !== undefined) {
    engine.onExit("serve", (frame) => (frame.op === "open_key"
      ? { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: workingDir, server_name: "bvn", served: [] }
      : {}));
  }
  const servers = [];
  const rig = {
    engine, vendor,
    post(what, extra = {}, key = undefined) {
      const messages = typeof what === "string" ? [msg("user", what)] : what;
      const call = engine.post(turn(vendor, "", { messages, heartbeat_note_ms: 5000, ...extra }), undefined, key);
      call.catch(() => {}); // a call's own failure is in its body; a refusal is read by the case that awaits the call
      return call;
    },
    async child(index) {
      while (servers.length <= index) servers.push(server(await engine.nextSpawn()));
      return servers[index];
    },
    spawns: () => started.length,
    peak: () => peak,
    async writes(file) {
      const seen = [];
      for (const path of (await engine.folderLog()).writes) if (path.endsWith(`/${file}`) && !seen.includes(path)) seen.push(path);
      return seen;
    },
    async file(file, index) {
      const path = (await rig.writes(file))[index];
      return path === undefined ? null : (await engine.folderRead(path)).text;
    },
    async request(index) {
      // The process's own session folder is the one it was started in; a start whose folder differs (a served stage) is the index-th file.
      const own = started[index]?.folder ? `${started[index].folder}/request.json` : "";
      const text = own !== "" && (await rig.writes("request.json")).includes(own) ? (await engine.folderRead(own)).text : await rig.file("request.json", index);
      assert.notEqual(text, null, `the vendor was given no request for process ${index}`);
      return JSON.parse(text);
    },
    /** The made-up process of a one-process-per-call mode answers: a reply, the end of the turn, and it exits. */
    finishOnce(child, text) {
      child.say([{ name: "reply", text }, { name: "turn_end" }]);
      child.exit(0);
    },
    /** The made-up process of a once mode prints an error event saying @p words and exits. */
    failOnce(child, words) {
      child.say([{ name: "error", text: words }]);
      child.exit(0);
    },
    settle: () => engine.ask("account", "status", {}),
  };
  try {
    await body(rig);
  } finally {
    engine.stop();
  }
}

/** The first open line a made-up server received, or undefined when it was given none. */
const firstOpen = (process) => process.lines().find((line) => line && typeof line === "object" && "open" in line);

/** Whether @p first stands before @p second in @p text, both present. */
const before = (text, first, second) => text.includes(first) && text.includes(second) && text.indexOf(first) < text.indexOf(second);

// ---- the request a call writes ------------------------------------------------------------------------------------------------

// The system messages of a call are the role's own prompt: they reach the session folder's system.md and the request's system prompt,
// and they are in no message of the request, in no transcript and in no line the process is given.
test("CliHostCall.SystemPromptIsTheRolesOwn", () =>
  withCall({ workingDir: "WORKING-DIR-WORDS" }, async (rig) => {
    const call = rig.post([msg("system", "ROLE-SYSTEM-TEXT"), msg("user", "ping")]);
    const child = await rig.child(0);
    const system = await rig.file("system.md", 0);
    assert.equal(system.split("\n\n")[0], "ROLE-SYSTEM-TEXT");
    assert.equal(system.slice(system.indexOf("\n\n") + 2), "WORKING-DIR-WORDS", "what follows the role's own part is not the serve handler's working-directory words");
    const request = await rig.request(0);
    assert.ok(Array.isArray(request.messages), "the request carries no messages");
    for (const message of request.messages) {
      assert.notEqual(message.role, "system");
      assert.ok(!JSON.stringify(message).includes("ROLE-SYSTEM-TEXT"));
    }
    assert.ok(!(request.transcript ?? "").includes("ROLE-SYSTEM-TEXT"));
    rig.finishOnce(child, "pong");
    const answer = (await call).body;
    assert.equal(answer.content, "pong");
    assert.ok(!child.child.stdin.includes("ROLE-SYSTEM-TEXT"), "the role's text was given to the process");
  }));

// The history keeps its roles: the request holds every message in order with its role, a transcript that names each message's text
// in order and the role "assistant", and the route's own model and the effort asked.
test("CliHostCall.RolesKept", () =>
  withCall({}, async (rig) => {
    const history = [msg("user", "first question"), msg("assistant", "first answer"), msg("user", "second question"), msg("assistant", "second answer"), msg("user", "third question")];
    const call = rig.post(history, { model: "small", effort: "high" });
    const child = await rig.child(0);
    const request = await rig.request(0);
    assert.equal(request.messages.length, history.length);
    history.forEach((message, i) => {
      assert.equal(request.messages[i].role, message.role, `message ${i}`);
      assert.equal(request.messages[i].content, message.content, `message ${i}`);
    });
    let at = 0;
    for (const message of history) {
      const found = request.transcript.indexOf(message.content, at);
      assert.notEqual(found, -1, `transcript lacks: ${message.content}`);
      at = found + message.content.length;
    }
    assert.ok(request.transcript.includes("assistant"));
    assert.equal(request.model, "small");
    assert.equal(request.effort, "high");
    rig.finishOnce(child, "done");
    assert.equal((await call).body.finish_reason, "stop");
  }));

// The call's session folder holds the process's files while the call runs, the process starts in it, and it is gone once the call is.
// The program is the one the locator found.
test("CliHostCall.SessionDirectoryLivesForTheCallOnly", () =>
  withCall({}, async (rig) => {
    const call = rig.post("ping");
    const child = await rig.child(0);
    const path = (await rig.writes("request.json"))[0];
    const folder = path.slice(0, -"/request.json".length);
    assert.notEqual(folder, "");
    assert.notEqual((await rig.engine.folderRead(path)).text, null, "the folder is not there while the call runs");
    assert.equal(child.child.program, "/ram/bin/echo_cli");
    rig.finishOnce(child, "pong");
    assert.equal((await call).body.finish_reason, "stop");
    await rig.settle();
    assert.ok((await rig.engine.folderLog()).removed.includes(folder), "the call's folder was not removed");
    assert.equal(rig.spawns(), 1);
  }));

// A CLI that writes the effort into its model ids is sent the id for the effort the call asks, whatever id the route names, and the
// effort is not also sent as a word.
test("CliHostCall.TheEffortAskedPicksTheModelId", () =>
  withCall({ more: effortInIds }, async (rig) => {
    const call = rig.post("ping", { model: "small-low", effort: "high" });
    const child = await rig.child(0);
    const request = await rig.request(0);
    assert.equal(request.model, "small-high");
    assert.equal(request.effort, "", "the effort travels in the id");
    rig.finishOnce(child, "pong");
    assert.equal((await call).body.finish_reason, "stop");
  }));

// With no id for the effort asked, the call runs on the route's own id, the effort is dropped, and the log says so once at DEBUG.
test("CliHostCall.AnEffortWithNoModelIdIsDroppedWithADebugLine", () =>
  withCall({ more: effortInIds }, async (rig) => {
    rig.engine.logStart("debug");
    const call = rig.post("ping", { model: "solo-medium", effort: "high" });
    const child = await rig.child(0);
    const request = await rig.request(0);
    assert.equal(request.model, "solo-medium");
    assert.equal(request.effort, "");
    rig.finishOnce(child, "pong");
    assert.equal((await call).body.finish_reason, "stop");
    assert.equal(lines(await rig.engine.logTake(), "DEBUG", "no model id for effort").length, 1);
  }));

// The wait the vendor gives a served command is the library's own limit for the call: its call_timeout_s setting travels in the request.
test("CliHostCall.TheStartRequestCarriesTheCallTimeLimit", () =>
  withCall({ librarySettings: { call_timeout_s: 120 } }, async (rig) => {
    const call = rig.post("ping");
    const child = await rig.child(0);
    assert.equal((await rig.request(0)).call_timeout_s, 120);
    rig.finishOnce(child, "pong");
    assert.equal((await call).body.finish_reason, "stop");
  }));

// A call that asks for JSON is not silently run as free text: the request carries a schema, or the log says once that a CLI mode ignores it.
test("CliHostCall.JsonModeIsNotSilentlyRunAsFreeText", () =>
  withCall({}, async (rig) => {
    rig.engine.logStart();
    const call = rig.post("give json", { json_mode: true });
    const child = await rig.child(0);
    const request = await rig.request(0);
    rig.finishOnce(child, "{}");
    assert.equal((await call).body.finish_reason, "stop");
    const hasSchema = typeof request.schema === "string" && request.schema !== "";
    assert.ok(hasSchema || lines(await rig.engine.logTake(), "WARN", "json").length === 1, "json_mode reached neither the request's schema nor a warning");
  }));

// A call that names no role is refused by the library before any process starts: the refusal is an ERROR line naming the CLI, never a
// WARN, and the call's own answer says the role is missing.
test("CliHostCall.ACallThatNamesNoRoleIsRefusedWithAnErrorLine", () =>
  withCall({}, async (rig) => {
    rig.engine.logStart();
    const answer = (await rig.post("ping", { role: "" })).body;
    assert.equal(answer.finish_reason, "error");
    assert.match(answer.error, /role/);
    assert.equal(rig.spawns(), 0, "a process was started for a call that names no role");
    const logs = await rig.engine.logTake();
    const named = lines(logs, "ERROR", "role").filter((line) => line.includes("hosted_echo")).length;
    assert.equal(named, 1, `the refusal was not one ERROR line naming the CLI: ${logs.join("\n")}`);
    assert.equal(lines(logs, "WARN", "role").length, 0, "the refusal was logged at WARN");
  }));

// A process whose start is refused leaves no folder behind: the call fails and the folder made for it is removed.
test("CliHostCall.SessionDirectoryGoneWhenTheStartIsRefused", () =>
  withCall({}, async (rig) => {
    rig.engine.refuseNextSpawn("the program cannot be started");
    const answer = (await rig.post("ping")).body;
    assert.equal(answer.finish_reason, "error");
    await rig.settle();
    const path = (await rig.writes("request.json"))[0];
    assert.notEqual(path, undefined, "no folder was made for the call");
    assert.ok((await rig.engine.folderLog()).removed.includes(path.slice(0, -"/request.json".length)), "the folder of a refused start was left");
  }));

// A folder file that cannot be written starts nothing: a system prompt past the folder service's file cap is refused, the call fails,
// no process is spawned, and the folder made for it is removed.
test("CliHostCall.SessionDirectoryGoneWhenAFileWriteFails", () =>
  withCall({}, async (rig) => {
    const answer = (await rig.post([msg("system", "x".repeat(1048576 + 1)), msg("user", "ping")])).body;
    assert.equal(answer.finish_reason, "error");
    assert.equal(rig.spawns(), 0, "nothing starts when a session file cannot be written");
    await rig.settle();
    const { made, removed } = await rig.engine.folderLog();
    assert.equal(made.length, 1);
    assert.ok(removed.includes(made[0]));
  }));

// ---- the mode a call takes ----------------------------------------------------------------------------------------------------

// A plain call takes the proven server mode before the text mode, on one process, and each call opens a session of its own on it.
test("CliHostCall.AProvenServerModeIsTakenBeforeText", () =>
  withCall({ vendor: "hosted_echo_shared", modes: ["text", "server"] }, async (rig) => {
    const first = rig.post("ping");
    const process = await rig.child(0);
    await process.awaitLines(1);
    const firstId = process.callOf("ping");
    assert.notEqual(firstId, "", "the call was not opened on the server");
    process.answer(firstId, "echo: ping");
    assert.equal((await first).body.content, "echo: ping");

    const second = rig.post("again");
    await process.awaitLines(2);
    const secondId = process.callOf("again");
    assert.notEqual(secondId, "");
    process.answer(secondId, "echo: again");
    assert.equal((await second).body.content, "echo: again");

    assert.equal((await rig.request(0)).mode, "server");
    assert.equal(rig.spawns(), 1, "the second call started a process of its own");
    assert.equal(process.child.exited, false);
  }));

// A server mode the facts do not prove is never used: the call goes once, on the text mode, with its prompt given to the process
// directly and no session opened.
test("CliHostCall.TextModeWhenTheServerModeIsNotProven", () =>
  withCall({}, async (rig) => {
    const call = rig.post("ping");
    const child = await rig.child(0);
    assert.equal((await rig.request(0)).mode, "text");
    rig.finishOnce(child, "pong");
    assert.equal((await call).body.finish_reason, "stop");
    assert.ok(child.child.stdin.includes("ping"), "the prompt was not given to the process");
    assert.ok(!child.child.stdin.includes('"open"'), "a session was opened on a text mode");
    assert.equal(rig.spawns(), 1);
  }));

/** The facts name one provider switch to unset; the call must start the mode @p mode with that name taken out. */
const manifestUnsetReaches = (mode, conversation) =>
  withCall({ modes: [mode], more: (facts) => { facts.env.unset = ["BVN_TEST_MANIFEST_SWITCH"]; } }, async (rig) => {
    rig.post("ping", { conversation });
    const child = await rig.child(0);
    assert.ok(child.child.envUnset.includes("BVN_TEST_MANIFEST_SWITCH"), "the manifest's env.unset did not reach the spawn");
    assert.equal((await rig.request(0)).mode, mode, `the call did not start the ${mode} mode`);
  });

test("CliHostCall.ManifestEnvUnsetReachesTheTextMode", () => manifestUnsetReaches("text", ""));
test("CliHostCall.ManifestEnvUnsetReachesTheServerMode", () => manifestUnsetReaches("server", ""));
test("CliHostCall.ManifestEnvUnsetReachesTheConversationMode", () => manifestUnsetReaches("conversation", "agent-1#1"));

// A program the locator cannot find is not run: nothing is started and the call says the program is not installed.
test("CliHostCall.AnEndpointPathThatIsNoFileStartsNothing", () =>
  withCall({ programs: {} }, async (rig) => {
    const answer = (await rig.post("ping")).body;
    assert.equal(answer.finish_reason, "error", "a program that is nowhere was run");
    assert.equal(rig.spawns(), 0);
    assert.match(answer.error, /not installed/);
  }));

// The program the locator found is the program the process runs.
test("CliHostCall.AnEndpointPathThatIsAFileIsTheProgram", () =>
  withCall({ programs: { echo_cli: "/opt/echo/echo_cli" } }, async (rig) => {
    const call = rig.post("ping");
    const child = await rig.child(0);
    assert.equal(child.child.program, "/opt/echo/echo_cli");
    rig.finishOnce(child, "pong");
    assert.equal((await call).body.finish_reason, "stop");
    assert.equal(rig.spawns(), 1);
  }));

// Two routes of one model on two servers of their own never share a process: the address tells two kept servers apart.
test("CliHostCall.TwoRoutesOnDifferentServersNeverShareAProcess", () =>
  withCall({ modes: ["server"] }, async (rig) => {
    const addresses = ["http://127.0.0.1:11434/v1", "http://127.0.0.1:8080/v1"];
    for (const [index, base_url] of addresses.entries()) {
      const call = rig.post("ping", { ...SERVED, base_url, route: `route_${index}`, route_key: `route_${index}.ini` }, KEY_VALUE);
      const process = await rig.child(index);
      await process.awaitLines(1);
      const id = process.callOf("ping");
      assert.notEqual(id, "");
      process.answer(id, "ok");
      assert.equal((await call).body.finish_reason, "stop");
    }
    assert.equal(rig.spawns(), 2, "two routes on different servers shared one process");
  }));

/** The one question a call asks of the facts: which mode to take. */
const expectModeTaken = (name, modes, conversation, mode) =>
  test(`CliHostCall.UsableModes_${name}`, () =>
    withCall({ modes }, async (rig) => {
      rig.post("ping", { conversation });
      await rig.child(0);
      assert.equal((await rig.request(0)).mode, mode);
    }));

const expectNoMode = (name, modes, conversation) =>
  test(`CliHostCall.UsableModes_${name}`, () =>
    withCall({ modes }, async (rig) => {
      const answer = (await rig.post("ping", { conversation })).body;
      assert.equal(answer.finish_reason, "error", "a call with no usable mode did not fail");
      assert.equal(rig.spawns(), 0, "a call with no usable mode started a process");
    }));

expectModeTaken("TheTextModeAlone", ["text"], "", "text");
expectModeTaken("TheServerModeAlone", ["server"], "", "server");
expectModeTaken("TheServerModeBeforeText", ["text", "server"], "", "server");
expectModeTaken("ANamedCallTakesTheConversationMode", ["conversation"], "agent-1#1", "conversation");
expectNoMode("NoModeProvenStartsNothing", [], "");
expectNoMode("ThePlainCallOfAConversationOnlyPluginStartsNothing", ["conversation"], "");

// The once mode's process is started through the process capability: its output is the call's reply, and it is gone when the call is.
test("CliHostCall.OnceModeRunsInsideTheTable", () =>
  withCall({}, async (rig) => {
    const call = rig.post("PROMPT");
    const child = await rig.child(0);
    assert.equal(child.child.program, "/ram/bin/echo_cli");
    rig.finishOnce(child, "hello");
    const answer = (await call).body;
    assert.equal(answer.finish_reason, "stop");
    assert.equal(answer.content, "hello");
    assert.ok(child.child.stdin.includes("PROMPT"));
    assert.ok(child.child.exited);
    assert.equal(rig.peak(), 1);
  }));

// ---- the route's address and key ----------------------------------------------------------------------------------------------

/** One call of @p extra's route on the once mode, answered; the request the vendor wrote for the process (read while it runs) and its child. */
async function onceCall(rig, extra, key) {
  const call = rig.post("ping", extra, key);
  const child = await rig.child(rig.spawns());
  const request = await rig.request(rig.spawns() - 1);
  rig.finishOnce(child, "ok");
  assert.equal((await call).body.finish_reason, "stop");
  return { request, child };
}

// The start request names the route's address and the variable that holds its key, never the key.
test("CliHostCall.TheStartRequestCarriesTheEndpointsAddressAndKeyVariableNotTheKey", () =>
  withCall({}, async (rig) => {
    const { request } = await onceCall(rig, SERVED, KEY_VALUE);
    assert.equal(request.base_url, "http://127.0.0.1:11434/v1");
    assert.ok(request.key_env, "the request names no variable for the key");
    assert.ok(!JSON.stringify(request).includes(KEY_VALUE), "the key's value reached the request");
  }));

// The key reaches the child's environment under the variable the request names.
test("CliHostCall.TheSpawnEnvironmentCarriesTheKeyUnderTheNamedVariable", () =>
  withCall({}, async (rig) => {
    const { request, child } = await onceCall(rig, SERVED, KEY_VALUE);
    assert.ok(request.key_env);
    assert.equal(child.child.env[request.key_env], KEY_VALUE, `${request.key_env} does not hold the key`);
  }));

// The key travels under a name of the library's own, whatever variable the route read it from: a name the facts take out of the
// CLI's environment would be dropped before the CLI starts.
test("CliHostCall.AKeyFromAVariableThePluginUnsetsStillReachesTheCli", () =>
  withCall({}, async (rig) => {
    const { request, child } = await onceCall(rig, { ...SERVED, api_key_env: "ECHO_API_KEY" }, KEY_VALUE);
    assert.ok(request.key_env);
    assert.ok(!child.child.envUnset.includes(request.key_env), `the key's variable ${request.key_env} is one the spawn takes out`);
    assert.equal(child.child.env[request.key_env], KEY_VALUE);
  }));

// A key written in the route's file itself, with no variable named, reaches the CLI the same as one read from a variable.
test("CliHostCall.AKeyWrittenInTheEndpointFileReachesTheCli", () =>
  withCall({}, async (rig) => {
    const { request, child } = await onceCall(rig, { ...SERVED, api_key_env: "" }, KEY_VALUE);
    assert.ok(request.key_env, "a literal key reached no variable");
    assert.equal(child.child.env[request.key_env], KEY_VALUE);
  }));

// A route that names a variable for its key and finds no value in it gets no key: the request names no variable, and the log says
// once, naming the variable, that it holds nothing, however many calls the route makes.
test("CliHostCall.AKeyVariableWithNoValueIsSaidOnce", () =>
  withCall({}, async (rig) => {
    rig.engine.logStart();
    const route = { ...SERVED, has_key: false };
    const { request } = await onceCall(rig, route);
    assert.equal(request.key_env, "", "the request names a variable that holds no key");
    await onceCall(rig, route);
    assert.equal(rig.spawns(), 2);
    assert.equal(lines(await rig.engine.logTake(), "WARN", "ECHO_MODEL_KEY").length, 1, "the route's two calls said it more or less than once");
  }));

// A route with no address sets no key variable and names no address, even when the route holds a key: the key belongs to the server
// at the address.
test("CliHostCall.ARouteWithNoAddressSetsNoKeyVariable", () =>
  withCall({}, async (rig) => {
    const { request, child } = await onceCall(rig, { has_key: true }, KEY_VALUE);
    assert.equal(request.base_url, "");
    assert.equal(request.key_env, "");
    for (const [name, value] of Object.entries(child.child.env)) {
      assert.notEqual(name, "ECHO_MODEL_KEY");
      assert.notEqual(name, "BVN_ROUTE_KEY");
      assert.notEqual(value, KEY_VALUE, `${name} holds the key of a route with no address`);
    }
  }));

// A route that names a server of its own runs on the server mode as it does on the text mode: the start request carries the server's
// address and the variable that holds its key, never the key, and the key reaches the process's environment under that name.
test("CliHostCall.TheServerModeCarriesTheRoutesAddressAndKey", () =>
  withCall({ modes: ["server"] }, async (rig) => {
    const call = rig.post("ping", SERVED, KEY_VALUE);
    const process = await rig.child(0);
    const request = await rig.request(0);
    assert.equal(request.mode, "server");
    assert.equal(request.base_url, "http://127.0.0.1:11434/v1");
    assert.ok(request.key_env, "the request names no variable for the key");
    assert.ok(!JSON.stringify(request).includes(KEY_VALUE), "the key's value reached the request");
    assert.equal(process.child.env[request.key_env], KEY_VALUE, `${request.key_env} is not in the server's environment`);
    await process.awaitLines(1);
    process.answer(process.callOf("ping"), "ok");
    assert.equal((await call).body.finish_reason, "stop");
  }));

// ---- the place of a call ------------------------------------------------------------------------------------------------------

// A text-only CLI runs one process at a time: a second plain call that overlaps the first waits for the first process to exit and
// then runs its own, and answers like the first. It never fails with the word of the quota, and the two never live at once.
test("CliHostCall.TwoOverlappingTextCallsRunOneAfterTheOther", () =>
  withCall({}, async (rig) => {
    const first = rig.post("ONE");
    const one = await rig.child(0);
    const second = rig.post("TWO");
    await rig.engine.changed(() => second.deltas.some((delta) => delta.queued === true), "the second call's queued mark");
    rig.finishOnce(one, "first answer");
    assert.equal((await first).body.finish_reason, "stop");
    const two = await rig.child(1);
    rig.finishOnce(two, "second answer");
    const answer = (await second).body;
    assert.equal(answer.finish_reason, "stop", answer.error);
    assert.equal(answer.content, "second answer");
    assert.equal(rig.spawns(), 2);
    assert.equal(rig.peak(), 1, "two processes of the plugin lived at once");
  }));

// A plain call on the text mode holds the plugin's place while its process runs, and a call that waits for a process goes on when that
// process exits: a named call that finds the place taken by a text call's process starts its own once the text call is over.
test("CliHostCall.ATextCallsExitLetsANamedCallWaitingForAPlaceGoOn", () =>
  withCall({ modes: ["text", "conversation"] }, async (rig) => {
    const plain = rig.post("PLAIN");
    const text = await rig.child(0);
    const named = rig.post("NAMED", { conversation: "agent-1#1" });
    await rig.engine.changed(() => named.deltas.some((delta) => delta.queued === true), "the named call's queued mark");
    rig.finishOnce(text, "plain answer");
    assert.equal((await plain).body.finish_reason, "stop");
    await rig.child(1);
    // The named call may be opened on a second process when the first it was seated on had ended (its exit not yet told): the
    // newest request the vendor was given is the one that stays.
    const requests = await rig.writes("request.json");
    const newest = JSON.parse((await rig.engine.folderRead(requests[requests.length - 1])).text);
    assert.equal(newest.mode, "conversation");
    assert.equal(rig.peak(), 1);
  }));

// A plugin whose one process carries its sessions is not run on the text mode, which would start a second process beside the plugin's
// own: with only the text mode proven the call is refused, says why, and starts nothing.
test("CliHostCall.APluginWithOneProcessAndOnlyTheTextModeProvenIsRefused", () =>
  withCall({ vendor: "hosted_echo_shared", modes: ["text"] }, async (rig) => {
    const answer = (await rig.post("ping")).body;
    assert.equal(answer.finish_reason, "error");
    assert.match(answer.error, /carries its agents in its one process/);
    assert.equal(rig.spawns(), 0);
  }));

// A named call whose conversation mode is not proven goes on the plain one-shot mode, not on a kept server mode.
test("CliHostCall.ANamedCallWithNoProvenConversationModeGoesOnTheTextMode", () =>
  withCall({ modes: ["text", "server"] }, async (rig) => {
    const call = rig.post("ping", { conversation: "agent-1#1" });
    const child = await rig.child(0);
    assert.equal((await rig.request(0)).mode, "text");
    rig.finishOnce(child, "pong");
    assert.equal((await call).body.finish_reason, "stop");
  }));

// ---- the transcript -----------------------------------------------------------------------------------------------------------

// A CLI given more than it takes cuts the request from its end: a plugin whose facts name the longest prompt its CLI takes
// (prompt_chars) is given a transcript that fits: the newest message whole and last, the turns before it while they fit, newest first,
// and a line saying how many earlier ones were left out.
test("CliHostCall.ATranscriptPastThePluginsPromptLimitKeepsTheNewestMessageWhole", () =>
  withCall({ more: (facts) => { facts.prompt_chars = 400; } }, async (rig) => {
    const newest = `NEWEST-GREEN-DIRECTIVE ${"n".repeat(120)}`;
    const call = rig.post([msg("user", `FIRST-RED-DIRECTIVE ${"r".repeat(150)}`), msg("assistant", `RED-REPLY ${"a".repeat(150)}`),
      msg("user", `SECOND-RED ${"s".repeat(40)}`), msg("assistant", `SECOND-REPLY ${"b".repeat(40)}`), msg("user", newest)]);
    const child = await rig.child(0);
    const transcript = (await rig.request(0)).transcript;
    assert.ok(transcript.includes(newest), transcript);
    assert.ok(!transcript.includes("FIRST-RED-DIRECTIVE"), `the oldest turn was kept: ${transcript}`);
    assert.ok(transcript.includes("SECOND-REPLY"), `the newest earlier turn that fits was dropped: ${transcript}`);
    assert.ok(transcript.length <= 400, transcript);
    assert.equal(transcript.lastIndexOf(newest), transcript.length - newest.length, "the newest message is not last");
    assert.ok(transcript.includes("2"), `no line says how many were left out: ${transcript}`);
    rig.finishOnce(child, "done");
    await call;
  }));

// The newest message is never cut, even when it alone is past the limit: it is the request.
test("CliHostCall.ANewestMessagePastTheLimitIsStillGivenWhole", () =>
  withCall({ more: (facts) => { facts.prompt_chars = 50; } }, async (rig) => {
    const newest = `NEWEST ${"n".repeat(200)}`;
    const call = rig.post([msg("user", "OLD-QUESTION"), msg("assistant", "OLD-ANSWER"), msg("user", newest)]);
    const child = await rig.child(0);
    const transcript = (await rig.request(0)).transcript;
    assert.ok(transcript.includes(newest), transcript);
    assert.ok(!transcript.includes("OLD-QUESTION"), transcript);
    rig.finishOnce(child, "done");
    await call;
  }));

// The messages of a call's transcript are separated by one blank line, as the transcript of a kept conversation is.
test("CliHostCall.TheMessagesOfATranscriptAreSeparatedByABlankLine", () =>
  withCall({}, async (rig) => {
    const call = rig.post([msg("user", "Q1"), msg("assistant", "A1"), msg("user", "Q2")]);
    const child = await rig.child(0);
    const transcript = (await rig.request(0)).transcript;
    assert.ok(transcript.includes("Q1\n\nassistant"), transcript);
    assert.ok(transcript.includes("A1\n\nuser"), transcript);
    assert.ok(!transcript.includes("\n\n\n"), transcript);
    rig.finishOnce(child, "done");
    await call;
  }));

// A line of a text-mode process is read by the call that owns it and is not reported as a line of a process the table does not hold:
// the log carries nothing about it at any level.
test("CliHostCall.ALineOfATextModeProcessIsNotLoggedAsDropped", () =>
  withCall({}, async (rig) => {
    rig.engine.logStart("debug");
    const call = rig.post("ping");
    const child = await rig.child(0);
    child.say([{ name: "init" }]);
    child.say([{ name: "reply", text: "pong" }]);
    rig.finishOnce(child, "pong");
    assert.equal((await call).body.finish_reason, "stop");
    await rig.settle();
    const logs = await rig.engine.logTake();
    assert.equal(logs.filter((line) => line.includes("which the table does not hold")).length, 0, logs.join("\n"));
  }));

// ---- the library's settings ---------------------------------------------------------------------------------------------------

/** The library's config.json (the table the host hands the library), parsed, from the library the case judges. */
const described = () => JSON.parse(readFileSync(join(libraryDir(), "config.json"), "utf8"));

// The library's call clock is held below the host's own backstop for a turn (960 s): the range its settings offer for call_timeout_s
// tops out at 900, so a user cannot set a clock the host would cut short.
test("CliHostCall.TheCallClockSettingCannotPassTheHostsBackstop", () => {
  const settings = described();
  assert.ok("call_timeout_s" in settings);
  assert.ok(settings.call_timeout_s.max <= 900);
  assert.ok(settings.call_timeout_s.value <= settings.call_timeout_s.max);
});

/** Every `facts.setting("<name>"...)` of the library's JavaScript (host.js and lib/), found by reading the files as text: the file,
 *  the name (`?` when the first argument is no string literal) and whether the call passes a second argument. */
function settingReads() {
  const root = libraryDir();
  const files = ["host.js", ...readdirSync(join(root, "lib")).filter((name) => name.endsWith(".js")).map((name) => join("lib", name))];
  const reads = [];
  for (const file of files) {
    const source = readFileSync(join(root, file), "utf8");
    const call = "facts.setting(";
    for (let at = source.indexOf(call); at !== -1; at = source.indexOf(call, at + 1)) {
      const lineStart = source.lastIndexOf("\n", at) + 1;
      const head = source.slice(lineStart, at);
      if (head.includes("//") || head.includes("*")) continue; // a comment that shows the call is no read
      let cursor = at + call.length;
      let name = "?";
      if (source[cursor] === '"') {
        const close = source.indexOf('"', cursor + 1);
        name = close === -1 ? "?" : source.slice(cursor + 1, close);
        cursor = close === -1 ? source.length : close + 1;
      }
      let depth = 0;
      let hasDefault = false;
      for (; cursor < source.length; cursor += 1) {
        const c = source[cursor];
        if (c === "(") depth += 1;
        else if (c === ")") { if (depth === 0) break; depth -= 1; } else if (c === "," && depth === 0) { hasDefault = true; break; }
      }
      reads.push({ file, name, hasDefault });
    }
  }
  return reads;
}

// One reader, one table: a setting is read by its name alone, and its default is in the table, not at the call.
test("CliHost.EverySettingReadIsInTheTable", () => {
  const reads = settingReads();
  assert.ok(reads.length >= 8, "the scan found too few reads of a setting in the library's source");
  for (const read of reads) {
    assert.notEqual(read.name, "?", `${read.file} reads a setting by a name that is not a literal`);
    assert.equal(read.hasDefault, false, `${read.file} reads setting ${read.name} with a default of its own`);
  }
});

// A pin: every setting the library reads is one of the settings its config.json describes.
test("CliHost.EverySettingTheLibraryReadsIsDescribedByItsConfig", () => {
  const settings = described();
  const reads = settingReads();
  assert.ok(reads.length >= 8);
  for (const read of reads) assert.ok(read.name in settings, `${read.file} reads setting ${read.name}, which config.json does not describe`);
});

// A pin: the value each setting has when the user sets none, as the library reads it today.
test("CliHost.EachSettingHasTheValueTheLibraryReadsToday", () => {
  const settings = described();
  const today = { call_timeout_s: 900, max_turns: 60, max_sessions: 4, idle_stop_s: 300, interrupt_grace_ms: 3000, login_hold_s: 600, login_cooldown_s: 300, start_asks: 3 };
  for (const [name, value] of Object.entries(today)) {
    assert.ok(name in settings, name);
    assert.equal(settings[name].value, value, name);
  }
});

// A pin: a mode that runs behind a hook starts nothing when the facts serve no tool: the call is refused.
test("CliHostCall.AHookedModeWithNoServedToolIsRefusedByTheCall", () =>
  withCall({ modes: ["server"], more: (facts) => { facts.modes.server.hook_shell = "argv"; facts.tools = {}; } }, async (rig) => {
    const answer = (await rig.post("ping")).body;
    assert.equal(answer.finish_reason, "error", "a call with no usable mode did not fail");
    assert.equal(rig.spawns(), 0, "a call on a hooked mode with no served tool started a process");
  }));

// A call_timeout_s the user's file sets above the range the plugin's settings describe is held at the range's top: the call's clock is
// set at 900 s, never at the figure in the file.
test("CliHostCall.ACallClockSettingAboveItsRangeIsHeldAtTheRangesTop", () =>
  withCall({ librarySettings: { call_timeout_s: 1800 } }, async (rig) => {
    const call = rig.post("ping");
    await rig.engine.changed(() => rig.engine.timers.some((timer) => timer.delay_ms === 900000), "the call's clock set at 900 s");
    const child = await rig.child(0);
    rig.finishOnce(child, "pong");
    await call;
  }));

// ---- the open of a call on a process that carries calls -----------------------------------------------------------------------

// A plain call on a process that carries its sessions is opened with the whole history, as a text-mode call always was.
test("CliHostCall.APlainCallOnAProcessThatCarriesCallsOpensWithTheWholeTranscript", () =>
  withCall({ vendor: "hosted_echo_shared", modes: ["text", "server"] }, async (rig) => {
    const call = rig.post([msg("user", "Q1"), msg("assistant", "A1"), msg("user", "Q2")]);
    const process = await rig.child(0);
    await process.awaitLines(1);
    const opened = firstOpen(process.child);
    assert.ok(opened, "the call was not opened on the server");
    const text = opened.text;
    assert.ok(before(text, "Q1", "A1"), text);
    assert.ok(before(text, "A1", "Q2"), text);
    process.answer(opened.open, "echo");
    await call;
  }));

// The transcript an open carries is its opening: the turn's whole text, the memories and files the turn brings leading it.
test("CliHostCall.AnOpensTranscriptIsItsOpeningWithTheAnswersAndContextFirst", () =>
  withCall({ vendor: "hosted_echo_shared", modes: ["text", "server"], more: (facts) => { facts.modes.server.context = "message"; } }, async (rig) => {
    const memory = { id: "memory:fact:1:1", subject_file: "", text: "MEM-A the lease runs to May", place: "before" };
    const last = { role: "user", content: `${memory.text}\n\nQ2`, text: "Q2", segments: [memory] };
    const call = rig.post([msg("user", "Q1"), msg("assistant", "A1"), last]);
    const process = await rig.child(0);
    await process.awaitLines(1);
    const opened = firstOpen(process.child);
    assert.ok(opened, "the call was not opened on the server");
    const text = opened.text;
    assert.ok(text.includes("MEM-A"), `the open lacks the turn's context: ${text}`);
    assert.ok(text.indexOf("MEM-A") < text.indexOf("Q1"), `the context does not lead the open: ${text}`);
    const transcript = opened.transcript ?? "";
    assert.notEqual(transcript, "", "the open's request carried no transcript");
    assert.equal(transcript, text, "the transcript and the opening are not the same words");
    process.answer(opened.open, "echo");
    await call;
  }));

// ---- a call on a model whose plan has lapsed ----------------------------------------------------------------------------------

/** When the lapses the cases seed were first recorded: 2025-10-20 22:40 UTC, in milliseconds since the Unix epoch. */
const LAPSED_SINCE = 1761000000000;

/** The words a CLI of the facts below says when a plan lapses. */
const LAPSE_ERROR = "Error: your plan has lapsed";

/** The facts with two plans (gold and silver), the words a CLI says when one lapses, and three models that start on: small needs gold,
 *  large needs silver, free needs no plan. */
function plannedFacts(facts) {
  facts.plans = [{ id: "gold", name: "Gold" }, { id: "silver", name: "Silver" }];
  facts.lapse_words = ["plan has lapsed"];
  facts.models = [{ id: "small", on: true, plans: ["gold"] }, { id: "large", on: true, plans: ["silver"] }, { id: "free", on: true }];
}

/** The state the plugin keeps its lapses in, holding a lapse of each plan of @p plans first recorded at LAPSED_SINCE. */
const lapseState = (plans) => ({ lapsed: Object.fromEntries(plans.map((plan) => [plan, { since_ms: LAPSED_SINCE, by: "call", words: "Your plan has lapsed" }])) });

/** The plans hosted_echo's state holds a lapse of now, sorted. */
async function lapsedPlans(engine) {
  const state = await engine.stateRead("hosted_echo", "plans");
  return Object.keys(state?.lapsed ?? {}).sort();
}

/** One call on the model @p model that the made-up process answers with an error saying @p words; the call is waited for and the lane
 *  settled, so what the call recorded is in the state. */
async function callThatFails(rig, model, words, extra = {}) {
  const call = rig.post("ping", { model, route: `route_${model}`, ...extra });
  const child = await rig.child(rig.spawns());
  rig.failOnce(child, words);
  const answer = (await call).body;
  assert.equal(answer.finish_reason, "error");
  await rig.settle();
}

// An error of a call on the CLI's own login that holds one of the vendor's lapse words says the plans of the model the call ran on are
// not held: they are recorded as lapsed in the plugin's state, by the call, and no other plan is.
test("CliHostCall.ACallErrorHoldingALapseWordRecordsItsModelsPlans", () =>
  withCall({ more: plannedFacts }, async (rig) => {
    await callThatFails(rig, "small", LAPSE_ERROR);
    assert.deepEqual(await lapsedPlans(rig.engine), ["gold"]);
    const held = (await rig.engine.stateRead("hosted_echo", "plans")).lapsed.gold;
    assert.equal(held.by, "call");
    assert.ok(held.since_ms > 0, "the lapse names no day");
  }));

// A call on a model whose plan has lapsed (pay as you go is off) is refused before anything starts: it fails at once as a missing
// login, and its error names the plan and the day the lapse was first recorded.
test("CliHostCall.ACallOnALapsedModelIsRefusedAtOnceAndStartsNothing", () =>
  withCall({ more: plannedFacts }, async (rig) => {
    rig.engine.stateSeed("hosted_echo", "plans", lapseState(["gold"]));
    const answer = (await rig.post("ping", { model: "small", route: "route_small" })).body;
    assert.equal(answer.finish_reason, "error");
    assert.equal(answer.auth_required, true, "the refusal is not a missing login");
    assert.match(answer.error, /Gold/, "the error does not name the plan");
    assert.match(answer.error, /2025-10-20/, "the error does not name the day");
    assert.equal(rig.spawns(), 0, "a refused call started a process");
  }));

// With "Allow pay as you go" ticked a call on a model whose plan has lapsed runs, and its success does not clear the lapse.
test("CliHostCall.WithPayAsYouGoOnACallOnALapsedModelRuns", () =>
  withCall({ more: plannedFacts, settings: { allow_pay_as_you_go: true } }, async (rig) => {
    rig.engine.stateSeed("hosted_echo", "plans", lapseState(["gold"]));
    const call = rig.post("ping", { model: "small", route: "route_small" });
    const child = await rig.child(0);
    rig.finishOnce(child, "ok");
    const answer = (await call).body;
    assert.equal(answer.finish_reason, "stop", answer.error);
    await rig.settle();
    assert.deepEqual(await lapsedPlans(rig.engine), ["gold"], "a success changed the lapses");
  }));

// An error with none of the vendor's lapse words records nothing: after a call that failed for another reason the state names no plan,
// and a later call that says the words records its own model's plan alone.
test("CliHostCall.AnErrorWithoutALapseWordRecordsNothing", () =>
  withCall({ more: plannedFacts }, async (rig) => {
    await callThatFails(rig, "small", "Error: the model is overloaded");
    assert.deepEqual(await lapsedPlans(rig.engine), [], "an error with no lapse word recorded a lapse");
    await callThatFails(rig, "large", LAPSE_ERROR);
    assert.deepEqual(await lapsedPlans(rig.engine), ["silver"]);
  }));

// A vendor whose facts name no lapse words records nothing, whatever its CLI says.
test("CliHostCall.AVendorWithNoLapseWordsRecordsNothing", () =>
  withCall({ more: (facts) => { plannedFacts(facts); delete facts.lapse_words; } }, async (rig) => {
    await callThatFails(rig, "small", LAPSE_ERROR);
    assert.deepEqual(await lapsedPlans(rig.engine), [], "a vendor with no lapse words recorded a lapse");
  }));

// A call at a route's own address runs on that server's key, not on the CLI's login: its errors record no lapse and a lapse already
// recorded does not refuse it.
test("CliHostCall.ACallAtARoutesOwnAddressIsNeitherRecordedNorRefused", () =>
  withCall({ more: plannedFacts }, async (rig) => {
    rig.engine.stateSeed("hosted_echo", "plans", lapseState(["gold"]));
    const addressed = rig.post("ping", { ...SERVED, model: "small" }, KEY_VALUE);
    const child = await rig.child(0);
    rig.failOnce(child, LAPSE_ERROR);
    await addressed;
    await rig.settle();
    assert.deepEqual(await lapsedPlans(rig.engine), ["gold"], "a call at an address recorded a lapse");
    await callThatFails(rig, "large", LAPSE_ERROR);
    assert.deepEqual(await lapsedPlans(rig.engine), ["gold", "silver"]);
  }));

// A lapse is told once at INFO, naming the plan and every model it turned off; a call refused afterwards for it tells nothing more.
test("CliHostCall.TheLapseIsToldOnceAtInfo", () =>
  withCall({ more: (facts) => { plannedFacts(facts); facts.models = [facts.models[0], { id: "large", on: true, plans: ["gold"] }, { id: "free", on: true }]; } }, async (rig) => {
    rig.engine.logStart();
    await callThatFails(rig, "small", LAPSE_ERROR);
    const refused = (await rig.post("ping", { model: "large", route: "route_large" })).body;
    assert.equal(refused.finish_reason, "error", "the call on the lapsed model was not refused at once");
    const logs = await rig.engine.logTake();
    const holding = (words) => logs.filter((line) => line.includes("[INFO ") && words.every((word) => line.includes(word))).length;
    assert.equal(holding(["hosted_echo", "Gold", "small", "large"]), 1, "the lapse was not told once, naming the plan and both models");
    assert.equal(holding(["Gold"]), 1, "something besides the one lapse line named the plan");
  }));

// ---- a fresh session opens at the newest request that opens work --------------------------------------------------------------

/** The transcript of the one call @p messages makes on the text mode of a plugin whose facts name @p promptChars as the longest prompt
 *  its CLI takes (0: none named). */
async function transcriptOf(messages, promptChars = 0) {
  let transcript = "";
  await withCall({ more: (facts) => { if (promptChars > 0) facts.prompt_chars = promptChars; } }, async (rig) => {
    const call = rig.post(messages);
    const child = await rig.child(0);
    transcript = (await rig.request(0)).transcript;
    rig.finishOnce(child, "done");
    await call;
  });
  return transcript;
}

// A server mode whose messages travel apart from their context (Grok's, `context: "message"`) still carries each request's brief
// number and its opening mark through every copy the library makes of the messages.
test("CliHostCall.AGrokServerAskKeepsItsBriefMarks", () =>
  withCall({ vendor: "hosted_echo_shared", modes: ["text", "server"], more: (facts) => { facts.modes.server.context = "message"; } }, async (rig) => {
    const call = rig.post([marked("user", "REQUEST-ONE the red", 1, true), marked("assistant", "REPLY-ONE", 0, false), marked("user", "REQUEST-TWO the green", 2, true)]);
    const process = await rig.child(0);
    await process.awaitLines(1);
    const opened = firstOpen(process.child);
    assert.ok(opened, "the call was not opened on the server");
    assert.ok(opened.text.includes("REQUEST-TWO"), opened.text);
    assert.ok(!opened.text.includes("REQUEST-ONE"), `the session replayed a request before the newest: ${opened.text}`);
    assert.ok(!opened.text.includes("REPLY-ONE"), opened.text);
    assert.ok(before(opened.text, "read_brief", "REQUEST-TWO"), `the earlier briefs are not named ahead of the request: ${opened.text}`);
    const { messages } = await rig.request(0);
    assert.equal(messages.length, 3);
    assert.equal(messages[0].brief, 1);
    assert.equal(messages[0].opens, true);
    assert.ok(!("brief" in messages[1]));
    assert.equal(messages[2].brief, 2);
    assert.equal(messages[2].opens, true);
    process.answer(opened.open, "echo");
    await call;
  }));

// A fresh session is handed the newest request that opens work and what came after it, led by the line naming the earlier briefs,
// never the whole conversation.
test("CliHostCall.AFreshSessionOpensAtTheNewestWorkOpeningRequest", async () => {
  const transcript = await transcriptOf([marked("user", "REQUEST-ONE the red", 1, true), marked("assistant", "REPLY-ONE", 0, false),
    marked("user", "REQUEST-TWO the green", 2, true), marked("assistant", "REPLY-TWO", 0, false), marked("user", "NUDGE go on", 0, false)]);
  assert.ok(!transcript.includes("REQUEST-ONE"), transcript);
  assert.ok(!transcript.includes("REPLY-ONE"), transcript);
  assert.ok(transcript.includes("briefs 1 to 1"), `no line names the earlier briefs: ${transcript}`);
  assert.ok(before(transcript, "read_brief", "REQUEST-TWO"), transcript);
  assert.ok(before(transcript, "REQUEST-TWO", "REPLY-TWO"), transcript);
  assert.ok(before(transcript, "REPLY-TWO", "NUDGE go on"), transcript);
});

// A wake (news on top of what came before) never starts a session: the session starts at the request that opened the work, and holds
// every wake since. Under the plugin's limit that request is kept whole and first.
test("CliHostCall.AWakeIsNeverAStart", async () => {
  const request = `REQUEST-ONE ${"r".repeat(100)}`;
  const transcript = await transcriptOf([marked("user", request, 1, true), marked("assistant", `REPLY-ONE ${"a".repeat(190)}`, 0, false),
    marked("user", "WAKE-TWO", 2, false), marked("assistant", "REPLY-TWO", 0, false), marked("user", "WAKE-THREE", 3, false)], 300);
  assert.ok(transcript.includes(request), `the request that opened the work was dropped: ${transcript}`);
  assert.ok(before(transcript, "REQUEST-ONE", "WAKE-TWO"), transcript);
  assert.ok(before(transcript, "WAKE-TWO", "WAKE-THREE"), transcript);
  assert.ok(!transcript.includes("briefs 1 to"), `a session that starts at brief 1 names earlier briefs: ${transcript}`);
});

// The plugin's limit never drops the request: it stands first and whole, the newest turn after it whole too, and what was dropped
// between them is said.
test("CliHostCall.TheBoundNeverDropsTheRequest", async () => {
  const request = `REQUEST-POINTER ${"p".repeat(184)}`;
  const older = `OLDER-REPLY ${"o".repeat(988)}`;
  const newer = `NEWER-REPLY ${"n".repeat(988)}`;
  assert.equal(request.length, 200);
  assert.equal(newer.length, 1000);
  const one = await transcriptOf([marked("user", request, 1, true), marked("assistant", newer, 0, false)], 400);
  assert.ok(one.includes(request), `the request was dropped: ${one}`);
  assert.ok(one.includes(newer), `the newest reply was not given whole: ${one}`);
  assert.ok(before(one, "REQUEST-POINTER", "NEWER-REPLY"), one);
  assert.ok(!one.includes("left out"), `nothing was dropped, yet a line says so: ${one}`);

  const two = await transcriptOf([marked("user", request, 1, true), marked("assistant", older, 0, false), marked("assistant", newer, 0, false)], 400);
  assert.ok(two.includes(request), `the request was dropped: ${two}`);
  assert.ok(two.includes(newer), two);
  assert.ok(!two.includes("OLDER-REPLY"), `the older reply was kept past the limit: ${two}`);
  assert.ok(two.includes("left out"), `the dropped reply is not said: ${two}`);
  assert.ok(before(two, "REQUEST-POINTER", "NEWER-REPLY"), two);
});

// Messages that carry no brief are replayed whole, in order, as every transcript was before briefs: no line names briefs and nothing
// is left out.
test("CliHostCall.ATranscriptWithNoMarkIsReplayedWhole", async () => {
  const transcript = await transcriptOf([msg("user", "QUESTION-ONE"), msg("assistant", "ANSWER-ONE"), msg("user", "QUESTION-TWO"), msg("assistant", "ANSWER-TWO"), msg("user", "QUESTION-THREE")]);
  assert.ok(before(transcript, "QUESTION-ONE", "ANSWER-ONE"), transcript);
  assert.ok(before(transcript, "ANSWER-ONE", "QUESTION-TWO"), transcript);
  assert.ok(before(transcript, "QUESTION-TWO", "ANSWER-TWO"), transcript);
  assert.ok(before(transcript, "ANSWER-TWO", "QUESTION-THREE"), transcript);
  assert.ok(!transcript.includes("read_brief"), transcript);
  assert.ok(!transcript.includes("left out"), transcript);
});

// ---- heartbeat notes ----------------------------------------------------------------------------------------------------------

/** The heartbeat notes a call's deltas told so far. */
const notes = (call) => call.deltas.filter((delta) => delta.heartbeat !== undefined).map((delta) => delta.heartbeat);

/** Waits until the call has told @p count heartbeat notes. */
const awaitNotes = (rig, call, count) => rig.engine.changed(() => notes(call).length >= count, `${count} heartbeat note(s)`);

// A stdout line during a plain CLI call sends a heartbeat note.
test("CliHeartbeat.ALineDuringAPlainCallSendsAHeartbeatNote", () =>
  withCall({}, async (rig) => {
    const call = rig.post("ping");
    const child = await rig.child(0);
    child.printRaw('{"type":"progress","note":"thinking"}\n');
    await awaitNotes(rig, call, 1);
    rig.finishOnce(child, "pong");
    assert.equal((await call).body.finish_reason, "stop");
  }));

// Heartbeat notes from a plain CLI call are throttled to at most one per heartbeat_note_ms interval.
test("CliHeartbeat.NotesAreAtMostOnePerInterval", () =>
  withCall({}, async (rig) => {
    const call = rig.post("ping");
    const child = await rig.child(0);
    child.printRaw('{"type":"progress","note":"one"}\n');
    await awaitNotes(rig, call, 1);

    rig.engine.advance(1000);
    child.printRaw('{"type":"progress","note":"two"}\n');
    child.printRaw('{"type":"progress","note":"two again"}\n');
    await rig.settle();
    assert.equal(notes(call).length, 1, "a second note arrived before heartbeat_note_ms elapsed");

    rig.engine.advance(5000);
    child.printRaw('{"type":"progress","note":"three"}\n');
    await awaitNotes(rig, call, 2);
    rig.finishOnce(child, "pong");
    assert.equal((await call).body.finish_reason, "stop");
  }));

// Any non-reply line on a call's process (such as subagent progress) still sends the caller's heartbeat note.
test("CliHeartbeat.ASubagentsLineIsItsCallersHeartbeat", () =>
  withCall({}, async (rig) => {
    const call = rig.post("ping");
    const child = await rig.child(0);
    child.printRaw('{"type":"system","subtype":"task_progress","description":"reading"}\n');
    await awaitNotes(rig, call, 1);
    rig.finishOnce(child, "pong");
    assert.equal((await call).body.finish_reason, "stop");
  }));

// A call waiting in line behind an active call on a single-slot CLI says it is queued, and says it no more once it starts.
test("CliHeartbeat.ACallInLineSaysQueued", () =>
  withCall({ librarySettings: { max_sessions: 1 } }, async (rig) => {
    const first = rig.post("one");
    const one = await rig.child(0);
    const second = rig.post("two");
    await rig.engine.changed(() => second.deltas.some((delta) => delta.queued === true), "the queued call's queued mark");
    rig.finishOnce(one, "one");
    assert.equal((await first).body.finish_reason, "stop");
    const two = await rig.child(1);
    await rig.engine.changed(() => second.deltas.at(-1)?.queued === false, "the second call's end of its queue");
    rig.finishOnce(two, "two");
    assert.equal((await second).body.finish_reason, "stop");
  }));

// A heartbeat note (on a process that hosts sessions, sent by the vendor's heartbeat event for a call; on a text process, by any line)
// names the process the turn runs on and says whether the process is shared: it is when the vendor's process block lists the process's
// mode as carried, or when a second call is open on it, and it is not otherwise.
test("CliHeartbeat.TheNoteNamesItsProcessAndWhetherItIsShared", async () => {
  const heartbeat = (call) => ({ name: "heartbeat", what: "tool", detail: "", call });
  // A mode the block carries: one call alone on the process, and the note still says shared.
  await withCall({ vendor: "hosted_echo_shared", modes: ["text", "server"] }, async (rig) => {
    const call = rig.post("ping");
    const process = await rig.child(0);
    await process.awaitLines(1);
    const id = process.callOf("ping");
    process.say([heartbeat(id)]);
    await awaitNotes(rig, call, 1);
    const note = notes(call)[0];
    assert.ok(typeof note.process === "string" && note.process !== "", `the note does not name its process: ${JSON.stringify(note)}`);
    assert.equal(note.shared, true, `a mode the block carries was not marked shared: ${JSON.stringify(note)}`);
    process.answer(id, "pong");
    await call;
  });

  // A second call open on a process whose block carries neither of their modes: both notes say shared.
  await withCall({ vendor: "hosted_echo_shared", modes: ["server"], more: (facts) => { facts.process.carries = ["conversation"]; } }, async (rig) => {
    const first = rig.post("one");
    const process = await rig.child(0);
    await process.awaitLines(1);
    const second = rig.post("two");
    await process.awaitLines(2);
    const firstId = process.callOf("one");
    const secondId = process.callOf("two");
    assert.equal(rig.spawns(), 1, "the second call did not sit on the first call's process");
    process.say([heartbeat(firstId), heartbeat(secondId)]);
    await awaitNotes(rig, first, 1);
    await awaitNotes(rig, second, 1);
    for (const note of [...notes(first), ...notes(second)]) assert.equal(note.shared, true, `a second call open on the process did not mark it shared: ${JSON.stringify(note)}`);
    process.answer(firstId, "one");
    process.answer(secondId, "two");
    await first;
    await second;
  });

  // Neither: a vendor with no process block, one call on its own process.
  await withCall({}, async (rig) => {
    const call = rig.post("ping");
    const child = await rig.child(0);
    child.printRaw('{"type":"progress","note":"thinking"}\n');
    await awaitNotes(rig, call, 1);
    const note = notes(call)[0];
    assert.ok(typeof note.process === "string" && note.process !== "", `the note does not name its process: ${JSON.stringify(note)}`);
    assert.equal(note.shared, false, `a call alone on a process nothing carries was marked shared: ${JSON.stringify(note)}`);
    rig.finishOnce(child, "pong");
    await call;
  });
});
