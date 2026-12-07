// The words of a hand-back are the library's prompt sections: the ack word, the rule the after-tool hook carries, and the host's own prompt, which
// puts the ack word in where it tells the host what to write.
// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert/strict";

import { libraryFile } from "./cli_server.mjs";

/** The text of the section @p id of the library's prompt book, or null. */
function section(id) {
  const xml = libraryFile("prompts/system/cli_host.en.xml");
  const at = xml.indexOf(`id="${id}"`);
  if (at < 0) return null;
  const open = xml.indexOf("<p>", at);
  const close = open < 0 ? -1 : xml.indexOf("</p>", open);
  return close < 0 ? null : xml.slice(open + 3, close);
}

test("CliHostHandBack.TheAckWordIsOkAndTheRuleCarriesIt", () => {
  assert.equal(section("cli_host.ack"), "ok");
  assert.equal(section("cli_host.hand_back"), "write only: {ack}");
});

test("CliHostHandBack.TheHostsPromptNamesTheAckWordWhereItSaysWhatToWrite", () => {
  const system = section("cli_host.system");
  assert.ok(system !== null && system.includes("the one word {ack}"), String(system));
});
