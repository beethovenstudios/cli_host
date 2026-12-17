// relay.js: the library's side of the host's relay and serve capabilities. A process of the plugin gets one relay key; the
// hooks of its agents come back through that key, and each is served under the agent of the call it names.
//
// Contract (frozen):
//
//   forProcess(proc, spec)       called by the table before a process starts, with `proc` a draft {mode, key, label,
//                                folder} (the folder the start's files go into) and `spec` the session's fields.
//                                Opens the process's relay key and answers what the start gains:
//                                {args: [], env: [], env_set: {}, files: [], cwd: "", key: "", relay: {}, working_dir: ""}.
//                                `cwd` is the key's stage folder handle ("" leaves the start's own folder as the working
//                                directory); `key` is the relay key ("" when the process has none); `env_set` holds the
//                                variable that carries the key to the CLI; `relay` is {hook: [argv], hook_timeout_s}, the
//                                words the vendor's start request (and every open on the process) carries as request.relay,
//                                and, for any start of a vendor whose process block
//                                carries the mcp mode (a coordinator may join that process later), also mcp: [argv], the
//                                relay's command that runs Beethoven's MCP server on the key, which the key is opened with
//                                whatever the facts' mcp_server says; a start of a block that hosts subagents and carries
//                                nothing else is opened with it too, and the answer then also holds server_name and served
//                                (the key's server and the tools it lists), which the table gives a host start that names none; `working_dir` is the sentence
//                                that tells the CLI its project is its working directory, which the table adds after the
//                                request's system prompt (a blank line between). A start the plugin's facts do not serve
//                                (no tools table, or a mode not proven served), or whose key the host refuses for a
//                                reason other than the stage, gains nothing. A key the host opened but whose stage root it
//                                refused is closed again and the start is refused: forProcess throws {error: <the words>}.
//   forSession(procRelay, request)
//                                the relay words an open of `request` on a process whose start gained `procRelay` is
//                                given: the process's own, with the MCP command (when it has one) followed by the word
//                                that names the tools of the session's agent and those tools joined by commas, so the
//                                server the CLI starts for the session lists that agent's tools alone. The tools are
//                                the names of request.served (a coordinator's) or request.served_tools (a plain call's);
//                                a session that serves none is given the process's words as they are.
//   endProcess(proc)             the process is over (its exit was read) or its start failed after its key was opened:
//                                closes its relay key. `proc` holds `relayKey`. Closing twice is harmless.
//   endCalls()                   the plugin is going: the served tools of every agent a call is bound to are stopped
//                                (serve.end) before the processes are killed.
//   stopCall(call)             the call was stopped: the served calls in flight for that call (the hooks of its sessions
//                                and of the subagents it carries, found by the call's agent) are cancelled, one by one; no
//                                other agent's call is touched.
//   bindCaller(proc, call, agent, role)
//                                a call begins on `proc` for the caller `agent` (the ask's agent text, or undefined), its
//                                session opened for an agent of role `role` (the role Beethoven named for it): its hooks,
//                                named by `call`, are served under that agent, and the role is kept with the call.
//   endCaller(proc, call)        the call ended; its hooks are no longer served and its role is forgotten.
//   holdPermission(proc, inbound, event)
//                                a permission request of the process (`inbound` the framed message, `event` the
//                                vendor's permission event) is held for the user's decision. Answers true when it is
//                                held, so the library does not answer it; false leaves the vendor's own reply to stand.
//                                The request belongs to the caller it names; one that names none (or "main") belongs to
//                                the call it names (`event.call`, a call on the process), else
//                                to the one call on the process. The decision is written later, once, under the request's
//                                own id, as the vendor words it from the decision and the request it answers; a request
//                                whose call or process is over by then is dropped, and one undecided at the hook's clock
//                                is answered refused.
//   decided(proc, caller, callId)   the vendor read a tool_seen: tool call `callId` is checked against the hooks decided.
//                                A call id names one call whichever caller the stream gives it; a tool_seen with no id
//                                is paired by its caller. Answers true when a hook decided it, false when none did.
//   done(proc, caller, callId)      the vendor read a tool_done: tool call `callId` of `caller` is over; a start of a
//                                subagent that ended is told to the agent that admitted it.
//
// Every hook that arrives on a process's key (the host's relay.hook event) is read by the vendor's cliHook (with the state
// the process's last open and read left) into the generic call, and the library goes by the hook the vendor read. A
// context hook (hook "context") is answered with the context of the caller the vendor read (context.hookText), the one
// call on the process when it names none of the process's calls. An after-tool hook is answered with what the tool's
// served call brought. A tool hook is routed to the agent bound to the call it names (router.route), served with
// serve.call (router.admitsSpawn first for a start of a subagent a ticket admits; serve.spawn, which refuses it, for any other
// start) and answered with relay.answer in the vendor's words (cliHookReply). A served call of a session that has a folder of its own
// (session.js) is served in that folder (serve.call's root), as its CLI works there. An allowed call of a tool of the mcp
// form is answered with the CLI's own arguments, plus `_bvn_ticket` holding the verdict's nonce when the serve handler minted one,
// so the MCP request that follows names the admission it was paired with (mcpArgs). A verdict that does not come by the
// hook's clock is a refusal, its waiter is dropped and the one served call of that hook is cancelled (serve.cancel); the
// agent's other calls are not touched. A call the host holds for its coordinator is announced with serve.held: the library
// stops the hook's clock and tells the relay the hook is held (relay.hold), and the verdict then waits with no clock of the
// library's. A relay that goes away (relay.gone) cancels the served call of its hook. A hook nobody owns, or that cannot be
// read, is denied.
//
// A key has two clocks. The hook clock (the relay conf's hook_timeout_s) bounds every ordinary call. The held ceiling
// (relay.open's answer) is the longest a held call waits and the clock the CLI itself is given in request.relay.hook_timeout_s;
// it is the hook clock for a key that cannot carry a coordinator. relay.open is told the key is held exactly when the key
// is opened with the MCP command, and hook_max_s, the longest hook timeout the CLI takes less its start margin, both read
// from the mcp facts (hook_timeout_max_s, hook_start_margin_s).
//
// A hook may carry `session_call`, the call whose session it came from (the vendor knows which call opened each session):
// the hook of that session itself names that call as its caller, and a subagent of the session a caller of its own. The
// library reads the session's standing from the role the call was bound with, once, for every vendor: a hook of a session
// opened for a coordinator agent (the role its open named, coordinator or orchestrator) carries that call as `coordinator_call`; a
// subagent's hook of any other session is served under that session's call (its caller becomes the call). A vendor that
// names no `session_call`, or names a call whose turn is over, keeps the caller it read.
//
// A hook of a coordinator's session may carry `coordinator_call`, the call id of the coordinator it belongs to (derived as above,
// or named by a vendor that tells its sessions apart itself). The coordinator's own hook then has `caller` equal to `coordinator_call`: the library keys it by that call, but tells the
// host it came from no caller, the name a coordinator's host knows its coordinator by. A hook whose caller differs (a subagent the
// coordinator's CLI started itself) keeps the caller of its own at the host and is routed as any caller no one binds. What the
// library keeps by call for such a hook (the folder, the turn's context, what its served calls brought) is the coordinator's call's.
//
// A status hook (hook "status": `status`, `reason`, `message`, `attempt`, `next`, for `caller`) is a CLI's report on a
// call that is not a tool call, such as OpenCode's retry of a request its provider refused. It is never served as a call;
// it is answered in the vendor's words for a status. When the facts name its reason or words a limit (facts.limitOf), the
// call's turn ends at once as a limit of that type with the CLI's message (session.endOnLimit), as the CLI keeps retrying
// and never ends the turn itself; any other status is left to the CLI.
//
// A usage hook (hook "usage") is a CLI's report of a model step that finished, for a vendor whose turn answer states only the
// last step's usage. The vendor reads its figures into the state its cliHook returns (what a hook learned, kept for every
// later hook and given to the vendor's reading of the CLI's output as `learned`), and the call is answered, never served.
//
// A call of the mcp form carries `mcp_server` (the server the vendor read off the tool's name) and `served` (the server's
// own name for the tool, which is the tool the agent is asked about); any other form carries `served_tool`, Beethoven's
// own tool for the CLI's tool.
//
// The vendor's cliHookReply is given {state, decision} and, for a permission request, `request`: `state` is the process's
// (what its last open and read left), `decision` is {hook, allow, args, reason, rewrite_key} for a tool hook (the
// argument the call's rewrite replaces: the verdict's when it names one, else the call's), {hook, context_text} for a
// context or after-tool hook, {hook: "permission", allow, reason} for a permission, and `request` is the permission
// request the decision answers, as it was put to the host.
//
// Calls the library makes into the relay go through these exports only.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as table from "./table.js";
import * as router from "./router.js";
import * as context from "./context.js";
import * as carry from "./carry.js";
import * as session from "./session.js";
import * as shellLookups from "./shell_lookups.js";

/** The variable that carries a process's relay key to the CLI: the relay's own session variable. */
const SESSION_ENV = "BVN_RELAY_SESSION";

/** The conf the relay writes into the process folder. */
const CONF_NAME = "bvn_relay.json";

/** How long a hook may wait for the plugin's answer when the conf does not say, in milliseconds (the relay's default). */
const DEFAULT_HOOK_MS = 30000;

/** The hook clock of each key, in milliseconds. */
const hookClocks = new Map();

/** The hooks decided on each key: a list of {name, id}, the caller's flight name and the tool call's id, oldest first. */
const decisions = new Map();

/** The served calls in flight, by the id serve.call gave them: {call, agent, frame, clock}: the call the hook belongs to,
 *  the agent that serves it (a call's id is bound to its agent, and the hook names the call's session, so the agent is how
 *  a stopped call finds its flights), the hook's frame ("" for a permission request, which has none) and the verdict
 *  timer. */
const flights = new Map();

/** The id of the served call each hook frame is waiting on, so a relay that goes away cancels that one call. */
const frameFlights = new Map();

/** The text the serve handler reads as a mode's after-tool channel: any non-empty text says the mode has one. */
const AFTER_TOOL = "after_tool";

function describe(failure) {
  if (failure !== null && typeof failure === "object") {
    if (typeof failure.error === "string") {
      return failure.error;
    }
    if (typeof failure.message === "string") {
      return failure.message;
    }
  }
  return String(failure);
}

function text(value) {
  return typeof value === "string" ? value : "";
}

/** The facts the host serves a key's calls by, from the vendor's facts and the facts of the mode @p mode the process is
 *  served by: the after-tool channel and the edit that needs no read are the mode's own, as the old manifest form keeps
 *  them. */
function servedOf(vendorFacts, mode) {
  const modeFacts = facts.modeFacts(mode);
  const tools = {};
  for (const name of Object.keys(vendorFacts.tools)) {
    const entry = vendorFacts.tools[name];
    if (entry !== null && typeof entry === "object" && typeof entry.form === "string") {
      tools[entry.form] = { shell: facts.shellOf(entry), tell: text(entry.tell) };
    }
  }
  // A CLI that names the tools of Beethoven's server (`served_tool`, with the server in `mcp_server`) serves the mcp form
  // whether or not its table lists a tool of that form: the serve handler serves a key only the forms its facts list, and no
  // entry is kept for each tool of the server.
  if (tools.mcp === undefined && vendorFacts.served_tool !== null && typeof vendorFacts.served_tool === "object" &&
      text(vendorFacts.mcp_server) !== "") {
    tools.mcp = { shell: "", tell: "" };
  }
  return {
    tools: tools,
    settings_folders: Array.isArray(vendorFacts.settings_folders)
      ? vendorFacts.settings_folders.filter(function (one) {
        return typeof one === "string";
      })
      : [],
    after_tool: modeFacts.after_tool === true ? AFTER_TOOL : "",
    no_read_before_edit: modeFacts.no_read_before_edit === true,
    // The shell is the mode's own: the hook line is built for the shell of the mode the process is served by.
    hook_shell: text(modeFacts.hook_shell),
    mcp_server: text(vendorFacts.mcp_server),
    // How the CLI's tool calls pair with the hooks that admit them (its mcp block's word): a call-id CLI's MCP
    // request is found by its call id, any other by the ticket the serve handler minted.
    pairing: vendorFacts.mcp !== null && typeof vendorFacts.mcp === "object"
      ? text(vendorFacts.mcp.pairing) : "",
    // Where a call-id CLI puts that id in its MCP request: the member of the request's _meta its mcp block names.
    pairing_meta: vendorFacts.mcp !== null && typeof vendorFacts.mcp === "object"
      ? text(vendorFacts.mcp.pairing_meta) : "",
  };
}

/** The answer a hook command gives when the relay itself fails, from the vendor's facts (the host fills the rest). */
function failureOf(vendorFacts) {
  const mcp = vendorFacts.mcp !== null && typeof vendorFacts.mcp === "object" ? vendorFacts.mcp : {};
  const fail = mcp.hook_fail !== null && typeof mcp.hook_fail === "object" ? mcp.hook_fail : {};
  const given = {};
  if (typeof fail.exit_code === "number") {
    given.fail_exit_code = fail.exit_code;
  }
  if (typeof fail.stdout === "string") {
    given.fail_stdout = fail.stdout;
  }
  return given;
}

/** The longest hook timeout the CLI takes, less the margin its own clock needs to start, from the mcp facts @p mcp;
 *  0 when the facts name none. */
function hookMaxOf(mcp) {
  const longest = typeof mcp.hook_timeout_max_s === "number" ? mcp.hook_timeout_max_s : 0;
  const margin = typeof mcp.hook_start_margin_s === "number" ? mcp.hook_start_margin_s : 0;
  return longest > 0 ? Math.max(0, longest - margin) : 0;
}

/** The hook clock the relay wrote into the conf of the process folder, in milliseconds. */
function hookClockOf(folder) {
  try {
    const read = reactor.op("folder.read_tail", { folder: folder, path: CONF_NAME, bytes: 4096 });
    const conf = JSON.parse(read.text);
    if (conf !== null && typeof conf === "object" && typeof conf.hook_timeout_s === "number" && conf.hook_timeout_s > 0) {
      return conf.hook_timeout_s * 1000;
    }
  } catch (failure) {
    console.debug("cli_host: the hook clock of a relay key was not read, the default stands: " + describe(failure));
  }
  return DEFAULT_HOOK_MS;
}

export function forProcess(proc, spec) {
  const none = { args: [], env: [], env_set: {}, files: [], cwd: "", key: "", relay: {}, working_dir: "" };
  const vendorFacts = facts.readFacts();
  const tools = vendorFacts.tools;
  if (tools === null || typeof tools !== "object" || Object.keys(tools).length === 0) {
    return none;
  }
  if (facts.modeFacts(spec.mode).served !== "proven") {
    return none;
  }
  // A coordinator's CLI reaches Beethoven's MCP server through the relay on its key, as the old engine started it: its key is
  // opened with the MCP command. So is the key of a process whose block carries the coordinator's mode, whoever starts it: a coordinator
  // may join it later and is given the process's relay. Every other start is opened with no MCP command, whatever the facts'
  // mcp_server says: that member names the server whose tool calls are read, never a reason to open the key with the command.
  const block = vendorFacts.process;
  const carriesCoordinator = block !== undefined && block !== null && typeof block === "object" && Array.isArray(block.carries) &&
                      block.carries.indexOf("mcp") >= 0;
  // A block that hosts subagents and carries nothing else runs every agent of the plugin, a plain call included, as
  // subagents of one host conversation: its key is opened with the MCP command too, so the host's subagents reach
  // Beethoven's server and a coordinator that joins the host later finds the server named.
  const hostsOnly = block !== undefined && block !== null && typeof block === "object" && block.host !== undefined &&
                    block.host !== null && typeof block.host === "object" && Array.isArray(block.carries) &&
                    block.carries.length > 0 && block.carries.every(function (name) {
                      return name === "subagents";
                    }) && facts.hostReady();
  const withMcp = carriesCoordinator || hostsOnly;
  const asked = Object.assign({ folder: proc.folder, served: servedOf(vendorFacts, spec.mode) }, failureOf(vendorFacts));
  if (withMcp) {
    asked.mcp = true;
    // A key that can carry a coordinator is opened held: its CLI's own hook clock is the ceiling, which the relay clamps by
    // the longest the CLI takes less the margin its clock needs to start (0 names none).
    asked.held = true;
    asked.hook_max_s = hookMaxOf(facts.modeFacts("mcp"));
  }
  let opened = null;
  try {
    opened = reactor.op("relay.open", asked);
  } catch (failure) {
    console.warn("cli_host: the relay key of a process was not opened, so it runs with no relay: " + describe(failure));
    return none;
  }
  if (typeof opened.key !== "string" || opened.key === "") {
    // A serve handler that refuses to serve this process says why; the process is not started without its tools.
    const why = text(opened.stage_refusal);
    throw { error: why === ""
      ? facts.words("cli_host.relay_refused_unsaid", { plugin: facts.pluginId() })
      : facts.words("cli_host.relay_refused", { plugin: facts.pluginId(), why: why }) };
  }
  // A mode that runs behind a hook needs the hook command line for its shell: a start with none would leave the CLI's
  // tools running with nothing in front of them. Only the argv shell has no line and starts from the hook's words alone.
  const shell = text(facts.modeFacts(spec.mode).hook_shell);
  const words = Array.isArray(opened.hook) && opened.hook.length > 0;
  if (shell !== "" && text(opened.hook_line) === "" && !(shell === "argv" && words)) {
    endProcess({ relayKey: opened.key });
    throw { error: facts.words("cli_host.no_hook_line", { plugin: facts.pluginId() }) };
  }
  const hookMs = hookClockOf(proc.folder);
  hookClocks.set(opened.key, hookMs);
  const gained = { args: [], env: [], env_set: {}, files: [], cwd: opened.stage, key: opened.key };
  gained.env_set[SESSION_ENV] = opened.key;
  // The CLI's own hook clock is the key's ceiling (the hook clock for a key that cannot carry a coordinator); the library's
  // verdict timer stays the hook clock.
  const ceilingS = typeof opened.held_ceiling_s === "number" && opened.held_ceiling_s > 0 ? opened.held_ceiling_s : Math.floor(hookMs / 1000);
  gained.relay = { hook: Array.isArray(opened.hook) ? opened.hook : [], hook_timeout_s: ceilingS,
                  hook_line: text(opened.hook_line), stage_path: text(opened.stage_path) };
  if (withMcp) {
    gained.relay.mcp = Array.isArray(opened.mcp) ? opened.mcp : [];
  }
  if (withMcp) {
    // The key opened with MCP names Beethoven's server and lists the tools it serves: what a start that names none is given.
    gained.server_name = text(opened.server_name);
    gained.served = Array.isArray(opened.served) ? opened.served : [];
  }
  gained.working_dir = text(opened.working_dir);
  return gained;
}

/** The word on the relay's MCP command line that the tools of the session's agent follow (bvn_relay's kToolsArg). */
const TOOLS_ARG = "--tools";

/** The names in @p list, a list of names or of objects that name themselves, each once and in the order first given. */
function namesIn(list) {
  const out = [];
  for (const one of Array.isArray(list) ? list : []) {
    const name = typeof one === "string" ? one : one !== null && typeof one === "object" ? text(one.name) : "";
    if (name !== "" && out.indexOf(name) < 0) {
      out.push(name);
    }
  }
  return out;
}

/** The server and the tools a session's request is opened with, the one reader every place that needs them calls. A request
 *  names them in one of two forms: a request that names Beethoven's server lists the tools it serves in `served`, and a
 *  plain call whose caller serves tools lists their names in `served_tools`. `server` is the request's own `server_name`
 *  ("" when it names none: a caller that has a process's server to fall back on does so itself); `tools` are the names in
 *  `served` when it lists any, else those in `served_tools`. */
export function sessionServerAndTools(request) {
  const given = request !== null && typeof request === "object" ? request : {};
  const served = namesIn(given.served);
  return { server: text(given.server_name), tools: served.length > 0 ? served : namesIn(given.served_tools) };
}

export function forSession(procRelay, request) {
  const tools = sessionServerAndTools(request).tools;
  if (tools.length === 0 || !Array.isArray(procRelay.mcp) || procRelay.mcp.length === 0) {
    return procRelay;
  }
  return Object.assign({}, procRelay, { mcp: procRelay.mcp.concat([TOOLS_ARG, tools.join(",")]) });
}

export function endProcess(proc) {
  const key = proc !== null && typeof proc === "object" && typeof proc.relayKey === "string" ? proc.relayKey : "";
  if (key === "") {
    return;
  }
  decisions.delete(key);
  hookClocks.delete(key);
  proc.relayKey = "";
  try {
    reactor.op("relay.close", { key: key });
  } catch (failure) {
    console.debug("cli_host: a relay key was not closed: " + describe(failure));
  }
}

export function callOver(callId) {
  if (typeof callId === "string" && callId !== "") {
    router.callEnded(callId);
  }
}

export function endCalls() {
  for (const agent of router.boundAgents()) {
    try {
      reactor.op("serve.end", { agent: agent });
    } catch (failure) {
      console.debug("cli_host: the served calls of an agent were not stopped: " + describe(failure));
    }
  }
}

export function stopCall(call) {
  const agent = router.agentOf(call);
  // The flights of the stopped call: those filed under it, and those its agent serves (the hook names the call's session,
  // which is not the id the call is stopped by). Each is cancelled alone; no served call of any other agent is touched.
  const ids = [];
  for (const [id, flight] of flights) {
    if (flight.call === call || (agent !== "" && flight.agent === agent)) {
      ids.push(id);
    }
  }
  for (const id of ids) {
    cancelFlight(id);
  }
}

export function bindCaller(proc, call, agent, role) {
  void proc;
  if (typeof agent === "string" && agent !== "") {
    router.bind(call, agent);
  }
  if (typeof role === "string" && role !== "") {
    router.setRole(call, role);
  }
}

export function endCaller(proc, call) {
  router.unbind(call);
  context.forget(proc, call);
}

/** Reads a hook's standing from the role of the session it came from (`session_call`), the one place every vendor's hooks
 *  are judged by: a hook of a coordinator agent's session (a coordinator's or an orchestrator's) carries that call as `coordinator_call`,
 *  and a subagent's hook of any other session is served under that session's call. A hook that names no session call, or
 *  names no caller (a coordinator agent's own process names none), or already says which coordinator agent's it is, or whose session call holds no
 *  role (its turn is over), is left as the vendor read it. */
function withStanding(call) {
  const home = text(call.session_call);
  const record = home === "" ? null : router.recordOf(home);
  if (home === "" || text(call.caller) === "" || text(call.coordinator_call) !== "" || record === null || record.role === "") {
    return call;
  }
  // A leading role (a coordinator's or an orchestrator's) holds a coordinator agent's standing for its hooks.
  if (record.leads) {
    return Object.assign({}, call, { coordinator_call: home });
  }
  return text(call.caller) === home ? call : Object.assign({}, call, { caller: home });
}

/** Cancels the one served call @p id (the host stops that call alone and its agent's others run on). */
function cancelFlight(id) {
  try {
    reactor.op("serve.cancel", { id: id });
  } catch (failure) {
    console.debug("cli_host: the served call " + id + " was not cancelled: " + describe(failure));
  }
}

/** The host tells a served call is held for the coordinator: its verdict has no clock of the library's from now on, and the
 *  relay is told the hook is held, so its own deadline moves to the key's ceiling. */
function onHeld(event) {
  const flight = flights.get(event.id);
  if (flight === undefined) {
    return;
  }
  flight.clock.cancel();
  if (flight.frame === "") {
    return;
  }
  try {
    reactor.op("relay.hold", { frame: flight.frame });
  } catch (failure) {
    console.debug("cli_host: the relay was not told a hook is held: " + describe(failure));
  }
}

/** The relay side of a hook went away before the hook was answered: the served call of that hook is given up. */
function onGone(event) {
  const id = frameFlights.get(text(event.frame));
  if (id !== undefined) {
    cancelFlight(id);
  }
}

/** The events of the host the library handles beyond the ones it awaits, by name. */
const FLIGHT_EVENTS = {
  "serve.held": onHeld,
  "relay.gone": onGone,
};
for (const name of Object.keys(FLIGHT_EVENTS)) {
  reactor.on(name, FLIGHT_EVENTS[name]);
}

/** Waits for the verdict of the serve request @p id of the hook @p frame (the hook's frame, "" for a permission request) of
 *  the call @p call served by @p agent, at most the key's hook clock: a verdict that does not come is a refusal, and the waiter for it is
 *  dropped (a late verdict finds none). A call announced held stops the clock, and its verdict is waited for with none. */
async function verdictOf(id, key, call, agent, frame) {
  const clock = reactor.timer(hookClocks.has(key) ? hookClocks.get(key) : DEFAULT_HOOK_MS);
  flights.set(id, { call: call, agent: agent, frame: frame, clock: clock });
  if (frame !== "") {
    frameFlights.set(frame, id);
  }
  clock.done.then(function (event) {
    if (event !== null) {
      // The hook is answered refused, so the one call the host is still working on for it is given up with it.
      cancelFlight(id);
      // The reactor settles and forgets the waiter of an id when an event for it arrives.
      reactor.dispatch({ event: "serve.verdict", id: id, verdict: { allow: false, reason: facts.prompt("cli_host.verdict_late") } });
    }
  });
  try {
    const told = await reactor.awaitEvent(id);
    return told !== null && typeof told === "object" && told.verdict !== null && typeof told.verdict === "object" ? told.verdict : {};
  } finally {
    clock.cancel();
    flights.delete(id);
    if (frame !== "" && frameFlights.get(frame) === id) {
      frameFlights.delete(frame);
    }
  }
}

/** The caller a permission request of @p proc belongs to: the caller it names; when it names none (or "main"), the call
 *  it names when that call is on the process. The old engine also resolved a request's agent from its call. */
function permissionSubject(proc, event) {
  const caller = text(event.caller);
  if (caller !== "" && caller !== "main") {
    return caller;
  }
  const named = text(event.call);
  return named !== "" && proc.calls.has(named) ? named : caller;
}

export function holdPermission(proc, inbound, event) {
  const key = typeof proc.relayKey === "string" ? proc.relayKey : "";
  const subject = permissionSubject(proc, event);
  let agent = router.route({ caller: subject });
  if (agent === "") {
    // A process that holds one call answers a request that names no caller as that call's own.
    agent = soleCallAgent(proc, subject);
  }
  if (key === "" || typeof agent !== "string" || agent === "" || !inbound.isRequest) {
    return false;
  }
  const request = Object.assign({}, event);
  delete request.name;
  let sent = null;
  try {
    sent = reactor.op("serve.permit", { agent: agent, key: key, call: subject, request: request });
  } catch (failure) {
    console.warn("cli_host: a permission request was not put to the host: " + describe(failure));
    return false;
  }
  verdictOf(sent.id, key, subject, agent, "").then(function (verdict) {
    // A request whose call or process is over is dropped: there is nothing left to answer. The call is the one the request
    // names (a request of a coordinator's subagent names the coordinator's call and the subagent as its caller), else the
    // subject itself.
    const named = text(event.call) !== "" ? text(event.call) : subject;
    if (proc.dead || (named !== "" && named !== "main" && !proc.calls.has(named))) {
      return;
    }
    try {
      const worded = facts.vendor().cliHookReply({
        state: stateOf(proc),
        decision: { hook: "permission", allow: verdict.allow === true, reason: text(verdict.reason) },
        request: request,
      });
      const reply = worded !== null && typeof worded === "object" ? worded.reply : undefined;
      table.writeLines(proc, [proc.rpc.frameReply(inbound.id, reply)]);
    } catch (failure) {
      console.warn("cli_host: the answer to a permission request could not be written: " + describe(failure));
    }
  }, function (failure) {
    console.warn("cli_host: the wait for a permission verdict failed: " + describe(failure));
  });
  return true;
}

/** The name a caller's served calls are recorded under: the host conversation's own caller is "main". */
function flightName(caller) {
  return caller === "" ? "main" : caller;
}

function recordDecision(key, caller, callId) {
  if (!hookClocks.has(key)) {
    // The key is closed: a hook that was still being served when its process ended leaves nothing behind.
    return;
  }
  if (!decisions.has(key)) {
    decisions.set(key, []);
  }
  decisions.get(key).push({ name: flightName(caller), id: callId });
}

/** Takes the decision a tool call the stream showed pairs with off @p list: by its call id alone, whichever caller the
 *  stream gives it (the caller is a second key that can disagree with the one the hook was decided under); a call with
 *  no id by its caller, the host conversation's own being "main" whether the CLI names it so or not. */
function takeDecision(list, caller, callId) {
  const name = flightName(caller);
  const at = list.findIndex(function (one) {
    return callId !== "" ? one.id === callId : one.id === "" && one.name === name;
  });
  if (at < 0) {
    return false;
  }
  list.splice(at, 1);
  return true;
}

export function decided(proc, caller, callId) {
  const key = typeof proc.relayKey === "string" ? proc.relayKey : "";
  // A process with no relay key decides nothing at the hook: its tool calls are not checked.
  if (key === "") {
    return true;
  }
  const list = decisions.get(key);
  return list !== undefined && takeDecision(list, caller, callId);
}

export function done(proc, caller, callId) {
  const key = typeof proc.relayKey === "string" ? proc.relayKey : "";
  const list = decisions.get(key);
  if (list !== undefined) {
    takeDecision(list, caller, callId);
  }
  router.callEnded(callId);
}

/** The vendor's words for the decision of @p call, a tool hook of @p proc: the decision names the argument the call's
 *  rewrite replaces, the verdict's when it names one, and the vendor is given the process's state. */
function replyFor(proc, call, decision) {
  const own = call !== null && typeof call === "object" ? text(call.rewrite_key) : "";
  const named = text(decision.rewrite_key);
  // The decision also names the process's stage root, the folder its CLI works in, so a vendor that words a path below it needs
  // no process state for that.
  const root = proc.relay !== null && typeof proc.relay === "object" ? text(proc.relay.stage_path) : "";
  const worded = Object.assign({ hook: "tool", stage_root: root }, decision, { rewrite_key: named !== "" ? named : own });
  return facts.vendor().cliHookReply({ state: stateOf(proc), decision: worded });
}

/** The call of @p proc a hook of @p caller belongs to: the caller's own call when the process holds it; for a hook that
 *  names no caller (or "main"), the one call on the process; "" otherwise. */
function callOfCaller(proc, caller) {
  if (caller !== "" && proc.calls.has(caller)) {
    return caller;
  }
  // A conversation the process opened for a call (a loopback mode) is that call's.
  const opened = caller !== "" && proc.conversations !== undefined ? proc.conversations.get(caller) : undefined;
  if (opened !== undefined && proc.calls.has(opened)) {
    return opened;
  }
  return (caller === "" || caller === "main") && proc.calls.size === 1 ? proc.calls.keys().next().value : "";
}

/** The reply to a hook that asks for context (the turn's, or the one after a tool): in the vendor's words when it has
 *  words for it, else the text as it is. */
function contextWords(proc, hook, words) {
  try {
    const decision = { hook: hook, context_text: words };
    const worded = facts.vendor().cliHookReply({ state: stateOf(proc), decision: decision });
    if (worded !== null && typeof worded === "object" && worded.exit_code === 0 && typeof worded.stdout === "string") {
      return worded;
    }
  } catch (failure) {
    console.debug("cli_host: the vendor has no words for a " + hook + " reply, the text stands: " + describe(failure));
  }
  return { stdout: words, exit_code: 0 };
}

/** Whether the process holds calls and none of them has an agent: no call offered its tools to anyone, so no hook of the
 *  process will ever be served. */
function neverServed(proc) {
  if (proc.calls.size === 0) {
    return false;
  }
  for (const call of proc.calls.keys()) {
    if (router.agentOf(call) !== "") {
      return false;
    }
  }
  return true;
}

/** Whether @p caller is a call of the process that offers its tools to no one: a session Beethoven serves nothing, however many
 *  other calls on the same process are served. Its hooks will never be served, whatever else the process holds. */
function callerNeverServed(proc, caller) {
  return caller !== "" && proc.calls.has(caller) && router.agentOf(caller) === "";
}

/** The agent of a hook on a process that holds one call: that call's agent, or "". A hook that names no caller is the call's
 *  own. A hook that names a caller (a subagent the call's CLI started, which no event of the stream binds) is the call's too
 *  on a process that carries no other session; on a process shared by many, an unbound caller is never guessed. A start of a subagent
 *  (@p isSpawn) is the host session's own by nature and is the call's; any other call of the host session itself is bound to no one. */
function soleCallAgent(proc, caller, isSpawn) {
  const named = caller !== "" && caller !== "main";
  if (proc.calls.size !== 1 || (named && proc.shared === true)) {
    return "";
  }
  // A coordinator agent carried as a subagent has a conversation of its own, whose calls name it. A hook that names no caller is the
  // host conversation's own, which belongs to another coordinator agent or to nobody: it is never the carried coordinator agent's.
  if (!named && proc.calls.values().next().value.leads === true) {
    return "";
  }
  // A call carried as a subagent of a host session has a conversation of its own, whose calls name it. A call that names no caller
  // is the host session's own (the host model is not any carried agent): it is bound to no one, so it is never served under the grant
  // of the one worker the process happens to hold. The host is refused in the words of a call no work serves, and the log says so once.
  if (!named && proc.calls.values().next().value.hosted === true && isSpawn !== true) {
    if (proc.hostCallWarned !== true) {
      proc.hostCallWarned = true;
      console.warn("cli_host: " + facts.pluginId() + ": a tool call of the host session itself (it names no carried agent) was refused: " +
                   "it is served under no agent's grant, whatever calls the process carries");
    }
    return "";
  }
  return router.agentOf(proc.calls.keys().next().value);
}

/** The state the vendor's hook reading is given: what the process's last open and read left. */
function stateOf(proc) {
  const own = proc.state !== null && typeof proc.state === "object" ? proc.state : {};
  if (proc.learned === undefined || Object.keys(proc.learned).length === 0) {
    return own;
  }
  return mergePatch(own, proc.learned);
}

function isPlain(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @p base with the members of @p patch laid over it; an object met in both is merged in part. Nothing is changed in place. */
function mergePatch(base, patch) {
  const out = Object.assign({}, base);
  for (const name of Object.keys(patch)) {
    out[name] = isPlain(out[name]) && isPlain(patch[name]) ? mergePatch(out[name], patch[name]) : patch[name];
  }
  return out;
}

/** The members of @p after that are new or changed against @p before, as a merge patch: an object changed in part is given
 *  in part. A member @p after no longer holds is not listed, so what a hook learned is only ever added to. */
function learnedOf(before, after) {
  const patch = {};
  if (!isPlain(after)) {
    return patch;
  }
  for (const name of Object.keys(after)) {
    if (!isPlain(before) || !(name in before)) {
      patch[name] = after[name];
    } else if (JSON.stringify(before[name]) !== JSON.stringify(after[name])) {
      if (isPlain(before[name]) && isPlain(after[name])) {
        const inner = learnedOf(before[name], after[name]);
        if (Object.keys(inner).length > 0) {
          patch[name] = inner;
        }
      } else {
        patch[name] = after[name];
      }
    }
  }
  return patch;
}

/** The input an allowed call of a tool of Beethoven's MCP server runs on: the CLI's own arguments, unchanged, and on a
 *  CLI that pairs by nonce the nonce the serve handler minted for the admission, as `_bvn_ticket`. The MCP request that follows
 *  carries it in its arguments, and the serve handler finds the admission by it. It names the nonce in the verdict and
 *  rewrites nothing of the call, so without this the CLI would be allowed on an empty input with nothing to pair by. */
function mcpArgs(call, verdict) {
  const own = call.args !== null && typeof call.args === "object" && !Array.isArray(call.args) ? call.args : {};
  const args = Object.assign({}, own);
  const nonce = text(verdict.nonce);
  if (nonce !== "") {
    args._bvn_ticket = nonce;
  }
  return args;
}

/** The forms that redirect the native tool to a member of its own input, which that input must therefore hold. */
const REWRITING_FORMS = ["read", "write", "edit", "command"];

/** The input an allowed call runs on: the CLI's own input with only the member the verdict rewrites replaced. The serve handler's
 *  verdict holds the rewritten member alone; handing it on as it is would run the tool without the rest of its input. A
 *  verdict that rewrites nothing is handed on as it is. */
function overlayRewrite(call, verdict, args) {
  const key = text(verdict.rewrite_key) !== "" ? text(verdict.rewrite_key) : text(call.rewrite_key);
  if (key === "" || args === null || typeof args !== "object" || !(key in args)) {
    return args;
  }
  const own = call.args !== null && typeof call.args === "object" && !Array.isArray(call.args) ? call.args : {};
  // Every member the verdict holds replaces the CLI's own (the serve handler holds the rewritten member alone, a double may hold
  // more, such as the folder a command runs in); what the verdict does not hold stays the CLI's.
  return Object.assign({}, own, args);
}

/** The folder handle of the session the hook of @p caller belongs to, when that session has a folder of its own: the root
 *  its served calls are served in. "" for a call served in the key's own folder. */
function rootOf(proc, caller) {
  const call = callOfCaller(proc, caller);
  const slot = call === "" ? undefined : proc.calls.get(call);
  return slot !== undefined && typeof slot.folder === "string" ? slot.folder : "";
}

/** The call a hook of a coordinator's session belongs to for everything the library keeps by call (its folder, its context, what
 *  its served calls brought): the coordinator's call when the vendor says the hook is the coordinator's or one of its subagents', else
 *  the caller itself. */
function homeOf(call) {
  return text(call.coordinator_call) !== "" ? text(call.coordinator_call) : text(call.caller);
}

/** The hook as the host is told it: the coordinator's own hook (the vendor says the caller is the coordinator's call) names no caller,
 *  the name the coordinator's host knows its coordinator by; any other caller keeps its own. The library itself goes on keying by
 *  the call. */
function hostFacing(call) {
  if (text(call.coordinator_call) !== "" && text(call.caller) === text(call.coordinator_call)) {
    return Object.assign({}, call, { caller: "" });
  }
  return call;
}

/** The turn's context, for the caller the vendor read: never served as a call of its own. */
function answerContextHook(proc, call) {
  return contextWords(proc, "context", context.hookText(proc, callOfCaller(proc, homeOf(call))));
}

/** The context of a tool that ran: what its served call brought, never served as a call of its own. */
function answerAfterToolHook(proc, call) {
  const brought = context.afterTool(proc, text(call.call_id));
  // The host's own start or continue of a subagent (a tool of the spawn form, in the host's own conversation) is answered with the
  // one-word rule: the CLI's tool result asks the host for a sentence, and the host writes only the ack word. A subagent's own
  // tool is no start and no end, so it is given no such rule.
  const entry = facts.ownToolEntry(text(call.tool));
  const own = text(call.caller) === "" || text(call.caller) === "main";
  if (own && entry !== undefined && entry !== null && entry.form === "spawn") {
    const rule = facts.words("cli_host.hand_back", { ack: facts.prompt("cli_host.ack") });
    return contextWords(proc, "after_tool", brought === "" ? rule : brought + "\n\n" + rule);
  }
  return contextWords(proc, "after_tool", brought);
}

/** A status the CLI reported for a call (a retry of a request the provider refused). When the facts name it a limit, the
 *  call's turn ends at once as that limit with the CLI's words, since the CLI keeps retrying and never answers the turn;
 *  any other status is left to the CLI, with one line said. The hook is answered as the vendor words a status reply. */
function answerStatusHook(proc, call) {
  const answer = contextWords(proc, "status", "");
  const which = facts.limitOf(text(call.reason), text(call.message));
  if (which === "") {
    console.debug("cli_host: " + facts.pluginId() + " reports a " + text(call.status) + " (" + text(call.reason) + "): " +
                  text(call.message) + "; left to the CLI");
    return answer;
  }
  const named = callOfCaller(proc, homeOf(call));
  const slot = named === "" ? undefined : proc.calls.get(named);
  if (slot === undefined || slot.ended === true || slot.hosted === true) {
    console.debug("cli_host: " + facts.pluginId() + " reports a " + which + " limit for a call that is not running; nothing to end");
    return answer;
  }
  console.warn("cli_host: " + facts.pluginId() + " reports a " + which + " limit (" + text(call.reason) + "): " + text(call.message) +
               "; the turn of call " + named + " ends");
  session.endOnLimit(proc, slot, named, which, text(call.message));
  return answer;
}

/** A usage hook (a finished model step the vendor counted into the state its reading returned) adds nothing to the call and
 *  is never served as one; the state it learned is kept by serveHook. It is answered as the vendor words a usage reply. */
function answerUsageHook(proc, _call) {
  return contextWords(proc, "usage", "");
}

/** The hooks answered without being served as a call, by the hook's name: each takes the process and the generic call. */
const QUIET_HOOKS = {
  usage: answerUsageHook,
  context: answerContextHook,
  after_tool: answerAfterToolHook,
  status: answerStatusHook,
};

/** A shell tool's command that only looks (lists, reads, shows the run's changes, searches, echoes) is a call of the answer
 *  form: the shell's lookups are the library's, so the tool's entry says only which argument holds the command line
 *  (`command_arg`) and the folder it starts in (`folder_arg`), and the shell it runs is read from the entry. A command that
 *  is more than a lookup stays the vendor's call. One lookup is the tool and its arguments; a chain, or a part that only
 *  echoes or names the folder, is the call's parts, answered in the order written. */
function readShellLookups(call, entry, shell) {
  const commandArg = text(entry.command_arg);
  if (commandArg === "" || shell === "" || call.args === null || typeof call.args !== "object") {
    return;
  }
  const meant = shellLookups.readCommand(text(call.args[commandArg]), text(call.args[text(entry.folder_arg)]), shell);
  if (meant === null) {
    return;
  }
  call.form = "answer";
  call.rewrite_key = "";
  const only = meant.parts.length === 1 && !meant.chained && text(meant.parts[0].tool) !== "";
  call.served_tool = only ? meant.parts[0].tool : "";
  call.served_args = only ? meant.parts[0].args : {};
  call.served_parts = only ? [] : meant.parts;
}

/** Serves one hook: the vendor reads it, and the library goes by the hook the vendor read. A context or after-tool hook
 *  is answered with its context; a tool hook is decided by the agent it names, and the vendor words the decision. */
async function serveHook(proc, event, input) {
  const vendorFacts = facts.readFacts();
  const readWith = stateOf(proc);
  // The moment is the word the hook command passed to the relay; the CLI's own input never names it.
  const moment = text(event.moment);
  const told = Object.assign({}, input);
  delete told.hook_moment;
  if (moment !== "") {
    told.hook_moment = moment;
  }
  // The vendor reads a call by its facts and by the shell its tool runs in on this platform (a shell tool's lookups).
  const toolEntry = facts.ownToolEntry(text(told.tool));
  const shell = toolEntry !== undefined && toolEntry !== null ? facts.shellOf(toolEntry) : "";
  const read = facts.vendor().cliHook({ state: readWith, input: told, facts: vendorFacts, shell: shell });
  const readCall = read !== null && typeof read === "object" ? read.call : undefined;
  // What the hook is, by the role of the session it came from: one reading for every vendor.
  let call = readCall !== null && typeof readCall === "object" ? withStanding(readCall) : readCall;
  if (call !== null && typeof call === "object" && call.hook === "tool" && text(call.coordinator_call) === "" &&
      carry.leads(proc, text(call.caller))) {
    // The caller is the conversation of a coordinator agent the host carries as a subagent: the call is that coordinator agent's own, so its
    // host is told it as its coordinator's call (with no caller), never as a call of a caller of its own.
    call = Object.assign({}, call, { coordinator_call: text(call.caller) });
  }
  if (read !== null && typeof read === "object" && read.state !== undefined) {
    // What the hook learned stays for every later hook, whatever state the process's agent hands in meanwhile.
    const patch = learnedOf(readWith, read.state);
    if (Object.keys(patch).length > 0) {
      proc.learned = mergePatch(proc.learned === undefined ? {} : proc.learned, patch);
    }
  }
  if (call !== null && typeof call === "object" && call.hook === "tool" && toolEntry !== undefined && toolEntry !== null) {
    readShellLookups(call, toolEntry, shell);
  }
  if (call === null || typeof call !== "object") {
    // A hook the vendor reads as no call cannot be judged: it fails closed as the relay itself does.
    const fail = failureOf(vendorFacts);
    return { stdout: text(fail.fail_stdout), exit_code: typeof fail.fail_exit_code === "number" ? fail.fail_exit_code : 2 };
  }
  const quiet = Object.prototype.hasOwnProperty.call(QUIET_HOOKS, call.hook) ? QUIET_HOOKS[call.hook] : undefined;
  if (quiet !== undefined) {
    return quiet(proc, call);
  }
  let verdict = null;
  let served = "";
  // The form the vendor's facts give the tool, once the call is asked of its agent ("" for a start or a refusal).
  let form = "";
  // A start of a subagent is one the vendor names a type for, or one of a tool the facts' table gives the spawn form: a CLI
  // lets a start name no type at all (the host session's start does not), and it is still a start, never a served call.
  const startEntry = facts.ownToolEntry(call.tool);
  const isSpawn = (typeof call.spawn === "string" && call.spawn !== "") ||
                  (startEntry !== undefined && startEntry !== null && startEntry.form === "spawn");
  // A decision on a start is told to the carrying module before it is answered, so a request its host never starts can
  // say what the hook did with the start; any other decision is only answered.
  const decide = function (decision) {
    if (isSpawn) {
      carry.startHeard(proc, call, decision.allow === true, text(decision.reason));
    }
    return replyFor(proc, call, decision);
  };
  if (isSpawn && router.admitsSpawn(call, event.key)) {
    // A start the host asked for by ticket: it runs on the rewrite its expectation named.
    verdict = { allow: true, rewrite: router.spawnRewrite(call) };
  } else if (startEntry !== undefined && startEntry !== null && startEntry.form === "inert" &&
             router.isFinished(text(call.caller))) {
    // A carried subagent whose request has ended has no agent left to ask. What the CLI still does about it (the host
    // collecting it with its wait) is of the inert form: it serves nothing, so it runs on the CLI's own input.
    verdict = { allow: true };
  } else {
    if (router.isStopped(text(call.caller))) {
      // The agent was stopped: its later calls are refused with the tell that asks it to halt and stand by.
      recordDecision(event.key, text(call.caller), text(call.call_id));
      return decide({
        allow: false,
        args: {},
        reason: facts.prompt("cli_host.stopped"),
      });
    }
    let agent = router.route(call);
    if (typeof agent !== "string" || agent === "") {
      // A process that holds one call serves a hook that names no caller as that call's own, and so a subagent of that call
      // that no one has bound (a process of its own carries no one else's).
      const sole = soleCallAgent(proc, text(call.caller), isSpawn);
      if (sole !== "") {
        agent = sole;
      }
    }
    if (typeof agent !== "string" || agent === "") {
      // A caller no one binds yet is asked to call again, but only when it will be bound: a caller that is itself a call
      // offering no tools, or any caller of a process whose every call offers none, is never served, and is told to answer
      // from what it was given.
      const never = neverServed(proc) || callerNeverServed(proc, text(call.caller));
      const again = !never && agent !== null && typeof agent === "object" && agent.again === true;
      recordDecision(event.key, text(call.caller), text(call.call_id));
      let reason = facts.prompt("cli_host.no_agent");
      if (never) {
        reason = facts.prompt("cli_host.never_served");
      } else if (again) {
        reason = facts.prompt("cli_host.not_ready");
      }
      return decide({
        allow: false,
        args: {},
        reason: reason,
      });
    }
    let sent = null;
    if (isSpawn) {
      // A start no ticket admits is the CLI's own subagent: the host refuses it, with the tools the caller has.
      sent = reactor.op("serve.spawn", { agent: agent, key: event.key, hook: hostFacing(call) });
    } else {
      const entry = facts.ownToolEntry(call.tool);
      // A tool of an MCP server the table does not name (a table cannot name every server's tools) is a call of that server:
      // the serve handler decides it by the server and what it serves. Any other tool the table does not name is denied.
      const ofServer = text(call.mcp_server) !== "" ? "mcp" : "deny";
      form = entry !== undefined && entry !== null && typeof entry.form === "string" ? entry.form : ofServer;
      // A call the vendor read as a tool of another form than its tool's entry (a lookup made through a shell tool, read as
      // the tool it means) is served in the form the vendor names.
      if (text(call.form) !== "") {
        form = text(call.form);
      }
      // A form that redirects the native tool to a member of its input needs that member in the CLI's own input; a call
      // without it is refused before anything is served, as the old engine judged it.
      const own = call.args !== null && typeof call.args === "object" && !Array.isArray(call.args) ? call.args : {};
      if (text(call.refusal) === "" && REWRITING_FORMS.indexOf(form) >= 0 &&
          (text(call.rewrite_key) === "" || !(text(call.rewrite_key) in own))) {
        recordDecision(event.key, text(call.caller), text(call.call_id));
        return replyFor(proc, call, {
          allow: false,
          args: {},
          reason: facts.words("cli_host.cannot_serve", { tool: text(call.tool) }),
        });
      }
      // The vendor's own refusal leads; a denied tool is told its own entry's tell.
      const tell = text(call.refusal) !== "" ? text(call.refusal) : form === "deny" && entry !== undefined && entry !== null ? text(entry.tell) : "";
      const asked = {
        agent: agent,
        key: event.key,
        form: form,
        // A call of the mcp form is a call of a tool of the server: the vendor's name for it is Beethoven's tool. Any other
        // form carries Beethoven's own tool for the vendor's tool.
        served_tool: form === "mcp" ? text(call.served) : text(call.served_tool),
        args: call.served_args !== null && typeof call.served_args === "object" ? call.served_args : {},
        parts: Array.isArray(call.served_parts) ? call.served_parts : [],
        rewrite_key: text(call.rewrite_key),
        caller: text(hostFacing(call).caller),
        call_id: text(call.call_id),
        tool: text(call.tool),
        refusal: tell,
        // A vendor that names no server for a call of the mcp form means the server its facts name.
        // Any other form is no call of the server, so it carries none.
        mcp_server: text(call.mcp_server) !== "" ? text(call.mcp_server) : form === "mcp" ? text(vendorFacts.mcp_server) : "",
        // A call on a process whose start named a server is on that server.
        server_name: text(proc.serverName) || text(vendorFacts.mcp_server),
      };
      // The tool's own shell: one form can hold tools of different shells, and a command is quoted for its own tool's.
      if (entry !== undefined && entry !== null && facts.shellOf(entry) !== "") {
        asked.shell = facts.shellOf(entry);
      }
      // A session with a folder of its own works there: its paths map against that folder, as the old engine bound it.
      const root = rootOf(proc, homeOf(call));
      if (root !== "") {
        asked.root = root;
      }
      sent = reactor.op("serve.call", asked);
    }
    const caller = text(call.caller);
    const own = callOfCaller(proc, homeOf(call));
    verdict = await verdictOf(sent.id, event.key, own !== "" ? own : (caller === "" ? "main" : caller), agent, text(event.frame));
    if (!isSpawn) {
      // What the call brought beyond its own answer waits for the after-tool hook, the next ask or the next message.
      context.noteBrought(proc, homeOf(call), text(call.call_id), verdict.brought);
      // The user's answers to the questions a carried subagent's calls posted ride the result of its next served call.
      served = context.servedAnswers(proc, agent, text(call.caller));
    }
  }
  recordDecision(event.key, text(call.caller), text(call.call_id));
  let args = verdict.args !== undefined ? verdict.args : verdict.rewrite;
  if (args === undefined || args === null || (typeof args === "object" && !Array.isArray(args) && Object.keys(args).length === 0)) {
    // A call the agent allows and rewrites nothing of runs on the input the CLI called with, as the old engine's allow did.
    args = verdict.allow === true && call.args !== null && typeof call.args === "object" && !Array.isArray(call.args)
      ? Object.assign({}, call.args)
      : {};
  }
  if (form === "mcp" && verdict.allow === true) {
    args = mcpArgs(call, verdict);
  } else if (!isSpawn && verdict.allow === true) {
    args = overlayRewrite(call, verdict, args);
  }
  const reason = [text(verdict.reason), served].filter(function (piece) {
    return piece !== "";
  }).join("\n\n");
  // The decision carries whatever the verdict named: the ticket a served command runs against, the stage the native tool is
  // pointed at, the line it runs and the answer a refused native call gives as its reason.
  return decide({
    allow: verdict.allow === true,
    args: args,
    reason: reason,
    rewrite_key: text(verdict.rewrite_key),
    ticket: text(verdict.ticket),
    stage_path: text(verdict.stage_path),
    run_line: text(verdict.run_line),
    answer: text(verdict.answer),
    // The answer is the call's own output, not the reason of a refusal.
    as_output: verdict.as_output === true,
  });
}

/** Answers one hook of the host with the reply the library worked out; a failure denies it. */
async function answerHook(event) {
  let reply = { stdout: "", exit_code: 2 };
  try {
    const proc = table.procOfRelayKey(event.key);
    const input = JSON.parse(event.input);
    if (proc !== null && input !== null && typeof input === "object") {
      reply = await serveHook(proc, event, input);
    }
  } catch (failure) {
    console.warn("cli_host: a hook could not be served: " + describe(failure));
  }
  try {
    reactor.op("relay.answer", { frame: event.frame, stdout: text(reply.stdout), exit_code: typeof reply.exit_code === "number" ? reply.exit_code : 2 });
  } catch (failure) {
    console.debug("cli_host: the answer to a hook was not taken: " + describe(failure));
  }
}

reactor.on("relay.hook", function (event) {
  answerHook(event);
});
