// carry.js: what a host process carries. A plugin whose one process hosts sessions is started with the definitions of the
// subagents it may be asked to run, carries a call whose fixed fields differ as a subagent of its host session, carries
// every coordinator agent the same way, and hears about all of them from the lines the host prints.
//
// Contract (frozen):
//
//   startRequest(proc, spec, gained, callSpec)
//                                called by the table before the vendor's cliStart, with `proc` a draft {mode, key, label}
//                                and `spec` the session's fields (`callSpec` the call that makes the start, when the host runs on the
//                                relay's own model). Answers the request the vendor's cliStart is given: the call's request, with
//                                `route_models` (each model of the plugin's routes once) and, when the process hosts sessions that run
//                                subagents (its facts' process block has a host and carries subagents), `subagents`: one definition
//                                for each distinct (model, effort, tools, cache lifetime) the engine says the roles use on this plugin's
//                                routes (roles.js), each key a carried call brought since the plugin loaded, and the call's own:
//                                {name: "bvn_<n>" (sorted by key, so the same roles give the same names), model, effort?, base_url?,
//                                key_env?, key_id?, tools (that role's, sorted), cache_ttl (the facts' word for the lifetime), description,
//                                prompt}, the prompt being the section cli_host.subagent; `subagent_served` (the sorted union of every
//                                definition's tools and the coordinator agents'); and `agent_namespace` (the facts' word for the folder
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
//                                is what session.turn takes. Answers what session.turn answers, with `subagent`: the
//                                caller id of the subagent the turn ran as ("" when none started). With `input.resume`
//                                (a caller id) the turn continues that subagent instead of starting one: the host is
//                                asked (cli_host.continue) to send it a ticket through its continue tool
//                                (process.host.continue_tool), and the start is rewritten to {resume, prompt,
//                                description, background}, the prompt being the turn's words alone.
//   stopHosted(proc, slot, call) the carried call `call` was stopped: nothing interrupts the host, whose interrupt would
//                                end every subagent in it.
//   startHeard(proc, call, allowed, reason)
//                                the hook decided a start of a subagent on `proc` (`call` as the vendor read it): a carried
//                                request the host never starts is failed with what was heard, allowed or refused and why.
//   noteTools(spec), lacksTools(proc, spec), missingTools(proc, spec)
//                                a coordinator agent carried as a subagent (a role that leads, router.leadsRole) calls the tools its open named
//                                (spec.request.served): the next start of the plugin's process is told their names as
//                                `subagent_served`, for the vendor to list in its subagent definitions beside the start's
//                                own, and a running process started without some of them lacks them.
//   leads(proc, caller)          whether the subagent `caller` on `proc` is the conversation of a coordinator agent carried there: its
//                                own calls are that coordinator agent's own.
//
// Coordinator agents. The host's own conversation is the host's: it runs on the host's own model and prompt and is written only the
// lines that ask for a subagent by ticket. No coordinator agent sits in it. Every coordinator agent is carried (carriedTurn), as every other
// agent of the plugin is: a subagent with a conversation, a system prompt and a history of its own, continued on its later
// turns where the host names a continue tool and started anew with the coordinator agent's whole history where it names none. So a
// coordinator agent's turn never holds the host's turn: the host's turn for a ticket ends as soon as the subagent is started, and the
// next agent's line is written then, whoever else is still working.
//
// The host's book. A host process takes lines one at a time and ends a turn for each: the book keeps the queue of the lines
// that began a turn, in order. A turn end of the host belongs to the oldest of them; a turn end marked host_own, and the
// host's own usage, belong to none. A line the plugin says begins no turn is held until a turn end arrives. The plugin is
// then asked for the line again, since only it knows whether the host is free by now: a line it still says begins no turn
// while another turn runs stays held, and any other is written as a turn of its own. A held line is never written from the
// plan it was first given, which the plugin made for a host that was busy. A turn the host begins itself (its init arrives
// while no line of the library's has a turn) has no place in the queue; the book marks it, and a line asked for while it
// runs is held like any other. The words the host prints in a carried request's turn are nobody's reply.
//
// Calls the library makes into the carrying module go through these exports only.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as routes from "./routes.js";
import * as roles from "./roles.js";
import * as router from "./router.js";
import * as relay from "./relay.js";
import * as rpc from "./rpc.js";
import * as table from "./table.js";
import * as ladder from "./outcome.js";

/** What the log says of a carried request that no start of it came in any of the turns its line began. What is known is
 *  only that: the host read the line and started nothing, or the line never reached it. (What the request is failed
 *  with is the cli_host.start_missed_* sections.) */
const MISSED_WORDS = "either the host session did not start the subagent or it never read the line";

/** The `start_asks` setting: how many times one request's line is written to one host. Each turn of the host that a
 *  line of the request began and that ended with no start of it is one miss; the request is asked again at that turn's
 *  end until it has been asked this many times, and then its call fails as any failed call of the route does. */
function startAsks() {
  const asked = Math.floor(facts.setting("start_asks"));
  return asked >= 1 ? asked : 1;
}

/** The names of the tools the carried coordinator agents of this plugin were opened with. The next start names each of them. */
const coordinatorTools = [];

let ticketCount = 0;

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

/** The key of a route the engine said a role uses. */
function keyOfRole(vendorFacts, block, entry) {
  const made = modelAndEffort(vendorFacts, entry.model, entry.effort);
  const route = routes.list().find(function (one) {
    return one.name === entry.route || one.key === entry.route;
  });
  return keyOf(vendorFacts, block, {
    model: made.model, effort: made.effort, tools: entry.tools, seconds: entry.seconds,
    base_url: route === undefined ? "" : route.base_url, key_env: route === undefined ? "" : route.key_env, key_id: route === undefined ? "" : route.key_id,
  });
}

/** The tools a call was opened with: the server's list when it gave one, else the tools the ask named. */
function servedNames(request, served) {
  const listed = namesOf(served);
  return listed.length > 0 ? listed : relay.sessionServerAndTools(request).tools;
}

/**
 * The key of the definition a call runs as. The call's role has the routes the engine named: the one that is this call's model and effort is its
 * entry, with the tools that role is served and its lifetime (the send's own when the ask named one). A call no entry fits brings its own: the
 * tools it was opened with and the lifetime its ask named.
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
      return keyOf(vendorFacts, block, Object.assign({ tools: entry.tools, seconds: seconds > 0 ? seconds : entry.seconds, key_id: text(key.key_id) },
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
function definitionsOf(vendorFacts, block, own) {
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
    return Object.assign({}, key, { name: "bvn_" + at, description: description, prompt: prompt });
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

export function noteTools(spec) {
  for (const name of toolsOf(spec)) {
    if (coordinatorTools.indexOf(name) < 0) {
      coordinatorTools.push(name);
    }
  }
}

export function missingTools(proc, spec) {
  const listed = Array.isArray(proc.subagentTools) ? proc.subagentTools : [];
  return toolsOf(spec).filter(function (name) {
    return listed.indexOf(name) < 0;
  });
}

export function lacksTools(proc, spec) {
  return facts.hostsSubagents(facts.readFacts()) && missingTools(proc, spec).length > 0;
}

export function startRequest(proc, spec, gained, callSpec) {
  void proc;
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
    extra.subagents = definitionsOf(vendorFacts, block, own);
    // The server lists the union of every carried role's tools, and the tools of the coordinator agents this process may carry: a definition's
    // tools are fixed at the start.
    const union = coordinatorTools.slice();
    for (const one of extra.subagents) {
      for (const name of one.tools) {
        if (union.indexOf(name) < 0) {
          union.push(name);
        }
      }
    }
    if (union.length > 0) {
      extra.subagent_served = union.sort();
    }
    // The word the CLI puts before an agent of the plugin's own folder: a start names `<namespace>:<agent>`, where the CLI itself uses the
    // definition's name (the subagent type of a start and its hook). A continue and an observe name the CLI's own task id, never this.
    if (typeof block.host.agent_namespace === "string" && block.host.agent_namespace !== "") {
      extra.agent_namespace = block.host.agent_namespace;
    }
    // Where an agent file sits in the session's own folder, and the member of its frontmatter that holds the servers it connects, for a CLI that
    // reads its subagents from project agent files.
    if (typeof block.host.agent_folder === "string" && block.host.agent_folder !== "") {
      extra.agent_folder = block.host.agent_folder;
    }
    if (typeof block.host.agent_servers_field === "string" && block.host.agent_servers_field !== "") {
      extra.agent_servers_field = block.host.agent_servers_field;
    }
    // The model words the CLI's subagent tool takes in a start's input, when the facts list them: a start names its
    // definition's model only when it is one of them, and otherwise the definition's own model applies.
    if (Array.isArray(block.host.start_models)) {
      extra.start_models = block.host.start_models.filter(function (one) {
        return typeof one === "string" && one !== "";
      });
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

/** The name of the definition a request runs as: the one that fits its key, the one with its tools exactly first; "" when the host defines none. */
function agentFor(proc, request) {
  const vendorFacts = facts.readFacts();
  const block = facts.hostBlock(vendorFacts);
  if (block === null) {
    return "";
  }
  const key = wantedKey(vendorFacts, block, request, []);
  const fitting = (Array.isArray(proc.definitions) ? proc.definitions : []).filter(function (one) {
    return fits(one, key);
  });
  const exact = fitting.find(function (one) {
    return JSON.stringify(sortedNames(one.tools)) === JSON.stringify(key.tools);
  });
  const chosen = exact !== undefined ? exact : fitting[0];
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
  const key = wantedKey(vendorFacts, block, spec.request, []);
  if (key.tools.length > 0) {
    remember(met, key);
  }
}

// ---- the host's book -------------------------------------------------------------------------------------------

function bookOf(proc) {
  if (proc.hostBook === undefined) {
    const vendorFacts = facts.readFacts();
    const block = facts.hostBlock(vendorFacts);
    proc.hostBook = {
      // The call id of the host's session on a process that carries modes as sessions (the host session is one of them).
      key: proc.key,
      call: "bvn-host",
      sessionHost: block !== null && Array.isArray(block.carries) && block.carries.indexOf(proc.mode) >= 0,
      opened: false,
      turns: [],
      // The lines written before a turn the CLI began itself, whose end was read while they were still to be read by the
      // host: oldest first. The next end of a turn a line began is the oldest one's.
      unread: [],
      held: [],
      requests: [],
      callers: new Map(),
      // Whether the host's current turn has its own usage record filed: a usage that arrives for the same turn again is
      // figures of a call already counted. The host's events carry no call id of their own (an event naming another call
      // never reaches the book, and the host's call id is one constant), so the turn is the call; its end clears it.
      turnFiled: false,
      // Whether the host is in a turn nobody asked for (it begins one itself when a background subagent ends). Such a turn
      // has no place in `turns`, so the queue alone would read the host as free while it runs.
      ownTurn: false,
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
  // The tools a subagent definition of this process can list: the start's own served tools and those named for the
  // coordinator agents it may carry.
  proc.subagentTools = namesOf((Array.isArray(request.served) ? request.served : [])
    .concat(Array.isArray(request.subagent_served) ? request.subagent_served : []));
  proc.hostModel = text(spec.model);
}

function mintTicket() {
  ticketCount += 1;
  let out = "";
  for (let i = 0; i < 32; i += 1) {
    out += Math.floor(Math.random() * 16).toString(16);
  }
  // The count keeps two tickets of one run apart whatever the random source gives.
  return (ticketCount.toString(16) + "0000").slice(0, 4) + out.slice(4);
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

/** The plan for writing @p message to the host: the open of the host's session the first time on a process that carries
 *  modes as sessions, the vendor's send otherwise. */
function planFor(proc, book, message, request) {
  const vendor = facts.vendor();
  let plan = null;
  let opening = false;
  if (book.sessionHost && !book.opened) {
    opening = true;
    plan = vendor.cliOpen({
      mode: proc.mode,
      state: proc.state,
      call: book.call,
      request: Object.assign({}, proc.hostRequest, { opening: message, transcript: message }),
    });
  } else {
    // A carried request's line is sent with the request it asks for.
    const sending = { mode: proc.mode, state: proc.state, call: book.call, text: message };
    if (request !== null && request !== undefined) {
      sending.request = request;
      sending.attachments = request.attachments;
    }
    plan = vendor.cliSend(sending);
  }
  if (plan !== null && typeof plan === "object" && plan.state !== undefined) {
    proc.state = plan.state;
  }
  return { plan: plan, opening: opening };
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

/** Writes a planned line and puts its turn at the end of the queue. */
function commit(proc, book, entry, planned) {
  writeOut(proc, planned.plan);
  if (planned.opening) {
    book.opened = true;
  }
  stampBatch(book, entry);
  book.turns.push(entry);
  entry.written = true;
}

/** Whether the host is in a turn now: one a line began (it has a place in the queue), or one nobody asked for. */
function inTurn(book) {
  return book.turns.length > 0 || book.ownTurn === true;
}

/** Asks the plugin for the line of @p entry and writes it, or holds it when the plugin says it begins no turn. */
function submit(proc, book, entry, message, request) {
  const planned = planFor(proc, book, message, request);
  if (planned.plan.begins_turn === false && inTurn(book)) {
    // A line that begins no turn waits for the turn the host is in to end; with no turn running there is nothing to wait for,
    // so the line is written at once, whichever order the turn's end and the line were met in.
    // The line's words and request are kept, not its plan: the plugin is asked for the line again when it is its turn.
    book.held.push({ entry: entry, message: message, request: request });
    return;
  }
  commit(proc, book, entry, planned);
}

/** A turn end came, or a host turn nobody asked for ended: the plugin is asked again for the oldest held line. Only the
 *  plugin knows whether the host is free now (a line written at this same turn end may have begun a turn already), and
 *  asking is what tells it the line is being written. A line it still says begins no turn while a turn runs stays held,
 *  at the head, for the next turn end; any other is written as a turn of its own. */
function pump(proc, book) {
  if (book.held.length === 0 || proc.dead) {
    return;
  }
  const one = book.held[0];
  try {
    const planned = planFor(proc, book, one.message, one.request);
    if (planned.plan.begins_turn === false && inTurn(book)) {
      return;
    }
    book.held.shift();
    commit(proc, book, one.entry, planned);
  } catch (failure) {
    book.held = book.held.filter(function (held) {
      return held !== one;
    });
    failEntry(one.entry, describe(failure));
  }
}

function failEntry(entry, why) {
  const slot = entry.request.slot;
  slot.failed = why;
  table.wake(slot);
}

/** The line that asks the host to start the subagent of @p request, or, for a request that continues a subagent the host
 *  started (`resume`), to send that subagent the ticket. */
function requestLine(request) {
  if (request.resume !== "") {
    return facts.words("cli_host.continue", { subagent: request.resume, ticket: request.ticket });
  }
  return facts.words("cli_host.request", { agent: request.agent, ticket: request.ticket });
}

function askHost(proc, book, request) {
  request.asked += 1;
  submit(proc, book, { type: "carried", request: request }, requestLine(request), request.vendorRequest);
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

/** The types of the turns in the host's queue, for a debug line. */
function queueWords(book) {
  return book.turns.map(function (one) {
    return one.type;
  }).join(",");
}

/** Whether @p request still waits for the host to start its subagent. */
function waitsForStart(request) {
  return !request.done && !request.started && !request.cancelled;
}

/** The end of a turn the CLI began itself (a background subagent ended) was read while the line at the head of the
 *  queue was written but had not begun a turn. That end is never a miss of the line: the host has not been seen to
 *  read it. A line whose subagent was started in that turn joined it, and the end is its own. Any other leaves the
 *  queue for the list of lines still to be read, is not written again and is not counted: the CLI reads its lines in
 *  the order they were written, so the next end of a turn a line began is that line's (endHead). */
function endBegunByHost(proc, book) {
  const before = queueWords(book);
  const head = book.turns.length > 0 ? book.turns[0] : undefined;
  if (head !== undefined) {
    book.turns.shift();
    if (waitsForStart(head.request)) {
      book.unread.push(head);
    }
  }
  console.debug("cli_host: a turn the host's process began itself ended; the book was [" + before + "], now [" +
                queueWords(book) + "], " + book.unread.length + " line(s) still to be read");
  pump(proc, book);
}

/** A turn that a line began ended: the oldest line still to be read, or else the head of the queue. */
function endHead(proc, book) {
  const before = queueWords(book);
  const entry = book.unread.length > 0 ? book.unread.shift() : book.turns.shift();
  console.debug("cli_host: a turn end of the host's process ends " + (entry === undefined ? "no turn" : entry.type) + "; the book was [" + before +
                "], now [" + queueWords(book) + "]");
  if (entry !== undefined) {
    const request = entry.request;
    if (waitsForStart(request)) {
      const allowed = startAsks();
      if (request.asked < allowed) {
        // Said aloud the first time and every time after: what is known is that no start came, not why.
        console.error("cli_host: no start came for the subagent of " + request.label + " on the host session of " +
                      facts.pluginId() + " in the turn its line began (" + MISSED_WORDS + "); it is asked again (asked " +
                      request.asked + " of " + allowed + ")");
        try {
          askHost(proc, book, request);
        } catch (failure) {
          failEntry(entry, describe(failure));
        }
      } else {
        request.slot.failed = missedWords(request);
        console.error("cli_host: a carried request of " + request.label + " on the host session of " + facts.pluginId() +
                      " is given up after it was asked " + request.asked + " of " + allowed + " times: " + request.slot.failed);
        table.wake(request.slot);
      }
    }
  }
  pump(proc, book);
}

/** The words @p request fails with: how many turn ends passed with no start of its subagent, and what the hook last
 *  heard of a start in those turns. */
function missedWords(request) {
  const heard = request.startHook;
  if (heard === undefined) {
    return facts.words("cli_host.start_missed_unheard", { asked: request.asked });
  }
  if (heard.allowed) {
    return facts.words("cli_host.start_missed_allowed", { asked: request.asked });
  }
  return facts.words("cli_host.start_missed_refused", {
    asked: request.asked,
    reason: heard.reason !== "" ? heard.reason : facts.prompt("cli_host.no_reason_given"),
  });
}

export function startHeard(proc, call, allowed, reason) {
  const book = proc.hostBook;
  if (book === undefined) {
    return;
  }
  // A start its ticket admitted is the request that ticket was minted for; any other start is heard in the turn of the
  // request at the head of the host's queue.
  const rewrite = allowed ? router.spawnRewrite(call) : null;
  let request = rewrite === null ? undefined : book.requests.find(function (one) {
    return one.rewrite === rewrite;
  });
  if (request === undefined) {
    const head = book.turns.length > 0 ? book.turns[0] : null;
    request = head !== null && head.type === "carried" ? head.request : undefined;
  }
  if (request !== undefined && !request.done) {
    // An allowed start is never replaced by a refusal heard after it (a retry's hook refused later does not undo the start);
    // a refusal is replaced by an allowed start.
    if (!allowed && request.startHook !== undefined && request.startHook.allowed === true) {
      return;
    }
    request.startHook = { allowed: allowed, reason: text(reason) };
  }
}

function handleSpawned(proc, book, event) {
  const useId = text(event.call_id);
  const caller = text(event.caller);
  const rewrite = router.spawnRewrite({ call_id: useId });
  if (rewrite !== null) {
    const request = book.requests.find(function (one) {
      return one.rewrite === rewrite;
    });
    if (request !== undefined) {
      request.started = true;
      request.useId = useId;
      request.caller = caller;
      book.callers.set(caller, { route_key: request.route_key, route: request.route, role: request.role, job_id: request.job_id });
      if (request.serveAgent !== "") {
        router.bind(caller, request.serveAgent);
      }
    }
  }
  // A start nobody asked for by ticket is nobody's: the host's conversation starts subagents for tickets alone.
}

/** A `spawned` event: a start the host made. */
function foldSpawned(proc, book, event) {
  handleSpawned(proc, book, event);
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
  void proc;
  const request = book.requests.find(function (one) {
    return one.caller !== "" && one.caller === text(event.caller);
  });
  if (request !== undefined && !request.done) {
    request.done = true;
    request.text = "";
    failEntry({ request: request }, "cli plugin " + facts.pluginId() + ": the subagent failed: " + text(event.text));
  }
}

/** A tool_done: the request whose tool use ended is finished. The start its ticket admitted is a served call of the
 *  request's agent, so its end is told to that agent (serve.done) first, while the agent is still bound: once the request is
 *  finished its call returns and its agent may be released. */
function foldToolDone(proc, book, event) {
  const request = book.requests.find(function (one) {
    return one.useId !== "" && one.useId === text(event.call_id);
  });
  if (request !== undefined) {
    relay.callOver(request.useId);
    finishRequest(request);
  }
}

/** A usage figure: a subagent's is filed under its route, whenever it arrives; any other is the host's own. A host turn
 *  that carried a request is the host's own work (the subagent's share is filed under its own caller), so its figures
 *  and its cost are the host's, as those of a turn nobody asked for are. */
function foldUsageEvent(proc, book, event) {
  if (text(event.caller) !== "") {
    // A subagent's spend belongs to the call that started it: it rides that call's answer and is not filed here, so the host's record of the
    // call counts it once. A subagent with no open call of its own (a background one) is filed under its route as before.
    const request = book.requests.find(function (one) {
      return one.caller === event.caller && one.done !== true;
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
  const own = hostRoute(book);
  // The first usage of a turn files its record and counts as a call; any later one before the turn ends is figures only.
  const late = book.turnFiled;
  book.turnFiled = true;
  recordUsage(own.key, own.name, event, undefined, late);
}

/** A turn_end. The host's own (a turn nobody asked for, with no line waiting) pumps the queue; one the plugin marks
 *  host_begun (a turn the CLI began itself while a line waited) is no line's miss; any other ends the turn of a line.
 *  Either way no turn nobody asked for runs now. */
function foldTurnEnd(proc, book, event) {
  book.ownTurn = false;
  book.turnFiled = false;
  if (event.host_own === true) {
    pump(proc, book);
  } else if (event.host_begun === true) {
    endBegunByHost(proc, book);
  } else {
    endHead(proc, book);
  }
}

/** An init: the CLI's first line of a turn. One that arrives while no line of the library's has a turn is the start of
 *  a turn nobody asked for, which the host is in until its end is read: a line asked for meanwhile is held. */
function foldInit(proc, book) {
  void proc;
  if (book.turns.length === 0) {
    book.ownTurn = true;
  }
}

/** How the events of the host's process fold into the book, by event name. An event with no entry here (the host's own
 *  words, and the rest of what it prints in its turns) is nobody's. */
const BOOK_EVENTS = {
  init: foldInit,
  spawned: foldSpawned,
  reply_delta: foldReplyDelta,
  tool_seen: foldToolSeen,
  subagent_failed: foldSubagentFailed,
  tool_done: foldToolDone,
  usage: foldUsageEvent,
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
  const head = book.turns.length > 0 ? book.turns[0] : null;
  if (head !== null) {
    // The host has begun the turn at the head of the queue: its line reached the host.
    head.heard = true;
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
    (segment.place === "after" ? after : before).push(segment.text);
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
  const request = {
    slot: slot,
    leads: slot.leads,
    ticket: mintTicket(),
    agent: "",
    serveAgent: agent,
    started: false,
    done: false,
    cancelled: false,
    asked: 0,
    // Who the request is for, in a log line: its role, else its route.
    label: text(spec.role) !== "" ? text(spec.role) : text(spec.route) !== "" ? text(spec.route) : "subagent",
    useId: "",
    caller: "",
    text: "",
    route_key: text(input.route_key),
    route: text(spec.route),
    // The agent the request is made for, so the usage its subagent spends is filed under its role and job.
    role: text(spec.role),
    job_id: text(input.job_id),
    vendorRequest: given,
    rewrite: null,
    // The caller id of the subagent this request continues ("" for a request that starts a new one).
    resume: text(input.resume),
  };
  slot.entry = request;
  let clock = null;
  let bound = false;
  // Whether no start of the request's subagent had been heard when its turn ended: the host session's line was written (or never was) and nothing ran.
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
    if (proc.dead) {
      slot.gone = true;
    } else if (proc.lost) {
      loseTurn(slot);
    } else {
      relay.bindCaller(proc, input.call, agent, text(spec.role));
      bound = true;
      // A coordinator agent carried as a subagent: the host conversation's own hooks are never this call's (relay.js), and its
      // subagent's calls are the coordinator agent's own. Its caller is handed the turn's events as they are read (its
      // answer and its end).
      const record = router.recordOf(input.call);
      slot.leads = record !== null && record.leads === true;
      request.leads = slot.leads;
      slot.onEvent = slot.leads && typeof input.onEvent === "function" ? input.onEvent : null;
      const label = text(spec.role) !== "" ? spec.role : text(spec.route) !== "" ? spec.route : "subagent";
      if (request.resume === "") {
        // The agent is named as the CLI names it: `<namespace>:<definition>` where the host's facts name a namespace (the plugin folder's
        // name). That form is only where the CLI itself uses the definition's name; a continue and an observe go by the CLI's task id.
        const named = agentFor(proc, given);
        const block = facts.hostBlock(facts.readFacts());
        const space = block !== null && typeof block.host.agent_namespace === "string" ? block.host.agent_namespace : "";
        request.agent = named !== "" && space !== "" ? space + ":" + named : named;
      }
      if (request.resume === "" && request.agent === "") {
        slot.failed = facts.words("cli_host.no_subagent_model", { model: text(given.model) });
      } else {
        const system = text(given.system_prompt);
        // A continue of the subagent an earlier turn started holds its system prompt and the turns before: it is sent only
        // the words of this turn, through the host's tool that continues a subagent.
        request.rewrite = request.resume !== ""
          ? { resume: request.resume, prompt: promptWords(given, spec, input), description: label, background: true }
          : {
            agent: request.agent,
            // Chat's turns are the person's own words, and its subagent is told so once; every other role's are Beethoven's requests.
            prompt: [system === "" ? "" : facts.words("cli_host.carried_system", { system: system }),
              text(spec.role) === "chat" ? facts.prompt("cli_host.carried_person") : "",
              promptWords(given, spec, input)].filter(function (piece) {
              return piece !== "";
            }).join("\n\n"),
            description: label,
            background: true,
          };
        book.requests.push(request);
        router.expect(request.ticket, request.rewrite, agent);
        try {
          askHost(proc, book, request);
        } catch (failure) {
          if (!refusedNotLive(failure)) {
            throw failure;
          }
          // The host refused the request's line as not live: no host heard it, and the call is carried on another one.
          loseTurn(slot);
        }
      }
    }
    while (!over(slot)) {
      await slot.signal.promise;
    }
  } catch (failure) {
    slot.failed = describe(failure);
  } finally {
    unstarted = waitsForStart(request);
    request.cancelled = true;
    router.forget(request.ticket);
    if (request.caller !== "") {
      router.unbind(request.caller);
      router.finish(request.caller);
    }
    const at = book.requests.indexOf(request);
    if (at >= 0) {
      book.requests.splice(at, 1);
    }
    // A line of the request still held is never written.
    book.held = book.held.filter(function (one) {
      return one.entry.request !== request;
    });
    if (clock !== null) {
      clock.cancel();
    }
    if (bound) {
      relay.endCaller(proc, input.call);
    }
    table.closeCall(proc, input.call);
  }
  const outcome = outcomeOf(proc, slot);
  // A host that ended before the request's subagent started tells nothing against the request: nothing ran, so the caller seats it again on another
  // host, as it does for a write the host refused as not live. Only a host that had printed a line before is seated again (a process that never
  // printed may be a start that failed, which seating again would only repeat); a request whose subagent had started ends with the host's end.
  if (outcome.end === "server_gone" && unstarted && proc.heard === true) {
    outcome.not_live = true;
  }
  // The subagent the turn ran as, so a conversation that keeps it can continue it at its next turn.
  outcome.subagent = request.caller;
  return outcome;
}

// ---- a stop ----------------------------------------------------------------------------------------------------

export function stopHosted(proc, slot, call) {
  void proc;
  slot.stopped = true;
  const entry = slot.entry;
  if (entry !== undefined && typeof entry.caller === "string" && entry.caller !== "") {
    // A stopped carried subagent's later calls are refused with the stop tell. The host is not interrupted: that would
    // end every subagent it carries.
    router.stopCaller(entry.caller);
  }
  relay.stopCall(call);
  table.wake(slot);
}

// ---- a line the host's stdin refused ---------------------------------------------------------------------------

/** The process reported that the newest line written to it never reached its stdin: that line's turn is given back (it
 *  keeps no place in the host's queue of turns, so the host's next end is not read as its end) and its call fails. */
reactor.on("process.write_failed", function (event) {
  const proc = table.procOfHandle(event.process);
  if (proc === null || proc.hostBook === undefined || proc.hostBook.turns.length === 0) {
    return;
  }
  const book = proc.hostBook;
  // A line that cannot be written is lost with every line queued behind it. Those are the newest turns the host has not
  // begun (the host has begun the head of the queue once it speaks): each is given back, its place in the queue with it,
  // and its call fails.
  // The lines queued behind it are those written in the same run of the library as the newest: one batch.
  const batch = book.turns.length > 0 ? book.turns[book.turns.length - 1].batch : undefined;
  while (book.turns.length > 0 && book.turns[book.turns.length - 1].heard !== true &&
         book.turns[book.turns.length - 1].batch === batch) {
    failEntry(book.turns.pop(), "the line to the host session could not be written");
  }
});
