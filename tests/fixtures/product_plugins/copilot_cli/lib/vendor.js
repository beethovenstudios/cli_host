// copilot_cli: translates between Beethoven's generic CLI contract and the GitHub Copilot CLI's Agent Client Protocol
// server (copilot --acp), its home folder and its tool hook. Pure: it opens nothing, runs nothing and reads nothing; C++
// does all of that and checks every value this returns. It holds nothing between calls: what a session needs comes back
// in, as state, on every call.
//
// What is known, and from where (cli.json's sources say the same, entry by entry):
//   - the flags, the environment variables, the home folder's files and the rate-limit messages were read from the CLI's
//     own help (copilot --help, copilot help acp, environment, config, permissions, mcp, limits and sessions, on 1.0.114);
//   - the protocol messages are the Agent Client Protocol's own, as the CLI's ACP server reference names them; the hook
//     file, its input and its answer are the hooks reference's; the tool names are the CLI command reference's;
//   - nothing here is recorded from a logged-in run yet. Each guess a recording can settle is marked "not yet recorded".
//
// One process carries every agent: each call opens a session of its own (its folder and Beethoven's server in
// session/new), moves it to its own model and effort before its first prompt, and is stopped with session/cancel. The CLI
// is given a home folder of the session's own (COPILOT_HOME), so the user's own Copilot settings, MCP servers, hooks,
// agents and sessions stay out; the home's config.json is a link to the user's, which names the signed-in account.
//
// The protocol itself is written and read by the library's one reader and writer (cli_host/lib/acp.js), from the acp block
// of this plugin's cli.json: how a permission's options are told apart, how a tool step is paired with its hook, where a
// session lists its models and how it is moved, the login error's code, the turn's usage. What is left here is what data
// cannot say: the start, the session's request, the tool a call names, the hook and its answers.

import * as acp from "plugin:cli_host/lib/acp.js";
import { sessionServerAndTools } from "plugin:cli_host/lib/relay.js";
import { namedArguments, readFacts } from "plugin:cli_host/lib/facts.js";
import { callOf } from "plugin:cli_host/lib/tools.js";

// How this CLI speaks the Agent Client Protocol: the acp block of its cli.json, read by the library's reader and writer.
const acpBlock = () => readFacts().acp;

const text = (v) => (typeof v === "string" ? v : "");
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// The handler a table holds under @p name, or undefined: only the table's own entries count, so a name like
// "constructor" finds nothing.
const handlerFor = (table, name) => (Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined);

// The arguments every start passes (copilot --help on 1.0.114): the ACP server on stdio; no update of its own, so the
// program found is the one that runs; none of the CLI's built-in MCP servers (the GitHub server); none of the project's
// instruction files (AGENTS.md, CLAUDE.md and the rest), since Beethoven gives the system prompt; no question form, since
// no one answers it; no client telemetry; and no file access to the system's temp folder, so the session's own folder is
// the only one the CLI opens without asking.
const START_ARGS = ["--acp", "--no-auto-update", "--disable-builtin-mcps", "--no-custom-instructions", "--no-ask-user",
                    "--disable-client-telemetry", "--disallow-temp-dir"];

// The run's home folder, below the session's own folder; COPILOT_HOME names it.
const HOME = "copilot_home";

// Seconds added to the relay's hook time for the hook's own timeoutSec: the CLI kills a hook past it and lets the call
// run (the hooks reference: a timeout is fail-open for every event), so the CLI's clock must outlast the relay's. An
// allowance for the start of the relay's process, not a measurement.
const HOOK_START_MARGIN_S = 5;

// What the CLI's settings in the run's home switch off (copilot help sessions and copilot help limits on 1.0.114): the
// sync of a session's history to the user's GitHub account, and the switch to the Auto model at a rate limit.
const HOME_SETTINGS = { remoteExport: false, continueOnAutoMode: false };

// The vendor's install command, by platform: the vendor's own installer, never npm. Windows runs WinGet's package
// (GitHub.Copilot) through the system PowerShell by its full path, with the profile skipped and the execution policy
// bypassed, its source and package agreements accepted so it asks nothing; any other platform pipes the vendor's install
// script into bash, which puts the program in ~/.local/bin for a user.
const INSTALLERS = {
  windows: () => ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
                  "-Command",
                  "winget install --id GitHub.Copilot --exact --source winget --accept-source-agreements --accept-package-agreements"],
  posix: () => ["/bin/sh", "-c", "curl -fsSL https://gh.io/copilot-install | bash"],
};

export function installArgv(m) {
  const platform = isObject(m) && m.platform === "windows" ? "windows" : "posix";
  return { argv: INSTALLERS[platform]() };
}

// The hooks file of the run's home (version 1 of the hooks reference): one hook before every tool, started from the
// relay's words with exec and args, so no shell quotes them. Its timeout is the relay's own and a margin; with none named
// the CLI's default stands.
function hooksText(relay) {
  const words = isObject(relay) && Array.isArray(relay.hook) ? relay.hook.filter((w) => typeof w === "string") : [];
  const hook = { type: "command", exec: words.length > 0 ? words[0] : "", args: words.slice(1) };
  if (isObject(relay) && typeof relay.hook_timeout_s === "number" && relay.hook_timeout_s > 0) {
    hook.timeoutSec = relay.hook_timeout_s + HOOK_START_MARGIN_S;
  }
  return JSON.stringify({ version: 1, hooks: { preToolUse: [hook] } }, null, 2) + "\n";
}

// The turn's prompt: the role's system prompt, then the transcript. The protocol's session/new carries no system prompt,
// and the CLI's own instruction files are switched off.
function promptText(req) {
  const opening = text(req.opening) || text(req.transcript);
  return req.system_prompt ? req.system_prompt + "\n\n" + opening : opening;
}

// The modes a process can start on: a kept conversation is a session of the server mode's process.
const START_MODES = { server: true, conversation: true };

export function cliStart(m) {
  const req = m.request;
  if (handlerFor(START_MODES, text(m.mode)) === undefined) throw new Error("copilot_cli: no mode named " + m.mode);
  const home = req.dir + "/" + HOME;
  return {
    args: START_ARGS.slice(),
    env_set: {
      COPILOT_HOME: home,
      COPILOT_AUTO_UPDATE: "false",
      COPILOT_TELEMETRY_DISABLED: "true",
      COPILOT_PLUGIN_DIR_ONLY: "true",
      COPILOT_DISABLE_DESKTOP_NOTIFICATIONS: "1",
    },
    env_unset: [],
    files: [
      { path: HOME + "/settings.json", text: JSON.stringify(HOME_SETTINGS, null, 2) + "\n" },
      // The user's own config.json, which names the signed-in account: a link the host makes (the manifest's folder grant
      // names it as "login"), so the run signs in as the user and what the CLI writes there reaches the user's file.
      { path: HOME + "/config.json", link: "login" },
      { path: HOME + "/hooks/bvn.json", text: hooksText(req.relay) },
    ],
    stdin_lines: [],
    rpc: [acp.initializeRequest()],
    // server is the name of Beethoven's server the start was given ("" when none): the session of a plain call whose
    // caller serves tools is given that server.
    state: { mode: "server", call_timeout_s: req.call_timeout_s > 0 ? req.call_timeout_s : 0, server: text(req.server_name),
             sessions: {}, pending: {} },
  };
}

// The servers a session is given: Beethoven's own, named @p server, started by the CLI from the relay's words with the CLI's
// environment; none when no server is named or the relay gives no words.
function mcpServers(req, server) {
  return acp.mcpServers(isObject(req.relay) ? req.relay.mcp : [], server);
}

// The folder a session works in: the stage root the host makes below the session's own folder, named like the project (the
// stage root of the process's key names it), so the CLI prints paths below a folder named like the project. A process that is
// not served works in the session's own folder.
function workingFolder(req) {
  const relay = isObject(req.relay) ? req.relay : null;
  const path = relay !== null && typeof relay.stage_path === "string" ? relay.stage_path : "";
  const name = path.split(/[\\/]/).filter((part) => part !== "").pop() || "";
  return name === "" ? req.dir : req.dir + "/" + name;
}

// A fresh session for one call. The prompt, the session's model and effort, and its server wait in the state until the CLI
// has named the session.
export function cliOpen(m) {
  const req = m.request;
  const state = acp.copyState(m.state);
  if (req.call_timeout_s > 0) state.call_timeout_s = req.call_timeout_s;
  // A session that serves tools is given Beethoven's server: the one its request names (a coordinator's), else the one the
  // process's start named (a plain call's). A session that serves none is given no server.
  const tools = sessionServerAndTools(req).tools;
  const server = tools.length > 0 ? text(req.server_name) || text(state.server) : "";
  const servers = mcpServers(req, server);
  state.pending[m.call] = { text: promptText(req), model: text(req.model), effort: text(req.effort),
                            server: servers.length > 0 ? server : "", tools };
  return { args: [], env_set: {}, env_unset: [], files: [], stdin_lines: [],
           rpc: [acp.sessionRequest(acpBlock(), workingFolder(req), m.call, { mcpServers: servers })], state };
}

// A later message of a call whose session exists: the library's writer sends it as the session's prompt. A message that
// names a model the session is not on moves the session to it first, on the same session with its conversation kept (by
// its model option, or by session/set_model when the session listed its models as a list); the message waits for the
// move's answer and is sent then. A model the session's list does not hold is refused when the switch is answered,
// before any prompt is sent.
export function cliSend(m) {
  const sent = acp.sendMessage(m.state, m.call, text(m.text), text(m.model), acpBlock());
  return { stdin_lines: [], rpc: sent.rpc, state: sent.state };
}

// The CLI's name for the tool of a permission request: Copilot's own member of the call's _meta when it names one, else
// the call's title. Which member names it is not yet recorded. (A tool step's name is read from the same two places by
// the library's reader, as the acp block's tool_seen.name_sources lists them.)
function toolNameOf(tc) {
  const meta = isObject(tc._meta) && isObject(tc._meta["github.com/copilot"]) ? tc._meta["github.com/copilot"] : {};
  return text(meta.toolName) || text(tc.title);
}

// The call a permission request names, as the generic call Beethoven decides from the call itself: the tool and its input
// translated with the name of Beethoven's server the request's session was given (the start's when the session is not
// known), under the request's own tool call id. The library's reader hands it the request's tool call, the session's
// record and the state, and adds the session's call and the options the CLI offered. The call is filled from the same
// entry of the facts' table as the hook's, so an argument a model put under another name is read here as it is there.
function permissionCall(toolCall, session, state) {
  const call = translate(toolNameOf(toolCall), isObject(toolCall.rawInput) ? toolCall.rawInput : {},
                         serverOfSession(state, isObject(session) ? session : null), "", readFacts());
  call.call_id = text(toolCall.toolCallId);
  return call;
}

// One message the CLI wrote, read by the library's reader of the Agent Client Protocol with this plugin's acp block: a
// request for permission (an event naming the call, which cliHookReply answers from the options the CLI offered), an
// update of a session, or the answer to a request this plugin wrote. A tool step the CLI shows is paired with the hook
// that decided it by its caller, the call whose session it is, with no id (the hook names no call id: the hooks
// reference lists none); the step's own id is told when it ends.
export function cliLine(m) {
  return acp.readMessage(m.state, m.message, m.learned, acpBlock(), { permissionCall });
}

// The name of Beethoven's server a session was given; the start's name when the session is not known.
function serverOfSession(state, session) {
  return session && typeof session.server === "string" && session.server !== "" ? session.server : text(state && state.server);
}

// A tool call as the generic call Beethoven decides: its own tool and arguments for the tools it serves, the argument of
// the tool a rewrite replaces, and, for a tool of Beethoven's own server (<server>-<tool>), the server and its tool. A tool
// the table of @p toolFacts (the plugin's facts) names is filled from its entry there by the library; no function here
// repeats an entry. The argument names in the table are from the docs, not yet recorded.
function translate(name, a, server, caller, toolFacts) {
  const call = { hook: "tool", tool: name, mcp_server: "", served: "", served_tool: "", served_args: {}, rewrite_key: "",
                 args: a, spawn: "", call_id: "", caller };
  const filled = callOf(name, a, toolFacts);
  if (filled !== null) Object.assign(call, filled);
  // A tool of the server is read so whether or not the table lists its name; only a tool the table serves or follows is
  // never the server's.
  if (call.served_tool === "" && call.spawn === "" && server && name.startsWith(server + "-")) {
    call.mcp_server = server;
    call.served = name.slice(server.length + 1);
  }
  return call;
}

// The hook's toolArgs as an object: as the CLI sent it, or the object the JSON text it sent holds. {} for anything else.
function argsOf(given) {
  if (isObject(given)) return given;
  if (typeof given !== "string") return {};
  const parsed = JSON.parse(given);
  return isObject(parsed) ? parsed : {};
}

// The hook before a tool: the call Beethoven decides. Its session is the call's that opened it; a subagent's hook (it
// carries agentId) is served under the call of the session that started it. A hook whose arguments are text that is not
// JSON is read as a call with no arguments, which the host decides as such.
export function cliHook(m) {
  const state = isObject(m.state) ? m.state : {};
  const i = isObject(m.input) ? m.input : {};
  const sessions = isObject(state.sessions) ? state.sessions : {};
  const session = isObject(sessions[text(i.sessionId)]) ? sessions[text(i.sessionId)] : null;
  let given = {};
  try {
    given = argsOf(i.toolArgs);
  } catch (notJson) {
    // expected: arguments the CLI sent as text that is no JSON are no arguments; the call is decided with none.
    given = {};
  }
  const name = text(i.toolName);
  const a = namedArguments(name, given, m.facts);
  return { call: translate(name, a, serverOfSession(state, session), session ? text(session.call) : "", m.facts) };
}

// The hook's answer: the object printed, and the exit code 0 (a failing hook is the relay's, not this).
const printed = (o) => ({ stdout: JSON.stringify(o), exit_code: 0 });

// The answer to the CLI's request for permission: the option the decision asks for, or a cancel when none was offered.
function answerPermission(m, d) {
  const r = isObject(m.request) ? m.request : {};
  const option = d.allow === true ? text(r.allow_option) : text(r.reject_option);
  const outcome = option ? { outcome: "selected", optionId: option } : { outcome: "cancelled" };
  return { stdout: "", exit_code: 0, reply: { result: { outcome } } };
}

// A call seen again, or a turn's context: nothing is printed.
const answerNothing = () => ({ stdout: "", exit_code: 0 });

// The decision's hook to the function that answers it. A decision of any other hook is the one before a tool.
const HOOK_ANSWERS = { permission: answerPermission, after_tool: answerNothing, context: answerNothing };

export function cliHookReply(m) {
  const d = isObject(m.decision) ? m.decision : {};
  return (handlerFor(HOOK_ANSWERS, text(d.hook)) || answerBeforeTool)(m, d);
}

// A decision as the hook's answer: allow, with the whole input the tool runs on when the decision rewrote it (a served
// command kept in the foreground), or deny with the reason, which reaches the model as the tool's failed result. A lookup
// Beethoven answered itself is a deny whose reason is the answer: the hook has no way to stand in for the tool's output.
function answerBeforeTool(m, d) {
  if (d.allow === true) {
    const out = { permissionDecision: "allow" };
    if (isObject(d.args) && Object.keys(d.args).length > 0) {
      const args = Object.assign({}, d.args);
      if (d.rewrite_key === "command") {
        args.mode = "sync";
        delete args.detach;
      }
      out.modifiedArgs = args;
    }
    return printed(out);
  }
  return printed({ permissionDecision: "deny", permissionDecisionReason: text(d.reason) || text(d.answer) });
}

// A stop asks the call's session to end its turn and marks the session stopped, so a switch of its model still in flight
// ends the turn instead of sending the prompt. A call whose session the CLI has not named yet writes nothing: it is marked
// stopped, and the session's answer ends its turn. A stop never asks for a kill: the one process carries every other agent.
export function cliStop(m) {
  const stopped = acp.stopCall(m.state, m.call);
  return { kill: false, stdin_lines: [], rpc: stopped.rpc, state: stopped.state };
}

/** The version a program's version command printed: the first dotted number of its output, which is the version in
 *  every form the vendors print it ("codex-cli 0.170.0", "grok 1.0.89 (28be5bb1bf65) [stable]", "2.1.328 (Claude Code)"). */
export function cliVersion(m) {
  const found = /\d+\.\d+\.\d+/.exec(m && typeof m.stdout === "string" ? m.stdout : "");
  return { version: found === null ? "" : found[0] };
}
