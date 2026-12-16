// acp.js: the Agent Client Protocol, spoken once. A CLI that runs as a protocol server (a process started on its own command line,
// told its sessions in JSON-RPC messages) is written to and read here; what differs between two such CLIs is data, the `acp` block
// of the vendor's cli.json, and the one thing data cannot say (how a permission request names the tool it asks about) is a function
// the vendor hands in: `permissionCall(toolCall, session, state)`, given the request's tool call, the record of the session the
// request names (undefined when the state holds none) and the state.
//
// A message to the CLI is the plain object Beethoven's JSON-RPC framing takes in `rpc`: a method, its params and, for a request, a
// tag the response comes back under; a message with no tag is a notification and awaits nothing. The tag of a request that
// concerns one call ends with that call, so the response is tied to it.
//
// The state a vendor carries between reads is one form for every vendor:
//   sessions: { <session id>: { call, reply, seen, server, coordinator, model, offered, ... } }   the sessions the CLI named
//   pending:  { <call>: { text, model, effort, server, coordinator, tools } }                      calls whose session is not named yet
// beside whatever the vendor keeps of its own (the process's server name, its call limit). A session record also holds, while a
// turn is under way, `afterTool` (text after a tool call starts the reply over), `prompt` and `switches` (the prompt waits for the
// session's model and effort to be set), `stopped` (the call's stop was asked) and, for a vendor whose usage is the sum of the steps
// its hook counted, `billed`. A session of a block whose models are listed in either of two places also holds `listing` (which of
// the two its own answer used: "option" or "models") and, while a switch of its model is unanswered, `moving` (the model asked for).
//
// The block's members (every one is read here; a member a vendor does not need is absent):
//   tags              the prefix of the tag of each request the reader answers: new, switch, prompt
//   authenticate      {method, meta}: the method the first requests authenticate with; absent when the CLI needs none
//   permission        {match, allow, reject, when_unlisted, needs_request_id}: how the option that allows and the one that refuses
//                     are found among the options a request lists ("option_id": the option whose id is `allow` or `reject`;
//                     "kind": the option whose own class field holds `allow` or `reject`, and the event carries that option's
//                     id), what the event holds when the request lists none ("omit" leaves the member out, "empty" gives ""),
//                     and whether a message with no request id is no request. `match` has no default: a block without it is
//                     refused at the first request
//   session           {lifetime, answers_unknown_calls}: "kept" (the session stays for the call's next message) or "per_turn" (it is
//                     forgotten at the turn's end); whether an answer for a call the state holds nothing of is still read
//   session_extras    {meta: {<request member>: <key under params._meta>}}: what a session's request carries beyond its folder
//   models            {list, check_offered, switch_against}: where the session's model and the models it offers are listed
//                     ("option" in the config options, "models" in the models list, "option_else_models" in the config options
//                     when the answer has a model option and else in its models list: such a session is moved by the option or,
//                     when it listed its models as a list, by session/set_model, and is on the model asked for once the move is
//                     answered); whether a model the CLI does not offer is an error; whether the session is moved when its model
//                     differs from the session's own ("session") or from the process's ("process")
//   switch_on_send    whether a later message that names another model moves the session to it first
//   effort_switch     {config_id, offers_when_unlisted}: the option an effort is set through, and whether an answer that lists no
//                     options is read as offering it
//   tool_seen         {pairing, name_sources, spawn}: how a tool step is paired with the call that decided it ("tool_call_id":
//                     the event carries the step's id and no caller; "session_call": it carries no id and the session's call as
//                     its caller, for a CLI whose hook names no call id; no default), where its name is (the first source that
//                     holds text, each a path of members), and the tool whose step starts a subagent
//   events            {caller_on_delta, reply_when_empty, finish_reasons}: members of the events that differ between vendors
//   usage             {source, ...}: "learned_steps" (the steps the vendor's hook counted, else the response's usage, said once),
//                     "result_meta" (the response's _meta.usage, with its cost in ticks), or "response" (the response's own
//                     usage, with nothing said)
//   auth_error_code   the code of the error the CLI answers with when the user must log in first: an error with it is an error
//                     event with `auth: true`. Absent: no error is one
//   model_gone_pattern the CLI's own words (a regular expression) for a model that does not exist
//   unrun_failure     the words a failed tool step starts with when the CLI never ran the call
//   words             the vendor's own sentences: session_refused, switch_refused, reported, not_offered, last_step_usage

const text = (v) => (typeof v === "string" ? v : "");
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// The handler a table holds under @p name, or undefined: only the table's own entries count, so a name like "constructor" finds
// nothing.
const handlerFor = (table, name) => (Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined);

// ---- what Beethoven writes to the CLI ----

// The first message of a server: the client declares no file system and no terminal, so the CLI keeps its own tools and the gate in
// front of them catches every call.
export function initializeRequest() {
  return {
    method: "initialize",
    params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
    tag: "initialize",
  };
}

// The authentication the block names, or none when the CLI needs none.
export function authenticateRequests(block) {
  const how = isObject(block.authenticate) ? block.authenticate : null;
  if (how === null) return [];
  return [{ method: "authenticate", params: { methodId: how.method, _meta: how.meta }, tag: "authenticate" }];
}

// The servers a session is given: Beethoven's own, named @p server, started by the CLI from the relay's words (@p words) with the
// CLI's own environment; none when no server is named or there are no words.
export function mcpServers(words, server) {
  const list = Array.isArray(words) ? words : [];
  return list.length > 0 && server ? [{ name: server, command: list[0], args: list.slice(1), env: [] }] : [];
}

// A fresh session for one call, working in @p cwd. @p parts holds the servers (`mcpServers`) and whatever the block's
// session_extras name (a system prompt, an agent profile). The tag carries the call.
export function sessionRequest(block, cwd, call, parts) {
  const given = isObject(parts) ? parts : {};
  const params = { cwd, mcpServers: Array.isArray(given.mcpServers) ? given.mcpServers : [] };
  const meta = {};
  const extras = isObject(block.session_extras) && isObject(block.session_extras.meta) ? block.session_extras.meta : {};
  for (const member of Object.keys(extras)) {
    if (given[member]) meta[extras[member]] = given[member];
  }
  if (Object.keys(meta).length > 0) params._meta = meta;
  return { method: "session/new", params, tag: block.tags.new + call };
}

// Sets one option of one session (its model, or its effort): the session's own. The answer lists the session's options as they now
// stand.
export function configRequest(block, sessionId, configId, value, call) {
  return { method: "session/set_config_option", params: { sessionId, configId, value }, tag: block.tags.switch + call };
}

// Moves one session to a model of its own when the session listed its models as a list of models and not as an option: the
// protocol's session/set_model. Its answer lists nothing; its tag is the switch's, so the same reader answers it.
export function setModelRequest(block, sessionId, modelId, call) {
  return { method: "session/set_model", params: { sessionId, modelId }, tag: block.tags.switch + call };
}

// The turn's prompt, to the session the CLI named. @p given is what a turn's head came with ({head, resource_head, plugin}: the vendor's
// words for it) or nothing; @p state is the process's, which says whether the agent takes an embedded resource (`embedded_context`, read
// from its initialize answer) and holds the one warning of a process that does not.
//   - no head: one text block of the words;
//   - a head, a mode that names a resource head and an agent that takes one: the head as a resource block that names Beethoven's call as
//     its source, then the words as a text block;
//   - any other head: one text block, the head before the words (a mode that names a resource head, with an agent that does not take
//     one, says so once for the process, naming the plugin).
export function promptRequest(block, sessionId, words, call, given, state) {
  const request = headedPrompt(block, sessionId, words, call, given, state);
  // The files of the turn follow its text. What each was sent as is kept with the session, for the turn's answer; a prompt with no
  // files forgets the last turn's.
  const files = isObject(given) && Array.isArray(given.files) ? given.files : [];
  const session = isObject(state) && isObject(state.sessions) ? state.sessions[sessionId] : undefined;
  if (files.length === 0) {
    if (isObject(session)) {
      delete session.attached;
      delete session.fallback;
    }
    return request;
  }
  const made = attachmentBlocks(state, files, given.declared);
  request.params.prompt = request.params.prompt.concat(made.blocks);
  if (isObject(session)) {
    session.attached = made.uses.map((use, at) => ({ id: use.id, used: use.used, drawn: text(files[at].drawn_segment) !== "" }));
    session.fallback = text(given.fallback_words);
  }
  return request;
}

// The prompt without its files: one text block of the words, or the head as a resource block before them (see promptRequest's callers).
function headedPrompt(block, sessionId, words, call, given, state) {
  const head = isObject(given) ? text(given.head) : "";
  const tag = block.tags.prompt + call;
  if (head === "") return { method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: words }] }, tag };
  if (given.resource_head === true && isObject(state) && state.embedded_context === true) {
    const resource = { uri: "beethoven:context/" + call, mimeType: "text/plain", text: head };
    return { method: "session/prompt", params: { sessionId, prompt: [{ type: "resource", resource }, { type: "text", text: words }] }, tag };
  }
  if (given.resource_head === true && isObject(state) && state.embedded_context_warned !== true) {
    state.embedded_context_warned = true;
    console.warn("acp: " + text(given.plugin) + ": the agent did not say it takes embedded context, so the head leads the text of the message");
  }
  return { method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: head + "\n\n" + words }] }, tag };
}

// The blocks the native files of a turn go as, and the use each file is answered with. @p state is the process's (`image`, `audio` and
// `embedded_context`, read from its initialize answer), @p files the descriptors of the ask ({id, class, mime, drawn_segment, ...}) and
// @p declared the classes the route declares (the facts' `attachments`). A file of a declared class the agent takes goes as a block that
// carries the host's token where its bytes belong ({"$bvn_attachment_b64": id}): an image block, an audio block, and for a document an
// embedded resource with a blob. Any other file is drawn when its `drawn_segment` names text and none when it does not.
// Answers {blocks, uses: [{id, used: "native" | "drawn" | "none"}]}, one use for each file in order.
export function attachmentBlocks(state, files, declared) {
  const taken = isObject(state) ? state : {};
  const classes = Array.isArray(declared) ? declared : [];
  const blocks = [];
  const uses = [];
  for (const file of Array.isArray(files) ? files : []) {
    const form = isObject(file) ? handlerFor(FILE_BLOCKS, text(file.class)) : undefined;
    const block = form !== undefined && classes.indexOf(text(file.class)) >= 0 && taken[form.taken] === true ? form.make(file) : null;
    if (block !== null) blocks.push(block);
    uses.push({ id: text(file.id), used: block !== null ? "native" : text(file.drawn_segment) !== "" ? "drawn" : "none" });
  }
  return { blocks, uses };
}

// What a turn's files add to a prompt entry or a send's given: the descriptors of the ask (an entry that is no object naming its id is
// dropped), the classes the facts declare for the route, and the words to send again when the agent refuses the files.
export function fileMembers(attachments, vendorFacts, words) {
  const files = (Array.isArray(attachments) ? attachments : []).filter((one) => isObject(one) && typeof one.id === "string");
  const declared = isObject(vendorFacts) && Array.isArray(vendorFacts.attachments) ? vendorFacts.attachments.filter((one) => typeof one === "string") : [];
  return { files, declared, fallback_words: text(words) };
}

// The member that stands where a staged file's bytes belong: the host puts the file's base64 in its place when the line is written.
const token = (file) => ({ $bvn_attachment_b64: text(file.id) });

// How a file of each class goes as a block, and the process state that says the agent takes it: an image or audio block, or for a
// document an embedded resource with a blob.
const FILE_BLOCKS = {
  image: { taken: "image", make: (file) => ({ type: "image", data: token(file), mimeType: text(file.mime) }) },
  audio: { taken: "audio", make: (file) => ({ type: "audio", data: token(file), mimeType: text(file.mime) }) },
  document: { taken: "embedded_context",
              make: (file) => ({ type: "resource", resource: { uri: "beethoven:attachment/" + text(file.id), mimeType: text(file.mime), blob: token(file) } }) },
};

// What a turn's head came with, from the members a vendor puts in a call's pending entry: its text, whether the mode names a resource head,
// and the plugin's name. null when the turn has no head.
function givenOf(entry) {
  const head = text(entry.head);
  const files = Array.isArray(entry.files) ? entry.files : [];
  if (head === "" && files.length === 0) return null;
  return { head, resource_head: entry.resource_head === true, plugin: text(entry.plugin), files, declared: Array.isArray(entry.declared) ? entry.declared : [],
           fallback_words: text(entry.fallback_words) };
}

// Asks the session to end its turn; the turn's response still comes, with the reason it stopped.
export function cancelNotification(sessionId) {
  return { method: "session/cancel", params: { sessionId } };
}

// ---- the state ----

// The state with its two tables copied, so a read changes the copy and not the state it was given.
export function copyState(state) {
  const s = isObject(state) ? state : {};
  return Object.assign({}, s, { sessions: Object.assign({}, s.sessions), pending: Object.assign({}, s.pending) });
}

// The id of the session a call opened, or undefined when none is named yet.
export function sessionOfCall(state, call) {
  return Object.keys(state.sessions).find((k) => isObject(state.sessions[k]) && state.sessions[k].call === call);
}

// The result of a read: the events it carries, the messages to send and the state.
const result = (state, events, rpc) => ({ events, rpc: rpc || [], state });

// ---- what the CLI writes to Beethoven ----

// The model ids an option lists: its `options`, each member's `value`, with a member that groups further options read through.
// Null when the option names no list at all, so there is nothing to check a model against.
function offeredModels(option) {
  if (!option || !Array.isArray(option.options)) return null;
  const out = [];
  const take = (list) => {
    for (const o of list) {
      if (!o || typeof o !== "object") continue;
      if (Array.isArray(o.options)) take(o.options);
      else if (text(o.value) !== "") out.push(text(o.value));
    }
  };
  take(option.options);
  return out;
}

// What a session/new answer (or a switch's answer) says of the session's model: `current`, `offered` (null when not listed), the
// option the listing is in and which of the two places it was read from (`listing`), read where the block says the CLI lists them.
function modelsOf(block, answer) {
  if (block.models.list === "models") {
    const models = isObject(answer.models) ? answer.models : {};
    const offered = Array.isArray(models.availableModels) ? models.availableModels.map((m) => text(isObject(m) ? m.modelId : "")) : null;
    return { current: text(models.currentModelId), offered, option: null, listing: "models" };
  }
  const options = Array.isArray(answer.configOptions) ? answer.configOptions : [];
  const option = options.find((o) => o && o.id === "model");
  // An answer with no model option that names its models as a list is read from the list, an id with no text left out.
  if (block.models.list === "option_else_models" && !option && isObject(answer.models)) {
    const listed = Array.isArray(answer.models.availableModels) ? answer.models.availableModels : null;
    return { current: text(answer.models.currentModelId),
             offered: listed !== null ? listed.map((m) => text(isObject(m) ? m.modelId : "")).filter((id) => id !== "") : null,
             option: null, listing: "models" };
  }
  return { current: text(option && option.currentValue), offered: offeredModels(option), option, listing: "option" };
}

// Whether the model the CLI was asked for does not exist, by its own words.
function modelGone(block, message) {
  return typeof block.model_gone_pattern === "string" && new RegExp(block.model_gone_pattern, "i").test(text(message));
}

// An error event for the CLI's error @p error (the error object of its answer), @p fallback when it has no message; `gone` when the
// message says the model does not exist, so the host takes the route off for the rest of the run instead of retrying it; `auth` when
// the error's code is the one the block names for a login the user must make first.
function errorEvent(block, call, error, fallback) {
  const e = isObject(error) ? error : {};
  const auth = typeof block.auth_error_code === "number" && e.code === block.auth_error_code;
  const event = { name: "error", call, text: text(e.message) || fallback, auth };
  if (modelGone(block, e.message)) event.gone = true;
  return event;
}

// The end of a turn: the event, and the session forgotten when the block says a session lasts one turn.
function endTurn(state, block, sid, call, events) {
  events.push({ name: "turn_end", call });
  if (block.session.lifetime === "per_turn" && sid !== undefined) delete state.sessions[sid];
}

// The error event of a model the CLI does not offer, and the end of the turn: no prompt is sent. `gone` tells the host the route's
// model does not exist.
function notOffered(state, block, sid, call, wanted) {
  const events = [{ name: "error", call, text: text(block.words.not_offered) + wanted, auth: false, gone: true }];
  endTurn(state, block, sid, call, events);
  return result(state, events);
}

// Whether the session's options (@p options, the config options an answer lists) offer @p value for the option @p id. An answer that
// lists no options says nothing, and is read as @p whenUnlisted.
function offersValue(options, id, value, whenUnlisted) {
  if (!Array.isArray(options)) return whenUnlisted === true;
  const option = options.find((o) => isObject(o) && text(o.id) === id);
  if (!option) return false;
  const values = Array.isArray(option.options) ? option.options : [];
  return values.some((v) => isObject(v) && text(v.value) === value);
}

// The next message of a session that has its id: its next switch of model or effort, or else its prompt. An effort the session's
// options do not offer is not set (the model takes none); the step after it follows. A session that keeps which listing it had
// (`listing`) notes the model it is moved to (`moving`), and is moved by session/set_model when it listed its models as a list.
function nextStep(block, session, sid, call, state) {
  const effort = isObject(block.effort_switch) ? block.effort_switch : null;
  while (Array.isArray(session.switches) && session.switches.length > 0) {
    const [option, value] = session.switches.shift();
    if (effort !== null && option === effort.config_id && !offersValue(session.options, option, value, effort.offers_when_unlisted)) continue;
    if (option === "model" && session.listing !== undefined) {
      session.moving = value;
      if (session.listing === "models") return setModelRequest(block, sid, value, call);
    }
    return configRequest(block, sid, option, value, call);
  }
  const words = text(session.prompt);
  delete session.prompt;
  const given = session.head;
  delete session.head;
  return promptRequest(block, sid, words, call, given, state);
}

// The id of the option of a request for permission that the block's @p wanted names (its `allow` or its `reject`), or the block's
// empty form when the request lists no such option. The block says how the option is found: by its id, or by its own class field
// (the protocol's field of an option: allow_once, allow_always, reject_once, ...), the id then being whatever the CLI gave it.
function optionOf(block, options, wanted) {
  const unlisted = block.permission.when_unlisted === "empty" ? "" : undefined;
  if (block.permission.match === "option_id") {
    return options.some((o) => isObject(o) && o.optionId === wanted) ? wanted : unlisted;
  }
  if (block.permission.match === "kind") {
    const found = options.find((o) => isObject(o) && o.kind === wanted);
    return found ? text(found.optionId) : unlisted;
  }
  throw new Error("acp: the block's permission.match is neither of the two the reader knows: " + String(block.permission.match));
}

// A request for permission to run a tool: an event naming the call, which the host decides; the answer is chosen by the vendor's
// cliHookReply from the options the CLI offered. @p vendor.permissionCall, when the vendor has it, reads the tool the request names;
// it is handed the session's record and the state beside the tool call, for a vendor whose reading needs the session's server.
function readPermissionRequest(state, msg, block, vendor) {
  if (block.permission.needs_request_id === true && msg.id === undefined) return result(state, []);
  const p = isObject(msg.params) ? msg.params : {};
  const session = state.sessions[text(p.sessionId)];
  const toolCall = isObject(p.toolCall) ? p.toolCall : {};
  // A request that names no tool is answered from the decision drawn for its call id.
  const named = vendor && typeof vendor.permissionCall === "function"
    ? vendor.permissionCall(toolCall, session, state)
    : { call_id: text(toolCall.toolCallId), caller: "", tool: "" };
  const options = Array.isArray(p.options) ? p.options : [];
  const event = Object.assign({ name: "permission", call: isObject(session) ? text(session.call) : "" }, named,
                              { allow_option: optionOf(block, options, block.permission.allow),
                                reject_option: optionOf(block, options, block.permission.reject) });
  return result(state, [event]);
}

// One function for each update of a session: each takes the update @p u of the session @p session and the block, and returns the
// events it holds. An update of any other name adds nothing.
function updateMessageChunk(session, u, block) {
  if (!isObject(u.content)) return [];
  const piece = text(u.content.text);
  // Text that begins after a tool call starts the reply over: what came before the call was narration.
  if (session.afterTool) {
    session.reply = "";
    session.afterTool = false;
  }
  session.reply = text(session.reply) + piece;
  const event = { name: "reply_delta", call: session.call, text: piece };
  if (block.events.caller_on_delta === true) event.caller = "";
  return [event];
}

// The value at the path of members @p path (an array of names) in @p object, or undefined.
function valueAt(object, path) {
  let at = object;
  for (const name of path) {
    if (!isObject(at)) return undefined;
    at = at[name];
  }
  return at;
}

function updateToolCall(session, u, block) {
  const id = text(u.toolCallId);
  const seen = Array.isArray(session.seen) ? session.seen : [];
  if (seen.indexOf(id) >= 0) return [];
  session.seen = seen.concat([id]);
  // The reply is the last message: text that follows this call replaces the words written before it.
  session.afterTool = true;
  let tool = "";
  for (const path of block.tool_seen.name_sources) {
    tool = text(valueAt(u, path));
    if (tool !== "") break;
  }
  // How the step is paired with the call that decided it: by its own id, or, for a CLI whose hook names no call id, by the session's
  // call as its caller with no id (the step's own id is then told when it ends).
  const pairing = block.tool_seen.pairing;
  if (pairing !== "tool_call_id" && pairing !== "session_call") {
    throw new Error("acp: the block's tool_seen.pairing is neither of the two the reader knows: " + String(pairing));
  }
  const bySession = pairing === "session_call";
  const event = { name: "tool_seen", call: session.call, call_id: bySession ? "" : id, tool, caller: bySession ? session.call : "" };
  // The call that starts a subagent stays open until it ends.
  if (tool === block.tool_seen.spawn) event.spawn = true;
  return [event];
}

// The text a failed tool step's content carries, its parts joined.
function failureText(u) {
  const parts = Array.isArray(u.content) ? u.content : [];
  return parts.map((c) => (isObject(c) && isObject(c.content) ? text(c.content.text) : "")).join("");
}

function updateToolCallUpdate(session, u, block) {
  if (u.status !== "completed" && u.status !== "failed") return [];
  const id = text(u.toolCallId);
  const events = [];
  // A step the CLI failed because it could not read the call never ran: no hook fired for it, and Beethoven decided nothing.
  if (typeof block.unrun_failure === "string" && u.status === "failed" && failureText(u).indexOf(block.unrun_failure) === 0) {
    events.push({ name: "tool_unrun", call_id: id, caller: "", call: session.call });
  }
  events.push({ name: "tool_done", call: session.call, call_id: id, caller: "" });
  return events;
}

function updateThoughtChunk(session) {
  return [{ name: "heartbeat", call: session.call, what: "thinking", detail: "" }];
}

const SESSION_UPDATES = {
  agent_message_chunk: updateMessageChunk,
  agent_thought_chunk: updateThoughtChunk,
  tool_call: updateToolCall,
  tool_call_update: updateToolCallUpdate,
};

// An update of a session: the session's call takes it.
function readSessionUpdate(state, msg, block) {
  const p = isObject(msg.params) ? msg.params : {};
  const u = isObject(p.update) ? p.update : {};
  const session = state.sessions[text(p.sessionId)];
  if (!isObject(session)) return result(state, []);
  const fold = handlerFor(SESSION_UPDATES, text(u.sessionUpdate));
  return result(state, fold ? fold(session, u, block) : []);
}

// The answer to a session/new request: the session is named, and it is prompted or moved to its model (and effort) first.
function answerNewSession(state, msg, call, block) {
  const held = state.pending[call];
  if (!held && block.session.answers_unknown_calls !== true) return result(state, []);
  const pending = held || { text: "" };
  delete state.pending[call];
  if (msg.error) {
    const events = [errorEvent(block, call, msg.error, block.words.session_refused)];
    endTurn(state, block, undefined, call, events);
    return result(state, events);
  }
  const answer = isObject(msg.result) ? msg.result : {};
  const sid = text(answer.sessionId);
  const listed = modelsOf(block, answer);
  const tools = Array.isArray(pending.tools) ? pending.tools : [];
  const server = text(pending.server);
  const session = { call, reply: "", seen: [], server, coordinator: pending.coordinator === true, model: listed.current,
                    offered: listed.offered };
  // A session whose block reads the models from either of two places keeps which one its answer used: it is moved accordingly.
  if (block.models.list === "option_else_models") session.listing = listed.listing;
  state.sessions[sid] = session;
  const wanted = text(pending.model);
  const init = { name: "init", call, model: wanted || listed.current, served: tools, own: [],
                 servers: server && tools.length > 0 ? [server] : [] };
  // A call stopped before the CLI named its session is never prompted: its turn ends here.
  if (pending.stopped === true) {
    const events = [init];
    endTurn(state, block, sid, call, events);
    return result(state, events);
  }
  // A session runs only on the model it was asked for: one the CLI does not offer is an error, whatever model the process reports as
  // current. The session is dropped, so no later message of the call reaches it.
  if (block.models.check_offered === true && wanted && listed.offered !== null && listed.offered.indexOf(wanted) < 0) {
    delete state.sessions[sid];
    return notOffered(state, block, undefined, call, wanted);
  }
  // A session opens on the process's model; one asked to run on another is moved to it before its first prompt, and an effort the
  // CLI takes is set after. The prompt waits for the answers.
  const against = block.models.switch_against === "process" ? text(state.model) : listed.current;
  const steps = [];
  if (wanted && wanted !== against) steps.push(["model", wanted]);
  if (isObject(block.effort_switch) && text(pending.effort)) steps.push([block.effort_switch.config_id, text(pending.effort)]);
  if (isObject(block.effort_switch)) session.options = answer.configOptions;
  const given = givenOf(pending);
  if (steps.length === 0) return result(state, [init], [promptRequest(block, sid, pending.text, call, given, state)]);
  session.prompt = text(pending.text);
  if (given !== null) session.head = given;
  session.switches = steps;
  if (block.models.check_offered === true && steps[0][0] === "model") session.wanted = wanted;
  return result(state, [init], [nextStep(block, session, sid, call, state)]);
}

// The answer to a switch of the session's model or effort: the next switch, or the prompt that waited.
function answerSwitch(state, msg, call, block) {
  const sid = sessionOfCall(state, call);
  if (sid === undefined) return result(state, []);
  const session = Object.assign({}, state.sessions[sid]);
  state.sessions[sid] = session;
  const answer = isObject(msg.result) ? msg.result : {};
  const moved = modelsOf(block, answer);
  // The session is on the model the answer names.
  if (block.models.list === "option" && moved.option && text(moved.option.currentValue)) session.model = text(moved.option.currentValue);
  // A session stopped while its model was being set is not prompted: the switch's answer ends its turn.
  // The model the answered switch asked for, when the session notes it (nextStep).
  const asked = text(session.moving);
  delete session.moving;
  if (session.stopped === true) {
    delete session.stopped;
    delete session.prompt;
    delete session.head;
    const events = [];
    endTurn(state, block, sid, call, events);
    return result(state, events);
  }
  if (msg.error) {
    delete session.prompt;
    delete session.head;
    const events = [errorEvent(block, call, msg.error, block.words.switch_refused)];
    endTurn(state, block, sid, call, events);
    return result(state, events);
  }
  // A switch's answer lists the session's options as they now stand: a new model may offer other efforts.
  if (isObject(block.effort_switch) && Array.isArray(answer.configOptions)) session.options = answer.configOptions;
  // The model asked for must be one the CLI offers: the switch's own listing when it has one, else the session's.
  if (block.models.check_offered === true) {
    const wanted = text(session.wanted);
    delete session.wanted;
    const offered = moved.offered || session.offered;
    if (wanted && Array.isArray(offered) && offered.indexOf(wanted) < 0) {
      delete session.prompt;
      delete session.head;
      return notOffered(state, block, sid, call, wanted);
    }
  }
  // An answered switch of the model leaves the session on the model asked for (the answer to session/set_model lists nothing); an
  // answer that lists the session's options says where the session stands now, and what it offers from here on.
  if (session.listing !== undefined) {
    if (asked) session.model = asked;
    if (Array.isArray(answer.configOptions)) {
      if (moved.current) session.model = moved.current;
      if (moved.offered !== null) session.offered = moved.offered;
    }
  }
  return result(state, [], [nextStep(block, session, sid, call, state)]);
}

// What the vendor's hook counted for a session: the sum of every model step finished, as {input, cached, output, count}. It rides
// what the hooks learned (`learned`, which the library gives each read of the CLI's output); a session with none counted is zeros.
function stepTotal(learned, sid) {
  const all = isObject(learned) && isObject(learned.usage_steps) ? learned.usage_steps : {};
  const one = isObject(all[sid]) ? all[sid] : {};
  return { input: num(one.input), cached: num(one.cached), output: num(one.output), count: num(one.count) };
}

// The usage of a response in the protocol's own names (inputTokens, cachedReadTokens, outputTokens, thoughtTokens): the input
// charged includes what the provider's cache served, and the thinking tokens count as output. A figure the response lacks is left
// out of the event.
function responseUsage(call, u) {
  const n = (v) => (typeof v === "number" ? v : undefined);
  const input = n(u.inputTokens);
  const cached = n(u.cachedReadTokens);
  const output = n(u.outputTokens);
  const thought = n(u.thoughtTokens);
  const usage = { name: "usage", call };
  if (input !== undefined) usage.input = input + (cached || 0);
  if (cached !== undefined) usage.cached = cached;
  if (output !== undefined) usage.output = output + (thought || 0);
  return usage;
}

// The usage in the response's `_meta`: the input counts the cache inside it, the cost comes in ticks of a ten-billionth of a dollar
// and is left out when the CLI says it is partial.
function metaUsage(call, answer) {
  const meta = isObject(answer) && isObject(answer._meta) ? answer._meta : {};
  const u = isObject(meta.usage) ? meta.usage : null;
  if (u === null) return null;
  const event = { name: "usage", input: num(u.inputTokens), cached: num(u.cachedReadTokens), output: num(u.outputTokens), call };
  if (typeof u.costUsdTicks === "number" && u.costIsPartial !== true) event.cost_usd = u.costUsdTicks / 1e10;
  return event;
}

// What became of one file of the turn: the id the ask gave it and how it was used (native, drawn or none).
const fileUsed = (call, id, used) => ({ name: "attachment_used", call, id, used });

// The answer to a prompt: the turn's reply and usage, and its end.
function answerPrompt(state, msg, call, learned, block) {
  const sid = sessionOfCall(state, call);
  if (sid === undefined && block.session.answers_unknown_calls !== true) return result(state, []);
  // The session stays for the call's next message when the block says it lasts; each turn's reply is its own.
  const reply = sid !== undefined ? text(state.sessions[sid].reply) : "";
  const steps = isObject(block.usage) && block.usage.source === "learned_steps";
  // The model steps the hook counted for this session since the turn before: the total now less the total the last answer settled.
  // The total is never cleared (what a hook learns is only added to), so a step whose count reached the plugin after the response
  // belongs to the next turn and is never lost.
  const total = steps ? stepTotal(learned, sid) : null;
  const before = steps ? (sid !== undefined ? stepTotal({ usage_steps: { [sid]: state.sessions[sid].billed } }, sid) : stepTotal(null, "")) : null;
  const turnSteps = steps ? total.count - before.count : 0;
  const attached = sid !== undefined && Array.isArray(state.sessions[sid].attached) ? state.sessions[sid].attached : [];
  const fallback = sid !== undefined ? text(state.sessions[sid].fallback) : "";
  if (sid !== undefined) {
    const next = Object.assign({}, state.sessions[sid], { reply: "", afterTool: false });
    delete next.attached;
    delete next.fallback;
    if (steps) next.billed = total;
    delete next.stopped;
    state.sessions[sid] = next;
  }
  const events = [];
  // A prompt refused while it carried native files is not the turn's failure: each file that went natively is answered drawn (it has its
  // drawn text) or none, and the turn's words are sent once more with the drawn text and no file.
  if (msg.error && sid !== undefined && attached.some((use) => use.used === "native")) {
    for (const use of attached) events.push(fileUsed(call, use.id, use.used === "native" ? (use.drawn ? "drawn" : "none") : use.used));
    return result(state, events, [promptRequest(block, sid, fallback, call, null, state)]);
  }
  if (msg.error) {
    events.push(errorEvent(block, call, msg.error, block.words.reported));
    endTurn(state, block, sid, call, events);
    return result(state, events);
  }
  if (reply || block.events.reply_when_empty === true) events.push({ name: "reply", call, text: reply });
  if (steps) {
    // The turn's usage is the sum of its model steps, as the hook handed each over (a turn with tool calls has several steps).
    if (turnSteps > 0) {
      events.push({ name: "usage", call, input: total.input - before.input, cached: total.cached - before.cached,
                    output: total.output - before.output });
    } else if (isObject(msg.result) && isObject(msg.result.usage)) {
      // With no step counted (a CLI that publishes no such event, or a process whose hook did not load), the figure is the response's,
      // which is the LAST model step's alone: a turn with tool calls is understated. It is said once for the process.
      if (state.last_step_usage_said !== true) {
        state.last_step_usage_said = true;
        console.warn(text(block.words.last_step_usage));
      }
      events.push(responseUsage(call, msg.result.usage));
    }
  } else if (isObject(block.usage) && block.usage.source === "response") {
    // The response's own usage as the protocol names it, with nothing said: it is the turn's whole figure for this CLI.
    if (isObject(msg.result) && isObject(msg.result.usage)) events.push(responseUsage(call, msg.result.usage));
  } else {
    const used = metaUsage(call, msg.result);
    if (used !== null) events.push(used);
  }
  for (const use of attached) events.push(fileUsed(call, use.id, use.used));
  // A prompt that ran into the model's output limit ends with the stop reason max_tokens; the turn finishes as "length".
  const ended = { name: "turn_end", call };
  if (block.events.finish_reasons === true && isObject(msg.result) && msg.result.stopReason === "max_tokens") ended.finish_reason = "length";
  events.push(ended);
  if (block.session.lifetime === "per_turn" && sid !== undefined) delete state.sessions[sid];
  return result(state, events);
}

// A request's tag, the prefix up to its colon, to the function that reads the answer. The prefixes are the block's own.
function answerFor(block, prefix) {
  const names = { [block.tags.new]: answerNewSession, [block.tags.switch]: answerSwitch };
  return handlerFor(names, prefix);
}

// The initialize answer: the process keeps what its agent takes in a prompt, each true only when the answer says so: an image
// (promptCapabilities.image), an audio clip (.audio) and an embedded resource (.embeddedContext).
function readInitialize(state, msg) {
  const capabilities = isObject(msg.result) && isObject(msg.result.agentCapabilities) ? msg.result.agentCapabilities : {};
  const prompting = isObject(capabilities.promptCapabilities) ? capabilities.promptCapabilities : {};
  state.embedded_context = prompting.embeddedContext === true;
  state.image = prompting.image === true;
  state.audio = prompting.audio === true;
  return result(state, []);
}

const MESSAGE_METHODS = { "session/request_permission": readPermissionRequest, "session/update": readSessionUpdate };

/**
 * Reads one message the CLI wrote: a request for permission, an update of a session, or the answer to a request Beethoven wrote.
 * @p learned is what the vendor's hooks learned (the state they returned), read by a prompt's answer; @p vendor holds the functions
 * the block cannot say (`permissionCall(toolCall, session, state)`). Answers `{events, rpc, state}` and changes only a copy of @p state.
 */
export function readMessage(state, msg, learned, block, vendor) {
  const s = copyState(state);
  if (!isObject(msg)) return result(s, []);
  const method = handlerFor(MESSAGE_METHODS, text(msg.method));
  if (method) return method(s, msg, block, vendor);
  const tag = text(msg.tag);
  if (msg.method !== undefined || tag === "") return result(s, []);
  // The answer to the initialize request says whether the agent takes an embedded resource in a prompt; its tag has no colon to split on.
  if (tag === "initialize") return readInitialize(s, msg);
  const prefix = tag.slice(0, tag.indexOf(":") + 1);
  const call = tag.slice(prefix.length);
  if (prefix === block.tags.prompt) return answerPrompt(s, msg, call, learned, block);
  const answer = answerFor(block, prefix);
  // Anything else the CLI says adds nothing.
  return answer ? answer(s, msg, call, block) : result(s, []);
}

/**
 * A later message of a call whose session exists: it goes to the session as a prompt of its own. A message that names a model the
 * session is not on (when the block says a session may be moved) moves the session to it first, on the same session with its
 * conversation kept; the message waits for the move's answer and is sent then. A call with no session writes nothing. @p given is the
 * turn's head and what it came with, as promptRequest takes it.
 */
export function sendMessage(state, call, words, model, block, given) {
  const s = copyState(state);
  const sid = sessionOfCall(s, call);
  if (sid === undefined) return { rpc: [], state: s };
  // A new turn of the session: an earlier stop is over.
  const session = Object.assign({}, s.sessions[sid]);
  delete session.stopped;
  s.sessions[sid] = session;
  const wanted = text(model);
  if (block.switch_on_send === true && wanted && wanted !== text(session.model)) {
    // A send's plan carries no events, so a model the session's listing does not hold is refused when the switch is answered, before
    // any prompt is sent.
    session.prompt = text(words);
    session.switches = [["model", wanted]];
    if (isObject(given) && (text(given.head) !== "" || (Array.isArray(given.files) && given.files.length > 0))) session.head = given;
    if (block.models.check_offered === true) session.wanted = wanted;
    return { rpc: [nextStep(block, session, sid, call, s)], state: s };
  }
  return { rpc: [promptRequest(block, sid, text(words), call, given, s)], state: s };
}

/**
 * A stop: it asks the call's session to end its turn and marks the session stopped, so a switch still in flight ends the turn
 * instead of sending the prompt. A call whose session the CLI has not named yet writes nothing: it is marked stopped, and the
 * session's answer ends its turn. A call the state holds nothing of writes nothing.
 */
export function stopCall(state, call) {
  const s = copyState(state);
  const sid = sessionOfCall(s, call);
  if (sid === undefined) {
    if (s.pending[call]) s.pending[call] = Object.assign({}, s.pending[call], { stopped: true });
    return { rpc: [], state: s };
  }
  s.sessions[sid] = Object.assign({}, s.sessions[sid], { stopped: true });
  return { rpc: [cancelNotification(sid)], state: s };
}
