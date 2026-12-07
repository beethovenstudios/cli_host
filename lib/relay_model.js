// relay_model.js: the model and effort a host session runs on when it only relays: it starts subagents for tickets and hands their words back, so
// it runs on the cheapest model the person has on and at the lowest effort, unless the person's settings say otherwise.
//
// Contract (frozen):
//
//   choice(host)   {model, effort} for a host whose facts block @p host lists `relay_models` (words, cheapest first). The plugin's settings
//                  `relay_model` and `relay_effort` win when the account offers them. A word matches a model id exactly first, else the newest
//                  id that holds it as a whole word (a bracketed id names a variant of another and is no family's newest), among the models the
//                  person has on and a plan covers. With no candidate at all the first word is used and said once; a setting that matches
//                  none is said once, naming it, and the default stands. The effort is the setting's when the CLI takes it, else the lowest
//                  the facts list. Answers null for a host that lists no relay_models (its own `model` and `effort` stand).

import * as facts from "./facts.js";
import * as routes from "./routes.js";

/** The warnings already said, so each is said once. */
const said = new Set();

function warnOnce(words) {
  if (!said.has(words)) {
    said.add(words);
    console.warn("cli_host: " + facts.pluginId() + ": " + words);
  }
}

/** Whether @p id holds @p word as a whole word (delimited by anything but a letter or a digit) and names no bracketed variant. */
function holds(id, word) {
  if (id.indexOf("[") >= 0 || id.indexOf("]") >= 0) {
    return false;
  }
  const at = id.indexOf(word);
  if (at < 0) {
    return false;
  }
  const before = at === 0 ? "" : id.charAt(at - 1);
  const after = id.charAt(at + word.length);
  const edge = /[a-zA-Z0-9]/;
  return !edge.test(before) && !edge.test(after);
}

/** The candidate @p word names, or "". */
function match(word, candidates) {
  if (candidates.indexOf(word) >= 0) {
    return word;
  }
  const family = candidates.filter(function (id) {
    return holds(id, word);
  }).sort(function (a, b) {
    return b.localeCompare(a, undefined, { numeric: true });
  });
  return family.length > 0 ? family[0] : "";
}

function settingText(name) {
  const value = facts.config()[name];
  return typeof value === "string" ? value.trim() : "";
}

export function choice(host) {
  const words = Array.isArray(host.relay_models) ? host.relay_models.filter(function (one) {
    return typeof one === "string" && one !== "";
  }) : [];
  if (words.length === 0) {
    return null;
  }
  const candidates = routes.modelsOn();
  let model = "";
  const asked = settingText("relay_model");
  if (asked !== "") {
    model = match(asked, candidates);
    if (model === "") {
      warnOnce("the setting relay_model names " + asked + ", which the account does not offer; the relay runs on the default");
    }
  }
  if (model === "") {
    for (const word of words) {
      model = match(word, candidates);
      if (model !== "") {
        break;
      }
    }
  }
  if (model === "") {
    model = words[0];
    warnOnce("the account offers no model of the relay's candidate words (" + words.join(", ") + "); the relay runs on " + model);
  }
  const levels = facts.readFacts().effort !== null && typeof facts.readFacts().effort === "object" &&
                 Array.isArray(facts.readFacts().effort.values) ? facts.readFacts().effort.values : [];
  let effort = levels.length > 0 ? levels[0] : "";
  const wanted = settingText("relay_effort");
  if (wanted !== "") {
    if (levels.indexOf(wanted) >= 0) {
      effort = wanted;
    } else {
      warnOnce("the setting relay_effort names " + wanted + ", which the CLI does not take; the relay runs at " + (effort === "" ? "its own effort" : effort));
    }
  }
  return { model: model, effort: effort };
}
