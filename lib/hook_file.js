// The command file a hook of the CLI runs: the relay's hook line, which C++ built and checked for the command shell,
// as the file's one line. The library keeps it once, and codex_cli, grok_cli and antigravity_cli import it as
// plugin:cli_host/lib/hook_file.js.
//
// The line starts with @, so the command shell does not echo it, and ends with \r\n. With @p withArg the line passes
// the file's first argument on (" %1"), for a CLI whose hook command names its moment as that argument. A relay with
// no line gives a file of the @ alone.

// The text of the command file that runs the hook line of @p relay.
export function hookCommandFile(relay, withArg) {
  const line = relay && typeof relay.hook_line === "string" ? relay.hook_line : "";
  return "@" + line + (withArg ? " %1" : "") + "\r\n";
}
