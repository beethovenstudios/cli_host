// plans.js: the subscription plans a CLI's models need, and the lapses the plugin has learned of.
//
// A model of the facts' table names the plans that cover it (`plans`, ids of the facts' plan table). A model that names
// none is always covered. Otherwise it is covered while one of its plans has no lapse. A lapse is recorded when a CLI's
// status names a plan other than the one it holds, or when a call on the CLI's own login ends with an error holding one of
// the facts' lapse words; it is forgotten when a status names the plan held, when a login window opens, or when the
// account is asked to forget it. A lapse has no time limit and a success does not clear one.
//
// The lapses live in the plugin's state "plans": {"lapsed": {"<plan id>": {since_ms, by, words}}}, `since_ms` being
// milliseconds since the Unix epoch and `by` "call" or "status". They are read once per VM and written through.
//
// Contract (frozen):
//
//   allowPayAsYouGo()      whether the user ticked the vendor's setting allow_pay_as_you_go: a model whose plans have all
//                          lapsed is then still used, and ranked metered.
//   plansOf(model)         the plan ids the facts' table names for `model` ([] for a model it does not name).
//   covered(model)         whether one of the model's plans has no lapse (true for a model that names none).
//   brought(model)         covered(model) or allowPayAsYouGo(): the model may be offered and called.
//   refusal(model)         the words that end a call on a model that is not brought: they name the plans, the day the
//                          lapse was first recorded and what recorded it. "" when the model is brought.
//   lapsedModels(offered)  [{model, plans, since_ms, by, metered}] for each model of `offered` that is not covered.
//   notice()               a {key, fill} part for each lapsed plan naming it and its day (a key of its own when no day is
//                          known), [] when none has lapsed.
//   learn(source, input)   a source tells the plugin something, through the table SOURCES:
//                            status  input is the plan word a CLI's status gave
//                            call    input is {model, error}: a finished call's model and error text
//                            forget  forgets every lapse
//
// Calls the library makes into the plans module go through these exports only.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";

/** The longest stretch of a CLI's words kept with a lapse and quoted in the log. */
const WORDS_KEPT = 160;

/** The lapses held, by plan id; null before the state was read. */
let held = null;

/** The plan words of a status the table does not name that were already told, so each is told once per VM. */
const toldWords = new Set();

function text(value) {
  return typeof value === "string" ? value : "";
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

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

/** The lapses, read from the plugin's state the first time they are wanted. */
function lapses() {
  if (held !== null) {
    return held;
  }
  held = {};
  let said = null;
  try {
    said = reactor.op("folder.state_read", { name: "plans" });
  } catch (failure) {
    console.debug("cli_host: the plan lapses of " + facts.pluginId() + " could not be read: " + describe(failure));
    return held;
  }
  const value = isObject(said) ? said.value : null;
  if (isObject(value) && isObject(value.lapsed)) {
    for (const id of Object.keys(value.lapsed)) {
      const one = value.lapsed[id];
      if (isObject(one)) {
        held[id] = { since_ms: typeof one.since_ms === "number" ? one.since_ms : 0, by: text(one.by), words: text(one.words) };
      }
    }
  }
  return held;
}

/** Writes the lapses to the plugin's state. */
function save() {
  try {
    reactor.op("folder.state_write", { name: "plans", value: { lapsed: lapses() } });
  } catch (failure) {
    console.warn("cli_host: the plan lapses of " + facts.pluginId() + " could not be saved: " + describe(failure));
  }
}

function has(plan) {
  return Object.prototype.hasOwnProperty.call(lapses(), plan);
}

/** The name the plan table gives plan @p id, else the id. */
function nameOf(id) {
  const found = facts.planTable().find(function (plan) {
    return plan.id === id;
  });
  return found !== undefined ? found.name : id;
}

/** The day of @p ms as YYYY-MM-DD (UTC), "" when none is known. */
function dayOf(ms) {
  const date = new Date(ms);
  return isFinite(date.getTime()) && ms > 0 ? date.toISOString().slice(0, 10) : "";
}

/** What recorded a lapse, in words. */
function byWords(by) {
  return by === "status" ? "its status said so" : "a call said so";
}

export function allowPayAsYouGo() {
  return facts.config().allow_pay_as_you_go === true;
}

export function plansOf(model) {
  const entry = facts.modelTable().find(function (one) {
    return one.id === model;
  });
  return entry !== undefined ? entry.plans : [];
}

export function covered(model) {
  const needed = plansOf(model);
  return needed.length === 0 || needed.some(function (plan) {
    return !has(plan);
  });
}

export function brought(model) {
  return covered(model) || allowPayAsYouGo();
}

/** The earliest lapse among the plans @p model names: {plan, since_ms, by}, or null when none has lapsed. */
function firstLapse(model) {
  let first = null;
  for (const plan of plansOf(model)) {
    if (has(plan) && (first === null || lapses()[plan].since_ms < first.since_ms)) {
      first = { plan: plan, since_ms: lapses()[plan].since_ms, by: lapses()[plan].by };
    }
  }
  return first;
}

export function refusal(model) {
  if (brought(model)) {
    return "";
  }
  const first = firstLapse(model);
  const names = plansOf(model).map(nameOf).join(" and ");
  return "cli plugin " + facts.pluginId() + ": the plan " + names + " lapsed" +
         (dayOf(first.since_ms) !== "" ? " on " + dayOf(first.since_ms) : "") + " (" + byWords(first.by) + "), so the model " + model + " is off; log in again, press Check again, or tick Allow pay as " +
         "you go";
}

export function lapsedModels(offered) {
  const out = [];
  if (facts.planTable().length === 0 || !Array.isArray(offered)) {
    return out;
  }
  for (const model of offered) {
    if (plansOf(model).length === 0 || covered(model)) {
      continue;
    }
    const first = firstLapse(model);
    out.push({ model: model, plans: plansOf(model), since_ms: first.since_ms, by: first.by, metered: allowPayAsYouGo() });
  }
  return out;
}

export function notice() {
  const parts = [];
  for (const plan of facts.planTable()) {
    if (has(plan.id)) {
      const one = lapses()[plan.id];
      const day = dayOf(one.since_ms);
      const by = one.by === "status" ? "status" : "call";
      parts.push(day !== ""
        ? { key: "web_cli_host__plan_lapsed_" + by + "_fmt", fill: { plan: plan.name, day: day } }
        : { key: "web_cli_host__plan_lapsed_" + by + "_no_day_fmt", fill: { plan: plan.name } });
    }
  }
  return parts;
}

/** Whether each model that names a plan is covered now, by id. */
function coverage() {
  const out = new Map();
  for (const entry of facts.modelTable()) {
    if (entry.plans.length > 0) {
      out.set(entry.id, covered(entry.id));
    }
  }
  return out;
}

/** The ids of the models whose cover differs from @p before, as {off, back}. */
function changedSince(before) {
  const off = [];
  const back = [];
  for (const [id, was] of before) {
    const now = covered(id);
    if (was && !now) {
      off.push(id);
    } else if (!was && now) {
      back.push(id);
    }
  }
  return { off: off, back: back };
}

/** Tells once, at INFO, what a change of the lapses turned off or back on. */
function tell(headline, before) {
  const changed = changedSince(before);
  let line = "cli_host: " + facts.pluginId() + ": " + headline;
  if (changed.off.length > 0) {
    line += "; " + (allowPayAsYouGo() ? "now metered: " : "off: ") + changed.off.join(", ");
  }
  if (changed.back.length > 0) {
    line += "; back: " + changed.back.join(", ");
  }
  console.log(line);
}

/** Records a lapse of each of @p ids not already held; answers the ids it recorded. */
function lapse(ids, by, words) {
  const fresh = ids.filter(function (id) {
    return !has(id);
  });
  for (const id of fresh) {
    lapses()[id] = { since_ms: Date.now(), by: by, words: words };
  }
  return fresh;
}

/** A status named the plan @p word. A plan of the table is held: its lapse is cleared and every other plan of the table
 *  is lapsed. A word the table does not name changes nothing and is told once. */
function fromStatus(word) {
  const table = facts.planTable();
  const named = text(word).trim().toLowerCase();
  if (table.length === 0 || named === "") {
    return;
  }
  const mine = table.find(function (plan) {
    return plan.id.toLowerCase() === named;
  });
  if (mine === undefined) {
    if (!toldWords.has(named)) {
      toldWords.add(named);
      console.warn("cli_host: the status of " + facts.pluginId() + " names the plan " + named + ", which its plan table " +
                   "does not know; the lapses are left as they were");
    }
    return;
  }
  const before = coverage();
  const cleared = has(mine.id);
  if (cleared) {
    delete lapses()[mine.id];
  }
  const fresh = lapse(table.map(function (plan) {
    return plan.id;
  }).filter(function (id) {
    return id !== mine.id;
  }), "status", "the status names the plan " + mine.id);
  if (!cleared && fresh.length === 0) {
    return;
  }
  save();
  const parts = [];
  if (cleared) {
    parts.push(mine.name + " is held again");
  }
  if (fresh.length > 0) {
    parts.push(fresh.map(nameOf).join(", ") + " lapsed (its status names " + mine.name + ")");
  }
  tell(parts.join("; "), before);
}

/** A call on @p input.model ended with the error @p input.error: when it holds a lapse word, the plans of the model are
 *  lapsed. */
function fromCall(input) {
  const words = facts.lapseWords();
  const said = text(input.error);
  const lowered = said.toLowerCase();
  if (words.length === 0 || !words.some(function (word) {
    return lowered.indexOf(word) >= 0;
  })) {
    return;
  }
  const before = coverage();
  // Cut between characters: a half of one (an emoji is two) is no text.
  const cut = /[\uD800-\uDBFF]/.test(said.charAt(WORDS_KEPT - 1)) ? WORDS_KEPT - 1 : WORDS_KEPT;
  const clipped = said.length > WORDS_KEPT ? said.slice(0, cut) : said;
  const fresh = lapse(plansOf(input.model), "call", clipped);
  if (fresh.length === 0) {
    return;
  }
  save();
  tell(fresh.map(nameOf).join(", ") + " lapsed (a call on " + input.model + " said: \"" + clipped + "\")", before);
}

/** Forgets every lapse. */
function forgetAll() {
  if (Object.keys(lapses()).length === 0) {
    return;
  }
  const before = coverage();
  held = {};
  save();
  tell("every plan lapse was forgotten", before);
}

/** What each source tells the plugin, by name. */
const SOURCES = {
  status: fromStatus,
  call: fromCall,
  forget: forgetAll,
};

export function learn(source, input) {
  if (!Object.prototype.hasOwnProperty.call(SOURCES, source)) {
    throw new Error("cli_host: no plan source named " + source);
  }
  SOURCES[source](input);
}
