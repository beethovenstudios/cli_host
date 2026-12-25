// Fixture: the translator of a vendor whose one server process carries many sessions at once, and a host session
// among them for an agent whose fixed field differs from the process's (cli.json's process block).
//
// The made-up server reads one JSON object per stdin line and writes events naming the call they belong to:
//   cliStart({mode, request}): no stdin line (the server waits for a session), files system.md and request.json
//     (the request as received, every text written as \uXXXX escapes), state {n: 0}.
//   cliOpen({mode, state, call, request}): one stdin line, the JSON object
//     {"open": <call>, "text": <the request's opening>, "mode": <the request's mode>, "model": <the request's model>,
//      "host": <true when the request carries subagent definitions>, "dir": <the request's dir, "" when it has none>,
//      "relay": <the request's relay, left out when it has none>}, and the state unchanged.
//     A session opened with definitions is the server's host session: its later messages ask it to start subagents.
//   cliSend({mode, state, call, text}): one stdin line, the JSON object {"send": <call>, "text": <text>}. The first
//     text that holds REFUSE-SEND makes cliSend throw.
//   cliOpen also returns the file .bvn/context_hook (MARK) when the request's opening holds MARKED.
//   cliStop({mode, state, call}): one stdin line, the JSON object {"stop": <call>}, no kill.
//   cliLine({state, line}): a line that is a JSON object holding an "events" list answers those events with the
//     state unchanged; any other line answers nothing.
//   cliHook({state, input}): a vendor input {tool_name, tool_input, tool_use_id, agent_id} as the generic call:
//     Spawn is a start of a subagent (spawn: tool_input.subagent_type, spawn_prompt: tool_input.prompt), Grep is
//     Beethoven's search tool. The input {event: "context", agent_id} is the turn's context hook: the call
//     {hook: "context", caller: agent_id}. A tool input's string mcp_server rides the call as its own.
//   cliHookReply({decision}): a tool decision comes back as the stdout the made-up server reads, the JSON
//     {allow, input, reason}, exit code 0 allowed and 2 denied. The decision's args are the tool's new input; when
//     they name an agent ({agent, prompt, description, background}, Beethoven's own words for a start of a
//     subagent), the input is written in the server's own words:
//     {subagent_type: agent, prompt, description, run_in_background: background}.
//   cliStatus, cliModels, cliUsage answer {export: <name>, echo: <argument>}.
//   installArgv({platform}): the made-up program's install command, {argv}: ["shared_cli_setup.exe", "--quiet"] on
//     "windows", ["shared_cli_setup", "--quiet"] on any other platform.

import { callOf } from "plugin:cli_host/lib/tools.js";

function isObject(value) {
  return value !== null && typeof value === "object";
}

function answer(name, params) {
  return { export: name, echo: params };
}

// JSON text for value with every character of every string written as a \uXXXX escape.
function escapedJson(value) {
  if (typeof value === "string") {
    let out = '"';
    for (let i = 0; i < value.length; i++) {
      out += "\\u" + ("0000" + value.charCodeAt(i).toString(16)).slice(-4);
    }
    return out + '"';
  }
  if (Array.isArray(value)) {
    return "[" + value.map(escapedJson).join(",") + "]";
  }
  if (isObject(value)) {
    return "{" + Object.keys(value).map(function (key) {
      return escapedJson(key) + ":" + escapedJson(value[key]);
    }).join(",") + "}";
  }
  return JSON.stringify(value);
}

function noLines(state) {
  return { args: [], env_set: {}, env_unset: [], files: [], stdin_lines: [], rpc: [], close_stdin: false, state: state };
}

export function cliStart(params) {
  if (isObject(params) && isObject(params.request)) {
    const request = params.request;
    const plan = noLines({ n: 0 });
    plan.files = [
      { path: "system.md", text: request.system_prompt || "" },
      { path: "request.json", text: escapedJson(request) },
    ];
    return plan;
  }
  return answer("cliStart", params);
}

export function cliOpen(params) {
  if (isObject(params) && isObject(params.request) && typeof params.call === "string") {
    const request = params.request;
    const host = Array.isArray(request.subagents) && request.subagents.length > 0;
    const plan = noLines(isObject(params.state) ? params.state : { n: 0 });
    const line = {
      open: params.call,
      text: request.opening || "",
      transcript: typeof request.transcript === "string" ? request.transcript : "",
      mode: request.mode || "",
      model: request.model || "",
      host: host,
      dir: typeof request.dir === "string" ? request.dir : "",
    };
    if (isObject(request.relay)) {
      line.relay = request.relay;
    }
    plan.stdin_lines = [JSON.stringify(line)];
    // An opening that holds MARKED also asks for a file under the session's working directory.
    if (typeof request.opening === "string" && request.opening.indexOf("MARKED") >= 0) {
      plan.files = [{ path: ".bvn/context_hook", text: "MARK\n" }];
    }
    return plan;
  }
  return answer("cliOpen", params);
}

// Whether the send refused by text has been refused already: a text holding REFUSE-SEND throws the first time only.
let sendRefused = false;

export function cliSend(params) {
  if (isObject(params) && typeof params.call === "string" && isObject(params.order)) {
    // An order is a send of its own, as a mod reads it.
    const plan = noLines(isObject(params.state) ? params.state : { n: 0 });
    plan.stdin_lines = [JSON.stringify({ send: params.call, text: "bvn-order:" + JSON.stringify(params.order) })];
    return plan;
  }
  if (isObject(params) && typeof params.call === "string" && typeof params.text === "string") {
    if (!sendRefused && params.text.indexOf("REFUSE-SEND") >= 0) {
      sendRefused = true;
      throw new Error("hosted_echo_shared: asked to refuse a send");
    }
    const plan = noLines(isObject(params.state) ? params.state : { n: 0 });
    plan.stdin_lines = [JSON.stringify({ send: params.call, text: params.text })];
    return plan;
  }
  return answer("cliSend", params);
}

function parsedEvents(line) {
  if (typeof line !== "string" || line.charAt(0) !== "{") {
    return null;
  }
  try {
    const parsed = JSON.parse(line);
    return isObject(parsed) && Array.isArray(parsed.events) ? parsed.events : null;
  } catch (failure) {
    return null;
  }
}

export function cliLine(params) {
  const state = isObject(params) ? params.state : null;
  const events = isObject(params) ? parsedEvents(params.line) : null;
  return { events: events === null ? [] : events, stdin_lines: [], rpc: [], state: state };
}

// The tool Beethoven serves a vendor tool as, and its served arguments, come from the facts' tool entry (the shared library's
// filler) for any tool other than the two the fixture fills by hand.
function genericCall(input, toolFacts) {
  const args = isObject(input.tool_input) ? input.tool_input : {};
  const call = {
    hook: "tool",
    tool: input.tool_name,
    spawn: "",
    served_tool: "",
    served_args: {},
    rewrite_key: "",
    args: args,
    call_id: typeof input.tool_use_id === "string" ? input.tool_use_id : "",
    caller: typeof input.agent_id === "string" ? input.agent_id : "",
  };
  if (input.tool_name === "Spawn") {
    call.spawn = typeof args.subagent_type === "string" ? args.subagent_type : "";
    call.spawn_prompt = typeof args.prompt === "string" ? args.prompt : "";
  } else if (input.tool_name === "Grep") {
    call.served_tool = "search";
    call.served_args = { text: typeof args.pattern === "string" ? args.pattern : "", path: "" };
  }
  if (input.tool_name !== "Spawn" && input.tool_name !== "Grep") {
    const filled = callOf(input.tool_name, args, toolFacts);
    if (filled !== null) {
      Object.assign(call, filled);
    }
  }
  if (typeof input.mcp_server === "string") {
    call.mcp_server = input.mcp_server;
  }
  return call;
}

export function cliHook(params) {
  if (isObject(params) && isObject(params.input) && params.input.event === "context") {
    return { call: { hook: "context", caller: typeof params.input.agent_id === "string" ? params.input.agent_id : "" } };
  }
  if (isObject(params) && isObject(params.input) && typeof params.input.tool_name === "string") {
    return { call: genericCall(params.input, params.facts) };
  }
  return answer("cliHook", params);
}

// The tool's new input in the made-up server's words (see the header comment).
function inputOf(args) {
  if (isObject(args) && typeof args.agent === "string") {
    return {
      subagent_type: args.agent,
      prompt: typeof args.prompt === "string" ? args.prompt : "",
      description: typeof args.description === "string" ? args.description : "",
      run_in_background: args.background === true,
    };
  }
  return isObject(args) ? args : {};
}

export function cliHookReply(params) {
  if (isObject(params) && isObject(params.decision)) {
    const decision = params.decision;
    const printed = { allow: decision.allow === true, input: inputOf(decision.args), reason: decision.reason || "" };
    return { stdout: JSON.stringify(printed), exit_code: decision.allow === true ? 0 : 2 };
  }
  return answer("cliHookReply", params);
}

export function cliStop(params) {
  if (isObject(params) && typeof params.call === "string") {
    return { stdin_lines: [JSON.stringify({ stop: params.call })], rpc: [], kill: false, state: params.state };
  }
  return answer("cliStop", params);
}

// cliVersion({stdout}): the version is the last word of the first line a version command printed ("shared_cli 2.0.1" is
// 2.0.1); a stdout with no word answers {version: ""}.
export function cliVersion(params) {
  const out = isObject(params) && typeof params.stdout === "string" ? params.stdout : "";
  const words = out.split(/\r?\n/)[0].trim().split(/\s+/);
  return { version: words[words.length - 1] };
}

export function cliStatus(params) { return answer("cliStatus", params); }
export function cliModels(params) { return answer("cliModels", params); }
export function cliUsage(params) { return answer("cliUsage", params); }

export function installArgv(params) {
  const platform = isObject(params) && typeof params.platform === "string" ? params.platform : "";
  return { argv: [platform === "windows" ? "shared_cli_setup.exe" : "shared_cli_setup", "--quiet"] };
}
