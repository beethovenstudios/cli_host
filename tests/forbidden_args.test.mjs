// The arguments no CLI plugin may pass: the ones that turn the CLI's own approvals off, and the ones that make it drop the hook
// settings or the user's settings the hook rides on.
// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert/strict";

import { libraryFile } from "./cli_server.mjs";

/** The forbidden arguments, one per line of the list, comments left out. */
function forbiddenList() {
  return new Set(libraryFile("tests/fixtures/forbidden_args.txt").split(/\r?\n/).filter((line) => line !== "" && !line.startsWith("#")));
}

test("CliPlugins.NoFlagDropsTheHook", () => {
  const forbidden = forbiddenList();
  assert.ok(forbidden.size > 0, "no forbidden argument was read");
  for (const must of ["--dangerously-skip-permissions", "--always-approve", "bypassPermissions", "acceptEdits", "auto",
    "danger-full-access", "--dangerously-bypass-hook-trust", "--safe-mode", "--bare", "--pure", "--allowedTools", "--disallowedTools"]) {
    assert.ok(forbidden.has(must), `${must} is not on the list`);
  }
  // A literal is judged whole and by each side of an equals sign, so --permission-mode=bypassPermissions is caught by the value
  // it carries and --allowedTools=Read by the flag it names.
  const forbids = (literal) => {
    if (forbidden.has(literal)) return true;
    const equals = literal.indexOf("=");
    return equals !== -1 && (forbidden.has(literal.slice(0, equals)) || forbidden.has(literal.slice(equals + 1)));
  };
  assert.equal(forbids("--permission-mode=bypassPermissions"), true);
  assert.equal(forbids("--allowedTools=Read"), true);
  assert.equal(forbids("--effort=high"), false);
});
