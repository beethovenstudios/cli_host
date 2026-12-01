// A recorded JSON-RPC exchange of a CLI (the Agent Client Protocol captures) played to one made-up process: each request the library
// wrote is answered with the recorded response for its method.
// SPDX-License-Identifier: Apache-2.0
//
// A replay is a list of steps, the recorded lines in their order, each { dir, line }: "out" is what the client wrote to the CLI,
// "in" what the CLI wrote back; any other dir ("note", "end") is skipped.
//  - An "out" request waits until the library has written a request of the same method that no earlier step took, and keeps which
//    of the library's ids stands for the recorded id (the library numbers its own requests).
//  - An "out" notification waits until the library has written one of that method.
//  - An "out" line with no method is the driver's answer to a request of the CLI: skipped.
//  - An "in" response (an id and no method) is printed under the library's id of the request it answers: re-keyed.
//  - Any other "in" line is printed as recorded.
// Every string of every line has the folder marks rewritten (withFolder: "<session>" and "<run>" to a case's folders); a string a mark
// was rewritten in has its backslashes turned to forward slashes. No clock is read: each step waits on the event of the library's
// write to the process's input (bounded by the helper's guard).

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const METHODS = {
  initialize: "initialize", authenticate: "authenticate", new: "session/new", prompt: "session/prompt",
  model: "session/set_config_option", set: "session/set_config_option", thread: "thread/start", turn: "turn/start",
  hooks: "hooks/list", hooks_after: "hooks/list", trust: "config/batchWrite", interrupt: "turn/interrupt",
};

const hasId = (message) => message !== null && typeof message === "object" && message.id !== undefined && message.id !== null;
const methodOf = (message) => (message !== null && typeof message === "object" && typeof message.method === "string" ? message.method : "");

/** The path of the committed capture @p file of the vendor @p vendor (tests/fixtures/cli_plugins/<vendor>/). */
export const capturePath = (vendor, file) => join(here, "..", "..", "..", "..", "tests", "fixtures", "cli_plugins", vendor, file);

export class AcpReplay {
  /** A replay of @p steps. */
  constructor(steps) {
    this.steps = steps;
    this.at = 0;
    this.why = "";
    this.folders = [];
    this.ids = new Map();
    this.written = [];
    this.matched = [];
    this.printed = [];
  }

  /** The replay of an older tagged recording's text: a response carrying a tag gets an "out" step of the tag's method before it. */
  static ofNdjson(text) {
    const steps = [];
    for (const line of text.split(/\r?\n/)) {
      if (line === "") continue;
      const message = JSON.parse(line);
      if (methodOf(message) === "" && typeof message.tag === "string") {
        const method = METHODS[message.tag.split(":")[0]];
        if (method === undefined) throw new Error(`a recorded response carries a tag of no known method: ${message.tag}`);
        steps.push({ dir: "out", line: { jsonrpc: "2.0", method, id: message.id ?? null } });
        delete message.tag;
      }
      steps.push({ dir: "in", line: message });
    }
    return new AcpReplay(steps);
  }

  /** From now on every string of a step's line has @p mark replaced by @p folder. */
  withFolder(mark, folder) {
    const found = this.folders.find((one) => one[0] === mark);
    if (found) found[1] = folder;
    else this.folders.push([mark, folder]);
    return this;
  }

  rewritten(value) {
    if (typeof value === "string") {
      let text = value;
      let replaced = false;
      for (const [mark, folder] of this.folders) {
        if (mark !== "" && text.includes(mark)) { text = text.split(mark).join(folder); replaced = true; }
      }
      return replaced ? text.replaceAll("\\", "/") : text;
    }
    if (Array.isArray(value)) return value.map((one) => this.rewritten(one));
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, this.rewritten(one)]));
    return value;
  }

  /** The first line the library wrote that no step took and @p wanted accepts, taken; waits for each further line until one is. */
  async takeWritten(process, wanted) {
    for (;;) {
      for (const one of this.written) {
        if (!one.taken && wanted(one.message)) { one.taken = true; return one.message; }
      }
      await process.awaitLines(this.written.length + 1);
      const lines = process.lines();
      for (let place = this.written.length; place < lines.length; place++) this.written.push({ message: lines[place], taken: false });
    }
  }

  /** Plays every step left against @p process; answers true when all were played (`why` says otherwise). */
  async play(process) {
    for (; this.at < this.steps.length; this.at++) {
      if (!(await this.playStep(process, this.steps[this.at]))) return false;
    }
    return true;
  }

  async playStep(process, step) {
    const line = this.rewritten(step?.line);
    if (line === null || typeof line !== "object") return true;
    const method = methodOf(line);
    if (step.dir === "out") {
      if (method === "") return true;
      const request = hasId(line);
      const written = await this.takeWritten(process, (message) => methodOf(message) === method && hasId(message) === request);
      if (request) this.ids.set(JSON.stringify(line.id), written.id);
      this.matched.push({ recorded: line, written });
      return true;
    }
    if (step.dir !== "in") return true;
    const message = { ...line };
    if (method === "" && hasId(line)) {
      const found = this.ids.get(JSON.stringify(line.id));
      if (found === undefined) {
        this.why = `step ${this.at}: a recorded response to request ${JSON.stringify(line.id)}, which the library never wrote`;
        return false;
      }
      message.id = found;
      delete message.tag;
    }
    process.printRaw(`${JSON.stringify(message)}\n`);
    this.printed.push(message);
    return true;
  }

  /** The library's id of the request recorded under @p recordedId; undefined when no step took one for it. */
  writtenIdOf(recordedId) { return this.ids.get(JSON.stringify(recordedId)); }
}

/** The text of the committed capture @p file of the vendor @p vendor. */
export const readCapture = (vendor, file) => readFileSync(capturePath(vendor, file), "utf8");
