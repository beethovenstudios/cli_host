// account.js: the plugin's account slot. The engine asks a vendor's account what it is, for its model list read again, for the
// import target of a route and for what it knows of its models; each ask is handed to the module whose rules answer it, and
// that module's answer is posted as provide.answer. What a person sees and presses (the install, login, update and refresh of
// the Accounts section) is section.js's: the account answers none of it.
//
// Contract (frozen):
//
//   onAsk(ask)           one ask of slot `account` ({slot, call, id, params}), from runCli's onProvide. Answers nothing
//                        at once; the answer is posted as provide.answer {id, ...} when the module that answers the call
//                        has answered:
//                          status        probe.status(ask)       {state, display_name, refresh, version, recorded_version};
//                                                                the section is set again with every answer
//                          refresh       probe.refresh(ask)      {listed}: whether a model list was read and saved
//                          import_target routes.importTarget(params.register)
//                                                                {api_style, endpoint, effort, busy} or {reason, busy}:
//                                                                busy is true while one of the plugin's own actions runs
//                          models        probe.models()          {models, starts_on, lapsed}, answered at once
//                          forget_lapses plans.learn("forget")   {}, answered at once: every plan lapse is forgotten
//                          usage         declared by the interface and not built yet: answered at once with nothing
//                          stop          the ask params.ask names is told it was stopped (its `stop` promise settles
//                                        and `stopped` turns true); answered at once
//                        A call it does not know is answered at once with nothing. A module whose answer throws or
//                        rejects is answered with the call's failure ("list_failed" for a refresh, the reason for an
//                        import target; a status answers nothing).
//
// The ask object the answering modules are handed:
//
//   {id, call, params, stopped, stop}
//     id, call, params   the host's ask (params {} when it carries none).
//     stopped            false until the host tells a stop of this ask, then true.
//     stop               a promise that settles (with true) when the host tells a stop of this ask: a refresh whose
//                        caller gave up. It never settles for an ask that is not stopped.
//
// Calls the library makes into the account module go through these exports only.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as probe from "./probe.js";
import * as routes from "./routes.js";
import * as plans from "./plans.js";
import * as section from "./section.js";

/** The asks that may still be stopped, by id: the settle of each one's stop. */
const stoppable = new Map();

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

/** Posts the answer @p body to the ask @p id. An ask that has ended meanwhile (its caller gave up) takes no answer. */
function answer(id, body) {
  try {
    reactor.op("provide.answer", Object.assign({}, body !== null && typeof body === "object" ? body : {}, { id: id }));
  } catch (failure) {
    console.debug("cli_host: the answer of the account ask " + id + " was not taken: " + describe(failure));
  }
}

/** The ask object of @p ask, handed to the module that answers it (see the contract above). */
function askOf(ask) {
  const stop = reactor.deferred();
  const one = {
    id: ask.id,
    call: ask.call,
    params: ask.params !== null && typeof ask.params === "object" ? ask.params : {},
    stopped: false,
    stop: stop.promise,
  };
  stoppable.set(ask.id, function () {
    if (!one.stopped) {
      one.stopped = true;
      stop.resolve(true);
    }
  });
  return one;
}

/** Answers @p one with what @p work settles with, or with @p failed(words) when it throws or rejects. */
function settle(one, work, failed) {
  Promise.resolve()
    .then(function () {
      return work();
    })
    .then(
      function (body) {
        stoppable.delete(one.id);
        answer(one.id, body);
      },
      function (failure) {
        stoppable.delete(one.id);
        console.warn("cli_host: the account ask " + one.call + " of " + facts.pluginId() + " failed: " + describe(failure));
        answer(one.id, failed(describe(failure)));
      },
    );
}

export function onAsk(ask) {
  const params = ask.params !== null && typeof ask.params === "object" ? ask.params : {};
  if (ask.call === "stop") {
    // Nobody waits on a stop: the ask it names is told, and the stop is closed at once.
    const told = stoppable.get(text(params.ask));
    if (told !== undefined) {
      told();
    }
    answer(ask.id, {});
    return;
  }
  const immediate = {
    models: function () {
      return probe.models();
    },
    // The user pressed Check again: every plan lapse the plugin learned is forgotten.
    forget_lapses: function () {
      plans.learn("forget");
      return {};
    },
    // Declared by the account interface so it is whole; the panels that ask it move to accounts later.
    usage: function () {
      return {};
    },
  };
  if (Object.prototype.hasOwnProperty.call(immediate, ask.call)) {
    let body = {};
    try {
      body = immediate[ask.call]();
    } catch (failure) {
      console.warn("cli_host: the " + ask.call + " ask of " + facts.pluginId() + " failed: " + describe(failure));
    }
    answer(ask.id, body);
    return;
  }
  const one = askOf(ask);
  const settled = Object.prototype.hasOwnProperty.call(SETTLED, ask.call) ? SETTLED[ask.call] : dropAsk;
  settled(one, params);
}

/** The account ask `status`; the section is set again from what the plugin knows now, once the answer is posted. */
function settleStatus(one) {
  settle(one, function () {
    return probe.status(one);
  }, function () {
    return {};
  });
  section.set();
}

/** The account ask `refresh`. */
function settleRefresh(one) {
  settle(one, function () {
    return probe.refresh(one).then(function (outcome) {
      return { listed: outcome.code === "saved" };
    });
  }, function () {
    return { listed: false };
  });
}

/** The account ask `import_target`: the register @p params names. */
function settleImportTarget(one, params) {
  settle(one, function () {
    return Object.assign({}, routes.importTarget(text(params.register)), { busy: section.busy() });
  }, function (words) {
    return { reason: words, busy: section.busy() };
  });
}

/** An account ask no handler names: it is forgotten and closed with an empty answer. */
function dropAsk(one) {
  stoppable.delete(one.id);
  answer(one.id, {});
}

/** The account asks that settle on a probe, a hold or the routes, by call. */
const SETTLED = {
  status: settleStatus,
  refresh: settleRefresh,
  import_target: settleImportTarget,
};
