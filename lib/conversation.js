// conversation.js: the kept conversation. A call that names a conversation (the ask's params.conversation) does not start
// a session of its own each time: the first turn opens one and keeps it, and every later turn of the same name whose
// history extends what the session already holds sends only the messages that are new. A history that does not extend it
// (a shorter one, a rewritten prefix) or a different system prompt ends the old session and opens a new one with the
// whole history.
//
// Contract:
//
//   configure(params)           keeps what start() was given, for the transcript form: params.prompts holds the section
//                               cli_host.transcript, a text with {role} and {content}. runCli's start calls it with the
//                               facts module's configure. Without the section the form is "{role}:\n{content}".
//   turn(spec, params, input)   runs one turn of the conversation named params.conversation. `spec` is the session the
//                               plain call describes (call.js specOf), `params` is the ask's params ({conversation,
//                               messages, model, ...}) and `input` is {call, request, timeout_ms, agent, segments,
//                               route_key, job_id} as session.turn takes it; the same fields reach the turn the
//                               conversation runs, which binds its call to its agent (relay.bindCaller, relay.endCaller)
//                               and asks context.forTurn for the context a later turn brings. Answers a promise of the same outcome session.turn answers
//                               ({end, error, events, stderr_tail, opened_fresh}); opened_fresh is true when the turn
//                               opened its session anew.
//                               The opening of a fresh session is the transcript of the whole history without its
//                               system messages (those are the session's system prompt), one transcript entry per
//                               message formed from the section cli_host.transcript, entries joined by a blank line.
//                               A turn on a kept session sends the transcript of the messages past the previous turn's
//                               messages and reply, by the vendor's cliSend under the session's own call id. The
//                               session keeps the call id of its opening for its whole life.
//                               On a vendor whose plugin carries many sessions on one process the session is opened by
//                               the vendor's cliOpen on that process. On a vendor with no process block the
//                               conversation owns a process, started with the transcript as its opening (the table
//                               passes spec.opening to the vendor's cliStart), and the first turn writes nothing more.
//                               Each turn's context (context.js) is made from every segment the history still carries, whatever
//                               the mode's channel; what the CLI holds of them is the conversation's record (its `ctx`). A
//                               segment the CLI holds that leaves the history, or whose text changes, ends the session like a
//                               rewritten prefix does, and the next opens without it; the items a served call brought that no
//                               turn took yet, and the context head and the user's answers (the answers to the questions the
//                               conversation's calls posted) open the first message of an opening or of a later turn.
//                               A conversation is told apart by its name and the session fields that cannot change
//                               under a live session (model, effort); the system prompt is not part of the key, it
//                               restarts the conversation. A conversation runs one turn at a time.
//                               A conversation keeps its session until its caller releases it: the session is opened
//                               again (a fresh session with the transcript of the history the turn carries) only when
//                               the kept one is gone -- its process ended, the session was cut by a stop -- and the log
//                               says so, naming the conversation and why ("the kept session of <name> is gone"). A
//                               process ended counts from the host's not_live answer to a write of the turn, not only
//                               from its exit (table.js): the turn opens again at once on another process. A first turn
//                               whose open the host refused as not live opens again the same way, once.
//                               A conversation carried as a subagent of a host session (a plugin whose process block
//                               hosts subagents) keeps its subagent when the host names the tool that continues one
//                               (process.host.continue_tool): a later turn continues that subagent with only the turns it
//                               lacks (carry.carriedTurn with `resume`). A host that names none carries each turn as a new
//                               subagent given the whole history, and the conversation ends with its turn.
//                               A named server session is one session of the plugin's server mode when the facts prove no
//                               conversation mode (the call names the mode it rides in spec.mode).
//   release(name)               every conversation of that name is over now: on a shared process the vendor's cliStop
//                               is written under its call id and the seat goes back to the table; a process the
//                               conversation had to itself is ended. A name already released or never made is ignored.
//                               No other conversation is touched.
//
// What ends a kept conversation: its caller's release, the stop of one of its turns (after interrupt_grace_ms), a turn
// that failed, a changed system prompt or history it cannot extend, a segment it holds leaving the history, and, on a
// plugin whose conversations each own a process (no process block), max_sessions when another conversation needs room.
// The idle sweep never ends one: a kept conversation holds its seat on its process (the table counts it a rider) until its
// caller releases it, and the table's sweep (idle_stop_s) ends only the processes nobody rides.
//   shutdown()                  ends every conversation; answers a promise that settles once they are over.
//   stopped(call)               the turn running under that call id was stopped: the vendor's interrupt is written
//                               under the session's call id (once), the turn ends "stopped", and the session is cut:
//                               the next turn opens a fresh one. When interrupt_grace_ms passes the session is ended
//                               (a process the conversation owned is killed).

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as table from "./table.js";
import * as ladder from "./outcome.js";
import * as rpc from "./rpc.js";
import * as session from "./session.js";
import * as relay from "./relay.js";
import * as context from "./context.js";
import * as transcript from "./transcript.js";
import * as carry from "./carry.js";

/** The kept conversations by key (name, model, effort). */
const conversations = new Map();

/** The conversation each running turn belongs to, by the turn's call id. */
const turnsRunning = new Map();

const DEFAULT_FORM = "{role}:\n{content}";

/** Whether the conversation mode is a loopback mode. The CLI keeps the conversation behind its port itself: a turn is the
 *  message's own words, with no role heading, and a turn continues the named conversation whatever history it carries. */
function plainMode() {
  const block = facts.modeFacts("conversation").loopback;
  return block !== undefined && block !== null && typeof block === "object";
}

/** Whether a named conversation continues whatever history a turn carries: one the CLI keeps behind its port, or a session on
 *  a process that carries sessions (the turn is a send to the session the CLI holds). A conversation that owns its process
 *  continues only a history that extends what it was sent. */
function continuesAnyHistory() {
  return plainMode() || carriesSessions(facts.readFacts());
}

/** Writes the vendor's plan for the session of call @p call to @p proc: its rpc requests first (framed for a process that
 *  speaks JSON-RPC), then its stdin lines. The plan carries the state the vendor wants kept for the process. */
function writePlan(proc, plan, call) {
  if (plan === null || typeof plan !== "object") {
    return;
  }
  if (plan.state !== undefined) {
    proc.state = plan.state;
  }
  rpc.emit(proc, plan.rpc, call, table.writeLines);
  table.writeLines(proc, plan.stdin_lines);
}

/** The messages of @p turns this conversation has not been sent: those past the ones it holds, or on a loopback mode, whose
 *  turns need not repeat the history, all of them when they do not extend it. */
function addedTurns(conv, turns) {
  if (continuesAnyHistory() && !extendedBy(conv.held_messages, turns)) {
    return turns;
  }
  // One assistant message standing first among the new ones is the history's record of the session's own reply: the session
  // knows what it said, whatever the history now holds for it, so it is never sent back.
  const rest = turns.slice(conv.held_messages.length);
  return rest.length > 0 && rest[0].role === "assistant" ? rest.slice(1) : rest;
}

/** The messages a conversation holds after a turn on @p turns: a loopback conversation's turns are added to what it holds. */
function heldAfter(conv, turns) {
  return continuesAnyHistory() && conv.held_messages.length > 0 && !extendedBy(conv.held_messages, turns) ? conv.held_messages.concat(turns) : turns;
}

let transcriptForm = DEFAULT_FORM;
let closing = false;

/** Tells the log that the kept session of @p conv is gone and why, and that the next turn opens a fresh one. */
function tellGone(conv, why) {
  console.log("cli_host: the kept session of " + conv.name + " is gone (" + why + "); a fresh session opens with its " +
              "transcript");
}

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

export function configure(params) {
  const prompts = params !== null && typeof params === "object" ? params.prompts : null;
  const form = prompts !== null && typeof prompts === "object" ? prompts["cli_host.transcript"] : null;
  transcriptForm = typeof form === "string" && form !== "" ? form : DEFAULT_FORM;
}

/** @p text with every @p token replaced by @p value. */
function fill(text, token, value) {
  return text.split(token).join(value);
}

function textOf(content) {
  return typeof content === "string" ? content : JSON.stringify(content);
}

/** One message of a transcript: its words alone on a loopback mode, else in the configured form. */
function lineOf(message) {
  if (plainMode()) {
    return textOf(message.content);
  }
  return fill(fill(transcriptForm, "{role}", String(message.role)), "{content}", transcript.transcriptContent(message));
}

/** The transcript of @p turns: each message in its line, joined by a blank line. What is sent to a session that holds the
 *  turns before them. */
function transcriptOf(turns) {
  return transcript.boundedText(turns.map(lineOf), promptLimit());
}

/** The longest prompt the vendor's CLI takes (the facts' prompt_chars), 0 when its facts name none: a text longer than it
 *  is cut by the CLI from its end, so every transcript the library builds is bound by it. */
function promptLimit() {
  const chars = facts.readFacts().prompt_chars;
  return typeof chars === "number" ? chars : 0;
}

/** The text a fresh session is opened with for @p turns (transcript.js): from the newest request that opens work, led by
 *  the line naming the earlier briefs, with @p leading (the user's answers and the turn's context) on its first message;
 *  every turn when none is marked. */
function freshOpening(turns, leading) {
  return transcript.transcriptOf(turns, {
    line: lineOf,
    limit: promptLimit(),
    lead: function (shown) {
      return withCoordinator(shown, leading);
    },
  });
}

/** What leads a turn's first message: the user's answers (@p taken), then the head of the turn's context (@p planned, or
 *  null when the mode names no channel; left out when the mode @p mode takes the head apart from the words). */
function leadingText(taken, planned, mode) {
  const pieces = taken.map(function (one) {
    return one.text;
  });
  // A mode that names a resource head takes the head beside the words (request.head, sending.head), never inside them.
  if (planned !== null && planned.head !== "" && !session.headIsResource(mode)) {
    pieces.push(planned.head);
  }
  return pieces.join("\n\n");
}

/** @p list (messages, each {role, content}) with @p coordinator put at the head of its first message; the list as it is when there
 *  is nothing to lead with. The messages are copied, never changed. */
function withCoordinator(list, coordinator) {
  if (coordinator === "" || list.length === 0) {
    return list;
  }
  const first = Object.assign({}, list[0], { content: coordinator + "\n\n" + textOf(list[0].content) });
  return [first].concat(list.slice(1));
}

/** Whether @p held (the messages the session holds) is a proper prefix of @p turns. */
function extendedBy(held, turns) {
  if (turns.length <= held.length) {
    return false;
  }
  for (let i = 0; i < held.length; i++) {
    if (held[i].role !== turns[i].role || textOf(held[i].content) !== textOf(turns[i].content)) {
      return false;
    }
  }
  return true;
}

function keyOf(name, spec) {
  return JSON.stringify([name, spec.model, spec.effort]);
}

/** Whether the vendor's plugin carries many sessions on one process. */
function carriesSessions(vendorFacts) {
  return vendorFacts.process !== undefined && vendorFacts.process !== null && typeof vendorFacts.process === "object";
}

/** Writes the vendor's interrupt for the session of @p conv and marks the running turn's slot stopped, once. */
function interrupt(conv) {
  const found = table.findCall(conv.id);
  if (found === null || found.slot.stopped) {
    conv.interrupted = true;
    return;
  }
  conv.interrupted = true;
  if (found.proc.dead) {
    // The process is gone: there is nothing to write the interrupt to, and the turn ends as server gone.
    return;
  }
  try {
    writePlan(found.proc, facts.vendor().cliStop({ mode: found.proc.mode, state: found.proc.state, call: conv.id }), conv.id);
  } catch (failure) {
    console.warn("cli_host: the interrupt of a conversation was not written: " + describe(failure));
  }
  found.slot.stopped = true;
  table.wake(found.slot);
}

/** Ends the conversation: its session is told to stop where the process carries others, and its seat goes back. */
function endConversation(conv) {
  if (conversations.get(conv.key) === conv) {
    conversations.delete(conv.key);
  }
  if (conv.grace !== null) {
    conv.grace.cancel();
    conv.grace = null;
  }
  const held = conv.held;
  conv.held = null;
  if (conv.folder !== "") {
    session.removeSessionFolder(conv.folder);
    conv.folder = "";
  }
  if (held === null) {
    return;
  }
  if (conv.shared && conv.opened && !conv.interrupted && held.carried !== true && !held.proc.dead && !held.proc.lost &&
      !held.proc.ending && table.findCall(conv.id) === null) {
    try {
      writePlan(held.proc, facts.vendor().cliStop({ mode: held.proc.mode, state: held.proc.state, call: conv.id }), conv.id);
    } catch (failure) {
      console.warn("cli_host: the end of a conversation was not written: " + describe(failure));
    }
  }
  table.leave(held);
}

/** Ends the idle conversation unused longest when the plugin is at its session limit. Only a plugin whose conversations
 *  each own a process is bound by max_sessions; one process that carries every session is not, and none of its
 *  conversations is ended to make room. The one ended is told in the log: its caller's next turn opens it again. */
function makeRoom() {
  const limit = facts.setting("max_sessions");
  if (carriesSessions(facts.readFacts()) || conversations.size < limit) {
    return;
  }
  let oldest = null;
  for (const conv of conversations.values()) {
    if (!conv.busy && (oldest === null || conv.lastUsed < oldest.lastUsed)) {
      oldest = conv;
    }
  }
  if (oldest !== null) {
    console.log("cli_host: the kept session of " + oldest.name + " is let go to make room (max_sessions " + limit +
                "); its next turn opens a fresh session with its transcript");
    endConversation(oldest);
  }
}

/** Runs one turn on the seat of @p conv: @p write puts the turn's lines on the process; answers session.turn's outcome. */
async function drive(conv, input, write) {
  const held = conv.held;
  const proc = held.proc;
  const call = conv.id;
  const slot = table.openCall(proc, call);
  slot.askId = typeof input.turn === "string" ? input.turn : "";
  slot.heartbeatNoteMs = input.heartbeat_note_ms;
  // A later turn is served in the folder the session was opened in, as the first turn's calls are.
  if (conv.folder !== "") {
    slot.folder = conv.folder;
  }
  let clock = null;
  let bound = false;
  try {
    if (!input.watched && typeof input.timeout_ms === "number" && input.timeout_ms > 0) {
      clock = reactor.timer(input.timeout_ms);
      clock.done.then(function (event) {
        if (event !== null) {
          slot.timedOut = true;
          table.wake(slot);
        }
      });
    }
    if (proc.dead || proc.lost) {
      slot.gone = true;
      slot.notLive = proc.lost === true;
    } else {
      try {
        // Bound with the role of the agent the conversation is held for (its request names it).
        const asked = input.request !== null && typeof input.request === "object" ? input.request : {};
        relay.bindCaller(proc, call, input.agent, typeof asked.role === "string" ? asked.role : "");
        bound = true;
        context.watch(call, { proc: proc, slot: slot, agent: input.agent, coordinator: false });
        write(proc);
      } catch (failure) {
        if (failure !== null && typeof failure === "object" && failure.error === "not_live") {
          // The host has ended the process; the table has lost it (writeLines), so the reopen lands on another one.
          slot.gone = true;
          slot.notLive = true;
        } else {
          slot.failed = describe(failure);
        }
      }
    }
    while (!session.finished(slot)) {
      await slot.signal.promise;
    }
  } catch (failure) {
    slot.failed = describe(failure);
  } finally {
    if (clock !== null) {
      clock.cancel();
    }
    if (bound) {
      relay.endCaller(proc, call);
    }
    table.closeCall(proc, call);
  }
  return ladder.ofTurn(proc, slot);
}

function refused(words) {
  return { end: "failed", error: words, events: [], stderr_tail: "", opened_fresh: false };
}

export async function turn(spec, params, input) {
  const first = await turnOnce(spec, params, input);
  if (first.reopen === true && !input.isStopped()) {
    // The kept session was found gone at this turn's own write, or the process a fresh session was opened on had ended
    // (the host refused the open as not live): the turn opens a fresh one, once, on another process.
    return turnOnce(spec, params, input);
  }
  return first;
}

/** Whether the seat of @p conv sits on a process that has ended (its exit told, or the host called it not live) or is ending. */
function heldGone(conv) {
  return conv.held !== null && (conv.held.proc.dead === true || conv.held.proc.lost === true || conv.held.proc.ending === true);
}

/** Whether @p outcome carries any word of a reply. */
function heardReply(outcome) {
  return (Array.isArray(outcome.events) ? outcome.events : []).some(function (event) {
    return event !== null && typeof event === "object" && (event.name === "reply" || event.name === "reply_delta");
  });
}

/** One try of a turn: answers session.turn's outcome, marked `reopen` when the kept session turned out to be gone before
 *  the turn heard anything, so the caller tries once more on a fresh session. */
async function turnOnce(spec, params, input) {
  const vendorFacts = facts.readFacts();
  const messages = Array.isArray(params.messages) ? params.messages : [];
  const turns = messages.filter(function (message) {
    return message.role !== "system";
  });
  const key = keyOf(params.conversation, spec);

  let conv = conversations.get(key);
  if (conv !== undefined && conv.busy) {
    return refused("the conversation '" + params.conversation + "' is already running a turn");
  }
  if (conv !== undefined && !conv.cut && extendedBy(conv.held_messages, turns) &&
      addedTurns(conv, turns).length === 0) {
    // The history is what the session was sent and its own reply: there is nothing new to send, and nothing is written.
    return refused("the conversation '" + params.conversation + "' was sent nothing new");
  }
  // Every segment the history still carries; what the CLI holds of them is the conversation's own record.
  const live = context.liveOf(turns);
  let carriedItems = [];
  if (conv !== undefined && !conv.cut && heldGone(conv)) {
    tellGone(conv, "its process ended");
    carriedItems = conv.ctx.pending;
    endConversation(conv);
    conv = undefined;
  }
  if (conv !== undefined &&
      (conv.cut || conv.system !== spec.system_prompt || (!continuesAnyHistory() && !extendedBy(conv.held_messages, turns)) ||
       context.needsRestart(conv.ctx, spec.mode, live))) {
    // What a served call brought and no turn took yet is not lost with the session: the next one opens with it.
    carriedItems = conv.ctx.pending;
    endConversation(conv);
    conv = undefined;
  }
  const fresh = conv === undefined;
  const shared = carriesSessions(vendorFacts);
  // The bound segments the turn brings: those of the turns being added, every turn on a fresh open, never the history's.
  const bound = context.boundOf(fresh ? turns : addedTurns(conv, turns));
  if (fresh) {
    makeRoom();
    conv = {
      key: key,
      name: params.conversation,
      id: input.call,
      shared: shared,
      system: spec.system_prompt,
      held: null,
      held_messages: [],
      opened: false,
      // The folder the session was opened in, kept until the conversation ends ("" for none).
      folder: "",
      busy: true,
      cut: false,
      releaseAfter: false,
      interrupted: false,
      lastUsed: 0,
      grace: null,
      // The caller id of the subagent a conversation carried as one runs as, kept to continue it ("" for none).
      subagent: "",
      ctx: context.newState(),
    };
    conv.ctx.pending = carriedItems;
    conversations.set(key, conv);
  }
  conv.busy = true;
  turnsRunning.set(input.call, conv);
  let outcome = null;
  // The answers the user gave to this session's questions open the turn's line, with the context the turn brings.
  // Each turn is posted under an agent of its own: the answers held for the conversation's earlier agent are this one's.
  if (typeof conv.agent === "string" && typeof input.agent === "string") {
    context.handAnswers(conv.agent, input.agent);
  }
  conv.agent = input.agent;
  const taken = context.takeAnswers(conv.id, input.agent, false);
  let wrote = false;
  try {
    if (fresh) {
      const planned = context.plan(conv.ctx, spec.mode, { live: live, bound: bound });
      const leading = leadingText(taken, planned, spec.mode);
      // The context the turn brings and the answers open the first message: the transcript, and the messages the start
      // request carries, both hold them in place.
      const opening = freshOpening(turns, leading);
      // The vendor's start and open are given the fresh session's text as its opening: from the newest request that opens
      // work, or the whole history when no request is marked.
      // The answers alone are kept apart too: a call carried as a subagent places its own context and takes the answers
      // as the coordinator of its prompt, from the transcript that holds none of them.
      const request = Object.assign({}, input.request, {
        mode: spec.mode,
        opening: opening,
        answers: taken.map(function (one) {
          return one.text;
        }).join("\n\n"),
      });
      if (Array.isArray(request.messages)) {
        request.messages = withCoordinator(request.messages, leading);
      }
      // The session rides the mode the call chose for a named conversation: the conversation mode, or a server session
      // where the facts prove no conversation mode.
      const seatSpec = Object.assign({}, spec, { opening: opening, request: request });
      if (!shared) {
        // With no process block the conversation owns the process it starts: no other session sits on it.
        seatSpec.owner = key;
      }
      // The turn has one clock: the wait for a seat is spent from it, and the turn runs on what is left.
      const startedAt = reactor.now();
      const first = await table.awaitSeat(seatSpec, { stop: input.stop, isStopped: input.isStopped, timeout_ms: input.timeout_ms },
                                          { fresh: true, recheck: "at_wait" });
      if (first.seat === null) {
        outcome = first.outcome;
      } else {
        conv.held = first.seat;
        conv.opened = true;
        const left = Math.max(1000, input.timeout_ms - (reactor.now() - startedAt));
        wrote = true;
        if (shared) {
          outcome = await session.turn(
            conv.held,
            seatSpec,
            Object.assign({}, input, {
              call: conv.id,
              request: request,
              timeout_ms: left,
              ctx: conv.ctx,
              plan: planned,
              planned: true,
              taken: taken,
              keepFolder: true,
            })
          );
          if (typeof outcome.folder === "string" && outcome.folder !== "") {
            conv.folder = outcome.folder;
          }
        } else {
          outcome = await drive(conv, Object.assign({}, input, { timeout_ms: left }), function (proc) {
            // The process started with the transcript; the turn's context is armed for the CLI's hook of its call.
            context.arm(proc, conv.id, conv.ctx, planned, spec.mode);
          });
        }
        outcome.opened_fresh = true;
        if (outcome.not_live === true && !heardReply(outcome)) {
          // The process the session was seated on had ended, its exit not yet told: the host refused the open as not live, and
          // nothing reached the CLI. The table no longer seats anyone there, so the turn opens again on another process.
          console.log("cli_host: the session of " + conv.name + " was opened on a process that had ended; a fresh session " +
                      "opens with its transcript on another process");
          outcome.reopen = true;
        }
      }
    } else {
      const planned = context.plan(conv.ctx, spec.mode, { live: live, bound: bound });
      const leading = leadingText(taken, planned, spec.mode);
      const added = transcriptOf(withCoordinator(addedTurns(conv, turns), leading));
      if (conv.held.carried === true) {
        // A conversation carried as a subagent continues that subagent with the turns it lacks; the user's answers and the
        // context already lead those turns.
        wrote = true;
        outcome = await carry.carriedTurn(conv.held, spec, Object.assign({}, input, {
          request: Object.assign({}, input.request, { opening: added, transcript: added, answers: "" }),
          // The planned segments already lead the added turns: the continue passes none on beside them, so each is carried once.
          segments: [],
          resume: conv.subagent,
        }));
      } else {
        outcome = await drive(conv, input, function (proc) {
          // The context the turn brings travels beside its text (none for a mode with no context channel).
          context.arm(proc, conv.id, conv.ctx, planned, spec.mode);
          const sending = { mode: proc.mode, state: proc.state, call: conv.id, text: added, attachments: (input.request || {}).attachments };
          if (planned !== null && (planned.context !== "" || planned.head !== "")) {
            sending.context = planned.context;
            sending.head = planned.head;
          }
          writePlan(proc, facts.vendor().cliSend(sending), conv.id);
          wrote = true;
        });
      }
      if (outcome.end === "server_gone" && !heardReply(outcome)) {
        // The kept session was gone when this turn reached it: the turn is tried again on a fresh one.
        tellGone(conv, "its process ended before the turn was answered");
        outcome.reopen = true;
      }
    }
  } catch (failure) {
    outcome = refused(describe(failure));
  } finally {
    turnsRunning.delete(input.call);
    conv.busy = false;
    if ((!wrote || (outcome !== null && outcome.reopen === true)) && taken.length > 0) {
      // The line was not written, or not heard: the answers it took wait for the next turn that is.
      context.restoreAnswers(taken);
    }
  }

  if (outcome.end === "turn_end") {
    // The session's record is what it was sent; its reply is never kept (the history holds its own copy of it).
    conv.held_messages = heldAfter(conv, turns);
    try {
      conv.lastUsed = reactor.now();
    } catch (failure) {
      console.debug("cli_host: the clock could not be read: " + describe(failure));
    }
    const carried = conv.held !== null && conv.held.carried === true;
    if (carried && typeof outcome.subagent === "string" && outcome.subagent !== "") {
      conv.subagent = outcome.subagent;
    }
    if (conv.releaseAfter || closing || (carried && !(facts.continuesSubagents() && typeof conv.subagent === "string" &&
                                                      conv.subagent !== ""))) {
      // A conversation carried as a subagent of a host that cannot continue one keeps no session of its own: its seat
      // goes back with its turn, so the process it rides carries no one once the subagent is done.
      endConversation(conv);
    }
  } else if (outcome.end === "stopped") {
    conv.cut = true;
    if (conv.held === null) {
      // Stopped while it waited for a seat: nothing was opened, nothing is left to wind down.
      endConversation(conv);
    } else if (conv.grace === null) {
      armGrace(conv);
    }
  } else {
    endConversation(conv);
  }
  return outcome;
}

/** After a stop the session is given interrupt_grace_ms to wind down; then it is ended. */
function armGrace(conv) {
  const grace = facts.setting("interrupt_grace_ms");
  conv.grace = reactor.timer(grace);
  const mine = conv.grace;
  mine.done.then(function (event) {
    if (event !== null && conv.grace === mine) {
      conv.grace = null;
      endConversation(conv);
    }
  });
}

export function release(name) {
  for (const conv of Array.from(conversations.values())) {
    if (conv.name !== name) {
      continue;
    }
    if (conv.busy) {
      conv.releaseAfter = true;
      interrupt(conv);
    } else {
      endConversation(conv);
    }
  }
}

export async function shutdown() {
  closing = true;
  for (const conv of Array.from(conversations.values())) {
    if (conv.busy) {
      conv.releaseAfter = true;
      interrupt(conv);
    } else {
      endConversation(conv);
    }
  }
}

export function stopped(call) {
  const conv = turnsRunning.get(call);
  if (conv === undefined) {
    return;
  }
  conv.cut = true;
  interrupt(conv);
  if (conv.held !== null && conv.grace === null) {
    armGrace(conv);
  }
}
