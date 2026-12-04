// The library's first slice: a plain call on a vendor whose one process carries many sessions, from the registrar's ask
// through the library to the process and back, and the library loading in a vendor's VM.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads the product's cli_host library and the vendor fixture hosted_echo_shared into the engine's run mode, posts
// turns as the host's client posts them, and plays the made-up server on the scripted child. The fixture's server speaks one
// JSON object per stdin line and prints {"events": [...]} lines whose events name their call (tests/cli_server.mjs).

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn } from "./cli_server.mjs";
import { AcpReplay, readCapture } from "./acp_replay.mjs";

/** An engine with the shared vendor loaded; it is stopped when @p body ends. */
async function withVendor(body, name = "hosted_echo_shared", edit = undefined) {
  const vendor = await loadVendor(name, { edit });
  try {
    await body({ ...vendor, vendor });
  } finally {
    vendor.engine.stop();
  }
}

test("CliHostSlice.APlainCallRunsEndToEndThroughTheRegistrar", () =>
  withVendor(async (vendor) => {
    const call = vendor.engine.post(turn(vendor, "hello"));
    const child = await vendor.engine.nextSpawn();
    assert.equal(child.program, "/ram/bin/shared_cli", "the library started another program than the vendor's own");
    const process = server(child);
    await process.awaitLines(1);
    const id = process.callOf("hello");
    assert.notEqual(id, "", "no open line carries the ask's text");
    process.answer(id, "echo: hello");

    const answer = await call;
    assert.equal(answer.body.content, "echo: hello");
    assert.equal(answer.body.finish_reason, "stop");
    assert.equal(answer.body.prompt_tokens, 7);
    assert.equal(answer.body.cached_tokens, 2);
    assert.equal(answer.body.completion_tokens, 3);
  }));

test("CliHostSlice.TwoCallsAtOnceShareOneProcessAndEachReadsItsOwnEvents", () =>
  withVendor(async (vendor) => {
    const alpha = vendor.engine.post(turn(vendor, "alpha"));
    const child = await vendor.engine.nextSpawn();
    const beta = vendor.engine.post(turn(vendor, "beta"));
    const process = server(child);
    await process.awaitLines(2);
    const alphaId = process.callOf("alpha");
    const betaId = process.callOf("beta");
    assert.notEqual(alphaId, "");
    assert.notEqual(betaId, "");
    assert.notEqual(alphaId, betaId);

    process.answer(betaId, "echo: beta");
    assert.equal((await beta).body.content, "echo: beta");
    process.answer(alphaId, "echo: alpha");
    assert.equal((await alpha).body.content, "echo: alpha");
    assert.equal(process.killed(), false);
  }));

test("CliHostSlice.AStoppedCallWritesItsStopAndLeavesTheOther", () =>
  withVendor(async (vendor) => {
    const alpha = vendor.engine.post(turn(vendor, "alpha"));
    alpha.catch(() => {}); // a stopped turn's ask may end refused: the case reads the stop line, not the end
    const alphaAsk = await alpha.asked;
    const child = await vendor.engine.nextSpawn();
    const beta = vendor.engine.post(turn(vendor, "beta"));
    const process = server(child);
    await process.awaitLines(2);
    const alphaId = process.callOf("alpha");
    const betaId = process.callOf("beta");

    vendor.engine.stop_turn(alphaAsk).catch(() => {}); // the stop ask is answered or cancelled with the turn: the case reads the stop line
    await process.awaitLines(3);
    assert.equal(process.linesWith("stop", alphaId), 1, "the stopped call wrote no stop line");
    assert.equal(process.linesWith("stop", betaId), 0, "the stop reached the call beside it");
    assert.equal(process.killed(), false, "a stop of one call killed the process");

    process.answer(betaId, "echo: beta");
    const answer = await beta;
    assert.equal(answer.body.content, "echo: beta");
    assert.equal(answer.body.finish_reason, "stop");
  }));

test("CliHostSlice.AProcessThatEndsAnswersEveryCallOnItServerGone", () =>
  withVendor(async (vendor) => {
    const alpha = vendor.engine.post(turn(vendor, "alpha"));
    const child = await vendor.engine.nextSpawn();
    const beta = vendor.engine.post(turn(vendor, "beta"));
    const process = server(child);
    await process.awaitLines(2);

    process.printStderr("boom");
    process.exit(3);

    for (const one of [alpha, beta]) {
      const answer = await one;
      assert.equal(answer.body.finish_reason, "error");
      assert.match(answer.body.error, /^server gone/);
    }
  }));

test("CliHostSlice.ALineOfAProcessTheTableNoLongerHoldsIsDropped", () =>
  withVendor(async (vendor) => {
    const call = vendor.engine.post(turn(vendor, "after"));
    const child = await vendor.engine.nextSpawn();
    const process = server(child);
    await process.awaitLines(1);
    const id = process.callOf("after");
    assert.notEqual(id, "");

    const stray = [{ name: "reply", text: "stray" }, { name: "turn_end", text: "" }];
    const delivered = await vendor.engine.call("onCapability", {
      event: "process.line",
      process: "no-such-process",
      stream: "out",
      line: JSON.stringify({ events: stray }),
    });
    assert.equal(delivered.error, undefined, "the stray line faulted the vendor");

    process.answer(id, "echo: after");
    assert.equal((await call).body.content, "echo: after", "the stray line reached the call");
  }));

test("CliHostSlice.TheLibraryLoadsInTheVendorsVmAndProvidesCli", async () => {
  const vendor = await loadVendor("hosted_echo_shared");
  try {
    assert.equal(vendor.started.id, "hosted_echo_shared");
    assert.ok(vendor.started.libraries.includes("cli_host"), "the vendor loaded without the library");
  } finally {
    vendor.engine.stop();
  }
});

// ---- more of the first slice ------------------------------------------------------------------------------------------------

/** Asks the routes of an engine whose status command the probe runs: the command's child is ended with nothing printed. */
async function routesPastStatus(engine) {
  const asked = engine.routes(5000);
  const child = await engine.nextSpawn();
  child.exit(0);
  return (await asked).body.routes;
}

// An ask of a slot the library never had, and of the retired slot outside_coordinator, are both answered with the same empty
// answer (the ask's id apart): the retired slot is no longer served.
test("CliHost.NoSlotButLlmStyleIsServed", () =>
  withVendor(async ({ engine }) => {
    const unknown = (await engine.ask("no_such_slot", "facts")).body;
    const retired = (await engine.ask("outside_coordinator", "facts")).body;
    assert.ok(!("offered" in retired), `slot outside_coordinator is still served: ${JSON.stringify(retired)}`);
    assert.ok(!("pairing" in retired), JSON.stringify(retired));
    delete unknown.id;
    delete retired.id;
    assert.deepEqual(retired, unknown, "slot outside_coordinator is answered otherwise than an unknown slot");
  }));

// The registry's routes ask reaches the library through the vendor's route source and is answered with the routes of the facts'
// models: one route of the cli style for each, under the plugin's own key, with the efforts the facts name. None is checked.
test("CliHostSlice.AStatusAskIsAnsweredThroughTheRouteSource", () =>
  withVendor(async ({ engine, id }) => {
    const routes = await routesPastStatus(engine);
    assert.equal(routes.length, 2, `the routes ask did not bring one route for each model of the facts: ${routes.map((r) => r.key)}`);
    for (const model of ["small", "large"]) {
      const route = routes.find((one) => one.key === `plugin:${id}/${model}`);
      assert.ok(route, `no route of the model ${model}`);
      assert.equal(route.model, model);
      assert.equal(route.api_style, "cli");
      assert.ok(route.register);
      assert.deepEqual(route.efforts, ["low", "high"]);
      assert.equal(route.checked, false, "a route was marked checked though nothing checked it");
    }
  }));

// An account ask of the panel reaches the library through the vendor's account: its status names the vendor by the keys of its display
// name and notice, offers an install and a login, and no refresh (the facts name no model-list arguments).
test("CliHostSlice.AnAccountAskReachesTheLibrary", () =>
  withVendor(async ({ engine }) => {
    const status = (await engine.ask("account", "status", {})).body;
    assert.equal(status.display_name, "web_hosted_echo_shared__display_name");
    assert.deepEqual(status.notice, [{ key: "web_hosted_echo_shared__notice" }]);
    assert.equal(status.state, "unchecked", "the state was not unchecked before any routes ask");
    assert.equal(status.install, true, "the account offers no install though its translator gives a command");
    assert.equal(status.login, true, "the account offers no login though its facts name login arguments");
    assert.equal(status.refresh, false, "the account offers a refresh though its facts name no model-list arguments");
  }));

// A hook of the CLI on a shared process reaches the owner of the call it names, under the key of the process.
test("CliHostSlice.AHookOnASharedProcessReachesTheAgentOfTheCallItNames", async () => {
  const vendor = await loadVendor("hosted_echo_shared");
  const { engine } = vendor;
  const served = [];
  engine.onExit("serve", (frame) => {
    if (frame.op === "open_key") return { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [] };
    if (frame.op === "serve") { served.push(frame); return { allow: true }; }
    return {};
  });
  try {
    const alpha = await engine.agent("agent-alpha");
    const beta = await engine.agent("agent-beta");
    engine.post(turn(vendor, "alpha", { messages: [{ role: "user", content: "alpha", text: "alpha", segments: [] }] }), alpha.token).catch(() => {});
    engine.post(turn(vendor, "beta", { messages: [{ role: "user", content: "beta", text: "beta", segments: [] }] }), beta.token).catch(() => {});
    const process = server(await engine.nextSpawn());
    await process.awaitLines(2);
    const betaId = process.callOf("beta");
    assert.ok(betaId);
    await engine.hook("run-key-1", JSON.stringify({ tool_name: "Grep", tool_input: { pattern: "needle" }, tool_use_id: "tool-2", agent_id: betaId }));
    assert.equal(served.length, 1);
    assert.equal(served[0].agent_name, "agent-beta", "the hook reached the owner of another call");
    assert.equal(served[0].key, "run-key-1");
    assert.equal(served[0].call_id, "tool-2");
  } finally {
    engine.stop();
  }
});

// A vendor whose one process hosts sessions starts with the definitions of its plugin's routes: the start request the vendor's
// translator is given names a subagent for the route models small and large, and the translator's file of them holds both.
test("CliHostSlice.AHostSessionStartsWithTheDefinitionsOfThePluginsRoutes", async () => {
  const vendor = await loadVendor("hosted_echo_host");
  const { engine } = vendor;
  try {
    // The plugin's routes list is its setting: the routes the registry told the library are what the start names.
    engine.post(turn(vendor, "hello", { conversation: "chat", messages: [{ role: "user", content: "hello", text: "hello", segments: [] }] })).catch(() => {});
    await engine.nextSpawn();
    const written = (await engine.folderLog()).writes.find((path) => path.endsWith("/agents.json"));
    assert.ok(written, "the start wrote no definitions file");
    const definitions = JSON.parse((await engine.folderRead(written)).text);
    assert.ok(Array.isArray(definitions) && definitions.length > 0, "the start named no subagent definition");
    for (const model of ["small", "large"]) assert.ok(definitions.some((one) => one.model === model), `no definition on the route model ${model}`);
  } finally {
    engine.stop();
  }
});

// On a mode whose facts name the invocation as the context channel, the segments a turn carries are not put in its text: the CLI's
// context hook for the call is answered with them.
test("CliHostSlice.ATurnsContextIsHandedToItsCallsContextHook", () =>
  withVendor(async ({ engine, vendor }) => {
    const segment = { id: "memory:note:7:1", type: "Memory", text: "A remembered note.", subject_file: "src/a.cpp" };
    engine.post(turn(vendor, "the question", { messages: [{ role: "user", content: "the question", text: "the question", segments: [segment] }] })).catch(() => {});
    const process = server(await engine.nextSpawn());
    await process.awaitLines(1);
    const answer = (await engine.hook("run-key-1", JSON.stringify({ event: "context" }))).out;
    assert.ok(answer.includes("A remembered note."), answer);
  }, "hosted_echo", (facts) => { facts.modes.server.context = "invocation"; }));

// A process the library starts is told on the app's bus as process.started, under the plugin's own topic, with the app's words for
// how the process carries its sessions.
test("CliHostSlice.ProcessNewsIsToldThroughTheEventCapability", () =>
  withVendor(async ({ engine, id, vendor }) => {
    engine.post(turn(vendor, "hello", { messages: [{ role: "user", content: "hello", text: "hello", segments: [] }] })).catch(() => {});
    await engine.nextSpawn();
    const topic = `plugin.${id}.process_started`;
    await engine.awaitBus(topic);
    const told = engine.bus.filter((line) => line.bus === topic);
    assert.equal(told.length, 1);
    assert.equal(told[0].payload.how, "a session", JSON.stringify(told[0]));
  }));

/** The held installs of an engine: each run is an `install` exit the case ends with a code. */
function installs(engine) {
  const runs = [];
  const waiting = [];
  engine.onExit("install", (frame) => new Promise((resolve) => {
    const run = { plugin: frame.plugin, argv: frame.argv, finish: (code) => resolve({ code }) };
    runs.push(run);
    for (const one of waiting.splice(0)) one(run);
    engine.poke();
  }));
  return { runs, awaitRuns: (count) => engine.changed(() => runs.length >= count, `${count} installer run(s)`) };
}

// An install the user said yes to: the question shows the command the translator gives for this platform, under an id the host minted;
// the install ask reaches the library, which holds the plugin and runs exactly that command through the installer capability; and
// the ask ends "installed" only once the installer has ended with 0.
test("CliHostSlice.AnInstallAskHoldsThePluginAndRunsTheInstaller", () =>
  withVendor(async ({ engine, id }) => {
    const { runs, awaitRuns } = installs(engine);
    const { argv } = (await engine.ask("account", "install_argv", {})).body;
    assert.ok(Array.isArray(argv) && argv.length === 2 && argv[0].startsWith("shared_cli_setup") && argv[1] === "--quiet", JSON.stringify(argv));
    const installId = await engine.mintInstall(argv);
    assert.ok(installId, "no install id was minted for the question");
    let ended = false;
    const install = engine.ask("account", "install", { install_id: installId }).then((answer) => { ended = true; return answer; });
    await awaitRuns(1);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].plugin, id);
    assert.deepEqual(runs[0].argv, argv, "the installer ran another command than the question showed");
    // The plugin is held while the installer runs: the install ask is not answered until the installer ends.
    assert.ok(!ended, "the install ask ended before its installer did");
    runs[0].finish(0);
    const outcome = (await install).body;
    assert.equal(outcome.code, "installed", outcome.detail);
  }));

// A vendor whose facts name no update command has nothing to update: its status offers no update, the update question stores no
// command and mints no id, and an update ask answers nothing_to_update without holding the plugin or running the installer.
test("CliHostSlice.AVendorThatNamesNoUpdateCommandHasNothingToUpdate", () =>
  withVendor(async ({ engine, id }) => {
    const { runs } = installs(engine);
    assert.equal((await engine.ask("account", "status", {})).body.update, false, "the status offers an update though the facts name no update command");
    assert.equal((await engine.ask("account", "update_argv", {})).body.install_id, "", "a command was stored for a vendor with no update command");
    const outcome = (await engine.ask("account", "update", { install_id: "update-never-offered" })).body;
    assert.equal(outcome.code, "nothing_to_update", outcome.detail);
    assert.equal(runs.length, 0, "the installer ran for a vendor with no update command");
    assert.ok(!engine.bus.some((line) => line.bus === `plugin.${id}.process_waiting`), "an update that had nothing to run held the plugin");
  }));

// The update question shows the command the vendor's facts name and nothing more: the plugin offers its program with the facts'
// update arguments to the installer, which resolves the program and stores the path then the arguments under the id the question
// carries; each question is a new offer. The status offers the update while the program is installed.
test("CliHostSlice.TheUpdateQuestionShowsTheCommandThePluginOffered", () =>
  withVendor(async ({ engine }) => {
    const { runs, awaitRuns } = installs(engine);
    const first = (await engine.ask("account", "update_argv", {})).body.install_id;
    assert.ok(first, "no update command was stored for the question");
    const second = (await engine.ask("account", "update_argv", {})).body.install_id;
    assert.notEqual(second, first, "two questions shared an id");
    assert.equal((await engine.ask("account", "status", {})).body.update, true, "the status offers no update though the facts name one and the program is installed");
    // The stored command is what the installer runs for that id once the user approved it.
    assert.equal((await engine.approve("shared_cli", ["upgrade"])).ok, true);
    const updated = engine.ask("account", "update", { install_id: first });
    await awaitRuns(1);
    assert.deepEqual(runs[0].argv, ["/ram/bin/shared_cli", "upgrade"], "the question shows another command than the facts name");
    runs[0].finish(0);
    assert.equal((await updated).body.code, "updated");
  }, "hosted_echo_shared", (facts) => { facts.update_args = ["upgrade"]; facts.status_args = []; }));

// The status offers no update when the program is nowhere: there is nothing installed to update.
test("CliHostSlice.TheStatusOffersNoUpdateForAProgramThatIsNotInstalled", async () => {
  const vendor = await loadVendor("hosted_echo_shared", { edit: (facts) => { facts.update_args = ["upgrade"]; facts.status_args = []; }, programs: {} });
  try {
    const status = (await vendor.engine.ask("account", "status", {})).body;
    assert.equal(status.update, false, "the status offers an update of a program that is not installed");
    assert.equal((await vendor.engine.ask("account", "update_argv", {})).body.install_id, "", "a command was stored for a program that is nowhere");
  } finally {
    vendor.engine.stop();
  }
});

// An update the user said yes to: the plugin is asked to run that id, the installer runs exactly the command the question showed
// (an offered id the user has not approved is refused by the installer), and the ask ends "updated" only once the installer ended
// with 0.
test("CliHostSlice.AnUpdateAskRunsTheCommandTheQuestionShowed", () =>
  withVendor(async ({ engine }) => {
    const { runs, awaitRuns } = installs(engine);
    const id = (await engine.ask("account", "update_argv", {})).body.install_id;
    assert.ok(id, "no update command was stored for the question");
    assert.equal((await engine.approve("shared_cli", ["upgrade"])).ok, true);
    let ended = false;
    const update = engine.ask("account", "update", { install_id: id }).then((answer) => { ended = true; return answer; });
    await awaitRuns(1);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].plugin, "hosted_echo_shared");
    assert.deepEqual(runs[0].argv, ["/ram/bin/shared_cli", "upgrade"], "the installer ran another command than the question showed");
    await engine.ask("account", "status", {});
    assert.ok(!ended, "the update ask ended before its installer did");
    runs[0].finish(0);
    assert.equal((await update).body.code, "updated");
  }, "hosted_echo_shared", (facts) => { facts.update_args = ["upgrade"]; facts.status_args = []; }));

// An entry the user wrote in the vendor's own routes list (the routes setting of the vendor's config.json, merged by the host) is
// brought by the route source beside the routes of the facts' models: under the key "plugin:<vendor>/<register>", with its
// register name, its model, its address and the variable its key is read from.
test("CliHostSlice.ARoutesEntryOfTheVendorsSettingsIsBrought", async () => {
  const entry = { register: "far-small", model: "small", base_url: "http://127.0.0.1:1/", api_key_env: "BVN_ROUTE_KEY" };
  const vendor = await loadVendor("hosted_echo_shared", { settings: { routes: [entry] } });
  try {
    const routes = await routesPastStatus(vendor.engine);
    const brought = routes.find((one) => one.key === "plugin:hosted_echo_shared/far-small");
    assert.ok(brought, `the entry of the vendor's routes list was not brought: ${routes.map((r) => r.key)}`);
    assert.equal(brought.register, "far-small");
    assert.equal(brought.model, "small");
    assert.equal(brought.api_style, "cli");
    assert.equal(brought.base_url, "http://127.0.0.1:1/");
    assert.equal(brought.api_key_env, "BVN_ROUTE_KEY");
    assert.ok(routes.some((one) => one.key === "plugin:hosted_echo_shared/small"), "the routes of the facts' models were not brought beside the entry");
  } finally {
    vendor.engine.stop();
  }
});

// A start request tells the vendor where its kept folder is and whether its install step filled it: the folder the folder
// capability names for the plugin, not ready while it holds no ready marker, and ready once it does.
for (const [name, ready] of [["AStartSaysWhereTheKeptFolderIsNeverFilled", false], ["AStartSaysWhereTheKeptFolderIsFilled", true]]) {
  test(`CliHostSlice.${name}`, () =>
    withVendor(async ({ engine, vendor }) => {
      if (ready) {
        // The kept folder's path is the one a start names: learn it from a first start, then mark it filled and start again.
        engine.post(turn(vendor, "first", { messages: [{ role: "user", content: "first", text: "first", segments: [] }] })).catch(() => {});
        const first = server(await engine.nextSpawn());
        const request = (await engine.folderLog()).writes.find((path) => path.endsWith("/request.json"));
        const keptDir = JSON.parse((await engine.folderRead(request)).text).kept_dir;
        engine.folderSeed(`${keptDir}/.bvn_kept_ready`, "");
        first.exit(0);
        // The first process's end is told before the second turn: the second start then finds the first one's place free.
        await engine.awaitTold(1);
        await engine.ask("account", "status", {});
      }
      engine.post(turn(vendor, "hello", { messages: [{ role: "user", content: "hello", text: "hello", segments: [] }] })).catch(() => {});
      const process = server(await engine.nextSpawn());
      await process.awaitLines(1);
      const writes = (await engine.folderLog()).writes.filter((path) => path.endsWith("/request.json"));
      const written = (await engine.folderRead(writes[writes.length - 1])).text;
      const request = JSON.parse(written);
      assert.ok(request.kept_dir, written);
      assert.equal(request.kept_ready, ready, written);
    }));
}

// ---- a product vendor answered from a recording --------------------------------------------------------------------------------------

/** hosted_product_acp as a product vendor lays out its facts: the text mode stays unproven, the server mode is proven. */
const productFacts = (facts) => { facts.modes.text.served = "unproven"; };

const chunk = (session, words) => ({ dir: "in", line: { jsonrpc: "2.0", method: "session/update",
  params: { sessionId: session, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words } } } } });

// A vendor loaded as a product vendor: its facts stand as its folder holds them, so the mode its cli.json leaves unproven stays
// unproven, and its own prompts/ section reaches its start. A recorded exchange whose ids are not the library's is played to its one
// process: each request the library wrote (under its own id) is answered with the recorded response for its method, re-keyed to the
// library's id; a note is skipped; the agent's message chunks are printed in the recorded order, the <session> and <run> marks rewritten
// to the folders with forward slashes; and the call ends with the chunks as its reply. A pin.
test("CliHostSlice.AProductVendorIsAnsweredFromARecordingUnderTheLibrarysOwnIds", async () => {
  const vendor = await loadVendor("hosted_product_acp", { edit: productFacts });
  const { engine } = vendor;
  try {
    const call = engine.post(turn(vendor, "hello"));
    const spawned = await engine.nextSpawn();
    const process = server(spawned);
    const session = spawned.folder;  // the process starts in its session folder
    const replay = new AcpReplay([
      { dir: "out", line: { jsonrpc: "2.0", id: 11, method: "initialize", params: {} } },
      { dir: "in", line: { jsonrpc: "2.0", id: 11, result: { protocolVersion: 1 } } },
      { dir: "out", line: { jsonrpc: "2.0", id: 12, method: "session/new", params: { cwd: "<session>" } } },
      { dir: "in", line: { jsonrpc: "2.0", id: 12, result: { sessionId: "S-1" } } },
      { dir: "out", line: { jsonrpc: "2.0", id: 13, method: "session/prompt", params: { sessionId: "S-1" } } },
      { dir: "note", line: { said: "the model reads a file" } },
      chunk("S-1", "first <session>\\a.txt, "),
      chunk("S-1", "then <run>\\proj"),
      { dir: "in", line: { jsonrpc: "2.0", id: 13, result: { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 2 } } } },
    ]).withFolder("<session>", session).withFolder("<run>", "/ram/run");
    assert.ok(await replay.play(process), replay.why);
    const reply = (await call).body;
    assert.ok(!reply.error, reply.error);
    assert.equal(reply.content, `first ${session}/a.txt, then /ram/run/proj`, "the chunks were not printed in order with their folders rewritten");

    // Each request was the library's own, under its own id, and each response went back under that id.
    assert.equal(replay.matched.length, 3);
    ["initialize", "session/new", "session/prompt"].forEach((method, at) => {
      const { written, recorded } = replay.matched[at];
      assert.equal(written.method, method);
      assert.notDeepEqual(written.id, recorded.id, "the library's id is the recorded one");
      assert.deepEqual(replay.writtenIdOf(recorded.id), written.id);
    });
    assert.equal(replay.matched[1].recorded.params.cwd, session, "the held line kept its mark");
    assert.equal(replay.printed.length, 5, "the note was printed, or a line was left out");
    assert.deepEqual(replay.printed.map((line) => line.id).filter((id) => id !== undefined), [replay.matched[0].written.id, replay.matched[1].written.id, replay.matched[2].written.id]);
    for (const line of replay.printed) {
      assert.ok(!JSON.stringify(line).includes("<session>") && !JSON.stringify(line).includes("<run>"), JSON.stringify(line));
    }

    // The vendor's own prompt section led the session's prompt: the prompt service gave the product vendor its sections.
    const words = replay.matched[2].written.params?.prompt?.[0]?.text ?? "";
    assert.ok(words.startsWith("VENDOR-NOTE from the vendor's own prompt file."), "the vendor's own prompt section did not reach it: " + words);
    assert.ok(words.includes("hello"), words);
    // The usage record of a call is the host client's: the body carries the tokens it is made from.
    assert.equal(reply.prompt_tokens, 5);
    assert.equal(reply.completion_tokens, 2);
  } finally {
    engine.stop();
  }
});

// An OpenCode capture as committed (the older tagged form) plays on the vendor loaded as a product vendor: the replay reads the method
// each recorded response answers from its tag and answers the library's requests with them; the CLI's own permission request is printed
// under the CLI's id, and the library answers it under that id; the call ends with the recorded reply. Then an install id minted for the
// vendor's account runs through it though its translator gives no install command: the installer runs the minted command, and the
// vendor's install step fills its kept folder. A pin.
test("CliHostSlice.AnOpencodeCaptureReplaysOnAProductVendorAndAMintedInstallFillsItsKeptFolder", async () => {
  const vendor = await loadVendor("hosted_product_acp", { edit: productFacts });
  const { engine } = vendor;
  try {
    const { runs, awaitRuns } = installs(engine);
    const call = engine.post(turn(vendor, "read the notes"));
    const spawned = await engine.nextSpawn();
    const process = server(spawned);
    const session = spawned.folder;
    const replay = AcpReplay.ofNdjson(readCapture("opencode_cli", "server.ndjson")).withFolder("<session>", session);
    assert.ok(replay.steps.length > 0);
    assert.ok(await replay.play(process), replay.why);
    const reply = (await call).body;
    assert.ok(!reply.error, reply.error);
    assert.equal(reply.content, "The first line is line one.");
    assert.equal(replay.matched.length, 3, "the tags did not stand for initialize, session/new and session/prompt");
    assert.ok(process.lines().some((line) => line && typeof line === "object" && line.method === undefined && line.id === 0),
      "the CLI's request was not answered under its own id");

    const argv = ["acp_cli_setup", "--quiet"];
    const installId = await engine.mintInstall(argv);
    assert.ok(installId, "no install id was minted");
    const install = engine.ask("account", "install", { install_id: installId });
    await awaitRuns(1);
    assert.deepEqual(runs[0].argv, argv);
    runs[0].finish(0);
    const step = await engine.nextSpawn();
    assert.ok(step.argv.includes("install-step"), "the install step ran another command than the vendor's");
    assert.ok(step.folder, "the install step ran in no folder");
    step.exit(0);
    const outcome = (await install).body;
    assert.equal(outcome.code, "installed", outcome.detail);
    assert.equal((await engine.folderRead(`${step.folder}/install/probe.txt`)).text, "probe\n");
  } finally {
    engine.stop();
  }
});
