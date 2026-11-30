// rpc.js: the JSON-RPC framing of one process on a mode whose lines are JSON-RPC messages, with every request id the
// library's. A vendor on such a mode never writes a line and never numbers a request: its plans hold rpc elements, each
// {method, params, tag?}. An element with a tag is a request: it gets the next integer id here, and its response comes
// back to the vendor as the message the process wrote with the element's tag added. An element without one is a
// notification and awaits nothing. Ids are integers and are read back as integers only: a response whose id is the same
// number written as text pairs with nothing. A request is remembered with the call that made it, and forget() drops a
// call's requests when the call ends without their responses. An element that carries an id of its own is refused, so a
// vendor can never make up an id that collides with the library's.
//
// What the process writes is classified as it is read: a response to a request of ours (paired by id), a request from
// the process (handed to the vendor, whose reply is framed back under the process's own id) or a notification. A line
// that is not JSON, an element that is not an object and a response nothing is waiting for are dropped with a reason,
// and the reason is the same words whatever the message, so a caller says each once.
//
// The version field is a fact of the mode: it is written only where the mode says the vendor carries it, and read
// whether present or not. The module owns no process and no timer; the caller writes the lines it returns and reads the
// lines it hands in.
//
// Contract:
//
//   create(writeVersion)   one framing for one process; writeVersion is true when the vendor carries "jsonrpc": "2.0".
//                          Answers an object with the members below.
//   .frame(rpc, owner)     frames the vendor's rpc elements into lines, in order. @p rpc is the plan's rpc (nothing at
//                          all is nothing to write); @p owner is the id of the call that wrote them. Answers
//                          {ok: true, lines} or {ok: false, error}: a list that is not a list, an element that is not
//                          an object holding a text method, an element that carries an id of its own and a tag that
//                          is not text are refused with their reason, and a refused list spends no id.
//   .forget(owner)         drops every request remembered for @p owner; a response that comes later is dropped as one
//                          to no request of ours.
//   .frameReply(id, reply) the response to the process's request @p id: @p reply holds a result or an error; a reply
//                          holding neither (the vendor had no answer) is the error "method not found", so the process
//                          never waits. Answers the line.
//   .readLine(line)        cuts one line the process wrote into messages (an array is unpacked, in order) and
//                          classifies each. Answers {messages, dropped}: messages are {message, isRequest, id, owner},
//                          a response also holding its request's "tag" and, as `owner`, the call its request was
//                          framed for (undefined for any other message); dropped are the reasons, one per left-out
//                          item.
//   .pending()             requests written whose response has not come.
//   .stamp(line)           a line the vendor asked to be written as it is: on a mode that carries the version field, a
//                          line that is a JSON object without the field gets it; any other line is left alone.

//
// Also exported, over a process of the table (an object holding mode, and rpc once it has one):
//
//   forProcess(proc)             the framing of @p proc, made at the first ask from the mode's facts (framing "jsonrpc",
//                                jsonrpc_version false when the vendor does not carry the field); null on a mode whose
//                                lines are not JSON-RPC.
//   emit(proc, elements, owner, write)
//                                frames the vendor's rpc @p elements for @p proc and hands the lines to
//                                write(proc, lines). Nothing at all (null, undefined or an empty list) is nothing to
//                                write. Throws {error} when the mode is not JSON-RPC (the words name "lines mode") or
//                                when the list is refused; a refused list writes nothing.

import * as facts from "./facts.js";

export function create(writeVersion) {
  let nextId = 1;
  /** Requests written whose response has not come: id to {tag, owner}. */
  const waiting = new Map();
  /** The note a response to no request of ours is dropped with: it quotes the first such response, and every later one
   *  repeats it word for word, so the reason is said once and still shows what it was. */
  let noRequestNote = "";

  return {
    frame: function (rpc, owner) {
      if (rpc === null || rpc === undefined) {
        return { ok: true, lines: [] };
      }
      if (!Array.isArray(rpc)) {
        return { ok: false, error: "rpc is not a list" };
      }
      // Every element is checked before an id is spent, so a refused list leaves the numbering alone.
      for (const element of rpc) {
        if (element === null || typeof element !== "object" || Array.isArray(element) || typeof element.method !== "string") {
          return { ok: false, error: "an rpc element has no text method" };
        }
        if ("id" in element) {
          return { ok: false, error: "an rpc element carries an id of its own; every id is allocated by the library" };
        }
        if ("tag" in element && typeof element.tag !== "string") {
          return { ok: false, error: "an rpc element's tag is not text" };
        }
      }
      const lines = [];
      for (const element of rpc) {
        const message = {};
        if (writeVersion) {
          message.jsonrpc = "2.0";
        }
        if ("tag" in element) {
          const id = nextId;
          nextId += 1;
          waiting.set(id, { tag: element.tag, owner: owner === undefined ? "" : owner });
          message.id = id;
        }
        message.method = element.method;
        if ("params" in element) {
          message.params = element.params;
        }
        lines.push(JSON.stringify(message));
      }
      return { ok: true, lines: lines };
    },

    forget: function (owner) {
      for (const [id, one] of Array.from(waiting.entries())) {
        if (one.owner === owner) {
          waiting.delete(id);
        }
      }
    },

    frameReply: function (id, reply) {
      const message = {};
      if (writeVersion) {
        message.jsonrpc = "2.0";
      }
      message.id = id;
      if (reply !== null && typeof reply === "object" && "error" in reply) {
        message.error = reply.error;
      } else if (reply !== null && typeof reply === "object" && "result" in reply) {
        message.result = reply.result;
      } else {
        message.error = { code: -32601, message: "method not found" };
      }
      return JSON.stringify(message);
    },

    readLine: function (line) {
      const out = { messages: [], dropped: [] };
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch (failure) {
        out.dropped.push("a line that is not JSON");
        return out;
      }
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
          out.dropped.push("a message that is not an object");
          continue;
        }
        const hasMethod = typeof item.method === "string";
        const hasId = item.id !== undefined && item.id !== null;
        if (hasMethod) {
          out.messages.push({ message: item, isRequest: hasId, id: hasId ? item.id : null });
          continue;
        }
        // No method: a response, which must be to a request of ours. Ids are integers and nothing else.
        const one = hasId && typeof item.id === "number" && Number.isInteger(item.id) ? waiting.get(item.id) : undefined;
        if (one === undefined) {
          // Named with what the first one was, cut short: a peer answering a request nobody made is told from one that
          // could not read a message of ours and answered with an error naming no id.
          if (noRequestNote === "") {
            const said = JSON.stringify(item);
            noRequestNote = "a response to no request of ours, the first: " +
                            (said.length > 300 ? said.slice(0, 300) + "..." : said);
          }
          out.dropped.push(noRequestNote);
          continue;
        }
        waiting.delete(item.id);
        item.tag = one.tag;
        // The call the request was framed for: what the vendor writes in answer to this response is that call's too.
        out.messages.push({ message: item, isRequest: false, id: null, owner: one.owner });
      }
      return out;
    },

    pending: function () {
      return waiting.size;
    },

    stamp: function (line) {
      if (!writeVersion || typeof line !== "string" || line.charAt(0) !== "{") {
        return line;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch (failure) {
        // A line the vendor wrote that is not a message is left as it is: it is no message to carry a version.
        return line;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || "jsonrpc" in parsed) {
        return line;
      }
      return JSON.stringify(Object.assign({ jsonrpc: "2.0" }, parsed));
    },
  };
}

export function forProcess(proc) {
  if (proc.rpc !== undefined) {
    return proc.rpc;
  }
  // The mode's facts as facts.js reads them: a coordinator's mcp mode is the vendor's mcp block.
  const mode = facts.modeFacts(proc.mode);
  proc.rpc =mode.framing === "jsonrpc" ? create(mode.jsonrpc_version !== false) : null;
  return proc.rpc;
}

export function emit(proc, elements, owner, write) {
  if (elements === null || elements === undefined || (Array.isArray(elements) && elements.length === 0)) {
    return;
  }
  const framing = forProcess(proc);
  if (framing === null) {
    throw { error: "the vendor returned rpc on a lines mode (" + proc.mode + "), which does not speak it" };
  }
  const framed = framing.frame(elements, owner);
  if (!framed.ok) {
    throw { error: framed.error };
  }
  write(proc, framed.lines);
}
