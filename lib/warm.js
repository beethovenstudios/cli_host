// warm.js: chat's route is warmed before the first message. The engine publishes which route each role would use first (the topic
// engine.role_routes, and the same answer to a host call of that name for a plugin that loads after the last event); the library listens and,
// when chat's first route is this plugin's own, starts the host process for that route with no message sent, so the first message joins a
// process that is up and its tools connected instead of waiting for both. Only chat is warmed; a process warmed for a route that chat then
// leaves is left to the idle rules, never killed.
//
// Contract (frozen):
//
//   onEvent(event)   the hear service's delivery: {topic, payload, seq}. An event of another topic, or a payload that names no route, is ignored.
//   atLoad()         asks the engine once what it would use now (a refusal or a host that does not know the call is nothing known, said at DEBUG).
//
// The route is warmed once: a second event that names the same route starts nothing; chat moving to another provider forgets it, so a return
// warms again. A warm start that fails is a WARN with its reason and holds nothing: the real message starts its own process as it always did.

import * as facts from "./facts.js";
import * as reactor from "./reactor.js";
import * as call from "./call.js";
import * as news from "./news.js";

/** The topic and the host call that carry the engine's fact. */
const TOPIC = "engine.role_routes";

/** The role that is warmed. */
const WARMED_ROLE = "chat";

/** The route last warmed or being warmed ("" when none): the same route is not warmed twice. */
let current = "";

/** The words of whatever was thrown, for a log line. */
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

/** The entry of chat in @p payload, or null. */
function chatOf(payload) {
  const routes = payload !== null && typeof payload === "object" && Array.isArray(payload.routes) ? payload.routes : [];
  for (const one of routes) {
    if (one !== null && typeof one === "object" && one.role === WARMED_ROLE) {
      return one;
    }
  }
  return null;
}

/** Acts on one payload of the engine's fact. */
async function consider(payload) {
  const chat = chatOf(payload);
  const id = facts.pluginId();
  if (chat === null || chat.provider !== id || typeof chat.route !== "string" || chat.route === "") {
    // Chat is no longer (or never was) served by this plugin: a process warmed before is left to the idle rules.
    current = "";
    return;
  }
  if (chat.route === current) {
    return;
  }
  current = chat.route;
  // Told as news, the channel the user reads (a plugin's own console line of this never reached the run's log in the owner's run).
  news.tell("route.warming", { plugin: id, route: chat.route });
  let reason = "";
  try {
    reason = await call.warm(chat);
  } catch (failure) {
    reason = describe(failure);
  }
  if (reason !== "") {
    // Nothing waits on a warm start, and a later event for the same route tries it again.
    current = "";
    console.warn("cli_host: " + id + ": chat's route " + chat.route + " could not be warmed: " + reason);
  }
}

export async function onEvent(event) {
  try {
    if (event === null || typeof event !== "object" || event.topic !== TOPIC) {
      return;
    }
    console.trace("cli_host: " + facts.pluginId() + ": " + TOPIC + " read: " + JSON.stringify(event.payload));
    await consider(event.payload);
  } catch (failure) {
    console.warn("cli_host: " + facts.pluginId() + ": the " + TOPIC + " event could not be read: " + describe(failure));
  }
}

export async function atLoad() {
  let answered = null;
  try {
    answered = reactor.op(TOPIC, {});
  } catch (failure) {
    console.debug("cli_host: " + facts.pluginId() + ": the engine does not say which routes its roles use (" + describe(failure) + ")");
    return;
  }
  try {
    console.trace("cli_host: " + facts.pluginId() + ": " + TOPIC + " asked at load: " + JSON.stringify(answered));
    await consider(answered);
  } catch (failure) {
    console.warn("cli_host: " + facts.pluginId() + ": the answer of " + TOPIC + " could not be read: " + describe(failure));
  }
}
