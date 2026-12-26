// call.js: a plain call, from the host's ask to the host's turn.end. It reads the ask, picks the mode the vendor's
// facts allow, takes a seat from the table (a text-mode call takes one for a process of its own, like every other mode;
// a named conversation is handed to conversation.js), runs the turn, folds the events with events.fold and ends the turn with turn.end.
// Whatever happens, the ask is ended once.
//
// Contract (frozen):
//
//   bind(vendor)         keeps the vendor's translator (the cliStart, cliOpen, cliSend, cliLine, cliStop ... members).
//                        runCli calls it once.
//   runTurn(ask)         runs the ask {slot: "llm_style", call: "turn", id, params: {agent, provider, route, model,
//                        effort, use, conversation, messages, base_url, api_key_env, has_key, json_mode, ...}} and
//                        answers a promise that settles after turn.end was sent. A failure anywhere ends the turn with
//                        an error response; the promise never rejects.
//   stopTurn(turn)       the host asked to stop the turn with that id: the call's interrupt is written and the turn
//                        ends stopped. A turn that is not running is ignored.
//   release(name)        the host asked to release a named conversation: the kept conversation of that name ends.
//
// The mode a call takes: for an ask that names a conversation, the conversation mode when the facts prove it, else the
// server mode when the plugin's process carries server sessions and the facts prove it (the conversation is one session
// of it), else the text mode; a vendor whose facts say it keeps no conversation (no_conversation) refuses an ask that
// names one, with that reason. Every named conversation the library keeps is conversation.js's. A plain call takes the
// server mode when it is proven, else the text mode when it is proven. A call with no usable mode starts nothing and fails; so does a call
// whose program the host cannot find ("not installed"), and a text-mode call of a plugin whose one process carries its
// sessions. A proven text mode gives the call a process of its own from the table (the request carries the whole
// history; the call ends when the process exits, or when an unwatched call's clock runs out, and its
// process and folder are gone with it; a call that finds the plugin's place taken waits for it like any other).
//
// The request the vendor's cliStart and cliOpen are given carries: mode, model, effort, system_prompt (the text of the
// ask's system messages, joined), opening (the whole transcript, the same words as `transcript`; an open leads it with the
// user's answers and the turn's context, and writes the same coordinator to `transcript`),
// messages (every message but the system ones, role and content, and a request's brief number and opening mark),
// transcript (those messages as one text, made by transcript.js: from the newest request that opens work, led by the line
// naming the earlier briefs, the request kept whole and first under the facts' prompt_chars; with no such request every
// message, the newest whole and last under the limit; each said to be its writer's),
// attachments (the descriptors of the native files the host staged for the call, [] when none), call_timeout_s (the library's call clock), max_turns, base_url
// (the route's address) and key_env (the variable the route's key travels under: the library's own name, set only when
// the route has an address and a key). A CLI that writes the effort into its model ids is given the id for the effort
// asked, and the effort is not also sent. The table adds the start's own members (dir, relay, kept_dir, kept_ready) and
// session.js the open's (dir, the folder the session is opened in, and relay, the process's relay words).
// A message of the ask may carry segments (the memories and files the app attached, each {id, subject_file, text, place},
// with `content` holding the text with them in place, as the host's one flatten wrote it, and `text` the message's own words).
// A mode whose facts name no context channel is sent each message's `content` as it is; a mode with a channel is sent the own
// words and keeps the segments for context.forTurn. The turn is given session.turn the ask's agent, the last message's segments, route_key and job_id, and
// the fold is given a means to tell the relay (relay.decided, relay.done) which tool calls were decided and which are over.
// The call id the vendor is given is the library's own, unique per call, and every event the process prints for the
// call names it in the field `call`.
//
// A route that has a key starts its process with the variable set from the route's key by the host: the start names
// the turn (the ask's id) and the variable, never the key; the key needs no address of its own. A route that has an
// address and names a key variable which holds nothing gets no key, and the library says so once per route.
//
// A call on the CLI's own login (its route has no address) on a model whose plans have all lapsed, with the vendor's
// allow_pay_as_you_go not ticked, ends at once with auth_required and an error naming the plan and the day, and starts
// nothing (plans.js). After any such call, an error holding one of the facts' lapse words lapses the model's plans.
//
// The call has one clock, call_timeout_s: it bounds the wait for a seat and then the turn itself. A call whose stop the
// host has already answered is ended in the library at once; its late turn.end is dropped by the host. A call whose open
// the host refused as not live (its process had ended, the exit not yet told: session.turn's not_live) reached no CLI: it
// is seated once more, on another process, within what is left of the same clock. A turn that already reached a live
// process and lost it fails as before.
//
// The library files no usage record of a call: the host records every call of every route itself, from the response, and
// the response carries the turn's figures and, when the fold's answer has one, its plan report (plan_limits). The library
// records only what the host never calls: the usage of a coordinator's
// subagents and of the host session's own turns (carry.js).

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as table from "./table.js";
import * as session from "./session.js";
import * as events from "./events.js";
import * as conversation from "./conversation.js";
import * as relay from "./relay.js";
import * as context from "./context.js";
import * as plans from "./plans.js";
import * as routes from "./routes.js";
import * as transcript from "./transcript.js";

/** The variable a route's key travels under: the library's own name, whatever variable the route read it from. */
const ROUTE_KEY_ENV = "BVN_ROUTE_KEY";

/** The routes whose JSON-mode warning or empty-key warning was already said. */
const saidJson = new Set();
const saidEmptyKey = new Set();

/** The turns running, by the ask's id. */
const running = new Map();

let callCount = 0;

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

export function bind(vendor) {
  facts.bindVendor(vendor);
}

/** The text of one message's content. */
function contentOf(message) {
  if (message === undefined || message === null) {
    return "";
  }
  return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}

/** The message's own words, without its segments: the host sends them as `text`, beside `content` (which holds the
 *  segments in place) and `segments`. A message that carries no `text` is a plain one, whose content is its own words. */
function ownText(message) {
  if (message === undefined || message === null) {
    return "";
  }
  return typeof message.text === "string" ? message.text : contentOf(message);
}

/** The ask's params with the messages of a mode that names no context channel given the host's own joined content and the
 *  segments to write beside their pieces (`around`): that mode can carry a segment only in the text. A mode with a channel gets
 *  each message's own words alone, its segments being kept for the context module, so the context is never carried twice. */
function paramsForMode(params, mode) {
  if (!Array.isArray(params.messages)) {
    return params;
  }
  if (facts.contextChannel(mode) !== "") {
    return Object.assign({}, params, {
      messages: params.messages.map(function (message) {
        return message === null || typeof message !== "object"
          ? message
          : transcript.keepMarks({ role: message.role, content: ownText(message), text: ownText(message), pieces: message.pieces,
                                   segments: message.segments }, message);
      }),
    });
  }
  return Object.assign({}, params, {
    messages: params.messages.map(function (message) {
      return message === null || typeof message !== "object"
        ? message
        : transcript.keepMarks({ role: message.role, content: contentOf(message), text: ownText(message), pieces: message.pieces,
                                 around: message.segments }, message);
    }),
  });
}

/** The segments of the ask's last message, as the host sent them. */
function lastSegments(params) {
  const messages = Array.isArray(params.messages) ? params.messages : [];
  const last = messages.length > 0 ? messages[messages.length - 1] : null;
  return last !== null && typeof last === "object" && Array.isArray(last.segments) ? last.segments : [];
}

/** What a turn gives session.turn beside the call: the agent of its hooks, its segments, its route's key and its subject. */
function carriedBy(params) {
  return {
    agent: typeof params.agent === "string" ? params.agent : undefined,
    segments: lastSegments(params),
    route_key: typeof params.route_key === "string" ? params.route_key : "",
    job_id: typeof params.job_id === "string" ? params.job_id : "",
  };
}

/**
 * The mode the call takes: {mode, once}. `mode` is "" when the facts prove none this call can take; `once` is true
 * when the call runs the proven text mode on a process of its own, which it takes from the table like any other.
 * A named call whose conversation mode is not proven falls to the plain one-shot mode, never to a kept server.
 */
function modeTaken(vendorFacts, named) {
  // A vendor whose facts say it cannot keep a conversation (no_conversation, with the reason) refuses a call that names one,
  // with that reason: its routes say they keep none, so no caller should name one.
  if (named && typeof vendorFacts.no_conversation === "string" && vendorFacts.no_conversation !== "") {
    return { mode: "", once: false, refusal: facts.words("cli_host.no_conversation", {
      plugin: facts.pluginId(),
      reason: vendorFacts.no_conversation,
    }) };
  }
  if (named) {
    if (facts.modeUsable(vendorFacts, "conversation")) {
      return { mode: "conversation", once: false, kept: true };
    }
    // A process that carries server sessions keeps a named conversation as one of them (each later turn is a send to the
    // session the first turn opened), with no conversation mode of its own.
    const block = vendorFacts.process;
    if (block !== undefined && block !== null && typeof block === "object" && Array.isArray(block.carries) &&
        block.carries.indexOf("server") >= 0 && facts.modeUsable(vendorFacts, "server")) {
      return { mode: "server", once: false, kept: true };
    }
    return facts.modeUsable(vendorFacts, "text") ? { mode: "text", once: true } : { mode: "", once: false };
  }
  // A plugin whose block names the mode of its one process runs every plain call on that mode, proven as the facts say.
  const block = vendorFacts.process;
  const own = block !== undefined && block !== null && typeof block === "object" && typeof block.mode === "string" ? block.mode : "";
  if (own !== "" && facts.modeUsable(vendorFacts, own)) {
    return { mode: own, once: false };
  }
  if (facts.modeUsable(vendorFacts, "server")) {
    return { mode: "server", once: false };
  }
  if (facts.modeUsable(vendorFacts, "text")) {
    return { mode: "text", once: true };
  }
  return { mode: "", once: false };
}

/** The session the ask describes, and the request the vendor is given for it. */
function specOf(params, vendorFacts, choice) {
  const mode = choice.mode;
  const messages = Array.isArray(params.messages) ? params.messages : [];
  const system = messages.filter(function (message) {
    return message.role === "system";
  });
  const turns = messages.filter(function (message) {
    return message.role !== "system";
  });
  let model = typeof params.model === "string" ? params.model : "";
  let effort = typeof params.effort === "string" ? params.effort : "";
  const inIds = vendorFacts.effort_in_model_id;
  if (inIds !== null && typeof inIds === "object" && Object.keys(inIds).length > 0 && effort !== "") {
    const chosen = facts.idForEffort(model, effort, routes.savedList());
    if (chosen === "") {
      console.debug("cli_host: plugin " + facts.pluginId() + " has no model id for effort '" + effort + "' of model " +
                    model + "; the effort is dropped");
    } else {
      model = chosen;
    }
    effort = "";
  }
  const route = typeof params.route === "string" ? params.route : "";
  if (params.json_mode === true && !saidJson.has(route)) {
    saidJson.add(route);
    console.warn("cli_host: a call asks for json_mode, and no schema is available on a CLI, so the reply is " +
                 "free text (said once for route " + route + ")");
  }
  const baseUrl = typeof params.base_url === "string" ? params.base_url : "";
  const keyName = typeof params.api_key_env === "string" ? params.api_key_env : "";
  let keyEnv = "";
  if (params.has_key === true && baseUrl !== "") {
    // The key belongs to the server at the address; a route with no address talks to the CLI's own endpoint.
    keyEnv = ROUTE_KEY_ENV;
  } else if (params.has_key !== true && baseUrl !== "" && keyName !== "" && !saidEmptyKey.has(route)) {
    saidEmptyKey.add(route);
    console.warn("cli_host: the route " + route + " names the key variable " + keyName + ", which holds no value; the " +
                 "CLI is given no key for " + baseUrl);
  }
  const lastContent = transcript.said(messages[messages.length - 1]);
  // From the newest request that opens work (every turn when none is marked), within the longest prompt the plugin's CLI
  // takes when its facts name one.
  const opened = transcript.transcriptOf(turns, {
    limit: typeof vendorFacts.prompt_chars === "number" ? vendorFacts.prompt_chars : 0,
  });
  // The rule about the tags that say who wrote something stands once, in the instructions of every agent.
  const systemPrompt = system.map(contentOf).concat([facts.prompt("cli_host.writers")]).filter(function (piece) {
    return piece !== "";
  }).join("\n\n");
  const callTimeout = facts.setting("call_timeout_s");
  return {
    mode: mode,
    model: model,
    effort: effort,
    system_prompt: systemPrompt,
    opening: lastContent,
    transcript: opened,
    program: vendorFacts.binary,
    cwd: "",
    base_url: baseUrl,
    key_env: keyEnv,
    // The host's salted digest of the route's key: it changes exactly when the key does, and is never logged or sent on.
    key_stamp: typeof params.key_stamp === "string" ? params.key_stamp : "",
    route: route,
    // The role of the agent the call is made for: the library records it with the session the call opens.
    role: roleOf(params),
    max_turns: facts.setting("max_turns"),
    turn: "",
    // The request every start and open of this call is given, whole.
    request: {
      mode: mode,
      role: roleOf(params),
      model: model,
      effort: effort,
      system_prompt: systemPrompt,
      opening: opened,
      messages: turns.map(function (message) {
        return transcript.keepMarks({ role: message.role, content: transcript.said(message) }, message);
      }),
      transcript: opened,
      call_timeout_s: callTimeout,
      // The tools the caller's callback answers, by name ([] when it names none): a plugin gives its CLI the server for
      // them.
      served_tools: Array.isArray(params.served_tools) ? params.served_tools.filter(function (name) {
        return typeof name === "string" && name !== "";
      }) : [],
      base_url: baseUrl,
      key_env: keyEnv,
      max_turns: facts.setting("max_turns"),
      // The descriptors of the native files the host staged for this ask ({id, name, class, mime, size, digest, path,
      // drawn_segment}), as it gave them; [] when it names none. An entry that is no object naming its id as a string is dropped.
      attachments: Array.isArray(params.attachments) ? params.attachments.filter(function (entry) {
        return entry !== null && typeof entry === "object" && !Array.isArray(entry) && typeof entry.id === "string";
      }) : [],
      // The cache lifetime the send asks for, in seconds (0 when it names none): it picks the definition a carried call runs as.
      cache_lifetime_s: typeof params.cache_lifetime_s === "number" ? params.cache_lifetime_s : 0,
    },
  };
}

/** The words for a program the host cannot find, or "" when it is found. */
function missingProgram(vendorFacts) {
  let path = "";
  try {
    path = reactor.op("process.locate", { program: vendorFacts.binary }).path;
  } catch (failure) {
    return facts.words("cli_host.program_unusable", { plugin: facts.pluginId(), program: vendorFacts.binary, why: describe(failure) });
  }
  if (typeof path !== "string" || path === "") {
    return facts.words("cli_host.not_installed", { plugin: facts.pluginId(), program: vendorFacts.binary });
  }
  return "";
}

/**
 * Runs the text mode on the process the table gave this call alone: the call ends when the process exits, when an
 * unwatched call's clock runs out, or when it is stopped. The process is the table's, so the plugin's
 * quota, the wait for the last exit and the exit's notice all hold for it; the caller gives the seat back, which ends a
 * process still running. Answers what session.turn answers, with the process's exit code when it exited.
 */
async function runOnce(held, run, budgetMs, carried, spec, watched) {
  const proc = held.proc;
  // The slot is not under the call's own id: a stop of the call must not write the vendor's interrupt to this process.
  const slotId = "once-" + run.call;
  const slot = table.openCall(proc, slotId);
  slot.askId = typeof spec.turn === "string" ? spec.turn : "";
  slot.heartbeatNoteMs = spec.heartbeatNoteMs;
  // The process holds this one call, so a hook that names no caller is the call's own: its agent decides the tool calls.
  relay.bindCaller(proc, slotId, carried.agent, spec.role);
  // The call's own id is bound too, so a stop of the call ends the served calls its agent has in flight.
  relay.bindCaller(proc, run.call, carried.agent, spec.role);
  // The turn's context is the answer of the CLI's context hook for this call, and what its served calls bring waits there
  // for the next ask: the process was started with the transcript alone, so a segment reaches the model by the hook or not
  // at all. The hook of a process that holds one call names no caller, so it asks for the slot's.
  context.forTurn(proc, slotId, spec, { ctx: context.newState(), segments: carried.segments, bound: context.boundOf([{ segments: carried.segments }]) });
  const once = { timedOut: false };
  let clock = null;
  if (!watched) {
    clock = reactor.timer(budgetMs);
    clock.done.then(function (event) {
      if (event !== null) {
        once.timedOut = true;
        table.wake(slot);
      }
    });
  }
  run.stop.promise.then(function () {
    table.wake(slot);
  });
  try {
    if (proc.dead) {
      slot.gone = true;
    }
    while (!(slot.gone || once.timedOut || run.stopped)) {
      await slot.signal.promise;
    }
  } finally {
    if (clock !== null) {
      clock.cancel();
    }
    relay.endCaller(proc, slotId);
    relay.endCaller(proc, run.call);
    table.closeCall(proc, slotId);
  }

  const tail = proc.stderr.join("\n");
  const outcome = { end: "turn_end", error: "", events: slot.events, stderr_tail: tail, opened_fresh: false, proc: proc };
  if (run.stopped) {
    outcome.end = "stopped";
    outcome.error = "stopped";
  } else if (once.timedOut) {
    outcome.end = "timeout";
    outcome.error = facts.prompt("cli_host.time_limit");
  } else if (slot.gone) {
    outcome.exit_code = proc.exitCode;
  }
  return outcome;
}

/** The response with its unreported figures left out. A plan report the turn gave (plan_limits) stays: the host's record of
 *  the call hands it to the usage sink. */
function compact(response) {
  const out = {};
  for (const key of Object.keys(response)) {
    const value = response[key];
    if (value === null || value === -1) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

function failure(words) {
  return {
    content: "",
    finish_reason: "error",
    error: words,
    auth_required: false,
    model: "",
    prompt_tokens: -1,
    completion_tokens: -1,
    cached_tokens: -1,
    cache_written_tokens: -1,
    cost_usd: null,
    limit: "",
    retry_after_s: -1,
    resets_at: null,
  };
}

/** The role of the agent a call is made for, as Beethoven names it (params.role); "" when it names none. */
function roleOf(params) {
  return typeof params.role === "string" ? params.role.trim() : "";
}

/**
 * One seat and one turn of a call that keeps no conversation: the seat is waited for within the call's clock (ended by a
 * stop), the turn runs on what is left of the clock, and the seat is given back. @p seated is {spec, run, carried, once,
 * budgetMs, startedAt}. Answers what session.turn answers (runOnce's outcome for the text mode).
 */
async function seatedTurn(seated) {
  const run = seated.run;
  const carried = seated.carried;
  // A call seated a second time waits on what is left of its one clock.
  const waited = await table.awaitSeat(
      seated.spec,
      { stop: run.stop.promise, isStopped: function () { return run.stopped; },
        timeout_ms: Math.max(1000, seated.budgetMs - (reactor.now() - seated.startedAt)) },
      { fresh: false, recheck: "after_held" });
  const held = waited.seat;
  let outcome = waited.outcome;

  if (held !== null) {
    try {
      if (run.stopped) {
        outcome = { end: "stopped", error: "stopped", events: [], stderr_tail: "", opened_fresh: false };
      } else {
        const left = Math.max(1000, seated.budgetMs - (reactor.now() - seated.startedAt));
        if (seated.once) {
          outcome = await runOnce(held, run, left, carried, seated.spec, seated.watched);
        } else {
          outcome = await session.turn(held, seated.spec, {
            call: run.call,
            turn: seated.spec.turn,
            request: seated.spec.request,
            timeout_ms: left,
            watched: seated.watched,
            agent: carried.agent,
            segments: carried.segments,
            route_key: carried.route_key,
            job_id: carried.job_id,
          });
        }
      }
    } finally {
      table.leave(held);
    }
  }
  return outcome;
}

/** Runs the call to its folded response. */
async function perform(ask, run) {
  const asked = ask.params === undefined || ask.params === null ? {} : ask.params;
  // Every session is opened for an agent that names its role: what the library derives for a session (a coordinator's own
  // hooks, the tools its server lists) rests on it. A call that names none is refused before anything starts, at ERROR,
  // and no role is ever guessed for it.
  if (roleOf(asked) === "") {
    const words = facts.words("cli_host.no_role", { plugin: facts.pluginId(), call: run.call });
    console.error("cli_host: " + words);
    // How the call was made, not the model: said as a refusal.
    return Object.assign(failure(words), { refused: true });
  }
  const vendorFacts = facts.readFacts();
  const named = typeof asked.conversation === "string" && asked.conversation !== "";
  const choice = modeTaken(vendorFacts, named);
  const params = paramsForMode(asked, choice.mode);
  const carried = carriedBy(asked);
  // A call on the CLI's own login (the route has no address of its own) on a model whose plans have all lapsed is refused
  // before anything starts, as a missing login: it cools the route down until the next load.
  const onOwnLogin = typeof asked.base_url !== "string" || asked.base_url === "";
  const model = typeof asked.model === "string" ? asked.model : "";
  const lapsed = onOwnLogin ? plans.refusal(model) : "";
  if (lapsed !== "") {
    const refused = failure(lapsed);
    refused.auth_required = true;
    return refused;
  }
  if (choice.mode === "") {
    return failure(typeof choice.refusal === "string" && choice.refusal !== ""
      ? choice.refusal
      : facts.words("cli_host.no_mode", { plugin: facts.pluginId() }));
  }
  if (choice.once && vendorFacts.process !== undefined && vendorFacts.process !== null) {
    // The plugin's one process carries its sessions: a process of the text mode would run beside it.
    return failure(facts.words("cli_host.once_not_taken", { plugin: facts.pluginId() }));
  }
  const missing = missingProgram(vendorFacts);
  if (missing !== "") {
    return failure(missing);
  }
  const spec = specOf(params, vendorFacts, choice);
  spec.turn = ask.id;
  // The interval of the call's heartbeat notes is the host's: it rides the turn ask, from config.ini [agents].
  spec.heartbeatNoteMs = typeof asked.heartbeat_note_ms === "number" ? asked.heartbeat_note_ms : undefined;
  if (choice.once) {
    // The text mode's process is the call's alone: it sits in the table under an owner no other call shares.
    spec.owner = "once:" + run.call;
    spec.once = true;
  }
  const budgetMs = Math.max(1000, Math.floor(facts.setting("call_timeout_s") * 1000));
  const watched = asked.watched === true;
  const startedAt = reactor.now();
  let outcome = null;

  if (choice.kept === true) {
    outcome = await conversation.turn(spec, params, {
      call: run.call,
      turn: spec.turn,
      heartbeat_note_ms: spec.heartbeatNoteMs,
      request: spec.request,
      timeout_ms: budgetMs,
      watched: watched,
      agent: carried.agent,
      segments: carried.segments,
      route_key: carried.route_key,
      job_id: carried.job_id,
      stop: run.stop.promise,
      isStopped: function () {
        return run.stopped;
      },
    });
  } else {
    const seated = { spec: spec, run: run, carried: carried, once: choice.once === true, budgetMs: budgetMs, watched: watched, startedAt: startedAt };
    outcome = await seatedTurn(seated);
    if (outcome.not_live === true && !run.stopped) {
      // The process the call was seated on had ended, its exit not yet told: the host refused the call's open as not live
      // and nothing reached the CLI. The table seats no one there again, so the call is opened once more on another process.
      console.log("cli_host: call " + run.call + " was seated on a process of " + facts.pluginId() + " that had ended; it is " +
                  "opened again on another process");
      outcome = await seatedTurn(seated);
    }
    // A process that did not take the order leaves it to the next: the second in a row is judged (table.ordersBroken), which
    // ends this.
    while (outcome.again === true && !run.stopped) {
      outcome = await seatedTurn(seated);
    }
  }
  // The relay is told which tool calls the process decided and which are over, from the events the fold reads.
  const proc = outcome.proc;
  const served = proc === undefined ? undefined : {
    decided: function (event) {
      return relay.decided(proc, typeof event.caller === "string" ? event.caller : "", typeof event.call_id === "string" ? event.call_id : "");
    },
    done: function (event) {
      relay.done(proc, typeof event.caller === "string" ? event.caller : "", typeof event.call_id === "string" ? event.call_id : "");
    },
  };
  const response = events.fold(outcome.events, outcome, vendorFacts, served);
  if (onOwnLogin && response.error !== "") {
    // An error that says a plan lapsed lapses the plans of the model the call ran on.
    plans.learn("call", { model: model, error: response.error });
  }
  // The call's usage is the host's to record, as it records every call of every route: the response carries the figures
  // and the plan report to it.
  return response;
}

/**
 * Starts the host process for chat's route @p entry ({route, model, provider}) as the first message would, with no message written, and gives
 * the seat back at once: the process stays up for the first message to join, and the idle rules govern it from then on. Answers "" when it
 * is started (or already up), else the reason it was not: a route with an address of its own, a text mode that owns its process per call, a
 * plan that has lapsed, a program that is missing.
 */
export async function warm(entry) {
  const vendorFacts = facts.readFacts();
  const choice = modeTaken(vendorFacts, false);
  if (choice.mode === "") {
    return facts.words("cli_host.no_mode", { plugin: facts.pluginId() });
  }
  if (choice.once) {
    return "its process is a call's alone, so there is nothing to start before the call";
  }
  const missing = missingProgram(vendorFacts);
  if (missing !== "") {
    return missing;
  }
  const route = typeof entry.route === "string" ? entry.route : "";
  // A route the registry has not told the library yet is still the plugin's own when the user's routes setting names it.
  const told = routes.list().find(function (one) {
    return one.name === route || one.key === route;
  });
  const known = told !== undefined ? told : routes.configured(route);
  if (known === undefined) {
    return "the route " + route + " is not one of this plugin's routes, so the first message would not be carried on it";
  }
  const model = known.model;
  if (known.base_url !== "") {
    return "the route " + route + " has an address of its own, which the first message's process is keyed on";
  }
  const lapsed = plans.refusal(model);
  if (lapsed !== "") {
    return lapsed;
  }
  // The process is started for chat's whole entry, as the first message would start it: its effort, the tools it is served and its cache lifetime.
  const effort = typeof entry.effort === "string" && entry.effort !== "" ? entry.effort : known.effort;
  const tools = Array.isArray(entry.tools) ? entry.tools.filter(function (one) {
    return typeof one === "string" && one !== "";
  }) : [];
  const params = paramsForMode({ route: route, model: model, effort: effort, role: "chat", messages: [], served_tools: tools,
                                 cache_lifetime_s: typeof entry.cache_lifetime_s === "number" ? entry.cache_lifetime_s : 0 }, choice.mode);
  const spec = specOf(params, vendorFacts, choice);
  spec.turn = "";
  const held = await table.seat(spec);
  table.leave(held);
  return "";
}

export async function runTurn(ask) {
  const run = { call: "call-" + (callCount += 1), stopped: false, stop: reactor.deferred() };
  running.set(ask.id, run);
  let response = null;
  try {
    response = await perform(ask, run);
  } catch (caught) {
    response = failure(describe(caught));
  } finally {
    running.delete(ask.id);
  }
  try {
    reactor.op("turn.end", { id: ask.id, response: compact(response) });
  } catch (caught) {
    console.debug("cli_host: the end of a turn was not taken: " + describe(caught));
  }
}

export function stopTurn(turn) {
  const run = running.get(turn);
  if (run === undefined) {
    console.debug("cli_host: a stop for the turn " + turn + ", which is not running, was dropped");
    return;
  }
  console.debug("cli_host: the turn " + turn + " (call " + run.call + ") is stopped");
  run.stopped = true;
  relay.stopCall(run.call);
  session.stop(run.call);
  conversation.stopped(run.call);
  run.stop.resolve();
}

export function release(name) {
  conversation.release(name);
}
