// targets.js: the targets the plugin's manifest registered when it was loaded, as the engine answers them (account.targets) for
// this platform. The commands the account section runs (login in a console, update and install through the installer) are
// registered there and named here only by their ids; the ids `login`, `install` and `update` are the convention between this
// library and the CLI plugins it hosts. The answer is read once, the first time it is wanted, and kept: a target registered at
// load cannot change while the plugin runs.
//
// Contract (frozen; the rules are the targets module's own):
//
//   has(id)       whether a target of that id is registered (for an install target: with a command for this platform).
//
// Calls the library makes into the targets module go through these exports only.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";

/** The registered targets as the engine listed them, or null before the first read. */
let kept = null;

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

/** The registered targets: read once; a plugin whose engine answers none (or refuses the ask) has none. */
function all() {
  if (kept !== null) {
    return kept;
  }
  try {
    const said = reactor.op("account.targets", {});
    kept = said !== null && typeof said === "object" && Array.isArray(said.targets) ? said.targets : [];
  } catch (failure) {
    console.warn("cli_host: the targets of " + facts.pluginId() + " could not be read, so its section offers no command: " + describe(failure));
    kept = [];
  }
  return kept;
}

export function has(id) {
  return all().some(function (one) {
    return one !== null && typeof one === "object" && one.id === id;
  });
}
