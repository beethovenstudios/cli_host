// Fixture: the translator of a vendor plugin that carries files in its ship/ folder and names them in its plans.
//
//   cliStart({mode, request}): the file gate.mjs copied from the ship/ file the request's opening names, beside the
//     plain file note.md holding "plain"; no arguments, and the opening as the one stdin line, since the prompt
//     travels the mode's one channel.
//   cliOpen({mode, state, call, request}): the file open.mjs copied from the ship/ file the request's opening names,
//     and the opening as the one stdin line.
//   cliInstall({mode, request}): the file probe.mjs copied from ship/probe.mjs; stdin closed.
//   installArgv({platform}): the made-up program's install command, {argv}: ["ship_cli_setup.exe", "--quiet"] on
//     "windows", ["ship_cli_setup", "--quiet"] on any other platform.
// The other exports answer nothing of note: the cases only read the plans.

function isObject(value) {
  return value !== null && typeof value === "object";
}

// The file the request names: the last line of its opening (an opening is a transcript, each message headed by its role).
function named(request) {
  const opening = isObject(request) && typeof request.opening === "string" ? request.opening : "";
  return opening.slice(opening.lastIndexOf("\n") + 1);
}

export function cliStart(params) {
  return {
    args: [],
    env_set: {},
    env_unset: [],
    files: [
      { path: "gate.mjs", from: named(params && params.request) },
      { path: "note.md", text: "plain" },
    ],
    stdin_lines: [named(params && params.request)],
    rpc: [],
    close_stdin: false,
    state: {},
  };
}

export function cliOpen(params) {
  return {
    args: [],
    env_set: {},
    env_unset: [],
    files: [{ path: "open.mjs", from: named(params && params.request) }],
    stdin_lines: [named(params && params.request)],
    rpc: [],
    close_stdin: false,
    state: {},
  };
}

export function cliInstall() {
  return {
    args: [],
    env_set: {},
    env_unset: [],
    files: [{ path: "probe.mjs", from: "probe.mjs" }],
    stdin_lines: [],
    rpc: [],
    close_stdin: true,
  };
}

export function cliSend(params) {
  return { stdin_lines: [], rpc: [], state: isObject(params) ? params.state : {} };
}

export function cliLine(params) {
  return { events: [], stdin_lines: [], rpc: [], state: isObject(params) ? params.state : {} };
}

export function cliStop(params) {
  return { stdin_lines: [], rpc: [], kill: true, state: isObject(params) ? params.state : {} };
}

export function cliStatus() {
  return { logged_in: true, subscription: false, method: "" };
}

export function cliHook() {
  return { call: { hook: "tool", tool: "", served_tool: "", served_args: {}, rewrite_key: "", args: {}, call_id: "", caller: "" } };
}

export function cliHookReply() {
  return { stdout: "{}", exit_code: 0 };
}

export function installArgv(params) {
  const platform = isObject(params) && typeof params.platform === "string" ? params.platform : "";
  return { argv: [platform === "windows" ? "ship_cli_setup.exe" : "ship_cli_setup", "--quiet"] };
}
