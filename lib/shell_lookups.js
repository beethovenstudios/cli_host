// shell_lookups.js: what a shell command line means to Beethoven when it only looks (lists a folder, reads a file, shows
// the run's changes, searches), read alike for every CLI whose shell tool runs that shell.
//
// A CLI plugin names only its own part: which tool is its shell tool, which argument holds the command line, which
// argument holds the folder the command starts in and which shell the tool runs per platform. What a shell's words
// mean is the shell's, and lives in shell_lookups.json beside the library, by shell. Nothing here names a command: the
// data does, and this module reads a line by it.
//
//   readCommand(line, folder, shell)   -> null, or {parts, chained}
//
// `line` is the command line the model wrote, `folder` the folder the tool was asked to start in ("" for none) and
// `shell` the word of the shell it runs ("powershell", "posix_sh"). The answer is null when the line is not made only of
// lookups: any part that is no listed lookup (and no folder change), a redirection, a pipe into anything but a listed
// formatter, an or-chain, a substitution or a backtick makes the whole line a command to run. Otherwise `parts` are the
// lookups in the order written, each {header, tool, args}: the part as the model wrote it, the tool Beethoven serves for
// it and the tool's arguments. A part with no tool only echoes its `text` or asks for the `folder` the CLI runs in.
// `chained` says the line held more than one part (a folder change counts as one). Paths in the arguments are placed
// under the folder the earlier folder changes (and the starting folder) set.
//
// The data of one shell is {ci, tails, chain, lookups}:
//   ci       whether the shell's words and flags ignore case.
//   tails    patterns of a formatter that may end any part (a pipe into a selector or a text formatter); stripped before
//            a part is read, again and again until none ends it, so several formatters one after another are all dropped.
//   chain    joints (the words that join parts), folder (the words that change the folder), echo (the words that print
//            their text), empty (the words that answer nothing), here (the words that name the folder the CLI runs in),
//            folder_flags (the flags of a folder change that hold no folder), quiet (redirections of the error stream that change nothing a lookup answers, dropped), refuse and
//            bare_string (for a shell that writes a bare quoted string as a statement: {escape, escapes}, the escape
//            character of a double-quoted string and what each escaped letter stands for; a shell without it reads a
//            bare string as a command name, so a line holding one is a command to run),
//            refuse_raw (patterns that make a part no lookup, tried on the part with its quoted text blanked out and on
//            the part as written), root_folders (patterns of a folder that is the project's root, such as a stage).
//   lookups  the lookups: {words, tool, args, positional, flags, ...}. `words` are the command's names; `args` the
//            tool's arguments before the line sets any; `positional` the names the line's plain words fill in order;
//            `flags` the flags the lookup accepts, each {set, value, takes, unless_starts}: `set` is merged into the
//            arguments, `takes` consumes the next word, `value` stores that word under an argument's name (unless it
//            starts with `unless_starts`). A key `re:<pattern>` matches a flag by pattern. `require` names the arguments
//            that must be filled; `cwd` is "always" or "named" (the folder is put before the path, only when the line
//            named one); `clusters` lets one word hold several one-letter flags; `sub` lists the words of a command's
//            subcommand after the command (and its -C folder); `revs`, `separator` and `each` read a revision word and
//            a `--` list of paths, one part for each path.
//            `word_arg` names the argument that is given the command word as the line wrote it (a version query is
//            asked of the interpreter the line names).
//            `ignore_rest` drops the plain words past the positional ones (a test run's file list changes nothing the tool
//            answers); a `sub` entry may be several words ("-m pytest").
//            `rest` names the argument that every plain word past the positional ones fills, one part for each (a read of
//            several files); `list_separator` is the character a word may hold several of them with (`a.py,b.py`), in a
//            plain word and in the value of the flag that fills the `rest` argument alike.
//
// More of `chain` (all optional): `assign` (a pattern of a statement that only sets a variable to a plain value: it
// answers nothing and is dropped), `guard` (a pattern of a statement that runs its body only when a path exists; the
// body, its first group, is read as lookups of their own, so the answer tells whether the path is there) and
// `script_stages` ({stage, tokens}: `stage` is a pattern of a pipe stage that runs a script block over the lines
// (its first group is the block) and `tokens` the patterns the block may be made of, nothing else. A block made only
// of variables, a few read-only properties and methods, literals, operators and parentheses only formats text and is
// dropped like any formatter; a block holding any other word is a command to run, so its line is not a lookup).

const DATA_PATH = "plugin:cli_host/shell_lookups.json";

let loaded = null;

// The shared data by shell, read through the host once; {} when it cannot be read or parsed.
function lookups() {
  if (loaded !== null) {
    return loaded;
  }
  loaded = {};
  const said = bvn.call("asset.read", { path: DATA_PATH });
  if (said === null || typeof said !== "object" || said.ok !== true) {
    return loaded;
  }
  try {
    const parsed = JSON.parse(said.result.text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      loaded = parsed;
    }
  } catch (failure) {
    loaded = {};
  }
  return loaded;
}

const text = (v) => (typeof v === "string" ? v : "");
const list = (v) => (Array.isArray(v) ? v.filter((one) => typeof one === "string") : []);

// A pattern the data names, or null when it is no pattern. A pattern the data leaves out (or names as "") is none: an
// empty pattern would match every line, so a shell whose data has no `guard` would read every part as a guarded body
// (with no body) and one with no `assign` would drop every part as an assignment.
function patternOf(source, flags) {
  if (text(source) === "") {
    return null;
  }
  try {
    return new RegExp(text(source), flags);
  } catch (failure) {
    return null;
  }
}

const escaped = (word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The line with the text inside quotes blanked, so a separator or an operator inside quotes is never read as one. The
// escape character of a double-quoted string (when the shell has one) hides the character after it.
function masked(line, escape) {
  let out = "";
  let quote = "";
  let hidden = false;
  for (const c of line) {
    if (quote !== "") {
      out += "_";
      if (hidden) {
        hidden = false;
      } else if (quote === "\"" && escape !== "" && c === escape) {
        hidden = true;
      } else if (c === quote) {
        quote = "";
      }
    } else if (c === "'" || c === "\"") {
      quote = c;
      out += "_";
    } else {
      out += c;
    }
  }
  return out;
}

// The line cut into its parts at the joints outside quotes (longest joint first).
function splitAt(line, joints, escape) {
  const ordered = joints.slice().sort((a, b) => b.length - a.length);
  const out = [];
  let from = 0;
  let quote = "";
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote !== "") {
      if (quote === "\"" && escape !== "" && c === escape) i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === "'" || c === "\"") {
      quote = c;
      continue;
    }
    // A joint inside braces belongs to the block they hold (a script block, a guarded body), not to the line.
    if (c === "{") {
      depth++;
      continue;
    }
    if (c === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;
    const joint = ordered.find((j) => j !== "" && line.startsWith(j, i));
    if (joint !== undefined) {
      out.push(line.slice(from, i));
      i += joint.length - 1;
      from = i + 1;
    }
  }
  out.push(line.slice(from));
  return out;
}

// The words of a part, the quotes around a word removed; whitespace inside quotes stays in its word.
function wordsOf(part) {
  const out = [];
  let word = "";
  let started = false;
  let quote = "";
  for (const c of part) {
    if (quote !== "") {
      if (c === quote) quote = "";
      else word += c;
    } else if (c === "'" || c === "\"") {
      quote = c;
      started = true;
    } else if (/\s/.test(c)) {
      if (started) out.push(word);
      word = "";
      started = false;
    } else {
      word += c;
      started = true;
    }
  }
  if (started) out.push(word);
  return out;
}

const slashed = (path) => path.replace(/\\/g, "/");

// Whether a path names a place from the root of a drive or of the file system.
const isAbsolute = (path) => /^(?:[A-Za-z]:|\/|~)/.test(path);

// A folder as a path of forward slashes, with no trailing slash and no leading "./"; "." is the empty path.
function tidy(path) {
  let p = slashed(path).replace(/\/+$/, "");
  while (p.startsWith("./")) p = p.slice(2);
  return p === "." ? "" : p;
}

// A folder the data says is the project's own root (a stage or a tree of it) is the empty path.
function rooted(folder, chain) {
  const clean = tidy(folder);
  for (const source of list(chain.root_folders)) {
    const found = patternOf(source, "");
    if (found && found.test(clean)) return "";
  }
  return clean;
}

// The folder @p dir names from folder @p cwd: an absolute one stands alone, any other goes under @p cwd.
function folderFrom(cwd, dir, chain) {
  const clean = tidy(dir);
  if (isAbsolute(clean) || cwd === "") return rooted(clean, chain);
  return rooted(clean === "" ? cwd : cwd + "/" + clean, chain);
}

// A path of a lookup placed under the folder @p cwd.
function placed(cwd, path) {
  const clean = tidy(path);
  if (isAbsolute(clean) || cwd === "") return clean;
  return clean === "" ? cwd : cwd + "/" + clean;
}

// The flag spec the lookup gives a word, or null. A word of one dash and several letters is read as its letters when the
// lookup allows clusters.
function flagOf(lookup, word, ci) {
  const flags = lookup.flags && typeof lookup.flags === "object" ? lookup.flags : {};
  const fold = (s) => (ci ? s.toLowerCase() : s);
  for (const key of Object.keys(flags)) {
    if (key.startsWith("re:")) {
      const found = patternOf(key.slice(3), "");
      if (found && found.test(word)) return flags[key];
    } else if (fold(key) === fold(word)) {
      return flags[key];
    }
  }
  return null;
}

// The escape character of a shell's double-quoted strings, or "" when the data names none.
const escapeOf = (chain) => (chain.bare_string && typeof chain.bare_string === "object" ? text(chain.bare_string.escape) : "");

// The text a part writes when it is nothing but one quoted string, in a shell whose data (@p spec) says a bare string
// writes itself; null when the part is anything else. A double-quoted string applies the shell's escapes and is no
// bare string when it expands a variable ($); a single-quoted string is literal, its doubled quote one quote.
function bareString(part, spec) {
  if (spec === null || typeof spec !== "object" || part.length < 2) return null;
  const quote = part[0];
  if ((quote !== "'" && quote !== "\"") || part[part.length - 1] !== quote) return null;
  const inner = part.slice(1, -1);
  const escape = text(spec.escape);
  const escapes = spec.escapes && typeof spec.escapes === "object" ? spec.escapes : {};
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === quote) {
      if (inner[i + 1] !== quote) return null;
      out += quote;
      i++;
    } else if (quote === "\"" && escape !== "" && c === escape) {
      const next = inner[++i];
      if (next === undefined) return null;
      out += Object.prototype.hasOwnProperty.call(escapes, next) ? text(escapes[next]) : next;
    } else if (quote === "\"" && c === "$") {
      return null;
    } else {
      out += c;
    }
  }
  return out;
}

// The number of words the subcommand entry that the words from @p at on spell takes (an entry may hold several words
// separated by one space); 0 when no entry is spelled there.
function subLength(entries, words, at, fold) {
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const spelled = entry.split(" ");
    if (spelled.every((one, i) => words[at + i] !== undefined && fold(one) === fold(words[at + i]))) {
      return spelled.length;
    }
  }
  return 0;
}

// Whether the braces of @p text (outside quotes) open and close in step.
function balanced(text, escape) {
  let depth = 0;
  for (const c of masked(text, escape)) {
    if (c === "{") depth++;
    else if (c === "}" && --depth < 0) return false;
  }
  return depth === 0;
}

// Whether a script block is made only of the tokens the data lists: read from the left, each token matched where the
// text now begins (the first listed pattern that matches), blanks skipped. Any text no token covers is a word the block
// could run, so the block is no formatting.
function blockAllowed(block, spec, ci, escape) {
  const rules = list(spec.tokens).map((source) => patternOf("^(?:" + source + ")", ci ? "i" : "")).filter((r) => r !== null);
  if (rules.length === 0 || !balanced(block, escape)) return false;
  let rest = block;
  for (;;) {
    rest = rest.replace(/^\s+/, "");
    if (rest === "") return true;
    let cut = 0;
    for (const rule of rules) {
      const found = rule.exec(rest);
      if (found && found[0].length > 0) {
        cut = found[0].length;
        break;
      }
    }
    if (cut === 0) return false;
    rest = rest.slice(cut);
  }
}

// What one command part means: the parts it stands for ([] for a folder change), or null when it is no lookup.
// @p state is {cwd} and a folder change sets it.
function readPart(part, header, data, state) {
  const chain = data.chain || {};
  const ci = data.ci === true;
  const fold = (s) => (ci ? s.toLowerCase() : s);
  const has = (names, word) => list(names).some((name) => fold(name) === fold(word));

  const shown = (tool, args) => ({ header, tool, args });
  let rest = part;
  for (const quiet of list(chain.quiet)) {
    rest = rest.replace(new RegExp("(?:^|\\s)" + escaped(quiet) + "(?=\\s|$)", "g"), " ");
  }
  rest = rest.trim();
  // A statement that runs its body only when a path exists is read as the body's lookups.
  const guard = patternOf(chain.guard, ci ? "is" : "s");
  const guarded = guard ? guard.exec(rest) : null;
  if (guarded) {
    const inner = balanced(guarded[1], escapeOf(chain)) ? readSegments(guarded[1], data, state) : null;
    return inner === null ? null : inner.parts;
  }
  // A formatter ends a part; one before it may end it in turn, so the tails are stripped until none matches.
  for (let stripped = true; stripped;) {
    stripped = false;
    for (const tail of list(data.tails)) {
      const found = patternOf("(?:" + tail + ")$", "");
      const at = found ? found.exec(rest) : null;
      if (at) {
        rest = rest.slice(0, at.index).trim();
        stripped = true;
      }
    }
    // A pipe stage that runs a script block over the lines ends a part too, when the block only formats text.
    const stages = chain.script_stages && typeof chain.script_stages === "object" ? chain.script_stages : null;
    const stage = stages ? patternOf(stages.stage, ci ? "i" : "") : null;
    const found = stage ? stage.exec(rest) : null;
    if (found && blockAllowed(text(found[1]), stages, ci, escapeOf(chain))) {
      rest = rest.slice(0, found.index).trim();
      stripped = true;
    }
  }
  // A statement that only sets a variable to a plain value answers nothing.
  const assign = patternOf(chain.assign, "");
  if (assign && assign.test(rest)) {
    return [];
  }
  // A bare quoted string is a statement that writes itself, in the shells whose data says so.
  const said = bareString(rest, chain.bare_string);
  if (said !== null) {
    return [shown("", { text: said })];
  }
  const refusedRaw = patternOf(chain.refuse_raw, "");
  const refused = patternOf(chain.refuse, "");
  if (rest === "" || (refusedRaw && refusedRaw.test(rest)) || (refused && refused.test(masked(rest, escapeOf(chain))))) {
    return null;
  }

  const words = wordsOf(rest);
  if (words.length === 0) return null;
  const first = words[0];

  if (has(chain.folder, first)) {
    // A folder change sets the folder the parts after it start in; its options are not lookups' business.
    const target = words.slice(1).filter((w) => !has(chain.folder_flags, w))[0];
    if (target === undefined) return null;
    state.cwd = folderFrom(state.cwd, target, chain);
    return [];
  }
  if (has(chain.echo, first)) {
    return [shown("", { text: words.slice(1).join(" ") })];
  }
  if (has(chain.empty, first)) {
    return [shown("", { text: "" })];
  }
  if (has(chain.here, first) && words.length === 1) {
    return [shown("", { folder: true })];
  }

  // A command that names its own folder (a flag before its subcommand) reads as if the folder were changed to first.
  let cwd = state.cwd;
  let at = 1;
  const known = Array.isArray(data.lookups) ? data.lookups : [];
  const dashC = known.some((lookup) => has(lookup.words, first) && lookup.dash_c === true);
  if (dashC && words[1] === "-C") {
    if (words.length < 3) return null;
    cwd = folderFrom(cwd, words[2], chain);
    at = 3;
  }
  for (const lookup of known) {
    if (!lookup || typeof lookup !== "object" || !has(lookup.words, first)) continue;
    // A subcommand may be several words ("-m pytest"): the lookup applies when the words at `at` are exactly one entry.
    const subWords = Array.isArray(lookup.sub) ? subLength(lookup.sub, words, at, fold) : 0;
    if (Array.isArray(lookup.sub) && subWords === 0) continue;
    const start = Array.isArray(lookup.sub) ? at + subWords : at;
    const read = readLookup(lookup, words.slice(start), ci);
    if (read === null) {
      if (Array.isArray(lookup.sub)) return null;
      continue;
    }
    return read.map((one) => {
      const args = Object.assign({}, one);
      if (typeof lookup.word_arg === "string" && lookup.word_arg !== "") args[lookup.word_arg] = first;
      if (typeof args.path === "string") {
        const place = lookup.cwd === "always" || (lookup.cwd === "named" && args.path !== "");
        args.path = place ? placed(cwd, args.path) : tidy(args.path);
      }
      return shown(text(lookup.tool), args);
    });
  }
  return null;
}

// The arguments (one set for each path a `--` list names) a lookup reads from the words after its command, or null.
function readLookup(lookup, words, ci) {
  const base = Object.assign({}, lookup.args && typeof lookup.args === "object" ? lookup.args : {});
  const positional = list(lookup.positional);
  const fold = (s) => (ci ? s.toLowerCase() : s);
  const revs = lookup.revs && typeof lookup.revs === "object" ? lookup.revs : null;
  const listed = [];
  const more = [];
  let filled = 0;
  let after = false;
  for (let i = 0; i < words.length; i++) {
    let word = words[i];
    if (after) {
      listed.push(word);
      continue;
    }
    if (lookup.separator && word === lookup.separator) {
      after = true;
      continue;
    }
    // A long flag may carry its value after an equals sign.
    let given = null;
    const equals = word.startsWith("--") ? word.indexOf("=") : -1;
    if (equals > 0) {
      given = word.slice(equals + 1);
      word = word.slice(0, equals);
    }
    const spec = word.startsWith("-") && word.length > 1 ? flagOf(lookup, word, ci) : null;
    if (word.startsWith("-") && word.length > 1 && spec === null && !(lookup.clusters === true && /^-[A-Za-z]{2,}$/.test(word))) {
      return null;
    }
    if (spec !== null) {
      Object.assign(base, spec.set && typeof spec.set === "object" ? spec.set : {});
      if (spec.takes === true || text(spec.value) !== "") {
        const value = given !== null ? given : words[++i];
        if (value === undefined) return null;
        if (text(spec.value) !== "" && !(text(spec.unless_starts) !== "" && value.startsWith(spec.unless_starts))) {
          // The flag that fills the `rest` argument may list several names in one value; the first is the flag's own,
          // the others are more of `rest`.
          const sep = text(lookup.list_separator);
          const named = sep !== "" && text(lookup.rest) === spec.value ? value.split(sep).filter((piece) => piece !== "") : [];
          base[spec.value] = named.length > 0 ? named[0] : value;
          for (const piece of named.slice(1)) more.push(piece);
        }
      }
      continue;
    }
    if (word.startsWith("-") && word.length > 1) {
      // A cluster of one-letter flags: each must be a flag of the lookup that takes no value.
      for (const letter of word.slice(1)) {
        const one = flagOf(lookup, "-" + letter, ci);
        if (one === null || one.takes === true || text(one.value) !== "") return null;
        Object.assign(base, one.set && typeof one.set === "object" ? one.set : {});
      }
      continue;
    }
    const rev = revs ? Object.keys(revs).find((key) => fold(key) === fold(word)) : undefined;
    if (rev !== undefined) {
      Object.assign(base, revs[rev] && revs[rev].set ? revs[rev].set : {});
      continue;
    }
    // A shell that lists several names in one word separates them with the lookup's list separator (a comma).
    const sep = text(lookup.list_separator);
    const pieces = sep !== "" ? word.split(sep).filter((piece) => piece !== "") : [word];
    for (const piece of pieces) {
      if (filled < positional.length) {
        base[positional[filled++]] = piece;
      } else if (text(lookup.rest) !== "") {
        more.push(piece);
      } else if (lookup.ignore_rest === true) {
        continue;
      } else {
        return null;
      }
    }
  }
  for (const name of list(lookup.require)) {
    if (text(base[name]) === "") return null;
  }
  // The plain words past the positional ones are more of the `rest` argument, each its own set of arguments (a read of
  // several files is a read of each, in the order written).
  if (text(lookup.rest) !== "" && more.length > 0) {
    return [base].concat(more.map((one) => Object.assign({}, base, { [lookup.rest]: one })));
  }
  if (typeof lookup.each === "string" && listed.length > 0) {
    return listed.map((one) => Object.assign({}, base, { [lookup.each]: one }));
  }
  return [base];
}

// The lookups of the statements of @p line, cut at the shell's joints: {parts, count} (count is the number of
// statements), or null when any statement is no lookup. @p state carries the folder across statements.
function readSegments(line, data, state) {
  const segments = splitAt(line, list(data.chain.joints), escapeOf(data.chain)).map((s) => s.trim()).filter((s) => s !== "");
  if (segments.length === 0) {
    return null;
  }
  const parts = [];
  for (const segment of segments) {
    const meant = readPart(segment, segment, data, state);
    if (meant === null) {
      return null;
    }
    for (const one of meant) parts.push(one);
  }
  return { parts, count: segments.length };
}

/** What the command line @p line means when the shell @p shell runs it from folder @p folder: {parts, chained}, or null
 *  when it is not made only of lookups (see the top of this file). */
export function readCommand(line, folder, shell) {
  const data = Object.prototype.hasOwnProperty.call(lookups(), shell) ? lookups()[shell] : null;
  if (data === null || typeof data !== "object" || !data.chain) {
    return null;
  }
  const state = { cwd: folderFrom("", text(folder), data.chain) };
  const read = readSegments(text(line), data, state);
  if (read === null || read.parts.length === 0) {
    return null;
  }
  return { parts: read.parts, chained: read.count > 1 };
}
