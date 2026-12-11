// reactor.js: the one place the library talks to the host. Every other module calls the host through op() and waits for
// the host's later results through awaitEvent(), on() and timer(); none of them touches bvn.call or an event by hand.
//
// Contract (the signatures below are frozen; the bodies are the reactor's own):
//
//   op(name, req)        makes the host call `name` with `req` and answers the call's `result`. A refused call throws
//                        the object {error: <the host's error token>}. It never returns the host's wrapper.
//   awaitEvent(key)      answers a promise that settles with the next event the host tells about `key`. The key is a
//                        process handle (settles on its process.exit), a run id (settles on its run.done), a timer
//                        id (settles on its timer), the id of a loopback request (settles on its loopback.answer), the
//                        id of a serve permit (settles on its serve.verdict), an install id (settles on its
//                        install.done), the key `answered:<install id>` (settles on installer.answered), a console id (the
//                        one console.open answered; settles on its console.closed) or the id of a reap (settles on its
//                        process.reaped). The relay.* events, serve.answer and every
//                        other event of the host reach the handlers of on(). An event told about a key nobody awaits is dropped: nothing is
//                        kept for a key that may never be awaited, so the reactor holds no event of a forgotten process.
//   on(event, fn)        calls fn(event) for every host event of that name (process.line is the one the library
//                        listens to for the whole life of the plugin). Answers a function that removes the handler.
//   timer(ms)            sets a host timer. Answers {id, done, cancel}: `done` is the promise of the timer's event,
//                        `cancel()` drops the timer and settles `done` with null.
//   now()                the host clock in milliseconds.
//
// dispatch(event) is the reactor's entry for the events: runCli's onCapability hands every event to it, and it
// settles the awaited keys and calls the handlers. A handler or a promise that throws never stops the others.
// deferred() answers {promise, resolve}: a promise the caller settles itself.

/** Promises that wait for an event, by key. */
const waiting = new Map();

/** The handlers of each event name. */
const handlers = new Map();

let timerCount = 0;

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

export function deferred() {
  let settle = null;
  const promise = new Promise(function (resolve) {
    settle = resolve;
  });
  return { promise: promise, resolve: settle };
}

export function op(name, req) {
  const said = bvn.call(name, req === undefined ? {} : req);
  if (said === null || typeof said !== "object" || said.ok !== true) {
    const token = said !== null && typeof said === "object" && typeof said.error_token === "string" ? said.error_token : "";
    throw { error: token === "" ? "refused" : token };
  }
  return said.result === undefined || said.result === null ? {} : said.result;
}

export function awaitEvent(key) {
  const wait = deferred();
  waiting.set(key, wait);
  return wait.promise;
}

export function on(event, fn) {
  if (!handlers.has(event)) {
    handlers.set(event, new Set());
  }
  handlers.get(event).add(fn);
  return function () {
    handlers.get(event).delete(fn);
  };
}

export function timer(ms) {
  timerCount += 1;
  const id = "cli_host_timer_" + timerCount;
  const wait = deferred();
  waiting.set(id, wait);
  try {
    op("timer.set", { id: id, ms: ms });
  } catch (failure) {
    waiting.delete(id);
    throw failure;
  }
  return {
    id: id,
    done: wait.promise,
    cancel: function () {
      if (waiting.delete(id)) {
        wait.resolve(null);
        try {
          op("timer.cancel", { id: id });
        } catch (failure) {
          console.debug("cli_host: a timer could not be cancelled: " + describe(failure));
        }
      }
    },
  };
}

export function now() {
  return op("clock.now", {}).ms;
}

/** The key an event settles: the process of an exit, the id of a run, a timer or a reap, an install id, a login id. */
function keyOf(event) {
  if (event.event === "process.exit") {
    return event.process;
  }
  // A loopback answer and a serve verdict settle the id of the request they answer; a reap's end settles the reap's id.
  if (event.event === "run.done" || event.event === "timer" || event.event === "loopback.answer" || event.event === "serve.verdict" ||
      event.event === "process.reaped") {
    return event.id;
  }
  // An install's end settles the install id it ran by, a console's close the console id its open answered, and a person's
  // answer to the question about an offered command the key `answered:<install id>`.
  if (event.event === "install.done") {
    return event.install_id;
  }
  if (event.event === "console.closed") {
    return event.console_id;
  }
  if (event.event === "installer.answered") {
    return "answered:" + event.install_id;
  }
  if (event.event === "dialog.answered") {
    return event.dialog_id;
  }
  return null;
}

export function dispatch(event) {
  if (event === null || typeof event !== "object" || typeof event.event !== "string") {
    return;
  }
  const key = keyOf(event);
  if (key !== null && key !== undefined) {
    if (waiting.has(key)) {
      const wait = waiting.get(key);
      waiting.delete(key);
      wait.resolve(event);
    }
  }
  const list = handlers.get(event.event);
  if (list === undefined) {
    return;
  }
  for (const fn of Array.from(list)) {
    try {
      fn(event);
    } catch (failure) {
      console.warn("cli_host: a handler of " + event.event + " threw: " + describe(failure));
    }
  }
}
