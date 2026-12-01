// loopback.js: the loopback mode, where the CLI listens on a local port and the library talks to it over the host's
// loopback capability, with a token the host mints for each start and redacts from every line.
//
// Contract (frozen):
//
//   prepare(proc, spec, plan)    called by the table before a process of a loopback mode starts, with `proc` a draft
//                                {mode, key, label}, `spec` the session's fields and `plan` the one plan the table made
//                                of the vendor's start (the mode reads the log the process names its port in and the
//                                readiness requests from it). Answers what the start gains:
//                                {args: [], env: [], env_set: {}, files: []}, where an arg or env value may be
//                                {from: "token", form: "<text with {token}>"}.
//   onLine(proc, line)           called by the table for each stdout line of a process of a loopback mode, before the
//                                table would hand it to the vendor. Answers true when the mode read the line itself (the
//                                table hands it to no one), false when the process is none a loopback start prepared.
//
// Calls the library makes into the loopback module go through these exports only.
//
// How the mode runs. The vendor's translator builds every request and reads every answer; this module only carries them.
//
//   - prepare gives the start its token argument (the mode's token_arg, the host mints the token and redacts it) and
//     keeps what the vendor's start asked for: the log the process names its port in (endpoint_log) and the readiness
//     requests. It also puts a thin wrapper in front of the vendor's translator (facts.bindVendor): the one place the
//     mode calls the vendor's open, send and stop. No other module consumes the `loopback` list of a plan, and the
//     exchange cannot run without it, so the wrapper hands the requests of every plan the vendor makes for a call of
//     this mode (cliOpen, cliSend, cliStop) to the mode.
//   - A mode begins with the first call that sits on its process. Every poll_ms its timer reads the tail of the log
//     (process.log_tail, whole lines only): a token in it refuses the mode; before the port is known the text goes to
//     the vendor's cliPort; the readiness requests are posted once the port is known. The vendor's answer to them says
//     ready or refused; requests made before the mode is ready wait for it.
//   - Each answer of the port (the host's loopback.answer) goes to the vendor's cliLine as {loopback: {tag, reached,
//     status, body}}. The events it reads are filed to the calls they name; `ready`, `refused`, `start_failed`, `spawned`
//     and `activity` are the mode's own and are not filed.
//   - Each stdout line of the process goes to the vendor's cliLine as {line}, and what it reads is applied as an answer's
//     read is: its state, its events, and the requests it asks for, posted at once when the port is known and else right
//     after the readiness requests. A CLI's line can be the event its readiness waits on (one that names a conversation
//     the CLI opened itself). A line printed before the first call sits on the process waits for the mode to begin.
//   - Once ready, each poll the vendor's cliPoll gives the requests that look at the conversations; one poll is in
//     flight at a time.
//   - A mode is refused (its process ended, every call on it failed with words that name the plugin and the why, and
//     every later call refused at once) until the plugin is loaded again: a readiness check or an open the vendor
//     refused, or a token found in the log. A process that names no port, or is not ready, within start_ms fails the
//     calls on it and is ended; the next call starts it again. A start the vendor says failed (`start_failed`) ends the
//     same way, at once. Two consecutive connections that were never made end the process, and every call on it ends as
//     server gone.
//   - The mode tells the table when the plugin says a call's conversation moved (table.touch); a poll never does.
//   - A conversation the vendor says was opened is bound in the router under the name the CLI's hooks use for it, to
//     the agent of the call that opened it.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as table from "./table.js";
import * as router from "./router.js";
import * as news from "./news.js";

/** The words every call on a refused mode ends with. */
const UNTIL_NEXT_LOAD = "its routes do not run until the next load";

/** The most lines of the log one read looks at. */
const LOG_LINES = 200;

/** Consecutive connections that were never made before the process is judged gone. */
const CONSECUTIVE_REFUSALS = 2;

/** What prepare learned of the vendor's start, by the process key. */
const starts = new Map();

/** The modes that run, by the host's handle of their process. */
const modes = new Map();

/** The stdout lines a process printed before its mode began, by the host's handle of the process, in order. */
const earlyLines = new Map();

/** The vendor's own translator, behind the wrapper; null before the first start of a loopback process. */
let inner = null;

/** The words every call is refused with once the mode is; empty while it is not. */
let refusedWords = "";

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

/** A positive whole number from @p value, or @p fallback. */
function span(value, fallback) {
  return typeof value === "number" && isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** The loopback block of mode @p name in the facts, or null when the mode is not a loopback mode. */
function loopbackFacts(name) {
  const block = facts.modeFacts(name).loopback;
  return block !== undefined && block !== null && typeof block === "object" ? block : null;
}

/** The plugin's name for the user. */
function displayName() {
  const named = text(facts.readFacts().display_name);
  return named === "" ? facts.pluginId() : named;
}

/** The requests of a vendor plan: its `loopback` list, without anything that is not a request. */
function requestsOf(plan) {
  if (plan === null || typeof plan !== "object" || !Array.isArray(plan.loopback)) {
    return [];
  }
  return plan.loopback.filter(function (one) {
    return one !== null && typeof one === "object" && typeof one.path === "string";
  });
}

/** The text of @p raw up to and including its last line break: a line the CLI is still writing is not there yet. */
function wholeLines(raw) {
  const cut = raw.lastIndexOf("\n");
  return cut < 0 ? "" : raw.slice(0, cut + 1);
}

/** The body of an answer as a value; an answer that is no JSON is an empty object. */
function bodyOf(raw) {
  if (typeof raw !== "string" || raw === "") {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch (failure) {
    console.debug("cli_host: a loopback answer was not JSON: " + describe(failure));
    return {};
  }
}

export function prepare(proc, spec, plan) {
  if (refusedWords !== "") {
    // The mode was refused: the call fails at once, with the words every call on it ends with, and starts nothing.
    throw { error: refusedWords };
  }
  const block = loopbackFacts(spec.mode);
  install();
  // The plan is the one the table made of the vendor's start: the log the process names its port in and the readiness
  // requests come from it.
  starts.set(proc.key, {
    block: block === null ? {} : block,
    logFile: plan === null || typeof plan !== "object" ? "" : text(plan.endpoint_log),
    ready: requestsOf(plan),
  });
  const args = [];
  if (block !== null && text(block.token_arg) !== "") {
    args.push({ from: "token", form: block.token_arg });
  }
  return { args: args, env: [], env_set: {}, files: [] };
}

export function onLine(proc, line) {
  if (inner === null || !starts.has(proc.key)) {
    return false;
  }
  const mode = modes.get(proc.handle);
  if (mode === undefined) {
    // The mode begins with the first call that sits on the process; the line is read then, in the order printed.
    const kept = earlyLines.get(proc.handle);
    if (kept === undefined) {
      earlyLines.set(proc.handle, [line]);
    } else {
      kept.push(line);
    }
    return true;
  }
  readLine(mode, line);
  return true;
}

/** One stdout line of the mode's process, read by the vendor and applied as an answer's read is. The requests it asks for
 *  before the port is known wait for the port, and go right after the readiness requests. */
function readLine(mode, line) {
  if (mode.over) {
    return;
  }
  try {
    const proc = mode.proc;
    const read = inner.cliLine({ mode: proc.mode, state: proc.state, line: line });
    if (mode.port === 0 && read !== null && typeof read === "object") {
      mode.afterPort = mode.afterPort.concat(requestsOf(read));
      apply(mode, Object.assign({}, read, { loopback: [] }));
      return;
    }
    apply(mode, read);
  } catch (failure) {
    console.warn("cli_host: a line of a loopback process could not be read: " + describe(failure));
  }
}

/** Puts the wrapper in front of the vendor's translator, once. */
function install() {
  if (inner !== null) {
    return;
  }
  const real = facts.vendor();
  if (real === null || real === undefined) {
    return;
  }
  inner = real;
  const wrapper = Object.assign({}, real);
  wrapper.cliOpen = function (params) {
    return afterPlan(params, real.cliOpen(params));
  };
  wrapper.cliSend = function (params) {
    return afterPlan(params, real.cliSend(params));
  };
  wrapper.cliStop = function (params) {
    return afterStop(params, real.cliStop(params));
  };
  facts.bindVendor(wrapper);
}

/** The mode that runs on @p proc, begun now when this is the first call that sits on it; null when the process is none of
 *  a loopback mode's. */
function modeOf(proc) {
  const known = modes.get(proc.handle);
  if (known !== undefined) {
    return known;
  }
  const start = starts.get(proc.key);
  if (start === undefined || !proc.loopback) {
    return null;
  }
  const now = reactor.now();
  const mode = {
    proc: proc,
    block: start.block,
    logFile: start.logFile,
    readyRequests: start.ready,
    // The requests a line of the process asked for before the port was known.
    afterPort: [],
    port: 0,
    readyPosted: false,
    ready: false,
    over: false,
    waiting: [],
    calls: new Map(),
    aliases: new Map(),
    refused: 0,
    polls: 0,
    lastLog: "",
    startedAt: now,
    timer: null,
  };
  modes.set(proc.handle, mode);
  run(mode);
  const early = earlyLines.get(proc.handle);
  earlyLines.delete(proc.handle);
  for (const line of early === undefined ? [] : early) {
    readLine(mode, line);
  }
  return mode;
}

/** The mode whose process holds the vendor state @p state, or null. */
function modeOfState(state) {
  for (const mode of modes.values()) {
    if (mode.proc.state === state) {
      return mode;
    }
  }
  return null;
}

/** Fails the call of @p slot with @p words, unless it has ended. */
function fail(slot, words) {
  if (slot.ended || slot.failed !== "") {
    return;
  }
  slot.failed = words;
  table.wake(slot);
}

/** What the wrapper does with a plan the vendor made for a call (cliOpen, cliSend): the plan's requests go to the mode. */
function afterPlan(params, plan) {
  if (plan === null || typeof plan !== "object" || loopbackFacts(params.mode) === null) {
    return plan;
  }
  const found = table.findCall(params.call);
  if (found === null) {
    return plan;
  }
  const mode = modeOf(found.proc);
  if (mode === null) {
    return plan;
  }
  if (typeof plan.refused === "string" && plan.refused !== "") {
    // The vendor refuses the open in its own words: the call ends at once, failed, and nothing is opened.
    fail(found.slot, plan.refused);
    return plan;
  }
  if (refusedWords !== "") {
    fail(found.slot, refusedWords);
    return plan;
  }
  mode.calls.set(params.call, true);
  for (const request of requestsOf(plan)) {
    submit(mode, request);
  }
  return plan;
}

/** What the wrapper does with the plan of a stop (cliStop). A turn that is running is cancelled; a session closing with no
 *  turn running has nothing to cancel, and the vendor is told it is gone. */
function afterStop(params, plan) {
  if (plan === null || typeof plan !== "object" || loopbackFacts(params.mode) === null) {
    return plan;
  }
  const found = table.findCall(params.call);
  if (found === null) {
    closeSession(params);
    return plan;
  }
  const mode = modeOf(found.proc);
  console.debug("cli_host: the stop of call " + params.call + " asks the loopback mode for " + requestsOf(plan).length + " request(s); mode " +
                (mode === null ? "none" : mode.over ? "over" : mode.ready ? "ready" : "not ready"));
  if (mode !== null && !mode.over) {
    for (const request of requestsOf(plan)) {
      submit(mode, request);
    }
  }
  return plan;
}

/** The session of a call is closed with no turn running: the vendor drops its entry. */
function closeSession(params) {
  const mode = modeOfState(params.state);
  if (mode === null) {
    return;
  }
  forgetCall(mode, params.call);
  try {
    const read = inner.cliLine({ mode: params.mode, state: mode.proc.state, message: { close: { call: params.call } } });
    if (read !== null && typeof read === "object" && read.state !== undefined) {
      mode.proc.state = read.state;
    }
  } catch (failure) {
    console.warn("cli_host: the vendor could not be told a session closed: " + describe(failure));
  }
}

/** The mode no longer watches the call: its idle clock and the name its hooks use go. */
function forgetCall(mode, call) {
  mode.calls.delete(call);
  const alias = mode.aliases.get(call);
  if (alias !== undefined) {
    mode.aliases.delete(call);
    if (mode.proc.conversations !== undefined) {
      mode.proc.conversations.delete(alias);
    }
    router.unbind(alias);
  }
}

/** Sends @p request when the mode is ready for it, else keeps it until it is. */
function submit(mode, request) {
  if (mode.over) {
    return;
  }
  if (!mode.ready || mode.port === 0) {
    mode.waiting.push(request);
    return;
  }
  post(mode, request, null);
}

/** Posts @p request to the process's port; its answer goes to the vendor. @p after, when given, runs when it is answered. */
function post(mode, request, after) {
  const proc = mode.proc;
  const headers = {};
  headers[text(mode.block.token_header) === "" ? "x-token" : mode.block.token_header] = {
    from: "token",
    process: proc.handle,
    form: "{token}",
  };
  let id = "";
  try {
    id = reactor.op("loopback.post", {
      process: proc.handle,
      port: mode.port,
      path: request.path,
      headers: headers,
      body: request.body === undefined ? {} : request.body,
      timeout_ms: span(mode.block.request_ms, 1000),
    }).id;
  } catch (failure) {
    answered(mode, request, { error: describe(failure) }, after);
    return;
  }
  reactor.awaitEvent(id).then(function (event) {
    answered(mode, request, event === null || typeof event !== "object" ? { error: "no answer" } : event, after);
  });
}

/** One answer of the port: told to the vendor, and what it reads is filed. */
function answered(mode, request, event, after) {
  try {
    if (after !== null) {
      after();
    }
    if (mode.over) {
      return;
    }
    const reached = event.error === undefined && typeof event.status === "number";
    if (reached) {
      mode.refused = 0;
    } else if (event.refused === true) {
      mode.refused += 1;
      if (mode.refused >= CONSECUTIVE_REFUSALS) {
        endProcess(mode, "its port refused " + CONSECUTIVE_REFUSALS + " connections one after another");
        return;
      }
    }
    const proc = mode.proc;
    const message = { loopback: { tag: text(request.tag), reached: reached, status: reached ? event.status : 0, body: reached ? bodyOf(event.body) : {} } };
    apply(mode, inner.cliLine({ mode: proc.mode, state: proc.state, message: message }));
  } catch (failure) {
    console.warn("cli_host: an answer of the loopback port could not be read: " + describe(failure));
  }
}

/** The vendor's events that end a readiness check other than ready, each kept in the verdict of one read: a refusal of
 *  the mode for the whole load, or a start that failed (its process ends, and the next call starts another). */
const VERDICTS = {
  refused: function (verdict, event) {
    verdict.refusal = text(event.why) === "" ? "the server refused" : event.why;
  },
  start_failed: function (verdict, event) {
    verdict.failure = text(event.why) === "" ? "the server was not ready" : event.why;
  },
};

/** What the vendor read from an answer or a line: its state, its events and the requests that follow. */
function apply(mode, read) {
  if (read === null || typeof read !== "object") {
    return;
  }
  const proc = mode.proc;
  if (read.state !== undefined) {
    proc.state = read.state;
  }
  const verdict = { refusal: "", failure: "" };
  for (const event of Array.isArray(read.events) ? read.events : []) {
    if (event === null || typeof event !== "object") {
      continue;
    }
    const kept = Object.prototype.hasOwnProperty.call(VERDICTS, event.name) ? VERDICTS[event.name] : null;
    if (kept !== null) {
      kept(verdict, event);
    } else {
      onEvent(mode, event);
    }
  }
  const refusal = verdict.refusal;
  if (refusal === "" && verdict.failure !== "") {
    // The start failed: the calls on the process fail, it is ended, and nothing it asked for is posted.
    failStart(mode, verdict.failure);
    return;
  }
  // A request that follows an answer is posted at once: the port is known (an answer came from it, or readLine kept the
  // requests of a line read before it), and the readiness check itself asks for its next request in an answer or a line
  // (the CLI's own conversation is read once a line names it), so holding it until the mode is ready would wait for an
  // answer that only it can bring.
  const requests = mode.over ? [] : requestsOf(read);
  if (refusal === "" || !sayRefused(mode, refusal)) {
    for (const request of requests) {
      if (!mode.over) {
        post(mode, request, null);
      }
    }
    return;
  }
  // The refusal is said at once, but the process ends only once every request the refusing answer asked for (the cancel
  // of the conversation it refused) has been answered. The service checks a post's port again just before the request
  // leaves, and a process ended meanwhile listens on nothing, so a request posted in the same step as the end would be
  // dropped. Each request is bounded by the mode's request_ms, so the end always comes.
  let left = requests.length;
  if (left === 0) {
    shutdown(mode, false);
    return;
  }
  const answeredOne = function () {
    left -= 1;
    if (left === 0) {
      shutdown(mode, false);
    }
  };
  for (const request of requests) {
    post(mode, request, answeredOne);
  }
}

/** One event the vendor read: the mode's own are handled, the rest are filed to the call they name. */
function onEvent(mode, event) {
  const proc = mode.proc;
  const now = reactor.now();
  if (event.name === "ready") {
    mode.ready = true;
    const waiting = mode.waiting;
    mode.waiting = [];
    for (const request of waiting) {
      submit(mode, request);
    }
    return;
  }
  const named = text(event.call);
  if (event.name === "activity") {
    // The plugin says the call's conversation moved: touch reports a heartbeat when the slot carries a host ask id.
    table.touch(proc, named, "activity", typeof event.detail === "string" ? event.detail : "");
    return;
  }
  if (event.name === "spawned") {
    joined(mode, event, now);
    return;
  }
  const slot = proc.calls.get(named);
  if (slot === undefined) {
    console.debug("cli_host: an event (" + event.name + ") for the call '" + named + "', which is not on the process; dropped");
    return;
  }
  table.placeEvent(slot, event);
}

/** The vendor opened a conversation for a call: the hooks that name it are served under the call's agent. */
function joined(mode, event, now) {
  const callId = text(event.call_id);
  const caller = text(event.caller);
  if (callId !== "" && caller !== "") {
    const agent = router.route({ caller: callId });
    if (typeof agent === "string" && agent !== "") {
      router.bind(caller, agent);
      mode.aliases.set(callId, caller);
      // The process also knows the conversation as its call's, so every lookup of a hook's caller (the call's context, its
      // folder, what its served calls brought) finds the call the conversation was opened for.
      if (mode.proc.conversations === undefined) {
        mode.proc.conversations = new Map();
      }
      mode.proc.conversations.set(caller, callId);
    }
  }
  void mode;
  void now;
}

/** Fails every call still open on the mode's process with @p words. */
function failAll(mode, words) {
  for (const slot of mode.proc.calls.values()) {
    fail(slot, words);
  }
}

/** Stops the mode and ends its process; the exit comes as process.exit and the table does the rest. */
function shutdown(mode, removeFolder) {
  mode.over = true;
  mode.waiting = [];
  if (mode.timer !== null) {
    mode.timer.cancel();
    mode.timer = null;
  }
  for (const call of Array.from(mode.aliases.keys())) {
    forgetCall(mode, call);
  }
  const proc = mode.proc;
  if (!proc.ending && !proc.dead) {
    proc.ending = true;
    try {
      reactor.op("process.kill", { process: proc.handle });
    } catch (failure) {
      console.debug("cli_host: a process could not be ended: " + describe(failure));
    }
  }
  if (removeFolder) {
    try {
      reactor.op("folder.remove", { folder: proc.folder });
    } catch (failure) {
      console.debug("cli_host: a process folder could not be removed: " + describe(failure));
    }
  }
}

/** The mode is refused until the plugin is loaded again: the process ends, the calls on it fail, every later call is
 *  refused at once. @p removeLog also removes the process's folder, and the log with it. */
function refuse(mode, why, removeLog) {
  if (sayRefused(mode, why)) {
    shutdown(mode, removeLog === true);
  }
}

/** Says the mode is refused, naming @p why: from now on every later call is refused at once, the calls on the mode's
 *  process fail, and the refusal is told. Ending the process is the caller's. True when the refusal was said now, false
 *  when the mode was already refused (nothing more is said or ended). */
function sayRefused(mode, why) {
  if (refusedWords !== "") {
    return false;
  }
  refusedWords = displayName() + ": " + why + "; " + UNTIL_NEXT_LOAD;
  failAll(mode, refusedWords);
  news.tell("process.refused", { plugin: facts.pluginId(), why: why });
  return true;
}

/** The process cannot be used (it named no port, or was not ready, in time, or the vendor said its start failed): the calls
 *  on it fail and it is ended, and the next call starts it again. */
function failStart(mode, why) {
  failAll(mode, displayName() + ": " + why);
  shutdown(mode, false);
}

/** The process is judged gone: it is ended, and every call on it ends as server gone. */
function endProcess(mode, why) {
  console.warn("cli_host: a loopback process is ended: " + why);
  shutdown(mode, false);
}

/** The mode's timer: every poll_ms until the mode is over. */
async function run(mode) {
  try {
    while (!mode.over && !mode.proc.dead) {
      const timer = reactor.timer(span(mode.block.poll_ms, 100));
      mode.timer = timer;
      const fired = await timer.done;
      if (mode.timer === timer) {
        mode.timer = null;
      }
      if (fired === null || mode.over) {
        break;
      }
      tick(mode);
    }
  } catch (failure) {
    console.warn("cli_host: the loopback mode's timer stopped: " + describe(failure));
  }
}

/** The tail of the process's log: {text, token_seen}, or null when it cannot be read. */
function readLog(mode) {
  if (mode.logFile === "") {
    return null;
  }
  try {
    return reactor.op("process.log_tail", { process: mode.proc.handle, folder: mode.proc.folder, path: mode.logFile, lines: LOG_LINES });
  } catch (failure) {
    console.debug("cli_host: the log of a loopback process was not read: " + describe(failure));
    return null;
  }
}

/** One poll of the mode. */
function tick(mode) {
  const proc = mode.proc;
  if (proc.ending || proc.dead) {
    mode.over = true;
    return;
  }
  const now = reactor.now();
  const startMs = span(mode.block.start_ms, 2000);
  const log = readLog(mode);
  if (log !== null && log.token_seen === true) {
    refuse(mode, "the process wrote its token into its log", true);
    return;
  }
  if (mode.port === 0) {
    const whole = log !== null && typeof log.text === "string" ? wholeLines(log.text) : "";
    if (whole !== "" && whole !== mode.lastLog) {
      mode.lastLog = whole;
      const read = inner.cliPort({ state: proc.state, text: whole });
      if (read !== null && typeof read === "object") {
        if (read.state !== undefined) {
          proc.state = read.state;
        }
        if (typeof read.port === "number" && read.port > 0) {
          mode.port = read.port;
        }
      }
    }
    if (mode.port === 0) {
      if (now - mode.startedAt >= startMs) {
        failStart(mode, "the process named no port within " + startMs + " ms");
      }
      return;
    }
  }
  if (!mode.readyPosted) {
    mode.readyPosted = true;
    // What a line of the process asked for before the port was known goes right after the readiness requests.
    const afterPort = mode.afterPort;
    mode.afterPort = [];
    for (const request of mode.readyRequests.concat(afterPort)) {
      post(mode, request, null);
    }
  }
  if (!mode.ready) {
    if (now - mode.startedAt >= startMs) {
      failStart(mode, "the server was not ready within " + startMs + " ms");
    }
    return;
  }
  for (const call of Array.from(mode.calls.keys())) {
    if (!proc.calls.has(call)) {
      forgetCall(mode, call);
    }
  }
  poll(mode);
}

/** Asks the vendor which conversations to look at and posts the requests; one poll is in flight at a time. */
function poll(mode) {
  if (mode.polls > 0) {
    return;
  }
  const proc = mode.proc;
  const plan = inner.cliPoll({ mode: proc.mode, state: proc.state });
  if (plan !== null && typeof plan === "object" && plan.state !== undefined) {
    proc.state = plan.state;
  }
  for (const request of requestsOf(plan)) {
    mode.polls += 1;
    post(mode, request, function () {
      mode.polls -= 1;
    });
  }
}

reactor.on("process.exit", function (event) {
  earlyLines.delete(event.process);
  const mode = modes.get(event.process);
  if (mode === undefined) {
    return;
  }
  modes.delete(event.process);
  starts.delete(mode.proc.key);
  mode.over = true;
  if (mode.timer !== null) {
    mode.timer.cancel();
    mode.timer = null;
  }
  for (const call of Array.from(mode.aliases.keys())) {
    forgetCall(mode, call);
  }
});
