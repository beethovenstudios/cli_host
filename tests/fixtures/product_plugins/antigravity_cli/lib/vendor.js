// antigravity_cli: the vendor module of the cli_host library. It translates between the library's generic CLI contract
// and the Antigravity CLI's command line, stream-json lines and tool hooks. Pure: it opens nothing, runs nothing and
// reads nothing; the library does all of that and checks every value this returns. It holds nothing between calls:
// what a session needs comes back in, as state, on every call.
//
// Every spelling below was recorded from the real program (1.4.5, and 1.3.4 for the one-word reply):
//   - the stream is one JSON object a line with an "event" of init, step_update or result;
//   - a tool step shows twice in step_update (state ACTIVE, then DONE or ERROR) under one step_index, and the
//     hook's stepIdx for the call equals that step_index;
//   - the hook input names no event, so the hook command of each event passes a word for its moment (pre_tool,
//     pre_model) and the library hands it to cliHook as hook_moment; a hook before a model call carries
//     invocationNum, a hook before a tool carries a tool call, and an input that disagrees with its word is refused;
//   - the answer to a hook before a tool is {decision, overwrite} or {decision: "deny", reason}; overwrite holds
//     only the arguments to change;
//   - a "result" carries status SUCCESS or ERROR, the whole reply in response and the failure in error.
// The query of search_web and the subagent field of a stream line are read as named by the CLI's documents; no
// recorded run has shown them yet.
//
// Two modes. The text mode runs one process per call, the prompt one stream-json line on stdin. The server mode (and
// the conversation mode, the same mode for a kept conversation) runs one process for every agent: each agent is a
// conversation of the language server the process runs on 127.0.0.1, and the plugin builds every request to it and
// reads every answer; the library only carries them, with the token it made for the start (1.4.7, recorded in L1-L6):
//   - the process's log names the HTTP port ("Language server listening on random port at N for HTTP") and the
//     server's version; every method is a JSON POST to /exa.language_server_pb.LanguageServerService/<Method>;
//   - a JSON array posted to a method answers 400 naming <Method>Request when the method is there, 404 when not;
//   - GetCascadeModelConfigData lists each model id with its enum (modelOrAlias.model), the only spelling of a model
//     a conversation takes; an unknown name is dropped with no error;
//   - StartCascade {source, trajectoryType, workspaceUris, customAgentSpec: {agentConfig}} answers {cascadeId}; the
//     conversation's hooks are those of its workspace folder, and fire under its conversationId;
//   - GetCascadeTrajectory {cascadeId} shows the conversation as it was started, then its steps; SendUserCascadeMessage
//     {cascadeId, items: [{text}]} begins a turn and answers {} at once; CancelCascadeInvocation {cascadeId} stops one;
//   - GetAllCascadeTrajectories answers {trajectorySummaries: {<cascadeId>: {status, stepCount, lastModifiedTime}}}, or
//     {} while it lists none;
//   - the process prints one line on stdout, {event: "init", conversation_id, init}, once its print mode has logged in and
//     opened the CLI's own conversation, which it names. The log names the port 1.2-2.4 s before that conversation is
//     created (L1-L6), so a list asked as soon as the port is known can hold none of it: the conversation is the init
//     line's, never one picked from a list, which could hold another's.
// The process's state is one for all its conversations: {loopback: true, ready, own, models, host, calls: {<call>: ...}},
// where own is the conversation the init line named ("" until it comes).

import { namedArguments } from "plugin:cli_host/lib/facts.js";
import { callOf } from "plugin:cli_host/lib/tools.js";
import { definitionText } from "plugin:cli_host/lib/definition.js";
import { hookCommandFile } from "plugin:cli_host/lib/hook_file.js";

// The one agent definition of a session, picked with --agent.
const AGENT = "beethoven";

// The tools the definition lists. A definition with no tools line cuts the tools the model is given, and a name the
// CLI's registry lacks stops the run before the model is called, so every name here was accepted by a recorded run.
// The follow-ups of a background command (command_status, send_command_input) are not accepted, and
// multi_replace_file_content was reported as not declared.
const TOOLS = ["view_file", "write_to_file", "replace_file_content", "run_command", "grep_search", "find_by_name",
               "list_dir", "read_url_content", "search_web"];

const envelope = (text) => JSON.stringify({ event: "user", message: { role: "user", content: text } });

const text = (v) => (typeof v === "string" ? v : "");

// The command file sits at the top of the folder the library gives a start or a session, so the hooks name it by that
// folder; the hooks file and the definition sit under .agents, which the CLI loads them from.
const HOOK_FILE = "bvn_hook.cmd";

// The command file path as the CLI's shell reads it: backslashes, and quoted only when it holds a character the
// shell would split on.
function commandPath(dir) {
  const path = dir.replace(/\//g, "\\") + "\\" + HOOK_FILE;
  return /[ &()^%!,;=]/.test(path) ? '"' + path + '"' : path;
}

// The two moments a hook is served at, each the word its hook command passes to the command file.
const BEFORE_TOOL = "pre_tool";
const BEFORE_MODEL = "pre_model";

// The hooks of a session: one before every tool and one before every model call, both running the command file with
// the word of their moment. Nothing the hook after a tool reports is used, so none is registered.
function hooksText(dir, relay) {
  const hook = (moment) => {
    const h = { type: "command", command: commandPath(dir) + " " + moment };
    if (relay && relay.hook_timeout_s > 0) h.timeout = relay.hook_timeout_s;
    return h;
  };
  return JSON.stringify({ beethoven: { PreToolUse: [{ matcher: "*", hooks: [hook(BEFORE_TOOL)] }],
                                       PreInvocation: [hook(BEFORE_MODEL)] } });
}

// The agent definition, written by cli_host/lib/definition.js: the system prompt is its body, right under the front matter, and
// its tools are listed an item a line.
function agentDefinition(systemPrompt) {
  return definitionText({ name: AGENT, description: "A call served by Beethoven.", tools: TOOLS }, text(systemPrompt));
}

// A start by its mode; a mode with no entry is a mistake of the caller, never a fallback.
const STARTS = { text: textStart, server: serverStart, conversation: serverStart };

export function cliStart(m) {
  const start = Object.prototype.hasOwnProperty.call(STARTS, m.mode) ? STARTS[m.mode] : null;
  if (start === null) throw new Error("antigravity_cli: no mode named " + m.mode);
  return start(m.mode, m.request);
}

// The text mode's start: one process for one call, the prompt one stream-json line on stdin.
function textStart(mode, req) {
  const args = ["--output-format", "stream-json", "--input-format", "stream-json", "--agent", AGENT];
  if (req.model) args.push("--model", req.model);
  // The prompt is the value of -p, which cannot be left out: it is empty, and the prompt rides stdin.
  args.push("--print-timeout", "0s", "-p", "");
  const relay = req.relay || {};
  const files = [
    { path: ".agents/agents/" + AGENT + ".md", text: agentDefinition(req.system_prompt) },
    // The CLI loads the hooks file from the folder it is started in; the command file it names sits at the top of the
    // process's folder, named by that folder.
    { path: ".agents/hooks.json", text: hooksText(req.dir, relay) },
    // The command file hands its first argument, the moment's word, on to the relay.
    { path: HOOK_FILE, text: hookCommandFile(relay, true) },
  ];
  return { args, env_set: {}, env_unset: [], files, stdin_lines: [envelope(req.transcript)], rpc: [],
           close_stdin: true,
           // call_timeout_s is Beethoven's limit for the call: a served command is told to wait that long.
           state: { mode, seen: [], call_timeout_s: req.call_timeout_s > 0 ? req.call_timeout_s : 0, usage: {} } };
}

// A hook input this mode does not serve: the answer holds no call, which the host reads as a refusal and the hook fails
// closed. It is never a throw, which would take the plugin out of the session.
const notServed = (why) => ({ call: null, why });

// The hook before a model call decides no tool: it asks for the turn's context.
function contextHook(i, moment, caller) {
  if (i.invocationNum === undefined || i.toolCall !== undefined || i.error !== undefined) {
    return notServed("a hook at " + moment + " that is not the hook before a model call");
  }
  return { call: { hook: "context", caller } };
}

// The hook before a tool, as the generic call the library decides.
function toolHook(i, moment, caller, vendorFacts) {
  if (i.invocationNum !== undefined || i.error !== undefined || i.toolCall === undefined) {
    return notServed("a hook at " + moment + " that is not the hook before a tool");
  }
  const tc = i.toolCall || {};
  const a = namedArguments(text(tc.name), tc.args || {}, vendorFacts);
  const call = { hook: "tool", tool: text(tc.name), mcp_server: "", served: "", served_tool: "", served_args: {},
                 rewrite_key: "", args: a, spawn: "", call_id: String(i.stepIdx === undefined ? "" : i.stepIdx),
                 caller };
  // The tool's entry in the facts says how its call is filled: the tool Beethoven serves it as, each served argument and the
  // argument a rewrite replaces. The shared library fills it from the entry (lib/tools.js), with the functions below for what
  // an entry's members cannot say. A tool with no entry is left as the call above holds it: no tool, so the library denies it.
  const filled = callOf(call.tool, a, vendorFacts);
  if (filled !== null) Object.assign(call, filled);
  return { call };
}

// The functions the tool table names for what its members cannot say. Each is handed the tool's own arguments and answers
// the members of the call it fills; a refusal is the tell the call is refused with.

// A replacement of every occurrence inside a line range: the served replacement has no line range, so every occurrence
// would be replaced on the whole file while the stage changes only the range. That call is refused.
export function rangeRefusal(a) {
  const ranged = typeof a.StartLine === "number" || typeof a.EndLine === "number";
  return a.AllowMultiple === true && ranged ? { refusal: "serve.denied" } : {};
}

// The glob of a search: Includes is a list of globs, or one glob as text. The served search takes one, so a call with
// several is refused.
export function includeGlob(a) {
  const inc = Array.isArray(a.Includes) ? a.Includes : (typeof a.Includes === "string" && a.Includes ? [a.Includes] : []);
  const filled = { served_args: { glob: inc.length === 1 ? text(inc[0]) : "" } };
  if (inc.length > 1) filled.refusal = "serve.denied";
  return filled;
}

// No recorded run shows the web search's input: its query is read under either spelling (the entry says so), and a call
// with no query under both is refused.
export function queryRefusal(a) {
  return text(a.Query) || text(a.query) ? {} : { refusal: "serve.denied" };
}

// The CLI's one tool for MCP calls names the server and the tool in its arguments.
export function serverTool(a) {
  return { mcp_server: text(a.ServerName), served: text(a.ToolName) };
}

// The tools of an MCP server's resources name the server just as the other MCP tool does.
export function serverName(a) {
  return { mcp_server: text(a.ServerName) };
}

// The two moments a hook is served at, each read by its own function.
const HOOK_MOMENTS = { [BEFORE_MODEL]: contextHook, [BEFORE_TOOL]: toolHook };

// A hook input as the generic call Beethoven decides: its own tool and arguments for the tools it serves, and the
// argument of the tool a rewrite replaces. The step of the call is its id, the same number the stream gives it.
export function cliHook(m) {
  const i = m.input || {};
  // The moment is the word the hook command passed, never a guess from the input's members; an input that disagrees
  // with its word, or a word no served moment has, is refused and the hook fails closed.
  const moment = i.hook_moment;
  // On the server mode every conversation of the one process fires its hooks under its own conversationId, which the
  // conversation's start bound to the session that owns it; the text mode's one conversation is bound to nothing, so it
  // names no caller.
  const caller = m.state && m.state.loopback === true ? text(i.conversationId) : "";
  const read = Object.prototype.hasOwnProperty.call(HOOK_MOMENTS, moment) ? HOOK_MOMENTS[moment] : null;
  if (read === null) return notServed("a hook at the moment '" + moment + "' is not served");
  return read(i, moment, caller, m.facts);
}

// A decision as the hook's answer. Allow carries only the arguments to change; deny carries the reason, which reaches
// the model as the tool's result. Both leave with exit code 0 (a failing hook is the relay's, not this).
export function cliHookReply(m) {
  const d = m.decision || {};
  // The hook before a model call injects the turn's context as one ephemeral step, which the CLI drops after the turn.
  // The host hands the same context to every model call of a turn, so a turn with several calls injects it on each;
  // with no context held the empty answer changes nothing.
  if (d.hook === "context" && d.context_text) {
    return { stdout: JSON.stringify({ injectSteps: [{ ephemeralMessage: d.context_text }] }), exit_code: 0 };
  }
  if (d.hook === "context") {
    return { stdout: "{}", exit_code: 0 };
  }
  if (d.allow === true) {
    const out = { decision: "allow" };
    const key = d.rewrite_key;
    const overwrite = {};
    if (key && d.args && d.args[key] !== undefined) overwrite[key] = d.args[key];
    // A command runs in the foreground and to its end: the wait before the CLI would send it to the background is
    // as long as Beethoven lets the call run.
    const limit = m.state && m.state.call_timeout_s;
    if (key === "CommandLine") {
      overwrite.IsDaemon = false;
      if (limit > 0) overwrite.WaitMsBeforeAsync = limit * 1000;
    }
    if (Object.keys(overwrite).length > 0) out.overwrite = overwrite;
    return { stdout: JSON.stringify(out), exit_code: 0 };
  }
  return { stdout: JSON.stringify({ decision: "deny", reason: d.reason || d.answer || "" }), exit_code: 0 };
}

export function cliSend(m) {
  if (m.state && m.state.loopback === true) return serverSend(m.state, m.call, m.text);
  return { stdin_lines: [envelope(m.text)], rpc: [], state: m.state };
}

// A stream line as an object, or null when it is none: a non-JSON line is not an event.
function lineObject(line) {
  let o;
  try { o = JSON.parse(line); } catch (e) { return null; }
  return o !== null && typeof o === "object" && !Array.isArray(o) ? o : null;
}

export function cliLine(m) {
  const s = m.state || {};
  if (s.loopback === true) {
    // An answer from the process's port, the close of a session, or a line of the process's own stdout, which carries
    // nothing of a conversation of Beethoven's: only its init line, which names the CLI's own conversation.
    const answered = m.message && typeof m.message === "object" ? m.message.loopback : undefined;
    if (answered && typeof answered === "object") return serverAnswer(s, answered);
    const closed = m.message && typeof m.message === "object" ? m.message.close : undefined;
    if (isObject(closed) && typeof closed.call === "string") return serverClose(s, closed.call);
    return serverLine(s, m.line);
  }
  const o = lineObject(m.line);
  if (o === null) return { events: [], state: s };
  // The stream's three events by name; any other event is passed over.
  const read = Object.prototype.hasOwnProperty.call(STREAM_EVENTS, o.event) ? STREAM_EVENTS[o.event] : null;
  if (read === null) return { events: [], state: s };
  const out = { events: [], state: s };
  read(o, s, out);
  return out;
}

// The stream's init line: the model the run began on and the tools the CLI lists.
function streamInit(o, s, out) {
  const init = o.init || {};
  out.events.push({ name: "init", model: init.model, served: [], own: init.tools || [], servers: [] });
}

// A step line. Only a tool step is a call; the model's own steps and the CLI's unnamed steps are passed over.
function streamStep(o, s, out) {
  const u = o.step_update || {};
  if (u.step_type !== "tool") return;
  const id = String(u.step_index);
  const tool = text(u.tool_name) || text(u.tool_info && u.tool_info.name);
  // A subagent's steps name it by its conversation (from the CLI's documents; no recorded run shows one).
  const caller = text(u.subagent_info && u.subagent_info.conversation_id);
  const seen = Array.isArray(s.seen) ? s.seen : [];
  if (seen.indexOf(id) < 0) {
    out.events.push({ name: "tool_seen", call_id: id, tool, caller });
    out.state = Object.assign({}, s, { seen: seen.concat([id]) });
  }
  if (u.state === "DONE" || u.state === "ERROR") out.events.push({ name: "tool_done", call_id: id, caller });
}

// The result line: the reply or the failure, the turn's own usage, and the turn's end.
function streamResult(o, s, out) {
  const r = o.result || {};
  // A failure is a result whose status is not SUCCESS; its text is in error.
  if (r.status === "SUCCESS") {
    out.events.push({ name: "reply", text: text(r.response) });
  } else {
    out.events.push({ name: "error", text: text(r.error) || text(r.response) || "the CLI reported an error", auth: false });
  }
  // The usage of a result is the conversation's running total, so a turn's own figures are the difference from the
  // total of the result before it.
  const u = r.usage || {}, n = (v) => (typeof v === "number" ? v : 0);
  const prev = s.usage || {};
  // A conversation's total never falls: a result that reports none (a turn that failed before the model ran) leaves
  // the stored total where it was.
  // The input figure counts the cache reads inside it, as every route does, so cached is never larger than input.
  const total = { input: Math.max(n(u.input_tokens) + n(u.cache_read_tokens), n(prev.input)), output: Math.max(n(u.output_tokens), n(prev.output)),
                  cached: Math.max(n(u.cache_read_tokens), n(prev.cached)) };
  out.events.push({ name: "usage", input: Math.max(0, total.input - n(prev.input)),
                    output: Math.max(0, total.output - n(prev.output)), cached: Math.max(0, total.cached - n(prev.cached)) });
  out.state = Object.assign({}, out.state, { usage: total });
  out.events.push({ name: "turn_end" });
}

const STREAM_EVENTS = { init: streamInit, step_update: streamStep, result: streamResult };

// No interrupt is known for the stream, so a stop on the text mode kills the process. On the server mode a stop is a
// cancel of the call's own conversation, and the process goes on carrying the others (C6s section 6).
export function cliStop(m) {
  if (m.state && m.state.loopback === true) return serverStop(m.state, m.call);
  return { kill: true, stdin_lines: [], rpc: [], state: m.state };
}

// ---------------------------------------------------------------------------
// The server mode: one process, every agent a conversation of its language server.
// ---------------------------------------------------------------------------

// The path every method of the language server is posted at, before the method's name.
const SERVICE = "/exa.language_server_pb.LanguageServerService/";

// The log the process writes in its own folder; the library reads it for the port and hands it to cliPort.
const LOG = "agy.log";

// The methods every conversation needs. The start asks each with a body it must refuse before any conversation opens:
// a method a later version dropped gives no mode, said plainly, never a broken one.
const NEEDED = ["GetCascadeModelConfigData", "GetAllCascadeTrajectories", "GetCascadeTrajectory", "StartCascade",
                "SendUserCascadeMessage", "CancelCascadeInvocation"];

const IDLE = "CASCADE_RUN_STATUS_IDLE";
const CANCELED = "EXECUTOR_TERMINATION_REASON_USER_CANCELED";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// A request for the library to post to the process's own port.
const post = (method, body, tag) => ({ path: SERVICE + method, body, tag });

// A token count as agy writes it: a number, or a number in text.
function count(v) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// The file URI of a folder, as a conversation's workspaceUris holds it (file:///C:/... on Windows).
function fileUri(folder) {
  const path = text(folder).replace(/\\/g, "/");
  return path.startsWith("/") ? "file://" + path : "file:///" + path;
}

// The calls of the process's state, made when there are none yet.
function callsOf(s) {
  if (!isObject(s.calls)) s.calls = {};
  return s.calls;
}

// The readiness check before any answer: no method found yet, the list not answered, and no end said.
const freshCheck = () => ({ probes: {}, listed: false, done: false });

// The start of the one process. Its own conversation never runs a turn: it gives the process a definition to start
// with, and the fields every conversation copies (source, trajectoryType, agy's own sections of an agentConfig). The
// readiness check asks every method needed and the list of conversations as soon as the port is known; once the init
// line names the process's own conversation (the login has succeeded by then), it reads that conversation and the model
// table. Nothing waits on a clock: the library's start_ms bounds the whole check.
function serverStart(mode, req) {
  const args = ["--output-format", "stream-json", "--input-format", "stream-json", "--agent", AGENT];
  if (req.model) args.push("--model", req.model);
  // The token's argument is the library's to add, after these.
  args.push("--print-timeout", "0s", "-p", "", "--log-file", req.dir + "/" + LOG);
  const relay = req.relay || {};
  const files = [
    { path: ".agents/agents/" + AGENT + ".md", text: agentDefinition(req.system_prompt) },
    { path: ".agents/hooks.json", text: hooksText(req.dir, relay) },
    { path: HOOK_FILE, text: hookCommandFile(relay, true) },
  ];
  const loopback = NEEDED.map((method) => post(method, [], "probe:" + method));
  loopback.push(post("GetAllCascadeTrajectories", {}, "list"));
  return { args, env_set: {}, env_unset: [], files, stdin_lines: [], rpc: [],
           // The process ends when its stdin closes, so it stays open; nothing of a conversation rides it.
           close_stdin: false, endpoint_log: LOG, loopback,
           state: { mode, loopback: true, call_timeout_s: req.call_timeout_s > 0 ? req.call_timeout_s : 0,
                    ready: freshCheck(), own: "", models: null, host: null, version: "", calls: {} } };
}

// The port the log names for HTTP (the line before it names the HTTPS one), 0 until it names one. Only whole lines are
// read: the text after the last line end is a line agy is still writing, and the HTTPS line cut before its "S" would
// read as the HTTP one. The port is the one a line ending in "for HTTP" names. The server's version is kept beside it.
export function cliPort(m) {
  const s = isObject(m.state) ? m.state : {};
  const log = text(m.text);
  const end = log.lastIndexOf("\n");
  const lines = end < 0 ? [] : log.slice(0, end).split("\n");
  let port = 0;
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    const version = /Language server version: (\S+)/.exec(line);
    if (version !== null) s.version = version[1];
    const found = /listening on random port at (\d+) for HTTP$/.exec(line);
    if (found !== null) port = Number(found[1]);
  }
  return { port, state: s };
}

// What a session's own folder holds for its conversation: the hooks of its workspace, which agy loads from the
// conversation's workspace and never from the process's folder (L2).
function sessionFiles(folder, relay) {
  return [
    { path: ".agents/hooks.json", text: hooksText(folder, relay || {}) },
    { path: HOOK_FILE, text: hookCommandFile(relay || {}, true) },
  ];
}

// A session's agentConfig: agy's own sections, hooks and discovery as the process's own conversation shows them, with
// the session's prompt as the first section, its tools, and its model's enum. The process's own definition path is
// left out: the prompt and the tools are the session's.
function agentConfigOf(host, prompt, model) {
  const config = {};
  for (const key of Object.keys(isObject(host) ? host : {})) {
    if (key !== "mixinConfig" && key !== "model") config[key] = host[key];
  }
  if (isObject(config.customizationDiscovery)) {
    const discovery = Object.assign({}, config.customizationDiscovery);
    delete discovery.agentPath;
    config.customizationDiscovery = discovery;
  }
  const mixin = isObject(host) && isObject(host.mixinConfig) ? host.mixinConfig : {};
  const builtins = Array.isArray(mixin.promptSections)
    ? mixin.promptSections.filter((section) => isObject(section) && section.custom === undefined) : [];
  config.mixinConfig = Object.assign({}, mixin, {
    promptSections: [{ custom: { title: "System Prompt", content: prompt } }].concat(builtins),
    tools: TOOLS.map((name) => ({ name, builtin: true })),
  });
  config.model = model;
  return config;
}

// Whether the readiness check has given the list's answer, the model table and the process's own conversation (the
// last two are what a conversation's start is built from).
const isReady = (s) => s.loopback === true && isObject(s.ready) && s.ready.listed === true && isObject(s.host) &&
                       isObject(s.models);

// The words that refuse a model id this start's table gives no enum for, empty when it gives one. agy would drop an
// unknown id with no error and the turn would fail at once, so the open is refused in words that reach the user.
function modelRefusal(s, id) {
  const model = isObject(s.models) ? s.models[id] : undefined;
  return typeof model === "string" && model !== "" ? "" : "Antigravity: this start offers no model " + id;
}

// The StartCascade of a call's conversation: its own folder as the workspace, its prompt and tools, its model's enum.
function startOf(s, entry) {
  const model = s.models[entry.model_id];
  entry.model = model;
  return { source: s.host.source, trajectoryType: s.host.trajectoryType, workspaceUris: [entry.workspace],
           customAgentSpec: { agentConfig: agentConfigOf(s.host.agentConfig, entry.prompt, model) } };
}

// A call opened before the readiness check ended begins now: a call stopped meanwhile ends with no conversation, a model
// this start does not offer fails the call in words that name it, and any other has its conversation started.
function beginCall(s, call, out) {
  const entry = callsOf(s)[call];
  if (!isObject(entry) || entry.pending !== true) return;
  entry.pending = false;
  if (entry.stopped === true) return endStopped(s, call, out);
  const refusal = modelRefusal(s, entry.model_id);
  if (refusal !== "") {
    delete callsOf(s)[call];
    return failCall(s, call, refusal, out);
  }
  out.loopback.push(post("StartCascade", startOf(s, entry), "start:" + call));
}

// A session's conversation: started in its own folder, on its model's enum, then read back before its first message. A
// call that opens before the readiness check ended is kept, and begins when the check ends (the model table it needs is
// not there yet).
export function cliOpen(m) {
  const s = isObject(m.state) ? m.state : {};
  const req = m.request || {};
  const call = text(m.call);
  if (s.loopback !== true) {
    throw new Error("antigravity_cli: the server mode is not ready for a conversation");
  }
  const id = text(req.model);
  const ready = isReady(s);
  // Nothing is started on a model the table does not offer.
  if (ready && modelRefusal(s, id) !== "") {
    return { refused: modelRefusal(s, id), state: s };
  }
  const folder = req.dir;
  callsOf(s)[call] = { conversation: "", model_id: id, model: "", workspace: fileUri(folder), prompt: text(req.system_prompt),
                       opening: text(req.opening) || text(req.transcript), pending: true, turns: 0, running: false,
                       seen: "", usage: { input: 0, output: 0, cached: 0 } };
  const out = { events: [], loopback: [] };
  if (ready) beginCall(s, call, out);
  return { args: [], env_set: {}, env_unset: [], files: sessionFiles(folder, req.relay), stdin_lines: [], rpc: [],
           loopback: out.loopback, state: s };
}

// A kept conversation's next turn: one message to the same conversation.
function serverSend(s, call, message) {
  const entry = callsOf(s)[text(call)];
  if (!isObject(entry) || !entry.conversation) throw new Error("antigravity_cli: no conversation for the call " + call);
  entry.turns = (entry.turns || 0) + 1;
  entry.running = false;
  entry.seen = "";
  return { stdin_lines: [], rpc: [],
           loopback: [post("SendUserCascadeMessage", { cascadeId: entry.conversation, items: [{ text: text(message) }] },
                           "send:" + call)],
           state: s };
}

// A stop: a cancel of the call's own conversation. Its turn ends when a poll finds the conversation idle. The stop is
// kept on the call: one that comes before the conversation exists cancels it when the start's answer names it, and one
// that comes before the first message keeps the read-back from sending it.
function serverStop(s, call) {
  const entry = callsOf(s)[text(call)];
  if (isObject(entry)) entry.stopped = true;
  const loopback = isObject(entry) && entry.conversation
    ? [post("CancelCascadeInvocation", { cascadeId: entry.conversation }, "cancel:" + call)] : [];
  return { kill: false, stdin_lines: [], rpc: [], loopback, state: s };
}

// A session closed: its call's entry goes. One whose start is still unanswered is kept, stopped, until that answer
// names its conversation, which is then cancelled and the entry let go.
function serverClose(s, call) {
  const calls = callsOf(s);
  const entry = calls[text(call)];
  if (isObject(entry) && !entry.conversation) {
    entry.stopped = true;
    entry.closed = true;
  } else {
    delete calls[text(call)];
  }
  return { events: [], stdin_lines: [], rpc: [], loopback: [], state: s };
}

// A call stopped before its first message: no message goes, its turn ends, and a closed session's entry goes.
function endStopped(s, call, out) {
  out.events.push({ name: "turn_end", call });
  const entry = callsOf(s)[call];
  if (isObject(entry) && entry.closed === true) delete callsOf(s)[call];
}

// While a turn runs, the summaries of every conversation, read in one request.
export function cliPoll(m) {
  const s = isObject(m.state) ? m.state : {};
  const calls = callsOf(s);
  const running = Object.keys(calls).some((call) => isObject(calls[call]) && calls[call].running === true &&
                                                     calls[call].conversation);
  return { loopback: running ? [post("GetAllCascadeTrajectories", {}, "status")] : [], state: s };
}

// The readiness check ends in one event: ready; refused naming why, which refuses the mode until the next load; or the
// start failed naming why, which ends this process alone, and the next call starts another.
function refuseMode(s, why, out) {
  if (s.ready.done) return;
  s.ready.done = true;
  out.events.push({ name: "refused", why });
}

// A start ends without refusing the mode when an answer says nothing of what agy's server offers: an answer that came
// too early (no table yet), a connection reset or no answer, or a status no recording shows. Only a method the server
// lacks (404), a field a started conversation dropped and the token in the log refuse the mode for the whole load.
function failStart(s, why, out) {
  if (s.ready.done) return;
  s.ready.done = true;
  out.events.push({ name: "start_failed", why });
}

// A request of the check that was not answered 200: a 404 says the server lacks its method, which refuses the mode, unless
// the method's own check already found it there (then the 404 is about what was asked, a conversation say); anything
// else fails this start, in words that name what was asked.
function checkMissed(s, method, what, a, out) {
  if (a.reached === true && a.status === 404 && s.ready.probes[method] !== true) {
    return refuseMode(s, "the language server has no method " + method, out);
  }
  const answer = a.reached === true ? "status " + a.status : "no answer";
  return failStart(s, "the language server gave no " + what + " (" + answer + ")", out);
}

function maybeReady(s, out) {
  if (s.ready.done) return;
  if (NEEDED.every((method) => s.ready.probes[method] === true) && isReady(s)) {
    s.ready.done = true;
    out.events.push({ name: "ready" });
    // The calls opened while the check ran begin now.
    for (const call of Object.keys(callsOf(s))) beginCall(s, call, out);
  }
}

// A method is there when the body it must refuse is refused by a 400 naming its request; a 404 says it is not (L5).
function probeRead(s, method, a, out) {
  if (a.reached !== true) return failStart(s, "the language server did not answer the check of " + method, out);
  const message = isObject(a.body) ? text(a.body.message) : "";
  if (a.status === 400 && message.indexOf(method + "Request") >= 0) {
    s.ready.probes[method] = true;
    return maybeReady(s, out);
  }
  if (a.status === 404) return refuseMode(s, "the language server has no method " + method, out);
  return failStart(s, "the language server answered the check of " + method + " with status " + a.status +
                      ", not the refusal that names its request", out);
}

// Each model id of this start, with the enum a conversation's agentConfig takes for it. It is asked after the init line,
// when the login has succeeded, so the table is the account's.
function modelsRead(s, a, body, out) {
  if (a.reached !== true || a.status !== 200) return checkMissed(s, "GetCascadeModelConfigData", "model table", a, out);
  if (!Array.isArray(body.clientModelConfigs)) {
    return failStart(s, "the language server gave no model table (status " + a.status + ")", out);
  }
  const models = {};
  for (const config of body.clientModelConfigs) {
    if (isObject(config) && text(config.modelId) && isObject(config.modelOrAlias) && text(config.modelOrAlias.model)) {
      models[config.modelId] = config.modelOrAlias.model;
    }
  }
  s.models = models;
  return maybeReady(s, out);
}

// The list of conversations answers: the method every poll asks works. What it lists is not read here: before the init
// line it holds none of the CLI's own, and it may hold conversations that are not the process's.
function listRead(s, a, out) {
  if (a.reached !== true || a.status !== 200) {
    return checkMissed(s, "GetAllCascadeTrajectories", "list of conversations", a, out);
  }
  s.ready.listed = true;
  return maybeReady(s, out);
}

// The process's own stdout: its init line names the CLI's own conversation, now open, which is read with the model
// table. A second init line, or one that names nothing, changes nothing; any other line is passed over.
function serverInit(o, s, out) {
  const id = text(o.conversation_id);
  if (id === "" || text(s.own) !== "") return;
  s.own = id;
  out.loopback.push(post("GetCascadeModelConfigData", {}, "models"));
  out.loopback.push(post("GetCascadeTrajectory", { cascadeId: id }, "host"));
}

const SERVER_LINES = { init: serverInit };

function serverLine(s, line) {
  const out = { events: [], loopback: [] };
  const o = lineObject(line);
  const read = o !== null && Object.prototype.hasOwnProperty.call(SERVER_LINES, o.event) ? SERVER_LINES[o.event] : null;
  if (read !== null) read(o, s, out);
  return { events: out.events, stdin_lines: [], rpc: [], loopback: out.loopback, state: s };
}

// The fields every conversation copies from the process's own conversation. Its agentConfig names no model (L5).
function hostRead(s, a, body, out) {
  if (a.reached !== true || a.status !== 200) {
    return checkMissed(s, "GetCascadeTrajectory", "conversation of the CLI's own", a, out);
  }
  const trajectory = isObject(body.trajectory) ? body.trajectory : {};
  if (!text(trajectory.source) || !text(trajectory.trajectoryType)) {
    return failStart(s, "the CLI's own conversation shows no source or trajectory type", out);
  }
  const metadata = isObject(trajectory.metadata) ? trajectory.metadata : {};
  const config = isObject(metadata.staticConfig) && isObject(metadata.staticConfig.agentConfig)
    ? metadata.staticConfig.agentConfig : {};
  s.host = { source: trajectory.source, trajectoryType: trajectory.trajectoryType, agentConfig: config };
  return maybeReady(s, out);
}

// A call that cannot go on: its error, and its end.
function failCall(s, call, why, out) {
  const entry = callsOf(s)[call];
  if (isObject(entry)) entry.running = false;
  out.events.push({ name: "error", call, text: why, auth: false });
  out.events.push({ name: "turn_end", call });
}

// The conversation is started: it is bound to its call, then read back before its first message.
function startRead(s, call, a, body, out) {
  const entry = callsOf(s)[call];
  if (!isObject(entry)) return;
  if (a.reached !== true || a.status !== 200 || !text(body.cascadeId)) {
    return failCall(s, call, "Antigravity: the language server started no conversation (status " + a.status + ")",
                    out);
  }
  entry.conversation = body.cascadeId;
  if (entry.stopped === true) {
    // Stopped before the conversation existed: it is cancelled now, and never read back or sent the turn.
    out.loopback.push(post("CancelCascadeInvocation", { cascadeId: entry.conversation }, "cancel:" + call));
    return endStopped(s, call, out);
  }
  out.events.push({ name: "spawned", call_id: call, caller: entry.conversation });
  out.loopback.push(post("GetCascadeTrajectory", { cascadeId: entry.conversation }, "back:" + call));
}

// Whether a read-back's tools are the ones the start asked for, in order: agy adds tools of its own to a conversation
// whatever its definition lists, and drops a field it does not know with no error.
function tookTools(mixin) {
  const tools = isObject(mixin) && Array.isArray(mixin.tools) ? mixin.tools : null;
  if (tools === null || tools.length !== TOOLS.length) return false;
  return tools.every((tool, i) => isObject(tool) && tool.name === TOOLS[i]);
}

// agy drops a field it does not know with no error (L5, L6): a conversation that did not take its workspace (its
// hooks would not fire), its model, its prompt or its tools is cancelled, its call fails, and the mode is refused
// (Beethoven refuses it until the next load). One that took all four is sent the turn's message, unless its call was
// stopped meanwhile: the stop's cancel is already asked for, and no message goes.
function backRead(s, call, a, body, out) {
  const entry = callsOf(s)[call];
  if (!isObject(entry)) return;
  if (entry.stopped === true) return endStopped(s, call, out);
  const cancel = post("CancelCascadeInvocation", { cascadeId: entry.conversation }, "cancel:" + call);
  if (a.reached !== true || a.status !== 200) {
    out.loopback.push(cancel);
    return failCall(s, call, "Antigravity: a started conversation could not be read back (status " + a.status + ")",
                    out);
  }
  const trajectory = isObject(body.trajectory) ? body.trajectory : {};
  const metadata = isObject(trajectory.metadata) ? trajectory.metadata : {};
  const config = isObject(metadata.staticConfig) && isObject(metadata.staticConfig.agentConfig)
    ? metadata.staticConfig.agentConfig : {};
  const sections = isObject(config.mixinConfig) && Array.isArray(config.mixinConfig.promptSections)
    ? config.mixinConfig.promptSections : [];
  const first = sections.length > 0 && isObject(sections[0]) && isObject(sections[0].custom)
    ? sections[0].custom.content : undefined;
  let missing = "";
  if (!Array.isArray(metadata.workspaceUris) || metadata.workspaceUris.indexOf(entry.workspace) < 0) {
    missing = "workspace";
  } else if (config.model !== entry.model) {
    missing = "model";
  } else if (first !== entry.prompt) {
    missing = "prompt section";
  } else if (!tookTools(config.mixinConfig)) {
    missing = "tools";
  }
  if (missing) {
    const why = "a started conversation did not take its " + missing;
    out.loopback.push(cancel);
    failCall(s, call, "Antigravity: " + why, out);
    out.events.push({ name: "refused", why });
    return;
  }
  entry.prompt = "";
  entry.turns = 1;
  out.loopback.push(post("SendUserCascadeMessage", { cascadeId: entry.conversation, items: [{ text: entry.opening }] },
                         "send:" + call));
  entry.opening = "";
}

function sendRead(s, call, a, out) {
  const entry = callsOf(s)[call];
  if (!isObject(entry)) return;
  if (a.reached !== true || a.status !== 200) {
    return failCall(s, call, "Antigravity: the language server took no message (status " + a.status + ")", out);
  }
  entry.running = true;
  entry.seen = "";
}

// A poll's summaries: a conversation gone idle has its turn read; one still running moved when its step count or its
// last change differs from the poll before.
function statusRead(s, a, body, out) {
  if (a.reached !== true || a.status !== 200 || !isObject(body.trajectorySummaries)) return;
  const all = body.trajectorySummaries;
  const calls = callsOf(s);
  for (const call of Object.keys(calls)) {
    const entry = calls[call];
    if (!isObject(entry) || entry.running !== true || !entry.conversation) continue;
    const one = all[entry.conversation];
    if (!isObject(one)) continue;
    if (one.status === IDLE) {
      entry.running = false;
      out.loopback.push(post("GetCascadeTrajectory", { cascadeId: entry.conversation }, "read:" + call));
      continue;
    }
    const mark = String(one.stepCount) + "|" + text(one.lastModifiedTime);
    if (entry.seen && entry.seen !== mark) out.events.push({ name: "activity", call });
    entry.seen = mark;
  }
}

// An idle conversation's turn: its last response is the reply, an error step after it the failure in agy's words, a
// cancelled turn ends with nothing read; the usage is the turn's own, the difference from the conversation's total
// before it. A turn agy has not begun yet (no step after its message) is polled again.
function turnRead(s, call, a, body, out) {
  const entry = callsOf(s)[call];
  if (!isObject(entry)) return;
  if (a.reached !== true || a.status !== 200) {
    return failCall(s, call, "Antigravity: the language server gave no trajectory (status " + a.status + ")", out);
  }
  const trajectory = isObject(body.trajectory) ? body.trajectory : {};
  const steps = Array.isArray(trajectory.steps) ? trajectory.steps : [];
  let inputs = 0;
  let last = -1;
  steps.forEach((step, i) => {
    if (isObject(step) && step.type === "CORTEX_STEP_TYPE_USER_INPUT") {
      inputs += 1;
      last = i;
    }
  });
  if (inputs < entry.turns || last === steps.length - 1) {
    entry.running = true;
    return;
  }
  let reply = null;
  let error = "";
  for (let i = last + 1; i < steps.length; i += 1) {
    const step = steps[i];
    if (!isObject(step)) continue;
    if (isObject(step.plannerResponse) && typeof step.plannerResponse.response === "string") {
      reply = step.plannerResponse.response;
      error = "";
    }
    if (isObject(step.errorMessage) && isObject(step.errorMessage.error)) {
      const e = step.errorMessage.error;
      error = text(e.shortError) || text(e.modelErrorMessage) || text(e.userErrorMessage) || "the CLI reported an error";
      reply = null;
    }
  }
  const ends = Array.isArray(trajectory.executorMetadatas) ? trajectory.executorMetadatas : [];
  const reason = ends.length > 0 && isObject(ends[ends.length - 1]) ? text(ends[ends.length - 1].terminationReason) : "";
  if (error) {
    out.events.push({ name: "error", call, text: error, auth: false });
  } else if (reason === CANCELED) {
    // A stopped turn ends; what it said before the stop is not a reply.
  } else if (reply !== null) {
    out.events.push({ name: "reply", call, text: reply });
  } else {
    out.events.push({ name: "error", call, text: "the turn ended with no reply" + (reason ? " (" + reason + ")" : ""),
                      auth: false });
  }
  // The trajectory holds every response of the conversation; its usage is the conversation's total.
  const total = { input: 0, output: 0, cached: 0 };
  for (const step of steps) {
    const usage = isObject(step) && isObject(step.metadata) && isObject(step.metadata.modelUsage)
      ? step.metadata.modelUsage : null;
    if (usage === null) continue;
    total.input += count(usage.inputTokens) + count(usage.cacheReadTokens);
    total.output += count(usage.outputTokens);
    total.cached += count(usage.cacheReadTokens);
  }
  const prev = isObject(entry.usage) ? entry.usage : { input: 0, output: 0, cached: 0 };
  out.events.push({ name: "usage", call, input: Math.max(0, total.input - count(prev.input)),
                    output: Math.max(0, total.output - count(prev.output)),
                    cached: Math.max(0, total.cached - count(prev.cached)) });
  entry.usage = { input: Math.max(total.input, count(prev.input)), output: Math.max(total.output, count(prev.output)),
                  cached: Math.max(total.cached, count(prev.cached)) };
  out.events.push({ name: "turn_end", call });
}

// The readers of an answer by the first part of its tag; each takes {s, name, a, body, out}: the process's state, the
// rest of the tag (a call's id or a method's name), the answer, its body as an object, and the result being built.
const ANSWER_READERS = {
  probe: ({ s, name, a, out }) => probeRead(s, name, a, out),
  models: ({ s, a, body, out }) => modelsRead(s, a, body, out),
  list: ({ s, a, out }) => listRead(s, a, out),
  host: ({ s, a, body, out }) => hostRead(s, a, body, out),
  start: ({ s, name, a, body, out }) => startRead(s, name, a, body, out),
  back: ({ s, name, a, body, out }) => backRead(s, name, a, body, out),
  send: ({ s, name, a, out }) => sendRead(s, name, a, out),
  status: ({ s, a, body, out }) => statusRead(s, a, body, out),
  read: ({ s, name, a, body, out }) => turnRead(s, name, a, body, out),
};

// An answer from the port, read by the tag its request carried.
function serverAnswer(s, a) {
  const tag = text(a.tag);
  const colon = tag.indexOf(":");
  const what = colon < 0 ? tag : tag.slice(0, colon);
  const name = colon < 0 ? "" : tag.slice(colon + 1);
  const body = isObject(a.body) ? a.body : {};
  if (!isObject(s.ready)) s.ready = freshCheck();
  const out = { events: [], loopback: [] };
  // A cancel's answer (or any tag with no reader) asks nothing: the next poll finds the conversation idle.
  const read = Object.prototype.hasOwnProperty.call(ANSWER_READERS, what) ? ANSWER_READERS[what] : null;
  if (read !== null) read({ s, name, a, body, out });
  return { events: out.events, stdin_lines: [], rpc: [], loopback: out.loopback, state: s };
}

// cliModels({stdout, exit_code}): the models `agy models` lists, {models: [{id, name}]}. Each model is one line, `<id><TAB><label>`; the id is
// what --model takes (the effort is the end of it), the name the shared name: the id without its -low, -medium, -high or -xhigh (an id with none,
// such as an orchestrator's, is its own name). A line that holds no tab and a failed command answer no model.
export function cliModels(m) {
  if (!m || m.exit_code !== 0 || typeof m.stdout !== "string") return { models: [] };
  const models = [];
  for (const line of m.stdout.split(/\r?\n/)) {
    const cells = line.split("\t");
    const id = cells.length >= 2 ? cells[0].trim() : "";
    if (id === "" || /\s/.test(id) || models.some((one) => one.id === id)) continue;
    models.push({ id, name: id.replace(/-(low|medium|high|xhigh)$/, "") });
  }
  return { models };
}

/** The version a program's version command printed: the first dotted number of its output, which is the version in
 *  every form the vendors print it ("codex-cli 0.170.0", "grok 1.0.89 (28be5bb1bf65) [stable]", "2.1.328 (Claude Code)"). */
export function cliVersion(m) {
  const found = /\d+\.\d+\.\d+/.exec(m && typeof m.stdout === "string" ? m.stdout : "");
  return { version: found === null ? "" : found[0] };
}
