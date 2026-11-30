// router.js: which owner a hook of the shared process belongs to. The process carries several agents at once, so each
// hook goes to the owner of the agent it names. An owner here is the text the host gave the library for a caller
// (the `owner` of an ask); the router never holds more than that text.
//
// Contract (frozen; the names are what the hosted_router fixture's scripts call):
//
//   bind(name, owner)            routes the hooks whose caller is `name` (a session's call id, or a carried subagent's
//                                caller id) to `owner`.
//   unbind(name)                 ends the routing of `name`. An owner left bound under no name takes the record of the
//                                starts it admitted with it.
//   expect(ticket, rewrite, owner)
//                                a start whose input holds `ticket` is admitted once, runs on `rewrite`, and belongs to
//                                `owner`.
//   forget(ticket)               drops the expectation of `ticket`; a start carrying it later is refused.
//   stop(ticket, owner, bound_ms)
//                                the request of `ticket` was stopped: an admitted start whose caller is not yet bound
//                                stays unbound, owned by `owner`, for at most `bound_ms`.
//   finish(name)                 the carried subagent `name` is done: its request ended and its caller was unbound.
//   isFinished(name)             whether `name` is a carried subagent the library started by ticket whose request ended.
//   route(hook)                  the owner of `hook` ({caller, ...}): the text of the owner, "" when the hook has none (a
//                                caller no one binds once the call-again bound is spent, or no tools at all), or
//                                {again: true} for a caller no one binds yet: it is asked to make the same call again.
//                                A hook that names no caller (or "main") has no owner here. A caller is never guessed.
//   admitsSpawn(hook, key)       whether a start of a subagent is admitted by a ticket an expectation holds (the ticket is
//                                looked for anywhere in the hook). An admitted start is recorded against the owner of the
//                                expectation and, with `key` (the relay key it came on), told to that owner when it ends.
//                                A start that carries no ticket is not admitted here: the library asks the host, which
//                                refuses it.
//   spawnRewrite(hook)           the input an admitted start runs on, or null.
//   answerBelongs(caller, call, coordinator)
//                                whether an answer to a question posted for `caller` is for the session `call`.
//   callEnded(call)              the served call `call` is over: the host is told (serve.done) under the owner that
//                                admitted it, and nobody else; a call nobody admitted tells no one.
//   stopCaller(caller)           the calls of `caller` are refused with the stop tell from now on.
//   isStopped(caller)            whether the calls of `caller` are refused with the stop tell.
//   setRole(name, role)          keeps the role the session of `name` was opened for in the record of `name`.
//   leadsRole(role)              whether sessions opened for `role` lead other agents (a coordinator's, an orchestrator's).
//   ownerOf(name)                the owner bound to `name`, or "".
//   recordOf(name)               the record of the caller `name`: {owner, role, leads}, or null when no record is kept for it. The
//                                owner is "" for a caller bound to none, the role is the one its session was opened for ("" for
//                                none), and `leads` is true when that role leads other agents.
//   boundOwners()                every owner bound under some name, once each.
//   setCallAgainBound(ms)        a caller no one binds is answered {again: true} by route until `ms` have passed since it was
//                                first met; a bound of 0 refuses it at once.
//
// Calls the library makes into the router go through these exports only.

import * as reactor from "./reactor.js";

/** The owner bound to each caller name. */
const owners = new Map();
/** The one record of each caller, by name: {owner, role}. Written by bind and setRole, removed by unbind. */
const records = new Map();
/** The roles whose sessions lead other agents (a session opened for the role names it): a coordinator's and an
 *  orchestrator's. */
const LEADING_ROLES = new Set(["coordinator", "orchestrator"]);
/** The starts expected by ticket: ticket to {rewrite, owner}. */
const expected = new Map();
/** The admitted starts whose caller is not bound yet: {ticket, owner, ends}. */
let unbound = [];
/** The rewrite each admitted start runs on, by its call id. */
const rewrites = new Map();
/** The owner and relay key that admitted each start, by its call id. */
const admittedBy = new Map();
/** When each unbound caller was first met, in milliseconds. */
const unboundSince = new Map();
/** The carried subagents whose request ended, oldest first: the host may still collect one (its wait) after its owner has
 *  gone. Only the newest are kept; a subagent is collected within its host's turn. */
let finished = [];
const FINISHED_KEPT = 64;
/** How long a caller no one binds is asked to call again, in milliseconds. */
let callAgainMs = 30000;

/** The host clock in milliseconds; the VM's own clock when the host refuses one. */
function nowMs() {
  try {
    return reactor.now();
  } catch (failure) {
    return Date.now();
  }
}

function callerOf(hook) {
  return hook !== null && typeof hook === "object" && typeof hook.caller === "string" ? hook.caller : "";
}

function callIdOf(hook) {
  return hook !== null && typeof hook === "object" && typeof hook.call_id === "string" ? hook.call_id : "";
}

/** Whether @p owner is bound under some name. */
function boundUnderName(owner) {
  for (const one of owners.values()) {
    if (one === owner) {
      return true;
    }
  }
  return false;
}

/** Forgets what an owner that left holds: the starts it admitted. */
function forgetOwner(owner) {
  for (const [call, by] of Array.from(admittedBy.entries())) {
    if (by.owner === owner) {
      admittedBy.delete(call);
      rewrites.delete(call);
    }
  }
}

/** Whether an answer to a question posted for @p caller belongs to @p owner. */
function owns(caller, owner) {
  // A question of the host conversation is every coordinator's to take.
  if (caller === "" || caller === "main") {
    return true;
  }
  // A caller bound to no one keeps its answer in the box until it is.
  return owners.has(caller) && owners.get(caller) === owner;
}

/** Drops the unbound starts whose bound has passed. */
function expire() {
  if (unbound.length === 0) {
    return;
  }
  const now = nowMs();
  unbound = unbound.filter(function (one) {
    return one.ends === undefined || now < one.ends;
  });
}

export function bind(name, owner) {
  // A caller bound to the owner an admitted start's expectation named is that start's: it is no longer unbound.
  const settled = unbound.findIndex(function (one) {
    return one.owner === owner;
  });
  if (settled >= 0) {
    unbound.splice(settled, 1);
  }
  unboundSince.delete(name);
  finished = finished.filter(function (one) {
    return one !== name;
  });
  owners.set(name, owner);
  const record = records.get(name);
  if (record === undefined) {
    records.set(name, { owner: owner, role: "" });
  } else {
    record.owner = owner;
  }
}

/** Keeps the role the session of the caller @p name was opened for in the caller's record (made when none exists yet). */
export function setRole(name, role) {
  const record = records.get(name);
  if (record === undefined) {
    records.set(name, { owner: "", role: role });
  } else {
    record.role = role;
  }
}

export function finish(name) {
  if (typeof name !== "string" || name === "" || finished.indexOf(name) >= 0) {
    return;
  }
  finished.push(name);
  if (finished.length > FINISHED_KEPT) {
    finished = finished.slice(finished.length - FINISHED_KEPT);
  }
}

export function isFinished(name) {
  return typeof name === "string" && name !== "" && finished.indexOf(name) >= 0;
}

export function unbind(name) {
  const owner = owners.get(name);
  owners.delete(name);
  records.delete(name);
  unboundSince.delete(name);
  stoppedCallers.delete(name);
  // An owner left bound under no name takes the starts it admitted with it.
  if (owner !== undefined && !boundUnderName(owner)) {
    forgetOwner(owner);
  }
}

export function expect(ticket, rewrite, owner) {
  expected.set(ticket, { rewrite: rewrite, owner: owner });
}

export function forget(ticket) {
  expected.delete(ticket);
  // The request ended: a start it was admitted for no longer waits to be bound.
  unbound = unbound.filter(function (one) {
    return one.ticket !== ticket;
  });
}

export function stop(ticket, owner, boundMs) {
  expected.delete(ticket);
  // An admitted start whose caller is not bound yet stays unbound, handed to the stopped owner, and ends after the bound.
  for (const one of unbound) {
    if (one.ticket === ticket) {
      one.ticket = "";
      one.owner = owner;
      one.ends = nowMs() + (typeof boundMs === "number" ? boundMs : 0);
    }
  }
  expire();
}

export function route(hook) {
  expire();
  const caller = callerOf(hook);
  if (caller !== "" && owners.has(caller)) {
    return owners.get(caller);
  }
  // The host conversation's own hook (the host names it "main") is no one's.
  if (caller === "" || caller === "main") {
    return "";
  }
  // Any other caller is no one's yet: it may be a carried subagent before the line that names it is read.
  // It is asked to call again and decided again, never guessed from the coordinator last seated; but only for the bound, after
  // which it is told its calls cannot be served. A bound of zero is at once.
  if (callAgainMs <= 0) {
    return "";
  }
  const now = nowMs();
  if (!unboundSince.has(caller)) {
    unboundSince.set(caller, now);
  }
  if (now - unboundSince.get(caller) >= callAgainMs) {
    return "";
  }
  return { again: true };
}

/** Whether @p input holds @p ticket as a whole ticket: a longer run of hexadecimal digits that merely begins or ends with
 *  the ticket is some other text. */
function holdsWhole(input, ticket) {
  const hex = /[0-9a-fA-F]/;
  for (let at = input.indexOf(ticket); at >= 0; at = input.indexOf(ticket, at + 1)) {
    const before = at === 0 ? "" : input.charAt(at - 1);
    const after = input.charAt(at + ticket.length);
    if (!hex.test(before) && !hex.test(after)) {
      return true;
    }
  }
  return false;
}

/** The callers that are refused with the stop tell. */
const stoppedCallers = new Set();

export function stopCaller(caller) {
  if (typeof caller === "string" && caller !== "") {
    stoppedCallers.add(caller);
  }
}

/** Whether the calls of @p caller are refused with the stop tell. */
export function isStopped(caller) {
  return stoppedCallers.has(caller);
}

export function admitsSpawn(hook, key) {
  const input = JSON.stringify(hook !== null && typeof hook === "object" && hook.args !== undefined ? hook.args : {}) +
    (hook !== null && typeof hook === "object" && typeof hook.spawn_prompt === "string" ? hook.spawn_prompt : "");
  for (const [ticket, one] of Array.from(expected.entries())) {
    if (ticket !== "" && holdsWhole(input, ticket)) {
      const call = callIdOf(hook);
      rewrites.set(call, one.rewrite);
      admittedBy.set(call, { owner: one.owner, key: typeof key === "string" ? key : "" });
      // The subagent it starts is unbound until the line naming it is read and its caller bound.
      unbound.push({ ticket: ticket, owner: one.owner });
      expected.delete(ticket);
      return true;
    }
  }
  return false;
}

export function spawnRewrite(hook) {
  const found = rewrites.get(callIdOf(hook));
  return found === undefined ? null : found;
}

export function answerBelongs(caller, call, coordinator) {
  if (caller === call) {
    return true;
  }
  if (coordinator !== true) {
    return false;
  }
  if (!owners.has(call)) {
    // A coordinator with no owner bound owns no one else's answer; the host conversation's own are every coordinator's.
    return caller === "" || caller === "main";
  }
  return owns(caller, owners.get(call));
}

export function callEnded(call) {
  rewrites.delete(call);
  const by = admittedBy.get(call);
  admittedBy.delete(call);
  if (by === undefined) {
    return;
  }
  try {
    reactor.op("serve.done", { owner: by.owner, key: by.key, call: call });
  } catch (failure) {
    console.debug("cli_host: the end of the served call " + call + " was not told to the host");
  }
}

export function ownerOf(name) {
  return owners.has(name) ? owners.get(name) : "";
}

export function boundOwners() {
  return Array.from(new Set(owners.values()));
}

export function setCallAgainBound(ms) {
  callAgainMs = typeof ms === "number" && ms >= 0 ? ms : 30000;
}

/** Whether sessions opened for @p role lead other agents. */
export function leadsRole(role) {
  return LEADING_ROLES.has(role);
}

export function recordOf(name) {
  const record = records.get(name);
  if (record === undefined) {
    return null;
  }
  return { owner: record.owner, role: record.role, leads: leadsRole(record.role) };
}
