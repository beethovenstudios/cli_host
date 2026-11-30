// news.js: what the library tells the user about its processes and agents, through the host's event capability.
//
// Contract (frozen):
//
//   tell(method, fields, variant)   tells one piece of news. `method` is the news's bus name ("process.started", "process.ended",
//                          "process.renewed", "process.waiting", "process.refused", "agent.joined", "agent.left"); the
//                          host publishes it on the bus with the method's dots written as underscores (a bus topic holds
//                          no dots: plugin.<id>.process_started) and writes its line in the user's words. The line's
//                          locale key is the library's own: "web_cli_host__" followed by the method with its dots written
//                          as underscores (web_cli_host__process_started), and by `variant` when one is given (a second
//                          line for the same news: web_cli_host__process_started_versioned); the bus topic is the
//                          method's alone, whatever the variant. `fields` is the news's arguments: a plain
//                          string stays as it is, and a word is written as {key: "<locale key>"}, a key of the
//                          library's own (web_cli_host__as_session, web_cli_host__as_subagent), which the host resolves
//                          from the packs. News never throws: a refused publish is a debug line, because a process must
//                          not fail for want of a line in the log.
//
// The words of the news are the packs', never the library's code: the library names the key and the host says it.

import * as reactor from "./reactor.js";

/** The prefix of the library's own locale keys. */
const PREFIX = "web_cli_host__";

/** The locale key of the library's word @p name. */
export function word(name) {
  return { key: PREFIX + name };
}

export function tell(method, fields, variant) {
  try {
    reactor.op("event.publish", { key: PREFIX + method.split(".").join("_") + (typeof variant === "string" ? variant : ""), bus: method.split(".").join("_"), args: fields });
  } catch (failure) {
    const why = failure !== null && typeof failure === "object" && typeof failure.error === "string" ? failure.error : String(failure);
    console.debug("cli_host: the news " + method + " was not told: " + why);
  }
}
