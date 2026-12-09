// The library's reading of the events a CLI's stream carries: what a turn without a reply, an error, a limit, a filter stop, a
// reasoning item or a plan report comes to, and what reaches the response (cost, tokens, the limit and its reset).
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads the shared vendor, posts one call, plays the CLI's server on the scripted child and reads the answer's body.
// A case that reads the engine's WARN lines asks for the log (options.logs) and counts them with warned().

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn } from "./cli_server.mjs";

/** An event of the call @p call: @p name and @p fields. */
const eventOf = (call, name, fields = {}) => ({ ...fields, name, call });

/** Runs a vendor of the shared fixture (or @p options.vendor), sends the call @p ask and answers it with the events @p make
 *  builds for its id (one stdout line); answers { body, usage } (the response's body, the usage reports). @p options:
 *  stderr (text printed first), exit (code the process exits with afterwards), ask, skip (calls the process already holds). */
async function answeredWith(make, options = {}) {
  const vendor = await loadVendor(options.vendor ?? "hosted_echo_shared", { edit: options.edit });
  try {
    const { engine } = vendor;
    const ask = options.ask ?? "ask";
    if (options.logs) engine.logStart(options.logs === true ? undefined : options.logs);
    const call = engine.post(turn(vendor, ask));
    const child = await engine.nextSpawn();
    const process = server(child);
    const id = await process.awaitCall(ask);
    if (options.stderr) process.printStderr(options.stderr);
    process.say(make(id));
    if (options.exit !== undefined) process.exit(options.exit);
    const answered = await call.catch((failure) => failure);
    if (options.after) await options.after(engine);
    return { body: answered.body ?? {}, engine, logs: options.logs ? await engine.logTake() : [] };
  } finally {
    vendor.engine.stop();
  }
}

/** The facts of hosted_echo with only the text mode proven. */
const textModeOnly = (facts) => {
  for (const [name, mode] of Object.entries(facts.modes)) mode.served = name === "text" ? "proven" : "unproven";
};

/** How many of the log lines @p logs are WARN lines holding @p text. */
const warned = (logs, text) => logs.filter((line) => line.includes("[WARN ") && line.includes(text)).length;

/** Whether a body is a success: it ended with neither an error nor an empty or filtered end. */
const failed = (body) => ["error", "empty", "content_filter"].includes(body.finish_reason);

// A call whose stream carried no reply event is a failure, and it quotes the stderr tail; the raw stream never becomes the
// reply. The case is a program that ended: it runs on the text mode, whose call ends with the program's exit.
test("CliHostEvents.NoReplyIsAFailure", async () => {
  const vendor = await loadVendor("hosted_echo", { edit: textModeOnly });
  try {
    const call = vendor.engine.post(turn(vendor, "ask"));
    const child = await vendor.engine.nextSpawn();
    const process = server(child);
    process.printStderr("the cli said: no such model\n");
    process.say([{ name: "init" }, { name: "turn_end" }]);
    process.exit(0);
    const body = (await call.catch((failure) => failure)).body;
    assert.ok(failed(body));
    assert.ok(body.error.includes("no such model"), `the stderr tail was not quoted: ${body.error}`);
    assert.equal(body.content, "", "the raw stream became the reply");
  } finally {
    vendor.engine.stop();
  }
});

// A turn the CLI ended with no reply, no error, no limit and a clean exit is an empty answer, and the response says so by its
// finish reason; it is not an error of the CLI or the connection, which the finish reason "error" names.
test("CliHostEvents.ATurnThatEndsWithNoReplyIsAnEmptyAnswerNotAnError", async () => {
  const { body } = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "turn_end")]);
  assert.equal(body.content, "");
  assert.equal(body.finish_reason, "empty", `an answer of nothing was filed as: ${body.finish_reason}`);
});

// A turn that ended with reasoning and no reply is still an empty answer, and it hands its reasoning on whole, in order.
test("CliHostEvents.ATurnWithOnlyReasoningIsAnEmptyAnswerThatHandsOnItsReasoning", async () => {
  const { body } = await answeredWith((id) => [
    eventOf(id, "init"), eventOf(id, "reasoning", { text: "Let me also read moves.js.\n" }),
    eventOf(id, "reasoning", { text: "{\"tool\": \"read_file\", \"arguments\": {\"path\": \"engine/moves.js\"}}" }), eventOf(id, "turn_end"),
  ]);
  assert.equal(body.finish_reason, "empty", body.error);
  assert.equal(body.content, "", "the reasoning became the reply");
  assert.equal(body.reasoning, "Let me also read moves.js.\n{\"tool\": \"read_file\", \"arguments\": {\"path\": \"engine/moves.js\"}}",
    "the turn's reasoning was not handed on whole");
});

// A turn that replied keeps its reasoning out of the response.
test("CliHostEvents.ATurnThatRepliedHandsOnNoReasoning", async () => {
  const { body } = await answeredWith((id) => [
    eventOf(id, "init"), eventOf(id, "reasoning", { text: "Let me think." }), eventOf(id, "reply", { text: "fine" }), eventOf(id, "turn_end"),
  ]);
  assert.ok(!failed(body), body.error);
  assert.equal(body.content, "fine", "the reasoning joined the reply");
  assert.ok(!body.reasoning, `a turn that replied handed on its reasoning: ${body.reasoning}`);
});

// Words in a reply that look like an auth failure are text: the call succeeds, carries them back, and is not marked for login.
test("CliHostEvents.AuthWordsInTheReplyAreText", async () => {
  const text = "add a 401 Unauthorized response to the handler";
  const { body } = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "reply", { text }), eventOf(id, "turn_end")]);
  assert.equal(body.auth_required, false);
  assert.ok(!failed(body), body.error);
  assert.equal(body.content, text);
});

// The reply is the reply events and nothing else: the deltas of a reply being typed are not text.
test("CliHostEvents.TheReplyComesOnlyFromReplyEvents_ADeltaIsNotPartOfTheReply", async () => {
  const { body } = await answeredWith((id) => [
    eventOf(id, "reply_delta", { text: "par" }), eventOf(id, "reply_delta", { text: "tial" }), eventOf(id, "reply", { text: "whole" }), eventOf(id, "turn_end"),
  ]);
  assert.ok(!failed(body), body.error);
  assert.equal(body.content, "whole", "a delta became part of the reply");
});

test("CliHostEvents.TheReplyComesOnlyFromReplyEvents_DeltasAloneAreNoReply", async () => {
  const { body } = await answeredWith((id) => [eventOf(id, "reply_delta", { text: "par" }), eventOf(id, "turn_end")]);
  assert.ok(failed(body));
  assert.equal(body.content, "", "a delta became the reply");
});

// An error event marked auth reaches the response as the marker the login offer reads; an error that is not an auth failure
// leaves the marker off.
test("CliHostEvents.AuthErrorIsMarkedForTheLoginOffer_AnAuthErrorIsMarked", async () => {
  const { body } = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "error", { text: "please sign in", auth: true }), eventOf(id, "turn_end")]);
  assert.ok(failed(body));
  assert.equal(body.auth_required, true, `an error event with auth must reach the response: ${body.error}`);
});

test("CliHostEvents.AuthErrorIsMarkedForTheLoginOffer_AnOverloadIsNotAnAuthError", async () => {
  const { body } = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "error", { text: "model overloaded" }), eventOf(id, "turn_end")]);
  assert.ok(failed(body));
  assert.equal(body.auth_required, false);
});

// An init event that lists tools does not fail the call: the call goes on to its reply.
test("CliHostEvents.AListedInitToolPasses", async () => {
  const { body } = await answeredWith((id) => [eventOf(id, "init", { tools: ["Spawn"] }), eventOf(id, "reply", { text: "ok" }), eventOf(id, "turn_end")]);
  assert.ok(!failed(body), body.error);
  assert.equal(body.content, "ok");
});

// A call's cost, its token figures and the reset time of a limit reach the response with the figures the stream gave.
test("CliHostEvents.CostAndTokensReachTheResponse", async () => {
  const { body } = await answeredWith((id) => [
    eventOf(id, "init"), eventOf(id, "usage", { input: 100, cached: 20, output: 30, cost_usd: 0.25 }), eventOf(id, "reply", { text: "ok" }), eventOf(id, "turn_end"),
  ]);
  assert.ok(!failed(body), body.error);
  assert.equal(body.cost_usd, 0.25);
  assert.equal(body.prompt_tokens, 100);
  assert.equal(body.cached_tokens, 20);
  assert.equal(body.completion_tokens, 30);
});

// A usage limit ends a call as a failure marked usage, with the retry delay and the reset time the event gave.
test("CliHostEvents.AUsageLimitIsAFailureMarkedWithItsReset", async () => {
  const { body } = await answeredWith((id) => [
    eventOf(id, "init"), eventOf(id, "limit", { which: "usage", retry_after_s: 120, resets_at: 1792690800 }),
    eventOf(id, "error", { text: "usage limit reached" }), eventOf(id, "turn_end"),
  ]);
  assert.ok(failed(body));
  assert.equal(body.limit, "usage");
  assert.equal(body.retry_after_s, 120);
  assert.equal(body.resets_at, 1792690800);
});

// A limit with no reply and no error is named just as one with them, and a limit that gave no delay and no reset leaves both empty.
test("CliHostEvents.ALimitWithNothingElseIsNamedAndLeavesItsFiguresEmpty", async () => {
  const { body } = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "limit", { which: "rate" }), eventOf(id, "turn_end")]);
  assert.ok(failed(body));
  assert.equal(body.limit, "rate");
  assert.equal(body.retry_after_s, undefined);
  assert.equal(body.resets_at, undefined);
});

// A limit with no reply is a failure whose words name the limit and the delay the event gave.
test("CliHostEvents.LimitWithNoReplyNamesTheLimit", async () => {
  const { body } = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "limit", { which: "rate", retry_after_s: 30 }), eventOf(id, "turn_end")]);
  assert.ok(failed(body));
  assert.ok(body.error.includes("rate"), body.error);
  assert.ok(body.error.includes("30"), body.error);
});

// A call the limit ended (no reply, a limit) names the limit and keeps the tokens it reported.
test("CliHostEvents.ACallTheLimitEndedNamesTheLimit", async () => {
  const { body } = await answeredWith((id) => [
    eventOf(id, "init"), eventOf(id, "limit", { which: "usage" }), eventOf(id, "usage", { input: 120, cached: 20, output: 30 }), eventOf(id, "turn_end"),
  ]);
  assert.ok(failed(body));
  assert.equal(body.limit, "usage");
  assert.equal(body.prompt_tokens, 120);
});

// A call that failed for a reason other than a limit does not carry the limit the CLI waited out earlier: it is a plain failure,
// and it keeps the tokens it reported.
test("CliHostEvents.AFailureThatIsNoLimitCarriesNoLimitAndKeepsItsTokens", async () => {
  const { body } = await answeredWith((id) => [
    eventOf(id, "init"), eventOf(id, "limit", { which: "rate" }), eventOf(id, "usage", { input: 120, cached: 20, output: 30 }), eventOf(id, "reply", { text: "a partial reply" }),
  ], { exit: 1 });
  assert.ok(failed(body));
  assert.equal(body.limit, "", `a crash was blamed on the limit: ${body.limit}`);
  assert.equal(body.prompt_tokens, 120);
  assert.equal(body.completion_tokens, 30);
  assert.equal(body.cached_tokens, 20);
});

// A limit the CLI reports beside a reply that came is an account of its state, not the end of the call.
test("CliHostEvents.ALimitReportedBesideAReplyIsNoLimitOfTheCall", async () => {
  const { body } = await answeredWith((id) => [
    eventOf(id, "init"), eventOf(id, "limit", { which: "rate", retry_after_s: 30, resets_at: 1792690800 }), eventOf(id, "reply", { text: "fine" }), eventOf(id, "turn_end"),
  ]);
  assert.ok(!failed(body), body.error);
  assert.equal(body.content, "fine");
  assert.equal(body.limit, "", `a call that replied was marked limited: ${body.limit}`);
  assert.equal(body.retry_after_s, undefined);
  assert.equal(body.resets_at, undefined);
});

// An error event that carries no text is still an error, and the call says so in words.
test("CliHostEvents.AnErrorEventWithNoTextIsNamedAnError", async () => {
  const { body } = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "error"), eventOf(id, "turn_end")]);
  assert.ok(failed(body));
  assert.ok(body.error.includes("the CLI reported an error"), body.error);
});

// A process of the text mode that printed a reply and then exited with a failure code is a failed call: the reply is not trusted.
test("CliHostEvents.ATextModeProcessThatRepliedAndExitedWithAFailureCodeFailed", async () => {
  const vendor = await loadVendor("hosted_echo", { edit: textModeOnly });
  try {
    const call = vendor.engine.post(turn(vendor, "ask"));
    const process = server(await vendor.engine.nextSpawn());
    process.say([{ name: "reply", text: "a partial answer" }, { name: "turn_end" }]);
    process.exit(1);
    const body = (await call.catch((failure) => failure)).body;
    assert.ok(failed(body), `a crash after a partial reply was taken for an answer: ${body.content}`);
    assert.ok(body.error.includes("code 1"), body.error);
  } finally {
    vendor.engine.stop();
  }
});

// A model that narrates, makes a tool call and then answers has the answer as its reply: the words before the tool call are not part.
test("CliHostEvents.TheReplyIsTheTextAfterTheLastToolCall", async () => {
  const { body } = await answeredWith((id) => [
    eventOf(id, "reply", { text: "Simple Fix" }), eventOf(id, "tool_seen", { tool: "Spawn", spawn: true, call_id: "sub-1" }),
    eventOf(id, "tool_done", { call_id: "sub-1" }), eventOf(id, "reply", { text: "Small" }), eventOf(id, "turn_end"),
  ]);
  assert.equal(body.content, "Small", "the narration before the tool call joined the answer");
});

// A reply the provider's own filter stopped: the call is no success, its finish reason is the word every client uses for a filter
// stop, the reply that came before it is kept as the cut text, and the event's text is the provider's words.
test("CliHostEvents.AFilteredEventIsAFilterStopThatKeepsTheTextBeforeIt", async () => {
  const { body } = await answeredWith((id) => [
    eventOf(id, "init"), eventOf(id, "reply", { text: "the start of" }), eventOf(id, "filtered", { text: "flagged by the provider's safety system" }), eventOf(id, "turn_end"),
  ]);
  assert.equal(body.finish_reason, "content_filter");
  assert.equal(body.content, "the start of", "the text before the stop was lost");
  assert.equal(body.filter_words, "flagged by the provider's safety system");
});

// The library's one event for the model's reasoning is one it knows, so nothing warns about it.
test("CliHostEvents.TheReasoningEventIsKnownAndWarnsOfNothing", async () => {
  const { logs } = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "reasoning", { text: "Hm." }), eventOf(id, "turn_end")], { logs: true });
  assert.equal(warned(logs, "'reasoning'"), 0, "the library does not know its own event");
});

// The filtered event is one the library knows, so nothing warns about it.
test("CliHostEvents.TheFilteredEventIsKnownAndWarnsOfNothing", async () => {
  const { logs } = await answeredWith((id) => [eventOf(id, "reply", { text: "x" }), eventOf(id, "filtered", { text: "flagged" }), eventOf(id, "turn_end")], { logs: true });
  assert.equal(warned(logs, "'filtered'"), 0, "the library does not know its own event");
});

// An event name outside the list is ignored, the reply after it is read, and the library warns once for the name however often
// it comes, in one call or across calls.
test("CliHostEvents.UnknownEventWarnsOnce", async () => {
  const vendor = await loadVendor("hosted_echo_shared");
  try {
    const { engine } = vendor;
    engine.logStart();
    let process;
    for (const [index, ask] of ["first", "second"].entries()) {
      const call = engine.post(turn(vendor, ask));
      // Both calls ride the one process.
      process = index === 0 ? server(await engine.nextSpawn()) : process;
      const id = await process.awaitCall(ask);
      const strange = eventOf(id, "frobnicate_once_only", { text: "x" });
      process.say([strange, strange, eventOf(id, "reply", { text: "fine" }), eventOf(id, "turn_end")]);
      assert.equal((await call).body.content, "fine");
    }
    assert.equal(warned(await engine.logTake(), "frobnicate_once_only"), 1);
  } finally {
    vendor.engine.stop();
  }
});

// An event name too long to print is cut when the library warns about it, so a plugin that invents names cannot fill the log.
test("CliHostEvents.ALongUnknownEventNameIsCutInTheWarning", async () => {
  const name = "q".repeat(300);
  const { body, logs } = await answeredWith((id) => [eventOf(id, name), eventOf(id, "reply", { text: "fine" }), eventOf(id, "turn_end")], { logs: true });
  assert.ok(!failed(body), body.error);
  assert.ok(warned(logs, "q".repeat(32)) >= 1, "the unknown name was not warned about");
  assert.ok(!logs.some((line) => line.includes("q".repeat(65))), "the whole name was printed");
});

// The names the library remembers having warned about are bounded: a plugin that invents a new name in every event is warned
// about for the first 256 and then left in peace.
test("CliHostEvents.TheUnknownEventNamesWarnedAboutAreBounded", async () => {
  const { body, logs } = await answeredWith((id) => [
    ...Array.from({ length: 300 }, (_, i) => eventOf(id, `evt_${i}`)), eventOf(id, "reply", { text: "fine" }), eventOf(id, "turn_end"),
  ], { logs: true });
  assert.ok(!failed(body), body.error);
  const count = warned(logs, "evt_");
  assert.ok(count >= 1 && count <= 256, `the set of names warned about grew past its bound: ${count}`);
});

// A plan report in the stream is handed on in the response whole, with every window it listed, while the call's own cost and
// tokens ride the response beside it. (Whether the host's usage sink takes it is the host's reading of the response, and a
// report with a field of the wrong type is refused there: those are cases of the host's client, not of the library.)
test("CliHostEvents.PlanLimitsAndCostChecked", async () => {
  const windows = [{ label: "primary", used_fraction: 0.5, resets_at: 1792690800 }, { label: "weekly", used: 40, cap: 100 }];
  const { body } = await answeredWith((id) => [
    eventOf(id, "init"), eventOf(id, "usage", { input: 100, cached: 20, output: 30, cost_usd: 0.25 }), eventOf(id, "plan_limits", { windows }),
    eventOf(id, "reply", { text: "ok" }), eventOf(id, "turn_end"),
  ]);
  assert.ok(!failed(body), body.error);
  assert.equal(body.cost_usd, 0.25);
  assert.equal(body.prompt_tokens, 100);
  assert.equal(body.cached_tokens, 20);
  assert.deepEqual(body.plan_limits, windows);
});

// A reply event whose text is empty is no reply: a turn that gave no text is an empty answer, however many reply events came, and
// the error names the plugin and says it gave no text. (Claude Code's turn of a subagent ended so: content "", finish_reason "stop",
// no error, and the chain took it for an answer.)
test("CliHostEvents.AReplyOfNoTextIsAnEmptyAnswerThatNamesThePlugin", async () => {
  const { body } = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "reply", { text: "" }), eventOf(id, "turn_end")]);
  assert.equal(body.content, "");
  assert.equal(body.finish_reason, "empty", `a turn with no text was filed as: ${body.finish_reason}`);
  assert.ok(body.error.includes("gave no text"), `the error did not say the plugin gave no text: ${body.error}`);
  assert.ok(body.error.includes("cli plugin"), `the error did not name the plugin: ${body.error}`);
});

// Blank text is no text either.
test("CliHostEvents.AReplyOfOnlyBlankSpaceIsAnEmptyAnswer", async () => {
  const { body } = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "reply", { text: " \n\t" }), eventOf(id, "turn_end")]);
  assert.equal(body.finish_reason, "empty", `a blank reply was filed as: ${body.finish_reason}`);
});

// A tool call, then a reply of no text, is an empty answer: the call began the answer over, and nothing followed it.
test("CliHostEvents.AToolCallThenAReplyOfNoTextIsAnEmptyAnswer", async () => {
  const { body } = await answeredWith((id) => [
    eventOf(id, "init"), eventOf(id, "reply", { text: "Let me look." }),
    eventOf(id, "tool_seen", { call_id: "c1", tool: "Read", caller: "" }), eventOf(id, "tool_unrun", { call_id: "c1" }),
    eventOf(id, "reply", { text: "" }), eventOf(id, "turn_end"),
  ]);
  assert.equal(body.finish_reason, "empty", `the turn that ended on nothing was filed as: ${body.finish_reason}`);
  assert.equal(body.content, "");
});

// A pin: a reply with text still answers.
test("CliHostEvents.AReplyWithTextStillAnswers", async () => {
  const { body } = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "reply", { text: "hello" }), eventOf(id, "turn_end")]);
  assert.equal(body.finish_reason, "stop");
  assert.equal(body.content, "hello");
});

// Every line the CLI's process prints is logged raw at TRACE, stdout and stderr both, so a turn that came back empty shows the stream it
// was read from. (The plugin runner's log has no trace level and files these lines at DEBUG.)
test("CliHostEvents.EveryLineTheCliPrintsIsLoggedRaw", async () => {
  const { logs } = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "reply", { text: "RAWMARK-7" }), eventOf(id, "turn_end")],
    { logs: "trace", stderr: "STDERRMARK-9\n" });
  const raw = logs.filter((line) => line.includes("RAWMARK-7") && line.includes("stdout"));
  assert.ok(raw.length >= 1, `the stdout line was not logged raw:\n${logs.join("\n")}`);
  assert.ok(logs.some((line) => line.includes("STDERRMARK-9") && line.includes("stderr")), `the stderr line was not logged raw:\n${logs.join("\n")}`);
});


// A CLI's own words for a model that does not exist reach the end body as `gone`: the route is taken off for the run, where a plain failure only cools it.
test("CliHostEvents.AnErrorEventsGoneReachesTheTurnEnd", async () => {
  const { body } = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "error", { text: "model not found: made-up", gone: true }), eventOf(id, "turn_end")]);
  assert.ok(failed(body));
  assert.equal(body.gone, true, `an error event with gone must reach the end body: ${JSON.stringify(body)}`);
  assert.ok(body.error.includes("model not found"), body.error);
});

// An error that is no "no such model" carries no `gone` member at all, and neither does a call that did not fail.
test("CliHostEvents.AnErrorWithoutGoneAndASuccessCarryNoGoneMember", async () => {
  const failing = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "error", { text: "model overloaded" }), eventOf(id, "turn_end")]);
  assert.ok(failed(failing.body));
  assert.equal(Object.prototype.hasOwnProperty.call(failing.body, "gone"), false, `a plain failure carried gone: ${JSON.stringify(failing.body)}`);
  const fine = await answeredWith((id) => [eventOf(id, "init"), eventOf(id, "reply", { text: "hello" }), eventOf(id, "turn_end")]);
  assert.equal(Object.prototype.hasOwnProperty.call(fine.body, "gone"), false, `a success carried gone: ${JSON.stringify(fine.body)}`);
});
