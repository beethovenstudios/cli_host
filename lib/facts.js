// facts.js: what the library knows of the vendor and of its own settings.
//
// Contract (frozen):
//
//   configure(params)    keeps what start() was given: {config, shared_config, prompts, plugin_id}. runCli's start
//                        calls it first; settings() answers nothing before it.
//   readFacts()          the vendor's facts: the JSON of the cli.json file that sits in the vendor's own folder, read
//                        through the host's asset.read, parsed once and kept. The object has the members the old
//                        manifest block had: binary, search_dirs, models, effort, env, modes, tools, process and the
//                        rest. The file is read at the first call that needs it, never in start(), so a host that
//                        refuses the read does not stop the plugin from starting. A file that is missing or is not an
//                        object throws {error: <why>}.
//   settings()           the library's own settings: start()'s shared_config.cli_host, the values config.json
//                        describes (call_timeout_s, interrupt_grace_ms, max_sessions, idle_stop_s ...).
//   config()             the vendor's own settings: start()'s config, the values the vendor's config.json describes
//                        (its routes list, program, native_endpoints ...), the user's overlay merged in by the host and
//                        every secret field left out. {} before start() or when the vendor declares none.
//   platform()           the platform start() was told: "windows" or "posix"; "" before start().
//   styles()             the request formats Beethoven builds, as start() was told them: [{name, path, sends_effort}],
//                        each with a name; [] before start() or when it was told none.
//
// The facts' `models` is the model table, [{id, name?, on?}]: the CLI's own id, Beethoven's shared name for it ("" when it
// has none) and whether it starts on (only `true` does; a model the table does not name starts off). The table's order is
// the offered order and the shared-name pass's order.
//   modelTable()         the checked entries [{id, name, on}]; an entry with no string id is skipped, told once per VM.
//   nameOf(id)           the shared name of a model id, or "".
//
// A model may also name `plans`, the ids of the subscription plans that cover it (absent or []: no plan is needed, and no
// lapse ever touches it). The facts' `plans` is the plan table, [{id, name}], and `lapse_words` the phrases a CLI's error
// holds when a plan has lapsed.
//   planTable()          the checked plan entries [{id, name}] (the name falls back to the id); an entry with no id is skipped.
//   lapseWords()         the facts' lapse words, lowercased, none empty.
//   authWords()          the facts' auth_words, lowercased, none empty: the phrases of a CLI's error that say the account's login or
//                        key is at fault (an expired key); a call that ends with an error holding one is auth_required.
//   limitOf(reason, message)  what a status a CLI reported counts as: "rate" or "usage" when the facts name the status's
//                        `reason` in limit_reasons ({reason: type}) or its words in limit_words ({words: type}, matched in
//                        the message without regard to case), else "".
//   idForEffort(model, effort, listed)  the id of the table or of the saved list `listed` that carries @p model's shared name and
//                        ends with the effort's suffix (effort_in_model_id), or "".
//
// modeFacts(name) is the facts of one mode ({} when the facts name none): the mcp mode, the mode a coordinator sits on, is
// the vendor's mcp block (over the facts of its process block's mode, when that one process carries mcp),
// and every other mode is its entry under modes; contextChannel(name) is the context channel the
// mode names, or "" for a mode that names none.
//
// shellOf(entry) is the shell a tool entry names for its command line ("" for none): the entry's `shell` as a word, or, as a
// table keyed by platform ({"windows": "powershell", "posix": "posix_sh"}), the word of the platform start() was told.
// envUnset() is the facts' env.unset plus the names env.unset_on lists for that platform ({"windows": ["SHELL"]}).
//
// ownToolEntry(name) is the entry of the facts' tool table for the tool a CLI's hook calls @p name: found by its key, then by its
// hook_name; undefined when the table names it by neither.
//
// toolEntry(tools, name) is the same lookup over a tool table a caller was handed (a hook's facts): by key, then by hook_name.
//
// prompt(name) is one prompt section start() was given, by its id: a section it was given none of answers "" and is a
// console.error naming it (no sentence of the library stands in its place); words(name, values) is that section with each
// {member} of values put in.
//
// Also kept here, because every module needs them: bindVendor(vendor) and vendor() (the vendor's translator),
// pluginId() (the plugin's own id), and setting(name) (one setting as a number: the user's, else the table's own value; a
// name the table does not hold throws).
// choice(name) is one setting of a fixed set of words (config.json's `choices`): the user's word when it is one of them, else
// the table's own; a name the table does not hold throws, as setting(name) does.
//
// The one reader of a vendor's facts for every module: modeOf(vendorFacts, name) (the facts of a mode),
// modeUsable(vendorFacts, name) (whether a mode is usable: proven, and a hooked mode needs a served tool),
// hostBlock(vendorFacts) (the process block when it names a host), hostsSubagents(vendorFacts) and continuesSubagents().

let started = {};
let facts = null;
let translator = null;

export function configure(params) {
  started = params !== null && typeof params === "object" ? params : {};
  facts = null;
}

export function bindVendor(vendor) {
  translator = vendor;
}

export function vendor() {
  return translator;
}

export function pluginId() {
  return typeof started.plugin_id === "string" ? started.plugin_id : "";
}

export function readFacts() {
  if (facts !== null) {
    return facts;
  }
  const said = bvn.call("asset.read", { path: "cli.json" });
  if (said === null || typeof said !== "object" || said.ok !== true) {
    // The reason the host gave (a file changed since the plugin was judged, past the cap, ...) is the failure's own words, so
    // the call that needed the facts is answered at once and told why.
    const why = said !== null && typeof said === "object" && typeof said.error_token === "string" && said.error_token !== ""
      ? said.error_token
      : "no answer";
    throw { error: "facts_unreadable: the facts file cli.json of " + pluginId() + " was not read (" + why + ")" };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(said.result.text);
  } catch (failure) {
    throw { error: "facts_not_json" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw { error: "facts_not_an_object" };
  }
  facts = parsed;
  return facts;
}

/** Whether an entry of the model table that names no id was told already; told once per VM. */
let toldNoId = false;

/** The facts' model table: [{id, name, on}], one for each entry that names a non-empty string id, in the table's order.
 *  `name` is Beethoven's shared name ("" for none) and `on` is the starting tick (only `true` starts on). An entry with
 *  no id is skipped, with one WARN naming the vendor. A facts file that holds no table gives []. */
export function modelTable() {
  const listed = readFacts().models;
  const out = [];
  for (const entry of Array.isArray(listed) ? listed : []) {
    const id = entry !== null && typeof entry === "object" ? entry.id : undefined;
    if (typeof id !== "string" || id === "") {
      if (!toldNoId) {
        toldNoId = true;
        console.warn("cli_host: an entry of the models table of " + pluginId() + " names no id; it is skipped");
      }
      continue;
    }
    const plans = Array.isArray(entry.plans) ? entry.plans.filter(function (plan) {
      return typeof plan === "string" && plan !== "";
    }) : [];
    out.push({ id: id, name: typeof entry.name === "string" ? entry.name : "", on: entry.on === true, plans: plans });
  }
  return out;
}

/** The facts' plan table: [{id, name}], one for each entry that names a non-empty string id. A facts file that holds none
 *  gives []. */
export function planTable() {
  const listed = readFacts().plans;
  const out = [];
  for (const entry of Array.isArray(listed) ? listed : []) {
    const id = entry !== null && typeof entry === "object" ? entry.id : undefined;
    if (typeof id === "string" && id !== "") {
      out.push({ id: id, name: typeof entry.name === "string" && entry.name !== "" ? entry.name : id });
    }
  }
  return out;
}

/** The phrases the facts say a CLI's error holds when a plan has lapsed, lowercased; [] when the facts name none. */
export function lapseWords() {
  const listed = readFacts().lapse_words;
  return (Array.isArray(listed) ? listed : []).filter(function (word) {
    return typeof word === "string" && word.trim() !== "";
  }).map(function (word) {
    return word.trim().toLowerCase();
  });
}

/** The phrases the facts say a CLI's error holds when the account's login or key is at fault, lowercased; [] when the facts
 *  name none. */
export function authWords() {
  const listed = readFacts().auth_words;
  return (Array.isArray(listed) ? listed : []).filter(function (word) {
    return typeof word === "string" && word.trim() !== "";
  }).map(function (word) {
    return word.trim().toLowerCase();
  });
}

/** The type of limit a CLI's status is, by the facts' tables: limit_reasons names a status's reason and limit_words a phrase
 *  of its message, each giving "rate" or "usage" (any other type is ignored). "" when the status is no limit. */
export function limitOf(reason, message) {
  const types = ["rate", "usage"];
  const reasons = readFacts().limit_reasons;
  if (reasons !== null && typeof reasons === "object" && typeof reason === "string" &&
      Object.prototype.hasOwnProperty.call(reasons, reason) && types.indexOf(reasons[reason]) >= 0) {
    return reasons[reason];
  }
  const words = readFacts().limit_words;
  const said = typeof message === "string" ? message.toLowerCase() : "";
  if (words !== null && typeof words === "object" && said !== "") {
    for (const phrase of Object.keys(words)) {
      if (phrase.trim() !== "" && said.indexOf(phrase.trim().toLowerCase()) >= 0 && types.indexOf(words[phrase]) >= 0) {
        return words[phrase];
      }
    }
  }
  return "";
}

/** The shared name the model table gives the model @p id, or "" when it names none (or the table does not hold the id). */
export function nameOf(id) {
  for (const entry of modelTable()) {
    if (entry.id === id) {
      return entry.name;
    }
  }
  return "";
}

/** The id of the model table (or of the saved list @p listed, {id, name?} each, when it is a list) that maps to the same
 *  shared name as @p model and ends with the suffix the facts give @p effort, or "". A model the table does not name takes
 *  its name from the list, else stands for itself. */
export function idForEffort(model, effort, listed) {
  const suffixes = readFacts().effort_in_model_id;
  const suffix = suffixes !== null && typeof suffixes === "object" ? suffixes[effort] : undefined;
  if (typeof suffix !== "string" || suffix === "") {
    return "";
  }
  const given = Array.isArray(listed) ? listed.filter(function (one) {
    return one !== null && typeof one === "object" && typeof one.id === "string";
  }) : [];
  let named = nameOf(model);
  if (named === "") {
    const own = given.find(function (one) {
      return one.id === model && typeof one.name === "string";
    });
    named = own === undefined ? "" : own.name;
  }
  const shared = named !== "" ? named : model;
  for (const entry of modelTable()) {
    if (entry.name !== "" && entry.name === shared && entry.id.length > suffix.length && entry.id.endsWith(suffix)) {
      return entry.id;
    }
  }
  for (const entry of given) {
    if (entry.name === shared && entry.id.length > suffix.length && entry.id.endsWith(suffix)) {
      return entry.id;
    }
  }
  return "";
}

/** The shell word a tool @p entry names for the platform start() was told: its `shell` as a word, or the entry of the
 *  platform table it holds; "" when it names none for this platform. */
export function shellOf(entry) {
  const named = entry !== null && typeof entry === "object" ? entry.shell : undefined;
  if (typeof named === "string") {
    return named;
  }
  const word = named !== null && typeof named === "object" ? named[platform()] : undefined;
  return typeof word === "string" ? word : "";
}

/** The environment names a start unsets: the facts' env.unset, and the names env.unset_on lists for this platform. */
export function envUnset() {
  const env = readFacts().env;
  const own = env !== null && typeof env === "object" ? env : {};
  const named = function (list) {
    return Array.isArray(list) ? list.filter(function (name) {
      return typeof name === "string" && name !== "";
    }) : [];
  };
  const onPlatform = own.unset_on !== null && typeof own.unset_on === "object" ? own.unset_on[platform()] : undefined;
  return named(own.unset).concat(named(onPlatform).filter(function (name) {
    return named(own.unset).indexOf(name) < 0;
  }));
}

/** The entry of the facts' tool table for the tool the CLI calls @p name: the entry listed under that key, else the entry whose
 *  `hook_name` is @p name (a CLI's hook names a tool by a name that need not be the key its entry is listed under).
 *  undefined when the table holds neither. */
export function ownToolEntry(name) {
  const tools = readFacts().tools;
  if (tools === null || typeof tools !== "object" || typeof name !== "string") {
    return undefined;
  }
  const direct = Object.prototype.hasOwnProperty.call(tools, name) ? tools[name] : undefined;
  if (direct !== undefined && direct !== null && typeof direct === "object") {
    return direct;
  }
  for (const key of Object.keys(tools)) {
    const entry = tools[key];
    if (entry !== null && typeof entry === "object" && entry.hook_name === name) {
      return entry;
    }
  }
  return undefined;
}

/** A tool's input with each argument under its own name. The facts' tool entry may list, under `aliases`, the other names a
 *  model puts an argument under (keyed by the argument's own name); an argument found under one of them is copied under its
 *  own name, and an argument neither named nor aliased is kept as it is. @p vendorFacts is the facts object the hook was given. */
export function namedArguments(tool, args, vendorFacts) {
  const tools = vendorFacts !== null && typeof vendorFacts === "object" ? vendorFacts.tools : undefined;
  const entry = toolEntry(tools, tool);
  const aliases = entry !== undefined && entry.aliases !== null && typeof entry.aliases === "object" ? entry.aliases : {};
  const named = Object.assign({}, args);
  for (const own of Object.keys(aliases)) {
    const others = Array.isArray(aliases[own]) ? aliases[own] : [];
    for (const other of others) {
      if (typeof named[other] === "undefined") {
        continue;
      }
      if (typeof named[own] === "undefined" && typeof named[other] === "string") {
        named[own] = named[other];
      } else {
        // The alias is not taken for the argument (the argument is there, or the alias holds no text): it is dropped, and said.
        console.warn("cli_host: " + pluginId() + ": the argument " + other + " of the tool " + tool + " is an alias of " + own +
                     " and was not used as it");
      }
      delete named[other];
    }
  }
  return named;
}

/** The entry of the tool table @p tools for the tool a hook calls @p name: found by its key, then by its hook_name. The one
 *  lookup of an entry in a facts object a caller was handed: namedArguments reads an entry's aliases by it and lib/tools.js
 *  fills the tool's call from the same entry. */
export function toolEntry(tools, name) {
  if (tools === null || typeof tools !== "object" || typeof name !== "string") {
    return undefined;
  }
  const direct = Object.prototype.hasOwnProperty.call(tools, name) ? tools[name] : undefined;
  if (direct !== null && typeof direct === "object") {
    return direct;
  }
  for (const key of Object.keys(tools)) {
    const entry = tools[key];
    if (entry !== null && typeof entry === "object" && entry.hook_name === name) {
      return entry;
    }
  }
  return undefined;
}

/** The facts of mode @p name ({} when the facts name no such mode). The mcp mode's facts are the vendor's
 *  mcp block, which says how its CLI runs, is served and pairs when it leads; it is not an entry of modes. On a
 *  vendor whose one process carries the mcp mode beside its own mode, a coordinator is a session of that process: the
 *  facts of the process's mode stand under the block, and what the block says of itself wins. */
export function modeFacts(name) {
  return modeOf(readFacts(), name);
}

/** The facts of mode @p name read from @p vendorFacts ({} when they name no such mode): the one reader of a mode's facts,
 *  which modeFacts, the call and the probe all ask. See modeFacts for the mcp mode. */
export function modeOf(vendorFacts, name) {
  const modes = vendorFacts.modes;
  if (name === "mcp") {
    const mcp = vendorFacts.mcp;
    const own = mcp !== undefined && mcp !== null && typeof mcp === "object" ? mcp : {};
    const block = vendorFacts.process;
    const carried = block !== undefined && block !== null && typeof block === "object" && Array.isArray(block.carries) &&
                    block.carries.indexOf("mcp") >= 0 && typeof block.mode === "string" && block.mode !== "" &&
                    block.mode !== "mcp";
    const under = carried && modes !== null && typeof modes === "object" ? modes[block.mode] : undefined;
    return under !== undefined && under !== null && typeof under === "object" ? Object.assign({}, under, own) : own;
  }
  const mode = modes !== null && typeof modes === "object" ? modes[name] : undefined;
  return mode !== undefined && mode !== null && typeof mode === "object" ? mode : {};
}

/** Whether mode @p name of @p vendorFacts is usable: the facts prove it, and a mode that runs behind a hook has a tool the
 *  facts serve (a hook cannot start without a relay key, and a plugin whose facts serve no tool is given none). The one rule
 *  a call takes its mode by and the probe counts a plugin's routes by. */
export function modeUsable(vendorFacts, name) {
  const mode = modeOf(vendorFacts, name);
  if (mode.served !== "proven") {
    return false;
  }
  const hooked = typeof mode.hook_shell === "string" && mode.hook_shell !== "";
  const tools = vendorFacts.tools;
  const serves = tools !== null && typeof tools === "object" && Object.keys(tools).length > 0;
  return !hooked || serves;
}

/** The process block when it names a host (a session that starts the subagents), else null. */
export function hostBlock(vendorFacts) {
  const block = vendorFacts.process;
  return block !== undefined && block !== null && typeof block === "object" && block.host !== undefined && block.host !== null &&
         typeof block.host === "object"
    ? block
    : null;
}

/** Whether the process block hosts sessions that run subagents, and the library has the texts a host session needs. */
export function hostsSubagents(vendorFacts) {
  const block = hostBlock(vendorFacts);
  return block !== null && Array.isArray(block.carries) && block.carries.indexOf("subagents") >= 0 && hostReady();
}

/** Whether the vendor's host session names the tool that continues a subagent it started: a conversation carried as a
 *  subagent then keeps that subagent across its turns. */
export function continuesSubagents() {
  const block = hostBlock(readFacts());
  return block !== null && typeof block.host.continue_tool === "string" && block.host.continue_tool !== "";
}

/** The context channel mode @p name names ("invocation", "prompt" or "message"), or "" when it names none: such a mode is
 *  handed a turn's segments flattened into the message's text. */
export function contextChannel(name) {
  const channel = modeFacts(name).context;
  return typeof channel === "string" ? channel : "";
}

/** One prompt section start() was given, by its id. A section it was given none of (or an empty one) answers "" and is a
 *  console.error naming it: the words of a prompt are the corpus's, and the library never says a sentence in their place. */
export function prompt(name) {
  const sections = started.prompts;
  const text = sections !== null && typeof sections === "object" ? sections[name] : undefined;
  if (typeof text === "string" && text !== "") {
    return text;
  }
  console.error("cli_host: the prompt section " + name + " was not given to the library; nothing is said in its place");
  return "";
}

/** The section @p name with each `{member}` of @p values put in (the member's text, wherever it stands in the words). */
export function words(name, values) {
  let text = prompt(name);
  const given = values !== null && typeof values === "object" ? values : {};
  for (const member of Object.keys(given)) {
    text = text.split("{" + member + "}").join(String(given[member]));
  }
  return text;
}

/** The settings of a fixed set of words, each with its choices and the one it has when the user sets none (the first is
 *  the default's own word). config.json describes the same names. */
const CHOICES = {
  auto_update: { value: "ask", choices: ["ask", "on", "off"] },
};

/** The choice setting @p name of the library: the user's word when it is one of the setting's choices, else the table's
 *  own. A name the table does not hold throws, as setting does. */
export function choice(name) {
  if (!Object.prototype.hasOwnProperty.call(CHOICES, name)) {
    throw { error: "unknown_setting", setting: String(name) };
  }
  const given = settings()[name];
  const entry = CHOICES[name];
  return typeof given === "string" && entry.choices.indexOf(given) >= 0 ? given : entry.value;
}

/** The prompt sections a host session is made of. A plugin whose one process hosts subagents carries its agents as
 *  subagents only when every one of them was given: a library started without them runs every agent as a session. */
const HOST_SECTIONS = ["cli_host.system", "cli_host.subagent", "cli_host.carried_system", "cli_host.request", "cli_host.ack", "cli_host.hand_back"];

/** Whether every prompt section a host session needs was given to start(). */
export function hostReady() {
  const sections = started.prompts;
  if (sections === null || typeof sections !== "object") {
    return false;
  }
  return HOST_SECTIONS.every(function (name) {
    return typeof sections[name] === "string" && sections[name] !== "";
  });
}

/** The process block as the host granted it ({programs, max_live, per: "plugin" | "model"}); empty when start() was
 *  given none. The manifest is the one home of per and max_live. */
export function processBlock() {
  const block = started.process;
  return block !== null && typeof block === "object" ? block : {};
}

export function settings() {
  const shared = started.shared_config;
  const own = shared !== null && typeof shared === "object" ? shared.cli_host : null;
  return own !== null && typeof own === "object" ? own : {};
}

export function config() {
  const own = started.config;
  return own !== null && typeof own === "object" && !Array.isArray(own) ? own : {};
}

export function platform() {
  return typeof started.platform === "string" ? started.platform : "";
}

export function styles() {
  const told = started.styles;
  if (!Array.isArray(told)) {
    return [];
  }
  return told.filter(function (style) {
    return style !== null && typeof style === "object" && typeof style.name === "string" && style.name !== "";
  }).map(function (style) {
    return {
      name: style.name,
      path: typeof style.path === "string" ? style.path : "",
      sends_effort: style.sends_effort === true,
    };
  });
}

/** The settings the library reads, each with the value it has when the user sets none (config.json describes the same
 *  names, with their ranges). A setting is read when it is used, never at load. */
const SETTINGS = {
  call_timeout_s: 900,
  max_turns: 60,
  max_sessions: 4,
  idle_stop_s: 300,
  interrupt_grace_ms: 3000,
  login_hold_s: 600,
  login_cooldown_s: 300,
  start_asks: 3,
};

export function setting(name) {
  if (!Object.prototype.hasOwnProperty.call(SETTINGS, name)) {
    throw { error: "unknown_setting", setting: String(name) };
  }
  const value = settings()[name];
  return typeof value === "number" ? value : SETTINGS[name];
}
