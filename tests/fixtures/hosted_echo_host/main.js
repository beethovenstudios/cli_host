// Fixture: a vendor plugin whose one process holds a conversation that carries other agents as subagents. It hands its
// translator to the cli_host library and exports what the library returns.

import { runCli } from "plugin:cli_host/host.js";
import * as vendor from "./lib/vendor.js";

export const { start, stop, onProvide, onCapability, onEvent } = runCli(vendor);
