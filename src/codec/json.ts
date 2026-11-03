import type { JsonObject, JsonValue } from "../contracts/common.js";
import { DomainError } from "./errors.js";

export interface JsonLimits {
  maxBytes?: number;
  maxDepth?: number;
  maxNodes?: number;
  maxStringLength?: number;
}
function invalid(message: string): never {
  throw new DomainError("validation", "json.invalid", message);
}
function unicode(text: string): void {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = text.charCodeAt(++i);
      if (!(d >= 0xdc00 && d <= 0xdfff)) invalid("Invalid Unicode string.");
    } else if (c >= 0xdc00 && c <= 0xdfff) invalid("Invalid Unicode string.");
  }
}
/** RFC 8785 profile: ECMAScript numbers, UTF-16 key ordering, no custom toJSON or silent coercion. */
export function canonicalJson(value: unknown, limits: JsonLimits = {}): string {
  const seen = new Set<object>();
  let nodes = 0;
  const visit = (item: unknown, depth: number): string => {
    if (
      ++nodes > (limits.maxNodes ?? 100_000) ||
      depth > (limits.maxDepth ?? 64)
    )
      invalid("JSON structure exceeds its budget.");
    if (item === null) return "null";
    if (typeof item === "string") {
      if (item.length > (limits.maxStringLength ?? 16 * 1024 * 1024))
        invalid("JSON string exceeds its budget.");
      unicode(item);
      return JSON.stringify(item);
    }
    if (typeof item === "boolean") return item ? "true" : "false";
    if (typeof item === "number") {
      if (!Number.isFinite(item)) invalid("Non-finite JSON number.");
      return JSON.stringify(item);
    }
    if (!item || typeof item !== "object") invalid("Value is not JSON.");
    if (seen.has(item)) invalid("Cyclic JSON value.");
    if (
      !Array.isArray(item) &&
      Object.getPrototypeOf(item) !== Object.prototype &&
      Object.getPrototypeOf(item) !== null
    )
      invalid("Only plain JSON objects are accepted.");
    seen.add(item);
    let result: string;
    if (Array.isArray(item)) {
      const values: string[] = [];
      for (let i = 0; i < item.length; i++) {
        if (!(i in item)) invalid("Sparse JSON arrays are not accepted.");
        values.push(visit(item[i], depth + 1));
      }
      result = `[${values.join(",")}]`;
    } else {
      const object = item as Record<string, unknown>;
      result = `{${Object.keys(object)
        .sort()
        .map((key) => {
          unicode(key);
          return `${JSON.stringify(key)}:${visit(object[key], depth + 1)}`;
        })
        .join(",")}}`;
    }
    seen.delete(item);
    return result;
  };
  const text = visit(value, 0);
  if (
    new TextEncoder().encode(text).length >
    (limits.maxBytes ?? 32 * 1024 * 1024)
  )
    invalid("JSON byte budget exceeded.");
  return text;
}

/** Parse with duplicate-key detection before the native parser can discard evidence. */
export function parseJson(text: string, limits: JsonLimits = {}): JsonValue {
  if (
    new TextEncoder().encode(text).length > (limits.maxBytes ?? 2 * 1024 * 1024)
  )
    invalid("JSON byte budget exceeded.");
  let at = 0,
    nodes = 0;
  const whitespace = () => {
    while (/[\x20\t\r\n]/.test(text[at] ?? "\0")) at++;
  };
  const string = (): string => {
    const start = at++;
    while (at < text.length) {
      const c = text[at++];
      if (c === "\\") {
        at++;
        continue;
      }
      if (c === '"') {
        let value: unknown;
        try {
          value = JSON.parse(text.slice(start, at));
        } catch {
          invalid("Invalid JSON string.");
        }
        if (typeof value !== "string") invalid("Invalid JSON string.");
        unicode(value);
        if (value.length > (limits.maxStringLength ?? 2 * 1024 * 1024))
          invalid("JSON string exceeds its budget.");
        return value;
      }
    }
    return invalid("Unterminated JSON string.");
  };
  const value = (depth: number): JsonValue => {
    if (
      ++nodes > (limits.maxNodes ?? 100_000) ||
      depth > (limits.maxDepth ?? 64)
    )
      invalid("JSON structure exceeds its budget.");
    whitespace();
    const c = text[at];
    if (c === '"') return string();
    if (c === "{") {
      at++;
      whitespace();
      const keys = new Set<string>();
      const result: JsonObject = Object.create(null) as JsonObject;
      if (text[at] === "}") {
        at++;
        return result;
      }
      while (at < text.length) {
        whitespace();
        if (text[at] !== '"') invalid("Expected JSON property.");
        const key = string();
        if (keys.has(key)) invalid("Duplicate JSON property.");
        keys.add(key);
        whitespace();
        if (text[at++] !== ":") invalid("Expected JSON property separator.");
        result[key] = value(depth + 1);
        whitespace();
        const end = text[at++];
        if (end === "}") return result;
        if (end !== ",") invalid("Expected JSON object separator.");
      }
      return invalid("Unterminated JSON object.");
    }
    if (c === "[") {
      at++;
      whitespace();
      const result: JsonValue[] = [];
      if (text[at] === "]") {
        at++;
        return result;
      }
      while (at < text.length) {
        result.push(value(depth + 1));
        whitespace();
        const end = text[at++];
        if (end === "]") return result;
        if (end !== ",") invalid("Expected JSON array separator.");
      }
      return invalid("Unterminated JSON array.");
    }
    for (const [word, result] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const)
      if (text.startsWith(word, at)) {
        at += word.length;
        return result;
      }
    const match = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(
      text.slice(at),
    );
    if (!match) return invalid("Invalid JSON value.");
    at += match[0].length;
    const number = Number(match[0]);
    if (!Number.isFinite(number)) invalid("Non-finite JSON number.");
    return number;
  };
  const result = value(0);
  whitespace();
  if (at !== text.length) invalid("Unexpected data after JSON value.");
  return result;
}
export function assertJsonObject(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalid("Expected a JSON object.");
  canonicalJson(value);
  return value as JsonObject;
}
export function cloneJson<T>(value: T): T {
  return parseJson(canonicalJson(value), { maxBytes: 32 * 1024 * 1024 }) as T;
}
