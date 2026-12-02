// grok_cli: translates between Beethoven's generic CLI contract and the Grok CLI's command line, its stream of JSON lines,
// its Agent Client Protocol server, its home folder and its tool hook. Pure: it opens nothing, runs nothing and reads
// nothing; C++ does all of that and checks every value this returns. What a session needs comes back in, as state, on
// every call.
//
// Every spelling below was recorded from the real program (1.0.25) except where a comment says it was read from the CLI's
// public source:
//   - the CLI is given a home folder of the session's own (GROK_HOME). Its config file holds the model, the update and
//     memory switches and one hook before every tool; a hook in that file is always trusted, and a command file with a
//     path of its own runs the relay;
//   - the one-shot stream is one JSON object a line with a type of available_commands, text, thought, tool_call,
//     tool_call_update, usage, end or error;
//   - the server speaks the Agent Client Protocol: a session for each call, the reply in message chunks, the turn's
//     usage in the answer to the prompt, and a request for permission to run a tool the hook rewrote;
//   - the hook input names the call by toolUseId, which is the id the stream gives the same call, and a subagent's calls
//     carry subagentType and the subagent's own session as sessionId;
//   - the answer to the hook is {hookSpecificOutput: {permissionDecision, updatedInput}} or {decision: "deny", reason}.
//
// One process carries every agent (recorded in the captures of several agents in one process): each session sets its
// own model and reasoning effort with session/set_config_option before its first prompt, its own system prompt, folder
// and MCP servers in session/new, and a coordinator's agent profile rides its own session/new as _meta.agentProfile.
//
// The words the models read (the text mode's two headings and the coordinator's agent profile) are the vendor's own prompt
// sections, prompts/system/grok_cli.en.xml, read through facts.prompt.

import * as facts from "plugin:cli_host/lib/facts.js";
import { sessionServerAndTools } from "plugin:cli_host/lib/relay.js";
import * as acp from "plugin:cli_host/lib/acp.js";
import { callOf } from "plugin:cli_host/lib/tools.js";
import { hookCommandFile } from "plugin:cli_host/lib/hook_file.js";
import { startMarginS } from "./hook_values.js";
import { inline, literal, tomlText } from "plugin:cli_host/lib/toml.js";

// How this CLI speaks the Agent Client Protocol: the acp block of its cli.json, read by the library's reader and writer.
const acpBlock = () => facts.readFacts().acp;

const text = (v) => (typeof v === "string" ? v : "");
const num = (v) => (typeof v === "number" ? v : 0);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// The vendor's own prompt sections: the two headings of the text mode's prompt file, and the coordinator's agent profile.
const INSTRUCTIONS_HEADING = "grok_cli.instructions_heading";
const TASK_HEADING = "grok_cli.task_heading";
const COORDINATOR_DESCRIPTION = "grok_cli.coordinator_description";
const COORDINATOR_BODY = "grok_cli.coordinator_body";
// The profile of a plain session given Beethoven's server: its description, and its body, which says the CLI offers a
// server's tools only through search_tool and use_tool, never under their own names.
const SERVED_DESCRIPTION = "grok_cli.served_description";
const SERVED_TOOLS = "grok_cli.served_tools";
// What a call of a server's tool is refused with when the model wrote its tool_input as text that does not read as a JSON
// object; {error} is where the text stopped reading.
const TOOL_INPUT_NOT_JSON = "grok_cli.tool_input_not_json";

// The longest wait the CLI's command tool takes, in milliseconds; a timeout of 0 sends the command to the background.
const COMMAND_WAIT_MAX_MS = 300000;

// What the recorded runs set in the CLI's environment: no update, no telemetry, no memory, and none of the readers of
// another CLI's skills, rules, agents, MCP servers, hooks or sessions.
function switches() {
  const env = { GROK_DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", GROK_TELEMETRY_ENABLED: "0", GROK_MEMORY: "0" };
  const readers = { CLAUDE: ["SKILLS", "RULES", "AGENTS", "MCPS", "HOOKS", "SESSIONS"],
                    CURSOR: ["SKILLS", "RULES", "AGENTS", "MCPS", "HOOKS"],
                    CODEX: ["SKILLS", "RULES", "AGENTS", "MCPS", "HOOKS", "SESSIONS"] };
  for (const vendor of Object.keys(readers)) {
    for (const part of readers[vendor]) env["GROK_" + vendor + "_" + part + "_ENABLED"] = "0";
  }
  return env;
}

// The process's home folder, which GROK_HOME names.
const homeDir = (req) => req.dir + "/grok_home";

// The value the user's settings (config.json, the user's overlay merged in) give @p name; undefined when none.
const setting = (name) => facts.config()[name];

// The names a list setting of entries keyed by name holds, in order, each once.
function namesOf(list) {
  const names = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const name = isObject(entry) ? text(entry.name) : "";
    if (name !== "" && names.indexOf(name) < 0) names.push(name);
  }
  return names;
}

// The top-level keys of the home's config the plugin writes itself: a switch never names one, so no setting can move the
// model, the hooks or the update and memory switches.
const OWN_KEYS = ["cli", "memory", "models", "model", "hooks", "skills", "disabled_mcp_servers"];

// Whether the dotted @p name lies under one of @p prefixes: the name itself, or a key inside its table.
function under(name, prefixes) {
  return prefixes.some((prefix) => typeof prefix === "string" && prefix !== "" &&
                                   (name === prefix || name.indexOf(prefix + ".") === 0));
}

// Sets @p value at the dotted @p path inside @p table, making each table the path passes through. False when a part of
// the path is already a value, or the last part is already set: the first switch of a key wins.
function placeAt(table, path, value) {
  let at = table;
  for (let i = 0; i < path.length - 1; i += 1) {
    const part = path[i];
    if (!Object.prototype.hasOwnProperty.call(at, part)) at[part] = {};
    if (!isObject(at[part])) return false;
    at = at[part];
  }
  const last = path[path.length - 1];
  if (Object.prototype.hasOwnProperty.call(at, last)) return false;
  at[last] = value;
  return true;
}

// The CLI's own config keys the home sets, from the setting home_switches ([{name: "<dotted key>", on: true | false}]),
// as tables of the config file, and the variable of each key the facts name (home_switch_env), set to 1 or 0 so the
// user's environment cannot turn back on what the config turns off. A switch is skipped when its name is empty, holds an
// empty part or __proto__, names a key the plugin writes itself, or lies under a table the facts say the CLI cannot take
// (home_switches_refused: a [subagents.toggle] table, whatever its values, makes the CLI refuse a coordinator's session).
function homeSwitches() {
  const known = facts.readFacts();
  const variables = isObject(known.home_switch_env) ? known.home_switch_env : {};
  const refused = Array.isArray(known.home_switches_refused) ? known.home_switches_refused : [];
  const keys = {};
  const env = {};
  for (const entry of Array.isArray(setting("home_switches")) ? setting("home_switches") : []) {
    if (!isObject(entry) || typeof entry.on !== "boolean") continue;
    const name = text(entry.name);
    const path = name.split(".");
    if (path.some((part) => part === "" || part === "__proto__") || OWN_KEYS.indexOf(path[0]) >= 0) continue;
    if (under(name, refused)) continue;
    if (!placeAt(keys, path, entry.on)) continue;
    const variable = Object.prototype.hasOwnProperty.call(variables, name) ? text(variables[name]) : "";
    if (variable !== "") env[variable] = entry.on ? "1" : "0";
  }
  return { keys, env };
}

// The command file path as the CLI's shell reads it: backslashes.
const commandPath = (dir) => dir.replace(/\//g, "\\") + "\\bvn_hook.cmd";

// The hook's command, as a literal string of cli_host/lib/toml.js (which keeps the backslashes as they are, and writes a text
// holding single quotes as a multi-line literal). A bare path runs directly; a path holding a space or a shell character
// runs through PowerShell, which splits it, so it is called with the call operator. PowerShell's -Command ends with 0 or
// 1 whatever the command file's code was, and the CLI blocks a call only on 2, so the command file's own exit code is
// passed on.
function hookCommand(dir) {
  const path = commandPath(dir);
  if (/[ &()^%!,;=|<>$~']/.test(path)) return literal("& '" + path.replace(/'/g, "''") + "'; exit $LASTEXITCODE");
  return literal(path);
}

// The models the process's home defines: the start's own model first, then every model the plugin's routes name, each
// once. One process carries sessions on each of them, and the CLI reads its config only when it starts.
function definedModels(req) {
  const models = [];
  const add = (model) => {
    if (typeof model === "string" && model !== "" && models.indexOf(model) < 0) models.push(model);
  };
  add(req.model);
  for (const model of Array.isArray(req.route_models) ? req.route_models : []) add(model);
  return models;
}

// The home's config file, built as tables and written by cli_host/lib/toml.js: the update and memory off, the model, an entry
// with the endpoint and the key variable of the route for every model a session of the process can be switched to (when
// the route has them, each keyed by its name), one hook before every tool, and what the user's settings switch: the
// MCP servers skipped, the bundled skills hidden, the concise tool descriptions of each route model and the CLI's own
// keys of @p switched (homeSwitches).
function configTable(req, relay, switched) {
  const table = { cli: { auto_update: false }, memory: { enabled: false } };
  const skipped = namesOf(setting("disabled_mcp_servers"));
  if (skipped.length > 0) table.disabled_mcp_servers = skipped;
  if (req.model) {
    const model = text(req.model);
    table.models = { default: model, web_search: model, session_summary: model };
  }
  const models = req.base_url ? definedModels(req) : [];
  if (models.length > 0) {
    table.model = {};
    // The concise pack shortens the descriptions of the CLI's own tools a session keeps.
    const concise = setting("concise_tool_descriptions") === true ? true : undefined;
    for (const model of models) {
      table.model[model] = { model, base_url: text(req.base_url), env_key: req.key_env ? text(req.key_env) : undefined,
                             api_backend: "chat_completions", use_concise: concise };
    }
  }
  // The skills the CLI bundles sit in its home, under bundled/skills; hiding the folder keeps their list out of every
  // call without naming one skill, so a skill a later release adds is hidden as well.
  if (setting("bundled_skills") === false) table.skills = { ignore: [homeDir(req) + "/bundled/skills"] };
  // The CLI's clock for a hook starts when it starts the shell, and the relay's own ends a second before the host's: the
  // hook is given the host's time and a margin for the shell's start.
  const hook = { type: "command", command: hookCommand(req.dir),
                 timeout: relay && relay.hook_timeout_s > 0 ? relay.hook_timeout_s + startMarginS() : undefined };
  // The hook before every tool decides the call; the one at a subagent's start names the subagent's session and the
  // session that started it, so the subagent's calls are found under the call that started it. Each group's hook is
  // written on its key's line.
  table.hooks = { PreToolUse: [{ hooks: inline([hook]) }], SubagentStart: [{ hooks: inline([hook]) }] };
  // The switched keys never name a key above (homeSwitches skips those), so they only add tables of their own.
  return Object.assign(table, switched.keys);
}

// What both modes start the CLI with, besides their arguments. The home carries the user's own login: its auth.json is
// a link the host makes to the one in the user's Grok home (the manifest's folder grant names it as "login"), so the CLI
// signs in as the user and its own refresh of the login reaches the user's file. A user with no login gets no link, and
// the CLI asks for one.
function home(req) {
  const relay = req.relay || {};
  const switched = homeSwitches();
  return {
    env_set: Object.assign({ GROK_HOME: homeDir(req) }, switches(), switched.env),
    files: [{ path: "grok_home/config.toml", text: tomlText(configTable(req, relay, switched)) },
            { path: "grok_home/auth.json", link: "login" },
            { path: "bvn_hook.cmd", text: hookCommandFile(relay, false) }],
  };
}

// The agent profile of a coordinator: only the two tools that reach Beethoven's server. It rides the coordinator's own
// session/new, so the plain sessions of the same process keep the CLI's own tools.
function coordinatorProfile() {
  return { name: "bvn-coordinator", description: facts.prompt(COORDINATOR_DESCRIPTION, ""), tools: ["search_tool", "use_tool"],
           promptBody: facts.prompt(COORDINATOR_BODY, "") };
}

// The agent profile of a plain session given Beethoven's server (a writer, a reviewer): only the two tools that reach the
// server. The CLI offers a server's tools only through them, never under their own names, and the body says so. With the
// CLI's own tools beside them the model called the CLI's read_file with the server's arguments ("missing field target_file").
function servedProfile() {
  return { name: "bvn-served", description: facts.prompt(SERVED_DESCRIPTION, ""), tools: ["search_tool", "use_tool"],
           promptBody: facts.prompt(SERVED_TOOLS, "") };
}

// The servers a session is given: Beethoven's own, named @p server, started by the CLI from the relay's words with the CLI's
// environment; none when no server is named or the relay gives no words.
function mcpServers(req, server) {
  const words = isObject(req.relay) && Array.isArray(req.relay.mcp) ? req.relay.mcp : [];
  return words.length > 0 && server ? [{ name: server, command: words[0], args: words.slice(1), env: [] }] : [];
}

export function cliStart(m) {
  const req = m.request;
  const base = home(req);
  const limit = req.call_timeout_s > 0 ? req.call_timeout_s : 0;
  if (m.mode === "server" || m.mode === "mcp") {
    // The start's model is the process's own; each session sets its own after its session/new. The process takes no
    // effort: each session that asks for one sets it on itself, and a session that asks for none runs on the CLI's own
    // default, so one session's effort never reaches another.
    const args = ["agent"];
    if (req.model) args.push("-m", req.model);
    args.push("--no-leader", "stdio");
    return { args, env_set: base.env_set, env_unset: [], files: base.files, stdin_lines: [],
             rpc: [acp.initializeRequest(), ...acp.authenticateRequests(acpBlock())], close_stdin: false,
             // server is the name of Beethoven's server the start was given ("" when none): the session of a plain call whose
             // caller serves tools is given that server.
             state: { mode: "server", call_timeout_s: limit, model: text(req.model), server: text(req.server_name), sessions: {},
                      pending: {} } };
  }
  if (m.mode !== "text") throw new Error("grok_cli: no mode named " + m.mode);
  const args = ["--output-format", "streaming-json", "--prompt-file", req.dir + "/prompt.md"];
  if (req.model) args.push("-m", req.model);
  if (req.effort) args.push("--reasoning-effort", req.effort);
  if (req.max_turns > 0) args.push("--max-turns", String(req.max_turns));
  // The one-shot has no file or flag for a system prompt, so it leads the prompt file under its own heading.
  const prompt = req.opening || req.transcript;
  const body = req.system_prompt
    ? facts.prompt(INSTRUCTIONS_HEADING, "") + "\n\n" + req.system_prompt + "\n\n" + facts.prompt(TASK_HEADING, "") + "\n\n" + prompt
    : prompt;
  return { args, env_set: base.env_set, env_unset: [], files: [{ path: "prompt.md", text: body }].concat(base.files),
           stdin_lines: [], rpc: [], close_stdin: true,
           state: { mode: "text", model: req.model || "", call_timeout_s: limit, init: false, reply: "", seen: [] } };
}

// One session for the call. The prompt waits in the state until the CLI has named the session and the session is on
// its own model and effort. A coordinator's session (the leading mode) carries its agent profile; a session whose request
// carries subagent definitions is the host session, whose subagents' starts and ends are read from the stream.
export function cliOpen(m) {
  const req = m.request;
  const state = acp.copyState(m.state);
  const coordinator = req.mode === "mcp";
  // A coordinator's request lists its tools (`served`); a plain call whose caller serves tools (a reviewer's reads, a writer's
  // tools and done) names them as `served_tools`, and the CLI has no tool of its own for some of them.
  const tools = sessionServerAndTools(req).tools;
  // A session that serves tools is given Beethoven's server: the one its request names (a coordinator's), else the one the
  // process's start named (a plain call's). A session that serves none is given no server.
  const server = tools.length > 0 ? text(req.server_name) || text(state.server) : "";
  state.pending[m.call] = { text: req.opening || req.transcript, model: text(req.model), effort: text(req.effort), server, tools };
  // A coordinator's session and a plain session given the server each have one set of tools, the server's: with the CLI's
  // own beside them the model mixed the two. A plain session that serves no tools keeps the CLI's own.
  const profile = coordinator ? coordinatorProfile() : server !== "" ? servedProfile() : null;
  return { args: [], env_set: {}, env_unset: [], files: [], stdin_lines: [],
           rpc: [acp.sessionRequest(acpBlock(), workingFolder(req), m.call,
                                    { mcpServers: mcpServers(req, server), system_prompt: req.system_prompt, agent_profile: profile })],
           state };
}

// The folder a session works in: the stage root the host makes below the session's own folder, named like the project (the
// stage root of the process's key names it), so the CLI prints paths below a folder named like the project. A process that is
// not served works in the session's own folder.
function workingFolder(req) {
  const relay = req && req.relay !== null && typeof req.relay === "object" ? req.relay : null;
  const path = relay !== null && typeof relay.stage_path === "string" ? relay.stage_path : "";
  const name = path.split(/[\\/]/).filter((part) => part !== "").pop() || "";
  return name === "" ? req.dir : req.dir + "/" + name;
}


// A later message of a call goes to the call's session as a prompt of its own: the turn's context leads its text.
export function cliSend(m) {
  const sent = acp.sendMessage(m.state, m.call, text(m.text), "", acpBlock());
  return { stdin_lines: [], rpc: sent.rpc, state: sent.state };
}

// The handler a table holds under @p name, or undefined: only the table's own entries count, so a name like
// "constructor" finds nothing.
const handlerFor = (table, name) => (Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined);

// A tool call as the generic call Beethoven decides: its own tool and arguments for the tools it serves, and the
// argument of the tool a rewrite replaces. @p name is the CLI's name for the tool, @p a its input and @p toolFacts the
// plugin's facts: a tool their table names is filled from its entry there by the library, and no function here repeats one.
function translate(name, a, callId, caller, toolFacts) {
  const call = { hook: "tool", tool: name, mcp_server: "", served: "", served_tool: "", served_args: {}, rewrite_key: "",
                 args: a, spawn: "", call_id: callId, caller };
  // A tool of an MCP server goes through the CLI's one dispatcher, and the hook names the call by the tool
  // (<server>__<tool>), or the permission by the dispatcher, with the dispatcher's wrapper as its input. A native tool
  // whose input happens to hold the wrapper's two members is still that tool.
  const namedMcp = name === "use_tool" || name.indexOf("__") > 0;
  // A tool that takes no arguments comes with no tool_input at all (a writer's report_red): it is the server's call all the same.
  if (namedMcp && typeof a.tool_name === "string") {
    const at = a.tool_name.indexOf("__");
    call.tool = "use_tool";
    call.mcp_server = at > 0 ? a.tool_name.slice(0, at) : "";
    call.served = at > 0 ? a.tool_name.slice(at + 2) : a.tool_name;
    return call;
  }
  const filled = callOf(name, a, toolFacts);
  if (filled !== null) Object.assign(call, filled);
  return call;
}

// Who a hook is: its caller, and the call whose session it came from (`session_call`). A session's own hook names the call
// opened on that session as both. A subagent's hook names the subagent's own session as its caller beside the call opened
// on the session that started it: the subagent is served under that call. A subagent whose start no hook saw is named by its
// own session alone. A coordinator's session no call opened names none.
function callerOf(s, i) {
  const sid = text(i.sessionId);
  const sessions = isObject(s.sessions) ? s.sessions : {};
  if (!i.subagentType) {
    const own = isObject(sessions[sid]) ? text(sessions[sid].call) : "";
    return { caller: own, session_call: own };
  }
  const parent = isObject(s.subagents) ? text(s.subagents[sid]) : "";
  const call = parent && isObject(sessions[parent]) ? text(sessions[parent].call) : "";
  return { caller: sid, session_call: call };
}

// A subagent's start, in the session that started it, names the subagent's own session: kept, so the subagent's
// calls are found under the call that started it. It decides nothing.
function hookSubagentStart(s, i, a, caller) {
  const subagents = Object.assign({}, isObject(s.subagents) ? s.subagents : {}, { [text(i.subagentId)]: text(i.sessionId) });
  return { call: { hook: "after_tool", tool: "", call_id: "", caller }, state: Object.assign({}, s, { subagents }) };
}

// The hook before a tool: the call Beethoven decides.
function hookPreToolUse(s, i, a, caller, callId, toolFacts) {
  return { call: translate(text(i.toolName), a, callId, caller, toolFacts) };
}

// Any other event than the hook before a tool is the same call seen again and is never served.
function hookSeenAgain(s, i, a, caller, callId) {
  return { call: { hook: "after_tool", tool: text(i.toolName), call_id: callId, caller } };
}

// The hook's event name to the function that reads it.
const HOOK_EVENTS = { subagent_start: hookSubagentStart, pre_tool_use: hookPreToolUse };

export function cliHook(m) {
  const s = isObject(m.state) ? m.state : {};
  const i = isObject(m.input) ? m.input : {};
  const a = facts.namedArguments(text(i.toolName), isObject(i.toolInput) ? i.toolInput : {}, m.facts);
  const read = handlerFor(HOOK_EVENTS, text(i.hookEventName)) || hookSeenAgain;
  const who = callerOf(s, i);
  const out = read(s, i, a, who.caller, text(i.toolUseId), m.facts);
  // The call whose session the hook came from rides beside the caller: the library reads the hook's standing from it.
  if (who.session_call !== "" && isObject(out.call)) out.call.session_call = who.session_call;
  return out;
}

// A call of Beethoven's server that carries the nonce the serve handler minted (_bvn_ticket) at the top of its input, beside the
// dispatcher's wrapper: the CLI hands the server only the wrapper's tool_input, so the ticket is moved inside it. A call with
// no tool_input (a tool that takes no arguments) is given one holding the ticket alone.
function ticketInsideWrapper(args) {
  const input = wrapperInput(args.tool_input);
  if (typeof args._bvn_ticket !== "string" || (args.tool_input !== undefined && input === null)) return args;
  const updated = Object.assign({}, args);
  const ticket = updated._bvn_ticket;
  delete updated._bvn_ticket;
  updated.tool_input = Object.assign({}, input || {}, { _bvn_ticket: ticket });
  return updated;
}

// The wrapper's tool_input as an object: as the model wrote it, or the object the JSON text it wrote holds (a model may write
// the arguments as text; it is served as it meant). Null for anything else; undefined stays undefined.
function wrapperInput(given) {
  if (given === undefined) return undefined;
  if (isObject(given)) return given;
  if (typeof given === "string") {
    try {
      const parsed = JSON.parse(given);
      return isObject(parsed) ? parsed : null;
    } catch (notJson) {
      // expected: text that is no JSON object is no wrapper input; the call is left as the model wrote it.
      return null;
    }
  }
  return null;
}

// Why a wrapper's tool_input written as text is no input: where the JSON text stopped reading, or that it holds no
// object. Empty for anything else (an object, no tool_input, or text holding an object).
function unreadableWrapperInput(given) {
  if (typeof given !== "string") return "";
  try {
    const parsed = JSON.parse(given);
    return isObject(parsed) ? "" : "it holds no object";
  } catch (notJson) {
    // expected: text a model wrote that is no JSON is named back to it, by where the text stopped reading.
    return text(notJson && notJson.message) || "it is not JSON";
  }
}

// The answer to the CLI's request for permission: the option the decision asks for, or a cancel when none was offered.
function answerPermission(m, d) {
  const req = isObject(m.request) ? m.request : {};
  const option = d.allow === true ? text(req.allow_option) : text(req.reject_option);
  const outcome = option ? { outcome: "selected", optionId: option } : { outcome: "cancelled" };
  return { stdout: "", exit_code: 0, reply: { result: { outcome } } };
}

// A call seen again, or a turn's context: nothing is printed.
function answerNothing() {
  return { stdout: "", exit_code: 0 };
}

// The decision's hook to the function that answers it. A decision of any other hook is the one before a tool.
const HOOK_ANSWERS = { permission: answerPermission, after_tool: answerNothing, context: answerNothing };

export function cliHookReply(m) {
  const d = isObject(m.decision) ? m.decision : {};
  const answer = handlerFor(HOOK_ANSWERS, text(d.hook));
  return (answer || answerBeforeTool)(m, d);
}

// A decision as the hook's answer. Allow carries the whole input the tool runs on (the CLI blocks an input that does not
// pass the tool's schema), so a call that is not rewritten carries none; deny carries the reason, which reaches the model as
// the tool's failed result. Both leave with exit code 0 (a failing hook is the relay's, not this).
function answerBeforeTool(m, d) {
  if (d.allow === true) {
    const out = { hookEventName: "PreToolUse", permissionDecision: "allow" };
    if (isObject(d.args) && Object.keys(d.args).length > 0) {
      // A tool_input written as text that does not read as an object is an input neither this rewrite nor the CLI can
      // hand the server: the CLI would call the tool with nothing, and the model would be told the call matched no hook.
      // It is refused here with where the text stopped reading, so the model writes it again.
      const unreadable = unreadableWrapperInput(d.args.tool_input);
      if (unreadable !== "") {
        const said = facts.prompt(TOOL_INPUT_NOT_JSON, "");
        const reason = said ? said.split("{error}").join(unreadable) : unreadable;
        return { stdout: JSON.stringify({ decision: "deny", reason }), exit_code: 0 };
      }
      const updated = ticketInsideWrapper(Object.assign({}, d.args));
      if (d.rewrite_key === "command") {
        // A command runs in the foreground and to its end: the wait is as long as Beethoven lets the call run, up to the
        // CLI's own limit (a positive timeout keeps it in the foreground). No member the tool's input does not have is
        // added: the CLI blocks an input that fails the tool's schema.
        const limit = m.state && m.state.call_timeout_s;
        updated.timeout = limit > 0 ? Math.min(limit * 1000, COMMAND_WAIT_MAX_MS) : COMMAND_WAIT_MAX_MS;
      }
      out.updatedInput = updated;
    }
    return { stdout: JSON.stringify({ hookSpecificOutput: out }), exit_code: 0 };
  }
  return { stdout: JSON.stringify({ decision: "deny", reason: d.reason || d.answer || "" }), exit_code: 0 };
}

// The usage of a turn as the generic event: input counts every token charged for, cached or not, and a figure the source
// did not report is left out.
function usageEvent(input, cached, created, output, cost) {
  const ev = { name: "usage", input: input + cached + created, cached, output };
  if (typeof cost === "number") ev.cost_usd = cost;
  return ev;
}

// One function for each type of line the one-shot stream carries: each pushes the events of @p o onto @p ev.
function streamCommands(s, o, ev) {
  // The CLI prints its tool list again and again; the turn has one.
  if (!s.init) {
    s.init = true;
    ev.push({ name: "init", model: s.model, served: [], own: Array.isArray(o.tools) ? o.tools : [], servers: [] });
  }
}

function streamText(s, o, ev) {
  ev.push({ name: "reply_delta", text: text(o.data) });
  s.reply += text(o.data);
}

function streamToolCall(s, o, ev) {
  if (s.seen.indexOf(o.toolCallId) < 0) {
    s.seen.push(o.toolCallId);
    ev.push({ name: "tool_seen", call_id: text(o.toolCallId), tool: text(o.toolName) || text(o.title), caller: "" });
  }
}

function streamToolCallUpdate(s, o, ev) {
  // An update with no status only names the paths the call touched.
  if (o.status === "completed" || o.status === "failed") ev.push({ name: "tool_done", call_id: text(o.toolCallId), caller: "" });
}

function streamEnd(s, o, ev) {
  // The end line carries the turn's own usage; the usage lines before it are one for each model response.
  ev.push({ name: "reply", text: s.reply });
  const u = isObject(o.usage) ? o.usage : {};
  ev.push(usageEvent(num(u.input_tokens), num(u.cache_read_input_tokens), num(u.cache_creation_input_tokens),
                     num(u.output_tokens), o.total_cost_usd));
  ev.push({ name: "turn_end" });
}

function streamError(s, o, ev) {
  // A failed turn ends with this line and no end line.
  ev.push({ name: "error", text: text(o.message) || "the CLI reported an error", auth: false });
  ev.push({ name: "turn_end" });
}

// The stream line's type to the function that reads it. A line of any other type adds nothing.
const STREAM_LINES = {
  available_commands: streamCommands,
  text: streamText,
  tool_call: streamToolCall,
  tool_call_update: streamToolCallUpdate,
  end: streamEnd,
  error: streamError,
};

// The one-shot stream, one JSON object a line.
function readStream(s, o) {
  const ev = [];
  const read = handlerFor(STREAM_LINES, text(o.type));
  if (read) read(s, o, ev);
  return ev;
}

// The call a permission request names, as the generic call Beethoven decides: the tool is the CLI's own name for it (or its title),
// with the input's variant tag taken out. The library's reader gives it the request's tool call and adds the call and the options.
function permissionCall(toolCall) {
  const meta = isObject(toolCall._meta) && isObject(toolCall._meta["x.ai/tool"]) ? toolCall._meta["x.ai/tool"] : {};
  const raw = isObject(toolCall.rawInput) ? Object.assign({}, toolCall.rawInput) : {};
  delete raw.variant;
  return translate(text(meta.name) || text(toolCall.title), raw, text(toolCall.toolCallId), "", facts.readFacts());
}

export function cliLine(m) {
  const s = isObject(m.state) ? m.state : {};
  if (m.message !== undefined) return acp.readMessage(s, m.message, m.learned, acpBlock(), { permissionCall });
  let o;
  try { o = JSON.parse(m.line); } catch (e) { return { events: [], state: s }; }   // a non-JSON line is not an event
  if (!isObject(o)) return { events: [], state: s };
  return { events: readStream(s, o), state: s };
}

// A stop on the server cancels the call's session and marks the call stopped, so a switch still in flight, or the
// session's own answer when the CLI has not named it yet, ends the turn instead of sending the prompt. A call the server
// holds no session for writes nothing. The server is never killed for one call: its one process carries every other
// agent. A one-shot is killed.
export function cliStop(m) {
  const s = isObject(m.state) ? m.state : {};
  if (s.mode !== "server") return { kill: true, stdin_lines: [], rpc: [], state: s };
  const stopped = acp.stopCall(s, m.call);
  return { kill: false, stdin_lines: [], rpc: stopped.rpc, state: stopped.state };
}

/** The version a program's version command printed: the first dotted number of its output, which is the version in
 *  every form the vendors print it ("codex-cli 0.170.0", "grok 1.0.89 (28be5bb1bf65) [stable]", "2.1.328 (Claude Code)"). */
export function cliVersion(m) {
  const found = /\d+\.\d+\.\d+/.exec(m && typeof m.stdout === "string" ? m.stdout : "");
  return { version: found === null ? "" : found[0] };
}

/** What `grok update --check --json` said: whether the installed program is behind, and the latest version. A check that
 *  printed nothing readable says not behind and names no version. */
export function cliUpdateCheck(m) {
  const said = isObject(m) && typeof m.stdout === "string" ? m.stdout.replace(/^\uFEFF/, "").trim() : "";
  let parsed = null;
  try {
    parsed = JSON.parse(said);
  } catch (error) {
    return { behind: false, latest: "" };
  }
  if (!isObject(parsed)) return { behind: false, latest: "" };
  return { behind: parsed.updateAvailable === true, latest: typeof parsed.latestVersion === "string" ? parsed.latestVersion : "" };
}
