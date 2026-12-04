// The bootstrap a plugin repository's tests import (a copy lives in each repository as tests/beethoven.mjs; --plugin-check
// refuses a copy that differs from this one). It finds the installed Beethoven by BVN_BEETHOVEN, else beethoven-server on
// the search path, and imports the helper that sits beside that program.
// SPDX-License-Identifier: Apache-2.0

import { existsSync } from "node:fs";
import { after } from "node:test";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

function program() {
  const named = process.env.BVN_BEETHOVEN;
  if (named) return named;
  const file = process.platform === "win32" ? "beethoven-server.exe" : "beethoven-server";
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(folder, file);
    if (folder && existsSync(candidate)) return candidate;
  }
  throw new Error("Beethoven is not installed: set BVN_BEETHOVEN to beethoven-server or put it on the PATH");
}

const found = program();
const helper = await import(pathToFileURL(join(dirname(found), "plugin_run", "plugin_run.mjs")).href);

/** An engine of the installed Beethoven in run mode, as the helper's beethoven() makes one. */
export const beethoven = (options = {}) => helper.beethoven({ program: found, ...options });

/** The file's one engine process, made on the first case that asks for an engine. */
let fileEngine = null;

/** An engine for one case, over the file's shared engine process (reset between cases). The case ends it with stop(); a case that
 *  needs two engines at once starts the second with beethoven(). */
export const caseEngine = () => {
  fileEngine ??= helper.engineProcess({ program: found });
  return fileEngine.caseEngine();
};

// This module is for test files only: each file's process quits when the file ends.
after(() => fileEngine?.quit());
