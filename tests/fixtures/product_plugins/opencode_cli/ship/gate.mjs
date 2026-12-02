// The gate module OpenCode loads in its own process, named in the config's plugin list. Beethoven copies this file into
// a session's .bvn folder as it stands; what one start gives it is written beside it as gate.json and read once, at
// the module's load, from the module's own folder:
//   hook  the words that start Beethoven's hook, as a list (the program, then its arguments), so no shell quotes them;
//   mode  the mode the process runs on ("server" or "mcp");
//   mark  the path, relative to a session's folder, of the file that says the session asks for its turn's context.
//
// It starts the hook for every call before it runs, for every result, for every model request that asks for the
// turn's context, for every retry status OpenCode publishes (the only word a spent quota gives) and for every model step
// that finished (its token counts, which the prompt's response gives only for the last step of a turn); it applies the hook's answer to the tool's arguments in place, appends to a result, replaces a result with Beethoven's own answer, adds to the
// system prompt, or throws the text of a refusal, which the model reads as the tool's failure. Settings that cannot be
// read leave it no hook to start, so every call it sees fails rather than runs unchecked.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The start's settings from gate.json beside this file, or null when they cannot be read.
function readSettings() {
  try {
    const parsed = JSON.parse(readFileSync(new URL("./gate.json", import.meta.url), "utf8"));
    return parsed !== null && typeof parsed === "object" ? parsed : null;
  } catch (e) {
    return null;
  }
}

const SETTINGS = readSettings();
const HOOK = SETTINGS && Array.isArray(SETTINGS.hook) ? SETTINGS.hook : [];
const SERVER = SETTINGS !== null && SETTINGS.mode === "server";
const MARK = SETTINGS && typeof SETTINGS.mark === "string" ? SETTINGS.mark : "";

// Starts the hook with the payload on its stdin and answers what it printed; a hook that fails or prints no JSON
// refuses the call.
function ask(payload) {
  return new Promise((resolve, reject) => {
    if (HOOK.length === 0) {
      reject(new Error("beethoven gate: its settings name no hook to start"));
      return;
    }
    let out = "";
    const child = spawn(HOOK[0], HOOK.slice(1), { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    child.on("error", (e) => reject(new Error("beethoven gate: the hook could not start: " + e.message)));
    child.stdout.on("data", (d) => { out += d; });
    child.on("close", (code) => {
      if (code !== 0) { reject(new Error("beethoven gate: the hook failed (exit " + code + ")")); return; }
      try { resolve(JSON.parse(out || "{}")); }
      catch (e) { reject(new Error("beethoven gate: the hook answered something that is not JSON")); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export const BeethovenGate = async ({ directory } = {}) => {
  // The module may be loaded twice in one process; each load keeps its own maps.
  const parents = new Map();
  // Whether each session's model requests ask for the turn's context, learned once per session (the server mode).
  const asks = new Map();
  // The answers Beethoven gave as the output of a call, by call id, until the call's after-tool hook replaces the output.
  const answered = new Map();
  // The ids of the assistant messages whose tokens were handed to the hook: OpenCode publishes a message again at each of
  // its changes, and a step's tokens count once.
  const counted = new Set();
  const marked = (dir) => MARK !== "" && typeof dir === "string" && dir !== "" && existsSync(join(dir, MARK));
  // On the leading mode the process is the coordinator's one conversation, so every model request asks. On the server mode
  // the process carries plain calls beside leads: a plain call sends its whole prompt and has no turn context, so only
  // a session whose folder holds the mark (a coordinator's), or whose parent's does (a coordinator's writer), asks; the rest never
  // start the hook for a model request. A session this load never saw created is judged by the load's own folder:
  // with one instance per folder, that folder is the session's.
  const asksFor = (sid) => {
    if (!SERVER) return true;
    if (!asks.has(sid)) asks.set(sid, marked(directory));
    return asks.get(sid);
  };
  // One function for each type of event OpenCode publishes on its plugin bus that the gate reads; each takes the event's
  // properties. An event of any other type is none of the gate's business.
  const events = {
    // A session is created: its parent is remembered, and whether its model requests ask for the turn's context.
    "session.created": async (properties) => {
      const info = properties.info;
      if (!info) return;
      if (info.parentID) parents.set(info.id, info.parentID);
      // On the server mode a coordinator's subagent (its writer) asks as its coordinator does; it also shares the coordinator's folder.
      if (SERVER) asks.set(info.id, (info.parentID && asks.get(info.parentID) === true) || marked(info.directory));
    },
    // A session's status changed. Only a retry is told to Beethoven: OpenCode retries a request the provider refused
    // (a spent free quota among them) and never answers the prompt meanwhile, so this is the only place that says so.
    // Busy and idle are left alone. An event refuses nothing, so the hook's answer is not read. A hook that fails is only said.
    "session.status": async (properties) => {
      const status = properties.status;
      if (!status || status.type !== "retry") return;
      const action = status.action && typeof status.action === "object" ? status.action : {};
      try {
        await ask({ event: "status", sessionID: properties.sessionID, parentID: parents.get(properties.sessionID),
                                   status: status.type, reason: action.reason, message: status.message, attempt: status.attempt,
                                   next: status.next });
      } catch (e) {
        console.error("beethoven gate: a retry status could not be handed to the hook: " + e.message);
      }
    },
    // A message changed. An assistant message that has finished (its completed time is set) is one model step of a turn: its
    // tokens are handed to Beethoven once, with its session, so the turn's usage is the sum of its steps. The prompt's response
    // carries the last step's tokens alone. An event refuses nothing, so the hook's answer is not read.
    "message.updated": async (properties) => {
      const info = properties.info;
      if (!info || info.role !== "assistant" || !info.time || !info.time.completed || !info.tokens) return;
      if (counted.has(info.id)) return;
      counted.add(info.id);
      try {
        await ask({ event: "usage", sessionID: info.sessionID, parentID: parents.get(info.sessionID), messageID: info.id,
                    tokens: info.tokens });
      } catch (e) {
        console.error("beethoven gate: a step's tokens could not be handed to the hook: " + e.message);
      }
    },
  };
  return {
    event: async ({ event }) => {
      const handle = Object.prototype.hasOwnProperty.call(events, event.type) ? events[event.type] : undefined;
      if (handle) await handle(event.properties || {});
    },
    "tool.execute.before": async (input, output) => {
      const answer = await ask({ event: "before", tool: input.tool, sessionID: input.sessionID,
                                 parentID: parents.get(input.sessionID), callID: input.callID, args: output.args });
      // A call Beethoven refuses is refused here, never rewritten: OpenCode records a running tool's input from the
      // object this hook rewrote, but a call that fails here keeps the model's own input in its history.
      if (answer.deny) throw new Error(answer.deny);
      // A lookup Beethoven answered itself: the model's command is left exactly as it wrote it, so its history keeps it, and
      // the tool runs it in the session's folder (the answer's merge sets only its clock). Nothing the tool prints reaches
      // the model: the after-tool hook replaces the output with Beethoven's answer. That run is harmless because Beethoven
      // admits only the read-only lookups its facts list, one command each, with no second command or redirection.
      if (typeof answer.output === "string") {
        answered.set(input.callID, answer.output);
        if (typeof directory === "string" && directory !== "") output.args.workdir = directory;
      }
      if (answer.args) {
        // The tool runs on the object it was handed, so the arguments are changed in place. A rewrite that names
        // only the arguments it sets (merge) leaves the others as the model gave them.
        if (!answer.merge) for (const k of Object.keys(output.args)) if (!(k in answer.args)) delete output.args[k];
        Object.assign(output.args, answer.args);
      }
    },
    "tool.execute.after": async (input, output) => {
      const answer = await ask({ event: "after", tool: input.tool, sessionID: input.sessionID,
                                 parentID: parents.get(input.sessionID), callID: input.callID, args: input.args,
                                 title: output.title, output: output.output, metadata: output.metadata });
      // The output of a call Beethoven answered is its answer, whatever the tool printed.
      if (answered.has(input.callID)) {
        output.output = answered.get(input.callID);
        answered.delete(input.callID);
      }
      if (answer.append) output.output = String(output.output == null ? "" : output.output) + answer.append;
    },
    // The hook on every model request that asks, which hands the turn's context to the request.
    "experimental.chat.system.transform": async (input, output) => {
      if (!asksFor(input.sessionID)) return;
      const answer = await ask({ event: "system", sessionID: input.sessionID, parentID: parents.get(input.sessionID),
                                 model: input.model && input.model.id, system_parts: output.system.length,
                                 system_chars: output.system.join("").length });
      if (answer.add) output.system.push(answer.add);
    },
  };
};
