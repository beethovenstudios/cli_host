// carry.js: what a host process carries. A plugin whose one process hosts sessions is started with the definitions of the
// subagents it may be asked to run, carries a call whose fixed fields differ as a subagent of its host session, carries
// every coordinator agent the same way, and hears about all of them from the lines the host prints.
//
// Contract (frozen):
//
//   startRequest(proc, spec, gained, callSpec)
//                                called by the table before the vendor's cliStart, with `proc` a draft {mode, key, label}
//                                and `spec` the session's fields (`callSpec` the call that makes the start, when the host runs on its
//                                own model). Answers the request the vendor's cliStart is given: the call's request, with
//                                `route_models` (each model of the plugin's routes once) and, when the process hosts sessions that run
//                                subagents (its facts' process block has a host and carries subagents), `subagents`: one definition
//                                for each distinct (model, effort, tools, cache lifetime) the engine says the roles use on this plugin's
//                                routes (roles.js), each key a carried call brought since the plugin loaded, and the call's own:
//                                {name: "bvn_<n>" (sorted by key, so the same roles give the same names), model, effort?, base_url?,
//                                key_env?, key_id?, tools (that role's and the call's own, sorted: an agent is served its definition's tools
//                                and no other), cache_ttl (the facts' word for the lifetime), description, prompt}, the prompt being the
//                                section cli_host.subagent, and each name ending in the engine's own (`_<instance>`) where the host gave the
//                                engine a folder of its own for them; and `agent_namespace` (the facts' word for the folder
//                                an agent file sits in, which a CLI puts before an agent's name where it names the definition). A process
//                                whose facts say `sends_route_models` and that hosts no subagents is given the call's request with
//                                `route_models` alone; any other process is given it as it is.
//   started(proc, spec, request) the table made the process `proc` from `request`: the host module keeps what it needs.
//   hostEvent(proc, event, file) the session module's callback for a JSON-RPC process: an event of the host session is the host
//                                module's (answers true), any other is filed by the caller (answers false).
//   fileLine(proc, line, file)   called by the table for each stdout line of a process that hosts sessions. The line is read
//                                with the vendor's cliLine; the events that name a call of their own are filed with
//                                `file(event)`, and those of the host's lines are the host module's. Answers true: the
//                                line is consumed.
//   carriedTurn(held, spec, input)
//                                runs one turn of a call carried as a subagent of the host session on `held.proc`; `input`
//                                is what session.turn takes, with `conversation` (the kept conversation's key, "" for a plain
//                                call). Answers what session.turn answers, with `subagent`: the caller id of the subagent the
//                                turn ran as ("" when none started). With `input.resume` (a caller id) the turn continues that
//                                subagent with the turn's words alone; a continue the program refuses answers `reopen`.
//   stopHosted(proc, slot, call) the carried call `call` was stopped: its one subagent is ended (the vendor's cliStop with
//                                `task`), the others go on; its conversation's next turn waits for that end.
//   admits(proc, call)           whether the start or the send `call` of the host's own conversation says the text of an order
//                                that is open.
//   missingTools(proc, spec)     the tools of the call of `spec` that the definition it runs as on `proc` does not list.
//   leads(proc, caller)          whether the subagent `caller` on `proc` is the conversation of a coordinator agent carried there: its
//                                own calls are that coordinator agent's own.
//
// Orders. The host's own conversation is never asked anything: a mod of the plugin's, inside the program, reads each line
// written to it before a model does. A line "bvn-order:{v, n, do, ...}" starts a subagent (do "start": agent, title, text) or
// continues one (do "continue": id, text); the program answers each with its outcome {n, id?, refused?} and the line's result.
// Orders are numbered for the life of the process. A start's title ends with its order's number, which is how the subagent's
// start is bound before the outcome comes. No more subagents are at work than the facts' process.host.at_once, and an order the
// program's queue has no room for waits: each is written when an outcome or an end makes room.
//
// A line's result ends the oldest order written. A result whose order had no outcome, or a result that says the host's own
// conversation spent tokens, means the mod no longer works: that order fails, the process takes no further order and is ended
// once nothing runs in it.
//
// Coordinator agents. No coordinator agent sits in the host's own conversation. Every coordinator agent is carried
// (carriedTurn), as every other agent of the plugin is: a subagent with a conversation, a system prompt and a history of its
// own, continued on its later turns where the host continues subagents and started anew with its whole history where not.
//
// Calls the library makes into the carrying module go through these exports only.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as transcript from "./transcript.js";
import * as routes from "./routes.js";
import * as roles from "./roles.js";
import * as router from "./router.js";
import * as relay from "./relay.js";
import * as rpc from "./rpc.js";
import * as table from "./table.js";
import * as ladder from "./outcome.js";

/** What every order's line begins with. */
const ORDER = "bvn-order:";

/** The longest line an order is written as, in bytes, and the most subagents at work at once, where the facts name none. */
const ORDER_BYTES = 1000000;
const AT_ONCE = 64;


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

function text(value) {
  return typeof value === "string" ? value : "";
}

// ---- the definitions -------------------------------------------------------------------------------------------

/** The words of the lifetime @p seconds the CLI takes (the facts' cache_ttl map of seconds to words), or "" when the facts name none. */
function lifetimeWord(block, seconds) {
  const map = block.host.cache_ttl;
  if (map === null || typeof map !== "object" || typeof seconds !== "number" || seconds <= 0) {
    return "";
  }
  return Object.prototype.hasOwnProperty.call(map, String(seconds)) && typeof map[String(seconds)] === "string" ? map[String(seconds)] : "";
}

/** The sorted, once-each names of @p list. */
function sortedNames(list) {
  return namesOf(list).sort();
}

/**
 * The definition a subagent runs as is keyed by what makes two subagents differ for the CLI: its model, effort, the address and key its route
 * carries (when the host's subagents carry them), its tools and its cache lifetime. Answers the key for @p parts
 * {model, effort, base_url, key_env, key_id, tools, seconds}, its members in a fixed order so the key's text is its identity.
 */
function keyOf(vendorFacts, block, parts) {
  const allowed = Array.isArray(block.host.subagent_fields) ? block.host.subagent_fields : [];
  const key = { model: parts.model };
  if (allowed.indexOf("effort") >= 0 && text(parts.effort) !== "") {
    key.effort = parts.effort;
  }
  for (const field of ["base_url", "key_env"]) {
    if (allowed.indexOf(field) >= 0 && text(parts[field]) !== "") {
      key[field] = parts[field];
    }
  }
  if (key.key_env !== undefined && text(parts.key_id) !== "") {
    key.key_id = parts.key_id;
  }
  key.tools = sortedNames(parts.tools);
  key.cache_ttl = lifetimeWord(block, parts.seconds);
  void vendorFacts;
  return key;
}

/** The model and effort as a call's spec carries them: a CLI that writes the effort into its model ids takes the id and no effort. */
function modelAndEffort(vendorFacts, model, effort) {
  const inIds = vendorFacts.effort_in_model_id;
  if (inIds !== null && typeof inIds === "object" && Object.keys(inIds).length > 0 && effort !== "") {
    const chosen = facts.idForEffort(model, effort, routes.savedList());
    return { model: chosen === "" ? model : chosen, effort: "" };
  }
  return { model: model, effort: effort };
}

/** The key of a route the engine said a role uses. The engine names a route's model by the name the route is registered under;
 *  the definition is on the route's own model, as a call on that route is (warm.js reads it the same way). */
function keyOfRole(vendorFacts, block, entry) {
  const listed = routes.list().find(function (one) {
    return one.name === entry.route || one.key === entry.route;
  });
  const route = listed !== undefined ? listed : routes.configured(entry.route);
  const made = modelAndEffort(vendorFacts, route === undefined ? entry.model : route.model,
                              entry.effort !== "" || route === undefined ? entry.effort : text(route.effort));
  return keyOf(vendorFacts, block, {
    model: made.model, effort: made.effort, tools: entry.tools, seconds: entry.seconds,
    base_url: route === undefined ? "" : route.base_url, key_env: route === undefined ? "" : route.key_env, key_id: route === undefined ? "" : route.key_id,
  });
}

/** The tools a call was opened with: the ones its request names, else the ones its relay key serves. */
function servedNames(request, served) {
  const named = relay.sessionServerAndTools(request).tools;
  return named.length > 0 ? named : namesOf(served);
}

/**
 * The key of the definition a call runs as. The call's role has the routes the engine named: the one that is this call's model and effort is its
 * entry, with the tools that role is served and any more the call itself was opened with, and its lifetime (the send's own when the ask named
 * one). A call no entry fits brings its own: the tools it was opened with and the lifetime its ask named.
 */
function wantedKey(vendorFacts, block, request, served) {
  const role = text(request.role);
  const model = text(request.model);
  const effort = text(request.effort);
  const base = text(request.base_url);
  const keyEnv = text(request.key_env);
  const seconds = typeof request.cache_lifetime_s === "number" ? request.cache_lifetime_s : 0;
  for (const entry of roles.ofPlugin()) {
    if (entry.role !== role) {
      continue;
    }
    const key = keyOfRole(vendorFacts, block, entry);
    const made = modelAndEffort(vendorFacts, model, effort);
    const allowed = Array.isArray(block.host.subagent_fields) ? block.host.subagent_fields : [];
    const carried = function (field, value) {
      return allowed.indexOf(field) >= 0 ? value : "";
    };
    if (key.model === made.model && text(key.effort) === carried("effort", made.effort) && text(key.base_url) === carried("base_url", base) &&
        text(key.key_env) === carried("key_env", keyEnv)) {
      const tools = namesOf(namesOf(entry.tools).concat(relay.sessionServerAndTools(request).tools));
      return keyOf(vendorFacts, block, Object.assign({ tools: tools, seconds: seconds > 0 ? seconds : entry.seconds, key_id: text(key.key_id) },
                                                        { model: key.model, effort: key.effort, base_url: key.base_url, key_env: key.key_env }));
    }
  }
  return keyOf(vendorFacts, block, { model: model, effort: effort, base_url: base, key_env: keyEnv, key_id: text(request.key_id),
                                     tools: servedNames(request, served), seconds: seconds });
}

/** The definitions the host's start was last given keys for, beyond the roles': every key a carried call brought since the plugin loaded. */
const met = [];

function remember(list, key) {
  const identity = JSON.stringify(key);
  if (list.some(function (one) { return JSON.stringify(one) === identity; })) {
    return;
  }
  list.push(key);
}

/** The subagent definitions a host starts with: one for each distinct key among the roles' routes, the keys carried calls brought, and @p own. */
function definitionsOf(vendorFacts, block, own, instance) {
  const keys = [];
  for (const entry of roles.ofPlugin()) {
    remember(keys, keyOfRole(vendorFacts, block, entry));
  }
  for (const key of met) {
    remember(keys, key);
  }
  if (own !== null) {
    remember(keys, own);
  }
  // Sorted by the key's text, so the same roles give the same names whatever order the engine told them in.
  keys.sort(function (a, b) {
    const left = JSON.stringify(a);
    const right = JSON.stringify(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const prompt = facts.prompt("cli_host.subagent");
  return keys.map(function (key, at) {
    let description = text(key.effort) === "" ? key.model : key.model + " " + key.effort;
    if (key.base_url !== undefined) {
      description += " at " + key.base_url;
    }
    // The engine's own name is in each definition's: two engines write their agent files into one config folder of the CLI's.
    const name = "bvn_" + at + (instance === "" ? "" : "_" + instance);
    return Object.assign({}, key, { name: name, description: description, prompt: prompt });
  });
}

/** The name of each tool in @p served, a list of names or of objects that name themselves. */
function namesOf(served) {
  const out = [];
  for (const one of Array.isArray(served) ? served : []) {
    const name = typeof one === "string" ? one : one !== null && typeof one === "object" ? text(one.name) : "";
    if (name !== "" && out.indexOf(name) < 0) {
      out.push(name);
    }
  }
  return out;
}

/** The names of the tools the session of @p spec was opened with. */
function toolsOf(spec) {
  return relay.sessionServerAndTools(spec.request).tools;
}

/** The tools of the call of @p spec that the definition it runs as on @p proc does not list. */
export function missingTools(proc, spec) {
  const name = agentFor(proc, spec.request);
  const definition = (Array.isArray(proc.definitions) ? proc.definitions : []).find(function (one) {
    return one.name === name;
  });
  const listed = definition === undefined || !Array.isArray(definition.tools) ? [] : definition.tools;
  return toolsOf(spec).filter(function (one) {
    return listed.indexOf(one) < 0;
  });
}

export function startRequest(proc, spec, gained, callSpec) {
  const vendorFacts = facts.readFacts();
  const block = facts.hostBlock(vendorFacts);
  if (block === null) {
    // A process whose facts say it sends the route models starts every session on the models of the plugin's routes; it hosts
    // no subagents, so the start carries no definitions.
    const carried = vendorFacts.process;
    const sends = carried !== undefined && carried !== null && carried.sends_route_models === true;
    return sends ? Object.assign({}, spec.request, { route_models: routes.models() }) : spec.request;
  }
  const extra = { route_models: routes.models() };
  if (facts.hostsSubagents(vendorFacts)) {
    const own = wantedKey(vendorFacts, block, (callSpec !== undefined ? callSpec : spec).request, gained !== undefined && gained !== null ? gained.served : []);
    extra.subagents = definitionsOf(vendorFacts, block, own, text(proc.instance));
    // The word the CLI puts before an agent of the plugin's own folder: a start names `<namespace>:<agent>`, where the CLI itself uses the
    // definition's name (the subagent type of a start and its hook). A continue and an observe name the CLI's own task id, never this.
    if (typeof block.host.agent_namespace === "string" && block.host.agent_namespace !== "") {
      extra.agent_namespace = block.host.agent_namespace;
    }
    // Where an agent file sits in the session's own folder, and the member of its frontmatter that holds the servers it connects, for a CLI that
    // reads its subagents from project agent files.
    if (typeof block.host.agent_folder === "string" && block.host.agent_folder !== "") {
      // This engine's own folder inside the facts' one, where the host gave one.
      extra.agent_folder = text(proc.agentFolder) !== "" ? proc.agentFolder : block.host.agent_folder;
    }
    if (typeof block.host.agent_servers_field === "string" && block.host.agent_servers_field !== "") {
      extra.agent_servers_field = block.host.agent_servers_field;
    }
  }
  return Object.assign({}, spec.request, extra);
}

/** Whether @p definition can run the call whose key is @p key: the same model, effort and address, the same lifetime when the call has one, and
 *  every tool the call needs. */
function fits(definition, key) {
  return definition.model === key.model && text(definition.effort) === text(key.effort) && text(definition.base_url) === text(key.base_url) &&
         text(definition.key_env) === text(key.key_env) && (key.cache_ttl === "" || text(definition.cache_ttl) === key.cache_ttl) &&
         key.tools.every(function (name) {
           return Array.isArray(definition.tools) && definition.tools.indexOf(name) >= 0;
         });
}

/** The name of the definition a request runs as: the one that fits its key, the one with its tools exactly first. Where none lists
 *  all of its tools, the one of its model that lists the most of them: a host that carries others is not renewed for a tool, and the
 *  call goes on without it. "" when the host defines none on its model. */
function agentFor(proc, request) {
  const vendorFacts = facts.readFacts();
  const block = facts.hostBlock(vendorFacts);
  if (block === null) {
    return "";
  }
  const key = wantedKey(vendorFacts, block, request, []);
  const defined = Array.isArray(proc.definitions) ? proc.definitions : [];
  const fitting = defined.filter(function (one) {
    return fits(one, key);
  });
  const exact = fitting.find(function (one) {
    return JSON.stringify(sortedNames(one.tools)) === JSON.stringify(key.tools);
  });
  let chosen = exact !== undefined ? exact : fitting[0];
  if (chosen === undefined) {
    const covers = function (one) {
      return key.tools.filter(function (name) {
        return Array.isArray(one.tools) && one.tools.indexOf(name) >= 0;
      }).length;
    };
    for (const one of defined.filter(function (each) { return fits(each, Object.assign({}, key, { tools: [] })); })) {
      if (chosen === undefined || covers(one) > covers(chosen)) {
        chosen = one;
      }
    }
  }
  return chosen === undefined ? "" : chosen.name;
}

/** Whether the host @p proc was started without a definition the call of @p spec runs as. */
export function lacksEntry(proc, spec) {
  const vendorFacts = facts.readFacts();
  const block = facts.hostBlock(vendorFacts);
  if (block === null || !facts.hostsSubagents(vendorFacts)) {
    return false;
  }
  const key = wantedKey(vendorFacts, block, spec.request, []);
  return !(Array.isArray(proc.definitions) ? proc.definitions : []).some(function (one) {
    return fits(one, key);
  });
}

/** Keeps the definition the call of @p spec runs as, so a host started later defines it too. */
export function noteEntry(spec) {
  const vendorFacts = facts.readFacts();
  const block = facts.hostBlock(vendorFacts);
  if (block === null) {
    return;
  }
  remember(met, wantedKey(vendorFacts, block, spec.request, []));
}

// ---- the host's book -------------------------------------------------------------------------------------------

function bookOf(proc) {
  if (proc.hostBook === undefined) {
    const block = facts.hostBlock(facts.readFacts());
    proc.hostBook = {
      // The call id of the host's session on a process that carries modes as sessions (the host session is one of them).
      call: "bvn-host",
      sessionHost: block !== null && Array.isArray(block.carries) && block.carries.indexOf(proc.mode) >= 0,
      opened: false,
      // The number of the newest order made, and each order by its number: {order, request, answered}.
      last: 0,
      orders: new Map(),
      // The numbers of the orders written whose line has had no result yet, oldest first, and the orders not written yet.
      written: [],
      waiting: [],
      requests: [],
      callers: new Map(),
      // The stopped subagents whose end is not read yet, by their conversation's key: {caller, useId, title, waiters}.
      ending: new Map(),
      // The process's spending: for each model what the agents' lines and calls have said beyond the results' totals
      // (`said`), who wrote what since a result was read (`ran`, by caller), and the tokens a written byte came to (`ratio`).
      said: new Map(),
      ran: new Map(),
      ratio: { tokens: 0, bytes: 0 },
      // What the host's own conversation spent since the last result, and whether the mod has stopped working.
      spent: 0,
      broken: false,
      // Whether the host's current turn has its own usage record filed: a usage that arrives for the same turn again is
      // figures of a call already counted.
      turnFiled: false,
      // The model the host session runs on: its own usage is filed under that model's route.
      model: text(proc.hostModel),
    };
  }
  return proc.hostBook;
}

export function leads(proc, caller) {
  const book = proc.hostBook;
  return caller !== "" && book !== undefined && book.requests.some(function (one) {
    return one.leads === true && one.caller === caller;
  });
}

export function started(proc, spec, request) {
  proc.hostRequest = request;
  proc.hostModel = text(spec.model);
}

export function admits(proc, call) {
  const book = proc.hostBook;
  const args = call !== null && typeof call === "object" && call.args !== null && typeof call.args === "object" ? call.args : {};
  const said = [args.prompt, args.message, call.spawn_prompt].find(function (one) {
    return typeof one === "string" && one !== "";
  });
  if (book === undefined || said === undefined) {
    return false;
  }
  for (const entry of book.orders.values()) {
    if (!entry.answered && entry.request.written && !entry.request.done && entry.order.text === said) {
      return true;
    }
  }
  return false;
}

/** The route key and register name the host's own model files its usage under. */
function hostRoute(book) {
  const all = routes.list();
  const found = all.find(function (one) {
    return one.model === book.model && one.effort === "";
  });
  const route = found !== undefined ? found : all.find(function (one) {
    return one.model === book.model;
  });
  return route === undefined ? { key: "", name: "" } : { key: route.key, name: route.name };
}

/** Records a usage event under @p routeKey. @p late is true when the event's call already has its own record filed. */
function recordUsage(routeKey, routeName, event, agent, late) {
  if (routeKey === "") {
    return;
  }
  const usage = { outcome: "ok" };
  if (routeName !== "") {
    usage.model = routeName;
  }
  // The agent that spent the tokens: its role and the job it ran under. The host's own usage names neither.
  if (agent !== undefined && text(agent.role) !== "") {
    usage.role = agent.role;
  }
  if (agent !== undefined && text(agent.job_id) !== "") {
    usage.job_id = agent.job_id;
  }
  // A carried subagent's figures are the share of a call the host already counted: the sink sums their tokens and cost and
  // does not count them as one more call of the route.
  if (agent !== undefined || late === true) {
    usage.counts_call = false;
  }
  if (typeof event.input === "number") {
    usage.tokens_in = event.input;
  }
  if (typeof event.cached === "number") {
    usage.tokens_cached = event.cached;
  }
  if (typeof event.cache_written === "number") {
    usage.tokens_cache_written = event.cache_written;
  }
  if (typeof event.output === "number") {
    usage.tokens_out = event.output;
  }
  // The thinking, which the output counts, and whether the figures are a share or an estimate.
  if (typeof event.thinking === "number") {
    usage.tokens_thinking = event.thinking;
  }
  if (typeof event.reckoned === "number") {
    usage.reckoned = event.reckoned;
  }
  // The cost the CLI reports for the turn (the vendor's own share of the process total), so what is filed adds up to what the
  // process spent.
  if (typeof event.cost_usd === "number") {
    usage.cost_usd = event.cost_usd;
  }
  try {
    reactor.op("usage.record", { route: routeKey, provider: facts.pluginId(), usage: usage });
  } catch (failure) {
    console.warn("cli_host: a usage was not recorded: " + describe(failure));
  }
}

/** Writes the lines of @p plan, then its rpc. A write that fails writes nothing. A plan whose rpc is refused after its
 *  lines were written leaves the host's reading of them unknown: the process is ended. */
function writeOut(proc, plan) {
  const lines = Array.isArray(plan.stdin_lines) ? plan.stdin_lines : [];
  table.writeLines(proc, lines);
  if (Array.isArray(plan.rpc) && plan.rpc.length > 0) {
    try {
      rpc.emit(proc, plan.rpc, "", table.writeLines);
    } catch (failure) {
      if (lines.length > 0) {
        table.endProc(proc);
        throw { error: "a line of the host was only partly written: " + describe(failure) };
      }
      throw failure;
    }
  }
}

/** Whether a process's orders broke and none has been carried since. */
let brokeSince = false;

/** A number of the facts' process.host, or @p otherwise. */
function hostNumber(name, otherwise) {
  const block = facts.hostBlock(facts.readFacts());
  const given = block === null ? undefined : block.host[name];
  return typeof given === "number" && given > 0 ? given : otherwise;
}

/** The bytes @p words take as UTF-8. */
function byteLength(words) {
  let bytes = 0;
  for (const one of words) {
    const point = one.codePointAt(0);
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function failRequest(request, why) {
  if (request.done) {
    return;
  }
  request.done = true;
  request.text = "";
  request.slot.failed = why;
  table.wake(request.slot);
}

/** The subagents at work: the requests whose order is out and that have not ended. */
function atWork(book) {
  return book.requests.filter(function (one) {
    return one.written && !one.done;
  }).length;
}

/** Writes one order to the host: the open of the host's session first, on a process that carries modes as sessions. */
function writeOrder(proc, book, entry) {
  const vendor = facts.vendor();
  if (book.sessionHost && !book.opened) {
    const open = vendor.cliOpen({ mode: proc.mode, state: proc.state, call: book.call,
                                  request: Object.assign({}, proc.hostRequest, { opening: "", transcript: "" }) });
    proc.state = open.state !== undefined ? open.state : proc.state;
    writeOut(proc, open);
    book.opened = true;
  }
  const asked = entry.request.vendorRequest;
  const plan = vendor.cliSend({ mode: proc.mode, state: proc.state, call: book.call, order: entry.order, request: asked,
                                attachments: asked.attachments });
  if (plan === null || typeof plan !== "object" || !Array.isArray(plan.stdin_lines) && !Array.isArray(plan.rpc)) {
    throw { error: "the vendor of " + facts.pluginId() + " wrote no line for an order" };
  }
  // The bound is on what the program's input queue holds: each line as it is written, the vendor's envelope and its escapes included.
  const limit = hostNumber("order_bytes", ORDER_BYTES);
  const size = (Array.isArray(plan.stdin_lines) ? plan.stdin_lines : []).reduce(function (longest, line) {
    return Math.max(longest, byteLength(line));
  }, 0);
  if (size > limit) {
    console.warn("cli_host: the line of an order for " + entry.request.label + " is " + size + " bytes, more than " + limit +
                 "; it is not written");
    throw { error: facts.words("cli_host.order_too_long", { size: size, limit: limit }), refused: true };
  }
  proc.state = plan.state !== undefined ? plan.state : proc.state;
  writeOut(proc, plan);
}

/** Marks @p entry as written in the current run of the library: lines written before the VM next waits for the host are one
 *  batch, and a line the host's stdin refuses takes with it the lines queued in its batch. */
function stampBatch(book, entry) {
  if (book.batch === undefined) {
    book.batch = 0;
  }
  entry.batch = book.batch;
  if (book.batchOpen !== true) {
    book.batchOpen = true;
    Promise.resolve().then(function () {
      book.batch += 1;
      book.batchOpen = false;
    });
  }
}

/** Whether an order of this process is out with no outcome yet. */
function orderOut(book) {
  return book.written.some(function (n) {
    const entry = book.orders.get(n);
    return entry !== undefined && !entry.answered;
  });
}

/** Writes the waiting orders, oldest first, while there is room for them. One order is out at a time: the next is written when the
 *  outcome of the last is read, since a busy program joins the lines that wait into one prompt. */
function pump(proc, book) {
  while (book.waiting.length > 0 && !proc.dead && !book.broken && !orderOut(book) && atWork(book) < hostNumber("at_once", AT_ONCE)) {
    const entry = book.waiting[0];
    try {
      writeOrder(proc, book, entry);
    } catch (failure) {
      // With no line waiting for its result and no subagent at work nothing would make room: the order then fails.
      if (failure !== null && typeof failure === "object" && failure.error === "queue_full" &&
          (book.written.length > 0 || atWork(book) > 0)) {
        // The program's queue has no room yet: the order waits for the next outcome or end.
        console.debug("cli_host: order " + entry.order.n + " waits: the program's input queue is full");
        return;
      }
      book.waiting.shift();
      if (refusedNotLive(failure)) {
        // The host refused the line as not live: no host heard it, and the call is carried on another one.
        loseTurn(entry.request.slot);
        table.wake(entry.request.slot);
      } else {
        if (failure !== null && typeof failure === "object" && failure.refused === true) {
          entry.request.slot.refused = true;
        }
        failRequest(entry.request, describe(failure));
      }
      continue;
    }
    book.waiting.shift();
    book.written.push(entry.order.n);
    entry.request.written = true;
    stampBatch(book, entry);
    console.debug("cli_host: order " + entry.order.n + " (" + entry.order.do + ") is written for " + entry.request.label);
  }
}

/** Makes the order of @p request and writes it, or lets it wait. */
function submit(proc, book, request, words) {
  book.last += 1;
  const n = book.last;
  const order = request.resume !== ""
    ? { v: 1, n: n, do: "continue", id: request.resume, text: words }
    : { v: 1, n: n, do: "start", agent: request.agent, title: request.label + " " + n, text: words };
  const entry = { order: order, request: request, answered: false };
  book.orders.set(n, entry);
  book.waiting.push(entry);
  pump(proc, book);
}

/** Ends the one subagent `caller` of the host; the others go on. */
function endSubagent(proc, book, caller) {
  try {
    const plan = facts.vendor().cliStop({ mode: proc.mode, state: proc.state, call: book.call, task: caller });
    if (plan !== null && typeof plan === "object") {
      proc.state = plan.state !== undefined ? plan.state : proc.state;
      writeOut(proc, plan);
    }
  } catch (failure) {
    console.warn("cli_host: the end of a stopped subagent was not written: " + describe(failure));
  }
}

/** The stopped subagents `matches` answers for are over: whoever waits for their conversation goes on. */
function ended(book, matches) {
  for (const [conversation, one] of Array.from(book.ending.entries())) {
    if (matches(one)) {
      book.ending.delete(conversation);
      for (const slot of one.waiters) {
        table.wake(slot);
      }
    }
  }
}

// ---- the host's lines ------------------------------------------------------------------------------------------

function finishRequest(request) {
  if (request.done) {
    return;
  }
  request.done = true;
  if (request.figures !== undefined) {
    table.placeEvent(request.slot, Object.assign({ name: "figures" }, request.figures));
  }
  // What the subagent spent on this call rides the call's answer: the host files the call's usage from it, once.
  if (request.usage !== undefined) {
    table.placeEvent(request.slot, Object.assign({ name: "usage" }, request.usage));
  }
  table.placeEvent(request.slot, { name: "reply", text: request.text });
  table.placeEvent(request.slot, { name: "turn_end" });
}

/** The subagent `caller` is the request's: its hooks are the request's agent's and its lines the request's reply. */
function bindSubagent(book, request, caller) {
  if (request.caller === caller) {
    return;
  }
  request.caller = caller;
  request.started = true;
  book.callers.set(caller, { route_key: request.route_key, route: request.route, role: request.role, job_id: request.job_id });
  if (request.serveAgent !== "") {
    router.bind(caller, request.serveAgent);
  }
}

/** A `spawned` event: a subagent's start, or the start a continue repeats under its known id. */
function foldSpawned(proc, book, event) {
  const caller = text(event.caller);
  const useId = text(event.call_id);
  const known = book.requests.find(function (one) {
    return one.caller === caller && !one.done;
  });
  if (known !== undefined) {
    if (known.useId === "") {
      known.useId = useId;
      known.started = true;
    }
    return;
  }
  const title = text(event.title);
  const fresh = Array.from(book.orders.values()).find(function (one) {
    return one.order.do === "start" && one.order.title === title && one.request.written && one.request.caller === "";
  });
  if (fresh !== undefined && !fresh.request.done) {
    fresh.request.useId = useId;
    bindSubagent(book, fresh.request, caller);
    return;
  }
  // A start that was stopped before it was heard of: it is ended now that it has a name.
  for (const one of book.ending.values()) {
    if (one.caller === "" && one.title === title) {
      one.caller = caller;
      one.useId = useId;
      router.stopCaller(caller);
      endSubagent(proc, book, caller);
    }
  }
}

/** A reply_delta: the words so far go to the request whose caller spoke. */
function foldReplyDelta(proc, book, event) {
  const request = book.requests.find(function (one) {
    return one.caller !== "" && one.caller === text(event.caller);
  });
  if (request === undefined) {
    return;
  }
  // Words said on the two sides of a tool call are two paragraphs; the pieces of one block join as they came.
  const more = text(event.text);
  if (request.parted && more !== "") {
    if (request.text !== "" && !request.text.endsWith("\n")) {
      request.text += "\n\n";
    }
    request.parted = false;
  }
  request.text += more;
}

/** A tool_seen: the request whose subagent called has its next words start a paragraph of their own. */
function foldToolSeen(proc, book, event) {
  void proc;
  const request = book.requests.find(function (one) {
    return one.caller !== "" && one.caller === text(event.caller);
  });
  if (request !== undefined) {
    request.parted = true;
  }
}

/** A turn's figures: kept on the request whose caller they are, before the call that started it is told done. */
function foldFigures(proc, book, event) {
  void proc;
  const request = book.requests.find(function (one) {
    return one.caller !== "" && one.caller === text(event.caller);
  });
  if (request !== undefined) {
    request.figures = { kept_input_tokens: event.kept_input_tokens, cache_lifetime_s: event.cache_lifetime_s };
  }
}

/** A subagent the CLI reports as failed: the call it was carried for fails with the CLI's words as its error, and no reply is made of them. */
function foldSubagentFailed(proc, book, event) {
  ranBy(book, text(event.caller), "").cut = true;
  ended(book, function (one) {
    return one.caller === text(event.caller);
  });
  const request = book.requests.find(function (one) {
    return one.caller !== "" && one.caller === text(event.caller);
  });
  if (request !== undefined && !request.done) {
    failRequest(request, "cli plugin " + facts.pluginId() + ": the subagent failed: " + text(event.text));
    pump(proc, book);
  }
}

/** A tool_done: the request whose subagent's call ended is finished. */
function foldToolDone(proc, book, event) {
  const useId = text(event.call_id);
  ended(book, function (one) {
    return one.useId !== "" && one.useId === useId;
  });
  const request = book.requests.find(function (one) {
    return one.useId !== "" && one.useId === useId;
  });
  if (request !== undefined) {
    finishRequest(request);
  }
  pump(proc, book);
}

/** An order's outcome. */
function foldOutcome(proc, book, event) {
  const entry = book.orders.get(event.n);
  if (entry === undefined) {
    console.error("cli_host: " + facts.pluginId() + ": the program read a line that is no order of this process: " +
                  text(event.refused));
    return;
  }
  entry.answered = true;
  brokeSince = false;
  const request = entry.request;
  const refused = text(event.refused);
  console.debug("cli_host: order " + entry.order.n + " (" + entry.order.do + ") came out " +
                (refused === "" ? "as subagent " + (text(event.id) || request.caller) : "refused: " + refused));
  if (refused !== "") {
    if (request.resume !== "") {
      // The subagent is gone: its conversation opens afresh with its whole record.
      console.log("cli_host: a subagent of " + facts.pluginId() + " could not be continued (" + refused + ")");
      request.slot.reopen = true;
    } else {
      console.warn("cli_host: the start of a subagent of " + facts.pluginId() + " was refused: " + refused);
    }
    failRequest(request, facts.words("cli_host.order_refused", { plugin: facts.pluginId(), why: refused }));
  } else if (request.resume === "") {
    const id = text(event.id);
    if (id !== "" && request.caller !== "" && request.caller !== id) {
      // The start's line named another subagent: nobody can say which is this request's, and its calls are refused.
      request.banned = request.caller;
      console.warn("cli_host: order " + entry.order.n + " of " + facts.pluginId() + " answered with subagent " + id +
                   " where its start named " + request.caller);
      failRequest(request, facts.words("cli_host.order_lost", { plugin: facts.pluginId() }));
    } else if (id !== "") {
      bindSubagent(book, request, id);
    }
  }
  pump(proc, book);
}

/** The figures a subagent's lines and calls say and a result's total holds. */
const FIGURES = ["input", "cached", "cache_written", "output"];

/** What `caller` wrote since a result was read. */
function ranBy(book, caller, model) {
  let one = book.ran.get(caller);
  if (one === undefined) {
    one = { model: "", bytes: 0, thinking: 0, lines: new Map() };
    book.ran.set(caller, one);
  }
  if (model !== "") {
    one.model = model;
  }
  return one;
}

/** Adds `figures` to what has been said for `model`. */
function say(book, model, figures) {
  const held = book.said.get(model) || { input: 0, cached: 0, cache_written: 0, output: 0 };
  for (const name of FIGURES) {
    held[name] += typeof figures[name] === "number" ? figures[name] : 0;
  }
  book.said.set(model, held);
}

/** A subagent's line: what it wrote, and the figures of the message it belongs to, said once for the message. */
function foldWrote(proc, book, event) {
  void proc;
  const one = ranBy(book, text(event.caller), text(event.model));
  one.bytes += typeof event.bytes === "number" ? event.bytes : 0;
  one.thinking += typeof event.thinking === "number" ? event.thinking : 0;
  const id = text(event.id);
  if (id !== "" && !one.lines.has(id)) {
    one.lines.set(id, event.output);
    one.told = undefined;
    say(book, one.model, event);
  }
}

/** A subagent's own usage says what its lines said and, at its end, what they could not: the rest is said now. */
function sayUsage(book, event) {
  const one = book.ran.get(text(event.caller));
  if (one === undefined || one.lines.size === 0) {
    say(book, text(event.model), event);
    return;
  }
  let output = 0;
  for (const said of one.lines.values()) {
    output += typeof said === "number" ? said : 0;
  }
  say(book, one.model, { output: Math.max(0, (typeof event.output === "number" ? event.output : 0) - output) });
  // What its own end booked: only its last call is whole there, the earlier ones as their messages began.
  one.told = typeof event.output === "number" ? event.output : 0;
}

/** `total` split by `weights`, the shares adding up to it. */
function split(total, weights) {
  const all = weights.reduce(function (sum, one) {
    return sum + one;
  }, 0);
  let left = total;
  let rest = all;
  return weights.map(function (weight) {
    const share = rest > 0 ? Math.round(left * weight / rest) : 0;
    left -= share;
    rest -= weight;
    return share;
  });
}

/** Files what `caller` spent beyond what was said of it: no call of its own, its thinking told apart, `reckoned` when the
 *  figure is a share or an estimate. */
function fileShare(book, caller, figures, reckoned) {
  // An agent named is filed even with nothing left over: the record says its total has come, which a report read
  // before the process ends looks for.
  if (caller === "" && FIGURES.concat("thinking").every(function (name) {
    return !(figures[name] > 0);
  })) {
    return;
  }
  const info = book.callers.get(caller);
  const own = info === undefined ? hostRoute(book) : { key: info.route_key, name: info.route };
  recordUsage(own.key, own.name, Object.assign({ reckoned: reckoned ? 1 : 0 }, figures), info, true);
}

/** A result's total moved: what it holds beyond what was said since the last is split over the subagents of that model that
 *  wrote in between, by what each wrote; the thinking by what each thought. One subagent alone is given all of it, exactly. */
function foldSpend(proc, book, event) {
  void proc;
  const model = text(event.model);
  const said = book.said.get(model) || { input: 0, cached: 0, cache_written: 0, output: 0 };
  const rest = { thinking: typeof event.thinking === "number" ? event.thinking : 0 };
  for (const name of FIGURES) {
    const total = typeof event[name] === "number" ? event[name] : 0;
    rest[name] = Math.max(0, total - said[name]);
    // What is said and not yet in a total (a message still being written) comes off a later one.
    said[name] = Math.max(0, said[name] - total);
  }
  book.said.set(model, said);
  let agents = Array.from(book.ran.entries()).filter(function (pair) {
    return (pair[1].bytes > 0 || pair[1].cut === true) && (pair[1].model === model || pair[1].model === "");
  });
  if (agents.length === 0) {
    agents = [["", { bytes: 1, thinking: 1 }]];
  }
  /* An agent stopped or failed in this time was still writing, and no line or end said what: the rest of the output is its,
   * since the others' ends said theirs. */
  const cut = agents.some(function (pair) {
    return pair[1].cut === true;
  });
  const bytes = agents.map(function (pair) {
    return cut ? (pair[1].cut === true ? pair[1].bytes + 1 : 0) : pair[1].bytes;
  });
  const thought = agents.map(function (pair) {
    return pair[1].thinking;
  });
  const shares = {};
  for (const name of FIGURES) {
    shares[name] = split(rest[name], bytes);
  }
  shares.thinking = split(rest.thinking, thought.some(Boolean) ? thought : bytes);
  // A stopped agent's stretch holds output no line showed: it says nothing of what a written byte comes to.
  if (!cut) {
    book.ratio.tokens += typeof event.output === "number" ? event.output : 0;
  }
  agents.forEach(function (pair, at) {
    const figures = {};
    for (const name of FIGURES.concat("thinking")) {
      figures[name] = shares[name][at];
    }
    fileShare(book, pair[0], figures, agents.length > 1);
    if (pair[0] !== "") {
      book.ratio.bytes += cut ? 0 : pair[1].bytes;
      // Its bytes are settled; the messages it has said stay said until its own usage is read.
      pair[1].bytes = 0;
      pair[1].told = undefined;
      pair[1].thinking = 0;
      pair[1].cut = false;
    }
  });
}

/** The process ended: an agent that wrote since the last total has no result after it, so its output is reckoned from what
 *  it wrote by the ratio seen so far. */
export function processEnded(proc) {
  const book = proc.hostBook;
  if (book === undefined) {
    return;
  }
  const ratio = book.ratio.bytes > 0 ? book.ratio.tokens / book.ratio.bytes : 0.25;
  for (const [caller, one] of book.ran) {
    let told = one.told;
    if (told === undefined) {
      told = 0;
      for (const output of one.lines.values()) {
        told += typeof output === "number" ? output : 0;
      }
    }
    if (one.bytes > 0) {
      fileShare(book, caller, { output: Math.max(0, Math.round(one.bytes * ratio) - told) }, true);
    }
  }
  book.ran.clear();
}

/** A usage figure: a subagent's is filed under its route, whenever it arrives; any other is the host's own conversation's,
 *  which is asked nothing: what it spent is counted for the line's result. */
function foldUsageEvent(proc, book, event) {
  if (text(event.caller) !== "") {
    sayUsage(book, event);
    const one = book.ran.get(text(event.caller));
    if (one !== undefined) {
      one.lines.clear();
    }
    // A subagent's spend belongs to the call that started it: it rides that call's answer and is not filed here, so the host's record of the
    // call counts it once. A subagent with no open call of its own is filed under its route.
    const request = book.requests.find(function (one) {
      return one.caller === event.caller && one.done !== true && one.cancelled !== true && one.slot.stopped !== true;
    });
    if (request !== undefined) {
      request.usage = { input: event.input, cached: event.cached, cache_written: event.cache_written, output: event.output };
      return;
    }
    const info = book.callers.get(event.caller);
    if (info !== undefined) {
      recordUsage(info.route_key, info.route, event, info);
    }
    return;
  }
  const spent = [event.input, event.cache_written, event.cached, event.output].reduce(function (sum, one) {
    return sum + (typeof one === "number" ? one : 0);
  }, 0);
  if (spent === 0) {
    // A cost with no tokens of its own: the CLI's cost is the process's total, its subagents' spend included, so it is filed here
    // as figures and counts no call.
    if (typeof event.cost_usd === "number" && event.cost_usd > 0) {
      const own = hostRoute(book);
      recordUsage(own.key, own.name, event, undefined, true);
    }
    return;
  }
  book.spent += spent;
  const own = hostRoute(book);
  // The first usage of a turn files its record and counts as a call; any later one before the turn ends is figures only.
  const late = book.turnFiled;
  book.turnFiled = true;
  recordUsage(own.key, own.name, event, undefined, late);
}

/** The mod no longer works on `proc`: no further order is taken and the process ends once nothing runs in it. Every order with no
 *  outcome, written or waiting, is carried again on another process; its caller sees no failure, since no model was at fault. When
 *  the process after a broken one breaks too, with no order carried in between, the version is judged as one that did not load the
 *  mod: the last good one takes its place, else the plugin is refused. Subagents already started here finish here. */
function broke(proc, book, entry, spent) {
  if (book.broken) {
    return;
  }
  book.broken = true;
  proc.broken = true;
  console.warn("cli_host: the part of " + facts.pluginId() + " that takes Beethoven's orders no longer works (" +
               (spent > 0 ? "its own conversation spent " + spent + " tokens" : "an order had no outcome") +
               "); its process takes no further order");
  const lost = Array.from(book.orders.values()).filter(function (one) {
    return one.request.written && !one.request.done && (!one.answered || one === entry);
  }).concat(book.waiting.splice(0));
  book.written.length = 0;
  if (brokeSince) {
    table.ordersBroken(proc);
  }
  brokeSince = true;
  for (const one of lost) {
    one.request.slot.again = true;
    loseTurn(one.request.slot);
    table.wake(one.request.slot);
  }
  endIfIdle(proc, book);
}

/** Ends a process whose mod no longer works, once no request of it is running. */
function endIfIdle(proc, book) {
  if (book.broken && book.requests.every(function (one) {
    return one.done;
  })) {
    table.endProc(proc);
  }
}

/** A turn_end of the host's own conversation is the result of a line: of the oldest order written, unless it is a finish
 *  notice's. */
function foldTurnEnd(proc, book, event) {
  book.turnFiled = false;
  if (event.host_own !== true) {
    return;
  }
  const spent = book.spent;
  book.spent = 0;
  const entry = event.notice === true ? undefined : book.orders.get(book.written.shift());
  if (entry !== undefined && !entry.answered || spent > 0) {
    broke(proc, book, entry, spent);
    return;
  }
  // The program has read the line: an order its queue had no room for is tried again.
  pump(proc, book);
}

/** How the events of the host's process fold into the book, by event name. An event with no entry here (the host's own
 *  words, and the rest of what it prints) is nobody's. */
const BOOK_EVENTS = {
  init: function (proc, book, event) {
    table.programSays(proc, event.version);
  },
  outcome: foldOutcome,
  spawned: foldSpawned,
  reply_delta: foldReplyDelta,
  tool_seen: foldToolSeen,
  subagent_failed: foldSubagentFailed,
  tool_done: foldToolDone,
  usage: foldUsageEvent,
  wrote: foldWrote,
  spend: foldSpend,
  model_limits: function (proc, book, event) {
    routes.noteLimits(event.model, event.context_window, event.max_output);
  },
  turn_figures: foldFigures,
  turn_end: foldTurnEnd,
};

function handleEvent(proc, book, event, file) {
  if (event === null || typeof event !== "object" || typeof event.name !== "string") {
    return;
  }
  const named = text(event.call);
  if (named !== "" && named !== book.call) {
    file(event);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(BOOK_EVENTS, event.name)) {
    BOOK_EVENTS[event.name](proc, book, event);
  }
}

export function fileLine(proc, line, file) {
  const book = bookOf(proc);
  let read = null;
  try {
    read = facts.vendor().cliLine({ mode: proc.mode, state: proc.state, line: line });
  } catch (failure) {
    console.warn("cli_host: the vendor could not read a line: " + describe(failure));
    return true;
  }
  if (read === null || typeof read !== "object") {
    return true;
  }
  if (read.state !== undefined) {
    proc.state = read.state;
  }
  for (const one of Array.isArray(read.events) ? read.events : []) {
    handleEvent(proc, book, one, file);
  }
  try {
    table.writeLines(proc, read.stdin_lines);
  } catch (failure) {
    console.warn("cli_host: lines for a process were not written: " + describe(failure));
  }
  return true;
}

/** Hands one event of a JSON-RPC process to the host's book when it is the host session's: an event that names the host's
 *  call, or names none once the host session is open. Answers true when it was taken; false for an event of any other call
 *  (the caller files it) or a process whose host session is not open. A JSON-RPC process's lines are read by the session
 *  module, not line by line, so the host's events reach the book through here. */
export function hostEvent(proc, event, file) {
  const book = proc.hostBook;
  if (book === undefined || event === null || typeof event !== "object") {
    return false;
  }
  const named = text(event.call);
  if (named !== book.call && !(named === "" && book.opened)) {
    return false;
  }
  handleEvent(proc, book, event, file);
  return true;
}

// ---- a carried call --------------------------------------------------------------------------------------------

/** The outcome of a turn that ran on @p slot. */
function outcomeOf(proc, slot) {
  return ladder.ofTurn(proc, slot);
}

/** Whether @p failure is the host's not_live answer to a write: the host process has ended, and the table has lost it. */
function refusedNotLive(failure) {
  return failure !== null && typeof failure === "object" && failure.error === "not_live";
}

/** The turn on @p slot found its host process ended before anything of it reached the host: it ends as server gone, marked
 *  not_live, so its caller seats it again on another process when the host was live once (session.turn's outcome says the
 *  same; table.seatsAgain). */
function loseTurn(slot) {
  slot.gone = true;
  slot.notLive = true;
}

function over(slot) {
  return slot.ended || slot.failed !== "" || slot.stopped || slot.gone || slot.timedOut;
}

/** The words of a carried call with its context segments in place: those placed before them ahead, those placed after
 *  behind, joined by a blank line. A mode that names no context channel was given the segments already flattened into the
 *  words, and its words stand as they are. */
function withSegments(words, spec, input) {
  if (facts.contextChannel(text(spec.mode)) === "" || !Array.isArray(input.segments)) {
    return words;
  }
  const before = [];
  const after = [];
  for (const segment of input.segments) {
    if (segment === null || typeof segment !== "object" || text(segment.text) === "") {
      continue;
    }
    (segment.place === "after" ? after : before).push(transcript.segmentSaid(segment));
  }
  return before.concat([words], after).filter(function (piece) {
    return piece !== "";
  }).join("\n\n");
}

/** The words of a carried call's prompt: the user's answers that come before it, then the transcript (the call's own, which holds
 *  no context of a mode with a channel) with each context segment once, in place. A request that names no transcript is
 *  taken at its opening. */
function promptWords(given, spec, input) {
  const words = text(given.transcript) !== "" ? text(given.transcript) : text(given.opening);
  return [text(given.answers), withSegments(words, spec, input)].filter(function (piece) {
    return piece !== "";
  }).join("\n\n");
}

export async function carriedTurn(held, spec, input) {
  const proc = held.proc;
  const book = bookOf(proc);
  const slot = table.openCall(proc, input.call);
  slot.askId = typeof spec.turn === "string" ? spec.turn : "";
  slot.heartbeatNoteMs = spec.heartbeatNoteMs;
  slot.hosted = true;
  // Whether the call leads other agents is the caller's record (router.recordOf), known once the call is bound below; until
  // then it leads none.
  slot.leads = false;
  slot.onEvent = null;
  const given = input.request !== null && typeof input.request === "object" ? input.request : {};
  const agent = typeof input.agent === "string" ? input.agent : "";
  const conversation = text(input.conversation);
  // The subagent this request continues ("" for a request that starts a new one).
  const resume = text(input.resume);
  const request = {
    slot: slot,
    leads: false,
    agent: "",
    serveAgent: agent,
    written: false,
    started: false,
    done: false,
    cancelled: false,
    // Who the request is for, in a log line and in its start's title: its role, else its route.
    label: text(spec.role) !== "" ? text(spec.role) : text(spec.route) !== "" ? text(spec.route) : "subagent",
    useId: "",
    caller: resume,
    banned: "",
    text: "",
    route_key: text(input.route_key),
    route: text(spec.route),
    // The agent the request is made for, so the usage its subagent spends is filed under its role and job.
    role: text(spec.role),
    job_id: text(input.job_id),
    vendorRequest: given,
    conversation: conversation,
    resume: resume,
  };
  slot.entry = request;
  let clock = null;
  let bound = false;
  // Whether nothing of the request's subagent had been heard when its turn ended.
  let unstarted = false;
  try {
    if (!input.watched && typeof input.timeout_ms === "number" && input.timeout_ms > 0) {
      clock = reactor.timer(input.timeout_ms);
      clock.done.then(function (event) {
        if (event !== null) {
          slot.timedOut = true;
          table.wake(slot);
        }
      });
    }
    // A subagent of this conversation that was stopped is waited out: its end is read before another is started.
    const stopping = conversation === "" ? undefined : book.ending.get(conversation);
    if (stopping !== undefined) {
      stopping.waiters.push(slot);
      while (!over(slot) && !proc.dead && book.ending.get(conversation) === stopping) {
        await slot.signal.promise;
      }
    }
    if (proc.dead) {
      slot.gone = true;
    } else if (proc.lost || book.broken) {
      loseTurn(slot);
    } else if (!over(slot)) {
      relay.bindCaller(proc, input.call, agent, text(spec.role));
      bound = true;
      // A coordinator agent carried as a subagent: the host conversation's own hooks are never this call's (relay.js), and its
      // subagent's calls are the coordinator agent's own. Its caller is handed the turn's events as they are read (its
      // answer and its end).
      const record = router.recordOf(input.call);
      slot.leads = record !== null && record.leads === true;
      request.leads = slot.leads;
      slot.onEvent = slot.leads && typeof input.onEvent === "function" ? input.onEvent : null;
      if (resume === "") {
        // The agent is named as the CLI names it: `<namespace>:<definition>` where the host's facts name a namespace (the plugin folder's
        // name). That form is only where the CLI itself uses the definition's name; a continue goes by the CLI's task id.
        const named = agentFor(proc, given);
        const block = facts.hostBlock(facts.readFacts());
        const space = block !== null && typeof block.host.agent_namespace === "string" ? block.host.agent_namespace : "";
        request.agent = named !== "" && space !== "" ? space + ":" + named : named;
      } else if (request.serveAgent !== "") {
        book.callers.set(resume, { route_key: request.route_key, route: request.route, role: request.role, job_id: request.job_id });
        router.bind(resume, request.serveAgent);
      }
      if (resume === "" && request.agent === "") {
        slot.failed = facts.words("cli_host.no_subagent_model", { model: text(given.model) });
        slot.refused = true;
      } else {
        const system = text(given.system_prompt);
        // A continue of the subagent an earlier turn started holds its system prompt and the turns before: it is sent only
        // the words of this turn.
        const words = resume !== ""
          ? promptWords(given, spec, input)
          : [system === "" ? "" : facts.words("cli_host.carried_system", { system: system }), promptWords(given, spec, input)]
            .filter(function (piece) {
              return piece !== "";
            }).join("\n\n");
        book.requests.push(request);
        submit(proc, book, request, words);
      }
    }
    while (!over(slot)) {
      await slot.signal.promise;
    }
  } catch (failure) {
    slot.failed = describe(failure);
  } finally {
    unstarted = !request.done && !request.started && !request.cancelled;
    request.cancelled = true;
    const at = book.requests.indexOf(request);
    if (at >= 0) {
      book.requests.splice(at, 1);
    }
    // An order of the request still waiting is never written.
    book.waiting = book.waiting.filter(function (one) {
      return one.request !== request;
    });
    if (request.caller !== "") {
      router.unbind(request.caller);
      router.finish(request.caller);
      // A stopped or unnamed subagent's later calls stay refused.
      if (slot.stopped) {
        router.stopCaller(request.caller);
      }
    }
    if (request.banned !== "") {
      router.stopCaller(request.banned);
    }
    if (clock !== null) {
      clock.cancel();
    }
    if (bound) {
      relay.endCaller(proc, input.call);
    }
    table.closeCall(proc, input.call);
    pump(proc, book);
    endIfIdle(proc, book);
  }
  const outcome = outcomeOf(proc, slot);
  // A host that ended before the request's subagent started tells nothing against the request: nothing ran, so the caller seats it again on another
  // host, as it does for a write the host refused as not live. Only a host that had printed a line before is seated again (a process that never
  // printed may be a start that failed, which seating again would only repeat); a request whose subagent had started ends with the host's end.
  if (outcome.end === "server_gone" && unstarted && proc.heard === true) {
    outcome.not_live = true;
  }
  // An order this process did not take is carried again on another, as often as the orders' own judging allows.
  if (slot.again === true && unstarted) {
    outcome.not_live = true;
    outcome.again = true;
  }
  if (slot.reopen === true) {
    outcome.reopen = true;
  }
  // The call was refused for how it was put together: no model saw it, which the answer says.
  if (slot.refused === true) {
    outcome.refused = true;
  }
  // The subagent the turn ran as, so a conversation that keeps it can continue it at its next turn.
  outcome.subagent = request.caller;
  return outcome;
}

// ---- a stop ----------------------------------------------------------------------------------------------------

export function stopHosted(proc, slot, call) {
  slot.stopped = true;
  const request = slot.entry;
  const book = proc.hostBook;
  if (request !== undefined && book !== undefined && request.written && !request.done) {
    const order = Array.from(book.orders.values()).find(function (one) {
      return one.request === request;
    });
    book.ending.set(request.conversation !== "" ? request.conversation : call, {
      caller: request.caller, useId: request.useId, title: order === undefined ? "" : order.order.title, waiters: [],
    });
    if (request.caller !== "") {
      // Its later calls are refused with the stop tell, and it alone is ended.
      router.stopCaller(request.caller);
      endSubagent(proc, book, request.caller);
    }
  }
  relay.stopCall(call);
  table.wake(slot);
}

// ---- a line the host's stdin refused ---------------------------------------------------------------------------

/** The process reported that the newest line written to it never reached its stdin: that order, and those of its batch,
 *  keep no place among the orders waiting for a result, and their calls fail. */
reactor.on("process.write_failed", function (event) {
  const proc = table.procOfHandle(event.process);
  if (proc === null || proc.hostBook === undefined || proc.hostBook.written.length === 0) {
    return;
  }
  const book = proc.hostBook;
  const last = book.orders.get(book.written[book.written.length - 1]);
  const batch = last === undefined ? undefined : last.batch;
  while (book.written.length > 0) {
    const entry = book.orders.get(book.written[book.written.length - 1]);
    if (entry === undefined || entry.batch !== batch || entry.answered) {
      return;
    }
    book.written.pop();
    failRequest(entry.request, "the line to the host session could not be written");
  }
});
