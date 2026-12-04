// account.js: the plugin's account slot. The Endpoints panel and Settings ask a vendor's account what it is and offers,
// for its install command, to install, to log in, to read its model list again and for the import target of a route;
// each ask is handed to the module whose rules answer it, and that module's answer is posted as provide.answer.
//
// Contract (frozen):
//
//   onAsk(ask)           one ask of slot `account` ({slot, call, id, params}), from runCli's onProvide. Answers nothing
//                        at once; the answer is posted as provide.answer {id, ...} when the module that answers the call
//                        has answered:
//                          status        probe.status(ask)       {state, display_name, notice, install, login, refresh,
//                                                                update, version, recorded_version}
//                          install_argv  installArgv()           {argv}
//                          install       hold.install(ask)       {code, detail}
//                          update_argv   update.offer()          {install_id}, answered at once
//                          update        hold.update(ask)        {code, detail}: "updated", "update_failed" or
//                                                                "nothing_to_update"
//                          login         hold.login(ask)         {code, detail}
//                          refresh       probe.refresh(ask)      {code, detail}
//                          import_target routes.importTarget(params.register)
//                                                                {api_style, endpoint, effort} or {reason}
//                          models        probe.models()          {models, starts_on, lapsed}, answered at once
//                          forget_lapses plans.learn("forget")   {}, answered at once: every plan lapse is forgotten
//                          usage         declared by the interface and not built yet: answered at once with nothing
//                          stop          the ask params.ask names is told it was stopped (its `stop` promise settles
//                                        and `stopped` turns true); answered at once
//                        A call it does not know is answered at once with nothing. A module whose answer throws or
//                        rejects is answered with the call's failure ("install_failed", "login_failed",
//                        "list_failed"; a status offers nothing, an import target gives the reason) and the words of the
//                        failure as its detail.
//   installArgv()        the vendor's install command for the platform start() was told: what the translator's
//                        installArgv({platform}) answers as argv, [] when it answers none or has no such export.
//
// The ask object the answering modules are handed:
//
//   {id, call, params, stopped, stop, progress(waiting)}
//     id, call, params   the host's ask (params {} when it carries none).
//     stopped            false until the host tells a stop of this ask, then true.
//     stop               a promise that settles (with true) when the host tells a stop of this ask: an install, login
//                        or refresh whose caller gave up. It never settles for an ask that is not stopped.
//     progress(waiting)  tells the ask's caller what the ask waits for (provide.progress {id, waiting}), as often as
//                        the module likes; "install", "login" or "refresh" while it waits for the plugin to be free.
//
// Calls the library makes into the account module go through these exports only.

import * as reactor from "./reactor.js";
import * as facts from "./facts.js";
import * as probe from "./probe.js";
import * as hold from "./hold.js";
import * as routes from "./routes.js";
import * as plans from "./plans.js";
import * as update from "./update.js";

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
    progress: function (waiting) {
      try {
        reactor.op("provide.progress", { id: ask.id, waiting: text(waiting) });
      } catch (failure) {
        console.debug("cli_host: the account ask " + ask.id + " could not say what it waits for: " + describe(failure));
      }
    },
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

/** The failure answer of an install, login or refresh: @p code with @p words as its detail. */
function outcomeFailed(code) {
  return function (words) {
    return { code: code, detail: words };
  };
}

export function installArgv() {
  const vendor = facts.vendor();
  if (vendor === null || typeof vendor !== "object" || typeof vendor.installArgv !== "function") {
    return [];
  }
  let said = null;
  try {
    said = vendor.installArgv({ platform: facts.platform() });
  } catch (failure) {
    console.warn("cli_host: the translator of " + facts.pluginId() + " gave no install command: " + describe(failure));
    return [];
  }
  const argv = said !== null && typeof said === "object" ? said.argv : undefined;
  // A command that is not all words is no command: none is offered.
  if (!Array.isArray(argv) || !argv.every(function (word) {
    return typeof word === "string" && word !== "";
  })) {
    return [];
  }
  return argv.slice();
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
  if (ask.call === "install_argv") {
    answer(ask.id, { argv: installArgv() });
    return;
  }
  if (ask.call === "update_argv") {
    answer(ask.id, update.offer());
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

/** The account ask `status`. */
function settleStatus(one) {
  settle(one, function () {
    return probe.status(one);
  }, function () {
    return {};
  });
}

/** The account ask `install`. */
function settleInstall(one) {
  settle(one, function () {
    return hold.install(one);
  }, outcomeFailed("install_failed"));
}

/** The account ask `update`. */
function settleUpdate(one) {
  settle(one, function () {
    return hold.update(one);
  }, outcomeFailed("update_failed"));
}

/** The account ask `login`. */
function settleLogin(one) {
  settle(one, function () {
    return hold.login(one);
  }, outcomeFailed("login_failed"));
}

/** The account ask `refresh`. */
function settleRefresh(one) {
  settle(one, function () {
    return probe.refresh(one);
  }, outcomeFailed("list_failed"));
}

/** The account ask `import_target`: the register @p params names. */
function settleImportTarget(one, params) {
  settle(one, function () {
    return routes.importTarget(text(params.register));
  }, function (words) {
    return { reason: words };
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
  install: settleInstall,
  update: settleUpdate,
  login: settleLogin,
  refresh: settleRefresh,
  import_target: settleImportTarget,
};
