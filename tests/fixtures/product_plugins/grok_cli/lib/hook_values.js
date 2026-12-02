// The values the hook's configuration is written with. They are facts of the mcp block of cli.json, read through the
// library; the facts' sources say where each comes from.

import * as facts from "plugin:cli_host/lib/facts.js";

/** Seconds added to the key's hook time for the CLI's own hook timeout: the CLI's clock starts when it starts the shell that
 *  runs the command file (PowerShell for a path with a space), and a PowerShell start on a busy machine can take seconds
 *  before the relay's own clock begins. The fact `hook_start_margin_s`; 0 when the facts name none. */
export function startMarginS() {
  const margin = facts.modeFacts("mcp").hook_start_margin_s;
  return typeof margin === "number" && margin > 0 ? margin : 0;
}
