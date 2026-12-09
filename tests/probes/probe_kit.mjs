// What every recording probe shares: a program started with its output read line by line and recorded as it arrives, waits that
// can never run for ever (each wait has a bound, and so has the whole run), a stop at the first fault, and small readers of the
// recorded lines. A probe is run by hand, one live request at a time, never by a test suite.
//
// Nothing here sleeps: a wait is for an event (a line, the end of the program), and its bound is only the guard that ends the run.
// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

/** A reason the run stops: a wait that ran out, a program that ended too soon, a file that already exists. */
export class Fault extends Error {}

/** A path with forward slashes, the form a CLI's command line and hook line take on every system. */
export const forward = (path) => path.replaceAll("\\", "/");

/** Stops (a Fault) when any of the files exists, so a second live request is never made over a recording by accident. */
export function requireAbsent(paths) {
  for (const path of paths) {
    if (existsSync(path)) throw new Fault(`${path} exists: a recording is made once; move it away first`);
  }
}

/** Writes the files a start asked for ({path, text}) under @p dir, creating folders; the text is written as given. */
export function writeFiles(dir, files) {
  for (const file of files) {
    const target = join(dir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.text);
  }
}

/** Appends one JSON line to a recording file. */
export function appendJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(value) + "\n");
}

/**
 * A program started and recorded. The recording file holds, in order: a note with the command line, every line written to the
 * program ({dir: "in"}), every line it wrote ({dir} absent: the line itself, as the CLI wrote it), its stderr as notes, and its
 * end. @p wholeMs bounds the whole run: past it the program is killed and every wait ends in a Fault.
 */
export class Program {
  constructor({ command, args, cwd, env, recording, wholeMs }) {
    this.recording = recording;
    this.lines = [];
    this.times = [];
    this.waiters = [];
    this.listeners = [];
    this.started = Date.now();
    this.exited = false;
    this.exitCode = null;
    this.stopping = false;
    appendJson(recording, { dir: "note", what: "start", command, argv: args, cwd });
    this.child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.ended = new Promise((resolve) => {
      this.endEnded = resolve;
      this.child.on("close", (code) => {
        this.exited = true;
        this.exitCode = code;
        appendJson(recording, { dir: "end", exit: code, t: this.seconds() });
        this.failWaiters(`the program ended (exit ${code}) before the event was seen`);
        resolve(code);
      });
    });
    this.child.on("error", (failure) => {
      console.error("probe: the program did not start:", failure.message);
      this.exited = true;
      this.failWaiters(`the program did not start: ${failure.message}`);
      this.endEnded(null);
    });
    this.child.stdin.on("error", (failure) => {
      console.error("probe: the program's input closed:", failure.message);
      appendJson(recording, { dir: "note", what: "stdin error", text: failure.message });
    });
    createInterface({ input: this.child.stdout }).on("line", (text) => this.take(text));
    createInterface({ input: this.child.stderr }).on("line", (text) => {
      appendJson(recording, { dir: "note", what: "stderr", t: this.seconds(), text });
    });
    const bound = AbortSignal.timeout(wholeMs);
    bound.addEventListener("abort", () => {
      appendJson(recording, { dir: "note", what: "whole-run bound passed", t: this.seconds(), ms: wholeMs });
      this.failWaiters(`the whole run passed its bound of ${wholeMs} ms`);
      this.child.kill();
    }, { once: true });
  }

  seconds() {
    return Math.round((Date.now() - this.started)) / 1000;
  }

  /** One line the program wrote: kept, recorded as it came, and offered to every wait. */
  take(text) {
    if (text.trim() === "") return;
    appendFileSync(this.recording, text + "\n");
    let line;
    try {
      line = JSON.parse(text);
    } catch (failure) {
      console.error("probe: a line that is not JSON:", text.slice(0, 120), failure.message);
      line = { raw: text };
    }
    this.lines.push(line);
    this.times.push(this.seconds());
    for (const listener of this.listeners) listener(line);
    for (const waiter of this.waiters.slice()) this.offer(waiter);
  }

  /** Calls @p listener with every line the program writes from now on (to answer a request of the program's own). */
  onLine(listener) {
    this.listeners.push(listener);
  }

  /** Writes one line (an object, as JSON) to the program and records it. */
  send(value) {
    appendJson(this.recording, { dir: "in", t: this.seconds(), line: value });
    this.child.stdin.write(JSON.stringify(value) + "\n");
  }

  /** Records a note of the probe's own in the recording. */
  note(what, extra = {}) {
    appendJson(this.recording, Object.assign({ dir: "note", what, t: this.seconds() }, extra));
  }

  offer(waiter) {
    const found = waiter.test(this.lines);
    if (!found) return;
    this.waiters = this.waiters.filter((w) => w !== waiter);
    waiter.resolve(found);
  }

  failWaiters(reason) {
    const stuck = this.waiters;
    this.waiters = [];
    for (const waiter of stuck) waiter.reject(new Fault(`${waiter.label}: ${reason}`));
  }

  /**
   * Waits for @p test(lines) to answer something truthy, which is the answer. Each call of it sees every line read so far, so an
   * event that already happened is found at once. Ends in a Fault past @p ms, or when the program ends first.
   */
  until(label, ms, test) {
    return new Promise((resolve, reject) => {
      const waiter = { label, test, resolve, reject };
      this.waiters.push(waiter);
      const guard = AbortSignal.timeout(ms);
      guard.addEventListener("abort", () => {
        if (!this.waiters.includes(waiter)) return;
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Fault(`${label}: nothing within ${ms} ms`));
      }, { once: true });
      this.offer(waiter);
      if (this.exited && this.waiters.includes(waiter)) {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Fault(`${label}: the program had already ended (exit ${this.exitCode})`));
      }
    });
  }

  /** Closes the program's input and waits for it to end, up to @p ms; a program still running then is killed. */
  async finish(ms = 15000) {
    if (!this.exited) this.child.stdin.end();
    const guard = AbortSignal.timeout(ms);
    const timedOut = new Promise((resolve) => guard.addEventListener("abort", () => resolve("late"), { once: true }));
    const outcome = await Promise.race([this.ended, timedOut]);
    if (outcome === "late" && !this.exited) {
      this.note("killed after its input closed", { ms });
      this.child.kill();
      await this.ended;
    }
  }

  /** Stops the program at once (the end of a run that met a fault). */
  async kill() {
    if (!this.exited) this.child.kill();
    await this.ended;
  }
}

/** The environment a start asked for: the process's own, the variables set added, the variables unset removed. */
export function environment(set, unset) {
  const env = Object.assign({}, process.env, set || {});
  for (const name of unset || []) delete env[name];
  return env;
}

/** The text blocks of a stream line's message, joined (an assistant line's words); "" when it has none. */
export function wordsOf(line) {
  const content = line && line.message ? line.message.content : null;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block && block.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n");
}

/** The first value held under @p key anywhere inside @p value (objects and lists), or undefined. */
export function deepFind(value, key) {
  if (value === null || typeof value !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(value, key)) return value[key];
  for (const inner of Object.values(value)) {
    const found = deepFind(inner, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Every distinct word of the form MARK-<letter><digits> in @p text, in order of first appearance. */
export function marksIn(text) {
  return [...new Set(String(text).match(/MARK-[A-Z]\d+/g) || [])];
}

/** The sentences of @p text that name @p mark (what a model said of it), for a person to read. */
export function sentencesAbout(text, mark) {
  return String(text).split(/(?<=[.!?\n])\s+/).filter((sentence) => sentence.includes(mark)).map((sentence) => sentence.trim());
}

/** Prints one line of a run's progress (to stderr, so a watcher sees it beside the program's own). */
export function say(text) {
  console.error(`probe: ${text}`);
}

/**
 * The prompt sections of a plugin's corpus file (prompts/system/<id>.en.xml) as {section id: text}, the form the library is given
 * at its start (facts.configure({prompts})): each <p> is a paragraph, paragraphs are joined by a blank line, and the XML escapes are undone.
 */
export function promptSections(path) {
  const xml = readFileSync(path, "utf8");
  const sections = {};
  for (const match of xml.matchAll(/<bvn-section id="([^"]+)"[^>]*>([\s\S]*?)<\/bvn-section>/g)) {
    const paragraphs = [...match[2].matchAll(/<p>([\s\S]*?)<\/p>/g)].map((one) => one[1]);
    const body = paragraphs.length > 0 ? paragraphs.join("\n\n") : match[2].trim();
    sections[match[1]] = body.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
  }
  return sections;
}

/**
 * Gives a library module the one engine call it makes outside the engine: bvn.call("asset.read", {path: "cli.json"}), answered with
 * the plugin's own facts file from @p cloneDir. A module that reads its facts (the ACP reader's block, a mode's facts) works under
 * plain Node once this has run; every other engine call answers "unavailable".
 */
export function engineStub(cloneDir) {
  globalThis.bvn = {
    call(name, request) {
      if (name === "asset.read" && request && request.path === "cli.json") {
        return { ok: true, result: { text: readFileSync(join(cloneDir, "cli.json"), "utf8") }, error_token: "" };
      }
      return { ok: false, result: null, error_token: "unavailable" };
    },
  };
}

/**
 * The variables that keep a program's own writes inside @p dir: its home, profile, application-data and temp folders all name
 * folders below it (created here). A CLI that keeps sessions, caches or logs under the user's home or the temp folder then leaves
 * nothing outside the run's folder. The run's folder is the only place the probe writes, and it is deleted after the recording.
 */
export function containedEnv(dir) {
  const places = { HOME: "os/home", USERPROFILE: "os/home", APPDATA: "os/appdata", LOCALAPPDATA: "os/localappdata", TEMP: "os/temp", TMP: "os/temp", TMPDIR: "os/temp" };
  const env = {};
  for (const name of Object.keys(places)) {
    const folder = join(dir, places[name]);
    mkdirSync(folder, { recursive: true });
    env[name] = folder;
  }
  return env;
}
