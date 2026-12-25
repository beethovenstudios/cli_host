// update.js: what the plugin knows of its CLI's version and of updating it. The installed version, whether the vendor
// offers an update, the update command the user is shown, and what is read again once an update has run.
//
// Contract (frozen; the rules are the update module's own):
//
//   version()            the installed program's version as the last read gave it, "" before one (a new VM forgets it).
//   readVersion()        runs the vendor's version command (the facts' version_args, through hold.runCommand "version"),
//                        keeps what the vendor's cliVersion({stdout}) answers as {version}, and answers a promise of the
//                        version, "" when the facts name no version command, the command did not run or printed nothing
//                        cliVersion reads (told once at WARN, naming the command). The version is read at every load and
//                        after every update. Told at INFO when it differs from the one before (the old and the new
//                        one); told at WARN, and offered as the account's notice, when the installed major version is not
//                        the facts' recorded_version's.
//   available()          whether an update is offered: the manifest registered an `update` target and the vendor's program is
//                        installed.
//   notice()             the {key, fill} parts the account's notice gains when the installed major version is not the
//                        recorded one (the fill names both), [] otherwise.
//   afterUpdate()        what follows an update once the plugin is let go, clean or not: the version is read; after a
//                        clean update the model list is read (probe.readModelList) and then the status command; after a
//                        failed one the list there was stays and the status is not read again.
//
//   atLoad()             what the routes ask of a load leads to, once in a VM's life, after the routes answer was sent: the
//                        model list is read at once, or after the update when one runs at load, and whether an update is due
//                        and approved: an approved command runs at once, any other is one question to the person (the
//                        installer's `installer.ask`), and a yes runs it in the same load: at once when the vendor's facts say the
//                        updater runs beside running instances (update_beside_running), otherwise under the plugin's hold, which
//                        waits for the agents riding the CLI and lets none join.
//
// Calls the library makes into the update module go through these exports only.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as hold from "./hold.js";
import * as probe from "./probe.js";
import * as targets from "./targets.js";
import * as table from "./table.js";

/** The installed version as the last read gave it. */
let installed = "";

/** Whether a version that could not be read was told already; told once per VM. */
let toldUnreadable = false;

function text(value) {
  return typeof value === "string" ? value : "";
}

function strings(value) {
  return Array.isArray(value) ? value.filter(function (one) {
    return typeof one === "string";
  }) : [];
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

/** The leading whole number of a version ("2.0.1" is 2), or -1 when it has none. */
function majorOf(version) {
  const found = /^\s*v?(\d+)/.exec(text(version));
  return found === null ? -1 : parseInt(found[1], 10);
}

/** The vendor's facts, or {} when they cannot be read. */
function vendorFacts() {
  try {
    return facts.readFacts();
  } catch (failure) {
    console.warn("cli_host: the facts of " + facts.pluginId() + " could not be read: " + describe(failure));
    return {};
  }
}

/** Keeps the version the vendor's cliVersion reads of the version command's answer @p said, told when it changed. */
function take(said, args) {
  const vendor = facts.vendor();
  let version = "";
  if (vendor !== null && typeof vendor === "object" && typeof vendor.cliVersion === "function") {
    try {
      const read = vendor.cliVersion({ stdout: text(said.stdout), exit_code: typeof said.exit_code === "number" ? said.exit_code : -1 });
      version = read !== null && typeof read === "object" ? text(read.version) : "";
    } catch (failure) {
      console.debug("cli_host: the cliVersion of " + facts.pluginId() + " threw: " + describe(failure));
    }
  }
  if (version === "") {
    if (!toldUnreadable) {
      toldUnreadable = true;
      console.warn("cli_host: the version of " + facts.pluginId() + " could not be read from what `" +
                   text(vendorFacts().binary) + " " + args.join(" ") + "` printed");
    }
    return;
  }
  if (installed !== "" && installed !== version) {
    console.log("cli_host: the version of " + facts.pluginId() + " changed from " + installed + " to " + version);
  }
  installed = version;
  table.knowVersion(version);
  const recorded = text(vendorFacts().recorded_version);
  if (recorded !== "" && majorOf(version) >= 0 && majorOf(recorded) >= 0 && majorOf(version) !== majorOf(recorded)) {
    console.warn("cli_host: " + facts.pluginId() + " is at version " + version + " and its facts were recorded on " +
                 recorded + "; a live run on each route is the check that they still hold");
  }
}

export function version() {
  return installed;
}

export async function readVersion() {
  const vf = vendorFacts();
  const args = strings(vf.version_args);
  if (args.length === 0) {
    return installed;
  }
  const said = await hold.runCommand("version", text(vf.binary), args, {
    whenOwed: function (late) {
      take(late, args);
    },
  });
  if (said.owed || said.ended) {
    return installed;
  }
  if (said.error !== "" || !said.ran) {
    console.warn("cli_host: the version command of " + facts.pluginId() + " could not be run" +
                 (said.error !== "" ? " (" + said.error + ")" : ""));
    return installed;
  }
  take(said, args);
  return installed;
}

/** Where the vendor's program is, or "" when it is nowhere. */
function located(vf) {
  try {
    return text(reactor.op("process.locate", { program: text(vf.binary), hint: text(facts.config().program) }).path);
  } catch (failure) {
    console.debug("cli_host: the program of " + facts.pluginId() + " could not be looked for: " + describe(failure));
    return "";
  }
}

export function available() {
  const vf = vendorFacts();
  return targets.has("update") && text(vf.binary) !== "" && located(vf) !== "";
}

export function notice() {
  const recorded = text(vendorFacts().recorded_version);
  if (installed === "" || recorded === "" || majorOf(installed) < 0 || majorOf(recorded) < 0 ||
      majorOf(installed) === majorOf(recorded)) {
    return [];
  }
  return [{ key: "web_cli_host__update_major_fmt", fill: { installed: installed, recorded: recorded } }];
}

export async function afterUpdate(clean) {
  try {
    await readVersion();
    if (!clean) {
      return;
    }
    // A program that did not load Beethoven's mod is tried again once it has been updated.
    table.allowModAgain();
    const vf = vendorFacts();
    if (strings(vf.list_models_args).length > 0) {
      const outcome = await probe.readModelList(vf, "update");
      if (outcome.code === "saved") {
        console.log("cli_host: " + facts.pluginId() + " read " + outcome.detail + " models from its program after its update");
      }
    }
    if (strings(vf.status_args).length > 0) {
      await probe.readStatus(vf, strings(vf.status_args));
    }
  } catch (failure) {
    console.warn("cli_host: what follows the update of " + facts.pluginId() + " could not be read: " + describe(failure));
  }
}

/** Whether atLoad has run in this VM (a new VM forgets it). */
let loadHandled = false;

/** The hours between two tries of an automatic update: the setting update_every_h, 24 when it is not a whole number in
 *  its range. */
export function everyHours() {
  const given = facts.settings().update_every_h;
  return typeof given === "number" && given >= 1 && given <= 720 ? given : 24;
}

/** The state the plugin kept of its last try of an update, or {} when it kept none. */
function keptTry() {
  try {
    const said = reactor.op("folder.state_read", { name: "update" });
    return said !== null && typeof said === "object" && said.value !== null && typeof said.value === "object" ? said.value : {};
  } catch (failure) {
    console.debug("cli_host: the last update try of " + facts.pluginId() + " could not be read: " + describe(failure));
    return {};
  }
}

/** Keeps a try of the update that began at @p triedMs and ended with the outcome code @p outcome. */
function keepTry(triedMs, outcome) {
  try {
    reactor.op("folder.state_write", { name: "update", value: { tried_ms: triedMs, version: installed, outcome: outcome } });
  } catch (failure) {
    console.warn("cli_host: the update try of " + facts.pluginId() + " could not be kept: " + describe(failure));
  }
}

/** Whether an update is due: with the vendor's check, when it says the CLI is behind; without one, when update_every_h
 *  hours have passed on the host clock since the try the plugin kept (or it kept none). */
async function isDue(vf) {
  const vendor = facts.vendor();
  const checkArgs = strings(vf.update_check_args);
  if (checkArgs.length > 0 && vendor !== null && typeof vendor === "object" && typeof vendor.cliUpdateCheck === "function") {
    const said = await hold.runCommand("check", text(vf.binary), checkArgs, {});
    if (!said.ran || said.error !== "") {
      return false;
    }
    try {
      const read = vendor.cliUpdateCheck({ stdout: text(said.stdout), exit_code: typeof said.exit_code === "number" ? said.exit_code : -1 });
      return read !== null && typeof read === "object" && read.behind === true;
    } catch (failure) {
      console.debug("cli_host: the update check of " + facts.pluginId() + " threw: " + describe(failure));
      return false;
    }
  }
  const tried = keptTry().tried_ms;
  return typeof tried !== "number" || reactor.now() - tried >= everyHours() * 3600000;
}

/** Offers the vendor's update command to the installer: {id, approved}, id "" when it was refused. */
function offerCommand() {
  try {
    const made = reactor.op("installer.offer", { target: "update" });
    return { id: text(made.install_id), approved: made.approved === true };
  } catch (failure) {
    console.warn("cli_host: the update command of " + facts.pluginId() + " was not offered: " + describe(failure));
    return { id: "", approved: false };
  }
}

/** Whether an update ran in this load: it reads the version itself, so the load's own read is not started. */
let updateRan = false;

/** Runs the update of the offered command @p id and keeps the try. The try is kept the moment the installer ends, before
 *  the version, the model list and the status are read again, so what is kept does not wait for them. */
async function runUpdate(id) {
  const began = reactor.now();
  let kept = false;
  const stopWatching = reactor.on("install.done", function (event) {
    if (event.install_id === id && !kept) {
      kept = true;
      keepTry(began, event.ok === true ? "updated" : "update_failed");
    }
  });
  updateRan = true;
  let outcome = null;
  try {
    outcome = await hold.runApproved("update", id, null);
  } finally {
    stopWatching();
  }
  if (!kept) {
    keepTry(began, outcome.code);
  }
  if (outcome.code === "updated") {
    console.log("cli_host: " + facts.pluginId() + " was updated at load");
  } else {
    console.warn("cli_host: the update of " + facts.pluginId() + " at load ended " + outcome.code + ": " + text(outcome.detail));
  }
}

/** The offered command whose question the person has not answered yet, or "" when none waits. */
let askedId = "";

/** Asks the person about the offered command @p id: one consent question of the engine ("this plugin would like to run this
 *  command"). Answers what installer.ask answers, {asked: true} or {answered: "yes"|"no"}, or null when it was refused. */
function askCommand(id) {
  try {
    return reactor.op("installer.ask", { install_id: id });
  } catch (failure) {
    console.warn("cli_host: the question about updating " + facts.pluginId() + " was not asked: " + describe(failure));
    return null;
  }
}

/** Whether the vendor's updater runs beside running instances of the program: a fact the CLI's plugin declares
 *  (update_beside_running), never guessed here. Only the plugin's own processes are ever in question: an instance the person
 *  opened outside Beethoven is not the plugin's to wait for. */
function runsBeside() {
  return vendorFacts().update_beside_running === true;
}

/** Runs the update of the offered command @p id the person approved. An updater that runs beside running instances runs at
 *  once, whatever is open. Any other takes the plugin's hold at once, so no agent joins the CLI, waits only for the agents
 *  already riding it to end, runs, and lets the CLI go: the approval is never left to die with the run. */
async function runWhenFree(id) {
  if (!runsBeside() && (table.occupied() || hold.held() !== "")) {
    console.log("cli_host: the update of " + facts.pluginId() + " takes the CLI once the agents riding it end; no agent joins it meanwhile");
  }
  await runUpdate(id);
}

/** The load's update: nothing when none is due or the CLI is in use (the try is not kept, so the next load looks again), the
 *  update when the offered command is approved, else the one question about the command. The model list is read at once in
 *  every case but the update, whose own end reads it. */
async function whenDue(vf) {
  if (!(await isDue(vf))) {
    probe.startListing(vf);
    return;
  }
  // An updater that runs beside running instances is offered whatever is open; any other waits for the next load while the CLI is in use.
  if (!runsBeside() && (table.occupied() || hold.held() !== "")) {
    console.log("cli_host: the update of " + facts.pluginId() + " is put off to the next load: the CLI is in use");
    probe.startListing(vf);
    return;
  }
  const made = offerCommand();
  if (made.id === "") {
    probe.startListing(vf);
    return;
  }
  if (made.approved) {
    await runUpdate(made.id);
    return;
  }
  probe.startListing(vf);
  const asked = askCommand(made.id);
  if (asked === null) {
    return;
  }
  if (asked.answered === "yes") {
    await runWhenFree(made.id);
  } else if (asked.asked === true) {
    askedId = made.id;
  }
}

/** The person's answer to the question, told later in the load: a yes runs the update (beside the agents riding the CLI, or under the plugin's hold), a no
 *  leaves what the load did. */
function onAnswered(event) {
  if (askedId === "" || event.install_id !== askedId) {
    return;
  }
  const id = askedId;
  askedId = "";
  if (event.answer !== "yes") {
    return;
  }
  runWhenFree(id).catch(function (failure) {
    console.warn("cli_host: the update after the answer of " + facts.pluginId() + " failed: " + describe(failure));
  });
}

export async function atLoad() {
  if (loadHandled) {
    return;
  }
  loadHandled = true;
  const vf = vendorFacts();
  reactor.on("installer.answered", onAnswered);
  try {
    if (!targets.has("update") || vf.update_auto !== true || !available()) {
      probe.startListing(vf);
      return;
    }
    await whenDue(vf);
  } finally {
    // The version is read once per load, after the model list was started; an update that ran read it itself.
    if (!updateRan) {
      probe.startVersion();
    }
  }
}
