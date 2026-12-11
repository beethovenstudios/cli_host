// Fixture: the translator of a vendor plugin that cli_host runs. Its members echo.
//
// The eleven cli exports each answer {export: <name>, echo: <argument>} unless the
// argument has the form a bridge sends, in which case the export answers as a
// small real translation would:
//   cliStart({mode, request}): files holds system.md with the request's
//     system_prompt, the one stdin line is the request's opening, and state is
//     {n: 0}; an opening of "!throw" makes the export throw.
//     A second file, request.json, holds the request as the plugin received it, so a case can
//     read back the messages, the transcript, the model and the effort. Every text in it is
//     written as \uXXXX escapes, which a JSON reader turns back into the text; so the
//     prompt text never appears literally in a file of a mode that carries it on stdin. The
//     opening is left out of it.
//     On the server and mcp modes the start writes no stdin line: the server waits for a call.
//   cliOpen({mode, state, call, request}): one stdin line, the JSON object
//     {"open": <call>, "text": <the request's opening>}, no files, and state {n: 0}. A server that
//     answers it names the call in every event it writes.
//   cliSend({state, call, text}): one stdin line, the text, and state
//     {n: state.n + 1}.
//   cliStop({state, call}): one stdin line, the JSON object {"stop": <call>}, no kill, and the state
//     unchanged; any other argument is echoed.
//   cliInstall({mode, request}): the install step that fills the kept folder: the arguments "--json" and the
//     request's kept_dir, the file seed.txt holding "seeded", no stdin line, stdin closed; a request with no
//     kept_dir gets no arguments and no file.
//   cliLine({state, line}): a line that is a JSON object holding an "events" list answers
//     those events with the state unchanged, as a small real reader would; any other line
//     is echoed.
//   cliStatus({stdout, exit_code}): a stdout holding a JSON object with logged_in, subscription
//     and method answers those three; any other argument is echoed.
//   cliUsage({stdout, exit_code}): a stdout holding a JSON object with a "windows" list answers {windows}, each
//     window as the CLI printed it ({label, used, cap, used_fraction, resets_at}); any other argument is echoed.
//   cliModels({stdout, exit_code}): a stdout holding a JSON object with a "models" list answers {models}, the list
//     as the CLI printed it; any other argument is echoed.
//   cliHook({state, input}): throws when input.trigger is "throw"; an input with a tool_name
//     ({tool_name, tool_input, tool_use_id, agent_id}) comes back as the generic call with Beethoven's
//     own tool and arguments for Read, Write, Edit, Bash and Grep; a tool named mcp__bvn__<tool>, a tool of
//     Beethoven's MCP server, comes back with <tool> as the server's name for the tool (served); any other input comes back as the call.
//   cliHook with input {event: "context"} is the turn's context hook: the generic call {hook: "context"}; with
//     input {event: "after_tool", tool_use_id} it is the call {hook: "after_tool", call_id: tool_use_id}.
//   cliHookReply({decision}) of a context or after_tool hook comes back as {stdout, exit_code 0}, the stdout the
//     JSON {context: <the decision's context_text>}.
//   cliHookReply({decision}): a decision of a tool hook comes back as {stdout, exit_code}, the stdout the
//     JSON {allow, args, reason}, exit code 0 allowed and 2 denied; any other argument is echoed.
//   installArgv({platform}): the made-up program's install command, {argv}: ["echo_cli_setup.exe", "--quiet"] on
//     "windows", ["echo_cli_setup", "--quiet"] on any other platform.
// A server mode that frames in JSON-RPC is told so by the request's server_name being "jsonrpc"
// (the manifest's mode names are fixed, so a case marks the mode's framing in the facts it hands
// the pool and names it here). Then the exports speak in rpc, never in stdin lines:
//   cliStart answers rpc [{method: "initialized"}], a notification (no tag, so no answer is awaited);
//   cliOpen answers rpc [{tag: "open:<call>", method: "session/open", params: {call, text}}], a
//     request: C++ numbers it, and its response comes back to cliLine as a message holding the
//     response's members and the plugin's tag;
//   cliLine({state, message}) reads that message:
//     - a response tagged "open:<call>" answers a reply event of its result's text and a turn_end,
//       each naming the call;
//     - a request from the CLI (a method and an id) is answered by reply {result: {allow: true,
//       what: <params.what>}}, which C++ sends with the request's own id;
//     - a "progress" notification answers a reply event naming params.call, whatever call that is;
//     - anything else answers nothing.
// Two triggers drive the failure modes without the bridge form:
//   cliLine with {line: "spin"} loops in JS and never returns on its own, so
//     only the export's deadline ends the call;
//   cliSend with {text: "throw"} and no state throws.
//   cliLine with {line: "throw"} throws.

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
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).map(function (key) {
      return escapedJson(key) + ":" + escapedJson(value[key]);
    }).join(",") + "}";
  }
  return JSON.stringify(value);
}

function withoutOpening(request) {
  const copy = Object.assign({}, request);
  delete copy.opening;
  return copy;
}

function isObject(value) {
  return value !== null && typeof value === "object";
}

export function cliStart(params) {
  if (isObject(params) && isObject(params.request)) {
    const request = params.request;
    if (request.opening === "!throw") {
      throw new Error("hosted_echo_no_update: asked to throw");
    }
    const framedInRpc = request.server_name === "jsonrpc";
    return {
      args: [],
      env_set: {},
      env_unset: [],
      rpc: framedInRpc ? [{ method: "initialized", params: {} }] : [],
      files: [
        { path: "system.md", text: request.system_prompt || "" },
        { path: "request.json", text: escapedJson(withoutOpening(request)) },
      ],
      stdin_lines: params.mode === "server" || params.mode === "mcp" || framedInRpc ? [] : [request.opening || ""],
      close_stdin: false,
      state: { n: 0 },
    };
  }
  return answer("cliStart", params);
}

export function cliOpen(params) {
  if (isObject(params) && isObject(params.request) && typeof params.call === "string" &&
      params.request.server_name === "jsonrpc") {
    return {
      rpc: [{
        tag: "open:" + params.call,
        method: "session/open",
        params: { call: params.call, text: params.request.opening || "" },
      }],
      stdin_lines: [],
      state: { n: 0 },
    };
  }
  if (isObject(params) && isObject(params.request) && typeof params.call === "string") {
    return {
      args: [],
      env_set: {},
      env_unset: [],
      files: [],
      stdin_lines: [JSON.stringify({ open: params.call, text: params.request.opening || "" })],
      close_stdin: false,
      state: { n: 0 },
    };
  }
  return answer("cliOpen", params);
}

export function cliSend(params) {
  if (isObject(params) && params.text === "throw" && !isObject(params.state)) {
    throw new Error("hosted_echo_no_update: asked to throw");
  }
  if (isObject(params) && isObject(params.state) && typeof params.text === "string") {
    return { stdin_lines: [params.text], rpc: [], state: { n: params.state.n + 1 } };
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

// cliLine over a parsed JSON-RPC message (see the header comment).
function rpcMessage(params) {
  const message = params.message;
  const none = { events: [], stdin_lines: [], rpc: [], state: params.state };
  if (typeof message.method === "string") {
    const body = isObject(message.params) ? message.params : {};
    if (message.id !== undefined && message.id !== null) {
      return Object.assign({}, none, { reply: { result: { allow: true, what: body.what } } });
    }
    if (message.method === "progress") {
      return Object.assign({}, none, { events: [{ name: "reply", text: body.text, call: body.call }] });
    }
    return none;
  }
  if (typeof message.tag === "string" && message.tag.indexOf("open:") === 0 && isObject(message.result)) {
    const call = message.tag.slice(5);
    return Object.assign({}, none, {
      events: [{ name: "reply", text: message.result.text, call: call }, { name: "turn_end", call: call }],
    });
  }
  return none;
}

export function cliLine(params) {
  if (isObject(params) && isObject(params.message)) {
    return rpcMessage(params);
  }
  if (isObject(params) && params.line === "throw") {
    throw new Error("hosted_echo_no_update: asked to throw");
  }
  if (isObject(params) && params.line === "spin") {
    for (;;) {
    }
  }
  if (isObject(params)) {
    const events = parsedEvents(params.line);
    if (events !== null) {
      return { events: events, stdin_lines: [], rpc: [], state: params.state };
    }
  }
  return answer("cliLine", params);
}

// A vendor hook input {tool_name, tool_input, tool_use_id, agent_id} as the generic call: Beethoven's own
// tool and arguments for the tools it serves, and the argument a rewrite replaces.
function genericCall(input) {
  const args = isObject(input.tool_input) ? input.tool_input : {};
  const call = {
    hook: "tool",
    tool: input.tool_name,
    served_tool: "",
    served_args: {},
    rewrite_key: "",
    args: args,
    call_id: typeof input.tool_use_id === "string" ? input.tool_use_id : "",
    caller: typeof input.agent_id === "string" ? input.agent_id : "",
  };
  if (input.tool_name === "Read") {
    call.served_tool = "read_file";
    call.served_args = { path: args.file_path };
    call.rewrite_key = "file_path";
  } else if (input.tool_name === "Write") {
    call.served_tool = "create_file";
    call.served_args = { path: args.file_path, text: args.content };
    call.rewrite_key = "file_path";
  } else if (input.tool_name === "Edit") {
    call.served_tool = "replace_text";
    call.served_args = { path: args.file_path, old: args.old_string, new: args.new_string, all: false };
    call.rewrite_key = "file_path";
  } else if (input.tool_name === "Bash") {
    call.served_tool = "run";
    call.served_args = { line: args.command, cwd: "" };
    call.rewrite_key = "command";
  } else if (input.tool_name === "Grep") {
    call.served_tool = "search";
    call.served_args = { text: args.pattern, path: "" };
    call.rewrite_key = "path";
  } else if (typeof input.tool_name === "string" && input.tool_name.indexOf("mcp__bvn__") === 0) {
    call.served = input.tool_name.slice("mcp__bvn__".length);
  }
  return call;
}

export function cliHook(params) {
  if (isObject(params) && isObject(params.input)) {
    if (params.input.trigger === "throw") {
      throw new Error("hosted_echo_no_update: asked to throw");
    }
    if (params.input.event === "context") {
      return { call: { hook: "context", tool: "", served_tool: "", served_args: {}, rewrite_key: "", args: {}, call_id: "", caller: "" } };
    }
    if (params.input.event === "after_tool") {
      const id = typeof params.input.tool_use_id === "string" ? params.input.tool_use_id : "";
      return { call: { hook: "after_tool", tool: "", served_tool: "", served_args: {}, rewrite_key: "", args: {}, call_id: id, caller: "" } };
    }
    if (typeof params.input.tool_name === "string") {
      return { call: genericCall(params.input) };
    }
    return { call: { tool: "echo", served: "echo", spawn: "", caller: "", call_id: "c1", args: params.input } };
  }
  return answer("cliHook", params);
}

// cliHookReply({decision}): a tool decision comes back as the stdout the made-up CLI reads, the JSON
// {allow, args, reason}, with exit code 0 when allowed and 2 when denied; any other argument is echoed.
export function cliHookReply(params) {
  // A permission request the CLI brought: the decision comes back as the reply written under the request's id.
  if (isObject(params) && isObject(params.decision) && params.decision.hook === "permission") {
    const decision = params.decision;
    return { reply: { result: { allow: decision.allow === true, reason: decision.reason } }, exit_code: 0 };
  }
  if (isObject(params) && isObject(params.decision) &&
      (params.decision.hook === "context" || params.decision.hook === "after_tool")) {
    return { stdout: JSON.stringify({ context: params.decision.context_text || "" }), exit_code: 0 };
  }
  if (isObject(params) && isObject(params.decision) && params.decision.hook === "tool") {
    const decision = params.decision;
    const printed = { allow: decision.allow === true, args: decision.args, reason: decision.reason };
    return { stdout: JSON.stringify(printed), exit_code: decision.allow === true ? 0 : 2 };
  }
  return answer("cliHookReply", params);
}
// cliVersion({stdout}): the version is the last word of the first line a version command printed ("shared_cli 2.0.1" is
// 2.0.1); a stdout with no word answers {version: ""}.
export function cliVersion(params) {
  const out = isObject(params) && typeof params.stdout === "string" ? params.stdout : "";
  const words = out.split(/\r?\n/)[0].trim().split(/\s+/);
  return { version: words[words.length - 1] };
}

// cliStatus({stdout, exit_code}): a stdout that is a JSON object holding logged_in,
// subscription and method answers those, and plan when it holds one, as a small real reader would;
// any other argument is echoed.
export function cliStatus(params) {
  if (isObject(params) && typeof params.stdout === "string") {
    let parsed = null;
    try {
      parsed = JSON.parse(params.stdout);
    } catch (failure) {
      parsed = null;
    }
    if (isObject(parsed)) {
      const reading = {
        logged_in: parsed.logged_in === true,
        subscription: parsed.subscription === true,
        method: typeof parsed.method === "string" ? parsed.method : "",
      };
      // A status that names the plan the login holds says it in a word of its own.
      if (typeof parsed.plan === "string") {
        reading.plan = parsed.plan;
      }
      return reading;
    }
  }
  return answer("cliStatus", params);
}
// cliModels({stdout, exit_code}): a stdout that is a JSON object holding a "models" list answers {models} as a small
// real reader would; any other argument is echoed.
export function cliModels(params) {
  if (isObject(params) && typeof params.stdout === "string") {
    let parsed = null;
    try {
      parsed = JSON.parse(params.stdout);
    } catch (failure) {
      parsed = null;
    }
    if (isObject(parsed) && Array.isArray(parsed.models)) {
      return { models: parsed.models };
    }
  }
  return answer("cliModels", params);
}
export function cliInstall(params) {
  if (isObject(params) && isObject(params.request)) {
    const kept = typeof params.request.kept_dir === "string" ? params.request.kept_dir : "";
    return {
      args: kept ? ["--json", kept] : [],
      env_set: {},
      env_unset: [],
      files: kept ? [{ path: "seed.txt", text: "seeded" }] : [],
      stdin_lines: [],
      rpc: [],
      close_stdin: true,
    };
  }
  return answer("cliInstall", params);
}
export function cliStop(params) {
  if (isObject(params) && isObject(params.state) && typeof params.call === "string") {
    return { stdin_lines: [JSON.stringify({ stop: params.call })], rpc: [], kill: false, state: params.state };
  }
  return answer("cliStop", params);
}
export function cliUsage(params) {
  if (isObject(params) && typeof params.stdout === "string") {
    let parsed = null;
    try {
      parsed = JSON.parse(params.stdout);
    } catch (failure) {
      parsed = null;
    }
    if (isObject(parsed) && Array.isArray(parsed.windows)) {
      return { windows: parsed.windows };
    }
  }
  return answer("cliUsage", params);
}
export function installArgv(params) {
  const platform = isObject(params) && typeof params.platform === "string" ? params.platform : "";
  return { argv: [platform === "windows" ? "echo_cli_setup.exe" : "echo_cli_setup", "--quiet"] };
}
