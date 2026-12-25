// context.js: the context a turn brings, and the answers the user gives. A turn's segments (the memories and files the app
// attaches to a message) reach the CLI by the channel its mode names; this module decides what a turn's context is, what
// leads its text, what the CLI already holds, what a served call brought back, and which of the user's answers to a posted
// question reach which session.
//
// A mode's context channel (facts.contextChannel) is one of:
//   invocation  the CLI's context hook is asked for the context on each model request; nothing stays in the CLI's history
//               (a segment is handed again every turn while it is live);
//   prompt      the CLI's prompt hook adds the context to the turn's message, where it stays in the CLI's history;
//   message     the context leads the turn's message, where it stays in the CLI's history;
//   (none)      the segments are flattened into the message's text before the turn (call.js), and nothing here applies.
// What the CLI holds in its history cannot be taken back: a held segment that leaves the live list, or whose text is
// rewritten, ends the session (needsRestart), and the next one starts without it.
//
// Contract (frozen where marked; the rest is what the library's own modules call):
//
//   newState()                   a conversation's (or a seat's) record: the segments its CLI holds and the items a served
//                                call brought that no turn took yet. A restarted session is given the pending items of the
//                                session it replaces (carry).
//   liveOf(messages)             the segments the messages carry, their words said to be their writer's
//                                (transcript.segmentSaid), in order, once each by id (a later text of the same id
//                                wins): the list a turn's context is made from. A segment that says `bound: true` rides the
//                                message it came with and is no part of this list: the CLI holds it with that message, so it
//                                is never compared and never ends a session.
//   everyOf(messages)            every segment the messages carry, bound or not, as it stands on them, once each by id.
//   boundOf(messages)            the bound segments of the messages, in order, each distinct text once: read from the turns
//                                being added only, so each is sent with its own turn and never again.
//   needsRestart(state, mode, live)
//                                whether the CLI holds a segment that is no longer live, or whose text changed.
//   plan(state, mode, input)     what the turn brings: {context, head} or null when the mode names no channel. `input.live`
//                                (else `input.segments`) are the live segments, `input.bound` the bound ones, sent after them and
//                                held by no one. The state is updated as the turn is sent:
//                                what the channel keeps in the CLI's history is marked held, the pending items are used.
//   arm(proc, call, state, planned, mode)
//                                makes the planned context the answer of the call's context hook, and lets the served calls
//                                of the call bring items to the state; forget(proc, call) ends it.
//   forTurn(proc, call, spec, input)
//                                (frozen) plan + arm for the mode of `spec` (the process's mode when it names none);
//                                `input.ctx` is the state (a fresh one when absent). Answers {context, head}, or null when
//                                the mode names no channel or the turn has no context to hand over. `context` is the text the
//                                mode's hook carries, `head` the text that leads the turn's message.
//   hookText(proc, call)         (frozen) what the CLI's context hook of that call is answered with: the turn's context, and,
//                                on a hook channel with no after-tool channel, the items a served call brought since.
//   forget(proc, call)           (frozen) the call is over; its hook and its running record are dropped.
//   noteBrought(proc, caller, useId, brought)
//                                a served call of `caller` (tool use `useId`) brought {text, memories}: on a mode with an
//                                after-tool channel they wait for the after-tool hook of that use, else for the next hook or
//                                message of the call's session.
//   afterTool(proc, useId)       the text the after-tool hook of that use is answered with ("" when it brought none); the
//                                memories among it are held from now on.
//   watch(call, info)            the turn of `call` is running: info is {proc, slot, agent, coordinator}; an answer that belongs to it
//                                is written at once when the vendor takes a message during a turn.
//   takeAnswers(call, agent, coordinator)
//                                the answers held for the session `call` of `agent` (a coordinator when `coordinator`), removed from the
//                                store: [{agent, asker, text}]. restoreAnswers(list) puts them back, first, for a turn whose
//                                line was not written.
//   servedAnswers(proc, agent, caller)
//                                the answers held for a carried subagent `caller` of `agent`, removed, as one text, for the
//                                result of its next served call; "" for a caller that is a session of the process.
//
// A hook of the CLI that asks for the context never reaches the agent: relay.js answers it from here.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as table from "./table.js";
import * as router from "./router.js";
import * as transcript from "./transcript.js";

/** The text between two pieces of context. */
const SEPARATOR = "\n\n";

/** The planned context of each running call, by the process's handle and the call id: {state, text, channel, afterTool}. */
const armed = new Map();

/** What served calls brought on a mode with an after-tool channel, by the process's handle and the tool use's id. */
const uses = new Map();

/** The turns running, by call id: {proc, slot, agent, coordinator}. */
const running = new Map();

/** The answers no turn has taken yet: [{agent, asker, text}], oldest first. */
let answers = [];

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

function keyOf(proc, call) {
  return proc.handle + "|" + call;
}

function text(value) {
  return typeof value === "string" ? value : "";
}

export function newState() {
  return { held: new Map(), pending: [] };
}

export function liveOf(messages) {
  const order = [];
  const byId = new Map();
  for (const message of Array.isArray(messages) ? messages : []) {
    const segments = message !== null && typeof message === "object" && Array.isArray(message.segments) ? message.segments : [];
    for (const segment of segments) {
      if (segment === null || typeof segment !== "object" || typeof segment.text !== "string" || segment.text === "" ||
          segment.bound === true) {
        continue;
      }
      const id = text(segment.id);
      // The words as the CLI reads them, their writer said in them: the same words under another writer are another text.
      const words = transcript.segmentSaid(segment);
      if (id !== "" && byId.has(id)) {
        byId.get(id).text = words;
        continue;
      }
      const entry = { id: id, text: words };
      order.push(entry);
      if (id !== "") {
        byId.set(id, entry);
      }
    }
  }
  return order;
}

export function boundOf(messages) {
  const order = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const segments = message !== null && typeof message === "object" && Array.isArray(message.segments) ? message.segments : [];
    for (const segment of segments) {
      if (segment !== null && typeof segment === "object" && segment.bound === true && typeof segment.text === "string" &&
          segment.text !== "") {
        const words = transcript.segmentSaid(segment);
        if (order.indexOf(words) < 0) {
          order.push(words);
        }
      }
    }
  }
  return order;
}

/** Every segment the messages carry, bound or not, as it stands on them, once each by id (a later one of the same id
 *  wins), for a prompt that is written with its segments in place. */
export function everyOf(messages) {
  const order = [];
  const at = new Map();
  for (const message of Array.isArray(messages) ? messages : []) {
    const segments = message !== null && typeof message === "object" && Array.isArray(message.segments) ? message.segments : [];
    for (const segment of segments) {
      if (segment === null || typeof segment !== "object" || typeof segment.text !== "string" || segment.text === "") {
        continue;
      }
      const key = text(segment.id) !== "" ? segment.id : "words:" + segment.text;
      if (at.has(key)) {
        order[at.get(key)] = segment;
        continue;
      }
      at.set(key, order.length);
      order.push(segment);
    }
  }
  return order;
}

/** The live segments an input names: its `live` list, else its `segments`, once each by id, dropping empty texts. */
function liveFrom(input) {
  const source = Array.isArray(input.live) ? input.live : Array.isArray(input.segments) ? input.segments : [];
  return liveOf([{ segments: source }]);
}

export function needsRestart(state, mode, live) {
  if (facts.contextChannel(mode) === "") {
    return false;
  }
  for (const [id, held] of state.held) {
    if (!held.listed) {
      continue;
    }
    const found = live.find(function (one) {
      return one.id === id;
    });
    if (found === undefined || found.text !== held.text) {
      return true;
    }
  }
  return false;
}

export function plan(state, mode, input) {
  const channel = facts.contextChannel(mode);
  if (channel === "") {
    return null;
  }
  const live = liveFrom(input);
  // The invocation channel keeps nothing in the CLI's history; the others do.
  const retained = channel !== "invocation";
  const sends = [];
  for (const segment of live) {
    const held = segment.id !== "" ? state.held.get(segment.id) : undefined;
    if (held !== undefined && held.text === segment.text) {
      held.listed = true;
      continue;
    }
    sends.push(segment.text);
    if (retained && segment.id !== "") {
      state.held.set(segment.id, { text: segment.text, listed: true });
    }
  }
  for (const item of state.pending) {
    // An item the list holds too is sent once, as the list's.
    const listed = item.id !== "" && live.some(function (one) {
      return one.id === item.id;
    });
    if (listed) {
      continue;
    }
    sends.push(item.text);
    if (retained && item.id !== "") {
      state.held.set(item.id, { text: item.text, listed: false });
    }
  }
  state.pending = [];
  // A bound segment rides its own turn: sent once, held by no one, so it can never end the session nor be sent again.
  for (const words of Array.isArray(input.bound) ? input.bound : []) {
    sends.push(words);
  }
  const joined = sends.join(SEPARATOR);
  return channel === "message" ? { context: "", head: joined } : { context: joined, head: "" };
}

export function arm(proc, call, state, planned, mode) {
  const channel = facts.contextChannel(mode);
  if (channel === "") {
    return;
  }
  armed.set(keyOf(proc, call), {
    state: state,
    text: planned === null || planned === undefined ? "" : planned.context,
    channel: channel,
    afterTool: facts.modeFacts(mode).after_tool === true,
  });
}

export function forTurn(proc, call, spec, input) {
  const mode = typeof spec.mode === "string" && spec.mode !== "" ? spec.mode : proc.mode;
  if (facts.contextChannel(mode) === "") {
    return null;
  }
  const state = input.ctx !== undefined && input.ctx !== null ? input.ctx : newState();
  const planned = plan(state, mode, input);
  arm(proc, call, state, planned, mode);
  return planned.context === "" && planned.head === "" ? null : planned;
}

/** Takes the pending items of @p state: their texts, in order. A retaining channel holds the memories among them. */
function takePending(state, retain) {
  const items = state.pending;
  state.pending = [];
  if (retain) {
    for (const item of items) {
      if (item.id !== "") {
        state.held.set(item.id, { text: item.text, listed: false });
      }
    }
  }
  return items.map(function (item) {
    return item.text;
  });
}

export function hookText(proc, call) {
  const entry = armed.get(keyOf(proc, call));
  if (entry === undefined) {
    return "";
  }
  const pieces = entry.text === "" ? [] : [entry.text];
  // On a hook channel with no after-tool channel, what a served call brought rides the next ask.
  if (entry.channel !== "message" && !entry.afterTool) {
    for (const one of takePending(entry.state, entry.channel === "prompt")) {
      pieces.push(one);
    }
  }
  return pieces.join(SEPARATOR);
}

export function forget(proc, call) {
  armed.delete(keyOf(proc, call));
  running.delete(call);
}

/** The call of @p proc a served call of @p caller belongs to: the caller's own session, else the one call on the process. */
function callOf(proc, caller) {
  if (caller !== "" && proc.calls.has(caller)) {
    return caller;
  }
  // A conversation the process opened for a call (a loopback mode) is that call's.
  const opened = caller !== "" && proc.conversations !== undefined ? proc.conversations.get(caller) : undefined;
  if (opened !== undefined && proc.calls.has(opened)) {
    return opened;
  }
  if (proc.calls.size === 1) {
    return proc.calls.keys().next().value;
  }
  return "";
}

export function noteBrought(proc, caller, useId, brought) {
  if (brought === null || typeof brought !== "object") {
    return;
  }
  const items = [];
  if (typeof brought.text === "string" && brought.text !== "") {
    items.push({ id: "", text: brought.text });
  }
  for (const memory of Array.isArray(brought.memories) ? brought.memories : []) {
    if (memory !== null && typeof memory === "object" && typeof memory.text === "string" && memory.text !== "") {
      items.push({ id: text(memory.id), text: memory.text });
    }
  }
  if (items.length === 0) {
    return;
  }
  const call = callOf(proc, caller);
  const entry = call === "" ? undefined : armed.get(keyOf(proc, call));
  if (entry === undefined) {
    return;
  }
  if (entry.afterTool && useId !== "") {
    uses.set(proc.handle + "|" + useId, { state: entry.state, items: items });
    return;
  }
  for (const item of items) {
    const at = item.id === "" ? -1 : entry.state.pending.findIndex(function (one) {
      return one.id === item.id;
    });
    if (at >= 0) {
      entry.state.pending[at] = item;
    } else {
      entry.state.pending.push(item);
    }
  }
}

export function afterTool(proc, useId) {
  const key = proc.handle + "|" + useId;
  const brought = uses.get(key);
  if (brought === undefined) {
    return "";
  }
  uses.delete(key);
  for (const item of brought.items) {
    if (item.id !== "" && !brought.state.held.has(item.id)) {
      // What rode the after-tool channel is in the CLI's own history now.
      brought.state.held.set(item.id, { text: item.text, listed: false });
    }
  }
  return brought.items
    .map(function (item) {
      return item.text;
    })
    .join(SEPARATOR);
}

export function watch(call, info) {
  if (typeof info.agent === "string" && info.agent !== "") {
    running.set(call, info);
  }
}

/** Whether the answer @p entry belongs to the session `call` of `agent`. The conversation's own call posts its questions
 *  under no name; a session's own call and the callers bound to its agent under theirs (router.answerBelongs). */
function belongs(entry, call, agent, coordinator) {
  if (entry.agent !== agent) {
    return false;
  }
  if (entry.asker === "" || entry.asker === "main" || router.answerBelongs(entry.asker, call, coordinator === true)) {
    return true;
  }
  // A coordinator's calls change with each turn: a question posted under an earlier call of the coordinator (a name no one is bound to
  // any more) is still the coordinator's.
  return coordinator === true && router.agentOf(entry.asker) === "";
}

export function takeAnswers(call, agent, coordinator) {
  if (typeof agent !== "string" || agent === "") {
    return [];
  }
  const taken = [];
  answers = answers.filter(function (entry) {
    if (belongs(entry, call, agent, coordinator)) {
      taken.push(entry);
      return false;
    }
    return true;
  });
  return taken;
}

/** A coordinator's agent is replaced by a live one with each turn: the answers held for the earlier agent become the new one's. */
export function handAnswers(from, to) {
  if (typeof from !== "string" || typeof to !== "string" || from === "" || to === "" || from === to) {
    return;
  }
  for (const entry of answers) {
    if (entry.agent === from) {
      entry.agent = to;
    }
  }
}

export function restoreAnswers(list) {
  answers = list.concat(answers);
}

export function servedAnswers(proc, agent, caller) {
  if (caller === "" || caller === "main" || proc.calls.has(caller)) {
    return "";
  }
  const taken = [];
  answers = answers.filter(function (entry) {
    if (entry.agent === agent && entry.asker === caller) {
      taken.push(entry.text);
      return false;
    }
    return true;
  });
  return taken.join(SEPARATOR);
}

/** Whether the vendor takes a message while a turn runs. */
function midTurnMessages() {
  const mcp = facts.readFacts().mcp;
  return mcp !== null && typeof mcp === "object" && mcp.mid_turn_messages === true;
}

/** Writes @p entry to the running turn @p call at once, as the vendor's send; the turn then owes one more result. False
 *  when the process is gone or the vendor refuses the line (the answer is then held for the next turn). */
function deliverNow(call, info, entry) {
  const proc = info.proc;
  // A process the host called not live (table.js) is gone as surely as one whose exit was told.
  if (proc.dead || proc.lost || proc.ending) {
    return false;
  }
  try {
    const plan = facts.vendor().cliSend({ mode: proc.mode, state: proc.state, call: call, text: entry.text });
    if (plan === null || typeof plan !== "object") {
      return false;
    }
    if (plan.state !== undefined) {
      proc.state = plan.state;
    }
    table.writeLines(proc, plan.stdin_lines);
    info.slot.owed = (typeof info.slot.owed === "number" ? info.slot.owed : 0) + 1;
    return true;
  } catch (failure) {
    console.warn("cli_host: an answer could not be written to the running turn, so it is held for the next: " + describe(failure));
    return false;
  }
}

reactor.on("serve.answer", function (event) {
  const entry = { agent: text(event.agent), asker: text(event.asker), text: text(event.text) };
  if (entry.text === "") {
    return;
  }
  if (midTurnMessages()) {
    for (const [call, info] of running) {
      if (belongs(entry, call, info.agent, info.coordinator) && deliverNow(call, info, entry)) {
        return;
      }
    }
  }
  answers.push(entry);
});
