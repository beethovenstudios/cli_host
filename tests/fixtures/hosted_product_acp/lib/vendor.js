// Fixture: the translator of a vendor laid out as a product one (plugin.json, the three-line main.js, cli.json,
// config.json, prompts/ and this file), whose made-up program acp_cli speaks a small part of the Agent Client Protocol
// on its one server mode, framed in JSON-RPC by the library. The rig's product-vendor mode (ProductVendorLoad) loads it with its facts as
// they stand, and AcpReplay plays a recorded exchange to its process. It gives no install command of its own
// (installArgv), so an install runs only under an id the case minted.
//
//   cliStart({mode, request}): the arguments ["acp"], the request initialize (tag "initialize"), and the state
//     {sessions: {}, pending: {}}.
//   cliOpen({mode, state, call, request}): the request session/new {cwd: request.dir ("" when it has none),
//     mcpServers: []} (tag "new:<call>"). The prompt waits in the state until the CLI names the session: its text is the
//     vendor's own prompt section hosted_product_acp.opening_note, a blank line, then request.opening (the opening alone
//     when the section was not given).
//   cliSend({mode, state, call, text}): the request session/prompt for the call's session (tag "prompt:<call>").
//   cliLine({mode, state, message}):
//     - the response tagged "new:<call>": the session is the call's from now on, and its prompt is sent (tag
//       "prompt:<call>");
//     - the notification session/update of an agent_message_chunk: a reply_delta of the chunk's text, kept toward the
//       turn's reply;
//     - the response tagged "prompt:<call>": a reply of the turn's text (when it had any), a usage of the response's
//       inputTokens, cachedReadTokens and outputTokens, and a turn_end;
//     - anything else (the initialize response, another update, a request of the CLI) answers nothing: a request is then
//       answered "method not found" by the library, under the CLI's own id.
//   cliStop({mode, state, call}): the notification session/cancel for the call's session; never a kill.
//   cliHook({state, input}): the input as a tool call of its tool, served as nothing.
//   cliHookReply({decision}): the stdout {} (allowed) or {deny: reason}, exit code 0.
//   cliInstall({mode, request}): the install step: the arguments ["install-step"] and the file install/probe.txt
//     ("probe\n") in the kept folder.

import * as facts from "plugin:cli_host/lib/facts.js";

// The vendor's own prompt section that leads every session's first prompt.
const OPENING_NOTE = "hosted_product_acp.opening_note";

const text = (v) => (typeof v === "string" ? v : "");

function copyState(state) {
  const s = state !== null && typeof state === "object" ? state : {};
  return Object.assign({}, s, { sessions: Object.assign({}, s.sessions), pending: Object.assign({}, s.pending) });
}

function sessionOfCall(state, call) {
  return Object.keys(state.sessions).find((sid) => state.sessions[sid].call === call);
}

function promptRequest(sessionId, words, call) {
  return { method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: words }] }, tag: "prompt:" + call };
}

export function cliStart(m) {
  return {
    args: ["acp"],
    env_set: {},
    env_unset: [],
    files: [],
    stdin_lines: [],
    rpc: [{ method: "initialize", params: { protocolVersion: 1 }, tag: "initialize" }],
    state: { sessions: {}, pending: {} },
  };
}

export function cliOpen(m) {
  const req = m.request !== null && typeof m.request === "object" ? m.request : {};
  const state = copyState(m.state);
  const opening = text(req.opening) || text(req.transcript);
  const note = facts.prompt(OPENING_NOTE, "");
  state.pending[m.call] = { text: note !== "" ? note + "\n\n" + opening : opening };
  return {
    stdin_lines: [],
    files: [],
    rpc: [{ method: "session/new", params: { cwd: text(req.dir), mcpServers: [] }, tag: "new:" + m.call }],
    state,
  };
}

export function cliSend(m) {
  const state = copyState(m.state);
  const sid = sessionOfCall(state, m.call);
  return { stdin_lines: [], rpc: sid ? [promptRequest(sid, text(m.text), m.call)] : [], state };
}

export function cliLine(m) {
  const msg = m.message;
  const state = copyState(m.state);
  const out = (events, rpc) => ({ events, rpc: rpc || [], state });
  if (msg === null || typeof msg !== "object") return out([]);

  if (msg.method === "session/update") {
    const p = msg.params || {};
    const u = p.update || {};
    const session = state.sessions[p.sessionId];
    if (!session || u.sessionUpdate !== "agent_message_chunk") return out([]);
    const piece = text(u.content && u.content.text);
    state.sessions[p.sessionId] = Object.assign({}, session, { reply: text(session.reply) + piece });
    return out([{ name: "reply_delta", call: session.call, text: piece }]);
  }
  if (typeof msg.method === "string") return out([]);

  const tag = text(msg.tag);
  if (tag.startsWith("new:")) {
    const call = tag.slice(4);
    const pending = state.pending[call] || { text: "" };
    delete state.pending[call];
    const result = msg.result || {};
    const sid = text(result.sessionId);
    state.sessions[sid] = { call, reply: "" };
    return out([], [promptRequest(sid, pending.text, call)]);
  }
  if (tag.startsWith("prompt:")) {
    const call = tag.slice(7);
    const sid = sessionOfCall(state, call);
    const reply = sid ? text(state.sessions[sid].reply) : "";
    if (sid) state.sessions[sid] = Object.assign({}, state.sessions[sid], { reply: "" });
    const events = [];
    if (reply) events.push({ name: "reply", call, text: reply });
    const u = msg.result && msg.result.usage;
    if (u && typeof u === "object") {
      const usage = { name: "usage", call };
      if (typeof u.inputTokens === "number") usage.input = u.inputTokens;
      if (typeof u.cachedReadTokens === "number") usage.cached = u.cachedReadTokens;
      if (typeof u.outputTokens === "number") usage.output = u.outputTokens;
      events.push(usage);
    }
    events.push({ name: "turn_end", call });
    return out(events);
  }
  return out([]);
}

export function cliStop(m) {
  const state = copyState(m.state);
  const sid = sessionOfCall(state, m.call);
  return { kill: false, stdin_lines: [], rpc: sid ? [{ method: "session/cancel", params: { sessionId: sid } }] : [], state };
}

export function cliHook(m) {
  const i = m.input !== null && typeof m.input === "object" ? m.input : {};
  return { call: { hook: "tool", tool: text(i.tool), served_tool: "", served_args: {}, rewrite_key: "", args: {},
                   call_id: text(i.callID), caller: "" } };
}

export function cliHookReply(m) {
  const d = m.decision || {};
  return { stdout: JSON.stringify(d.allow === true ? {} : { deny: text(d.reason) }), exit_code: 0 };
}

export function cliInstall(m) {
  return { args: ["install-step"], files: [{ path: "install/probe.txt", text: "probe\n" }], env_set: {}, env_unset: [],
           stdin_lines: [] };
}
