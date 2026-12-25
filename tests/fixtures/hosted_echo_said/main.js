// Fixture: hosted_echo with a translator that writes a message's words its own way (cliSaid). lib/vendor.js, cli.json and
// config.json are hosted_echo's, copied.

import { runCli } from "plugin:cli_host/host.js";
import * as echo from "./lib/vendor.js";

/** Each piece on a line of its own, led by its writer and its name. */
const cliSaid = (pieces) => pieces.map((one) => `[${one.author}|${one.name}] ${one.text}`).join("\n");

export const { start, stop, onProvide, onCapability } = runCli(Object.assign({}, echo, { cliSaid }));
