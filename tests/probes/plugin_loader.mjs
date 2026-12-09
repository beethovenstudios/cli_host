// The one module resolve hook every probe loads: a plugin's library imports its shared code as "plugin:cli_host/<path>", a
// specifier only the engine knows. Under plain Node this hook maps it to the file of the checkout that BVN_PLUGIN_CHECKOUTS
// names (the folder holding the plugin clones), so a probe can import a plugin's vendor.js and call its cliStart.
//
// Run a probe as: BVN_PLUGIN_CHECKOUTS=<folder of the clones> node --import <this file> <probe>.mjs ...
// SPDX-License-Identifier: Apache-2.0

import { register } from "node:module";
import { isMainThread } from "node:worker_threads";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PREFIX = "plugin:";

// The folder the hook resolves against; set once in the hook thread by initialize().
let folder = "";

/** Called once in the hook thread with the data register() was given. */
export async function initialize(data) {
  folder = data.folder;
}

/** Maps a "plugin:<clone>/<path>" specifier to the file of the checkout; every other specifier is left to Node. */
export async function resolve(specifier, context, next) {
  if (specifier.startsWith(PREFIX)) {
    return next(pathToFileURL(join(folder, specifier.slice(PREFIX.length))).href, context);
  }
  return next(specifier, context);
}

// The main thread registers this same file as the hook; the hook thread loads it too and must not register again.
if (isMainThread) {
  const checkouts = process.env.BVN_PLUGIN_CHECKOUTS;
  if (typeof checkouts !== "string" || checkouts === "") {
    throw new Error("plugin_loader: set BVN_PLUGIN_CHECKOUTS to the folder that holds the plugin clones (cli_host, claude_code_cli, ...)");
  }
  register(import.meta.url, { data: { folder: checkouts } });
}
