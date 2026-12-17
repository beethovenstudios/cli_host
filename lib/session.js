// session.js: one turn on a seat. It opens the call on the process through the vendor's cliOpen, writes the lines the
// vendor asks for, files the lines the process prints to the call that owns them (the table does the filing), and ends
// when the turn ends, the process goes, the call is stopped or its clock runs out.
//
// Contract (frozen):
//
//   turn(held, spec, input)   runs one turn on seat `held`. `spec` is the session's fields, `input` is
//                             {call, request, timeout_ms, agent, segments, route_key, job_id}: the call's id, the request
//                             the vendor opens the call with (given `dir` and `relay` here, see below), how long the turn
//                             may take, the agent the call's hooks are
//                             served under (the ask's agent text, or undefined), the turn's context segments, the key of
//                             the route the turn runs on and the subject the turn works for. The turn binds its call to
//                             its agent, with the role `spec.role` names, with relay.bindCaller and releases it with
//                             relay.endCaller, asks context.forTurn
//                             for the context the turn brings (the vendor's open is given it as `context` and `head` of
//                             its request) and gives a permission request of the process to relay.holdPermission.
//                             Answers a promise of
//                             {end, error, events, stderr_tail, opened_fresh, proc}:
//                               end          "turn_end" (the vendor read a turn_end), "server_gone" (the process
//                                            exited under the call), "stopped" (the call was stopped), "timeout"
//                                            (the call's clock ran out) or "failed" (the vendor refused);
//                               error        the words of the failure, empty on "turn_end";
//                               events       the events of this call in the order they were read, each as the
//                                            vendor's cliLine gave it;
//                               stderr_tail  the last lines the process wrote to its stderr, for a failure;
//                               opened_fresh true when the turn had to open its conversation anew;
//                               not_live     true on a "server_gone" whose process the host had called not live
//                                            before anything of the turn reached it: a write of the turn was
//                                            refused not_live, or the seat sat on a process already lost
//                                            (table.js), and the process had printed a line before, so it was
//                                            live once (table.seatsAgain; a start that failed is not seated again).
//                                            Nothing was heard, and the caller seats the turn again.
//                             A line of a call the process does not hold is dropped with a debug line, never filed
//                             to another call.
//                             The input may also carry `ctx` (the context state of the session, kept across its turns; a
//                             seat keeps one of its own when absent), `planned`, `plan` (the turn's context, already made by
//                             the conversation that opened the session) and `taken` (the answers that conversation already
//                             took). Otherwise the turn takes the answers the user gave to its questions and leads its line
//                             with them and with the head of its context.
//   finished(slot)            whether the turn on that slot is over. An answer written while the turn runs (context.js) owes
//                             one more result: the first turn_end then does not end the turn.
//   stop(call)                writes the vendor's interrupt for that one call (its cliStop) and nothing for any other
//                             call on the process; the turn then ends "stopped" at once.
//
// The interrupt. A stop, and a call whose clock ran out, write the interrupt of that call alone. The interrupt's
// grace timer is set before the interrupt is written, and the call stays on the process's book until the process ends
// its turn (a turn_end for it) or the grace runs out. When the grace runs out with the turn still running:
//   - a process that carries sessions (the vendor's process block) with other sessions on it is left up, with one
//     warning, so the others run on;
//   - any other process is ended, and the calls still on it fail as server gone.
// A vendor that answers the stop with a kill is obeyed only when the process carries no other session; beside others the
// stopped call alone ends and one warning says the kill was not carried out.
//
// The open's request. Each session of a process that carries sessions (the vendor's process block) is opened in a folder
// of its own, made before the vendor's cliOpen and named to it as request.dir (a CLI opens its session there); the
// served calls of that session are served in that folder (relay.js), as the old engine bound it. A session on any other
// process is opened in the process's folder, whose path is request.dir. An open on a served process is also given the
// process's relay as request.relay ({hook, hook_timeout_s, cwd, mcp?}), the words its start was given, with the MCP words
// naming the tools of the session's own agent (relay.forSession).
//
// An open's plan may carry files: they are written into a folder of the session's own (never the process's, which every
// session shares; on a process that carries sessions, the folder its request named), before the open's lines reach the
// process, and the folder is removed when the turn is over.
//
// JSON-RPC. On a mode whose lines are JSON-RPC (rpc.js), the rpc a vendor's plan returns is framed with the library's
// own ids and written, an rpc on a lines mode fails the call with words naming the lines mode, and what the process
// prints is read as messages here: a response is told to the vendor with its tag, a request of the process is
// answered with the vendor's reply, a message that names a call the process does not hold is dropped with one warning
// for that call, and what is no message is dropped with one warning for each reason. The requests of a call that ends
// are forgotten, so a late response of it is dropped. A request the vendor writes in answer to a response is the call's
// whose request was answered, so on a process that carries several calls one call's end never forgets another's.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as table from "./table.js";
import * as ladder from "./outcome.js";
import * as rpc from "./rpc.js";
import * as relay from "./relay.js";
import * as context from "./context.js";
import * as carry from "./carry.js";

/** Whether the mode's facts name the head of a turn's context as a resource block of the prompt (head_block), so the head is handed to the
 *  vendor apart from the words and written by the ACP writer, not joined into the text. */
export function headIsResource(mode) {
  return facts.modeFacts(mode).head_block === "resource";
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

/** Ends the process; its exit comes as process.exit. */
function killProc(proc) {
  if (proc.ending || proc.dead || proc.lost) {
    return;
  }
  proc.ending = true;
  try {
    reactor.op("process.kill", { process: proc.handle });
  } catch (failure) {
    console.debug("cli_host: a process could not be ended: " + describe(failure));
  }
}

/** Writes the files of an open's plan into a folder of the session's own and answers its handle ("" when the plan has no
 *  file and no folder was given). @p given is the folder the session was opened in ("" for none yet): the files go there,
 *  else into a folder made for them. The folder is the session's, never the process's, which every session shares; the
 *  caller removes it. */
function writeSessionFiles(plan, given) {
  if (!Array.isArray(plan.files) || plan.files.length === 0) {
    return given;
  }
  const folder = given !== "" ? given : reactor.op("folder.make", {}).folder;
  try {
    for (const file of plan.files) {
      const write = { folder: folder, path: file.path };
      if (file.link !== undefined) {
        write.link = file.link;
      } else if (file.from !== undefined) {
        write.from = file.from;
      } else {
        write.text = file.text === undefined ? "" : file.text;
      }
      reactor.op("folder.write", write);
    }
  } catch (failure) {
    // A folder made here goes with the failure; the one the session was opened in is the caller's to remove.
    if (given === "") {
      removeSessionFolder(folder);
    }
    throw failure;
  }
  return folder;
}

export function removeSessionFolder(folder) {
  try {
    reactor.op("folder.remove", { folder: folder });
  } catch (failure) {
    console.debug("cli_host: a session folder could not be removed: " + describe(failure));
  }
}

/** Writes the plan's rpc and stdin lines to the process, rpc first. */
function writePlan(proc, plan, owner) {
  rpc.emit(proc, plan.rpc, owner, table.writeLines);
  table.writeLines(proc, plan.stdin_lines);
}

/**
 * Waits for the process to end the turn of a call already given up on, then closes the call's slot. When the grace
 * runs out first, the process is judged: left up beside other sessions of a process that carries sessions, ended
 * otherwise.
 */
async function linger(proc, slot, call, clock) {
  try {
    let timedOut = false;
    while (!slot.ended && !slot.gone && !timedOut) {
      timedOut = await Promise.race([
        slot.signal.promise.then(function () {
          return false;
        }),
        clock.done.then(function (event) {
          return event !== null;
        }),
      ]);
    }
    clock.cancel();
    table.closeCall(proc, call);
    if (!timedOut || slot.ended || slot.gone || proc.dead) {
      return;
    }
    if (proc.carries && proc.riders > 0) {
      console.warn("cli_host: the turn of call " + call + " did not end within the interrupt's grace; the process stays up for the sessions beside it");
    } else {
      console.warn("cli_host: the turn of call " + call + " did not end within the interrupt's grace; the process is ended");
      killProc(proc);
    }
  } catch (failure) {
    console.warn("cli_host: the end of an interrupted call could not be waited for: " + describe(failure));
  }
}

/** Writes the interrupt of one call and keeps its slot on the book until the process ends the turn or the grace runs out. */
function interrupt(proc, slot, call) {
  if (proc.dead || proc.lost) {
    // The process is gone: no interrupt can be written, and the call ends as server gone.
    return;
  }
  let clock = null;
  try {
    clock = reactor.timer(facts.setting("interrupt_grace_ms"));
  } catch (failure) {
    console.warn("cli_host: the interrupt's grace could not be timed: " + describe(failure));
  }
  let killed = false;
  try {
    const plan = facts.vendor().cliStop({ mode: proc.mode, state: proc.state, call: call });
    console.debug("cli_host: the vendor's stop plan for call " + call + ": " + (plan === null || typeof plan !== "object" ? "none" : Object.keys(plan).join(",")));
    if (plan !== null && typeof plan === "object") {
      if (plan.state !== undefined) {
        proc.state = plan.state;
      }
      if (plan.kill === true && proc.riders <= 1) {
        // A stop that says kill ends the CLI at once: no interrupt is written for a process that is about to go.
        killProc(proc);
        killed = true;
      } else {
        writePlan(proc, plan, "");
      }
      if (plan.kill === true) {
        if (killed) {
          // The process is gone.
        } else {
          console.warn("cli_host: the vendor answered the stop of call " + call + " with a kill; the process carries other sessions, so the kill was not carried out");
        }
      }
    }
  } catch (failure) {
    console.warn("cli_host: the interrupt of a call was not written: " + describe(failure));
  }
  if (clock === null) {
    return;
  }
  if (killed || slot.ended || proc.dead) {
    clock.cancel();
    return;
  }
  slot.lingering = true;
  linger(proc, slot, call, clock);
}

/**
 * The CLI said a limit blocks the call's turn and will not answer it: the vendor's stop is written (the
 * CLI is told to give the turn up; the process is never killed, it carries other sessions), and the turn ends here at
 * once as a limit of the type @p which with the CLI's words @p words, as if the stream had ended it. The call is not marked
 * stopped: a stopped call's answer drops its limit.
 */
export function endOnLimit(proc, slot, call, which, words) {
  try {
    const plan = facts.vendor().cliStop({ mode: proc.mode, state: proc.state, call: call });
    if (plan !== null && typeof plan === "object") {
      if (plan.state !== undefined) {
        proc.state = plan.state;
      }
      writePlan(proc, plan, "");
    }
  } catch (failure) {
    console.warn("cli_host: the CLI could not be told to give up the turn of call " + call + ": " + describe(failure));
  }
  table.placeEvent(slot, { name: "limit", which: which });
  table.placeEvent(slot, { name: "error", text: words });
  table.placeEvent(slot, { name: "turn_end" });
}

/** Files one event of a JSON-RPC process to the call it names, or to the one call on the process when it names none. */
function fileEvent(proc, event) {
  if (event === null || typeof event !== "object") {
    return;
  }
  const named = typeof event.call === "string" ? event.call : "";
  let slot;
  if (named === "") {
    if (proc.calls.size === 1) {
      slot = proc.calls.values().next().value;
    }
  } else {
    slot = proc.calls.get(named);
  }
  if (slot === undefined) {
    if (table.firstStray(proc, named)) {
      console.warn("cli_host: an event (" + event.name + ") for the call '" + named + "', which is not on the process, was dropped");
    }
    return;
  }
  table.placeEvent(slot, event);
}

/** Says once per reason that part of what the process printed was dropped. */
function warnDropped(proc, reason) {
  if (proc.warnedReasons === undefined) {
    proc.warnedReasons = new Set();
  }
  if (proc.warnedReasons.has(reason)) {
    return;
  }
  proc.warnedReasons.add(reason);
  console.warn("cli_host: " + reason + " was dropped");
}

/** Reads one stdout line of a JSON-RPC process. */
function readRpcLine(proc, line) {
  const read = proc.rpc.readLine(line);
  for (const reason of read.dropped) {
    warnDropped(proc, reason);
  }
  for (const inbound of read.messages) {
    let answer = null;
    try {
      // `learned` is what the hooks of the process learned (relay.js), which a message such as a prompt's answer may need.
      answer = facts.vendor().cliLine({ mode: proc.mode, state: proc.state, learned: proc.learned, message: inbound.message });
    } catch (failure) {
      console.warn("cli_host: the vendor could not read a message: " + describe(failure));
      continue;
    }
    if (answer === null || typeof answer !== "object") {
      continue;
    }
    if (answer.state !== undefined) {
      proc.state = answer.state;
    }
    let held = false;
    for (const one of Array.isArray(answer.events) ? answer.events : []) {
      // An event of the host session belongs to the host's book; every other is filed to the call it names.
      if (!carry.hostEvent(proc, one, function (filed) {
        fileEvent(proc, filed);
      })) {
        fileEvent(proc, one);
      }
      // A permission request the relay holds for the user's decision is answered later, not with the vendor's reply.
      if (one !== null && typeof one === "object" && one.name === "permission" && relay.holdPermission(proc, inbound, one)) {
        held = true;
      }
    }
    try {
      if (inbound.isRequest && !held) {
        table.writeLines(proc, [proc.rpc.frameReply(inbound.id, answer.reply)]);
      }
      // What the vendor writes in answer to a response (the prompt that follows a session's answer, a model switch and
      // the prompt after it) belongs to the call the answered request was framed for, so another call's turn end, which
      // forgets the requests of no call, never forgets it. What it writes for a notification or a request of the
      // process belongs to no call.
      writePlan(proc, answer, typeof inbound.owner === "string" ? inbound.owner : "");
    } catch (failure) {
      console.warn("cli_host: what the vendor answered a message was not written: " + describe(failure));
    }
  }
}

// A JSON-RPC process's stdout is read from its start, a process warmed with no turn included: its initialize answer is the first line it
// writes, before any turn has seated on it.
reactor.on("process.line", function (event) {
  const proc = table.procOfHandle(event.process);
  if (proc === null || proc.dead || event.stream === "err" || rpc.forProcess(proc) === null) {
    return;
  }
  readRpcLine(proc, event.line);
});

/**
 * Whether the turn on @p slot is over. A result owed for an answer written during the turn (slot.owed) means the first
 * turn_end does not end it: the turn ends when more turn_end events were read than results are owed.
 */
export function finished(slot) {
  if (slot.failed !== "" || slot.stopped || slot.gone || slot.timedOut) {
    return true;
  }
  if (!slot.ended) {
    return false;
  }
  const owed = typeof slot.owed === "number" ? slot.owed : 0;
  if (owed === 0) {
    return true;
  }
  let ends = 0;
  for (const event of slot.events) {
    ends += event !== null && typeof event === "object" && event.name === "turn_end" ? 1 : 0;
  }
  if (ends > owed) {
    return true;
  }
  slot.ended = false;
  return false;
}

export async function turn(held, spec, input) {
  if (held.carried === true) {
    // A call carried as a subagent of the host session runs on the host's lines, not on a session of its own.
    return carry.carriedTurn(held, spec, input);
  }
  const proc = held.proc;
  const call = input.call;
  const slot = table.openCall(proc, call);
  slot.askId = typeof spec.turn === "string" ? spec.turn : "";
  slot.heartbeatNoteMs = spec.heartbeatNoteMs;
  slot.onEvent = typeof input.onEvent === "function" ? input.onEvent : null;
  let clock = null;
  let sessionFolder = "";
  let bound = false;
  // The answers the user gave to questions posted for this session open its line; a conversation that opened this
  // session took its own already.
  const taken = Array.isArray(input.taken) ? [] : context.takeAnswers(call, input.agent, false);
  let written = false;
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
        // The call is bound with the role of the agent its session is opened for, which the library derives its hooks' standing from.
        relay.bindCaller(proc, call, input.agent, typeof spec.role === "string" ? spec.role : "");
        bound = true;
        context.watch(call, { proc: proc, slot: slot, agent: input.agent, coordinator: false });
        // A session that is a conversation's brings its own state (input.ctx); a plain call holds no conversation, so its state is its own, never another call's.
        const state = input.ctx !== undefined && input.ctx !== null ? input.ctx : context.newState();
        let carried = null;
        if (input.planned === true) {
          carried = input.plan === undefined ? null : input.plan;
          context.arm(proc, call, state, carried, spec.mode);
        } else {
          // The call's bound segments ride its own turn: liveOf leaves them out of the live list, so they enter the plan only as input.bound.
          carried = context.forTurn(proc, call, spec, Object.assign({}, input, { ctx: state, bound: context.boundOf([{ segments: input.segments }]) }));
        }
        let request = carried === null ? input.request : Object.assign({}, input.request, { context: carried.context, head: carried.head });
        // What leads the line: the user's answers, then (when the conversation has not already put it in) the head.
        const leading = taken.map(function (one) {
          return one.text;
        });
        // A mode that names a resource head keeps the head out of the words: the vendor is given it beside them (request.head).
        if (input.planned !== true && carried !== null && carried.head !== "" && !headIsResource(spec.mode)) {
          leading.push(carried.head);
        }
        if (leading.length > 0) {
          const opening = typeof request.opening === "string" ? request.opening : "";
          // The transcript is the opening: a CLI that reads either is given the same words, answers and context first.
          const led = leading.concat([opening]).filter(function (piece) {
            return piece !== "";
          }).join("\n\n");
          request = Object.assign({}, request, { opening: led, transcript: led });
        }
        // The folder the session is opened in, and the process's relay, as the old engine gave every served session.
        let dir = typeof proc.dir === "string" ? proc.dir : "";
        if (proc.carries) {
          // A served process's session works in the stage root below its own folder, named like the project (the last
          // part of the key's stage path, as each vendor's working folder names it). The host stages a file there only
          // when one is read, so the folder is made with the session folder: a CLI that resolves its working folder as
          // its first turn begins fails on a folder nobody made.
          const stage = proc.relay !== undefined && proc.relay !== null && typeof proc.relay.stage_path === "string"
            ? proc.relay.stage_path.split(/[\\/]/).filter(function (part) {
              return part !== "";
            }).pop() || ""
            : "";
          const made = reactor.op("folder.make", stage !== "" ? { inside: stage } : {});
          sessionFolder = made.folder;
          slot.folder = made.folder;
          dir = typeof made.path === "string" ? made.path : "";
        }
        request = Object.assign({}, request, { dir: dir });
        if (proc.relay !== undefined && proc.relay !== null && Object.keys(proc.relay).length > 0) {
          // The session's own words for Beethoven's server: the server it starts lists the tools of this session's agent.
          request.relay = relay.forSession(proc.relay, request);
        }
        const opened = facts.vendor().cliOpen({ mode: proc.mode, state: proc.state, call: call, request: request });
        if (opened.state !== undefined) {
          proc.state = opened.state;
        }
        sessionFolder = writeSessionFiles(opened, sessionFolder);
        if (typeof input.isStopped === "function" && input.isStopped()) {
          // The stop landed while the seat and the session's files were being made: nothing is written for the turn.
          slot.stopped = true;
        } else {
          writePlan(proc, opened, call);
          written = true;
        }
      } catch (failure) {
        if (failure !== null && typeof failure === "object" && failure.error === "not_live") {
          // The host has ended the process; the table has lost it (writeLines), and the turn is seated again by its caller.
          slot.gone = true;
          slot.notLive = true;
        } else {
          slot.failed = describe(failure);
        }
      }
    }
    while (!finished(slot)) {
      await slot.signal.promise;
    }
    if (slot.timedOut && !slot.ended && !slot.stopped && !slot.gone && slot.failed === "" && !proc.dead) {
      // The call's clock ran out: the process is told to stop that call's turn, or it would run on beside the others.
      if (proc.carries && proc.riders > 1) {
        console.warn("cli plugin " + facts.pluginId() + ": call " + call + " ran past its clock; it ends as timed out, and its process, " +
                     "which carries other sessions, runs on");
      }
      interrupt(proc, slot, call);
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
    if (!written && taken.length > 0) {
      // The line was not written: the answers it took wait for the next turn that is.
      context.restoreAnswers(taken);
    }
    if (proc.rpc) {
      proc.rpc.forget(call);
      // The requests the library wrote for no call of its own (an interrupt's) are not waited for once the turn is over.
      proc.rpc.forget("");
    }
    if (!slot.lingering) {
      table.closeCall(proc, call);
    }
    // A conversation's session keeps working in its folder across its later turns: the folder goes with the conversation.
    if (sessionFolder !== "" && input.keepFolder !== true) {
      removeSessionFolder(sessionFolder);
    }
  }

  return Object.assign(ladder.ofTurn(proc, slot), { folder: input.keepFolder === true ? sessionFolder : "" });
}

export function stop(call) {
  const found = table.findCall(call);
  if (found === null) {
    console.debug("cli_host: the call " + call + " is on no process, so there is no turn to stop");
    return;
  }
  if (found.slot.hosted === true) {
    // A call on the host's lines is stopped by the host module: an interrupt of the host would end every subagent in it.
    carry.stopHosted(found.proc, found.slot, call);
    return;
  }
  interrupt(found.proc, found.slot, call);
  found.slot.stopped = true;
  table.wake(found.slot);
}
