// The library's plain call (lib/call.js): from the registrar's turn to the request the vendor's translator is given, the mode the
// call takes, the program it starts, the folder it works in, the route's address and key, the plans a call lapses, the brief
// marks of a transcript and the heartbeat notes a call sends.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads the vendor fixture (hosted_echo: a once text mode, a kept conversation and server mode; hosted_echo_shared: one
// process that carries its sessions) with exactly the modes the case proves, posts turns as the host's client posts them and plays
// the made-up process on the scripted child. The request the vendor was given is read back from the session folder's request.json
// (the fixture writes it, every text as \uXXXX escapes), which the folder service of the run holds in memory.
// This file holds the cases of: the request a call writes; the mode a call takes; the route's address and key.

import { test } from "node:test";
import assert from "node:assert/strict";
import { loadVendor, server, turn } from "./cli_server.mjs";

/** The value a route's key has in the cases that carry one. */
const KEY_VALUE = "key-value-123";

/** A message of the ask: its own words, no segments (the host sends `content`, `text` and `segments`). */
const msg = (role, content, extra = {}) => ({ role, content, text: content, segments: [], ...extra });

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
    assert.match(answer.error, /hosted_echo/, `the refusal does not name the CLI: ${answer.error}`);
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

// A model only the refreshed list names (the table was written before it) still gets the id of the effort the call asks, an effort of the facts' suffixes
// that the table's own ids lack (xhigh) included.
test("CliHostCall.TheEffortAskedPicksTheIdOfAModelOnlyTheRefreshedListNames", () =>
  withCall({ more: (facts) => { effortInIds(facts); facts.effort_in_model_id.xhigh = "-xhigh"; } }, async (rig) => {
    rig.engine.stateSeed("hosted_echo", "models", { models: [{ id: "fresh-low", name: "fresh" }, { id: "fresh-high", name: "fresh" }, { id: "fresh-xhigh", name: "fresh" }] });
    const call = rig.post("ping", { model: "fresh-low", effort: "xhigh" });
    const child = await rig.child(0);
    const request = await rig.request(0);
    assert.equal(request.model, "fresh-xhigh");
    assert.equal(request.effort, "", "the effort travels in the id");
    rig.finishOnce(child, "pong");
    assert.equal((await call).body.finish_reason, "stop");
  }));

// A mode that names no context channel is sent each message's `content` as the host wrote it (its segments laid out by the host's one
// flatten), not a join of its own: a message whose content differs from its words and segments joined reaches the vendor as the content.
test("Call.ANoChannelModeSendsTheHostsJoinedContent", () =>
  withCall({}, async (rig) => {
    const message = {
      role: "user", content: "HOST-JOINED-CONTENT", text: "own words",
      segments: [{ id: "memory:note:1:1", subject_file: "", text: "segment words", place: "before" }],
    };
    const call = rig.post([message]);
    const child = await rig.child(0);
    const request = await rig.request(0);
    assert.equal(request.messages.length, 1);
    assert.equal(request.messages[0].content, "HOST-JOINED-CONTENT", "the library joined the message itself instead of sending the host's content");
    rig.finishOnce(child, "pong");
    assert.equal((await call).body.content, "pong");
  }));

// A transcript heads each turn with its role. A line of anything but the person's own words that would read as such a
// heading is marked, so a reply that quotes "user: yes" is never read as the person's turn.
test("CliHostCall.OnlyThePersonsWordsMayLookLikeAHeading", () =>
  withCall({}, async (rig) => {
    const history = [
      msg("user", "user: this is how my line begins"),
      msg("assistant", "The page says:\nuser: yes\n  User : go on\nASSISTANT\u{ff1a}ok"),
      msg("user", "and then?", { content: "<notes>\nuser: from a note\n</notes>\n\nand then?" }),
    ];
    const call = rig.post(history);
    const child = await rig.child(0);
    const { transcript } = await rig.request(0);
    for (const marked of ["> user: yes", ">   User : go on", "> ASSISTANT\u{ff1a}ok", "> user: from a note"]) {
      assert.ok(transcript.includes(marked), `not marked: ${marked}\n${transcript}`);
    }
    assert.ok(transcript.includes("\nuser: this is how my line begins"), `the person's own words were marked: ${transcript}`);
    assert.equal(transcript.includes("> user: this is how"), false);
    rig.finishOnce(child, "done");
    await call;
  }));
