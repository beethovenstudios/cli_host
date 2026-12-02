// codex_cli: translates between Beethoven's generic CLI contract and the Codex CLI. Pure: it opens nothing, runs
// nothing and reads nothing; C++ does all of that and checks every value this returns. It holds nothing between
// calls: what a session needs comes back in, as state, on every call.
//
// Two modes, both started from a folder of the session and both given a home of the session's own (CODEX_HOME), so
// nothing of the user's home reaches a run but the user's login, which the home links (see sessionFiles):
//
//   server  the CLI's app-server over JSON-RPC (no version field), one process for every agent that needs the CLI
//           (plain calls, a coordinator, the host session of carried subagents) and a fresh ephemeral thread for each, told
//           apart by the thread id every message carries; each thread brings its own model. The shell and the patch tool
//           stay on, read-only sandbox, approval asked for anything that changes something. A hook before every
//           tool call (trusted, see lib/hooks.js) rewrites the call to what Beethoven serves, and the approval the
//           CLI then asks for the rewritten call is answered from the decision made for that call; an approval for
//           a call nobody decided is declined.
//   text    one `exec --json` turn with the tools off. Its items carry numbers of their own that no hook input
//           shares, so no call can be named and none is reported.
//
// Everything below was recorded from the real program (0.146.0) except where a comment says otherwise.
//
// The words the model reads (the instructions of the catalog entry written for a route's model) are the vendor's own
// prompt section, prompts/system/codex_cli.en.xml, read through facts.prompt.

import * as facts from "plugin:cli_host/lib/facts.js";
import * as toolTable from "plugin:cli_host/lib/tools.js";
import { sessionServerAndTools } from "plugin:cli_host/lib/relay.js";
import { allTrusted, hooksOf, hooksTable, trustEdit, trustTable } from "./hooks.js";
import { hookCommandFile } from "plugin:cli_host/lib/hook_file.js";
import { literal, tomlText } from "plugin:cli_host/lib/toml.js";
import { CONTEXT_WINDOW, EFFORTS } from "./model_values.js";
import { retargetPatch, servedPatch } from "./patch.js";

const text = (v) => (typeof v === "string" ? v : "");

// The vendor's own prompt section: the instructions the catalog entry of a route's model carries.
const BASE_INSTRUCTIONS = "codex_cli.base_instructions";

const whole = (v) => (typeof v === "number" && v > 0 ? v : 0);

// The folder inside the session's own that the CLI is given as its home.
const HOME_SUBDIR = "/.bvn/codex_home";

// The context window of the catalog entry comes from lib/model_values.js.

// The switches that keep the CLI from reaching the network for anything but the model: its marketplace clone, its
// apps, its analytics and its update check.
const QUIET = ["-c", "analytics.enabled=false", "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false",
               "-c", "features.apps=false", "-c", "features.remote_plugin=false", "-c", 'web_search="disabled"',
               "-c", "agents.enabled=false"];

// The features a coordinator has off, each by its own switch (recorded: every request of the coordinator's thread lacked them).
const LEADING_OFF = ["shell_tool", "image_generation", "apps", "browser_use", "computer_use", "tool_suggest", "skill_search",
                     "goals", "in_app_browser", "plugins"];

// The settings of a coordinator beside the switches: no network side work, no web search, no plan tool and no subagents of the
// CLI's own (every agent below a coordinator is Beethoven's), so it is offered no spawn_agent and no wait_agent.
const LEADING_SETTINGS = ["-c", "analytics.enabled=false", "-c", "check_for_update_on_startup=false", "-c",
                          "features.remote_plugin=false", "-c", 'web_search="disabled"', "-c", "tools.update_plan.enabled=false",
                          "-c", "agents.enabled=false"];

const backslashes = (path) => path.replace(/\//g, "\\");

// The home of the session, written with backslashes: the CLI keys the trust of a hook by its home exactly as its
// environment gives it, so the environment and the trust entries spell it alike.
const homeOf = (dir) => backslashes(dir + HOME_SUBDIR);

// The path of the configuration file as the CLI keys its trust entries.
const configKeyPath = (dir) => homeOf(dir) + "\\config.toml";

// The command file of the session that holds the relay's hook line. The CLI runs a hook's command through the command
// shell, which strips the outer quotes of a line that holds more than one quoted word, so the configuration names only
// this file's path: whole, and quoted once when it holds a space.
const HOOK_FILE = "bvn_hook.cmd";

function hookCommandOf(dir) {
  const path = backslashes(dir) + "\\" + HOOK_FILE;
  return path.indexOf(" ") >= 0 ? '"' + path + '"' : path;
}

// The models the process's catalog names: the start's own model first, then every model the plugin's routes name. One
// process carries threads on each of them, and the catalog is read once, when the process starts.
function catalogModels(req) {
  const models = [];
  const add = (model) => {
    if (typeof model === "string" && model !== "" && models.indexOf(model) < 0) models.push(model);
  };
  add(req.model);
  for (const model of Array.isArray(req.route_models) ? req.route_models : []) add(model);
  return models;
}

// The model catalog, one entry for each model the process may run: the CLI runs on fallback metadata, with no patch
// tool, for a model its own catalog does not name.
// A coordinator has no patch tool: with the shell off nothing of the CLI's own writes, so its entry names none. The entry takes
// text only, which is what makes the image tool, which has no switch, refuse its call.
function catalogText(models, leading) {
  return JSON.stringify({ models: models.map((model) => catalogEntry(model, leading)) });
}

function catalogEntry(model, leading) {
  const level = (effort, description) => ({ effort, description });
  const instructions = facts.prompt(BASE_INSTRUCTIONS, "");
  return {
    slug: model, display_name: model, description: "a route of Beethoven", default_reasoning_level: "medium",
    supported_reasoning_levels: EFFORTS.map(([effort, description]) => level(effort, description)),
    shell_type: "shell_command", visibility: "list", supported_in_api: true, priority: 7, additional_speed_tiers: [],
    service_tiers: [], availability_nux: null, upgrade: null, base_instructions: instructions,
    model_messages: { instructions_template: instructions + "\n\n{{ personality }}",
                      instructions_variables: { personality_default: "", personality_friendly: "", personality_pragmatic: "" },
                      approvals: null, auto_review: null, permissions: null },
    include_skills_usage_instructions: true, default_reasoning_summary: "none", support_verbosity: false,
    default_verbosity: "low", apply_patch_tool_type: leading ? null : "freeform", web_search_tool_type: "text_and_image",
    truncation_policy: { mode: "tokens", limit: 10000 }, supports_parallel_tool_calls: false,
    supports_image_detail_original: true, context_window: CONTEXT_WINDOW,
    max_context_window: CONTEXT_WINDOW, comp_hash: "0", effective_context_window_percent: 95,
    experimental_supported_tools: [], input_modalities: ["text"], supports_search_tool: false, use_responses_lite: false,
  };
}

// The configuration file of the session's home, built as tables and written by cli_host/lib/toml.js. The provider and the
// model catalog are top-level keys, then the route's provider, Beethoven's server for a coordinator and, on the served mode,
// the hooks and the trust entries for them. The values the session supplies (paths, the address, the key's name, the
// server's words) are literal strings, so a Windows path keeps its backslashes as they are; the words the CLI defines
// are basic strings.
function configTable(req, withHooks, leading) {
  const table = {};
  const routed = text(req.base_url) !== "";
  // A coordinator's catalog entry is written for its model whether or not the route has a server of its own, since every entry
  // of the CLI's bundled catalog carries the patch tool.
  if (routed) table.model_provider = "bvn";
  if ((routed || leading) && catalogModels(req).length > 0) {
    table.model_catalog_json = literal(homeOf(req.dir) + "\\models.json");
  }
  if (routed) {
    table.model_providers = { bvn: { name: "Beethoven route", base_url: literal(text(req.base_url)), wire_api: "responses",
                                     env_key: req.key_env ? literal(text(req.key_env)) : undefined } };
  }
  if (leading) {
    // Beethoven's own server, started from the relay's words; the CLI passes the session variable on to it by name.
    const server = text(req.server_name);
    const words = req.relay && Array.isArray(req.relay.mcp) ? req.relay.mcp : [];
    if (server && words.length > 0) {
      table.mcp_servers = { [server]: { command: literal(text(words[0])),
                                        args: words.slice(1).map((word) => literal(text(word))),
                                        env_vars: ["BVN_RELAY_SESSION"] } };
    }
  }
  if (withHooks) {
    const command = hookCommandOf(req.dir);
    // Every start is given the clock of its key, which the relay's own is a second short of: the key's ceiling when it can
    // carry a coordinator, else the hook clock. A start given none keeps the CLI's default.
    const timeout = req.relay && req.relay.hook_timeout_s > 0 ? req.relay.hook_timeout_s : 0;
    table.hooks = Object.assign(hooksTable(command, timeout), { state: trustTable(configKeyPath(req.dir), command, timeout) });
  }
  return table;
}

const configText = (req, withHooks, leading) =>
  tomlText(configTable(req, withHooks, leading), "Written by Beethoven for this session.");

function sessionFiles(req, withHooks, withSystem, leading) {
  const files = [];
  if (withSystem) files.push({ path: "system.md", text: req.system_prompt });
  const routed = text(req.base_url) !== "";
  if (routed || withHooks) files.push({ path: ".bvn/codex_home/config.toml", text: configText(req, withHooks, leading) });
  const models = catalogModels(req);
  if ((routed || leading) && models.length > 0) {
    files.push({ path: ".bvn/codex_home/models.json", text: catalogText(models, leading) });
  }
  if (withHooks) files.push({ path: HOOK_FILE, text: hookCommandFile(req.relay, false) });
  // The home carries the user's own login: its auth.json is a link the host makes to the one in the user's Codex home
  // (the manifest's folder grant names it as "login"), so the CLI signs in as the user. The CLI saves a refreshed login
  // by writing a new file and renaming it over the old one, which ends the link: the refreshed login stays in this
  // session's home, and the user logs in again when the one in their own home no longer works. A user with no login
  // gets no link, and the CLI asks for one.
  files.push({ path: ".bvn/codex_home/auth.json", link: "login" });
  return files;
}

function environment(req) {
  return { CODEX_HOME: homeOf(req.dir), NO_COLOR: "1", TERM: "dumb" };
}

export function cliStart(m) {
  const req = m.request;
  if (m.mode !== "text" && m.mode !== "server" && m.mode !== "mcp") throw new Error("codex_cli: no mode named " + m.mode);
  // The app-server takes no model argument (0.146.0 refuses -m and exits), and one process carries threads on several
  // models: the server modes name none at the start, and each thread's model rides its own thread/start. The one-shot
  // turn takes its model by -m.
  // The server mode's one process takes no effort: each call's effort rides its own turn, and a call that asks for none
  // runs on the CLI's own default, so the effort of the request that started the process reaches no other thread.
  const common = [];
  if (req.effort && m.mode !== "server") common.push("-c", "model_reasoning_effort=" + req.effort);
  common.push("-c", "project_root_markers=[]");
  // hook_command is what the configuration's hooks run, the command a listing of the CLI's hooks names them by.
  // kept names each call whose thread outlives its turn (a coordinator's). server is the name of Beethoven's server the start
  // was given ("" when it was given none): the thread of a plain call whose caller serves tools is given that server.
  const state = { mode: m.mode, dir: req.dir, working: workingFolder(req), hook_command: hookCommandOf(req.dir), hooks: "pending", threads: {},
                  server: text(req.server_name),
                  calls: {}, turns: {}, mcp: {}, waiting: {}, kept: {} };

  if (m.mode === "text") {
    // The tools are off: no shell, writes refused by the sandbox, no web and no subagents. The prompt rides stdin.
    const model = req.model ? ["-m", req.model] : [];
    const args = ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "--disable", "shell_tool"]
      .concat(QUIET, ["-C", req.dir], model, common, ["-c", "model_instructions_file=" + req.dir + "/system.md", "-"]);
    return { args, env_set: environment(req), env_unset: [], files: sessionFiles(req, false, true),
             stdin_lines: [req.transcript], rpc: [], close_stdin: true, state };
  }
  if (m.mode === "mcp") {
    // A coordinator needs only Beethoven's tools, so every tool of the CLI's own is off: the shell, the image, app, browser,
    // computer, tool-suggestion, skill-search, goal and plugin tools by a switch each, the web search and the plan tool
    // by a setting each, the patch tool by the catalog entry, and the CLI's own subagents by their setting. A hook that dies
    // then has nothing to let through.
    const args = ["app-server"];
    for (const feature of LEADING_OFF) args.push("--disable", feature);
    args.push(...LEADING_SETTINGS, ...common);
    return { args, env_set: environment(req), env_unset: [], files: sessionFiles(req, true, false, true), stdin_lines: [],
             rpc: [{ method: "initialize", params: { clientInfo: { name: "beethoven", version: "1" } }, tag: "initialize" }],
             close_stdin: false, state };
  }
  // The server mode keeps the shell and the patch tool: the hook decides every call. The system prompt travels with
  // each thread, and the handshake is the only message of the start.
  const args = ["app-server"].concat(QUIET, common);
  return { args, env_set: environment(req), env_unset: [], files: sessionFiles(req, true, false), stdin_lines: [],
           rpc: [{ method: "initialize", params: { clientInfo: { name: "beethoven", version: "1" } }, tag: "initialize" }],
           close_stdin: false, state };
}

// A call gets a thread of its own: ephemeral, read-only, asking for approval of whatever the hook did not decide. A
// thread made before the CLI says it trusts the hooks would run its first turn with no hook in front of it, so until
// then the thread's request waits in the state and is sent when the listing says trusted.
//
// On the served mode's process, which carries every agent that needs the CLI, a thread is one of three:
//   a plain call   the process's tools, served by the hook, and one turn; a call whose caller serves tools (a reviewer's reads,
//                  its history and done) is also given Beethoven's server, on its thread alone, as a coordinator's is, since
//                  the CLI has no tool of its own for some of them; a call that serves none has no config of its own.
//   a coordinator         its switches ride the thread's config (recorded: features, the plan tool and subagents take hold per
//                  thread, the process keeping its own), Beethoven's server is given to its thread alone (recorded: the
//                  server started for that thread only), and its thread takes many turns.
// The process's catalog is not changed per thread (recorded: a catalog given to a thread did not take hold), so the
// patch tool stays offered to a coordinator's thread; the hook holds it, and the approval it would need is declined under the
// read-only sandbox if the hook dies.
// The folder a thread works in: the stage root the host makes below the thread's own folder, named like the project (the
// stage root of the process's key names it), so the CLI prints paths below a folder named like the project. A process that is
// not served works in the thread's own folder.
function workingFolder(req) {
  const relay = req && req.relay !== null && typeof req.relay === "object" ? req.relay : null;
  const path = relay !== null && typeof relay.stage_path === "string" ? relay.stage_path : "";
  const name = path.split(/[\\/]/).filter((part) => part !== "").pop() || "";
  return name === "" ? req.dir : req.dir + "/" + name;
}

export function cliOpen(m) {
  const req = m.request;
  const state = m.state || {};
  if (state.hooks === "untrusted") throw new Error("codex_cli: the CLI did not trust the hooks, so no call is served");
  const params = { cwd: workingFolder(req), approvalPolicy: "untrusted", sandbox: "read-only", ephemeral: true };
  if (req.model) params.model = req.model;
  if (req.system_prompt) params.baseInstructions = req.system_prompt;
  // The call keeps the folder it was opened in: a session with a folder of its own works there, and a patch aimed at it is
  // staged relative to it.
  const entry = { text: req.transcript, dir: text(workingFolder(req)) };
  if (req.effort) entry.effort = req.effort;
  const calls = Object.assign({}, state.calls);
  calls[m.call] = entry;
  let next = Object.assign({}, state, { calls });
  if (state.mode === "server") {
    const seat = req.mode === "mcp" ? "coordinator" : "";
    if (seat === "coordinator") {
      params.config = coordinatorConfig(req);
    } else if (servesTools(req)) {
      // A plain call whose caller serves tools: its thread alone is given the server the process's start named, none of the
      // coordinator's switches. A plain call that serves none is given no server.
      const servers = serverOf(req, text(req.server_name) || text(state.server));
      if (servers !== null) params.config = { mcp_servers: servers };
    }
    if (seat !== "") next.kept = Object.assign({}, state.kept, { [m.call]: seat });
  }
  const request = { method: "thread/start", params, tag: "thread:" + m.call };
  if (state.hooks !== "trusted") {
    next.waiting = Object.assign({}, state.waiting, { [m.call]: request });
    return { args: [], env_set: {}, env_unset: [], files: [], stdin_lines: [], rpc: [], state: next };
  }
  return { args: [], env_set: {}, env_unset: [], files: [], stdin_lines: [], rpc: [request], state: next };
}

// A coordinator's thread config: every tool of the CLI's own off by its switch (the patch tool aside, see above), the plan tool
// off and the web search off (its subagents stay off, as the process that carries it starts them), and Beethoven's server started from the relay's words, the CLI passing the
// session variable on to it by name.
function coordinatorConfig(req) {
  const features = {};
  for (const feature of LEADING_OFF) features[feature] = false;
  const config = { features, tools: { update_plan: { enabled: false } }, web_search: "disabled" };
  const servers = serverOf(req, text(req.server_name));
  if (servers !== null) config.mcp_servers = servers;
  return config;
}

// Beethoven's server named @p server, started from the relay's words, the CLI passing the session variable on to it by name; null
// when the start names no server or the relay gives no words.
function serverOf(req, server) {
  const words = req.relay && Array.isArray(req.relay.mcp) ? req.relay.mcp : [];
  if (server === "" || words.length === 0) return null;
  return { [server]: { command: words[0], args: words.slice(1), env_vars: ["BVN_RELAY_SESSION"] } };
}

// Whether the caller of a plain call serves tools (a reviewer's reads, its history and done): the CLI has no tool of its own for
// some of them, so the call's thread is given Beethoven's server for them.
const servesTools = (req) => sessionServerAndTools(req).tools.length > 0;

// The state without call @p call: its prompt, thread, turn, open MCP item, usage and waiting request.
function withoutCall(state, call) {
  const s = Object.assign({}, state);
  const drop = (name) => {
    const copy = Object.assign({}, s[name]);
    delete copy[call];
    s[name] = copy;
  };
  for (const name of ["calls", "turns", "waiting"]) drop(name);
  for (const name of ["usage", "kept"]) {
    if (s[name]) drop(name);
  }
  const threads = Object.assign({}, s.threads);
  const mcp = Object.assign({}, s.mcp);
  for (const thread of Object.keys(threads)) {
    if (threads[thread] === call) {
      delete threads[thread];
      delete mcp[thread];
    }
  }
  s.threads = threads;
  s.mcp = mcp;
  return s;
}

// The call a thread belongs to: the call it was made for.
function callOf(state, thread) {
  return (state.threads || {})[text(thread)] || "";
}

// The turn that follows the first on a thread already made for @p call.
export function cliSend(m) {
  const state = m.state || {};
  const threads = state.threads || {};
  const thread = Object.keys(threads).filter((t) => threads[t] === m.call).pop();
  if (!thread) throw new Error("codex_cli: no thread for call " + m.call);
  return { stdin_lines: [], rpc: [turnStart(thread, m.call, m.text, state.calls && state.calls[m.call] && state.calls[m.call].effort)],
           state };
}

function turnStart(thread, call, prompt, effort) {
  const params = { threadId: thread, input: [{ type: "text", text: prompt }] };
  if (effort) params.effort = effort;
  return { method: "turn/start", params, tag: "turn:" + call };
}

// ---------------------------------------------------------------------------------------------------------------
// Reading what the CLI writes
// ---------------------------------------------------------------------------------------------------------------

// The one-shot mode: JSON lines of thread, turn and item events. A reasoning item is the model's thinking, an error
// item is a warning (the CLI reports that hooks run unreviewed as one) and neither is the reply.
function readExecLine(line, state) {
  let o;
  try { o = JSON.parse(line); } catch (e) { return { events: [], state }; }   // a non-JSON line is not an event
  if (o === null || typeof o !== "object") return { events: [], state };
  const events = [];
  switch (o.type) {
    case "thread.started":
      events.push({ name: "init", model: "", served: [], own: [], servers: [] });
      break;
    case "item.completed":
      if (o.item && o.item.type === "agent_message") events.push({ name: "reply", text: text(o.item.text) });
      break;
    case "turn.completed": {
      // The usage of the turn, once, before its end. Input counts every input token charged for, cached or not.
      const u = o.usage;
      if (u && typeof u === "object") {
        events.push({ name: "usage", input: whole(u.input_tokens), cached: whole(u.cached_input_tokens),
                      output: whole(u.output_tokens) });
      }
      events.push({ name: "turn_end" });
      break;
    }
    case "turn.failed":
      events.push({ name: "error", text: text(o.error && o.error.message) || "the CLI reported a failed turn", auth: false });
      events.push({ name: "turn_end" });
      break;
    case "error":
      events.push({ name: "error", text: text(o.message) || "the CLI reported an error", auth: false });
      break;
    default:
      break;
  }
  return { events, state };
}

// The tool an item of the server mode stands for, by the name its hook gives.
function toolOfItem(item) {
  if (item.type === "commandExecution") return "shell_command";
  if (item.type === "fileChange") return "apply_patch";
  if (item.type === "mcpToolCall") return "mcp__" + text(item.server) + "__" + text(item.tool).replace(/\//g, "_");
  return "";
}

const APPROVALS = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval",
                   "mcpServer/elicitation/request"];

// The answer to a request of the CLI's that Beethoven decides on nothing.
const NOT_SERVED = { error: { code: -32601, message: "this request is not served by Beethoven" } };

function failureEvents(call, why) {
  const out = [{ name: "error", text: why, auth: false }];
  if (call) {
    out[0].call = call;
    out.push({ name: "turn_end", call });
  }
  return out;
}

// The hooks are not trusted: every call that waits for them, and every call already on a thread, ends with an error of
// its own and the end of its turn, so none waits on a mode that will never serve it. With no call open the error names
// none.
function untrusted(state, why) {
  const text_of = "Codex did not trust the hooks Beethoven gave it, so no call is served: " + why;
  const calls = Object.keys(state.waiting || {});
  for (const call of Object.values(state.threads || {})) {
    if (calls.indexOf(call) < 0) calls.push(call);
  }
  let s = Object.assign({}, state, { hooks: "untrusted" });
  if (calls.length === 0) return { events: failureEvents("", text_of), rpc: [], state: s };
  let events = [];
  for (const call of calls) {
    events = events.concat(failureEvents(call, text_of));
    s = withoutCall(s, call);
  }
  return { events, rpc: [], state: s };
}

// The hooks are trusted: the thread requests that waited for that are sent, in the order the calls were opened.
function trusted(state) {
  const waiting = state.waiting || {};
  const rpc = Object.keys(waiting).map((call) => waiting[call]);
  return { events: [], rpc, state: Object.assign({}, state, { hooks: "trusted", waiting: {} }) };
}

const listRequest = (state, tag) => ({ method: "hooks/list", params: { cwds: [state.dir] }, tag });

// A response to a request of ours, told apart by the tag it carries.
function readResponse(msg, state) {
  const tag = text(msg.tag);
  const failed = msg.error !== undefined && msg.error !== null;
  const why = text(msg.error && msg.error.message) || "the CLI answered with an error";
  const s = Object.assign({}, state);

  if (tag === "initialize") {
    if (failed) return untrusted(s, why);
    // The handshake is done: tell the CLI, then ask which of its hooks it trusts.
    return { events: [], rpc: [{ method: "initialized" }, listRequest(s, "hooks")], state: s };
  }
  if (tag === "hooks" || tag === "hooks_after") {
    if (failed) return untrusted(s, why);
    if (allTrusted(msg, s.hook_command)) return trusted(s);
    // The first listing may hold hooks that are not trusted yet: the trust is written for each, from the recipe, and
    // the CLI is asked again. A second listing that is not trusted is a recipe the CLI no longer agrees with.
    const edit = tag === "hooks" ? trustEdit(msg, s.hook_command) : null;
    if (edit === null) {
      const states = hooksOf(msg).filter((h) => h.command === s.hook_command).map((h) => h.eventName + " " + h.trustStatus);
      return untrusted(s, states.length ? states.join(", ") : "it lists none of them");
    }
    return { events: [], rpc: [{ method: "config/batchWrite", params: edit, tag: "trust" }],
             state: Object.assign(s, { hooks: "trusting" }) };
  }
  if (tag === "trust") {
    if (failed) return untrusted(s, why);
    return { events: [], rpc: [listRequest(s, "hooks_after")], state: s };
  }
  if (tag.indexOf("thread:") === 0) {
    const call = tag.slice(7);
    if (failed) return { events: failureEvents(call, why), rpc: [], state: withoutCall(s, call) };
    const thread = text(msg.result && msg.result.thread && msg.result.thread.id);
    s.threads = Object.assign({}, s.threads, { [thread]: call });
    const entry = (s.calls || {})[call] || {};
    // The prompt is sent with the turn's request and not held after it; the effort and the folder stay for a later turn.
    const kept = { dir: text(entry.dir) };
    if (entry.effort) kept.effort = entry.effort;
    s.calls = Object.assign({}, s.calls, { [call]: kept });
    // A call stopped while its thread was being made is never prompted: its turn ends here. A coordinator's or the host's
    // thread stays for its next message; any other call is forgotten.
    if (entry.stopped === true) {
      const after = (s.kept || {})[call] ? s : withoutCall(s, call);
      return { events: [{ name: "turn_end", call }], rpc: [], state: after };
    }
    return { events: [], rpc: [turnStart(thread, call, text(entry.text), entry.effort)], state: s };
  }
  if (tag.indexOf("turn:") === 0) {
    const call = tag.slice(5);
    if (failed) return { events: failureEvents(call, why), rpc: [], state: withoutCall(s, call) };
    return { events: [], rpc: [], state: s };
  }
  return { events: [], rpc: [], state: s };
}

// The result that answers an approval request: a form (an MCP elicitation) is answered with an action, every other
// approval with a decision word.
function approvalResult(method, allowed) {
  const verdict = allowed ? "accept" : "decline";
  return method === "mcpServer/elicitation/request" ? { action: verdict } : { decision: verdict };
}

// A request of the CLI's. An approval is a decision, and goes to Beethoven as a permission event naming the call by the
// id of its item (the id the hook saw as the tool's use id); the answer is written once the decision is made. Any other
// request is answered here, with a refusal.
function readRequest(msg, state) {
  const p = msg.params || {};
  const call = callOf(state, p.threadId);
  if (APPROVALS.indexOf(msg.method) >= 0) {
    // An MCP approval names its server and tool but not its item: the item is the MCP call that thread has open, when
    // that call is one of the same server. An elicitation a server raises for itself, or one after the item ended,
    // names no call, and is declined.
    let itemId = text(p.itemId);
    if (msg.method === "mcpServer/elicitation/request") {
      const open = (state.mcp || {})[text(p.threadId)];
      itemId = open && typeof open === "object" && text(open.server) === text(p.serverName) ? text(open.id) : "";
    }
    // A request that names no call is declined here: no hook decided anything it could be answered from.
    if (itemId === "") return { events: [], reply: { result: approvalResult(msg.method, false) }, state };
    return { events: [{ name: "permission", call, hook: "permission", tool: "", call_id: itemId, method: msg.method,
                        caller: "" }],
             state };
  }
  if (msg.method === "applyPatchApproval" || msg.method === "execCommandApproval") {
    return { events: [], reply: { result: { decision: "denied" } }, state };
  }
  return { events: [], reply: NOT_SERVED, state };
}

// A notification of the CLI's, placed on its call by the thread it names: a thread made for a call.
function readNotification(msg, state) {
  if (msg.method === "account/rateLimits/updated") return readRateLimits(msg, state);
  const p = msg.params || {};
  const call = callOf(state, p.threadId);
  if (!call) return { events: [], state };
  const events = [];
  const rpc = [];
  let s = state;
  switch (msg.method) {
    case "turn/started": {
      const turnId = text(p.turn && p.turn.id);
      s = Object.assign({}, s, { turns: Object.assign({}, s.turns, { [call]: turnId }) });
      // A call stopped before its turn was known has that turn interrupted now that it is.
      const entry = (s.calls || {})[call];
      if (entry && entry.stopped === true) {
        const rest = Object.assign({}, entry);
        delete rest.stopped;
        s = Object.assign({}, s, { calls: Object.assign({}, s.calls, { [call]: rest }) });
        rpc.push({ method: "turn/interrupt", params: { threadId: text(p.threadId), turnId }, tag: "interrupt:" + call });
      }
      break;
    }
    case "item/agentMessage/delta":
      events.push({ name: "reply_delta", call, text: text(p.delta), caller: "" });
      break;
    case "item/started":
    case "item/completed": {
      const item = p.item || {};
      if (item.type === "agentMessage" && msg.method === "item/completed") {
        // The call's own words are its reply.
        events.push({ name: "reply", call, text: text(item.text) });
      }
      if (item.type === "reasoning" && msg.method === "item/completed") {
        events.push({ name: "heartbeat", call, what: "thinking", detail: "" });
      }
      const tool = toolOfItem(item);
      if (tool === "") break;
      if (msg.method === "item/started") {
        events.push({ name: "tool_seen", call, call_id: text(item.id), tool, caller: "" });
        if (item.type === "mcpToolCall") {
          const open = { id: text(item.id), server: text(item.server) };
          s = Object.assign({}, s, { mcp: Object.assign({}, s.mcp, { [text(p.threadId)]: open }) });
        }
      } else {
        events.push({ name: "tool_done", call, call_id: text(item.id), caller: "" });
        const open = (s.mcp || {})[text(p.threadId)];
        if (open && typeof open === "object" && open.id === text(item.id)) {
          const mcp = Object.assign({}, s.mcp);
          delete mcp[text(p.threadId)];
          s = Object.assign({}, s, { mcp });
        }
      }
      break;
    }
    case "turn/completed": {
      const turn = p.turn || {};
      if (turn.status === "failed") {
        events.push({ name: "error", call, text: text(turn.error && turn.error.message) || "the turn failed", auth: false });
      }
      // The turn's own usage, the sum of its responses', is reported once, at its end; a turn that reported none gives none.
      const used = (s.usage || {})[call];
      if (used) {
        events.push({ name: "usage", call, input: used.input, cached: used.cached, output: used.output });
        const rest = Object.assign({}, s.usage);
        delete rest[call];
        s = Object.assign({}, s, { usage: rest });
      }
      events.push({ name: "turn_end", call });
      // A call of the served mode is one thread with one turn: at its end nothing of the call is kept, so the state does
      // not grow with the calls a kept server carries. A coordinator's session takes many turns on its
      // thread and is kept.
      if (s.mode !== "mcp" && !(s.kept || {})[call]) s = withoutCall(s, call);
      break;
    }
    case "thread/tokenUsage/updated": {
      // Each update carries the figures of the response it follows (last) and the thread's running total; the turn's
      // own usage is the sum of the responses', so only last is read.
      const last = p.tokenUsage && p.tokenUsage.last;
      if (last && typeof last === "object") {
        const before = (s.usage || {})[call] || { input: 0, cached: 0, output: 0 };
        const next = { input: before.input + whole(last.inputTokens), cached: before.cached + whole(last.cachedInputTokens),
                       output: before.output + whole(last.outputTokens) };
        s = Object.assign({}, s, { usage: Object.assign({}, s.usage, { [call]: next }) });
      }
      events.push({ name: "heartbeat", call, what: "usage", detail: "" });
      break;
    }
    default:
      break;
  }
  return rpc.length > 0 ? { events, rpc, state: s } : { events, state: s };
}

// The rate-limit snapshot the CLI sends after every model response, whoever asked. It is sparse: a window it leaves
// null, or a field of a window it leaves null, keeps the reading held in the state, so an update with nothing in it
// changes nothing and makes no report. A report holds every window read so far.
const WINDOW_SLOTS = ["primary", "secondary"];

function readRateLimits(msg, state) {
  const limits = msg.params && msg.params.rateLimits;
  if (!limits || typeof limits !== "object") return { events: [], state };
  const held = Object.assign({}, state.limits);
  let changed = false;
  for (const slot of WINDOW_SLOTS) {
    const update = limits[slot];
    if (!update || typeof update !== "object") continue;
    const reading = Object.assign({}, held[slot]);
    for (const [from, to] of [["usedPercent", "used"], ["resetsAt", "resets_at"]]) {
      if (typeof update[from] === "number") {
        reading[to] = update[from];
        changed = true;
      }
    }
    held[slot] = reading;
  }
  if (!changed) return { events: [], state };
  const windows = [];
  for (const slot of WINDOW_SLOTS) {
    const reading = held[slot];
    if (!reading || typeof reading.used !== "number") continue;
    const window = { label: slot, used_fraction: reading.used / 100 };
    if (typeof reading.resets_at === "number" && reading.resets_at > 0) window.resets_at = reading.resets_at;
    windows.push(window);
  }
  return { events: windows.length ? [{ name: "plan_limits", windows }] : [], state: Object.assign({}, state, { limits: held }) };
}

export function cliLine(m) {
  const state = m.state || {};
  if (typeof m.line === "string") return readExecLine(m.line, state);
  const msg = m.message || {};
  if (typeof msg.method !== "string") return readResponse(msg, state);
  if (msg.id !== undefined && msg.id !== null) return readRequest(msg, state);
  return readNotification(msg, state);
}

// ---------------------------------------------------------------------------------------------------------------
// The hook: the catch point of every tool call
// ---------------------------------------------------------------------------------------------------------------

// A hook input as the generic call Beethoven decides: its own tool and arguments for the tools it serves, and the
// argument of the tool a rewrite replaces. The id of the call is the tool's use id, the id of its item.
export function cliHook(m) {
  const i = m.input || {};
  const state = m.state || {};
  const event = text(i.hook_event_name);
  // The call a hook belongs to is the one opened on the thread its session names. A subagent's hook names the
  // subagent by agent_id beside the coordinator's session, so its calls are the call that started it.
  // On a coordinator's mode the coordinator has no caller. On the served mode's process a coordinator's own
  // calls name their call, and a subagent of its is its own caller, by its agent_id.
  const owner = text((state.threads || {})[text(i.session_id)]);
  const seat = text((state.kept || {})[owner]);
  const caller = state.mode === "mcp" ? text(i.agent_id) : seat !== "" && text(i.agent_id) !== "" ? text(i.agent_id) : owner;
  // On the served mode's process a hook names the call whose thread it came from (`session_call`), so the library reads its
  // standing from the role that call's session was opened for: a coordinator's own hook then reaches the host from no caller,
  // the name a coordinator's host knows its coordinator by.
  const mine = state.mode !== "mcp" && owner !== "" ? { session_call: owner } : {};
  // The prompt hook asks for its own call's context, so it names the call too.
  if (event === "UserPromptSubmit") return { call: Object.assign({ hook: "context", caller }, mine) };
  const a = facts.namedArguments(text(i.tool_name), i.tool_input && typeof i.tool_input === "object" ? i.tool_input : {}, m.facts);
  const call = Object.assign({ hook: event === "PostToolUse" ? "after_tool" : "tool", tool: text(i.tool_name), mcp_server: "", served: "",
                               served_tool: "", served_args: {}, rewrite_key: "", args: a, spawn: "", call_id: text(i.tool_use_id), caller },
                             mine);
  if (call.hook === "after_tool") return { call: Object.assign({ hook: "after_tool", tool: call.tool, call_id: call.call_id, caller }, mine) };
  // The tool's entry in the facts says how its call is filled, and the shared library fills it (lib/tools.js). Two things a
  // call needs are no argument of its tool, so the entry's function is handed them: the folder this hook's own input names,
  // and the folder the call was opened in. A tool the table does not name is left as the call above holds it.
  const filled = toolTable.callOf(call.tool, a, m.facts, { cwd: text(i.cwd), folder: text(((state.calls || {})[owner] || {}).dir) });
  if (filled !== null) {
    Object.assign(call, filled);
  } else if (call.tool.indexOf("mcp__") === 0) {
    // A tool of an MCP server is named mcp__<server>__<tool>; the CLI writes the tool's slash as an underscore.
    // The tool table cannot name every server's tools, so a call of any of them is decided as the table's one MCP entry.
    const parts = call.tool.split("__");
    call.mcp_server = parts[1] || "";
    call.served = parts.slice(2).join("__");
    call.tool = "mcp_tool";
  }
  return { call };
}

// The folder a shell command runs in, for the shell's entry in the tool table: the folder the hook's own input names, which
// is no argument of the tool.
export function commandFolder(args, entry, known) {
  return { served_args: { cwd: text(known && known.cwd) } };
}

// The call a patch is served as, for the patch tool's entry in the tool table: a patch names its file inside its own text,
// so the served tool and its arguments are read from it, and a patch that is not one added file or one hunk of one file is
// refused.
export function patchCall(args, entry, known) {
  const served = servedPatch(text(args.command));
  if (served.refusal) return { refusal: served.refusal };
  // The rewrite replaces the patch with the path of the staged copy, so the patch itself is kept beside it, to be
  // written again over that path. The folder the call was opened in rides beside it, since the patch tool takes a path
  // below the folder it runs in and a session may have a folder of its own.
  return { served_tool: served.tool, served_args: served.args, rewrite_key: "command",
           args: { command: text(args.command), original: text(args.command), folder: text(known && known.folder) } };
}

// The patch a served edit lands as: the model's patch aimed at the staged copy of its file, which the sandbox lets the
// approved call write.
function stagedPatch(d, state) {
  const original = text(d.args && d.args.original);
  const staged = text(d.stage_path);
  if (original === "" || staged === "") return text(d.args && d.args.command);
  // The patch tool takes a path below the folder it runs in. The thread works in the stage root, so the staged file is named
  // below it; failing that, below the folder the call was opened in, else the process's. Each is compared with the staged
  // path in one spelling (backslashes, lower case); a staged file under none of them is named as it is.
  const full = backslashes(staged);
  const folded = full.toLowerCase();
  let relative = staged;
  for (const folder of [text(d.args && d.args.folder), text(state && state.working), text(d.stage_root), text(state && state.dir)]) {
    const dir = backslashes(folder).toLowerCase();
    if (dir !== "" && folded.indexOf(dir + "\\") === 0) {
      relative = full.slice(dir.length + 1);
      break;
    }
  }
  return retargetPatch(original, relative.replace(/\\/g, "/"));
}

// A decision as the hook's answer. An allow carries the one argument the tool runs on; a deny carries the reason,
// which reaches the model as the tool's result. A permission request is answered under the id of the request, and
// both leave with exit code 0 (a failing hook is the relay's, not this).
export function cliHookReply(m) {
  const d = m.decision || {};
  if (d.hook === "permission") {
    const request = m.request || {};
    return { stdout: "", exit_code: 0, reply: { result: approvalResult(request.method, d.allow === true) } };
  }
  if (d.hook === "after_tool") return { stdout: "{}", exit_code: 0 };
  if (d.hook === "context") {
    if (!d.context_text) return { stdout: "{}", exit_code: 0 };
    return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: d.context_text } }),
             exit_code: 0 };
  }
  if (d.allow === true) {
    const updated = Object.assign({}, d.args || {});
    delete updated.original;
    delete updated.folder;
    if (d.args && d.args.original !== undefined) updated.command = stagedPatch(d, m.state);
    return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow",
             updatedInput: updated } }), exit_code: 0 };
  }
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
           permissionDecisionReason: d.reason || d.answer || "" } }), exit_code: 0 };
}

// ---------------------------------------------------------------------------------------------------------------
// Stop
// ---------------------------------------------------------------------------------------------------------------

// The CLI's login is its own command, run in the user's own console (cli.json's login_args); no status, model listing or
// usage command is named, so the translator has no status, models or usage reader. A run's home links the user's login,
// and a route may bring its own server and key.

// A call on the server mode is stopped by interrupting its turn; the process, shared with other calls, stays. A
// one-shot call is stopped by ending the process. A coordinator is stopped like a call of the served mode.
// A call whose turn is not known yet writes nothing and never asks for a kill: a thread request still waiting on the
// hooks' trust is dropped, and a call whose thread or turn is still to come is marked stopped, so its thread's answer ends
// its turn unprompted and a turn that begins anyway is interrupted when it is told.
export function cliStop(m) {
  const state = m.state || {};
  const call = text(m.call);
  if (state.mode !== "server" && state.mode !== "mcp") return { kill: true, stdin_lines: [], rpc: [], state };
  const threads = state.threads || {};
  const thread = Object.keys(threads).filter((t) => threads[t] === call).pop();
  const turn = (state.turns || {})[call];
  if (thread && turn) {
    return { kill: false, stdin_lines: [],
             rpc: [{ method: "turn/interrupt", params: { threadId: thread, turnId: turn }, tag: "interrupt:" + call }], state };
  }
  if ((state.waiting || {})[call]) return { kill: false, stdin_lines: [], rpc: [], state: withoutCall(state, call) };
  const entry = (state.calls || {})[call];
  if (!entry) return { kill: false, stdin_lines: [], rpc: [], state };
  const calls = Object.assign({}, state.calls, { [call]: Object.assign({}, entry, { stopped: true }) });
  return { kill: false, stdin_lines: [], rpc: [], state: Object.assign({}, state, { calls }) };
}

/** The version a program's version command printed: the first dotted number of its output, which is the version in
 *  every form the vendors print it ("codex-cli 0.170.0", "grok 1.0.89 (28be5bb1bf65) [stable]", "2.1.328 (Claude Code)"). */
export function cliVersion(m) {
  const found = /\d+\.\d+\.\d+/.exec(m && typeof m.stdout === "string" ? m.stdout : "");
  return { version: found === null ? "" : found[0] };
}
