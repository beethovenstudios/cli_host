// claude_code_cli: translates between Beethoven's generic CLI contract and Claude Code's
// command line, stream-json lines and tool hooks. Pure: it opens nothing, runs nothing and reads nothing;
// the host and the CLI library do all of that and check every value this returns. It holds nothing between calls:
// what a session needs comes back in, as state, on every call.
//
// Every spelling below was recorded from the real program (Claude Code 2.1.304):
//   - the init line lists "tools" and "mcp_servers", and "model", the full model that answered;
//   - a call made with --json-schema adds exactly one tool, StructuredOutput, to that list;
//   - the final "result" line carries "is_error" and "result"; a failed call can still say
//     subtype "success", so only is_error decides;
//   - "usage" holds input_tokens, cache_read_input_tokens, cache_creation_input_tokens and
//     output_tokens;
//   - a "rate_limit_event" line arrives on every paid call with a status of "allowed" while the
//     account is inside its windows; it reports no failure. Its "unifiedWindows" (five_hour and
//     seven_day, each with a utilization and a resetsAt in epoch seconds) become one plan_limits event;
//     a line whose windows are not an object makes none. A utilization is read as a fraction of 1.
// The api_retry rate limit, the usage_limit result, the permission_denied line and a login
// failure (an authentication_failed subtype, or an api_error_status of 401) are read as the
// vendor documents them; no recorded run has shown them yet.
//
// The leading mode is also the host session of the plugin's one process, which carries every other agent as a
// subagent it starts (recorded from Claude Code 2.1.310, the process_c4* fixtures):
//   - the start writes every subagent definition into --agents, and --forward-subagent-text puts each subagent's own
//     text on the stream as a line naming it by agent_id;
//   - a start of a subagent is answered with updatedInput naming the definition, the request's prompt, its description,
//     run_in_background, and the model, which the subagent then runs on whatever its definition says;
//   - system/task_started links the subagent's id (task_id) to the call that started it (tool_use_id); a background
//     start's call answers at once ("async_launched") and the subagent's end is its task_notification;
//   - each background subagent's end makes the CLI begin a host turn of its own, whose result names a task
//     notification as its origin: it answers no message Beethoven wrote;
//   - each result's model_usage_since_last_result holds that result's own tokens per model, a subagent's included;
//   - the control request "interrupt" ends the host's turn and kills every background subagent with it;
//   - a finished subagent is continued by the host's SendMessage {to: <its agent id>, message}, whose message the hook
//     rewrites; the continue starts at once in the background (task_started names the same task and the SendMessage's
//     tool_use_id) and ends with its task_notification. It holds only on a host that keeps its session on disk (no
//     --no-session-persistence) and lists SendMessage among its tools (process_c4e_continue, 2.1.310; the same run under
//     --no-session-persistence fails with "No transcript found").
//
// A stop by the provider's own filter is read from the result line alone, the CLI's own end of the turn, by its
// structured fields: a stop_reason of "refusal", or stop details that name a category (stop_details, or stopDetails as
// the installed binary spells it), from the Messages API documentation and the binary's strings; no recorded stream-json
// run has shown it yet. An error result with no such field is an error event as before, and the library reads that
// error text, and only it, against the facts' filter_stop patterns. A reply or a tool result is never read for a stop.
//
// Every dispatch on a name (a mode, a tool, a line's type) is a table of named functions below, looked up by one line.

import { sessionServerAndTools } from "plugin:cli_host/lib/relay.js";
import { namedArguments } from "plugin:cli_host/lib/facts.js";
import { callOf } from "plugin:cli_host/lib/tools.js";

// The one tool a --json-schema call adds to the init list: the CLI's means of returning the answer.
const SCHEMA_TOOL = "StructuredOutput";

// The CLI's own session variables. Every recorded run had them unset, so a start removes them:
// Beethoven started from one of the CLI's sessions must not hand the child an environment the
// recordings never saw.
const SESSION_ENV = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"];

// The origin a result names when the CLI began its turn on a subagent's end, not on a message Beethoven wrote.
const TASK_NOTIFICATION = "task-notification";

const envelope = (text) => JSON.stringify({ type: "user", message: { role: "user", content: text } });
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => (typeof v === "number" ? v : 0);

// The handler a table holds for a name, or undefined: an own entry only, so a name such as "constructor" finds none.
function lookup(table, name) {
  return Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined;
}

// The settings file of a session: one hook before every tool call and one after it, both running the line
// the host gave. The CLI keeps all of its own tools; each call is caught here and served by Beethoven.
function settingsText(relay) {
  const hook = { type: "command", command: (relay && relay.hook_line) || "" };
  if (relay && relay.hook_timeout_s > 0) hook.timeout = relay.hook_timeout_s;
  const entry = [{ matcher: "*", hooks: [hook] }];
  return JSON.stringify({ hooks: { PreToolUse: entry, PostToolUse: entry } });
}

// A mode's start. Each takes the start's shared parts: {req, state, served, pick, files, env, head}, where served is the
// arguments every mode shares, pick the model, effort, system prompt and schema, files the session's two files, env the
// variables set, head the stream-json arguments.

// One process per call: the prompt is the one line on stdin, which is then closed.
function startText(c) {
  return { args: [...c.head, ...c.served, ...c.pick], env_set: c.env, env_unset: SESSION_ENV, files: c.files,
           stdin_lines: [c.req.transcript], rpc: [], close_stdin: true, state: c.state };
}

// One process, many turns: each turn is a user envelope written to stdin, which stays open.
function startConversation(c) {
  return { args: [...c.head, "--input-format", "stream-json", ...c.served, ...c.pick], env_set: c.env,
           env_unset: SESSION_ENV, files: c.files, stdin_lines: [envelope(c.req.transcript)], rpc: [],
           close_stdin: false, state: c.state };
}

// A compose the CLI leads, or the host session that carries every other agent: it needs only Beethoven's tools,
// so its own are switched off except the one that starts a subagent and the one that continues a subagent it started.
// The host keeps its session on disk, as a continue needs: its arguments drop --no-session-persistence. The server rides a file of the session, and
// so does each subagent's definition, which lists nothing but the server's tools; a hook that dies then has no
// built-in tool to let through.
function startHost(c) {
  const req = c.req;
  const server = typeof req.server_name === "string" ? req.server_name : "";
  const words = req.relay && Array.isArray(req.relay.mcp) ? req.relay.mcp : [];
  const agents = {};
  // The model of each definition, by name: the start of a subagent names it in its input.
  const definitions = {};
  // Every subagent the host carries, each on its own model, effort and prompt, with the tools of Beethoven's server
  // (a definition with no tool it can use is refused by the CLI when it is started): the tools
  // of the start's own, and those the library names for the coordinator agents this host may carry as subagents (subagent_served).
  const tools = sessionServerAndTools(req).tools.slice();
  for (const v of Array.isArray(req.subagent_served) ? req.subagent_served : []) {
    if (typeof v === "string" && v !== "" && tools.indexOf(v) < 0) tools.push(v);
  }
  for (const d of Array.isArray(req.subagents) ? req.subagents : []) {
    if (!isObject(d) || typeof d.name !== "string" || d.name === "") continue;
    const named = typeof d.server === "string" && d.server ? d.server : server;
    const one = { description: d.description || "", prompt: d.prompt || "",
                  tools: named ? tools.map((v) => "mcp__" + named + "__" + v) : [] };
    if (d.model) one.model = d.model;
    if (d.effort) one.effort = d.effort;
    agents[d.name] = one;
    definitions[d.name] = d.model || "";
  }
  // The model words the Agent tool's input schema takes (the facts' process.host.start_models): a start names its
  // definition's model only when it is one of them. With no list, a start names no model and the definition's applies.
  const startModels = Array.isArray(req.start_models) ? req.start_models.filter((w) => typeof w === "string" && w) : [];
  const servers = { mcpServers: {} };
  if (server && words.length > 0) servers.mcpServers[server] = { type: "stdio", command: words[0], args: words.slice(1) };
  const coordinator = c.files.concat([{ path: "mcp.json", text: JSON.stringify(servers) },
                               { path: "agents.json", text: JSON.stringify(agents) }]);
  // A host started with no first message writes none: an empty message would begin a turn nobody asked for.
  const first = req.transcript ? [envelope(req.transcript)] : [];
  const kept = c.served.filter((arg) => arg !== "--no-session-persistence");
  return { args: [...c.head, "--input-format", "stream-json", ...kept, "--tools", "Agent,SendMessage", "--mcp-config",
                  req.dir + "/mcp.json", "--agents", req.dir + "/agents.json", "--forward-subagent-text", ...c.pick],
           env_set: c.env, env_unset: SESSION_ENV, files: coordinator, stdin_lines: first, rpc: [], close_stdin: false,
           state: Object.assign({}, c.state, { server, definitions, start_models: startModels, in_turn: first.length > 0, asked: first.length > 0,
                                               host_model: "", tasks: {}, held: {}, starting: {}, stops: 0 }) };
}

const START_MODES = { text: startText, conversation: startConversation, mcp: startHost };

export function cliStart(m) {
  const req = m.request;
  const state = { mode: m.mode, schema: !!req.schema };
  // --settings carries the hook; --setting-sources local keeps the user's own settings, hooks and permissions out.
  const served = ["--settings", req.dir + "/settings.json", "--setting-sources", "local", "--strict-mcp-config",
                  "--no-session-persistence"];
  const pick = [];
  if (req.model) pick.push("--model", req.model);
  if (req.effort) pick.push("--effort", req.effort);
  pick.push("--system-prompt-file", req.dir + "/system.md");
  if (req.schema) pick.push("--json-schema", req.schema);
  const files = [{ path: "system.md", text: req.system_prompt }, { path: "settings.json", text: settingsText(req.relay) }];
  // The user's instruction files and memory stay out, the built-in subagents are off and a subagent cannot start another.
  const env = { NO_COLOR: "1", TERM: "dumb", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
                CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1", CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1" };
  const head = ["-p", "--verbose", "--output-format", "stream-json"];
  const start = lookup(START_MODES, m.mode);
  if (start === undefined) throw new Error("claude_code_cli: no mode named " + m.mode);
  return start({ req, state, served, pick, files, env, head });
}

// A later turn of a session on a process of its own: its first message is written as the next message. A request that
// carries no words writes nothing and begins no turn.
export function cliOpen(m) {
  const req = m.request || {};
  const s = Object.assign({}, m.state || {});
  if (req.opening || req.transcript) {
    s.in_turn = true;
    s.asked = true;
    return { args: [], stdin_lines: [envelope(req.opening || req.transcript)], rpc: [], close_stdin: false, state: s };
  }
  return { args: [], stdin_lines: [], rpc: [], close_stdin: false, begins_turn: false, state: s };
}

const text = (v) => (typeof v === "string" ? v : "");

// The tools that start a subagent on the host, or start it again: a call of one is starting until its task starts.
const START_TOOLS = ["Agent", "Task", "SendMessage"];

// A hook input as the generic call Beethoven decides: its own tool and arguments for the tools it serves, and the
// argument of the tool a rewrite replaces. PostToolUse is the same call seen after it ran.
export function cliHook(m) {
  const i = m.input || {};
  const a = namedArguments(text(i.tool_name), i.tool_input || {}, m.facts);
  const call = { hook: i.hook_event_name === "PostToolUse" ? "after_tool" : "tool", tool: text(i.tool_name), mcp_server: "",
                 served_tool: "", served_args: {}, rewrite_key: "", args: a, spawn: "", call_id: text(i.tool_use_id),
                 caller: text(i.agent_id) };
  // The hook after a tool ran names the call and nothing more: it is never a call to serve.
  if (call.hook === "after_tool") {
    return { call: { hook: "after_tool", tool: call.tool, call_id: call.call_id, caller: call.caller } };
  }
  // The tool's entry in the facts says how its call is filled: the tool Beethoven serves it as, each served argument, the
  // argument a rewrite replaces, and for a start or a continue of a subagent the subagent and its prompt. The shared
  // library fills it from the entry (lib/tools.js). A tool the table does not name is left as the call above holds it.
  const filled = callOf(call.tool, a, m.facts);
  if (filled !== null) {
    Object.assign(call, filled);
  } else if (call.tool.indexOf("mcp__") === 0) {
    // A tool of an MCP server is named mcp__<server>__<tool>: the part after the server is the server's name for the tool.
    const parts = call.tool.split("__");
    call.mcp_server = parts[1] || "";
    call.served = parts.slice(2).join("__");
  }
  return { call };
}

// A decision as the hook's answer. Claude Code reads allow with updatedInput as the input its tool runs on, and deny
// with a reason as the tool's result; both leave with exit code 0 (a failing hook is the relay's, not this).
export function cliHookReply(m) {
  const d = m.decision || {};
  if (d.hook === "after_tool") {
    // What Beethoven adds after a call ran reaches the model as context for its next step.
    const out = d.context_text ? JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: d.context_text } }) : "";
    return { stdout: out, exit_code: 0 };
  }
  if (d.allow === true && isObject(d.args) && typeof d.args.resume === "string") {
    // A continue Beethoven runs on an input of its own ({resume, prompt, description}, its words for a continue of the
    // subagent `resume`), written in SendMessage's words: the message is the turn's words, sent to that subagent.
    const updated = { to: d.args.resume, message: typeof d.args.prompt === "string" ? d.args.prompt : "",
                      summary: typeof d.args.description === "string" ? d.args.description : "" };
    return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow",
             permissionDecisionReason: d.reason || "Beethoven serves this call", updatedInput: updated } }), exit_code: 0 };
  }
  if (d.allow === true && isObject(d.args) && typeof d.args.agent === "string") {
    // A start Beethoven runs on an input of its own ({agent, prompt, description, background}, its words for a start
    // of a subagent), written in the CLI's words, with the model of the definition it names: the CLI runs the subagent
    // on the model its start names. The CLI checks the input against its tool's schema, whose model member takes only
    // a few words (sonnet, opus, haiku, fable), and runs nothing when the check fails; a definition on any other model
    // (a full model id) is started with no model in its input, and the CLI runs it on the definition's own model.
    const updated = { subagent_type: d.args.agent, prompt: typeof d.args.prompt === "string" ? d.args.prompt : "",
                      description: typeof d.args.description === "string" ? d.args.description : "",
                      run_in_background: d.args.background === true };
    const state = m.state || {};
    const model = (state.definitions || {})[d.args.agent];
    const taken = Array.isArray(state.start_models) ? state.start_models : [];
    if (typeof model === "string" && model && taken.indexOf(model) >= 0) updated.model = model;
    return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow",
             permissionDecisionReason: d.reason || "Beethoven serves this call", updatedInput: updated } }), exit_code: 0 };
  }
  if (d.allow === true) {
    // A command runs in the foreground: Beethoven serves a run that ends, never a background one.
    const updated = Object.assign({}, d.args || {});
    if (updated.run_in_background === true) updated.run_in_background = false;
    return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow",
             permissionDecisionReason: d.reason || "Beethoven serves this call", updatedInput: updated } }), exit_code: 0 };
  }
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
           permissionDecisionReason: d.reason || d.answer || "" } }), exit_code: 0 };
}

export function cliSend(m) {
  // The mode is the one the start named, kept in the state.
  if ((m.state || {}).mode !== "mcp") return { stdin_lines: [envelope(m.text)], rpc: [], state: m.state };
  // A message asked for while a host turn runs would join that turn (recorded: it ends with the turn's one result), so
  // it begins no turn: Beethoven holds it until the running turn ends and asks for it again then. Until it is written
  // the CLI has not read it, so the state is left as it was (a turn nobody asked for stays nobody's).
  const s = Object.assign({}, m.state || {});
  if (s.in_turn === true) return { stdin_lines: [envelope(m.text)], rpc: [], begins_turn: false, state: m.state };
  s.in_turn = true;
  s.asked = true;
  return { stdin_lines: [envelope(m.text)], rpc: [], begins_turn: true, state: s };
}

// The usage figures of a result's usage member: every input token charged for, cached or not, the reads from the cache
// alone, and the output.
function usageOf(u) {
  const n = (v) => (typeof v === "number" ? v : undefined);
  const fresh = n(u.input_tokens), read = n(u.cache_read_input_tokens), wrote = n(u.cache_creation_input_tokens);
  return { output: n(u.output_tokens), cached: read,
           input: fresh === undefined ? undefined : fresh + (read || 0) + (wrote || 0) };
}

// A result's own cost. The cost a result reports (total_cost_usd) is the process's running total, each result's figure
// holding the earlier turns' (recorded: the second result of a kept conversation counts both turns' tokens), so the
// result's own share is its total less the total of the last result read, which the state keeps; the shares of every
// result, a host turn nobody asked for included, add up to what the process spent. A result with no cost reports none
// and leaves the last total alone; a total below the last one (only a new process starts lower, with a fresh state)
// is reported whole.
function costShare(s, o) {
  if (typeof o.total_cost_usd !== "number") return undefined;
  const total = o.total_cost_usd;
  if (!isObject(s)) return total;
  const before = typeof s.cost_total === "number" ? s.cost_total : 0;
  s.cost_total = total;
  return total >= before ? total - before : total;
}

// A result of the host session: each subagent running in the time it covers gets its model's share of the result's
// tokens (the host's own usage taken off where the host runs that model); a share two subagents of one model shared
// cannot be split, so it goes to neither. Each subagent that ended by now is reported once, under its id, from its
// shares, or from the usage its start's result reported when no result carried a share.
function settleShares(s, o, ev) {
  const tasks = s.tasks || {};
  const shares = isObject(o.model_usage_since_last_result) ? o.model_usage_since_last_result : {};
  const own = o.usage || {};
  for (const model of Object.keys(shares)) {
    const part = shares[model] || {};
    const host = model === s.host_model;
    const take = (v, h) => Math.max(0, num(v) - (host ? num(h) : 0));
    const fresh = take(part.inputTokens, own.input_tokens), read = take(part.cacheReadInputTokens, own.cache_read_input_tokens);
    const wrote = take(part.cacheCreationInputTokens, own.cache_creation_input_tokens);
    const out = take(part.outputTokens, own.output_tokens);
    if (fresh + read + wrote + out === 0) continue;
    const ran = Object.keys(tasks).filter((id) => tasks[id].model === model);
    if (ran.length !== 1) continue;
    const t = tasks[ran[0]];
    t.fresh += fresh; t.read += read; t.wrote += wrote; t.out += out; t.had = true;
  }
  for (const id of Object.keys(tasks)) {
    const t = tasks[id];
    if (!t.ended) continue;
    if (t.had) {
      ev.push({ name: "usage", caller: id, input: t.fresh + t.read + t.wrote, cached: t.read, output: t.out });
    } else if (isObject(t.fallback)) {
      ev.push(Object.assign({ name: "usage", caller: id }, usageOf(t.fallback)));
    }
    delete tasks[id];
  }
  s.tasks = tasks;
}

// The host session's own lines, by the key "<type>/<subtype>": what they say beyond what every mode reads. Each takes
// the state, the line and the events being made.

// A subagent's start linked to its call; a background start's call stays open until the subagent ends.
function hostTaskStarted(s, o, ev) {
  const id = typeof o.task_id === "string" ? o.task_id : "";
  const use = typeof o.tool_use_id === "string" ? o.tool_use_id : "";
  ev.push({ name: "spawned", call_id: use, caller: id });
  // The start is no longer only starting: its task runs.
  if (use) delete s.starting[use];
  if (id) {
    const before = (s.tasks || {})[id];
    s.tasks[id] = { model: before ? before.model : "", fresh: 0, read: 0, wrote: 0, out: 0, had: false, ended: false,
                    fallback: null };
  }
  // A background start answers its call at once; the call stays open until the subagent ends.
  if (o.is_backgrounded === true && use) s.held[use] = { launched: false, ended: false };
}

// A subagent's end: its call is done now, or as soon as its acknowledgement has been read.
function hostTaskNotification(s, o, ev) {
  const id = typeof o.task_id === "string" ? o.task_id : "";
  const use = typeof o.tool_use_id === "string" ? o.tool_use_id : "";
  if (id && s.tasks[id]) s.tasks[id].ended = true;
  const held = s.held[use];
  if (held && held.launched) {
    ev.push({ name: "tool_done", call_id: use, caller: "" });
    delete s.held[use];
  } else if (held) {
    held.ended = true;
  }
}

// A subagent's progress: its call is at work.
function hostTaskProgress(s, o, ev) {
  const id = typeof o.task_id === "string" ? o.task_id : "";
  const detail = typeof o.description === "string" ? o.description : id;
  ev.push({ name: "heartbeat", what: "subagent", detail });
}

const HOST_LINES = { "system/task_started": hostTaskStarted, "system/task_progress": hostTaskProgress, "system/task_notification": hostTaskNotification };

// Reads a line as the host session's own when a table entry takes it. Returns true when the line was read here.
function hostLine(s, o, ev) {
  const read = lookup(HOST_LINES, o.type + "/" + o.subtype);
  if (read === undefined) return false;
  read(s, o, ev);
  return true;
}

// The readers of the lines every mode shares, by the key "<type>" (a system line "system/<subtype>"). Each takes
// {s, o, ev, host, caller}: the state, the line, the events being made, whether the process is the host session and the
// agent the line names.

function readInit(c) {
  const { s, o, ev, host } = c;
  // A call made with a schema lists the tool that carries the answer; it is the mode's own
  // doing, so exactly that tool is not reported as a tool of the CLI's.
  // A tool of Beethoven's own server is named mcp__<server>__<tool>: those are the tools served, the rest the CLI's own.
  const prefix = s && s.server ? "mcp__" + s.server + "__" : null;
  const all = (o.tools || []).filter((t) => !(s && s.schema && t === SCHEMA_TOOL));
  const served = prefix ? all.filter((t) => t.indexOf(prefix) === 0).map((t) => t.slice(prefix.length)) : [];
  const own = prefix ? all.filter((t) => t.indexOf(prefix) !== 0) : all;
  ev.push({ name: "init", model: o.model, served, own,
            servers: (o.mcp_servers || []).map((x) => ({ name: x.name, status: x.status })) });
  if (host) {
    s.in_turn = true;
    if (typeof o.model === "string") s.host_model = o.model;
  }
}

// From the vendor's documentation; no recorded run has shown it yet. A delay field, once a run shows one, becomes
// retry_after_s.
function readApiRetry(c) {
  if (c.o.error === "rate_limit") c.ev.push({ name: "limit", which: "rate" });
}

// What the account has used of its plan windows. A reset of 0 is no reset, and a window with no
// utilization carries none; a line with no window makes no event.
function readRateLimit(c) {
  const info = c.o.rate_limit_info || {};
  const windows = [];
  const unified = info.unifiedWindows;
  if (unified !== null && typeof unified === "object") {
    for (const label of Object.keys(unified)) {
      const w = unified[label];
      if (w === null || typeof w !== "object") continue;
      const win = { label };
      if (typeof w.utilization === "number") win.used_fraction = w.utilization;
      if (typeof w.resetsAt === "number" && w.resetsAt > 0) win.resets_at = w.resetsAt;
      // A window that says nothing (no utilization above zero and no reset) is a scrubbed or fresh account's, not a reading.
      if (!(win.used_fraction > 0) && win.resets_at === undefined) continue;
      windows.push(win);
    }
  }
  if (windows.length > 0) c.ev.push({ name: "plan_limits", windows });
}

// From the vendor's documentation; no recorded run has shown it yet.
function readPermissionDenied(c) {
  c.ev.push({ name: "refusal", tool: c.o.tool_name || "" });
}

function readAssistant(c) {
  const { s, o, ev, host, caller } = c;
  // A subagent's own line names the model it runs on.
  if (host && caller && s.tasks[caller] && o.message && typeof o.message.model === "string" && !s.tasks[caller].model) {
    s.tasks[caller].model = o.message.model;
  }
  for (const b of (o.message && o.message.content) || []) {
    // The call that starts a subagent stays open until its result comes back.
    if (b.type === "tool_use") ev.push({ name: "tool_seen", call_id: b.id, tool: b.name, caller,
                                          spawn: START_TOOLS.indexOf(b.name) >= 0 ? true : "" });
    // A start of a subagent shown on the stream is starting until its task starts or its start is answered (a
    // refused start): an interrupt meanwhile would end it with the host's turn.
    if (host && b.type === "tool_use" && START_TOOLS.indexOf(b.name) >= 0 && typeof b.id === "string" && b.id) {
      s.starting[b.id] = true;
    }
    if (b.type === "text" && caller) ev.push({ name: "reply_delta", text: b.text, caller });
  }
}

function readUser(c) {
  const { s, o, ev, host, caller } = c;
  const result = isObject(o.tool_use_result) ? o.tool_use_result : null;
  if (host && result && typeof result.agentId === "string" && s.tasks[result.agentId]) {
    // A start's result names the model its subagent runs on, and a foreground start's result the usage of its last
    // model call, used only when no result carries the subagent's share.
    const t = s.tasks[result.agentId];
    if (typeof result.resolvedModel === "string" && result.resolvedModel) t.model = result.resolvedModel;
    if (isObject(result.usage)) t.fallback = result.usage;
  }
  const content = o.message && Array.isArray(o.message.content) ? o.message.content : [];
  for (const b of content) {
    if (b.type !== "tool_result") continue;
    // A start answered (refused, or its result came) is no longer starting.
    if (host) delete s.starting[b.tool_use_id];
    const held = host ? s.held[b.tool_use_id] : null;
    if (held && held.ended) {
      delete s.held[b.tool_use_id];
    } else if (held) {
      // A background start's acknowledgement: its call ends when its subagent does.
      held.launched = true;
      continue;
    }
    ev.push({ name: "tool_done", call_id: b.tool_use_id, caller });
  }
}

// Every start of a subagent still unanswered when a host turn's result arrives ended with that turn: each is told done, so the
// turn that made it can end, and none is starting any more.
function endStarts(s, ev) {
  for (const id of Object.keys(s.starting)) ev.push({ name: "tool_done", call_id: id, caller: "" });
  s.starting = {};
}

// The filter stop a result line reports by its structured fields, as the filtered event's fields {text, detail}, or
// null when it reports none: a stop_reason of "refusal", or stop details naming a category. The text is the details'
// explanation (or, on an error result, the result's own words); the detail names the category.
function filterStopOf(o) {
  const details = isObject(o.stop_details) ? o.stop_details : (isObject(o.stopDetails) ? o.stopDetails : null);
  const category = details !== null ? text(details.category) : "";
  if (o.stop_reason !== "refusal" && category === "") return null;
  const explanation = details !== null ? text(details.explanation) : "";
  return { text: explanation !== "" ? explanation : (o.is_error === true ? text(o.result) : ""),
           detail: category !== "" ? "category=" + category : "" };
}

function readResult(c) {
  const { s, o, ev, host } = c;
  const origin = isObject(o.origin) ? o.origin : null;
  // A turn the CLI began on a subagent's end, with no message of Beethoven's in it, answers no one: it gives no reply,
  // its tokens are the host's own, and its end is the host's own (it ends no one's turn, and tells Beethoven the host
  // is free, so a message held behind it is written).
  const notified = host && origin !== null && Object.keys(origin).some((k) => origin[k] === TASK_NOTIFICATION);
  const unasked = notified && s.asked !== true;
  // The same turn, ended while a message of Beethoven's was written and waiting: the CLI began the turn on the
  // subagent's end, not on the message, so its end is not the end of the message's turn. Whether the CLI then gives the
  // message a turn of its own or had taken it into this one is not recorded; the library is told the turn was the
  // CLI's own doing and keeps the message's request alive either way.
  const begun = notified && s.asked === true;
  if (host) {
    settleShares(s, o, ev);
    s.in_turn = false;
    s.asked = false;
    // A start still unanswered when its turn ends (the turn failed or was interrupted first) ended with that turn: it
    // is no longer starting, so a later stop interrupts the host's turn again.
    endStarts(s, ev);
  }
  const cost = costShare(s, o);
  if (unasked) {
    ev.push(Object.assign({ name: "usage", host_own: true, cost_usd: cost }, usageOf(o.usage || {})));
    ev.push({ name: "turn_end", host_own: true });
    return;
  }
  if (begun) {
    ev.push(Object.assign({ name: "usage", host_own: true, cost_usd: cost }, usageOf(o.usage || {})));
    ev.push({ name: "turn_end", host_begun: true });
    return;
  }
  // A usage-limit result is from the vendor's documentation; no recorded run has shown it yet.
  if (o.is_error && o.subtype === "usage_limit") ev.push({ name: "limit", which: "usage" });
  // A failure is an is_error result whatever its subtype; the recorded one says "success" with an
  // api_error_status. That a rejected login is an authentication_failed subtype or a 401 is from
  // the documentation; no recorded run has shown it yet.
  // The provider's own filter stopped the turn, by the result's structured fields: the words that came before it (on a
  // result that is no error) stay as the cut text, and the stop is the library's filtered event.
  const stop = filterStopOf(o);
  if (stop !== null) {
    if (!o.is_error && o.result) ev.push({ name: "reply", text: o.result });
    ev.push({ name: "filtered", text: stop.text, detail: stop.detail });
  } else if (o.is_error) {
    ev.push({ name: "error", text: o.result || "",
              auth: o.subtype === "authentication_failed" || o.api_error_status === 401 });
  } else {
    ev.push({ name: "reply", text: o.result || "" });
  }
  // input: every input token the call was charged for, cached or not; cached: the reads from the cache alone.
  // A field the result does not carry stays undefined, so it is left out of the event rather than sent as 0.
  // cost_usd is this result's own share of the cost the CLI reports (costShare); a subscription run reports one too,
  // and it is recorded as reported by the CLI, never as a bill.
  ev.push(Object.assign({ name: "usage", cost_usd: cost }, usageOf(o.usage || {})));
  ev.push({ name: "turn_end" });
}

function readStreamEvent({ o, ev, host, caller }) {
  const inner = isObject(o.event) ? o.event : null;
  if (!inner || inner.type !== "content_block_delta" || !isObject(inner.delta)) return;
  if (inner.delta.type === "thinking_delta") {
    const one = { name: "heartbeat", what: "thinking", detail: "" };
    if (host && caller) one.call = caller;
    ev.push(one);
  }
}

const LINE_READERS = {
  "system/init": readInit, "system/api_retry": readApiRetry, "system/permission_denied": readPermissionDenied,
  rate_limit_event: readRateLimit, stream_event: readStreamEvent, assistant: readAssistant, user: readUser, result: readResult,
};

export function cliLine(m) {
  const s = m.state, ev = [];
  let o;
  try { o = JSON.parse(m.line); } catch (e) { return { events: [], state: s }; }   // a non-JSON line is not an event
  if (o === null || typeof o !== "object") return { events: [], state: s };
  const host = !!s && s.mode === "mcp";
  if (host) {
    s.tasks = isObject(s.tasks) ? s.tasks : {};
    s.held = isObject(s.held) ? s.held : {};
    s.starting = isObject(s.starting) ? s.starting : {};
    if (hostLine(s, o, ev)) return { events: ev, state: s };
  }
  // A subagent's lines name it by agent_id, the name its hook inputs carry: one caller to the hook and the stream.
  const caller = o.agent_id || "";
  const read = lookup(LINE_READERS, o.type === "system" ? "system/" + o.subtype : o.type);
  if (read !== undefined) read({ s, o, ev, host, caller });
  return { events: ev, state: s };
}

// An answer that is not a JSON object says nothing about the login, in or out: it carries no logged_in member, which the
// library reads as a status it could not read, and brings the routes unchecked (not logged out).
export function cliStatus(m) {
  let o;
  try { o = JSON.parse(m.stdout); } catch (e) { return { method: "unreadable" }; }
  if (o === null || typeof o !== "object") return { method: "unreadable" };
  const method = typeof o.authMethod === "string" ? o.authMethod : "none";
  const status = { logged_in: o.loggedIn !== false && method !== "none", method,
                   subscription: method === "claude.ai" || method === "oauth_token" };
  // The plan the account holds, in the CLI's own word (subscriptionType); the library compares it with the plan table.
  if (typeof o.subscriptionType === "string" && o.subscriptionType !== "") status.plan = o.subscriptionType;
  return status;
}

// The host session's stop: the CLI's interrupt ends the host's turn, and every background subagent with it, so it is
// written only while no subagent runs or is starting (its start shown on the stream, its task not started yet); while
// one does, nothing is written and the host refuses the stopped agent's later calls. The process is never killed for one
// agent's stop. Every other mode has no recorded interrupt, so a stop kills its process.
export function cliStop(m) {
  if ((m.state || {}).mode !== "mcp") return { kill: true, stdin_lines: [], rpc: [], state: m.state };
  const s = Object.assign({}, m.state || {});
  const tasks = isObject(s.tasks) ? s.tasks : {};
  const starting = isObject(s.starting) ? s.starting : {};
  const running = Object.keys(tasks).some((id) => !tasks[id].ended) || Object.keys(starting).length > 0;
  if (running) return { kill: false, stdin_lines: [], rpc: [], state: s };
  s.stops = num(s.stops) + 1;
  const line = JSON.stringify({ type: "control_request", request_id: "bvn-stop-" + s.stops, request: { subtype: "interrupt" } });
  return { kill: false, stdin_lines: [line], rpc: [], state: s };
}

// The vendor's install command, by platform: the installer script run by the shell that fits the platform. Windows
// runs the PowerShell installer by its full path with the profile skipped and the execution policy bypassed; any other
// platform pipes the shell installer into bash.
const INSTALLERS = {
  windows: () => ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
                  "-Command", "irm https://claude.ai/install.ps1 | iex"],
  posix: () => ["/bin/sh", "-c", "curl -fsSL https://claude.ai/install.sh | bash"],
};

export function installArgv(m) {
  const platform = isObject(m) && m.platform === "windows" ? "windows" : "posix";
  return { argv: INSTALLERS[platform]() };
}

/** The version a program's version command printed: the first dotted number of its output, which is the version in
 *  every form the vendors print it ("codex-cli 0.170.0", "grok 1.0.89 (28be5bb1bf65) [stable]", "2.1.328 (Claude Code)"). */
export function cliVersion(m) {
  const found = /\d+\.\d+\.\d+/.exec(m && typeof m.stdout === "string" ? m.stdout : "");
  return { version: found === null ? "" : found[0] };
}
