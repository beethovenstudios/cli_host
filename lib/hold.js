// hold.js: the plugin's short commands and its holds. A status, usage or model-list command runs as a process.run when
// nothing of the plugin is live, and is answered from the live process (or owed until it ends) when something is; an
// install and a login hold the plugin's CLI alone; the kept folder is filled under an install's hold; a process whose
// exit was never read marks its label broken until a reap reads it.
//
// Contract (frozen; the rules are the hold module's own):
//
//   runCommand(use, program, args, opts)
//                        runs one short command of the vendor's program and answers a promise of
//                        {ran, owed, ended, from_process, logged_in, stdout, exit_code, error}.
//                          use      "status", "usage", "models", "version" or "check": what the command is for. Each use is owed at most
//                                   once per plugin; the newest ask's opts win.
//                          program  the program's file name as the grant names it (the facts' binary).
//                          args     the arguments, an array of strings.
//                          opts     {timeout_ms, env_set, env_unset, cwd, stdin_lines, whenOwed}. The first five are
//                                   process.run's own; the command names no label, so it counts against every label of
//                                   the plugin. Every run also carries the vendor's program setting as its hint and the
//                                   facts' env.keep as its env_keep. whenOwed(result), when given, is called once with an answer of the same
//                                   form when a command that was owed runs at last.
//                          ran          the command ran now and its run.done was read.
//                          owed         it did not run now (a process of the plugin is live, or the plugin is held) and
//                                       runs once the plugin is free.
//                          ended        an arriving agent or a hold ended the command (or, for a status, the user's
//                                       hold kept it from running): it gave no answer, and that is no failure of the
//                                       command. False for every other answer, a spawn that failed included.
//                          from_process a status answered from the live process instead of a run; logged_in is then
//                                       table.loggedIn().
//                          stdout, exit_code
//                                       the run's; "" and -1 when it did not run.
//                          error        the refusal's token when the run could not be made, "" otherwise.
//   gate(label)          null when a seat on `label` (a model, or "plugin") may be taken now; otherwise a promise that
//                        settles when it may (the hold ended, or a reap cleared the label's broken mark), or rejects with
//                        {error: "process_broken"} while the label stays broken. table.seat asks it before every look.
//   take(action)         holds the plugin's CLI alone for `action` ("install", "login" or "fill"): waits until
//                        table.riders() is 0, then ends every process of the plugin (table.endAll()), and answers a
//                        promise of the hold {action}.
//   release(held)        ends the hold `held`; the seats waiting at the gate go on.
//   held()               the action of the hold in force, or "" when there is none.
//   runApproved(action, installId, onWait)
//                        an install or an update the person said yes to ("install" or "update", the install id the
//                        installer offered): holds the plugin, runs installer.run with the id, awaits its install.done,
//                        fills the kept folder when the vendor has a fill plan (vendor.cliInstall), and answers a promise of
//                        {code, detail}: "installed" or "updated", or "install_failed" or "update_failed" with why. An
//                        update then, once the plugin is let go, runs update.afterUpdate: the version is read again, and
//                        after a clean update the model list and the status. While the hold waits it tells onWait(action).
//                        An update whose facts say update_beside_running takes no hold: the vendor's updater runs beside the running
//                        agents, which are neither waited for nor ended, and the kept folder is not filled. Any other update closes
//                        the gate to new agents while it waits for the riding ones.
//   login(onWait)        the registered login console: holds the plugin for at most login_hold_s, opens the console by its
//                        target (console.open {target: "login"}, the program setting as the hint) once login_cooldown_s has
//                        passed since the plugin's last login, and answers a promise of {code, detail}: "login_finished",
//                        "login_failed", "login_hold_ended" or "not_installed". A refusal of the engine is thrown as
//                        {error: token}. While the hold waits it tells onWait("login"). A second argument {wait_turn: true} is handed to
//                        console.open as its own member (the open waits for its turn at the console instead of being refused as busy);
//                        a console that ends "failed" answers {code: "login_failed", detail: "no terminal could be opened for the login"}.
//   lastLogin()          when this plugin's last login console opened, on the host clock in milliseconds, or null when none did.
//   keptFields()         what every start request carries of the plugin's kept folder: {kept_dir, kept_ready}, as
//                        folder.kept answers them, for a vendor whose facts say its program uses the kept folder
//                        (kept_folder: true); {} for any other vendor (folder.kept makes the folder, so a vendor that
//                        never uses it is not made one) and when the plugin has no kept folder.
//   markBroken(proc)     the table was told process.exit {why: "unread"} for `proc`: its label is broken until a reap
//                        reads the exit. Told once as the news process.broken {plugin, model, process}, process being
//                        the handle of the process whose exit was never read.
//   reap()               reads again the exit of every process of the plugin whose exit was never read (process.reap)
//                        and answers a promise of {cleared}: the handles whose exit the reap read.
//
// Calls the library makes into the hold module go through these exports only.
//
// The rules, as the module keeps them:
//
//   One command at a time. Two programs of one CLI never run together: a command waits for the one that runs to end.
//   A status asked while anything of the plugin is in use (table.occupied(): a live process, an exit not yet read, a
//   held seat) is the process's own answer and starts nothing; a status asked while the plugin is held answers that it
//   did not run. A usage or model-list command asked then is owed: one mark for each use, the newest ask's program,
//   arguments, options and whenOwed replacing the older's, and it runs once the plugin is free (no process, no unread
//   exit, no hold, no command), which is looked at each time a process's exit is told, a reap reads an exit, a hold is
//   let go or a command ends.
//
//   A command an arriving agent ended (its run.done says ended_by "preempted": the host ends a run when a process of
//   the plugin starts) or a hold ended (the hold kills it, process.kill on the run) reads as not answered: it did not
//   run, and its answer says ended, so its caller never takes it for a command that failed to start. A usage or model-list command that was owed is then owed again and runs when the plugin is next free; one that
//   was asked directly, and a status, are tried again at the next ask. Each is told once at INFO.
//
//   A hold waits until no agent rides the plugin (table.riders(): a kept conversation's seat between its turns counts)
//   and no other hold has it, saying once that it waits (news process.waiting, and the caller's onWait). It then begins:
//   from that moment every seat waits at the gate, the command that runs is ended and every process of the plugin is
//   ended with its exit told (table.endAll()). The wait looks again at each change of the table (table.changed(): a seat
//   given back, a process leaving or gone) and at each change of this module's own (a hold let go, a command ended, an
//   exit told).
//
//   A login's hold ends after login_hold_s on the host clock, or when its window closes, whichever is first, and the
//   login is answered then: a window that closed is a login that finished ("login_finished"), and a hold whose time ran out
//   with the window still open is "login_hold_ended" at once; a window that closes after that tells nothing more. A
//   login within login_cooldown_s of the plugin's last opened console opens none.
//
//   The kept folder is filled only under the install's own live hold, for a vendor whose facts say its program uses the
//   kept folder and whose translator has an install step (cliInstall): the step's files are written to the kept folder
//   and its program runs there once (process.run with cwd "kept" and fill_kept, the install id the installer ran), to
//   its end. The host takes the ready mark off before the step and puts it back only after a clean exit.
//
//   A process whose exit the host could not read keeps its label broken: told once (news process.broken), every seat
//   on the label is refused, until a reap reads the exit. On a plugin whose quota is the plugin's (not one per model)
//   an unread exit holds the plugin's one place, so every label is broken with it.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as news from "./news.js";
import * as table from "./table.js";
import * as plans from "./plans.js";
import * as updates from "./update.js";
import * as programState from "./program_state.js";

/** The hold in force, or null: {action, expired, released, free, timer}. `free` settles when the hold is let go. */
let current = null;

/** The gate an update that waits for the riding agents closed to every new seat, or null when none is closed. */
let closing = null;

/** Opens the gate a waiting update closed: the seats kept at it look again. */
function openGate() {
  if (closing !== null) {
    const gone = closing;
    closing = null;
    gone.resolve();
  }
}

/** The command that runs now, or null: {use, id, endedBy, ended}. `endedBy` names the hold that killed it ("" for none);
 *  `ended` settles once its run.done was read. */
let running = null;

/** The owed commands, one for each use: {program, args, opts, whenOwed}, the newest ask's. */
const owed = new Map();

/** Whether the owed commands are being run now. */
let draining = false;

/** The processes whose exit the host told "unread" and no reap has read since: handle -> label. */
const broken = new Map();

/** When the plugin's last login console opened, on the host clock; null before the first. */
let lastLoginAt = null;

/** Settled and replaced at each change of this module: a hold let go, a command ended, an exit told or read. */
let changes = reactor.deferred();

/** The members of @p opts process.run takes as they are. */
const RUN_FIELDS = ["env_set", "env_unset", "cwd", "stdin_lines"];

/** What a use is called in a line of the log. */
const USE_WORDS = { status: "status", usage: "usage", models: "model list", version: "version", check: "update check", install: "install step" };

/** The words of @p use in a line of the log. */
function useWords(use) {
  return typeof USE_WORDS[use] === "string" ? USE_WORDS[use] : String(use);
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

function text(value) {
  return typeof value === "string" ? value : "";
}

function strings(value) {
  return Array.isArray(value) ? value.filter(function (one) {
    return typeof one === "string";
  }) : [];
}

function notify() {
  const old = changes;
  changes = reactor.deferred();
  old.resolve();
}

/** What a command that did not run answers. */
function notRun(error) {
  return { ran: false, owed: false, ended: false, from_process: false, logged_in: false, stdout: "", exit_code: -1, error: error };
}

/** What a status asked while the user's install or login holds the plugin answers: the hold kept it from running. */
function heldBack() {
  return { ran: false, owed: false, ended: true, from_process: false, logged_in: false, stdout: "", exit_code: -1, error: "" };
}

/** What an ask whose command is owed answers. */
function owedAnswer() {
  return { ran: false, owed: true, ended: false, from_process: false, logged_in: false, stdout: "", exit_code: -1, error: "" };
}

/** The vendor's facts, or {} when they cannot be read (the ask that needs them then fails on its own terms). */
function vendorFacts() {
  try {
    return facts.readFacts();
  } catch (failure) {
    console.warn("cli_host: the facts of " + facts.pluginId() + " could not be read: " + describe(failure));
    return {};
  }
}

/**
 * What every run of the vendor's program carries beside its own members: the vendor's program setting as the hint the
 * host finds the program by (as the probe's process.locate does, so a command runs the program the routes were judged
 * on), and the names the facts keep out of the host's secret-name scrub (env.keep; the host never keeps a credential
 * name or a name the run unsets). Each is left out when there is none.
 */
function programFields(vf) {
  const out = {};
  const hint = text(facts.config().program);
  if (hint !== "") {
    out.hint = hint;
  }
  const keep = strings(vf.env !== null && typeof vf.env === "object" ? vf.env.keep : []).filter(function (name) {
    return name !== "";
  });
  if (keep.length > 0) {
    out.env_keep = keep;
  }
  return out;
}

/** Whether the plugin's quota counts each model apart: only then does an unread exit hold back its own label alone. */
function perModel() {
  return facts.processBlock().per === "model";
}

/** Whether a seat on @p label is refused for an exit never read. */
function brokenFor(label) {
  if (broken.size === 0) {
    return false;
  }
  if (!perModel()) {
    return true;
  }
  for (const one of broken.values()) {
    if (one === label) {
      return true;
    }
  }
  return false;
}

/** Whether nothing of the plugin is in use and nothing holds it: an owed command may run. */
function free() {
  return current === null && !table.occupied();
}

/** Marks @p use owed with the ask @p entry: the newest ask's program, arguments and options win, and its whenOwed when it
 *  gives one. */
function owe(use, entry) {
  const had = owed.get(use);
  owed.set(use, {
    program: entry.program,
    args: entry.args,
    opts: entry.opts,
    whenOwed: entry.whenOwed !== null ? entry.whenOwed : had !== undefined ? had.whenOwed : null,
  });
}

/** Runs the command of @p entry for @p use now, to its run.done. @p wasOwed: the command runs for an ask that was told it
 *  is owed, and hands its answer to that ask's whenOwed. */
async function runNow(use, entry, wasOwed) {
  const given = entry.opts;
  const request = {
    program: entry.program,
    args: entry.args,
    // The command's own bound, else the call clock of the library's settings.
    timeout_ms: typeof given.timeout_ms === "number" && given.timeout_ms >= 1
      ? Math.floor(given.timeout_ms)
      : Math.max(1, facts.setting("call_timeout_s")) * 1000,
  };
  Object.assign(request, programFields(vendorFacts()));
  for (const field of RUN_FIELDS) {
    if (given[field] !== undefined) {
      request[field] = given[field];
    }
  }
  let id = "";
  try {
    id = reactor.op("process.run", request).id;
  } catch (failure) {
    return notRun(describe(failure));
  }
  const mine = { use: use, id: id, endedBy: "", ended: reactor.deferred() };
  running = mine;
  const done = await reactor.awaitEvent(id);
  running = null;
  mine.ended.resolve();
  notify();
  const said = done !== null && typeof done === "object" ? done : {};
  // An arriving agent (the host ended the run for a process of the plugin) or a hold ended the command: it gave no answer.
  const byAgent = said.ended_by === "preempted";
  const ended = byAgent || mine.endedBy !== "";
  const answer = {
    ran: said.ran === true && !ended,
    owed: false,
    ended: ended,
    from_process: false,
    logged_in: false,
    stdout: ended ? "" : text(said.stdout),
    exit_code: !ended && typeof said.exit_code === "number" ? said.exit_code : -1,
    error: "",
  };
  // A usage command or model list that was owed and was ended is owed again: it runs when the plugin is next free,
  // whoever asked for it. A newer ask that came meanwhile keeps its own.
  const owedAgain = ended && use !== "status" && wasOwed;
  if (owedAgain) {
    if (!owed.has(use)) {
      owed.set(use, entry);
    }
    answer.owed = true;
  }
  if (ended) {
    const who = byAgent ? "an agent" : "the user's " + mine.endedBy;
    const when = owedAgain
      ? byAgent ? "it runs again when the agent's process ends" : "it runs again once the CLI is let go"
      : "it is tried again at the next load";
    console.log("cli_host: the " + useWords(use) + " command of " + facts.pluginId() + " was ended because " + who +
                " needed the CLI; " + when);
  }
  if (wasOwed && answer.ran && typeof entry.whenOwed === "function") {
    try {
      entry.whenOwed(answer);
    } catch (failure) {
      console.warn("cli_host: the answer of an owed " + useWords(use) + " command of " + facts.pluginId() +
                   " was not taken: " + describe(failure));
    }
  }
  drainOwed();
  return answer;
}

/** Runs the owed commands, one after another, while the plugin is free. */
async function drainOwed() {
  if (draining) {
    return;
  }
  draining = true;
  try {
    for (;;) {
      if (owed.size === 0 || !free()) {
        return;
      }
      if (running !== null) {
        await changes.promise;
        continue;
      }
      // Taking the mark and beginning its run are one step: an ask that comes once it has begun waits for it.
      const next = owed.entries().next().value;
      owed.delete(next[0]);
      await runNow(next[0], next[1], true);
    }
  } finally {
    draining = false;
  }
}

/** Something of the plugin was freed (an exit told or read, a hold let go): whoever waits looks again, after the table's
 *  own handlers of the same event have run. */
function freed() {
  Promise.resolve().then(function () {
    notify();
    drainOwed();
  });
}

export async function runCommand(use, program, args, opts) {
  const given = opts !== null && typeof opts === "object" ? opts : {};
  const entry = {
    program: text(program),
    args: strings(args),
    opts: given,
    whenOwed: typeof given.whenOwed === "function" ? given.whenOwed : null,
  };
  for (;;) {
    const live = table.occupied();
    if (use === "status") {
      // The status of a running CLI is the process's own: it is installed, and its login holds once a turn on it has
      // ended without an error. Nothing is started beside it, and nothing is asked while the user's install or login
      // holds the plugin.
      if (live) {
        return {
          ran: false,
          owed: false,
          ended: false,
          from_process: true,
          logged_in: table.loggedIn(),
          stdout: "",
          exit_code: -1,
          error: "",
        };
      }
      if (current !== null) {
        return heldBack();
      }
    } else if (live || current !== null) {
      // The usage command and the model list are owed: one mark each, run when the plugin is free.
      owe(use, entry);
      return owedAnswer();
    } else if (owed.has(use)) {
      // The plugin is free and a command of this use is owed and not begun: this ask adds its own program, arguments and
      // options, which that command then runs with.
      owe(use, entry);
      drainOwed();
      return owedAnswer();
    }
    if (running === null) {
      break;
    }
    await changes.promise;
  }
  return runNow(use, entry, false);
}

export function gate(label) {
  // A label whose last process's exit was never read refuses every seat until a reap reads it.
  if (brokenFor(label)) {
    return Promise.reject({ error: "process_broken" });
  }
  // The user's install or login holds the plugin: no agent joins it until the hold is let go.
  if (current !== null) {
    return current.free.promise;
  }
  // An update that waits for the agents riding the plugin has closed the gate to every new seat: it begins the moment the riders
  // end, and the seats waiting here go on when its hold is let go.
  if (closing !== null) {
    return closing.promise;
  }
  return null;
}

/** Ends the command that runs, for the hold @p action, and waits for its run.done. */
async function endCommand(action) {
  const one = running;
  if (one === null) {
    return;
  }
  // The hold never waits for the command to finish its work: it is ended now, and only its end is waited for.
  one.endedBy = action;
  try {
    reactor.op("process.kill", { process: one.id });
  } catch (failure) {
    console.debug("cli_host: the " + useWords(one.use) + " command of " + facts.pluginId() + " could not be ended: " +
                  describe(failure));
  }
  await one.ended.promise;
}

/**
 * Holds the plugin alone for @p action: waits until no agent rides it and no other hold has it, telling once that it
 * waits (on the bus, and to @p onWait when given), then ends the command that runs and every process of the plugin.
 * Answers the hold, or null when @p stop (a promise, or null) settled first.
 */
async function holdAlone(action, onWait, stop, closeGate) {
  let told = false;
  let stopped = false;
  if (stop !== null) {
    stop.then(function () {
      stopped = true;
      notify();
    });
  }
  for (;;) {
    if (stopped) {
      openGate();
      return null;
    }
    if (current === null && table.riders() === 0) {
      break;
    }
    if (!told) {
      told = true;
      if (closeGate === true && closing === null) {
        closing = reactor.deferred();
      }
      news.tell("process.waiting", { plugin: facts.pluginId(), action: action });
      if (onWait !== null) {
        onWait(action);
      }
    }
    await Promise.race([table.changed(), changes.promise]);
  }
  // The hold begins: no agent joins the plugin from here (the gate holds every seat), and nothing of it runs while the
  // hold lives. The command is ended, and each process is ended with its exit told.
  const mine = { action: action, expired: false, released: false, free: reactor.deferred(), timer: null };
  current = mine;
  // The seats the closed gate kept wait on the hold's own end from here.
  openGate();
  await endCommand(action);
  await table.endAll();
  return mine;
}

export function take(action) {
  return holdAlone(text(action), null, null, false);
}

export function release(held) {
  if (held === null || typeof held !== "object" || held.released === true) {
    return;
  }
  held.released = true;
  if (held.timer !== null && held.timer !== undefined) {
    held.timer.cancel();
    held.timer = null;
  }
  if (current === held) {
    current = null;
  }
  if (held.free !== undefined) {
    held.free.resolve();
  }
  notify();
  // An owed command runs once nothing holds or rides the plugin.
  drainOwed();
}

export function held() {
  return current === null ? "" : current.action;
}

/**
 * Fills the plugin's kept folder under @p held, the install's own live hold, with the install step of the vendor's
 * translator, run as the fill of the install @p installId. A vendor whose program does not use the kept folder, or whose
 * translator has no install step, has nothing run for it.
 */
async function fillKept(held, installId) {
  const vf = vendorFacts();
  const vendor = facts.vendor();
  if (vf.kept_folder !== true || vendor === null || typeof vendor !== "object" || typeof vendor.cliInstall !== "function") {
    return;
  }
  // The hold proves the plugin is alone: only a live hold the user's install took is that proof.
  if (current !== held || (held.action !== "install" && held.action !== "update") || held.expired) {
    console.warn("cli_host: the kept folder of " + facts.pluginId() + " is filled only while its own install or update holds it; " +
                 "nothing was run");
    return;
  }
  let kept = "";
  try {
    kept = text(reactor.op("folder.kept", {}).path);
  } catch (failure) {
    console.warn("cli_host: no folder could be kept for " + facts.pluginId() + ", so its install step was not asked: " +
                 describe(failure));
    return;
  }
  const request = {
    mode: "install",
    dir: kept,
    working_dir: kept,
    kept_dir: kept,
    call_timeout_s: facts.setting("call_timeout_s"),
  };
  let plan = null;
  try {
    plan = vendor.cliInstall({ mode: "install", request: request });
  } catch (failure) {
    console.log("cli_host: the install step of " + facts.pluginId() + " ran nothing: " + describe(failure));
    return;
  }
  if (plan === null || typeof plan !== "object" || !Array.isArray(plan.args)) {
    // A translator whose install step plans nothing has nothing to put in the folder.
    console.log("cli_host: the install step of " + facts.pluginId() + " ran nothing: it planned no command");
    return;
  }
  try {
    for (const file of Array.isArray(plan.files) ? plan.files : []) {
      const write = { folder: "kept", path: text(file.path) };
      if (file.from !== undefined) {
        write.from = file.from;
      } else {
        write.text = text(file.text);
      }
      reactor.op("folder.write", write);
    }
  } catch (failure) {
    console.warn("cli_host: a file of the install step of " + facts.pluginId() + " could not be written to its kept " +
                 "folder; nothing was run: " + describe(failure));
    return;
  }
  const unset = strings(plan.env_unset);
  for (const name of facts.envUnset()) {
    if (unset.indexOf(name) < 0) {
      unset.push(name);
    }
  }
  const run = Object.assign(programFields(vf), {
    program: text(vf.binary),
    args: strings(plan.args),
    cwd: "kept",
    fill_kept: installId,
    env_set: plan.env_set !== null && typeof plan.env_set === "object" ? plan.env_set : {},
    env_unset: unset,
    stdin_lines: strings(plan.stdin_lines),
    // The install step runs once, to its end, within the bound of one call.
    timeout_ms: Math.max(1, facts.setting("call_timeout_s")) * 1000,
  });
  let id = "";
  try {
    id = reactor.op("process.run", run).id;
  } catch (failure) {
    console.warn("cli_host: the install step of " + facts.pluginId() + " could not be run: " + describe(failure));
    return;
  }
  const mine = { use: "install", id: id, endedBy: "", ended: reactor.deferred() };
  running = mine;
  const done = await reactor.awaitEvent(id);
  running = null;
  mine.ended.resolve();
  notify();
  const said = done !== null && typeof done === "object" ? done : {};
  if (said.kept_ready === true) {
    console.log("cli_host: the install step of " + facts.pluginId() + " filled its kept folder " + kept);
  } else {
    console.warn("cli_host: the install step of " + facts.pluginId() + " ended " + text(said.ended_by) + " (exit code " +
                 said.exit_code + "); its kept folder may be incomplete");
  }
}

/** The codes an install and an update answer: the clean end and the failure. */
const OUTCOMES = {
  install: { ok: "installed", failed: "install_failed" },
  update: { ok: "updated", failed: "update_failed" },
};

/**
 * Runs the approved install or update @p installId: holds the plugin alone for @p action ("install" or "update"), runs the
 * installer with the id, awaits its install.done and fills the kept folder after a clean end. An update then reads the
 * version, the model list and the status once the plugin is let go, before it answers. @p onWait, when given, is told the
 * action once while the hold waits for the plugin to be free. Answers a promise of {code, detail}: installed or updated,
 * or install_failed or update_failed with why.
 */
export async function runApproved(action, installId, onWait) {
  const codes = OUTCOMES[action];
  // An update the vendor's updater runs beside running instances (the facts' update_beside_running) takes no hold: it neither
  // waits for an agent nor ends one, and the agents riding the program keep the version they run.
  const beside = action === "update" && vendorFacts().update_beside_running === true;
  // Otherwise the installer replaces the program a running process executes: the plugin is held alone first, which waits until
  // its process carries no one and ends it. No agent joins the plugin until the installer is done.
  const mine = beside ? null : await holdAlone(action, typeof onWait === "function" ? onWait : null, null, action === "update");
  try {
    // An update that runs beside the agents says so to the host, which would otherwise refuse a command while a process of the plugin lives.
    reactor.op("installer.run", beside ? { install_id: installId, beside_running: true } : { install_id: installId });
  } catch (failure) {
    release(mine);
    return { code: codes.failed, detail: describe(failure) };
  }
  // Nothing stops an installer once it runs, and it may be replacing the program a process would run: the plugin stays
  // held until its install.done.
  const outcome = await finishInstall(mine, installId, codes);
  if (action === "update") {
    await updates.afterUpdate(outcome.code === codes.ok);
  }
  return outcome;
}

/**
 * Waits for the end of the install @p id that runs under the hold @p mine, fills the kept folder when it ended well, and
 * lets the plugin go; answers the install's outcome {code, detail}.
 */
async function finishInstall(mine, id, codes) {
  try {
    const done = await reactor.awaitEvent(id);
    const said = done !== null && typeof done === "object" ? done : {};
    if (said.ok !== true) {
      const why = text(said.detail);
      return { code: codes.failed, detail: why !== "" ? why : "the installer ended with code " + said.exit_code };
    }
    // Still holding the plugin alone, the plugin's own install step fills the folder Beethoven keeps for it, which every
    // later start reuses.
    if (mine !== null) {
      await fillKept(mine, id);
    }
    return { code: codes.ok, detail: "" };
  } catch (failure) {
    console.warn("cli_host: the install of " + facts.pluginId() + " could not be finished: " + describe(failure));
    return { code: codes.failed, detail: describe(failure) };
  } finally {
    // The installer has really ended: the next status looks for the program again.
    programState.clear();
    // The plugin is let go before the answer is told, so whoever reloads on it finds it free.
    release(mine);
  }
}

/** How a login's console ended, by the event's `ended` value: what the login is answered. A value not named here (an unwatched console) is a finished login. */
const loginEnds = {
  exited: function (event) {
    return event.code === 0 ? { code: "login_finished", detail: "" } : { code: "login_failed", detail: "the login ended with code " + event.code };
  },
  failed: function () {
    return { code: "login_failed", detail: "no terminal could be opened for the login" };
  },
  closed: function () {
    return { code: "login_failed", detail: "the login's tab was closed before it ended" };
  },
};

/**
 * Opens the registered login console: holds the plugin alone for at most login_hold_s, opens it by its target (the engine
 * resolves the program and the arguments the manifest registered; the program setting is only a place to look for it) once
 * login_cooldown_s has passed since the plugin's last login, and answers a promise of {code, detail}: "login_finished",
 * "login_failed", "login_hold_ended" or "not_installed". A refusal of the engine (console_busy, unregistered_target ...) is
 * thrown as {error: token}. @p onWait is told "login" once while the hold waits for the plugin to be free.
 */
export async function login(onWait, options) {
  const cooling = cooldownWords();
  if (cooling !== "") {
    return { code: "login_failed", detail: cooling };
  }
  // The login is the CLI's own console, which the user types into and no agent's session can be: the plugin is held
  // alone until the console's window is closed, or until the hold's time (login_hold_s) runs out.
  const mine = await holdAlone("login", typeof onWait === "function" ? onWait : null, null);
  try {
    // The cooldown is looked at again: another login may have opened its console while this one waited.
    const late = cooldownWords();
    if (late !== "") {
      return { code: "login_failed", detail: late };
    }
    const open = { target: "login" };
    const hint = text(facts.config().program);
    if (hint !== "") {
      open.hint = hint;
    }
    // A login that waits for its turn at the console (one the person said yes to at start) takes the place when the console ahead of it returns.
    if (options !== null && typeof options === "object" && options.wait_turn === true) {
      open.wait_turn = true;
    }
    let opened = null;
    try {
      opened = reactor.op("console.open", open);
    } catch (failure) {
      // The host's backstop: the grant names the program and the machine has none.
      if (failure !== null && typeof failure === "object" && failure.error === "program_not_found") {
        return { code: "not_installed", detail: text(vendorFacts().binary) + " is not installed" };
      }
      throw failure;
    }
    lastLoginAt = reactor.now();
    if (opened.waiting === true) {
      console.log("cli_host: the login of " + facts.pluginId() + " waits for the console ahead of it to return");
    }
    // The user is fixing the account: what was learned of its plans no longer holds.
    plans.learn("forget");
    // A login window may stay open for good: the hold on the plugin ends after login_hold_s and the agents parked behind
    // it go on. Whichever comes first is the answer: the window's close or the hold's end; a window that closes after the
    // hold ended tells nothing more.
    const expired = armLoginHold(mine);
    let closing = null;
    const ends = [reactor.awaitEvent(text(opened.console_id)).then(function (event) {
      closing = event;
      return "closed";
    })];
    if (expired !== null) {
      ends.push(expired.then(function () {
        return "expired";
      }));
    }
    const first = await Promise.race(ends);
    if (first === "closed") {
      const ended = closing !== null && typeof closing === "object" ? text(closing.ended) : "";
      return Object.hasOwn(loginEnds, ended) ? loginEnds[ended](closing) : { code: "login_finished", detail: "" };
    }
    return { code: "login_hold_ended", detail: "the login hold's time ran out and the window did not close" };
  } finally {
    // The plugin is let go before the answer is told, so whoever reloads on it finds it free; a hold whose time ran out
    // was let go already.
    release(mine);
  }
}

/** When this plugin's last login console was opened, on the host clock in milliseconds, or null when none was. */
export function lastLogin() {
  return lastLoginAt;
}

/** Sets the timer that ends the login hold @p mine after login_hold_s: the plugin is let go and told once at INFO.
 *  Answers a promise that settles when the hold's time runs out (it never settles for a hold let go first), or null
 *  when the host refuses a timer, which leaves the hold to the window's close. */
function armLoginHold(mine) {
  const holdS = Math.max(1, facts.setting("login_hold_s"));
  let clock = null;
  try {
    clock = reactor.timer(holdS * 1000);
  } catch (failure) {
    console.warn("cli_host: the login hold of " + facts.pluginId() + " has no timer and lasts until its window " +
                 "closes: " + describe(failure));
    return null;
  }
  const ranOut = reactor.deferred();
  mine.timer = clock;
  clock.done.then(function (event) {
    if (event === null || mine.released) {
      return;
    }
    mine.timer = null;
    mine.expired = true;
    console.log("cli_host: the login hold of " + facts.pluginId() + " ended because its time ran out; agents may use " +
                "the CLI again");
    release(mine);
    ranOut.resolve();
  });
  return ranOut.promise;
}

/** Why a login now opens no console (the plugin's last one opened within login_cooldown_s), or "" when it may. */
function cooldownWords() {
  if (lastLoginAt === null) {
    return "";
  }
  const cooldownS = Math.max(0, facts.setting("login_cooldown_s"));
  const since = reactor.now() - lastLoginAt;
  if (since >= cooldownS * 1000) {
    return "";
  }
  return "a login console of " + facts.pluginId() + " opened " + Math.floor(since / 1000) + " s ago; another opens " +
         "once " + cooldownS + " s have passed";
}

export function keptFields() {
  // Only a vendor whose facts say its program uses the kept folder is told where it is: asking makes the folder.
  if (facts.readFacts().kept_folder !== true) {
    return {};
  }
  try {
    const kept = reactor.op("folder.kept", {});
    return { kept_dir: text(kept.path), kept_ready: kept.ready === true };
  } catch (failure) {
    console.debug("cli_host: the kept folder of " + facts.pluginId() + " could not be named: " + describe(failure));
    return {};
  }
}

/** The label table.js gives a process started for no model (labelOf): a process under it has no model to name. */
const LABEL_OF_NO_MODEL = "plugin";

export function markBroken(proc) {
  if (proc === null || typeof proc !== "object") {
    return;
  }
  const label = text(proc.label) !== "" ? proc.label : "plugin";
  const already = brokenFor(label);
  broken.set(proc.handle, label);
  // Told once: the CLI is off until a reap reads the exit, which Beethoven's next load or the plugin's reload asks for.
  if (!already) {
    // The sentence names the model when the process was started for one: the packs' `_model` variant of it. A process
    // started for none carries table.js's own label for that, which is no model, so it is told the bare sentence.
    const fields = { plugin: facts.pluginId(), process: text(proc.handle) };
    const known = text(proc.label) !== "" && proc.label !== LABEL_OF_NO_MODEL;
    if (known) {
      fields.model = label;
    }
    news.tell("process.broken", fields, known ? "_model" : undefined);
  }
}

export async function reap() {
  if (broken.size === 0) {
    return { cleared: [] };
  }
  let id = "";
  try {
    id = reactor.op("process.reap", {}).id;
  } catch (failure) {
    console.debug("cli_host: the unread exits of " + facts.pluginId() + " could not be read again: " + describe(failure));
    return { cleared: [] };
  }
  const done = await reactor.awaitEvent(id);
  const cleared = strings(done !== null && typeof done === "object" ? done.cleared : []);
  for (const handle of cleared) {
    broken.delete(handle);
  }
  if (broken.size > 0) {
    console.error("cli_host: a process of " + facts.pluginId() + " still did not report its exit; its CLI stays off " +
                  "until Beethoven is restarted");
  }
  if (cleared.length > 0) {
    freed();
  }
  return { cleared: cleared };
}

// The end of a process frees the plugin: a hold that waits looks again, and an owed command may run.
reactor.on("process.exit", freed);
