// The library's one reader and writer of the Agent Client Protocol (lib/acp.js), played against a scripted peer once for each
// product's `acp` block: what a vendor says in its cli.json is what the reader does.
// SPDX-License-Identifier: Apache-2.0
//
// The module under test is a library module, so each case runs a script in the plugin's module world that imports it; the block
// it is given is the committed cli.json of the vendor the case runs for, and the peer is a list of messages the case writes.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, vendorFacts } from "./cli_server.mjs";

const PRODUCTS = ["opencode_cli", "grok_cli", "copilot_cli"];

/** The `acp` block of the committed cli.json of @p vendor. */
function blockOf(vendor) {
  const block = vendorFacts(vendor).acp;
  assert.ok(block && typeof block === "object", `${vendor} has no acp block`);
  return block;
}

/** Runs @p body as a module after `import * as acp from "plugin:cli_host/lib/acp.js"`, with `block` bound to @p block and
 *  `run(state, messages, learned)` reading each message of a scripted peer in turn (the state carried, the events and requests
 *  gathered). The body leaves its answer in globalThis.bvnCase as JSON. Answers { said, logged } (the module's answer, the log
 *  lines it wrote). */
async function play(block, body) {
  const source = `
import * as acp from "plugin:cli_host/lib/acp.js";
const block = ${JSON.stringify(block)};
function run(state, messages, learned) {
  const events = [];
  const rpc = [];
  for (const message of messages) {
    const read = acp.readMessage(state, message, learned, block, {});
    state = read.state;
    for (const event of read.events) events.push(event);
    for (const request of read.rpc) rpc.push(request);
  }
  return { state, events, rpc };
}
${body}`;
  const vendor = await loadVendor("hosted_echo_shared");
  try {
    vendor.engine.logStart();
    const answer = await vendor.engine.script(source);
    assert.equal(answer.error, undefined, answer.error);
    return { said: answer.value, logged: await vendor.engine.logTake() };
  } finally {
    vendor.engine.stop();
  }
}

/** The answer to a session/new request that names the session "S1" and lists its model in both forms a CLI lists it. */
const SESSION_ANSWER = `
const answer = (call) => ({ tag: block.tags.new + call, result: { sessionId: "S1",
  configOptions: [{ id: "model", currentValue: "m1", options: [{ value: "m1" }, { value: "m2" }] },
                  { id: "reasoning_effort", options: [{ value: "high" }] }],
  models: { currentModelId: "m1", availableModels: [{ modelId: "m1" }, { modelId: "m2" }] } } });
const fresh = (extra) => ({ sessions: {}, pending: { c1: Object.assign({ text: "go", model: "", server: "", tools: [] }, extra) } });
`;

/** One case, a subtest for each product's block. */
const eachProduct = (name, body) => {
  test(`CliHostAcp.${name}`, async (t) => {
    for (const product of PRODUCTS) await t.test(product, () => body(product));
  });
};

// A request for permission is answered by the options the block names: the allow and the reject option are the ones the request
// lists under those names, and a request that lists none leaves the member out or gives an empty id, as the block says.
eachProduct("APermissionIsOfferedByTheOptionIdsOfTheBlock", async (product) => {
  const block = blockOf(product);
  const { said } = await play(block, `${SESSION_ANSWER}
const request = (options) => ({ id: 1, method: "session/request_permission", params: { sessionId: "S1",
  toolCall: { toolCallId: "T1", title: "read" }, options } });
const ids = [{ optionId: block.permission.allow, kind: block.permission.allow },
             { optionId: block.permission.reject, kind: block.permission.reject }];
const named = run(fresh({}), [answer("c1"), request(ids)]);
const none = run(fresh({}), [answer("c1"), request([{ optionId: "other" }])]);
globalThis.bvnCase = JSON.stringify({ named: named.events[named.events.length - 1], none: none.events[none.events.length - 1] });
`);
  assert.equal(said.named.name, "permission");
  assert.equal(said.named.call, "c1");
  assert.equal(said.named.allow_option, block.permission.allow);
  assert.equal(said.named.reject_option, block.permission.reject);
  if (block.permission.when_unlisted === "empty") {
    assert.equal(said.none.allow_option, "", "an option the request does not list is not an empty id");
    assert.equal(said.none.reject_option, "");
  } else {
    assert.ok(!("allow_option" in said.none), "an option the request does not list is offered");
    assert.ok(!("reject_option" in said.none));
  }
});

// A session's updates are read into events: a message chunk is a reply delta, a tool call is seen once and done when its update
// says so, a thought is a heartbeat, and text after a tool call starts the reply over.
eachProduct("EachUpdateOfASessionIsRead", async (product) => {
  const block = blockOf(product);
  const { said } = await play(block, `${SESSION_ANSWER}
const update = (u) => ({ method: "session/update", params: { sessionId: "S1", update: u } });
const said = run(fresh({}), [answer("c1"),
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before " } }),
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hm" } }),
  update({ sessionUpdate: "tool_call", toolCallId: "T1", title: "read" }),
  update({ sessionUpdate: "tool_call", toolCallId: "T1", title: "read" }),
  update({ sessionUpdate: "tool_call_update", toolCallId: "T1", status: "in_progress" }),
  update({ sessionUpdate: "tool_call_update", toolCallId: "T1", status: "completed" }),
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after" } }),
  update({ sessionUpdate: "unheard_of" })]);
globalThis.bvnCase = JSON.stringify({ events: said.events.map((e) => e.name), reply: said.state.sessions.S1.reply,
                                      tool: said.events.find((e) => e.name === "tool_seen") });
`);
  assert.deepEqual(said.events, ["init", "reply_delta", "heartbeat", "tool_seen", "tool_done", "reply_delta"], "a session's updates are not read as the block says");
  assert.equal(said.reply, "after", "the text after a tool call did not start the reply over");
  assert.equal(said.tool.tool, "read");
  // The step is paired as the block says: by its own id, or by the session's call with no id.
  const bySession = block.tool_seen.pairing === "session_call";
  assert.equal(said.tool.call_id ?? "?", bySession ? "" : "T1");
  assert.equal(said.tool.caller ?? "?", bySession ? "c1" : "");
});

// A stop before the CLI has named the call's session writes nothing: the call is marked, and the session's answer ends its turn
// with no prompt sent. The session the CLI named all the same lasts as the block says.
eachProduct("AStopBeforeTheSessionIsNamedEndsTheTurnAtItsAnswer", async (product) => {
  const block = blockOf(product);
  const { said } = await play(block, `${SESSION_ANSWER}
const stopped = acp.stopCall(fresh({}), "c1");
const said = run(stopped.state, [answer("c1")]);
globalThis.bvnCase = JSON.stringify({ rpc: stopped.rpc, events: said.events.map((e) => e.name), sent: said.rpc,
                                      sessions: Object.keys(said.state.sessions) });
`);
  assert.deepEqual(said.rpc, [], "a stop with no session wrote a message");
  assert.deepEqual(said.events, ["init", "turn_end"]);
  assert.deepEqual(said.sent, [], "a stopped call was prompted");
  const perTurn = block.session.lifetime === "per_turn";
  assert.deepEqual(said.sessions, perTurn ? [] : ["S1"], "the session of a call stopped before it was named does not last as the block says");
});

// A call whose session exists is stopped by asking the session to end its turn.
eachProduct("AStopAfterTheSessionIsNamedAsksTheSessionToEnd", async (product) => {
  const { said } = await play(blockOf(product), `${SESSION_ANSWER}
const named = run(fresh({}), [answer("c1")]);
const stopped = acp.stopCall(named.state, "c1");
globalThis.bvnCase = JSON.stringify({ rpc: stopped.rpc, marked: stopped.state.sessions.S1.stopped });
`);
  assert.equal(said.rpc.length, 1);
  assert.equal(said.rpc[0].method, "session/cancel");
  assert.equal(said.marked, true);
});

// A session whose model is not the one the call asked for is moved to it through the config option the block names, and the
// prompt that waited is sent by the switch's answer.
eachProduct("ASessionIsMovedToItsModelBeforeItsPrompt", async (product) => {
  const block = blockOf(product);
  const { said } = await play(block, `${SESSION_ANSWER}
const opened = run(fresh({ model: "m2" }), [answer("c1")]);
const moved = run(opened.state, [{ tag: block.tags.switch + "c1", result: { configOptions: [
  { id: "model", currentValue: "m2", options: [{ value: "m1" }, { value: "m2" }] }] } }]);
globalThis.bvnCase = JSON.stringify({ first: opened.rpc, init: opened.events[0], then: moved.rpc });
`);
  assert.equal(said.first.length, 1);
  assert.equal(said.first[0].method, "session/set_config_option");
  assert.equal(said.first[0].params.configId, "model");
  assert.equal(said.first[0].params.value, "m2");
  assert.equal(said.first[0].tag, `${block.tags.switch}c1`);
  assert.equal(said.init.model, "m2");
  assert.equal(said.then.length, 1);
  assert.equal(said.then[0].method, "session/prompt");
  assert.equal(said.then[0].params.prompt[0].text, "go");
});

// A turn's answer ends it: the reply and the turn's end are events, and the session is forgotten at the turn's end when the block
// says a session lasts one turn, kept for the call's next message when it says it is kept.
eachProduct("ThePromptsAnswerEndsTheTurnAndTheSessionLastsAsTheBlockSays", async (product) => {
  const block = blockOf(product);
  const { said } = await play(block, `${SESSION_ANSWER}
const said = run(fresh({}), [answer("c1"),
  { method: "session/update", params: { sessionId: "S1", update: { sessionUpdate: "agent_message_chunk", content: { text: "hi" } } } },
  { tag: block.tags.prompt + "c1", result: { stopReason: "end_turn" } }]);
globalThis.bvnCase = JSON.stringify({ events: said.events, sessions: Object.keys(said.state.sessions) });
`);
  assert.ok(said.events.length >= 2);
  assert.equal(said.events[said.events.length - 1].name, "turn_end");
  assert.ok(said.events.some((event) => event.name === "reply" && event.text === "hi"), "the turn's reply was not an event");
  assert.equal(said.sessions.length, block.session.lifetime === "per_turn" ? 0 : 1);
});

// The CLI's own error to a session request is the turn's error, in the block's words when the CLI said none, and ends the turn.
eachProduct("ARefusedSessionIsAnErrorAndEndsTheTurn", async (product) => {
  const block = blockOf(product);
  const { said } = await play(block, `${SESSION_ANSWER}
const said = run(fresh({}), [{ tag: block.tags.new + "c1", error: { code: -1 } }]);
globalThis.bvnCase = JSON.stringify({ events: said.events, pending: said.state.pending });
`);
  assert.equal(said.events.length, 2);
  assert.equal(said.events[0].name, "error");
  assert.equal(said.events[0].text, block.words.session_refused);
  assert.equal(said.events[1].name, "turn_end");
  assert.deepEqual(said.pending, {}, "a refused session stays pending");
});

// A block says how a permission's options are matched and how a tool step is paired, each with a value the reader knows; neither
// has a default, so a block that leaves one out is refused by the reader at the first message that needs it.
eachProduct("ABlockSaysHowAPermissionIsMatchedAndHowAStepIsPaired", async (product) => {
  const block = blockOf(product);
  assert.ok(["option_id", "kind"].includes(block.permission?.match), `${product} does not say how a permission's options are matched`);
  assert.ok(["tool_call_id", "session_call"].includes(block.tool_seen?.pairing), `${product} does not say how a tool step is paired`);
  const silent = structuredClone(block);
  delete silent.permission.match;
  delete silent.tool_seen.pairing;
  const { said } = await play(silent, `${SESSION_ANSWER}
const refused = (message) => {
  try { run(fresh({}), [answer("c1"), message]); return ""; } catch (failure) { return String(failure.message); }
};
globalThis.bvnCase = JSON.stringify({
  permission: refused({ id: 1, method: "session/request_permission", params: { sessionId: "S1",
                        toolCall: { toolCallId: "T1", title: "read" }, options: [] } }),
  step: refused({ method: "session/update", params: { sessionId: "S1",
                  update: { sessionUpdate: "tool_call", toolCallId: "T1", title: "read" } } }) });
`);
  assert.ok(said.permission.includes("permission.match"), "a block that does not say how options are matched was read all the same");
  assert.ok(said.step.includes("tool_seen.pairing"), "a block that does not say how a step is paired was read all the same");
});

// An error the CLI answers with is an auth error only by the code the block names for a login: an error with another code, or
// with none, never is, and a block that names no code never has one.
eachProduct("AnErrorIsNeverAnAuthErrorWithoutACode", async (product) => {
  const block = blockOf(product);
  const { said } = await play(block, `${SESSION_ANSWER}
const auth = (error) => run(fresh({}), [{ tag: block.tags.new + "c1", error }]).events[0].auth;
globalThis.bvnCase = JSON.stringify({ other: auth({ code: -1, message: "no" }), none: auth({ message: "no" }),
                                      login: auth({ code: -32000, message: "Authentication required" }) });
`);
  assert.equal(said.other, false, "an error with another code is an auth error");
  assert.equal(said.none, false, "an error with no code is an auth error");
  if (!("auth_error_code" in block)) assert.equal(said.login, false, "a block that names no login code has an auth error");
});

// OpenCode's block: the usage of a turn is the sum of the steps the hook counted; with none counted it is the response's own usage
// (cached tokens added to the input, thinking tokens to the output) and the library says so once for the process.
test("CliHostAcpOpencode.ATurnsUsageIsTheSumOfItsCountedStepsElseTheResponsesSaidOnce", async () => {
  const { said, logged } = await play(blockOf("opencode_cli"), `${SESSION_ANSWER}
const counted = { usage_steps: { S1: { input: 100, cached: 40, output: 9, count: 2 } } };
const prompt = { tag: block.tags.prompt + "c1", result: { stopReason: "end_turn", usage: { inputTokens: 7, cachedReadTokens: 3,
                 outputTokens: 5, thoughtTokens: 2 } } };
const summed = run(fresh({}), [answer("c1"), prompt], counted);
const first = run(fresh({}), [answer("c1"), prompt], {});
const second = run(first.state, [{ tag: block.tags.prompt + "c1", result: { usage: { inputTokens: 1 } } }], {});
const usage = (r) => r.events.find((e) => e.name === "usage");
globalThis.bvnCase = JSON.stringify({ summed: usage(summed), first: usage(first), second: usage(second) });
`);
  assert.equal(said.summed.input, 100);
  assert.equal(said.summed.cached, 40);
  assert.equal(said.summed.output, 9);
  assert.equal(said.first.input, 10, "the cached tokens were not added to the input");
  assert.equal(said.first.cached, 3);
  assert.equal(said.first.output, 7, "the thinking tokens were not added to the output");
  assert.ok("input" in said.second);
  assert.ok(!("cached" in said.second), "a figure the response lacks was put in the event");
  assert.equal(logged.filter((line) => line.includes("[WARN ") && line.includes("last step's only")).length, 1,
    "the response's usage was not said to be the last step's exactly once");
});

// OpenCode's block: a later message that names another model moves the session to it first, then prompts.
test("CliHostAcpOpencode.ALaterMessageThatNamesAnotherModelMovesTheSessionFirst", async () => {
  const { said } = await play(blockOf("opencode_cli"), `${SESSION_ANSWER}
const named = run(fresh({}), [answer("c1")]);
const same = acp.sendMessage(named.state, "c1", "again", "m1", block);
const other = acp.sendMessage(named.state, "c1", "again", "m2", block);
const none = acp.sendMessage(named.state, "gone", "again", "m1", block);
globalThis.bvnCase = JSON.stringify({ same: same.rpc, other: other.rpc, none: none.rpc });
`);
  assert.equal(said.same.length, 1);
  assert.equal(said.same[0].method, "session/prompt");
  assert.equal(said.other.length, 1);
  assert.equal(said.other[0].method, "session/set_config_option");
  assert.equal(said.none.length, 0);
});

// OpenCode's block: a model the CLI does not offer is an error, whatever the process says is current, and no prompt is sent.
test("CliHostAcpOpencode.AModelTheCliDoesNotOfferIsAnErrorAndNoPromptIsSent", async () => {
  const { said } = await play(blockOf("opencode_cli"), `${SESSION_ANSWER}
const said = run(fresh({ model: "nowhere" }), [answer("c1")]);
globalThis.bvnCase = JSON.stringify({ events: said.events, rpc: said.rpc, sessions: Object.keys(said.state.sessions) });
`);
  assert.equal(said.events.length, 2);
  assert.equal(said.events[0].name, "error");
  assert.equal(said.events[0].gone, true);
  assert.equal(said.rpc.length, 0);
  assert.equal(said.sessions.length, 0);
});

// Grok's block: the first requests authenticate with the method the block names, after the initialize.
test("CliHostAcpGrok.TheFirstRequestsAuthenticateWithTheBlocksMethod", async () => {
  const block = blockOf("grok_cli");
  const { said } = await play(block, `globalThis.bvnCase = JSON.stringify({ authenticate: acp.authenticateRequests(block), initialize: acp.initializeRequest() });`);
  assert.equal(said.authenticate.length, 1);
  assert.equal(said.authenticate[0].method, "authenticate");
  assert.equal(said.authenticate[0].params.methodId, block.authenticate.method);
  assert.equal(said.initialize.method, "initialize");
  // A block that names no authentication writes none.
  const none = await play({ tags: {} }, `globalThis.bvnCase = JSON.stringify(acp.authenticateRequests(block));`);
  assert.deepEqual(none.said, []);
});

// Grok's block: the usage of a turn is the response's own `_meta.usage`, its input not added to by the cache, and its cost in ticks
// of a ten-billionth of a dollar (left out when the CLI says it is partial).
test("CliHostAcpGrok.ATurnsUsageIsTheResponsesMetaUsageWithItsCost", async () => {
  const { said } = await play(blockOf("grok_cli"), `${SESSION_ANSWER}
const meta = (usage) => ({ tag: block.tags.prompt + "c1", result: { _meta: { usage } } });
const whole = run(fresh({}), [answer("c1"), meta({ inputTokens: 50, cachedReadTokens: 20, outputTokens: 4,
                 costUsdTicks: 20000000000 })]);
const partial = run(fresh({}), [answer("c1"), meta({ inputTokens: 1, outputTokens: 1, costUsdTicks: 5, costIsPartial: true })]);
const usage = (r) => r.events.find((e) => e.name === "usage");
globalThis.bvnCase = JSON.stringify({ whole: usage(whole), partial: usage(partial) });
`);
  assert.equal(said.whole.input, 50);
  assert.equal(said.whole.cached, 20);
  assert.equal(said.whole.output, 4);
  assert.equal(said.whole.cost_usd, 2.0);
  assert.ok(!("cost_usd" in said.partial), "a partial cost was reported");
});

// Grok's block: an effort is set after the model, through the option the block names, only when the session offers it; an answer
// that lists no options at all is read as offering it.
test("CliHostAcpGrok.AnEffortIsSetOnlyWhenTheSessionOffersIt", async () => {
  const block = blockOf("grok_cli");
  const { said } = await play(block, `${SESSION_ANSWER}
const offered = run(fresh({ effort: "high" }), [answer("c1")]);
const refused = run(fresh({ effort: "low" }), [answer("c1")]);
const unlisted = run(fresh({ effort: "high" }), [{ tag: block.tags.new + "c1", result: { sessionId: "S1",
                 models: { currentModelId: "m1" } } }]);
globalThis.bvnCase = JSON.stringify({ offered: offered.rpc, refused: refused.rpc, unlisted: unlisted.rpc });
`);
  assert.equal(said.offered.length, 1);
  assert.equal(said.offered[0].params.configId, block.effort_switch.config_id);
  assert.equal(said.offered[0].params.value, "high");
  assert.equal(said.refused.length, 1);
  assert.equal(said.refused[0].method, "session/prompt", "an effort the model does not offer was sent");
  assert.equal(said.unlisted.length, 1);
  assert.equal(said.unlisted[0].method, "session/set_config_option", "an answer that lists no options was not read as offering the effort");
});

// Grok's block: the session request carries the system prompt and the agent profile under _meta, as the block names them, and
// Beethoven's server by name.
test("CliHostAcpGrok.ASessionRequestCarriesTheBlocksExtras", async () => {
  const { said } = await play(blockOf("grok_cli"), `
const servers = acp.mcpServers(["/x/relay", "mcp"], "bvn");
const request = acp.sessionRequest(block, "/work", "c1", { mcpServers: servers, system_prompt: "Be brief.",
                                  agent_profile: { name: "lead" } });
const bare = acp.sessionRequest(block, "/work", "c2", {});
globalThis.bvnCase = JSON.stringify({ request, bare });
`);
  const params = said.request.params;
  assert.equal(params.cwd, "/work");
  assert.equal(params.mcpServers.length, 1);
  assert.equal(params.mcpServers[0].name, "bvn");
  assert.deepEqual(params.mcpServers[0].args, ["mcp"]);
  assert.equal(params._meta.systemPromptOverride, "Be brief.");
  assert.equal(params._meta.agentProfile.name, "lead");
  assert.ok(!("_meta" in said.bare.params), "a request with no extras carries a _meta");
  assert.equal(said.request.tag, "new:c1");
});

// Grok's block: a failed tool step whose words say the CLI could not read the call is a call that never ran, told before it is done.
test("CliHostAcpGrok.AToolStepTheCliCouldNotReadIsToldAsUnrun", async () => {
  const { said } = await play(blockOf("grok_cli"), `${SESSION_ANSWER}
const update = (u) => ({ method: "session/update", params: { sessionId: "S1", update: u } });
const said = run(fresh({}), [answer("c1"), update({ sessionUpdate: "tool_call", toolCallId: "T1", title: "read_file" }),
  update({ sessionUpdate: "tool_call_update", toolCallId: "T1", status: "failed", content: [{ type: "content",
          content: { type: "text", text: block.unrun_failure + " \`read_file\`: missing field" } }] })]);
globalThis.bvnCase = JSON.stringify(said.events.map((e) => e.name));
`);
  assert.deepEqual(said, ["init", "tool_seen", "tool_unrun", "tool_done"]);
});

// Copilot's block: the option that allows and the one that refuses are found by each option's own class field, whatever their ids
// are, and the event carries those ids; an option whose id happens to be the class's name but whose class is another is not it,
// and a request that offers neither class gives empty ids.
test("CliHostAcpCopilot.APermissionIsOfferedByEachOptionsOwnClass", async () => {
  const { said } = await play(blockOf("copilot_cli"), `${SESSION_ANSWER}
const request = (options) => ({ id: 1, method: "session/request_permission", params: { sessionId: "S1",
  toolCall: { toolCallId: "T1", title: "bash" }, options } });
const last = (r) => r.events[r.events.length - 1];
const told = run(fresh({}), [answer("c1"), request([{ optionId: "R-7", kind: block.permission.reject },
  { optionId: "A-9", kind: "allow_always" }, { optionId: "A-3", kind: block.permission.allow }])]);
const neither = run(fresh({}), [answer("c1"), request([{ optionId: block.permission.allow, kind: "allow_always" },
  { optionId: block.permission.reject }])]);
const unasked = run(fresh({}), [answer("c1"), { method: "session/request_permission", params: { sessionId: "S1" } }]);
globalThis.bvnCase = JSON.stringify({ told: last(told), neither: last(neither), unasked: unasked.events.map((e) => e.name) });
`);
  assert.equal(said.told.name, "permission");
  assert.equal(said.told.call, "c1");
  assert.equal(said.told.allow_option, "A-3", "the option that allows once was not found by its class");
  assert.equal(said.told.reject_option, "R-7", "the option that refuses once was not found by its class");
  assert.equal(said.neither.allow_option, "", "an option was matched by its id");
  assert.equal(said.neither.reject_option, "");
  assert.deepEqual(said.unasked, ["init"], "a message with no request id was read as a request");
});

// Copilot's block: a tool step is paired with the hook that decided it by the session's call (the event carries no id and the
// session's call as its caller), its name is the CLI's own member of the step's _meta before its title, and the step's own id is
// told when it ends.
test("CliHostAcpCopilot.AToolStepIsPairedByTheSessionsCall", async () => {
  const { said } = await play(blockOf("copilot_cli"), `${SESSION_ANSWER}
const update = (u) => ({ method: "session/update", params: { sessionId: "S1", update: u } });
const said = run(fresh({}), [answer("c1"),
  update({ sessionUpdate: "tool_call", toolCallId: "T1", title: "Viewing a file",
           _meta: { "github.com/copilot": { toolName: "view" } } }),
  update({ sessionUpdate: "tool_call_update", toolCallId: "T1", status: "completed" }),
  update({ sessionUpdate: "tool_call", toolCallId: "T2", title: block.tool_seen.spawn })]);
globalThis.bvnCase = JSON.stringify(said.events);
`);
  assert.equal(said.length, 4);
  assert.equal(said[1].name, "tool_seen");
  assert.equal(said[1].tool, "view");
  assert.equal(said[1].call_id ?? "?", "", "the step was paired by an id the hook never names");
  assert.equal(said[1].caller, "c1");
  assert.ok(!("spawn" in said[1]));
  assert.equal(said[2].name, "tool_done");
  assert.equal(said[2].call_id, "T1", "the step's own id was not told at its end");
  assert.equal(said[2].caller ?? "?", "");
  assert.equal(said[3].spawn, true, "the step that starts a subagent is not marked");
  assert.equal(said[3].caller, "c1");
});

// Copilot's block: a session whose answer lists its models as a list (and no model option) is moved by session/set_model, under
// the switch's tag; the answer lists nothing, and the session is on the model asked for from then on, so a later message that
// names it is prompted at once and one that names another is moved by session/set_model again.
test("CliHostAcpCopilot.ASessionThatListsItsModelsIsMovedBySetModel", async () => {
  const block = blockOf("copilot_cli");
  const { said } = await play(block, `
const fresh = (extra) => ({ sessions: {}, pending: { c1: Object.assign({ text: "go", model: "", server: "", tools: [] }, extra) } });
const listed = { tag: block.tags.new + "c1", result: { sessionId: "S1", models: { currentModelId: "m1",
                 availableModels: [{ modelId: "m1" }, { modelId: "m2" }, { modelId: "" }] } } };
const opened = run(fresh({ model: "m2" }), [listed]);
const moved = run(opened.state, [{ tag: block.tags.switch + "c1", result: {} }]);
const same = acp.sendMessage(moved.state, "c1", "again", "m2", block);
const other = acp.sendMessage(moved.state, "c1", "again", "m1", block);
const absent = run(fresh({ model: "m3" }), [listed]);
globalThis.bvnCase = JSON.stringify({ first: opened.rpc, then: moved.rpc, model: moved.state.sessions.S1.model,
  same: same.rpc, other: other.rpc, absent: absent.events, unsent: absent.rpc,
  written: acp.setModelRequest(block, "S9", "mx", "c9") });
`);
  assert.equal(said.first.length, 1);
  assert.equal(said.first[0].method, "session/set_model");
  assert.deepEqual(said.first[0].params, { sessionId: "S1", modelId: "m2" });
  assert.equal(said.first[0].tag, `${block.tags.switch}c1`);
  assert.equal(said.then.length, 1);
  assert.equal(said.then[0].method, "session/prompt");
  assert.equal(said.then[0].params.prompt[0].text, "go");
  assert.equal(said.model, "m2", "the session is not on the model its answered switch asked for");
  assert.equal(said.same.length, 1);
  assert.equal(said.same[0].method, "session/prompt", "a session already on the model was moved again");
  assert.equal(said.other.length, 1);
  assert.equal(said.other[0].method, "session/set_model");
  assert.equal(said.other[0].params.modelId, "m1");
  assert.equal(said.absent.length, 2);
  assert.equal(said.absent[0].gone, true, "a model the list does not hold was not refused");
  assert.equal(said.unsent.length, 0);
  assert.deepEqual(said.written, { method: "session/set_model", params: { sessionId: "S9", modelId: "mx" }, tag: `${block.tags.switch}c9` });
});

// Copilot's block: a session whose answer lists a model option is moved by that option, even when the answer names a models list
// beside it. An answer that lists nothing leaves the session on the model asked for; an answer that lists the options says what
// the session offers from then on, so a later message that names a model the newer listing dropped is refused.
test("CliHostAcpCopilot.ASessionThatListsAModelOptionIsMovedByTheOption", async () => {
  const { said } = await play(blockOf("copilot_cli"), `${SESSION_ANSWER}
const opened = run(fresh({ model: "m2" }), [answer("c1")]);
const bare = run(opened.state, [{ tag: block.tags.switch + "c1", result: {} }]);
const relisted = run(opened.state, [{ tag: block.tags.switch + "c1", result: { configOptions: [
  { id: "model", currentValue: "m2", options: [{ value: "m2" }, { value: "m3" }] }] } }]);
const back = acp.sendMessage(relisted.state, "c1", "again", "m1", block);
const refused = run(back.state, [{ tag: block.tags.switch + "c1", result: {} }]);
globalThis.bvnCase = JSON.stringify({ first: opened.rpc, bare: bare.rpc, model: bare.state.sessions.S1.model,
  offered: relisted.state.sessions.S1.offered, back: back.rpc, refused: refused.events, unsent: refused.rpc });
`);
  assert.equal(said.first.length, 1);
  assert.equal(said.first[0].method, "session/set_config_option");
  assert.deepEqual(said.first[0].params, { sessionId: "S1", configId: "model", value: "m2" });
  assert.equal(said.bare.length, 1);
  assert.equal(said.bare[0].method, "session/prompt");
  assert.equal(said.model, "m2", "the session is not on the model its answered switch asked for");
  assert.deepEqual(said.offered, ["m2", "m3"], "the switch's listing is not the session's");
  assert.equal(said.back.length, 1);
  assert.equal(said.back[0].method, "session/set_config_option");
  assert.equal(said.refused.length, 2);
  assert.equal(said.refused[0].name, "error");
  assert.equal(said.refused[0].gone, true);
  assert.equal(said.refused[1].name, "turn_end");
  assert.equal(said.unsent.length, 0, "a model the session no longer offers was prompted");
});

// Copilot's block: an error whose code is the one the block names is an auth error, whichever request it answers; the turn ends.
test("CliHostAcpCopilot.AnErrorWithTheLoginCodeIsAnAuthError", async () => {
  const block = blockOf("copilot_cli");
  assert.ok(Number.isInteger(block.auth_error_code), "copilot_cli names no login code");
  const { said } = await play(block, `${SESSION_ANSWER}
const login = { code: block.auth_error_code, message: "Authentication required" };
const atNew = run(fresh({}), [{ tag: block.tags.new + "c1", error: login }]);
const atPrompt = run(fresh({}), [answer("c1"), { tag: block.tags.prompt + "c1", error: login }]);
const atSwitch = run(fresh({ model: "m2" }), [answer("c1"), { tag: block.tags.switch + "c1", error: login }]);
const error = (r) => r.events.find((e) => e.name === "error");
globalThis.bvnCase = JSON.stringify({ atNew: atNew.events, atPrompt: error(atPrompt), atSwitch: error(atSwitch) });
`);
  assert.equal(said.atNew.length, 2);
  assert.equal(said.atNew[0].auth, true, "the login code did not make an auth error");
  assert.equal(said.atNew[0].text, "Authentication required");
  assert.ok(!("gone" in said.atNew[0]));
  assert.equal(said.atNew[1].name, "turn_end");
  assert.equal(said.atPrompt.auth, true);
  assert.equal(said.atSwitch.auth, true);
});

// Copilot's block: the usage of a turn is the response's own (cached tokens added to the input, thinking tokens to the output, a
// figure the response lacks left out) and nothing is said about it; a response with no usage of its own gives no usage event,
// whatever its _meta holds.
test("CliHostAcpCopilot.ATurnsUsageIsTheResponsesOwnWithNoWarning", async () => {
  const { said, logged } = await play(blockOf("copilot_cli"), `${SESSION_ANSWER}
const prompt = (result) => ({ tag: block.tags.prompt + "c1", result });
const whole = run(fresh({}), [answer("c1"), prompt({ stopReason: "end_turn", usage: { inputTokens: 7, cachedReadTokens: 3,
                 outputTokens: 5, thoughtTokens: 2 } })], { usage_steps: { S1: { input: 100, cached: 40, output: 9, count: 2 } } });
const part = run(whole.state, [prompt({ usage: { inputTokens: 1 } })], {});
const none = run(part.state, [prompt({ _meta: { usage: { inputTokens: 50, outputTokens: 4 } } })], {});
const usage = (r) => r.events.filter((e) => e.name === "usage");
globalThis.bvnCase = JSON.stringify({ whole: usage(whole), part: usage(part), none: usage(none) });
`);
  assert.equal(said.whole.length, 1);
  assert.equal(said.whole[0].input, 10, "the cached tokens were not added to the input");
  assert.equal(said.whole[0].cached, 3);
  assert.equal(said.whole[0].output, 7, "the thinking tokens were not added to the output");
  assert.equal(said.part.length, 1);
  assert.ok("input" in said.part[0]);
  assert.ok(!("cached" in said.part[0]), "a figure the response lacks was put in the event");
  assert.equal(said.none.length, 0, "a response with no usage of its own gave a usage event");
  assert.deepEqual(logged.filter((line) => line.includes("[WARN ") && line.includes("usage")), [], "something was said about the response's usage");
});

// Copilot's block: a new session's first switch of its model is checked against the switch's own listing. A session whose answer
// listed no models at all is moved to the model asked for; when the switch's answer then lists the models and the one asked for
// is not among them, the turn ends with an error that says the model is gone and no prompt is sent.
test("CliHostAcpCopilot.AFirstSwitchToAModelItsOwnListingLacksEndsTheTurnAsGone", async () => {
  const block = blockOf("copilot_cli");
  const { said } = await play(block, `
const fresh = { sessions: {}, pending: { c1: { text: "go", model: "m3", server: "", tools: [] } } };
const opened = run(fresh, [{ tag: block.tags.new + "c1", result: { sessionId: "S1" } }]);
const refused = run(opened.state, [{ tag: block.tags.switch + "c1", result: { configOptions: [
  { id: "model", currentValue: "m1", options: [{ value: "m1" }, { value: "m2" }] }] } }]);
globalThis.bvnCase = JSON.stringify({ first: opened.rpc, events: refused.events, sent: refused.rpc });
`);
  assert.equal(said.first.length, 1);
  assert.equal(said.first[0].method, "session/set_config_option");
  assert.equal(said.first[0].params.value, "m3");
  assert.equal(said.events.length, 2);
  assert.equal(said.events[0].name, "error");
  assert.equal(said.events[0].gone, true, "a model the switch's own listing lacks was not refused as gone");
  assert.equal(said.events[0].text, `${block.words.not_offered}m3`);
  assert.equal(said.events[1].name, "turn_end");
  assert.deepEqual(said.sent, [], "a prompt was sent on a model the session does not offer");
});
