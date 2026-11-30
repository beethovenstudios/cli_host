// The one TOML writer of the plugin: a configuration file is built as a plain JavaScript object (a table is an object,
// an array of tables is an array of objects) and turned into text here, so no caller spells a section, a key or a
// quote by hand. The library keeps it once, and the vendors that write a TOML file import it
// as plugin:cli_host/lib/toml.js.
//
// What the text is:
//   - A plain string is a basic string ("..."), with \\ and \" escaped, \b \t \n \f \r written as those escapes and
//     any other control character (U+007F too) as \u and four upper-case hex digits. A number is written as it
//     stands, a boolean as true or false.
//   - literal(text) is a string written as a literal string ('...') when the text holds no ' and no control character
//     but a tab; else as a multi-line literal ('''...''') when it holds no ''', no such control character and does
//     not end with '; else as a basic string.
//   - An array of plain values is written on its key's line, [a, b], and [] when empty.
//   - An array of tables is one [[path]] header for each element; a table is a [path] header, written only when the
//     table holds a key of its own or nothing at all.
//   - inline(value) writes a table, or an array of tables, on its key's line: { k = v, k = v } and
//     [ { ... }, { ... } ].
//   - A key made only of ASCII letters and underscores is bare. Any other key (a model's name, a path) is quoted: a
//     literal string when it holds a backslash and no ' or control character, else a basic string.
//   - In a table the keys written on their own line (a plain value, a list, an inline value) come first, in the
//     object's order, then its tables in the object's order.
//   - Blocks are parted by one blank line: the comment and the top-level keys, then each header with its keys. A table
//     inside an element of an array of tables follows its element with no blank line between. The text ends with one
//     line break.
//   - comment, when given, is the first line, after "# ".
//   - A key whose value is undefined or null is left out, so a builder can name an optional key in place.

// The member that marks a value made by literal() or inline(), which no table of a caller carries.
const MARK = Symbol("toml");

const isMarked = (v) => v !== null && typeof v === "object" && v[MARK] !== undefined;
const isTable = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !isMarked(v);
const isTableArray = (v) => Array.isArray(v) && v.length > 0 && v.every(isTable);
const present = (v) => v !== undefined && v !== null;

// A value written on its key's line, as opposed to a table or an array of tables, which gets headers of its own.
const onKeysLine = (v) => !isTable(v) && !isTableArray(v);

// The control characters no literal string may hold: every one but the tab.
const CONTROL_BUT_TAB = /[\u0000-\u0008\u000a-\u001f\u007f]/;

// @p text as a basic string.
function basicString(text) {
  let out = '"';
  for (const c of text) {
    const code = c.charCodeAt(0);
    if (c === "\\") out += "\\\\";
    else if (c === '"') out += '\\"';
    else if (c === "\b") out += "\\b";
    else if (c === "\t") out += "\\t";
    else if (c === "\n") out += "\\n";
    else if (c === "\f") out += "\\f";
    else if (c === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) out += "\\u" + code.toString(16).toUpperCase().padStart(4, "0");
    else out += c;
  }
  return out + '"';
}

// @p text as a literal string where it can be one, in the order the header names.
function literalString(text) {
  if (!CONTROL_BUT_TAB.test(text)) {
    if (text.indexOf("'") < 0) return "'" + text + "'";
    if (text.indexOf("'''") < 0 && !text.endsWith("'")) return "'''" + text + "'''";
  }
  return basicString(text);
}

// @p key as one part of a key or of a header's path.
function keyText(key) {
  if (/^[A-Za-z_]+$/.test(key)) return key;
  if (key.indexOf("\\") >= 0 && key.indexOf("'") < 0 && !/[\u0000-\u001f\u007f]/.test(key)) return "'" + key + "'";
  return basicString(key);
}

// The keys of @p table that are written, in the object's order.
const writtenKeys = (table) => Object.keys(table).filter((k) => present(table[k]));

// @p table written inline: { k = v, k = v }, {} when it holds nothing.
function inlineTable(table) {
  const keys = writtenKeys(table);
  if (keys.length === 0) return "{}";
  return "{ " + keys.map((k) => keyText(k) + " = " + valueText(table[k])).join(", ") + " }";
}

// @p value as it stands after "key = ".
function valueText(value) {
  if (isMarked(value)) {
    if (value[MARK] === "literal") return literalString(value.text);
    const inner = value.value;
    if (Array.isArray(inner)) return inner.length === 0 ? "[]" : "[ " + inner.map(valueText).join(", ") + " ]";
    return inlineTable(inner);
  }
  if (typeof value === "string") return basicString(value);
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return "[" + value.map(valueText).join(", ") + "]";
  if (isTable(value)) return inlineTable(value);
  throw new Error("toml: a value of no TOML type");
}

// The lines "key = value" of the keys of @p table written on their own line.
const ownLines = (table) =>
  writtenKeys(table).filter((k) => onKeysLine(table[k])).map((k) => keyText(k) + " = " + valueText(table[k]));

// Writes the tables inside @p table, whose path is @p path, into @p blocks. @p element is the block of the element
// of an array of tables these tables sit in, which they join; null when they sit in none.
function writeTables(table, path, blocks, element) {
  for (const k of writtenKeys(table)) {
    const v = table[k];
    if (onKeysLine(v)) continue;
    const here = path.concat(keyText(k));
    if (isTable(v)) writeTable(v, here, blocks, element, false);
    else for (const each of v) writeTable(each, here, blocks, element, true);
  }
}

// Writes the table @p table at @p path (an element of an array of tables when @p isElement) and the tables inside it.
function writeTable(table, path, blocks, element, isElement) {
  const own = ownLines(table);
  const lines = [];
  if (isElement || own.length > 0 || writtenKeys(table).length === 0) {
    lines.push(isElement ? "[[" + path.join(".") + "]]" : "[" + path.join(".") + "]");
    lines.push(...own);
  }
  let block = element;
  if (lines.length > 0) {
    if (block !== null) {
      block.push(...lines);
    } else {
      block = lines;
      blocks.push(block);
    }
  }
  writeTables(table, path, blocks, isElement ? block : element);
}

// The TOML text of @p table, led by the comment line @p comment when one is given.
export function tomlText(table, comment) {
  const blocks = [];
  const top = [];
  if (typeof comment === "string" && comment !== "") top.push("# " + comment);
  top.push(...ownLines(table));
  if (top.length > 0) blocks.push(top);
  writeTables(table, [], blocks, null);
  return blocks.map((block) => block.join("\n") + "\n").join("\n");
}

// @p text as a value the writer spells as a literal string where the text allows one.
export function literal(text) {
  return { [MARK]: "literal", text: typeof text === "string" ? text : String(text) };
}

// @p value (a table or an array of tables) as a value the writer puts on its key's line.
export function inline(value) {
  return { [MARK]: "inline", value };
}
