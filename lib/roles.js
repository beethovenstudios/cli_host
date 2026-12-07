// roles.js: what the engine last said of the routes each role uses (its fact engine.role_routes), kept for the definitions a host session starts
// with. The engine names every route of each role's walk, in order, one flat array: {role, route, model, provider, effort, tools, cache_lifetime_s}.
// The provider names the plugin that serves the route, "" for an API endpoint.
//
// Contract (frozen):
//
//   set(payload)    keeps the payload's routes (a payload that holds none leaves nothing kept): the last one told wins.
//   ofPlugin()      the kept routes whose provider is this plugin, each {role, route, model, effort, tools (sorted, once each, never empty
//                   here: a role that serves no tool has no subagent to define), seconds}, in the order told.
//
// warm.js feeds it from the engine's event and from its answer at load; carry.js reads it to define the host's subagents.

import * as facts from "./facts.js";

/** The routes last told, cleaned. */
let kept = [];

function text(value) {
  return typeof value === "string" ? value : "";
}

/** The sorted, once-each names in @p list that are text. */
function namesOf(list) {
  const out = [];
  for (const one of Array.isArray(list) ? list : []) {
    if (typeof one === "string" && one !== "" && out.indexOf(one) < 0) {
      out.push(one);
    }
  }
  return out.sort();
}

export function set(payload) {
  const told = payload !== null && typeof payload === "object" && Array.isArray(payload.routes) ? payload.routes : [];
  kept = [];
  for (const one of told) {
    if (one === null || typeof one !== "object" || text(one.role) === "" || text(one.model) === "") {
      continue;
    }
    kept.push({
      role: one.role,
      route: text(one.route),
      model: one.model,
      provider: text(one.provider),
      effort: text(one.effort),
      tools: namesOf(one.tools),
      seconds: typeof one.cache_lifetime_s === "number" && one.cache_lifetime_s > 0 ? one.cache_lifetime_s : 0,
    });
  }
}

export function ofPlugin() {
  const id = facts.pluginId();
  return kept.filter(function (one) {
    return one.provider === id && one.tools.length > 0;
  });
}
