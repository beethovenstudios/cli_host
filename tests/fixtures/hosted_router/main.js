// Fixture: a plugin that imports the cli_host library's router and runs a case's script against it, so the router's
// cases are unit cases: no process, no session, only the router's own functions.
//
// The router module (plugin:cli_host/lib/router.js) is imported as a whole, and a case names the functions it calls
// by their exported names.
//   onRequest({body: {script: [{fn: <exported name>, args: [<argument>...]}, ...]}})
//     runs the steps in order, each calling the export `fn` of its `module` (the router when it names none) with `args`, and answers
//     {results: [<what each step returned>]}. A step naming an export the router lacks, or one that throws, answers
//     {error: <why>, at: <index of the step>, results: <those before it>} and runs no further.

import * as router from "plugin:cli_host/lib/router.js";
import * as facts from "plugin:cli_host/lib/facts.js";
import * as transcript from "plugin:cli_host/lib/transcript.js";

// A step may name the library module it calls: `module` is "router" (the default), "facts" or "transcript".
const MODULES = { router: router, facts: facts, transcript: transcript };

export function start() {}

export function onRequest(params) {
  const body = params !== null && typeof params === "object" && params.body !== null && typeof params.body === "object"
    ? params.body
    : {};
  const script = Array.isArray(body.script) ? body.script : [];
  const results = [];
  for (let at = 0; at < script.length; at++) {
    const step = script[at];
    const owner = step !== null && typeof step === "object" && typeof step.module === "string" ? MODULES[step.module] : router;
    const fn = step !== null && typeof step === "object" && owner !== undefined ? owner[step.fn] : undefined;
    if (typeof fn !== "function") {
      return { error: "no_such_export", at: at, results: results };
    }
    try {
      results.push(fn.apply(null, Array.isArray(step.args) ? step.args : []));
    } catch (failure) {
      return { error: String(failure && failure.message ? failure.message : failure), at: at, results: results };
    }
  }
  return { results: results };
}
