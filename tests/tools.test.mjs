// The library's one filler of a CLI's tool call (lib/tools.js): each member a `tools` entry of a vendor's cli.json may hold, read
// into the call Beethoven decides.
// SPDX-License-Identifier: Apache-2.0
//
// Each case runs a script of its own in the plugin's VM (the run mode's module frame): it imports lib/tools.js and lib/facts.js
// of the library, writes its own tool table and its own inputs, and leaves the calls the library fills as JSON. What is pinned
// here is what the library does for an entry, whichever vendor writes one.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, vendorFacts } from "./cli_server.mjs";

/** Runs @p body after the imports of `tools` and `facts`, with `table` bound to @p table, `fill(name, input)` the call the library
 *  fills for the tool @p name of that table, and `fillWith(name, input, known)` the same when the hook hands it @p known. The
 *  body leaves its answer in globalThis.bvnCase as JSON text; answers that JSON. */
async function play(table, body) {
  const vendor = await loadVendor("hosted_echo_shared");
  try {
    const source =
      'import * as tools from "plugin:cli_host/lib/tools.js";\n' +
      'import * as facts from "plugin:cli_host/lib/facts.js";\n' +
      `const table = ${JSON.stringify(table)};\n` +
      "const fill = (name, input) => tools.callOf(name, input, { tools: table });\n" +
      "const fillWith = (name, input, known) => tools.callOf(name, input, { tools: table }, known);\n" +
      body;
    const answer = await vendor.engine.script(source);
    assert.equal(answer.error, undefined, answer.error);
    return answer.value;
  } finally {
    vendor.engine.stop();
  }
}

/** The calls the library fills for @p calls, the contents of a JavaScript list of `fill(name, input)` expressions, over @p table. */
const fills = (table, calls) => play(table, `globalThis.bvnCase = JSON.stringify([${calls}]);\n`);

/** The `served_args` of each call of @p calls over @p table, in their order. */
async function servedArgsOf(table, calls) {
  return (await fills(table, calls)).map((call) => (call && typeof call === "object" ? call.served_args : null));
}

/** A read's entry whose lines are named as @p window says. */
const readTable = (window) => ({ view: { form: "read", tool: "read_file", args: { path: "file" }, window, rewrite: "file" } });

/** The served arguments of a read of notes.txt with @p from and, unless empty, @p to. */
const lines = (from, to) => (to === "" ? { path: "notes.txt", from } : { path: "notes.txt", from, to });

/** The served arguments of a read of notes.txt that names no window. */
const wholeFile = { path: "notes.txt" };

// `args` copies an argument of the CLI's tool under Beethoven's name for it, as text: a member that holds no text is the empty
// text, a member the map does not name is not served, and the input comes back whole as the call's own arguments. An entry that
// names nothing more fills nothing more: no rewrite, no agent, and no refusal member at all.
test("CliHostTools.ArgsAreCopiedAsText", async () => {
  const table = { create: { form: "write", tool: "create_file", args: { path: "file", text: "content" } } };
  const said = await fills(table, 'fill("create", { file: "a.txt", content: "hi", mode: "fast" }), fill("create", { file: 7 })');
  assert.equal(said.length, 2);
  assert.deepEqual(said[0], {
    args: { file: "a.txt", content: "hi", mode: "fast" },
    served_tool: "create_file",
    served_args: { path: "a.txt", text: "hi" },
    rewrite_key: "",
    spawn: "",
  });
  assert.deepEqual(said[1].served_args, { path: "", text: "" }, "a member that holds no text is not the empty text");
});

// `flags` always sends its argument: true when the CLI's member is exactly true, false for anything else, an absent one included.
test("CliHostTools.AFlagIsAlwaysSent", async () => {
  const table = { edit: { tool: "replace_text", flags: { all: "replace_all" } } };
  assert.deepEqual(
    await servedArgsOf(table, 'fill("edit", { replace_all: true }), fill("edit", { replace_all: "true" }), fill("edit", { replace_all: false }), fill("edit", {})'),
    [{ all: true }, { all: false }, { all: false }, { all: false }],
  );
});

// `flags_if_true` sends its argument only when the CLI's member is exactly true; otherwise the served call does not hold it.
test("CliHostTools.AFlagIsSentOnlyWhenTrue", async () => {
  const table = { grep: { tool: "search", flags_if_true: { ignore_case: "-i" } } };
  assert.deepEqual(
    await servedArgsOf(table, 'fill("grep", { "-i": true }), fill("grep", { "-i": false }), fill("grep", { "-i": "yes" }), fill("grep", {})'),
    [{ ignore_case: true }, {}, {}, {}],
  );
});

// `set` sends a constant whatever the input holds: a true, a false and an empty text are each sent as written.
test("CliHostTools.ConstantsAreSetAnEmptyOneIncluded", async () => {
  const table = { list: { tool: "list_files", set: { regex: true, all: false, pattern: "" } } };
  assert.deepEqual(await servedArgsOf(table, 'fill("list", { pattern: "*.md", all: true }), fill("list", {})'), [
    { regex: true, all: false, pattern: "" },
    { regex: true, all: false, pattern: "" },
  ]);
});

// `first` takes the first of several members that holds text, behind that member's prefix: a glob as it is, else a file type as a
// glob; the empty text when none holds any (a member that holds something other than text holds none).
test("CliHostTools.TheFirstNonEmptyMemberIsTakenWithItsPrefix", async () => {
  const table = { grep: { tool: "search", first: { glob: [{ member: "glob" }, { member: "type", prefix: "*." }] } } };
  assert.deepEqual(
    await servedArgsOf(
      table,
      'fill("grep", { glob: "*.md", type: "ts" }), fill("grep", { type: "ts" }), fill("grep", { glob: "", type: "ts" }), fill("grep", {}), fill("grep", { type: 5 })',
    ),
    [{ glob: "*.md" }, { glob: "*.ts" }, { glob: "*.ts" }, { glob: "" }, { glob: "" }],
  );
});

// `refuse` gives the call its refusal, the rule's tell: when a member is set (there, and not null, empty or false), when a member
// holds no text, or when a member is exactly a value. Of a list of rules the first that holds speaks. A call no rule refuses has
// no refusal member at all.
test("CliHostTools.ARefusalWhenSetWhenEmptyAndWhenEqual", async () => {
  const table = {
    start: { tool: "run", refuse: { when_set: "run_in_background", tell: "serve.no_background" } },
    find: { tool: "web", refuse: { when_empty: "query", tell: "serve.denied" } },
    shell: {
      tool: "run",
      refuse: [
        { when_eq: "mode", value: "async", tell: "serve.no_background" },
        { when_eq: "detach", value: true, tell: "serve.denied" },
      ],
    },
  };
  const said = await fills(
    table,
    'fill("start", { run_in_background: true }), fill("start", { run_in_background: "yes" }),\n' +
      'fill("start", { run_in_background: false }), fill("start", { run_in_background: null }), fill("start", {}),\n' +
      'fill("find", {}), fill("find", { query: "" }), fill("find", { query: "harbour" }),\n' +
      'fill("shell", { mode: "async" }), fill("shell", { detach: true }), fill("shell", { mode: "async", detach: true }),\n' +
      'fill("shell", { mode: "sync", detach: false }), fill("shell", { detach: "true" })',
  );
  assert.equal(said.length, 13);
  const refusal = (at) => said[at].refusal ?? "(none)";
  assert.equal(refusal(0), "serve.no_background");
  assert.equal(refusal(1), "serve.no_background");
  assert.equal(refusal(2), "(none)", "a member that is false is set");
  assert.equal(refusal(3), "(none)", "a member that is null is set");
  assert.equal(refusal(4), "(none)", "a member that is absent is set");
  assert.equal(refusal(5), "serve.denied");
  assert.equal(refusal(6), "serve.denied");
  assert.equal(refusal(7), "(none)");
  assert.equal(refusal(8), "serve.no_background");
  assert.equal(refusal(9), "serve.denied", "the second rule of a list did not speak");
  assert.equal(refusal(10), "serve.no_background", "the first rule of a list that holds does not speak");
  assert.equal(refusal(11), "(none)");
  assert.equal(refusal(12), "(none)", "a value of another type is equal");
  assert.equal("refusal" in said[7], false, "a call no rule refuses carries a refusal member");
});

// `rewrite` names the member of the CLI's input a staged path is rewritten in; an entry that names none rewrites nothing.
test("CliHostTools.TheRewriteMemberIsNamed", async () => {
  const table = {
    read: { tool: "read_file", args: { path: "filePath" }, rewrite: "filePath" },
    fetch: { tool: "web", args: { url: "url" } },
  };
  const said = await fills(table, 'fill("read", { filePath: "a.txt" }), fill("fetch", { url: "https://example.com" })');
  assert.equal(said.length, 2);
  assert.equal(said[0].rewrite_key, "filePath");
  assert.equal(said[1].rewrite_key, "");
});

// `spawn` names the member that holds the agent a subagent is started as, and may name the one that holds its prompt: the prompt
// is carried only by an entry that names where it is.
test("CliHostTools.TheSpawnMemberNamesTheAgent", async () => {
  const table = {
    task: { form: "spawn", spawn: { agent: "subagent_type" } },
    agent: { form: "spawn", spawn: { agent: "subagent_type", prompt: "prompt" } },
  };
  const said = await fills(
    table,
    'fill("task", { subagent_type: "explore", prompt: "Read notes.txt." }), fill("task", {}),\n' +
      'fill("agent", { subagent_type: "general", prompt: "Read notes.txt." })',
  );
  assert.equal(said.length, 3);
  assert.equal(said[0].spawn, "explore");
  assert.equal(said[0].served_tool, "", "a start of a subagent is followed, not served");
  assert.equal("spawn_prompt" in said[0], false, "an entry that names no prompt member carries a prompt");
  assert.equal(said[1].spawn, "");
  assert.equal(said[2].spawn, "general");
  assert.equal(said[2].spawn_prompt, "Read notes.txt.");
});

// A window named by a first line and a number of lines, the first line counted from 1: the served read is given `from` and `to` as
// text. An input that names neither figure names no window; an absent, a zero or a negative first line is line 1; an absent, a zero
// or a negative count sends no `to`.
test("CliHostTools.AWindowByFirstAndCountFromOne", async () => {
  const table = readTable({ form: "first_and_count", counted_from: 1, first: "offset", count: "limit" });
  assert.deepEqual(
    await servedArgsOf(
      table,
      'fill("view", { file: "notes.txt", offset: 3, limit: 5 }), fill("view", { file: "notes.txt" }),\n' +
        'fill("view", { file: "notes.txt", limit: 5 }), fill("view", { file: "notes.txt", offset: 0, limit: 2 }),\n' +
        'fill("view", { file: "notes.txt", offset: -4, limit: 2 }), fill("view", { file: "notes.txt", offset: 3 }),\n' +
        'fill("view", { file: "notes.txt", offset: 3, limit: 0 }), fill("view", { file: "notes.txt", offset: 3, limit: -1 }),\n' +
        'fill("view", { file: "notes.txt", offset: "3", limit: "5" })',
    ),
    [lines("3", "7"), wholeFile, lines("1", "5"), lines("1", "2"), lines("1", "2"), lines("3", ""), lines("3", ""), lines("3", ""), wholeFile],
  );
});

// The same window with the first line counted from 0: line 0 is the first line, so `from` is one more than the CLI's figure. An
// absent or a negative first line is line 1; an absent, a zero or a negative count sends no `to`. An entry that does not say which of
// the two its CLI counts from is written wrong, and says so.
test("CliHostTools.AWindowByFirstAndCountFromZero", async () => {
  const table = readTable({ form: "first_and_count", counted_from: 0, first: "offset", count: "limit" });
  assert.deepEqual(
    await servedArgsOf(
      table,
      'fill("view", { file: "notes.txt", offset: 3, limit: 5 }), fill("view", { file: "notes.txt" }),\n' +
        'fill("view", { file: "notes.txt", limit: 2 }), fill("view", { file: "notes.txt", offset: 0, limit: 2 }),\n' +
        'fill("view", { file: "notes.txt", offset: -1, limit: 2 }), fill("view", { file: "notes.txt", offset: 2 }),\n' +
        'fill("view", { file: "notes.txt", offset: 2, limit: 0 }), fill("view", { file: "notes.txt", offset: 2, limit: -3 })',
    ),
    [lines("4", "8"), wholeFile, lines("1", "2"), lines("1", "2"), lines("1", "2"), lines("3", ""), lines("3", ""), lines("3", "")],
  );
  const unsaid = await play(
    readTable({ form: "first_and_count", first: "offset", count: "limit" }),
    'let failure = "";\n' +
      'try { fill("view", { file: "notes.txt", offset: 3 }); } catch (thrown) { failure = String(thrown && thrown.message); }\n' +
      "globalThis.bvnCase = JSON.stringify({ failure });\n",
  );
  assert.match(unsaid.failure, /counted from 0 or 1/, `a window that does not say where its lines are counted from was read: ${JSON.stringify(unsaid)}`);
});

// A window named as [first, last] in one member, both counted from 1. A member that is no list, or whose first is no number, names no
// window; a zero or a negative first line is line 1; an absent, a zero or a negative last line (the CLI's -1 reads to the end) sends
// no `to`.
test("CliHostTools.AWindowAsARangeInOneMember", async () => {
  const table = readTable({ form: "range", member: "view_range" });
  assert.deepEqual(
    await servedArgsOf(
      table,
      'fill("view", { file: "notes.txt", view_range: [3, 9] }), fill("view", { file: "notes.txt" }),\n' +
        'fill("view", { file: "notes.txt", view_range: [0, 9] }), fill("view", { file: "notes.txt", view_range: [-2, 9] }),\n' +
        'fill("view", { file: "notes.txt", view_range: [3] }), fill("view", { file: "notes.txt", view_range: [3, 0] }),\n' +
        'fill("view", { file: "notes.txt", view_range: [3, -1] }), fill("view", { file: "notes.txt", view_range: "3-9" }),\n' +
        'fill("view", { file: "notes.txt", view_range: [null, 9] })',
    ),
    [lines("3", "9"), wholeFile, lines("1", "9"), lines("1", "9"), lines("3", ""), lines("3", ""), lines("3", ""), wholeFile, wholeFile],
  );
});

// A window named by a first and a last line in two members, both counted from 1. An input that names neither names no window; an
// absent, a zero or a negative first line is line 1; an absent, a zero or a negative last line sends no `to`.
test("CliHostTools.AWindowByFirstAndLast", async () => {
  const table = readTable({ form: "first_and_last", first: "start_line", last: "end_line" });
  assert.deepEqual(
    await servedArgsOf(
      table,
      'fill("view", { file: "notes.txt", start_line: 3, end_line: 9 }), fill("view", { file: "notes.txt" }),\n' +
        'fill("view", { file: "notes.txt", end_line: 9 }), fill("view", { file: "notes.txt", start_line: 0, end_line: 9 }),\n' +
        'fill("view", { file: "notes.txt", start_line: -3, end_line: 9 }), fill("view", { file: "notes.txt", start_line: 3 }),\n' +
        'fill("view", { file: "notes.txt", start_line: 3, end_line: 0 }),\n' +
        'fill("view", { file: "notes.txt", start_line: 3, end_line: -1 })',
    ),
    [lines("3", "9"), wholeFile, lines("1", "9"), lines("1", "9"), lines("1", "9"), lines("3", ""), lines("3", ""), lines("3", "")],
  );
  const unknown = await play(
    readTable({ form: "pages" }),
    'let failure = "";\n' +
      'try { fill("view", { file: "notes.txt" }); } catch (thrown) { failure = String(thrown && thrown.message); }\n' +
      "globalThis.bvnCase = JSON.stringify({ failure });\n",
  );
  assert.match(unknown.failure, /no known form/, `a window of a form the library does not know was read: ${JSON.stringify(unknown)}`);
});

// A window whose entry refuses a negative first line (a CLI that counts such a line from the file's end, which a served read cannot
// carry): the call is refused with the entry's tell and no window is sent, while the path and the rewrite member stay. A first line
// of zero is not negative.
test("CliHostTools.ANegativeFirstLineIsRefusedWhereTheWindowSaysSo", async () => {
  const table = readTable({ form: "first_and_count", counted_from: 1, first: "offset", count: "limit", refuse_negative_first: "serve.denied" });
  const said = await fills(table, 'fill("view", { file: "notes.txt", offset: -1, limit: 5 }), fill("view", { file: "notes.txt", offset: 0, limit: 5 })');
  assert.equal(said.length, 2);
  assert.equal(said[0].refusal ?? "(none)", "serve.denied");
  assert.deepEqual(said[0].served_args, wholeFile, "a refused first line still sent a window");
  assert.equal(said[0].rewrite_key, "file");
  assert.equal("refusal" in said[1], false);
  assert.deepEqual(said[1].served_args, lines("1", "5"));
});

// A vendor's aliases are applied before the map reads the input: an argument a model put under another name is served under the
// entry's own, the call's arguments hold it under its own name and no longer under the other, and an argument already there is the
// one served.
test("CliHostTools.AliasesAreAppliedBeforeTheMap", async () => {
  const table = {
    read: { form: "read", tool: "read_file", aliases: { filePath: ["path", "file"] }, args: { path: "filePath" }, rewrite: "filePath" },
  };
  const said = await fills(table, 'fill("read", { path: "a.txt" }), fill("read", { filePath: "own.txt", file: "other.txt" })');
  assert.equal(said.length, 2);
  assert.deepEqual(said[0].served_args, { path: "a.txt" });
  assert.deepEqual(said[0].args, { filePath: "a.txt" });
  assert.deepEqual(said[1].served_args, { path: "own.txt" });
  assert.deepEqual(said[1].args, { filePath: "own.txt" });
});

// A mapping the members cannot say names a function the vendor exports (`by`) and says why (`note`): the function is called with
// the named arguments and the entry after the entry's own members were applied, and what it answers replaces what they filled. An
// entry with `by` and no note fails, and so does one that names a function the vendor does not export.
test("CliHostTools.AMappingTheFormsCannotSayNamesAFunction", async () => {
  const table = {
    apply_patch: { form: "edit", tool: "apply_patch", rewrite: "input", by: "patchCall", note: "a patch names its files inside its own text" },
    unsaid: { form: "edit", tool: "apply_patch", by: "patchCall" },
    absent: { form: "edit", tool: "apply_patch", by: "noSuchExport", note: "names a function that is not there" },
    inherited: { form: "edit", tool: "apply_patch", by: "constructor", note: "a name every object has" },
  };
  const said = await play(
    table,
    "facts.bindVendor({ patchCall: (args, entry) => ({ served_args: { patch: String(args.input).toUpperCase(), by: entry.by } }) });\n" +
      "const tried = (name) => {\n" +
      '  try { return { call: fill(name, { input: "abc" }) }; } catch (thrown) { return { failure: String(thrown && thrown.message) }; }\n' +
      "};\n" +
      'globalThis.bvnCase = JSON.stringify({ named: tried("apply_patch"), unsaid: tried("unsaid"), absent: tried("absent"), inherited: tried("inherited") });\n',
  );
  const named = said.named.call;
  assert.ok(named && typeof named === "object", JSON.stringify(said));
  assert.equal(named.served_tool, "apply_patch");
  assert.deepEqual(named.served_args, { patch: "ABC", by: "patchCall" });
  assert.equal(named.rewrite_key, "input", "what the function did not answer was not kept from the entry");
  assert.match(said.unsaid.failure ?? "", /no note/, `an entry filled by a function with no note was read: ${JSON.stringify(said)}`);
  assert.match(said.absent.failure ?? "", /noSuchExport/, `an entry that names a function the vendor does not export was read: ${JSON.stringify(said)}`);
  assert.match(said.inherited.failure ?? "", /does not export/, `a name every object has was taken for an export: ${JSON.stringify(said)}`);
});

// A tool the table does not name is no call (the vendor then reads it as a tool of a server, or as nothing). An entry is found by its
// key, then by the name its hook calls it; a name every object has finds none.
test("CliHostTools.AToolTheTableDoesNotNameIsNoCall", async () => {
  const table = {
    shell_command: { form: "command", hook_name: "Bash", tool: "run", args: { line: "command" } },
    skill: { form: "deny", tell: "serve.denied" },
  };
  const said = await fills(
    table,
    'fill("web_fetch", { url: "https://example.com" }), fill("constructor", {}),\n' + 'fill("Bash", { command: "git status" }), fill("skill", { name: "x" })',
  );
  assert.equal(said.length, 4);
  assert.equal(said[0], null);
  assert.equal(said[1], null);
  assert.equal(said[2].served_tool, "run");
  assert.deepEqual(said[2].served_args, { line: "git status" });
  // An entry that serves nothing (a denied tool) is a call that fills nothing: the table's own form and tell speak for it.
  assert.deepEqual(said[3], { args: { name: "x" }, served_tool: "", served_args: {}, rewrite_key: "", spawn: "" });
});

// A function a mapping names is handed what the vendor's hook knows beside the tool's arguments, as its third argument: a served
// argument that is no argument of the tool (the folder the hook's own input names) is filled from it. A call filled with nothing
// known hands the function nothing.
test("CliHostTools.AFunctionIsHandedWhatTheHookKnows", async () => {
  const table = { shell: { form: "command", tool: "run", by: "commandFolder", note: "the folder is the hook's own, no argument of the tool" } };
  const said = await play(
    table,
    "facts.bindVendor({ commandFolder: (args, entry, known) =>\n" +
      '  ({ served_args: { cwd: known === undefined ? "(nothing handed)" : String(known.cwd) } }) });\n' +
      'globalThis.bvnCase = JSON.stringify({ known: fillWith("shell", { command: "ls" }, { cwd: "/work" }), bare: fill("shell", { command: "ls" }) });\n',
  );
  assert.equal(said.known.served_args.cwd, "/work", `the function was not handed what the hook knows: ${JSON.stringify(said.known)}`);
  assert.equal(said.bare.served_args.cwd, "(nothing handed)", JSON.stringify(said.bare));
});

// The served arguments a function answers are laid over the ones the entry's own members filled, argument by argument: an argument
// the function does not answer stays as the entry filled it, one it answers under the same name is the function's. Every other
// member it answers replaces the filled one whole, and one it does not answer stays the entry's.
test("CliHostTools.AFunctionsServedArgumentsAreLaidOverTheFilledOnes", async () => {
  const table = {
    shell: { form: "command", tool: "run", args: { line: "command", cwd: "workdir" }, rewrite: "command", by: "commandFolder", note: "the folder is the hook's own, no argument of the tool" },
    grep: { form: "stage_tree", tool: "search", args: { text: "query" }, rewrite: "path", by: "oneGlob", note: "the glob is a list or a text" },
  };
  const said = await play(
    table,
    'facts.bindVendor({ commandFolder: () => ({ served_args: { cwd: "/hook" } }),\n' +
      '                   oneGlob: (args) => ({ served_args: { glob: String(args.includes[0]) }, rewrite_key: "includes" }) });\n' +
      'globalThis.bvnCase = JSON.stringify([fill("shell", { command: "ls", workdir: "/model" }),\n' +
      '                                     fill("grep", { query: "needle", includes: ["*.ts"] })]);\n',
  );
  assert.equal(said.length, 2);
  assert.deepEqual(said[0].served_args, { line: "ls", cwd: "/hook" }, `the function's one argument did not lie over the filled ones: ${JSON.stringify(said[0])}`);
  assert.equal(said[0].rewrite_key, "command", "a member the function did not answer was not kept");
  assert.deepEqual(said[1].served_args, { text: "needle", glob: "*.ts" }, JSON.stringify(said[1]));
  assert.equal(said[1].rewrite_key, "includes", "a member the function answered did not replace the entry's");
});

// A window by first and count whose entry names the count a read takes when the input names none (`count_when_absent`, the CLI's
// own read length): a first line with no count runs on for that many lines, and so does a first line of zero; a count the input
// gives wins; an input that names neither names no window; and a count the input gives that is not positive still sends no `to`.
test("CliHostTools.AWindowTakesItsCountWhenTheInputNamesNone", async () => {
  const table = readTable({ form: "first_and_count", counted_from: 1, first: "offset", count: "limit", count_when_absent: 2000 });
  assert.deepEqual(
    await servedArgsOf(
      table,
      'fill("view", { file: "notes.txt", offset: 3 }), fill("view", { file: "notes.txt", offset: 0 }),\n' +
        'fill("view", { file: "notes.txt", offset: 3, limit: 5 }), fill("view", { file: "notes.txt", limit: 5 }),\n' +
        'fill("view", { file: "notes.txt" }), fill("view", { file: "notes.txt", offset: 3, limit: 0 })',
    ),
    [lines("3", "2002"), lines("1", "2000"), lines("3", "7"), lines("1", "5"), wholeFile, lines("3", "")],
  );
});

// Every vendor says in its own facts how its CLI names a tool of Beethoven's server: the server's name (`mcp_server`) and the form of
// the name (`served_tool`), a pattern over {server} and {tool}, or, for a CLI that reaches a server's tool through a tool of its own,
// the wrapper: the tool, the pattern of the name and the arguments that carry the name, the server and the input.
test("VendorTool.EveryVendorsFactsSayHowItsCliNamesAServedTool", () => {
  const directMcp = { name: "mcp__{server}__{tool}" };
  const grokWrapper = { wrapper: { tool: "use_tool", name: "{server}__{tool}", name_arg: "tool_name", input_arg: "tool_input" } };
  const agyWrapper = { wrapper: { tool: "call_mcp_tool", name: "{tool}", server_arg: "ServerName", name_arg: "ToolName", input_arg: "Arguments" } };
  const vendors = [
    ["claude_code_cli", directMcp],
    ["codex_cli", directMcp],
    ["opencode_cli", { name: "{server}_{tool}" }],
    ["grok_cli", grokWrapper],
    ["antigravity_cli", agyWrapper],
  ];
  for (const [folder, expected] of vendors) {
    const facts = vendorFacts(folder);
    assert.equal(facts.mcp_server, "bvn", `${folder}: the facts do not name the server`);
    assert.ok("served_tool" in facts, `${folder}: the facts say nothing of how the CLI names a served tool`);
    assert.deepEqual(facts.served_tool, expected, folder);
    assert.equal("served_tool_name" in facts, false, `${folder}: the one hand pattern is replaced by served_tool`);
  }
});

// Every vendor says in its own facts which tool of Beethoven's each of its own tools serves: a `tool` member on the tool's entry. A
// tool that serves two tools (Codex's apply_patch) carries no `tool`, and a tool that two of a vendor's tools serve is named by the
// one entry that marks it (`names_tool`), or by none.
test("VendorTool.ANativeToolNamesItsToolInTheFacts", () => {
  const vendors = {
    claude_code_cli: { Read: "read_file", Write: "create_file", Edit: "replace_text", Bash: "run", PowerShell: "run", Grep: "search", Glob: "list_files", WebFetch: "web", WebSearch: "web" },
    opencode_cli: { read: "read_file", write: "create_file", edit: "replace_text", bash: "run", grep: "search", glob: "list_files", webfetch: "web", websearch: "web" },
    grok_cli: { read_file: "read_file", write: "create_file", search_replace: "replace_text", run_terminal_command: "run", grep: "search", list_dir: "list_files", web_search: "web", web_fetch: "web" },
    antigravity_cli: { view_file: "read_file", write_to_file: "create_file", replace_file_content: "replace_text", run_command: "run", grep_search: "search", read_url_content: "web", search_web: "web" },
    codex_cli: { shell_command: "run" },
  };
  for (const [folder, natives] of Object.entries(vendors)) {
    const facts = vendorFacts(folder);
    assert.ok(facts.tools, `${folder} has no tools table`);
    for (const [vendorTool, tool] of Object.entries(natives)) {
      assert.ok(vendorTool in facts.tools, `${folder}: the tools table has no entry for ${vendorTool}`);
      assert.equal(facts.tools[vendorTool].tool ?? "", tool, `${folder}/${vendorTool}: the entry does not say which tool of Beethoven's the tool serves`);
    }
  }
});

// No tool of Beethoven's own server is listed by hand in a vendor's tools table: a vendor's facts say how its CLI names a served tool
// (`served_tool`), and a call of such a tool is formed from that and the server, so a list of one entry for each tool
// (mcp__bvn__open_wave, bvn_open_wave) is a second statement of the same fact.
test("VendorTool.NoServedToolIsListedByHandInAVendorsTools", () => {
  for (const [folder, prefix] of [["claude_code_cli", "mcp__bvn__"], ["opencode_cli", "bvn_"], ["codex_cli", "mcp__bvn__"]]) {
    const facts = vendorFacts(folder);
    assert.ok(facts.tools, `${folder} has no tools table`);
    const listed = Object.keys(facts.tools).filter((key) => key.startsWith(prefix));
    assert.equal(listed.length, 0, `${folder}: ${listed.length} served tools are listed by hand, the first ${listed[0]}`);
  }
});
