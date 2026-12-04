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
