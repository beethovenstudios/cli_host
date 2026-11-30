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
//   available()          whether an update is offered: the facts name update_args and the vendor's program is installed.
//   offer()              the account ask `update_argv`: calls installer.offer for the vendor's program and update_args
//                        (never more) and answers {install_id}, "" when the vendor names no update command or the
//                        installer refuses the offer (told at WARN with its refusal).
//   notice()             the sentence the account's notice gains when the installed major version is not the recorded
//                        one (naming both), "" otherwise.
//   afterUpdate()        what follows an update once the plugin is let go, clean or not: the version is read; after a
//                        clean update the model list is read (probe.readModelList) and then the status command; after a
//                        failed one the list there was stays and the status is not read again.
//
//   atLoad()             what the routes ask of a load leads to, once in a VM's life, after the routes answer was sent: the
//                        model list is read at once, or after the update when one runs at load, and whether the CLI is
//                        updated by the setting auto_update (ask, on or off) and whether an update is due.
//
// Calls the library makes into the update module go through these exports only.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as hold from "./hold.js";
import * as probe from "./probe.js";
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
  return strings(vf.update_args).length > 0 && text(vf.binary) !== "" && located(vf) !== "";
}

export function offer() {
  const vf = vendorFacts();
  const args = strings(vf.update_args);
  if (args.length === 0 || !available()) {
    return { install_id: "" };
  }
  try {
    const made = reactor.op("installer.offer", { program: text(vf.binary), args: args, hint: text(facts.config().program) });
    return { install_id: text(made.install_id) };
  } catch (failure) {
    console.warn("cli_host: the update command of " + facts.pluginId() + " was not offered: " + describe(failure));
    return { install_id: "" };
  }
}

export function notice() {
  const recorded = text(vendorFacts().recorded_version);
  if (installed === "" || recorded === "" || majorOf(installed) < 0 || majorOf(recorded) < 0 ||
      majorOf(installed) === majorOf(recorded)) {
    return "";
  }
  return "Installed version " + installed + " is a different major version from " + recorded + ", the one this plugin " +
         "was recorded on; its behaviour may differ.";
}

export async function afterUpdate(clean) {
  try {
    await readVersion();
    if (!clean) {
      return;
    }
    const vf = vendorFacts();
    if (strings(vf.list_models_args).length > 0) {
      const outcome = await probe.readModelList(vf);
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
function everyHours() {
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
function offerCommand(vf) {
  try {
    const made = reactor.op("installer.offer", { program: text(vf.binary), args: strings(vf.update_args), hint: text(facts.config().program) });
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
    outcome = await hold.update({ params: { install_id: id } });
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

/** Asks the one question about the offered command @p id. Answers what dialog.ask answers: {dialog_id, answered?}, or null
 *  when it was refused. */
function askQuestion(vf, id) {
  const labels = "cli_host.dialog.update.";
  try {
    return reactor.op("dialog.ask", {
      key: "update",
      group: "cli_host.update",
      setting: { owner: "cli_host", name: "auto_update" },
      title: labels + "title",
      body: labels + "body",
      line: labels + "line",
      args: { name: text(vf.display_name) !== "" ? text(vf.display_name) : facts.pluginId(), version: installed },
      commands: [id],
      choices: [
        { id: "on", label: labels + "on", approves: "standing" },
        { id: "off", label: labels + "off" },
      ],
    });
  } catch (failure) {
    console.warn("cli_host: the question about updating " + facts.pluginId() + " was not asked: " + describe(failure));
    return null;
  }
}

/** The `on` entries of the load's table: nothing when no update is due or the CLI is in use (the try is not kept, so the
 *  next load looks again), the update when the offer is approved, else the question about the command. The model list is
 *  read at once in every case but the update, whose own end reads it. @p answered is true when the user's answer led here:
 *  a command still not approved is then not asked about again. */
async function whenOn(vf, answered) {
  if (!(await isDue(vf))) {
    probe.startListing(vf);
    return;
  }
  if (table.occupied() || hold.held() !== "") {
    console.log("cli_host: the update of " + facts.pluginId() + " is put off: the CLI is in use");
    probe.startListing(vf);
    return;
  }
  const made = offerCommand(vf);
  if (made.id === "") {
    probe.startListing(vf);
    return;
  }
  if (made.approved) {
    await runUpdate(made.id);
    return;
  }
  probe.startListing(vf);
  if (!answered) {
    // The line of the question names the installed version, which is read first.
    await probe.startVersion();
    askQuestion(vf, made.id);
  }
}

/** The `ask` entry: offers the command and asks the one question. A question the setting answers at once goes on as that
 *  answer; one posted leaves the list to be read now. */
async function whenAsk(vf) {
  const made = offerCommand(vf);
  if (made.id === "") {
    probe.startListing(vf);
    return;
  }
  // The model list does not wait for anything: it starts now, as the load's first command. Only the question waits, for
  // the installed version its line names. (The load reaches here with the setting at "ask", so a question the setting
  // answers at once with "on" is a race, and the update then reads the list again at its end.)
  probe.startListing(vf);
  await probe.startVersion();
  const asked = askQuestion(vf, made.id);
  const atOnce = asked !== null && typeof asked.answered === "string" ? asked.answered : "";
  if (atOnce === "on") {
    await whenOn(vf, true);
  }
}

/** The user's answer to the question, told later in the load: on goes on as the `on` entries; off or a skip leaves what
 *  the load did. */
function onAnswered(event) {
  if (event.key !== "update" || event.choice !== "on") {
    return;
  }
  whenOn(vendorFacts(), true).catch(function (failure) {
    console.warn("cli_host: the update after the answer of " + facts.pluginId() + " failed: " + describe(failure));
  });
}

export async function atLoad() {
  if (loadHandled) {
    return;
  }
  loadHandled = true;
  const vf = vendorFacts();
  reactor.on("dialog.answered", onAnswered);
  try {
    if (strings(vf.update_args).length === 0 || vf.update_auto !== true || !available()) {
      probe.startListing(vf);
      return;
    }
    const setting = facts.choice("auto_update");
    if (setting === "on") {
      await whenOn(vf, false);
    } else if (setting === "ask") {
      await whenAsk(vf);
    } else {
      probe.startListing(vf);
    }
  } finally {
    // The version is read once per load, after the model list was started; an update that ran read it itself.
    if (!updateRan) {
      probe.startVersion();
    }
  }
}
