// The library's one filler of a CLI's tool call (lib/tools.js): each member a `tools` entry of a vendor's cli.json may hold, read
// into the call Beethoven decides.
// SPDX-License-Identifier: Apache-2.0
//
// Each case plays a vendor's hook inputs through a live call of a made-up vendor whose tools table the case writes (the fixture's
// translator fills each tool from its entry with this library's filler), and asserts what the host is asked to serve.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn, vendorFacts } from "./cli_server.mjs";

/** A vendor hook input: the tool, its input, the tool use id and the agent the CLI names. */
const vendorInput = (tool, args, id, agent) => JSON.stringify({ tool_name: tool, tool_input: args, tool_use_id: id, agent_id: agent });

/** Whether the hook's answer allowed the call; a hook that failed (the entry is written wrong) allows nothing. */
function allowed(answer) {
  try {
    return JSON.parse(answer.out).allow === true;
  } catch (failure) {
    return false;
  }
}

/** Plays hook inputs, [tool, input] each, on the key of a live call of a vendor whose tools table is @p table, and answers, for
 *  each, { served, started, allowed }: the serve the host was asked to decide (a refused or denied call is asked too, carrying its
 *  tell; null when nothing was asked: the entry is written wrong, or a form that rewrites a member lacks it), the start of a
 *  subagent it was asked to decide (null when the call is no start) and whether the hook allowed the call. What the host sees of a
 *  tool entry is this: the tool, the arguments and the tell it is put with. */
async function through(table, calls) {
  const vendor = await loadVendor("hosted_echo_shared", { edit: (facts) => { facts.tools = table; } });
  const { engine } = vendor;
  try {
    const serves = [];
    const starts = [];
    engine.onExit("serve", (frame) => {
      if (frame.op === "open_key") {
        return { ok: true, stage_root: `/ram/served/${frame.key}/project`, working_dir: "", server_name: "bvn", served: [] };
      }
      if (frame.op === "spawn") {
        starts.push(frame);
        return { allow: false, reason: "no" };
      }
      if (frame.op === "serve") {
        serves.push(frame);
        return { allow: true };
      }
      return {};
    });
    const token = (await engine.agent("lead")).token;
    const call = engine.post(turn(vendor, "ping", { messages: [{ role: "user", content: "ping", text: "ping", segments: [] }] }), token);
    call.catch(() => {});
    const process = server(await engine.nextSpawn());
    await process.awaitLines(1);
    const id = process.callOf("ping");
    const results = [];
    for (const [tool, input] of calls) {
      const before = serves.length;
      const startsBefore = starts.length;
      const answer = await engine.hook("run-key-1", vendorInput(tool, input, `u${results.length}`, id)).catch(() => ({ out: "" }));
      results.push({
        served: serves.length > before ? serves[serves.length - 1] : null,
        started: starts.length > startsBefore ? starts[starts.length - 1] : null,
        allowed: allowed(answer),
      });
    }
    return results;
  } finally {
    vendor.engine.stop();
  }
}

/** The served arguments of each call of @p calls over @p table, in their order (null for a call that was not served). */
async function servedArgsOf(table, calls) {
  return (await through(table, calls)).map((result) => (result.served === null ? null : result.served.args));
}

/** A read's entry whose lines are named as @p window says. */
const readTable = (window) => ({ view: { form: "read", tool: "read_file", args: { path: "file" }, window, rewrite: "file" } });

/** The hook input of a read of notes.txt, with @p more members. */
const viewOf = (more = {}) => ["view", { file: "notes.txt", ...more }];

/** The served arguments of a read of notes.txt with @p from and, unless empty, @p to. */
const lines = (from, to) => (to === "" ? { path: "notes.txt", from } : { path: "notes.txt", from, to });

/** The served arguments of a read of notes.txt that names no window. */
const wholeFile = { path: "notes.txt" };

// A tool entry's members decide the tool and the arguments the host is asked to serve. `args` copies an argument of the CLI's tool
// under Beethoven's name for it, as text: a member that holds no text is the empty text, and a member the map does not name is not
// served. An entry that names nothing more serves nothing more.
test("CliHostTools.TheServedCallHoldsTheArgumentsTheEntryMaps", async () => {
  const table = { create: { form: "answer", tool: "create_file", args: { path: "file", text: "content" } } };
  const said = await through(table, [["create", { file: "a.txt", content: "hi", mode: "fast" }], ["create", { file: 7 }]]);
  assert.equal(said[0].served.served_tool, "create_file");
  assert.deepEqual(said[0].served.args, { path: "a.txt", text: "hi" });
  assert.deepEqual(said[1].served.args, { path: "", text: "" }, "a member that holds no text is not the empty text");
});

// `flags` always sends its argument (true only when the CLI's member is exactly true), `flags_if_true` sends it only then, and `set`
// sends a constant whatever the input holds, an empty text and a false included.
test("CliHostTools.FlagsAndConstantsAreServedAsTheEntrySays", async () => {
  const always = { edit: { form: "answer", tool: "replace_text", flags: { all: "replace_all" } } };
  assert.deepEqual(
    await servedArgsOf(always, [["edit", { replace_all: true }], ["edit", { replace_all: "true" }], ["edit", { replace_all: false }], ["edit", {}]]),
    [{ all: true }, { all: false }, { all: false }, { all: false }],
  );
  const onlyTrue = { grep: { form: "answer", tool: "search", flags_if_true: { ignore_case: "-i" } } };
  assert.deepEqual(
    await servedArgsOf(onlyTrue, [["grep", { "-i": true }], ["grep", { "-i": false }], ["grep", { "-i": "yes" }], ["grep", {}]]),
    [{ ignore_case: true }, {}, {}, {}],
  );
  const constants = { list: { form: "answer", tool: "list_files", set: { regex: true, all: false, pattern: "" } } };
  assert.deepEqual(await servedArgsOf(constants, [["list", { pattern: "*.md", all: true }], ["list", {}]]), [
    { regex: true, all: false, pattern: "" },
    { regex: true, all: false, pattern: "" },
  ]);
});

// `first` takes the first of several members that holds text, behind that member's prefix: a glob as it is, else a file type as a
// glob; the empty text when none holds any (a member that holds something other than text holds none).
test("CliHostTools.TheFirstNonEmptyMemberIsServedWithItsPrefix", async () => {
  const table = { grep: { form: "answer", tool: "search", first: { glob: [{ member: "glob" }, { member: "type", prefix: "*." }] } } };
  assert.deepEqual(
    await servedArgsOf(table, [["grep", { glob: "*.md", type: "ts" }], ["grep", { type: "ts" }], ["grep", { glob: "", type: "ts" }], ["grep", {}], ["grep", { type: 5 }]]),
    [{ glob: "*.md" }, { glob: "*.ts" }, { glob: "*.ts" }, { glob: "" }, { glob: "" }],
  );
});

// `refuse` gives the call its refusal, the rule's tell: when a member is set (there, and not null, empty or false), when a member
// holds no text, or when a member is exactly a value; of a list of rules the first that holds speaks. The serve handler is asked
// about the call with that tell, and a call no rule refuses carries none.
test("CliHostTools.ACallAnEntryRefusesIsServedNothing", async () => {
  const table = {
    start: { form: "answer", tool: "run", refuse: { when_set: "run_in_background", tell: "serve.no_background" } },
    find: { form: "answer", tool: "web", refuse: { when_empty: "query", tell: "serve.denied" } },
    shell: {
      form: "answer",
      tool: "run",
      refuse: [
        { when_eq: "mode", value: "async", tell: "serve.no_background" },
        { when_eq: "detach", value: true, tell: "serve.denied" },
      ],
    },
  };
  const said = await through(table, [
    ["start", { run_in_background: true }], ["start", { run_in_background: "yes" }], ["start", { run_in_background: false }],
    ["start", { run_in_background: null }], ["start", {}],
    ["find", {}], ["find", { query: "" }], ["find", { query: "harbour" }],
    ["shell", { mode: "async" }], ["shell", { detach: true }], ["shell", { mode: "async", detach: true }],
    ["shell", { mode: "sync", detach: false }], ["shell", { detach: "true" }],
  ]);
  const tells = said.map((one) => one.served.refusal || "(none)");
  assert.deepEqual(tells, [
    "serve.no_background", "serve.no_background", "(none)", "(none)", "(none)",
    "serve.denied", "serve.denied", "(none)",
    "serve.no_background", "serve.denied", "serve.no_background", "(none)", "(none)",
  ]);
});

// `rewrite` names the member of the CLI's input a staged path is rewritten in: the host is asked to rewrite that member, and an
// entry that names none rewrites nothing. A read whose input lacks that member is refused before anything is served.
test("CliHostTools.TheRewriteMemberIsTheOneTheEntryNames", async () => {
  const table = {
    read: { form: "read", tool: "read_file", args: { path: "filePath" }, rewrite: "filePath" },
    fetch: { form: "answer", tool: "web", args: { url: "url" } },
  };
  const said = await through(table, [["read", { filePath: "a.txt" }], ["fetch", { url: "https://example.com" }], ["read", { other: "a.txt" }]]);
  assert.equal(said[0].served.rewrite_key, "filePath");
  assert.equal(said[1].served.rewrite_key, "");
  assert.equal(said[2].served, null, "a read with no member to rewrite was served");
  assert.equal(said[2].allowed, false);
});

// A window named by a first line and a number of lines, the first line counted from 1: the served read is given `from` and `to` as
// text. An input that names neither figure names no window; an absent, a zero or a negative first line is line 1; an absent, a zero
// or a negative count sends no `to`. The same with the first line counted from 0 (line 0 is the first line), and an entry that does
// not say which of the two its CLI counts from is written wrong: its call is not served.
test("CliHostTools.AWindowByFirstAndCountIsServedAsFromAndTo", async () => {
  const fromOne = readTable({ form: "first_and_count", counted_from: 1, first: "offset", count: "limit" });
  assert.deepEqual(
    await servedArgsOf(fromOne, [
      viewOf({ offset: 3, limit: 5 }), viewOf(), viewOf({ limit: 5 }), viewOf({ offset: 0, limit: 2 }), viewOf({ offset: -4, limit: 2 }),
      viewOf({ offset: 3 }), viewOf({ offset: 3, limit: 0 }), viewOf({ offset: 3, limit: -1 }), viewOf({ offset: "3", limit: "5" }),
    ]),
    [lines("3", "7"), wholeFile, lines("1", "5"), lines("1", "2"), lines("1", "2"), lines("3", ""), lines("3", ""), lines("3", ""), wholeFile],
  );
  const fromZero = readTable({ form: "first_and_count", counted_from: 0, first: "offset", count: "limit" });
  assert.deepEqual(
    await servedArgsOf(fromZero, [
      viewOf({ offset: 3, limit: 5 }), viewOf(), viewOf({ limit: 2 }), viewOf({ offset: 0, limit: 2 }), viewOf({ offset: -1, limit: 2 }),
      viewOf({ offset: 2 }), viewOf({ offset: 2, limit: 0 }), viewOf({ offset: 2, limit: -3 }),
    ]),
    [lines("4", "8"), wholeFile, lines("1", "2"), lines("1", "2"), lines("1", "2"), lines("3", ""), lines("3", ""), lines("3", "")],
  );
  const unsaid = await through(readTable({ form: "first_and_count", first: "offset", count: "limit" }), [viewOf({ offset: 3 })]);
  assert.equal(unsaid[0].served, null, "a window that does not say where its lines are counted from was served");
  assert.equal(unsaid[0].allowed, false);
});

// A window whose entry names the count a read takes when the input names none (`count_when_absent`, the CLI's own read length): a
// first line with no count runs on for that many lines, and so does a first line of zero; a count the input gives wins; an input that
// names neither names no window; a count the input gives that is not positive still sends no `to`.
test("CliHostTools.AWindowTakesItsCountWhenTheInputNamesNone", async () => {
  const table = readTable({ form: "first_and_count", counted_from: 1, first: "offset", count: "limit", count_when_absent: 2000 });
  assert.deepEqual(
    await servedArgsOf(table, [viewOf({ offset: 3 }), viewOf({ offset: 0 }), viewOf({ offset: 3, limit: 5 }), viewOf({ limit: 5 }), viewOf(), viewOf({ offset: 3, limit: 0 })]),
    [lines("3", "2002"), lines("1", "2000"), lines("3", "7"), lines("1", "5"), wholeFile, lines("3", "")],
  );
});

// A window named as [first, last] in one member, both counted from 1. A member that is no list, or whose first is no number, names no
// window; a zero or a negative first line is line 1; an absent, a zero or a negative last line (the CLI's -1 reads to the end) sends
// no `to`.
test("CliHostTools.AWindowAsARangeInOneMemberIsServedAsFromAndTo", async () => {
  const table = readTable({ form: "range", member: "view_range" });
  assert.deepEqual(
    await servedArgsOf(table, [
      viewOf({ view_range: [3, 9] }), viewOf(), viewOf({ view_range: [0, 9] }), viewOf({ view_range: [-2, 9] }), viewOf({ view_range: [3] }),
      viewOf({ view_range: [3, 0] }), viewOf({ view_range: [3, -1] }), viewOf({ view_range: "3-9" }), viewOf({ view_range: [null, 9] }),
    ]),
    [lines("3", "9"), wholeFile, lines("1", "9"), lines("1", "9"), lines("3", ""), lines("3", ""), lines("3", ""), wholeFile, wholeFile],
  );
});

// A window named by a first and a last line in two members, both counted from 1. An input that names neither names no window; an
// absent, a zero or a negative first line is line 1; an absent, a zero or a negative last line sends no `to`. A window of a form the
// library does not know is written wrong: its call is not served.
test("CliHostTools.AWindowByFirstAndLastIsServedAsFromAndTo", async () => {
  const table = readTable({ form: "first_and_last", first: "start_line", last: "end_line" });
  assert.deepEqual(
    await servedArgsOf(table, [
      viewOf({ start_line: 3, end_line: 9 }), viewOf(), viewOf({ end_line: 9 }), viewOf({ start_line: 0, end_line: 9 }),
      viewOf({ start_line: -3, end_line: 9 }), viewOf({ start_line: 3 }), viewOf({ start_line: 3, end_line: 0 }), viewOf({ start_line: 3, end_line: -1 }),
    ]),
    [lines("3", "9"), wholeFile, lines("1", "9"), lines("1", "9"), lines("1", "9"), lines("3", ""), lines("3", ""), lines("3", "")],
  );
  const unknown = await through(readTable({ form: "pages" }), [viewOf()]);
  assert.equal(unknown[0].served, null, "a window of a form the library does not know was served");
  assert.equal(unknown[0].allowed, false);
});

// A window whose entry refuses a negative first line (a CLI that counts such a line from the file's end, which a served read cannot
// carry): the call carries the entry's tell and no window, while the path and the rewrite member stay. A first line of zero is not
// negative: it is served from line 1 and carries no tell.
test("CliHostTools.ANegativeFirstLineIsRefusedWhereTheWindowSaysSo", async () => {
  const table = readTable({ form: "first_and_count", counted_from: 1, first: "offset", count: "limit", refuse_negative_first: "serve.denied" });
  const said = await through(table, [viewOf({ offset: -1, limit: 5 }), viewOf({ offset: 0, limit: 5 })]);
  assert.equal(said[0].served.refusal, "serve.denied");
  assert.deepEqual(said[0].served.args, wholeFile, "a refused first line still sent a window");
  assert.equal(said[0].served.rewrite_key, "file");
  assert.equal(said[1].served.refusal, "");
  assert.deepEqual(said[1].served.args, lines("1", "5"));
});

// A vendor's aliases are applied before the map reads the input: an argument a model put under another name is served under the
// entry's own, and an argument already there under the entry's own name is the one served.
test("CliHostTools.AnAliasedArgumentIsServedUnderTheEntrysOwnName", async () => {
  const table = { read: { form: "read", tool: "read_file", aliases: { filePath: ["path", "file"] }, args: { path: "filePath" }, rewrite: "filePath" } };
  const said = await through(table, [["read", { path: "a.txt" }], ["read", { filePath: "own.txt", file: "other.txt" }]]);
  assert.deepEqual(said[0].served.args, { path: "a.txt" });
  assert.deepEqual(said[1].served.args, { path: "own.txt" });
});

// A tool the table does not name is put to the serve handler as a denied tool that serves nothing (the vendor then reads it as a tool
// of a server, or as nothing). An entry is found by its key, then by the name its hook calls it; a name every object has finds none;
// an entry of the deny form carries its own tell.
test("CliHostTools.AToolTheTableDoesNotNameIsPutAsADeniedTool", async () => {
  const table = {
    shell_command: { form: "answer", hook_name: "Bash", tool: "run", args: { line: "command" } },
    skill: { form: "deny", tell: "serve.denied" },
  };
  const said = await through(table, [["web_fetch", { url: "https://example.com" }], ["constructor", {}], ["Bash", { command: "git status" }], ["skill", { name: "x" }]]);
  for (const at of [0, 1]) {
    assert.equal(said[at].served.form, "deny", "a tool the table does not name was not put as denied");
    assert.equal(said[at].served.served_tool, "");
    assert.equal(said[at].served.refusal, "");
  }
  assert.equal(said[2].served.served_tool, "run");
  assert.deepEqual(said[2].served.args, { line: "git status" });
  assert.equal(said[3].served.form, "deny");
  assert.equal(said[3].served.served_tool, "");
  assert.equal(said[3].served.refusal, "serve.denied");
});

// `spawn` names the member that holds the agent a subagent is started as, and may name the one that holds its prompt: the prompt
// is carried only by an entry that names where it is. A start of a subagent is put to the agent as a start, never served.
test("CliHostTools.AStartOfASubagentNamesItsAgentAndItsPrompt", async () => {
  const table = {
    task: { form: "spawn", spawn: { agent: "subagent_type" } },
    agent: { form: "spawn", spawn: { agent: "subagent_type", prompt: "prompt" } },
  };
  const said = await through(table, [
    ["task", { subagent_type: "explore", prompt: "Read notes.txt." }], ["task", {}], ["agent", { subagent_type: "general", prompt: "Read notes.txt." }],
  ]);
  assert.deepEqual(said.map((one) => one.served), [null, null, null], "a start of a subagent was served");
  assert.equal(said[0].started.hook.spawn, "explore");
  assert.equal("spawn_prompt" in said[0].started.hook, false, "an entry that names no prompt member carries a prompt");
  assert.equal(said[1].started.hook.spawn, "");
  assert.equal(said[2].started.hook.spawn, "general");
  assert.equal(said[2].started.hook.spawn_prompt, "Read notes.txt.");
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
