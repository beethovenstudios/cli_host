// The library's own prompt file (prompts/system/cli_host.en.xml): the sections a CLI that hosts a compose, writes for it or
// leads its planning interview is given.
// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert/strict";

import { libraryFile } from "./cli_server.mjs";

const FILE = "prompts/system/cli_host.en.xml";

/** The text of the section @p id of the prompt file, and its attributes; null when the file holds none. */
function section(id) {
  const xml = libraryFile(FILE);
  const open = xml.indexOf(`<bvn-section id="${id}"`);
  if (open === -1) return null;
  const head = xml.slice(open, xml.indexOf(">", open));
  const end = xml.indexOf("</bvn-section>", open);
  return { head, text: xml.slice(xml.indexOf(">", open) + 1, end) };
}

/** The label a role's note holds and no other system prompt does. */
const NOTE_LABEL = "[GIVEN_1]";

test("RedactionRoleNotes.EveryCliPromptIsToldRedactionsMayAppearWhileRedactionIsOn", () => {
  for (const id of ["cli_host.system", "cli_host.subagent", "cli_host.planner.interview_only"]) {
    const base = section(id);
    assert.ok(base, `the section '${id}' is missing`);
    // Silent while redaction is off: the section itself holds no note.
    assert.equal(base.text.includes(NOTE_LABEL), false, `${id} tells of redactions with the tag off`);
    // Told while it is on: the sibling carries the tag and the note.
    const note = section(`${id}.redaction`);
    assert.ok(note, `the file has no section '${id}.redaction'`);
    assert.match(note.head, /tags="redaction"/, `${id}.redaction does not carry the redaction tag`);
    assert.ok(note.text.includes(NOTE_LABEL), `${id}.redaction does not tell the role of redactions (no ${NOTE_LABEL})`);
  }
});

test("CoordinatorCorpus.EveryWritersSystemWordsSayARefusedTestChangeGoesBackToTheCoordinator", () => {
  const writer = section("cli_host.subagent");
  assert.ok(writer, "the CLI writer's section is missing");
  assert.ok(writer.text.includes("send the request back to your coordinator"), writer.text);
});

// The carried system prompt's frame is a section of the library's own file, for every CLI, with a place for the system prompt; and it is
// one of the sections a host session needs, so a library started without it carries no subagent rather than starting one whose
// system prompt would be an empty string.
test("Prompts.TheCarriedSystemSectionIsAHostSection", () => {
  const framed = section("cli_host.carried_system");
  assert.ok(framed, "the section 'cli_host.carried_system' is missing");
  assert.match(framed.head, /agents="cli"/, "the carried system section is not for CLI agents");
  assert.ok(framed.text.includes("{system}"), `the section has no place for the system prompt: ${framed.text}`);
  assert.ok(/instructions/.test(framed.text), "the section does not frame the system prompt as instructions");
  const facts = libraryFile("lib/facts.js");
  const listed = facts.slice(facts.indexOf("const HOST_SECTIONS"), facts.indexOf("];", facts.indexOf("const HOST_SECTIONS")));
  assert.ok(listed.includes('"cli_host.carried_system"'), `HOST_SECTIONS does not name the carried system section: ${listed}`);
  const subagent = section("cli_host.subagent");
  assert.ok(subagent && subagent.text.includes("instructions"), "the subagent's paragraph does not tell the agent to follow Beethoven's instructions block");
});
