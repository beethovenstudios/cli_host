// Fixture: the translator of a vendor whose one server process carries many sessions and whose plans the text of a call
// can script (a transcript opening is read at its last user message). A call whose text is not a JSON object behaves like the plain server fixture; a call whose text is a JSON
// object (the script) says what the vendor answers for that call.
//
// The made-up server reads one JSON object per stdin line and writes events naming the call they belong to, or, when the
// mode is framed in JSON-RPC (cli.json says so: modes.server.framing), JSON-RPC messages.
//
//   cliStart({mode, request}): files system.md; state {n: 0, scripts: {}}. On a JSON-RPC mode the plan's rpc is the
//     notification [{method: "initialized"}], which awaits no answer, followed by the script's start_rpc when the
//     call that starts the process gives one.
//   cliOpen({mode, state, call, request}): the call's text is request.opening.
//     - The script keys: text (the text the open carries, the opening itself when absent), rpc (the open's rpc, written
//       as the script gives it, whatever its type), lines (the open's stdin lines), stop (see cliStop).
//     - A script with rpc or lines writes exactly those.
//     - Otherwise, on a JSON-RPC mode the open is the request [{tag: "open:<call>", method: "session/open",
//       params: {call, text}}], and on a lines mode the one stdin line {"open": <call>, "text": <text>}.
//     The script is kept in the state under the call.
//   cliSend({mode, state, call, text}): one stdin line, {"send": <call>, "text": <text>}.
//   cliStop({mode, state, call}): the call's script key stop is {rpc, kill}: its rpc is written when it holds one and
//     the stdin line {"stop": <call>} otherwise; kill is the plan's kill.
//   cliLine({mode, state, line}): a line that is a JSON object holding an "events" list answers those events.
//   cliLine({mode, state, message}): a JSON-RPC message.
//     - A response (it holds the plugin's tag) is told to the process as the stdin line {"saw_tag": <tag>}; a tag
//       "open:<call>" with a result holding a text also answers a reply of that text and a turn_end for the call.
//     - A request of the CLI (a method and an id) is answered by the reply {result: {allow: true, what: params.what}}.
//     - The notification "progress" answers a reply event naming params.call; the notification "ping" is told to the
//       process as the stdin line {"saw": "ping"}. Any other message answers nothing.
//   State echo: cliOpen keeps the call it opened in the state as `opened`; a line that is a JSON object holding a string
//     "mark" keeps it as `read` and answers the stdin line {"after_read": <mark>}.
//   cliStart also returns .agents/hooks.json ("HOOKS-TEXT") and .agents/agents/coordinator.md ("COORDINATOR-TEXT") when the facts name
//     .agents among their settings_folders.
//   A request of the CLI whose method is session/request_permission answers a permission event of the request's
//     params.fields and no reply; cliHookReply words the decision of a permission as
//     {reply: {result: {allow, reason, request}}}, request being the request the reply was given (left out when none).
//   cliHook({state, input}): a vendor input {tool_name, tool_input, tool_use_id, agent_id} as the generic call: Spawn is
//     a start of a subagent, Grep is Beethoven's search tool and carries the state it was read with as served_args.saw_state.
//     A Grep input holding a string hook_moment (the word the host passes for the hook's moment) carries it as served_args.saw_moment.
//     The input {event: "context", agent_id} is the turn's context hook: the call {hook: "context", caller: agent_id}.
//     A tool input's string refusal and mcp_server ride the call as its own. A tool input whose learn is an object
//     answers the state it was read with, learn laid over it, as what the hook learned.
//     Any other argument is answered {export: <name>, echo: <argument>}, as cliStatus, cliModels and cliUsage answer.
//   cliHookReply({state, decision}): a tool decision comes back as the stdout {allow, input, reason, rewrite_key,
//     saw_state}, exit code 0 allowed and 2 denied: rewrite_key is the decision's ("" when it names none) and saw_state
//     the state the reply was given ({} when none).
//   installArgv({platform}): the made-up program's install command, {argv}: ["scripted_cli_setup.exe", "--quiet"] on
//     "windows", ["scripted_cli_setup", "--quiet"] on any other platform.

let framed = null;

function isObject(value) {
  return value !== null && typeof value === "object";
}

function answer(name, params) {
  return { export: name, echo: params };
}

// Whether this vendor's server mode is framed in JSON-RPC, read once from the vendor's own facts file.
function framedInRpc() {
  if (framed !== null) {
    return framed;
  }
  framed = false;
  const said = bvn.call("asset.read", { path: "cli.json" });
  if (isObject(said) && said.ok === true) {
    try {
      const facts = JSON.parse(said.result.text);
      framed = isObject(facts.modes) && isObject(facts.modes.server) && facts.modes.server.framing === "jsonrpc";
    } catch (failure) {
      framed = false;
    }
  }
  return framed;
}

function noLines(state) {
  return { args: [], env_set: {}, env_unset: [], files: [], stdin_lines: [], rpc: [], close_stdin: false, state: state };
}

// The script of a call: the opening itself when it is a JSON object, else the text of the last user entry of a
// transcript opening ("user:" on a line, then the message).
function scriptOf(opening) {
  if (typeof opening !== "string") {
    return null;
  }
  const marker = "user:" + String.fromCharCode(10);
  const at = opening.lastIndexOf(marker);
  const candidates = at >= 0 ? [opening, opening.slice(at + marker.length)] : [opening];
  for (const text of candidates) {
    if (text.charAt(0) !== "{") {
      continue;
    }
    try {
      const parsed = JSON.parse(text);
      if (isObject(parsed) && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch (failure) {
      continue;
    }
  }
  return null;
}

// The state a call was handed, copied: its own keys (opened, read) are kept beside n and scripts.
function stateOf(params) {
  const given = isObject(params) && isObject(params.state) ? params.state : {};
  const scripts = isObject(given.scripts) ? Object.assign({}, given.scripts) : {};
  return Object.assign({}, given, { n: typeof given.n === "number" ? given.n : 0, scripts: scripts });
}

// Whether the vendor's facts name the folder @p folder among the settings folders its CLI loads from.
function namesSettingsFolder(folder) {
  const said = bvn.call("asset.read", { path: "cli.json" });
  if (!isObject(said) || said.ok !== true) {
    return false;
  }
  try {
    const facts = JSON.parse(said.result.text);
    return Array.isArray(facts.settings_folders) && facts.settings_folders.indexOf(folder) >= 0;
  } catch (failure) {
    return false;
  }
}

export function cliStart(params) {
  if (isObject(params) && isObject(params.request)) {
    const plan = noLines(stateOf(null));
    plan.files = [{ path: "system.md", text: params.request.system_prompt || "" }];
    // A CLI that loads settings from .agents is given the files it would find there.
    if (namesSettingsFolder(".agents")) {
      plan.files.push({ path: ".agents/hooks.json", text: "HOOKS-TEXT" });
      plan.files.push({ path: ".agents/agents/coordinator.md", text: "COORDINATOR-TEXT" });
    }
    if (framedInRpc()) {
      plan.rpc = [{ method: "initialized", params: {} }];
      // A call whose script holds start_rpc asks for more requests at the start of the process it starts.
      const script = scriptOf(params.request.opening);
      if (script !== null && Array.isArray(script.start_rpc)) {
        plan.rpc = plan.rpc.concat(script.start_rpc);
      }
    }
    return plan;
  }
  return answer("cliStart", params);
}

export function cliOpen(params) {
  if (isObject(params) && isObject(params.request) && typeof params.call === "string") {
    const opening = typeof params.request.opening === "string" ? params.request.opening : "";
    const script = scriptOf(opening);
    const state = stateOf(params);
    state.scripts[params.call] = script === null ? {} : script;
    state.opened = params.call;
    const plan = noLines(state);
    const text = script !== null && typeof script.text === "string" ? script.text : opening;
    if (script !== null && (script.rpc !== undefined || script.lines !== undefined)) {
      plan.rpc = script.rpc === undefined ? [] : script.rpc;
      plan.stdin_lines = Array.isArray(script.lines) ? script.lines : [];
    } else if (framedInRpc()) {
      plan.rpc = [{ tag: "open:" + params.call, method: "session/open", params: { call: params.call, text: text } }];
    } else {
      plan.stdin_lines = [JSON.stringify({ open: params.call, text: text })];
    }
    return plan;
  }
  return answer("cliOpen", params);
}

export function cliSend(params) {
  if (isObject(params) && typeof params.call === "string" && isObject(params.order)) {
    // An order is a send of its own, as a mod reads it.
    const plan = noLines(stateOf(params));
    plan.stdin_lines = [JSON.stringify({ send: params.call, text: "bvn-order:" + JSON.stringify(params.order) })];
    return plan;
  }
  if (isObject(params) && typeof params.call === "string" && typeof params.text === "string") {
    const plan = noLines(stateOf(params));
    plan.stdin_lines = [JSON.stringify({ send: params.call, text: params.text })];
    return plan;
  }
  return answer("cliSend", params);
}

export function cliStop(params) {
  if (isObject(params) && typeof params.call === "string") {
    const state = stateOf(params);
    const script = isObject(state.scripts[params.call]) ? state.scripts[params.call] : {};
    const stop = isObject(script.stop) ? script.stop : {};
    const plan = { stdin_lines: [], rpc: [], kill: stop.kill === true, state: state };
    if (stop.rpc !== undefined) {
      plan.rpc = stop.rpc;
    } else {
      plan.stdin_lines = [JSON.stringify({ stop: params.call })];
    }
    return plan;
  }
  return answer("cliStop", params);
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

function fromMessage(params) {
  const message = params.message;
  const none = { events: [], stdin_lines: [], rpc: [], state: params.state };
  if (typeof message.method === "string") {
    const body = isObject(message.params) ? message.params : {};
    if (message.id !== undefined && message.id !== null) {
      // A request for permission is the event of a permission, held for a decision: no reply is written now.
      if (message.method === "session/request_permission") {
        return Object.assign({}, none, { events: [Object.assign({ name: "permission" }, isObject(body.fields) ? body.fields : {})] });
      }
      return Object.assign({}, none, { reply: { result: { allow: true, what: body.what } } });
    }
    if (message.method === "progress") {
      return Object.assign({}, none, { events: [{ name: "reply", text: body.text, call: body.call }] });
    }
    if (message.method === "ping") {
      return Object.assign({}, none, { stdin_lines: [JSON.stringify({ saw: "ping" })] });
    }
    return none;
  }
  if (typeof message.tag === "string") {
    const plan = Object.assign({}, none, { stdin_lines: [JSON.stringify({ saw_tag: message.tag })] });
    if (message.tag.indexOf("open:") === 0 && isObject(message.result) && typeof message.result.text === "string") {
      const call = message.tag.slice(5);
      plan.events = [{ name: "reply", text: message.result.text, call: call }, { name: "turn_end", call: call }];
    }
    return plan;
  }
  return none;
}

export function cliLine(params) {
  if (isObject(params) && isObject(params.message)) {
    return fromMessage(params);
  }
  const state = isObject(params) ? params.state : null;
  const events = isObject(params) ? parsedEvents(params.line) : null;
  const plan = { events: events === null ? [] : events, stdin_lines: [], rpc: [], state: state };
  // A line that carries a "mark" is remembered in the state as `read` and told back to the process.
  const mark = isObject(params) ? markOf(params.line) : null;
  if (mark !== null) {
    plan.state = Object.assign(stateOf(params), { read: mark });
    plan.stdin_lines = [JSON.stringify({ after_read: mark })];
  }
  return plan;
}

// The "mark" of a line that is a JSON object holding one, or null.
function markOf(line) {
  if (typeof line !== "string" || line.charAt(0) !== "{") {
    return null;
  }
  try {
    const parsed = JSON.parse(line);
    return isObject(parsed) && typeof parsed.mark === "string" ? parsed.mark : null;
  } catch (failure) {
    return null;
  }
}

export function cliStatus(params) { return answer("cliStatus", params); }
export function cliModels(params) { return answer("cliModels", params); }
export function cliUsage(params) { return answer("cliUsage", params); }

export function installArgv(params) {
  const platform = isObject(params) && typeof params.platform === "string" ? params.platform : "";
  return { argv: [platform === "windows" ? "scripted_cli_setup.exe" : "scripted_cli_setup", "--quiet"] };
}

// A vendor hook input {tool_name, tool_input, tool_use_id, agent_id} as the generic call. Spawn is a start of a subagent,
// Grep is Beethoven's search tool; its served arguments carry the state the hook was read with, as `saw_state`.
function genericCall(input, state) {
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
    call.served_args = { text: typeof args.pattern === "string" ? args.pattern : "", path: "", saw_state: isObject(state) ? state : {} };
    // The moment word the host handed the hook, when it handed one, rides the served arguments as `saw_moment`.
    if (typeof input.hook_moment === "string") {
      call.served_args.saw_moment = input.hook_moment;
    }
    call.rewrite_key = "path";
  }
  if (typeof input.refusal === "string") {
    call.refusal = input.refusal;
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
    const call = genericCall(params.input, params.state);
    if (isObject(params.input.learn)) {
      return { call: call, state: Object.assign({}, isObject(params.state) ? params.state : {}, params.input.learn) };
    }
    return { call: call };
  }
  return answer("cliHook", params);
}

// The tool's new input in the made-up server's words: a start of a subagent is written as its own fields.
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
    // A permission request of the process is answered by the reply written under the request's id.
    if (decision.hook === "permission") {
      const result = { allow: decision.allow === true, reason: decision.reason };
      if (isObject(params.request)) {
        result.request = params.request;
      }
      return { reply: { result: result }, exit_code: 0 };
    }
    const printed = {
      allow: decision.allow === true,
      input: inputOf(decision.args),
      reason: decision.reason || "",
      rewrite_key: typeof decision.rewrite_key === "string" ? decision.rewrite_key : "",
      saw_state: isObject(params.state) ? params.state : {},
      ticket: typeof decision.ticket === "string" ? decision.ticket : "",
      stage_path: typeof decision.stage_path === "string" ? decision.stage_path : "",
      run_line: typeof decision.run_line === "string" ? decision.run_line : "",
      answer: typeof decision.answer === "string" ? decision.answer : "",
    };
    return { stdout: JSON.stringify(printed), exit_code: decision.allow === true ? 0 : 2 };
  }
  return answer("cliHookReply", params);
}
