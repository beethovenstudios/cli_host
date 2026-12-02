import { runCli } from "plugin:cli_host/host.js";
import * as vendor from "./lib/vendor.js";

export const { start, stop, onProvide, onCapability } = runCli(vendor);
