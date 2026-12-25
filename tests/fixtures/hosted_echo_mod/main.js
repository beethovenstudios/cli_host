// Fixture: a vendor plugin whose one process carries subagents that Beethoven starts and continues by orders, through a mod of the
// plugin's own that the process loads (hosted_echo_host's translator, speaking orders).

import { runCli } from "plugin:cli_host/host.js";
import * as vendor from "./lib/vendor.js";

export const { start, stop, onProvide, onCapability, onEvent } = runCli(vendor);
