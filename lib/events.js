// events.js: folds the events of one call into the answer the host's turn.end takes.
//
// Contract (frozen):
//
//   fold(events, outcome, facts, served)
//                                  `served`, when given, is {decided(event), done(event)}: the fold calls decided for each
//                                  tool_seen and done for each tool_done, in order, so the caller can tell the relay
//                                  (decided answers false for a tool call no hook decided: the fold then answers a failure
//                                  that names the tool, "the CLI ran <tool> without Beethoven deciding it", unless a
//                                  tool_unrun of the same call_id says the CLI never ran it (it could not read the call's
//                                  name or arguments, so no hook fired); an init event's tools the vendor's table does not
//                                  name are noted by name, once)
//                                  (relay.decided, relay.done) which tool calls were decided and which are over. A fold
//                                  with no `served` tells nobody.
//                                  `events` are the call's events in order, each {name, ...fields} from the fixed list
//                                  (init, reply_delta, reply, tool_seen, tool_unrun, tool_done, turn_end, error, limit, usage,
//                                  refusal, model, permission, plan_limits, spawned, filtered, reasoning). `outcome` is what session.turn answered
//                                  ({end, error, stderr_tail, ...}). `facts` is the vendor's facts.
//                                  Answers the turn.end response:
//                                  {content, finish_reason, error, auth_required, model, prompt_tokens,
//                                   completion_tokens, cached_tokens, cost_usd, limit, retry_after_s, resets_at}, and `gone: true`
//                                  (no other call has the member) when the call failed on an error event the vendor marked `gone`:
//                                  the CLI's own words for a model that does not exist.
//                                  A figure the stream did not report is -1 (null for cost_usd and resets_at).
//                                  When the stream carried a plan_limits event the answer also holds plan_limits, the
//                                  event's windows as the stream gave them (the last report wins); the host type-checks
//                                  them, so a wrong-typed field is its refusal to make, not the fold's. A call that
//                                  reported none has no plan_limits member.
//                                  A limit names a call only when the call ended at its turn: a call that failed, was
//                                  stopped, timed out or lost its server is no limit, and its limit and delay figures
//                                  are dropped (the tokens it reported are kept). A limit with no reply and no error
//                                  is a failure whose words name the limit and the delay. A limit beside a reply, or beside
//                                  an auth error, names nothing. An error event with no text is "the CLI reported an
//                                  error". `outcome.exit_code`, when the call's process exited, makes a non-zero code a
//                                  failure ("CLI process failed with code N") unless an error or a limit names it first.
//                                  The reply text comes only from `reply` events, never from deltas; auth state comes
//                                  only from an `error` event's auth field; a call that read no `reply` is a
//                                  failure that quotes the stderr tail; an event name outside the list is ignored
//                                  with one warning per name. A call that ended "server_gone" fails with an error
//                                  that begins "server gone".
//                                  A `filtered` event is the provider's own filter stopping the turn ({text: the
//                                  provider's words, detail: its category and ids}); a vendor raises it only from the
//                                  CLI's own marker or its own error event that ends the turn, never from reply text.
//                                  A call that ended at its turn with one is no success: finish_reason "content_filter",
//                                  filter_words and filter_detail carry the event's text and detail, the error says the
//                                  provider's filter stopped the reply, and the reply that came before it stays as the
//                                  content (the cut text, never the answer).
//                                  A `reasoning` event is the model's thinking as the CLI showed it ({text}); a vendor
//                                  raises it only from its CLI's own reasoning, never from reply text. It is never the
//                                  reply: a call that ended at its turn with no reply ("empty") also holds `reasoning`,
//                                  the events' texts joined in order, when any came; every other answer holds none.
//                                  An `attachment_used` event ({id, used}) is what the vendor did with one native file of the
//                                  ask, by the id the ask gave it: used is native (the file read where the host staged it),
//                                  drawn (its drawn text segment used instead) or none. The answer then holds `attachments`,
//                                  the [{id, used}] of those events in order; an event with no string id or a word outside
//                                  the three is left out, and a call with none has no `attachments` member.

import * as library from "./facts.js";
import * as routes from "./routes.js";

/** The tools an init event listed that the vendor's table does not serve, already noted (each name once). */
const notedTools = new Set();

const KNOWN = [
  "init", "reply_delta", "reply", "tool_seen", "tool_unrun", "tool_done", "turn_end", "error", "limit", "usage", "refusal", "model",
  "permission", "plan_limits", "spawned", "filtered", "reasoning", "subagent_failed", "figures",
  "attachment_used", "wrote", "spend", "model_limits",
];

/** The event names already warned about, each cut to NAME_SHOWN bytes; at most NAMES_KEPT are remembered, so a plugin that
 *  invents a name in every event cannot grow the set without end (past the bound it is warned about no more). */
const warned = new Set();
const NAME_SHOWN = 64;
const NAMES_KEPT = 256;

function text(fields, key) {
  return typeof fields[key] === "string" ? fields[key] : "";
}

/** A whole number from @p fields, or -1 when the field is absent or is not a number. */
function whole(fields, key) {
  const value = fields[key];
  return typeof value === "number" && isFinite(value) && value >= 0 ? Math.floor(value) : -1;
}

/** Whether @p tool is a tool of Beethoven's own server as the vendor's facts name one (`served_tool.name`, a pattern over
 *  {server} and {tool}, with `mcp_server` the server): the table does not list such a tool, and the CLI lists it on purpose. */
function namesServedTool(tool) {
  const vendorFacts = library.readFacts();
  const form = vendorFacts && vendorFacts.served_tool;
  if (form === null || typeof form !== "object" || typeof form.name !== "string" || typeof vendorFacts.mcp_server !== "string") {
    return false;
  }
  const pattern = form.name.split("{server}").join(vendorFacts.mcp_server);
  const at = pattern.indexOf("{tool}");
  if (at < 0) {
    return false;
  }
  const head = pattern.slice(0, at);
  const tail = pattern.slice(at + "{tool}".length);
  return tool.length > head.length + tail.length && tool.startsWith(head) && tool.endsWith(tail);
}

/** Notes, once per name, the tools an init event lists that the vendor's table does not name: the CLI has them and
 *  Beethoven serves none of them. The call goes on. */
function noteUnservedTools(event) {
  if (!Array.isArray(event.tools)) {
    return;
  }
  for (const tool of event.tools) {
    if (typeof tool === "string" && library.ownToolEntry(tool) === undefined && !namesServedTool(tool) && !notedTools.has(tool) &&
        notedTools.size < NAMES_KEPT) {
      notedTools.add(tool);
      console.warn("cli_host: plugin " + library.pluginId() + ": the CLI lists the tool " + tool + ", which Beethoven does not serve");
    }
  }
}

/** Tells the relay of a tool_seen. Every native call the stream shows must have been decided at the hook; one that was not
 *  is detection, not prevention, and fails the call. A spawn is not a native call, so the relay hears nothing of it. The
 *  undecided step is kept by its call id until the fold ends: a later tool_unrun of the same call says the CLI never ran it. */
function tellToolSeen(event, run) {
  if (event.spawn === true) {
    return;
  }
  if (run.served.decided(event) === false) {
    run.undecided.push({ callId: text(event, "call_id"), tool: text(event, "tool") === "" ? "a tool" : text(event, "tool") });
  }
}

/** A tool step the CLI never ran (it could not read the call's name or arguments, so no hook fired): no undecided run. */
function tellToolUnrun(event, run) {
  const callId = text(event, "call_id");
  run.undecided = run.undecided.filter((step) => step.callId === "" || step.callId !== callId);
}

/** Notes the tools an init event lists that the vendor's table does not serve. */
function tellInit(event) {
  noteUnservedTools(event);
}

/** Tells the relay a tool call is over. */
function tellToolDone(event, run) {
  run.served.done(event);
}

/** What the fold tells the relay, by event name; used only when the caller gave a `served`. */
const TOLD = {
  tool_seen: tellToolSeen,
  tool_unrun: tellToolUnrun,
  init: tellInit,
  tool_done: tellToolDone,
};

/** Sets the answer's model to @p model when the event gave one. */
function keepModel(response, model) {
  if (model !== "") {
    response.model = model;
  }
}

function foldReply(event, run) {
  // Text that begins after a tool call starts the answer over: the words before the call were narration.
  if (run.afterTool) {
    run.response.content = "";
    run.afterTool = false;
  }
  run.response.content += text(event, "text");
  // A reply of no text is no reply: a turn whose answer is only blanks is an empty answer, however many reply events came (and one
  // that began the answer over after a tool call and said nothing has no answer left).
  run.replied = run.response.content.trim() !== "";
}

/** A tool call the coordinator made: the reply text that comes next replaces what was gathered, so the answer is the model's
 *  last message and a turn that ends on a tool call keeps its last text. A call of a subagent (an event that names a
 *  caller) is not the coordinator's own and leaves the coordinator's words alone. */
function foldToolSeen(event, run) {
  if (text(event, "caller") === "") {
    run.afterTool = true;
  }
}

function foldInit(event, run) {
  keepModel(run.response, text(event, "model"));
}

function foldModel(event, run) {
  keepModel(run.response, text(event, "name"));
}

/** Whether the CLI's error words @p said hold a phrase the facts name as the account's fault (auth_words). */
function saysAuthFault(said) {
  const lowered = said.toLowerCase();
  return library.authWords().some(function (phrase) {
    return lowered.indexOf(phrase) >= 0;
  });
}

function foldError(event, run) {
  // The vendor says the login is at fault (event.auth), or the CLI's own words hold a phrase the facts name for it: the
  // error reaches the person in the CLI's own sentence, whole, and is no failed connection.
  const auth = event.auth === true || saysAuthFault(text(event, "text"));
  // The CLI's own words for the error, kept as it gave them: the one text the facts' filter_stop pattern may read.
  run.errorText = auth ? "" : text(event, "text");
  run.response.error = text(event, "text");
  if (run.response.error === "") {
    run.response.error = "the CLI reported an error";
  }
  run.response.auth_required = auth;
  // The CLI's own words for a model that does not exist (the vendor marks the event `gone`): kept for the end body.
  if (event.gone === true) {
    run.gone = true;
  }
}

function foldLimit(event, run) {
  run.response.limit = text(event, "which");
  run.response.retry_after_s = whole(event, "retry_after_s");
  if (typeof event.resets_at === "number") {
    run.response.resets_at = Math.floor(event.resets_at);
  }
}

function foldPlanLimits(event, run) {
  run.response.plan_limits = event.windows;
}

function foldUsage(event, run) {
  run.response.prompt_tokens = whole(event, "input");
  run.response.cached_tokens = whole(event, "cached");
  run.response.cache_written_tokens = whole(event, "cache_written");
  run.response.completion_tokens = whole(event, "output");
  if (typeof event.cost_usd === "number") {
    run.response.cost_usd = event.cost_usd;
  }
}

/** What a turn says for the choice of keeping a conversation or starting afresh: the whole input of its last model call, and the lifetime its
 *  cache writes went to (0 when it wrote none). Never filed as usage. */
function foldModelLimits(event) {
  routes.noteLimits(event.model, event.context_window, event.max_output);
}

function foldFigures(event, run) {
  if (typeof event.kept_input_tokens === "number" && event.kept_input_tokens >= 0) {
    run.response.kept_input_tokens = event.kept_input_tokens;
  }
  if (typeof event.cache_lifetime_s === "number" && event.cache_lifetime_s > 0) {
    run.response.cache_lifetime_s = event.cache_lifetime_s;
  }
}

/** A turn that ended at its output limit finishes as "length"; any other finish the event names leaves the answer's own. */
function foldTurnEnd(event, run) {
  if (event.finish_reason === "length") {
    run.response.finish_reason = "length";
  }
}

/** The model's reasoning, as the CLI showed it: gathered in order, apart from the reply, and never part of it. Only a
 *  turn that ended with no reply hands it on. */
function foldReasoning(event, run) {
  run.reasoning += text(event, "text");
}

/** What the vendor did with one native file of the ask: kept in order for the answer's `attachments`. */
function foldAttachmentUsed(event, run) {
  if (typeof event.id !== "string" || event.id === "" || ["native", "drawn", "none"].indexOf(event.used) < 0) {
    return;
  }
  run.attachments.push({ id: event.id, used: event.used });
}

/** The provider's own filter stopped the turn: its words and detail are kept for the end (the last one wins). */
function foldFiltered(event, run) {
  run.filtered = { words: text(event, "text"), detail: text(event, "detail") };
}

/** The first group @p pattern takes from @p said, or "" when it takes none or does not compile. */
function captured(pattern, said) {
  if (typeof pattern !== "string" || pattern === "") {
    return "";
  }
  let found = null;
  try {
    found = new RegExp(pattern).exec(said);
  } catch (failure) {
    console.warn("cli_host: plugin " + library.pluginId() + ": the filter_stop pattern " + pattern + " does not compile: " +
                 String(failure));
    return "";
  }
  return found !== null && typeof found[1] === "string" ? found[1] : "";
}

/** The fall-back for a CLI whose stream carries no structured marker: the CLI's own error event that ended the turn,
 *  @p said, read against the vendor's facts (cli.json filter_stop: error_pattern, and the category_pattern,
 *  request_id_pattern and message_id_pattern that take its category and ids). Only that error text is ever read here:
 *  never a reply, a reasoning delta, a tool result or a brief, so a conversation that quotes the message stays one.
 *  Answers {words, detail} (the message's first line, and the category and ids), or null when it is no filter stop. */
function filterFromError(said) {
  if (said === "") {
    return null;
  }
  let known = null;
  try {
    known = library.readFacts();
  } catch (failure) {
    console.warn("cli_host: plugin " + library.pluginId() + ": the facts could not be read for the filter stop: " +
                 String(failure && failure.error));
    return null;
  }
  const block = known !== null && typeof known === "object" && known.filter_stop !== null &&
                typeof known.filter_stop === "object" ? known.filter_stop : null;
  if (block === null || typeof block.error_pattern !== "string" || block.error_pattern === "") {
    return null;
  }
  let flagged = false;
  try {
    flagged = new RegExp(block.error_pattern).test(said);
  } catch (failure) {
    console.warn("cli_host: plugin " + library.pluginId() + ": the filter_stop error_pattern does not compile: " +
                 String(failure));
    return null;
  }
  if (!flagged) {
    return null;
  }
  const parts = [];
  for (const named of [["category", block.category_pattern], ["request_id", block.request_id_pattern],
                       ["message_id", block.message_id_pattern]]) {
    const value = captured(named[1], said);
    if (value !== "") {
      parts.push(named[0] + "=" + value);
    }
  }
  return { words: said.split("\n")[0].trim(), detail: parts.join("; ") };
}

/** How each event name that changes the answer folds into it; the other known names change nothing. */
const FOLDED = {
  filtered: foldFiltered,
  reply: foldReply,
  reasoning: foldReasoning,
  tool_seen: foldToolSeen,
  init: foldInit,
  model: foldModel,
  error: foldError,
  limit: foldLimit,
  plan_limits: foldPlanLimits,
  usage: foldUsage,
  model_limits: foldModelLimits,
  figures: foldFigures,
  attachment_used: foldAttachmentUsed,
  turn_end: foldTurnEnd,
};

export function fold(events, outcome, facts, served) {
  const response = {
    content: "",
    finish_reason: "stop",
    error: "",
    auth_required: false,
    model: "",
    prompt_tokens: -1,
    completion_tokens: -1,
    cached_tokens: -1,
    cache_written_tokens: -1,
    cost_usd: null,
    limit: "",
    retry_after_s: -1,
    resets_at: null,
    kept_input_tokens: -1,
    cache_lifetime_s: 0,
  };
  // What the handlers above keep as they go: the answer, whether a reply came, and the tool steps no hook decided that the
  // CLI did not say it never ran.
  const run = { response: response, served: served, replied: false, afterTool: false, undecided: [], filtered: null,
                errorText: "", reasoning: "", gone: false, attachments: [] };
  for (const event of events) {
    if (event === null || typeof event !== "object" || typeof event.name !== "string") {
      continue;
    }
    if (KNOWN.indexOf(event.name) < 0) {
      const shown = event.name.length > NAME_SHOWN ? event.name.slice(0, NAME_SHOWN) + "..." : event.name;
      if (warned.size < NAMES_KEPT && !warned.has(shown)) {
        warned.add(shown);
        console.warn("cli_host: an event named '" + shown + "' is not one the library knows; ignored");
      }
      continue;
    }
    // The relay is told of the event first (when the caller gave a `served`), then the answer folds it.
    if (served !== undefined && Object.prototype.hasOwnProperty.call(TOLD, event.name)) {
      TOLD[event.name](event, run);
    }
    if (Object.prototype.hasOwnProperty.call(FOLDED, event.name)) {
      FOLDED[event.name](event, run);
    }
  }

  // A CLI with no structured marker reports a filter stop as its own error that ends the turn: that error text alone is
  // read against the vendor's filter_stop pattern.
  if (run.filtered === null && outcome.end === "turn_end" && run.errorText !== "") {
    run.filtered = filterFromError(run.errorText);
  }
  const tail = outcome.stderr_tail === undefined || outcome.stderr_tail === "" ? "" : " (stderr: " + outcome.stderr_tail + ")";
  // A limit names the call only when the call ended at its turn with no reply and no auth error: a limit the CLI reported
  // beside a reply, or a call that failed otherwise, is no limit of the call.
  const replied = run.replied;
  // The first tool step no hook decided and the CLI ran: said at once, and the call fails on it.
  const undecidedTool = run.undecided.length > 0 ? run.undecided[0].tool : "";
  if (undecidedTool !== "") {
    console.error("ALERT: cli plugin " + library.pluginId() + ": the CLI ran " + undecidedTool + " without Beethoven deciding it");
  }
  if (outcome.end !== "turn_end" || replied || response.auth_required || run.filtered !== null) {
    response.limit = "";
    response.retry_after_s = -1;
    response.resets_at = null;
  }
  if (undecidedTool !== "") {
    response.error = "cli plugin " + library.pluginId() + ": the CLI ran " + undecidedTool + " without Beethoven deciding it";
    response.finish_reason = "error";
  } else if (outcome.end === "server_gone") {
    response.error = outcome.error + tail;
    response.finish_reason = "error";
  } else if (outcome.end === "stopped") {
    response.error = "stopped";
    response.finish_reason = "stopped";
  } else if (outcome.end === "timeout") {
    response.error = outcome.error;
    response.finish_reason = "timeout";
  } else if (outcome.end === "failed") {
    response.error = outcome.error + tail;
    response.finish_reason = "error";
    // The library's own refusal of how the call was put together: the host takes it for no failure of the model.
    if (outcome.refused === true) {
      response.refused = true;
    }
  } else if (run.filtered !== null) {
    // The provider's own filter stopped the turn: no success, never a failed connection, and the reply so far is the
    // cut text the host keeps beside the stop.
    response.finish_reason = "content_filter";
    response.filter_words = run.filtered.words;
    response.filter_detail = run.filtered.detail;
    response.error = "the provider's filter stopped the reply" + (run.filtered.words === "" ? "" : ": " + run.filtered.words);
    response.auth_required = false;
  } else if (response.error !== "") {
    response.finish_reason = "error";
    // A model the CLI says does not exist: the host takes the route off for the run. Only a call that ended on that error says so.
    if (run.gone) {
      response.gone = true;
    }
  } else if (!replied && response.limit !== "") {
    const wait = response.retry_after_s >= 0 ? "; retry in " + response.retry_after_s + " s" : "";
    response.error = "the CLI hit its " + response.limit + " limit" + wait + tail;
    response.finish_reason = "error";
  } else if (typeof outcome.exit_code === "number" && outcome.exit_code !== 0) {
    response.error = "CLI process failed with code " + outcome.exit_code + tail;
    response.finish_reason = "error";
  } else if (!replied) {
    // The turn reached the model and came back with nothing to say: an empty answer, not an error of the CLI.
    response.error = "cli plugin " + library.pluginId() + " gave no text: the CLI ended its turn with no reply" + tail;
    // The evidence beside the error: the last lines the CLI printed, so the cause reads at WARN, below trace.
    console.warn("cli_host: " + library.pluginId() + " gave no text; the last lines the CLI printed:\n" + (outcome.stream_tail || "(none)"));
    response.finish_reason = "empty";
    // The reasoning the turn showed, whole: Beethoven reads a call written in it, or tells the model its reply held only
    // its reasoning. A CLI that shows no reasoning hands on none, and its empty turn is told so all the same.
    if (run.reasoning !== "") {
      response.reasoning = run.reasoning;
    }
  }
  if (run.attachments.length > 0) {
    response.attachments = run.attachments;
  }
  return response;
}
