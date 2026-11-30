// The one writer of an agent definition: a Markdown file that opens with front matter between two --- lines, then the
// body. The fields are a plain object, written in its order, one line each. The library keeps it once, and the vendors that write a
// definition import it as plugin:cli_host/lib/definition.js.
//
// What the text is:
//   - A string field is "name: value", the value plain when it reads back as the same text; otherwise in double quotes
//     with \\ and \" escaped, \t \n \r written as those escapes and any other control character as \x and two
//     upper-case hex digits. A value is not plain when it is empty, starts or ends with a space, starts with one of
//     - ? : , [ ] { } # & * ! | > ' " % @ or a backquote, holds ": " or " #", ends with ":", holds a control character,
//     or reads as a boolean, a null or a number (true, False, yes, off, null, ~, 12, -3.5, 1e3 and the like).
//   - A boolean field is "name: true" or "name: false"; a number is written as it stands.
//   - A list field is "name:" and then a line "  - item" for each item, each item written as a string field's value
//     is; an empty list is "name: []".
//   - A field whose value is undefined or null is left out, so a builder can name an optional field in place.
//   - After the closing --- line comes the body as given, then one line break.

// The words YAML reads as a boolean or a null, in any case.
const NOT_TEXT = /^(true|false|yes|no|on|off|null|~)$/i;

// The texts YAML reads as a number: decimal, with a fraction or an exponent, hexadecimal, octal, infinity and not a
// number.
const NUMBER = /^[-+]?(\d[\d_]*(\.\d*)?|\.\d+)([eE][-+]?\d+)?$|^0x[0-9a-fA-F_]+$|^0o[0-7_]+$|^[-+]?\.inf$|^\.nan$/i;

// The characters a plain value cannot start with.
const INDICATOR = /^[-?:,\[\]{}#&*!|>'"%@`]/;

const CONTROL = /[\u0000-\u001f\u007f]/;

// Whether @p text, written plain, reads back as the same text.
function readsPlain(text) {
  return text !== "" && !/^\s|\s$/.test(text) && !INDICATOR.test(text) && text.indexOf(": ") < 0 &&
         text.indexOf(" #") < 0 && !text.endsWith(":") && !CONTROL.test(text) && !NOT_TEXT.test(text) &&
         !NUMBER.test(text);
}

// @p text in double quotes, escaped.
function quoted(text) {
  let out = '"';
  for (const c of text) {
    const code = c.charCodeAt(0);
    if (c === "\\") out += "\\\\";
    else if (c === '"') out += '\\"';
    else if (c === "\t") out += "\\t";
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) out += "\\x" + code.toString(16).toUpperCase().padStart(2, "0");
    else out += c;
  }
  return out + '"';
}

// @p value as a scalar of the front matter.
function scalar(value) {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  const text = typeof value === "string" ? value : String(value);
  return readsPlain(text) ? text : quoted(text);
}

// The definition with the front matter @p fields and the body @p body.
export function definitionText(fields, body) {
  const lines = ["---"];
  for (const name of Object.keys(fields || {})) {
    const value = fields[name];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(name + ": []");
      } else {
        lines.push(name + ":");
        for (const item of value) lines.push("  - " + scalar(item));
      }
      continue;
    }
    lines.push(name + ": " + scalar(value));
  }
  lines.push("---");
  return lines.join("\n") + "\n" + (typeof body === "string" ? body : "") + "\n";
}
