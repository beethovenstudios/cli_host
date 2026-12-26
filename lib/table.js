// table.js: the table of the vendor's processes and of the sessions that sit on them. A call asks the table for a seat;
// the table finds a process it may ride or starts one, and tells the call when the process is gone.
//
// Contract (frozen; the table's rules are the table's own):
//
//   seat(spec)           answers a promise of a seat, {proc, key, session}, for the session `spec` describes
//                        ({mode, model, effort, system_prompt, program, base_url, key_env, route, turn, ...}: the
//                        fields that make two sessions differ). A process that can carry the session is shared;
//                        otherwise one is started with process.start and the call waits until it is live. Two calls
//                        whose fixed fields agree sit on one process; the fields cli.json's process block lists as
//                        per session do not count. A route that names a key variable never shares a process with
//                        another route. The promise rejects with {error: <token>} when no process can be had.
//   leave(seat)          the session of `seat` is over; the process stays for the others and is let go by the sweep.
//   sweep()              ends the processes nobody rides that nothing has used for idle_stop_s; answers a promise. A
//                        kept conversation holds its seat (a rider) until its caller releases it, so the sweep never
//                        ends the session of a piece of work still alive.
//   shutdown()           ends every session and process; answers a promise that settles once their exits are read.
//   onExit(exit)         the host told process.exit for a process of the table: drops it, and ends every call that
//                        sits on it with end "server_gone". The next process of the plugin starts only after this, except
//                        beside a process lost before (the host refused a write to it as not live, see below), which is
//                        dropped here all the same. An
//                        exit told "unread" (the host could not read the exit, and the process keeps its place in the
//                        quota) is handed to hold.markBroken as well.
//   riders()             how many seats the plugin's processes hold, a kept conversation's seat between its turns
//                        included: what a hold waits to see at 0.
//   endAll()             ends every process of the plugin and answers a promise that settles once each one's exit has
//                        been told (an exit told "unread" included); with nothing to end it settles at once.
//   occupied()           whether anything of the plugin is in use: a live process, a process whose exit has not been
//                        read, or a kept conversation's seat.
//   loggedIn()           whether a turn on a live process of the plugin ended with no login error: the status a live
//                        process answers. closeCall marks the process when the call it closes ended its turn with no
//                        failure (not gone, stopped or timed out).
//
// Before every look for a process, seat() asks hold.gate with the session's label: while the plugin is held alone, or the
// label is broken, the seat waits (or is refused) there. Every start request carries hold.keptFields() ({kept_dir,
// kept_ready}), so a vendor whose CLI runs from the kept folder knows where it is and whether it was filled.
//
// A start asks the plugin's quota for one place, labelled with the session's model (the plugin quota ignores the label;
// a plugin whose quota is per model counts each model apart). max_sessions bounds the processes the table holds: a
// session that needs a process past it waits, and the process unused longest is ended to make room. A plugin whose
// manifest says its quota is per model (start()'s process block) runs one process per model and is not bound by it.
// A process that was ended and whose exit has not been read still counts: no process of the plugin (of the model, for a
// per-model plugin) starts while one is ending.
//
// A process the host answered not_live for (writeLines was refused: the host has marked the process ended, and its exit is
// told later on the plugin's queue) is lost: that answer is the process's end for the table at once, without waiting for
// the exit. No seat chooses a lost process again, so a write or a reopen that asks for a seat after it lands on another
// process; it is not one of the max_sessions, nor an ending process the next start waits for, and it is never asked to end
// (the host has ended it). It stays in the table until its exit is told, so onExit's cleanup still runs then: its relay key,
// its folder, the process.ended news, an unread exit, the requests written for it. A turn whose own write the host refused
// so ends as server gone with nothing heard, marked not_live (session.js), and its caller seats it again, but only when the
// process had printed a line before (seatsAgain): a process that never printed anything may never have started (a spawn
// that failed), and its turn fails as a failed start does instead of starting the program again.
//
// The modes a vendor's process block says its one process carries count as one mode in the key, so a server session and a conversation session sit on the same process. A session whose spec
// names an owner (a conversation with no process block) has a process of its own, ended when the owner gives it back.
//
// The table also files what a process prints. Each live process holds its open calls (a call id and a slot that
// gathers the call's events); a line goes to the vendor's cliLine, and each event it answers goes to the call it
// names, or to the one call on the process when it names none. A line of a process the table does not hold, and an
// event of a call the process does not hold, are dropped with a debug line. The slot helpers openCall, closeCall,
// findCall and wake are the session module's calls into this book.
//
// Calls into the library's other modules, each through the export that module froze: before a start, relay.forProcess
// (the process's relay key, hook conf, env and stage working directory), carry.startRequest (the definitions a host
// process starts with) and, on a loopback mode, loopback.prepare; for each stdout line, loopback.onLine on a loopback
// mode and carry.fileLine on a process that hosts sessions, both before the vendor reads it. A start is told as news
// (news.tell "process.started"). The process keeps the relay words its start was given (proc.relay) and its folder's
// path (proc.dir): session.js gives each open on it the relay, and a session of a process that carries no sessions that
// folder. procOfRelayKey(key) answers the live process whose relay key is `key`, or null: the
// relay finds the process a hook came through by it.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as rpc from "./rpc.js";
import * as relay from "./relay.js";
import * as carry from "./carry.js";
import * as router from "./router.js";
import * as loopback from "./loopback.js";
import * as news from "./news.js";
import * as update from "./update.js";
import * as hold from "./hold.js";

/** The processes of the plugin that are live (the host has not told their exit), ending ones included. */
const procs = [];

/** The same processes by the host's handle. */
const byHandle = new Map();

/** The handles of the processes whose exit the host told "unread" and no reap has read since: they still hold their
 *  places in the quota. */
const unreadExits = new Set();

/** Settled and replaced whenever a process starts leaving or a seat is given back: what a waiting seat watches. */
let change = reactor.deferred();

let closing = false;
/** The words every seat is refused with once a process did not load the plugin's mod, "" while none has failed to. It stays
 *  until the plugin is loaded again or its program updated (allowModAgain). */
let modRefused = "";
/** The newer version whose place an older one was given in this load ("" before one was), whether the person was told that the
 *  older one is used, and how many failed proofs are still being judged. */
let givenWay = "";
let toldLastGood = false;
let judging = 0;
let sweepTimer = null;

/**
 * The files the library owns in the plugin's kept folder: the ones a vendor's start names with folder "kept", which lie in this
 * engine's own folder. After a start has written its own, every file an earlier start of this run wrote and this one does not name
 * is removed (folder.remove {folder: "kept", path}; a CLI that reads agent files lists each one in its tool list, which is paid
 * prompt, so a definition nobody asked for must not stay). Another engine's files are never named here; the folder itself goes
 * with the engine. A plugin whose facts name no host block owns nothing here and asks nothing.
 */
let keptLive = [];
/** How many hosts were started beside one still alive. */
let hostsBeside = 0;

function removeStaleKept(vendorFacts, planned) {
  const block = facts.hostBlock(vendorFacts);
  if (block === null || typeof block.host.agent_folder !== "string" || block.host.agent_folder === "") {
    return;
  }
  const named = planned.map(function (file) { return String(file.path); });
  // The files a host still alive was started with are its own until it ends.
  for (const proc of procs) {
    for (const path of !proc.dead && Array.isArray(proc.kept) ? proc.kept : []) {
      if (named.indexOf(path) < 0) {
        named.push(path);
      }
    }
  }
  // A file that cannot be removed stays in the list, so the next start tries it again.
  const stuck = [];
  for (const path of keptLive.filter(function (one) { return named.indexOf(one) < 0; })) {
    try {
      reactor.op("folder.remove", { folder: "kept", path: path });
    } catch (failure) {
      stuck.push(path);
      console.warn("cli_host: the file " + path + " of " + facts.pluginId() + " could not be removed: " + describe(failure));
    }
  }
  keptLive = named.concat(stuck);
}

/** The stderr lines kept of a process, for a failure to quote. */
const STDERR_KEPT = 20;
// The newest lines a process printed on stdout are kept for the warning of a turn that gave no text: at most this many lines and this many
// characters in all (one longer line is cut to the limit). The engine's log line holds about two kilobytes, and the end of an over-long line
// is the part it cuts, which here would be the newest line: so the tail is kept under that.
const STREAM_LINES_KEPT = 20;
const STREAM_CHARS_KEPT = 1700;

/** Adds @p line to the bounded tail @p tail of a process's stdout, dropping the oldest lines past the bounds. */
function keepStreamLine(tail, line) {
  tail.push(line.length > STREAM_CHARS_KEPT ? line.slice(0, STREAM_CHARS_KEPT) : line);
  let size = tail.reduce((sum, one) => sum + one.length, 0);
  while (tail.length > STREAM_LINES_KEPT || (size > STREAM_CHARS_KEPT && tail.length > 1)) {
    size -= tail.shift().length;
  }
}

/** The owner of the rpc requests the library writes for a process itself (its start requests). */
const PROCESS_OWNER = "process";

/** The spec fields that make two sessions differ, unless the vendor lists them as per session. */
const SPEC_FIELDS = ["model", "effort", "system_prompt", "cwd", "max_turns", "base_url", "key_env"];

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

function notify() {
  const old = change;
  change = reactor.deferred();
  old.resolve();
}

/** Whether the vendor's process block says its one process carries mode @p mode. */
function carries(vendorFacts, mode) {
  const block = vendorFacts.process;
  return block !== undefined && block !== null && Array.isArray(block.carries) && block.carries.indexOf(mode) >= 0;
}

/** The fields a subagent definition of the host carries (the fields a carried call may differ in). */
function carriedFields(vendorFacts) {
  const block = facts.hostBlock(vendorFacts);
  return block !== null && Array.isArray(block.host.subagent_fields) ? block.host.subagent_fields : [];
}

/** Whether a spec field is part of a process's identity: not one a session sets for itself, nor one a call may be carried for. */
function fixedField(spec, field, vendorFacts) {
  const per = vendorFacts.process && Array.isArray(vendorFacts.process.per_session) ? vendorFacts.process.per_session : null;
  const carriedAway = facts.hostsSubagents(vendorFacts) ? carriedFields(vendorFacts) : [];
  return !((per !== null && per.indexOf(field) >= 0) || carriedAway.indexOf(field) >= 0);
}

/** The system prompt as part of a process's identity, or "" where it is not (a session sets it for itself). It is kept out
 *  of the key text, which would copy it (it can be a megabyte): a seat compares it with the process's own, a native string
 *  compare that copies nothing. */
function promptOf(spec, vendorFacts) {
  return fixedField(spec, "system_prompt", vendorFacts) && typeof spec.system_prompt === "string" ? spec.system_prompt : "";
}

/** The mode of a host conversation: the mode the process block names, when the block hosts subagents and carries nothing
 *  but them (no session mode). Every agent of such a plugin, a plain call, a named conversation or a coordinator, is keyed and
 *  started on this one mode, as subagents of the one host conversation. "" for any other plugin. */
function hostModeOf(vendorFacts) {
  const block = facts.hostBlock(vendorFacts);
  if (block === null || !facts.hostsSubagents(vendorFacts) || typeof block.mode !== "string" || block.mode === "") {
    return "";
  }
  return block.carries.every(function (name) {
    return name === "subagents";
  }) ? block.mode : "";
}

/** The text that tells two sessions that cannot share a process apart (the prompt aside: see promptOf). */
function keyOf(spec, vendorFacts) {
  const per = vendorFacts.process && Array.isArray(vendorFacts.process.per_session) ? vendorFacts.process.per_session : null;
  const carriedAway = facts.hostsSubagents(vendorFacts) ? carriedFields(vendorFacts) : [];
  // The modes one process carries are one process: a server session and a conversation session sit on the same one.
  const hostMode = hostModeOf(vendorFacts);
  const fixed = { program: spec.program, mode: hostMode !== "" ? hostMode : carries(vendorFacts, spec.mode) ? "carried" : spec.mode };
  if (spec.owner !== undefined) {
    // A conversation that owns its process is the only session that ever sits on it.
    fixed.owner = spec.owner;
  }
  for (const field of SPEC_FIELDS) {
    // A field a call may be carried for is no part of the process's identity: the host carries the call as a subagent.
    if ((per !== null && per.indexOf(field) >= 0) || carriedAway.indexOf(field) >= 0 || field === "system_prompt") {
      continue;
    }
    fixed[field] = spec[field] === undefined ? "" : spec[field];
  }
  // A key belongs to its route: two routes at one address never share a process, and a route whose key was edited is a
  // different identity (the stamp changes exactly when the key does; it is never logged).
  const keyed = spec.key_env !== "" && carriedAway.indexOf("key_env") < 0;
  fixed.route = keyed ? spec.route : "";
  fixed.key_stamp = keyed && typeof spec.key_stamp === "string" ? spec.key_stamp : "";
  return JSON.stringify(fixed);
}

/** Whether a call of @p spec on the live host process @p proc is carried as a subagent of its host session:
 *  either its mode is none the process carries as sessions or one of the fields the host's subagents carry (and no
 *  session sets for itself) differs from the process's. */
function needsCarry(proc, spec, vendorFacts) {
  if (!facts.hostsSubagents(vendorFacts)) {
    return false;
  }
  if (!carries(vendorFacts, spec.mode)) {
    return true;
  }
  const per = Array.isArray(vendorFacts.process.per_session) ? vendorFacts.process.per_session : [];
  for (const field of carriedFields(vendorFacts)) {
    if (per.indexOf(field) >= 0) {
      continue;
    }
    const asked = spec[field] === undefined ? "" : spec[field];
    const had = proc.startFields !== undefined && proc.startFields[field] !== undefined ? proc.startFields[field] : "";
    if (asked !== had) {
      return true;
    }
  }
  return false;
}

/** The spec a process starts on for @p spec. A host conversation starts on its block's mode whoever starts it. A call
 *  to be carried, a coordinator agent's included, starts the host on the host's own model, with no effort and no words of the
 *  library's or the call's: its own conversation is asked nothing (the words travel in orders). A coordinator agent that is a
 *  session of its process starts it as its own spec says. */
function startSpecOf(spec, vendorFacts) {
  if (!facts.hostsSubagents(vendorFacts)) {
    return spec;
  }
  const hostMode = hostModeOf(vendorFacts);
  let started = spec;
  if (hostMode !== "" && spec.mode !== hostMode) {
    started = Object.assign({}, spec, { mode: hostMode, request: Object.assign({}, spec.request, { mode: hostMode }) });
  }
  if (carries(vendorFacts, spec.mode)) {
    return started;
  }
  const host = facts.hostBlock(vendorFacts).host;
  const model = typeof host.model === "string" ? host.model : spec.model;
  return Object.assign({}, started, {
    model: model,
    effort: "",
    system_prompt: "",
    base_url: "",
    key_env: "",
    key_stamp: "",
    request: Object.assign({}, started.request, {
      model: model,
      effort: "",
      system_prompt: "",
      opening: "",
      transcript: "",
      messages: [],
      base_url: "",
      key_env: "",
    }),
  });
}

/** The files of the mod a host process of this vendor loads (the facts' process.host.mod_files), none for most. */
function modFiles(vendorFacts) {
  const block = facts.hostBlock(vendorFacts);
  const listed = block === null ? undefined : block.host.mod_files;
  return Array.isArray(listed) ? listed.filter(function (one) {
    return typeof one === "string" && one !== "";
  }) : [];
}

// ---- the last good version -----------------------------------------------------------------------------------------
//
// A program that loads a mod is judged version by version. The version whose process said the mod was loaded is remembered; when a
// newer one does not say so, the remembered one is started by its own file, with the program's updater off for that process alone,
// until another version is installed or the hours between updates have gone by. Nothing of the person's is written, moved or deleted.

/** The version a program's file is named for, "" for a file named otherwise. */
function versionOfFile(path) {
  const found = /[\\/]versions[\\/](\d+\.\d+\.\d+[^\\/]*?)(\.exe)?$/.exec(path);
  return found === null ? "" : found[1];
}

/** The file the vendor's installer keeps the version `version` of its program `binary` in, worked out from where the program was
 *  found (`located`): beside <root>/bin/<binary> stands <root>/share/<binary>/versions/<version>, <root> being ".local". "" for a
 *  program found anywhere else. */
function fileOfVersion(located, binary, version) {
  const path = located.split("\\").join("/");
  const link = "/.local/bin/" + binary;
  const bare = path.toLowerCase().endsWith(".exe") ? path.slice(0, -4) : path;
  let root = "";
  if (bare.endsWith(link)) {
    root = bare.slice(0, bare.length - "/bin/".length - binary.length);
  } else {
    const kept = "/.local/share/" + binary + "/versions/";
    const at = path.lastIndexOf(kept);
    root = at >= 0 && versionOfFile(path) !== "" ? path.slice(0, at) + "/.local" : "";
  }
  return root === "" ? "" : root + "/share/" + binary + "/versions/" + version;
}

/** Whether two paths the host wrote name one file. */
function samePath(one, other) {
  return one.split("\\").join("/").toLowerCase() === other.split("\\").join("/").toLowerCase();
}

/** Where the host finds the program `binary` with `hint`: {path}, or {path: "", refusal} where the host refuses or finds none. */
function locate(binary, hint) {
  try {
    const said = reactor.op("process.locate", hint === "" ? { program: binary } : { program: binary, hint: hint });
    return { path: said !== null && typeof said === "object" && typeof said.path === "string" ? said.path : "", refusal: "" };
  } catch (failure) {
    const refusal = failure !== null && typeof failure === "object" && typeof failure.error === "string" ? failure.error : String(failure);
    console.warn("cli_host: the program of " + facts.pluginId() + " was not found at " + (hint === "" ? "any place" : hint) + ": " + refusal);
    return { path: "", refusal: refusal };
  }
}

/** What the plugin remembers of its program's proofs, the kept state "mod_proof": {good, file, failed, failed_ms}, or {}. */
function keptProof() {
  try {
    const said = reactor.op("folder.state_read", { name: "mod_proof" });
    return said !== null && typeof said === "object" && said.value !== null && typeof said.value === "object" ? said.value : {};
  } catch (failure) {
    console.debug("cli_host: the proofs of " + facts.pluginId() + " could not be read: " + describe(failure));
    return {};
  }
}

/** Remembers `change` of the program's proofs beside what is remembered already. */
function keepProof(change) {
  try {
    reactor.op("folder.state_write", { name: "mod_proof", value: Object.assign({}, keptProof(), change) });
  } catch (failure) {
    console.warn("cli_host: a proof of " + facts.pluginId() + " could not be kept: " + describe(failure));
  }
}

/** The remembered version to start in place of `version`, from where the program is (`located`): {good, path}; {pinned: true} when
 *  the person's approval holds the program to another file; null when there is none to start. */
function olderThan(located, binary, version) {
  const good = keptProof().good;
  if (typeof good !== "string" || good === "" || good === version) {
    return null;
  }
  const file = fileOfVersion(located, binary, good);
  if (file === "") {
    return null;
  }
  // The host looks elsewhere for a path that is not there, so what it finds is compared with what was asked for.
  const found = locate(binary, file);
  if (found.refusal === "pinned_mismatch") {
    return { pinned: true };
  }
  return samePath(found.path, file) ? { good: good, path: file } : null;
}

/** What a start of a program with a mod runs: the version it is taken to be ("" when unknown), the file it is found at, and the
 *  older one in its place ({good, path}, else null) while the installed version is one that did not load the mod. */
function chooseStart(binary, hint) {
  const located = locate(binary, hint).path;
  const version = versionOfFile(located) || installedVersion;
  const kept = keptProof();
  const lately = version !== "" && kept.failed === version && typeof kept.failed_ms === "number" &&
                 Date.now() - kept.failed_ms < update.everyHours() * 3600000;
  const older = lately ? olderThan(located, binary, version) : null;
  return { located: located, version: version, older: older !== null && older.path !== undefined ? older : null };
}

/** The program says its own version (its init line): what its proof is remembered under. The older one started in the place of a
 *  newer says nothing of what is installed. */
export function programSays(proc, version) {
  if (typeof version !== "string" || version === "" || proc.older !== null) {
    return;
  }
  installedVersion = version;
  if (proc.version !== version) {
    proc.version = version;
    if (proc.proven) {
      keepProof({ good: version, file: proc.file });
    }
  }
}

/** No process of the plugin loads the mod: said once for this load, and every seat is refused from now on. `pinned`: an older
 *  version would, and the person's approval keeps Beethoven from starting it. */
function refuse(pinned) {
  if (modRefused !== "") {
    return;
  }
  const name = facts.readFacts().display_name;
  modRefused = facts.words(pinned ? "cli_host.mod_missing_pinned" : "cli_host.mod_missing", { name: name });
  news.tell("process.refused", { plugin: facts.pluginId(), name: name }, pinned ? "_mod_missing_pinned" : "_mod_missing");
}

/** The newest, `version`, did not load the mod: remembered, then an older one takes its place or the plugin is refused. */
function judge(proc, version) {
  if (version !== "") {
    keepProof({ failed: version, failed_ms: Date.now() });
  }
  const older = version === "" ? null : olderThan(proc.file, facts.readFacts().binary, version);
  if (older === null || older.path === undefined) {
    refuse(older !== null);
    return;
  }
  // The person is told once the older one has said the mod is loaded (tellLastGood): one that cannot gives the refusal alone.
  givenWay = version;
}

/** The older version `good` loaded the mod in the place of a newer one that did not: said once for this load. */
function tellLastGood(good) {
  if (givenWay === "" || toldLastGood) {
    return;
  }
  toldLastGood = true;
  news.tell("process.last_good", { plugin: facts.pluginId(), name: facts.readFacts().display_name, newest: givenWay, good: good,
                                   hours: String(update.everyHours()) });
}

/** Judges `proc` once its end is read and the version command has said what is installed: the program may have updated itself since
 *  the version was last read. No seat is given until then. */
async function judgeLater(proc) {
  judging += 1;
  try {
    while (!proc.dead && !proc.lost) {
      await change.promise;
    }
    await update.readVersion();
    judge(proc, versionOfFile(proc.file) || installedVersion);
  } catch (failure) {
    console.warn("cli_host: what the program of " + facts.pluginId() + " could run in its place was not found: " + describe(failure));
    refuse(false);
  } finally {
    judging -= 1;
    notify();
  }
}

/** The mod of `proc` stopped taking orders, as the mod of the process before it did: its version is judged as one that did not
 *  load the mod. */
export function ordersBroken(proc) {
  if (proc.older !== null && proc.older !== undefined) {
    refuse(false);
  } else {
    judge(proc, proc.version);
  }
  notify();
}

/** `proc` did not say its mod was loaded. */
function refuseMod(proc, how) {
  console.error("cli_host: mod_missing: " + facts.pluginId() + " " + (proc.version === "" ? "(version unknown)" : proc.version) +
                " did not say its mod was loaded " + how);
  proc.unproven = false;
  proc.silent = true;
  if (proc.older !== null) {
    refuse(false);
    stopProc(proc);
  } else if (proc.fresh) {
    judge(proc, proc.version);
    stopProc(proc);
  } else {
    stopProc(proc);
    judgeLater(proc);
  }
  notify();
}

/** The mod of `proc` said it is loaded: its seats go. */
export function modReady(proc) {
  if (!proc.unproven) {
    return;
  }
  proc.unproven = false;
  proc.proven = true;
  proc.proof.cancel();
  if (proc.version !== "") {
    keepProof({ good: proc.older !== null ? proc.older.good : proc.version, file: proc.file });
  }
  if (proc.older !== null && proc.older !== undefined) {
    tellLastGood(proc.older.good);
  }
  console.log("cli_host: " + facts.pluginId() + (proc.version === "" ? "" : " " + proc.version) +
              " loaded Beethoven's mod after " + Math.max(0, stamp() - proc.startedAt) + " ms");
  notify();
}

/** A process is tried again: the program was updated. */
export function allowModAgain() {
  modRefused = "";
  notify();
}

/** Whether the plugin runs one process for each model (its manifest's per), so that max_sessions does not bind it. */
function oneModelPerProcess() {
  return facts.processBlock().per === "model";
}

/** Whether a session on mode @p mode may sit on @p proc now. */
function canRide(proc, mode) {
  if (proc.riders === 0) {
    return true;
  }
  // The mode's facts as facts.js reads them: a coordinator's mcp mode is the vendor's mcp block.
  return proc.shared && facts.modeFacts(mode).concurrent === true;
}

function union(first, second) {
  const out = [];
  for (const list of [first, second]) {
    if (Array.isArray(list)) {
      for (const name of list) {
        if (out.indexOf(name) < 0) {
          out.push(name);
        }
      }
    }
  }
  return out;
}

function removeFolder(folder) {
  try {
    reactor.op("folder.remove", { folder: folder });
  } catch (failure) {
    console.debug("cli_host: a process folder could not be removed: " + describe(failure));
  }
}

/** Whether @p failure is the host's not_live answer: the process it names has ended (or is unknown to the host). */
function notLive(failure) {
  return failure !== null && typeof failure === "object" && failure.error === "not_live";
}

/** The host answered not_live for @p proc: the process has ended, whether or not its exit has been told yet. It is lost to
 *  every seat from now on (see the header); whoever waits for a seat looks again, since a start no longer waits on it. */
function markLost(proc) {
  if (proc.lost || proc.dead) {
    return;
  }
  proc.lost = true;
  if (proc.exitText === "") {
    proc.exitText = proc.heard
      ? "the process ended (the host refused a write to it as not live)"
      : "the process ended before it printed anything (the host refused a write to it as not live)";
  }
  console.log("cli_host: a process of " + facts.pluginId() + " has ended (the host refused a write to it as not live); " +
              "no session is seated on it again");
  notify();
}

/** Whether a turn the host refused as not live on @p proc is seated again on another process: only when the process had
 *  printed a line before, so it was surely live and has ended since. A process lost before it printed anything may be a
 *  start that failed (the host tells its exit as spawn_failed, and a spawn that fails prints nothing): seating the turn
 *  again would only start the program again, so the turn fails as a failed start always has. A line written to it proves
 *  nothing, since the host takes a write while the program is still being started. */
export function seatsAgain(proc) {
  return proc.lost === true && proc.heard === true;
}

/** The JSON value of @p line when it is a JSON text that holds the token of a staged file anywhere, else undefined. */
function holdsToken(line) {
  if (typeof line !== "string" || line.indexOf("$bvn_attachment_b64") < 0) {
    return undefined;
  }
  try {
    return JSON.parse(line);
  } catch (failure) {
    console.debug("cli_host: a line naming a staged file's token is not JSON and is written as text: " + describe(failure));
    return undefined;
  }
}

/** Writes @p lines to the process; a process that is not live is no longer there to write to. A line written to a
 *  process whose mode speaks JSON-RPC with the version field carries the field, whoever made the line. A write the host
 *  refuses as not live loses the process (markLost) before the refusal is thrown on to the writer. */
export function writeLines(proc, lines) {
  if (Array.isArray(lines) && lines.length > 0) {
    const framing = proc.mode === undefined ? null : rpc.forProcess(proc);
    try {
      // A line that holds the token of a staged file ({"$bvn_attachment_b64": id}) goes as a JSON value the host expands, never as text;
      // the lines before and after it keep their order, each run written as one call.
      let plain = [];
      const flush = function () {
        if (plain.length > 0) {
          reactor.op("process.write", { process: proc.handle, lines: plain });
          plain = [];
        }
      };
      for (const line of lines) {
        const stamped = framing === null ? line : framing.stamp(line);
        const value = holdsToken(stamped);
        if (value === undefined) {
          plain.push(stamped);
        } else {
          flush();
          reactor.op("process.write", { process: proc.handle, json_lines: [value] });
        }
      }
      flush();
    } catch (failure) {
      if (notLive(failure)) {
        markLost(proc);
      }
      throw failure;
    }
  }
}

/** Asks the process to end; its exit comes as process.exit. */
function stopProc(proc) {
  // A process whose exit was read, or that the host already called not live, is no process to end.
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

/** The label a start of @p spec asks the plugin's quota under: its model, or "plugin" when it names none. */
function labelOf(spec) {
  return typeof spec.model === "string" && spec.model !== "" ? spec.model : "plugin";
}

/** The arguments of the news of a process that started for @p spec: the plugin, and in the packs' words how the process
 *  carries its agents (as sessions, or as subagents of its host session). */
function startedNews(spec, hostProcess, vendorFacts, running) {
  const carried = vendorFacts.process !== undefined && vendorFacts.process !== null && Array.isArray(vendorFacts.process.carries)
    ? vendorFacts.process.carries
    : [];
  const asSubagents = hostProcess && carried.indexOf(spec.mode) < 0;
  const how = news.word(asSubagents ? "as_subagent" : "as_session");
  const told = { plugin: facts.pluginId(), model: labelOf(spec), carries: how, how: how };
  // The version that runs, where it is known: the process's own (an older one started by its path is not the installed one), else
  // the CLI's as a version command last answered. None is run for the line.
  const version = typeof running === "string" && running !== "" ? running : installedVersion;
  if (version !== "") {
    told.version = version;
  }
  return told;
}

/** The version of the CLI the last version command answered, "" before one has. */
let installedVersion = "";

/** Keeps the version the update module read, so the news of a started process can name it. */
export function knowVersion(version) {
  installedVersion = typeof version === "string" ? version : "";
}

/** The process of the plugin whose relay key is @p key, or null. */
export function procOfRelayKey(key) {
  for (const proc of procs) {
    if (proc.relayKey === key && key !== "") {
      return proc;
    }
  }
  return null;
}

/** The mode the process for @p spec starts on. A coordinator sits on the mcp mode; when the vendor's one process carries
 *  that mode among others, the process is started on its block's own mode, as every other agent of the plugin starts it,
 *  so a call that rides it later finds it framed as its block says. Every other start is on the spec's own mode. */
function startModeOf(spec, vendorFacts) {
  const block = vendorFacts.process;
  if (spec.mode === "mcp" && carries(vendorFacts, spec.mode) && typeof block.mode === "string" && block.mode !== "") {
    return block.mode;
  }
  return spec.mode;
}

/** Starts the vendor's process for @p spec and enters it in the table. */
function startProc(spec, key, vendorFacts, prompt, callSpec, fresh) {
  const vendor = facts.vendor();
  const mode = startModeOf(spec, vendorFacts);
  // The mode's facts as facts.js reads them: a coordinator's mcp mode is the vendor's mcp block.
  const modeFacts = facts.modeFacts(mode);
  const concurrentMode = modeFacts.concurrent === true;
  const loopbackMode = modeFacts.loopback !== undefined && modeFacts.loopback !== null;
  // A process that can carry a coordinator's session (or hosts subagents) names Beethoven's server for the sessions of its
  // plain calls too.
  const hostProcess = vendorFacts.process !== undefined && vendorFacts.process !== null &&
                      (vendorFacts.process.host !== undefined ||
                       (Array.isArray(vendorFacts.process.carries) && vendorFacts.process.carries.indexOf("mcp") >= 0));
  // The process as far as the start's helpers need it before the host has made it: they add to the start what their mode
  // needs. The relay serves it by the mode the spec sits on (relay.forProcess reads spec.mode).
  const draft = { mode: mode, key: key, label: labelOf(spec), folder: "" };
  // The start is given the whole request of the call that makes it: the vendor reads what it needs from it. A process
  // that hosts sessions is given the definitions of the plugin's routes with it.
  // The process folder comes first: the relay's key is opened against it and the vendor's start is told its path.
  const made = reactor.op("folder.make", {});
  draft.folder = made.folder;
  let handle = "";
  let relayKey = "";
  let plan = null;
  let request = null;
  let choice = null;
  let keptOfStart = [];
  let looped = { args: [], env: [], env_set: {}, files: [] };
  let gained = { args: [], env: [], env_set: {}, files: [], cwd: "", key: "", relay: {}, working_dir: "" };
  try {
    // A mode that must start outside every repository is refused inside one before anything runs: the CLI would read the
    // instruction files of the repository it started in.
    if (modeFacts.outside_repository === true && made.inside_repository === true) {
      throw {
        error: "cli plugin " + facts.pluginId() + ": the session folder " + (typeof made.path === "string" ? made.path : "") +
               " sits inside a repository, which the CLI would read the instruction files of; set BVN_TMP_DIR to a " +
               "folder outside every repository",
      };
    }
    gained = relay.forProcess(draft, spec);
    relayKey = typeof gained.key === "string" ? gained.key : "";
    // One start request: the call's, the definitions of the host, the folder's path, the relay's hook settings and the
    // sentence that tells the CLI where its working directory is added to its system prompt.
    // Agent files go in a folder of this engine's own inside the facts' one, and each definition bears the engine's name: another
    // engine of the account writes into the same config folder of the CLI's.
    const agents = facts.hostBlock(vendorFacts);
    if (agents !== null && facts.hostsSubagents(vendorFacts) && typeof agents.host.agent_folder === "string" && agents.host.agent_folder !== "") {
      const own = reactor.op("folder.instance", { path: agents.host.agent_folder });
      draft.agentFolder = own.path;
      // A second host of this engine's beside one still at work names its definitions apart: the first one's files stand.
      if (procs.some(function (one) { return one.host === true && !one.dead; })) {
        hostsBeside += 1;
        draft.instance = own.name + "-" + hostsBeside;
      } else {
        draft.instance = own.name;
      }
    }
    request = Object.assign({}, carry.startRequest(draft, spec, gained, callSpec), { dir: typeof made.path === "string" ? made.path : "" },
                            hold.keptFields());
    // Rule: a host start whose request names no server takes the key's server name and served tools. A start that names a
    // server (a coordinator's own) keeps its own name and its own tools.
    if (hostProcess && (typeof request.server_name !== "string" || request.server_name === "") &&
        typeof gained.server_name === "string" && gained.server_name !== "") {
      request.server_name = gained.server_name;
      request.served = Array.isArray(gained.served) ? gained.served : [];
    }
    if (gained.relay !== undefined && gained.relay !== null && Object.keys(gained.relay).length > 0) {
      request.relay = Object.assign({}, gained.relay, { cwd: gained.cwd });
    }
    if (typeof gained.working_dir === "string" && gained.working_dir !== "") {
      const prompt = typeof request.system_prompt === "string" ? request.system_prompt : "";
      request.system_prompt = prompt === "" ? gained.working_dir : prompt + "\n\n" + gained.working_dir;
    }
    // A host process of a vendor with a mod is given the mod's files; it takes no order before it says it loaded them.
    const mod = hostProcess ? modFiles(vendorFacts) : [];
    if (mod.length > 0) {
      request.mod_files = mod.map(function (path) {
        return { path: path, text: facts.asset(path) };
      });
    }
    plan = vendor.cliStart({ mode: mode, request: request });
    looped = loopbackMode ? loopback.prepare(draft, spec, plan) : looped;
    for (const file of (plan.files || []).concat(gained.files || [], looped.files || [])) {
      // A file under a folder the CLI loads settings from sits where the CLI starts (the stage root); the rest stay in the
      // session folder, beside the prompt.
      const top = String(file.path).split("/")[0];
      const settings = Array.isArray(vendorFacts.settings_folders) ? vendorFacts.settings_folders : [];
      const inStage = typeof gained.cwd === "string" && gained.cwd !== "" && settings.indexOf(top) >= 0;
      // A file the vendor puts in the plugin's kept folder (a CLI's own config folder) is written there, never into the session.
      const write = { folder: file.folder === "kept" ? "kept" : (inStage ? gained.cwd : made.folder), path: file.path };
      // A link names a file of the user's home the manifest's folder grant names (a CLI's login): the host links it
      // when the user has it, and a start goes on without it when the user has none.
      if (file.link !== undefined) {
        write.link = file.link;
      } else if (file.from !== undefined) {
        write.from = file.from;
      } else {
        write.text = file.text === undefined ? "" : file.text;
      }
      reactor.op("folder.write", write);
    }
    keptOfStart = (plan.files || []).filter(function (file) { return file.folder === "kept"; });
    removeStaleKept(vendorFacts, keptOfStart);
    const start = {
      label: labelOf(spec),
      program: vendorFacts.binary,
      args: (plan.args || []).concat(gained.args || [], looped.args || []),
      env_set: Object.assign({}, plan.env_set || {}, gained.env_set || {}, looped.env_set || {}),
      env_unset: union(plan.env_unset, facts.envUnset()),
      cwd: typeof gained.cwd === "string" && gained.cwd !== "" ? gained.cwd : made.folder,
      framing_lines: true,
    };
    // The vendor's program setting is the hint the program is found by, as it is for the probe and every command; a spec
    // that names a program of its own (a coordinator opened on a route whose program is known) is found by that one instead.
    // The names the facts keep stay out of the host's secret-name scrub (never a credential name or an unset one).
    const ownHint = typeof spec.hint === "string" ? spec.hint : "";
    const programHint = ownHint !== "" ? ownHint : (typeof facts.config().program === "string" ? facts.config().program : "");
    if (programHint !== "") {
      start.hint = programHint;
    }
    const kept = vendorFacts.env && Array.isArray(vendorFacts.env.keep)
      ? vendorFacts.env.keep.filter(function (name) {
        return typeof name === "string" && name !== "";
      })
      : [];
    if (kept.length > 0) {
      start.env_keep = kept;
    }
    const env = (gained.env || []).concat(looped.env || []);
    if (spec.key_env !== "") {
      // The key itself never reaches this code: the host fills the variable from the route of the turn named here.
      env.unshift({ name: spec.key_env, from: "route_key" });
      start.turn = spec.turn;
    }
    if (env.length > 0) {
      start.env = env;
    }
    if (Array.isArray(request.mod_files)) {
      choice = chooseStart(vendorFacts.binary, programHint);
      if (choice.older !== null) {
        start.hint = choice.older.path;
        start.env_set.DISABLE_AUTOUPDATER = "1";
      }
    }
    handle = reactor.op("process.start", start).process;
  } catch (failure) {
    // A start that fails after its relay key opened leaves no key open.
    relay.endProcess({ relayKey: relayKey });
    removeFolder(made.folder);
    throw failure;
  }
  const proc = {
    handle: handle,
    folder: made.folder,
    // The process folder's path: the folder a session of a process that carries no sessions is opened in.
    dir: typeof made.path === "string" ? made.path : "",
    // The relay words the start was given ({hook, hook_timeout_s, cwd, mcp?}, {} when the process has no relay key):
    // every open on the process is given them too.
    relay: request.relay !== undefined && request.relay !== null ? request.relay : {},
    key: key,
    // The name of Beethoven's server in the CLI's configuration, as this process's start named it ("" when it named none).
    serverName: typeof request.server_name === "string" ? request.server_name : "",
    // The system prompt that is part of this process's identity (see promptOf); held by reference.
    prompt: prompt,
    label: labelOf(spec),
    mode: spec.mode,
    // The relay key the process's hooks come back through ("" when it has none).
    relayKey: relayKey,
    // A process of a loopback mode, and a process that hosts sessions: the lines of each go to their module first.
    loopback: loopbackMode,
    host: hostProcess,
    state: plan.state === undefined ? null : plan.state,
    exitCode: undefined,
    shared: (vendorFacts.process !== undefined && vendorFacts.process !== null) || concurrentMode,
    // Calls waiting for this process to be free: a process given back with one waiting stays for it.
    waiters: 0,
    // The vendor's process block: one process that carries many sessions by design, whatever the mode.
    carries: vendorFacts.process !== undefined && vendorFacts.process !== null,
    // A conversation's own process: it ends with the conversation, whatever its mode says of keeping.
    owned: spec.owner !== undefined,
    riders: 0,
    calls: new Map(),
    stderr: [],
    stream: [],
    ending: false,
    dead: false,
    // Whether the host answered not_live for the process before its exit was told: no seat chooses it again (markLost).
    lost: false,
    // Whether the process ever printed a line (stdout or stderr): a process lost before it printed one may never have
    // started (seatsAgain).
    heard: false,
    exitText: "",
    lastUsed: 0,
    warnedUnplaced: false,
    warnedCalls: new Set(),
    // The fields the host's subagents carry, as this process was started with them: a call that asks otherwise is carried.
    startFields: {},
    startedAt: stamp(),
    carried: 0,
    // Whether a turn on this process ran to its end with no failure (closeCall marks it): loggedIn() reads it.
    turnEnded: false,
    definitions: Array.isArray(request.subagents) ? request.subagents : [],
  };
  for (const field of carriedFields(vendorFacts)) {
    proc.startFields[field] = spec[field] === undefined ? "" : spec[field];
  }
  if (choice !== null) {
    // What is judged: the version, the file it runs from, whether it is the older one in the place of a newer, and whether the
    // version was read just before this start.
    proc.version = choice.older !== null ? choice.older.good : choice.version;
    proc.file = choice.older !== null ? choice.older.path : choice.located;
    proc.older = choice.older;
    proc.fresh = fresh === true;
    proc.proven = false;
  }
  if (Array.isArray(request.mod_files)) {
    const seconds = facts.hostBlock(vendorFacts).host.mod_ready_s;
    const wait = typeof seconds === "number" && seconds > 0 ? seconds : 20;
    proc.unproven = true;
    proc.proof = reactor.timer(wait * 1000);
    proc.proof.done.then(function (event) {
      if (event !== null && proc.unproven && !proc.ending && !proc.dead) {
        refuseMod(proc, "within " + wait + " s");
      }
    });
  }
  proc.kept = keptOfStart.map(function (file) { return String(file.path); });
  procs.push(proc);
  byHandle.set(handle, proc);
  carry.started(proc, spec, request);
  const startedTold = startedNews(spec, hostProcess, vendorFacts, proc.version);
  // The line that names the version is a second key of the packs, used only when a version is known: a gap whose argument
  // is absent would be told as the bare mark.
  news.tell("process.started", startedTold, startedTold.version !== undefined ? "_versioned" : undefined);
  try {
    writeLines(proc, plan.stdin_lines);
    if (Array.isArray(plan.rpc) && plan.rpc.length > 0) {
      // A JSON-RPC mode: the vendor's elements are framed here, so every request id is the library's.
      // The start requests belong to the process, not to a call: no call's turn end forgets them, its exit does.
      rpc.emit(proc, plan.rpc, PROCESS_OWNER, writeLines);
    }
    // A call that owns the process alone (the text mode) hands its prompt over stdin and closes it.
    if (plan.close_stdin === true || (spec.once === true && modeFacts.prompt_via === "stdin")) {
      reactor.op("process.close_stdin", { process: handle });
    }
  } catch (failure) {
    console.warn("cli_host: the start lines of a process were not written: " + describe(failure));
  }
  return proc;
}

/** The host clock in milliseconds, or 0 where it cannot be read. */
function stamp() {
  try {
    return reactor.now();
  } catch (failure) {
    console.debug("cli_host: the clock could not be read: " + describe(failure));
    return 0;
  }
}

/** What an agent's session runs on, as its joining names it: the model id the call asks for once its effort is applied
 *  (call.js makes it before the seat), so the line shows the id the CLI is given and not the route's name or key; the
 *  route's name when the call names no model. */
function runsOn(spec) {
  const model = typeof spec.model === "string" ? spec.model : "";
  if (model !== "") {
    return model;
  }
  return typeof spec.route === "string" ? spec.route : "";
}

/** Tells that an agent joined the process of @p spec, once, as a session or as a subagent of the host's session. */
function tellJoined(proc, spec, asSubagent) {
  news.tell("agent.joined", {
    plugin: facts.pluginId(),
    // Every session names its role (call.js refuses a call that names none).
    role: typeof spec.role === "string" ? spec.role : "",
    route: runsOn(spec),
    how: news.word(asSubagent ? "as_subagent" : "as_session"),
    n: String(proc.carried),
  });
}

function take(proc, spec) {
  proc.riders += 1;
  tellJoined(proc, spec, false);
  return { proc: proc, key: proc.key, session: { spec: spec }, spec: spec };
}

/** The seat of a call carried as a subagent of the host session of @p proc. */
function takeCarried(proc, spec) {
  proc.riders += 1;
  proc.carried += 1;
  tellJoined(proc, spec, true);
  return { proc: proc, key: proc.key, session: { spec: spec }, spec: spec, carried: true };
}

/** Gives up the wait of a seat that was asked for with @p token: the seat loop ends at once and starts nothing. */
export function abandon(token) {
  token.gone = true;
  notify();
}

function setQueued(spec, waiting) {
  if (spec !== null && typeof spec === "object" && typeof spec.turn === "string" && spec.turn !== "") {
    reactor.op("turn.delta", { id: spec.turn, queued: waiting === true });
  }
}

export async function seat(spec, token) {
  // The version of a program with a mod is read before its start where nothing has said it: once for a seat.
  let asked = false;
  // Whether this seat has already had a host that lacked what it needs give way.
  let replaced = false;
  let queued = false;
  try {
    for (;;) {
      if (closing) {
        throw { error: "shutting_down" };
      }
      if (token !== undefined && token.gone === true) {
        throw { error: "abandoned" };
      }
      // A hold of the plugin, or a broken label, keeps the seat waiting here; a label that stays broken refuses it.
      const gated = hold.gate(labelOf(spec));
      if (gated !== null) {
        if (!queued) {
          queued = true;
          setQueued(spec, true);
        }
        await gated;
        continue;
      }
      if (judging > 0) {
        await change.promise;
        continue;
      }
      if (modRefused !== "") {
        throw { error: modRefused };
      }
      const vendorFacts = facts.readFacts();
      const key = keyOf(spec, vendorFacts);
      const prompt = promptOf(spec, vendorFacts);
      const mine = procs.find(function (proc) {
        return !proc.ending && !proc.lost && !proc.broken && !proc.retiring && proc.key === key && proc.prompt === prompt;
      });
      if (mine !== undefined) {
        // No seat is given on a process that has not yet proved it loaded the mod.
        if (mine.unproven) {
          mine.waiters += 1;
          if (!queued) {
            queued = true;
            setQueued(spec, true);
          }
          try {
            await change.promise;
          } finally {
            mine.waiters -= 1;
          }
          continue;
        }
        if (needsCarry(mine, spec, vendorFacts)) {
          if (!replaced && carry.lacksEntry(mine, spec)) {
            // A carried subagent is served the tools its definition lists and no other, and the definitions are fixed at the host's
            // start: a host that lacks what the call needs gives way to one that has it. A host nobody rides is ended first; one at
            // work is left to its work, takes no further call, and ends when the last has left, and the new one starts beside it.
            // Once for a seat: the host this seat then starts is given the call's own definition.
            replaced = true;
            carry.noteEntry(spec);
            const who = typeof spec.role === "string" && spec.role !== "" ? spec.role : "coordinator agent";
            news.tell("process.renewed", { plugin: facts.pluginId(), why: "a carried " + who + " needs a definition" });
            console.log("cli_host: the host of " + facts.pluginId() + " was started without what a " + who + " needs (" +
                        carry.missingTools(mine, spec).join(", ") + "); another is started");
            if (mine.riders === 0) {
              stopProc(mine);
              mine.waiters += 1;
              if (!queued) {
                queued = true;
                setQueued(spec, true);
              }
              try {
                await change.promise;
              } finally {
                mine.waiters -= 1;
              }
            } else {
              mine.retiring = true;
            }
            continue;
          }
          return takeCarried(mine, spec);
        }
        if (canRide(mine, spec.mode)) {
          return take(mine, spec);
        }
        mine.waiters += 1;
        if (!queued) {
          queued = true;
          setQueued(spec, true);
        }
        try {
          await change.promise;
        } finally {
          mine.waiters -= 1;
        }
        continue;
      }
      // A lost process holds no place in the pool: the host has ended it already.
      const held = procs.filter(function (proc) {
        return !proc.lost;
      });
      if (!oneModelPerProcess() && held.length >= Math.max(1, facts.setting("max_sessions"))) {
        // The pool is full: the process unused longest is ended to make room, and the session waits for it to go.
        let oldest = null;
        for (const proc of held) {
          if (proc.riders === 0 && !proc.ending && !proc.unproven && (oldest === null || proc.lastUsed < oldest.lastUsed)) {
            oldest = proc;
          }
        }
        if (oldest !== null) {
          stopProc(oldest);
        }
        if (!queued) {
          queued = true;
          setQueued(spec, true);
        }
        await change.promise;
        continue;
      }
      // A process of the plugin that was ended and whose exit is not yet read still counts: nothing starts beside it. A lost
      // process does not: the host's not_live answer is its end, and the start goes ahead without waiting for its exit. Nor does
      // one that never said its mod was loaded: it did no work, and the older version takes its place at once (where the plugin's
      // quota has no room beside it, the start is refused below and waits for the exit).
      if (procs.some(function (proc) {
        return proc.ending && !proc.lost && !proc.silent && (!oneModelPerProcess() || proc.key === key);
      })) {
        if (!queued) {
          queued = true;
          setQueued(spec, true);
        }
        await change.promise;
        continue;
      }
      try {
        carry.noteEntry(spec);
        if (!asked && installedVersion === "" && facts.hostBlock(vendorFacts) !== null && modFiles(vendorFacts).length > 0 &&
            versionOfFile(locate(vendorFacts.binary, typeof facts.config().program === "string" ? facts.config().program : "").path) === "") {
          asked = true;
          await update.readVersion();
          continue;
        }
        const started = startProc(startSpecOf(spec, vendorFacts), key, vendorFacts, prompt, spec, asked);
        if (started.unproven) {
          continue;
        }
        return needsCarry(started, spec, vendorFacts) ? takeCarried(started, spec) : take(started, spec);
      } catch (failure) {
        if (failure === null || typeof failure !== "object" || failure.error !== "quota") {
          throw failure;
        }
      }
      // No room beside a host that gave way and is still at work (a plugin allowed one process): waiting for it could wait on a
      // call that itself waits for this one, so it takes this call after all, with what it has.
      const gaveWay = procs.find(function (proc) {
        return proc.retiring === true && !proc.ending && !proc.lost && proc.riders > 0;
      });
      if (replaced && gaveWay !== undefined) {
        gaveWay.retiring = false;
        continue;
      }
      // The plugin's quota is held by another process: an idle one that holds the place this start needs is let go (on a
      // plugin whose quota is per model, only the idle process of the refused model), the rest are waited for.
      const refused = labelOf(spec);
      for (const proc of procs) {
        if (proc.riders === 0 && !proc.ending && !proc.lost && !proc.unproven && (!oneModelPerProcess() || proc.label === refused)) {
          news.tell("process.renewed", { plugin: facts.pluginId(), why: "its fixed fields changed" });
          stopProc(proc);
        }
      }
      if (!queued) {
        queued = true;
        setQueued(spec, true);
      }
      await change.promise;
    }
  } finally {
    if (queued) {
      setQueued(spec, false);
    }
  }
}

export function leave(held) {
  if (held === null || held === undefined) {
    return;
  }
  if (held.left === true) {
    // A seat is given back once: a second leave finds nothing of it to take off the process.
    return;
  }
  held.left = true;
  const proc = held.proc;
  proc.riders = Math.max(0, proc.riders - 1);
  if (held.carried === true) {
    proc.carried = Math.max(0, proc.carried - 1);
  }
  if (held.spec !== undefined) {
    const spec = held.spec;
    news.tell("agent.left", {
      plugin: facts.pluginId(),
      // Every session names its role (call.js refuses a call that names none).
      role: typeof spec.role === "string" ? spec.role : "",
      route: typeof spec.route === "string" ? spec.route : "",
      n: String(proc.carried),
    });
  }
  proc.lastUsed = stamp();
  const wanted = proc.waiters > 0 && !proc.owned && !oneModelPerProcess();
  // A host that gave way to one with more tools ends with its last call.
  if ((!proc.shared || proc.owned || proc.retiring) && proc.riders === 0 && !wanted) {
    stopProc(proc);
  } else {
    scheduleSweep();
  }
  notify();
}

/** Sets the timer that looks for idle processes, when there is none and idle processes are to be let go. */
function scheduleSweep() {
  const idle = facts.setting("idle_stop_s");
  if (sweepTimer !== null || idle <= 0 || closing) {
    return;
  }
  sweepTimer = reactor.timer(idle * 1000);
  sweepTimer.done.then(function (event) {
    sweepTimer = null;
    if (event !== null) {
      sweep();
    }
  });
}

export async function sweep() {
  const idle = facts.setting("idle_stop_s");
  if (idle <= 0) {
    return;
  }
  let now = 0;
  try {
    now = reactor.now();
  } catch (failure) {
    console.debug("cli_host: the clock could not be read: " + describe(failure));
    return;
  }
  let waiting = false;
  for (const proc of procs) {
    // A lost process is not idle, it is over: its exit, told later, takes it out of the table.
    if (proc.riders !== 0 || proc.ending || proc.lost || proc.unproven) {
      continue;
    }
    if (now - proc.lastUsed >= idle * 1000) {
      stopProc(proc);
    } else {
      waiting = true;
    }
  }
  if (waiting) {
    scheduleSweep();
  }
}

export async function shutdown() {
  closing = true;
  if (sweepTimer !== null) {
    sweepTimer.cancel();
    sweepTimer = null;
  }
  // The served calls end before the processes are killed.
  relay.endCalls();
  for (const proc of procs) {
    for (const slot of proc.calls.values()) {
      slot.gone = true;
      wake(slot);
    }
    stopProc(proc);
  }
  // Whoever waits for a seat or a process is told now, before the wait for the exits.
  notify();
  while (procs.length > 0) {
    await change.promise;
  }
}

/** Says how a process ended, with its exit code and the tail of its stderr: at WARN when it failed (a code other than zero) or ended
 *  with a turn still open (no turn end was read for a call on it), at DEBUG when it ended well. */
function logExit(proc, exit) {
  let open = false;
  for (const slot of proc.calls.values()) {
    open = open || slot.ended !== true;
  }
  const failed = typeof exit.code === "number" && exit.code !== 0;
  const tail = proc.stderr.join("\n");
  const said = "cli_host: " + facts.pluginId() + ": the CLI process ended (" + (exit.why || "exited") + ", code " + exit.code + ")" +
    (open ? " with a turn still open" : "") + (tail === "" ? "" : "; stderr:\n" + tail);
  if (failed || open) {
    console.warn(said);
  } else {
    console.debug(said);
  }
}

export function onExit(exit) {
  const proc = byHandle.get(exit.process);
  if (proc === undefined) {
    return;
  }
  byHandle.delete(exit.process);
  const at = procs.indexOf(proc);
  if (at >= 0) {
    procs.splice(at, 1);
  }
  proc.dead = true;
  if (proc.unproven) {
    proc.proof.cancel();
    // A process that ended by itself before it proved anything did not load the mod.
    if (!proc.ending) {
      refuseMod(proc, "before its process ended");
    }
  }
  if (exit.why === "unread") {
    // The host could not read the exit: the process keeps its place in the quota until a reap reads it.
    unreadExits.add(exit.process);
    hold.markBroken(proc);
  }
  // The exit is said in the log before it is told, so whoever waits for the telling finds the line there.
  logExit(proc, exit);
  // What its agents wrote since the last total is filed before the process is forgotten.
  carry.processEnded(proc);
  // The process's relay key goes with it, and its exit is told once.
  relay.endProcess(proc);
  // The process's folder goes before its end is told, so whoever hears of the end finds nothing of it left.
  removeFolder(proc.folder);
  news.tell("process.ended", {
    plugin: facts.pluginId(),
    took: Math.max(0, Math.round((stamp() - proc.startedAt) / 1000)) + " s",
    why: exit.why || "exited",
  });
  if (proc.rpc) {
    // The requests written for the process itself are not waited for once it has exited.
    proc.rpc.forget(PROCESS_OWNER);
  }
  proc.exitCode = exit.code;
  proc.exitText = "the process ended (" + (exit.why || "exited") + ", code " + exit.code + ")";
  for (const slot of proc.calls.values()) {
    slot.gone = true;
    wake(slot);
  }
  notify();
}

/** The call @p call opens on @p proc: the slot its events are gathered in. */
export function openCall(proc, call) {
  const slot = { id: call, events: [], ended: false, gone: false, stopped: false, timedOut: false, failed: "", signal: reactor.deferred(), hosted: false, proc: proc };
  proc.calls.set(call, slot);
  return slot;
}

/** The interval between two notes of @p slot: the one the host's turn ask carried (config.ini [agents] heartbeat_note_ms). */
function heartbeatIntervalMs(slot) {
  const raw = typeof slot.heartbeatNoteMs === "number" ? slot.heartbeatNoteMs : 5000;
  return Math.max(1000, Math.min(60000, raw));
}

/** Sends a throttled heartbeat note for @p slot when it carries a host ask id. */
export function sendHeartbeat(slot, what, detail) {
  if (slot === undefined || slot === null || typeof slot.askId !== "string" || slot.askId === "") {
    return false;
  }
  const said = typeof what === "string" && what !== "" ? what : "activity";
  const now = stamp();
  const interval = heartbeatIntervalMs(slot);
  // A generic "line" fallback (such as an init line) must not throttle a more specific vendor heartbeat.
  if (slot.lastHeartbeatMs !== undefined && now - slot.lastHeartbeatMs < interval &&
      !(said !== "line" && slot.lastHeartbeatWhat === "line")) {
    return false;
  }
  slot.lastHeartbeatMs = now;
  slot.lastHeartbeatWhat = said;
  const note = {
    what: said,
    detail: typeof detail === "string" ? detail : "",
  };
  // The process the turn runs on, by the handle the host gave it, and whether it carries other calls too (a process whose
  // mode the vendor's host block says carries sessions, so every agent of the CLI shares it, or a second call open on it):
  // the host reads the process's counters by it.
  if (slot.proc !== undefined && slot.proc !== null && typeof slot.proc.handle === "string" && slot.proc.handle !== "") {
    const block = facts.hostBlock(facts.readFacts());
    const carriesSessions = block !== null && Array.isArray(block.carries) && block.carries.indexOf(slot.proc.mode) >= 0;
    note.process = slot.proc.handle;
    note.shared = carriesSessions || slot.proc.calls.size > 1;
  }
  reactor.op("turn.delta", { id: slot.askId, heartbeat: note });
  return true;
}

/** Reports a heartbeat note for @p call of @p proc when it carries a host ask id. */
export function touch(proc, call, what, detail) {
  const slot = proc.calls.get(call);
  if (slot !== undefined) {
    sendHeartbeat(slot, what || "activity", detail || "");
  }
}

/** Ends @p proc: its exit comes as process.exit. */
export function endProc(proc) {
  stopProc(proc);
}

/** Settles at the table's next change: a seat taken or given back, a process started or ended. A hold that waits for
 *  no one to ride looks again then. */
export function changed() {
  return change.promise;
}

export function riders() {
  let n = 0;
  for (const proc of procs) {
    n += proc.riders;
  }
  return n;
}

export async function endAll() {
  for (const proc of procs) {
    stopProc(proc);
  }
  // Whoever waits for a seat is told the processes are leaving.
  notify();
  while (procs.length > 0) {
    await change.promise;
  }
}

export function occupied() {
  return procs.length > 0 || unreadExits.size > 0 || riders() > 0;
}

export function loggedIn() {
  return procs.some(function (proc) {
    return proc.turnEnded === true && !proc.ending && !proc.dead && !proc.lost;
  });
}

export function closeCall(proc, call) {
  const closing = proc.calls.get(call);
  if (closing !== undefined && closing.ended && !closing.gone && !closing.stopped && !closing.timedOut && closing.failed === "") {
    // A turn on this process ran to its end with no failure: the CLI is logged in, as a live process's status says.
    proc.turnEnded = true;
  }
  proc.calls.delete(call);
  if (proc.calls.size === 0) {
    // The names of calls warned about are those of calls that may still send a late event; with none open they go.
    proc.warnedCalls.clear();
  }
}

/** The process and slot of the open call @p call, or nothing. */
export function findCall(call) {
  for (const proc of procs) {
    const slot = proc.calls.get(call);
    if (slot !== undefined) {
      return { proc: proc, slot: slot };
    }
  }
  return null;
}

/** Wakes whoever waits on @p slot to look at it again. */
export function wake(slot) {
  const old = slot.signal;
  slot.signal = reactor.deferred();
  old.resolve();
}

/** The most call names a process remembers having warned about. */
const WARNED_CALLS_KEPT = 256;

/** Remembers that the event for call @p named was warned about; answers whether it is the first time (and so to be said).
 *  A process that is sent events of ever new call names stops being warned about them past the bound. */
export function firstStray(proc, named) {
  if (proc.warnedCalls.has(named) || proc.warnedCalls.size >= WARNED_CALLS_KEPT) {
    return false;
  }
  proc.warnedCalls.add(named);
  return true;
}

/** Puts @p event in @p slot, the call's book: it is kept, a turn_end ends the call's turn, and whoever waits on the slot is woken. */
export function placeEvent(slot, event) {
  if (event !== null && typeof event === "object" && event.name === "heartbeat") {
    sendHeartbeat(slot, event.what, event.detail);
    return;
  }
  slot.events.push(event);
  if (typeof slot.onEvent === "function") {
    slot.onEvent(event);
  }
  if (event.name === "turn_end") {
    slot.ended = true;
  }
  wake(slot);
}

/** Files one event the vendor read to the call it names. */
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
    if (named === "" && !proc.warnedUnplaced) {
      proc.warnedUnplaced = true;
      console.warn("cli_host: an event (" + event.name + ") named no call and could not be placed; dropped");
    } else if (named !== "" && firstStray(proc, named)) {
      console.warn("cli_host: an event (" + event.name + ") for the call '" + named + "', which is not on the process; dropped");
    } else {
      console.debug("cli_host: an event (" + event.name + ") for the call '" + named + "', which is not on the process; dropped");
    }
    return;
  }
  placeEvent(slot, event);
}

function onLine(event) {
  // Every line the CLI prints is logged raw, so a turn that comes back empty shows the stream it was read from.
  console.trace("cli_host: " + facts.pluginId() + " " + (event.stream === "err" ? "stderr" : "stdout") + ": " + event.line);
  const proc = byHandle.get(event.process);
  if (proc === undefined) {
    console.debug("cli_host: a line of process " + event.process + ", which the table does not hold, was dropped");
    return;
  }
  if (event.stream === "err") {
    proc.stderr.push(event.line);
    if (proc.stderr.length > STDERR_KEPT) {
      proc.stderr.shift();
    }
    return;
  }
  keepStreamLine(proc.stream, event.line);
  if (rpc.forProcess(proc)) {
    // A JSON-RPC process's stdout is read by the session module's framing, never handed to the vendor line by line.
    return;
  }
  if (proc.loopback && loopback.onLine(proc, event.line)) {
    // The loopback mode reads its process's lines itself, through the vendor, and posts the requests a line asks for.
    return;
  }
  if (proc.host && carry.fileLine(proc, event.line, function (one) {
    fileEvent(proc, one);
  })) {
    return;
  }
  let read = null;
  try {
    read = facts.vendor().cliLine({ mode: proc.mode, state: proc.state, line: event.line });
  } catch (failure) {
    console.warn("cli_host: the vendor could not read a line: " + describe(failure));
    // A plugin that faults while the CLI's lines are read ends the session: the calls on the process fail, and the CLI is
    // stopped, so nothing of the session is left.
    for (const slot of proc.calls.values()) {
      if (slot.failed === "") {
        slot.failed = "the plugin of " + facts.pluginId() + " faulted reading the CLI's output: " + describe(failure);
      }
      wake(slot);
    }
    stopProc(proc);
    return;
  }
  if (read === null || typeof read !== "object") {
    for (const slot of proc.calls.values()) {
      sendHeartbeat(slot, "line", "");
    }
    return;
  }
  if (read.state !== undefined) {
    proc.state = read.state;
  }
  for (const one of Array.isArray(read.events) ? read.events : []) {
    fileEvent(proc, one);
  }
  for (const slot of proc.calls.values()) {
    sendHeartbeat(slot, "line", "");
  }
  try {
    writeLines(proc, read.stdin_lines);
  } catch (failure) {
    console.warn("cli_host: lines for a process were not written: " + describe(failure));
  }
}

reactor.on("process.line", function (event) {
  const proc = byHandle.get(event.process);
  if (proc !== undefined) {
    // A process that printed a line was started: a not_live answer for it later is its end, not a failed start.
    proc.heard = true;
  }
});

reactor.on("process.line", onLine);
reactor.on("process.exit", onExit);
// A reap that read an unread exit frees that process's place: it is no longer something of the plugin in use.
reactor.on("process.reaped", function (event) {
  for (const handle of Array.isArray(event.cleared) ? event.cleared : []) {
    unreadExits.delete(handle);
  }
});

/** The live process of the table whose host handle is @p handle, or null. */
export function procOfHandle(handle) {
  const found = byHandle.get(handle);
  return found === undefined ? null : found;
}

/**
 * Waits for a seat for @p spec within one clock, ended early by the caller's stop. @p input is {stop, isStopped, timeout_ms}:
 * `stop` a promise that settles when the call is stopped, `isStopped()` whether it has been, `timeout_ms` the clock of the wait.
 * @p opts is {fresh, recheck}: `fresh` is what the answer's outcome says of opened_fresh (a conversation's first open is
 * fresh), and `recheck` is "at_wait" (a seat that came as the stop did is given straight back and the answer is stopped) or
 * "after_held" (the seat is answered held and its caller looks at the stop). Answers {seat, outcome}: the held seat and a null
 * outcome, or a null seat and the outcome the wait ended with ("stopped", or "failed" when the clock ran out). A wait given up
 * abandons the seat loop and gives back a seat that came meanwhile. A refusal of the seat is thrown on.
 */
export async function awaitSeat(spec, input, opts) {
  const clock = reactor.timer(input.timeout_ms);
  const token = { gone: false };
  const seating = seat(spec, token);
  seating.catch(function () {});
  let first = null;
  try {
    first = await Promise.race([
      seating.then(function (held) {
        return { seat: held };
      }),
      input.stop.then(function () {
        return { stopped: true };
      }),
      clock.done.then(function () {
        return { timeout: true };
      }),
    ]);
  } finally {
    clock.cancel();
  }
  if (first.seat !== undefined && opts.recheck === "at_wait" && input.isStopped()) {
    // The seat came as the user's stop did: it is given straight back.
    leave(first.seat);
    first = { stopped: true };
  } else if (first.seat === undefined) {
    // The wait is given up: the seat loop ends and starts nothing; a seat that came meanwhile is given back.
    abandon(token);
    seating.then(function (held) {
      leave(held);
    }, function () {});
  }
  if (first.seat !== undefined) {
    return { seat: first.seat, outcome: null };
  }
  const words = first.stopped === true ? "stopped" : facts.prompt("cli_host.no_process_in_time");
  return {
    seat: null,
    outcome: { end: first.stopped === true ? "stopped" : "failed", error: words, events: [], stderr_tail: "", opened_fresh: opts.fresh === true },
  };
}
