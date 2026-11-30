// tools.js: a tool call of a CLI, filled from the tool's entry in the vendor's facts.
//
// A vendor's cli.json names each tool of its CLI under `tools`. An entry that serves a tool of Beethoven's, or follows one,
// says there how the call is filled; no function of the vendor's repeats it.
//
// Contract:
//
//   callOf(name, input, toolFacts, known)   the call of the tool the CLI names @p name with the input @p input, filled from
//                                    the entry of @p toolFacts (the vendor's facts, as a hook is given them):
//                                    {args, served_tool, served_args, rewrite_key, spawn}, and `refusal` only when the entry
//                                    refuses the call (`spawn_prompt` only when the entry names where the prompt is).
//                                    null when the table names no such tool (by its key, then by its hook_name).
//                                    @p known is what the vendor's hook knows beside the tool's arguments (the folder the
//                                    hook's own input names, the folder its call was opened in); a vendor whose calls are
//                                    filled from their arguments alone passes none. The library reads nothing of it: it
//                                    is handed to the entry's function (`by`) and to nothing else.
//
// The entry's members, each optional, laid into `served_args` in this order:
//
//   aliases          the other names a model puts an argument under, applied first by facts.namedArguments; `args` in the
//                    answer is the input with every argument under its own name.
//   tool             Beethoven's tool the call is served by: `served_tool`.
//   args             {served: member}: the served argument is the member's text ("" when it holds none).
//   first            {served: [{member, prefix?}, ...]}: the first member that holds text, behind its prefix; "" when none does.
//   flags            {served: member}: always sent, true only when the member is true.
//   set              {served: value}: a constant, an empty string or a false included.
//   flags_if_true    {served: member}: sent, as true, only when the member is true.
//   window           how the CLI names the lines of a read, turned into `from` and `to` (both text, counted from 1):
//                      {form: "first_and_count", counted_from: 1 | 0, first, count}   a first line and a number of lines;
//                      {form: "first_and_last", first, last}                          a first and a last line, from 1;
//                      {form: "range", member}                                        [first, last] in one member, from 1.
//                    No window is sent when the input names none (neither figure of the first two forms is a number; the
//                    range is no list, or its first is no number). A first line that is absent or below the first line the
//                    CLI counts from is line 1. A count or a last line that is absent or not positive sends no `to`.
//                    `refuse_negative_first` (a tell) refuses a first line below zero instead, and no window is sent.
//                    `count_when_absent` (a number, first_and_count only) is the count a read takes when the input names a
//                    first line and no count: the CLI's own read length. A count the input does give is the one read, so
//                    one that is not positive still sends no `to`.
//   refuse           one rule or a list; the first that holds gives `refusal` its `tell`:
//                      {when_set: member, tell}          the member is there and is not null, "" or false;
//                      {when_empty: member, tell}        the member holds no text;
//                      {when_eq: member, value, tell}    the member is exactly the value.
//   rewrite          the member a staged path is rewritten in: `rewrite_key`.
//   spawn            {agent, prompt?}: the member that names the agent a subagent is started as (`spawn`), and the one that
//                    holds its prompt (`spawn_prompt`).
//   by               the name of a function the vendor exports, for a mapping these members cannot say; the entry must say
//                    why in `note`. It is called with (args, entry, known) after the members above were applied: the named
//                    arguments, the entry, and what the hook knows (callOf's fourth argument, undefined when the hook
//                    passed none). The `served_args` it answers are laid over the ones filled, argument by argument, so a
//                    function that adds or replaces one served argument answers that one alone; every other member it
//                    answers replaces the one filled, and a member it does not answer stays as the entry filled it.
//
// An entry that is written wrong (a window of no known form, a `by` with no note or no such export) throws: the hook that
// reads the call fails closed, and the vendor's own case over its table names the entry.

import * as facts from "./facts.js";

const text = (v) => (typeof v === "string" ? v : "");
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const figure = (v) => (typeof v === "number" ? v : null);

// What a table holds under @p name, or undefined: only the table's own members count.
const own = (table, name) => (Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined);

// One function for each form of a window: the figures the input names as {first, count, last} (null for one it does not
// name, or that the form has none of), or null when the input names no window at all.
const WINDOWS = {
  first_and_count: (spec, a) => {
    const first = figure(a[spec.first]);
    const given = figure(a[spec.count]);
    if (first === null && given === null) return null;
    // A first line with no count runs on for the count the entry names for that, where it names one.
    const count = given === null && typeof spec.count_when_absent === "number" ? spec.count_when_absent : given;
    return { first, count, last: null };
  },
  first_and_last: (spec, a) => {
    const read = { first: figure(a[spec.first]), count: null, last: figure(a[spec.last]) };
    return read.first === null && read.last === null ? null : read;
  },
  range: (spec, a) => {
    const pair = Array.isArray(a[spec.member]) ? a[spec.member] : null;
    if (pair === null || figure(pair[0]) === null) return null;
    return { first: pair[0], count: null, last: figure(pair[1]) };
  },
};

// The first line a window's form counts from: 1, or what first_and_count says (0 or 1, and nothing else).
function countedFrom(name, spec) {
  if (spec.form !== "first_and_count") return 1;
  if (spec.counted_from !== 0 && spec.counted_from !== 1) {
    throw new Error("cli_host: the window of the tool " + name + " does not say whether its first line is counted from 0 or 1");
  }
  return spec.counted_from;
}

// The window of the entry @p spec read from the input @p a: {from, to?} as text, {refusal} when the entry refuses the first
// line the input names, or {} when the input names no window.
function windowOf(name, spec, a) {
  const reader = isObject(spec) ? own(WINDOWS, text(spec.form)) : undefined;
  if (reader === undefined) throw new Error("cli_host: the window of the tool " + name + " has no known form");
  const base = countedFrom(name, spec);
  const read = reader(spec, a);
  if (read === null) return {};
  if (text(spec.refuse_negative_first) !== "" && read.first !== null && read.first < 0) {
    return { refusal: spec.refuse_negative_first };
  }
  const from = read.first !== null && read.first > base - 1 ? read.first - base + 1 : 1;
  const out = { from: String(from) };
  if (read.count !== null && read.count > 0) out.to = String(from + read.count - 1);
  if (read.last !== null && read.last > 0) out.to = String(read.last);
  return out;
}

// One test for each rule a refusal is written as: whether the input @p a meets @p rule.
const REFUSALS = {
  when_set: (a, rule) => a[rule.when_set] !== undefined && a[rule.when_set] !== null && a[rule.when_set] !== "" &&
                         a[rule.when_set] !== false,
  when_empty: (a, rule) => text(a[rule.when_empty]) === "",
  when_eq: (a, rule) => a[rule.when_eq] === rule.value,
};

// The tell of the first rule of @p rules (one rule, or a list) the input @p a meets; "" when it meets none.
function refusalOf(rules, a) {
  for (const rule of Array.isArray(rules) ? rules : [rules]) {
    if (!isObject(rule)) continue;
    for (const when of Object.keys(REFUSALS)) {
      if (typeof rule[when] === "string" && REFUSALS[when](a, rule)) return text(rule.tell);
    }
  }
  return "";
}

// The first of @p candidates ([{member, prefix?}]) whose member holds text in @p a, behind its prefix; "" when none does.
function firstOf(candidates, a) {
  for (const one of Array.isArray(candidates) ? candidates : []) {
    const held = isObject(one) ? text(a[one.member]) : "";
    if (held !== "") return text(one.prefix) + held;
  }
  return "";
}

// What the vendor's function @p entry.by answers for the input @p a and what the hook knows, @p known. An entry that names
// one says why in its note.
function byFunction(name, entry, a, known) {
  if (text(entry.note) === "") {
    throw new Error("cli_host: the tool " + name + " is filled by the function " + entry.by + " and its entry has no note saying why");
  }
  const translator = facts.vendor();
  const fill = translator !== null && typeof translator === "object" ? own(translator, entry.by) : undefined;
  if (typeof fill !== "function") {
    throw new Error("cli_host: the tool " + name + " is filled by the function " + entry.by + ", which the vendor does not export");
  }
  const said = fill(a, entry, known);
  return isObject(said) ? said : {};
}

export function callOf(name, input, toolFacts, known) {
  // The entry is found by the library's one lookup (its key, then its hook_name), the one namedArguments reads its aliases by.
  const entry = facts.toolEntry(isObject(toolFacts) ? toolFacts.tools : undefined, name);
  if (entry === undefined) return null;
  const a = facts.namedArguments(name, isObject(input) ? input : {}, toolFacts);
  const call = { args: a, served_tool: text(entry.tool), served_args: {}, rewrite_key: text(entry.rewrite), spawn: "" };
  const each = (table, put) => {
    for (const served of Object.keys(isObject(table) ? table : {})) put(served, table[served]);
  };
  each(entry.args, (served, member) => { call.served_args[served] = text(a[member]); });
  each(entry.first, (served, candidates) => { call.served_args[served] = firstOf(candidates, a); });
  each(entry.flags, (served, member) => { call.served_args[served] = a[member] === true; });
  each(entry.set, (served, value) => { call.served_args[served] = value; });
  each(entry.flags_if_true, (served, member) => { if (a[member] === true) call.served_args[served] = true; });
  let refusal = "";
  if (entry.window !== undefined) {
    const lines = windowOf(name, entry.window, a);
    if (lines.from !== undefined) call.served_args.from = lines.from;
    if (lines.to !== undefined) call.served_args.to = lines.to;
    refusal = text(lines.refusal);
  }
  if (entry.refuse !== undefined && refusal === "") refusal = refusalOf(entry.refuse, a);
  if (refusal !== "") call.refusal = refusal;
  if (isObject(entry.spawn)) {
    call.spawn = text(a[entry.spawn.agent]);
    if (typeof entry.spawn.prompt === "string") call.spawn_prompt = text(a[entry.spawn.prompt]);
  }
  if (typeof entry.by !== "string") return call;
  // The function's served arguments are laid over the filled ones; every other member it answers replaces the filled one.
  const said = byFunction(name, entry, a, known);
  const served = isObject(said.served_args) ? Object.assign({}, call.served_args, said.served_args) : call.served_args;
  return Object.assign(call, said, { served_args: served });
}
