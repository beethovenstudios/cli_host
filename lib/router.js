// router.js: which agent a hook of the shared process belongs to. The process carries several agents at once, so each
// hook goes to the agent of the agent it names. An agent here is the text the host gave the library for a caller
// (the `agent` of an ask); the router never holds more than that text.
//
// Contract (frozen; the names are what the hosted_router fixture's scripts call):
//
//   bind(name, agent)            routes the hooks whose caller is `name` (a session's call id, or a carried subagent's
//                                caller id) to `agent`.
//   unbind(name)                 ends the routing of `name`.
//   finish(name)                 the carried subagent `name` is done: its request ended and its caller was unbound.
//   isFinished(name)             whether `name` is a carried subagent of the library's whose request ended.
//   route(hook)                  the agent of `hook` ({caller, ...}): the text of the agent, "" when the hook has none (a
//                                caller no one binds once the call-again bound is spent, or no tools at all), or
//                                {again: true} for a caller no one binds yet: it is asked to make the same call again.
//                                A hook that names no caller (or "main") has no agent here. A caller is never guessed.
//   answerBelongs(caller, call, coordinator)
//                                whether an answer to a question posted for `caller` is for the session `call`.
//   stopCaller(caller)           the calls of `caller` are refused with the stop tell from now on.
//   isStopped(caller)            whether the calls of `caller` are refused with the stop tell.
//   setRole(name, role)          keeps the role the session of `name` was opened for in the record of `name`.
//   leadsRole(role)              whether sessions opened for `role` lead other agents (a coordinator's, an orchestrator's).
//   agentOf(name)                the agent bound to `name`, or "".
//   recordOf(name)               the record of the caller `name`: {agent, role, leads}, or null when no record is kept for it. The
//                                agent is "" for a caller bound to none, the role is the one its session was opened for ("" for
//                                none), and `leads` is true when that role leads other agents.
//   boundAgents()                every agent bound under some name, once each.
//   setCallAgainBound(ms)        a caller no one binds is answered {again: true} by route until `ms` have passed since it was
//                                first met; a bound of 0 refuses it at once.
//
// Calls the library makes into the router go through these exports only.

import * as reactor from "./reactor.js";

/** The agent bound to each caller name. */
const agents = new Map();
/** The one record of each caller, by name: {agent, role}. Written by bind and setRole, removed by unbind. */
const records = new Map();
/** The roles whose sessions lead other agents (a session opened for the role names it): a coordinator's and an
 *  orchestrator's. */
const LEADING_ROLES = new Set(["coordinator", "orchestrator"]);
/** When each unbound caller was first met, in milliseconds. */
const unboundSince = new Map();
/** The carried subagents whose request ended, oldest first: the host may still collect one (its wait) after its agent has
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

/** Whether an answer to a question posted for @p caller belongs to @p agent. */
function owns(caller, agent) {
  // A question of the host conversation is every coordinator's to take.
  if (caller === "" || caller === "main") {
    return true;
  }
  // A caller bound to no one keeps its answer in the box until it is.
  return agents.has(caller) && agents.get(caller) === agent;
}

export function bind(name, agent) {
  unboundSince.delete(name);
  finished = finished.filter(function (one) {
    return one !== name;
  });
  agents.set(name, agent);
  const record = records.get(name);
  if (record === undefined) {
    records.set(name, { agent: agent, role: "" });
  } else {
    record.agent = agent;
  }
}

/** Keeps the role the session of the caller @p name was opened for in the caller's record (made when none exists yet). */
export function setRole(name, role) {
  const record = records.get(name);
  if (record === undefined) {
    records.set(name, { agent: "", role: role });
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
  agents.delete(name);
  records.delete(name);
  unboundSince.delete(name);
  stoppedCallers.delete(name);
}

export function route(hook) {
  const caller = callerOf(hook);
  if (caller !== "" && agents.has(caller)) {
    return agents.get(caller);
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

export function answerBelongs(caller, call, coordinator) {
  if (caller === call) {
    return true;
  }
  if (coordinator !== true) {
    return false;
  }
  if (!agents.has(call)) {
    // A coordinator with no agent bound owns no one else's answer; the host conversation's own are every coordinator's.
    return caller === "" || caller === "main";
  }
  return owns(caller, agents.get(call));
}

export function agentOf(name) {
  return agents.has(name) ? agents.get(name) : "";
}

export function boundAgents() {
  return Array.from(new Set(agents.values()));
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
  return { agent: record.agent, role: record.role, leads: leadsRole(record.role) };
}
