// The library's one reader and writer of the Agent Client Protocol (lib/acp.js), played against a scripted peer for the
// product's `acp` block: what a vendor says in its cli.json is what the reader does.
// SPDX-License-Identifier: Apache-2.0
//
// The module under test is a library module, so each case runs a script in the plugin's module world that imports it; the block
// it is given is the committed cli.json of the vendor the case runs for, and the peer is a list of messages the case writes.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, vendorFacts } from "./cli_server.mjs";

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

// The answer to the initialize request is kept: a process's state says whether its agent takes an embedded resource in a prompt
// (promptCapabilities.embeddedContext), true only when the agent said so, false for an answer that says nothing of it.
test("Acp.TheInitializeAnswerIsKept", async () => {
  const { said } = await play(blockOf("grok_cli"), `
const initialized = (result) => run({ sessions: {}, pending: {} }, [{ tag: "initialize", result }]).state.embedded_context;
globalThis.bvnCase = JSON.stringify({
  taken: initialized({ agentCapabilities: { promptCapabilities: { embeddedContext: true } } }),
  declined: initialized({ agentCapabilities: { promptCapabilities: { embeddedContext: false } } }),
  silent: initialized({ agentCapabilities: { promptCapabilities: {} } }),
  bare: initialized({}),
});
`);
  assert.equal(said.taken, true, "an agent that takes embedded context was not read as one");
  assert.equal(said.declined, false);
  assert.equal(said.silent, false);
  assert.equal(said.bare, false, "an answer with no capabilities was not read as false");
});

// A mode that names a resource head and an agent that takes embedded context: the prompt is the head as a resource block that names
// Beethoven's call as its source, then the words as a text block. An agent that does not take one gets one text block, the head before
// the words, and one warning for the process naming the plugin. A turn with no head is one text block of the words.
test("Acp.AHeadRidesAsAResourceWhereTheAgentTakesOne", async () => {
  const { said, logged } = await play(blockOf("grok_cli"), `${SESSION_ANSWER}
const given = { head: "HEAD", resource_head: true, plugin: "grok_cli" };
const opened = (embedded, extra) => run(Object.assign(fresh(extra), embedded === undefined ? {} : { embedded_context: embedded }), [answer("c1")]);
const promptOf = (read) => read.rpc.filter((request) => request.method === "session/prompt")[0].params.prompt;
const sent = (state) => acp.sendMessage(state, "c1", "again", "", block, { head: "H2", resource_head: true, plugin: "grok_cli" }).rpc[0].params.prompt;
const taken = opened(true, given);
const declined = opened(false, given);
globalThis.bvnCase = JSON.stringify({
  taken: promptOf(taken),
  takenLater: sent(taken.state),
  declined: promptOf(declined),
  declinedLater: sent(declined.state),
  bare: promptOf(opened(true, {})),
});
`);
  assert.deepEqual(said.taken, [{ type: "resource", resource: { uri: "beethoven:context/c1", mimeType: "text/plain", text: "HEAD" } },
                                { type: "text", text: "go" }]);
  assert.deepEqual(said.takenLater, [{ type: "resource", resource: { uri: "beethoven:context/c1", mimeType: "text/plain", text: "H2" } },
                                     { type: "text", text: "again" }]);
  assert.deepEqual(said.declined, [{ type: "text", text: "HEAD\n\ngo" }]);
  assert.deepEqual(said.declinedLater, [{ type: "text", text: "H2\n\nagain" }]);
  assert.deepEqual(said.bare, [{ type: "text", text: "go" }]);
  const warned = logged.filter((line) => line.includes("[WARN ") && line.includes("grok_cli"));
  assert.equal(warned.length, 1, `the process was warned ${warned.length} times, not once: ${logged.join("\n")}`);
});

// A turn whose session must be moved to another model and given an effort before its prompt keeps its head through the moves: the prompt
// that follows the last answered move is the resource block of the head then the words. A move the agent refuses ends the turn, and the
// session keeps no head for a later prompt.
test("Acp.TheHeadSurvivesAModelSwitch", async () => {
  const { said } = await play(blockOf("grok_cli"), `${SESSION_ANSWER}
const moved = (call) => ({ tag: block.tags.switch + call, result: {
  configOptions: [{ id: "model", currentValue: "m2", options: [{ value: "m1" }, { value: "m2" }] },
                  { id: "reasoning_effort", currentValue: "high", options: [{ value: "high" }] }],
  models: { currentModelId: "m2", availableModels: [{ modelId: "m1" }, { modelId: "m2" }] } } });
const start = () => Object.assign(fresh({ model: "m2", effort: "high", head: "HEAD", resource_head: true, plugin: "grok_cli" }),
                                  { model: "m1", embedded_context: true });
const methods = (read) => read.rpc.map((request) => request.method);
const ok = run(start(), [answer("c1"), moved("c1"), moved("c1")]);
const refused = run(start(), [answer("c1"), { tag: block.tags.switch + "c1", error: { code: -1, message: "no" } }]);
globalThis.bvnCase = JSON.stringify({
  methods: methods(ok),
  prompt: ok.rpc.filter((request) => request.method === "session/prompt").map((request) => request.params.prompt),
  refusedMethods: methods(refused),
  refusedHead: refused.state.sessions.S1 === undefined ? null : refused.state.sessions.S1.head ?? null,
});
`);
  assert.deepEqual(said.methods, ["session/set_config_option", "session/set_config_option", "session/prompt"], "the session was not moved before its prompt");
  assert.deepEqual(said.prompt, [[{ type: "resource", resource: { uri: "beethoven:context/c1", mimeType: "text/plain", text: "HEAD" } },
                                  { type: "text", text: "go" }]], "the head did not reach the prompt after the moves");
  assert.ok(!said.refusedMethods.includes("session/prompt"), "a refused move was followed by a prompt");
  assert.equal(said.refusedHead, null, "a refused move left the head on the session");
});
