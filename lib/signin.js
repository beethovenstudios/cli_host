// signin.js: the offer of the CLI's login at start.
//
// Contract (frozen; the rules are the sign-in module's own):
//
//   atLoad()   once in a VM's life, after the routes answer was sent (whatever it held): when the account reads
//              logged_out (probe.summary().state) and the manifest registered a login target (targets.has("login")),
//              registers its console.answered handler (reactor.on), then asks the person once (console.ask
//              {target: "login"}). One trigger per ask: the reply {answered: "yes"} for a standing yes, or the one
//              console.answered yes for this VM's question when the reply was {asked: true}; the handler forgets the
//              question at its first event. On a yes: nothing (INFO) when this plugin's own Login was opened since
//              the question was asked (hold.lastLogin()); else probe.recheck(), and only while it reads logged_out,
//              section.run("login", {wait_turn: true}). A refusal (offer_off, unavailable, capability_not_granted,
//              unregistered_target) is told once at DEBUG, and nothing is asked.
//
// Calls the library makes into the sign-in module go through this export only.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as probe from "./probe.js";
import * as hold from "./hold.js";
import * as section from "./section.js";
import * as targets from "./targets.js";

/** Whether this VM has made its offer (a plugin's VM is made once per start, so this is once per start). */
let handled = false;

/** Whether this VM's question is open: asked and not yet answered. */
let pending = false;

/** The host clock when the question was asked: a login opened after it is the person's own. */
let askedAt = 0;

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

/** What a yes does: nothing when the person is in a login already or is signed in, else the Login action, waiting for its turn at the console. */
async function onYes() {
  const last = hold.lastLogin();
  if (last !== null && last > askedAt) {
    console.log("cli_host: " + facts.pluginId() + " has a login open of its own since it asked; no second one is opened");
    return;
  }
  const state = await probe.recheck();
  if (state !== "logged_out") {
    console.log("cli_host: " + facts.pluginId() + " reads " + state + " now; no login is opened");
    return;
  }
  await section.run("login", { wait_turn: true });
}

/** The person's later answer to this VM's question: told once, then forgotten. */
function onAnswered(event) {
  if (!pending || event.target !== "login") {
    return;
  }
  pending = false;
  if (event.answer !== "yes") {
    return;
  }
  onYes().catch(function (failure) {
    console.warn("cli_host: the login " + facts.pluginId() + " offered failed: " + describe(failure));
  });
}

export async function atLoad() {
  if (handled) {
    return;
  }
  handled = true;
  if (probe.summary().state !== "logged_out" || !targets.has("login")) {
    return;
  }
  // The handler is registered before the question is asked, so an answer told at once is not dropped.
  const forget = reactor.on("console.answered", onAnswered);
  pending = true;
  askedAt = reactor.now();
  let reply = null;
  try {
    reply = reactor.op("console.ask", { target: "login" });
  } catch (failure) {
    pending = false;
    forget();
    console.debug("cli_host: " + facts.pluginId() + " asked no login: " + describe(failure));
    return;
  }
  if (reply.asked === true) {
    return;
  }
  // A standing answer is the reply alone and tells no event.
  pending = false;
  forget();
  if (reply.answered === "yes") {
    await onYes();
  }
}
