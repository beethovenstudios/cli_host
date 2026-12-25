// transcript.js: the one text a CLI session is opened with when the CLI holds none of the conversation (a fresh session),
// made the same for every caller that opens one: a plain call (call.js), a named conversation that cannot extend the
// session it held (conversation.js) and a coordinator whose seat is taken again (coordinator.js).
//
// Contract (frozen):
//
//   transcriptOf(turns, options)   one text for @p turns (the system messages already out), each turn keeping its
//                                  `brief` (the number of the brief it is) and `opens` (true when it opens a piece of work).
//                                  options.line(message) makes one turn's text (default: the cli_host.transcript section);
//                                  options.lead(turns) may change the turns that will be shown (a
//                                  caller puts the user's answers and the turn's context on the first of them);
//                                  options.limit is the longest prompt the CLI takes (the facts' prompt_chars), 0 for none.
//   boundedText(lines, limit)      the lines of turns that are not the start of anything (the turns a kept session lacks), joined by a
//                                  blank line and bound by @p limit as an unmarked transcript is.
//   keepMarks(target, message)     copies the two brief fields of @p message onto @p target, which is returned; every
//                                  rebuild of a message in the library calls it, so no copy drops them.
//
// The start: the text starts at the newest turn marked `opens`. A wake (a coordinator's news, marked with a brief number
// and no `opens`) is never a start: it is news on top of what came before. When turns before the start are left out and
// the start is brief 2 or later, the text is led by cli_host.transcript_earlier, naming the earlier briefs the agent can
// read with read_brief. With no turn marked `opens`, every turn is the text, exactly as before briefs.
//
// The bound, when the facts name prompt_chars and the text is longer: with a start, the start request is kept whole and
// first and the lead line always stands; the turns after it are kept newest first while they fit, the newest of them whole
// even past the limit, and cli_host.transcript_left_out says how many between them were dropped. With no start, the newest
// message is kept whole and last, the turns before it newest first while they fit, and the line saying how many were left
// out leads. A CLI given more than it takes cuts the request: the Grok CLI kept the head and the tail of every writer
// request past about 19,000 characters and dropped the middle, where the green's directive stood.

import * as facts from "./facts.js";

/** The text of one message's content. */
function contentOf(message) {
  if (message === undefined || message === null) {
    return "";
  }
  return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}

/** A line that would read as a turn's heading, whatever its case or spacing, with either colon. */
const HEADING = /(^|[\r\n\u{2028}\u{2029}])(?=[^\S\r\n\u{2028}\u{2029}]*(?:[\u{200b}-\u{200d}\u{feff}][^\S\r\n\u{2028}\u{2029}]*)*(?:user|assistant|system|tool)[^\S\r\n\u{2028}\u{2029}]*[:\u{ff1a}])/giu;

/** @p words with a mark ahead of every line that would read as a heading: it reads the same and heads no turn. */
function unheaded(words) {
  return words.replace(HEADING, "$1> ");
}

/** The content of @p message as a transcript shows it. Under headings only the person's own words may look like one: an
 *  assistant's or a tool's text is marked, and so is what Beethoven put around a user message's words (its notes, its
 *  memories) and the whole of a message that carries another agent's words. */
export function transcriptContent(message) {
  const content = contentOf(message);
  if (message.role !== "user") {
    return unheaded(content);
  }
  const bare = !Array.isArray(message.segments) || message.segments.length === 0;
  const own = typeof message.text === "string" ? message.text : bare ? content : "";
  const at = own === "" || own.includes("<ephemeral-message") ? -1 : content.lastIndexOf(own);
  if (at < 0) {
    return unheaded(content);
  }
  return unheaded(content.slice(0, at)) + own + unheaded(content.slice(at + own.length));
}

/** One turn as the cli_host.transcript section forms it. */
function defaultLine(message) {
  const form = facts.prompt("cli_host.transcript");
  return form.split("{role}").join(String(message.role)).split("{content}").join(transcriptContent(message));
}

/** The brief number @p message carries; 0 for a message that is no brief. */
function briefOf(message) {
  return message !== null && typeof message === "object" && typeof message.brief === "number" && message.brief > 0
    ? Math.floor(message.brief)
    : 0;
}

/** Whether @p message is a request that opens a piece of work. */
function opensWork(message) {
  return briefOf(message) > 0 && message.opens === true;
}

export function keepMarks(target, message) {
  const brief = briefOf(message);
  if (brief > 0) {
    target.brief = brief;
    if (message.opens === true) {
      target.opens = true;
    }
  }
  return target;
}

/** The index of the newest turn that opens work; -1 when none does. */
function startOf(turns) {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (opensWork(turns[i])) {
      return i;
    }
  }
  return -1;
}

/** The line saying @p count messages were left out. */
function leftOutLine(count) {
  return facts.words("cli_host.transcript_left_out", { count: count });
}

/** Every turn's line, bounded by @p limit as before briefs: the newest whole and last, the turns before it while they
 *  fit, newest first and in their order, and a line leading them that says how many earlier ones were left out. */
function unmarked(lines, limit) {
  const whole = lines.join("\n\n");
  if (!(limit > 0) || whole.length <= limit || lines.length < 2) {
    return whole;
  }
  // The note is counted as if every turn but the newest were left out: its number never grows longer than that.
  const noteRoom = leftOutLine(lines.length - 1).length + 2;
  const kept = [lines[lines.length - 1]];
  let used = kept[0].length + noteRoom;
  for (let i = lines.length - 2; i >= 0; i--) {
    const cost = lines[i].length + 2;
    if (used + cost > limit) {
      break;
    }
    kept.unshift(lines[i]);
    used += cost;
  }
  const dropped = lines.length - kept.length;
  if (dropped === 0) {
    return kept.join("\n\n");
  }
  return [leftOutLine(dropped)].concat(kept).join("\n\n");
}

/** The start request's line @p head, led by @p earlier when it is not empty, then the turns after it (@p rest), bounded
 *  by @p limit: the lead and the start always stand, the newest after it whole, the others newest first while they fit,
 *  and a line between the start and the kept turns says how many were dropped. */
function fromStart(earlier, head, rest, limit) {
  const opening = earlier !== "" ? [earlier, head] : [head];
  const whole = opening.concat(rest).join("\n\n");
  if (!(limit > 0) || whole.length <= limit || rest.length < 2) {
    return whole;
  }
  const noteRoom = leftOutLine(rest.length - 1).length + 2;
  const kept = [rest[rest.length - 1]];
  let used = opening.join("\n\n").length + noteRoom + kept[0].length + 2;
  for (let i = rest.length - 2; i >= 0; i--) {
    const cost = rest[i].length + 2;
    if (used + cost > limit) {
      break;
    }
    kept.unshift(rest[i]);
    used += cost;
  }
  const dropped = rest.length - kept.length;
  if (dropped === 0) {
    return opening.concat(kept).join("\n\n");
  }
  return opening.concat([leftOutLine(dropped)], kept).join("\n\n");
}

/** The text of @p lines (each turn's own line) joined by a blank line and bound by @p limit, for a caller whose turns are
 *  not the start of anything: a kept session sent only the turns it lacks. The newest line is whole and last, the lines
 *  before it are kept newest first while they fit, and a line leading them says how many were left out. */
export function boundedText(lines, limit) {
  return unmarked(lines, typeof limit === "number" ? limit : 0);
}

export function transcriptOf(turns, options) {
  const opts = options !== undefined && options !== null ? options : {};
  const line = typeof opts.line === "function" ? opts.line : defaultLine;
  const limit = typeof opts.limit === "number" ? opts.limit : 0;
  const list = Array.isArray(turns) ? turns : [];
  const start = startOf(list);
  let shown = start < 0 ? list : list.slice(start);
  if (typeof opts.lead === "function") {
    shown = opts.lead(shown);
  }
  const lines = shown.map(line);
  if (start < 0 || lines.length === 0) {
    return unmarked(lines, limit);
  }
  // The earlier briefs are named only when turns before the start were left out and there are earlier briefs to read.
  const number = briefOf(list[start]);
  const earlier = start > 0 && number > 1
    ? facts.words("cli_host.transcript_earlier", { last: number - 1 })
    : "";
  return fromStart(earlier, lines[0], lines.slice(1), limit);
}
