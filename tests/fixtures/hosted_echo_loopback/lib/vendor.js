// Fixture: the translator of a vendor whose one process carries many conversations over a loopback mode (the
// cli_host library runs it). Every turn goes over HTTP
// to a port of the process Beethoven started; the script builds every request and reads every answer, and the C++
// only carries them. The process's own stdout carries nothing of a conversation.
//
// The made-up server answers JSON posts at these paths (a case's loopback port double plays it):
//   /echo/Ready   {}                        -> 200 {}; 404 when the server lacks the method
//   /echo/Open    {call, model, prompt}      -> 200 {conversation}, and {refused: <why>} beside it when the conversation
//                                               it opened did not take what the open asked for
//   /echo/Send    {conversation, text}       -> 200 {}
//   /echo/Status  {}                         -> 200 {conversations: {<id>: "running" | "idle" | "cancelled"},
//                                               steps: {<id>: <n>}}, a conversation's steps growing while it works
//   /echo/Read    {conversation}             -> 200 {reply, usage: {input, output}}, the usage being the
//                                               conversation's totals so far
//   /echo/Cancel  {conversation}             -> 200 {}
// The process names its port in its log, echo.log in the process folder, as a line "listening on port <n>".
//
// The state is the process's: {calls: {<call>: {conversation, running, reading, input, output, steps}}}.
//   cliStart({mode, request}): args --serve --log-file <dir>/echo.log, the log named as endpoint_log, and the
//     readiness check: Ready, tagged "ready".
//   cliPort({state, text}): {port} from the log's line, 0 before the line is there.
//   cliOpen({mode, state, call, request}): Open, tagged "open:<call>"; the opening is kept for the first send. A model
//     this start does not offer (any but small and large) is refused in the plugin's own words, {refused: <words>},
//     and nothing is opened.
//   cliSend({state, call, text}): Send to the call's conversation, tagged "send:<call>".
//   cliPoll({mode, state}): Status, tagged "status", while a call's turn runs on the server.
//   cliLine({state, message: {loopback: {tag, reached, status, body}}}), by the tag:
//     ready    the event ready, or refused {why} when the server did not answer 200;
//     open     spawned {call_id: <call>, caller: <conversation>}, then the Send of the kept opening; an answer that
//              says the conversation did not take what was asked: error {call, text} and turn_end {call}, refused
//              {why} (the mode is refused), and the Cancel of that conversation, tagged "cancel:<call>";
//     send     the call's turn runs;
//     status   Read for each running call whose conversation is idle; turn_end for one that was cancelled;
//              activity {call} for one still running whose steps grew since the last status (a turn that works;
//              one that only still runs says nothing);
//     read     reply {call, text}, usage {call, input, output} (the difference from the conversation's last totals),
//              turn_end {call};
//     an open, send or read the server did not answer 200: error {call, text} and turn_end {call}.
//     The open's answer for a call stopped before its conversation existed: the Cancel of that conversation and
//     turn_end {call}, never the Send.
//   cliLine({state, message: {close: {call}}}): the session of the call closed; its entry goes (one whose open is still
//     unanswered is kept, stopped, until that answer cancels its conversation).
//   A raw line of the process's own output answers nothing.
//   cliStop({mode, state, call}): Cancel of the call's conversation, tagged "cancel:<call>", no kill; the stop is kept
//     on the call, so one that comes before the conversation exists is carried out once it does.
//   cliHook({state, input}): a vendor input {tool_name, tool_input, tool_use_id, agent_id}: Grep is Beethoven's
//     search tool, under the caller the input names (a conversation id). The input {event: "context", agent_id} is the
//     turn's context hook: the call {hook: "context", caller: agent_id}.
//   cliHookReply({decision}): {allow, input, reason} as the stdout, exit code 0 allowed and 2 denied.
//   cliStatus, cliModels, cliUsage answer {export: <name>, echo: <argument>}.
//   installArgv({platform}): {}: the made-up program has no install command, on any platform.

// The models a start of this plugin offers.
const OFFERED = ["small", "large"];

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function answer(name, params) {
  return { export: name, echo: params };
}

function stateOf(params) {
  const state = isObject(params) && isObject(params.state) ? params.state : {};
  if (!isObject(state.calls)) {
    state.calls = {};
  }
  return state;
}

function request(path, body, tag) {
  return { path: path, body: body, tag: tag };
}

export function cliStart(params) {
  if (isObject(params) && isObject(params.request)) {
    const dir = typeof params.request.dir === "string" ? params.request.dir : "";
    return {
      args: ["--serve", "--log-file", dir + "/echo.log"],
      env_set: {},
      env_unset: [],
      files: [],
      stdin_lines: [],
      rpc: [],
      close_stdin: false,
      endpoint_log: "echo.log",
      loopback: [request("/echo/Ready", {}, "ready")],
      state: { calls: {} },
    };
  }
  return answer("cliStart", params);
}

export function cliPort(params) {
  const text = isObject(params) && typeof params.text === "string" ? params.text : "";
  const found = /listening on port (\d+)/.exec(text);
  return { port: found === null ? 0 : Number(found[1]), state: stateOf(params) };
}

export function cliOpen(params) {
  if (isObject(params) && isObject(params.request) && typeof params.call === "string") {
    const state = stateOf(params);
    const call = params.call;
    const model = typeof params.request.model === "string" ? params.request.model : "";
    if (OFFERED.indexOf(model) < 0) {
      return { refused: "this start offers no model " + model, state: state };
    }
    state.calls[call] = {
      conversation: "",
      opening: params.request.opening || "",
      running: false,
      reading: false,
      input: 0,
      output: 0,
      steps: 0,
    };
    return {
      args: [],
      env_set: {},
      env_unset: [],
      files: [],
      stdin_lines: [],
      rpc: [],
      loopback: [request("/echo/Open", {
        call: call,
        model: params.request.model || "",
        prompt: params.request.system_prompt || "",
      }, "open:" + call)],
      state: state,
    };
  }
  return answer("cliOpen", params);
}

function sendOf(state, call, text) {
  const entry = state.calls[call];
  return request("/echo/Send", { conversation: entry.conversation, text: text }, "send:" + call);
}

export function cliSend(params) {
  if (isObject(params) && typeof params.call === "string" && typeof params.text === "string") {
    const state = stateOf(params);
    const entry = state.calls[params.call];
    const loopback = isObject(entry) && entry.conversation !== "" ? [sendOf(state, params.call, params.text)] : [];
    return { stdin_lines: [], rpc: [], loopback: loopback, state: state };
  }
  return answer("cliSend", params);
}

export function cliPoll(params) {
  const state = stateOf(params);
  const running = Object.keys(state.calls).some(function (call) {
    return state.calls[call].running === true;
  });
  return { loopback: running ? [request("/echo/Status", {}, "status")] : [], state: state };
}

function read(state, events, loopback) {
  return { events: events, stdin_lines: [], rpc: [], loopback: loopback || [], state: state };
}

function failed(call, text) {
  return [{ name: "error", call: call, text: text }, { name: "turn_end", call: call }];
}

function answerOf(state, answered) {
  const tag = typeof answered.tag === "string" ? answered.tag : "";
  const ok = answered.reached === true && answered.status === 200;
  const body = isObject(answered.body) ? answered.body : {};
  if (tag === "ready") {
    if (ok) {
      return read(state, [{ name: "ready" }]);
    }
    let why = "the server refused its readiness check with status " + answered.status;
    if (answered.reached !== true) {
      why = "the server did not answer its readiness check";
    } else if (answered.status === 404) {
      why = "the server has no method Ready";
    }
    return read(state, [{ name: "refused", why: why }]);
  }
  const colon = tag.indexOf(":");
  const what = colon < 0 ? tag : tag.slice(0, colon);
  const call = colon < 0 ? "" : tag.slice(colon + 1);
  const entry = state.calls[call];
  if (what === "status") {
    if (!ok) {
      return read(state, []);
    }
    const seen = isObject(body.conversations) ? body.conversations : {};
    const steps = isObject(body.steps) ? body.steps : {};
    const events = [];
    const reads = [];
    for (const named of Object.keys(state.calls)) {
      const one = state.calls[named];
      if (one.running !== true || one.conversation === "") {
        continue;
      }
      const status = seen[one.conversation];
      if (status === "idle") {
        one.running = false;
        one.reading = true;
        reads.push(request("/echo/Read", { conversation: one.conversation }, "read:" + named));
      } else if (status === "cancelled") {
        one.running = false;
        events.push({ name: "turn_end", call: named });
      } else if (status === "running") {
        // A conversation that only still runs has not moved; one whose steps grew has.
        const step = typeof steps[one.conversation] === "number" ? steps[one.conversation] : 0;
        const before = typeof one.steps === "number" ? one.steps : 0;
        if (step > before) {
          one.steps = step;
          events.push({ name: "activity", call: named });
        }
      }
    }
    return read(state, events, reads);
  }
  if (!isObject(entry)) {
    return read(state, []);
  }
  if (what === "open") {
    if (!ok || typeof body.conversation !== "string") {
      return read(state, failed(call, "the server opened no conversation"));
    }
    entry.conversation = body.conversation;
    if (entry.stopped === true) {
      // The call was stopped (or its session closed) before its conversation existed: the conversation is cancelled
      // and never sent the turn.
      const cancel = request("/echo/Cancel", { conversation: body.conversation }, "cancel:" + call);
      if (entry.closed === true) {
        delete state.calls[call];
      }
      entry.opening = "";
      return read(state, [{ name: "turn_end", call: call }], [cancel]);
    }
    if (typeof body.refused === "string" && body.refused !== "") {
      // The conversation is there but did not take what was asked: it is cancelled, its call fails, and the mode is
      // refused.
      entry.opening = "";
      const events = failed(call, "Echo: " + body.refused);
      events.push({ name: "refused", why: body.refused });
      return read(state, events,
                  [request("/echo/Cancel", { conversation: body.conversation }, "cancel:" + call)]);
    }
    const opening = entry.opening;
    entry.opening = "";
    return read(state, [{ name: "spawned", call_id: call, caller: body.conversation }],
                [sendOf(state, call, opening)]);
  }
  if (what === "send") {
    if (!ok) {
      return read(state, failed(call, "the server took no message"));
    }
    entry.running = true;
    return read(state, []);
  }
  if (what === "read") {
    entry.reading = false;
    if (!ok) {
      return read(state, failed(call, "the server gave no reply"));
    }
    const usage = isObject(body.usage) ? body.usage : {};
    const input = typeof usage.input === "number" ? usage.input : entry.input;
    const output = typeof usage.output === "number" ? usage.output : entry.output;
    const events = [
      { name: "reply", call: call, text: typeof body.reply === "string" ? body.reply : "" },
      { name: "usage", call: call, input: input - entry.input, output: output - entry.output },
      { name: "turn_end", call: call },
    ];
    entry.input = input;
    entry.output = output;
    return read(state, events);
  }
  return read(state, []);
}

// A session closed: its entry goes. One whose open is still unanswered is kept, marked stopped and closed, so the
// conversation the answer names is cancelled and its entry then goes.
function closeOf(state, call) {
  const entry = state.calls[call];
  if (isObject(entry) && entry.conversation === "") {
    entry.stopped = true;
    entry.closed = true;
  } else {
    delete state.calls[call];
  }
  return read(state, []);
}

export function cliLine(params) {
  const state = stateOf(params);
  if (isObject(params) && isObject(params.message) && isObject(params.message.loopback)) {
    return answerOf(state, params.message.loopback);
  }
  if (isObject(params) && isObject(params.message) && isObject(params.message.close) &&
      typeof params.message.close.call === "string") {
    return closeOf(state, params.message.close.call);
  }
  return read(state, []);
}

export function cliStop(params) {
  if (isObject(params) && typeof params.call === "string") {
    const state = stateOf(params);
    const entry = state.calls[params.call];
    // The stop is kept on the call: one that comes before the conversation exists is carried out when the open's
    // answer names it.
    if (isObject(entry)) {
      entry.stopped = true;
    }
    const loopback = isObject(entry) && entry.conversation !== ""
      ? [request("/echo/Cancel", { conversation: entry.conversation }, "cancel:" + params.call)]
      : [];
    return { stdin_lines: [], rpc: [], loopback: loopback, kill: false, state: state };
  }
  return answer("cliStop", params);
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
  if (input.tool_name === "Grep") {
    call.served_tool = "search";
    call.served_args = { text: typeof args.pattern === "string" ? args.pattern : "", path: "" };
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

export function cliHookReply(params) {
  if (isObject(params) && isObject(params.decision)) {
    const decision = params.decision;
    const args = isObject(decision.args) ? decision.args : {};
    const printed = { allow: decision.allow === true, input: args, reason: decision.reason || "" };
    return { stdout: JSON.stringify(printed), exit_code: decision.allow === true ? 0 : 2 };
  }
  return answer("cliHookReply", params);
}

export function cliStatus(params) { return answer("cliStatus", params); }
export function cliModels(params) { return answer("cliModels", params); }
export function cliUsage(params) { return answer("cliUsage", params); }

export function installArgv() {
  return {};
}
