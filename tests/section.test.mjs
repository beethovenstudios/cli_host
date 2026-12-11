// The Accounts section the library writes for a CLI plugin: the tree it pushes for each state, the buttons it draws for the
// targets its manifest registered, what each press asks of the engine (the installer, the console, a model-list read), the
// outcome it shows and when it says its routes changed. A plugin draws nothing: it pushes a tree and acts on a press by the
// target id the press carries.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads the library and a vendor fixture into the run mode (host "linux", so the install target is the posix one),
// reads the section through the harness's `section()` and presses a node through `press(node, target)`. The installer's runs,
// the console and the short commands are doubles the case answers by hand. The clock moves only by `engine.advance`.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor } from "./cli_server.mjs";

/** The install target's program of the fixtures on a posix host, and its place in the load's file table. */
const INSTALL_PROGRAM = "/usr/local/bin/install_echo";

/** What hosted_echo's status command prints: logged in on a subscription, logged out. */
const SUBSCRIBED = '{"logged_in":true,"subscription":true,"method":"subscription"}';

const LOGGED_OUT = '{"logged_in":false,"subscription":false,"method":""}';

/** The prefix of the library's words. */
const WORD = "web_cli_host__";

// ---- the rig -----------------------------------------------------------------------------------------------------------------

/**
 * An engine with @p options.vendor (default hosted_echo) loaded on a posix host, and the doubles of its short commands, the
 * installer and the console. @p body gets { engine, children, installs, consoles }: `children` every short command spawned,
 * `installs` each installer run ({ argv, purpose, approval, finish(code) }), `consoles` the console opened ({ opened, closeWindow }).
 */
async function withSection(options, body) {
  const vendor = await loadVendor(options.vendor ?? "hosted_echo", {
    edit: options.edit,
    programs: options.programs,
    host: "linux",
    files: { [INSTALL_PROGRAM]: "" },
  });
  const { engine } = vendor;
  const children = [];
  engine.onExit("spawn", (child) => {
    children.push(child);
    child.onKilled(() => { if (!child.exited) child.exit(0); });
    engine.poke();
  });
  const installs = [];
  engine.onExit("install", (frame) => new Promise((resolve) => {
    installs.push({ plugin: frame.plugin, argv: frame.argv, purpose: frame.purpose, approval: frame.approval, finish: (code) => resolve({ code }) });
    engine.poke();
  }));
  const consoles = { opened: [], windows: [], early: [] };
  consoles.closeWindow = (how = { ended: "exited", code: 0 }) => {
    const waiting = consoles.windows.splice(0);
    if (waiting.length === 0) consoles.early.push(how);
    for (const one of waiting) one(how);
  };
  engine.onExit("console", (frame) => {
    if (frame.op === "start") {
      consoles.opened.push({ program: frame.program, args: frame.args });
      engine.poke();
      return { ok: true };
    }
    if (consoles.early.length > 0) return consoles.early.shift();
    return new Promise((resolve) => { consoles.windows.push(resolve); });
  });
  try {
    return await body({ ...vendor, engine, children, installs, consoles });
  } finally {
    engine.stop();
  }
}

const noStatusCommand = (facts) => { facts.status_args = []; };

const noListing = (facts) => { facts.list_models_args = []; };

/** A barrier on the plugin's lane: a status answer, which also sets the section again. */
const settled = (engine) => engine.ask("account", "status", {});

/** The section's tree as the plugin last pushed it. */
async function treeOf(engine) {
  const frame = await engine.section();
  return frame.tree ?? frame;
}

/** Every node of @p tree, parent before children. */
function nodes(tree) {
  const out = [];
  const walk = (node) => {
    out.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  return out;
}

const nodeOf = (tree, id) => nodes(tree).find((node) => node.id === id);

const buttonsOf = (tree) => nodes(tree).filter((node) => node.tag === "button");

/** The word key a node is drawn with. */
const keyOf = (node) => node?.words?.key;

/** How many times the plugin said its routes changed. */
async function routesChanged(engine) {
  const said = await engine.routesChanged();
  return Array.isArray(said) ? said.length : Number(said);
}

/** Asks the routes of a vendor that runs a status command; the command prints @p printed and ends. */
async function routesWithStatus(engine, children, printed) {
  const asked = engine.routes(5000);
  await engine.changed(() => children.length >= 1, "the status command");
  const child = children.shift();
  assert.ok(child.argv.includes("status"), `the probe ran no status command: ${JSON.stringify(child.argv)}`);
  child.line(printed);
  const told = engine.told.length + 1;
  child.exit(0);
  await engine.awaitTold(told);
  await asked;
}

// ---- the tree -------------------------------------------------------------------------------------------------------------

// The block is a VStack: a head line of the name, the status and the buttons, then the notes. Every id is unique.
test("CliHostSection.TheBlockIsAVStackOfAHeadAndNotes", () =>
  withSection({ edit: noStatusCommand }, async ({ engine }) => {
    await settled(engine);
    const tree = await treeOf(engine);
    assert.equal(tree.tag, "vstack", JSON.stringify(tree));
    const head = nodeOf(tree, "head");
    assert.equal(head?.tag, "hstack", "the block has no head line");
    assert.ok(head.children.some((node) => node.id === "state" && node.tag === "status"), "the head holds no status");
    assert.ok(head.children.some((node) => node.id === "name"), "the head holds no name");
    const ids = nodes(tree).map((node) => node.id).filter((id) => id !== undefined);
    assert.equal(new Set(ids).size, ids.length, `an id is used twice: ${ids.join(", ")}`);
  }));

// Every status answer sets the tree again, and each state has its own word and colour.
test("CliHostSection.EachStateHasItsWordAndItsColour", async () => {
  const cases = [
    { name: "not_installed", programs: {}, state: "danger" },
    { name: "unchecked", edit: noStatusCommand, state: "neutral" },
  ];
  for (const one of cases) {
    await withSection({ programs: one.programs, edit: one.edit }, async ({ engine }) => {
      await settled(engine);
      const status = nodeOf(await treeOf(engine), "state");
      assert.equal(keyOf(status), `${WORD}state_${one.name}`, JSON.stringify(status));
      assert.equal(status.state, one.state, JSON.stringify(status));
    });
  }
  await withSection({}, async ({ engine, children }) => {
    await routesWithStatus(engine, children, SUBSCRIBED);
    await settled(engine);
    const status = nodeOf(await treeOf(engine), "state");
    assert.equal(keyOf(status), `${WORD}state_ready`, JSON.stringify(status));
    assert.equal(status.state, "success");
  });
  await withSection({}, async ({ engine, children }) => {
    await routesWithStatus(engine, children, LOGGED_OUT);
    await settled(engine);
    const status = nodeOf(await treeOf(engine), "state");
    assert.equal(keyOf(status), `${WORD}state_logged_out`, JSON.stringify(status));
    assert.equal(status.state, "warning");
  });
});

// A button is drawn only for a target the manifest registered, and names that id; Refresh needs no target.
test("CliHostSection.ButtonsAreDrawnOnlyForRegisteredTargetsEachNamingItsId", () =>
  withSection({ edit: noStatusCommand }, async ({ engine }) => {
    await settled(engine);
    const buttons = buttonsOf(await treeOf(engine));
    for (const id of ["install", "login", "update"]) {
      const button = buttons.find((one) => one.id === id);
      assert.ok(button, `no ${id} button: ${buttons.map((one) => one.id).join(", ")}`);
      assert.equal(button.target, id, JSON.stringify(button));
    }
    const refresh = buttons.find((one) => one.id === "refresh");
    assert.ok(refresh, "no refresh button");
    assert.equal(refresh.target, undefined, "the refresh names a target");
  }));

// A plugin that registers no update target draws no Update.
test("CliHostSection.AFixtureWithNoUpdateTargetDrawsNoUpdate", () =>
  withSection({ vendor: "hosted_echo_no_update", edit: noStatusCommand }, async ({ engine }) => {
    await settled(engine);
    const ids = buttonsOf(await treeOf(engine)).map((node) => node.id);
    assert.ok(ids.includes("login") && ids.includes("install"), ids.join(", "));
    assert.ok(!ids.includes("update"), `an Update was drawn with no target registered: ${ids.join(", ")}`);
  }));

// The status answer no longer carries what the section holds now.
test("CliHostSection.TheStatusAnswerCarriesNoSectionFields", () =>
  withSection({ edit: noStatusCommand }, async ({ engine }) => {
    const answer = (await settled(engine)).body;
    for (const gone of ["notice", "install", "login", "update"]) {
      assert.ok(!(gone in answer), `the status still answers ${gone}: ${JSON.stringify(answer)}`);
    }
    assert.equal(typeof answer.state, "string");
  }));

// ---- the presses -------------------------------------------------------------------------------------------------------------

// Install offers the registered command, asks the person about exactly that command, and on a yes runs it once, in a tab, then says
// its routes changed and shows the outcome.
test("CliHostSection.InstallAsksThenRunsOnceInATabAndSaysRoutesChanged", () =>
  withSection({ programs: {}, edit: noStatusCommand }, async ({ engine, installs }) => {
    await settled(engine);
    await engine.press("install", "install");
    const [asked] = await engine.awaitConsents(1);
    assert.ok(String(asked.target_text).includes("install_echo"), `the question does not show the registered command: ${JSON.stringify(asked)}`);
    engine.answerConsent(asked.id, "yes");
    await engine.changed(() => installs.length >= 1, "the installer's run");
    assert.deepEqual(installs[0].argv, [INSTALL_PROGRAM, "install"]);
    assert.equal(installs[0].purpose, "install");
    assert.equal(installs[0].approval, "once", "an install is run in a tab, whatever the book holds");
    const told = engine.told.length + 1;
    installs[0].finish(0);
    await engine.awaitTold(told);
    await settled(engine);
    assert.ok((await routesChanged(engine)) >= 1, "the plugin did not say its routes changed after the install");
    assert.equal(keyOf(nodeOf(await treeOf(engine), "outcome")), `${WORD}account_outcome_installed`);
  }));

// A no to the question runs nothing, says nothing changed and shows the outcome.
test("CliHostSection.ANoToTheInstallQuestionRunsNothingAndIsShown", () =>
  withSection({ programs: {}, edit: noStatusCommand }, async ({ engine, installs }) => {
    await settled(engine);
    await engine.press("install", "install");
    const [asked] = await engine.awaitConsents(1);
    engine.answerConsent(asked.id, "no");
    await settled(engine);
    assert.equal(installs.length, 0, "a declined install ran");
    assert.equal(await routesChanged(engine), 0, "the routes were said to change after a no");
    assert.equal(keyOf(nodeOf(await treeOf(engine), "outcome")), `${WORD}account_outcome_declined`);
  }));

// Update offers its registered command as one the person asked for, so it is shown, and runs once in a tab.
test("CliHostSection.UpdateOffersItsTargetShownAndRunsOnceInATab", () =>
  withSection({ edit: noStatusCommand }, async ({ engine, installs }) => {
    await settled(engine);
    await engine.press("update", "update");
    const [asked] = await engine.awaitConsents(1);
    engine.answerConsent(asked.id, "yes");
    await engine.changed(() => installs.length >= 1, "the installer's run");
    assert.equal(installs[0].purpose, "update");
    assert.equal(installs[0].approval, "once", "a shown update is run in a tab");
    assert.ok(installs[0].argv.includes("upgrade"), JSON.stringify(installs[0].argv));
    installs[0].finish(0);
  }));

// Login opens the registered console and, when its window closes (matched by the console id the open answered), shows the outcome
// and says the routes changed.
test("CliHostSection.LoginOpensTheRegisteredConsoleAndItsCloseSaysRoutesChanged", () =>
  withSection({ edit: noStatusCommand }, async ({ engine, consoles }) => {
    await settled(engine);
    await engine.press("login", "login");
    await engine.changed(() => consoles.opened.length >= 1, "the login console");
    assert.deepEqual(consoles.opened[0].args, ["login"]);
    assert.ok(String(consoles.opened[0].program).endsWith("echo_cli"), consoles.opened[0].program);
    consoles.closeWindow({ ended: "exited", code: 0 });
    await engine.changed(async () => (await routesChanged(engine)) >= 1, "the routes changed");
    assert.equal(keyOf(nodeOf(await treeOf(engine), "outcome")), `${WORD}account_outcome_login_finished`);
  }));

// Login is off while the program is missing, and says to install it first.
test("CliHostSection.LoginIsOffWhileTheProgramIsMissing", () =>
  withSection({ programs: {}, edit: noStatusCommand }, async ({ engine }) => {
    await settled(engine);
    const login = nodeOf(await treeOf(engine), "login");
    assert.equal(login.off?.key, `${WORD}account_needs_install`, JSON.stringify(login));
  }));

// A press of a target the plugin did not register is refused by the engine, and the outcome names the target.
test("CliHostSection.AnUnregisteredTargetIsWordedByItsId", () =>
  withSection({ vendor: "hosted_echo_no_update", edit: noStatusCommand }, async ({ engine }) => {
    await settled(engine);
    await engine.press("update", "update");
    await settled(engine);
    const note = nodeOf(await treeOf(engine), "outcome");
    assert.equal(keyOf(note), `${WORD}account_unregistered`, JSON.stringify(note));
    assert.equal(note.words.args?.target, "update", JSON.stringify(note));
  }));

// Refresh reads the model list, shows how many models it read, says its routes changed and answers the account ask with `listed`.
test("CliHostSection.RefreshSavesTheListAndSaysRoutesChanged", () =>
  withSection({ edit: noStatusCommand }, async ({ engine, children }) => {
    await settled(engine);
    await engine.press("refresh");
    await engine.changed(() => children.length >= 1, "the model-list command");
    const child = children.shift();
    assert.ok(child.argv.includes("models"), JSON.stringify(child.argv));
    child.line('{"models":["large","huge"]}');
    const told = engine.told.length + 1;
    child.exit(0);
    await engine.awaitTold(told);
    await settled(engine);
    assert.ok((await routesChanged(engine)) >= 1);
    const note = nodeOf(await treeOf(engine), "outcome");
    assert.equal(keyOf(note), `${WORD}account_outcome_saved`, JSON.stringify(note));
    assert.equal(String(note.words.args?.count), "2", JSON.stringify(note));
  }));

// The account ask `refresh` (the engine's model drift check asks it) answers whether a list was read.
test("CliHostSection.TheAccountRefreshAnswersWhetherAListWasRead", () =>
  withSection({ edit: noStatusCommand }, async ({ engine, children }) => {
    const asked = engine.ask("account", "refresh", {});
    await engine.changed(() => children.length >= 1, "the model-list command");
    const child = children.shift();
    child.line('{"models":["large"]}');
    const told = engine.told.length + 1;
    child.exit(0);
    await engine.awaitTold(told);
    assert.deepEqual((await asked).body, { listed: true });
  }));

// While one of the plugin's own actions runs, every button is off with the busy word and an import of a route is told busy.
test("CliHostSection.EveryButtonIsOffWhileAnActionRunsAndAnImportIsBusy", () =>
  withSection({ edit: noStatusCommand }, async ({ engine, children }) => {
    await settled(engine);
    await engine.press("refresh");
    await engine.changed(() => children.length >= 1, "the model-list command");
    await settled(engine);
    const tree = await treeOf(engine);
    for (const button of buttonsOf(tree)) {
      assert.equal(button.off?.key, `${WORD}account_busy`, `${button.id} is not off while an action runs: ${JSON.stringify(button)}`);
    }
    const target = (await engine.ask("account", "import_target", { register: "echo-large" })).body;
    assert.equal(target.busy, true, JSON.stringify(target));
    children[0].exit(0);
  }));

// The routes are said to change only after an action a press began: a load, a status and a routes ask say nothing.
test("CliHostSection.RoutesChangedIsSaidOnlyAfterAPressedAction", () =>
  withSection({ edit: noStatusCommand }, async ({ engine }) => {
    await engine.routes(5000);
    await settled(engine);
    assert.equal(await routesChanged(engine), 0);
  }));
