import { describe, expect, it } from "vitest"

import { parseLosslessJson, stringifyJson } from "../../json"

describe("parseLosslessJson", () => {
  it("decodes integers beyond the safe range as exact bigints", () => {
    expect(parseLosslessJson("[1653314298877648934, -9007199254740993]")).toEqual([
      1653314298877648934n,
      -9007199254740993n
    ])
  })

  it("keeps safe integers, decimals and exponents as numbers", () => {
    const text = "[9007199254740991, -9007199254740991, 1.5, 1e300, 12345678901234567.5]"
    expect(parseLosslessJson(text)).toEqual(JSON.parse(text))
  })

  it("decodes every other value as JSON.parse does", () => {
    const text =
      ' { "a" : [true, false, null, "x\\"y\\u00e9\\\\", {}, []], "__proto__": 1, "b": {"c": -0} } '
    expect(parseLosslessJson(text)).toEqual(JSON.parse(text))
    expect(Object.keys(parseLosslessJson(text) as object)).toEqual(["a", "__proto__", "b"])
  })

  it.each(["", "[1,]", '{"a" 1}', "{1: 2}", "tru", "[1] x", '"open', "01", "[1 2]", '{"a":1,}'])(
    "rejects %j",
    (text) => {
      expect(() => parseLosslessJson(text)).toThrow(SyntaxError)
    }
  )
})

describe("stringifyJson", () => {
  it("writes bigints as bare numbers", () => {
    expect(stringifyJson([["SELECT ?", 1653314298877648934n, -5n, "1"]])).toBe(
      '[["SELECT ?",1653314298877648934,-5,"1"]]'
    )
  })

  it("matches JSON.stringify when there is no bigint", () => {
    const value = [["INSERT INTO t VALUES(?, ?)", "a\u0000bigint", 2]]
    expect(stringifyJson(value)).toBe(JSON.stringify(value))
  })

  it("leaves a string that looks like a marker alone", () => {
    const text = stringifyJson(["\u0000bigintabc:12", 3n])
    expect(JSON.parse(text.replace("3]", '"3"]'))).toEqual(["\u0000bigintabc:12", "3"])
  })

  it("writes bigints in named parameters as bare numbers", () => {
    expect(stringifyJson([["SELECT :id", { id: 9007199254740993n }]])).toBe(
      '[["SELECT :id",{"id":9007199254740993}]]'
    )
  })

  it("writes a bigint as a number even when BigInt has a toJSON polyfill", () => {
    const proto = BigInt.prototype as { toJSON?: () => string }
    proto.toJSON = function toJSON(this: bigint) {
      return this.toString()
    }
    try {
      expect(stringifyJson([1653314298877648934n])).toBe("[1653314298877648934]")
    } finally {
      delete proto.toJSON
    }
  })

  it("leaves class instances to JSON.stringify", () => {
    const value = [["INSERT INTO t VALUES(?, ?)", new Date(0), new Uint8Array([1, 2])]]
    expect(stringifyJson(value)).toBe(JSON.stringify(value))
  })

  it("throws on a value JSON can't encode", () => {
    const circular: unknown[] = []
    circular.push(circular)
    expect(() => stringifyJson(circular)).toThrow(TypeError)
  })
})
