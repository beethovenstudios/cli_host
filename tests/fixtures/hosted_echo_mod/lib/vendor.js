// Fixture: the translator of a vendor whose process holds one conversation, which carries other agents as subagents
// it starts with its own subagent tool (cli.json's process block carries "subagents"). The cli_host library runs it.
//
// The made-up CLI reads one JSON object per stdin line and writes events that name no call: the conversation's own
// events (reply, turn_end) belong to the one conversation, and a subagent's events name it by its caller id.
//   cliStart({mode, request}): files system.md, agents.json (the request's subagent definitions, as JSON) and
//     request.json (the request as received, with "start_mode" added: the mode the start was given; every text written
//     as \uXXXX escapes); one stdin line {"user": <the request's opening, else its transcript>} when either holds
//     words, none otherwise; state {n: 0}.
//   cliOpen({mode, state, call, request}): one stdin line {"user": <the request's opening, else its transcript>}: the
//     CLI holds one conversation, so an open is one more message in it.
//   cliSend({mode, state, call, text}): one stdin line {"user": <text>}.
//   cliStop({mode, state, call}): nothing is written and nothing is killed: an interrupt of the host would end the
//     subagents it carries.
//   Markers. A call whose text (or, for a model switch, whose system prompt) holds "[no-turn]" begins no turn of the host;
//     "[rpc]" adds an rpc to the plan, which a lines mode refuses after the line was written; "[mark:X]" writes X on the
//     line as its "mark"; "REFUSE-LINE" makes cliOpen or cliSend throw, once.
//   cliLine({state, line}): a line that is a JSON object holding an "events" list answers those events with the
//     state unchanged; any other line answers nothing. The made-up CLI writes, for a subagent it started,
//     {name: "spawned", call_id: <the start's tool_use_id>, caller: <the subagent's id>}, its text as
//     {name: "reply_delta", caller, text}, and the start's end as {name: "tool_done", call_id}.
//   cliHook({state, input}): a vendor input {tool_name, tool_input, tool_use_id, agent_id} as the generic call:
//     Task is a start of a subagent (spawn: tool_input.subagent_type), Grep is Beethoven's search tool, a tool named
//     mcp__<server>__<tool> is a call of that server (mcp_server), and Bash and PowerShell are commands (the line is
//     tool_input.command, rewritten in place). The input
//     {event: "context", agent_id} is the turn's context hook: the call {hook: "context", caller: agent_id}.
//   cliHookReply({decision}): a tool decision comes back as the stdout the made-up CLI reads, the JSON
//     {allow, input, reason}, exit code 0 allowed and 2 denied. The decision's args are the tool's new input; when
//     they name an agent ({agent, prompt, description, background}, Beethoven's own words for a start of a
//     subagent), the input is written in the CLI's own words:
//     {subagent_type: agent, prompt, description, run_in_background: background}.
//   cliStatus, cliModels, cliUsage answer {export: <name>, echo: <argument>}.
//   installArgv({platform}): the made-up program's install command, {argv}: ["host_cli_setup.exe", "--quiet"] on
//     "windows", ["host_cli_setup", "--quiet"] on any other platform.

// Whether the one order that asks for no room was planned that way.
let crowded = false;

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
  return { args: [], env_set: {}, env_unset: [], files: [], stdin_lines: [], rpc: [], close_stdin: false, begins_turn: true, state: state };
}

// Everything a call hands the translator, written as one text (the state excluded), which the markers are read from. A
// marker may sit in a request's text or, for a model switch that carries no text of its own, in the system prompt.
function callText(params) {
  if (!isObject(params)) {
    return "";
  }
  const seen = Object.assign({}, params);
  delete seen.state;
  return JSON.stringify(seen);
}

// The text of the first [mark:...] in text (its brackets may nest), or null when there is none.
function markOf(text) {
  const open = "[mark:";
  const at = text.indexOf(open);
  if (at < 0) {
    return null;
  }
  let depth = 1;
  for (let i = at + open.length; i < text.length; i++) {
    if (text.charAt(i) === "[") {
      depth += 1;
    } else if (text.charAt(i) === "]") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(at + open.length, i);
      }
    }
  }
  return null;
}

// A refusal asked for by REFUSE-LINE in a call's text happens once, in whichever of cliOpen and cliSend is asked first.
let lineRefused = false;

function refuseOnce(text) {
  if (!lineRefused && text.indexOf("REFUSE-LINE") >= 0) {
    lineRefused = true;
    throw new Error("hosted_echo_host: asked to refuse a line");
  }
}

// The line the made-up CLI is written for a call's text, and what the call's text asks of the plan around it:
// "[no-turn]" says the line begins no turn of the host, "[rpc]" adds an rpc to the plan (a lines mode refuses an rpc), and
// "[mark:X]" writes X back on the line as its "mark".
function plannedLine(plan, params, text) {
  const raw = callText(params);
  refuseOnce(raw);
  const line = { user: text };
  const mark = markOf(raw);
  if (mark !== null) {
    line.mark = mark;
  }
  plan.stdin_lines = [JSON.stringify(line)];
  if (raw.indexOf("[no-turn]") >= 0) {
    plan.begins_turn = false;
  }
  if (raw.indexOf("[rpc]") >= 0) {
    plan.rpc = [{ method: "noop", params: {} }];
  }
  return plan;
}

function userLine(text) {
  return JSON.stringify({ user: text });
}

// The words the made-up CLI is written for a request: its opening, else its transcript ("" when it holds neither).
function wordsOf(request) {
  if (typeof request.opening === "string" && request.opening.length > 0) {
    return request.opening;
  }
  return typeof request.transcript === "string" ? request.transcript : "";
}

export function cliStart(params) {
  if (isObject(params) && isObject(params.request)) {
    const request = params.request;
    const plan = noLines({ n: 0 });
    plan.files = [
      { path: "system.md", text: request.system_prompt || "" },
      { path: "agents.json", text: JSON.stringify(Array.isArray(request.subagents) ? request.subagents : []) },
      { path: "request.json", text: escapedJson(Object.assign({}, request, { start_mode: params.mode })) },
    ];
    // The mod's files go into the session folder, and the process is told where they are.
    for (const one of Array.isArray(request.mod_files) ? request.mod_files : []) {
      plan.files.push({ path: one.path, text: one.text });
    }
    plan.args = ["--plugin-dir", (request.dir || "") + "/mod"];
    if (wordsOf(request).length > 0) {
      plan.stdin_lines = [userLine(wordsOf(request))];
    }
    return plan;
  }
  return answer("cliStart", params);
}

export function cliOpen(params) {
  if (isObject(params) && isObject(params.request) && typeof params.call === "string") {
    const plan = noLines(isObject(params.state) ? params.state : { n: 0 });
    return plannedLine(plan, params, wordsOf(params.request));
  }
  return answer("cliOpen", params);
}

export function cliSend(params) {
  if (isObject(params) && isObject(params.order)) {
    // An order is a line of its own, as the mod reads it.
    const plan = noLines(isObject(params.state) ? params.state : { n: 0 });
    plan.stdin_lines = ["bvn-order:" + JSON.stringify(params.order)];
    // An order whose text asks for an envelope is written inside one, as a program that takes JSON lines is written: every quote and
    // line end of the order is then escaped once more.
    if (params.order.text.indexOf("AS-ENVELOPE") >= 0) plan.stdin_lines = [JSON.stringify({ user: plan.stdin_lines[0] })];
    // An order whose text asks for no room is planned once with more lines than the program's input queue holds.
    if (!crowded && params.order.text.indexOf("NO-ROOM-ONCE") >= 0) {
      crowded = true;
      for (let i = 0; i < 40; i += 1) plan.stdin_lines.push("x".repeat(30000));
    }
    return plan;
  }
  if (isObject(params) && typeof params.text === "string") {
    const plan = noLines(isObject(params.state) ? params.state : { n: 0 });
    return plannedLine(plan, params, params.text);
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

function genericCall(input) {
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
  if (input.tool_name === "Task") {
    call.spawn = typeof args.subagent_type === "string" ? args.subagent_type : "";
  } else if (input.tool_name === "SendMessage") {
    call.spawn = typeof args.to === "string" ? args.to : "";
  } else if (input.tool_name === "Grep") {
    call.served_tool = "search";
    call.served_args = { text: typeof args.pattern === "string" ? args.pattern : "", path: "" };
  } else if (input.tool_name === "Bash" || input.tool_name === "PowerShell") {
    call.served_tool = "run";
    call.served_args = { line: typeof args.command === "string" ? args.command : "" };
    call.rewrite_key = "command";
  } else if (typeof input.tool_name === "string" && input.tool_name.indexOf("mcp__") === 0) {
    // mcp__<server>__<tool>: the server is the part between the first two double underscores.
    call.mcp_server = input.tool_name.split("__")[1] || "";
  }
  return call;
}

export function cliHook(params) {
  if (isObject(params) && isObject(params.input) && params.input.event === "context") {
    return { call: { hook: "context", caller: typeof params.input.agent_id === "string" ? params.input.agent_id : "" } };
  }
  if (isObject(params) && isObject(params.input) && typeof params.input.tool_name === "string") {
    return { call: genericCall(params.input) };
  }
  return answer("cliHook", params);
}

// The tool's new input in the made-up CLI's words (see the header comment).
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
  if (isObject(params) && typeof params.task === "string" && params.task !== "") {
    // One helper is ended by a control request; the others go on.
    const line = JSON.stringify({ type: "control_request", request: { subtype: "stop_task", task_id: params.task } });
    return { stdin_lines: [line], rpc: [], kill: false, state: params.state };
  }
  if (isObject(params) && typeof params.call === "string") {
    // An interrupt of the host would end every subagent it carries, so a stop writes nothing and kills nothing.
    return { stdin_lines: [], rpc: [], kill: false, state: params.state };
  }
  return answer("cliStop", params);
}

export function cliStatus(params) { return answer("cliStatus", params); }
export function cliModels(params) { return answer("cliModels", params); }
export function cliUsage(params) { return answer("cliUsage", params); }

export function installArgv(params) {
  const platform = isObject(params) && typeof params.platform === "string" ? params.platform : "";
  return { argv: [platform === "windows" ? "host_cli_setup.exe" : "host_cli_setup", "--quiet"] };
}

// The version is the first dotted number the made-up program printed.
export function cliVersion(params) {
  const found = /\d+\.\d+\.\d+/.exec(typeof params.stdout === "string" ? params.stdout : "");
  return { version: found === null ? "" : found[0] };
}
