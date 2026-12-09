// A stand-in MCP server for the probes: stdio, one JSON message a line, one tool named echo that answers its text. A CLI that
// names a server's tools in a subagent's definition needs the server to list them; nothing here is served for a purpose.
// SPDX-License-Identifier: Apache-2.0

import { createInterface } from "node:readline";

const TOOL = { name: "echo", description: "Answers the text it is given.",
               inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } };

// One handler per method; a request with an id is answered, a notification is not.
const METHODS = {
  initialize: (message) => ({ protocolVersion: (message.params && message.params.protocolVersion) || "2024-11-05",
                              capabilities: { tools: {} }, serverInfo: { name: "probe-stub", version: "1" } }),
  "tools/list": () => ({ tools: [TOOL] }),
  "tools/call": (message) => ({ content: [{ type: "text", text: JSON.stringify({ echoed: (message.params.arguments || {}).text }) }] }),
  ping: () => ({}),
};

createInterface({ input: process.stdin }).on("line", (text) => {
  if (text.trim() === "") return;
  let message;
  try {
    message = JSON.parse(text);
  } catch (failure) {
    process.stderr.write(`stub_mcp: a line that is not JSON: ${failure.message}\n`);
    return;
  }
  if (message.id === undefined) return;
  const handler = Object.prototype.hasOwnProperty.call(METHODS, message.method) ? METHODS[message.method] : null;
  const answer = handler === null
    ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `no method ${message.method}` } }
    : { jsonrpc: "2.0", id: message.id, result: handler(message) };
  process.stdout.write(JSON.stringify(answer) + "\n");
});
