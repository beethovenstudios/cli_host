// Files of a message on a plugin route: the descriptors the host's ask carries (id, name, class, mime, size, digest, path, drawn_segment)
// reach the vendor's request whole, and what the vendor reports it did with each file (attachment_used events) reaches the
// response the host's turn.end takes, as the `attachments` of its body.
// SPDX-License-Identifier: Apache-2.0
//
// Each case loads a vendor fixture, posts one call as the host's client posts it, plays the made-up CLI on the scripted child and
// reads the request the vendor was given or the body the call answered.

import { test } from "node:test";
import assert from "node:assert/strict";

import { loadVendor, server, turn } from "./cli_server.mjs";

/** The facts of hosted_echo with only the text mode proven. */
const textModeOnly = (facts) => {
  for (const [name, mode] of Object.entries(facts.modes)) mode.served = name === "text" ? "proven" : "unproven";
};

/** A descriptor as the host's ask carries it. */
const descriptor = (id, name, extra = {}) => ({
  id,
  name,
  class: "image",
  mime: "image/png",
  size: 412883,
  digest: "3f2a91c0aaaa1111",
  path: `/ram/sessions/attachments/17/attachment-${id.split("-")[1]}.png`,
  drawn_segment: "",
  ...extra,
});

/** Posts a call of the text mode with @p extra in the ask, answers it, and answers { request, body }. */
async function calledWith(extra) {
  const vendor = await loadVendor("hosted_echo", { edit: textModeOnly });
  try {
    const { engine } = vendor;
    const call = engine.post(turn(vendor, "look at this", extra));
    call.catch(() => {});
    const process = server(await engine.nextSpawn());
    const path = (await engine.folderLog()).writes.find((one) => one.endsWith("/request.json"));
    assert.notEqual(path, undefined, "the vendor was given no request");
    const request = JSON.parse((await engine.folderRead(path)).text);
    process.say([{ name: "reply", text: "seen" }, { name: "turn_end" }]);
    process.exit(0);
    const answered = await call.catch((failure) => failure);
    return { request, body: answered.body ?? {} };
  } finally {
    vendor.engine.stop();
  }
}

/** Runs a vendor of the shared fixture, answers the call with the events @p make builds for its id, and answers the body. */
async function answeredWith(make) {
  const vendor = await loadVendor("hosted_echo_shared");
  try {
    const { engine } = vendor;
    const call = engine.post(turn(vendor, "ask"));
    const process = server(await engine.nextSpawn());
    const id = await process.awaitCall("ask");
    process.say(make(id));
    const answered = await call.catch((failure) => failure);
    return answered.body ?? {};
  } finally {
    vendor.engine.stop();
  }
}

const eventOf = (call, name, fields = {}) => ({ ...fields, name, call });

// The ask's descriptors are given to the vendor in its request, whole and in order: the vendor reads the file where the host
// staged it, and knows which drawn segment stands for the same file.
test("CliHostAttachments.TheAsksDescriptorsReachTheVendorsRequest", async () => {
  const given = [descriptor("17-1", "screen.png", { drawn_segment: "attachment:3f2a91c0aaaa:0" }), descriptor("17-2", "other.png")];

  const { request } = await calledWith({ attachments: given });

  assert.deepEqual(request.attachments, given);
});

// A call that carries no files hands the vendor an empty list, so a vendor reads the member without a guard.
test("CliHostAttachments.ACallWithNoFilesGivesTheVendorAnEmptyList", async () => {
  const { request } = await calledWith({});

  assert.deepEqual(request.attachments, []);
});

// Only objects that name their id as a string are descriptors: the rest of what an ask carries under the name is dropped.
test("CliHostAttachments.AnEntryThatNamesNoIdIsDropped", async () => {
  const good = descriptor("17-1", "screen.png");

  const { request } = await calledWith({ attachments: [good, "text", { name: "no id" }, { id: 7 }, null] });

  assert.deepEqual(request.attachments, [good]);
});

// What the vendor reports it did with each file reaches the turn's end by the file's id.
test("CliHostAttachments.TheUsedAnswersReachTheTurnEnd", async () => {
  const body = await answeredWith((id) => [
    eventOf(id, "reply", { text: "seen" }),
    eventOf(id, "attachment_used", { id: "17-1", used: "native" }),
    eventOf(id, "attachment_used", { id: "17-2", used: "none" }),
    eventOf(id, "turn_end"),
  ]);

  assert.equal(body.content, "seen");
  assert.deepEqual(body.attachments, [{ id: "17-1", used: "native" }, { id: "17-2", used: "none" }]);
});

// A word that is none of native, drawn and none, and an event with no id, are left out of the answers.
test("CliHostAttachments.AnAnswerOfAnUnknownWordIsLeftOut", async () => {
  const body = await answeredWith((id) => [
    eventOf(id, "reply", { text: "seen" }),
    eventOf(id, "attachment_used", { id: "17-1", used: "drawn" }),
    eventOf(id, "attachment_used", { id: "17-2", used: "maybe" }),
    eventOf(id, "attachment_used", { used: "native" }),
    eventOf(id, "turn_end"),
  ]);

  assert.deepEqual(body.attachments, [{ id: "17-1", used: "drawn" }]);
});

// A call whose vendor reported none answers with no `attachments` member at all.
test("CliHostAttachments.ACallThatReportedNoFilesHasNoAttachmentsMember", async () => {
  const body = await answeredWith((id) => [eventOf(id, "reply", { text: "seen" }), eventOf(id, "turn_end")]);

  assert.equal(body.content, "seen");
  assert.ok(!("attachments" in body), "the answer holds an attachments member");
});
