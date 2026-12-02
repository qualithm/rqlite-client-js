/**
 * JSON decoding and encoding that keep 64-bit integers exact.
 *
 * `JSON.parse` turns every number into a double, so an integer beyond `Number.MAX_SAFE_INTEGER`
 * comes back rounded, and `JSON.stringify` throws on a `bigint`.
 */

import { SqlReal } from "./real.js"

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)
const MIN_SAFE = -MAX_SAFE

const NUMBER = /-?(?:0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/y
const WHITESPACE = /[ \t\n\r]*/y

/**
 * Parse JSON text, returning a `bigint` for any integer literal outside the safe `Number` range.
 * Every other value decodes as `JSON.parse` would.
 * @param text the JSON text
 * @returns the decoded value
 * @throws {SyntaxError} when the text is not JSON
 */
export function parseLosslessJson(text: string): unknown {
  const parser = new LosslessParser(text)
  const value = parser.value()
  parser.end()
  return value
}

/**
 * Encode a value as JSON, writing each `bigint` as a bare JSON integer and each {@link SqlReal} as
 * a JSON number with a fractional part.
 * @param value the value to encode
 * @returns the JSON text
 * @throws {IllFormedStringError} when a string holds a lone UTF-16 surrogate
 * @throws {TypeError} when the value can't be encoded, such as a circular structure
 */
export function stringifyJson(value: unknown): string {
  // A marker no caller's string can carry: JSON.stringify escapes the NUL, and the nonce is fresh.
  const marker = `\u0000exact${Math.random().toString(36).slice(2)}:`
  const text = JSON.stringify(markExact(value, marker, new Set()))
  const opening = `"${JSON.stringify(marker).slice(1, -1)}`
  if (!text.includes(opening)) {
    return text
  }
  return text.split(opening).reduce((out, part) => {
    const close = part.indexOf('"')
    return out + part.slice(0, close) + part.slice(close + 1)
  })
}

/**
 * Replace each `bigint` and {@link SqlReal} in arrays and plain objects with its marker string
 * before encoding, so a caller's `BigInt.prototype.toJSON` polyfill can't turn it into a JSON string
 * first, and a real keeps its fractional part.
 * @param value the value to walk
 * @param marker the prefix that marks a bigint's digits
 * @param seen containers already being walked, so a cycle is left for JSON.stringify to reject
 * @returns a copy with bigints replaced, sharing everything else
 */
function markExact(value: unknown, marker: string, seen: Set<object>): unknown {
  if (typeof value === "bigint") {
    return `${marker}${value.toString()}`
  }
  if (value instanceof SqlReal) {
    return `${marker}${value.toJSONText()}`
  }
  if (typeof value === "string") {
    return wellFormed(value)
  }
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return value
  }
  const proto: unknown = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) {
    return value
  }
  seen.add(value)
  const marked = Array.isArray(value)
    ? value.map((item: unknown) => markExact(item, marker, seen))
    : Object.fromEntries(
        Object.entries(value).map(([key, item]) => [wellFormed(key), markExact(item, marker, seen)])
      )
  seen.delete(value)
  return marked
}

/** A string holding a lone UTF-16 surrogate, which JSON can only carry as U+FFFD. */
export class IllFormedStringError extends TypeError {
  constructor() {
    super("string is not well-formed utf-16")
    this.name = "IllFormedStringError"
  }
}

// Under the `u` flag a paired surrogate is one code point, so this matches only a lone one.
const LONE_SURROGATE = /\p{Cs}/u

/**
 * Pass a well-formed string through.
 * @param text the string to check
 * @returns the same string
 * @throws {IllFormedStringError} when the string holds a lone surrogate
 */
function wellFormed(text: string): string {
  if (LONE_SURROGATE.test(text)) {
    throw new IllFormedStringError()
  }
  return text
}

class LosslessParser {
  private pos = 0
  private readonly text: string

  constructor(text: string) {
    this.text = text
  }

  value(): unknown {
    this.skipWhitespace()
    const ch = this.text[this.pos]
    switch (ch) {
      case "{":
        return this.object()
      case "[":
        return this.array()
      case '"':
        return this.string()
      case "t":
        return this.literal("true", true)
      case "f":
        return this.literal("false", false)
      case "n":
        return this.literal("null", null)
      default:
        return this.number()
    }
  }

  end(): void {
    this.skipWhitespace()
    if (this.pos !== this.text.length) {
      this.fail()
    }
  }

  private object(): Record<string, unknown> {
    const result: Record<string, unknown> = {}
    this.pos++
    this.skipWhitespace()
    if (this.text[this.pos] === "}") {
      this.pos++
      return result
    }
    for (;;) {
      this.skipWhitespace()
      if (this.text[this.pos] !== '"') {
        this.fail()
      }
      const key = this.string()
      this.skipWhitespace()
      this.expect(":")
      // defineProperty, so a "__proto__" key stays an own property, as JSON.parse keeps it.
      Object.defineProperty(result, key, {
        value: this.value(),
        enumerable: true,
        writable: true,
        configurable: true
      })
      this.skipWhitespace()
      if (this.text[this.pos] === ",") {
        this.pos++
        continue
      }
      this.expect("}")
      return result
    }
  }

  private array(): unknown[] {
    const result: unknown[] = []
    this.pos++
    this.skipWhitespace()
    if (this.text[this.pos] === "]") {
      this.pos++
      return result
    }
    for (;;) {
      result.push(this.value())
      this.skipWhitespace()
      if (this.text[this.pos] === ",") {
        this.pos++
        continue
      }
      this.expect("]")
      return result
    }
  }

  private string(): string {
    const start = this.pos
    this.pos++
    for (;;) {
      if (this.pos >= this.text.length) {
        this.fail()
      }
      const ch = this.text[this.pos]
      this.pos += ch === "\\" ? 2 : 1
      if (ch === '"') {
        // JSON.parse decodes the escapes and rejects control characters.
        return JSON.parse(this.text.slice(start, this.pos)) as string
      }
    }
  }

  private number(): number | bigint {
    NUMBER.lastIndex = this.pos
    const match = NUMBER.exec(this.text)
    if (match === null) {
      this.fail()
    }
    this.pos = NUMBER.lastIndex
    const token = match[0]
    if (token.length > 15 && !/[.eE]/.test(token)) {
      const exact = BigInt(token)
      if (exact > MAX_SAFE || exact < MIN_SAFE) {
        return exact
      }
    }
    return Number(token)
  }

  private literal<T>(word: string, value: T): T {
    if (!this.text.startsWith(word, this.pos)) {
      this.fail()
    }
    this.pos += word.length
    return value
  }

  private expect(ch: string): void {
    if (this.text[this.pos] !== ch) {
      this.fail()
    }
    this.pos++
  }

  private skipWhitespace(): void {
    WHITESPACE.lastIndex = this.pos
    WHITESPACE.exec(this.text)
    this.pos = WHITESPACE.lastIndex
  }

  private fail(): never {
    throw new SyntaxError(`invalid json at position ${String(this.pos)}`)
  }
}
