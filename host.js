// host.js: the CLI library. A vendor plugin hands it its translator and exports what it returns:
//
//   import { runCli } from "plugin:cli_host/host.js";
//   import * as vendor from "./lib/vendor.js";
//   export const { start, stop, onProvide, onCapability } = runCli(vendor);
//
// The four exports are the plugin's whole interface to the host:
//
//   start(params)        params is {plugin_id, config, shared_config, prompts}. The library reads the vendor's facts
//                        and its own settings from it. Answers nothing.
//   stop()               the plugin is going: every kept conversation and session is ended politely, then the host releases what is left.
//   onProvide(ask)       one ask of the host ({slot, call, id, params}). Answers at once with nothing; the answer
//                        comes later as an op (turn.delta, turn.end, provide.answer). A turn of slot
//                        llm_style goes to call.js; the route_source ask `routes` goes to probe.js, whose answer is
//                        posted here, and `registered` (an ask no one waits on) to routes.js; every ask of slot
//                        account goes to account.js.
//   onCapability(event)  one event of the host (process.line, process.exit, run.done, timer, relay.*, serve.verdict,
//                        serve.answer, loopback.answer, install.done, installer.answered, console.closed, section.pressed,
//                        process.reaped ...), handed to the
//                        reactor, which settles the key each names.
//
// The library keeps no state outside its modules: reactor.js talks to the host, facts.js knows the vendor and the
// settings, table.js holds processes and seats, session.js runs a turn on a seat, call.js runs a call, events.js
// folds a call's events into its answer, hold.js runs the short commands and holds the CLI alone, probe.js checks the
// CLI and its routes, routes.js knows the plugin's routes, account.js answers the account's asks, section.js writes the plugin's
// section of Settings, Accounts and acts on its presses, targets.js lists the commands the manifest registered.

import * as reactor from "./lib/reactor.js";
import * as facts from "./lib/facts.js";
import * as table from "./lib/table.js";
import * as call from "./lib/call.js";
import * as conversation from "./lib/conversation.js";
import * as probe from "./lib/probe.js";
import * as routes from "./lib/routes.js";
import * as account from "./lib/account.js";
import * as update from "./lib/update.js";
import * as signin from "./lib/signin.js";
import * as warm from "./lib/warm.js";
import * as section from "./lib/section.js";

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

/** Posts @p body as the answer of the ask @p id; an ask whose caller stopped waiting takes none. */
function answer(id, body) {
  try {
    reactor.op("provide.answer", Object.assign({}, body !== null && typeof body === "object" ? body : {}, { id: id }));
  } catch (failure) {
    console.debug("cli_host: the answer of the ask " + id + " was not taken: " + describe(failure));
  }
}

/** The route_source ask `routes`: what probe.js answers, or no routes when it fails. */
function answerRoutes(ask) {
  const one = { id: ask.id, call: ask.call, params: ask.params !== null && typeof ask.params === "object" ? ask.params : {} };
  Promise.resolve()
    .then(function () {
      return probe.routes(one);
    })
    .then(
      function (body) {
        answer(ask.id, body);
        // The answer is sent first: what a load owes after it (the question, the update, the model list) never holds the
        // registry's wait. The login's offer comes first, for an answer with no routes too (a logged out CLI that brings none),
        // and the update's turn is the routes' alone.
        signin.atLoad().catch(function (failure) {
          console.warn("cli_host: the login offer of " + facts.pluginId() + " failed: " + describe(failure));
        });
        if (body !== null && typeof body === "object" && Array.isArray(body.routes) && body.routes.length > 0) {
          update.atLoad().catch(function (failure) {
            console.warn("cli_host: what " + facts.pluginId() + " owes at load failed: " + describe(failure));
          });
        }
      },
      function (failure) {
        console.warn("cli_host: the routes of " + facts.pluginId() + " could not be read: " + describe(failure));
        answer(ask.id, { routes: [] });
      },
    );
}

/** An ask nothing here serves: it is closed at once with an empty answer. */
function closeAsk(ask) {
  bvn.call("provide.answer", { id: ask.id });
}

/** The llm_style ask `turn`: one call of the model. */
function runLlmTurn(ask) {
  call.runTurn(ask);
}

/** The llm_style ask `stop`: the turn it names is stopped. */
function stopLlmTurn(ask) {
  call.stopTurn(ask.params.turn);
}

/** The llm_style ask `release`: the conversation it names is let go. */
function releaseConversation(ask) {
  call.release(ask.params.conversation);
}

/** The route_source ask `registered`. Nobody waits on the tell: the list is kept and the ask is closed at once. */
function keepRegisteredRoutes(ask) {
  const told = ask.params !== null && typeof ask.params === "object" ? ask.params.routes : undefined;
  routes.registered(Array.isArray(told) ? told : []);
  closeAsk(ask);
}

/** Every ask of slot account goes to account.js, whatever its call. */
function answerAccountAsk(ask) {
  account.onAsk(ask);
}

/** The handlers of the asks the host sends, by slot and then call. */
const HANDLERS = {
  llm_style: { turn: runLlmTurn, stop: stopLlmTurn, release: releaseConversation },
  route_source: { routes: answerRoutes, registered: keepRegisteredRoutes },
};

/** The handler of @p ask: the account slot's one handler, the table's entry for its slot and call, or closeAsk. */
function handlerOf(ask) {
  if (ask.slot === "account") {
    return answerAccountAsk;
  }
  const calls = Object.prototype.hasOwnProperty.call(HANDLERS, ask.slot) ? HANDLERS[ask.slot] : {};
  return Object.prototype.hasOwnProperty.call(calls, ask.call) ? calls[ask.call] : closeAsk;
}

/** The four exports of a vendor plugin, over the translator @p vendor. */
export function runCli(vendor) {
  call.bind(vendor);
  return {
    start: function (params) {
      facts.configure(params);
      conversation.configure(params);
      // The plugin's section of Settings, Accounts: pushed now and again with every status answer.
      Promise.resolve().then(section.start).catch(function (failure) {
        console.warn("cli_host: the section of " + facts.pluginId() + " was not set at start: " + describe(failure));
      });
      // What the engine would use for chat now, for a plugin that loads after the last event: asked once, off the start.
      Promise.resolve().then(warm.atLoad).catch(function (failure) {
        console.warn("cli_host: " + facts.pluginId() + ": the routes of the roles were not asked: " + describe(failure));
      });
    },
    stop: async function () {
      await conversation.shutdown();
      return table.shutdown();
    },
    onProvide: function (ask) {
      handlerOf(ask)(ask);
    },
    onCapability: function (event) {
      reactor.dispatch(event);
    },
    onEvent: function (event) {
      return warm.onEvent(event);
    },
  };
}
