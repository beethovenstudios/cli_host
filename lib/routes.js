// routes.js: the routes of the plugin. A host process starts with a definition for each model the plugin offers, and a
// turn's own usage files under its route's key. The routes are made from the facts' models and from the entries of the
// vendor's own routes list (the `routes` setting of its config.json, the user's overlay merged in by the host).
//
// Contract (frozen):
//
//   list()                       the plugin's routes, one {name, key, model, effort, base_url, key_env, key_id} each:
//                                first one for each model of its facts' table that is on (see the rules below), named as
//                                the last `registered` tell named its
//                                key (before one: the shared name the facts' model table gives the model, else
//                                "<plugin id>/<model>"), the key "plugin:<plugin id>/<model>", the
//                                effort, address and key variable "" (a route that fixes none); a second model mapped to
//                                a name already taken has none. Then every route the last `registered` tell named that is
//                                not one of those (by key): its register as the name, with its key, model, effort,
//                                address and key variable. An entry of the routes list the registry did not register is
//                                not listed, so it defines no subagent. Each route's key id is what the last `registered`
//                                tell said of its key, "" before one (the key itself never reaches the plugin).
//   keyOf(name)                  the key of the route registered under `name`, or "" when the plugin has none by that name.
//   models()                     the models of the routes, each once, in the order of list().
//   registerable(verdict)        the routes a route_source routes ask is answered with, for the verdict the probe
//                                reached, each in the answer's own form {register, key, api_style, model, shared_name,
//                                efforts, effort, program, checked, prepaid, stand_in, base_url, api_key_env,
//                                label, keeps_conversation, conversation_reason, tool_names, served_tool, offers_import,
//                                concurrent_requests, service, service_at_once, attachments, attachment_max_mb, audio_formats}
//                                (the last three are the facts' declaration of the files a route takes natively: classes, the
//                                largest file in megabytes, audio formats; none declared: [], 0, []).
//                                `verdict` is {checked,
//                                prepaid, program, models}: checked, the probe found the program and its login
//                                (false marks every route unchecked); prepaid, the account is a subscription; program, the
//                                path the probe found, given to every route that names no program of its own ("" for
//                                none); models, the model list the
//                                routes are made from (absent: the facts' models), its members ids or {id, name?, context?}
//                                (the name is the shared name of a model the facts' table does not name). A missing member reads as false or "".
//                                The rules of the routes list are applied here (see below), each doubt told once per ask.
//   registered(list)             what the registry registered of the plugin's routes after a load, told by the
//                                route_source ask `registered`: [{register, key, model, effort, base_url, key_env,
//                                key_id}]. Kept until the next tell; list() is made from it.
//   offered(given)               the models the plugin offers: the ids of `given` (the saved list, whose members are ids or
//                                {id, name?, context?}) when it is a list, else the ids of the facts' model table, each
//                                once, in order.
//   startingOn(given)            the offered models the facts' model table, or the saved list `given`, marks on.
//   importTarget(register)       what a native endpoint file for the routes list's entry `register` would hold:
//                                {api_style, model, endpoint, effort}, or {reason} when that entry offers no import (no such
//                                entry, a stand-in, no address, a CLI that cannot be sent to one, or a format Beethoven
//                                builds no client for).
//
// The rules of the routes list, as registerable applies them:
//
//   A model is on when the user chose it (the setting models_on holds an array of ids, exactly the ones that are on) or,
//   while the setting holds no choice (null, or a vendor that declares none), when the facts' model table marks it on. A
//   model the table does not name starts off. A route is made of an offered model that is on, in the offered order.
//   The routes made from the models take the shared name the facts' model table gives a model, else the name the saved
//   list gives it, else "<plugin id>/<model>";
//   a second model with a name already taken brings no route of its own. Each is keyed by its model.
//   An entry of the user's routes list is kept whatever is ticked: one on a model that is off is brought, and the
//   warning for a model the CLI does not offer compares with the offered models, not the ones that are on.
//   An entry is keyed by its register. What only the library knows of it is checked, and a doubt is a warning, never a
//   refusal: a model the list of models does not hold, an effort outside the facts' words, an effort on a CLI whose
//   modes take none.
//   An entry with an address, on a CLI whose facts name no route_address (it cannot be sent to an address of its own),
//   runs on the CLI's own login: its address and key variable are not handed to the CLI, with a warning. An entry that
//   names a key variable and no address has its key not used, told at INFO.
//   An entry with no address (it runs on the CLI's own login) replaces the route made from its model, told at INFO.
//   Every stand-in of one plugin names the address and key of the first, as its one process does: one that differs is
//   not brought, with a warning. While a stand-in is brought, the routes made from the models are not.
//   An entry with an address that is not a stand-in is a pass-through route: it offers the import when Beethoven builds
//   a client for the format the CLI speaks at its address (start's styles).
//   Every route keeps its conversation unless the plugin's facts say it cannot (no_conversation, the reason, handed on as
//   conversation_reason): by a proven conversation mode its processes carry, by a server session of its one process, or by
//   continuing the subagent its host started (process.host.continues). Facts that name no means and no reason keep none
//   and are told once at WARN.
//   An entry whose key would be the key of a route made from a model that is brought is not brought, with one warning
//   naming both.
//   A route serves as many calls at once as the plugin's processes do: max_sessions for a pool, and for a CLI whose one
//   process carries every call (a process block) the most the count holds, which means "not cut". How many calls run at
//   once beyond that is the limit of the provider the calls end at, which the registry counts across every route of the
//   provider, whichever CLI or API carries them.
//   A route with no address of its own names the provider behind the CLI's login its model's calls end at: the facts'
//   `providers` table, [{model_prefix, provider, at_once?}], gives it by the longest prefix of the model id it begins
//   with (OpenCode's ids begin with the provider: "ollama-cloud/glm-4.6"), as service, with the table's at_once (a whole
//   number of 1 or more) as service_at_once. A model the table does not name, and a route with an address (whose
//   provider is its address's host, which the registry reads), name none: service "" and service_at_once 0.
//
// Plans: a model that names plans (the facts' model table) is offered only while one of them has no lapse (plans.brought:
// covered, or the user ticked allow_pay_as_you_go). A route made from a model, and an entry of the routes list with no
// address (it runs on the CLI's own login), follow their model's plan, in registerable and in list alike. An entry with an
// address is never turned off by a plan and ranks metered. A route is prepaid only when the verdict is, its model is
// covered and it runs on the CLI's own login.
//
// Calls the library makes into the routes module go through these exports only.

import * as facts from "./facts.js";
import * as reactor from "./reactor.js";
import * as plans from "./plans.js";

/** The calls at once a route of a CLI that is not cut says it serves: the most a route's count can hold, which means
 *  "not cut" (the registry then takes the number of the provider the route's calls end at, and with none known the
 *  route is not cut). */
const NOT_CUT = 2147483647;

/** What the registry last said it registered of the plugin's routes. */
let told = [];

function text(value) {
  return typeof value === "string" ? value : "";
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** What the last `registered` tell said of the route keyed @p key, or null when it named none. */
function toldOf(key) {
  for (const one of told) {
    if (text(one.key) === key) {
      return one;
    }
  }
  return null;
}

/** The key id the last `registered` tell gave the route keyed @p key, or "". */
function keyIdOf(key) {
  for (const one of told) {
    if (text(one.key) === key) {
      return text(one.key_id);
    }
  }
  return "";
}

/** The id a member of a saved model list names: the member when it is a string, an object's id. */
function idOfListed(one) {
  return typeof one === "string" ? one : isObject(one) ? text(one.id) : "";
}

/** The shared name the saved list @p given gives @p model, or "" when it gives none (or is no list). */
function nameListed(given, model) {
  for (const one of Array.isArray(given) ? given : []) {
    if (isObject(one) && text(one.id) === model) {
      return text(one.name);
    }
  }
  return "";
}

/** The effort word the facts' effort_in_model_id gives the id @p id by its suffix, or "" when no suffix matches. */
function effortOfId(id) {
  const suffixes = facts.readFacts().effort_in_model_id;
  if (!isObject(suffixes)) {
    return "";
  }
  for (const word of Object.keys(suffixes)) {
    if (typeof suffixes[word] === "string" && suffixes[word] !== "" && id.endsWith(suffixes[word])) {
      return word;
    }
  }
  return "";
}

/** The strings of @p value when it is an array of non-empty strings and holds one, else undefined. */
function stringsOf(value) {
  const kept = Array.isArray(value) ? value.filter(function (one) {
    return typeof one === "string" && one !== "";
  }) : [];
  return kept.length > 0 ? kept : undefined;
}

/** @p value when it is a finite number of zero or more (a price in USD per million tokens), else undefined. */
function priceOf(value) {
  return typeof value === "number" && isFinite(value) && value >= 0 ? value : undefined;
}

/** The members of a model list @p list as {id, name?, label?, context?, on?, usable, price?, price_in?, tasks?,
 *  tasks_by_plugin?, effort?}: a string is an id with no name; an object with an id keeps its name and label (when
 *  non-empty strings), its context (a whole number above zero), its `on` (only when true: the model starts on), its
 *  `usable` (false only when the plugin's filter said so, else true), its prices (numbers of zero or more), the modality
 *  words the listing gave as `tasks`, the tasks the facts declare for the listing (listing_tasks) as `tasks_by_plugin`
 *  and the effort its id's suffix names (effort_in_model_id). Anything else, an id given before and an empty id are left
 *  out. */
export function listedEntries(list) {
  const out = [];
  if (!Array.isArray(list)) {
    return out;
  }
  const declared = stringsOf(facts.readFacts().listing_tasks);
  for (const one of list) {
    const given = typeof one === "string" ? { id: one } : isObject(one) ? one : null;
    if (given === null || typeof given.id !== "string" || given.id === "" || out.some(function (seen) {
      return seen.id === given.id;
    })) {
      continue;
    }
    const entry = { id: given.id };
    if (typeof given.name === "string" && given.name !== "") {
      entry.name = given.name;
    }
    if (typeof given.label === "string" && given.label !== "") {
      entry.label = given.label;
    }
    if (Number.isInteger(given.context) && given.context > 0) {
      entry.context = given.context;
    }
    if (Number.isInteger(given.output) && given.output > 0) {
      entry.output = given.output;
    }
    if (given.on === true) {
      entry.on = true;
    }
    entry.usable = given.usable !== false;
    const price = priceOf(given.price);
    if (price !== undefined) {
      entry.price = price;
    }
    const priceIn = priceOf(given.price_in);
    if (priceIn !== undefined) {
      entry.price_in = priceIn;
    }
    const tasks = stringsOf(given.tasks);
    if (tasks !== undefined) {
      entry.tasks = tasks;
    }
    if (declared !== undefined) {
      entry.tasks_by_plugin = declared.slice();
    }
    const effort = effortOfId(given.id);
    if (effort !== "") {
      entry.effort = effort;
    }
    out.push(entry);
  }
  return out;
}

/** The model list saved for the plugin (its state "models"): the whole list the CLI printed, {id, ...} each (see
 *  listedEntries), or undefined when none was saved. */
export function savedEntries() {
  let said = null;
  try {
    said = reactor.op("folder.state_read", { name: "models" });
  } catch (failure) {
    console.debug("cli_host: the saved model list of " + facts.pluginId() + " could not be read: " +
                  (failure !== null && typeof failure === "object" && typeof failure.error === "string" ? failure.error : String(failure)));
    return undefined;
  }
  const value = isObject(said) ? said.value : null;
  if (!isObject(value) || !Array.isArray(value.models)) {
    return undefined;
  }
  const models = listedEntries(value.models);
  return models.length > 0 ? models : undefined;
}

/** The time the saved list was read from the CLI, in milliseconds since the epoch, or 0 when none was saved. */
export function savedListedAt() {
  let said = null;
  try {
    said = reactor.op("folder.state_read", { name: "models" });
  } catch (failure) {
    console.debug("cli_host: the saved model list time of " + facts.pluginId() + " could not be read: " +
                  (failure !== null && typeof failure === "object" && typeof failure.error === "string" ? failure.error : String(failure)));
    return 0;
  }
  const value = isObject(said) ? said.value : null;
  return isObject(value) && typeof value.listed_at_ms === "number" && value.listed_at_ms > 0 ? value.listed_at_ms : 0;
}

/** The model list the plugin's routes and panel are made of: the saved list's usable entries, or undefined when none was
 *  saved. A saved list with no usable entry is an empty list: the CLI listed and offers nothing to route. */
export function savedList() {
  const whole = savedEntries();
  return whole === undefined ? undefined : whole.filter(function (one) {
    return one.usable !== false;
  });
}

/** The windows and answer rooms the CLI's own results have named, by the model's name there: {context?, output?} each, kept in
 *  the plugin's state "limits". */
function savedLimits() {
  let said = null;
  try {
    said = reactor.op("folder.state_read", { name: "limits" });
  } catch (failure) {
    console.debug("cli_host: the saved model limits of " + facts.pluginId() + " could not be read: " +
                  (failure !== null && typeof failure === "object" && typeof failure.error === "string" ? failure.error : String(failure)));
    return {};
  }
  const value = isObject(said) ? said.value : null;
  return isObject(value) && isObject(value.models) ? value.models : {};
}

/** A result named the window and answer room of `model`: kept, and where they are not the ones held the routes are told anew. */
export function noteLimits(model, context, output) {
  if (typeof model !== "string" || model === "") {
    return;
  }
  const held = savedLimits();
  const before = isObject(held[model]) ? held[model] : {};
  const next = Object.assign({}, before);
  if (Number.isInteger(context) && context > 0) {
    next.context = context;
  }
  if (Number.isInteger(output) && output > 0) {
    next.output = output;
  }
  if (next.context === before.context && next.output === before.output) {
    return;
  }
  const known = limitsOf(model, held, undefined);
  try {
    reactor.op("folder.state_write", { name: "limits", value: { models: Object.assign({}, held, { [model]: next }) } });
    if ((next.context !== undefined && next.context !== known.context) || (next.output !== undefined && next.output !== known.output)) {
      reactor.op("account.routes_changed", {});
    }
  } catch (failure) {
    console.warn("cli_host: the model limits of " + facts.pluginId() + " could not be kept: " +
                 (failure !== null && typeof failure === "object" && typeof failure.error === "string" ? failure.error : String(failure)));
  }
}

/** The window and answer room of the route model `model`: what a result named (under the model's own id, or under an id that
 *  begins with its shared name, as an alias resolves), else what the listed entry of `given` says, else the facts' table.
 *  A member nobody knows is left out. */
function limitsOf(model, held, given) {
  const table = facts.modelTable().find(function (entry) {
    return entry.id === model;
  }) || {};
  const listed = (Array.isArray(given) ? given.find(function (one) {
    return isObject(one) && one.id === model;
  }) : undefined) || {};
  const shared = facts.nameOf(model);
  const named = held[model] !== undefined ? held[model] : held[Object.keys(held).find(function (id) {
    return shared !== "" && id.startsWith(shared + "-");
  })];
  const out = {};
  for (const member of ["context", "output"]) {
    const value = [named, listed, table].map(function (one) {
      return isObject(one) ? one[member] : undefined;
    }).find(function (one) {
      return Number.isInteger(one) && one > 0;
    });
    if (value !== undefined) {
      out[member] = value;
    }
  }
  return out;
}

/** The models the plugin offers: the ids of @p given when it is a list (the saved one), else the ids of the facts'
 *  model table. Each once, none empty, in the offered order. */
function modelsOf(given) {
  const listed = Array.isArray(given) ? given.map(idOfListed) : facts.modelTable().map(function (entry) {
    return entry.id;
  });
  const out = [];
  for (const model of listed) {
    if (typeof model === "string" && model !== "" && out.indexOf(model) < 0) {
      out.push(model);
    }
  }
  return out;
}

/** Whether @p model starts on: the facts' model table marks it so, or the saved list @p given (when it is a list) marks it
 *  on. A model neither names starts off. */
function startsOn(model, given) {
  return facts.modelTable().some(function (entry) {
    return entry.id === model && entry.on;
  }) || (Array.isArray(given) && given.some(function (one) {
    return isObject(one) && text(one.id) === model && one.on === true;
  }));
}

/** Whether @p model is on: the user's list when the user made a choice (the setting models_on holds an array), else the
 *  table's starting tick. A vendor that declares no setting reads as no choice. */
function isOn(model, given) {
  const chosen = facts.config().models_on;
  return Array.isArray(chosen) ? chosen.indexOf(model) >= 0 : startsOn(model, given);
}

/** The entries of the vendor's routes list that name a register and a model, in order. */
function entries() {
  const set = facts.config().routes;
  const out = [];
  for (const entry of Array.isArray(set) ? set : []) {
    if (isObject(entry) && text(entry.register) !== "" && text(entry.model) !== "") {
      out.push(entry);
    }
  }
  return out;
}

/** The routes made from @p models: {register, model, shared_name}, one per name, the first model of a shared name. A
 *  model's shared name is the facts' table's, else the one the saved list @p given (absent: none) gives it. */
function madeRoutes(models, given) {
  const id = facts.pluginId();
  const out = [];
  const taken = new Set();
  for (const model of models) {
    const tableName = facts.nameOf(model);
    const sharedName = tableName !== "" ? tableName : nameListed(given, model);
    const register = sharedName !== "" ? sharedName : id + "/" + model;
    if (taken.has(register)) {
      continue;
    }
    taken.add(register);
    out.push({ register: register, model: model, shared_name: sharedName });
  }
  return out;
}

/** The provider behind the CLI's login that @p model's calls end at, from the facts' providers table: {service, at_once}
 *  of the entry whose model_prefix is the longest one @p model begins with; {"", 0} for a model the table does not name
 *  and for a route at an @p address of its own (the registry names its provider by the address). */
function providerOf(model, address) {
  const none = { service: "", at_once: 0 };
  if (text(address) !== "" || text(model) === "") {
    return none;
  }
  const table = facts.readFacts().providers;
  let best = null;
  for (const entry of Array.isArray(table) ? table : []) {
    if (!isObject(entry)) {
      continue;
    }
    const prefix = text(entry.model_prefix);
    const named = text(entry.provider);
    if (prefix === "" || named === "" || !model.startsWith(prefix)) {
      continue;
    }
    if (best === null || prefix.length > text(best.model_prefix).length) {
      best = entry;
    }
  }
  if (best === null) {
    return none;
  }
  const most = typeof best.at_once === "number" && Number.isInteger(best.at_once) && best.at_once >= 1 ? best.at_once : 0;
  return { service: text(best.provider), at_once: most };
}

/** The modes the plugin's calls run on: its process block's mode, or every mode a pool of processes can carry. */
function modeNames(vendorFacts) {
  const block = vendorFacts.process;
  if (isObject(block) && text(block.mode) !== "") {
    return [block.mode];
  }
  return ["text", "conversation", "server"];
}

/** Whether a mode the plugin's calls run on takes an effort. */
function takesEffort(vendorFacts) {
  return modeNames(vendorFacts).some(function (name) {
    return facts.modeOf(vendorFacts, name).takes_effort === true;
  });
}

/** The plugins already told that their facts name no means to keep a conversation and no reason they cannot. */
const saidNoMeans = new Set();

/** Whether the plugin's routes keep their conversation, and why not: {keeps, reason}. Keeping is the default: a plugin
 *  keeps a conversation unless its facts say it cannot (no_conversation, the reason, shown beside its routes). A plugin
 *  keeps one by any of its ways: a proven conversation mode on processes of its own (no process block) or carried by its
 *  one process; a proven server mode its one process carries as sessions (the conversation is one of them); a host
 *  session that carries subagents and continues one (process.host.continues). A plugin whose
 *  facts name neither a means nor a reason keeps none, so a route never says it holds a session it cannot, and says so
 *  once at WARN: its facts must say why. */
function conversationOf(vendorFacts) {
  const cannot = text(vendorFacts.no_conversation);
  if (cannot !== "") {
    return { keeps: false, reason: cannot };
  }
  const block = vendorFacts.process;
  const carried = isObject(block) && Array.isArray(block.carries) ? block.carries : null;
  const proven = function (name) {
    return facts.modeUsable(vendorFacts, name);
  };
  const conversationMode = proven("conversation") && (carried === null || carried.indexOf("conversation") >= 0);
  const serverSessions = carried !== null && carried.indexOf("server") >= 0 && proven("server");
  const host = isObject(block) && isObject(block.host) ? block.host : null;
  const continued = carried !== null && carried.indexOf("subagents") >= 0 && host !== null && host.continues === true;
  if (conversationMode || serverSessions || continued) {
    return { keeps: true, reason: "" };
  }
  const reason = "its facts name no means to keep a conversation and no reason it cannot";
  if (!saidNoMeans.has(facts.pluginId())) {
    saidNoMeans.add(facts.pluginId());
    console.warn("cli_host: " + facts.pluginId() + " keeps no conversation: " + reason + " (no_conversation)");
  }
  return { keeps: false, reason: reason };
}

/** What the facts say the CLI speaks at a route's address: {api_style, path}, or null when it cannot be sent to one. */
function routeAddressOf(vendorFacts) {
  const address = vendorFacts.route_address;
  if (!isObject(address) || text(address.api_style) === "") {
    return null;
  }
  return { api_style: address.api_style, path: text(address.path) };
}

/** The style of start's styles named @p name, or null when Beethoven builds no client for it. */
function styleNamed(name) {
  for (const style of facts.styles()) {
    if (style.name === name) {
      return style;
    }
  }
  return null;
}

/** @p address with its trailing slashes taken off, then @p path; an address that already ends with the path is used as
 *  it is (without its trailing slashes). */
function joined(address, path) {
  const trimmed = address.replace(/\/+$/, "");
  if (path === "") {
    return trimmed;
  }
  const tail = path.charAt(0) === "/" ? path : "/" + path;
  return trimmed.endsWith(tail) ? trimmed : trimmed + tail;
}

export function list() {
  const id = facts.pluginId();
  const routes = [];
  const keys = new Set();
  for (const made of madeRoutes(modelsOf(undefined).filter(isOn).filter(plans.brought))) {
    const key = "plugin:" + id + "/" + made.model;
    keys.add(key);
    // The name is the one the registry registered the route under, as the last `registered` tell said (the registry
    // keeps the plugin's prefix for a mapped name it does not know as a shared name); before a tell, the library's own.
    const registered = toldOf(key);
    const name = registered !== null && text(registered.register) !== "" ? registered.register : made.register;
    routes.push({ name: name, key: key, model: made.model, effort: "", base_url: "", key_env: "", key_id: keyIdOf(key) });
  }
  for (const one of told) {
    const key = text(one.key);
    if (key === "" || keys.has(key) || text(one.register) === "" || text(one.model) === "") {
      continue;
    }
    // A route on the CLI's own login follows its model's plan, so a lapse in the session takes it out of the list.
    if (text(one.base_url) === "" && !plans.brought(one.model)) {
      continue;
    }
    keys.add(key);
    routes.push({
      name: one.register,
      key: key,
      model: one.model,
      effort: text(one.effort),
      base_url: text(one.base_url),
      key_env: text(one.key_env),
      key_id: text(one.key_id),
    });
  }
  return routes;
}

/** The route the user's routes setting names @p name, as {name, model, effort, base_url}, or undefined: a route the registry has not told the library yet.
 *  @p name is the entry's register or the key the engine names its route by (`plugin:<id>/<register>`). */
export function configured(name) {
  const key = function (one) {
    return "plugin:" + facts.pluginId() + "/" + one.register;
  };
  const entry = entries().find(function (one) {
    return one.register === name || key(one) === name;
  });
  return entry === undefined ? undefined : { name: entry.register, model: entry.model, effort: text(entry.effort), base_url: text(entry.base_url) };
}

/** The ids of the models that are on and that a plan covers, in the facts' order: the models an account offers a host session. */
export function modelsOn() {
  return modelsOf(undefined).filter(isOn).filter(plans.brought);
}

export function keyOf(name) {
  for (const route of list()) {
    if (route.name === name) {
      return route.key;
    }
  }
  return "";
}

export function models() {
  const out = [];
  for (const route of list()) {
    if (out.indexOf(route.model) < 0) {
      out.push(route.model);
    }
  }
  return out;
}

/** How the vendor's CLI names a tool of Beethoven's server, as its facts say it: `served_tool` is the pattern of the name
 *  over {server} and {tool}, or a wrapper (the CLI's own tool the call goes through, with the pattern of the name and the
 *  arguments that carry the server, the name and the input), and `mcp_server` is the server's name that fills {server}.
 *  The route carries it with {server} filled, so the C++ side names any tool for any vendor from data. A CLI whose facts
 *  say nothing of it gives an empty object. */
function servedToolOf() {
  const vendorFacts = facts.readFacts();
  const form = vendorFacts.served_tool;
  const server = text(vendorFacts.mcp_server);
  if (!isObject(form) || server === "") {
    return {};
  }
  const filled = function (pattern) {
    return text(pattern).split("{server}").join(server);
  };
  if (isObject(form.wrapper)) {
    const wrapper = form.wrapper;
    return {
      name: filled(wrapper.name),
      server: server,
      wrapper: {
        tool: text(wrapper.tool),
        server_arg: text(wrapper.server_arg),
        name_arg: text(wrapper.name_arg),
        input_arg: text(wrapper.input_arg),
      },
    };
  }
  return { name: filled(form.name), server: server };
}

/** The names the vendor's CLI gives the tools of Beethoven that its own tools serve ({tool: vendor tool}), read from the facts' tools table: an entry
 *  with a `tool` member serves that tool. A tool that one entry serves is named by it; a tool that several serve is named by
 *  the one entry that says `names_tool: true`, and by none when no entry (or more than one) says it, since a model cannot be
 *  told which. A vendor whose entries name no tool gives an empty map; every other tool is named by `served_tool`. */
function toolNamesOf() {
  const tools = facts.readFacts().tools;
  if (!isObject(tools)) {
    return {};
  }
  const serving = {};
  for (const vendorTool of Object.keys(tools)) {
    const entry = tools[vendorTool];
    if (!isObject(entry) || text(entry.tool) === "") {
      continue;
    }
    const tool = text(entry.tool);
    if (!Object.prototype.hasOwnProperty.call(serving, tool)) {
      serving[tool] = [];
    }
    serving[tool].push({ tool: vendorTool, marked: entry.names_tool === true });
  }
  const named = {};
  for (const tool of Object.keys(serving)) {
    const all = serving[tool];
    const chosen = all.length === 1 ? all : all.filter(function (one) {
      return one.marked;
    });
    if (chosen.length === 1) {
      named[tool] = chosen[0].tool;
    }
  }
  return named;
}

export function registerable(verdict) {
  const given = isObject(verdict) ? verdict : {};
  const vendorFacts = facts.readFacts();
  const id = facts.pluginId();
  // A CLI that writes its efforts into its model ids offers the efforts its suffixes name; any other, the words its facts list.
  const suffixes = isObject(vendorFacts.effort_in_model_id) ? Object.keys(vendorFacts.effort_in_model_id) : [];
  const levels = (suffixes.length > 0 ? suffixes : isObject(vendorFacts.effort) && Array.isArray(vendorFacts.effort.values)
    ? vendorFacts.effort.values
    : []).filter(function (level) {
    return typeof level === "string" && level !== "";
  });
  const offeredModels = modelsOf(given.models);
  const madeModels = offeredModels.filter(function (model) {
    return isOn(model, given.models);
  }).filter(plans.brought);
  const effortTaken = takesEffort(vendorFacts) || suffixes.length > 0;
  const addressed = routeAddressOf(vendorFacts);
  const importable = addressed !== null && styleNamed(addressed.api_style) !== null;
  const keeping = conversationOf(vendorFacts);
  // What each route takes natively, as the facts declare it: the classes (words), the largest file in megabytes (a whole number) and the
  // audio formats (words). A member of another type is left out.
  const words = (list) => (Array.isArray(list) ? list.filter((one) => typeof one === "string" && one !== "") : []);
  const declaredAttachments = words(vendorFacts.attachments);
  const declaredAudio = words(vendorFacts.audio_formats);
  const declaredMaxMb = Number.isInteger(vendorFacts.attachment_max_mb) && vendorFacts.attachment_max_mb > 0 ? vendorFacts.attachment_max_mb : 0;
  const vendorNames = toolNamesOf();
  const servedTool = servedToolOf();
  // How many calls of one route the plugin serves at once. A CLI whose one process carries every call (a process block
  // in its facts) is not cut: the most a route can say means "not cut", and the registry takes the provider's number. A
  // pool of processes serves at most max_sessions at once.
  const atOnce = isObject(vendorFacts.process) ? NOT_CUT : Math.max(1, Math.floor(facts.setting("max_sessions")));
  const heldLimits = savedLimits();
  function route(fields) {
    const made = Object.assign({
      api_style: "cli",
      shared_name: "",
      efforts: levels.slice(),
      effort: "",
      program: text(given.program),
      checked: given.checked === true,
      prepaid: given.prepaid === true,
      stand_in: false,
      base_url: "",
      api_key_env: "",
      label: "",
      keeps_conversation: keeping.keeps,
      conversation_reason: keeping.reason,
      tool_names: vendorNames,
      served_tool: servedTool,
      offers_import: false,
      concurrent_requests: atOnce,
      attachments: declaredAttachments.slice(),
      attachment_max_mb: declaredMaxMb,
      audio_formats: declaredAudio.slice(),
    }, fields);
    // A route at an address of its own runs whatever model that address has: the CLI's table says nothing of it.
    if (made.base_url === "") {
      const limits = limitsOf(made.model, heldLimits, given.models);
      if (limits.context !== undefined) {
        made.context_window = limits.context;
      }
      if (limits.output !== undefined) {
        made.max_output = limits.output;
      }
    }
    const behind = providerOf(made.model, made.base_url);
    made.service = behind.service;
    made.service_at_once = behind.at_once;
    return made;
  }

  // The entries of the routes list, each checked, before the routes made from the models they may replace.
  const brought = [];
  const names = new Set();
  let firstStandIn = null;
  for (const entry of entries()) {
    const name = entry.register;
    if (names.has(name)) {
      continue;
    }
    const model = entry.model;
    if (offeredModels.indexOf(model) < 0) {
      console.warn("cli_host: the route " + name + " of " + id + " names the model " + model + ", which is not one of its " +
                   "models (" + offeredModels.join(", ") + "); it is brought as written");
    }
    const effort = text(entry.effort);
    if (effort !== "" && !effortTaken) {
      console.warn("cli_host: the route " + name + " of " + id + " names the effort " + effort + ", but the CLI's modes " +
                   "take no effort; it is brought as written");
    } else if (effort !== "" && levels.length > 0 && levels.indexOf(effort) < 0) {
      console.warn("cli_host: the route " + name + " of " + id + " names the effort " + effort + ", which is not one of " +
                   "its words (" + levels.join(", ") + "); it is brought as written");
    }
    let address = text(entry.base_url);
    let keyEnv = text(entry.api_key_env);
    if (address !== "" && addressed === null) {
      console.warn("cli_host: the CLI of " + id + " cannot be sent to an address of its own, so the route " + name +
                   " at " + address + " runs on the CLI's own login; its address and key variable are not used");
      address = "";
      keyEnv = "";
    } else if (address === "" && keyEnv !== "") {
      console.log("cli_host: the route " + name + " of " + id + " names the key variable " + keyEnv + " and no address; " +
                  "its key is not used, since it runs on the CLI's login");
      keyEnv = "";
    }
    // A stand-in is a route at an address kept on the CLI on purpose; with no address there is nothing to stand in for.
    const standIn = entry.stand_in === true && address !== "";
    if (standIn) {
      if (firstStandIn === null) {
        firstStandIn = { name: name, address: address, keyEnv: keyEnv };
      } else if (firstStandIn.address !== address || firstStandIn.keyEnv !== keyEnv) {
        console.warn("cli_host: the stand-in " + name + " of " + id + " is not brought: every stand-in of one plugin " +
                     "names one address and key, those of the first, " + firstStandIn.name);
        continue;
      }
    }
    // An entry on the CLI's own login follows its model's plan; one at an address of its own is never turned off by one.
    if (address === "" && !plans.brought(model)) {
      continue;
    }
    names.add(name);
    const fields = {
      prepaid: given.prepaid === true && address === "" && plans.covered(model),
      register: name,
      key: "plugin:" + id + "/" + name,
      model: model,
      shared_name: facts.nameOf(model),
      effort: effort,
      stand_in: standIn,
      base_url: address,
      api_key_env: keyEnv,
      offers_import: address !== "" && !standIn && importable,
      // The entry lives in the vendor's routes list.
      setting: "routes",
    };
    if (text(entry.program) !== "") {
      fields.program = entry.program;
    }
    brought.push(route(fields));
  }

  // The routes made from the models: none while a stand-in is brought; an entry on the CLI's own login replaces the
  // route of its model. @p tell says whether each choice is told (only the last pass tells).
  function madeFor(entryRoutes, tell) {
    const standIn = entryRoutes.find(function (entryRoute) {
      return entryRoute.stand_in;
    });
    if (standIn !== undefined) {
      if (tell) {
        console.log("cli_host: while " + id + " brings the stand-in " + standIn.register + ", the routes of its own " +
                    "login's models are not brought");
      }
      return [];
    }
    const taken = new Set(entryRoutes.map(function (entryRoute) {
      return entryRoute.register;
    }));
    const out = [];
    for (const one of madeRoutes(madeModels, given.models)) {
      if (taken.has(one.register)) {
        continue;
      }
      const replacing = entryRoutes.find(function (entryRoute) {
        return entryRoute.base_url === "" && entryRoute.model === one.model;
      });
      if (replacing !== undefined) {
        if (tell) {
          console.log("cli_host: the route " + replacing.register + " of " + id + " replaces the route " + one.register +
                      " " + id + " makes of its model " + one.model);
        }
        continue;
      }
      out.push(route({
        register: one.register,
        key: "plugin:" + id + "/" + one.model,
        model: one.model,
        shared_name: one.shared_name,
        prepaid: given.prepaid === true && plans.covered(one.model),
      }));
    }
    return out;
  }

  // An entry whose key is the key of a route made from a model (its register is that model's id) would share the key
  // with that route, and the registry would merge their health, capacity and usage: the entry is not brought, told once.
  // Leaving an entry out may bring back the made route it replaced, so the look is taken again until nothing clashes.
  let kept = brought;
  for (;;) {
    const madeByKey = new Map();
    for (const one of madeFor(kept, false)) {
      madeByKey.set(one.key, one);
    }
    const clashing = kept.filter(function (entryRoute) {
      return madeByKey.has(entryRoute.key);
    });
    if (clashing.length === 0) {
      break;
    }
    for (const entryRoute of clashing) {
      const clash = madeByKey.get(entryRoute.key);
      console.warn("cli_host: the route " + entryRoute.register + " of " + id + " is not brought: its key " +
                   entryRoute.key + " is the key of the route " + clash.register + " " + id + " makes of its model " +
                   clash.model + "; give the entry a name that is not one of its models");
    }
    kept = kept.filter(function (entryRoute) {
      return !madeByKey.has(entryRoute.key);
    });
  }
  return madeFor(kept, true).concat(kept);
}

/** The models the plugin offers: @p given (the refreshed list) when it is a list, else the facts' table's ids. */
export function offered(given) {
  return modelsOf(given);
}

/** The offered models (see offered) the facts' table starts on, in the offered order. */
export function startingOn(given) {
  return modelsOf(given).filter(function (model) {
    return startsOn(model, given);
  });
}

export function registered(list) {
  told = Array.isArray(list) ? list.filter(isObject) : [];
}

export function importTarget(register) {
  const id = facts.pluginId();
  const entry = entries().find(function (one) {
    return one.register === register;
  });
  if (entry === undefined) {
    return { reason: "the routes list of " + id + " has no entry " + register };
  }
  if (entry.stand_in === true) {
    return { reason: "the route " + register + " stands in on its CLI on purpose" };
  }
  const address = text(entry.base_url);
  if (address === "") {
    return { reason: "the route " + register + " names no address of its own" };
  }
  const addressed = routeAddressOf(facts.readFacts());
  if (addressed === null) {
    return { reason: "the CLI of " + id + " cannot be sent to an address of its own" };
  }
  const style = styleNamed(addressed.api_style);
  if (style === null) {
    return {
      reason: "the CLI of " + id + " speaks " + addressed.api_style + " at a route's address, a format Beethoven has no " +
              "client for: name the format to import " + register + " with",
    };
  }
  const path = addressed.path !== "" ? addressed.path : style.path;
  return {
    api_style: style.name,
    model: text(entry.model),
    endpoint: joined(address, path),
    effort: style.sends_effort ? text(entry.effort) : "",
  };
}
