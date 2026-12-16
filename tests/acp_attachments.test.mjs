// The library's ACP reader and writer with files: what the initialize answer keeps of what the agent takes, the blocks a file goes as
// (image, audio, an embedded resource for a document), the files a route does not declare or an agent does not take going drawn or none,
// the use each file is answered with at the turn's end, and a refused prompt sent again as the drawn words. The plugins' own cases
// (grok_cli, opencode_cli, copilot_cli) pin each form against its recorded exchange; these are the library's rules.
// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, vendorFacts } from "./cli_server.mjs";

/** The `acp` block of the committed cli.json of the vendor @p id. */
function blockOf(id) {
  const block = vendorFacts(id).acp;
  assert.ok(block && typeof block === "object", `${id} has no acp block`);
  return block;
}

/** Runs @p body as a module after `import * as acp from "plugin:cli_host/lib/acp.js"`, with `block` bound; the body leaves its answer in
 *  globalThis.bvnCase as JSON. Answers what it left. */
async function play(block, body) {
  const vendor = await loadVendor("hosted_echo_shared");
  try {
    const answer = await vendor.engine.script(`import * as acp from "plugin:cli_host/lib/acp.js";
const block = ${JSON.stringify(block)};
const take = (image, audio, embedded) => acp.readMessage({ sessions: { S1: { call: "c1", model: "m1" } }, pending: {} },
  { tag: "initialize", result: { agentCapabilities: { promptCapabilities: { image, audio, embeddedContext: embedded } } } }, {}, block, {}).state;
const file = (id, cls, mime, drawn) => ({ id, name: id + ".bin", class: cls, mime, size: 10, digest: "0123456789abcdef", path: "/ram/" + id, drawn_segment: drawn || "" });
const token = (id) => ({ $bvn_attachment_b64: id });
${body}`);
    assert.equal(answer.error, undefined, answer.error);
    return answer.value;
  } finally {
    vendor.engine.stop();
  }
}

// The initialize answer keeps what the agent takes of an image, an audio clip and an embedded resource, each apart, and each true only when
// the agent said so.
test("CliHostAcpAttachments.TheInitializeAnswerKeepsEachThingTheAgentTakes", async () => {
  const said = await play(blockOf("grok_cli"), `
const read = (prompting) => { const s = acp.readMessage({ sessions: {}, pending: {} }, { tag: "initialize", result: { agentCapabilities: { promptCapabilities: prompting } } }, {}, block, {}).state;
  return { image: s.image, audio: s.audio, embedded: s.embedded_context }; };
globalThis.bvnCase = JSON.stringify({
  all: read({ image: true, audio: true, embeddedContext: true }),
  image: read({ image: true }),
  audio: read({ audio: true }),
  embedded: read({ embeddedContext: true }),
  none: read({}),
});`);
  assert.deepEqual(said.all, { image: true, audio: true, embedded: true });
  assert.deepEqual(said.image, { image: true, audio: false, embedded: false });
  assert.deepEqual(said.audio, { image: false, audio: true, embedded: false });
  assert.deepEqual(said.embedded, { image: false, audio: false, embedded: true });
  assert.deepEqual(said.none, { image: false, audio: false, embedded: false });
});

// A file goes as the block the protocol names for its class, carrying the host's token where its bytes belong: an image block, an audio block,
// and for a document an embedded resource with a blob. Each is used natively.
test("CliHostAcpAttachments.EachClassGoesAsTheBlockTheProtocolNames", async () => {
  const said = await play(blockOf("grok_cli"), `
const made = acp.attachmentBlocks(take(true, true, true), [file("5-1", "image", "image/png"), file("5-2", "audio", "audio/wav"), file("5-3", "document", "application/pdf")], ["image", "audio", "document"]);
globalThis.bvnCase = JSON.stringify(made);`);
  assert.deepEqual(said.blocks, [
    { type: "image", data: { $bvn_attachment_b64: "5-1" }, mimeType: "image/png" },
    { type: "audio", data: { $bvn_attachment_b64: "5-2" }, mimeType: "audio/wav" },
    { type: "resource", resource: { uri: "beethoven:attachment/5-3", mimeType: "application/pdf", blob: { $bvn_attachment_b64: "5-3" } } },
  ]);
  assert.deepEqual(said.uses, [{ id: "5-1", used: "native" }, { id: "5-2", used: "native" }, { id: "5-3", used: "native" }]);
});

// A class the agent did not say it takes is not sent: drawn for a file that has drawn text, none for one that has not.
test("CliHostAcpAttachments.AClassTheAgentDoesNotTakeGoesDrawnOrNone", async () => {
  const said = await play(blockOf("grok_cli"), `
const made = acp.attachmentBlocks(take(false, false, false), [file("6-1", "image", "image/png", "attachment:0123456789ab:0"), file("6-2", "audio", "audio/wav"), file("6-3", "document", "application/pdf", "attachment:0123456789ab:1")], ["image", "audio", "document"]);
globalThis.bvnCase = JSON.stringify(made);`);
  assert.deepEqual(said.blocks, []);
  assert.deepEqual(said.uses, [{ id: "6-1", used: "drawn" }, { id: "6-2", used: "none" }, { id: "6-3", used: "drawn" }]);
});

// A class the route does not declare is not sent either, whatever the agent takes.
test("CliHostAcpAttachments.AClassTheRouteDoesNotDeclareIsNotSent", async () => {
  const said = await play(blockOf("grok_cli"), `
const made = acp.attachmentBlocks(take(true, true, true), [file("7-1", "image", "image/png", "attachment:0123456789ab:0"), file("7-2", "audio", "audio/wav")], ["image"]);
globalThis.bvnCase = JSON.stringify(made);`);
  assert.deepEqual(said.blocks, [{ type: "image", data: { $bvn_attachment_b64: "7-1" }, mimeType: "image/png" }]);
  assert.deepEqual(said.uses, [{ id: "7-1", used: "native" }, { id: "7-2", used: "none" }]);
});

// The prompt of a turn with files is the text block, then the file blocks; a turn with none is what it was (the words in one text block),
// and a turn with a head and files leads with the head's resource, then the text, then the blocks.
test("CliHostAcpAttachments.ThePromptIsTheTextThenTheFileBlocks", async () => {
  const said = await play(blockOf("grok_cli"), `
const sendWith = (given) => acp.sendMessage(take(true, true, true), "c1", "look", "", block, given).rpc[0].params.prompt;
const one = [file("8-1", "image", "image/png")];
globalThis.bvnCase = JSON.stringify({
  files: sendWith({ head: "", files: one, declared: ["image"], fallback_words: "look" }),
  none: sendWith({ head: "", files: [], declared: ["image"], fallback_words: "look" }),
  head: sendWith({ head: "HEAD", resource_head: true, plugin: "grok_cli", files: one, declared: ["image"], fallback_words: "look" }),
});`);
  assert.deepEqual(said.files, [{ type: "text", text: "look" }, { type: "image", data: { $bvn_attachment_b64: "8-1" }, mimeType: "image/png" }]);
  assert.deepEqual(said.none, [{ type: "text", text: "look" }]);
  assert.deepEqual(said.head, [
    { type: "resource", resource: { uri: "beethoven:context/c1", mimeType: "text/plain", text: "HEAD" } },
    { type: "text", text: "look" },
    { type: "image", data: { $bvn_attachment_b64: "8-1" }, mimeType: "image/png" }]);
});

// The turn's answer tells the use of every file of the prompt: native for the blocks, drawn or none for the rest.
test("CliHostAcpAttachments.TheTurnEndTellsEachFilesUse", async () => {
  const said = await play(blockOf("grok_cli"), `
const files = [file("9-1", "image", "image/png"), file("9-2", "audio", "audio/wav", "attachment:0123456789ab:0"), file("9-3", "audio", "audio/wav")];
const sent = acp.sendMessage(take(true, false, false), "c1", "look", "", block, { head: "", files, declared: ["image", "audio"], fallback_words: "look" });
const ended = acp.readMessage(sent.state, { tag: block.tags.prompt + "c1", result: { stopReason: "end_turn" } }, {}, block, {});
globalThis.bvnCase = JSON.stringify(ended.events.filter((event) => event.name === "attachment_used"));`);
  assert.deepEqual(said, [
    { name: "attachment_used", call: "c1", id: "9-1", used: "native" },
    { name: "attachment_used", call: "c1", id: "9-2", used: "drawn" },
    { name: "attachment_used", call: "c1", id: "9-3", used: "none" }]);
});

// A prompt the agent refuses while it carried native files is answered drawn or none and is sent once more as the drawn words alone; the
// refusal is not the turn's failure. A second refusal is the turn's failure.
test("CliHostAcpAttachments.ARefusedPromptIsSentAgainAsTheDrawnWords", async () => {
  const said = await play(blockOf("grok_cli"), `
const files = [file("10-1", "image", "image/png", "attachment:0123456789ab:0")];
const sent = acp.sendMessage(take(true, false, false), "c1", "look", "", block, { head: "", files, declared: ["image"], fallback_words: "look [drawn]" });
const tag = block.tags.prompt + "c1";
const refused = acp.readMessage(sent.state, { tag, error: { code: -32602, message: "bad image" } }, {}, block, {});
const second = acp.readMessage(refused.state, { tag, error: { code: -32603, message: "still bad" } }, {}, block, {});
globalThis.bvnCase = JSON.stringify({ refused: refused.events.map((event) => event.name + ":" + (event.used || "")), rpc: refused.rpc, second: second.events.map((event) => event.name), secondRpc: second.rpc });`);
  assert.ok(said.refused.includes("attachment_used:drawn"));
  assert.ok(!said.refused.some((name) => name.startsWith("error")), "the refusal of a file failed the turn");
  assert.deepEqual(said.rpc.map((request) => request.params.prompt), [[{ type: "text", text: "look [drawn]" }]]);
  assert.ok(said.second.includes("error"), "the second refusal was not the turn's error");
  assert.deepEqual(said.secondRpc, []);
});

// A refusal of a prompt that carried no files is the turn's error, as it always was.
test("CliHostAcpAttachments.ARefusalWithNoFilesIsTheTurnsError", async () => {
  const said = await play(blockOf("grok_cli"), `
const sent = acp.sendMessage(take(true, false, false), "c1", "look", "", block, { head: "", files: [], declared: ["image"], fallback_words: "look" });
const refused = acp.readMessage(sent.state, { tag: block.tags.prompt + "c1", error: { code: -32603, message: "no" } }, {}, block, {});
globalThis.bvnCase = JSON.stringify({ names: refused.events.map((event) => event.name), rpc: refused.rpc });`);
  assert.ok(said.names.includes("error"));
  assert.deepEqual(said.rpc, []);
});
