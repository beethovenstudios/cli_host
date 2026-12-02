// The CLI's patch tool takes one text, a patch:
//
//   *** Begin Patch
//   *** Add File: <path>          then each line of the new file, a plus sign first
//   *** Update File: <path>       then hunks: an @@ line, and lines led by a space, a minus or a plus sign
//   *** Move to: <path>           optional, right after an Update File line
//   *** Delete File: <path>
//   *** End Patch
//
// Beethoven serves a patch of one file only: an added file is a created file, and an update of one hunk is one
// replacement of text. Anything else is not served.

// The operations of @p patch in order, or null when the text is no patch.
export function parsePatch(patch) {
  const lines = String(patch).split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (lines[0] !== "*** Begin Patch") return null;
  const ops = [];
  let op = null;
  let hunk = null;
  let ended = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === "*** End Patch") {
      ended = true;
      break;
    }
    if (line.startsWith("*** Add File: ")) {
      op = { op: "add", path: line.slice(14), lines: [] };
      hunk = null;
      ops.push(op);
    } else if (line.startsWith("*** Update File: ")) {
      op = { op: "update", path: line.slice(17), move: "", hunks: [] };
      hunk = null;
      ops.push(op);
    } else if (line.startsWith("*** Delete File: ")) {
      op = { op: "delete", path: line.slice(17) };
      hunk = null;
      ops.push(op);
    } else if (line.startsWith("*** Move to: ") && op && op.op === "update") {
      op.move = line.slice(13);
    } else if (line === "*** End of File") {
      continue;
    } else if (!op) {
      return null;
    } else if (op.op === "add") {
      if (!line.startsWith("+")) return null;
      op.lines.push(line.slice(1));
    } else if (op.op === "update") {
      if (line.startsWith("@@")) {
        hunk = [];
        op.hunks.push(hunk);
      } else {
        if (hunk === null) {
          hunk = [];
          op.hunks.push(hunk);
        }
        const coordinator = line.charAt(0);
        // An empty line stands for an empty line of context.
        if (line === "") hunk.push([" ", ""]);
        else if (coordinator === " " || coordinator === "-" || coordinator === "+") hunk.push([coordinator, line.slice(1)]);
        else return null;
      }
    } else {
      return null;
    }
  }
  return ended ? ops : null;
}

// The call Beethoven serves for @p patch: { tool, args, path } for a patch of one added file or one hunk of one
// file, or { refusal } for any other patch.
export function servedPatch(patch) {
  const ops = parsePatch(patch);
  if (ops === null || ops.length !== 1) return { refusal: "serve.denied" };
  const op = ops[0];
  if (op.op === "add") {
    return { tool: "create_file", args: { path: op.path, text: op.lines.length ? op.lines.join("\n") + "\n" : "" },
             path: op.path };
  }
  if (op.op === "update" && op.move === "" && op.hunks.length === 1) {
    const hunk = op.hunks[0];
    const before = hunk.filter((l) => l[0] !== "+").map((l) => l[1]);
    const after = hunk.filter((l) => l[0] !== "-").map((l) => l[1]);
    return { tool: "replace_text", args: { path: op.path, old: before.join("\n"), new: after.join("\n"), all: false },
             path: op.path };
  }
  return { refusal: "serve.denied" };
}

// @p patch with the path of its one file replaced by @p path: the patch the tool then applies to the staged copy.
export function retargetPatch(patch, path) {
  return String(patch).split("\n").map((line) => {
    for (const coordinator of ["*** Add File: ", "*** Update File: "]) {
      if (line.startsWith(coordinator)) return coordinator + path;
    }
    return line;
  }).join("\n");
}
