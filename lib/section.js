// section.js: the plugin's own section of Settings, Accounts. The library writes it once for every CLI plugin it hosts: a tree of
// the panel model the engine draws and sends no state back to; a press of one of its buttons reaches onPressed, which acts on the
// target the button names and on nothing else.
//
// Contract (frozen; the rules are the section module's own):
//
//   start()      listens for presses. Called when the plugin starts; the first push is the first status answer's.
//   set()        pushes the section as it is now (account.section {place: "accounts", tree}): a block of one VStack, a head
//                of the name, the status and the buttons, then the notes. Every status answer calls it, and so does every
//                change of what an action of the plugin shows. A push the engine refuses is told once at WARN.
//   run(action, options)  runs the press's action named @p action once the action in progress (if any) has ended, with @p options handed to its
//                work (the login takes wait_turn); answers a promise of the action's end. A name that is no press does nothing.
//   busy()       whether one of the plugin's own actions (install, update, login or refresh) runs: every button is off then,
//                and the account's import target answers busy.
//
// The block: a root VStack `section`; an HStack `head` of the Text `name`, the Status `state` and the buttons; the Notes `notice`
// (the vendor's notices, one each), `waiting` while an action waits for the plugin to be free, and `outcome` (what the last
// action came to). A button is drawn only for a target the manifest registered (targets.js), and names it: Install (`install`),
// Login (`login`), Update (`update`); Refresh names none and is drawn when the facts name model-list arguments.
//
// A press:
//   install   installer.offer {target: "install"}, installer.ask (the person sees the exact command), and on a yes the install runs
//             in a Terminal tab (hold.runApproved); then account.routes_changed.
//   update    the same with the `update` target, offered as shown.
//   login     hold.login: console.open {target: "login"}; account.routes_changed when its console ended.
//   refresh   probe.refresh; account.routes_changed when a list was saved.
// Each refusal of the engine becomes the outcome note, worded by its token; none ends silently.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as probe from "./probe.js";
import * as hold from "./hold.js";
import * as targets from "./targets.js";

/** The library's own prefix: its words are keys of its pack, which every plugin that requires it may use. */
const PREFIX = "web_cli_host__";

/** The action of the plugin that runs ("install", "update", "login" or "refresh"), "" when none does. */
let running = "";

/** The action that waits for the plugin to be free ("" when none waits). */
let waiting = "";

/** What the last action came to: {code, args}, or null. */
let outcome = null;

/** Whether a refused push was told already. */
let toldRefused = false;

/** The colour each state the status can answer is drawn in. */
const STATE_COLOURS = {
  ready: "success",
  unchecked: "neutral",
  logged_out: "warning",
  not_installed: "danger",
  not_subscription: "warning",
  program_moved: "danger",
  no_mode: "warning",
};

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

/** A words object: the key of the library's pack, filled with the named values @p args (each as text). */
function words(key, args) {
  const out = { key: PREFIX + key };
  if (args !== undefined) {
    out.args = {};
    for (const name of Object.keys(args)) {
      out.args[name] = String(args[name]);
    }
  }
  return out;
}

export function busy() {
  return running !== "";
}

/** The reason every button of the block is off for, as words, or null: an action of the plugin runs. */
function offBusy() {
  return running !== "" ? words("account_busy") : null;
}

/** One button of the block: @p id, its word, the target it names (none for a button with no command), its variant and mark,
 *  and why it is off (null: it is on). */
function button(id, target, variant, mark, off) {
  const node = { tag: "button", id: id, words: words("button_" + id), variant: variant, mark: mark };
  if (target !== null) {
    node.target = target;
  }
  if (off !== null) {
    node.off = off;
  }
  return node;
}

/** The buttons of the head for the account's state @p said. */
function buttonsFor(said) {
  const busyOff = offBusy();
  const notInstalled = said.state === "not_installed";
  const out = [];
  if (targets.has("install")) {
    out.push(button("install", "install", notInstalled ? "primary" : "plain", "download", busyOff));
  }
  if (targets.has("login")) {
    let off = busyOff;
    if (off === null && notInstalled) {
      off = words("account_needs_install");
    } else if (off === null && said.state === "program_moved") {
      off = words("account_needs_approval");
    }
    out.push(button("login", "login", said.state === "logged_out" ? "primary" : "plain", "ready", off));
  }
  if (targets.has("update")) {
    out.push(button("update", "update", "plain", "refresh", busyOff === null && notInstalled ? words("account_needs_install") : busyOff));
  }
  if (said.refresh) {
    out.push(button("refresh", null, "plain", "refresh", busyOff));
  }
  return out;
}

/** The tree of the section for the account's state @p said. */
function treeFor(said) {
  const known = Object.prototype.hasOwnProperty.call(STATE_COLOURS, said.state);
  const head = {
    tag: "hstack",
    id: "head",
    children: [
      { tag: "text", id: "name", words: { key: said.display_name } },
      { tag: "status", id: "state", state: known ? STATE_COLOURS[said.state] : "neutral", words: words("state_" + said.state) },
    ].concat(buttonsFor(said)),
  };
  const children = [head];
  said.notice.forEach(function (part, at) {
    const note = { tag: "note", id: at === 0 ? "notice" : "notice_" + at, tone: "secondary", words: { key: part.key } };
    if (part.fill !== null && typeof part.fill === "object") {
      note.words.args = {};
      for (const name of Object.keys(part.fill)) {
        note.words.args[name] = String(part.fill[name]);
      }
    }
    children.push(note);
  });
  if (waiting !== "") {
    children.push({ tag: "note", id: "waiting", tone: "muted", mark: "busy", words: words("account_waiting") });
  }
  if (outcome !== null) {
    children.push({ tag: "note", id: "outcome", tone: "secondary", words: words(outcome.key, outcome.args) });
  }
  return { tag: "vstack", id: "section", children: children };
}

export function set() {
  let tree = null;
  try {
    tree = treeFor(probe.summary());
    reactor.op("account.section", { place: "accounts", tree: tree });
  } catch (failure) {
    if (!toldRefused) {
      toldRefused = true;
      console.warn("cli_host: the section of " + facts.pluginId() + " was not taken: " + describe(failure));
    }
  }
}

/** The outcome note of an action's end @p code: its key is the code's own; a saved list names how many models it holds, and any
 *  other detail goes to the log. */
function outcomeOf(code, detail) {
  if (code === "saved") {
    return { key: "account_outcome_saved", args: { count: detail } };
  }
  if (typeof detail === "string" && detail !== "") {
    console.log("cli_host: " + facts.pluginId() + ": " + code + ": " + detail);
  }
  return { key: "account_outcome_" + code };
}

/** The outcome note of the engine's refusal @p failure of an action on @p target. */
const REFUSALS = {
  unregistered_target: function (target) {
    return { key: "account_unregistered", args: { target: target } };
  },
  console_busy: function () {
    return { key: "account_console_busy" };
  },
};

function refusalOutcome(failure, target) {
  const token = failure !== null && typeof failure === "object" && typeof failure.error === "string" ? failure.error : describe(failure);
  console.log("cli_host: " + facts.pluginId() + " was refused " + token + " for " + target);
  if (Object.prototype.hasOwnProperty.call(REFUSALS, token)) {
    return REFUSALS[token](target);
  }
  return { key: "account_refused", args: { token: token } };
}

/** Settles when the action that runs now ends; null while none runs. */
let actionEnded = null;

/** Runs one action of the plugin: no other runs meanwhile, the block shows it, and its end is shown as the outcome. @p work
 *  answers {outcome: {key, args}, changed}: whether the plugin's routes changed. */
async function act(action, target, work) {
  if (running !== "") {
    return;
  }
  running = action;
  actionEnded = reactor.deferred();
  waiting = "";
  outcome = null;
  set();
  let changed = false;
  try {
    const done = await work();
    outcome = done.outcome;
    changed = done.changed;
  } catch (failure) {
    outcome = refusalOutcome(failure, target);
  } finally {
    running = "";
    waiting = "";
    // Whoever waits for the action's end (run) may go on: the block is free.
    const ended = actionEnded;
    actionEnded = null;
    ended.resolve();
  }
  // The block shows the outcome first: whoever learns that the routes changed finds the tree that says what came of the action.
  set();
  if (changed) {
    try {
      reactor.op("account.routes_changed", {});
    } catch (failure) {
      console.warn("cli_host: " + facts.pluginId() + " could not say its routes changed: " + describe(failure));
    }
  }
}

/** Tells what the running action waits for (the plugin to be free). */
function onWait(action) {
  waiting = action;
  set();
}

/** The install or the update: the offer, the person's question, and on a yes the run. */
function installWork(action, shown) {
  return async function () {
    const offered = reactor.op("installer.offer", shown ? { target: action, shown: true } : { target: action });
    const id = typeof offered.install_id === "string" ? offered.install_id : "";
    let answer = offered.approved === true ? "yes" : "";
    if (answer === "") {
      const asked = reactor.op("installer.ask", { install_id: id });
      if (typeof asked.answered === "string") {
        answer = asked.answered;
      } else {
        const said = await reactor.awaitEvent("answered:" + id);
        answer = said !== null && typeof said === "object" ? String(said.answer) : "no";
      }
    }
    if (answer !== "yes") {
      return { outcome: outcomeOf("declined", ""), changed: false };
    }
    const done = await hold.runApproved(action, id, onWait);
    return { outcome: outcomeOf(done.code, done.detail), changed: done.code === "installed" || done.code === "updated" };
  };
}

/** The login: the registered console, until its window closes. @p options go to hold.login (the offer at start waits for its turn at the console). */
function loginWorkOf(options) {
  return async function () {
    const done = await hold.login(onWait, options);
    return { outcome: outcomeOf(done.code, done.detail), changed: done.code === "login_finished" };
  };
}

const loginWork = loginWorkOf(undefined);

/** The refresh: the model list read again and saved. */
async function refreshWork() {
  const done = await probe.refresh({});
  return { outcome: outcomeOf(done.code, done.detail), changed: done.code === "saved" };
}

/** The presses by the node pressed: the action, the target its refusal names, and its work. */
const PRESSES = {
  install: { action: "install", target: "install", work: installWork("install", false) },
  update: { action: "update", target: "update", work: installWork("update", true) },
  login: { action: "login", target: "login", work: loginWork },
  refresh: { action: "refresh", target: "refresh", work: refreshWork },
};

/** A press of a button of the section: the action of that node. */
function onPressed(event) {
  const node = typeof event.node === "string" ? event.node : "";
  if (!Object.prototype.hasOwnProperty.call(PRESSES, node)) {
    return;
  }
  const press = PRESSES[node];
  act(press.action, press.target, press.work).catch(function (failure) {
    console.warn("cli_host: the " + press.action + " of " + facts.pluginId() + " failed: " + describe(failure));
  });
}

/** Runs the action @p action of the block once the action in progress (if any) has ended, with @p options handed to its work (the login
 *  takes wait_turn); answers a promise of the action's end. A name that is no press does nothing. */
export async function run(action, options) {
  if (!Object.prototype.hasOwnProperty.call(PRESSES, action)) {
    return;
  }
  // An action of the block that runs now keeps its place; the run goes on after it, so it never vanishes behind a Refresh.
  while (actionEnded !== null) {
    await actionEnded.promise;
  }
  const press = PRESSES[action];
  const work = action === "login" ? loginWorkOf(options) : press.work;
  try {
    await act(press.action, press.target, work);
  } catch (failure) {
    console.warn("cli_host: the " + press.action + " of " + facts.pluginId() + " failed: " + describe(failure));
  }
}

/** Listens for presses. The first push is the first status answer's, not the start's: the window asks every account's status after
 *  each registry load, and a read of the facts, the program and the plans at the start would fix what a later call reads. */
export function start() {
  reactor.on("section.pressed", onPressed);
}
