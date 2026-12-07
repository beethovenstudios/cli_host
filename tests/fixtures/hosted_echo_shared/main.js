// Fixture: a vendor plugin whose one server process carries many sessions at once. It hands its translator to the
// cli_host library and exports what the library returns.
//
// onRequest({body: {export: "cliHook" | "cliHookReply" | "installArgv", params}}) answers what the
// translator's export of that name returns for params, so a case can read the translator's words without a process.

import { runCli } from "plugin:cli_host/host.js";
import * as vendor from "./lib/vendor.js";

export const { start, stop, onProvide, onCapability, onEvent } = runCli(vendor);

export function onRequest(params) {
  const body = params !== null && typeof params === "object" && params.body !== null && typeof params.body === "object"
    ? params.body
    : {};
  if (body.export === "cliHook") {
    return vendor.cliHook(body.params);
  }
  if (body.export === "cliHookReply") {
    return vendor.cliHookReply(body.params);
  }
  if (body.export === "installArgv") {
    return vendor.installArgv(body.params);
  }
  return { refused: "no_such_export" };
}
