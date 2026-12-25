// transcript.js: the words a CLI reads, said so that each says who wrote it: the person, another agent, a page, or
// Beethoven. It is the one place that writes them, for a turn sent to a session that holds the conversation and for the text a
// session is opened with when the CLI holds none of it (a fresh session), made the same for every caller that opens one: a plain
// call (call.js) and a named conversation (conversation.js).
//
// A message is {role, content, pieces?, around?}: `pieces` are its own words as the host gives them ([{author, author_name,
// text}]; a message with none is Beethoven's, whole), and `around` the segments to write beside them, for a mode that names no
// context channel. The person's words stand in <from-person>, another agent's in <from-agent name="..">, a page's or a file's
// in <from-page name="..">, Beethoven's bare. No tag of this kind stands as one inside anybody's words. A vendor may write a
// message's words its own way (cliSaid(pieces), each {author, name, text}).
//
// Contract (frozen):
//
//   transcriptOf(turns, options)   one text for @p turns (the system messages already out), each turn keeping its
//                                  `brief` (the number of the brief it is) and `opens` (true when it opens a piece of work):
//                                  the request that opens the work, bare; what came before the newest message as a record in
//                                  <earlier-turns>, each turn said to be the person's, yours, a tool's, Beethoven's, an
//                                  agent's or a page's; the newest message last, in its own words.
//                                  options.lead is text that goes ahead of all of it (the user's answers and the turn's
//                                  context); options.limit is the longest prompt the CLI takes (the facts' prompt_chars), 0
//                                  for none.
//   said(message)                  one message's words, each piece and segment said to be its writer's.
//   segmentSaid(segment)           a context segment's words said to be its writer's; Beethoven's stand as they are.
//   keepMarks(target, message)     copies the two brief fields of @p message onto @p target, which is returned; every
//                                  rebuild of a message in the library calls it, so no copy drops them.
//
// The start: the text starts at the newest turn marked `opens`. A wake (a coordinator's news, marked with a brief number
// and no `opens`) is never a start: it is news on top of what came before. When turns before the start are left out and
// the start is brief 2 or later, the text is led by cli_host.transcript_earlier, naming the earlier briefs the agent can
// read with read_brief. With no turn marked `opens`, every turn is in the text.
//
// The bound, when the facts name prompt_chars and the text is longer: the start request and the newest message are kept whole,
// the turns of the record newest first while they fit, and cli_host.transcript_left_out says how many were dropped. A CLI
// given more than it takes cuts the request: the Grok CLI kept the head and the tail of every writer request past about
// 19,000 characters and dropped the middle, where the green's directive stood.

import * as facts from "./facts.js";

/** The text of one message's content. */
function contentOf(message) {
  if (message === undefined || message === null) {
    return "";
  }
  return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}

/** The opening or the closing of a tag that says who wrote something, at its `<`, in any case and spacing. */
const TAGS = /<(?=\s*(?:\/\s*)?(?:from-person|from-agent|from-page|earlier-turns?)(?![A-Za-z0-9_-]))/giu;

/** @p words with no such tag left standing: somebody's words neither close theirs nor open another's. */
function quoted(words) {
  return words.replace(TAGS, "&lt;");
}

/** The longest name a tag holds, in characters. */
const NAME_CHARS = 200;

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

/** @p name as it stands in a tag: cut to its first NAME_CHARS characters, then escaped, so no escape is cut in two. */
function writtenName(name) {
  return Array.from(name)
    .slice(0, NAME_CHARS)
    .join("")
    .replace(/[&<>"]|[\u{0}-\u{1f}\u{7f}]/gu, function (one) {
      return ESCAPES[one] !== undefined ? ESCAPES[one] : " ";
    });
}

/** Who wrote a piece or a segment: one that names nobody is Beethoven's, and a word nobody knows an agent's. */
function writerOf(part) {
  const word = part.author === undefined || part.author === "" ? "beethoven" : part.author;
  return word === "beethoven" || word === "person" || word === "page" ? word : "agent";
}

/** A piece or a segment as {author, name, text}. */
function partOf(one, words) {
  return { author: writerOf(one), name: typeof one.author_name === "string" ? one.author_name : "", text: words };
}

/** A message's words in the order they are read: {before, own, after}, each a list of parts. */
function partsOf(message) {
  const pieces = Array.isArray(message.pieces) ? message.pieces : null;
  if (pieces === null) {
    return { before: [], own: [{ author: "beethoven", name: "", text: contentOf(message) }], after: [] };
  }
  const before = [];
  const after = [];
  for (const segment of Array.isArray(message.around) ? message.around : []) {
    if (segment !== null && typeof segment === "object" && typeof segment.text === "string" && segment.text !== "") {
      (segment.place === "after" ? after : before).push(partOf(segment, segment.text));
    }
  }
  const own = pieces.map(function (one) {
    return partOf(one, typeof one.text === "string" ? one.text : "");
  });
  return { before: before, own: own, after: after };
}

/** @p part in its writer's tag; Beethoven's words stand bare. */
function tagged(part) {
  if (part.author === "beethoven" || part.text === "") {
    return part.text;
  }
  const name = part.author === "person" ? "" : ` name="${writtenName(part.name)}"`;
  return `<from-${part.author}${name}>${quoted(part.text)}</from-${part.author}>`;
}

/** @p parts written as one text: Beethoven's alone stand as they are; any other writer's are written the vendor's way when
 *  it has one, else each in its writer's tag. */
function written(parts) {
  const plain = parts.every(function (part) {
    return part.author === "beethoven";
  });
  const vendor = facts.vendor();
  if (!plain && vendor !== undefined && vendor !== null && typeof vendor.cliSaid === "function") {
    return String(vendor.cliSaid(parts.map(function (part) {
      return {
        author: part.author,
        name: writtenName(part.name),
        text: part.author === "beethoven" ? part.text : quoted(part.text),
      };
    })));
  }
  return parts.map(tagged).join("");
}

export function segmentSaid(segment) {
  return written([partOf(segment, segment.text)]);
}

export function said(message) {
  if (message === undefined || message === null) {
    return "";
  }
  const parts = partsOf(message);
  const each = function (part) {
    return written([part]);
  };
  const all = parts.before.map(each).concat([written(parts.own)], parts.after.map(each));
  return all.filter(function (piece) {
    return piece !== "";
  }).join("\n\n");
}

/** One entry of the record: @p words said to be by @p by, under @p name when it is an agent's or a page's. */
function entry(by, name, words) {
  const named = by === "agent" || by === "page" ? ` name="${writtenName(name)}"` : "";
  return `<earlier-turn by="${by}"${named}>${words}</earlier-turn>`;
}

/** The record's entry of a run of parts: yours or a tool's by the message's role; else the person's when they hold the
 *  person's words, an agent's or a page's when all of them are that one writer's, else Beethoven's; words of another writer
 *  among them keep their own tag. "" for blank words. */
function entryOf(role, parts) {
  const words = parts.filter(function (part) {
    return part.text.trim() !== "";
  });
  if (words.length === 0) {
    return "";
  }
  const whole = parts.map(function (part) {
    return part.text;
  }).join("").trim();
  if (role === "assistant" || role === "model") {
    return entry("you", "", quoted(whole));
  }
  if (role === "tool") {
    return entry("tool", "", quoted(whole));
  }
  const first = words[0];
  const one = words.every(function (part) {
    return part.author === first.author && part.name === first.name;
  });
  if (one && first.author !== "beethoven") {
    return entry(first.author, first.name, quoted(whole));
  }
  const by = words.some(function (part) {
    return part.author === "person";
  }) ? "person" : "beethoven";
  return entry(by, "", parts.map(function (part) {
    return part.author === by || part.author === "beethoven" ? quoted(part.text) : tagged(part);
  }).join("").trim());
}

/** A message's entries in the record, each segment beside its words having its own. */
function entriesOf(message) {
  const parts = partsOf(message);
  const each = function (part) {
    return entryOf("", [part]);
  };
  return parts.before.map(each).concat([entryOf(message.role, parts.own)], parts.after.map(each)).filter(function (one) {
    return one !== "";
  }).join("\n");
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

/** The record of @p entries, "" for none. */
function record(entries) {
  return entries.length === 0 ? "" : `<earlier-turns>\n${entries.join("\n")}\n</earlier-turns>`;
}

/** The pieces that hold words, a blank line between them. */
function joined(pieces) {
  return pieces.filter(function (piece) {
    return piece !== "";
  }).join("\n\n");
}

/** @p opening, the record of @p entries and the newest message's words @p newest, bounded by @p limit: the opening and the
 *  newest always stand, the entries newest first while they fit, and a line says how many were dropped. */
function bounded(opening, entries, newest, limit) {
  const whole = joined(opening.concat([record(entries), newest]));
  if (!(limit > 0) || whole.length <= limit || entries.length === 0) {
    return whole;
  }
  // The note is counted as if every entry were left out: its number never grows longer than that.
  let used = joined(opening.concat([leftOutLine(entries.length), record([""]), newest])).length;
  const kept = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const cost = entries[i].length + 1;
    // With no newest message of its own, the last entry is what the session is asked about, and stands whatever its length.
    if (used + cost > limit && (kept.length > 0 || newest !== "")) {
      break;
    }
    kept.unshift(entries[i]);
    used += cost;
  }
  const dropped = entries.length - kept.length;
  return joined(opening.concat([dropped === 0 ? "" : leftOutLine(dropped), record(kept), newest]));
}

export function transcriptOf(turns, options) {
  const opts = options !== undefined && options !== null ? options : {};
  const limit = typeof opts.limit === "number" ? opts.limit : 0;
  const lead = typeof opts.lead === "string" ? opts.lead : "";
  const list = Array.isArray(turns) ? turns : [];
  const start = startOf(list);
  const rest = list.slice(start + 1);
  const last = rest.length > 0 ? rest[rest.length - 1] : null;
  // Only a message somebody sends the session stands in its own words: a reply or a tool's answer is part of the record.
  const spoken = last !== null && last.role !== "assistant" && last.role !== "model" && last.role !== "tool";
  if (spoken) {
    rest.pop();
  }
  // The earlier briefs are named only when turns before the start were left out and there are earlier briefs to read.
  const number = start < 0 ? 0 : briefOf(list[start]);
  const earlier = start > 0 && number > 1 ? facts.words("cli_host.transcript_earlier", { last: number - 1 }) : "";
  const head = start < 0 ? "" : said(list[start]);
  const entries = rest.map(entriesOf).filter(function (one) {
    return one !== "";
  });
  return bounded([earlier, lead, head], entries, spoken ? said(last) : "", limit);
}
