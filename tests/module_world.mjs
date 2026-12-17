// The module world the sign-in cases and the added routes cases run the library's modules in: the host's ops are answered by the case (the run mode's
// module_op exit), so nothing needs the engine's own capabilities, and the script plays the host's events through the reactor itself.
// SPDX-License-Identifier: Apache-2.0
//
// The pattern of routes_plans.test.mjs (programAppearsAfterTheFirstLook): a script is run in the plugin's module world on hosted_echo's facts, and
// the case reads what the modules asked of the host (world.seen) and what the script left in globalThis.bvnCase.

import assert from "node:assert/strict";

import { provenFacts } from "./cli_server.mjs";

/** What hosted_echo's status command prints: logged in on a subscription, logged out. */
export const SUBSCRIBED = '{"logged_in":true,"subscription":true,"method":"subscription"}';
export const LOGGED_OUT = '{"logged_in":false,"subscription":false,"method":""}';

/** The facts edit of a plugin with no status command and a login file named by its grant's link "login". */
export const withLoginFile = (facts) => { facts.status_args = []; facts.list_models_args = []; facts.login_file = "login"; };

/** The facts edit of a plugin with a status command and no login file. */
export const withStatusCommand = (facts) => { facts.list_models_args = []; };

const ok = (result = {}) => ({ ok: true, result, error_token: "" });
const refused = (token) => ({ ok: false, result: null, error_token: token });

/** What an answer of @p reply stands for: { result } is the host's result, { error } its refusal token. */
const asAnswer = (reply) => (reply.error !== undefined ? refused(reply.error) : ok(reply.result));

/** The ops of the module world, one function each, looked up by name: they answer for @p world. */
const OPS = {
  "asset.read": (world) => ok({ text: provenFacts("hosted_echo", world.edit) }),
  "folder.state_read": () => ok({ value: null }),
  "account.targets": (world) => ok({ targets: world.targets.map((id) => ({ id })) }),
  "process.locate": (world) => ok({ path: world.program }),
  "folder.home_present": (world) => (world.present === "refuse" ? refused("not_granted") : ok({ present: world.present })),
  "console.ask": (world, frame) => asAnswer(world.ask(frame.args, world)),
  "console.open": (world, frame) => {
    world.opened += 1;
    return asAnswer(world.open(frame.args, world));
  },
  "clock.now": (world) => {
    world.clock += 1000;
    return ok({ ms: world.clock });
  },
  "world.set": (world, frame) => {
    Object.assign(world, frame.args);
    return ok();
  },
  "folder.make": (world) => (world.make === undefined ? ok() : asAnswer(world.make(world))),
  "process.run": (world) => {
    world.runs += 1;
    return ok({ id: "run" + world.runs });
  },
};

/**
 * The host of a module world on @p engine: answers the ops of the modules and keeps what was asked. options: edit (a facts editor), present
 * (what folder.home_present answers: true, false or "refuse"), ask (a function of the ask's args answering { result } or { error }), open (the same
 * for console.open), make (the same for folder.make, the first op a process start asks; the default answers an empty result), targets (the ids the manifest registered), program (where process.locate finds the program, "" for nowhere).
 */
export function makeWorld(engine, options = {}) {
  const world = {
    seen: [],
    opened: 0,
    runs: 0,
    clock: 1000000,
    edit: options.edit ?? (() => {}),
    present: options.present ?? false,
    ask: options.ask ?? (() => ({ result: { asked: true } })),
    open: options.open ?? (() => ({ result: { console_id: "c" + world.opened } })),
    make: options.make,
    targets: options.targets ?? ["login", "update", "install"],
    program: options.program ?? "/ram/bin/echo_cli",
    /** The args of every op named @p name, in order. */
    argsOf: (name) => world.seen.filter((one) => one.op === name).map((one) => one.args),
  };
  engine.onExit("module_op", (frame) => {
    world.seen.push({ op: frame.op, args: frame.args });
    return Object.prototype.hasOwnProperty.call(OPS, frame.op) ? OPS[frame.op](world, frame) : ok();
  });
  return world;
}

/** The script every case starts with: the library's modules, the plugin started on hosted_echo's facts, a translator that reads the status command's
 *  JSON, and three helpers (turn: let the modules' promises run; closed: the host tells a console closed; answered: the host tells the person's answer). */
export const PROLOGUE = `
import * as facts from "plugin:cli_host/lib/facts.js";
import * as probe from "plugin:cli_host/lib/probe.js";
import * as hold from "plugin:cli_host/lib/hold.js";
import * as reactor from "plugin:cli_host/lib/reactor.js";
import * as call from "plugin:cli_host/lib/call.js";
import * as section from "plugin:cli_host/lib/section.js";
import * as signin from "plugin:cli_host/lib/signin.js";
import { runCli } from "plugin:cli_host/host.js";
facts.configure({ plugin_id: "hosted_echo", config: {} });
const translator = { cliStatus: (said) => { try { return JSON.parse(said.stdout); } catch (failure) { return null; } } };
call.bind(translator);
const turn = async (count = 40) => { for (let i = 0; i < count; i += 1) await Promise.resolve(); };
const closed = (id, how = {}) => reactor.dispatch(Object.assign({ event: "console.closed", console_id: id, ended: "exited", code: 0 }, how));
const answered = (answer, target = "login") => reactor.dispatch({ event: "console.answered", target, answer });
const ran = (id, stdout) => reactor.dispatch({ event: "run.done", id, ran: true, stdout, exit_code: 0 });
const mark = (name) => bvn.call("world.mark", { name });
let statusRuns = 0;
const statusIs = async (stdout) => { const asked = routesAsk(); await turn(); statusRuns += 1; ran("run" + statusRuns, stdout); return asked; };
const routesAsk = (waitMs = 0) => probe.routes({ id: "ask", call: "routes", params: { wait_ms: waitMs } });
`;

/** Runs @p body after the prologue in the module world; answers the JSON the script left in globalThis.bvnCase. */
export async function play(engine, body) {
  const answer = await engine.script(PROLOGUE + body);
  assert.equal(answer.error, undefined, answer.error);
  return answer.value;
}
