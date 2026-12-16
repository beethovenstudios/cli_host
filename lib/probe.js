// probe.js: what the plugin knows of its CLI. Whether the program is there and logged in, which routes it can bring
// and how far each is checked, what the account is and offers, and the CLI's model list read again.
//
// Contract (frozen; the rules are the probe module's own):
//
//   routes(ask)          the route_source ask `routes` ({id, params: {wait_ms}}): answers a promise of {routes}, the
//                        routes of routes.registerable for the verdict the probe reaches. The answer is sent by 80 % of
//                        wait_ms on the host clock, a deadline the probe compares against: whatever is not checked by
//                        then is marked unchecked. It reaps first (hold.reap), so a label whose exit was never read is
//                        read again at each ask.
//   status(ask)          the account ask `status` ({id, params: {wait_ms}}): answers a promise of {state, display_name,
//                        refresh, version, recorded_version}: state, one of ready, unchecked, logged_out, not_installed,
//                        not_subscription, program_moved or no_mode (not_installed and program_moved are the status's own
//                        finding: it looks for the program when no routes ask has, and again after the program state is
//                        cleared by a routes ask or the end of an install); display_name, the key of the plugin's pack;
//                        whether the account can refresh (the facts name model-list arguments), and the versions.
//   recheck()            the state of the login now, read again: the status command through hold.runCommand when the facts name one
//                        (the last verdict when it did not run now), else folder.home_present for the facts' login_file, else the last state;
//                        sets the state the section shows and answers a promise of it.
//   (a plugin whose facts name no status command and a login_file, the name of one link of its folder grant, reads logged_out while
//   folder.home_present says that file is absent: its routes are brought unchecked as before; a present file or a refusal leaves unchecked.)
//   summary()            what the account section is drawn from: the status's fields and the vendor's notice (a list of
//                        {key, fill} parts: the vendor's own, then one for each lapsed plan and one for a differing major
//                        version), and whether the manifest registered an install, a login and an update target.
//   refresh(ask)         the account ask `refresh` ({id, params: {program}}): runs the model list
//                        (hold.runCommand "models"), saves what the vendor's cliModels reads of it as the plugin's state
//                        "models" ({models: [{id, name?, label?, context?, usable, price?, price_in?, tasks?, tasks_by_plugin?, effort?}], listed_at_ms}), and answers a promise of {code, detail} in the
//                        panel's words: "saved",
//                        "nothing_to_refresh", "list_failed", "list_ended_by_agent", "list_waiting", "refresh_refused"
//                        or "not_queued".
//
// An ask is the object account.js and host.js hand over: {id, call, params, stopped, stop}.
//
// The rules, as the probe keeps them:
//
//   A routes ask brings nothing when none of the modes the plugin's calls run on is proven, when its program is nowhere,
//   or when the program found is not the one a user plugin's approval pinned (process.locate compares it before anything
//   runs); each is told once at INFO, with the CLI's login command. Otherwise it reaps, runs the status command (when
//   the facts name one) and then the usage command (when they name one), one after the other through hold.runCommand,
//   and answers once both are read or at the deadline, whichever is first.
//
//   The status: a reading of the vendor's cliStatus with logged_in false brings no route ("logged out"), and, while the
//   vendor's allow_pay_as_you_go is not ticked, one logged in on something other than a subscription brings none ("not a
//   subscription"); with it ticked such a login brings the routes checked and not prepaid. A subscription brings the
//   routes checked and prepaid. A reading that names a plan (`plan`) is handed to plans.js, which holds that plan and
//   lapses the table's others (see plans.js); the routes are then made with those lapses. A status the running process answered is logged in once a turn on it ended well, and
//   otherwise keeps the last login verdict when that verdict brought the routes (kept in this VM's memory; a new VM
//   forgets it), else brings them unchecked: a process that runs is the verdict. A status that could not be run, could
//   not be started or printed nothing cliStatus reads brings the routes unchecked, with one WARN; one that an agent or a
//   hold ended (hold.js tells it) keeps the last verdict, else brings them unchecked.
//
//   The usage: the windows cliUsage reads reach the usage sink (usage.limits). A command that is owed reports when it
//   runs at last; one that ends after the deadline reports when it ends. Output cliUsage cannot read is told once as a
//   WARN and reports nothing.
//
//   The model list: a saved list (the plugin's state "models", {models: [{id, name?, context?}]}; a member that is a
//   string is an id with no name) stands in for the facts' models. cliModels answers {models: [{id, name, context?}]}
//   (strings still count as ids): the name is the shared name the routes made of the model take when the facts' table
//   names none, the context the model's limit when the CLI says. The list is read from the CLI when the plugin loads: the
//   first routes ask of a load that brings routes has its answer sent, and then update.atLoad starts the model-list command
//   once (startListing) without waiting for it, or after the update that load runs, through hold as refresh does (a command that is owed runs when the CLI is free; one an agent
//   or a hold ended keeps the list there was). The routes of that ask come from the list saved before it, else from the
//   facts' table; a list saved by it is the one the next load's routes are made of (the host asks a plugin for its
//   routes at each load and has no ask by which a plugin says its routes changed). A list that cannot be read keeps the
//   list there was, with one WARN naming the plugin and why.
//   A load whose saved list was read less than models_every_h hours ago (setting, 24 by default) reads none; a Refresh and the read after an
//   update ask whatever the time. One read runs at a time: a read asked while one runs or is owed joins it, and each read tells at TRACE who asked.
//
// Calls the library makes into the probe module go through these exports only.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
// The routes module, under another name: this module's own export is called routes.
import * as routing from "./routes.js";
import * as hold from "./hold.js";
import * as plans from "./plans.js";
import * as updates from "./update.js";
import * as programState from "./program_state.js";
import * as targets from "./targets.js";

/** A status that checked nothing: the routes are brought, unchecked. */
const UNCHECKED = { registers: true, checked: false, prepaid: false, reason: "", state: "unchecked" };

/** The last login verdict a status reading gave, or null before one. */
let lastVerdict = null;

/** The login state the last routes ask came to, one of the words the account's status answers as `state`; "unchecked"
 *  before the first ask. */
let lastState = "unchecked";

/** Whether this load has started the model-list command its first routes ask owes (a new VM forgets it). */
let listingStarted = false;

/** The model-list read in flight, or owed to the CLI's next free moment: a read asked meanwhile answers that read's outcome and runs
 *  no second command. Null when none runs (a new VM forgets it). */
let reading = null;

/** This load's version read once started, null before (a new VM forgets it). */
let versionRead = null;

function text(value) {
  return typeof value === "string" ? value : "";
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

/** Whether the facts member @p name is a list holding anything. */
function named(vendorFacts, name) {
  return Array.isArray(vendorFacts[name]) && vendorFacts[name].length > 0;
}

/** Whether a mode the plugin's calls run on is usable (the one rule of facts.js): its process block's mode, or any mode a
 *  pool of processes carries (the text, conversation and server modes). */
function modeUsable(vendorFacts) {
  const block = vendorFacts.process;
  const modes = isObject(block) && text(block.mode) !== "" ? [block.mode] : ["text", "conversation", "server"];
  return modes.some(function (name) {
    return facts.modeUsable(vendorFacts, name);
  });
}

/** Tells once, at INFO, that the plugin brings no route and why. The probe asks the engine for nothing: the Login button of the
 *  plugin's section is where the person signs in. */
function toldNoRoute(vendorFacts, reason) {
  void vendorFacts;
  console.log("cli_host: " + facts.pluginId() + " brings no route: " + reason + "; its login is the Login button in Settings, Accounts");
}

/** Where the vendor's program is (the vendor's program setting as the hint), or null when it is not found. Every outcome is
 *  remembered in the program state (ok, not_installed, program_moved, failed). @p forRoutes is whether the routes ask is the caller:
 *  it tells once that the plugin brings no route and why; the status asks too, and says nothing of routes. */
function located(vendorFacts, forRoutes) {
  const binary = text(vendorFacts.binary);
  let found = null;
  try {
    found = reactor.op("process.locate", { program: binary, hint: text(facts.config().program) });
  } catch (failure) {
    const why = describe(failure);
    if (why === "pinned_mismatch") {
      programState.set("program_moved");
      if (forRoutes) {
        lastState = "program_moved";
        toldNoRoute(vendorFacts, "its program " + binary + " is not the program its approval pinned");
      }
    } else {
      programState.set("failed");
      console.warn("cli_host: " + facts.pluginId() + (forRoutes ? " brings no route: " : ": ") + "its program " + binary +
                   " could not be looked for: " + why);
    }
    return null;
  }
  const path = text(found.path);
  if (path === "") {
    programState.set("not_installed");
    if (forRoutes) {
      lastState = "not_installed";
      toldNoRoute(vendorFacts, "its program " + binary + " is not installed");
    }
    return null;
  }
  programState.set("ok");
  return path;
}

/** Whether the command of the answer @p said was ended for another's use (an agent's process, or a hold the user took):
 *  the hold module says so in the answer itself. A spawn that failed is no such end. */
function endedForAnother(said) {
  return said.ended === true;
}

/** The account's notice as a list of {key, fill} parts: the vendor's own key when its facts say it has a notice, then
 *  the parts naming each plan that lapsed and a differing major version. */
function noticeOf(vendorFacts) {
  const own = vendorFacts.notice === true ? [{ key: "web_" + facts.pluginId() + "__notice" }] : [];
  return own.concat(plans.notice(), updates.notice());
}

/** What the vendor's translator export @p name answers for a command's output @p said, or null when it throws. */
function translated(name, said) {
  const vendor = facts.vendor();
  if (vendor === null || typeof vendor !== "object" || typeof vendor[name] !== "function") {
    return null;
  }
  try {
    return vendor[name]({ stdout: text(said.stdout), exit_code: typeof said.exit_code === "number" ? said.exit_code : -1 });
  } catch (failure) {
    console.debug("cli_host: the " + name + " of " + facts.pluginId() + " threw: " + describe(failure));
    return null;
  }
}

/** Runs the status command and answers the verdict: {registers, checked, prepaid, reason}. */
export async function readStatus(vendorFacts, args) {
  const id = facts.pluginId();
  const said = await hold.runCommand("status", text(vendorFacts.binary), args, {});
  if (said.from_process) {
    // The running process answers for the status: logged in once a turn on it ended well; before that, the last verdict
    // when it brought the routes. A process that runs is the verdict: a last reading of a logged-out CLI, or of one
    // logged in on something other than a subscription, no longer holds while it runs, so the routes come unchecked.
    if (said.logged_in) {
      lastVerdict = { registers: true, checked: true, prepaid: lastVerdict !== null && lastVerdict.prepaid, reason: "", state: "ready" };
      return lastVerdict;
    }
    return lastVerdict !== null && lastVerdict.registers ? lastVerdict : UNCHECKED;
  }
  if (said.error !== "") {
    console.warn("cli_host: the status command of " + id + " could not be run (" + said.error + "); its routes are " +
                 "brought unchecked");
    return UNCHECKED;
  }
  if (!said.ran) {
    if (endedForAnother(said)) {
      return lastVerdict !== null ? lastVerdict : UNCHECKED;
    }
    console.warn("cli_host: the status command of " + id + " could not be started; its routes are brought unchecked");
    return UNCHECKED;
  }
  const reading = translated("cliStatus", said);
  if (!isObject(reading) || typeof reading.logged_in !== "boolean") {
    console.warn("cli_host: the status of " + id + " could not be read from what its status command printed; its " +
                 "routes are brought unchecked");
    return UNCHECKED;
  }
  if (!reading.logged_in) {
    lastVerdict = { registers: false, checked: false, prepaid: false, reason: "its CLI is logged out", state: "logged_out" };
  } else if (reading.subscription !== true && !plans.allowPayAsYouGo()) {
    // A login that is not a subscription is refused unless the user ticked allow_pay_as_you_go; then it brings the
    // routes, checked and not prepaid.
    const method = text(reading.method);
    lastVerdict = {
      registers: false,
      checked: false,
      prepaid: false,
      reason: "its CLI is logged in " + (method !== "" ? "by " + method : "") + ", not a subscription",
      state: "not_subscription",
    };
  } else {
    lastVerdict = { registers: true, checked: true, prepaid: reading.subscription === true, reason: "", state: "ready" };
    if (typeof reading.plan === "string") {
      plans.learn("status", reading.plan);
    }
  }
  return lastVerdict;
}

/** Hands the windows of a usage command's output @p said to the usage sink, or tells why there are none. */
function reportUsage(said) {
  const id = facts.pluginId();
  if (said.error !== "") {
    console.warn("cli_host: the usage command of " + id + " could not be run (" + said.error + "); no usage is reported");
    return;
  }
  if (!said.ran) {
    if (!endedForAnother(said)) {
      console.warn("cli_host: the usage command of " + id + " could not be started; no usage is reported");
    }
    return;
  }
  const read = translated("cliUsage", said);
  if (!isObject(read) || !Array.isArray(read.windows)) {
    console.warn("cli_host: the usage command of " + id + " printed nothing its translator reads as usage windows; no " +
                 "usage is reported");
    return;
  }
  try {
    reactor.op("usage.limits", { provider: id, windows: read.windows });
  } catch (failure) {
    console.warn("cli_host: the usage windows of " + id + " were refused: " + describe(failure));
  }
}

/** Runs the usage command and reports its windows; an owed command reports when it runs at last. */
async function readUsage(vendorFacts, args) {
  const said = await hold.runCommand("usage", text(vendorFacts.binary), args, { whenOwed: reportUsage });
  if (said.owed) {
    console.log("cli_host: the usage command of " + facts.pluginId() + " waits for the CLI's process; it is asked again " +
                "when the CLI is free");
    return;
  }
  reportUsage(said);
}

/** The verdict of a plugin with no status command and a login_file (the name of a link of its folder grant): the file absent is proof of no
 *  sign-in, so the state is logged_out, with the routes still brought unchecked as for any plugin with no status command; a file that is there
 *  proves nothing (a token can have expired) and a refusal of the ask is not a finding, so both read unchecked. */
function fileVerdict(vendorFacts) {
  const link = text(vendorFacts.login_file);
  try {
    const said = reactor.op("folder.home_present", { link: link });
    if (said.present === false) {
      return { registers: true, checked: false, prepaid: false, reason: "", state: "logged_out" };
    }
  } catch (failure) {
    console.debug("cli_host: whether the login file " + link + " of " + facts.pluginId() + " is there could not be asked: " + describe(failure));
  }
  return UNCHECKED;
}

export async function routes(ask) {
  const params = ask !== null && typeof ask === "object" && isObject(ask.params) ? ask.params : {};
  const waitMs = typeof params.wait_ms === "number" && params.wait_ms > 0 ? params.wait_ms : 0;
  const vendorFacts = facts.readFacts();
  lastState = "unchecked";
  // A program installed by hand is seen at this ask: what the status remembered of it is forgotten before any return.
  programState.clear();
  if (!modeUsable(vendorFacts)) {
    lastState = "no_mode";
    console.log("cli_host: " + facts.pluginId() + " brings no route: none of the modes its calls run on is proven");
    return { routes: [] };
  }
  const program = located(vendorFacts, true);
  if (program === null) {
    return { routes: [] };
  }
  const statusArgs = strings(vendorFacts.status_args);
  const usageArgs = strings(vendorFacts.usage_args);

  // The answer is sent by 80 % of the ask's wait, a deadline on the host clock; what is not read by then is unchecked. A
  // plugin that names no command has nothing to wait for but the reap, which C++ bounds itself.
  let deadline = null;
  if (waitMs > 0 && (statusArgs.length > 0 || usageArgs.length > 0)) {
    try {
      deadline = reactor.timer(Math.floor(waitMs * 0.8));
    } catch (failure) {
      console.debug("cli_host: the routes ask of " + facts.pluginId() + " has no deadline: " + describe(failure));
      deadline = null;
    }
  }
  const read = { status: null };
  const work = (async function () {
    try {
      await hold.reap();
    } catch (failure) {
      console.debug("cli_host: the reap of " + facts.pluginId() + " failed: " + describe(failure));
    }
    if (statusArgs.length > 0) {
      read.status = await readStatus(vendorFacts, statusArgs);
    }
    if (usageArgs.length > 0) {
      await readUsage(vendorFacts, usageArgs);
    }
  })().catch(function (failure) {
    console.warn("cli_host: the probe of " + facts.pluginId() + " failed: " + describe(failure));
  });
  if (deadline !== null) {
    await Promise.race([work, deadline.done]);
    deadline.cancel();
  } else {
    await work;
  }

  if (statusArgs.length === 0 && text(vendorFacts.login_file) !== "") {
    read.status = fileVerdict(vendorFacts);
  }
  const verdict = read.status !== null ? read.status : UNCHECKED;
  lastState = verdict.state;
  if (!verdict.registers) {
    toldNoRoute(vendorFacts, verdict.reason);
    startVersion();
    return { routes: [] };
  }
  const made = routing.registerable({
    checked: verdict.checked,
    prepaid: verdict.prepaid,
    program: program,
    models: routing.savedList(),
  });
  // The routes are made from the list saved before this ask; the CLI's own list is read after the answer is sent, by
  // update.atLoad, for the next load.
  return { routes: made };
}

/** The account's model list: {models, starts_on, lapsed, listed_at_ms, listing_complete, entries}. `lapsed` names each
 *  offered model a plan lapse turned off or brought back metered (plans.lapsedModels). `models` is every model the plugin
 *  offers (the refreshed list's usable ids, else the facts' table), `starts_on` the offered ones the table starts on.
 *  Neither is cut to the user's choice, so the panel can tick a model back on. `listed_at_ms` is when the CLI's own
 *  listing was read (0 when none was kept, as when the list is the facts' table), `listing_complete` whether the facts declare that list the
 *  vendor's whole catalogue, and `entries` the CLI's whole list by id, each with what the listing gave of it (name,
 *  label, usable, prices, tasks, tasks_by_plugin, effort); empty while only the table is known. */
export function models() {
  const given = routing.savedList();
  const offered = routing.offered(given);
  const whole = routing.savedEntries();
  const entries = {};
  for (const one of whole === undefined ? [] : whole) {
    const { id, ...members } = one;
    entries[id] = members;
  }
  return {
    models: offered,
    starts_on: routing.startingOn(given),
    lapsed: plans.lapsedModels(offered),
    listed_at_ms: routing.savedListedAt(),
    listing_complete: facts.readFacts().listing_complete === true,
    entries: entries,
  };
}

/** What the plugin knows of its account now, for its section: {state, display_name, notice, refresh, update, version,
 *  recorded_version, login, install}. `state` is one of the words the account's status answers; `notice` the {key, fill} parts
 *  (the vendor's own, one for each lapsed plan and one for a differing major version); `refresh`, `update`, `login` and
 *  `install` whether the vendor names model-list arguments and the manifest registered an update, a login and an install
 *  target. The engine reads none of the last four. */
export function summary() {
  const vendorFacts = facts.readFacts();
  // The status looks for the program itself when it has not (or not since the last clear), so a program that is nowhere reads so
  // whether or not a routes ask reached it; a look-up that failed, or found the program, leaves the routes ask's state.
  if (programState.get() === undefined) {
    located(vendorFacts, false);
  }
  const found = programState.get();
  return {
    state: found === "ok" || found === "failed" ? lastState : found,
    display_name: "web_" + facts.pluginId() + "__display_name",
    notice: noticeOf(vendorFacts),
    install: targets.has("install"),
    login: targets.has("login"),
    refresh: named(vendorFacts, "list_models_args"),
    update: updates.available(),
    version: updates.version(),
    recorded_version: text(vendorFacts.recorded_version),
  };
}

/** The account's status ask: what the engine reads of the account (K10): the state, the name, whether it can refresh, and the
 *  versions. The rest of summary() is the section's. */
/** The state of the login now, read again: the status command through hold.runCommand when the facts name one (the last verdict when
 *  the command did not run now), else folder.home_present for a login_file, else the last state. It sets the state the section
 *  shows and answers a promise of it. */
export async function recheck() {
  const vendorFacts = facts.readFacts();
  const statusArgs = strings(vendorFacts.status_args);
  if (statusArgs.length > 0) {
    // The command is run again; one that did not run now answers the last verdict (readStatus), else unchecked.
    lastState = (await readStatus(vendorFacts, statusArgs)).state;
  } else if (text(vendorFacts.login_file) !== "") {
    lastState = fileVerdict(vendorFacts).state;
  }
  return lastState;
}

export async function status(ask) {
  void ask;
  const said = summary();
  return {
    state: said.state,
    display_name: said.display_name,
    refresh: said.refresh,
    version: said.version,
    recorded_version: said.recorded_version,
  };
}

/** Saves the model list cliModels reads of a model-list command's output @p said; answers the refresh's outcome. */
function saveModels(said) {
  const id = facts.pluginId();
  const read = translated("cliModels", said);
  const listed = isObject(read) ? routing.listedEntries(read.models) : [];
  if (listed.length === 0) {
    return { code: "refresh_refused", detail: "the model list the CLI of " + id + " printed could not be read" };
  }
  try {
    reactor.op("folder.state_write", { name: "models", value: { models: listed, listed_at_ms: Date.now() } });
  } catch (failure) {
    return { code: "list_failed", detail: "the model list of " + id + " could not be saved: " + describe(failure) };
  }
  return { code: "saved", detail: String(listed.length) };
}

/** Runs the model-list command and saves what it listed; answers the outcome in the panel's words. Only one read runs at a time: a
 *  read asked while another runs or is owed joins it and answers its outcome. @p asker says who asked (load, refresh or update),
 *  and each read tells it at TRACE. */
export function readModelList(vendorFacts, asker) {
  const id = facts.pluginId();
  if (reading !== null) {
    console.trace("cli_host: " + id + " joins the model list already being read, for " + asker);
    return reading;
  }
  console.trace("cli_host: " + id + " lists its models, asked by " + asker);
  const ended = runModelList(vendorFacts).then(function (outcome) {
    // An owed read stays the read in flight until its command runs at last.
    if (outcome.code !== "list_waiting" && reading === ended) {
      reading = null;
    }
    return outcome;
  }, function (failure) {
    if (reading === ended) {
      reading = null;
    }
    throw failure;
  });
  reading = ended;
  return ended;
}

/** The command of one read of the model list. A command that is owed saves when it runs at last, and warns when what it printed
 *  cannot be saved. */
async function runModelList(vendorFacts) {
  const id = facts.pluginId();
  const said = await hold.runCommand("models", text(vendorFacts.binary), strings(vendorFacts.list_models_args), {
    whenOwed: function (late) {
      reading = null;
      const saved = saveModels(late);
      if (saved.code !== "saved") {
        console.warn("cli_host: the model list of " + id + " that waited for the CLI was not saved: " + saved.detail);
      }
    },
  });
  if (said.owed) {
    return { code: "list_waiting", detail: "the model list of " + id + " is read once the CLI is free" };
  }
  if (said.error !== "") {
    return { code: "list_failed", detail: "the model-list command of " + id + " could not be run: " + said.error };
  }
  if (!said.ran) {
    if (endedForAnother(said)) {
      return { code: "list_ended_by_agent", detail: "the CLI of " + id + " was needed while it listed its models" };
    }
    return { code: "list_failed", detail: "the model-list command of " + id + " could not be started" };
  }
  return saveModels(said);
}

export async function refresh(ask) {
  void ask;
  const vendorFacts = facts.readFacts();
  if (!named(vendorFacts, "list_models_args")) {
    return { code: "nothing_to_refresh", detail: "" };
  }
  return readModelList(vendorFacts, "refresh");
}

/** Starts the read of the installed version this load owes, once, without waiting for it: the answer of the routes ask is
 *  sent already (a load that brings routes calls this from update.atLoad, after the model list was started). A plugin whose facts name no version command owes none.
 *  Answers the read's promise, which a question about updating awaits so that its lines name the version. */
export function startVersion() {
  if (versionRead === null) {
    versionRead = updates.readVersion().catch(function (failure) {
      console.warn("cli_host: the version of " + facts.pluginId() + " was not read: " + describe(failure));
    });
  }
  return versionRead;
}

/** The hours the plugin keeps a model list it read before it reads one again at a load: the setting models_every_h, 24 when it
 *  is not a whole number in its range. */
function modelsEveryHours() {
  const given = facts.settings().models_every_h;
  return typeof given === "number" && given >= 1 && given <= 720 ? given : 24;
}

/** Starts the model list this load owes, once, without waiting for it: the routes ask that calls it has made its answer
 *  from the list saved before. A load whose kept list was read less than models_every_h hours ago owes none. A plugin whose facts name no model-list arguments owes none. What the listing could not
 *  do is told here, once, and the list there was stays: a command that is owed or that an agent ended is only told at
 *  INFO, since neither is a failure of the listing. */
export function startListing(vendorFacts) {
  if (listingStarted || !named(vendorFacts, "list_models_args")) {
    return;
  }
  listingStarted = true;
  const id = facts.pluginId();
  // The kept time is wall-clock (saveModels writes Date.now()), so it is compared with Date.now(): the host clock reactor.now() counts
  // from its own start, not from the epoch.
  const listedAt = routing.savedListedAt();
  const hours = modelsEveryHours();
  const age = Date.now() - listedAt;
  if (listedAt > 0 && age >= 0 && age < hours * 3600000) {
    console.debug("cli_host: " + id + " keeps the model list read " + Math.floor(age / 3600000) + " h ago");
    return;
  }
  readModelList(vendorFacts, "load").then(function (outcome) {
    if (outcome.code === "saved") {
      console.log("cli_host: " + id + " read " + outcome.detail + " models from its CLI; its next load makes its routes of them");
    } else if (outcome.code === "list_waiting" || outcome.code === "list_ended_by_agent") {
      console.log("cli_host: " + outcome.detail);
    } else {
      console.warn("cli_host: " + id + " keeps the model list it had: " + outcome.detail);
    }
  }).catch(function (failure) {
    console.warn("cli_host: " + id + " keeps the model list it had: reading it failed: " + describe(failure));
  });
}
