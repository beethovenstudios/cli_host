// The hooks of a session and the trust the CLI wants for each. Codex runs a hook given by configuration only when
// the hash stored for it equals the hash it computes of the hook's identity; an untrusted hook is skipped with no
// word. The identity is the event (snake case), the matcher (left out when the group has none) and the handler,
// written as JSON with its keys in order and no spaces, and the hash is "sha256:" and the SHA-256 of that text.

import { sha256Hex } from "./sha256.js";
import { literal } from "plugin:cli_host/lib/toml.js";

// The events the plugin hooks: before every tool, and when a prompt is submitted. The mode takes nothing after a tool
// (what a served call brings rides the prompt hook), so no hook runs then: one would start the shell and the relay a
// second time for every call, for nothing.
export const EVENTS = [
  { name: "PreToolUse", snake: "pre_tool_use", listed: "preToolUse", matcher: "*" },
  { name: "UserPromptSubmit", snake: "user_prompt_submit", listed: "userPromptSubmit", matcher: null },
];

// The seconds a hook may run when its configuration names none.
const DEFAULT_TIMEOUT_S = 600;

// A JSON string with every character past ASCII written as a \u escape, as the CLI's own encoder writes it.
function jsonText(text) {
  return JSON.stringify(text).replace(/[^\x00-\x7f]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

// The trust hash of a hook: @p snake is the event in snake case, @p matcher a text or null, @p command its command
// line and @p timeout its seconds.
export function trustHash(snake, matcher, command, timeout) {
  const seconds = timeout > 0 ? timeout : DEFAULT_TIMEOUT_S;
  const handler = '{"async":false,"command":' + jsonText(command) + ',"timeout":' + seconds + ',"type":"command"}';
  const identity = '{"event_name":' + jsonText(snake) + ',"hooks":[' + handler + "]" +
                   (matcher === null || matcher === undefined ? "" : ',"matcher":' + jsonText(matcher)) + "}";
  return "sha256:" + sha256Hex(identity);
}

// The hook groups of the configuration file, as the tables cli_host/lib/toml.js writes: one group for each event, running
// @p line. A @p timeout above zero is written as the hook's own, in seconds; otherwise the CLI's default applies.
export function hooksTable(line, timeout) {
  const out = {};
  for (const ev of EVENTS) {
    const hook = { type: "command", command: literal(line), timeout: timeout > 0 ? timeout : undefined };
    out[ev.name] = [{ matcher: ev.matcher === null ? undefined : ev.matcher, hooks: [hook] }];
  }
  return out;
}

// The trust entries for the configuration file whose path is @p file, as the CLI keys them: the path, the event,
// the group and the place in the group. The tables of hooks.state.
export function trustTable(file, line, timeout) {
  const out = {};
  for (const ev of EVENTS) {
    out[file + ":" + ev.snake + ":0:0"] = { trusted_hash: trustHash(ev.snake, ev.matcher, line, timeout) };
  }
  return out;
}

// The edit that trusts the hooks of a listing that run @p line and are not trusted yet, or null when there is none
// to trust. @p listing is the answer to the request that lists hooks.
export function trustEdit(listing, line) {
  const value = {};
  let count = 0;
  for (const entry of hooksOf(listing)) {
    if (entry.command !== line || entry.trustStatus === "trusted") continue;
    const snake = String(entry.eventName).replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
    value[entry.key] = { trusted_hash: trustHash(snake, entry.matcher, entry.command, entry.timeoutSec) };
    count++;
  }
  if (count === 0) return null;
  return { edits: [{ keyPath: "hooks.state", mergeStrategy: "upsert", value }], reloadUserConfig: true };
}

// The hooks a listing names, flattened.
export function hooksOf(listing) {
  const out = [];
  const data = listing && listing.result && Array.isArray(listing.result.data) ? listing.result.data : [];
  for (const group of data) {
    for (const hook of Array.isArray(group.hooks) ? group.hooks : []) out.push(hook);
  }
  return out;
}

// Whether every hook of a listing that runs @p line is trusted, and at least one of each of our events is there.
export function allTrusted(listing, line) {
  const ours = hooksOf(listing).filter((h) => h.command === line);
  for (const ev of EVENTS) {
    if (!ours.some((h) => h.eventName === ev.listed && h.trustStatus === "trusted")) return false;
  }
  return ours.every((h) => h.trustStatus === "trusted");
}
