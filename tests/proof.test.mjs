// A process that takes orders proves first that it loaded the mod: no order goes to it before, and one that says nothing in 20 s is
// ended, with no further start until the plugin is loaded again or its program updated.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads hosted_echo_mod, a vendor whose process loads a mod of the plugin's and takes orders: {v, n, do, agent, title, text}
// starts a subagent and {v, n, do, id, text} continues one, each written as one line "bvn-order:{...}". The made-up CLI prints what the
// real one prints for an order: the subagent's start under its title, the order's outcome {n, id, refused}, the line's result with what
// the main conversation spent, then the subagent's own words and its end. The mod says it is loaded by the hook of the process's key
// with the moment "mod_ready". The clock moves only by engine.advance.

import { test } from "node:test";
import assert from "node:assert/strict";

import { libraryFile, loadVendor, server, turn } from "./cli_server.mjs";

/** The words of a process that did not load its mod. */
const NOT_LOADED = "did not load the part Beethoven needs";

/**
 * An engine with @p options.vendor (default hosted_echo_mod) loaded; @p body gets the rig: post(conversation, text, opts) posts a turn
 * (no conversation: a plain call), process(i) the made-up server of the i-th process, ready(i) the mod's word that it is loaded,
 * hook(i, input) the CLI's hook before a tool, settle() a barrier on the plugin's lane.
 */
async function withMod(options, body) {
  const vendor = await loadVendor(options.vendor ?? "hosted_echo_mod", { edit: options.edit });
  const { engine } = vendor;
  engine.onExit("serve", (frame) => {
    if (frame.op === "open_key") {
      return { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [{ name: "echo" }] };
    }
    engine.poke();
    return frame.op === "serve" || frame.op === "spawn" ? { allow: true } : { ok: true };
  });
  const started = [];
  engine.onExit("spawn", (child) => {
    started.push(child);
    child.onKilled(() => { if (!child.exited) child.exit(0); });
    engine.poke();
  });
  const installs = [];
  engine.onExit("install", () => new Promise((resolve) => {
    installs.push({ finish: (code) => resolve({ code }) });
    engine.poke();
  }));
  const rig = {
    engine, vendor, installs,
    spawns: () => started.length,
    post(conversation, text, opts = {}) {
      const params = {
        conversation, role: opts.role ?? (conversation || "reviewer"), model: opts.model ?? "small", route: `${opts.model ?? "small"}_route`,
        route_key: `${opts.model ?? "small"}_route.ini`, messages: opts.messages ?? [{ role: "user", content: text, text, segments: [] }],
      };
      const call = engine.post(turn(vendor, text, params));
      call.catch(() => {});
      return call;
    },
    async process(index) {
      await engine.changed(() => started.length > index, `process ${index} never started`);
      return server(started[index]);
    },
    ready: (index) => engine.hook(`run-key-${index + 1}`, '{"mod":1}', "mod_ready"),
    async hook(index, input) {
      const answer = await engine.hook(`run-key-${index + 1}`, JSON.stringify(input));
      try {
        return JSON.parse(answer.out).allow === true;
      } catch {
        // expected: a hook answered with no JSON allowed nothing.
        return false;
      }
    },
    settle: async () => { await engine.call("onCapability", { event: "process.line", process: "settle", stream: "out", line: "" }); },
  };
  try {
    await body(rig);
  } finally {
    engine.stop();
  }
}

/** Whether @p child was ended. */
const ended = (proc) => Boolean(proc.child.killed || proc.child.exited);

/** The line number @p at written to @p proc, once it is written. */
async function lineAt(proc, at) {
  await proc.child.awaitStdin(() => proc.lines().length > at);
  return proc.lines()[at];
}

/** The order that line number @p at written to @p proc is. */
async function orderAt(proc, at) {
  const line = await lineAt(proc, at);
  assert.ok(typeof line === "string" && line.startsWith("bvn-order:"), `not an order: ${JSON.stringify(line)}`);
  return JSON.parse(line.slice("bvn-order:".length));
}

/** The process ${index} of @p rig, proven, with nothing written to it before the proof. */
async function proven(rig, index = 0) {
  const proc = await rig.process(index);
  await rig.ready(index);
  return proc;
}

/** The hook's input for the start or the continue @p order makes. */
const toolOf = (order, useId) => (order.do === "start"
  ? { tool_name: "Task", tool_input: { subagent_type: order.agent, prompt: order.text, description: order.title }, tool_use_id: useId }
  : { tool_name: "SendMessage", tool_input: { to: order.id, message: order.text }, tool_use_id: useId });

/** What the main conversation spent on one line: @p tokens of input. */
const lineResult = (tokens = 0) => [{ name: "usage", host_own: true, input: tokens, cached: 0, output: 0 }, { name: "turn_end", host_own: true }];

/** The made-up CLI carries @p order as the subagent @p id: the hook, the start under its title, the outcome and the line's result. */
async function carry(rig, proc, order, id, index = 0) {
  const useId = `use-${order.n}`;
  assert.ok(await rig.hook(index, toolOf(order, useId)), `the hook refused the open order ${order.n}`);
  proc.say([{ name: "spawned", call_id: useId, caller: id, title: order.title ?? "" },
            order.do === "start" ? { name: "outcome", n: order.n, id } : { name: "outcome", n: order.n }, ...lineResult()]);
  return useId;
}

/** The subagent @p id says @p words and ends. */
const finish = (proc, id, useId, words) => proc.say([{ name: "reply_delta", caller: id, text: words }, { name: "tool_done", call_id: useId, caller: "" }]);

/** The warm start of chat's route, as the engine's news of the roles' routes asks it. */
const warm = (rig) => rig.engine.event("engine.role_routes",
  { routes: [{ role: "chat", provider: "hosted_echo_mod", route: "plugin:hosted_echo_mod/small", model: "small" }] });

/** A first call of chat's whose process is started and says nothing for 20 s. */
async function silent(rig) {
  const call = rig.post("chat", "TEXT-OF-X");
  const proc = await rig.process(0);
  await rig.settle();
  rig.engine.advance(20000);
  await rig.settle();
  return { call, proc };
}

test("Proof.NoOrderIsWrittenBeforeTheModSaysItIsLoaded", () =>
  withMod({}, async (rig) => {
    rig.post("chat", "TEXT-OF-X");
    const proc = await rig.process(0);
    await rig.settle();
    assert.equal(proc.lines().length, 0, `written before the proof: ${JSON.stringify(proc.lines()[0] ?? "").slice(0, 80)}`);
    await rig.ready(0);
    await orderAt(proc, 0);
  }));

test("Proof.NoneInTwentySecondsEndsTheProcessAndFailsTheCall", () =>
  withMod({}, async (rig) => {
    const { call, proc } = await silent(rig);
    assert.ok(ended(proc), "a process that proved nothing was kept");
    const body = (await call).body;
    assert.equal(body.finish_reason, "error", JSON.stringify(body));
    assert.ok(body.error.includes(NOT_LOADED), body.error);
  }));

test("Proof.TheNextCallOfAnotherRoleFailsAtOnceAndStartsNothing", () =>
  withMod({}, async (rig) => {
    const { proc } = await silent(rig);
    assert.ok(ended(proc), "a process that proved nothing was kept");
    const body = (await rig.post("", "TEXT-OF-Y", { role: "reviewer" })).body;
    assert.ok(body.error.includes(NOT_LOADED), body.error);
    assert.equal(rig.spawns(), 1, "a refused plugin started a process");
  }));

test("Proof.ANewLoadStartsAgain", () =>
  withMod({}, async (rig) => {
    const { proc } = await silent(rig);
    assert.ok(ended(proc), "a process that proved nothing was kept");
    await rig.engine.reload();
    rig.post("chat", "TEXT-OF-Z");
    await rig.process(1);
  }));

test("Proof.AnUpdateThatEndedWellStartsAgain", () =>
  withMod({}, async (rig) => {
    const { proc } = await silent(rig);
    assert.ok(ended(proc), "a process that proved nothing was kept");
    await rig.engine.ask("account", "status", {});
    await rig.engine.press("update", "update");
    const [asked] = await rig.engine.awaitConsents(1);
    rig.engine.answerConsent(asked.id, "yes");
    await rig.engine.changed(() => rig.installs.length >= 1, "the installer's run");
    rig.installs[0].finish(0);
    await rig.engine.ask("account", "status", {});
    const before = rig.spawns();
    rig.post("chat", "TEXT-OF-Z");
    await rig.engine.changed(() => rig.spawns() > before, "no process was started after the update");
  }));

// Another plugin's process loads no mod, and nothing waits for one.
test("Proof.APluginWithNoModFilesWaitsForNothing", () =>
  withMod({ vendor: "hosted_echo_host" }, async (rig) => {
    rig.post("chat", "TEXT-OF-X");
    const proc = await rig.process(0);
    await lineAt(proc, 0);
  }));

test("Proof.AWarmedProcessThatSaysNothingIsEnded", () =>
  withMod({}, async (rig) => {
    warm(rig);
    const proc = await rig.process(0);
    await rig.settle();
    rig.engine.advance(20000);
    await rig.settle();
    assert.ok(ended(proc), "a warmed process that proved nothing was kept");
  }));

test("Proof.AWarmedProcessThatProvedItselfTakesTheFirstCall", () =>
  withMod({}, async (rig) => {
    warm(rig);
    const proc = await proven(rig);
    await rig.settle();
    rig.engine.advance(20000);
    await rig.settle();
    assert.ok(!ended(proc), "a proven process was ended");
    rig.post("chat", "TEXT-OF-X");
    await orderAt(proc, 0);
    assert.equal(rig.spawns(), 1);
  }));

// A process started again for a subagent definition it lacks is a new process, and proves itself.
test("Proof.ARenewedProcessProvesItself", () =>
  withMod({}, async (rig) => {
    const first = rig.post("", "TEXT-OF-X");
    const proc = await proven(rig);
    const one = await orderAt(proc, 0);
    finish(proc, "a1", await carry(rig, proc, one, "a1"), "REPLY-X");
    await first;
    rig.post("", "TEXT-OF-Y", { model: "large" });
    const next = await rig.process(1);
    await rig.settle();
    assert.equal(next.lines().length, 0, `written before the proof: ${JSON.stringify(next.lines()[0] ?? "").slice(0, 80)}`);
    await rig.ready(1);
    await orderAt(next, 0);
  }));

// The person is told once for each load of the plugin, whatever number of calls fail, in the words of their language.
test("Proof.TheNoticeIsToldOncePerLoadInTenLanguages", () =>
  withMod({}, async (rig) => {
    const told = () => rig.engine.bus.filter((line) => line.bus === "plugin.hosted_echo_mod.process_refused").length;
    const { call } = await silent(rig);
    await call;
    await rig.post("reviewer", "TEXT-OF-Y");
    await rig.post("planner", "TEXT-OF-Z");
    assert.equal(told(), 1, `the notice was told ${told()} times in one load`);
    await rig.engine.reload();
    rig.post("chat", "TEXT-OF-X");
    await rig.process(1);
    await rig.settle();
    rig.engine.advance(20000);
    await rig.settle();
    assert.equal(told(), 2, "the next load was not told the notice once");
    const words = ["de", "en", "es", "fr", "it", "ja", "ko", "pt", "ru", "zh"].map((language) =>
      JSON.parse(libraryFile(`localization/${language}/web.json`).replace(String.fromCharCode(0xfeff), "")).web.web_cli_host__process_refused_mod_missing);
    for (const one of words) assert.ok(one?.includes("{name}") && one.includes("{plugin}"), `a language holds no notice: ${one}`);
    assert.equal(new Set(words).size, 10, "two languages hold the same words");
  }));

// After an update that ended well a call is carried again: it is not refused with the words of the process that loaded no mod.
test("Proof.AfterAnUpdateACallIsNotRefused", () =>
  withMod({}, async (rig) => {
    await silent(rig);
    await rig.engine.ask("account", "status", {});
    await rig.engine.press("update", "update");
    const [asked] = await rig.engine.awaitConsents(1);
    rig.engine.answerConsent(asked.id, "yes");
    await rig.engine.changed(() => rig.installs.length >= 1, "the installer's run");
    rig.installs[0].finish(0);
    await rig.engine.ask("account", "status", {});
    await rig.settle();
    let answered = null;
    rig.post("chat", "TEXT-OF-Z").then((said) => { answered = said; });
    await rig.settle();
    await rig.settle();
    assert.ok(answered === null || !String(answered.body?.error ?? "").includes(NOT_LOADED), "the call after the update was refused");
  }));
