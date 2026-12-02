// opencode_cli: translates between Beethoven's generic CLI contract and the OpenCode CLI's Agent Client Protocol
// server, its config file and the gate module it loads. Pure: it opens nothing, runs nothing and reads nothing; C++
// does all of that and checks every value this returns. It holds nothing between calls: what a session needs comes
// back in, as state, on every call.
//
// The gate module (ship/gate.mjs) and the install step's probe (ship/install_probe.mjs) are files of this plugin's ship/ folder,
// written as the modules they are. A plan names them by `from` and C++ copies them where the plan says; what one start
// gives the gate is written beside it as .bvn/gate.json.
//
// What the recorded runs showed:
//   - a free model is refused when any tool is denied, so every tool is held with ask and never deny;
//   - a gate module named in the config's plugin list runs before every tool (it can start a child process and
//     wait for it), changes the tool's arguments in place or throws a text the model reads as the tool's failure;
//   - the gate runs before the permission request of the same call, and both carry one call id;
//   - a permission request names no tool and, for a read, no path;
//   - with ask, a subagent's permission never reaches the client, so the subagent agents are given allow (the gate
//     still decides every call); a subagent's calls come to the gate under the subagent's own session id;
//   - the client's file system and terminal are ignored, the CLI runs its tools itself.

import * as acp from "plugin:cli_host/lib/acp.js";
import { sessionServerAndTools } from "plugin:cli_host/lib/relay.js";
import { namedArguments, readFacts } from "plugin:cli_host/lib/facts.js";
import { callOf } from "plugin:cli_host/lib/tools.js";

// How this CLI speaks the Agent Client Protocol: the acp block of its cli.json, read by the library's reader and writer.
const acpBlock = () => readFacts().acp;

// The longest a shell command may run by the CLI's own clock, in milliseconds.
const COMMAND_TIMEOUT_MAX_MS = 600000;

// The clock a lookup's native run is given in milliseconds; its output is never shown, so it only has to end.
const LOOKUP_TIMEOUT_MS = 10000;

// The CLI's own subagent agents; a permission of theirs is never sent to the client.
const SUBAGENTS = ["general", "explore"];

const text = (v) => (typeof v === "string" ? v : "");

// The handler a table holds under @p name, or undefined: only the table's own entries count, so a name like
// "constructor" finds nothing.
const handlerFor = (table, name) => (Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined);

const forward = (path) => text(path).replace(/\\/g, "/").replace(/\/+$/, "");

// The file a coordinator's session folder holds, so the gate asks for that session's turn context on its model requests. On
// the server mode the gate asks only for a session whose folder holds it (or whose parent's does); on the leading mode
// the process is the coordinator's one conversation and every model request asks.
const CONTEXT_MARK = ".bvn/context_hook";

// What one start gives the gate from its ship/ folder, read by it at its load from gate.json beside it: the hook's words as a list
// (the gate starts the hook without a shell), the mode, and the mark's path relative to a session's folder.
function gateSettings(hook, mode) {
  return JSON.stringify({ hook, mode, mark: CONTEXT_MARK }, null, 2) + "\n";
}

// A path as a file URL with forward slashes.
const fileUrl = (path) => (path.startsWith("/") ? "file://" : "file:///") + path;

// The config the CLI reads from OPENCODE_CONFIG: the call's model for the main and the small requests, every tool
// held with ask, the subagent agents on allow and the gate as a forward-slash file URL.
function configText(req) {
  const dir = forward(req.dir);
  const gate = fileUrl(dir + "/.bvn/gate.mjs");
  const agent = {};
  for (const name of SUBAGENTS) agent[name] = { permission: { "*": "allow" } };
  // snapshot: false -- OpenCode otherwise tracks a git snapshot of its project's worktree at each step. Beethoven keeps
  // its own history of every edit, and on a large worktree each snapshot costs seconds of every session.
  const config = { autoupdate: false, share: "disabled", snapshot: false, permission: { "*": "ask" }, agent, plugin: [gate] };
  if (req.model) {
    config.model = req.model;
    config.small_model = req.model;
  }
  return JSON.stringify(config, null, 2) + "\n";
}

// The turn's prompt: the role's system prompt, then the transcript.
function promptText(req) {
  const opening = text(req.opening) || text(req.transcript);
  return req.system_prompt ? req.system_prompt + "\n\n" + opening : opening;
}

const copyState = acp.copyState;

// The mode the gate runs on for each mode a process can start on: a conversation is a session of the server mode's process.
const GATE_MODES = { server: "server", conversation: "server", mcp: "mcp" };

export function cliStart(m) {
  const req = m.request;
  // A compose led by the CLI runs on the server mode with Beethoven's own server attached; a conversation's first
  // start is the same process.
  const gateMode = handlerFor(GATE_MODES, text(m.mode));
  if (gateMode === undefined) throw new Error("opencode_cli: no mode named " + m.mode);
  const dir = forward(req.dir);
  // The kept folder is used only once Beethoven says the install step filled it; until then the start is as it was
  // with no folder kept, and the CLI installs its plugin package into the session's own config folder.
  const kept = req.kept_ready === true ? forward(req.kept_dir) : "";
  return {
    args: ["acp", "--cwd", dir],
    env_set: {
      OPENCODE_CONFIG: dir + "/.bvn/opencode.json",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
      OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
      // The user's own plugins and instructions stay out of the run: the global config (its plugin folders and instruction
      // file), the state, and the CLI's home (whose .opencode folder is always read as a config folder) are each a folder
      // of the session. The data folder is the user's own (the CLI's default, or their XDG_DATA_HOME) because the logins
      // live there and a user is not asked to log in again to use the CLI through Beethoven; the sessions Beethoven runs
      // go into a database of the session folder, never the user's. The cache is left alone: an empty one makes a model
      // newer than the CLI's bundled list fail on the first call.
      // The global config folder is the one Beethoven keeps for the plugin once the install step has filled it: the CLI
      // installs its plugin package into that folder whenever a plugin is loaded (from the network, and with none it
      // never answers), and the install step filled it once, so every start reuses that install. It holds only
      // Beethoven's own files.
      XDG_CONFIG_HOME: kept ? kept + "/xdg/config" : dir + "/.bvn/xdg/config",
      XDG_STATE_HOME: dir + "/.bvn/xdg/state",
      OPENCODE_TEST_HOME: dir + "/.bvn/home",
      OPENCODE_DB: dir + "/.bvn/opencode.db",
    },
    env_unset: [],
    files: [
      { path: ".bvn/opencode.json", text: configText(req) },
      // The gate from the ship/ folder as it stands, and its settings for this start beside it.
      { path: ".bvn/gate.mjs", from: "gate.mjs" },
      { path: ".bvn/gate.json", text: gateSettings((req.relay && req.relay.hook) || [], gateMode) },
    ],
    stdin_lines: [],
    rpc: [acp.initializeRequest()],
    // The server's name rides the state, so a call of its tools is known by the name before any session names its own.
    state: { call_timeout_s: req.call_timeout_s > 0 ? req.call_timeout_s : 0, sessions: {}, pending: {},
             server: text(req.server_name) },
  };
}

// What a session of one call is given of Beethoven's own server: its name, the words that start it and the tools it
// serves, from that call's own request. A coordinator's request names the server (`coordinator` is then true). A plain call whose caller
// serves tools (`served_tools`) is given the server the process was started with (@p processServer) for those tools, as
// no tool of the CLI's own stands in for some of them; a plain call that serves none gets no server, whoever started the
// process.
function serverOf(req, processServer) {
  const named = text(req.server_name);
  const tools = sessionServerAndTools(req).tools;
  const server = named || (tools.length > 0 ? text(processServer) : "");
  const mcp = server && req.relay && Array.isArray(req.relay.mcp) ? req.relay.mcp : [];
  return { server: mcp.length > 0 ? server : "", mcp, tools, coordinator: named !== "" && mcp.length > 0 };
}

// A fresh session for one call. The prompt, the session's model and its server wait in the state until the CLI has
// named the session.
export function cliOpen(m) {
  const req = m.request;
  const state = copyState(m.state);
  if (req.call_timeout_s > 0) state.call_timeout_s = req.call_timeout_s;
  const own = serverOf(req, state.server);
  state.pending[m.call] = { text: promptText(req), model: text(req.model), server: own.server, coordinator: own.coordinator, tools: own.tools };
  // Only a coordinator's request names Beethoven's server (the same test that gives the session its MCP server), so only a
  // coordinator's session folder is marked: the gate asks for that session's turn context on its model requests.
  const mark = { path: CONTEXT_MARK, text: "This session asks Beethoven for its turn's context.\n" };
  const files = own.coordinator ? [mark] : [];
  return { args: [], env_set: {}, env_unset: [], files, stdin_lines: [],
           // A coordinator's session stays in its own folder: the gate finds the mark that asks for its turn context there.
           rpc: [acp.sessionRequest(acpBlock(), forward(own.coordinator ? req.dir : workingFolder(req)), m.call,
                                    { mcpServers: acp.mcpServers(own.mcp, own.server) })], state };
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

// The install step, at the user's Install press: the CLI run once with the folder Beethoven keeps as its global config
// folder and one plugin in its config, so it installs its plugin package into that folder (the network is used here,
// once) and every later start finds it there. The plugin is a module that does nothing, and the command lists the
// models and ends: no session is opened and no model is asked.
export function cliInstall(m) {
  const req = m.request;
  const kept = forward(req.kept_dir);
  if (!kept) throw new Error("opencode_cli: the install step has no folder to fill");
  const config = { autoupdate: false, share: "disabled", plugin: [fileUrl(kept + "/install/probe.mjs")] };
  return {
    args: ["models"],
    env_set: {
      OPENCODE_CONFIG: kept + "/install/opencode.json",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
      OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
      XDG_CONFIG_HOME: kept + "/xdg/config",
      XDG_DATA_HOME: kept + "/install/data",
      XDG_STATE_HOME: kept + "/install/state",
      // The model list the command fetches is cached here too, so the run writes nothing outside the kept folder.
      XDG_CACHE_HOME: kept + "/install/cache",
      OPENCODE_TEST_HOME: kept + "/install/home",
    },
    env_unset: [],
    files: [
      { path: "install/opencode.json", text: JSON.stringify(config, null, 2) + "\n" },
      { path: "install/probe.mjs", from: "install_probe.mjs" },
    ],
    stdin_lines: [],
    rpc: [],
  };
}

// A later message of a call whose session exists: the library's writer sends it as the session's prompt, after moving the session to
// the message's model when it names another.
export function cliSend(m) {
  const sent = acp.sendMessage(m.state, m.call, text(m.text), text(m.model), acpBlock());
  return { stdin_lines: [], rpc: sent.rpc, state: sent.state };
}

// What the gate counted for a session: the sum of every model step finished, as {input, cached, output, count}. It rides what
// the hooks learned; a session with none counted is zeros. (The prompt's answer reads the same sum in the library's reader.)
function stepTotal(learned, sid) {
  const all = learned && typeof learned === "object" && learned.usage_steps && typeof learned.usage_steps === "object" ? learned.usage_steps : {};
  const one = all[sid] && typeof all[sid] === "object" ? all[sid] : {};
  const n = (v) => (typeof v === "number" ? v : 0);
  return { input: n(one.input), cached: n(one.cached), output: n(one.output), count: n(one.count) };
}

// One message the CLI wrote, read by the library's reader of the Agent Client Protocol with this plugin's acp block. A request for
// permission names no tool: it is answered from the decision drawn for its call id.
export function cliLine(m) {
  return acp.readMessage(m.state, m.message, m.learned, acpBlock(), {});
}

// Who a gate input is: its `caller` (the name the library keys the hook by) and, for a session of a coordinator, `coordinator_call`
// (the call the coordinator was opened for). A session a call opened is that call's; a subagent's session (the gate names its
// starter as parentID) is the call opened on the starter, so a plain call's subagents are served under that call. A
// coordinator's own session is its call, carried as `coordinator_call`. A subagent whose starter no call opened is named
// by its own session; a coordinator's session no call opened names none.
function whoIs(state, i) {
  const sessions = state && state.sessions && typeof state.sessions === "object" ? state.sessions : {};
  const known = (sid) => (sessions[sid] && typeof sessions[sid] === "object" ? sessions[sid] : null);
  const opened = (sid) => (known(sid) ? text(known(sid).call) : "");
  const coordinatorSessionOf = (sid) => (known(sid) && known(sid).coordinator === true ? opened(sid) : "");
  if (i.parentID) {
    return { caller: opened(text(i.parentID)) || text(i.sessionID), coordinator_call: "" };
  }
  return { caller: opened(text(i.sessionID)), coordinator_call: coordinatorSessionOf(text(i.sessionID)) };
}

// The generic call's members that say whose a coordinator's hook is: none for a call that is no coordinator's.
const coordinatorMember = (who) => (who.coordinator_call ? { coordinator_call: who.coordinator_call } : {});

// A gate input as the generic call Beethoven decides: its own tool and arguments for the tools it serves, and the
// argument of the tool a rewrite replaces, named by the call it belongs to.
// The name of Beethoven's server as the session a gate input belongs to was given it (a subagent's, its parent's); the
// start's name when no session of the input is known.
function serverFor(state, i) {
  const sessions = state && state.sessions && typeof state.sessions === "object" ? state.sessions : {};
  const top = text(i.parentID) || text(i.sessionID);
  const own = sessions[top] && typeof sessions[top] === "object" ? sessions[top] : null;
  return own && typeof own.server === "string" ? own.server : text(state && state.server);
}

// The hook on a model request asks for the turn's context. Nothing in its input tells the session-title request
// from the main one, so the context reaches both.
function hookContext(i, server, who) {
  return { call: { hook: "context", caller: who.coordinator_call || who.caller } };
}

// The hook on a session's status (the gate hands over only a retry): the session's call, the status, the reason of its
// action, the CLI's words, the attempt and the time of the next one. Whether it is a limit is the facts' to say.
function hookStatus(i, server, who) {
  const call = { hook: "status", caller: who.coordinator_call || who.caller, status: text(i.status),
                 reason: text(i.reason), message: text(i.message), attempt: typeof i.attempt === "number" ? i.attempt : 0,
                 next: typeof i.next === "number" ? i.next : 0 };
  return { call };
}

// The hook on a finished model step (the gate hands over each assistant message once, with its tokens): the step is added to
// the session's total, which the hook returns as learned state and the answer to the turn's prompt reads. Never served as a
// call. The input is what was charged plus what the cache served, the thinking tokens count as output.
function hookUsage(i, server, who, env) {
  const state = env && env.state && typeof env.state === "object" ? env.state : {};
  const was = stepTotal(state, text(i.sessionID));
  const t = i.tokens && typeof i.tokens === "object" ? i.tokens : {};
  const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const cached = n(t.cache && t.cache.read);
  const total = { input: was.input + n(t.input) + cached, cached: was.cached + cached,
                  output: was.output + n(t.output) + n(t.reasoning), count: was.count + 1 };
  const all = Object.assign({}, state.usage_steps, { [text(i.sessionID)]: total });
  return { call: { hook: "usage", caller: who.coordinator_call || who.caller }, state: Object.assign({}, state, { usage_steps: all }) };
}

// The hook after a tool: the same call seen again.
function hookAfter(i, server, who) {
  return { call: { hook: "after_tool", tool: text(i.tool), call_id: text(i.callID), caller: who.coordinator_call || who.caller } };
}

// The hook before a tool: the call Beethoven decides. A tool the facts' table names is filled from its entry there by the
// library (its served tool and arguments, the argument a rewrite replaces, a refusal, the agent a subagent is started as);
// no function here repeats an entry.
function hookBefore(i, server, who, env) {
  const given = i.args && typeof i.args === "object" ? i.args : {};
  const a = namedArguments(text(i.tool), given, env && env.facts);
  const call = { hook: "tool", tool: text(i.tool), mcp_server: "", served: "", served_tool: "", served_args: {},
                 rewrite_key: "", args: a, spawn: "", call_id: text(i.callID), caller: who.caller, ...coordinatorMember(who) };
  const filled = callOf(call.tool, a, env && env.facts);
  if (filled !== null) Object.assign(call, filled);
  // A tool of Beethoven's own server is named <server>_<tool>: the part after the server is the server's name for the tool.
  // It is read so whether or not the table lists the name; only a tool the table serves or follows is never the server's.
  if (call.served_tool === "" && call.spawn === "" && server && call.tool.startsWith(server + "_")) {
    call.mcp_server = server;
    call.served = call.tool.slice(server.length + 1);
  }
  return { call };
}

// The hook's event to the function that reads it. The hook before a tool names no event.
const HOOK_EVENTS = { system: hookContext, after: hookAfter, status: hookStatus, usage: hookUsage };

export function cliHook(m) {
  const i = m.input || {};
  const read = handlerFor(HOOK_EVENTS, text(i.event)) || hookBefore;
  return read(i, serverFor(m.state, i), whoIs(m.state, i), { facts: m.facts, shell: text(m.shell), state: m.state });
}

// A decision as the answer: the gate reads {args}, {deny}, {append} or {add}; the CLI's permission request is
// answered with the option the decision asks for, or cancelled when the request offered none.
// The gate's answer: the object printed, and the exit code 0.
const printed = (o) => ({ stdout: JSON.stringify(o), exit_code: 0 });

function answerPermission(m, d) {
  const r = m.request || {};
  const option = d.allow === true ? r.allow_option : r.reject_option;
  const outcome = option ? { outcome: "selected", optionId: option } : { outcome: "cancelled" };
  return { stdout: "", exit_code: 0, reply: { result: { outcome } } };
}

// The after-tool answer appends what the call brought.
const answerAfterTool = (m, d) => printed(d.context_text ? { append: d.context_text } : {});

const answerContext = (m, d) => printed(d.context_text ? { add: d.context_text } : {});

// A status event or a step's usage refuses nothing and adds nothing: the gate reads no answer from it.
const answerStatus = () => printed({});

// The decision's hook to the function that answers it. A decision of any other hook is the one before a tool.
const HOOK_ANSWERS = { permission: answerPermission, after_tool: answerAfterTool, context: answerContext, status: answerStatus,
                       usage: answerStatus };

export function cliHookReply(m) {
  const d = m.decision || {};
  return (handlerFor(HOOK_ANSWERS, text(d.hook)) || answerBeforeTool)(m, d);
}

function answerBeforeTool(m, d) {
  if (d.allow === true) {
    if (!d.args || typeof d.args !== "object" || Object.keys(d.args).length === 0) return printed({});
    const args = Object.assign({}, d.args);
    // A served command runs in the foreground and to its end: the tool's own clock is as long as Beethoven lets the
    // call run, and never past the longest the tool takes.
    const limit = m.state && m.state.call_timeout_s;
    if (d.rewrite_key === "command" && limit > 0) args.timeout = Math.min(limit * 1000, COMMAND_TIMEOUT_MAX_MS);
    return printed({ args });
  }
  // A lookup Beethoven answered: the answer is the call's output. The gate lets the CLI's own tool run the model's command
  // on a short clock, since nothing the tool prints reaches the model (the gate replaces the output with this answer) and
  // the lookups the facts list are read-only; the model sees a completed call with its own command.
  if (d.as_output === true) return printed({ output: text(d.answer), args: { timeout: LOOKUP_TIMEOUT_MS }, merge: true });
  return printed({ deny: d.reason || d.answer || "" });
}

// A stop asks the call's session to end its turn and marks the session stopped, so a switch of its model still in
// flight ends the turn instead of sending the prompt. A call whose session the CLI has not named yet writes nothing: it
// is marked stopped, and the session's answer ends its turn. A stop never asks for a kill: the one process carries
// every other agent on the CLI.
export function cliStop(m) {
  const stopped = acp.stopCall(m.state, m.call);
  return { kill: false, stdin_lines: [], rpc: stopped.rpc, state: stopped.state };
}

// The models the CLI's own listing (`opencode models --verbose`) offers: its output is, per model, one line with the
// model's id (provider/id) at the start of the line, then that model's JSON object, indented below it. The listing is cut
// into one block of lines for each such id line and each block is read as JSON; a block that is not JSON is skipped.
function listingBlocks(stdout) {
  const blocks = [];
  let current = null;
  for (const line of text(stdout).split(/\r?\n/)) {
    // An id line begins at the first column with something other than a brace, a quote or a space; the object's own
    // braces are at the first column too, and every other line of it is indented.
    if (/^[^\s{}"[\]]\S*$/.test(line)) {
      current = [];
      blocks.push(current);
    } else if (current !== null) {
      current.push(line);
    }
  }
  return blocks.map((lines) => lines.join("\n"));
}

// Whether the listed model @p model is one the routes are made of: the CLI's own free tier (its providerID is opencode,
// the others are other providers' models the CLI lists too), active, costing nothing for input and output, and able to
// call tools (an agent that cannot call a tool has nothing to do here).
function freeToolModel(model) {
  if (!model || typeof model !== "object" || text(model.id) === "") return false;
  const cost = model.cost && typeof model.cost === "object" ? model.cost : {};
  const capabilities = model.capabilities && typeof model.capabilities === "object" ? model.capabilities : {};
  return model.providerID === "opencode" && model.status === "active" && cost.input === 0 && cost.output === 0 &&
         capabilities.toolcall === true;
}

// cliModels({stdout, exit_code}): the free models with tools the CLI lists, {models: [{id, name, context?}]}: the id
// is provider/id as a session names the model, the name the shared name (the id without its provider and without a
// trailing -free), the context the model's limit.context when it is a whole number above zero. A command that failed,
// or printed no model that qualifies, answers an empty list.
export function cliModels(m) {
  if (!m || m.exit_code !== 0) return { models: [] };
  const models = [];
  for (const block of listingBlocks(m.stdout)) {
    let model = null;
    try {
      model = JSON.parse(block);
    } catch (failure) {
      // The block is not a model's object (a line of the CLI's own notice, say): there is nothing to read in it.
      model = null;
    }
    if (!freeToolModel(model)) continue;
    const entry = { id: model.providerID + "/" + model.id, name: model.id.replace(/-free$/, "") };
    const context = model.limit && typeof model.limit === "object" ? model.limit.context : undefined;
    if (Number.isInteger(context) && context > 0) entry.context = context;
    if (!models.some((one) => one.id === entry.id)) models.push(entry);
  }
  return { models };
}

/** The version a program's version command printed: the first dotted number of its output, which is the version in
 *  every form the vendors print it ("codex-cli 0.170.0", "grok 1.0.89 (28be5bb1bf65) [stable]", "2.1.328 (Claude Code)"). */
export function cliVersion(m) {
  const found = /\d+\.\d+\.\d+/.exec(m && typeof m.stdout === "string" ? m.stdout : "");
  return { version: found === null ? "" : found[0] };
}

// The vendor's own install command. Windows: the installer script of the native build (opencode.ai/install.ps1, which puts the
// program in %USERPROFILE%\.opencode\bin, the folder the plugin's search_dirs names), run by the system PowerShell with the
// profile skipped and the execution policy bypassed, as Claude Code's installer is run. No command for any other platform is on
// record, so none is given there: the account then offers no install. Never the npm build.
export function installArgv(m) {
  if (m && m.platform === "windows") {
    return { argv: ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
                    "-Command", "irm https://opencode.ai/install.ps1 | iex"] };
  }
  return { argv: [] };
}
